import { randomUUID } from "node:crypto"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { and, eq, inArray } from "drizzle-orm"
import * as z from "zod"
import { fetchSpec, operations, parseSpec } from "../api/openapi.js"
import { rulesFor } from "../approval-rules.js"
import { catalogEntry } from "../catalog.js"
import { decrypt, encrypt, seal } from "../crypto.js"
import { db } from "../db/index.js"
import {
  connection,
  project,
  secret,
  secretVersion,
  toolCall,
} from "../db/schema.js"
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
import { scriptConfig } from "../scripts-tools/schema.js"
import {
  publishScript,
  scriptRefs,
  scriptTools,
  storedScriptRefs,
} from "../scripts-tools/store.js"
import { missingRefs, SECRET_NAME } from "../secrets/store.js"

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
  scriptConfig.extend({
    kind: z.literal("script"),
    projectId: z.string().min(1),
    name: z.string().trim().min(1),
    slug: connectionSlug,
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
  if (c.kind === "script") return storedScriptRefs(c.id)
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
    activeScriptVersion: c.activeScriptVersion,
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
  if (conn.kind === "script")
    return conn.activeScriptVersion
      ? { status: "connected" as const }
      : { status: "error" as const, error: "No active script version" }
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
  if (data.kind === "script") {
    const missing = badRefs(scriptRefs(data), data.projectId)
    if (missing.length) throw new ServiceError(400, refError(missing))
    const created = db.transaction(() => {
      const row = db
        .insert(connection)
        .values({
          id: randomUUID(),
          kind: "script",
          name: data.name,
          slug: data.slug,
          projectId: data.projectId,
          url: "",
        })
        .returning()
        .get()
      const published = publishScript(row, data, "1.0")
      if (!published)
        throw new Error("Could not publish initial script version")
      return published
    })
    return {
      connection: publicConnection(created),
      row: created,
      connectResult: { status: "connected" },
    }
  }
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

/**
 * Returns true if the connection is still missing required credentials (API key,
 * catalog-required header/OAuth client, stdio required env secret, or native fields).
 */
export function connectionNeedsCredentials(conn: ConnectionRow): boolean {
  if (conn.kind === "api") {
    return !conn.secretEnc
  }
  if (conn.kind === "mcp") {
    if (!conn.plugin) return false
    const entry = catalogEntry(conn.plugin)
    if (entry?.connect.kind !== "mcp") return false
    const headers = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
    if ("key" in entry.connect && !entry.connect.key.optional) {
      const headerKey = entry.connect.key.header.toLowerCase()
      const hasRequiredHeader = Object.entries(headers).some(
        ([k, v]) => k.toLowerCase() === headerKey && v.trim().length > 0
      )
      if (!hasRequiredHeader) return true
    }
    if (entry.connect.oauthClient && !conn.clientInfoEnc) return true
    return false
  }
  if (conn.kind === "stdio") {
    if (!conn.plugin) return false
    const entry = catalogEntry(conn.plugin)
    if (entry?.connect.kind !== "stdio") return false
    const env = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
    return !(env[entry.connect.key.env] ?? "").trim()
  }
  if (conn.kind === "native") {
    const plugin = plugins[conn.config?.native ?? ""]
    if (!plugin) return false
    const stored = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
    return fieldErrors(plugin, stored).length > 0
  }
  return false
}

export type PendingConnectionInput =
  | {
      kind: "mcp"
      projectId: string
      slug: string
      name: string
      url: string
      plugin?: string
      headers?: Record<string, string>
    }
  | {
      kind: "api"
      projectId: string
      slug: string
      name: string
      url: string
      specUrl?: string
      authHeader?: string
      authPrefix?: string
    }
  | {
      kind: "stdio"
      projectId: string
      slug: string
      name: string
      command: string
      args?: string[]
      env?: Record<string, string>
      plugin?: string
    }
  | {
      kind: "native"
      projectId: string
      slug: string
      name: string
      native: string
      features?: string[]
      plugin?: string
    }

/**
 * Creates a connection in `status: "pending"` without attempting to connect,
 * used for out-of-band credential handoff via Admin MCP.
 */
export async function createPendingConnection(
  data: PendingConnectionInput
): Promise<{ connection: PublicConnection; row: ConnectionRow }> {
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

  if (data.kind === "mcp" && data.headers) {
    const missing = badRefs(Object.values(data.headers), data.projectId)
    if (missing.length) throw new ServiceError(400, refError(missing))
  }
  if (data.kind === "stdio" && data.env) {
    const missing = badRefs(Object.values(data.env), data.projectId)
    if (missing.length) throw new ServiceError(400, refError(missing))
  }

  let insertValues: typeof connection.$inferInsert
  if (data.kind === "api") {
    insertValues = {
      id: randomUUID(),
      projectId: data.projectId,
      slug: data.slug,
      name: data.name,
      kind: "api",
      url: data.url,
      specUrl: data.specUrl ?? null,
      authHeader: data.authHeader ?? "Authorization",
      authPrefix: data.authPrefix ?? "Bearer ",
      secretEnc: null,
      status: "pending",
    }
  } else if (data.kind === "stdio") {
    const args = data.args ?? []
    const env = data.env ?? {}
    insertValues = {
      id: randomUUID(),
      projectId: data.projectId,
      slug: data.slug,
      name: data.name,
      kind: "stdio",
      url: commandLine(data.command, args),
      command: data.command,
      args,
      plugin: data.plugin ?? null,
      secretEnc: Object.keys(env).length ? encrypt(env) : null,
      status: "pending",
    }
  } else if (data.kind === "native") {
    const plugin = plugins[data.native]
    if (!plugin)
      throw new ServiceError(400, `unknown native plugin: ${data.native}`)
    const catalog = data.plugin ? catalogEntry(data.plugin) : undefined
    const catalogFeatures =
      catalog?.connect.kind === "native" ? catalog.connect.features : undefined
    const on = knownFeatures(
      plugin,
      catalogFeatures ?? data.features ?? plugin.features.map((f) => f.id)
    )
    if (!on.length) throw new ServiceError(400, "choose at least one feature")
    insertValues = {
      id: randomUUID(),
      projectId: data.projectId,
      slug: data.slug,
      name: data.name,
      kind: "native",
      url: nativeUrl(plugin, on),
      plugin: data.plugin ?? null,
      config: { native: data.native, features: on },
      secretEnc: null,
      status: "pending",
    }
  } else {
    const headers = data.headers ?? {}
    insertValues = {
      id: randomUUID(),
      projectId: data.projectId,
      slug: data.slug,
      name: data.name,
      kind: "mcp",
      url: data.url,
      plugin: data.plugin ?? null,
      secretEnc: Object.keys(headers).length ? encrypt(headers) : null,
      status: "pending",
    }
  }

  const [row] = await db.insert(connection).values(insertValues).returning()
  return { connection: publicConnection(row), row }
}

function sanitizeSecretName(raw: string): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
  const safe = /^[A-Z_]/.test(cleaned) ? cleaned : `KEY_${cleaned || "SECRET"}`
  if (!SECRET_NAME.test(safe))
    throw new ServiceError(400, `invalid secret name: ${raw}`)
  return safe
}

// Saves (or rotates) a secret in the connection's project vault and returns its {{secret:NAME}} ref.
function upsertProjectSecret(
  projectId: string,
  name: string,
  value: string,
  actor: string,
  description: string
): string {
  const secretName = sanitizeSecretName(name)
  const sealed = seal(value)
  const existing = db
    .select()
    .from(secret)
    .where(and(eq(secret.projectId, projectId), eq(secret.name, secretName)))
    .get()
  if (existing) {
    const nextVersion = existing.version + 1
    db.transaction((tx) => {
      tx.insert(secretVersion)
        .values({
          secretId: existing.id,
          version: nextVersion,
          ...sealed,
          createdBy: actor,
        })
        .run()
      tx.update(secret)
        .set({ version: nextVersion })
        .where(eq(secret.id, existing.id))
        .run()
    })
  } else {
    const secretId = randomUUID()
    db.transaction((tx) => {
      tx.insert(secret)
        .values({
          id: secretId,
          projectId,
          name: secretName,
          description,
          agentAccess: false,
        })
        .run()
      tx.insert(secretVersion)
        .values({
          secretId,
          version: 1,
          ...sealed,
          createdBy: actor,
        })
        .run()
    })
  }
  return `{{secret:${secretName}}}`
}

export const credentialsHandoffInput = z.object({
  // For kind: "api" or single-key MCP header
  secret: z.string().trim().min(1).optional(),
  secretName: z.string().trim().min(1).optional(),
  // Optional overrides for custom MCP header
  headerName: z.string().trim().min(1).optional(),
  headerPrefix: z.string().optional(),
  // For MCP static OAuth client
  clientId: z.string().trim().min(1).optional(),
  clientSecret: z.string().trim().min(1).optional(),
  // For kind: "stdio" env vars or kind: "native" fields
  values: z.record(z.string().min(1), z.string().trim()).optional(),
})

/**
 * Completes out-of-band credential setup for a pending connection:
 * stores secret values encrypted in the project vault, updates the connection
 * to use {{secret:NAME}} references, triggers connectConnection, and records an audit entry.
 */
export async function completeConnectionCredentials(
  connectionId: string,
  input: z.infer<typeof credentialsHandoffInput>,
  actor: string
): Promise<{ connection: PublicConnection; connectResult: ConnectResult }> {
  const conn = await getConnection(connectionId)
  if (!conn?.projectId) throw new ServiceError(404, "connection not found")
  const projectId = conn.projectId
  const desc = `Credential for ${conn.name}`
  const slugPrefix = conn.slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_")

  const resolveOrStore = (val: string, defaultName: string) => {
    const ref = asRef(val)
    if (ref) {
      const missing = badRefs([ref], projectId)
      if (missing.length) throw new ServiceError(400, refError(missing))
      return ref
    }
    return upsertProjectSecret(projectId, defaultName, val, actor, desc)
  }

  if (conn.kind === "api") {
    if (!input.secret) throw new ServiceError(400, "secret is required")
    const ref = resolveOrStore(
      input.secret,
      input.secretName ?? `${slugPrefix}_API_KEY`
    )
    await db
      .update(connection)
      .set({ secretEnc: encrypt(ref) })
      .where(eq(connection.id, conn.id))
  } else if (conn.kind === "mcp") {
    const entry = conn.plugin ? catalogEntry(conn.plugin) : undefined
    const mcpEntry = entry?.connect.kind === "mcp" ? entry.connect : undefined
    const keySpec =
      entry?.connect.kind === "mcp" && "key" in entry.connect
        ? entry.connect.key
        : undefined
    const updates: Partial<typeof connection.$inferInsert> = {}

    if (input.clientId || input.clientSecret) {
      if (!input.clientId) throw new ServiceError(400, "clientId is required")
      const vaultBase = mcpEntry?.oauthClient?.vaultName ?? slugPrefix
      const clientIdRef = resolveOrStore(
        input.clientId,
        `${vaultBase}_CLIENT_ID`
      )
      const clientSecretRef = input.clientSecret
        ? resolveOrStore(input.clientSecret, `${vaultBase}_CLIENT_SECRET`)
        : undefined
      updates.clientInfoEnc = encrypt({
        client_id: clientIdRef,
        ...(clientSecretRef ? { client_secret: clientSecretRef } : {}),
        static: true,
      } satisfies StoredClientInfo)
    }

    if (input.secret) {
      const header = input.headerName ?? keySpec?.header ?? "Authorization"
      const prefix = input.headerPrefix ?? keySpec?.prefix ?? "Bearer "
      const ref = resolveOrStore(
        input.secret,
        input.secretName ?? `${slugPrefix}_API_KEY`
      )
      const existingHeaders =
        decrypt<Record<string, string>>(conn.secretEnc) ?? {}
      updates.secretEnc = encrypt({
        ...existingHeaders,
        [header]: `${prefix}${ref}`,
      })
      if (keySpec?.endpoint) updates.url = keySpec.endpoint
    }

    if (!Object.keys(updates).length)
      throw new ServiceError(
        400,
        "provide secret or OAuth client credentials to complete setup"
      )

    await db.update(connection).set(updates).where(eq(connection.id, conn.id))
  } else if (conn.kind === "stdio") {
    const values = input.values ?? {}
    if (!Object.keys(values).length)
      throw new ServiceError(400, "provide at least one environment variable")
    const existingEnv = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
    const nextEnv: Record<string, string> = { ...existingEnv }
    for (const [k, v] of Object.entries(values)) {
      if (!v) continue
      nextEnv[k] = resolveOrStore(v, `${slugPrefix}_${k}`)
    }
    await db
      .update(connection)
      .set({ secretEnc: encrypt(nextEnv) })
      .where(eq(connection.id, conn.id))
  } else if (conn.kind === "native") {
    const plugin = plugins[conn.config?.native ?? ""]
    if (!plugin)
      throw new ServiceError(
        400,
        `unknown native plugin: ${conn.config?.native}`
      )
    const values = input.values ?? {}
    const existing = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
    const nextFields: Record<string, string> = { ...existing }
    for (const field of plugin.fields) {
      const provided = values[field.name]
      if (!provided) continue
      nextFields[field.name] = field.secret
        ? resolveOrStore(provided, `${plugin.vaultName}_${field.vault}`)
        : provided
    }
    const missingFields = fieldErrors(plugin, nextFields)
    if (missingFields.length)
      throw new ServiceError(400, `missing field: ${missingFields.join(", ")}`)
    await db
      .update(connection)
      .set({ secretEnc: encrypt(nextFields) })
      .where(eq(connection.id, conn.id))
  }

  const updatedRow = (await getConnection(conn.id)) ?? conn
  const connectResult = await connectConnection(updatedRow, {
    restartStdio: true,
  })
  const finalRow = (await getConnection(conn.id)) ?? updatedRow

  // Record completion of credential handoff in the Audit Log (never logging secret values).
  const proj = db
    .select({ id: project.id, orgId: project.orgId })
    .from(project)
    .where(eq(project.id, projectId))
    .get()
  if (proj) {
    try {
      db.insert(toolCall)
        .values({
          id: randomUUID(),
          orgId: proj.orgId,
          projectId: proj.id,
          tokenId: "panel-credentials",
          tokenName: "Panel Credentials",
          actor,
          connectionId: finalRow.id,
          connectionSlug: finalRow.slug,
          tool: "admin__credentials_handoff_completed",
          mode: "tools",
          status: connectResult.status === "error" ? "error" : "ok",
          durationMs: 0,
          argsSummary: JSON.stringify({
            connectionId: finalRow.id,
            slug: finalRow.slug,
            connectStatus: connectResult.status,
          }),
          errorMessage:
            connectResult.status === "error" ? connectResult.error : null,
        })
        .run()
    } catch (err) {
      console.error("credentials handoff audit write failed:", err)
    }
  }

  return { connection: publicConnection(finalRow), connectResult }
}

const AUTH_ERROR_NAMES = new Set([
  "UnauthorizedError",
  "InvalidGrantError",
  "InvalidTokenError",
  "InvalidClientError",
])

const AUTH_ERROR_PATTERN =
  /\b(401|unauthorized|invalid_grant|invalid_token|token expired|expired token|reauth|authentication required|not authenticated)\b/i

export function isConnectionAuthError(err: unknown, depth = 0): boolean {
  if (!err || depth > 2) return false
  if (err instanceof UnauthorizedError) return true
  if (typeof err === "object") {
    const rec = err as {
      code?: unknown
      status?: unknown
      statusCode?: unknown
      name?: unknown
      message?: unknown
      cause?: unknown
    }
    if (rec.code === 401 || rec.status === 401 || rec.statusCode === 401)
      return true
    if (typeof rec.name === "string" && AUTH_ERROR_NAMES.has(rec.name))
      return true
    if (typeof rec.message === "string" && AUTH_ERROR_PATTERN.test(rec.message))
      return true
    if (rec.cause && isConnectionAuthError(rec.cause, depth + 1)) return true
  }
  if (typeof err === "string" && AUTH_ERROR_PATTERN.test(err)) return true
  return false
}

export async function listConnectionTools(conn: ConnectionRow) {
  const { tools } =
    conn.kind === "api"
      ? { tools: operations(conn) }
      : conn.kind === "native"
        ? { tools: nativeTools(conn) }
        : conn.kind === "script"
          ? { tools: scriptTools(conn) }
          : await withUpstream(conn, (client) => client.listTools())
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))
}
