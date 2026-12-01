import { randomUUID } from "node:crypto"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  type CallToolResult,
  CancelTaskRequestSchema,
  ErrorCode,
  GetTaskPayloadRequestSchema,
  GetTaskRequestSchema,
  ListTasksRequestSchema,
  McpError,
  RELATED_TASK_META_KEY,
  type Task,
} from "@modelcontextprotocol/sdk/types.js"
import { and, desc, eq, gt, inArray, lt, lte, or } from "drizzle-orm"
import type { Access } from "../access.js"
import { decrypt, encrypt } from "../crypto.js"
import { db } from "../db/index.js"
import { mcpTask, toolApproval } from "../db/schema.js"
import { auditLocation } from "./audit.js"

type Row = typeof mcpTask.$inferSelect
const ttlDefault = 3_600_000
const activeStatuses = ["working", "input_required"] as const
const active = (status: Row["status"]) =>
  status === "working" || status === "input_required"
const live = new Map<string, { abort: AbortController; done: Promise<void> }>()
const owns = (tokenId: string) =>
  and(eq(mcpTask.tokenId, tokenId), gt(mcpTask.expiresAt, new Date()))
const pending = (id: string) =>
  and(
    eq(mcpTask.id, id),
    inArray(mcpTask.status, [...activeStatuses]),
    gt(mcpTask.expiresAt, new Date())
  )

function task(row: Row): Task {
  return {
    taskId: row.id,
    status: row.status,
    ttl: row.ttlMs,
    createdAt: row.createdAt.toISOString(),
    lastUpdatedAt: row.updatedAt.toISOString(),
    pollInterval: 1000,
    ...(row.error ? { statusMessage: row.error } : {}),
  }
}

function read(tokenId: string, id: string) {
  const row = db
    .select()
    .from(mcpTask)
    .where(and(owns(tokenId), eq(mcpTask.id, id)))
    .get()
  if (!row) throw new McpError(ErrorCode.InvalidParams, "Task not found")
  return row
}

function closeApproval(id: string | null) {
  if (!id) return
  db.update(toolApproval)
    .set({ expiresAt: new Date() })
    .where(
      and(
        eq(toolApproval.id, id),
        inArray(toolApproval.status, ["pending", "approved"])
      )
    )
    .run()
}

export type TaskRun = {
  id: string
  signal: AbortSignal
  deadline: number
  pending: (approvalId: string) => void
  working: () => void
}

export async function beginTask(
  access: Access,
  name: string,
  ttl: number | undefined,
  run: (task: TaskRun) => Promise<CallToolResult>
) {
  if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl < 1))
    throw new McpError(
      ErrorCode.InvalidParams,
      "Task TTL must be a positive integer"
    )
  if (live.size >= 256)
    throw new McpError(ErrorCode.InternalError, "Too many active tasks")
  const link = access.links.find((l) => name.startsWith(l.prefix))
  const { orgId } = auditLocation(access, link)
  if (!orgId)
    throw new McpError(
      ErrorCode.InvalidParams,
      "Task organization is unavailable"
    )
  const ttlMs = Math.min(ttl ?? ttlDefault, ttlDefault)
  const deadline = Date.now() + ttlMs
  const created = db
    .insert(mcpTask)
    .values({
      id: randomUUID(),
      tokenId: access.token.id,
      orgId,
      connectionId: link?.conn.id,
      tool: name,
      status: "working",
      ttlMs,
      expiresAt: new Date(deadline),
    })
    .returning()
    .get()
  const { id } = created
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), ttlMs).unref()
  let approvalId: string | null = null
  const done = Promise.resolve()
    .then(async () => {
      try {
        const result = await run({
          id,
          signal: abort.signal,
          deadline,
          pending: (approval) => {
            approvalId = approval
            db.update(mcpTask)
              .set({ status: "input_required", approvalId })
              .where(pending(id))
              .run()
          },
          working: () => {
            db.update(mcpTask)
              .set({ status: "working" })
              .where(pending(id))
              .run()
          },
        })
        db.update(mcpTask)
          .set({
            status: result.isError ? "failed" : "completed",
            resultEnc: encrypt(result),
          })
          .where(pending(id))
          .run()
      } catch {
        db.update(mcpTask)
          .set({ status: "failed", error: "Tool execution failed" })
          .where(pending(id))
          .run()
      } finally {
        closeApproval(approvalId)
        clearTimeout(timer)
        live.delete(id)
      }
    })
    .catch(() => console.error("Could not finalize MCP task"))
  live.set(id, { abort, done })
  // Give the worker a turn to record a panel approval before returning the task handle.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const initial = db.select().from(mcpTask).where(eq(mcpTask.id, id)).get()
  return {
    task: task(initial?.status === "input_required" ? initial : created),
  }
}

