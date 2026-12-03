import { eq, inArray } from "drizzle-orm"
import type { ToolArgPolicy } from "../arg-policies.js"
import { db } from "../db/index.js"
import {
  connection,
  project,
  scope,
  scopeConnection,
  scopeSecret,
  scopeSkill,
  secret,
  skill,
} from "../db/schema.js"
import { ServiceError } from "./connections.js"

export async function getScope(id: string) {
  const [row] = await db.select().from(scope).where(eq(scope.id, id))
  return row
}

// Connections a scope may include: its project's, or any project's in the organization.
export async function outOfReach(
  orgId: string,
  projectId: string | null,
  connectionIds: string[]
) {
  if (!connectionIds.length) return []
  const rows = await db
    .select({
      id: connection.id,
      projectId: connection.projectId,
      orgId: project.orgId,
    })
    .from(connection)
    .innerJoin(project, eq(connection.projectId, project.id))
    .where(inArray(connection.id, connectionIds))
  const ok = new Set(
    rows
      .filter(
        (r) => r.orgId === orgId && (!projectId || r.projectId === projectId)
      )
      .map((r) => r.id)
  )
  return connectionIds.filter((id) => !ok.has(id))
}

// Secrets a scope may include: its project's, or any project's in the organization.
export async function secretsOutOfReach(
  orgId: string,
  projectId: string | null,
  secretIds: string[]
) {
  if (!secretIds.length) return []
  const rows = await db
    .select({
      id: secret.id,
      projectId: secret.projectId,
      orgId: project.orgId,
    })
    .from(secret)
    .innerJoin(project, eq(secret.projectId, project.id))
    .where(inArray(secret.id, secretIds))
  const ok = new Set(
    rows
      .filter(
        (r) => r.orgId === orgId && (!projectId || r.projectId === projectId)
      )
      .map((r) => r.id)
  )
  return secretIds.filter((id) => !ok.has(id))
}

// Skills a scope may include: its project's, or any project's in the organization.
export async function skillsOutOfReach(
  orgId: string,
  projectId: string | null,
  skillIds: string[]
) {
  if (!skillIds.length) return []
  const rows = await db
    .select({
      id: skill.id,
      projectId: skill.projectId,
      orgId: project.orgId,
    })
    .from(skill)
    .innerJoin(project, eq(skill.projectId, project.id))
    .where(inArray(skill.id, skillIds))
  const ok = new Set(
    rows
      .filter(
        (r) => r.orgId === orgId && (!projectId || r.projectId === projectId)
      )
      .map((r) => r.id)
  )
  return skillIds.filter((id) => !ok.has(id))
}

export async function updateScopeConnections(
  scopeId: string,
  {
    connectionIds,
    allowedTools = {},
    argPolicies = {},
    secretIds,
    skillIds,
  }: {
    connectionIds: string[]
    allowedTools?: Record<string, string[] | null>
    argPolicies?: Record<string, ToolArgPolicy[]>
    // When omitted (undefined), existing scope_secret / scope_skill links are preserved.
    secretIds?: string[]
    skillIds?: string[]
  }
) {
  const s = await getScope(scopeId)
  if (!s) throw new ServiceError(404, "scope not found")

  const uniqueConnectionIds = [...new Set(connectionIds)]
  if (uniqueConnectionIds.length !== connectionIds.length)
    throw new ServiceError(400, "duplicate connectionId in scope connections")

  const bad = await outOfReach(s.orgId ?? "", s.projectId, uniqueConnectionIds)
  if (bad.length)
    throw new ServiceError(400, "connections outside the scope's project")

  if (secretIds !== undefined) {
    const badSecrets = await secretsOutOfReach(
      s.orgId ?? "",
      s.projectId,
      secretIds
    )
    if (badSecrets.length)
      throw new ServiceError(400, "secrets outside the scope's project")
  }
  if (skillIds !== undefined) {
    const badSkills = await skillsOutOfReach(
      s.orgId ?? "",
      s.projectId,
      skillIds
    )
    if (badSkills.length)
      throw new ServiceError(400, "skills outside the scope's project")
  }

  db.transaction((tx) => {
    tx.delete(scopeConnection).where(eq(scopeConnection.scopeId, scopeId)).run()
    for (const connectionId of uniqueConnectionIds) {
      const policies = argPolicies[connectionId]
      tx.insert(scopeConnection)
        .values({
          scopeId,
          connectionId,
          allowedTools: allowedTools[connectionId] ?? null,
          argPolicies: policies?.length ? policies : null,
        })
        .run()
    }
    if (secretIds !== undefined) {
      tx.delete(scopeSecret).where(eq(scopeSecret.scopeId, scopeId)).run()
      for (const secretId of secretIds)
        tx.insert(scopeSecret).values({ scopeId, secretId }).run()
    }
    if (skillIds !== undefined) {
      tx.delete(scopeSkill).where(eq(scopeSkill.scopeId, scopeId)).run()
      for (const skillId of skillIds)
        tx.insert(scopeSkill).values({ scopeId, skillId }).run()
    }
  })

  return {
    scope: s,
    connections: uniqueConnectionIds.map((connectionId) => ({
      connectionId,
      allowedTools: allowedTools[connectionId] ?? null,
      ...(argPolicies[connectionId]?.length
        ? { argPolicies: argPolicies[connectionId] }
        : {}),
    })),
  }
}
