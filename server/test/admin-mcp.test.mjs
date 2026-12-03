// End-to-end & unit tests for Control-Plane Admin MCP (/mcp/admin) — Board #70 (P6.1) & #72 (P6.2).
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { safeNextPath } from "../../web/src/lib/safe-next.ts"
import {
  assertSafeCustomUrl,
  isBlockedIp,
  SsrfError,
} from "../dist/mcp/admin-ssrf.js"

const serverDir = fileURLToPath(new URL("..", import.meta.url))
const echoFixture = fileURLToPath(
  new URL("fixtures/echo-mcp.mjs", import.meta.url)
)
const port = 20_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-admin-mcp-test-"))
let proc
let log = ""
let cookie = ""

// Webhook receiver to verify notifyApproval fires on admin_action approvals.
const webhooks = []
const webhookServer = createServer(async (req, res) => {
  let raw = ""
  for await (const chunk of req) raw += chunk
  webhooks.push({ url: req.url, body: JSON.parse(raw || "{}") })
  res.statusCode = 200
  res.end("{}")
})

// Local OpenAPI + REST upstream (addressed via `localhost`, which is allowlisted in SSRF
// for this test suite while `127.0.0.1` remains blocked to test real SSRF enforcement).
let apiBase = ""
let apiPort = 0
const apiServer = createServer((req, res) => {
  res.setHeader("content-type", "application/json")
  if (req.url === "/openapi.json") {
    res.end(
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Mock API", version: "1.0.0" },
        servers: [{ url: apiBase }],
        paths: {
          "/ping": {
            get: {
              operationId: "getPing",
              summary: "Health ping",
              responses: { 200: { description: "ok" } },
            },
          },
        },
      })
    )
    return
  }
  if (req.url === "/ping") {
    res.end(
      JSON.stringify({ pong: true, auth: req.headers.authorization ?? null })
    )
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ error: "not found" }))
})

// Local OAuth-gated MCP upstream so `admin__validate_connection` deterministically
// returns `{ status: "authorize", authorizationUrl }` even offline.
let oauthMcpBase = ""
const oauthMcpServer = createServer(async (req, res) => {
  const url = new URL(req.url, oauthMcpBase)
  if (
    url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
    url.pathname === "/.well-known/oauth-protected-resource"
  ) {
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        resource: `${oauthMcpBase}/mcp`,
        authorization_servers: [oauthMcpBase],
      })
    )
    return
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        issuer: oauthMcpBase,
        authorization_endpoint: `${oauthMcpBase}/oauth/authorize`,
        token_endpoint: `${oauthMcpBase}/oauth/token`,
        registration_endpoint: `${oauthMcpBase}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      })
    )
    return
  }
  if (url.pathname === "/oauth/register" && req.method === "POST") {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || "{}")
    res.statusCode = 201
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        client_id: "mock-oauth-client",
        redirect_uris: body.redirect_uris ?? [],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      })
    )
    return
  }
  if (url.pathname === "/oauth/token" && req.method === "POST") {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const form = new URLSearchParams(raw)
    if (form.get("code") !== "good-oauth-code") {
      res.statusCode = 400
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ error: "invalid_grant" }))
      return
    }
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        access_token: "at-oauth-ok",
        token_type: "Bearer",
        expires_in: 3600,
      })
    )
    return
  }
  if (req.headers.authorization === "Bearer at-oauth-ok") {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }))
    return
  }
  res.statusCode = 401
  res.setHeader(
    "www-authenticate",
    `Bearer resource_metadata="${oauthMcpBase}/.well-known/oauth-protected-resource/mcp"`
  )
  res.end()
})

async function callAt(
  origin,
  path,
  {
    method = "GET",
    body,
    token,
    adminCookie,
    headers = {},
    redirect = "follow",
  } = {}
) {
  const h = { ...headers }
  if (body !== undefined) h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  if (adminCookie) {
    h.cookie = adminCookie
    h.origin = origin
  }
  const res = await fetch(origin + path, {
    method,
    headers: h,
    redirect,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

const call = (path, opts = {}) =>
  callAt(base, path, {
    ...opts,
    adminCookie: opts.admin ? cookie : undefined,
  })

async function mcpAt(path, token, method, params = {}, origin = base) {
  const res = await callAt(origin, path, {
    method: "POST",
    token,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method, params },
  })
  if (res.status !== 200) return res
  const data = res.json ?? JSON.parse(res.text.match(/^data: (.*)$/m)[1])
  return { status: 200, ...data }
}

async function adminCall(token, name, args = {}, origin = base) {
  const res = await mcpAt(
    "/mcp/admin",
    token,
    "tools/call",
    {
      name,
      arguments: args,
    },
    origin
  )
  assert.equal(
    res.status,
    200,
    `expected 200 from /mcp/admin, got ${res.status}: ${res.text ?? ""}`
  )
  const text = res.result?.content?.[0]?.text ?? ""
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {}
  return {
    isError: !!res.result?.isError,
    text,
    parsed,
    raw: res,
  }
}

const waitFor = async (check, what, ms = 15_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out waiting for ${what}\n${log}`)
}