export function registerTaskHandlers(server: Server, tokenId: () => string) {
  server.setRequestHandler(GetTaskRequestSchema, ({ params }) =>
    task(read(tokenId(), params.taskId))
  )
  server.setRequestHandler(ListTasksRequestSchema, ({ params }) => {
    const owner = tokenId()
    const cursor = params?.cursor ? read(owner, params.cursor) : undefined
    const before =
      cursor &&
      or(
        lt(mcpTask.createdAt, cursor.createdAt),
        and(eq(mcpTask.createdAt, cursor.createdAt), lt(mcpTask.id, cursor.id))
      )
    const rows = db
      .select()
      .from(mcpTask)
      .where(and(owns(owner), before))
      .orderBy(desc(mcpTask.createdAt), desc(mcpTask.id))
      .limit(101)
      .all()
    return {
      tasks: rows.slice(0, 100).map(task),
      ...(rows.length > 100 && { nextCursor: rows[99].id }),
    }
  })
  server.setRequestHandler(CancelTaskRequestSchema, ({ params }) => {
    const owner = tokenId()
    const row = read(owner, params.taskId)
    const cancelled = db.transaction(() => {
      const updated = db
        .update(mcpTask)
        .set({ status: "cancelled", error: "Client cancelled task execution" })
        .where(and(owns(owner), pending(row.id)))
        .returning()
        .get()
      if (!updated)
        throw new McpError(ErrorCode.InvalidParams, "Task is already terminal")
      closeApproval(row.approvalId)
      return updated
    })
    live.get(row.id)?.abort.abort()
    return task(cancelled)
  })
  server.setRequestHandler(
    GetTaskPayloadRequestSchema,
    async ({ params }, { signal }) => {
      const owner = tokenId()
      let row = read(owner, params.taskId)
      const running = live.get(row.id)
      if (active(row.status) && running) {
        // Stop waiting when the client disconnects or the requested lifetime is over.
        const stop = AbortSignal.any([
          signal,
          AbortSignal.timeout(
            Math.max(0, row.expiresAt.getTime() - Date.now())
          ),
          running.abort.signal,
        ])
        await new Promise<void>((resolve) => {
          if (stop.aborted) return resolve()
          const finish = () => {
            stop.removeEventListener("abort", finish)
            resolve()
          }
          stop.addEventListener("abort", finish, { once: true })
          void running.done.then(finish)
        })
        row = read(owner, params.taskId)
      }
      const result = decrypt<CallToolResult>(row.resultEnc)
      if (!result)
        throw new McpError(
          ErrorCode.InvalidParams,
          row.error ?? "Task result is unavailable"
        )
      return {
        ...result,
        _meta: { ...result._meta, [RELATED_TASK_META_KEY]: { taskId: row.id } },
      }
    }
  )
}

export function startTaskMaintenance() {
  // In-process executions cannot be replayed safely after a restart.
  db.transaction(() => {
    const interrupted = db
      .update(mcpTask)
      .set({ status: "failed", error: "Server stopped during task execution" })
      .where(inArray(mcpTask.status, [...activeStatuses]))
      .returning({ approvalId: mcpTask.approvalId })
      .all()
    for (const row of interrupted) closeApproval(row.approvalId)
  })
  const purge = () => {
    try {
      db.delete(mcpTask).where(lte(mcpTask.expiresAt, new Date())).run()
    } catch {
      console.error("Could not purge expired MCP tasks")
    }
  }
  purge()
  setInterval(purge, 60_000).unref()
}
