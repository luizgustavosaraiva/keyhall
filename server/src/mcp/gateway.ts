import { createHash } from "node:crypto"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import * as z from "zod"
import type { Access, Link, ToolMode } from "../access.js"
import { callOperation, operations } from "../api/openapi.js"
import { needsApproval, requestApproval } from "../approvals.js"
import { callNativeTool, nativeTools } from "../native/index.js"
import {
  currentValue,
  logAccess,
  pick,
  type Reachable,
  reachableSecrets,
} from "../secrets/store.js"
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
        "List the versioned Agent Skills stored in keyhall that you may read: slug, active version, available versions, description, supporting file paths and MCP URI. Skill instructions are not included; call keyhall__get_skill to load one.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: GET_SKILL,
      description:
        "Read a versioned Agent Skill (SKILL.md) or one of its supporting files from keyhall. Omit version for the active version, or pass a specific version (e.g. '1.0'). Omit file for SKILL.md, or pass a relative file path from keyhall__list_skills.",
      inputSchema: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Skill slug from keyhall__list_skills",
          },
          ...project,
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
        required: ["slug"],
      },
      annotations: { readOnlyHint: true },
    },
  ]
}

function callSkillTool(
  name: string,
  args: Record<string, unknown> | undefined,
  skills: ReachableSkill[],
  multi: boolean
): CallToolResult {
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
  if (name === LIST_SKILLS)
    return text(
      skills.map((item) => {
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
      })
    )
  const slug = String(args?.slug ?? "").trim()
  const projectSlug = args?.project ? String(args.project).trim() : undefined
  const found = skills.filter(
    (item) =>
      item.skill.slug === slug &&
      (!projectSlug || item.project.slug === projectSlug)
  )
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

  const requestedFile = args?.file
    ? String(args.file).trim().replace(/^\/+/, "")
    : undefined
  if (!requestedFile || requestedFile === "SKILL.md")
    return text(renderSkillMd(item.skill.slug, ver))
  const file = ver.files.find((f) => f.path === requestedFile)
  if (!file)
    return text(
      `file ${requestedFile} not found in skill ${slug} v${ver.version} (available: ${ver.files.map((f) => f.path).join(", ") || "none"})`,
      true
    )
  return text(file.content)
}

// Every tool the token reaches, with the names consumers call. full keeps long names whole
// (Code Mode passes them inside code, where the client's 64-character limit doesn't apply).
async function catalog(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  full = false
): Promise<Tool[]> {
  const results = await Promise.allSettled(
    access.links
      .filter((l) => l.conn.status === "connected")
      .map(async (link) =>
        (await upstreamTools(link))
          .filter((t) => allowed(link.allowedTools, t.name))
          .map(
            (t): Tool => ({
              ...t,
              // Tells the agent up front, so it can warn the person or plan around the wait.
              ...(needsApproval(link, t.name) && {
                description:
                  `[Needs approval in keyhall: each call waits for an admin.] ${t.description ?? ""}`.trim(),
              }),
              name: full
                ? `${link.prefix}${t.name}`
                : exposedName(link.prefix, t.name),
            })
          )
      )
  )
  const tools: Tool[] = []
  if (agentSecrets.length)
    tools.push(
      ...secretTools(new Set(agentSecrets.map((r) => r.project.id)).size > 1)
    )
  if (skills.length)
    tools.push(...skillTools(isMultiProjectTarget(access.target)))
  for (const r of results) {
    if (r.status === "fulfilled") tools.push(...r.value)
    else console.error("upstream failed on tools/list:", r.reason)
  }
  return tools
}

async function callTool(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  name: string,
  args: Record<string, unknown> | undefined,
  nested = false
): Promise<CallToolResult> {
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
      invokeTool(access, agentSecrets, skills, name, args, link, report)
  )
}

async function invokeTool(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  name: string,
  args: Record<string, unknown> | undefined,
  link: Link | undefined,
  report: (status: "denied" | "error", message: string) => void
): Promise<CallToolResult> {
  function deny() {
    report("denied", "Tool not allowed")
    return denied(name)
  }
  if (agentSecrets.length && (name === LIST_SECRETS || name === GET_SECRET))
    return callSecretTool(
      name,
      args,
      agentSecrets,
      `token ${access.token.name}`
    )
  if (skills.length && (name === LIST_SKILLS || name === GET_SKILL))
    return callSkillTool(
      name,
      args,
      skills,
      isMultiProjectTarget(access.target)
    )
  if (!link) return deny()
  let tool = name.slice(link.prefix.length)
  if (`${link.prefix}${tool}`.length >= MAX_NAME) {
    // It may be a shortened name: find the original with the same rule.
    const match = (await upstreamTools(link)).find(
      (t) => exposedName(link.prefix, t.name) === name
    )
    if (match) tool = match.name
  }
  if (!allowed(link.allowedTools, tool)) return deny()
  if (needsApproval(link, tool)) {
    const outcome = await requestApproval(access, link, tool, name, args)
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
            text: `This call to ${name} is waiting for an admin's approval in the keyhall panel (request ${outcome.id}, valid 15 minutes). Tell the person, then repeat exactly the same call once it's approved.`,
          },
        ],
        isError: true,
      }
    }
  }

  if (link.conn.kind === "api") {
    const op = operations(link.conn).find((o) => o.name === tool)
    if (!op) return deny()
    return callOperation(link.conn, op, args)
  }
  if (link.conn.kind === "native") return callNativeTool(link.conn, tool, args)
  return withUpstream(
    link.conn,
    (client) =>
      client.callTool({
        name: tool,
        arguments: args,
      }) as Promise<CallToolResult>
  )
}

