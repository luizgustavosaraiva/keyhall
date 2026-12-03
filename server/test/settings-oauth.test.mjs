// End-to-end tests for Settings (Resend & SMTP email delivery, member policy),
// passwordless Email OTP login with automatic invite activation, and centralized
// admin visibility/revocation of member OAuth tokens.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const serverDir = fileURLToPath(new URL("..", import.meta.url))
const port = 22_000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const dataDir = mkdtempSync(join(tmpdir(), "keyhall-settings-test-"))

let proc
let log = ""
let adminCookie = ""

const resendInbox = []
const resendServer = createHttpServer(async (req, res) => {
  let body = ""
  for await (const chunk of req) body += chunk
  if (req.url === "/emails" && req.method === "POST") {
    resendInbox.push({
      auth: req.headers.authorization,
      payload: JSON.parse(body),
    })
    res.writeHead(200, { "content-type": "application/json" })
    return res.end(JSON.stringify({ id: "msg_1" }))
  }
  res.statusCode = 404
  res.end()
})

const smtpInbox = []
const smtpServer = createTcpServer((sock) => {
  let buf = ""
  let inData = false
  const current = { from: "", to: "", data: "" }
  sock.write("220 mock.smtp.local ESMTP\r\n")
  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8")
    while (true) {
      if (inData) {
        const endIdx = buf.indexOf("\r\n.\r\n")
        if (endIdx < 0) break
        current.data = buf.slice(0, endIdx)
        buf = buf.slice(endIdx + 5)
        inData = false
        smtpInbox.push({ ...current })
        sock.write("250 OK queued\r\n")
        continue
      }
      const idx = buf.indexOf("\r\n")
      if (idx < 0) break
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const upper = line.toUpperCase()
      if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
        sock.write("250-mock.smtp.local\r\n250 OK\r\n")
      } else if (upper.startsWith("MAIL FROM:")) {
        current.from = line.slice(10).trim()
        sock.write("250 OK\r\n")
      } else if (upper.startsWith("RCPT TO:")) {
        current.to = line.slice(8).trim()
        sock.write("250 OK\r\n")
      } else if (upper === "DATA") {
        inData = true
        sock.write("354 Start mail input\r\n")
      } else if (upper === "QUIT") {
        sock.write("221 Bye\r\n")
        sock.end()
      } else {
        sock.write("250 OK\r\n")
      }
    }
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
  { method = "GET", body, token, cookie, headers = {} } = {}
) {
  const h = { ...headers }
  if (body !== undefined && !h["content-type"])
    h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  if (cookie) {
    h.cookie = cookie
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

before(async () => {
  await new Promise((r) => resendServer.listen(0, "127.0.0.1", r))
  await new Promise((r) => smtpServer.listen(0, "127.0.0.1", r))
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
      KEYHALL_RESEND_API: `http://127.0.0.1:${resendServer.address().port}`,
    },
  })
  proc.stdout.on("data", (d) => (log += d))
  proc.stderr.on("data", (d) => (log += d))
  await waitFor(() => log.includes("listening"), "settings test server")

  const code = await waitFor(
    () => log.match(/setup code:\s+(\S+)/i)?.[1],
    "setup code"
  )
  const password = ["admin", "pass", "123456"].join("-")
  const setup = await call("/api/setup", {
    method: "POST",
    body: {
      code,
      name: "Org Owner",
      email: "owner@example.com",
      password,
      organization: { name: "Acme Corp", slug: "acme-corp" },
    },
  })
  assert.equal(setup.status, 201)
  const signIn = await call("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin: base },
    body: { email: "owner@example.com", password },
  })
  assert.equal(signIn.status, 200)
  adminCookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
})

