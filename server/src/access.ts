import { and, eq, inArray, or, type SQL } from "drizzle-orm"
import type { ToolArgPolicy } from "./arg-policies.js"
import { auth } from "./auth.js"
import { db } from "./db/index.js"
import {
  apikey,
  connection,
  member,
  memberConnection,
  memberProject,
  memberScope,
  organization,
  project,
  scope,
  scopeConnection,
  user,
} from "./db/schema.js"

// What a token sees. The api-key permissions hold the target:
// { org: [id] } | { project: [id] } | { scope: [id] } | { member: [id] }. Older tokens have
// { scope: [slug] }. A member's token reaches a scope granted to them, or everything granted to
// them ("member"); the grants are read on every call, so taking one away takes effect at once.
export type Target =
  | { kind: "org"; org: typeof organization.$inferSelect }
  | { kind: "project"; project: typeof project.$inferSelect }
  | { kind: "scope"; scope: typeof scope.$inferSelect }
  | { kind: "member"; member: typeof member.$inferSelect }

export type Link = {
  conn: typeof connection.$inferSelect
  project: typeof project.$inferSelect
  // null = every tool of the connection, including future ones.
  allowedTools: string[] | null
  argPolicies: ToolArgPolicy[] | null
  // Prepended to each tool name: <connection>__ or <project>__<connection>__.
  prefix: string
}

// How a token sees its tools: each one listed ("tools"), or Code Mode ("code"): search and
// execute, with tools called from code. Stored in the api-key metadata; older tokens list tools.
export type ToolMode = "tools" | "code"

// Where a data-plane token may be used: MCP (/mcp), REST (/api/secrets, /api/proxy), or both.
// OAuth tokens issued for /mcp default to "mcp" so they cannot bypass "Readable by agents"
// via /api/secrets.
export type TokenAudience = "mcp" | "rest" | "both"

export type AdminPolicy = "direct" | "provisioner"

export const toolMode = (metadata: unknown): ToolMode =>
  (metadata as { mode?: unknown } | null)?.mode === "code" ? "code" : "tools"

export function tokenAudience(metadata: unknown): TokenAudience {
  const m = metadata as { audience?: unknown; oauth?: unknown } | null
  if (m?.audience === "mcp" || m?.audience === "rest" || m?.audience === "both")
    return m.audience
  if (m?.oauth === true) return "mcp"
  return "both"
}

export function adminPolicyOf(metadata: unknown): AdminPolicy | null {
  const policy = (metadata as { adminPolicy?: unknown } | null)?.adminPolicy
  return policy === "direct" || policy === "provisioner" ? policy : null
}

export function parseAdminPermission(
  permissions: Record<string, string[]> | null | undefined
): { kind: "org" | "project"; id: string } | undefined {
  const raw = permissions?.admin?.[0]
  if (!raw) return undefined
  if (raw.startsWith("org:") && raw.length > 4)
    return { kind: "org", id: raw.slice(4) }
  if (raw.startsWith("project:") && raw.length > 8)
    return { kind: "project", id: raw.slice(8) }
  return undefined
}

export function tokenRateLimit(metadata: unknown): number | null {
  const limit = (metadata as { rateLimitPerMin?: unknown } | null)
    ?.rateLimitPerMin
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
    ? limit
    : null
}

export const tokenCanElicit = (metadata: unknown) =>
  (metadata as { approvalElicitation?: unknown } | null)
    ?.approvalElicitation === true

export type Access = {
  target: Target
  links: Link[]
  mode: ToolMode
  // The caller, for the vault's read log and approvals.
  token: {
    id: string
    name: string
    userId: string
    email: string
    audience: TokenAudience
    rateLimitPerMin: number | null
    approvalElicitation: boolean
  }
}

export type AdminMcpTarget =
  | { kind: "org"; org: typeof organization.$inferSelect }
  | { kind: "project"; project: typeof project.$inferSelect }

