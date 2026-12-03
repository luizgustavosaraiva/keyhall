import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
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

async function start(cwd, verify, port = "0") {
  const env = { ...process.env }
  for (const name of [
    "HOST",
    "PORT",
    "DATABASE_PATH",
    "KEYHALL_ENCRYPTION_KEY",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_URL",
    "TRUSTED_ORIGINS",
  ]) {
    delete env[name]
  }
  const child = spawn(
    process.execPath,
    [cli, "start", "--data-dir", "instance", "--port", port],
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

test("uses the CLI port for auth and the explicit data directory for SQLite", async () => {
  const listener = createServer().listen(0, "127.0.0.1")
  await once(listener, "listening")
  const { port } = listener.address()
  await new Promise((resolve) => listener.close(resolve))
  const cwd = mkdtempSync(join(tmpdir(), "keyhall-cli-config-"))
  try {
    writeFileSync(join(cwd, ".env"), "DATABASE_PATH=wrong.db\n")
    await start(
      cwd,
      async (url, log) => {
        const code = log.match(/Setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)?.[1]
        assert.ok(code)
        const origin = `http://localhost:${port}`
        const profile = {
          email: "admin@example.test",
          password: "fixture-password",
        }
        const headers = { origin, "content-type": "application/json" }
        const setup = await fetch(`${url}/api/setup`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...profile,
            code,
            name: "Admin",
            organization: { name: "Local KeyHall", slug: "local-keyhall" },
          }),
        })
        assert.equal(setup.status, 201, await setup.text())
        const signIn = await fetch(`${url}/api/auth/sign-in/email`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...profile, callbackURL: `${origin}/` }),
        })
        assert.equal(signIn.status, 200, await signIn.text())
        const metadata = await fetch(
          `${url}/.well-known/oauth-authorization-server`,
          {
            headers: { "x-forwarded-host": "mcp.example.test" },
          }
        )
        assert.equal(metadata.status, 200)
        assert.equal(
          (await metadata.json()).authorization_endpoint,
          `${url}/oauth/authorize`
        )
        assert.ok(statSync(join(cwd, "instance", "keyhall.db")).size > 0)
        assert.equal(existsSync(join(cwd, "wrong.db")), false)
      },
      String(port)
    )
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
})
