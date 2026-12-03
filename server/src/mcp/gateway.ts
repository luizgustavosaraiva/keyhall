import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  InitializeRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type RequestId,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import * as z from "zod"
import { type Access, type Link, refreshTaskLinks } from "../access.js"
import { callOperation, operations } from "../api/openapi.js"
import { needsApproval, rulesFor } from "../approval-rules.js"
import {
  type Outcome,
  recordElicitedApproval,
  requestApproval,
} from "../approvals.js"
import { applyArgPolicies } from "../arg-policies.js"
import { callNativeTool, nativeTools } from "../native/index.js"
import { callScriptTool } from "../scripts-tools/run.js"
import { scriptTools } from "../scripts-tools/store.js"
import {
  currentValue,
  logAccess,
  pick,
  type Reachable,
  reachableSecrets,
} from "../secrets/store.js"
import { approvalTiming } from "../settings.js"
import {
  buildMcpSkillEntry,
  inferMimeType,
  isMultiProjectTarget,
  type ReachableSkill,
  reachableSkills,
  readSkillDirectory,
  readSkillFile,
  renderSkillMd,
  resolveSkillUri,
  skillBasePath,
} from "../skills/store.js"
import { auditMcp, auditTool } from "./audit.js"
import { callCodeMode, codeModeTools } from "./code-mode.js"
import {
  federatedSkillFile,
  federationLinks,
  getFederatedSkill,
  listFederatedResources,
  listFederatedSkills,
  readFederatedDirectory,
  readFederatedResource,
} from "./federation.js"
import { beginTask, registerTaskHandlers, type TaskRun } from "./tasks.js"
import { withUpstream } from "./upstream.js"

// SEP-2640 (io.modelcontextprotocol/skills) extension request schemas.
const ListSkillsRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z
    .object({
      cursor: z.string().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
})

const GetSkillRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({
    uri: z.string(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }),
})

const ReadResourceDirectoryRequestSchema = z.object({
  method: z.literal("resources/directory/read"),
  params: z.object({
    uri: z.string(),
    cursor: z.string().optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }),
})

const SKILL_PAGE_SIZE = 100
const SKILL_CACHE_TTL_MS = 60_000

function paginate<T>(items: T[], cursor?: string) {
  const start = cursor ? Number.parseInt(cursor, 10) : 0
  const offset = Number.isFinite(start) && start >= 0 ? start : 0
  const slice = items.slice(offset, offset + SKILL_PAGE_SIZE)
  const next = offset + SKILL_PAGE_SIZE
  return {
    items: slice,
    ...(next < items.length ? { nextCursor: String(next) } : {}),
  }
}

export const allowed = (list: string[] | null, tool: string) =>
  list === null || list.includes(tool)

// Clients add their own prefix (Claude Code uses mcp__keyhall__, 14 characters) and the Claude
// API rejects names over 64. Long names are shortened with a hash of the original name.
const MAX_NAME = 50

export function exposedName(prefix: string, tool: string) {
  const full = `${prefix}${tool}`
  if (full.length <= MAX_NAME) return full
  const hash = createHash("sha256").update(tool).digest("hex").slice(0, 6)
  return `${prefix}${tool.slice(0, Math.max(1, MAX_NAME - prefix.length - 7))}_${hash}`
}

// Code Mode searches the catalog on every call, so upstream lists are kept for a minute.
// A change to the connection (new tokens, a new spec) starts a fresh list.
const LIST_TTL_MS = 60_000
const listCache = new Map<string, { key: number; at: number; tools: Tool[] }>()

async function upstreamTools(link: Link): Promise<Tool[]> {
  if (link.conn.kind === "api")
    return operations(link.conn).map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }))
  if (link.conn.kind === "native") return nativeTools(link.conn)
  if (link.conn.kind === "script") return scriptTools(link.conn)
  const key = link.conn.updatedAt.getTime()
  const hit = listCache.get(link.conn.id)
  if (hit && hit.key === key && Date.now() - hit.at < LIST_TTL_MS)
    return hit.tools
  const { tools } = await withUpstream(link.conn, (client) =>
    client.listTools()
  )
  listCache.set(link.conn.id, { key, at: Date.now(), tools })
  return tools
}

