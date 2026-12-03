import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { eq, inArray } from "drizzle-orm"
import * as z from "zod"
import type { AdminMcpAccess } from "../access.js"
import { type AdminAction, requestAdminApproval } from "../approvals.js"
import { catalogEntry, publicCatalog } from "../catalog.js"
import { db } from "../db/index.js"
import { project, scope, scopeConnection } from "../db/schema.js"
import { notifyCredentialsNeeded } from "../notifications.js"
import {
  asRef,
  asSchemeRef,
  badRefs,
  connectConnection,
  connectionNeedsCredentials,
  connectionSlug,
  createConnection,
  createPendingConnection,
  deleteConnection,
  getConnection,
  httpUrl,
  listConnections,
  listConnectionTools,
  refError,
  remoteHeaders,
  ServiceError,
} from "../services/connections.js"
import {
  getScope,
  outOfReach,
  updateScopeConnections,
} from "../services/scopes.js"
import { approvalTiming } from "../settings.js"
import { assertSafeCustomUrl, SsrfError } from "./admin-ssrf.js"
import { auditAdminTool } from "./audit.js"
import { stdioAllowed } from "./stdio.js"

const ADMIN_TOOLS: Tool[] = [
  {
    name: "admin__list_projects",
    description:
      "List projects reachable by this Admin MCP token (id, slug, name, orgId).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "admin__list_catalog",
    description:
      "Search the KeyHall connection catalog by optional query and category.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional text filter matching slug, name, or tagline",
        },
        category: {
          type: "string",
          description:
            "Optional category filter (productivity, dev, infra, data, search, design)",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "admin__list_connections",
    description:
      "List sanitized connections within the token's reachable organization or project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description:
            "Optional project ID filter (must be within token scope)",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "admin__list_scopes",
    description:
      "List scopes reachable by this token along with their connections and allowedTools.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description:
            "Optional project ID filter (must be within token scope)",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "admin__create_connection",
    description:
      "Create a connection from the catalog (kind: 'mcp'), a custom remote MCP/API URL (SSRF-checked), or a local stdio MCP server (when enabled). Credentials must always use {{secret:NAME}} vault references — never pass plaintext secrets.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        slug: {
          type: "string",
          description: "Lowercase alphanumeric/hyphen identifier",
        },
        name: { type: "string" },
        fromCatalog: {
          type: "string",
          description: "Optional catalog entry slug",
        },
        kind: {
          type: "string",
          enum: ["mcp", "api", "stdio"],
          description: "Connection kind ('mcp', 'api', or 'stdio')",
        },
        url: {
          type: "string",
          description:
            "Remote endpoint URL (required for custom 'mcp' and 'api'; must be https: and non-private)",
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Optional MCP headers; every value must reference a vault secret ({{secret:NAME}} or 'Bearer {{secret:NAME}}')",
        },
        specUrl: {
          type: "string",
          description: "OpenAPI 3 spec URL for kind: 'api'",
        },
        authHeader: {
          type: "string",
          description:
            "Auth header name for kind: 'api' (default: Authorization)",
        },
        authPrefix: {
          type: "string",
          description:
            "Auth header prefix for kind: 'api' (default: 'Bearer ')",
        },
        secretRef: {
          type: "string",
          description:
            "Vault reference for kind: 'api' (must be {{secret:NAME}})",
        },
        command: {
          type: "string",
          description: "Executable command for kind: 'stdio'",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments for kind: 'stdio'",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Environment variables for kind: 'stdio'; sensitive values must use {{secret:NAME}}",
        },
        credentialsPending: {
          type: "boolean",
          description:
            "When true, creates the connection in pending status without credentials and returns setupUrl for out-of-band admin entry in the panel.",
        },
        notify: {
          type: "boolean",
          description:
            "When credentialsPending is true, sends a connection.credentials_needed notification to enabled channels (default: true for provisioner, false for direct).",
        },
      },
      required: ["projectId", "slug", "name"],
    },
  },
  {
    name: "admin__validate_connection",
    description:
      "Validate and connect a connection. Returns connected (with toolsCount), authorize (with authorizationUrl), awaiting_credentials (with setupUrl), or error.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
      },
      required: ["connectionId"],
    },
  },
  {
    name: "admin__list_connection_tools",
    description:
      "List the tools exposed by a reachable connection (name, description, inputSchema).",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
      },
      required: ["connectionId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "admin__update_scope_connections",
    description:
      "Replace the connections and per-connection allowedTools of a reachable scope (preserving its secrets and skills).",
    inputSchema: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
        connections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              connectionId: { type: "string" },
              allowedTools: {
                type: ["array", "null"],
                items: { type: "string" },
              },
            },
            required: ["connectionId", "allowedTools"],
          },
        },
      },
      required: ["scopeId", "connections"],
    },
  },
  {
    name: "admin__delete_connection",
    description:
      "Delete a reachable connection (stopping its stdio process if running).",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
      },
      required: ["connectionId"],
    },
  },
]