after(() => {
  proc?.kill()
  resendServer.close()
  smtpServer.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("settings, email OTP, and centralized member OAuth governance", () => {
  let memberCookie = ""
  let memberId = ""
  let memberOAuthToken = ""

  test("configures Resend email delivery, hides key, and sends test email", async () => {
    const beforeSetup = await call("/api/setup")
    assert.equal(beforeSetup.json.emailOtp, false)

    const apiKey = ["re", "mock", "token", "123"].join("_")
    const saved = await call("/api/admin/settings/email", {
      method: "PUT",
      cookie: adminCookie,
      body: {
        provider: "resend",
        from: "KeyHall <no-reply@acme.test>",
        apiKey,
      },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.provider, "resend")
    assert.equal(saved.json.hasSecret, true)
    assert.equal("apiKey" in saved.json, false)

    const afterSetup = await call("/api/setup")
    assert.equal(afterSetup.json.emailOtp, true)

    const tested = await call("/api/admin/settings/email/test", {
      method: "POST",
      cookie: adminCookie,
      body: {},
    })
    assert.equal(tested.status, 200)
    assert.equal(resendInbox.length, 1)
    assert.equal(resendInbox[0].auth, `Bearer ${apiKey}`)
    assert.deepEqual(resendInbox[0].payload.to, ["owner@example.com"])
  })

  test("invites member with email, blocks unknown OTP, and auto-activates invited member on OTP verify", async () => {
    const invited = await call("/api/admin/members", {
      method: "POST",
      cookie: adminCookie,
      body: { orgId: "org-default", email: "claudio@example.com" },
    })
    assert.equal(invited.status, 201)
    assert.equal(invited.json.emailSent, true)
    memberId = invited.json.id
    assert.equal(resendInbox.length, 2)
    assert.ok(resendInbox[1].payload.text.includes(`${base}/mcp`))

    // Unknown email: returns 200 (anti-enumeration) but sends NO email.
    const unknown = await call("/api/auth/email-otp/request", {
      method: "POST",
      headers: { origin: base },
      body: { email: "stranger@example.com" },
    })
    assert.equal(unknown.status, 200)
    assert.equal(resendInbox.length, 2)

    // Pre-invited member requests OTP without ever accepting invite link.
    const reqOtp = await call("/api/auth/email-otp/request", {
      method: "POST",
      headers: { origin: base },
      body: { email: "claudio@example.com" },
    })
    assert.equal(reqOtp.status, 200)
    assert.equal(resendInbox.length, 3)
    const otpCode = resendInbox[2].payload.text.match(/\b(\d{6})\b/)?.[1]
    assert.ok(otpCode, "expected 6-digit OTP in email")

    // Wrong code fails.
    const bad = await call("/api/auth/email-otp/verify", {
      method: "POST",
      headers: { origin: base },
      body: { email: "claudio@example.com", code: "000000" },
    })
    assert.equal(bad.status, 400)

    // Correct code signs in and auto-activates pending membership.
    const good = await call("/api/auth/email-otp/verify", {
      method: "POST",
      headers: { origin: base },
      body: { email: "claudio@example.com", code: otpCode },
    })
    assert.equal(good.status, 200)
    memberCookie = good.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ")
    assert.ok(memberCookie)

    const reach = await call("/api/me/reach", { cookie: memberCookie })
    assert.equal(reach.status, 200)
    assert.equal(reach.json.length, 1)
    assert.equal(reach.json[0].memberId, memberId)
  })

  test("member policy disables manual tokens while OAuth works and admin can revoke member tokens", async () => {
    const policy = await call("/api/admin/settings/member-policy", {
      method: "PUT",
      cookie: adminCookie,
      body: { allowManualTokens: false },
    })
    assert.equal(policy.status, 200)
    assert.equal(policy.json.allowManualTokens, false)

    const mePolicy = await call("/api/me/settings", { cookie: memberCookie })
    assert.equal(mePolicy.status, 200)
    assert.equal(mePolicy.json.allowManualTokens, false)

    const blockedManual = await call("/api/me/tokens", {
      method: "POST",
      cookie: memberCookie,
      body: {
        name: "Blocked Manual",
        target: { kind: "member", id: memberId },
      },
    })
    assert.equal(blockedManual.status, 403)

    // OAuth flow for member still works cleanly.
    const reg = await call("/oauth/register", {
      method: "POST",
      body: {
        client_name: "Claudio Cursor",
        redirect_uris: ["http://127.0.0.1:9998/cb"],
      },
    })
    assert.equal(reg.status, 201)
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const approve = await call("/api/mcp-oauth/approve", {
      method: "POST",
      cookie: memberCookie,
      body: {
        request: {
          response_type: "code",
          client_id: reg.json.client_id,
          redirect_uri: "http://127.0.0.1:9998/cb",
          code_challenge: challenge,
          code_challenge_method: "S256",
        },
        target: { kind: "member", id: memberId },
        mode: "code",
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
        redirect_uri: "http://127.0.0.1:9998/cb",
        code_verifier: verifier,
      },
    })
    assert.equal(tok.status, 200)
    memberOAuthToken = tok.json.access_token

    // Admin sees member's OAuth token in centralized view.
    const listed = await call("/api/admin/members/tokens?orgId=org-default", {
      cookie: adminCookie,
    })
    assert.equal(listed.status, 200)
    assert.equal(listed.json.length, 1)
    assert.equal(listed.json[0].ownerEmail, "claudio@example.com")
    assert.equal(listed.json[0].oauth, true)

    // Admin revokes it -> /mcp immediately returns 401.
    const revoked = await call(
      `/api/admin/members/tokens/${listed.json[0].id}`,
      { method: "DELETE", cookie: adminCookie }
    )
    assert.equal(revoked.status, 204)

    const deniedMcp = await call("/mcp", {
      method: "POST",
      token: memberOAuthToken,
      headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    })
    assert.equal(deniedMcp.status, 401)
  })

  test("delivers email over SMTP provider", async () => {
    const saved = await call("/api/admin/settings/email", {
      method: "PUT",
      cookie: adminCookie,
      body: {
        provider: "smtp",
        from: "KeyHall <no-reply@acme.test>",
        host: "127.0.0.1",
        port: smtpServer.address().port,
        secure: false,
      },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.provider, "smtp")

    const tested = await call("/api/admin/settings/email/test", {
      method: "POST",
      cookie: adminCookie,
      body: { to: "claudio@example.com" },
    })
    assert.equal(tested.status, 200)
    assert.equal(smtpInbox.length, 1)
    assert.equal(smtpInbox[0].to, "<claudio@example.com>")
    assert.ok(smtpInbox[0].data.includes("KeyHall test email"))
  })
})
