import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { Link } from "../access.js"
import { runScript } from "../mcp/sandbox.js"
import { scriptHttp } from "./http.js"
import { validator } from "./schema.js"
import { scriptAt, scriptEnv } from "./store.js"

const failure = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
})

export async function callScriptTool(
  link: Link,
  name: string,
  input: Record<string, unknown> | undefined
): Promise<CallToolResult> {
  const version = scriptAt(link.conn.id, link.conn.activeScriptVersion)
  const tool = version?.tools.find((item) => item.name === name)
  if (!tool || !version) return failure(`Tool not found: ${name}`)
  const args = input ?? {}
  const validate = validator(tool.inputSchema)
  if (!validate(args)) {
    const detail = validate.errors
      ?.map(({ instancePath, message }) => `${instancePath || "/"} ${message}`)
      .join("; ")
    return failure(
      `Invalid tool arguments: ${detail ?? "input does not match schema"}`
    )
  }
  const run = await runScript(tool.code, {
    args,
    http: scriptHttp(
      version.allowedHosts,
      tool.code,
      scriptEnv(version),
      link.project.id
    ),
  })
  if (!run.ok) return failure(run.error)
  return {
    content: [
      {
        type: "text",
        text:
          typeof run.result === "string"
            ? run.result
            : JSON.stringify(run.result),
      },
    ],
  }
}