function registerSkillHandlers(
  server: Server,
  access: Access,
  skills: ReachableSkill[],
  multi: boolean
) {
  server.setRequestHandler(ListSkillsRequestSchema, (req) =>
    auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      () => {
        const entries = skills.map((item) =>
          buildMcpSkillEntry(item, item.active, multi)
        )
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
  )

  server.setRequestHandler(GetSkillRequestSchema, (req) =>
    auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      () => {
        const { uri } = req.params
        const match = resolveSkillUri(skills, multi, uri)
        if (match?.relPath !== "SKILL.md")
          throw new McpError(
            ErrorCode.InvalidParams,
            `No skill is served at ${uri}`
          )
        const entry = buildMcpSkillEntry(
          match.item,
          match.version,
          multi,
          match.pinned ? match.version.version : undefined
        )
        return {
          resultType: "complete" as const,
          skill: entry,
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  )

  server.setRequestHandler(ListResourcesRequestSchema, (req) =>
    auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      () => {
        const all = skills.flatMap((item) => {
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
        const page = paginate(all, req.params?.cursor)
        return {
          resources: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        }
      }
    )
  )

  server.setRequestHandler(ReadResourceRequestSchema, (req) =>
    auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      () => {
        const { uri } = req.params
        const file = readSkillFile(skills, multi, uri)
        if (!file)
          throw new McpError(
            ErrorCode.InvalidParams,
            `No resource is served at ${uri}`
          )
        return {
          resultType: "complete" as const,
          contents: [file],
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  )

  server.setRequestHandler(ReadResourceDirectoryRequestSchema, (req) =>
    auditMcp(
      access,
      { tool: req.method, mode: "skills", args: req.params },
      () => {
        const { uri, cursor } = req.params
        const children = readSkillDirectory(skills, multi, uri)
        if (!children)
          throw new McpError(
            ErrorCode.InvalidParams,
            `${uri} is not a directory resource`
          )
        const page = paginate(children, cursor)
        return {
          resultType: "complete" as const,
          resources: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          ttlMs: SKILL_CACHE_TTL_MS,
          cacheScope: "private" as const,
        }
      }
    )
  )
}

function buildServer(
  access: Access,
  agentSecrets: Reachable[],
  skills: ReachableSkill[],
  mode: ToolMode
) {
  const server = new Server(
    { name: "keyhall", version: "0.3.1" },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": {
            directoryRead: true,
          },
        },
      },
    }
  )

  registerSkillHandlers(
    server,
    access,
    skills,
    isMultiProjectTarget(access.target)
  )

  if (mode === "code") {
    const ctx = {
      catalog: () => catalog(access, agentSecrets, skills, true),
      call: (name: string, args: Record<string, unknown> | undefined) =>
        callTool(access, agentSecrets, skills, name, args, true),
      connections: access.links
        .filter((l) => l.conn.status === "connected")
        .map((l) => ({ prefix: l.prefix, name: l.conn.name })),
      secrets: agentSecrets.length > 0,
      skills: skills.length > 0,
    }
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: codeModeTools(ctx),
    }))
    server.setRequestHandler(CallToolRequestSchema, (req) =>
      auditTool(
        access,
        { tool: req.params.name, mode: "code", args: req.params.arguments },
        () => callCodeMode(ctx, req.params.name, req.params.arguments)
      )
    )
    return server
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await catalog(access, agentSecrets, skills),
  }))
  server.setRequestHandler(CallToolRequestSchema, (req) =>
    callTool(
      access,
      agentSecrets,
      skills,
      req.params.name,
      req.params.arguments
    )
  )
  return server
}

// Stateless mode: one server and one transport per request, as in the SDK's official example.
export async function handleMcp(access: Access, req: Request) {
  const [allSecrets, skills] = await Promise.all([
    reachableSecrets(access.target),
    reachableSkills(access.target),
  ])
  const agentSecrets = allSecrets.filter((r) => r.secret.agentAccess)
  const server = buildServer(access, agentSecrets, skills, access.mode)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  return transport.handleRequest(req)
}
