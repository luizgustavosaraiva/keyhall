import { and, desc, eq } from "drizzle-orm"
import type * as z from "zod"
import { decrypt, encrypt } from "../crypto.js"
import { db } from "../db/index.js"
import { connection, scriptVersion } from "../db/schema.js"
import type { scriptConfig } from "./schema.js"

type Connection = typeof connection.$inferSelect
export type ScriptVersion = typeof scriptVersion.$inferSelect
export type ScriptConfig = z.output<typeof scriptConfig>

export function scriptVersions(id: string) {
  return db
    .select()
    .from(scriptVersion)
    .where(eq(scriptVersion.connectionId, id))
    .orderBy(desc(scriptVersion.seq))
    .all()
}

export function scriptAt(id: string, version: string | null) {
  return version
    ? db
        .select()
        .from(scriptVersion)
        .where(
          and(
            eq(scriptVersion.connectionId, id),
            eq(scriptVersion.version, version)
          )
        )
        .get()
    : undefined
}

export const scriptEnv = (row: ScriptVersion | undefined) =>
  decrypt<Record<string, string>>(row?.secretEnc) ?? {}

export const scriptRefs = (config: Pick<ScriptConfig, "tools" | "env">) => [
  ...config.tools.map((tool) => tool.code),
  ...Object.values(config.env ?? {}),
]

export function storedScriptRefs(id: string) {
  return scriptVersions(id).flatMap((row) =>
    scriptRefs({ tools: row.tools, env: scriptEnv(row) })
  )
}

export function activateScript(conn: Connection, version: string) {
  return db
    .update(connection)
    .set({ activeScriptVersion: version, status: "connected", lastError: null })
    .where(eq(connection.id, conn.id))
    .returning()
    .get()
}

export function publishScript(
  conn: Connection,
  config: ScriptConfig,
  version?: string
) {
  return db.transaction(() => {
    const history = scriptVersions(conn.id)
    const latest = history[0]
    const seq = (latest?.seq ?? 0) + 1
    const major = (latest?.version ?? "1.0").split(".")[0]
    const highestMinor = history.reduce((highest, row) => {
      const [rowMajor, minor] = row.version.split(".")
      return rowMajor === major ? Math.max(highest, Number(minor)) : highest
    }, -1)
    const nextVersion = version ?? `${major}.${highestMinor + 1}`
    if (scriptAt(conn.id, nextVersion)) return undefined
    db.insert(scriptVersion)
      .values({
        connectionId: conn.id,
        version: nextVersion,
        seq,
        tools: config.tools,
        allowedHosts: config.allowedHosts,
        secretEnc: encrypt(config.env ?? {}),
      })
      .run()
    return activateScript(conn, nextVersion)
  })
}

export function scriptTools(conn: Connection) {
  const row = scriptAt(conn.id, conn.activeScriptVersion)
  return (row?.tools ?? []).map(
    ({ name, description, inputSchema, readOnly }) => ({
      name,
      description,
      inputSchema,
      ...(readOnly !== undefined && {
        annotations: { readOnlyHint: readOnly },
      }),
    })
  )
}