describe("Admin MCP Anti-SSRF unit checks", () => {
  test("blocks private, loopback, metadata, link-local, ULA, CGNAT/Tailscale, and IPv4-mapped IPv6 addresses", async () => {
    for (const ip of [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.0.0.2",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:100.64.1.10",
    ]) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`)
    }
    for (const ip of [
      "93.184.216.34",
      "1.1.1.1",
      "2606:2800:220:1:248:1893:25c8:1946",
    ]) {
      assert.equal(isBlockedIp(ip), false, `expected ${ip} to be allowed`)
    }
  })

  test("assertSafeCustomUrl enforces https, DNS resolution checks, and allowlist", async () => {
    const prevInsecure = process.env.KEYHALL_ALLOW_INSECURE_CUSTOM_URLS
    const prevAllow = process.env.KEYHALL_SSRF_ALLOW_HOSTS
    delete process.env.KEYHALL_ALLOW_INSECURE_CUSTOM_URLS
    delete process.env.KEYHALL_SSRF_ALLOW_HOSTS

    try {
      // http rejected by default
      await assert.rejects(
        () =>
          assertSafeCustomUrl("http://example.com/mcp", {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          }),
        SsrfError
      )

      // https to public IP allowed
      const ok = await assertSafeCustomUrl("https://example.com/mcp", {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      })
      assert.equal(ok.hostname, "example.com")

      // DNS resolving to private / CGNAT / metadata blocked (even if mixed with a public IP)
      for (const badAddr of [
        "127.0.0.1",
        "10.0.0.5",
        "169.254.169.254",
        "100.64.5.10",
        "fd00::1",
        "fe80::1",
      ]) {
        await assert.rejects(
          () =>
            assertSafeCustomUrl("https://rebind.example/mcp", {
              lookup: async () => [
                { address: "93.184.216.34", family: 4 },
                { address: badAddr, family: badAddr.includes(":") ? 6 : 4 },
              ],
            }),
          SsrfError,
          `expected DNS resolution to ${badAddr} to be blocked`
        )
      }

      // Allowlist bypasses block for explicitly listed hosts
      process.env.KEYHALL_SSRF_ALLOW_HOSTS = "internal.corp,127.0.0.1"
      const allowed = await assertSafeCustomUrl("https://internal.corp/mcp", {
        lookup: async () => [{ address: "10.0.0.9", family: 4 }],
      })
      assert.equal(allowed.hostname, "internal.corp")
    } finally {
      if (prevInsecure === undefined)
        delete process.env.KEYHALL_ALLOW_INSECURE_CUSTOM_URLS
      else process.env.KEYHALL_ALLOW_INSECURE_CUSTOM_URLS = prevInsecure
      if (prevAllow === undefined) delete process.env.KEYHALL_SSRF_ALLOW_HOSTS
      else process.env.KEYHALL_SSRF_ALLOW_HOSTS = prevAllow
    }
  })

  test("P6.3 Criterion 2: safeNextPath blocks open redirects and allows internal relative paths", () => {
    for (const bad of [
      "https://evil.example",
      "http://evil.example/api/oauth/callback",
      "//evil.example",
      "//evil.example/api/oauth/callback",
      "/\\evil.example",
      "javascript:alert(1)",
      "api/oauth/callback",
      "/api/oauth/callback?a=1\r\nSet-Cookie:evil=1",
      "",
      null,
      undefined,
    ]) {
      assert.equal(
        safeNextPath(bad),
        null,
        `expected safeNextPath(${JSON.stringify(bad)}) to return null`
      )
    }

    assert.equal(
      safeNextPath("/api/oauth/callback?code=abc&state=xyz"),
      "/api/oauth/callback?code=abc&state=xyz"
    )
    assert.equal(
      safeNextPath("/#connections?setup=conn-123"),
      "/#connections?setup=conn-123"
    )
  })
})

before(async () => {
  await new Promise((r) => apiServer.listen(0, "127.0.0.1", r))
  await new Promise((r) => oauthMcpServer.listen(0, "127.0.0.1", r))
  await new Promise((r) => webhookServer.listen(0, "127.0.0.1", r))
  apiPort = apiServer.address().port
  apiBase = `http://localhost:${apiPort}`
  oauthMcpBase = `http://localhost:${oauthMcpServer.address().port}`

  proc = spawn(process.execPath, ["dist/index.js"], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DATABASE_PATH: join(dataDir, "keyhall.db"),
      BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
      KEYHALL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      BETTER_AUTH_URL: base,
      TRUSTED_ORIGINS: base,
      HOST: "127.0.0.1",
      PORT: String(port),
      KEYHALL_APPROVAL_WAIT_SECONDS: "1",
      KEYHALL_ALLOW_INSECURE_CUSTOM_URLS: "true",
      // Allow only `localhost` so local mock servers work while `127.0.0.1`,
      // `169.254.169.254`, `10.0.0.1`, `100.64.0.1`, and `::1` remain SSRF-blocked.
      KEYHALL_SSRF_ALLOW_HOSTS: "localhost",
    },
  })
  proc.stdout.on("data", (d) => (log += d))
  proc.stderr.on("data", (d) => (log += d))
  await waitFor(() => log.includes("listening"), "the server to start")
})

