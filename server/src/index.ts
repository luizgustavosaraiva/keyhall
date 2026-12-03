import "./http.js"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"
import { serve } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { Hono } from "hono"
import { createMiddleware } from "hono/factory"
import {
  type Access,
  type AdminMcpAccess,
  resolveAdminMcpTokenStatus,
  resolveTokenStatus,
} from "./access.js"
import { approvals } from "./approvals.js"
import { auth } from "./auth.js"
import { assertEncryptionKey } from "./crypto.js"
import { runMigrations } from "./db/migrate.js"
import { handleAdminMcp } from "./mcp/admin.js"
import { startAuditMaintenance } from "./mcp/audit.js"
import { handleMcp } from "./mcp/gateway.js"
import { startTaskMaintenance } from "./mcp/tasks.js"
import { notifications, notificationWebhooks } from "./notifications.js"
import { admin } from "./routes/admin.js"
import { adminAudit } from "./routes/admin-audit.js"
import { adminSecrets } from "./routes/admin-secrets.js"
import { adminSkills } from "./routes/admin-skills.js"
import {
  adminResourceMetadataUrl,
  mcpOAuth,
  mcpOAuthConsent,
  resourceMetadataUrl,
} from "./routes/mcp-oauth.js"
import { oauth } from "./routes/oauth.js"
import { proxy } from "./routes/proxy.js"
import { secretsApi } from "./routes/secrets.js"
import { announceSetup, setup } from "./routes/setup.js"
import { adminTeam, invite, me } from "./routes/team.js"
import { version } from "./version.js"

assertEncryptionKey()
runMigrations()
startAuditMaintenance()
startTaskMaintenance()
await announceSetup()

const app = new Hono()

app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw))
app.get("/api/health", (c) => c.json({ ok: true, version }))
app.route("/api/admin/audit", adminAudit)
app.route("/api/admin/secrets", adminSecrets)
app.route("/api/admin/skills", adminSkills)
app.route("/api/admin/members", adminTeam)
app.route("/api/admin/approvals", approvals)
app.route("/api/admin/notifications", notifications)
app.route("/api/webhooks", notificationWebhooks)
app.route("/api/admin", admin)
app.route("/api/setup", setup)
// Team: invitation links (public) and the member's own side of the panel.
app.route("/api/invite", invite)
app.route("/api/me", me)
app.route("/api/oauth", oauth)
app.route("/api/mcp-oauth", mcpOAuthConsent)
// OAuth for MCP clients: metadata, client registration and token (see mcp-oauth.ts).
app.route("/", mcpOAuth)

// Consumers send the token as Authorization: Bearer kh_... The token decides the reach:
// the organization, a project or a scope. Control-plane admin tokens are rejected with 403.
const requireToken = createMiddleware<{ Variables: { access: Access } }>(
  async (c, next) => {
    // On /mcp, a 401 tells MCP clients where to get a token by OAuth (RFC 9728).
    const isMcp = c.req.path === "/mcp" || c.req.path.startsWith("/mcp/")
    const challenge = (error?: string) =>
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${resourceMetadataUrl(c)}"${error ? `, error="${error}"` : ""}`
      )
    const key = c.req.header("authorization")?.replace(/^Bearer\s+/i, "")
    if (!key) {
      if (isMcp) challenge()
      return c.json({ error: "missing token" }, 401)
    }
    const resolved = await resolveTokenStatus(key)
    if (resolved.status === "forbidden")
      return c.json({ error: "admin tokens cannot access the data plane" }, 403)
    if (resolved.status === "invalid") {
      // A revoked or expired token on /mcp: 401 so the client signs in again.
      if (!isMcp) return c.json({ error: "invalid token" }, 403)
      challenge("invalid_token")
      return c.json({ error: "invalid token" }, 401)
    }
    const access = resolved.access
    if (isMcp && access.token.audience === "rest")
      return c.json({ error: "REST-only tokens cannot access /mcp" }, 403)
    // Legacy /mcp/<scope> URL: the token's scope must be the one in the URL.
    const slug = c.req.param("scope")
    if (
      slug &&
      (access.target.kind !== "scope" || access.target.scope.slug !== slug)
    )
      return c.json({ error: "token not valid for this scope" }, 403)
    c.set("access", access)
    await next()
  }
)

// Control-plane MCP endpoint (/mcp/admin): accepts only Admin MCP tokens owned by an active admin.
const requireAdminMcpToken = createMiddleware<{
  Variables: { adminAccess: AdminMcpAccess }
}>(async (c, next) => {
  const challenge = (error?: string) =>
    c.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${adminResourceMetadataUrl(c)}"${error ? `, error="${error}"` : ""}`
    )
  const key = c.req.header("authorization")?.replace(/^Bearer\s+/i, "")
  if (!key) {
    challenge()
    return c.json({ error: "missing token" }, 401)
  }
  const resolved = await resolveAdminMcpTokenStatus(key)
  if (resolved.status === "forbidden")
    return c.json(
      { error: "admin MCP token owned by an active admin is required" },
      403
    )
  if (resolved.status === "invalid") {
    challenge("invalid_token")
    return c.json({ error: "invalid token" }, 401)
  }
  c.set("adminAccess", resolved.access)
  await next()
})

// Control-plane MCP must be registered before /mcp/:scope so "admin" never matches a scope.
app.all("/mcp/admin", requireAdminMcpToken, (c) =>
  handleAdminMcp(c.get("adminAccess"), c.req.raw)
)

// MCP endpoint. /mcp/<scope> keeps working for consumers configured that way.
app.all("/mcp", requireToken, (c) => handleMcp(c.get("access"), c.req.raw))
app.all("/mcp/:scope", requireToken, (c) =>
  handleMcp(c.get("access"), c.req.raw)
)

// HTTP route for API connections: keyhall injects the key and forwards.
app.use("/api/proxy/*", requireToken)
app.route("/api/proxy", proxy)

// Vault for machines (scripts, CI, deploys): the token decides which secrets it reaches.
app.use("/api/secrets/*", requireToken)
app.use("/api/secrets", requireToken)
app.route("/api/secrets", secretsApi)

// In production the panel (web/dist) is served by the same process.
const panel = resolve(import.meta.dirname, "../../web/dist")
app.use("/*", serveStatic({ root: panel }))
app.get("*", serveStatic({ root: panel, path: "index.html" }))

export function listeningUrl({ address, family, port }: AddressInfo) {
  const host =
    address === "0.0.0.0"
      ? "127.0.0.1"
      : family === "IPv6"
        ? `[${address === "::" ? "::1" : address}]`
        : address
  return `http://${host}:${port}`
}

const port = Number(process.env.PORT ?? 8787)
export const server = serve(
  { fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" },
  (info) => {
    console.log(`keyhall listening on ${listeningUrl(info)}`)
  }
)
