import { createHash, randomUUID } from "node:crypto"
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm"
import { Hono } from "hono"
import * as z from "zod"
import type { Access, AdminMcpAccess, Link } from "./access.js"
import { decideApproval, decided } from "./approval-decisions.js"
import { approvalRule } from "./approval-rules.js"
import { db } from "./db/index.js"
import { connection, project, toolApproval } from "./db/schema.js"
import { notifyApproval } from "./notifications.js"
import { type AdminEnv, requireAdmin } from "./routes/middleware.js"
import { APPROVAL_LIMITS, approvalTiming, writeSetting } from "./settings.js"

// Tools that need an admin's approval on every call. The agent's call waits a little for the
// decision (in the panel), so an admin watching approves it in place. Past that, the agent is
// told to repeat the same call later: the approval then holds for that exact call (same token,
// tool and arguments) until it expires, once. Unattended runs never hang; they get a clear
// "waiting for approval".

// Arguments as canonical JSON (sorted keys), so the same call gets the same key.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])])
    )
  return value
}

export type AdminAction =
  | "create_stdio"
  | "create_custom_url"
  | "update_scope"
  | "delete_connection"

const callKeyOf = (
  tokenId: string,
  connectionId: string,
  tool: string,
  args: unknown
) =>
  createHash("sha256")
    .update(
      JSON.stringify([tokenId, connectionId, tool, canonical(args ?? {})])
    )
    .digest("hex")

export const adminCallKeyOf = (
  tokenId: string,
  action: AdminAction,
  projectId: string,
  args: unknown
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "admin_action",
        tokenId,
        action,
        projectId,
        canonical(args ?? {}),
      ])
    )
    .digest("hex")

export type Outcome =
  | { status: "approved" }
  | { status: "denied"; by: string | null }
  | { status: "pending"; id: string }

// Marks an approval used; only one caller wins it.
function claim(id: string) {
  const res = db
    .update(toolApproval)
    .set({ status: "used" })
    .where(
      and(
        eq(toolApproval.id, id),
        eq(toolApproval.status, "approved"),
        gt(toolApproval.expiresAt, new Date())
      )
    )
    .run()
  return res.changes === 1
}

export async function requestApproval(
  access: Access,
  link: Link,
  tool: string,
  exposedName: string,
  args: unknown,
  deadline: number,
  task?: {
    id: string
    signal: AbortSignal
    pending: (approvalId: string) => void
  }
): Promise<Outcome> {
  const baseKey = callKeyOf(access.token.id, link.conn.id, tool, args)
  // An approval for a task belongs to that execution only, including retries of tools/call.
  const callKey = task ? `${baseKey}:${task.id}` : baseKey
  const timing = approvalTiming()
  const now = new Date()
  const open = db
    .select()
    .from(toolApproval)
    .where(
      and(
        eq(toolApproval.callKey, callKey),
        inArray(toolApproval.status, ["pending", "approved"]),
        gt(toolApproval.expiresAt, now)
      )
    )
    .orderBy(desc(toolApproval.createdAt))
    .all()
  const approved = open.find((a) => a.status === "approved")
  if (approved && claim(approved.id)) return { status: "approved" }
  let pending = open.find((a) => a.status === "pending")
  if (!pending) {
    pending = db
      .insert(toolApproval)
      .values({
        id: randomUUID(),
        connectionId: link.conn.id,
        tool,
        exposedName,
        args: args ?? {},
        callKey,
        tokenId: access.token.id,
        tokenName: access.token.name,
        requestedBy: access.token.email,
        expiresAt: new Date(
          Math.min(
            now.getTime() + timing.validMinutes * 60_000,
            task ? deadline : Infinity
          )
        ),
      })
      .returning()
      .get()
    notifyApproval({
      id: pending.id,
      tool,
      exposedName,
      connection: link.conn.name,
      tokenName: pending.tokenName,
      requestedBy: pending.requestedBy,
      args: pending.args,
      expiresAt: pending.expiresAt,
    })
  }
  const id = pending.id
  task?.pending(id)
  const remaining = Math.min(deadline, pending.expiresAt.getTime()) - Date.now()
  if (remaining <= 0 || task?.signal.aborted) return { status: "pending", id }
  const decision = await new Promise<"approved" | "denied" | "timeout">(
    (resolve) => {
      const done = (d: "approved" | "denied" | "timeout") => {
        clearTimeout(timer)
        decided.off(id, done)
        task?.signal.removeEventListener("abort", abort)
        resolve(d)
      }
      const abort = () => done("timeout")
      const timer = setTimeout(abort, remaining)
      decided.on(id, done)
      task?.signal.addEventListener("abort", abort, { once: true })
    }
  )
  if (decision === "timeout" || task?.signal.aborted)
    return { status: "pending", id }
  if (decision === "denied") {
    const [row] = await db
      .select({ by: toolApproval.decidedBy })
      .from(toolApproval)
      .where(eq(toolApproval.id, id))
    return { status: "denied", by: row?.by ?? null }
  }
  return claim(id) ? { status: "approved" } : { status: "pending", id }
}

