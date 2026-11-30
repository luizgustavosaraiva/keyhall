import { EventEmitter } from "node:events"
import { and, eq, gt } from "drizzle-orm"
import { db } from "./db/index.js"
import { toolApproval } from "./db/schema.js"

export const decided = new EventEmitter()
decided.setMaxListeners(0)

export function decideApproval(
  id: string,
  decision: "approve" | "deny",
  by: string
) {
  const status = decision === "approve" ? "approved" : "denied"
  const now = new Date()
  const result = db
    .update(toolApproval)
    .set({ status, decidedBy: by, decidedAt: now })
    .where(
      and(
        eq(toolApproval.id, id),
        eq(toolApproval.status, "pending"),
        gt(toolApproval.expiresAt, now)
      )
    )
    .run()
  if (result.changes !== 1) return false
  decided.emit(id, status)
  return true
}