export type AdminMcpAccess = {
  target: AdminMcpTarget
  policy: AdminPolicy
  token: {
    id: string
    name: string
    userId: string
    email: string
    rateLimitPerMin: number | null
  }
}

export type TokenResolution<T> =
  | { status: "ok"; access: T }
  | { status: "invalid" }
  | { status: "forbidden" }

const SEP = "__"

async function connectionsOf(where: SQL) {
  return db
    .select({ conn: connection, project })
    .from(connection)
    .innerJoin(project, eq(connection.projectId, project.id))
    .where(where)
}

async function adminTarget(
  permissions: Record<string, string[]> | null
): Promise<Target | undefined> {
  const [orgId] = permissions?.org ?? []
  if (orgId) {
    const [org] = await db
      .select()
      .from(organization)
      .where(eq(organization.id, orgId))
    return org && { kind: "org", org }
  }
  const [projectId] = permissions?.project ?? []
  if (projectId) {
    const [p] = await db.select().from(project).where(eq(project.id, projectId))
    return p && { kind: "project", project: p }
  }
  const [scopeRef] = permissions?.scope ?? []
  if (scopeRef) {
    const [s] = await db
      .select()
      .from(scope)
      .where(or(eq(scope.id, scopeRef), eq(scope.slug, scopeRef)))
    return s && { kind: "scope", scope: s }
  }
}

// A member's token: a scope or project granted to them, or their own grants, while they are a member.
export async function memberTarget(
  userId: string,
  permissions: Record<string, string[]> | null
): Promise<Target | undefined> {
  const [memberId] = permissions?.member ?? []
  if (memberId) {
    const [m] = await db
      .select()
      .from(member)
      .where(and(eq(member.id, memberId), eq(member.userId, userId)))
    return m && { kind: "member", member: m }
  }
  const [projectId] = permissions?.project ?? []
  if (projectId) {
    const [row] = await db
      .select({ project })
      .from(memberProject)
      .innerJoin(member, eq(memberProject.memberId, member.id))
      .innerJoin(project, eq(memberProject.projectId, project.id))
      .where(and(eq(member.userId, userId), eq(project.id, projectId)))
    return row && { kind: "project", project: row.project }
  }
  const [scopeId] = permissions?.scope ?? []
  if (scopeId) {
    const [row] = await db
      .select({ scope })
      .from(memberScope)
      .innerJoin(member, eq(memberScope.memberId, member.id))
      .innerJoin(scope, eq(memberScope.scopeId, scope.id))
      .where(and(eq(member.userId, userId), eq(scope.id, scopeId)))
    return row && { kind: "scope", scope: row.scope }
  }
}

// The target of a token, as its owner may still reach it.
export async function findTarget(
  userId: string,
  permissions: Record<string, string[]> | null
): Promise<Target | undefined> {
  return (await findTokenOwner(userId, permissions))?.target
}

async function findTokenOwner(
  userId: string,
  permissions: Record<string, string[]> | null
) {
  const [owner] = await db
    .select({ role: user.role, banned: user.banned, email: user.email })
    .from(user)
    .where(eq(user.id, userId))
  if (!owner || owner.banned) return undefined
  const target = await (owner.role === "admin"
    ? adminTarget(permissions)
    : memberTarget(userId, permissions))
  return target && { target, email: owner.email, role: owner.role }
}

