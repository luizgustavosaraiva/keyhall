import { and, desc, eq, lt, or, type SQL, sql } from "drizzle-orm"
import { Hono } from "hono"
import * as z from "zod"
import { db } from "../db/index.js"
import { toolCall } from "../db/schema.js"
import { type AdminEnv, requireAdmin } from "./middleware.js"

const query = z.object({
  orgId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  tokenId: z.string().min(1).optional(),
  connectionId: z.string().min(1).optional(),
  status: z.enum(toolCall.status.enumValues).optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .regex(/^\d{1,13}:[0-9a-f-]{36}$/)
    .optional(),
})

export const adminAudit = new Hono<AdminEnv>()
  .use(requireAdmin)
  .get("/", async (c) => {
    const input = query.safeParse(c.req.query())
    if (!input.success)
      return c.json({ error: z.prettifyError(input.error) }, 400)
    const {
      orgId,
      projectId,
      tokenId,
      connectionId,
      status,
      q,
      limit,
      cursor,
    } = input.data
    const filters: (SQL | undefined)[] = []
    if (orgId) filters.push(eq(toolCall.orgId, orgId))
    if (projectId) filters.push(eq(toolCall.projectId, projectId))
    if (tokenId) filters.push(eq(toolCall.tokenId, tokenId))
    if (connectionId) filters.push(eq(toolCall.connectionId, connectionId))
    if (status) filters.push(eq(toolCall.status, status))
    if (q) {
      const match = q.toLowerCase()
      filters.push(
        or(
          sql`instr(lower(${toolCall.tool}), ${match}) > 0`,
          sql`instr(lower(${toolCall.tokenName}), ${match}) > 0`,
          sql`instr(lower(${toolCall.actor}), ${match}) > 0`,
          sql`instr(lower(${toolCall.connectionSlug}), ${match}) > 0`
        )
      )
    }
    if (cursor) {
      const [timestamp, id] = cursor.split(":")
      const createdAt = new Date(Number(timestamp))
      filters.push(
        or(
          lt(toolCall.createdAt, createdAt),
          and(eq(toolCall.createdAt, createdAt), lt(toolCall.id, id ?? ""))
        )
      )
    }
    const rows = await db
      .select()
      .from(toolCall)
      .where(and(...filters))
      .orderBy(desc(toolCall.createdAt), desc(toolCall.id))
      .limit(limit + 1)
    const items = rows.slice(0, limit)
    const last = items.at(-1)
    const nextCursor =
      rows.length > limit && last
        ? `${last.createdAt.getTime()}:${last.id}`
        : null
    c.header("Cache-Control", "no-store")
    return c.json({ items, nextCursor })
  })
