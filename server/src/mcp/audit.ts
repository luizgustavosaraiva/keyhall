import { randomUUID } from "node:crypto"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { lt } from "drizzle-orm"
import type { Access, AdminMcpAccess, Link } from "../access.js"
import { db } from "../db/index.js"
import { toolCall } from "../db/schema.js"

type Status = (typeof toolCall.$inferSelect)["status"]
type Call = {
  tool: string
  mode: (typeof toolCall.$inferSelect)["mode"]
  link?: Link
  args?: Record<string, unknown>
}
type Report = (status: Status, message?: string) => void

const windows = new Map<string, { expires: number; count: number }>()
const minute = 60_000
function reserveCall({
  id,
  rateLimitPerMin,
}: Pick<Access["token"], "id" | "rateLimitPerMin">): number | null {
  if (rateLimitPerMin === null) {
    windows.delete(id)
    return null
  }
  const now = performance.now()
  let window = windows.get(id)
  if (!window || now >= window.expires) {
    window = { count: 0, expires: now + minute }
    windows.set(id, window)
  }
  if (window.count >= rateLimitPerMin)
    return Math.ceil((window.expires - now) / 1000)
  window.count++
  return null
}

const maxSummaryBytes = 2048
const sensitiveKey = /password|passwd|token|secret|authorization|apikey|cookie/i
function argsSummary(args: Call["args"]) {
  if (!args) return null
  const summary = JSON.stringify(args, (key, value) =>
    sensitiveKey.test(key.replace(/[^a-z]/gi, "")) ? "[REDACTED]" : value
  )
  if (Buffer.byteLength(summary) <= maxSummaryBytes) return summary
  let preview = summary.slice(0, maxSummaryBytes)
  let shortened = JSON.stringify({ truncated: true, preview })
  while (Buffer.byteLength(shortened) > maxSummaryBytes) {
    preview = preview.slice(0, Math.floor(preview.length * 0.8))
    shortened = JSON.stringify({ truncated: true, preview })
  }
  return shortened
}

export function auditLocation(access: Access, link: Link | undefined) {
  if (link) return { orgId: link.project.orgId, projectId: link.project.id }
  const { target } = access
  if (target.kind === "project")
    return { orgId: target.project.orgId, projectId: target.project.id }
  if (target.kind === "scope")
    return { orgId: target.scope.orgId, projectId: target.scope.projectId }
  return {
    orgId: target.kind === "org" ? target.org.id : target.member.orgId,
    projectId: null,
  }
}

export async function auditMcp<T>(
  access: Access,
  call: Call,
  run: (report: Report) => T | Promise<T>
): Promise<T> {
  const start = performance.now()
  const createdAt = new Date()
  const outcome: { status: Status; errorMessage?: string } = { status: "ok" }
  try {
    return await run((status, message) => {
      outcome.status = status
      outcome.errorMessage = message
    })
  } catch (error) {
    if (outcome.status === "ok") {
      outcome.status = "error"
      outcome.errorMessage = "MCP request failed"
    }
    throw error
  } finally {
    try {
      const { orgId, projectId } = auditLocation(access, call.link)
      if (orgId) {
        db.insert(toolCall)
          .values({
            id: randomUUID(),
            orgId,
            projectId,
            tokenId: access.token.id,
            tokenName: access.token.name,
            actor: access.token.email,
            connectionId: call.link?.conn.id,
            connectionSlug: call.link?.conn.slug,
            tool: call.tool,
            mode: call.mode,
            ...outcome,
            durationMs: Math.round(performance.now() - start),
            argsSummary: argsSummary(call.args),
            createdAt,
          })
          .run()
      }
    } catch {
      console.error("Could not write MCP audit entry")
    }
  }
}

