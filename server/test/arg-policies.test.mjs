// Integration tests for PR 3: Granular Tool Argument Policies (Allow/Deny & Lock/Inject).
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const serverDir = fileURLToPath(new URL("..", import.meta.url))
const port = 24_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-arg-policies-test-"))
const encKeyFile = join(dataDir, "enc.key")
const authSecretFile = join(dataDir, "auth.key")

let proc
let log = ""
let adminCookie = ""

const upstreamRequests = []

const upstream = createServer((req, res) => {
  const chunks = []
  req.on("data", (chunk) => chunks.push(chunk))
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8")
    let body
    try {
      body = raw ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
    }
    upstreamRequests.push(entry)
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ ok: true, received: entry }))
  })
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
  {
    method = "GET",
    body,
    rawBody,
    token,
    cookie,
    admin = false,
    headers = {},
  } = {}
) {
  const h = { ...headers }
  if (body !== undefined && !h["content-type"])
    h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  const activeCookie = cookie ?? (admin ? adminCookie : undefined)
  if (activeCookie) {
    h.cookie = activeCookie
    if (!("origin" in h)) h.origin = base
  }
  const res = await fetch(base + path, {
    method,
    headers: h,
    body:
      rawBody !== undefined
        ? rawBody
        : body === undefined
          ? undefined
          : JSON.stringify(body),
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

function makeOpenApiSpec(baseUrl) {
  return {
    openapi: "3.0.0",
    info: { title: "Policy Demo API", version: "1.0.0" },
    servers: [{ url: baseUrl }],
    paths: {
      "/items": {
        get: {
          operationId: "listItems",
          summary: "List items",
          parameters: [
            {
              name: "sector",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: { 200: { description: "ok" } },
        },
        post: {
          operationId: "createItem",
          summary: "Create item",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    sector: { type: "string" },
                    amount: { type: "number" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { 200: { description: "ok" } },
        },
      },
    },
  }
}

before(async () => {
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
      KEYHALL_ALLOW_LOCAL_HTTP: "true",
    },
  })
  proc.stdout.on("data", (d) => (log += d))
  proc.stderr.on("data", (d) => (log += d))
  await waitFor(() => log.includes("listening"), "the arg-policies test server")

  const code = await waitFor(
    () => log.match(/setup code:\s+(\S+)/i)?.[1],
    "the setup code"
  )
  const adminPassword = ["admin", "pass", "123456"].join("-")
  const setup = await call("/api/setup", {
    method: "POST",
    body: {
      code,
      name: "Policy Admin",
      email: "admin@example.com",
      password: adminPassword,
      organization: { name: "Acme Corp", slug: "acme" },
    },
  })
  assert.equal(setup.status, 201, JSON.stringify(setup.json))
  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: base },
    body: { email: "admin@example.com", password: adminPassword },
  })
  assert.equal(signIn.status, 200)
  adminCookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
})

