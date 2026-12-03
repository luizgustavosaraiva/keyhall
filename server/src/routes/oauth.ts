import { randomUUID } from "node:crypto"
import { auth as mcpAuth } from "@modelcontextprotocol/sdk/client/auth.js"
import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { auth } from "../auth.js"
import { db } from "../db/index.js"
import { connection, project, toolCall } from "../db/schema.js"
import { ConnectionOAuthProvider } from "../mcp/oauth-provider.js"
import { pluginOf } from "../native/index.js"
import { exchangeCode } from "../native/oauth2.js"

function auditOAuthHandoff(
  conn: typeof connection.$inferSelect,
  actor: string,
  status: "ok" | "error",
  errorMessage?: string
) {
  const proj = conn.projectId
    ? db
        .select({ id: project.id, orgId: project.orgId })
        .from(project)
        .where(eq(project.id, conn.projectId))
        .get()
    : undefined
  if (!proj) return
  try {
    db.insert(toolCall)
      .values({
        id: randomUUID(),
        orgId: proj.orgId,
        projectId: proj.id,
        tokenId: "panel-oauth",
        tokenName: "Panel OAuth",
        actor,
        connectionId: conn.id,
        connectionSlug: conn.slug,
        tool: "admin__oauth_handoff_completed",
        mode: "tools",
        status,
        durationMs: 0,
        argsSummary: JSON.stringify({ connectionId: conn.id, slug: conn.slug }),
        errorMessage: errorMessage ?? null,
      })
      .run()
  } catch (err) {
    console.error("oauth handoff audit write failed:", err)
  }
}

// Browser callback after the admin authorizes keyhall at the upstream.
// If the admin's browser does not yet have a KeyHall session (e.g. opened from mobile or
// another browser via an Admin MCP link), validates state first and redirects to /login?next=...
// so login completes the OAuth exchange seamlessly while still enforcing admin authentication.
export const oauth = new Hono().get("/callback", async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (session && (session.user.role !== "admin" || session.user.banned)) {
    return c.json({ error: "access denied" }, 403)
  }

  const { code, state, error } = c.req.query()
  const id = state?.split(".")[0]
  const [conn] = id
    ? await db.select().from(connection).where(eq(connection.id, id))
    : []
  if (!conn || !state || conn.oauthState !== state) {
    return c.redirect("/?oauth=estado-invalido")
  }

  if (!session) {
    const params = new URLSearchParams()
    if (code) params.set("code", code)
    params.set("state", state)
    if (error) params.set("error", error)
    const next = `/api/oauth/callback?${params.toString()}`
    return c.redirect(`/login?next=${encodeURIComponent(next)}`)
  }

  const fail = async (message: string) => {
    await db
      .update(connection)
      .set({ status: "error", lastError: message, oauthState: null })
      .where(eq(connection.id, conn.id))
    auditOAuthHandoff(conn, session.user.email, "error", message)
    return c.redirect(`/?oauth=erro&conexao=${conn.slug}`)
  }
  if (error || !code) return fail(error ?? "no authorization code")
  try {
    if (conn.kind === "native") await exchangeCode(conn, pluginOf(conn), code)
    else
      await mcpAuth(new ConnectionOAuthProvider(conn), {
        serverUrl: conn.url,
        authorizationCode: code,
      })
    await db
      .update(connection)
      .set({
        status: "connected",
        lastError: null,
        oauthState: null,
        codeVerifierEnc: null,
      })
      .where(eq(connection.id, conn.id))
    auditOAuthHandoff(conn, session.user.email, "ok")
    return c.redirect(`/?oauth=ok&conexao=${conn.slug}`)
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
})
