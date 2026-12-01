import { readFileSync } from "node:fs"

// The root manifest holds the release version (src/ and dist/ sit at the same depth).
export const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
) as { version: string }
