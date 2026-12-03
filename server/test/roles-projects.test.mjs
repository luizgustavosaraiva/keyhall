// Integration tests for PR 2: Reusable Roles/Groups (scope description + memberIds)
// and Project-Level Member Access (member_project + member target unioning).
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
const port = 22_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-roles-test-"))
const encKeyFile = join(dataDir, "enc.key")
const authSecretFile = join(dataDir, "auth.key")

let proc
let log = ""
let adminCookie = ""

const upstream = createServer((req, res) => {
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
  { method = "GET", body, token, cookie, admin = false, headers = {} } = {}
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
    body: body === undefined ? undefined : JSON.stringify(body),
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
    info: { title: "Demo API", version: "1.0.0" },
    servers: [{ url: baseUrl }],
    paths: {
      "/items": {
        get: {
          operationId: "listItems",
          summary: "List items",
          responses: { 200: { description: "ok" } },
        },
        post: {
          operationId: "createItem",
          summary: "Create item",
          responses: { 200: { description: "ok" } },
        },
        delete: {
          operationId: "deleteItem",
          summary: "Delete item",
          responses: { 200: { description: "ok" } },
        },
      },
    },
  }
}

async function createAndAcceptMember({ orgId, email, name, projectIds = [] }) {
  const invited = await call("/api/admin/members", {
    method: "POST",
    admin: true,
    body: { orgId, email, projectIds },
  })
  assert.equal(invited.status, 201, JSON.stringify(invited.json))
  const code = invited.json.link.split("#invite=")[1]
  assert.ok(code)
  const password = ["member", "pass", "123456"].join("-")
  const accepted = await call(`/api/invite/${code}/accept`, {
    method: "POST",
    body: { name, password },
  })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json))
  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: base },
    body: { email, password },
  })
  assert.equal(signIn.status, 200, JSON.stringify(signIn.json))
  const memberCookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
  return { id: invited.json.id, cookie: memberCookie }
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
  await waitFor(() => log.includes("listening"), "the roles test server")

  const code = await waitFor(
    () => log.match(/setup code:\s+(\S+)/i)?.[1],
    "the setup code"
  )
  const adminPassword = ["admin", "pass", "123456"].join("-")
  const setup = await call("/api/setup", {
    method: "POST",
    body: {
      code,
      name: "Roles Admin",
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

describe("reusable roles/groups and project-level member access", () => {
  let orgA
  let orgB
  let projA1
  let projA2
  let projB1
  let connA1
  let connA2
  let secA2
  let skillA2

  before(async () => {
    const orgsRes = await call("/api/admin/orgs", { admin: true })
    assert.equal(orgsRes.status, 200)
    orgA = orgsRes.json[0]
    projA1 = orgA.projects[0]

    // Create second project in Org A
    const pA2Res = await call(`/api/admin/orgs/${orgA.id}/projects`, {
      method: "POST",
      admin: true,
      body: { name: "Platform", slug: "platform" },
    })
    assert.equal(pA2Res.status, 201)
    projA2 = pA2Res.json

    // Create Org B and a project in it (for cross-org isolation tests)
    const orgBRes = await call("/api/admin/orgs", {
      method: "POST",
      admin: true,
      body: { name: "Other Org", slug: "other-org" },
    })
    assert.equal(orgBRes.status, 201)
    orgB = orgBRes.json
    const pB1Res = await call(`/api/admin/orgs/${orgB.id}/projects`, {
      method: "POST",
      admin: true,
      body: { name: "Secret Proj", slug: "secret-proj" },
    })
    assert.equal(pB1Res.status, 201)
    projB1 = pB1Res.json

    const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
    const spec = JSON.stringify(makeOpenApiSpec(upstreamUrl))

    // Connections in projA1 and projA2
    const c1 = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA1.id,
        name: "Alpha API",
        slug: "alpha",
        kind: "api",
        url: upstreamUrl,
        authHeader: "X-API-Key",
        authPrefix: "",
        secret: "demo-alpha-val",
        spec,
      },
    })
    assert.equal(c1.status, 201, JSON.stringify(c1.json))
    connA1 = c1.json

    const c2 = await call("/api/admin/connections", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA2.id,
        name: "Beta API",
        slug: "beta",
        kind: "api",
        url: upstreamUrl,
        authHeader: "X-API-Key",
        authPrefix: "",
        secret: "demo-beta-val",
        spec,
      },
    })
    assert.equal(c2.status, 201, JSON.stringify(c2.json))
    connA2 = c2.json

    // Secrets in projA1 and projA2
    const s1 = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA1.id,
        name: "ALPHA_TOKEN",
        value: "alpha-val-1",
        agentAccess: true,
      },
    })
    assert.equal(s1.status, 201, JSON.stringify(s1.json))

    const s2 = await call("/api/admin/secrets", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA2.id,
        name: "BETA_TOKEN",
        value: "beta-val-2",
        agentAccess: true,
      },
    })
    assert.equal(s2.status, 201, JSON.stringify(s2.json))
    secA2 = s2.json

    // Skills in projA1 and projA2
    const sk1 = await call("/api/admin/skills", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA1.id,
        slug: "alpha-guide",
        description: "Alpha guide skill",
        body: "# Alpha Guide\nUse alpha.",
      },
    })
    assert.equal(sk1.status, 201, JSON.stringify(sk1.json))

    const sk2 = await call("/api/admin/skills", {
      method: "POST",
      admin: true,
      body: {
        projectId: projA2.id,
        slug: "beta-guide",
        description: "Beta guide skill",
        body: "# Beta Guide\nUse beta.",
      },
    })
    assert.equal(sk2.status, 201, JSON.stringify(sk2.json))
    skillA2 = sk2.json
  })

  test("granting a whole project exposes connections, secrets, and skills and revoking removes them", async () => {
    const alice = await createAndAcceptMember({
      orgId: orgA.id,
      email: "alice@example.com",
      name: "Alice",
      projectIds: [projA1.id],
    })

    // Admin members listing includes projectIds
    const membersRes = await call("/api/admin/members", { admin: true })
    assert.equal(membersRes.status, 200)
    const aliceRow = membersRes.json.find((m) => m.id === alice.id)
    assert.deepEqual(aliceRow.projectIds, [projA1.id])

    // Member reach includes granted projects
    const reachRes = await call("/api/me/reach", { cookie: alice.cookie })
    assert.equal(reachRes.status, 200)
    assert.deepEqual(
      reachRes.json[0].projects.map((p) => p.id),
      [projA1.id]
    )

    // Create a member token (target: member)
    const tokRes = await call("/api/me/tokens", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        name: "alice-all",
        target: { kind: "member", id: alice.id },
        mode: "tools",
        audience: "both",
      },
    })
    assert.equal(tokRes.status, 201, JSON.stringify(tokRes.json))
    const memberToken = tokRes.json.key

    // MCP tools/list exposes all tools of projA1's connection (with project__conn__ prefix)
    const toolsRes = await mcp(memberToken, "tools/list")
    assert.equal(toolsRes.status, 200)
    const toolNames = toolsRes.result.tools.map((t) => t.name)
    assert.ok(toolNames.includes(`${projA1.slug}__alpha__listItems`))
    assert.ok(toolNames.includes(`${projA1.slug}__alpha__createItem`))
    assert.ok(toolNames.includes(`${projA1.slug}__alpha__deleteItem`))
    assert.ok(!toolNames.some((n) => n.includes("__beta__")))

    // MCP resources/list (skills) exposes projA1's skill
    const resourcesRes = await mcp(memberToken, "resources/list")
    assert.equal(resourcesRes.status, 200)
    const uris = resourcesRes.result.resources.map((r) => r.uri)
    assert.ok(uris.some((u) => u.includes("alpha-guide")))
    assert.ok(!uris.some((u) => u.includes("beta-guide")))

    // REST /api/secrets exposes projA1's secret
    const secretsRes = await call("/api/secrets", { token: memberToken })
    assert.equal(secretsRes.status, 200)
    assert.deepEqual(
      secretsRes.json.map((s) => s.name),
      ["ALPHA_TOKEN"]
    )

    // Member can also create a project-scoped token for granted project
    const projTokRes = await call("/api/me/tokens", {
      method: "POST",
      cookie: alice.cookie,
      body: {
        name: "alice-proj",
        target: { kind: "project", id: projA1.id },
        mode: "tools",
      },
    })
    assert.equal(projTokRes.status, 201, JSON.stringify(projTokRes.json))
    const projTools = await mcp(projTokRes.json.key, "tools/list")
    assert.equal(projTools.status, 200)
    assert.ok(projTools.result.tools.some((t) => t.name === "alpha__listItems"))

    // Revoke project grant -> everything disappears immediately
    const revokeRes = await call(`/api/admin/members/${alice.id}/grants`, {
      method: "PUT",
      admin: true,
      body: {
        connections: {},
        projectIds: [],
        scopeIds: [],
        secretIds: [],
        skillIds: [],
      },
    })
    assert.equal(revokeRes.status, 204)

    const toolsAfter = await mcp(memberToken, "tools/list")
    assert.equal(toolsAfter.status, 200)
    assert.deepEqual(
      toolsAfter.result.tools.filter((t) => t.name.includes("__alpha__")),
      []
    )

    const resourcesAfter = await mcp(memberToken, "resources/list")
    assert.equal(resourcesAfter.status, 200)
    assert.deepEqual(resourcesAfter.result.resources, [])

    const secretsAfter = await call("/api/secrets", { token: memberToken })
    assert.equal(secretsAfter.status, 200)
    assert.deepEqual(secretsAfter.json, [])

    // Project-scoped token also stops resolving once project grant is revoked
    const projAfter = await mcp(projTokRes.json.key, "tools/list")
    assert.equal(projAfter.status, 401)
  })

  test("cross-org project and member assignments are rejected with 400", async () => {
    // Inviting to orgA with projB1 from orgB -> 400
    const badInvite = await call("/api/admin/members", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        email: "cross@example.com",
        projectIds: [projB1.id],
      },
    })
    assert.equal(badInvite.status, 400)

    // Non-existent projectId -> 400
    const missingProjInvite = await call("/api/admin/members", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        email: "missing@example.com",
        projectIds: ["non-existent-project-id"],
      },
    })
    assert.equal(missingProjInvite.status, 400)

    // Create valid member in orgA and valid member in orgB
    const bobA = await createAndAcceptMember({
      orgId: orgA.id,
      email: "bob-a@example.com",
      name: "Bob A",
    })
    const carolB = await createAndAcceptMember({
      orgId: orgB.id,
      email: "carol-b@example.com",
      name: "Carol B",
    })

    // Updating orgA member with orgB project -> 400
    const badGrant = await call(`/api/admin/members/${bobA.id}/grants`, {
      method: "PUT",
      admin: true,
      body: { projectIds: [projB1.id] },
    })
    assert.equal(badGrant.status, 400)

    // Creating orgA scope with orgB member -> 400
    const badScopeCreate = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        projectId: null,
        name: "Cross Scope",
        slug: "cross-scope",
        memberIds: [carolB.id],
      },
    })
    assert.equal(badScopeCreate.status, 400)

    // Create valid scope in orgA, then try PUT with orgB member -> 400
    const okScope = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        projectId: null,
        name: "Valid Scope",
        slug: "valid-scope",
      },
    })
    assert.equal(okScope.status, 201)

    const badScopeUpdate = await call(`/api/admin/scopes/${okScope.json.id}`, {
      method: "PUT",
      admin: true,
      body: { memberIds: [carolB.id] },
    })
    assert.equal(badScopeUpdate.status, 400)
  })

  test("scope description and memberIds from POST/PUT /api/admin/scopes update member reach dynamically", async () => {
    const dave = await createAndAcceptMember({
      orgId: orgA.id,
      email: "dave@example.com",
      name: "Dave",
    })
    const tokRes = await call("/api/me/tokens", {
      method: "POST",
      cookie: dave.cookie,
      body: {
        name: "dave-member",
        target: { kind: "member", id: dave.id },
        mode: "tools",
        audience: "both",
      },
    })
    assert.equal(tokRes.status, 201)
    const daveToken = tokRes.json.key

    // Create a role/scope with description + memberIds + connA2 + secA2 + skillA2
    const createScope = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        projectId: null,
        name: "Platform Ops",
        slug: "platform-ops",
        description: "Reusable role for platform operators",
        connectionIds: [connA2.id],
        allowedTools: { [connA2.id]: ["listItems"] },
        secretIds: [secA2.id],
        skillIds: [skillA2.id],
        memberIds: [dave.id],
      },
    })
    assert.equal(createScope.status, 201, JSON.stringify(createScope.json))
    const scopeId = createScope.json.id

    // Verify GET /api/admin/scopes returns description and memberIds
    const scopesList = await call("/api/admin/scopes", { admin: true })
    assert.equal(scopesList.status, 200)
    const role = scopesList.json.find((s) => s.id === scopeId)
    assert.equal(role.description, "Reusable role for platform operators")
    assert.deepEqual(role.memberIds, [dave.id])

    // Dave's member token dynamically sees connA2's listItems, secA2, and skillA2
    const tools1 = await mcp(daveToken, "tools/list")
    const names1 = tools1.result.tools.map((t) => t.name)
    assert.ok(names1.includes(`${projA2.slug}__beta__listItems`))
    assert.ok(!names1.includes(`${projA2.slug}__beta__deleteItem`))

    const secrets1 = await call("/api/secrets", { token: daveToken })
    assert.deepEqual(
      secrets1.json.map((s) => s.name),
      ["BETA_TOKEN"]
    )

    const resources1 = await mcp(daveToken, "resources/list")
    assert.ok(
      resources1.result.resources.some((r) => r.uri.includes("beta-guide"))
    )

    // Update role via PUT /api/admin/scopes/:id to change description and remove Dave
    const updateScope = await call(`/api/admin/scopes/${scopeId}`, {
      method: "PUT",
      admin: true,
      body: {
        description: "Updated platform role",
        memberIds: [],
      },
    })
    assert.equal(updateScope.status, 204)

    const scopesList2 = await call("/api/admin/scopes", { admin: true })
    const role2 = scopesList2.json.find((s) => s.id === scopeId)
    assert.equal(role2.description, "Updated platform role")
    assert.deepEqual(role2.memberIds, [])

    // Dave immediately loses access to role's tools, secrets, and skills
    const tools2 = await mcp(daveToken, "tools/list")
    assert.ok(!tools2.result.tools.some((t) => t.name.includes("__beta__")))
    const secrets2 = await call("/api/secrets", { token: daveToken })
    assert.deepEqual(secrets2.json, [])
    const resources2 = await mcp(daveToken, "resources/list")
    assert.deepEqual(resources2.result.resources, [])
  })

  test("member token unions memberConnection, memberProject, and memberScope allowedTools safely", async () => {
    const eve = await createAndAcceptMember({
      orgId: orgA.id,
      email: "eve@example.com",
      name: "Eve",
    })
    const tokRes = await call("/api/me/tokens", {
      method: "POST",
      cookie: eve.cookie,
      body: {
        name: "eve-union",
        target: { kind: "member", id: eve.id },
        mode: "tools",
      },
    })
    assert.equal(tokRes.status, 201)
    const eveToken = tokRes.json.key

    // Create a scope granting only createItem on connA1
    const scopeRes = await call("/api/admin/scopes", {
      method: "POST",
      admin: true,
      body: {
        orgId: orgA.id,
        projectId: null,
        name: "Creator Role",
        slug: "creator-role",
        connectionIds: [connA1.id],
        allowedTools: { [connA1.id]: ["createItem"] },
        memberIds: [eve.id],
      },
    })
    assert.equal(scopeRes.status, 201)
    const creatorScopeId = scopeRes.json.id

    // Also grant Eve direct memberConnection with only listItems on connA1
    const grant1 = await call(`/api/admin/members/${eve.id}/grants`, {
      method: "PUT",
      admin: true,
      body: {
        connections: { [connA1.id]: ["listItems"] },
        scopeIds: [creatorScopeId],
        projectIds: [],
        secretIds: [],
        skillIds: [],
      },
    })
    assert.equal(grant1.status, 204)

    // Union of ["listItems"] and ["createItem"] -> both allowed, deleteItem still denied
    const tools1 = await mcp(eveToken, "tools/list")
    const alphaTools1 = tools1.result.tools
      .map((t) => t.name)
      .filter((n) => n.startsWith(`${projA1.slug}__alpha__`))
      .sort()
    assert.deepEqual(alphaTools1, [
      `${projA1.slug}__alpha__createItem`,
      `${projA1.slug}__alpha__listItems`,
    ])

    // Now also grant projA1 (which implies allowedTools: null for all connections in projA1)
    const grant2 = await call(`/api/admin/members/${eve.id}/grants`, {
      method: "PUT",
      admin: true,
      body: {
        connections: { [connA1.id]: ["listItems"] },
        scopeIds: [creatorScopeId],
        projectIds: [projA1.id],
        secretIds: [],
        skillIds: [],
      },
    })
    assert.equal(grant2.status, 204)

    // null overrides restricted lists -> all 3 tools are now exposed and deduplicated
    const tools2 = await mcp(eveToken, "tools/list")
    const alphaTools2 = tools2.result.tools
      .map((t) => t.name)
      .filter((n) => n.startsWith(`${projA1.slug}__alpha__`))
      .sort()
    assert.deepEqual(alphaTools2, [
      `${projA1.slug}__alpha__createItem`,
      `${projA1.slug}__alpha__deleteItem`,
      `${projA1.slug}__alpha__listItems`,
    ])
  })
})