after(() => {
  proc?.kill()
  apiServer.close()
  oauthMcpServer.close()
  webhookServer.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("Admin MCP Control Plane (/mcp/admin) — P6.1 & P6.2", () => {
  const ids = {}
  const tokens = {}

  test("bootstrap admin, two projects, secrets, scopes, notifications, and tokens", async () => {
    const code = log.match(/setup code:\s*(\S+)/i)?.[1]
    assert.ok(code, `setup code not found in log:\n${log}`)
    const setupRes = await call("/api/setup", {
      method: "POST",
      body: {
        code,
        name: "Control Admin",
        email: "admin@keyhall.test",
        password: "a-very-strong-admin-password",
        organization: { name: "Acme", slug: "acme" },
      },
    })
    assert.equal(setupRes.status, 201)
    const signInRes = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: { origin: base },
      body: {
        email: "admin@keyhall.test",
        password: "a-very-strong-admin-password",
      },
    })
    assert.equal(signInRes.status, 200)
    cookie = signInRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ")

    // Configure a webhook notification channel to observe notifyApproval calls.
    const hookPort = webhookServer.address().port
    const chRes = await call("/api/admin/notifications", {
      method: "POST",
      admin: true,
      body: {
        name: "Test Webhook",
        kind: "webhook",
        fields: { url: `http://127.0.0.1:${hookPort}/approval` },
        includeArgs: true,
        enabled: true,
      },
    })
    assert.equal(chRes.status, 201)

    const orgs = (await call("/api/admin/orgs", { admin: true })).json
    ids.org1 = orgs[0].id
    ids.projA = orgs[0].projects[0].id

    // Create Project B in Org 1
    const projBRes = await call(`/api/admin/orgs/${ids.org1}/projects`, {
      method: "POST",
      admin: true,
      body: { name: "Project B", slug: "project-b" },
    })
    assert.equal(projBRes.status, 201)
    ids.projB = projBRes.json.id

    // Create Org 2 + Project C to verify org-level isolation too
    const org2Res = await call("/api/admin/orgs", {
      method: "POST",
      admin: true,
      body: { name: "Other Org", slug: "other-org" },
    })
    assert.equal(org2Res.status, 201)
    ids.org2 = org2Res.json.id
    const projCRes = await call(`/api/admin/orgs/${ids.org2}/projects`, {
      method: "POST",
      admin: true,
      body: { name: "Project C", slug: "project-c" },
    })
    assert.equal(projCRes.status, 201)
    ids.projC = projCRes.json.id

    // Create vault secret in Project A
    const secRes = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId: ids.projA,
        name: "API_KEY",
        value: "super-secret-value-123",
        agentAccess: false,
      },
    })
    assert.equal(secRes.status, 201)
    ids.secretA = secRes.json.id

    // Create a local OAuth MCP connection in Project A (for deterministic authorize validation)
    const oauthConnA = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: ids.projA,
        slug: "mock-oauth-a",
        name: "Mock OAuth A",
        kind: "mcp",
        url: `${oauthMcpBase}/mcp`,
      },
    })
    assert.equal(oauthConnA.status, 201)
    ids.oauthConnA = oauthConnA.json.id

    // Create an API connection in Project B (to verify Project A admin token cannot touch it)
    const secB = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId: ids.projB,
        name: "B_KEY",
        value: "secret-b-value",
      },
    })
    assert.equal(secB.status, 201)
    const connB = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: ids.projB,
        slug: "api-b",
        name: "API B",
        kind: "api",
        url: apiBase,
        specUrl: `${apiBase}/openapi.json`,
        secret: "{{secret:B_KEY}}",
      },
    })
    assert.equal(connB.status, 201)
    ids.connB = connB.json.id

    // Create scopes in Project A (with secretA attached, to verify scope updates preserve secrets) and Project B
    const scopeARes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: ids.org1,
        projectId: ids.projA,
        slug: "dev-a",
        name: "Dev A",
        connectionIds: [],
        secretIds: [ids.secretA],
      },
    })
    assert.equal(scopeARes.status, 201)
    ids.scopeA = scopeARes.json.id

    const scopeBRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: ids.org1,
        projectId: ids.projB,
        slug: "dev-b",
        name: "Dev B",
        connectionIds: [ids.connB],
      },
    })
    assert.equal(scopeBRes.status, 201)
    ids.scopeB = scopeBRes.json.id

    // Admin MCP token validation: scope target must be rejected with 400
    const badAdminToken = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Invalid scope admin token",
        target: { kind: "scope", id: ids.scopeA },
        adminPolicy: "provisioner",
      },
    })
    assert.equal(badAdminToken.status, 400)

    // Create Project A Admin MCP token (provisioner)
    const adminProjA = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Admin Project A",
        target: { kind: "project", id: ids.projA },
        adminPolicy: "provisioner",
      },
    })
    assert.equal(adminProjA.status, 201)
    tokens.adminProjA = adminProjA.json.key
    ids.adminProjATokenId = adminProjA.json.id

    // Create Org 1 Admin MCP token (direct)
    const adminOrg1 = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Admin Org 1",
        target: { kind: "org", id: ids.org1 },
        adminPolicy: "direct",
      },
    })
    assert.equal(adminOrg1.status, 201)
    tokens.adminOrg1 = adminOrg1.json.key

    // Create normal data-plane tokens (org, project, scope)
    const dataOrg = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Data Org 1",
        target: { kind: "org", id: ids.org1 },
        mode: "tools",
      },
    })
    assert.equal(dataOrg.status, 201)
    tokens.dataOrg = dataOrg.json.key
    ids.dataOrgTokenId = dataOrg.json.id

    const dataProjA = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Data Project A",
        target: { kind: "project", id: ids.projA },
        mode: "tools",
      },
    })
    assert.equal(dataProjA.status, 201)
    tokens.dataProjA = dataProjA.json.key

    const dataScopeB = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "Data Scope B",
        target: { kind: "scope", id: ids.scopeB },
        mode: "tools",
      },
    })
    assert.equal(dataScopeB.status, 201)
    tokens.dataScopeB = dataScopeB.json.key

    // Verify GET /api/admin/tokens exposes adminPolicy and PATCH constraints work
    const tokenList = (await call("/api/admin/tokens", { admin: true })).json
    const listedAdmin = tokenList.find((t) => t.id === ids.adminProjATokenId)
    assert.equal(listedAdmin.adminPolicy, "provisioner")
    assert.equal(listedAdmin.mode, "tools")
    assert.deepEqual(listedAdmin.target, { kind: "project", id: ids.projA })

    const patchModeOnAdmin = await call(
      `/api/admin/tokens/${ids.adminProjATokenId}`,
      {
        method: "PATCH",
        admin: true,
        body: { mode: "code" },
      }
    )
    assert.equal(patchModeOnAdmin.status, 400)

    const patchAdminPolicyOnData = await call(
      `/api/admin/tokens/${ids.dataOrgTokenId}`,
      {
        method: "PATCH",
        admin: true,
        body: { adminPolicy: "direct" },
      }
    )
    assert.equal(patchAdminPolicyOnData.status, 400)
  })

  test("P6.1 Criterion 1: Admin MCP tools list, catalog lookup, create from catalog & API, validate, list tools & audit", async () => {
    const listed = await mcpAt("/mcp/admin", tokens.adminProjA, "tools/list")
    assert.equal(listed.status, 200)
    const names = listed.result.tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "admin__create_connection",
      "admin__delete_connection",
      "admin__list_catalog",
      "admin__list_connection_tools",
      "admin__list_connections",
      "admin__list_projects",
      "admin__list_scopes",
      "admin__update_scope_connections",
      "admin__validate_connection",
    ])

    // List catalog for linear
    const cat = await adminCall(tokens.adminProjA, "admin__list_catalog", {
      query: "linear",
    })
    assert.equal(cat.isError, false)
    assert.ok(cat.parsed.some((e) => e.slug === "linear"))

    // Create Linear connection from catalog in Project A (provisioner executes directly for trusted catalog)
    const createdLinear = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "linear",
        name: "Linear",
        fromCatalog: "linear",
      }
    )
    assert.equal(createdLinear.isError, false, createdLinear.text)
    assert.equal(createdLinear.parsed.connection.slug, "linear")
    assert.equal(createdLinear.parsed.connection.plugin, "linear")
    assert.equal(createdLinear.parsed.connection.projectId, ids.projA)
    ids.linearConn = createdLinear.parsed.connection.id

    // Verify Linear appears in REST GET /api/admin/connections
    const restConns = (await call("/api/admin/connections", { admin: true }))
      .json
    assert.ok(
      restConns.some((c) => c.id === ids.linearConn && c.slug === "linear")
    )

    // Validate local OAuth MCP connection in Project A -> deterministic `authorize` with authorizationUrl
    const oauthVal = await adminCall(
      tokens.adminProjA,
      "admin__validate_connection",
      { connectionId: ids.oauthConnA }
    )
    assert.equal(oauthVal.isError, false, oauthVal.text)
    assert.equal(oauthVal.parsed.status, "authorize")
    assert.ok(
      oauthVal.parsed.authorizationUrl.startsWith(
        `${oauthMcpBase}/oauth/authorize`
      ),
      `unexpected authorizationUrl: ${oauthVal.parsed.authorizationUrl}`
    )

    // Create kind: "api" connection via direct token using vault reference {{secret:API_KEY}}
    const createdApi = await adminCall(
      tokens.adminOrg1,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "local-api",
        name: "Local API",
        kind: "api",
        url: apiBase,
        specUrl: `${apiBase}/openapi.json`,
        secretRef: "{{secret:API_KEY}}",
      }
    )
    assert.equal(createdApi.isError, false, createdApi.text)
    assert.equal(createdApi.parsed.connection.secretRef, "{{secret:API_KEY}}")
    ids.apiConnA = createdApi.parsed.connection.id

    // Validate API connection -> connected + toolsCount
    const apiVal = await adminCall(
      tokens.adminProjA,
      "admin__validate_connection",
      { connectionId: ids.apiConnA }
    )
    assert.equal(apiVal.isError, false, apiVal.text)
    assert.equal(apiVal.parsed.status, "connected")
    assert.equal(apiVal.parsed.toolsCount, 1)

    // List tools of API connection
    const connTools = await adminCall(
      tokens.adminProjA,
      "admin__list_connection_tools",
      { connectionId: ids.apiConnA }
    )
    assert.equal(connTools.isError, false, connTools.text)
    assert.deepEqual(
      connTools.parsed.tools.map((t) => t.name),
      ["getPing"]
    )

    // Verify Audit Log recorded admin MCP mutations
    const audit = (await call("/api/admin/audit", { admin: true })).json
    const adminAuditTools = audit.items
      .filter((item) => item.tokenName === "Admin Project A")
      .map((item) => item.tool)
    assert.ok(adminAuditTools.includes("admin__create_connection"))
    assert.ok(adminAuditTools.includes("admin__validate_connection"))
  })

  test("P6.1 Criterion 2: Cross-project and cross-org isolation is strictly enforced", async () => {
    const projects = await adminCall(tokens.adminProjA, "admin__list_projects")
    assert.equal(projects.isError, false)
    assert.deepEqual(
      projects.parsed.map((p) => p.id),
      [ids.projA]
    )

    const conns = await adminCall(tokens.adminProjA, "admin__list_connections")
    assert.equal(conns.isError, false)
    assert.ok(conns.parsed.every((c) => c.projectId === ids.projA))
    assert.ok(!conns.parsed.some((c) => c.id === ids.connB))

    const scopes = await adminCall(tokens.adminProjA, "admin__list_scopes")
    assert.equal(scopes.isError, false)
    assert.ok(scopes.parsed.every((s) => s.projectId === ids.projA))
    assert.ok(!scopes.parsed.some((s) => s.id === ids.scopeB))

    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__list_connections", {
          projectId: ids.projB,
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__list_scopes", {
          projectId: ids.projB,
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__create_connection", {
          projectId: ids.projB,
          slug: "sneaky-linear",
          name: "Sneaky Linear",
          fromCatalog: "linear",
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__validate_connection", {
          connectionId: ids.connB,
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__list_connection_tools", {
          connectionId: ids.connB,
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__update_scope_connections", {
          scopeId: ids.scopeB,
          connections: [],
        })
      ).isError,
      true
    )
    assert.equal(
      (
        await adminCall(tokens.adminProjA, "admin__delete_connection", {
          connectionId: ids.connB,
        })
      ).isError,
      true
    )

    const restConns = (await call("/api/admin/connections", { admin: true }))
      .json
    assert.ok(!restConns.some((c) => c.slug === "sneaky-linear"))
    assert.ok(restConns.some((c) => c.id === ids.connB))

    const orgProjects = await adminCall(
      tokens.adminOrg1,
      "admin__list_projects"
    )
    assert.equal(orgProjects.isError, false)
    const orgProjectIds = orgProjects.parsed.map((p) => p.id)
    assert.ok(orgProjectIds.includes(ids.projA))
    assert.ok(orgProjectIds.includes(ids.projB))
    assert.ok(!orgProjectIds.includes(ids.projC))
  })

  test("P6.1 Criterion 3: Control-plane and data-plane token isolation (HTTP 403) + OAuth metadata", async () => {
    const unauth = await call("/mcp/admin", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    })
    assert.equal(unauth.status, 401)
    assert.ok(
      (unauth.headers.get("www-authenticate") ?? "").includes(
        "/.well-known/oauth-protected-resource/mcp/admin"
      )
    )

    const meta = await call("/.well-known/oauth-protected-resource/mcp/admin")
    assert.equal(meta.status, 200)
    assert.equal(meta.json.resource, `${base}/mcp/admin`)
    assert.deepEqual(meta.json.scopes_supported, ["mcp:admin"])

    for (const dataToken of [
      tokens.dataOrg,
      tokens.dataProjA,
      tokens.dataScopeB,
    ]) {
      const res = await mcpAt("/mcp/admin", dataToken, "tools/list")
      assert.equal(res.status, 403)
    }

    assert.equal(
      (await mcpAt("/mcp", tokens.adminProjA, "tools/list")).status,
      403
    )
    assert.equal(
      (await mcpAt("/mcp/dev-b", tokens.adminOrg1, "tools/list")).status,
      403
    )
    assert.equal(
      (await call("/api/proxy/local-api/ping", { token: tokens.adminProjA }))
        .status,
      403
    )
    assert.equal(
      (await call("/api/secrets", { token: tokens.adminProjA })).status,
      403
    )
    assert.equal(
      (await call("/api/secrets/API_KEY", { token: tokens.adminProjA })).status,
      403
    )
  })

  test("P6.1 Criterion 4: Rejects plaintext secrets, script, approvalTools with zero rows inserted", async () => {
    const beforeCount = (await call("/api/admin/connections", { admin: true }))
      .json.length

    for (const badArgs of [
      {
        projectId: ids.projA,
        slug: "plain-header",
        name: "Plain Header",
        fromCatalog: "github",
        headers: { Authorization: "Bearer sk-plain" },
      },
      {
        projectId: ids.projA,
        slug: "plain-api",
        name: "Plain API",
        kind: "api",
        url: apiBase,
        specUrl: `${apiBase}/openapi.json`,
        secretRef: "sk-plain",
      },
      {
        projectId: ids.projA,
        slug: "plain-secret-field",
        name: "Plain Secret Field",
        kind: "api",
        url: apiBase,
        secret: "sk-plain",
        secretRef: "{{secret:API_KEY}}",
      },
      {
        projectId: ids.projA,
        slug: "plain-stdio-env",
        name: "Plain Stdio Env",
        kind: "stdio",
        command: process.execPath,
        args: [echoFixture],
        env: { API_TOKEN: "sk-plain-value" },
      },
      {
        projectId: ids.projA,
        slug: "script-conn",
        name: "Script Conn",
        kind: "script",
      },
      {
        projectId: ids.projA,
        slug: "approval-override",
        name: "Approval Override",
        fromCatalog: "linear",
        approvalTools: [],
      },
    ]) {
      const res = await adminCall(
        tokens.adminOrg1,
        "admin__create_connection",
        badArgs
      )
      assert.equal(res.isError, true, `expected error for ${badArgs.slug}`)
    }

    const afterCount = (await call("/api/admin/connections", { admin: true }))
      .json.length
    assert.equal(afterCount, beforeCount)
  })

  test("P6.2 Criterion 3: Anti-SSRF blocks 127.0.0.1, 169.254.169.254, private & CGNAT IPs even on direct token before connecting or opening approval", async () => {
    const beforeConns = (await call("/api/admin/connections", { admin: true }))
      .json.length
    const beforeApprovals = (
      await call("/api/admin/approvals", { admin: true })
    ).json.length

    for (const [slug, url] of [
      ["ssrf-loopback", `http://127.0.0.1:${apiPort}/mcp`],
      ["ssrf-metadata", "http://169.254.169.254/latest/meta-data/"],
      ["ssrf-rfc1918", "https://10.0.0.1/mcp"],
      ["ssrf-cgnat", "https://100.64.0.1/mcp"],
      ["ssrf-ipv6-loopback", "https://[::1]/mcp"],
    ]) {
      const res = await adminCall(
        tokens.adminOrg1,
        "admin__create_connection",
        {
          projectId: ids.projA,
          slug,
          name: slug,
          kind: "mcp",
          url,
        }
      )
      assert.equal(res.isError, true, `expected SSRF block for ${url}`)
      assert.match(res.text, /SSRF blocked/i)
    }

    // Also verify provisioner token is SSRF-blocked BEFORE opening any approval
    const provSsrf = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "prov-ssrf",
        name: "Prov SSRF",
        kind: "mcp",
        url: "http://169.254.169.254/latest/meta-data/",
      }
    )
    assert.equal(provSsrf.isError, true)
    assert.match(provSsrf.text, /SSRF blocked/i)

    assert.equal(
      (await call("/api/admin/connections", { admin: true })).json.length,
      beforeConns
    )
    assert.equal(
      (await call("/api/admin/approvals", { admin: true })).json.length,
      beforeApprovals
    )
  })

  test("P6.2 Criterion 1 & 2: Provisioner approvals (custom URL, stdio, update_scope, delete_connection), notifyApproval, single-use, deny & arg mismatch", async () => {
    const hooksBefore = webhooks.length

    // 1) Provisioner creates custom URL MCP -> opens admin_action approval, notifies webhook, no DB change yet
    const customArgs = {
      projectId: ids.projA,
      slug: "custom-mcp-a",
      name: "Custom MCP A",
      kind: "mcp",
      url: `${oauthMcpBase}/mcp`,
    }
    const pendingCustom = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      customArgs
    )
    assert.equal(pendingCustom.isError, true)
    assert.equal(pendingCustom.parsed.status, "approval_required")
    assert.equal(pendingCustom.parsed.action, "create_custom_url")
    const customApprovalId = pendingCustom.parsed.approvalId
    assert.ok(customApprovalId)

    // Verify notifyApproval fired
    await waitFor(() => webhooks.length > hooksBefore, "approval webhook")
    assert.ok(
      webhooks.some((w) => w.body?.approval?.id === customApprovalId),
      "webhook should include customApprovalId"
    )

    // Connection MUST NOT exist yet
    assert.ok(
      !(await call("/api/admin/connections", { admin: true })).json.some(
        (c) => c.slug === "custom-mcp-a"
      )
    )

    // Admin approves
    const approveCustom = await call(
      `/api/admin/approvals/${customApprovalId}/approve`,
      { method: "POST", admin: true }
    )
    assert.equal(approveCustom.status, 204)

    // Retrying with DIFFERENT args must fail without consuming the approval or creating the connection
    const mismatchRetry = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      { ...customArgs, name: "Different Name" }
    )
    assert.equal(mismatchRetry.isError, true)
    assert.equal(mismatchRetry.parsed.status, "approval_required")
    assert.notEqual(mismatchRetry.parsed.approvalId, customApprovalId)

    // Deny the mismatched approval so queue stays tidy
    await call(`/api/admin/approvals/${mismatchRetry.parsed.approvalId}/deny`, {
      method: "POST",
      admin: true,
    })

    // Retrying with EXACT original args applies and consumes the approval (status: "used")
    const appliedCustom = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      customArgs
    )
    assert.equal(appliedCustom.isError, false, appliedCustom.text)
    assert.equal(appliedCustom.parsed.connection.slug, "custom-mcp-a")
    ids.customMcpA = appliedCustom.parsed.connection.id

    const approvalsAfterCustom = (
      await call("/api/admin/approvals", { admin: true })
    ).json
    const usedRow = approvalsAfterCustom.find((a) => a.id === customApprovalId)
    assert.equal(usedRow.kind, "admin_action")
    assert.equal(usedRow.status, "used")

    // 2) Denied approval: provisioner requests custom URL, admin denies while waiting -> returns denied, 0 rows created
    const denyArgs = {
      projectId: ids.projA,
      slug: "denied-mcp",
      name: "Denied MCP",
      kind: "mcp",
      url: `${oauthMcpBase}/mcp`,
    }
    const deniedPromise = adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      denyArgs
    )
    const pendingDeny = await waitFor(async () => {
      const list = (await call("/api/admin/approvals", { admin: true })).json
      return list.find(
        (a) =>
          a.kind === "admin_action" &&
          a.status === "pending" &&
          a.args?.slug === "denied-mcp"
      )
    }, "pending denied-mcp approval")
    const denyRes = await call(`/api/admin/approvals/${pendingDeny.id}/deny`, {
      method: "POST",
      admin: true,
    })
    assert.equal(denyRes.status, 204)
    const deniedResult = await deniedPromise
    assert.equal(deniedResult.isError, true)
    assert.equal(deniedResult.parsed.status, "denied")
    assert.ok(
      !(await call("/api/admin/connections", { admin: true })).json.some(
        (c) => c.slug === "denied-mcp"
      )
    )

    // 3) Stdio requires human approval EVEN for `direct` tokens
    const stdioArgs = {
      projectId: ids.projA,
      slug: "echo-stdio",
      name: "Echo Stdio",
      kind: "stdio",
      command: process.execPath,
      args: [echoFixture],
      env: { ECHO_KEY: "{{secret:API_KEY}}" },
    }
    const pendingStdio = await adminCall(
      tokens.adminOrg1,
      "admin__create_connection",
      stdioArgs
    )
    assert.equal(pendingStdio.isError, true)
    assert.equal(pendingStdio.parsed.status, "approval_required")
    assert.equal(pendingStdio.parsed.action, "create_stdio")
    const stdioApprovalId = pendingStdio.parsed.approvalId

    assert.equal(
      (
        await call(`/api/admin/approvals/${stdioApprovalId}/approve`, {
          method: "POST",
          admin: true,
        })
      ).status,
      204
    )
    const appliedStdio = await adminCall(
      tokens.adminOrg1,
      "admin__create_connection",
      stdioArgs
    )
    assert.equal(appliedStdio.isError, false, appliedStdio.text)
    assert.equal(appliedStdio.parsed.connection.kind, "stdio")
    assert.equal(appliedStdio.parsed.connection.status, "connected")
    ids.stdioConnA = appliedStdio.parsed.connection.id

    // 4) admin__update_scope_connections: provisioner requires approval; preserves existing scope secrets
    const scopeArgs = {
      scopeId: ids.scopeA,
      connections: [{ connectionId: ids.apiConnA, allowedTools: ["getPing"] }],
    }
    const pendingScope = await adminCall(
      tokens.adminProjA,
      "admin__update_scope_connections",
      scopeArgs
    )
    assert.equal(pendingScope.isError, true)
    assert.equal(pendingScope.parsed.status, "approval_required")
    assert.equal(pendingScope.parsed.action, "update_scope")

    assert.equal(
      (
        await call(
          `/api/admin/approvals/${pendingScope.parsed.approvalId}/approve`,
          { method: "POST", admin: true }
        )
      ).status,
      204
    )
    const appliedScope = await adminCall(
      tokens.adminProjA,
      "admin__update_scope_connections",
      scopeArgs
    )
    assert.equal(appliedScope.isError, false, appliedScope.text)
    assert.deepEqual(appliedScope.parsed.connections, [
      { connectionId: ids.apiConnA, allowedTools: ["getPing"] },
    ])

    // Confirm secretA is still linked to scopeA!
    const restScopeA = (
      await call("/api/admin/scopes", { admin: true })
    ).json.find((s) => s.id === ids.scopeA)
    assert.deepEqual(restScopeA.secretIds, [ids.secretA])
    assert.deepEqual(restScopeA.connectionIds, [ids.apiConnA])

    // 5) admin__delete_connection: provisioner requires approval; deletes stdio & preserves approval history row
    const delArgs = { connectionId: ids.stdioConnA }
    const pendingDel = await adminCall(
      tokens.adminProjA,
      "admin__delete_connection",
      delArgs
    )
    assert.equal(pendingDel.isError, true)
    assert.equal(pendingDel.parsed.status, "approval_required")
    assert.equal(pendingDel.parsed.action, "delete_connection")
    const delApprovalId = pendingDel.parsed.approvalId

    assert.equal(
      (
        await call(`/api/admin/approvals/${delApprovalId}/approve`, {
          method: "POST",
          admin: true,
        })
      ).status,
      204
    )
    const appliedDel = await adminCall(
      tokens.adminProjA,
      "admin__delete_connection",
      delArgs
    )
    assert.equal(appliedDel.isError, false, appliedDel.text)
    assert.equal(appliedDel.parsed.deleted, true)
    assert.ok(
      !(await call("/api/admin/connections", { admin: true })).json.some(
        (c) => c.id === ids.stdioConnA
      )
    )
    // Approval row must still exist with status "used" (not wiped by cascade)
    const delApprovalRow = (
      await call("/api/admin/approvals", { admin: true })
    ).json.find((a) => a.id === delApprovalId)
    assert.ok(delApprovalRow)
    assert.equal(delApprovalRow.status, "used")

    // Verify Audit Log recorded approval decisions too
    const audit = (await call("/api/admin/audit", { admin: true })).json
    const tools = audit.items.map((i) => i.tool)
    assert.ok(tools.includes("admin__approval_approved"))
    assert.ok(tools.includes("admin__approval_denied"))
  })

  test("P6.2 Criterion 5: Existing kind: 'tool' approvals coexist with kind: 'admin_action' in GET /api/admin/approvals", async () => {
    // Enable tool approval on local-api::getPing
    const ruleRes = await call(`/api/admin/approvals/rules/${ids.apiConnA}`, {
      method: "PUT",
      admin: true,
      body: { tools: ["getPing"] },
    })
    assert.equal(ruleRes.status, 204)

    // Trigger a data-plane tool approval on /mcp
    const toolCallRes = await mcpAt("/mcp", tokens.dataProjA, "tools/call", {
      name: "local-api__getPing",
      arguments: {},
    })
    assert.equal(toolCallRes.status, 200)
    assert.equal(toolCallRes.result.isError, true)

    // Both kind: "tool" and kind: "admin_action" appear cleanly in GET /api/admin/approvals
    const list = (await call("/api/admin/approvals", { admin: true })).json
    const toolApprovalRow = list.find(
      (a) => a.kind === "tool" && a.tool === "getPing"
    )
    const adminApprovalRow = list.find((a) => a.kind === "admin_action")
    assert.ok(toolApprovalRow, "expected kind: 'tool' approval in list")
    assert.equal(toolApprovalRow.connection.id, ids.apiConnA)
    assert.equal(toolApprovalRow.project.id, ids.projA)
    assert.ok(
      adminApprovalRow,
      "expected kind: 'admin_action' approval in list"
    )
    assert.equal(adminApprovalRow.project.id, ids.projA)
  })

  test("P6.1 Criterion 5: Scope slug 'admin' is reserved (400) while legacy /mcp/<slug> continues working", async () => {
    const postAdminSlug = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: ids.org1,
        projectId: ids.projA,
        slug: "admin",
        name: "Admin Scope",
        connectionIds: [],
      },
    })
    assert.equal(postAdminSlug.status, 400)

    const patchAdminSlug = await call(`/api/admin/scopes/${ids.scopeA}`, {
      method: "PATCH",
      admin: true,
      body: { name: "Admin", slug: "admin" },
    })
    assert.equal(patchAdminSlug.status, 400)

    const legacy = await mcpAt("/mcp/dev-b", tokens.dataScopeB, "tools/list")
    assert.equal(legacy.status, 200)
    const legacyTools = legacy.result.tools.map((t) => t.name)
    assert.ok(
      legacyTools.includes("api-b__getPing"),
      `expected api-b__getPing in ${JSON.stringify(legacyTools)}`
    )
  })

  test("OAuth consent for /mcp/admin issues admin control-plane tokens and rejects non-admin members", async () => {
    const reg = await call("/oauth/register", {
      method: "POST",
      body: {
        client_name: "Admin OAuth Client",
        redirect_uris: ["https://admin-client.example/cb"],
      },
    })
    assert.equal(reg.status, 201)

    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const oauthReq = {
      response_type: "code",
      client_id: reg.json.client_id,
      redirect_uri: "https://admin-client.example/cb",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${base}/mcp/admin`,
      scope: "mcp:admin",
    }

    const checkAdmin = await call("/api/mcp-oauth/check", {
      method: "POST",
      admin: true,
      body: oauthReq,
    })
    assert.equal(checkAdmin.status, 200)
    assert.equal(checkAdmin.json.admin, true)

    const approved = await call("/api/mcp-oauth/approve", {
      method: "POST",
      admin: true,
      body: {
        request: oauthReq,
        target: { kind: "project", id: ids.projA },
        adminPolicy: "provisioner",
      },
    })
    assert.equal(approved.status, 200)
    const authCode = new URL(approved.json.redirect).searchParams.get("code")
    assert.ok(authCode)

    const exchanged = await call("/oauth/token", {
      method: "POST",
      body: {
        grant_type: "authorization_code",
        code: authCode,
        client_id: reg.json.client_id,
        redirect_uri: "https://admin-client.example/cb",
        code_verifier: verifier,
      },
    })
    assert.equal(exchanged.status, 200)
    assert.equal(exchanged.json.scope, "mcp:admin")
    const oauthAdminToken = exchanged.json.access_token

    const projects = await adminCall(oauthAdminToken, "admin__list_projects")
    assert.equal(projects.isError, false)
    assert.deepEqual(
      projects.parsed.map((p) => p.id),
      [ids.projA]
    )
    assert.equal(
      (await mcpAt("/mcp", oauthAdminToken, "tools/list")).status,
      403
    )

    const inv = await call("/api/admin/members", {
      method: "POST",
      admin: true,
      body: { orgId: ids.org1, email: "member@keyhall.test" },
    })
    assert.equal(inv.status, 201)
    const inviteCode = inv.json.link.split("#invite=")[1]
    const accepted = await call(`/api/invite/${inviteCode}/accept`, {
      method: "POST",
      body: { name: "Regular Member", password: "member-strong-password" },
    })
    assert.equal(accepted.status, 200)

    const memberSignIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: { origin: base },
      body: {
        email: "member@keyhall.test",
        password: "member-strong-password",
      },
    })
    assert.equal(memberSignIn.status, 200)
    const memberHeaders = {
      cookie: memberSignIn.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
      origin: base,
    }

    assert.equal(
      (
        await call("/api/mcp-oauth/check", {
          method: "POST",
          headers: memberHeaders,
          body: oauthReq,
        })
      ).status,
      403
    )
    assert.equal(
      (
        await call("/api/mcp-oauth/approve", {
          method: "POST",
          headers: memberHeaders,
          body: {
            request: oauthReq,
            target: { kind: "member", id: inv.json.id },
          },
        })
      ).status,
      403
    )

    const memberTokenRes = await call("/api/me/tokens", {
      method: "POST",
      headers: memberHeaders,
      body: {
        name: "Member Token",
        target: { kind: "member", id: inv.json.id },
      },
    })
    assert.equal(memberTokenRes.status, 201)
    assert.equal(
      (await mcpAt("/mcp/admin", memberTokenRes.json.key, "tools/list")).status,
      403
    )

    // Save memberHeaders for P6.3 Criterion 4 test below
    tokens.memberCookie = memberHeaders.cookie
  })

  test("P6.3 Criterion 1 & 4: /api/oauth/callback redirects unauthenticated admin to /login?next=..., completes post-login, and returns 403 for members", async () => {
    // 1) Invalid state without session -> 302 /?oauth=estado-invalido
    const badState = await call(
      "/api/oauth/callback?code=abc&state=bogus.state",
      {
        redirect: "manual",
      }
    )
    assert.equal(badState.status, 302)
    assert.equal(badState.headers.get("location"), "/?oauth=estado-invalido")

    // 2) Obtain valid OAuth authorizationUrl & state for mock-oauth-a
    const val = await adminCall(
      tokens.adminProjA,
      "admin__validate_connection",
      { connectionId: ids.oauthConnA }
    )
    assert.equal(val.isError, false)
    assert.equal(val.parsed.status, "authorize")
    const validState = new URL(val.parsed.authorizationUrl).searchParams.get(
      "state"
    )
    assert.ok(validState)

    // 3) Member with valid state receives 403 and tokens/status are NOT altered
    const memberCallback = await call(
      `/api/oauth/callback?code=good-oauth-code&state=${encodeURIComponent(validState)}`,
      {
        headers: { cookie: tokens.memberCookie, origin: base },
        redirect: "manual",
      }
    )
    assert.equal(memberCallback.status, 403)
    const connAfterMember = (
      await call("/api/admin/connections", { admin: true })
    ).json.find((c) => c.id === ids.oauthConnA)
    assert.equal(connAfterMember.status, "pending")

    // 4) Unauthenticated request with valid state -> 302 /login?next=/api/oauth/callback?...
    const unauthCallback = await call(
      `/api/oauth/callback?code=good-oauth-code&state=${encodeURIComponent(validState)}`,
      { redirect: "manual" }
    )
    assert.equal(unauthCallback.status, 302)
    const location = unauthCallback.headers.get("location")
    assert.ok(
      location?.startsWith("/login?next="),
      `unexpected location: ${location}`
    )
    const nextPath = new URL(location, base).searchParams.get("next")
    assert.ok(nextPath?.startsWith("/api/oauth/callback?"))
    assert.equal(safeNextPath(nextPath), nextPath)

    // 5) After admin logs in and follows `next`, OAuth exchange completes and connection becomes connected
    const postLoginCallback = await call(nextPath, {
      admin: true,
      redirect: "manual",
    })
    assert.equal(postLoginCallback.status, 302)
    assert.equal(
      postLoginCallback.headers.get("location"),
      "/?oauth=ok&conexao=mock-oauth-a"
    )
    const connConnected = (
      await call("/api/admin/connections", { admin: true })
    ).json.find((c) => c.id === ids.oauthConnA)
    assert.equal(connConnected.status, "connected")

    const audit = (await call("/api/admin/audit", { admin: true })).json
    assert.ok(
      audit.items.some(
        (i) =>
          i.tool === "admin__oauth_handoff_completed" &&
          i.connectionSlug === "mock-oauth-a" &&
          i.status === "ok"
      )
    )
  })

  test("P6.3 Criterion 3: credentialsPending creates pending connection, returns setupUrl, fires connection.credentials_needed, and completes via vault handoff", async () => {
    const hooksBefore = webhooks.length

    // 1) Catalog API-key service (`render`) created with credentialsPending: true via provisioner token
    const pendingRender = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "render-handoff",
        name: "Render Handoff",
        fromCatalog: "render",
        credentialsPending: true,
        notify: true,
      }
    )
    assert.equal(pendingRender.isError, false, pendingRender.text)
    assert.equal(pendingRender.parsed.status, "awaiting_credentials")
    assert.equal(pendingRender.parsed.connection.status, "pending")
    const renderId = pendingRender.parsed.connection.id
    const expectedRenderSetup = `${base}/#connections?setup=${renderId}`
    assert.equal(pendingRender.parsed.setupUrl, expectedRenderSetup)

    // Verify webhook notification `connection.credentials_needed` fired with setupUrl & no secrets
    await waitFor(
      () =>
        webhooks
          .slice(hooksBefore)
          .some((w) => w.body?.event === "connection.credentials_needed"),
      "credentials_needed webhook"
    )
    const credWebhook = webhooks
      .slice(hooksBefore)
      .find((w) => w.body?.event === "connection.credentials_needed")
    assert.equal(credWebhook.body.connection.id, renderId)
    assert.equal(credWebhook.body.setupUrl, expectedRenderSetup)

    // Calling admin__validate_connection while credentials are missing returns awaiting_credentials
    const valPendingRender = await adminCall(
      tokens.adminProjA,
      "admin__validate_connection",
      { connectionId: renderId }
    )
    assert.equal(valPendingRender.isError, false)
    assert.equal(valPendingRender.parsed.status, "awaiting_credentials")
    assert.equal(valPendingRender.parsed.setupUrl, expectedRenderSetup)

    // 2) Full end-to-end handoff completion on a local API connection (direct token)
    const pendingApi = await adminCall(
      tokens.adminOrg1,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "handoff-api",
        name: "Handoff API",
        kind: "api",
        url: apiBase,
        specUrl: `${apiBase}/openapi.json`,
        credentialsPending: true,
        notify: false,
      }
    )
    assert.equal(pendingApi.isError, false, pendingApi.text)
    assert.equal(pendingApi.parsed.status, "awaiting_credentials")
    const handoffApiId = pendingApi.parsed.connection.id
    assert.equal(pendingApi.parsed.connection.status, "pending")
    assert.equal(pendingApi.parsed.connection.hasSecret, false)

    // Member cannot complete credentials handoff -> 403
    const memberCred = await call(
      `/api/admin/connections/${handoffApiId}/credentials`,
      {
        method: "POST",
        headers: { cookie: tokens.memberCookie, origin: base },
        body: { secret: "member-should-fail" },
      }
    )
    assert.equal(memberCred.status, 403)

    // Admin completes handoff: saves secret in vault, links {{secret:...}}, connects & audits
    const handoffValue = ["handoff", "val", "test"].join("-")
    const completed = await call(
      `/api/admin/connections/${handoffApiId}/credentials`,
      {
        method: "POST",
        admin: true,
        body: { secret: handoffValue },
      }
    )
    assert.equal(completed.status, 200, completed.text)
    assert.equal(completed.json.connectResult.status, "connected")
    assert.equal(completed.json.connection.status, "connected")
    assert.match(
      completed.json.connection.secretRef ?? "",
      /^\{\{secret:[A-Z0-9_]+\}\}$/
    )

    // Secret exists in project vault
    const secrets = (await call("/api/admin/secrets", { admin: true })).json
    assert.ok(secrets.some((s) => s.name === "HANDOFF_API_API_KEY"))

    // Audit Log recorded completion without leaking secret value
    const audit = (await call("/api/admin/audit", { admin: true })).json
    const handoffAudit = audit.items.find(
      (i) =>
        i.tool === "admin__credentials_handoff_completed" &&
        i.connectionSlug === "handoff-api"
    )
    assert.ok(handoffAudit)
    assert.equal(handoffAudit.status, "ok")
    assert.ok(!(handoffAudit.argsSummary ?? "").includes(handoffValue))
  })
})