export async function requestAdminApproval(
  access: AdminMcpAccess,
  opts: {
    action: AdminAction
    exposedName: string
    projectId: string
    projectName: string
    connectionId?: string | null
    targetLabel?: string
    // Canonical input used for callKey matching.
    args: unknown
    // Optional enriched payload shown to admins in the panel / notifications.
    displayArgs?: unknown
    deadline: number
  }
): Promise<Outcome> {
  const callKey = adminCallKeyOf(
    access.token.id,
    opts.action,
    opts.projectId,
    opts.args
  )
  const timing = approvalTiming()
  const now = new Date()
  const open = db
    .select()
    .from(toolApproval)
    .where(
      and(
        eq(toolApproval.kind, "admin_action"),
        eq(toolApproval.callKey, callKey),
        inArray(toolApproval.status, ["pending", "approved"]),
        gt(toolApproval.expiresAt, now)
      )
    )
    .orderBy(desc(toolApproval.createdAt))
    .all()
  const approved = open.find((a) => a.status === "approved")
  if (approved && claim(approved.id)) return { status: "approved" }
  let pending = open.find((a) => a.status === "pending")
  if (!pending) {
    pending = db
      .insert(toolApproval)
      .values({
        id: randomUUID(),
        kind: "admin_action",
        connectionId: opts.connectionId ?? null,
        targetProjectId: opts.projectId,
        tool: opts.action,
        exposedName: opts.exposedName,
        args: opts.displayArgs ?? opts.args ?? {},
        callKey,
        tokenId: access.token.id,
        tokenName: access.token.name,
        requestedBy: access.token.email,
        expiresAt: new Date(now.getTime() + timing.validMinutes * 60_000),
      })
      .returning()
      .get()
    notifyApproval({
      id: pending.id,
      tool: opts.action,
      exposedName: `${opts.exposedName} (${opts.action})`,
      connection: opts.targetLabel ?? `Admin MCP · ${opts.projectName}`,
      tokenName: pending.tokenName,
      requestedBy: pending.requestedBy,
      args: pending.args,
      expiresAt: pending.expiresAt,
    })
  }
  const id = pending.id
  const remaining = opts.deadline - Date.now()
  if (remaining <= 0) return { status: "pending", id }
  const decision = await new Promise<"approved" | "denied" | "timeout">(
    (resolve) => {
      const done = (d: "approved" | "denied" | "timeout") => {
        clearTimeout(timer)
        decided.off(id, done)
        resolve(d)
      }
      const timer = setTimeout(() => done("timeout"), remaining)
      decided.on(id, done)
    }
  )
  if (decision === "timeout") return { status: "pending", id }
  if (decision === "denied") {
    const [row] = await db
      .select({ by: toolApproval.decidedBy })
      .from(toolApproval)
      .where(eq(toolApproval.id, id))
    return { status: "denied", by: row?.by ?? null }
  }
  return claim(id) ? { status: "approved" } : { status: "pending", id }
}