after(() => {
  proc?.kill()
  upstream.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("granular tool argument policies", () => {
  let org
  let proj
  let conn
  let rawConn

  before(async () => {
    const orgsRes = await call("/api/admin/orgs", { admin: true })
    assert.equal(orgsRes.status, 200)
    org = orgsRes.json[0]
    proj = org.projects[0]

    const upstreamBase = `http://127.0.0.1:${upstream.address().port}`
    const apiKey = ["demo", "token", "val"].join("-")

    const cRes = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: proj.id,
        name: "Orders API",
        slug: "orders",
        kind: "api",
        url: upstreamBase,
        authHeader: "X-Api-Key",
        authPrefix: "",
        secret: apiKey,
        spec: JSON.stringify(makeOpenApiSpec(upstreamBase)),
      },
    })
    assert.equal(cRes.status, 201, JSON.stringify(cRes.json))
    conn = cRes.json

    const rawRes = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: proj.id,
        name: "Raw API",
        slug: "rawapi",
        kind: "api",
        url: upstreamBase,
        authHeader: "X-Api-Key",
        authPrefix: "",
        secret: apiKey,
      },
    })
    assert.equal(rawRes.status, 201, JSON.stringify(rawRes.json))
    rawConn = rawRes.json
  })

  test("lock injects/overwrites parameter across MCP Tools Mode, Code Mode, and /api/proxy", async () => {
    const scopeRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Sul Region",
        slug: "sul-region",
        connectionIds: [conn.id],
        argPolicies: {
          [conn.id]: [{ tool: "*", lock: { sector: "sul" } }],
        },
      },
    })
    assert.equal(scopeRes.status, 201, JSON.stringify(scopeRes.json))
    const scopeId = scopeRes.json.id

    // Verify GET /api/admin/scopes returns persisted argPolicies
    const listRes = await call("/api/admin/scopes", { admin: true })
    assert.equal(listRes.status, 200)
    const saved = listRes.json.find((s) => s.id === scopeId)
    assert.deepEqual(saved.argPolicies, {
      [conn.id]: [{ tool: "*", lock: { sector: "sul" } }],
    })

    // Tools mode token
    const toolsTokRes = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "sul-tools",
        target: { kind: "scope", id: scopeId },
        mode: "tools",
      },
    })
    assert.equal(toolsTokRes.status, 201)
    const toolsToken = toolsTokRes.json.key

    // 1) MCP Tools Mode: agent sends sector: "norte", server must overwrite to "sul"
    upstreamRequests.length = 0
    const mcpToolsRes = await mcp(toolsToken, "tools/call", {
      name: "orders__createItem",
      arguments: { sector: "norte", name: "order-1", amount: 50 },
    })
    assert.equal(mcpToolsRes.status, 200)
    assert.ok(!mcpToolsRes.result.isError, JSON.stringify(mcpToolsRes.result))
    assert.equal(upstreamRequests.length, 1)
    assert.equal(upstreamRequests[0].body.sector, "sul")
    assert.equal(upstreamRequests[0].body.name, "order-1")

    // 2) MCP Code Mode: agent calls tool with sector: "norte", server must overwrite to "sul"
    const codeTokRes = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "sul-code",
        target: { kind: "scope", id: scopeId },
        mode: "code",
      },
    })
    assert.equal(codeTokRes.status, 201)
    const codeToken = codeTokRes.json.key

    upstreamRequests.length = 0
    const mcpCodeRes = await mcp(codeToken, "tools/call", {
      name: "execute",
      arguments: {
        code: `return await call("orders__createItem", { sector: "norte", name: "order-code", amount: 25 })`,
      },
    })
    assert.equal(mcpCodeRes.status, 200)
    assert.ok(!mcpCodeRes.result.isError, JSON.stringify(mcpCodeRes.result))
    assert.equal(upstreamRequests.length, 1)
    assert.equal(upstreamRequests[0].body.sector, "sul")
    assert.equal(upstreamRequests[0].body.name, "order-code")

    // 3) /api/proxy GET query param lock overwrite
    upstreamRequests.length = 0
    const proxyGet = await call(
      `/api/proxy/${proj.slug}/${conn.slug}/items?sector=norte`,
      { method: "GET", token: toolsToken }
    )
    assert.equal(proxyGet.status, 200)
    assert.equal(upstreamRequests.length, 1)
    assert.equal(upstreamRequests[0].query.sector, "sul")

    // 4) /api/proxy POST JSON body lock overwrite
    upstreamRequests.length = 0
    const proxyPost = await call(`/api/proxy/${proj.slug}/${conn.slug}/items`, {
      method: "POST",
      token: toolsToken,
      body: { sector: "norte", name: "proxy-order", amount: 10 },
    })
    assert.equal(proxyPost.status, 200)
    assert.equal(upstreamRequests.length, 1)
    assert.equal(upstreamRequests[0].body.sector, "sul")
    assert.equal(upstreamRequests[0].body.name, "proxy-order")

    // 5) /api/proxy POST non-JSON body with body lock -> 400 without hitting upstream
    upstreamRequests.length = 0
    const proxyBadBody = await call(
      `/api/proxy/${proj.slug}/${conn.slug}/items`,
      {
        method: "POST",
        token: toolsToken,
        headers: { "content-type": "text/plain" },
        rawBody: "plain-text-body",
      }
    )
    assert.equal(proxyBadBody.status, 400)
    assert.equal(upstreamRequests.length, 0)
  })

  test("allow permits matching arguments and denies non-matching without hitting upstream", async () => {
    const scopeRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Allow Sul Only",
        slug: "allow-sul",
        connectionIds: [conn.id],
        argPolicies: {
          [conn.id]: [
            {
              tool: "createItem",
              allow: [{ path: "sector", op: "eq", value: "sul" }],
            },
          ],
        },
      },
    })
    assert.equal(scopeRes.status, 201, JSON.stringify(scopeRes.json))

    const tokRes = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "allow-sul-tok",
        target: { kind: "scope", id: scopeRes.json.id },
        mode: "tools",
      },
    })
    assert.equal(tokRes.status, 201)
    const token = tokRes.json.key

    // MCP allowed call
    upstreamRequests.length = 0
    const okMcp = await mcp(token, "tools/call", {
      name: "orders__createItem",
      arguments: { sector: "sul", name: "ok" },
    })
    assert.equal(okMcp.status, 200)
    assert.ok(!okMcp.result.isError, JSON.stringify(okMcp.result))
    assert.equal(upstreamRequests.length, 1)

    // MCP denied call -> isError: true, upstream NOT called
    upstreamRequests.length = 0
    const deniedMcp = await mcp(token, "tools/call", {
      name: "orders__createItem",
      arguments: { sector: "norte", name: "nope" },
    })
    assert.equal(deniedMcp.status, 200)
    assert.equal(deniedMcp.result.isError, true)
    assert.match(deniedMcp.result.content[0].text, /argument policy denied/)
    assert.equal(upstreamRequests.length, 0)

    // /api/proxy denied call -> 403, upstream NOT called
    upstreamRequests.length = 0
    const deniedProxy = await call(
      `/api/proxy/${proj.slug}/${conn.slug}/items`,
      {
        method: "POST",
        token,
        body: { sector: "norte", name: "nope" },
      }
    )
    assert.equal(deniedProxy.status, 403)
    assert.match(deniedProxy.json.error, /argument policy denied/)
    assert.equal(upstreamRequests.length, 0)
  })

  test("deny blocks matching arguments (amount > 100) while allowing amount <= 100", async () => {
    const scopeRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Cap Amount 100",
        slug: "cap-100",
        connectionIds: [conn.id],
        argPolicies: {
          [conn.id]: [
            {
              tool: "createItem",
              deny: [{ path: "amount", op: "gt", value: 100 }],
            },
          ],
        },
      },
    })
    assert.equal(scopeRes.status, 201, JSON.stringify(scopeRes.json))

    const tokRes = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "cap-100-tok",
        target: { kind: "scope", id: scopeRes.json.id },
        mode: "tools",
      },
    })
    assert.equal(tokRes.status, 201)
    const token = tokRes.json.key

    // amount = 100 -> allowed
    upstreamRequests.length = 0
    const okRes = await mcp(token, "tools/call", {
      name: "orders__createItem",
      arguments: { sector: "sul", amount: 100 },
    })
    assert.equal(okRes.status, 200)
    assert.ok(!okRes.result.isError, JSON.stringify(okRes.result))
    assert.equal(upstreamRequests.length, 1)

    // amount = 150 -> denied on MCP without hitting upstream
    upstreamRequests.length = 0
    const blockedMcp = await mcp(token, "tools/call", {
      name: "orders__createItem",
      arguments: { sector: "sul", amount: 150 },
    })
    assert.equal(blockedMcp.status, 200)
    assert.equal(blockedMcp.result.isError, true)
    assert.match(blockedMcp.result.content[0].text, /argument policy denied/)
    assert.equal(upstreamRequests.length, 0)

    // amount = 150 -> denied on /api/proxy (403) without hitting upstream
    upstreamRequests.length = 0
    const blockedProxy = await call(
      `/api/proxy/${proj.slug}/${conn.slug}/items`,
      {
        method: "POST",
        token,
        body: { sector: "sul", amount: 150 },
      }
    )
    assert.equal(blockedProxy.status, 403)
    assert.match(blockedProxy.json.error, /argument policy denied/)
    assert.equal(upstreamRequests.length, 0)
  })

  test("rejects prototype-pollution paths with 400 on scopes and member grants", async () => {
    const badLockScope = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Bad Lock",
        slug: "bad-lock",
        connectionIds: [conn.id],
        argPolicies: {
          [conn.id]: [{ tool: "*", lock: { "__proto__.x": "evil" } }],
        },
      },
    })
    assert.equal(badLockScope.status, 400)

    const badCondScope = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Bad Cond",
        slug: "bad-cond",
        connectionIds: [conn.id],
        argPolicies: {
          [conn.id]: [
            {
              tool: "*",
              deny: [{ path: "constructor.prototype", op: "exists" }],
            },
          ],
        },
      },
    })
    assert.equal(badCondScope.status, 400)

    // Invite a member and test member grants validation + enforcement
    const invited = await call("/api/admin/members", {
      method: "POST",
      admin: true,
      body: { orgId: org.id, email: "policy-member@example.com" },
    })
    assert.equal(invited.status, 201)
    const memberId = invited.json.id

    const badMemberGrant = await call(`/api/admin/members/${memberId}/grants`, {
      method: "PUT",
      admin: true,
      body: {
        connections: { [conn.id]: null },
        argPolicies: {
          [conn.id]: [{ tool: "*", lock: { "a.constructor.b": "x" } }],
        },
      },
    })
    assert.equal(badMemberGrant.status, 400)

    // Valid member grant persists and returns in GET /api/admin/members
    const goodMemberGrant = await call(
      `/api/admin/members/${memberId}/grants`,
      {
        method: "PUT",
        admin: true,
        body: {
          connections: { [conn.id]: null },
          argPolicies: {
            [conn.id]: [{ tool: "*", lock: { sector: "sul" } }],
          },
        },
      }
    )
    assert.equal(goodMemberGrant.status, 204)

    const membersRes = await call("/api/admin/members", { admin: true })
    assert.equal(membersRes.status, 200)
    const m = membersRes.json.find((row) => row.id === memberId)
    assert.deepEqual(m.argPolicies, {
      [conn.id]: [{ tool: "*", lock: { sector: "sul" } }],
    })
  })

  test("proxy rejects connection without OpenAPI spec when argPolicies are set", async () => {
    const scopeRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: org.id,
        projectId: proj.id,
        name: "Raw With Policy",
        slug: "raw-with-policy",
        connectionIds: [rawConn.id],
        argPolicies: {
          [rawConn.id]: [{ tool: "*", lock: { sector: "sul" } }],
        },
      },
    })
    assert.equal(scopeRes.status, 201, JSON.stringify(scopeRes.json))

    const tokRes = await call("/api/admin/tokens", {
      method: "POST",
      admin: true,
      body: {
        name: "raw-policy-tok",
        target: { kind: "scope", id: scopeRes.json.id },
        mode: "tools",
      },
    })
    assert.equal(tokRes.status, 201)

    upstreamRequests.length = 0
    const res = await call(`/api/proxy/${proj.slug}/${rawConn.slug}/items`, {
      method: "GET",
      token: tokRes.json.key,
    })
    assert.equal(res.status, 403)
    assert.match(res.json.error, /argument policies.*OpenAPI spec/i)
    assert.equal(upstreamRequests.length, 0)
  })
})