const denied = (name: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: `Tool not allowed: ${name}` }],
})

// Vault tools. They only appear when the token reaches a secret readable by agents;
// the value enters the model's context, so every read is logged.
const LIST_SECRETS = "keyhall__list_secrets"
const GET_SECRET = "keyhall__get_secret"

function secretTools(multi: boolean): Tool[] {
  const project: Record<string, object> = multi
    ? {
        project: {
          type: "string",
          description:
            "Project slug, when the same name exists in several projects",
        },
      }
    : {}
  return [
    {
      name: LIST_SECRETS,
      description:
        "List the secrets stored in keyhall that you may read: name, project and description. Values are not included.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: GET_SECRET,
      description:
        "Read the current value of a secret stored in keyhall. Every read is logged. Only use it when a task really needs the value.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" }, ...project },
        required: ["name"],
      },
    },
  ]
}

async function callSecretTool(
  name: string,
  args: Record<string, unknown> | undefined,
  secrets: Reachable[],
  actor: string
) {
  const text = (value: unknown) => ({
    content: [
      {
        type: "text" as const,
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  })
  if (name === LIST_SECRETS)
    return text(
      secrets.map((r) => ({
        name: r.secret.name,
        project: r.project.slug,
        description: r.secret.description,
      }))
    )
  const result = pick(
    secrets,
    String(args?.name ?? ""),
    args?.project ? String(args.project) : undefined
  )
  if (!result.found) return { isError: true, ...text(result.error) }
  await logAccess(result.found.secret, "mcp", actor)
  return text(currentValue(result.found.secret))
}

// Skill tools. Alongside the native io.modelcontextprotocol/skills extension (skills/list,
// skills/get, resources/read), these let Code Mode and MCP clients without the skills
// extension discover and load versioned skills and supporting files on demand.
const LIST_SKILLS = "keyhall__list_skills"
const GET_SKILL = "keyhall__get_skill"

function skillTools(multi: boolean): Tool[] {
  const project: Record<string, object> = multi
    ? {
        project: {
          type: "string",
          description:
            "Project slug, when the same skill slug exists in several projects",
        },
      }
    : {}
  return [
    {
      name: LIST_SKILLS,
      description:
        "List the Agent Skills you may read from keyhall and connected MCP servers: slug, source connection or local versions, description, supporting file paths and MCP URI. Skill instructions are not included; call keyhall__get_skill to load one.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: GET_SKILL,
      description:
        "Read an Agent Skill (SKILL.md) or a supporting file. Pass the URI or the connection and slug from keyhall__list_skills for an upstream skill. Local skills can be read by slug and optional version. Omit file for SKILL.md.",
      inputSchema: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Skill slug from keyhall__list_skills",
          },
          ...project,
          connection: {
            type: "string",
            description: "Upstream connection slug from keyhall__list_skills",
          },
          uri: {
            type: "string",
            description: "Exact upstream skill URI from keyhall__list_skills",
          },
          version: {
            type: "string",
            description:
              "Optional specific version (e.g. 1.0); defaults to the active version",
          },
          file: {
            type: "string",
            description:
              "Optional supporting file path (e.g. references/guide.md); defaults to SKILL.md",
          },
        },
      },
      annotations: { readOnlyHint: true },
    },
  ]
}

