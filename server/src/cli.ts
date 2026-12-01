#!/usr/bin/env node
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { isIP } from "node:net"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { version } from "./version.js"

const help = `Usage: keyhall [start] [options]

  --data-dir <path>  Local data directory (default: ~/.keyhall)
  --host <address>   Listen address (default: 127.0.0.1)
  --port <number>    Listen port (default: 8787; 0 selects a free port)
  --open             Open the panel in your browser
  --help             Show this help
  --version          Print the version`

// Publish the complete file in one operation so concurrent starts read the same key.
function localSecret(path: string) {
  try {
    return readFileSync(path, "utf8").trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const directory = mkdtempSync(join(dirname(path), ".key-"))
  const temporary = join(directory, "key")
  try {
    writeFileSync(temporary, `${randomBytes(32).toString("base64")}\n`, {
      mode: 0o600,
    })
    try {
      linkSync(temporary, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    return readFileSync(path, "utf8").trim()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function openBrowser(url: string) {
  const args =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url]
  const [command, ...parameters] = args
  const child = spawn(command, parameters, { stdio: "ignore", detached: true })
  const reportFailure = () => console.error(`Open ${url} in your browser.`)
  child.once("error", reportFailure)
  child.once("exit", (code) => {
    if (code !== 0) reportFailure()
  })
  child.unref()
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      open: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  })
  if (values.help) return console.log(help)
  if (values.version) return console.log(version)
  if (positionals.length > 1 || (positionals[0] && positionals[0] !== "start"))
    throw new Error("Expected 'start'. Run keyhall --help for usage.")

  try {
    process.loadEnvFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const port = values.port ?? process.env.PORT ?? "8787"
  if (!/^\d+$/.test(port) || Number(port) > 65535)
    throw new Error("Port must be an integer between 0 and 65535.")
  const host = values.host ?? process.env.HOST ?? "127.0.0.1"
  const data = resolve(values["data-dir"] ?? join(homedir(), ".keyhall"))
  mkdirSync(data, { mode: 0o700, recursive: true })
  const database = join(data, "keyhall.db")
  if (values["data-dir"] !== undefined) process.env.DATABASE_PATH = database
  else process.env.DATABASE_PATH ??= database
  process.env.KEYHALL_ENCRYPTION_KEY ??= localSecret(
    join(data, "encryption.key")
  )
  process.env.BETTER_AUTH_SECRET ??= localSecret(join(data, "auth.secret"))
  process.env.HOST = host
  process.env.PORT = port
  if (Number(port) !== 0) {
    const browserHost =
      host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host
    const origin = (name: string) =>
      `http://${isIP(name) === 6 ? `[${name}]` : name}:${Number(port)}`
    const localUrl = origin(browserHost)
    process.env.BETTER_AUTH_URL ??= localUrl
    const trusted = new Set([localUrl])
    if (["127.0.0.1", "::1", "localhost"].includes(browserHost)) {
      trusted.add(origin("127.0.0.1"))
      trusted.add(origin("localhost"))
    }
    process.env.TRUSTED_ORIGINS ??= [...trusted].join(",")
  }

  // Read configuration, migrate, and start only after the local defaults are set.
  const { listeningUrl, server } = await import("./index.js")
  if (values.open) {
    if (!server.listening) await once(server, "listening")
    const address = server.address()
    if (address && typeof address !== "string")
      openBrowser(listeningUrl(address))
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