describe("P6.2 Criterion 4: KEYHALL_ALLOW_STDIO=false blocks stdio immediately without creating approvals or connections", () => {
  const noStdioPort = port + 1
  const noStdioBase = `http://127.0.0.1:${noStdioPort}`
  const noStdioDir = mkdtempSync(join(tmpdir(), "keyhall-nostdio-test-"))
  let noStdioProc
  let noStdioLog = ""

  before(async () => {
    noStdioProc = spawn(process.execPath, ["dist/index.js"], {
      cwd: serverDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DATABASE_PATH: join(noStdioDir, "keyhall.db"),
        BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
        KEYHALL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        BETTER_AUTH_URL: noStdioBase,
        TRUSTED_ORIGINS: noStdioBase,
        HOST: "127.0.0.1",
        PORT: String(noStdioPort),
        KEYHALL_ALLOW_STDIO: "false",
      },
    })
    noStdioProc.stdout.on("data", (d) => (noStdioLog += d))
    noStdioProc.stderr.on("data", (d) => (noStdioLog += d))
    await waitFor(
      () => noStdioLog.includes("listening"),
      "no-stdio server to start"
    )
  })

  after(() => {
    noStdioProc?.kill()
    rmSync(noStdioDir, { recursive: true, force: true })
  })

  test("rejects stdio via /mcp/admin immediately with zero rows in tool_approval or connection", async () => {
    const code = noStdioLog.match(/setup code:\s*(\S+)/i)?.[1]
    assert.ok(code)
    assert.equal(
      (
        await callAt(noStdioBase, "/api/setup", {
          method: "POST",
          body: {
            code,
            name: "NoStdio Admin",
            email: "admin@nostdio.test",
            password: "a-very-strong-admin-password",
            organization: { name: "NoStdio", slug: "nostdio" },
          },
        })
      ).status,
      201
    )
    const signIn = await callAt(noStdioBase, "/api/auth/sign-in/email", {
      method: "POST",
      headers: { origin: noStdioBase },
      body: {
        email: "admin@nostdio.test",
        password: "a-very-strong-admin-password",
      },
    })
    const noStdioCookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ")
    const orgs = (
      await callAt(noStdioBase, "/api/admin/orgs", {
        adminCookie: noStdioCookie,
      })
    ).json
    const projId = orgs[0].projects[0].id
    const tk = (
      await callAt(noStdioBase, "/api/admin/tokens", {
        method: "POST",
        adminCookie: noStdioCookie,
        body: {
          name: "Admin Direct",
          target: { kind: "project", id: projId },
          adminPolicy: "direct",
        },
      })
    ).json.key

    const res = await adminCall(
      tk,
      "admin__create_connection",
      {
        projectId: projId,
        slug: "blocked-stdio",
        name: "Blocked Stdio",
        kind: "stdio",
        command: process.execPath,
        args: [echoFixture],
      },
      noStdioBase
    )
    assert.equal(res.isError, true)
    assert.match(res.text, /KEYHALL_ALLOW_STDIO=false/i)

    const conns = (
      await callAt(noStdioBase, "/api/admin/connections", {
        adminCookie: noStdioCookie,
      })
    ).json
    const approvals = (
      await callAt(noStdioBase, "/api/admin/approvals", {
        adminCookie: noStdioCookie,
      })
    ).json
    assert.equal(conns.length, 0)
    assert.equal(approvals.length, 0)
  })
})