const jsonResult = (value: unknown, isError = false): CallToolResult => ({
  ...(isError ? { isError: true } : {}),
  content: [
    {
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value),
    },
  ],
})

const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "invalid environment variable name")

const createArgsSchema = z.object({
  projectId: z.string().min(1),
  slug: connectionSlug,
  name: z.string().trim().min(1),
  fromCatalog: z.string().trim().min(1).optional(),
  kind: z.string().optional(),
  url: httpUrl.optional(),
  headers: remoteHeaders
    .refine((h) => Object.values(h).every(Boolean), "header without a value")
    .optional(),
  specUrl: httpUrl.optional(),
  authHeader: z.string().min(1).optional(),
  authPrefix: z.string().optional(),
  secretRef: z.string().trim().optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(envName, z.string()).optional(),
  credentialsPending: z.boolean().default(false),
  notify: z.boolean().optional(),
  // Explicitly reject plaintext secret or approvalTools fields if passed.
  secret: z.unknown().optional(),
  approvalTools: z.unknown().optional(),
  approvalRules: z.unknown().optional(),
})

const updateScopeArgsSchema = z.object({
  scopeId: z.string().min(1),
  connections: z.array(
    z.object({
      connectionId: z.string().min(1),
      allowedTools: z.array(z.string().min(1)).nullable(),
    })
  ),
})

const SENSITIVE_ENV_KEY =
  /key|token|secret|pass|pwd|auth|cred|private|cookie|jwt|api/i
const SECRET_LIKE_VALUE =
  /^(bearer\s+|basic\s+|(sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza|AKIA)[-_A-Za-z0-9])/i

function findPlaintextEnvKeys(env: Record<string, string>): string[] {
  const bad: string[] = []
  for (const [k, v] of Object.entries(env)) {
    if (!v) continue
    if (asRef(v)) continue
    if (SENSITIVE_ENV_KEY.test(k) || SECRET_LIKE_VALUE.test(v.trim())) {
      bad.push(k)
    }
  }
  return bad
}

const panelUrl = () =>
  (process.env.BETTER_AUTH_URL ?? "http://localhost:8787").replace(/\/+$/, "")

const setupUrlFor = (connectionId: string) =>
  `${panelUrl()}/#connections?setup=${connectionId}`

function isTrustedCatalogMcpUrl(
  plugin: string | null | undefined,
  url: string
): boolean {
  if (!plugin) return false
  const entry = catalogEntry(plugin)
  if (entry?.connect.kind !== "mcp") return false
  if (url === entry.connect.url) return true
  if ("key" in entry.connect && entry.connect.key?.endpoint === url) return true
  return false
}

async function reachableProjects(access: AdminMcpAccess) {
  if (access.target.kind === "project") return [access.target.project]
  return db
    .select()
    .from(project)
    .where(eq(project.orgId, access.target.org.id))
    .orderBy(project.name)
}

async function assertProjectInScope(access: AdminMcpAccess, projectId: string) {
  const allowed = await reachableProjects(access)
  return allowed.find((p) => p.id === projectId)
}

async function loadReachableConnection(
  access: AdminMcpAccess,
  connectionId: string
) {
  const conn = await getConnection(connectionId)
  if (!conn?.projectId) return undefined
  const proj = await assertProjectInScope(access, conn.projectId)
  if (!proj) return undefined
  return { conn, project: proj }
}

