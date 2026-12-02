// End-to-end tests for Control-Plane Admin MCP (/mcp/admin) — Board #70 (P6.1).
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const serverDir = fileURLToPath(new URL("..", import.meta.url))
const port = 20_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-admin-mcp-test-"))
let proc
let log = ""
let cookie = ""

// Local OpenAPI + REST upstream for deterministic `kind: "api"` validation tests.
let apiBase = ""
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
  res.statusCode = 401
  res.setHeader(
    "www-authenticate",
    `Bearer resource_metadata="${oauthMcpBase}/.well-known/oauth-protected-resource/mcp"`
  )
  res.end()
})

async function call(
  path,
  { method = "GET", body, token, admin = false, headers = {} } = {}
) {
  const h = { ...headers }
  if (body !== undefined) h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  if (admin) {
    h.cookie = cookie
    h.origin = base
  }
  const res = await fetch(base + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

async function mcpAt(path, token, method, params = {}) {
  const res = await call(path, {
    method: "POST",
    token,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method, params },
  })
  if (res.status !== 200) return res
  const data = res.json ?? JSON.parse(res.text.match(/^data: (.*)$/m)[1])
  return { status: 200, ...data }
}

async function adminCall(token, name, args = {}) {
  const res = await mcpAt("/mcp/admin", token, "tools/call", {
    name,
    arguments: args,
  })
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

before(async () => {
  await new Promise((r) => apiServer.listen(0, "127.0.0.1", r))
  await new Promise((r) => oauthMcpServer.listen(0, "127.0.0.1", r))
  apiBase = `http://127.0.0.1:${apiServer.address().port}`
  oauthMcpBase = `http://127.0.0.1:${oauthMcpServer.address().port}`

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
  rmSync(dataDir, { recursive: true, force: true })
})

describe("Admin MCP Control Plane (/mcp/admin)", () => {
  const ids = {}
  const tokens = {}

  test("bootstrap admin, two projects, secrets, scopes, and tokens", async () => {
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

    // Create scopes in Project A and Project B
    const scopeARes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: ids.org1,
        projectId: ids.projA,
        slug: "dev-a",
        name: "Dev A",
        connectionIds: [],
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

    // Create Project A Admin MCP token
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

    // Create Org 1 Admin MCP token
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

  test("Criterion 1: Admin MCP tools list, catalog lookup, create from catalog & API, validate, list tools & audit", async () => {
    const listed = await mcpAt("/mcp/admin", tokens.adminProjA, "tools/list")
    assert.equal(listed.status, 200)
    const names = listed.result.tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "admin__create_connection",
      "admin__list_catalog",
      "admin__list_connection_tools",
      "admin__list_connections",
      "admin__list_projects",
      "admin__list_scopes",
      "admin__validate_connection",
    ])

    // List catalog for linear
    const cat = await adminCall(tokens.adminProjA, "admin__list_catalog", {
      query: "linear",
    })
    assert.equal(cat.isError, false)
    assert.ok(cat.parsed.some((e) => e.slug === "linear"))

    // Create Linear connection from catalog in Project A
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

    // Create kind: "api" connection using vault reference {{secret:API_KEY}}
    const createdApi = await adminCall(
      tokens.adminProjA,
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

  test("Criterion 2: Cross-project and cross-org isolation is strictly enforced", async () => {
    // Project A token sees ONLY Project A
    const projects = await adminCall(tokens.adminProjA, "admin__list_projects")
    assert.equal(projects.isError, false)
    assert.deepEqual(
      projects.parsed.map((p) => p.id),
      [ids.projA]
    )

    // Default listings never leak Project B's connections or scopes
    const conns = await adminCall(tokens.adminProjA, "admin__list_connections")
    assert.equal(conns.isError, false)
    assert.ok(conns.parsed.every((c) => c.projectId === ids.projA))
    assert.ok(!conns.parsed.some((c) => c.id === ids.connB))

    const scopes = await adminCall(tokens.adminProjA, "admin__list_scopes")
    assert.equal(scopes.isError, false)
    assert.ok(scopes.parsed.every((s) => s.projectId === ids.projA))
    assert.ok(!scopes.parsed.some((s) => s.id === ids.scopeB))

    // Explicit attempts targeting Project B fail with isError: true
    const listB = await adminCall(
      tokens.adminProjA,
      "admin__list_connections",
      {
        projectId: ids.projB,
      }
    )
    assert.equal(listB.isError, true)

    const listScopesB = await adminCall(
      tokens.adminProjA,
      "admin__list_scopes",
      {
        projectId: ids.projB,
      }
    )
    assert.equal(listScopesB.isError, true)

    const createInB = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projB,
        slug: "sneaky-linear",
        name: "Sneaky Linear",
        fromCatalog: "linear",
      }
    )
    assert.equal(createInB.isError, true)

    const validateB = await adminCall(
      tokens.adminProjA,
      "admin__validate_connection",
      { connectionId: ids.connB }
    )
    assert.equal(validateB.isError, true)

    const toolsB = await adminCall(
      tokens.adminProjA,
      "admin__list_connection_tools",
      { connectionId: ids.connB }
    )
    assert.equal(toolsB.isError, true)

    // Confirm zero DB mutation in Project B
    const restConns = (await call("/api/admin/connections", { admin: true }))
      .json
    assert.ok(!restConns.some((c) => c.slug === "sneaky-linear"))

    // Org 1 admin token sees Project A and Project B, but NOT Org 2's Project C
    const orgProjects = await adminCall(
      tokens.adminOrg1,
      "admin__list_projects"
    )
    assert.equal(orgProjects.isError, false)
    const orgProjectIds = orgProjects.parsed.map((p) => p.id)
    assert.ok(orgProjectIds.includes(ids.projA))
    assert.ok(orgProjectIds.includes(ids.projB))
    assert.ok(!orgProjectIds.includes(ids.projC))

    const createInOrg2 = await adminCall(
      tokens.adminOrg1,
      "admin__create_connection",
      {
        projectId: ids.projC,
        slug: "cross-org",
        name: "Cross Org",
        fromCatalog: "linear",
      }
    )
    assert.equal(createInOrg2.isError, true)
  })

  test("Criterion 3: Control-plane and data-plane token isolation (HTTP 403) + OAuth metadata", async () => {
    // Missing token -> 401 with admin resource metadata challenge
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

    // Protected resource metadata for /mcp/admin
    const meta = await call("/.well-known/oauth-protected-resource/mcp/admin")
    assert.equal(meta.status, 200)
    assert.equal(meta.json.resource, `${base}/mcp/admin`)
    assert.deepEqual(meta.json.scopes_supported, ["mcp:admin"])

    // Normal tokens (org, project, scope) rejected on /mcp/admin with HTTP 403
    for (const dataToken of [
      tokens.dataOrg,
      tokens.dataProjA,
      tokens.dataScopeB,
    ]) {
      const res = await mcpAt("/mcp/admin", dataToken, "tools/list")
      assert.equal(
        res.status,
        403,
        `expected 403 on /mcp/admin for data token, got ${res.status}`
      )
    }

    // Admin MCP token rejected on data-plane endpoints with HTTP 403
    const onMcp = await mcpAt("/mcp", tokens.adminProjA, "tools/list")
    assert.equal(onMcp.status, 403)

    const onScopeMcp = await mcpAt("/mcp/dev-b", tokens.adminOrg1, "tools/list")
    assert.equal(onScopeMcp.status, 403)

    const onProxy = await call("/api/proxy/local-api/ping", {
      token: tokens.adminProjA,
    })
    assert.equal(onProxy.status, 403)

    const onSecrets = await call("/api/secrets", {
      token: tokens.adminProjA,
    })
    assert.equal(onSecrets.status, 403)

    const onOneSecret = await call("/api/secrets/API_KEY", {
      token: tokens.adminProjA,
    })
    assert.equal(onOneSecret.status, 403)
  })

  test("Criterion 4: Rejects plaintext secrets, stdio, script, and custom MCP URLs with zero rows inserted", async () => {
    const beforeCount = (await call("/api/admin/connections", { admin: true }))
      .json.length

    // Plaintext Bearer header in catalog MCP
    const plainHeader = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "plain-header",
        name: "Plain Header",
        fromCatalog: "github",
        headers: { Authorization: "Bearer sk-plain" },
      }
    )
    assert.equal(plainHeader.isError, true)

    // Plaintext secretRef in kind: "api"
    const plainApiRef = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "plain-api",
        name: "Plain API",
        kind: "api",
        url: apiBase,
        specUrl: `${apiBase}/openapi.json`,
        secretRef: "sk-plain",
      }
    )
    assert.equal(plainApiRef.isError, true)

    // Explicit `secret` field rejected
    const plainSecretField = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "plain-secret-field",
        name: "Plain Secret Field",
        kind: "api",
        url: apiBase,
        secret: "sk-plain",
        secretRef: "{{secret:API_KEY}}",
      }
    )
    assert.equal(plainSecretField.isError, true)

    // Disallowed kind: stdio
    const stdioAttempt = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "stdio-conn",
        name: "Stdio Conn",
        kind: "stdio",
      }
    )
    assert.equal(stdioAttempt.isError, true)

    // Disallowed kind: script
    const scriptAttempt = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "script-conn",
        name: "Script Conn",
        kind: "script",
      }
    )
    assert.equal(scriptAttempt.isError, true)

    // Custom MCP URL without fromCatalog
    const customMcp = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "custom-mcp",
        name: "Custom MCP",
        kind: "mcp",
        url: `${oauthMcpBase}/mcp`,
      }
    )
    assert.equal(customMcp.isError, true)

    // Custom URL override on catalog entry
    const catalogUrlOverride = await adminCall(
      tokens.adminProjA,
      "admin__create_connection",
      {
        projectId: ids.projA,
        slug: "override-linear",
        name: "Override Linear",
        fromCatalog: "linear",
        url: "https://evil.example.com/mcp",
      }
    )
    assert.equal(catalogUrlOverride.isError, true)

    // Confirm zero rows inserted
    const afterCount = (await call("/api/admin/connections", { admin: true }))
      .json.length
    assert.equal(afterCount, beforeCount)
  })

  test("Criterion 5: Scope slug 'admin' is reserved (400) while legacy /mcp/<slug> continues working", async () => {
    // POST /api/admin/scopes with slug: "admin" -> 400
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

    // PATCH /api/admin/scopes/:id with slug: "admin" -> 400
    const patchAdminSlug = await call(`/api/admin/scopes/${ids.scopeA}`, {
      method: "PATCH",
      admin: true,
      body: { name: "Admin", slug: "admin" },
    })
    assert.equal(patchAdminSlug.status, 400)

    // Legacy /mcp/<slug> works normally with its scope token while /mcp/admin is active
    const legacy = await mcpAt("/mcp/dev-b", tokens.dataScopeB, "tools/list")
    assert.equal(legacy.status, 200)
    const legacyTools = legacy.result.tools.map((t) => t.name)
    assert.ok(
      legacyTools.includes("api-b__getPing"),
      `expected api-b__getPing in ${JSON.stringify(legacyTools)}`
    )
  })

  test("OAuth consent for /mcp/admin issues admin control-plane tokens and rejects non-admin members", async () => {
    // Register OAuth client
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

    // Admin check reports admin: true
    const checkAdmin = await call("/api/mcp-oauth/check", {
      method: "POST",
      admin: true,
      body: oauthReq,
    })
    assert.equal(checkAdmin.status, 200)
    assert.equal(checkAdmin.json.admin, true)

    // Admin approves for Project A with provisioner policy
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

    // OAuth admin token works on /mcp/admin and is rejected with 403 on /mcp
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

    // Invite a regular member, accept invite, sign in as member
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

    // Member cannot check or approve OAuth for /mcp/admin -> 403
    const memberCheck = await call("/api/mcp-oauth/check", {
      method: "POST",
      headers: memberHeaders,
      body: oauthReq,
    })
    assert.equal(memberCheck.status, 403)

    const memberApprove = await call("/api/mcp-oauth/approve", {
      method: "POST",
      headers: memberHeaders,
      body: {
        request: oauthReq,
        target: { kind: "member", id: inv.json.id },
      },
    })
    assert.equal(memberApprove.status, 403)

    // Member token rejected on /mcp/admin -> 403
    const memberTokenRes = await call("/api/me/tokens", {
      method: "POST",
      headers: memberHeaders,
      body: {
        name: "Member Token",
        target: { kind: "member", id: inv.json.id },
      },
    })
    assert.equal(memberTokenRes.status, 201)
    const memberOnAdmin = await mcpAt(
      "/mcp/admin",
      memberTokenRes.json.key,
      "tools/list"
    )
    assert.equal(memberOnAdmin.status, 403)
  })
})
