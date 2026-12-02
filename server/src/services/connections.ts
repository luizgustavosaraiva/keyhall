import { randomUUID } from "node:crypto"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { and, eq, inArray } from "drizzle-orm"
import * as z from "zod"
import { fetchSpec, operations, parseSpec } from "../api/openapi.js"
import { rulesFor } from "../approval-rules.js"
import { catalogEntry } from "../catalog.js"
import { decrypt, encrypt } from "../crypto.js"
import { db } from "../db/index.js"
import { connection, project } from "../db/schema.js"
import {
  ConnectionOAuthProvider,
  type StoredClientInfo,
} from "../mcp/oauth-provider.js"
import { stdioAllowed, stopStdio } from "../mcp/stdio.js"
import { hasAuthHeader, withUpstream } from "../mcp/upstream.js"
import { nativeTools, plugins } from "../native/index.js"
import {
  authorizationUrl,
  checkTokens,
  nativeAccount,
  nativeFeatures,
} from "../native/oauth2.js"
import type { NativePlugin } from "../native/types.js"
import { missingRefs } from "../secrets/store.js"

export class ServiceError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string
  ) {
    super(message)
  }
}

// Slugs become tool prefixes and URL parts: no "__" and no uppercase.
export const slug = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "use lowercase letters, numbers and hyphens"
  )

export const httpUrl = z.url({ protocol: /^https?$/ })

// "keyhall" is the prefix of keyhall's own tools (vault).
export const connectionSlug = slug.refine(
  (v) => v !== "keyhall",
  "keyhall is reserved"
)

// {{secret:…}} references that don't exist in the project (or the organization).
export const badRefs = (values: string[], projectId: string) =>
  values.flatMap((v) => missingRefs(v, projectId))
export const refError = (names: string[]) =>
  `secret not found: ${[...new Set(names)].join(", ")}`

// A value that is only a vault reference (may go to the panel; it's not secret).
export const WHOLE_REF = /^\{\{\s*secret:[^}]+\}\}$/
export const asRef = (value: string | undefined) =>
  value && WHOLE_REF.test(value.trim()) ? value.trim() : null

// A header value that is a reference, optionally after an auth scheme ("Bearer {{secret:KEY}}").
export const SCHEME_REF = /^(?:[A-Za-z]+ )?\{\{\s*secret:[^}]+\}\}$/
export const asSchemeRef = (value: string) =>
  SCHEME_REF.test(value.trim()) ? value.trim() : null

// API connection fields that can change later (the key never goes back to the panel).
export const apiFields = z.object({
  authHeader: z.string().min(1).default("Authorization"),
  authPrefix: z.string().default("Bearer "),
  secret: z.string().min(1),
  specUrl: httpUrl.optional(),
  // The spec itself, uploaded as a JSON file: e.g. a trimmed copy with only the routes to expose.
  spec: z.string().max(10_000_000).optional(),
})

// An uploaded spec replaces the URL: it stays as sent until another file or a URL comes.
export function uploadedSpec(data: { spec?: string; specUrl?: string }) {
  if (data.spec === undefined) return {}
  if (data.specUrl)
    throw new Error("send the spec as a URL or as a file, not both")
  const spec = parseSpec(data.spec)
  if (!Object.keys(spec.paths as object).length)
    throw new Error("the spec has no paths")
  return { spec, specUrl: null }
}

// Local MCP server in the mcpServers format (Claude Code, Claude Desktop, Cursor):
// { command, args, env }. env values are encrypted.
export const stdioFields = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
    .default({}),
})

// Native plugin: field values (secret ones may be vault references) and the features on.
export const nativeFields = z.object({
  native: z.string().refine((id) => id in plugins, "unknown native plugin"),
  fields: z.record(z.string(), z.string().trim()).default({}),
  // Taken from the catalog entry when there is one.
  features: z.array(z.string()).default([]),
})

