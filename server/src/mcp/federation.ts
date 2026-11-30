import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import {
  ErrorCode,
  McpError,
  type Resource,
  ResourceSchema,
} from "@modelcontextprotocol/sdk/types.js"
import * as z from "zod"
import type { Link } from "../access.js"
import { withUpstream } from "./upstream.js"

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills"
const SKILL_SCHEME = "skill://"
const FEDERATED_SKILL = `${SKILL_SCHEME}upstream/`
const FEDERATED_RESOURCE = "keyhall-resource://upstream/"
const CACHE_TTL_MS = 60_000
const DISCOVERY_TIMEOUT_MS = 10_000
const HierarchicalUri = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i
const DirectoryCapability = z.object({ directoryRead: z.literal(true) })

const SkillSchema = z
  .looseObject({
    uri: z.string().regex(HierarchicalUri),
    frontmatter: z.looseObject({ name: z.string(), description: z.string() }),
    resources: z.union([
      z.array(
        z.looseObject({
          uri: z.string().regex(HierarchicalUri),
          digest: z.string(),
          size: z.number().int().nonnegative(),
        })
      ),
      z.literal("dynamic"),
    ]),
  })
  .refine(
    ({ uri, frontmatter }) => uri.endsWith(`/${frontmatter.name}/SKILL.md`),
    {
      message: "The skill URI must end with the skill name and SKILL.md",
    }
  )
const ListedSkillsSchema = z.looseObject({
  skills: z.array(SkillSchema),
  nextCursor: z.string().optional(),
})
const GetSkillSchema = z.looseObject({ skill: SkillSchema })
const DirectorySchema = z.looseObject({
  resources: z.array(ResourceSchema),
  nextCursor: z.string().optional(),
})

type Skill = z.infer<typeof SkillSchema>
type CatalogCache<T> = Map<
  string,
  { key: number; expires: number; items: Promise<T[]> }
>
const skillsCache: CatalogCache<Skill> = new Map()
const resourcesCache: CatalogCache<Resource> = new Map()

export function federationLinks(links: Link[]): Link[] {
  return links.filter(
    ({ conn }) =>
      conn.status === "connected" &&
      (conn.kind === "mcp" || conn.kind === "stdio")
  )
}

function cached<T>(
  cache: CatalogCache<T>,
  link: Link,
  read: (client: Client) => Promise<T[]>
): Promise<T[]> {
  const { conn } = link
  const key = conn.updatedAt.getTime()
  const hit = cache.get(conn.id)
  if (hit && hit.key === key && Date.now() < hit.expires) return hit.items
  const entry = { key, expires: Infinity, items: withUpstream(conn, read) }
  cache.set(conn.id, entry)
  void entry.items.then(
    () => {
      entry.expires = Date.now() + CACHE_TTL_MS
    },
    () => {
      if (cache.get(conn.id) === entry) cache.delete(conn.id)
    }
  )
  return entry.items
}

async function allPages<T>(
  read: (
    signal: AbortSignal,
    cursor?: string
  ) => Promise<{ items: T[]; nextCursor?: string }>
): Promise<T[]> {
  const items: T[] = []
  const seen = new Set<string>()
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
  let cursor: string | undefined
  do {
    const page = await read(signal, cursor)
    items.push(...page.items)
    cursor = page.nextCursor
    if (cursor !== undefined) {
      if (seen.has(cursor))
        throw new Error("Upstream repeated a catalog cursor")
      seen.add(cursor)
    }
  } while (cursor !== undefined)
  return items
}

function skillsCapability(client: Client) {
  return client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION]
}

// The connection ID stays stable across tokens, projects and connection renames.
// The tilde keeps this namespace disjoint from local slugs, including project "upstream".
function federatedUri(link: Link, uri: string, skillPath = false): string {
  const source = `~${link.conn.id}`
  if (uri.startsWith(SKILL_SCHEME))
    return `${FEDERATED_SKILL}${source}/${uri.slice(SKILL_SCHEME.length)}`
  const parts = skillPath ? HierarchicalUri.exec(uri) : null
  if (parts) return `${FEDERATED_SKILL}${source}.${parts[1]}/${parts[2]}`
  return `${FEDERATED_RESOURCE}${source}/${Buffer.from(uri).toString("base64url")}`
}

function federatedSkill(link: Link, skill: Skill): Skill {
  return {
    ...skill,
    uri: federatedUri(link, skill.uri, true),
    resources:
      skill.resources === "dynamic"
        ? "dynamic"
        : skill.resources.map((resource) => ({
            ...resource,
            uri: federatedUri(link, resource.uri, true),
          })),
  }
}