export function recordElicitedApproval(
  access: Access,
  link: Link,
  tool: string,
  exposedName: string,
  args: unknown
) {
  const now = new Date()
  db.insert(toolApproval)
    .values({
      id: randomUUID(),
      connectionId: link.conn.id,
      tool,
      exposedName,
      args: args ?? {},
      callKey: callKeyOf(access.token.id, link.conn.id, tool, args),
      tokenId: access.token.id,
      tokenName: access.token.name,
      requestedBy: access.token.email,
      expiresAt: new Date(
        now.getTime() + approvalTiming().validMinutes * 60_000
      ),
      status: "used",
      decidedBy: "mcp-elicitation",
      decidedAt: now,
    })
    .run()
}

const statusOf = (a: typeof toolApproval.$inferSelect) =>
  (a.status === "pending" || a.status === "approved") &&
  a.expiresAt.getTime() <= Date.now()
    ? "expired"
    : a.status

export const approvals = new Hono<AdminEnv>()
  .use(requireAdmin)
  // Pending first, then the latest decisions.
  .get("/", async (c) => {
    const rows = await db
      .select({
        a: toolApproval,
        connection: { id: connection.id, name: connection.name },
        project: { id: project.id, orgId: project.orgId, name: project.name },
      })
      .from(toolApproval)
      .leftJoin(connection, eq(toolApproval.connectionId, connection.id))
      .leftJoin(
        project,
        sql`${project.id} = coalesce(${toolApproval.targetProjectId}, ${connection.projectId})`
      )
      .orderBy(desc(toolApproval.createdAt))
      .limit(100)
    return c.json(
      rows
        .filter(({ a, connection: conn, project: p }) =>
          a.kind === "tool" ? !!(conn && p) : !!p
        )
        .map(({ a, connection: conn, project: p }) => ({
          id: a.id,
          kind: a.kind,
          tool: a.tool,
          exposedName: a.exposedName,
          args: a.args,
          tokenName: a.tokenName,
          requestedBy: a.requestedBy,
          status: statusOf(a),
          decidedBy: a.decidedBy,
          decidedAt: a.decidedAt,
          expiresAt: a.expiresAt,
          createdAt: a.createdAt,
          connection: conn?.id ? conn : null,
          project: p,
        }))
    )
  })
  .post("/:id/:decision{approve|deny}", async (c) => {
    if (
      !decideApproval(
        c.req.param("id"),
        c.req.param("decision") === "approve" ? "approve" : "deny",
        c.get("session").user.email
      )
    )
      return c.json({ error: "no longer pending" }, 409)
    return c.body(null, 204)
  })
  // How long calls wait and approvals hold; the environment gives only the starting values.
  .get("/settings", (c) =>
    c.json({ ...approvalTiming(), limits: APPROVAL_LIMITS })
  )
  .put("/settings", async (c) => {
    const { waitSeconds: w, validMinutes: v } = APPROVAL_LIMITS
    const input = z
      .object({
        waitSeconds: z.number().int().min(w.min).max(w.max),
        validMinutes: z.number().int().min(v.min).max(v.max),
      })
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    writeSetting("approvals", input.data)
    return c.json(approvalTiming())
  })
  // Which tools of a connection need approval.
  .put("/rules/:connectionId", async (c) => {
    const input = z
      .union([
        z.object({ rules: z.array(approvalRule) }),
        z.object({ tools: z.array(z.string().min(1)) }),
      ])
      .safeParse(await c.req.json())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const rules = "rules" in input.data ? input.data.rules : null
    const tools = [
      ...new Set(
        "rules" in input.data
          ? input.data.rules.map((rule) => rule.tool)
          : input.data.tools
      ),
    ]
    const res = db
      .update(connection)
      .set({ approvalTools: tools.length ? tools : null, approvalRules: rules })
      .where(eq(connection.id, c.req.param("connectionId")))
      .run()
    if (res.changes !== 1) return c.json({ error: "connection not found" }, 404)
    return c.body(null, 204)
  })