// Features the plugin knows, in its own order.
export const knownFeatures = (plugin: NativePlugin, list: string[]) =>
  plugin.features.map((f) => f.id).filter((id) => list.includes(id))

export const fieldErrors = (
  plugin: NativePlugin,
  values: Record<string, string>
) => plugin.fields.filter((f) => !values[f.name]).map((f) => f.name)

// Display line, e.g. "google · gmail, drive".
export const nativeUrl = (plugin: NativePlugin, features: string[]) =>
  `${plugin.id} · ${features.join(", ")}`

// A catalog entry fixes the features: one service per connection.
export const entryFeatures = (data: { plugin?: string }) => {
  const entry = catalogEntry(data.plugin)
  return entry?.connect.kind === "native" ? entry.connect.features : undefined
}

// Catalog entry the connection came from; unknown slugs are refused.
export const pluginSlug = z
  .string()
  .refine((s) => !!catalogEntry(s), "unknown catalog entry")
  .optional()

// Fixed headers sent to a remote MCP server on every request, e.g. a key in Authorization
// for servers that don't use OAuth. Values are encrypted and may hold vault references.
export const headerName = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "invalid header name")
export const remoteHeaders = z
  .record(headerName, z.string())
  .refine(
    (h) =>
      new Set(Object.keys(h).map((k) => k.toLowerCase())).size ===
      Object.keys(h).length,
    "duplicate header"
  )

// Display line: the command as it would be typed.
export const commandLine = (command: string, args: string[]) =>
  [command, ...args].join(" ")

// Static OAuth client for remote MCP servers that don't support dynamic client registration.
// Values may hold {{secret:…}} vault references.
export const oauthClientInput = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().optional(),
})

export const connectionInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("mcp").default("mcp"),
    projectId: z.string().min(1),
    name: z.string().min(1),
    slug: connectionSlug,
    plugin: pluginSlug,
    url: httpUrl,
    headers: remoteHeaders
      .refine((h) => Object.values(h).every(Boolean), "header without a value")
      .default({}),
    oauthClient: oauthClientInput.optional(),
  }),
  apiFields.extend({
    kind: z.literal("api"),
    projectId: z.string().min(1),
    name: z.string().min(1),
    slug: connectionSlug,
    plugin: pluginSlug,
    url: httpUrl,
  }),
  stdioFields.extend({
    kind: z.literal("stdio"),
    projectId: z.string().min(1),
    name: z.string().min(1),
    slug: connectionSlug,
    plugin: pluginSlug,
  }),
  nativeFields.extend({
    kind: z.literal("native"),
    projectId: z.string().min(1),
    name: z.string().min(1),
    slug: connectionSlug,
    plugin: pluginSlug,
  }),
])

export type ConnectionInput = z.infer<typeof connectionInput>
export type ConnectionRow = typeof connection.$inferSelect

// Stored connection texts that may hold {{secret:…}} references.
export function storedRefs(c: ConnectionRow) {
  if (c.kind === "api") return [decrypt<string>(c.secretEnc) ?? ""]
  const refs = Object.values(decrypt<Record<string, string>>(c.secretEnc) ?? {})
  if (c.kind === "mcp") {
    const client = decrypt<StoredClientInfo>(c.clientInfoEnc)
    if (client?.static) {
      refs.push(client.client_id)
      if (client.client_secret) refs.push(client.client_secret)
    }
  }
  return refs
}

// Remote MCP with a static OAuth client: clientId goes back to the panel; clientSecret only
// when it is a vault reference.
function mcpOAuthPublic(c: ConnectionRow) {
  if (c.kind !== "mcp") return null
  const client = decrypt<StoredClientInfo>(c.clientInfoEnc)
  if (!client?.static) return null
  return {
    clientId: client.client_id,
    clientSecretRef: asRef(client.client_secret),
    hasSecret: !!client.client_secret,
  }
}