async function callSkillTool(
  name: string,
  args: Record<string, unknown> | undefined,
  skills: ReachableSkill[],
  links: Link[],
  multi: boolean
): Promise<CallToolResult> {
  const text = (value: unknown, isError = false): CallToolResult => ({
    ...(isError ? { isError } : {}),
    content: [
      {
        type: "text" as const,
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  })
  const slug = String(args?.slug ?? "").trim()
  const projectSlug = args?.project ? String(args.project).trim() : undefined
  const connection =
    typeof args?.connection === "string" ? args.connection.trim() : undefined
  const uri = typeof args?.uri === "string" ? args.uri.trim() : undefined
  const file =
    typeof args?.file === "string"
      ? args.file.trim().replace(/^\/+/, "")
      : undefined
  if (name === LIST_SKILLS) {
    const external = await listFederatedSkills(links)
    return text([
      ...skills.map((item) => {
        const base = skillBasePath(item.project.slug, item.skill.slug, multi)
        return {
          slug: item.skill.slug,
          ...(multi ? { project: item.project.slug } : {}),
          version: item.active.version,
          versions: item.versions.map((v) => v.version),
          description: item.active.description,
          uri: `skill://${base}/SKILL.md`,
          files: item.active.files.map((f) => f.path),
        }
      }),
      ...external.map(({ link, skill }) => {
        const dir = skill.uri.slice(0, skill.uri.lastIndexOf("/") + 1)
        return {
          slug: skill.frontmatter.name,
          source: "upstream",
          connection: link.conn.slug,
          ...(multi ? { project: link.project.slug } : {}),
          description: skill.frontmatter.description,
          uri: skill.uri,
          files:
            skill.resources === "dynamic"
              ? "dynamic"
              : skill.resources
                  .filter(
                    (resource) =>
                      resource.uri !== skill.uri && resource.uri.startsWith(dir)
                  )
                  .map((resource) => resource.uri.slice(dir.length)),
        }
      }),
    ])
  }
  if (!slug && !uri) return text("Pass a skill slug or upstream URI", true)
  const found = skills.filter(
    (item) =>
      item.skill.slug === slug &&
      (!projectSlug || item.project.slug === projectSlug)
  )
  if (uri || connection || (!found.length && links.length && !args?.version)) {
    if (args?.version)
      return text("Upstream skills do not have local versions", true)
    try {
      const candidates = links.filter(
        (link) =>
          (!connection || link.conn.slug === connection) &&
          (!projectSlug || link.project.slug === projectSlug)
      )
      let skill: Awaited<ReturnType<typeof getFederatedSkill>>
      if (uri) {
        skill = await getFederatedSkill(candidates, uri)
      } else {
        const matches = (await listFederatedSkills(candidates)).filter(
          (entry) => entry.skill.frontmatter.name === slug
        )
        if (matches.length > 1)
          return text(
            `Skill ${slug} is served at several upstream URIs; pass its exact URI`,
            true
          )
        skill = matches[0]?.skill
      }
      if (!skill) return text(`Upstream skill ${uri || slug} not found`, true)
      const target = file ? federatedSkillFile(skill.uri, file) : skill.uri
      if (!target)
        return text("Pass a relative path within the skill directory", true)
      if (
        skill.resources !== "dynamic" &&
        !skill.resources.some((r) => r.uri === target)
      )
        return text(
          `File ${file || "SKILL.md"} not found in skill ${skill.frontmatter.name}`,
          true
        )
      const result = await readFederatedResource(candidates, target)
      const content = result?.contents[0]
      if (result?.contents.length !== 1 || content?.uri !== target)
        return text(
          `Upstream resource ${target} did not return the requested file`,
          true
        )
      return {
        ...text("text" in content ? content.text : content),
        _meta: { source: "upstream", connection: result.link.conn.slug },
      }
    } catch {
      return text(`Could not read upstream skill ${uri || slug}`, true)
    }
  }
  if (found.length > 1)
    return text(
      `skill ${slug} exists in several projects (${found.map((r) => r.project.slug).join(", ")}); pass the project`,
      true
    )
  const item = found[0]
  if (!item) return text(`skill ${slug || "(empty)"} not found`, true)

  const requestedVer = args?.version
    ? String(args.version).trim().replace(/^v/i, "")
    : undefined
  const ver = requestedVer
    ? item.versions.find((v) => v.version === requestedVer)
    : item.active
  if (!ver)
    return text(
      `version ${requestedVer} not found for skill ${slug} (available: ${item.versions.map((v) => v.version).join(", ")})`,
      true
    )

  const requestedFile = file
  if (!requestedFile || requestedFile === "SKILL.md")
    return text(renderSkillMd(item.skill.slug, ver))
  const localFile = ver.files.find((f) => f.path === requestedFile)
  if (!localFile)
    return text(
      `file ${requestedFile} not found in skill ${slug} v${ver.version} (available: ${ver.files.map((f) => f.path).join(", ") || "none"})`,
      true
    )
  return text(localFile.content)
}

// Every tool the token reaches, with the names consumers call. full keeps long names whole
// (Code Mode passes them inside code, where the client's 64-character limit doesn't apply).
async function catalog(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  full = false
): Promise<Tool[]> {
  const [results, federatedSkills] = await Promise.all([
    Promise.allSettled(
      access.links
        .filter((l) => l.conn.status === "connected")
        .map(async (link) =>
          (await upstreamTools(link))
            .filter((t) => allowed(link.allowedTools, t.name))
            .map(
              (t): Tool => ({
                ...t,
                // Tells the agent up front, so it can warn the person or plan around the wait.
                ...(rulesFor(link.conn).some(
                  (rule) => rule.tool === t.name
                ) && {
                  description:
                    `[Needs approval in keyhall: this tool can require admin approval.] ${t.description ?? ""}`.trim(),
                }),
                name: full
                  ? `${link.prefix}${t.name}`
                  : exposedName(link.prefix, t.name),
              })
            )
        )
    ),
    skills.length
      ? Promise.resolve([])
      : listFederatedSkills(federationLinks(access.links)),
  ])
  const tools: Tool[] = []
  if (agentSecrets.length)
    tools.push(
      ...secretTools(new Set(agentSecrets.map((r) => r.project.id)).size > 1)
    )
  if (skills.length || federatedSkills.length)
    tools.push(...skillTools(isMultiProjectTarget(access.target)))
  for (const r of results) {
    if (r.status === "fulfilled") tools.push(...r.value)
    else console.error("upstream failed on tools/list:", r.reason)
  }
  return tools
}

type ToolCallOptions = {
  server: Server
  requestId: RequestId
  signal: AbortSignal
  nested?: boolean
  task?: TaskRun
}

async function elicitApproval(
  access: Access,
  link: Link,
  tool: string,
  name: string,
  args: unknown,
  { server, requestId, signal }: ToolCallOptions,
  deadline: number
): Promise<Outcome | undefined> {
  const remaining = deadline - Date.now()
  if (
    remaining <= 0 ||
    !access.token.approvalElicitation ||
    !server.getClientCapabilities()?.elicitation?.form
  )
    return undefined
  const summary = JSON.stringify(args ?? {}, null, 2)
  let accepted: boolean
  try {
    const result = await server.elicitInput(
      {
        mode: "form",
        message: `Approve ${name} on ${link.conn.name}?\n\n${summary.length > 1500 ? `${summary.slice(0, 1500)}…` : summary}`,
        requestedSchema: { type: "object", properties: {} },
      },
      { relatedRequestId: requestId, signal, timeout: remaining }
    )
    accepted = result.action === "accept"
  } catch {
    if (!signal.aborted) return undefined
    accepted = false
  }
  if (!accepted || signal.aborted)
    return { status: "denied", by: "mcp-elicitation" }
  recordElicitedApproval(access, link, tool, name, args)
  return { status: "approved" }
}

async function callTool(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  name: string,
  args: Record<string, unknown> | undefined,
  options: ToolCallOptions
): Promise<CallToolResult> {
  const { nested = false } = options
  // A prefix ends in "__", so only one reachable connection matches.
  const link = access.links.find((l) => name.startsWith(l.prefix))
  const mode =
    name === LIST_SKILLS || name === GET_SKILL
      ? "skills"
      : nested
        ? "code"
        : "tools"
  return auditTool(
    access,
    { tool: name, mode, link, nested, args: nested ? undefined : args },
    (report) =>
      invokeTool(
        access,
        agentSecrets,
        skills,
        name,
        args,
        link,
        report,
        options
      )
  )
}

async function invokeTool(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  name: string,
  args: Record<string, unknown> | undefined,
  link: Link | undefined,
  report: (status: "denied" | "error", message: string) => void,
  options: ToolCallOptions
): Promise<CallToolResult> {
  function deny() {
    report("denied", "Tool not allowed")
    return denied(name)
  }
  options.task?.signal.throwIfAborted()
  if (agentSecrets.length && (name === LIST_SECRETS || name === GET_SECRET))
    return callSecretTool(
      name,
      args,
      agentSecrets,
      `token ${access.token.name}`
    )
  if (name === LIST_SKILLS || name === GET_SKILL) {
    const links = federationLinks(access.links)
    if (!skills.length && !links.length) return deny()
    return callSkillTool(
      name,
      args,
      skills,
      links,
      isMultiProjectTarget(access.target)
    )
  }
  if (!link) return deny()
  const { prefix } = link
  let tool = name.slice(prefix.length)
  if (name.length >= MAX_NAME) {
    // It may be a shortened name: find the original with the same rule.
    const match = (await upstreamTools(link)).find(
      (t) => exposedName(prefix, t.name) === name
    )
    if (match) tool = match.name
  }
  if (!allowed(link.allowedTools, tool)) return deny()
  let effectiveArgs = args
  if (link.argPolicies?.length) {
    const policyResult = applyArgPolicies(
      link.argPolicies,
      tool,
      effectiveArgs ?? {}
    )
    if (!policyResult.allowed) {
      report("denied", `argument policy denied: ${policyResult.reason}`)
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `argument policy denied: ${policyResult.reason}`,
          },
        ],
      }
    }
    effectiveArgs = policyResult.args
  }
  if (needsApproval(link.conn, tool, effectiveArgs)) {
    const task = options.task
    const deadline =
      task?.deadline ?? Date.now() + approvalTiming().waitSeconds * 1000
    const elicited = task
      ? undefined
      : await elicitApproval(
          access,
          link,
          tool,
          name,
          effectiveArgs,
          options,
          deadline
        )
    const outcome =
      elicited ??
      (await requestApproval(
        access,
        link,
        tool,
        name,
        effectiveArgs,
        deadline,
        task
      ))
    task?.signal.throwIfAborted()
    if (outcome.status === "denied") {
      report("denied", "Admin denied the call")
      return {
        content: [
          {
            type: "text",
            text: `An admin denied this call to ${name}${outcome.by ? ` (${outcome.by})` : ""}. Don't retry it unless the person asks.`,
          },
        ],
        isError: true,
      }
    }
    if (outcome.status === "pending") {
      report("error", "Waiting for admin approval")
      return {
        content: [
          {
            type: "text",
            text: task
              ? `Admin approval expired for ${name}.`
              : `This call to ${name} is waiting for an admin's approval in the keyhall panel (request ${outcome.id}, valid 15 minutes). Tell the person, then repeat exactly the same call once it's approved.`,
          },
        ],
        isError: true,
      }
    }
  }

  if (options.task) {
    const original = link
    const current = (await refreshTaskLinks(access)).find(
      (candidate) =>
        candidate.conn.id === original.conn.id &&
        candidate.prefix === original.prefix
    )
    options.task.signal.throwIfAborted()
    if (!current || !allowed(current.allowedTools, tool)) return deny()
    if (current.argPolicies?.length) {
      const policyResult = applyArgPolicies(
        current.argPolicies,
        tool,
        effectiveArgs ?? {}
      )
      if (!policyResult.allowed) {
        report("denied", `argument policy denied: ${policyResult.reason}`)
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `argument policy denied: ${policyResult.reason}`,
            },
          ],
        }
      }
      effectiveArgs = policyResult.args
    }
    link = current
    options.task.working()
  }
  if (link.conn.kind === "api") {
    const op = operations(link.conn).find((o) => o.name === tool)
    if (!op) return deny()
    return callOperation(link.conn, op, effectiveArgs)
  }
  if (link.conn.kind === "native")
    return callNativeTool(link.conn, tool, effectiveArgs)
  if (link.conn.kind === "script")
    return callScriptTool(link, tool, effectiveArgs)
  return withUpstream(
    link.conn,
    (client) =>
      client.callTool({
        name: tool,
        arguments: effectiveArgs,
      }) as Promise<CallToolResult>
  )
}