function needsAdminApproval(
  access: AdminMcpAccess,
  action: AdminAction
): boolean {
  if (action === "create_stdio") return true
  return access.policy === "provisioner"
}

async function gateAdminAction(
  access: AdminMcpAccess,
  report: (status: "denied" | "error", message?: string) => void,
  opts: {
    action: AdminAction
    exposedName: string
    projectId: string
    projectName: string
    connectionId?: string | null
    targetLabel?: string
    callArgs: unknown
    displayArgs?: unknown
  }
): Promise<CallToolResult | null> {
  if (!needsAdminApproval(access, opts.action)) return null
  const deadline = Date.now() + approvalTiming().waitSeconds * 1000
  const outcome = await requestAdminApproval(access, {
    action: opts.action,
    exposedName: opts.exposedName,
    projectId: opts.projectId,
    projectName: opts.projectName,
    connectionId: opts.connectionId,
    targetLabel: opts.targetLabel,
    args: opts.callArgs,
    displayArgs: opts.displayArgs,
    deadline,
  })
  if (outcome.status === "denied") {
    report("denied", `Admin denied ${opts.action}`)
    return jsonResult(
      {
        status: "denied",
        action: opts.action,
        by: outcome.by,
        message: `An admin denied this ${opts.action} action${outcome.by ? ` (${outcome.by})` : ""}. Do not retry unless asked.`,
      },
      true
    )
  }
  if (outcome.status === "pending") {
    report("error", `Waiting for admin approval (${outcome.id})`)
    return jsonResult(
      {
        status: "approval_required",
        approvalId: outcome.id,
        action: opts.action,
        message: `This ${opts.action} action requires human approval in the keyhall panel (request ${outcome.id}). Tell the admin, then repeat the exact same call once approved.`,
      },
      true
    )
  }
  return null
}

