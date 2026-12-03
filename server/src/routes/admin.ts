import { randomUUID } from "node:crypto"
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm"
import { Hono } from "hono"
import * as z from "zod"
import {
  adminPolicyOf,
  parseAdminPermission,
  tokenAudience,
  tokenCanElicit,
  tokenRateLimit,
  toolMode,
} from "../access.js"
import { toolArgPolicy } from "../arg-policies.js"
import { auth, googleLogin } from "../auth.js"
import { catalogIcon, publicCatalog } from "../catalog.js"
import { decrypt, encrypt } from "../crypto.js"
import { db } from "../db/index.js"
import {
  apikey,
  connection,
  member,
  memberScope,
  organization,
  project,
  scope,
  scopeConnection,
  scopeSecret,
  scopeSkill,
  secret,
  skill,
} from "../db/schema.js"
import { sendEmail } from "../email.js"
import type { StoredClientInfo } from "../mcp/oauth-provider.js"
import { stdioAllowed } from "../mcp/stdio.js"
import { plugins } from "../native/index.js"
import { nativeFeatures } from "../native/oauth2.js"
import { scriptConfig } from "../scripts-tools/schema.js"
import {
  activateScript,
  publishScript,
  scriptAt,
  scriptEnv,
  scriptRefs,
  scriptVersions,
} from "../scripts-tools/store.js"
import { refsIn } from "../secrets/store.js"
import {
  apiFields,
  asRef,
  badRefs,
  commandLine,
  completeConnectionCredentials,
  connectConnection,
  connectionInput,
  createConnection,
  credentialsHandoffInput,
  deleteConnection,
  getConnection,
  httpUrl,
  isConnectionAuthError,
  knownFeatures,
  listConnections,
  listConnectionTools,
  nativeUrl,
  oauthClientInput,
  publicConnection,
  refError,
  remoteHeaders,
  ServiceError,
  slug,
  stdioFields,
  storedRefs,
  uploadedSpec,
} from "../services/connections.js"
import {
  outOfReach,
  secretsOutOfReach,
  skillsOutOfReach,
  updateScopeConnections,
} from "../services/scopes.js"
import {
  memberPolicy,
  publicEmailSetting,
  writeEmailConfig,
  writeMemberPolicy,
} from "../settings.js"
import { type AdminEnv, requireAdmin } from "./middleware.js"

export { slug }

// "admin" is reserved for the /mcp/admin control-plane endpoint.
const scopeSlug = slug.refine((v) => v !== "admin", "admin is reserved")

const scopeDescription = z.string().trim().max(300).nullable().optional()

const scopeInput = z.object({
  orgId: z.string().min(1),
  // null = organization scope (may combine connections from different projects).
  projectId: z.string().min(1).nullable(),
  name: z.string().min(1),
  slug: scopeSlug,
  description: scopeDescription,
  connectionIds: z.array(z.string()).default([]),
  secretIds: z.array(z.string()).default([]),
  skillIds: z.array(z.string()).default([]),
  memberIds: z.array(z.string()).optional(),
  // Per connection: allowed tools. Missing or null = all.
  allowedTools: z
    .record(z.string(), z.array(z.string()).nullable())
    .default({}),
  // Per connection: argument policies (lock/allow/deny).
  argPolicies: z.record(z.string(), z.array(toolArgPolicy).max(50)).default({}),
})

async function membersOutOfOrg(orgId: string, memberIds: string[]) {
  if (!memberIds.length) return []
  const rows = await db
    .select({ id: member.id })
    .from(member)
    .where(and(inArray(member.id, memberIds), eq(member.orgId, orgId)))
  const known = new Set(rows.map((r) => r.id))
  return memberIds.filter((id) => !known.has(id))
}

const rateLimitInput = z.int().positive().nullable().optional()

const tokenInput = z.object({
  name: z.string().min(1),
  target: z.object({
    kind: z.enum(["org", "project", "scope"]),
    id: z.string().min(1),
  }),
  expiresInDays: z.number().int().positive().optional(),
  mode: z.enum(["tools", "code"]).default("tools"),
  audience: z.enum(["mcp", "rest", "both"]).default("both"),
  rateLimitPerMin: rateLimitInput,
  adminPolicy: z.enum(["direct", "provisioner"]).optional(),
})

const nameSlug = z.object({ name: z.string().min(1), slug })

// Renaming changes only the display name; the slug stays, since tool names use it.
const rename = z.object({ name: z.string().trim().min(1) })

// Connections using a secret (by reference), for the panel and to block deletion.
export async function connectionsUsing(s: typeof secret.$inferSelect) {
  const rows = await db.select().from(connection)
  const projects = await db.select().from(project)
  const of = (id: string | null) => projects.find((p) => p.id === id)
  const home = of(s.projectId)
  return rows.filter(
    (c) =>
      of(c.projectId)?.orgId === home?.orgId &&
      storedRefs(c).some((text) =>
        refsIn(text).some(
          (r) =>
            r.name === s.name &&
            (r.project ? r.project === home?.slug : c.projectId === s.projectId)
        )
      )
  )
}

