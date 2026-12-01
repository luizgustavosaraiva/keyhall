import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { and, eq, gt } from "drizzle-orm"
import { db } from "./db/index.js"
import { project, toolApproval, toolCall } from "./db/schema.js"

export const decided = new EventEmitter()
decided.setMaxListeners(0)

export function decideApproval(
  id: string,
  decision: "approve" | "deny",
  by: string
) {
  const status = decision === "approve" ? "approved" : "denied"
  const now = new Date()
  const row = db
    .update(toolApproval)
    .set({ status, decidedBy: by, decidedAt: now })
    .where(
      and(
        eq(toolApproval.id, id),
        eq(toolApproval.status, "pending"),
        gt(toolApproval.expiresAt, now)
      )
    )
    .returning()
    .get()
  if (!row) return false
  if (row.kind === "admin_action") {
    const targetProject = row.targetProjectId
      ? db
          .select({ id: project.id, orgId: project.orgId })
          .from(project)
          .where(eq(project.id, row.targetProjectId))
          .get()
      : undefined
    if (targetProject) {
      try {
        db.insert(toolCall)
          .values({
            id: randomUUID(),
            orgId: targetProject.orgId,
            projectId: targetProject.id,
            tokenId: row.tokenId,
            tokenName: row.tokenName,
            actor: by,
            connectionId: row.connectionId,
            connectionSlug: null,
            tool:
              decision === "approve"
                ? "admin__approval_approved"
                : "admin__approval_denied",
            mode: "tools",
            status: decision === "approve" ? "ok" : "denied",
            durationMs: 0,
            argsSummary: JSON.stringify({
              approvalId: row.id,
              action: row.tool,
              exposedName: row.exposedName,
              decision,
            }),
            errorMessage: decision === "deny" ? `Denied by ${by}` : null,
          })
          .run()
      } catch (err) {
        console.error("admin approval audit write failed:", err)
      }
    }
  }
  decided.emit(id, status)
  return true
}