async function handleAdminTool(
  access: AdminMcpAccess,
  name: string,
  rawArgs: Record<string, unknown> | undefined
): Promise<CallToolResult> {
  const args = rawArgs ?? {}
  return auditAdminTool(
    access,
    { tool: name, args },
    async (report, setTarget) => {
      const deny = (message: string) => {
        report("denied", message)
        return jsonResult(message, true)
      }
      const fail = (message: string) => {
        report("error", message)
        return jsonResult(message, true)
      }

      switch (name) {
        case "admin__list_projects": {
          const rows = await reachableProjects(access)
          return jsonResult(
            rows.map((p) => ({
              id: p.id,
              slug: p.slug,
              name: p.name,
              orgId: p.orgId,
            }))
          )
        }

        case "admin__list_catalog": {
          const input = z
            .object({
              query: z.string().trim().optional(),
              category: z.string().trim().optional(),
            })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          const { entries } = publicCatalog(stdioAllowed)
          const q = input.data.query?.toLowerCase()
          const cat = input.data.category?.toLowerCase()
          const filtered = entries.filter((entry) => {
            if (cat && entry.category.toLowerCase() !== cat) return false
            if (!q) return true
            return (
              entry.slug.toLowerCase().includes(q) ||
              entry.name.toLowerCase().includes(q) ||
              entry.tagline.en.toLowerCase().includes(q) ||
              entry.tagline.pt.toLowerCase().includes(q)
            )
          })
          return jsonResult(filtered)
        }

        case "admin__list_connections": {
          const input = z
            .object({ projectId: z.string().min(1).optional() })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          if (input.data.projectId) {
            const proj = await assertProjectInScope(
              access,
              input.data.projectId
            )
            if (!proj)
              return deny("Permission denied: project is outside token scope")
            setTarget({ projectId: proj.id })
            return jsonResult(await listConnections({ projectId: proj.id }))
          }
          if (access.target.kind === "project") {
            setTarget({ projectId: access.target.project.id })
            return jsonResult(
              await listConnections({ projectId: access.target.project.id })
            )
          }
          return jsonResult(
            await listConnections({ orgId: access.target.org.id })
          )
        }

        case "admin__list_scopes": {
          const input = z
            .object({ projectId: z.string().min(1).optional() })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          let rows: (typeof scope.$inferSelect)[]
          if (input.data.projectId) {
            const proj = await assertProjectInScope(
              access,
              input.data.projectId
            )
            if (!proj)
              return deny("Permission denied: project is outside token scope")
            setTarget({ projectId: proj.id })
            rows = await db
              .select()
              .from(scope)
              .where(eq(scope.projectId, proj.id))
              .orderBy(scope.name)
          } else if (access.target.kind === "project") {
            setTarget({ projectId: access.target.project.id })
            rows = await db
              .select()
              .from(scope)
              .where(eq(scope.projectId, access.target.project.id))
              .orderBy(scope.name)
          } else {
            rows = await db
              .select()
              .from(scope)
              .where(eq(scope.orgId, access.target.org.id))
              .orderBy(scope.name)
          }
          const scopeIds = rows.map((s) => s.id)
          const links = scopeIds.length
            ? await db
                .select()
                .from(scopeConnection)
                .where(inArray(scopeConnection.scopeId, scopeIds))
            : []
          return jsonResult(
            rows.map((s) => ({
              id: s.id,
              orgId: s.orgId,
              projectId: s.projectId,
              slug: s.slug,
              name: s.name,
              connections: links
                .filter((l) => l.scopeId === s.id)
                .map((l) => ({
                  connectionId: l.connectionId,
                  allowedTools: l.allowedTools ?? null,
                })),
            }))
          )
        }

        case "admin__create_connection": {
          const parsed = createArgsSchema.safeParse(args)
          if (!parsed.success) return fail(z.prettifyError(parsed.error))
          const input = parsed.data
          if (input.secret !== undefined)
            return fail(
              "Plaintext secrets are not allowed; use secretRef with {{secret:NAME}}"
            )
          if (
            input.approvalTools !== undefined ||
            input.approvalRules !== undefined
          )
            return fail(
              "Modifying approval rules via /mcp/admin is not allowed"
            )
          const proj = await assertProjectInScope(access, input.projectId)
          if (!proj)
            return deny("Permission denied: project is outside token scope")
          setTarget({ projectId: proj.id })

          const catalogMatch = input.fromCatalog
            ? catalogEntry(input.fromCatalog)
            : undefined
          if (input.fromCatalog && !catalogMatch)
            return fail(`Unknown catalog entry: ${input.fromCatalog}`)

          const requestedKind =
            input.kind ??
            (catalogMatch
              ? catalogMatch.connect.kind
              : input.command
                ? "stdio"
                : input.url
                  ? "mcp"
                  : undefined)

          const allowedKinds = input.credentialsPending
            ? ["mcp", "api", "stdio", "native"]
            : ["mcp", "api", "stdio"]

          if (!requestedKind || !allowedKinds.includes(requestedKind)) {
            return fail(
              `Connection kind '${requestedKind ?? "unknown"}' is not allowed via /mcp/admin (allowed: ${allowedKinds.map((k) => `'${k}'`).join(", ")})`
            )
          }

          const shouldNotify = input.notify ?? access.policy === "provisioner"

          const returnPending = (created: {
            connection: ReturnType<
              typeof createPendingConnection
            > extends Promise<infer R>
              ? R extends { connection: infer C }
                ? C
                : never
              : never
            row: {
              id: string
              slug: string
              name: string
              kind: string
              plugin: string | null
            }
          }) => {
            setTarget({
              connectionId: created.row.id,
              connectionSlug: created.row.slug,
            })
            const setupUrl = setupUrlFor(created.row.id)
            if (shouldNotify) {
              notifyCredentialsNeeded({
                connectionId: created.row.id,
                connectionName: created.row.name,
                connectionSlug: created.row.slug,
                projectName: proj.name,
                kind: created.row.kind,
                plugin: created.row.plugin,
                setupUrl,
                tokenName: access.token.name,
                requestedBy: access.token.email,
              })
            }
            return jsonResult({
              connection: created.connection,
              status: "awaiting_credentials",
              setupUrl,
            })
          }

          try {
            if (requestedKind === "native") {
              if (catalogMatch?.connect.kind !== "native")
                return fail(
                  "kind: 'native' requires a catalog native entry with credentialsPending: true"
                )
              const created = await createPendingConnection({
                kind: "native",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                native: catalogMatch.connect.plugin,
                features: catalogMatch.connect.features,
                plugin: catalogMatch.slug,
              })
              return returnPending(created)
            }

            if (requestedKind === "stdio") {
              // Check KEYHALL_ALLOW_STDIO before opening any approval.
              if (!stdioAllowed)
                return fail(
                  "Local stdio connections are disabled (KEYHALL_ALLOW_STDIO=false)"
                )
              if (catalogMatch && catalogMatch.connect.kind !== "stdio")
                return fail(
                  `Catalog entry '${catalogMatch.slug}' is kind '${catalogMatch.connect.kind}', not 'stdio'`
                )
              const command =
                input.command ??
                (catalogMatch?.connect.kind === "stdio"
                  ? catalogMatch.connect.command
                  : undefined)
              if (!command) return fail("command is required for kind: 'stdio'")
              const cmdArgs =
                input.args ??
                (catalogMatch?.connect.kind === "stdio"
                  ? catalogMatch.connect.args
                  : [])
              const env = input.env ?? {}
              const plainKeys = findPlaintextEnvKeys(env)
              if (plainKeys.length)
                return fail(
                  `Plaintext secrets in env are not allowed (${plainKeys.join(", ")}); use {{secret:NAME}} vault references`
                )
              const missing = badRefs(Object.values(env), proj.id)
              if (missing.length) return fail(refError(missing))

              const blocked = await gateAdminAction(access, report, {
                action: "create_stdio",
                exposedName: name,
                projectId: proj.id,
                projectName: proj.name,
                callArgs: args,
                displayArgs: {
                  projectId: proj.id,
                  slug: input.slug,
                  name: input.name,
                  kind: "stdio",
                  command,
                  args: cmdArgs,
                  env,
                  ...(catalogMatch ? { fromCatalog: catalogMatch.slug } : {}),
                  ...(input.credentialsPending
                    ? { credentialsPending: true }
                    : {}),
                },
              })
              if (blocked) return blocked

              if (input.credentialsPending) {
                const created = await createPendingConnection({
                  kind: "stdio",
                  projectId: proj.id,
                  slug: input.slug,
                  name: input.name,
                  command,
                  args: cmdArgs,
                  env,
                  plugin: catalogMatch?.slug,
                })
                return returnPending(created)
              }

              const created = await createConnection({
                kind: "stdio",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                command,
                args: cmdArgs,
                env,
                plugin: catalogMatch?.slug,
              })
              setTarget({
                connectionId: created.row.id,
                connectionSlug: created.row.slug,
              })
              return jsonResult({
                connection: created.connection,
                connectResult: created.connectResult ?? {
                  status: created.connection.status,
                },
              })
            }

            if (requestedKind === "api") {
              if (input.fromCatalog)
                return fail(
                  "fromCatalog is only supported for 'mcp', 'stdio', or 'native'"
                )
              if (!input.url) return fail("url is required for kind: 'api'")

              let secretRef: string | null = null
              if (!input.credentialsPending) {
                secretRef = asRef(input.secretRef)
                if (!secretRef)
                  return fail(
                    "secretRef must be a vault reference in the form {{secret:NAME}}"
                  )
                const missing = badRefs([secretRef], proj.id)
                if (missing.length) return fail(refError(missing))
              } else if (input.secretRef) {
                secretRef = asRef(input.secretRef)
                if (!secretRef)
                  return fail(
                    "secretRef must be a vault reference in the form {{secret:NAME}}"
                  )
              }

              // SSRF protection runs before opening any approval or connecting.
              await assertSafeCustomUrl(input.url)
              if (input.specUrl) await assertSafeCustomUrl(input.specUrl)

              const blocked = await gateAdminAction(access, report, {
                action: "create_custom_url",
                exposedName: name,
                projectId: proj.id,
                projectName: proj.name,
                callArgs: args,
                displayArgs: {
                  projectId: proj.id,
                  slug: input.slug,
                  name: input.name,
                  kind: "api",
                  url: input.url,
                  ...(input.specUrl ? { specUrl: input.specUrl } : {}),
                  authHeader: input.authHeader ?? "Authorization",
                  authPrefix: input.authPrefix ?? "Bearer ",
                  ...(secretRef ? { secretRef } : {}),
                  ...(input.credentialsPending
                    ? { credentialsPending: true }
                    : {}),
                },
              })
              if (blocked) return blocked

              if (input.credentialsPending) {
                const created = await createPendingConnection({
                  kind: "api",
                  projectId: proj.id,
                  slug: input.slug,
                  name: input.name,
                  url: input.url,
                  specUrl: input.specUrl,
                  authHeader: input.authHeader ?? "Authorization",
                  authPrefix: input.authPrefix ?? "Bearer ",
                })
                return returnPending(created)
              }

              const created = await createConnection({
                kind: "api",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                url: input.url,
                specUrl: input.specUrl,
                authHeader: input.authHeader ?? "Authorization",
                authPrefix: input.authPrefix ?? "Bearer ",
                secret: secretRef ?? "",
              })
              setTarget({
                connectionId: created.row.id,
                connectionSlug: created.row.slug,
              })
              return jsonResult({
                connection: created.connection,
                connectResult: created.connectResult ?? {
                  status: created.connection.status,
                },
              })
            }

            // kind === "mcp" (either safe catalog entry or custom URL)
            const headers = input.headers ?? {}
            for (const [headerKey, headerValue] of Object.entries(headers)) {
              if (!asSchemeRef(headerValue)) {
                return fail(
                  `Header '${headerKey}' must use a vault reference ({{secret:NAME}} or 'Bearer {{secret:NAME}}'); plaintext secrets are not allowed`
                )
              }
            }
            const missingRefs = badRefs(Object.values(headers), proj.id)
            if (missingRefs.length) return fail(refError(missingRefs))

            if (catalogMatch) {
              if (catalogMatch.connect.kind !== "mcp")
                return fail(
                  `Catalog entry '${catalogMatch.slug}' is kind '${catalogMatch.connect.kind}', not 'mcp'`
                )
              const hasKeyHeaders = Object.keys(headers).length > 0
              const catalogUrl =
                hasKeyHeaders &&
                "key" in catalogMatch.connect &&
                catalogMatch.connect.key?.endpoint
                  ? catalogMatch.connect.key.endpoint
                  : catalogMatch.connect.url
              const targetUrl = input.url ?? catalogUrl
              const isCustomOverride =
                targetUrl !== catalogUrl &&
                targetUrl !== catalogMatch.connect.url

              if (isCustomOverride) {
                await assertSafeCustomUrl(targetUrl)
                const blocked = await gateAdminAction(access, report, {
                  action: "create_custom_url",
                  exposedName: name,
                  projectId: proj.id,
                  projectName: proj.name,
                  callArgs: args,
                  displayArgs: {
                    projectId: proj.id,
                    slug: input.slug,
                    name: input.name,
                    kind: "mcp",
                    url: targetUrl,
                    fromCatalog: catalogMatch.slug,
                    headers,
                    ...(input.credentialsPending
                      ? { credentialsPending: true }
                      : {}),
                  },
                })
                if (blocked) return blocked
              }

              if (input.credentialsPending) {
                const created = await createPendingConnection({
                  kind: "mcp",
                  projectId: proj.id,
                  slug: input.slug,
                  name: input.name,
                  plugin: isCustomOverride ? undefined : catalogMatch.slug,
                  url: targetUrl,
                  headers,
                })
                return returnPending(created)
              }

              const created = await createConnection({
                kind: "mcp",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                plugin: isCustomOverride ? undefined : catalogMatch.slug,
                url: targetUrl,
                headers,
              })
              setTarget({
                connectionId: created.row.id,
                connectionSlug: created.row.slug,
              })
              return jsonResult({
                connection: created.connection,
                connectResult: created.connectResult ?? {
                  status: created.connection.status,
                },
              })
            }

            // Custom MCP URL (outside catalog)
            if (!input.url)
              return fail("url or fromCatalog is required for kind: 'mcp'")
            await assertSafeCustomUrl(input.url)

            const blocked = await gateAdminAction(access, report, {
              action: "create_custom_url",
              exposedName: name,
              projectId: proj.id,
              projectName: proj.name,
              callArgs: args,
              displayArgs: {
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                kind: "mcp",
                url: input.url,
                headers,
                ...(input.credentialsPending
                  ? { credentialsPending: true }
                  : {}),
              },
            })
            if (blocked) return blocked

            if (input.credentialsPending) {
              const created = await createPendingConnection({
                kind: "mcp",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                url: input.url,
                headers,
              })
              return returnPending(created)
            }

            const created = await createConnection({
              kind: "mcp",
              projectId: proj.id,
              slug: input.slug,
              name: input.name,
              url: input.url,
              headers,
            })
            setTarget({
              connectionId: created.row.id,
              connectionSlug: created.row.slug,
            })
            return jsonResult({
              connection: created.connection,
              connectResult: created.connectResult ?? {
                status: created.connection.status,
              },
            })
          } catch (err) {
            if (err instanceof SsrfError) return fail(err.message)
            if (err instanceof ServiceError) return fail(err.message)
            return fail(err instanceof Error ? err.message : String(err))
          }
        }

        case "admin__validate_connection": {
          const input = z
            .object({ connectionId: z.string().min(1) })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          const found = await loadReachableConnection(
            access,
            input.data.connectionId
          )
          if (!found)
            return deny(
              "Permission denied: connection not found or outside token scope"
            )
          setTarget({
            projectId: found.project.id,
            connectionId: found.conn.id,
            connectionSlug: found.conn.slug,
          })
          // If required credentials are still missing, return structured handoff status instead of generic error.
          if (connectionNeedsCredentials(found.conn)) {
            return jsonResult({
              status: "awaiting_credentials",
              setupUrl: setupUrlFor(found.conn.id),
            })
          }
          // Enforce anti-SSRF on custom URLs before connecting too.
          try {
            if (found.conn.kind === "api") {
              await assertSafeCustomUrl(found.conn.url)
              if (found.conn.specUrl)
                await assertSafeCustomUrl(found.conn.specUrl)
            } else if (
              found.conn.kind === "mcp" &&
              !isTrustedCatalogMcpUrl(found.conn.plugin, found.conn.url)
            ) {
              await assertSafeCustomUrl(found.conn.url)
            }
          } catch (err) {
            if (err instanceof SsrfError) return fail(err.message)
            return fail(err instanceof Error ? err.message : String(err))
          }
          const result = await connectConnection(found.conn)
          if (result.status === "connected") {
            const fresh = (await getConnection(found.conn.id)) ?? found.conn
            let toolsCount: number | undefined
            try {
              toolsCount = (await listConnectionTools(fresh)).length
            } catch {
              // Optional count if tool listing fails after connection check.
            }
            return jsonResult({
              status: "connected",
              ...(toolsCount !== undefined ? { toolsCount } : {}),
            })
          }
          return jsonResult(result)
        }

        case "admin__list_connection_tools": {
          const input = z
            .object({ connectionId: z.string().min(1) })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          const found = await loadReachableConnection(
            access,
            input.data.connectionId
          )
          if (!found)
            return deny(
              "Permission denied: connection not found or outside token scope"
            )
          setTarget({
            projectId: found.project.id,
            connectionId: found.conn.id,
            connectionSlug: found.conn.slug,
          })
          try {
            const tools = await listConnectionTools(found.conn)
            return jsonResult({ tools })
          } catch (err) {
            return fail(err instanceof Error ? err.message : String(err))
          }
        }

        case "admin__update_scope_connections": {
          const parsed = updateScopeArgsSchema.safeParse(args)
          if (!parsed.success) return fail(z.prettifyError(parsed.error))
          const { scopeId, connections } = parsed.data
          const targetScope = await getScope(scopeId)
          if (!targetScope)
            return deny(
              "Permission denied: scope not found or outside token scope"
            )

          // Verify scope belongs to token's reachable org/project.
          let targetProject: typeof project.$inferSelect | undefined
          if (access.target.kind === "project") {
            if (targetScope.projectId !== access.target.project.id)
              return deny("Permission denied: scope is outside token scope")
            targetProject = access.target.project
          } else {
            if (targetScope.orgId !== access.target.org.id)
              return deny("Permission denied: scope is outside token scope")
            const projects = await reachableProjects(access)
            targetProject = targetScope.projectId
              ? projects.find((p) => p.id === targetScope.projectId)
              : projects[0]
          }
          if (!targetProject)
            return fail("Unable to resolve target project for scope")
          setTarget({ projectId: targetProject.id })

          const connectionIds = connections.map((c) => c.connectionId)
          if (new Set(connectionIds).size !== connectionIds.length)
            return fail("duplicate connectionId in connections")
          const bad = await outOfReach(
            targetScope.orgId ?? "",
            targetScope.projectId,
            connectionIds
          )
          if (bad.length) return fail("connections outside the scope's project")

          // Build a human-readable diff for approval review.
          const currentLinks = await db
            .select()
            .from(scopeConnection)
            .where(eq(scopeConnection.scopeId, targetScope.id))
          const currentMap = new Map(
            currentLinks.map((l) => [l.connectionId, l.allowedTools ?? null])
          )
          const nextMap = new Map(
            connections.map((c) => [c.connectionId, c.allowedTools])
          )
          const added = connections.filter(
            (c) => !currentMap.has(c.connectionId)
          )
          const removed = currentLinks
            .filter((l) => !nextMap.has(l.connectionId))
            .map((l) => ({
              connectionId: l.connectionId,
              allowedTools: l.allowedTools ?? null,
            }))
          const changed = connections
            .filter(
              (c) =>
                currentMap.has(c.connectionId) &&
                JSON.stringify(currentMap.get(c.connectionId)) !==
                  JSON.stringify(c.allowedTools)
            )
            .map((c) => ({
              connectionId: c.connectionId,
              before: currentMap.get(c.connectionId) ?? null,
              after: c.allowedTools,
            }))

          const blocked = await gateAdminAction(access, report, {
            action: "update_scope",
            exposedName: name,
            projectId: targetProject.id,
            projectName: targetProject.name,
            targetLabel: `Scope ${targetScope.name} · ${targetProject.name}`,
            callArgs: args,
            displayArgs: {
              scopeId: targetScope.id,
              scopeSlug: targetScope.slug,
              scopeName: targetScope.name,
              connections,
              diff: { added, removed, changed },
            },
          })
          if (blocked) return blocked

          try {
            const allowedTools = Object.fromEntries(
              connections.map((c) => [c.connectionId, c.allowedTools])
            )
            const updated = await updateScopeConnections(targetScope.id, {
              connectionIds,
              allowedTools,
            })
            return jsonResult({
              scopeId: updated.scope.id,
              connections: updated.connections,
            })
          } catch (err) {
            if (err instanceof ServiceError) return fail(err.message)
            return fail(err instanceof Error ? err.message : String(err))
          }
        }

        case "admin__delete_connection": {
          const input = z
            .object({ connectionId: z.string().min(1) })
            .safeParse(args)
          if (!input.success) return fail(z.prettifyError(input.error))
          const found = await loadReachableConnection(
            access,
            input.data.connectionId
          )
          if (!found)
            return deny(
              "Permission denied: connection not found or outside token scope"
            )
          setTarget({
            projectId: found.project.id,
            connectionId: found.conn.id,
            connectionSlug: found.conn.slug,
          })

          const blocked = await gateAdminAction(access, report, {
            action: "delete_connection",
            exposedName: name,
            projectId: found.project.id,
            projectName: found.project.name,
            // Keep connectionId null so ON DELETE CASCADE does not wipe the approval history row.
            connectionId: null,
            targetLabel: `${found.conn.name} · ${found.project.name}`,
            callArgs: args,
            displayArgs: {
              connectionId: found.conn.id,
              slug: found.conn.slug,
              name: found.conn.name,
              kind: found.conn.kind,
              url: found.conn.url,
            },
          })
          if (blocked) return blocked

          await deleteConnection(found.conn.id)
          return jsonResult({
            deleted: true,
            connectionId: found.conn.id,
            slug: found.conn.slug,
          })
        }

        default:
          return deny(`Unknown admin tool: ${name}`)
      }
    }
  )
}

export async function handleAdminMcp(access: AdminMcpAccess, req: Request) {
  const server = new Server(
    { name: "keyhall-admin", version: "0.4.0" },
    { capabilities: { tools: {} } }
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ADMIN_TOOLS,
  }))
  server.setRequestHandler(CallToolRequestSchema, (req) =>
    handleAdminTool(access, req.params.name, req.params.arguments)
  )
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  return transport.handleRequest(req)
}