export const admin = new Hono<AdminEnv>()
  .use(requireAdmin)

  // What this instance allows; the panel hides what's disabled.
  .get("/settings", (c) =>
    c.json({
      stdio: stdioAllowed,
      email: publicEmailSetting(),
      memberPolicy: memberPolicy(),
      env: {
        betterAuthUrl: process.env.BETTER_AUTH_URL ?? "http://localhost:8787",
        googleConfigured: googleLogin,
      },
    })
  )
  .put("/settings/email", async (c) => {
    const input = z
      .discriminatedUnion("provider", [
        z.object({
          provider: z.literal("none"),
          from: z.string().trim().max(200).optional(),
        }),
        z.object({
          provider: z.literal("resend"),
          from: z.string().trim().min(1).max(200),
          apiKey: z.string().trim().max(500).optional(),
        }),
        z.object({
          provider: z.literal("smtp"),
          from: z.string().trim().min(1).max(200),
          host: z.string().trim().min(1).max(255),
          port: z.number().int().min(1).max(65535),
          secure: z.boolean().default(false),
          user: z.string().trim().max(200).optional(),
          pass: z.string().max(500).optional(),
        }),
      ])
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    writeEmailConfig(input.data)
    return c.json(publicEmailSetting())
  })
  .post("/settings/email/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { to?: unknown }
    const to =
      typeof body.to === "string" && body.to.trim()
        ? body.to.trim()
        : c.get("session").user.email
    if (!z.email().safeParse(to).success)
      return c.json({ error: "invalid recipient email" }, 400)
    try {
      await sendEmail({
        to,
        subject: "KeyHall test email",
        text: "Your KeyHall email delivery settings are working.",
      })
      return c.json({ ok: true, to })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502)
    }
  })
  .put("/settings/member-policy", async (c) => {
    const input = z
      .object({ allowManualTokens: z.boolean() })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    writeMemberPolicy(input.data)
    return c.json(memberPolicy())
  })
  // One-click connections, and the fields and features of native plugins.
  .get("/catalog", (c) => c.json(publicCatalog(stdioAllowed)))
  .get("/catalog/:slug/icon", async (c) => {
    const icon = await catalogIcon(c.req.param("slug"))
    if (!icon) return c.body(null, 404)
    return c.body(new Uint8Array(icon.body), 200, {
      "content-type": icon.type,
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
    })
  })

  // Organizations and projects
  .get("/orgs", async (c) => {
    const orgs = await db.select().from(organization).orderBy(organization.name)
    const projects = await db.select().from(project).orderBy(project.name)
    return c.json(
      orgs.map((o) => ({
        ...o,
        projects: projects.filter((p) => p.orgId === o.id),
      }))
    )
  })
  .post("/orgs", async (c) => {
    const input = nameSlug.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const [dup] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.slug, input.data.slug))
    if (dup)
      return c.json(
        { error: `organization ${input.data.slug} already exists` },
        409
      )
    const [row] = await db
      .insert(organization)
      .values({ id: randomUUID(), ...input.data })
      .returning()
    return c.json(row, 201)
  })
  .patch("/orgs/:id", async (c) => {
    const input = rename.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const [row] = await db
      .update(organization)
      .set(input.data)
      .where(eq(organization.id, c.req.param("id")))
      .returning()
    if (!row) return c.json({ error: "organization not found" }, 404)
    return c.json(row)
  })
  .delete("/orgs/:id", async (c) => {
    const id = c.req.param("id")
    const orgs = await db.select({ id: organization.id }).from(organization)
    if (orgs.length <= 1)
      return c.json({ error: "keyhall needs at least one organization" }, 409)
    const [p] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.orgId, id))
    const [sc] = await db
      .select({ id: scope.id })
      .from(scope)
      .where(eq(scope.orgId, id))
    if (p || sc)
      return c.json(
        {
          error:
            "the organization still has projects or scopes; delete them first",
        },
        409
      )
    await db.delete(organization).where(eq(organization.id, id))
    return c.body(null, 204)
  })
  .patch("/projects/:id", async (c) => {
    const input = rename.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const [row] = await db
      .update(project)
      .set(input.data)
      .where(eq(project.id, c.req.param("id")))
      .returning()
    if (!row) return c.json({ error: "project not found" }, 404)
    return c.json(row)
  })
  .post("/orgs/:id/projects", async (c) => {
    const input = nameSlug.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const orgId = c.req.param("id")
    const [dup] = await db
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.orgId, orgId), eq(project.slug, input.data.slug)))
    if (dup)
      return c.json({ error: `project ${input.data.slug} already exists` }, 409)
    const [row] = await db
      .insert(project)
      .values({ id: randomUUID(), orgId, ...input.data })
      .returning()
    return c.json(row, 201)
  })
  .delete("/projects/:id", async (c) => {
    const id = c.req.param("id")
    const [conn] = await db
      .select({ id: connection.id })
      .from(connection)
      .where(eq(connection.projectId, id))
    const [sc] = await db
      .select({ id: scope.id })
      .from(scope)
      .where(eq(scope.projectId, id))
    const [sec] = await db
      .select({ id: secret.id })
      .from(secret)
      .where(eq(secret.projectId, id))
    const [sk] = await db
      .select({ id: skill.id })
      .from(skill)
      .where(eq(skill.projectId, id))
    if (conn || sc || sec || sk)
      return c.json(
        {
          error:
            "the project still has connections, scopes, secrets or skills; move or delete them first",
        },
        409
      )
    await db.delete(project).where(eq(project.id, id))
    return c.body(null, 204)
  })

  // Connections
  .get("/connections", async (c) => c.json(await listConnections()))
  .post("/connections", async (c) => {
    const input = connectionInput.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    try {
      const { connection: created } = await createConnection(input.data)
      return c.json(created, 201)
    } catch (err) {
      if (err instanceof ServiceError)
        return c.json({ error: err.message }, err.status)
      throw err
    }
  })
  // Changes the key, header or spec of an API connection, or the command and env of a
  // stdio one, without removing it from scopes.
  .patch("/connections/:id", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (!conn) return c.json({ error: "connection not found" }, 404)
    if (conn.kind === "script") {
      const body = await c.req.json()
      const renamed = rename.strict().safeParse(body)
      if (renamed.success) {
        const row = db
          .update(connection)
          .set(renamed.data)
          .where(eq(connection.id, conn.id))
          .returning()
          .get()
        return c.json(publicConnection(row))
      }
      const input = scriptConfig
        .extend({
          version: z
            .string()
            .regex(/^[1-9]\d{0,6}\.(?:0|[1-9]\d{0,6})$/)
            .optional(),
          baseVersion: z.string().optional(),
        })
        .safeParse(body)
      if (!input.success)
        return c.json({ error: z.prettifyError(input.error) }, 400)
      const current = db
        .select()
        .from(connection)
        .where(eq(connection.id, conn.id))
        .get()
      if (!current) return c.json({ error: "connection not found" }, 404)
      const { version, baseVersion, tools, allowedHosts, env } = input.data
      if (baseVersion && baseVersion !== current.activeScriptVersion)
        return c.json(
          { error: "The active version changed; reload before publishing" },
          409
        )
      const previous = scriptEnv(
        scriptAt(current.id, current.activeScriptVersion)
      )
      const next =
        env === undefined
          ? previous
          : Object.fromEntries(
              Object.entries(env).map(([name, value]) => [
                name,
                value || previous[name] || "",
              ])
            )
      const config = { tools, allowedHosts, env: next }
      const missing = badRefs(scriptRefs(config), current.projectId ?? "")
      if (missing.length) return c.json({ error: refError(missing) }, 400)
      const updated = publishScript(current, config, version)
      if (!updated)
        return c.json({ error: "script version already exists" }, 409)
      return c.json(publicConnection(updated))
    }
    if (conn.kind === "stdio") {
      const input = stdioFields
        .partial()
        .extend({ name: z.string().min(1).optional() })
        .safeParse(await c.req.json())
      if (!input.success)
        return c.json({ error: z.prettifyError(input.error) }, 400)
      const { env, ...rest } = input.data
      const command = rest.command ?? conn.command ?? ""
      const args = rest.args ?? conn.args ?? []
      // An empty value keeps the current one; a missing variable is removed.
      const current = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
      const nextEnv = env
        ? Object.fromEntries(
            Object.entries(env).map(([k, v]) => [k, v || current[k] || ""])
          )
        : current
      const missing = badRefs(Object.values(nextEnv), conn.projectId ?? "")
      if (missing.length) return c.json({ error: refError(missing) }, 400)
      const [row] = await db
        .update(connection)
        .set({
          ...rest,
          url: commandLine(command, args),
          secretEnc: encrypt(nextEnv),
        })
        .where(eq(connection.id, conn.id))
        .returning()
      await connectConnection(row)
      return c.json(publicConnection((await getConnection(row.id)) ?? row))
    }
    // Native: name, field values and features. Other values or features need a new consent
    // (other client, other scopes), so the tokens are dropped and the connection waits.
    if (conn.kind === "native") {
      const plugin = plugins[conn.config?.native ?? ""]
      if (!plugin) return c.json({ error: "unknown native plugin" }, 400)
      const input = z
        .object({
          name: z.string().trim().min(1).optional(),
          // An empty value keeps the current one.
          fields: z.record(z.string(), z.string().trim()).optional(),
          features: z.array(z.string()).optional(),
        })
        .safeParse(await c.req.json())
      if (!input.success)
        return c.json({ error: z.prettifyError(input.error) }, 400)
      const { fields, features, ...rest } = input.data
      const current = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
      const next = Object.fromEntries(
        plugin.fields.map((f) => [
          f.name,
          fields?.[f.name] || current[f.name] || "",
        ])
      )
      const missing = badRefs(Object.values(next), conn.projectId ?? "")
      if (missing.length) return c.json({ error: refError(missing) }, 400)
      const before = nativeFeatures(conn, plugin)
      const on = features ? knownFeatures(plugin, features) : before
      if (!on.length)
        return c.json({ error: "choose at least one feature" }, 400)
      const reauthorize =
        plugin.fields.some((f) => next[f.name] !== (current[f.name] ?? "")) ||
        on.join() !== before.join()
      const [row] = await db
        .update(connection)
        .set({
          ...rest,
          url: nativeUrl(plugin, on),
          config: { native: plugin.id, features: on },
          secretEnc: encrypt(next),
          ...(reauthorize
            ? { tokensEnc: null, status: "pending" as const, lastError: null }
            : {}),
        })
        .where(eq(connection.id, conn.id))
        .returning()
      return c.json(publicConnection(row))
    }
    // Remote MCP: the name, fixed headers and static OAuth client change; the URL stays.
    if (conn.kind === "mcp") {
      const input = z
        .object({
          name: z.string().trim().min(1).optional(),
          headers: remoteHeaders.optional(),
          oauthClient: oauthClientInput.nullable().optional(),
        })
        .safeParse(await c.req.json())
      if (!input.success)
        return c.json({ error: z.prettifyError(input.error) }, 400)
      const { headers, oauthClient, ...rest } = input.data
      const updates: Partial<typeof connection.$inferInsert> = { ...rest }
      let reconnect = false
      let reauthorize = false
      if (headers !== undefined) {
        // An empty value keeps the current one; a missing header is removed.
        const current = decrypt<Record<string, string>>(conn.secretEnc) ?? {}
        const next = Object.fromEntries(
          Object.entries(headers).map(([k, v]) => [k, v || current[k] || ""])
        )
        const empty = Object.keys(next).filter((k) => !next[k])
        if (empty.length)
          return c.json(
            { error: `header without a value: ${empty.join(", ")}` },
            400
          )
        const missing = badRefs(Object.values(next), conn.projectId ?? "")
        if (missing.length) return c.json({ error: refError(missing) }, 400)
        updates.secretEnc = Object.keys(next).length ? encrypt(next) : null
        reconnect = true
      }
      if (oauthClient !== undefined) {
        const current = decrypt<StoredClientInfo>(conn.clientInfoEnc)
        if (oauthClient === null) {
          if (current?.static) {
            updates.clientInfoEnc = null
            reauthorize = true
          }
        } else {
          const clientSecret =
            oauthClient.clientSecret ||
            (current?.static ? current.client_secret : undefined)
          const refs = [
            oauthClient.clientId,
            ...(clientSecret ? [clientSecret] : []),
          ]
          const missing = badRefs(refs, conn.projectId ?? "")
          if (missing.length) return c.json({ error: refError(missing) }, 400)
          const changed =
            !current?.static ||
            current.client_id !== oauthClient.clientId ||
            (current.client_secret ?? "") !== (clientSecret ?? "")
          updates.clientInfoEnc = encrypt({
            client_id: oauthClient.clientId,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
            static: true,
          } satisfies StoredClientInfo)
          if (changed) reauthorize = true
        }
      }
      if (reauthorize) {
        updates.tokensEnc = null
        updates.discoveryEnc = null
        updates.codeVerifierEnc = null
        updates.status = "pending"
        updates.lastError = null
      }
      const [row] = await db
        .update(connection)
        .set(updates)
        .where(eq(connection.id, conn.id))
        .returning()
      if (reconnect && !reauthorize) await connectConnection(row)
      return c.json(publicConnection((await getConnection(row.id)) ?? row))
    }
    const input = apiFields
      .partial()
      .extend({ name: z.string().min(1).optional(), url: httpUrl.optional() })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const { secret: key, spec: _, ...rest } = input.data
    const missing = key ? badRefs([key], conn.projectId ?? "") : []
    if (missing.length) return c.json({ error: refError(missing) }, 400)
    let upload = {}
    try {
      upload = uploadedSpec(input.data)
    } catch (err) {
      return c.json({ error: `spec: ${(err as Error).message}` }, 400)
    }
    const [row] = await db
      .update(connection)
      .set({ ...rest, ...upload, ...(key ? { secretEnc: encrypt(key) } : {}) })
      .where(eq(connection.id, conn.id))
      .returning()
    await connectConnection(row)
    return c.json(publicConnection((await getConnection(row.id)) ?? row))
  })
  // Moves the connection to another project. It leaves project scopes other than the new one;
  // organization scopes keep it.
  .put("/connections/:id/project", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (!conn) return c.json({ error: "connection not found" }, 404)
    const input = z
      .object({ projectId: z.string().min(1) })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const { projectId } = input.data
    const missing = badRefs(storedRefs(conn), projectId)
    if (missing.length)
      return c.json(
        {
          error: `${refError(missing)} in the target project; use {{secret:<project>/<NAME>}} or create it there`,
        },
        400
      )
    const [dup] = await db
      .select({ id: connection.id })
      .from(connection)
      .where(
        and(
          eq(connection.projectId, projectId),
          eq(connection.slug, conn.slug),
          ne(connection.id, conn.id)
        )
      )
    if (dup)
      return c.json(
        { error: `the target project already has a connection ${conn.slug}` },
        409
      )
    const [from] = await db
      .select({ orgId: project.orgId })
      .from(project)
      .where(eq(project.id, conn.projectId ?? ""))
    const [to] = await db
      .select({ orgId: project.orgId })
      .from(project)
      .where(eq(project.id, projectId))
    if (!to) return c.json({ error: "project not found" }, 404)
    const leaving = await db
      .select({ id: scope.id })
      .from(scope)
      .innerJoin(scopeConnection, eq(scopeConnection.scopeId, scope.id))
      .where(eq(scopeConnection.connectionId, conn.id))
    const stays = new Set(
      (
        await db
          .select({ id: scope.id })
          .from(scope)
          .where(
            from?.orgId === to.orgId
              ? isNull(scope.projectId)
              : eq(scope.projectId, projectId)
          )
      ).map((s) => s.id)
    )
    db.transaction((tx) => {
      for (const { id } of leaving) {
        if (!stays.has(id))
          tx.delete(scopeConnection)
            .where(
              and(
                eq(scopeConnection.scopeId, id),
                eq(scopeConnection.connectionId, conn.id)
              )
            )
            .run()
      }
      tx.update(connection)
        .set({ projectId })
        .where(eq(connection.id, conn.id))
        .run()
    })
    return c.body(null, 204)
  })
  .post("/connections/:id/connect", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (!conn) return c.json({ error: "connection not found" }, 404)
    return c.json(await connectConnection(conn, { restartStdio: true }))
  })
  .post("/connections/:id/credentials", async (c) => {
    const input = credentialsHandoffInput.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    try {
      const result = await completeConnectionCredentials(
        c.req.param("id"),
        input.data,
        c.get("session").user.email
      )
      return c.json(result)
    } catch (err) {
      if (err instanceof ServiceError)
        return c.json({ error: err.message }, err.status)
      throw err
    }
  })
  .get("/connections/:id/script-versions", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (conn?.kind !== "script")
      return c.json({ error: "script connection not found" }, 404)
    const versions = scriptVersions(conn.id)
    const active = versions.find(
      (row) => row.version === conn.activeScriptVersion
    )
    const env = Object.fromEntries(
      Object.entries(scriptEnv(active)).map(([key, value]) => [
        key,
        asRef(value) ?? "",
      ])
    )
    return c.json({
      activeVersion: conn.activeScriptVersion,
      config: active && {
        tools: active.tools,
        allowedHosts: active.allowedHosts,
        env,
      },
      versions: versions.map(({ version, createdAt }) => ({
        version,
        createdAt,
      })),
    })
  })
  .post("/connections/:id/script-versions/:version/activate", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (conn?.kind !== "script")
      return c.json({ error: "script connection not found" }, 404)
    const version = scriptAt(conn.id, c.req.param("version"))
    if (!version) return c.json({ error: "script version not found" }, 404)
    const missing = badRefs(
      scriptRefs({ tools: version.tools, env: scriptEnv(version) }),
      conn.projectId ?? ""
    )
    if (missing.length) return c.json({ error: refError(missing) }, 400)
    return c.json(publicConnection(activateScript(conn, version.version)))
  })
  .get("/connections/:id/tools", async (c) => {
    const conn = await getConnection(c.req.param("id"))
    if (!conn) return c.json({ error: "connection not found" }, 404)
    if (conn.status === "pending" && !conn.tokensEnc) {
      return c.json(
        {
          error: "Connection is not connected yet",
          code: "not_connected",
        },
        409
      )
    }
    try {
      return c.json(await listConnectionTools(conn))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (isConnectionAuthError(err)) {
        await db
          .update(connection)
          .set({ status: "error", lastError: message })
          .where(eq(connection.id, conn.id))
        return c.json(
          {
            error: message || "Connection requires reauthentication",
            code: "reauth_required",
          },
          409
        )
      }
      return c.json(
        {
          error: message || "Upstream connection error",
          code: "upstream_error",
        },
        502
      )
    }
  })
  .delete("/connections/:id", async (c) => {
    await deleteConnection(c.req.param("id"))
    return c.body(null, 204)
  })

  // Scopes
  .get("/scopes", async (c) => {
    const scopes = await db.select().from(scope).orderBy(scope.name)
    const links = await db.select().from(scopeConnection)
    const secretLinks = await db.select().from(scopeSecret)
    const skillLinks = await db.select().from(scopeSkill)
    const memberLinks = await db.select().from(memberScope)
    return c.json(
      scopes.map((s) => ({
        ...s,
        description: s.description ?? null,
        memberIds: memberLinks
          .filter((l) => l.scopeId === s.id)
          .map((l) => l.memberId),
        secretIds: secretLinks
          .filter((l) => l.scopeId === s.id)
          .map((l) => l.secretId),
        skillIds: skillLinks
          .filter((l) => l.scopeId === s.id)
          .map((l) => l.skillId),
        connectionIds: links
          .filter((l) => l.scopeId === s.id)
          .map((l) => l.connectionId),
        allowedTools: Object.fromEntries(
          links
            .filter((l) => l.scopeId === s.id)
            .map((l) => [l.connectionId, l.allowedTools ?? null])
        ),
        argPolicies: Object.fromEntries(
          links
            .filter((l) => l.scopeId === s.id && l.argPolicies?.length)
            .map((l) => [l.connectionId, l.argPolicies])
        ),
      }))
    )
  })
  .post("/scopes", async (c) => {
    const input = scopeInput.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const {
      connectionIds,
      secretIds,
      skillIds,
      memberIds,
      allowedTools,
      argPolicies,
      description,
      ...data
    } = input.data
    const bad = await outOfReach(data.orgId, data.projectId, connectionIds)
    if (bad.length)
      return c.json({ error: "connections outside the scope's project" }, 400)
    if ((await secretsOutOfReach(data.orgId, data.projectId, secretIds)).length)
      return c.json({ error: "secrets outside the scope's project" }, 400)
    if ((await skillsOutOfReach(data.orgId, data.projectId, skillIds)).length)
      return c.json({ error: "skills outside the scope's project" }, 400)
    const uniqueMemberIds = memberIds ? [...new Set(memberIds)] : []
    if (
      uniqueMemberIds.length &&
      (await membersOutOfOrg(data.orgId, uniqueMemberIds)).length
    )
      return c.json({ error: "members outside the scope's organization" }, 400)
    const [dup] = await db
      .select({ id: scope.id })
      .from(scope)
      .where(and(eq(scope.orgId, data.orgId), eq(scope.slug, data.slug)))
    if (dup)
      return c.json(
        { error: `a scope with identifier ${data.slug} already exists` },
        409
      )
    const id = randomUUID()
    db.transaction((tx) => {
      tx.insert(scope)
        .values({ id, ...data, description: description || null })
        .run()
      for (const connectionId of connectionIds) {
        const policies = argPolicies[connectionId]
        tx.insert(scopeConnection)
          .values({
            scopeId: id,
            connectionId,
            allowedTools: allowedTools[connectionId] ?? null,
            argPolicies: policies?.length ? policies : null,
          })
          .run()
      }
      for (const secretId of secretIds)
        tx.insert(scopeSecret).values({ scopeId: id, secretId }).run()
      for (const skillId of skillIds)
        tx.insert(scopeSkill).values({ scopeId: id, skillId }).run()
      for (const memberId of uniqueMemberIds)
        tx.insert(memberScope).values({ memberId, scopeId: id }).run()
    })
    return c.json({ id }, 201)
  })
  .put("/scopes/:id", async (c) => {
    const input = z
      .object({
        name: z.string().trim().min(1).optional(),
        description: scopeDescription,
        connectionIds: scopeInput.shape.connectionIds.optional(),
        secretIds: scopeInput.shape.secretIds.optional(),
        skillIds: scopeInput.shape.skillIds.optional(),
        allowedTools: scopeInput.shape.allowedTools.optional(),
        argPolicies: scopeInput.shape.argPolicies.optional(),
        memberIds: z.array(z.string()).optional(),
      })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const scopeId = c.req.param("id")
    const [existing] = await db
      .select()
      .from(scope)
      .where(eq(scope.id, scopeId))
    if (!existing) return c.json({ error: "scope not found" }, 404)
    const orgId = existing.orgId ?? ""
    const {
      name,
      description,
      connectionIds,
      secretIds,
      skillIds,
      allowedTools,
      argPolicies,
      memberIds,
    } = input.data
    if (connectionIds !== undefined) {
      const uniqueConnectionIds = [...new Set(connectionIds)]
      if (uniqueConnectionIds.length !== connectionIds.length)
        return c.json(
          { error: "duplicate connectionId in scope connections" },
          400
        )
      if (
        (await outOfReach(orgId, existing.projectId, uniqueConnectionIds))
          .length
      )
        return c.json({ error: "connections outside the scope's project" }, 400)
    }
    if (
      secretIds !== undefined &&
      (await secretsOutOfReach(orgId, existing.projectId, secretIds)).length
    )
      return c.json({ error: "secrets outside the scope's project" }, 400)
    if (
      skillIds !== undefined &&
      (await skillsOutOfReach(orgId, existing.projectId, skillIds)).length
    )
      return c.json({ error: "skills outside the scope's project" }, 400)
    const uniqueMemberIds =
      memberIds !== undefined ? [...new Set(memberIds)] : undefined
    if (
      uniqueMemberIds?.length &&
      (await membersOutOfOrg(orgId, uniqueMemberIds)).length
    )
      return c.json({ error: "members outside the scope's organization" }, 400)
    db.transaction((tx) => {
      if (name !== undefined || description !== undefined) {
        tx.update(scope)
          .set({
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined
              ? { description: description || null }
              : {}),
          })
          .where(eq(scope.id, scopeId))
          .run()
      }
      if (connectionIds !== undefined) {
        const tools = allowedTools ?? {}
        const policiesMap = argPolicies ?? {}
        tx.delete(scopeConnection)
          .where(eq(scopeConnection.scopeId, scopeId))
          .run()
        for (const connectionId of connectionIds) {
          const policies = policiesMap[connectionId]
          tx.insert(scopeConnection)
            .values({
              scopeId,
              connectionId,
              allowedTools: tools[connectionId] ?? null,
              argPolicies: policies?.length ? policies : null,
            })
            .run()
        }
      }
      if (secretIds !== undefined) {
        tx.delete(scopeSecret).where(eq(scopeSecret.scopeId, scopeId)).run()
        for (const secretId of secretIds)
          tx.insert(scopeSecret).values({ scopeId, secretId }).run()
      }
      if (skillIds !== undefined) {
        tx.delete(scopeSkill).where(eq(scopeSkill.scopeId, scopeId)).run()
        for (const skillId of skillIds)
          tx.insert(scopeSkill).values({ scopeId, skillId }).run()
      }
      if (uniqueMemberIds !== undefined) {
        tx.delete(memberScope).where(eq(memberScope.scopeId, scopeId)).run()
        for (const memberId of uniqueMemberIds)
          tx.insert(memberScope).values({ memberId, scopeId }).run()
      }
    })
    return c.body(null, 204)
  })
  .put("/scopes/:id/connections", async (c) => {
    const input = z
      .object({
        connectionIds: scopeInput.shape.connectionIds,
        secretIds: scopeInput.shape.secretIds,
        skillIds: scopeInput.shape.skillIds,
        allowedTools: scopeInput.shape.allowedTools,
        argPolicies: scopeInput.shape.argPolicies.optional(),
      })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    try {
      await updateScopeConnections(c.req.param("id"), input.data)
      return c.body(null, 204)
    } catch (err) {
      if (err instanceof ServiceError)
        return c.json({ error: err.message }, err.status)
      throw err
    }
  })
  .patch("/scopes/:id", async (c) => {
    const body = await c.req.json()
    if (
      body &&
      typeof body === "object" &&
      "slug" in body &&
      typeof body.slug === "string" &&
      body.slug.trim().toLowerCase() === "admin"
    )
      return c.json({ error: "admin is reserved" }, 400)
    const input = rename.safeParse(body)
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const [row] = await db
      .update(scope)
      .set(input.data)
      .where(eq(scope.id, c.req.param("id")))
      .returning()
    if (!row) return c.json({ error: "scope not found" }, 404)
    return c.body(null, 204)
  })
  .delete("/scopes/:id", async (c) => {
    await db.delete(scope).where(eq(scope.id, c.req.param("id")))
    return c.body(null, 204)
  })

  // Consumer and Admin MCP tokens (api-key plugin).
  // Data-plane tokens: { org | project | scope: [id] }. Older tokens have { scope: [slug] }.
  // Control-plane Admin MCP tokens: { admin: ["org:<id>" | "project:<id>"] }.
  .get("/tokens", async (c) => {
    const result = await auth.api.listApiKeys({ headers: c.req.raw.headers })
    const keys = Array.isArray(result) ? result : result.apiKeys
    const scopes = await db.select().from(scope)
    return c.json(
      keys.map((k) => {
        const p = (k.permissions ?? {}) as Record<string, string[]>
        const adminPerm = parseAdminPermission(p)
        const target = adminPerm
          ? adminPerm
          : p.org?.[0]
            ? { kind: "org" as const, id: p.org[0] }
            : p.project?.[0]
              ? { kind: "project" as const, id: p.project[0] }
              : (() => {
                  const ref = p.scope?.[0]
                  const s = scopes.find((x) => x.id === ref || x.slug === ref)
                  return { kind: "scope" as const, id: s?.id ?? ref ?? "" }
                })()
        return {
          id: k.id,
          name: k.name,
          start: k.start,
          target,
          mode: adminPerm ? "tools" : toolMode(k.metadata),
          audience: adminPerm ? "mcp" : tokenAudience(k.metadata),
          adminPolicy: adminPerm
            ? (adminPolicyOf(k.metadata) ?? "provisioner")
            : null,
          rateLimitPerMin: tokenRateLimit(k.metadata),
          approvalElicitation: tokenCanElicit(k.metadata),
          expiresAt: k.expiresAt,
          lastRequest: k.lastRequest,
          createdAt: k.createdAt,
        }
      })
    )
  })
  .post("/tokens", async (c) => {
    const input = tokenInput.safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const { kind, id } = input.data.target
    const { adminPolicy } = input.data
    if (adminPolicy && kind !== "org" && kind !== "project")
      return c.json(
        { error: "admin MCP tokens require an org or project target" },
        400
      )
    const table = { org: organization, project, scope }[kind]
    const [exists] = await db
      .select({ id: table.id })
      .from(table)
      .where(eq(table.id, id))
    if (!exists) return c.json({ error: "token target not found" }, 404)
    const created = await auth.api.createApiKey({
      body: {
        name: input.data.name,
        userId: c.get("session").user.id,
        permissions: adminPolicy
          ? { admin: [`${kind}:${id}`] }
          : { [kind]: [id] },
        metadata: adminPolicy
          ? {
              mode: "tools",
              adminPolicy,
              rateLimitPerMin: input.data.rateLimitPerMin,
            }
          : {
              mode: input.data.mode,
              audience: input.data.audience,
              rateLimitPerMin: input.data.rateLimitPerMin,
            },
        expiresIn: input.data.expiresInDays
          ? input.data.expiresInDays * 86_400
          : null,
      },
    })
    // The plain key exists only in this response.
    return c.json({ id: created.id, key: created.key }, 201)
  })
  // The tool mode can change at any time; clients see it on their next tools/list.
  .patch("/tokens/:id", async (c) => {
    const input = z
      .object({
        mode: z.enum(["tools", "code"]).optional(),
        audience: z.enum(["mcp", "rest", "both"]).optional(),
        rateLimitPerMin: rateLimitInput,
        approvalElicitation: z.boolean().optional(),
        adminPolicy: z.enum(["direct", "provisioner"]).optional(),
      })
      .refine((patch) => Object.keys(patch).length > 0, "no token changes")
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    // Prevent setting adminPolicy on non-admin tokens (or switching mode/audience on admin tokens).
    if (
      input.data.adminPolicy !== undefined ||
      input.data.mode !== undefined ||
      input.data.audience !== undefined
    ) {
      const [existing] = await db
        .select({ permissions: apikey.permissions })
        .from(apikey)
        .where(
          and(
            eq(apikey.id, c.req.param("id")),
            eq(apikey.referenceId, c.get("session").user.id),
            eq(apikey.configId, "default")
          )
        )
      if (!existing) return c.json({ error: "token not found" }, 404)
      const perms = existing.permissions
        ? (JSON.parse(existing.permissions) as Record<string, string[]>)
        : null
      const isAdminToken = !!parseAdminPermission(perms)
      if (input.data.adminPolicy !== undefined && !isAdminToken)
        return c.json(
          { error: "adminPolicy can only be updated on admin MCP tokens" },
          400
        )
      if (input.data.mode !== undefined && isAdminToken)
        return c.json({ error: "admin MCP tokens always use tools mode" }, 400)
      if (input.data.audience !== undefined && isAdminToken)
        return c.json({ error: "admin MCP tokens are always MCP-only" }, 400)
    }
    // Apply the patch in one statement so simultaneous mode and limit edits compose.
    // Older API keys can have a JSON object serialized twice.
    const metadata = sql`case when json_valid(${apikey.metadata}) then case json_type(${apikey.metadata})
      when 'object' then ${apikey.metadata}
      when 'text' then case when json_valid(json_extract(${apikey.metadata}, '$')) then
        case when json_type(json_extract(${apikey.metadata}, '$')) = 'object' then json_extract(${apikey.metadata}, '$') else '{}' end
        else '{}' end
      else '{}' end else '{}' end`
    const [updated] = await db
      .update(apikey)
      .set({
        metadata: sql`json_patch(${metadata}, ${JSON.stringify(input.data)})`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(apikey.id, c.req.param("id")),
          eq(apikey.referenceId, c.get("session").user.id),
          eq(apikey.configId, "default")
        )
      )
      .returning({ id: apikey.id })
    if (!updated) return c.json({ error: "token not found" }, 404)
    return c.body(null, 204)
  })
  .delete("/tokens/:id", async (c) => {
    await auth.api.deleteApiKey({
      headers: c.req.raw.headers,
      body: { keyId: c.req.param("id") },
    })
    return c.body(null, 204)
  })