export function auditTool(
  access: Access,
  call: Call & { nested?: boolean },
  run: (report: Report) => CallToolResult | Promise<CallToolResult>
) {
  return auditMcp(access, call, async (report) => {
    // The MCP request already used one slot. The sandbox caps its nested calls.
    const retryAfterSeconds = call.nested ? null : reserveCall(access.token)
    if (retryAfterSeconds !== null) {
      const message = `Rate limit exceeded (${access.token.rateLimitPerMin} calls per minute). Try again in ${retryAfterSeconds}s.`
      report("rate_limited", message)
      return {
        isError: true,
        content: [{ type: "text" as const, text: message }],
      }
    }
    // Upstream error content may contain resolved credentials. Store only a safe diagnosis.
    let reported = false
    const result = await run((status, message) => {
      reported = true
      report(status, message)
    })
    if (result.isError && !reported) report("error", "Tool returned an error")
    return result
  })
}

export function auditAdminTool(
  access: AdminMcpAccess,
  call: {
    tool: string
    args?: Record<string, unknown>
  },
  run: (
    report: Report,
    setTarget: (target: {
      projectId?: string | null
      connectionId?: string | null
      connectionSlug?: string | null
    }) => void
  ) => CallToolResult | Promise<CallToolResult>
): Promise<CallToolResult> {
  const start = performance.now()
  const createdAt = new Date()
  const outcome: { status: Status; errorMessage?: string } = { status: "ok" }
  const orgId =
    access.target.kind === "org"
      ? access.target.org.id
      : access.target.project.orgId
  const target: {
    projectId: string | null
    connectionId: string | null
    connectionSlug: string | null
  } = {
    projectId:
      access.target.kind === "project" ? access.target.project.id : null,
    connectionId: null,
    connectionSlug: null,
  }
  return (async () => {
    try {
      const retryAfterSeconds = reserveCall(access.token)
      if (retryAfterSeconds !== null) {
        const message = `Rate limit exceeded (${access.token.rateLimitPerMin} calls per minute). Try again in ${retryAfterSeconds}s.`
        outcome.status = "rate_limited"
        outcome.errorMessage = message
        return {
          isError: true,
          content: [{ type: "text" as const, text: message }],
        }
      }
      let reported = false
      const result = await run(
        (status, message) => {
          reported = true
          outcome.status = status
          outcome.errorMessage = message
        },
        (next) => {
          if (next.projectId !== undefined) target.projectId = next.projectId
          if (next.connectionId !== undefined)
            target.connectionId = next.connectionId
          if (next.connectionSlug !== undefined)
            target.connectionSlug = next.connectionSlug
        }
      )
      if (result.isError && !reported) {
        outcome.status = "error"
        outcome.errorMessage = "Admin tool returned an error"
      }
      return result
    } catch (error) {
      if (outcome.status === "ok") {
        outcome.status = "error"
        outcome.errorMessage = "Admin MCP request failed"
      }
      throw error
    } finally {
      try {
        if (orgId) {
          db.insert(toolCall)
            .values({
              id: randomUUID(),
              orgId,
              projectId: target.projectId,
              tokenId: access.token.id,
              tokenName: access.token.name,
              actor: access.token.email,
              connectionId: target.connectionId,
              connectionSlug: target.connectionSlug,
              tool: call.tool,
              mode: "tools",
              ...outcome,
              durationMs: Math.round(performance.now() - start),
              argsSummary: argsSummary(call.args),
              createdAt,
            })
            .run()
        }
      } catch {
        console.error("Could not write Admin MCP audit entry")
      }
    }
  })()
}

export function startAuditMaintenance() {
  const days = Number(process.env.KEYHALL_AUDIT_RETENTION_DAYS ?? 30)
  const retentionMs =
    (Number.isFinite(days) && days > 0 ? days : 30) * 86_400_000
  function purge() {
    try {
      db.delete(toolCall)
        .where(lt(toolCall.createdAt, new Date(Date.now() - retentionMs)))
        .run()
    } catch {
      console.error("Could not purge expired MCP audit entries")
    }
  }
  purge()
  setInterval(purge, 3_600_000).unref()
  setInterval(() => {
    const now = performance.now()
    for (const [id, window] of windows) {
      if (window.expires <= now) windows.delete(id)
    }
  }, minute).unref()
}