export async function linksFor(target: Target): Promise<Link[]> {
  if (target.kind === "member") {
    // Grants may span projects, so the project joins the name, as in organization scopes.
    const [directRows, projectRows, scopeRows] = await Promise.all([
      db
        .select({
          conn: connection,
          project,
          allowedTools: memberConnection.allowedTools,
          argPolicies: memberConnection.argPolicies,
        })
        .from(memberConnection)
        .innerJoin(connection, eq(memberConnection.connectionId, connection.id))
        .innerJoin(project, eq(connection.projectId, project.id))
        .where(
          and(
            eq(memberConnection.memberId, target.member.id),
            eq(project.orgId, target.member.orgId)
          )
        ),
      db
        .select({
          conn: connection,
          project,
        })
        .from(memberProject)
        .innerJoin(project, eq(memberProject.projectId, project.id))
        .innerJoin(connection, eq(connection.projectId, project.id))
        .where(
          and(
            eq(memberProject.memberId, target.member.id),
            eq(project.orgId, target.member.orgId)
          )
        ),
      db
        .select({
          conn: connection,
          project,
          allowedTools: scopeConnection.allowedTools,
          argPolicies: scopeConnection.argPolicies,
        })
        .from(memberScope)
        .innerJoin(scope, eq(memberScope.scopeId, scope.id))
        .innerJoin(
          scopeConnection,
          eq(memberScope.scopeId, scopeConnection.scopeId)
        )
        .innerJoin(connection, eq(scopeConnection.connectionId, connection.id))
        .innerJoin(project, eq(connection.projectId, project.id))
        .where(
          and(
            eq(memberScope.memberId, target.member.id),
            eq(scope.orgId, target.member.orgId),
            eq(project.orgId, target.member.orgId)
          )
        ),
    ])

    const byConn = new Map<string, Link>()
    const merge = (
      conn: typeof connection.$inferSelect,
      p: typeof project.$inferSelect,
      allowedTools: string[] | null,
      argPolicies: ToolArgPolicy[] | null
    ) => {
      const existing = byConn.get(conn.id)
      if (!existing) {
        byConn.set(conn.id, {
          conn,
          project: p,
          allowedTools: allowedTools ? [...new Set(allowedTools)] : null,
          argPolicies: argPolicies?.length ? [...argPolicies] : null,
          prefix: `${p.slug}${SEP}${conn.slug}${SEP}`,
        })
        return
      }
      if (existing.allowedTools === null || allowedTools === null) {
        existing.allowedTools = null
      } else {
        existing.allowedTools = [
          ...new Set([...existing.allowedTools, ...allowedTools]),
        ]
      }
      if (argPolicies?.length) {
        existing.argPolicies = [...(existing.argPolicies ?? []), ...argPolicies]
      }
    }

    for (const r of directRows)
      merge(r.conn, r.project, r.allowedTools ?? null, r.argPolicies ?? null)
    for (const r of projectRows) merge(r.conn, r.project, null, null)
    for (const r of scopeRows)
      merge(r.conn, r.project, r.allowedTools ?? null, r.argPolicies ?? null)

    return [...byConn.values()]
  }
  if (target.kind === "org") {
    const projects = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.orgId, target.org.id))
    if (!projects.length) return []
    const rows = await connectionsOf(
      inArray(
        connection.projectId,
        projects.map((p) => p.id)
      )
    )
    return rows.map(({ conn, project: p }) => ({
      conn,
      project: p,
      allowedTools: null,
      argPolicies: null,
      prefix: `${p.slug}${SEP}${conn.slug}${SEP}`,
    }))
  }
  if (target.kind === "project") {
    const rows = await connectionsOf(
      eq(connection.projectId, target.project.id)
    )
    return rows.map(({ conn, project: p }) => ({
      conn,
      project: p,
      allowedTools: null,
      argPolicies: null,
      prefix: `${conn.slug}${SEP}`,
    }))
  }
  const rows = await db
    .select({
      conn: connection,
      project,
      allowedTools: scopeConnection.allowedTools,
      argPolicies: scopeConnection.argPolicies,
    })
    .from(scopeConnection)
    .innerJoin(connection, eq(scopeConnection.connectionId, connection.id))
    .innerJoin(project, eq(connection.projectId, project.id))
    .where(eq(scopeConnection.scopeId, target.scope.id))
  // Project scope: plain names. An organization scope spans projects, so the project joins the name.
  const multi = target.scope.projectId === null
  return rows.map(({ conn, project: p, allowedTools, argPolicies }) => ({
    conn,
    project: p,
    allowedTools: allowedTools ?? null,
    argPolicies: argPolicies ?? null,
    prefix: multi ? `${p.slug}${SEP}${conn.slug}${SEP}` : `${conn.slug}${SEP}`,
  }))
}

