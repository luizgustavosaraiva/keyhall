import type { Context } from "hono"
import { createMiddleware } from "hono/factory"
import { auth } from "../auth.js"

type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>

export type AdminEnv = { Variables: { session: Session } }

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"])

function originOf(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.origin === "null" ? null : parsed.origin
  } catch {
    return null
  }
}

function allowedOrigins(c: Context): Set<string> {
  const allowed = new Set<string>()
  const baseOrigin = originOf(process.env.BETTER_AUTH_URL?.trim())
  if (baseOrigin) allowed.add(baseOrigin)
  for (const entry of process.env.TRUSTED_ORIGINS?.split(",") ?? []) {
    const o = originOf(entry.trim())
    if (o) allowed.add(o)
  }
  if (!allowed.size) {
    const url = new URL(c.req.url)
    const proto =
      c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() ??
      url.protocol.slice(0, -1)
    const host =
      c.req.header("x-forwarded-host")?.split(",")[0]?.trim() ??
      c.req.header("host") ??
      url.host
    allowed.add(`${proto}://${host}`)
  }
  return allowed
}

// Defends cookie-authenticated state-changing endpoints against cross-origin and
// cross-subdomain CSRF (including simple text/plain or form-encoded requests).
function checkCsrf(c: Context) {
  if (!MUTATING.has(c.req.method.toUpperCase())) return null
  const fetchSite = c.req.header("sec-fetch-site")?.toLowerCase()
  if (fetchSite === "cross-site")
    return c.json({ error: "cross-site request blocked" }, 403)
  const reqOrigin =
    originOf(c.req.header("origin")) ?? originOf(c.req.header("referer"))
  if (!reqOrigin || !allowedOrigins(c).has(reqOrigin))
    return c.json({ error: "invalid request origin" }, 403)
  const contentType = c.req.header("content-type")?.trim().toLowerCase()
  const contentLength = Number(c.req.header("content-length") ?? "0")
  const hasBody =
    contentLength > 0 || !!c.req.header("transfer-encoding") || !!contentType
  if (hasBody && !contentType?.startsWith("application/json")) {
    return c.json({ error: "content-type must be application/json" }, 415)
  }
  return null
}

export const requireAdmin = createMiddleware<AdminEnv>(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: "not authenticated" }, 401)
  const csrfError = checkCsrf(c)
  if (csrfError) return csrfError
  if (session.user.role !== "admin")
    return c.json({ error: "access denied" }, 403)
  c.set("session", session)
  await next()
})

// Any signed-in user: admins and members. What a member may do is checked by each route.
export const requireUser = createMiddleware<AdminEnv>(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ error: "not authenticated" }, 401)
  const csrfError = checkCsrf(c)
  if (csrfError) return csrfError
  if (session.user.banned) return c.json({ error: "access denied" }, 403)
  c.set("session", session)
  await next()
})