// stdio env or remote MCP headers: names, and the values that are only a vault reference.
function namedValues(c: ConnectionRow) {
  const values =
    c.kind === "api" ? {} : (decrypt<Record<string, string>>(c.secretEnc) ?? {})
  return {
    names: Object.keys(values),
    refs: Object.fromEntries(
      Object.entries(values)
        .map(([k, v]) => [k, c.kind === "mcp" ? asSchemeRef(v) : asRef(v)])
        .filter(([, v]) => v)
    ),
  }
}

// Native plugin: values of fields that aren't secret go back to the panel; secret ones only
// when they are a vault reference.
function nativePublic(c: ConnectionRow) {
  if (c.kind !== "native") return null
  const plugin = plugins[c.config?.native ?? ""]
  if (!plugin) return null
  const stored = decrypt<Record<string, string>>(c.secretEnc) ?? {}
  return {
    native: plugin.id,
    fields: Object.fromEntries(
      plugin.fields.map((f) => [
        f.name,
        f.secret ? asRef(stored[f.name]) : (stored[f.name] ?? ""),
      ])
    ),
    features: nativeFeatures(c, plugin),
    account: nativeAccount(c),
  }
}

export const publicConnection = (c: ConnectionRow) => {
  const named = namedValues(c)
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    kind: c.kind,
    projectId: c.projectId,
    url: c.url,
    authHeader: c.authHeader,
    authPrefix: c.authPrefix,
    specUrl: c.specUrl,
    // Where the API's tools come from: a URL fetched on save, or an uploaded file.
    specSource: c.specUrl ? "url" : c.spec ? "file" : null,
    hasSecret: !!c.secretEnc,
    // Vault references aren't secret: they go back to the panel to fill the edit form.
    secretRef:
      c.kind === "api"
        ? asRef(decrypt<string>(c.secretEnc) ?? undefined)
        : null,
    envRefs: c.kind === "stdio" ? named.refs : {},
    command: c.command,
    args: c.args,
    // Variable and header names only; values never go back to the panel.
    envNames: c.kind === "stdio" ? named.names : [],
    headerNames: c.kind === "mcp" ? named.names : [],
    headerRefs: c.kind === "mcp" ? named.refs : {},
    oauthClient: mcpOAuthPublic(c),
    plugin: c.plugin,
    native: nativePublic(c),
    // Tools that wait for an admin's approval on each call.
    approvalTools: c.approvalTools ?? [],
    approvalRules: rulesFor(c),
    status: c.status,
    lastError: c.lastError,
    createdAt: c.createdAt,
  }
}

export type PublicConnection = ReturnType<typeof publicConnection>

export type ConnectResult =
  | { status: "connected" }
  | { status: "authorize"; authorizationUrl: string }
  | { status: "error"; error: string }

export async function getConnection(id: string) {
  const [c] = await db.select().from(connection).where(eq(connection.id, id))
  return c
}

export async function listConnections(filter?: {
  orgId?: string
  projectId?: string
}): Promise<PublicConnection[]> {
  if (filter?.projectId) {
    const rows = await db
      .select()
      .from(connection)
      .where(eq(connection.projectId, filter.projectId))
      .orderBy(connection.name)
    return rows.map(publicConnection)
  }
  if (filter?.orgId) {
    const projects = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.orgId, filter.orgId))
    if (!projects.length) return []
    const rows = await db
      .select()
      .from(connection)
      .where(
        inArray(
          connection.projectId,
          projects.map((p) => p.id)
        )
      )
      .orderBy(connection.name)
    return rows.map(publicConnection)
  }
  const rows = await db.select().from(connection).orderBy(connection.name)
  return rows.map(publicConnection)
}

// API: (re)downloads the spec, if there's a URL. The key is only tested on use.
async function connectApi(conn: ConnectionRow): Promise<ConnectResult> {
  try {
    const spec = conn.specUrl ? await fetchSpec(conn.specUrl) : conn.spec
    await db
      .update(connection)
      .set({ spec, status: "connected", lastError: null })
      .where(eq(connection.id, conn.id))
    return { status: "connected" }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db
      .update(connection)
      .set({ status: "error", lastError: message })
      .where(eq(connection.id, conn.id))
    return { status: "error", error: message }
  }
}