async function successful<T>(requests: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(requests)
  return results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  )
}

export async function listFederatedSkills(links: Link[]) {
  return (
    await successful(
      links.map(async (link) => ({
        link,
        skills: await cached(skillsCache, link, async (client) => {
          if (!skillsCapability(client)) return []
          return allPages(async (signal, cursor) => {
            const result = await client.request(
              { method: "skills/list", params: { cursor } },
              ListedSkillsSchema,
              { signal }
            )
            return { items: result.skills, nextCursor: result.nextCursor }
          })
        }),
      }))
    )
  ).flatMap(({ link, skills }) =>
    skills.map((skill) => ({
      link,
      skill: federatedSkill(link, skill),
    }))
  )
}

export async function listFederatedResources(links: Link[]) {
  return (
    await successful(
      links.map(async (link) => {
        const resources = await cached(resourcesCache, link, async (client) => {
          if (!client.getServerCapabilities()?.resources) return []
          return allPages(async (signal, cursor) => {
            const result = await client.listResources({ cursor }, { signal })
            return { items: result.resources, nextCursor: result.nextCursor }
          })
        })
        return resources.map((resource) => ({
          ...resource,
          uri: federatedUri(link, resource.uri),
        }))
      })
    )
  ).flat()
}

function resolveFederatedUri(links: Link[], uri: string) {
  const isSkill = uri.startsWith(FEDERATED_SKILL)
  const prefix = isSkill ? FEDERATED_SKILL : FEDERATED_RESOURCE
  if (!uri.startsWith(prefix)) return
  const path = uri.slice(prefix.length)
  const slash = path.indexOf("/")
  if (slash < 0) return
  const [source, ...scheme] = path.slice(0, slash).split(".")
  // Always check the current token's links before making any upstream request.
  const link = links.find(({ conn }) => source === `~${conn.id}`)
  if (!link) return
  const suffix = path.slice(slash + 1)
  if (!suffix) return
  const originalUri = isSkill
    ? `${scheme.length ? `${scheme.join(".")}://` : SKILL_SCHEME}${suffix}`
    : Buffer.from(suffix, "base64url").toString()
  if (federatedUri(link, originalUri, isSkill) !== uri) return
  return { link, originalUri, isSkill }
}

function unavailable(uri: string) {
  return new McpError(
    ErrorCode.InvalidParams,
    `No federated item is served at ${uri}`
  )
}

export async function getFederatedSkill(links: Link[], uri: string) {
  const source = resolveFederatedUri(links, uri)
  if (!source || !uri.startsWith(FEDERATED_SKILL)) return
  const { link, originalUri } = source
  return withUpstream(link.conn, async (client) => {
    if (!skillsCapability(client)) throw unavailable(uri)
    const { skill } = await client.request(
      { method: "skills/get", params: { uri: originalUri } },
      GetSkillSchema
    )
    if (skill.uri !== originalUri) throw unavailable(uri)
    return federatedSkill(link, skill)
  })
}

export function federatedSkillFile(
  uri: string,
  file: string
): string | undefined {
  const invalid = file.split("/").some((segment) => {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return true
    }
    return (
      !decoded || decoded === "." || decoded === ".." || /[/\\?#]/.test(decoded)
    )
  })
  if (!invalid) return `${uri.slice(0, -"SKILL.md".length)}${file}`
}

export async function readFederatedResource(links: Link[], uri: string) {
  const source = resolveFederatedUri(links, uri)
  if (!source) return
  const { link, originalUri, isSkill } = source
  return withUpstream(link.conn, async (client) => {
    if (!client.getServerCapabilities()?.resources) throw unavailable(uri)
    const { contents } = await client.readResource({ uri: originalUri })
    return {
      link,
      contents: contents.map((content) => ({
        ...content,
        uri: federatedUri(link, content.uri, isSkill),
      })),
    }
  })
}

export async function readFederatedDirectory(
  links: Link[],
  uri: string,
  cursor?: string
) {
  const source = resolveFederatedUri(links, uri)
  if (!source || !uri.startsWith(FEDERATED_SKILL)) return
  const { link, originalUri } = source
  return withUpstream(link.conn, async (client) => {
    if (!DirectoryCapability.safeParse(skillsCapability(client)).success)
      throw unavailable(uri)
    const result = await client.request(
      {
        method: "resources/directory/read",
        params: { uri: originalUri, cursor },
      },
      DirectorySchema
    )
    return {
      nextCursor: result.nextCursor,
      resources: result.resources.map((resource) => ({
        ...resource,
        uri: federatedUri(link, resource.uri, true),
      })),
    }
  })
}
