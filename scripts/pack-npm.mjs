import { execFileSync } from "node:child_process"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const readManifest = (path) =>
  JSON.parse(readFileSync(join(root, path), "utf8"))
const {
  name,
  version,
  description,
  repository,
  license,
  type,
  engines,
  packageManager,
} = readManifest("package.json")
const { dependencies } = readManifest("server/package.json")
const destination = join(root, "dist")
const stage = mkdtempSync(join(tmpdir(), "keyhall-pack-"))
try {
  for (const dir of ["server/dist", "server/drizzle", "web/dist"])
    cpSync(join(root, dir), join(stage, dir), { recursive: true })
  for (const file of ["README.md", "LICENSE", "NOTICE"])
    cpSync(join(root, file), join(stage, file))
  mkdirSync(join(stage, "dist"))
  writeFileSync(
    join(stage, "dist/cli.js"),
    '#!/usr/bin/env node\nimport "../server/dist/cli.js"\n',
    { mode: 0o755 }
  )
  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify(
      {
        name,
        version,
        description,
        repository,
        license,
        type,
        engines,
        packageManager,
        dependencies,
        bin: { keyhall: "./dist/cli.js" },
        files: [
          "dist/cli.js",
          "server/dist",
          "server/drizzle/*.sql",
          "server/drizzle/meta/_journal.json",
          "web/dist",
          "NOTICE",
        ],
      },
      null,
      2
    )}\n`
  )
  mkdirSync(destination, { recursive: true })
  execFileSync("pnpm", ["pack", "--pack-destination", destination], {
    cwd: stage,
    stdio: "inherit",
  })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