// stdio: starts the process and lists tools to check it answers.
async function connectStdio(conn: ConnectionRow): Promise<ConnectResult> {
  try {
    await withUpstream(conn, (client) => client.listTools())
    await db
      .update(connection)
      .set({ status: "connected", lastError: null })
      .where(eq(connection.id, conn.id))
    return { status: "connected" }
  } catch (err) {
    stopStdio(conn.id)
    const message = err instanceof Error ? err.message : String(err)
    await db
      .update(connection)
      .set({ status: "error", lastError: message })
      .where(eq(connection.id, conn.id))
    return { status: "error", error: message }
  }
}

// Native: checks the stored tokens; without working ones, sends the admin to the consent page.
async function connectNative(conn: ConnectionRow): Promise<ConnectResult> {
  try {
    const plugin = plugins[conn.config?.native ?? ""]
    if (!plugin)
      throw new Error(`unknown native plugin: ${conn.config?.native}`)
    if (conn.tokensEnc) {
      try {
        await checkTokens(conn, plugin)
        await db
          .update(connection)
          .set({ status: "connected", lastError: null })
          .where(eq(connection.id, conn.id))
        return { status: "connected" }
      } catch {
        // Revoked or expired: a new sign-in replaces the tokens.
      }
    }
    const url = await authorizationUrl(conn, plugin)
    return { status: "authorize", authorizationUrl: url.toString() }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db
      .update(connection)
      .set({ status: "error", lastError: message })
      .where(eq(connection.id, conn.id))
    return { status: "error", error: message }
  }
}

