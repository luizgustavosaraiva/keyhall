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
import { catalogEntry, publicCatalog } from "../catalog.js"
import { db } from "../db/index.js"
import { project, scope, scopeConnection } from "../db/schema.js"
import {
  asRef,
  asSchemeRef,
  connectConnection,
  connectionSlug,
  createConnection,
  getConnection,
  httpUrl,
  listConnections,
  listConnectionTools,
  remoteHeaders,
  ServiceError,
} from "../services/connections.js"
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
      "Create a connection from the catalog (kind: 'mcp') or an OpenAPI HTTP API (kind: 'api') using {{secret:NAME}} vault references only. Never pass plaintext secrets.",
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
          description: "Catalog entry slug (required for kind: 'mcp')",
        },
        kind: {
          type: "string",
          enum: ["mcp", "api"],
          description: "Connection kind ('mcp' from catalog, or 'api')",
        },
        url: {
          type: "string",
          description: "Base URL (required for kind: 'api')",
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
      },
      required: ["projectId", "slug", "name"],
    },
  },
  {
    name: "admin__validate_connection",
    description:
      "Validate and connect a connection. Returns connected (with toolsCount), authorize (with authorizationUrl), or error.",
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
  // Explicitly reject plaintext secret fields if passed by a caller.
  secret: z.unknown().optional(),
})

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
          const proj = await assertProjectInScope(access, input.projectId)
          if (!proj)
            return deny("Permission denied: project is outside token scope")
          setTarget({ projectId: proj.id })

          const requestedKind =
            input.kind ?? (input.fromCatalog ? "mcp" : undefined)
          if (requestedKind !== "mcp" && requestedKind !== "api") {
            return fail(
              `Connection kind '${requestedKind ?? "unknown"}' is not allowed via /mcp/admin in P6.1 (allowed: catalog 'mcp' or 'api' with vault references)`
            )
          }

          try {
            if (requestedKind === "api") {
              if (input.fromCatalog)
                return fail("fromCatalog is only supported for kind: 'mcp'")
              if (!input.url) return fail("url is required for kind: 'api'")
              const secretRef = asRef(input.secretRef)
              if (!secretRef)
                return fail(
                  "secretRef must be a vault reference in the form {{secret:NAME}}"
                )
              const created = await createConnection({
                kind: "api",
                projectId: proj.id,
                slug: input.slug,
                name: input.name,
                url: input.url,
                specUrl: input.specUrl,
                authHeader: input.authHeader ?? "Authorization",
                authPrefix: input.authPrefix ?? "Bearer ",
                secret: secretRef,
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

            // kind === "mcp": must come from a catalog entry with connect.kind === "mcp"
            if (!input.fromCatalog)
              return fail(
                "Custom MCP URLs outside the catalog are not allowed in P6.1; provide fromCatalog"
              )
            const entry = catalogEntry(input.fromCatalog)
            if (!entry)
              return fail(`Unknown catalog entry: ${input.fromCatalog}`)
            if (entry.connect.kind !== "mcp")
              return fail(
                `Catalog entry '${entry.slug}' is kind '${entry.connect.kind}', which is not allowed in P6.1`
              )

            const headers = input.headers ?? {}
            for (const [headerKey, headerValue] of Object.entries(headers)) {
              if (!asSchemeRef(headerValue)) {
                return fail(
                  `Header '${headerKey}' must use a vault reference ({{secret:NAME}} or 'Bearer {{secret:NAME}}'); plaintext secrets are not allowed`
                )
              }
            }

            const hasKeyHeaders = Object.keys(headers).length > 0
            const catalogUrl =
              hasKeyHeaders &&
              "key" in entry.connect &&
              entry.connect.key?.endpoint
                ? entry.connect.key.endpoint
                : entry.connect.url
            if (
              input.url &&
              input.url !== catalogUrl &&
              input.url !== entry.connect.url
            )
              return fail(
                "Custom URL does not match the catalog entry URL; custom URLs are not allowed in P6.1"
              )

            const created = await createConnection({
              kind: "mcp",
              projectId: proj.id,
              slug: input.slug,
              name: input.name,
              plugin: entry.slug,
              url: catalogUrl,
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

        default:
          return deny(`Unknown admin tool: ${name}`)
      }
    }
  )
}

export async function handleAdminMcp(access: AdminMcpAccess, req: Request) {
  const server = new Server(
    { name: "keyhall-admin", version: "0.3.1" },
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
