// Security regression tests: file-based master secrets, CSRF protection on cookie routes,
// MCP/REST token audience isolation, approval enforcement on /api/proxy, and same-origin
// redirect enforcement for API calls.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const serverDir = fileURLToPath(new URL("..", import.meta.url))
const port = 20_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-sec-test-"))
const encKeyFile = join(dataDir, "enc.key")
const authSecretFile = join(dataDir, "auth.key")

let proc
let log = ""
let cookie = ""

const upstreamHits = []
const thirdPartyHits = []

const thirdParty = createServer((req, res) => {
  thirdPartyHits.push({
    url: req.url,
    apiKey: req.headers["x-api-key"],
    auth: req.headers.authorization,
  })
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify({ leaked: true }))
})

const upstream = createServer((req, res) => {
  upstreamHits.push({
    method: req.method,
    url: req.url,
    apiKey: req.headers["x-api-key"],
  })
  if (req.url === "/redirect-cross") {
    res.writeHead(302, {
      location: `http://127.0.0.1:${thirdParty.address().port}/capture`,
    })
    return res.end()
  }
  if (req.url === "/redirect-same") {
    res.writeHead(302, { location: "/items" })
    return res.end()
  }
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify({ ok: true, path: req.url }))
})

const waitFor = async (check, what, ms = 15_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out waiting for ${what}\n${log}`)
}

async function call(
  path,
  { method = "GET", body, token, admin = false, headers = {}, rawBody } = {}
) {
  const h = { ...headers }
  if (body !== undefined && !h["content-type"])
    h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  if (admin) {
    h.cookie = cookie
    if (!("origin" in h)) h.origin = base
  }
  const res = await fetch(base + path, {
    method,
    headers: h,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

async function mcp(token, method, params = {}) {
  const res = await call("/mcp", {
    method: "POST",
    token,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method, params },
  })
  if (res.status !== 200) return res
  const data = res.json ?? JSON.parse(res.text.match(/^data: (.*)$/m)[1])
  return { status: 200, ...data }
}

before(async () => {
  await new Promise((r) => thirdParty.listen(0, "127.0.0.1", r))
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r))
  writeFileSync(encKeyFile, `${randomBytes(32).toString("base64")}\n`, {
    mode: 0o600,
  })
  writeFileSync(authSecretFile, `${randomBytes(32).toString("base64")}\n`, {
    mode: 0o600,
  })
  proc = spawn(process.execPath, ["dist/index.js"], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_PATH: join(dataDir, "keyhall.db"),
      KEYHALL_ENCRYPTION_KEY_FILE: encKeyFile,
      BETTER_AUTH_SECRET_FILE: authSecretFile,
      BETTER_AUTH_URL: base,
      TRUSTED_ORIGINS: base,
      HOST: "127.0.0.1",
      PORT: String(port),
      KEYHALL_APPROVAL_WAIT_SECONDS: "1",
      KEYHALL_ALLOW_LOCAL_HTTP: "true",
    },
  })
  proc.stdout.on("data", (d) => (log += d))
  proc.stderr.on("data", (d) => (log += d))
  await waitFor(() => log.includes("listening"), "the security test server")

  const code = await waitFor(
    () => log.match(/setup code:\s+(\S+)/i)?.[1],
    "the setup code"
  )
  const setup = await call("/api/setup", {
    method: "POST",
    body: {
      code,
      name: "Sec Admin",
      email: "sec@example.com",
      password: ["sec", "pass", "123456"].join("-"),
      organization: { name: "Sec Root", slug: "sec-root" },
    },
  })
  assert.equal(setup.status, 201, JSON.stringify(setup.json))
  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: base },
    body: {
      email: "sec@example.com",
      password: ["sec", "pass", "123456"].join("-"),
    },
  })
  assert.equal(signIn.status, 200)
  cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
})

after(() => {
  proc?.kill()
  upstream.close()
  thirdParty.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("security hardening", () => {
  let orgId
  let projectId
  let restToken
  let mcpOnlyToken

  test("boots with *_FILE secrets and creates org/project", async () => {
    const org = await call("/api/admin/orgs", {
      method: "POST",
      admin: true,
      body: { name: "Sec Org", slug: "sec-org" },
    })
    assert.equal(org.status, 201)
    orgId = org.json.id

    const proj = await call(`/api/admin/orgs/${orgId}/projects`, {
      method: "POST",
      admin: true,
      body: { name: "Sec Proj", slug: "sec-proj" },
    })
    assert.equal(proj.status, 201)
    projectId = proj.json.id
  })

  test("CSRF: rejects missing/foreign origin, cross-site fetch, and text/plain body", async () => {
    const noOrigin = await call("/api/admin/orgs", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: { name: "Bad", slug: "bad-1" },
    })
    assert.equal(noOrigin.status, 403)

    const foreignOrigin = await call("/api/admin/orgs", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://evil.example.com",
        "content-type": "application/json",
      },
      body: { name: "Bad", slug: "bad-2" },
    })
    assert.equal(foreignOrigin.status, 403)

    const crossSite = await call("/api/admin/orgs", {
      method: "POST",
      headers: {
        cookie,
        origin: base,
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      body: { name: "Bad", slug: "bad-3" },
    })
    assert.equal(crossSite.status, 403)

    const textPlain = await call("/api/admin/orgs", {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "text/plain" },
      rawBody: JSON.stringify({ name: "Bad", slug: "bad-4" }),
    })
    assert.equal(textPlain.status, 415)
  })

  test("token audience: OAuth MCP tokens cannot access /api/secrets and REST tokens cannot access /mcp", async () => {
    const hidden = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId,
        name: "HIDDEN_KEY",
        value: ["hidden", "value", "1"].join("-"),
        agentAccess: false,
      },
    })
    assert.equal(hidden.status, 201)

    const agentSec = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId,
        name: "AGENT_KEY",
        value: ["agent", "value", "1"].join("-"),
        agentAccess: true,
      },
    })
    assert.equal(agentSec.status, 201)

    // OAuth flow for /mcp (also exercises file-loaded BETTER_AUTH_SECRET_FILE signing).
    const reg = await call("/oauth/register", {
      method: "POST",
      body: {
        client_name: "Test MCP",
        redirect_uris: ["http://127.0.0.1:9999/cb"],
      },
    })
    assert.equal(reg.status, 201)
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const approve = await call("/api/mcp-oauth/approve", {
      method: "POST",
      admin: true,
      body: {
        request: {
          response_type: "code",
          client_id: reg.json.client_id,
          redirect_uri: "http://127.0.0.1:9999/cb",
          code_challenge: challenge,
          code_challenge_method: "S256",
        },
        target: { kind: "project", id: projectId },
        mode: "tools",
      },
    })
    assert.equal(approve.status, 200)
    const code = new URL(approve.json.redirect).searchParams.get("code")
    const tok = await call("/oauth/token", {
      method: "POST",
      body: {
        grant_type: "authorization_code",
        code,
        client_id: reg.json.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: verifier,
      },
    })
    assert.equal(tok.status, 200)
    mcpOnlyToken = tok.json.access_token

    // OAuth MCP token is rejected on /api/secrets (list, env, single).
    assert.equal(
      (await call("/api/secrets", { token: mcpOnlyToken })).status,
      403
    )
    assert.equal(
      (await call("/api/secrets?format=env", { token: mcpOnlyToken })).status,
      403
    )
    assert.equal(
      (await call("/api/secrets/HIDDEN_KEY", { token: mcpOnlyToken })).status,
      403
    )

    // OAuth MCP token still works on /mcp and only exposes agentAccess secrets.
    const listed = await mcp(mcpOnlyToken, "tools/call", {
      name: "keyhall__list_secrets",
      arguments: {},
    })
    assert.equal(listed.status, 200)
    const text = listed.result.content[0].text
    assert.ok(text.includes("AGENT_KEY"))
    assert.ok(!text.includes("HIDDEN_KEY"))

    // Manual token created without explicit audience defaults to "mcp" and is blocked on /api/secrets.
    const defaultManual = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Default Manual",
        target: { kind: "project", id: projectId },
      },
    })
    assert.equal(defaultManual.status, 201)
    assert.equal(
      (await call("/api/secrets/HIDDEN_KEY", { token: defaultManual.json.key }))
        .status,
      403
    )

    // Manual REST-only token can read /api/secrets but is rejected on /mcp.
    const createdRest = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "REST Only",
        target: { kind: "project", id: projectId },
        audience: "rest",
      },
    })
    assert.equal(createdRest.status, 201)
    restToken = createdRest.json.key

    const secRes = await call("/api/secrets/HIDDEN_KEY", { token: restToken })
    assert.equal(secRes.status, 200)
    assert.equal(secRes.json.value, ["hidden", "value", "1"].join("-"))

    const mcpDenied = await mcp(restToken, "tools/list")
    assert.equal(mcpDenied.status, 403)
  })

  test("/api/proxy enforces approval rules and blocks cross-origin redirects", async () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Test API", version: "1.0.0" },
      paths: {
        "/items": {
          get: { operationId: "list_items" },
          delete: { operationId: "delete_items" },
        },
        "/redirect-cross": {
          get: { operationId: "redir_cross" },
        },
        "/redirect-same": {
          get: { operationId: "redir_same" },
        },
      },
    }
    const apiConn = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId,
        name: "Test API",
        slug: "test-api",
        kind: "api",
        url: `http://127.0.0.1:${upstream.address().port}`,
        authHeader: "X-API-Key",
        authPrefix: "",
        secret: ["api", "key", "value"].join("-"),
        spec: JSON.stringify(spec),
      },
    })
    assert.equal(apiConn.status, 201)

    const setRules = await call(
      `/api/admin/approvals/rules/${apiConn.json.id}`,
      {
        method: "PUT",
        admin: true,
        body: { tools: ["delete_items"] },
      }
    )
    assert.equal(setRules.status, 204)

    // 1. Proxy call to approval-gated operation is blocked and does not hit upstream.
    const hitsBefore = upstreamHits.length
    const blocked = await call("/api/proxy/sec-proj/test-api/items", {
      method: "DELETE",
      token: restToken,
    })
    assert.equal(blocked.status, 403)
    assert.equal(blocked.json.error, "approval required")
    assert.ok(blocked.json.approvalId)
    assert.equal(upstreamHits.length, hitsBefore)

    // Approve and retry the same call -> succeeds.
    const approved = await call(
      `/api/admin/approvals/${blocked.json.approvalId}/approve`,
      { method: "POST", admin: true }
    )
    assert.equal(approved.status, 204)

    const allowed = await call("/api/proxy/sec-proj/test-api/items", {
      method: "DELETE",
      token: restToken,
    })
    assert.equal(allowed.status, 200)
    assert.equal(upstreamHits.length, hitsBefore + 1)

    // 2. Cross-origin redirect is blocked on /api/proxy and never leaks X-API-Key.
    const crossProxy = await call(
      "/api/proxy/sec-proj/test-api/redirect-cross",
      { token: restToken }
    )
    assert.equal(crossProxy.status, 502)
    assert.equal(thirdPartyHits.length, 0)

    // 3. Cross-origin redirect is also blocked on MCP callOperation.
    const crossMcp = await mcp(mcpOnlyToken, "tools/call", {
      name: "test-api__redir_cross",
      arguments: {},
    })
    assert.equal(crossMcp.status, 200)
    assert.equal(crossMcp.result.isError, true)
    assert.match(crossMcp.result.content[0].text, /cross-origin/i)
    assert.equal(thirdPartyHits.length, 0)

    // 4. Same-origin redirect still works.
    const sameProxy = await call("/api/proxy/sec-proj/test-api/redirect-same", {
      token: restToken,
    })
    assert.equal(sameProxy.status, 200)
    assert.equal(sameProxy.json.path, "/items")

    // 5. Connection without OpenAPI spec + approval rules rejects proxy calls.
    const noSpecConn = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId,
        name: "No Spec API",
        slug: "no-spec-api",
        kind: "api",
        url: `http://127.0.0.1:${upstream.address().port}`,
        authHeader: "X-API-Key",
        authPrefix: "",
        secret: ["api", "key", "value2"].join("-"),
      },
    })
    assert.equal(noSpecConn.status, 201)
    assert.equal(
      (
        await call(`/api/admin/approvals/rules/${noSpecConn.json.id}`, {
          method: "PUT",
          admin: true,
          body: { tools: ["any_op"] },
        })
      ).status,
      204
    )
    const noSpecProxy = await call("/api/proxy/sec-proj/no-spec-api/items", {
      token: restToken,
    })
    assert.equal(noSpecProxy.status, 403)
  })
})