// Verifies a data-plane token (Authorization: Bearer kh_...), rejecting control-plane admin tokens.
export async function resolveTokenStatus(
  key: string
): Promise<TokenResolution<Access>> {
  const { valid, key: apiKey } = await auth.api.verifyApiKey({ body: { key } })
  if (!valid || !apiKey) return { status: "invalid" }
  const permissions = apiKey.permissions as Record<string, string[]> | null
  if (permissions?.admin?.length) return { status: "forbidden" }
  const owner = await findTokenOwner(apiKey.referenceId, permissions)
  if (!owner) return { status: "invalid" }
  return {
    status: "ok",
    access: {
      target: owner.target,
      links: await linksFor(owner.target),
      mode: toolMode(apiKey.metadata),
      token: {
        id: apiKey.id,
        name: apiKey.name ?? apiKey.id,
        userId: apiKey.referenceId,
        email: owner.email,
        audience: tokenAudience(apiKey.metadata),
        rateLimitPerMin: tokenRateLimit(apiKey.metadata),
        approvalElicitation:
          owner.role === "admin" && tokenCanElicit(apiKey.metadata),
      },
    },
  }
}

export async function resolveToken(key: string): Promise<Access | undefined> {
  const res = await resolveTokenStatus(key)
  return res.status === "ok" ? res.access : undefined
}

// Verifies a control-plane Admin MCP token (/mcp/admin), rejecting data-plane tokens and non-admins.
export async function resolveAdminMcpTokenStatus(
  key: string
): Promise<TokenResolution<AdminMcpAccess>> {
  const { valid, key: apiKey } = await auth.api.verifyApiKey({ body: { key } })
  if (!valid || !apiKey) return { status: "invalid" }
  const permissions = apiKey.permissions as Record<string, string[]> | null
  const perm = parseAdminPermission(permissions)
  if (!perm) return { status: "forbidden" }
  const [owner] = await db
    .select({ role: user.role, banned: user.banned, email: user.email })
    .from(user)
    .where(eq(user.id, apiKey.referenceId))
  if (!owner || owner.banned || owner.role !== "admin")
    return { status: "forbidden" }
  let target: AdminMcpTarget | undefined
  if (perm.kind === "org") {
    const [org] = await db
      .select()
      .from(organization)
      .where(eq(organization.id, perm.id))
    if (org) target = { kind: "org", org }
  } else {
    const [p] = await db.select().from(project).where(eq(project.id, perm.id))
    if (p) target = { kind: "project", project: p }
  }
  if (!target) return { status: "invalid" }
  return {
    status: "ok",
    access: {
      target,
      policy: adminPolicyOf(apiKey.metadata) ?? "provisioner",
      token: {
        id: apiKey.id,
        name: apiKey.name ?? apiKey.id,
        userId: apiKey.referenceId,
        email: owner.email,
        rateLimitPerMin: tokenRateLimit(apiKey.metadata),
      },
    },
  }
}

// A background execution may resume after its original request has ended.
export async function refreshTaskLinks(access: Access) {
  const key = db
    .select({
      enabled: apikey.enabled,
      expiresAt: apikey.expiresAt,
      permissions: apikey.permissions,
      ownerId: apikey.referenceId,
    })
    .from(apikey)
    .where(eq(apikey.id, access.token.id))
    .get()
  if (
    !key?.enabled ||
    key.ownerId !== access.token.userId ||
    (key.expiresAt && key.expiresAt.getTime() <= Date.now())
  )
    return []
  const currentTarget = await findTarget(
    key.ownerId,
    key.permissions ? JSON.parse(key.permissions) : null
  )
  return currentTarget ? linksFor(currentTarget) : []
}