// Tries to open a session with the upstream. If it asks for OAuth, returns the authorization URL.
export async function connectConnection(
  conn: ConnectionRow,
  { restartStdio = false } = {}
): Promise<ConnectResult> {
  if (conn.kind === "api") return connectApi(conn)
  if (conn.kind === "stdio") {
    if (restartStdio) stopStdio(conn.id)
    return connectStdio(conn)
  }
  if (conn.kind === "native") return connectNative(conn)
  const provider = new ConnectionOAuthProvider(conn)
  // OAuth client registered with another callback (keyhall changed host): register again.
  const info = provider.clientInformation()
  if (
    info &&
    "redirect_uris" in info &&
    !info.redirect_uris.includes(provider.redirectUrl)
  ) {
    await provider.invalidateCredentials("all")
  }
  try {
    await withUpstream(conn, async () => {}, provider)
    await db
      .update(connection)
      .set({ status: "connected", lastError: null })
      .where(eq(connection.id, conn.id))
    return { status: "connected" }
  } catch (err) {
    // On 401 the transport has already registered the client and built the authorization URL.
    if (err instanceof UnauthorizedError && provider.authorizationUrl) {
      return {
        status: "authorize",
        authorizationUrl: provider.authorizationUrl.toString(),
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    await db
      .update(connection)
      .set({ status: "error", lastError: message })
      .where(eq(connection.id, conn.id))
    return { status: "error", error: message }
  }
}

export async function createConnection(data: ConnectionInput): Promise<{
  connection: PublicConnection
  row: ConnectionRow
  connectResult?: ConnectResult
}> {
  if (data.kind === "stdio" && !stdioAllowed)
    throw new ServiceError(
      403,
      "local connections are disabled (KEYHALL_ALLOW_STDIO=false)"
    )
  const [dup] = await db
    .select({ id: connection.id })
    .from(connection)
    .where(
      and(
        eq(connection.projectId, data.projectId),
        eq(connection.slug, data.slug)
      )
    )
  if (dup)
    throw new ServiceError(
      409,
      `a connection with identifier ${data.slug} already exists in this project`
    )
  const refs =
    data.kind === "api"
      ? [data.secret]
      : data.kind === "native"
        ? Object.values(data.fields)
        : data.kind === "stdio"
          ? Object.values(data.env)
          : [
              ...Object.values(data.headers),
              ...(data.oauthClient
                ? [
                    data.oauthClient.clientId,
                    ...(data.oauthClient.clientSecret
                      ? [data.oauthClient.clientSecret]
                      : []),
                  ]
                : []),
            ]
  const missing = badRefs(refs, data.projectId)
  if (missing.length) throw new ServiceError(400, refError(missing))
  let upload = {}
  if (data.kind === "api")
    try {
      upload = uploadedSpec(data)
    } catch (err) {
      throw new ServiceError(400, `spec: ${(err as Error).message}`)
    }
  if (data.kind === "native") {
    const entry = catalogEntry(data.plugin)
    if (
      entry &&
      (entry.connect.kind !== "native" || entry.connect.plugin !== data.native)
    )
      throw new ServiceError(400, "catalog entry of another kind")
    const plugin = plugins[data.native] as NativePlugin
    const empty = fieldErrors(plugin, data.fields)
    if (empty.length)
      throw new ServiceError(400, `missing field: ${empty.join(", ")}`)
    if (!knownFeatures(plugin, entryFeatures(data) ?? data.features).length)
      throw new ServiceError(400, "choose at least one feature")
  }
  const values =
    data.kind === "api"
      ? (({ secret, spec: _, ...rest }) => ({
          ...rest,
          ...upload,
          secretEnc: encrypt(secret),
        }))(data)
      : data.kind === "native"
        ? (({ native, fields, features, ...rest }) => {
            const plugin = plugins[native] as NativePlugin
            const on = knownFeatures(plugin, entryFeatures(data) ?? features)
            const fieldValues = Object.fromEntries(
              plugin.fields.map((f) => [f.name, fields[f.name] ?? ""])
            )
            return {
              ...rest,
              url: nativeUrl(plugin, on),
              config: { native, features: on },
              secretEnc: encrypt(fieldValues),
            }
          })(data)
        : data.kind === "stdio"
          ? (({ env, ...rest }) => ({
              ...rest,
              url: commandLine(rest.command, rest.args),
              secretEnc: encrypt(env),
            }))(data)
          : (({ headers, oauthClient, ...rest }) => ({
              ...rest,
              secretEnc: Object.keys(headers).length ? encrypt(headers) : null,
              ...(oauthClient
                ? {
                    clientInfoEnc: encrypt({
                      client_id: oauthClient.clientId,
                      ...(oauthClient.clientSecret
                        ? { client_secret: oauthClient.clientSecret }
                        : {}),
                      static: true,
                    } satisfies StoredClientInfo),
                  }
                : {}),
            }))(data)
  const [row] = await db
    .insert(connection)
    .values({ id: randomUUID(), ...values })
    .returning()
  // API with a spec, stdio and remote MCP with a fixed key come out connected (or with the
  // error). Remote MCP with OAuth and native plugins wait for the administrator to authorize.
  let connectResult: ConnectResult | undefined
  if (
    (row.kind !== "mcp" && row.kind !== "native") ||
    (data.kind === "mcp" && hasAuthHeader(data.headers))
  ) {
    connectResult = await connectConnection(row)
  }
  const fresh = (await getConnection(row.id)) ?? row
  return {
    connection: publicConnection(fresh),
    row: fresh,
    connectResult,
  }
}

export async function deleteConnection(id: string) {
  stopStdio(id)
  const res = await db
    .delete(connection)
    .where(eq(connection.id, id))
    .returning({ id: connection.id })
  return res.length > 0
}

export async function listConnectionTools(conn: ConnectionRow) {
  const { tools } =
    conn.kind === "api"
      ? { tools: operations(conn) }
      : conn.kind === "native"
        ? { tools: nativeTools(conn) }
        : await withUpstream(conn, (client) => client.listTools())
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))
}