type RequestContext = {
  access: Access
  agentSecrets: Reachable[]
  skills: ReachableSkill[]
}
const requestContext = new AsyncLocalStorage<RequestContext>()
function currentRequest() {
  const context = requestContext.getStore()
  if (!context) throw new Error("Missing MCP request context")
  return context
}

function registerSkillHandlers(server: Server) {
  server.setRequestHandler(ListSkillsRequestSchema, (req) => {
    const { access, skills } = currentRequest()
    const multi = isMultiProjectTarget(access.target)
    const links = federationLinks(access.links)
    return auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      async () => {
        const entries = [
          ...skills.map((item) => buildMcpSkillEntry(item, item.active, multi)),
          ...(await listFederatedSkills(links)).map((entry) => entry.skill),
        ]
        const page = paginate(entries, req.params?.cursor)
        return {
          resultType: "complete" as const,
          skills: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  })

  server.setRequestHandler(GetSkillRequestSchema, (req) => {
    const { access, skills } = currentRequest()
    const multi = isMultiProjectTarget(access.target)
    const links = federationLinks(access.links)
    return auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      async () => {
        const { uri } = req.params
        const match = resolveSkillUri(skills, multi, uri)
        const entry =
          match?.relPath === "SKILL.md"
            ? buildMcpSkillEntry(
                match.item,
                match.version,
                multi,
                match.pinned ? match.version.version : undefined
              )
            : await getFederatedSkill(links, uri)
        if (!entry)
          throw new McpError(
            ErrorCode.InvalidParams,
            `No skill is served at ${uri}`
          )
        return {
          resultType: "complete" as const,
          skill: entry,
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  })

  server.setRequestHandler(ListResourcesRequestSchema, (req) => {
    const { access, skills } = currentRequest()
    const multi = isMultiProjectTarget(access.target)
    const links = federationLinks(access.links)
    return auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      async () => {
        const local = skills.flatMap((item) => {
          const base = skillBasePath(item.project.slug, item.skill.slug, multi)
          return [
            {
              uri: `skill://${base}/SKILL.md`,
              name: item.skill.slug,
              description: item.active.description,
              mimeType: "text/markdown",
              _meta: {
                "io.modelcontextprotocol.skills/version": item.active.version,
              },
            },
            ...item.active.files.map((f) => ({
              uri: `skill://${base}/${f.path}`,
              name: f.path.split("/").pop() ?? f.path,
              mimeType: inferMimeType(f.path, f.mimeType),
            })),
          ]
        })
        const page = paginate(
          [...local, ...(await listFederatedResources(links))],
          req.params?.cursor
        )
        return {
          resources: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        }
      }
    )
  })

  server.setRequestHandler(ReadResourceRequestSchema, (req) => {
    const { access, skills } = currentRequest()
    const multi = isMultiProjectTarget(access.target)
    const links = federationLinks(access.links)
    return auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      async () => {
        const { uri } = req.params
        const file = readSkillFile(skills, multi, uri)
        const contents = file
          ? [file]
          : (await readFederatedResource(links, uri))?.contents
        if (!contents)
          throw new McpError(
            ErrorCode.InvalidParams,
            `No resource is served at ${uri}`
          )
        return {
          resultType: "complete" as const,
          contents,
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  })

  server.setRequestHandler(ReadResourceDirectoryRequestSchema, (req) => {
    const { access, skills } = currentRequest()
    const multi = isMultiProjectTarget(access.target)
    const links = federationLinks(access.links)
    return auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      async () => {
        const { uri, cursor } = req.params
        const children = readSkillDirectory(skills, multi, uri)
        const external = children
          ? undefined
          : await readFederatedDirectory(links, uri, cursor)
        if (!children && !external)
          throw new McpError(
            ErrorCode.InvalidParams,
            `${uri} is not a directory resource`
          )
        const page = external
          ? { items: external.resources, nextCursor: external.nextCursor }
          : paginate(children ?? [], cursor)
        return {
          resultType: "complete" as const,
          resources: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  })
}

function buildServer() {
  const server = new Server(
    { name: "keyhall", version: "0.5.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
        extensions: {
          "io.modelcontextprotocol/skills": {
            directoryRead: true,
          },
        },
      },
    }
  )

  registerSkillHandlers(server)
  registerTaskHandlers(server, () => currentRequest().access.token.id)

  function codeContext(
    { access, agentSecrets, skills }: RequestContext,
    options?: ToolCallOptions
  ) {
    return {
      catalog: () => catalog(access, agentSecrets, skills, true),
      call: (name: string, args: Record<string, unknown> | undefined) => {
        if (!options) throw new Error("Missing Code Mode request options")
        return callTool(access, agentSecrets, skills, name, args, {
          ...options,
          nested: true,
        })
      },
      connections: access.links
        .filter((l) => l.conn.status === "connected")
        .map((l) => ({ prefix: l.prefix, name: l.conn.name })),
      secrets: agentSecrets.length > 0,
      // Avoid blocking Code Mode tools/list on slow or offline upstream discovery.
      skills: skills.length > 0 || federationLinks(access.links).length > 0,
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const context = currentRequest()
    const { access, agentSecrets, skills } = context
    return {
      tools:
        access.mode === "code"
          ? codeModeTools(codeContext(context))
          : await catalog(access, agentSecrets, skills),
    }
  })
  server.setRequestHandler(
    CallToolRequestSchema,
    (req, { requestId, signal }) => {
      const context = currentRequest()
      const { access, agentSecrets, skills } = context
      const { name, arguments: args, task } = req.params
      const run = (taskRun?: TaskRun) => {
        const options = {
          server,
          requestId,
          signal: taskRun?.signal ?? signal,
          task: taskRun,
        }
        if (access.mode === "code")
          return auditTool(access, { tool: name, mode: "code", args }, () =>
            callCodeMode(codeContext(context, options), name, args)
          )
        return callTool(access, agentSecrets, skills, name, args, options)
      }
      return task ? beginTask(access, name, task.ttl, run) : run()
    }
  )
  return server
}

// Only explicitly delegated clients need bidirectional sessions. Tool access still comes from
// the freshly verified token on every HTTP request, including within an established session.
const SESSION_IDLE_MS = 15 * 60_000
const SESSION_LIMIT = 256
const sessions = new Map<
  string,
  {
    tokenId: string
    path: string
    transport: WebStandardStreamableHTTPServerTransport
    touched: number
  }
>()
setInterval(() => {
  for (const [id, session] of sessions) {
    if (Date.now() - session.touched < SESSION_IDLE_MS) continue
    sessions.delete(id)
    void session.transport.close()
  }
}, 60_000).unref()

export async function handleMcp(access: Access, req: Request) {
  const id = req.headers.get("mcp-session-id")
  const path = new URL(req.url).pathname
  let transport: WebStandardStreamableHTTPServerTransport
  let parsedBody: unknown
  if (id) {
    const session = sessions.get(id)
    if (
      !access.token.approvalElicitation ||
      !session ||
      session.tokenId !== access.token.id ||
      session.path !== path ||
      Date.now() - session.touched >= SESSION_IDLE_MS
    )
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        },
        { status: 404 }
      )
    session.touched = Date.now()
    transport = session.transport
  } else {
    if (
      access.token.approvalElicitation &&
      req.method === "POST" &&
      sessions.size < SESSION_LIMIT
    )
      parsedBody = await req
        .clone()
        .json()
        .catch(() => undefined)
    const init = InitializeRequestSchema.safeParse(parsedBody)
    const sessionId =
      init.success && init.data.params.capabilities.elicitation?.form
        ? randomUUID()
        : undefined
    transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: sessionId ? () => sessionId : undefined,
      enableJsonResponse: !sessionId,
      onsessioninitialized: (id) => {
        sessions.set(id, {
          tokenId: access.token.id,
          path,
          transport,
          touched: Date.now(),
        })
      },
      onsessionclosed: (id) => {
        sessions.delete(id)
      },
    })
    await buildServer().connect(transport)
  }
  const [allSecrets, skills] = await Promise.all([
    reachableSecrets(access.target),
    reachableSkills(access.target),
  ])
  const agentSecrets = allSecrets.filter((r) => r.secret.agentAccess)
  return requestContext.run({ access, agentSecrets, skills }, () =>
    transport.handleRequest(req, { parsedBody })
  )
}
