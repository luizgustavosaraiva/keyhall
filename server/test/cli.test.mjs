import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
)

test("prints the CLI version and help", () => {
  const run = (arg) =>
    spawnSync(process.execPath, [cli, arg], { encoding: "utf8" })
  assert.equal(run("--version").stdout.trim(), version)
  assert.match(run("--help").stdout, /Usage: keyhall/)
})

async function start(cwd, verify) {
  const env = { ...process.env }
  for (const name of [
    "HOST",
    "PORT",
    "DATABASE_PATH",
    "KEYHALL_ENCRYPTION_KEY",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_URL",
  ]) {
    delete env[name]
  }
  const child = spawn(
    process.execPath,
    [cli, "start", "--data-dir", "instance", "--port", "0"],
    { cwd, env, stdio: ["ignore", "pipe", "ignore"] }
  )
  const exited = once(child, "exit")
  const output = async () => {
    let log = ""
    for await (const chunk of child.stdout) {
      log += chunk.toString()
      const match = log.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/)
      if (match) return { url: match[1], log }
    }
    assert.fail("CLI exited before listening")
  }
  const deadline = AbortSignal.timeout(10_000)
  try {
    const { url, log } = await Promise.race([
      output(),
      once(deadline, "abort").then(() => assert.fail("CLI startup timed out")),
    ])
    return await verify(url, log)
  } finally {
    child.kill()
    await exited
  }
}

test("starts from any directory, migrates the database, and keeps local keys", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "keyhall-cli-"))
  const instance = join(cwd, "instance")
  const paths = ["encryption.key", "auth.secret"].map((name) =>
    join(instance, name)
  )
  try {
    const generated = await start(cwd, async (url, log) => {
      assert.match(log, /Setup code: [A-Z0-9]{4}-[A-Z0-9]{4}/)
      const health = await fetch(`${url}/api/health`)
      assert.equal(health.status, 200)
      assert.deepEqual(await health.json(), { ok: true, version })
      const panel = await fetch(`${url}/login`)
      assert.equal(panel.status, 200)
      assert.match(await panel.text(), /<div id="root">/)
      assert.ok(statSync(join(instance, "keyhall.db")).size > 0)
      return paths.map((path) => {
        if (process.platform !== "win32")
          assert.equal(statSync(path).mode & 0o777, 0o600)
        const value = readFileSync(path, "utf8").trim()
        assert.equal(Buffer.from(value, "base64").length, 32)
        assert.ok(!log.includes(value), "local key appeared in stdout")
        return value
      })
    })
    await start(cwd, async () => {
      const reused = paths.map((path) => readFileSync(path, "utf8").trim())
      assert.ok(
        reused.every((value, i) => value === generated[i]),
        "local keys changed"
      )
    })
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
})
