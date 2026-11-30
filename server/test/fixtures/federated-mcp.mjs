import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import * as z from "zod"

const ROOT = "skill://guides/federation-guide"
const MD = `${ROOT}/SKILL.md`
const REF = `${ROOT}/references/about.md`
const DYNAMIC = "github://example/skills/dynamic-guide/SKILL.md"
const INFO = "memo:status?view=raw#section"

export function federatedServer(
  label,
  { fail = false, onList = () => {} } = {}
) {
  const server = new Server(
    { name: label, version: "1.0.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": { directoryRead: true },
        },
      },
    }
  )
  const frontmatter = {
    name: "federation-guide",
    description: `Guide from ${label}`,
  }
  const files = new Map([
    [
      MD,
      `---\nname: ${frontmatter.name}\ndescription: ${frontmatter.description}\n---\n\nInstructions from ${label}.\n`,
    ],
    [REF, `Reference from ${label}.`],
    [DYNAMIC, `Dynamic content from ${label}.`],
  ])
  const main = {
    uri: MD,
    frontmatter,
    resources: [MD, REF].map((uri) => ({
      uri,
      digest: `sha256:${createHash("sha256").update(files.get(uri)).digest("hex")}`,
      size: Buffer.byteLength(files.get(uri)),
    })),
  }
  const dynamic = {
    uri: DYNAMIC,
    frontmatter: { name: "dynamic-guide", description: "Dynamic guide" },
    resources: "dynamic",
  }
  const missing = () =>
    new McpError(ErrorCode.InvalidParams, "Unknown fixture URI")
  const availability = () => {
    if (fail)
      throw new McpError(ErrorCode.InternalError, "Unavailable fixture catalog")
  }

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }))
  server.setRequestHandler(
    z.object({
      method: z.literal("skills/list"),
      params: z.object({ cursor: z.string().optional() }).optional(),
    }),
    ({ params }) => {
      onList("skills")
      availability()
      return params?.cursor
        ? { skills: [dynamic] }
        : { skills: [main], nextCursor: "dynamic" }
    }
  )
  server.setRequestHandler(
    z.object({
      method: z.literal("skills/get"),
      params: z.object({ uri: z.string() }),
    }),
    ({ params: { uri } }) => {
      const skill = [main, dynamic].find((entry) => entry.uri === uri)
      if (!skill) throw missing()
      return { skill }
    }
  )
  server.setRequestHandler(ListResourcesRequestSchema, ({ params }) => {
    onList("resources")
    availability()
    return params?.cursor
      ? { resources: [{ uri: INFO, name: "Status" }] }
      : {
          resources: [{ uri: MD, name: frontmatter.name }],
          nextCursor: "status",
        }
  })
  server.setRequestHandler(ReadResourceRequestSchema, ({ params: { uri } }) => {
    if (uri === INFO)
      return {
        contents: [{ uri, blob: Buffer.from(label).toString("base64") }],
      }
    const text = files.get(uri)
    if (text === undefined) throw missing()
    return { contents: [{ uri, text, mimeType: "text/markdown" }] }
  })
  server.setRequestHandler(
    z.object({
      method: z.literal("resources/directory/read"),
      params: z.object({ uri: z.string(), cursor: z.string().optional() }),
    }),
    ({ params: { uri, cursor } }) => {
      if (uri === ROOT)
        return cursor
          ? {
              resources: [
                {
                  uri: `${ROOT}/references`,
                  name: "references",
                  mimeType: "inode/directory",
                },
              ],
            }
          : {
              resources: [{ uri: MD, name: "SKILL.md" }],
              nextCursor: "references",
            }
      if (uri === `${ROOT}/references`)
        return { resources: [{ uri: REF, name: "about.md" }] }
      throw missing()
    }
  )
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await federatedServer("stdio").connect(new StdioServerTransport())
