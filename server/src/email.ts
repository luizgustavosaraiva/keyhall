import { connect as netConnect, type Socket } from "node:net"
import { type TLSSocket, connect as tlsConnect } from "node:tls"
import { readEmailConfig } from "./settings.js"

// Outgoing e-mail for member invitations and one-time sign-in codes. Supports Resend (HTTP API)
// and standard SMTP (plain, STARTTLS, or implicit TLS) with zero external dependencies.

export type MailMessage = {
  to: string
  subject: string
  text: string
  html?: string
}

export function emailConfigured(): boolean {
  const cfg = readEmailConfig()
  if (!cfg.from) return false
  if (cfg.provider === "resend") return !!cfg.apiKey
  if (cfg.provider === "smtp") return !!cfg.host && cfg.port > 0
  return false
}

// Strips CR/LF to prevent SMTP header injection.
const sanitizeHeader = (value: string) => value.replace(/[\r\n]+/g, " ").trim()

function extractAddress(raw: string): string {
  const match = /<([^>]+)>/.exec(raw)
  return sanitizeHeader(match ? match[1] : raw)
}

async function sendViaResend(
  from: string,
  apiKey: string,
  msg: MailMessage
): Promise<void> {
  const base = (
    process.env.KEYHALL_RESEND_API ?? "https://api.resend.com"
  ).replace(/\/+$/, "")
  const res = await fetch(`${base}/emails`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [msg.to],
      subject: msg.subject,
      text: msg.text,
      ...(msg.html ? { html: msg.html } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 200)}`)
  }
}

class SmtpClient {
  private sock: Socket | TLSSocket
  private buffer = ""
  private waiters: Array<{
    resolve: (line: { code: number; lines: string[] }) => void
    reject: (err: Error) => void
  }> = []
  private lines: string[] = []

  constructor(sock: Socket | TLSSocket) {
    this.sock = sock
    this.attach(sock)
  }

  private attach(sock: Socket | TLSSocket) {
    sock.setEncoding("utf8")
    sock.setTimeout(15_000)
    sock.on("data", (chunk: string) => {
      this.buffer += chunk
      while (true) {
        const idx = this.buffer.indexOf("\r\n")
        if (idx < 0) break
        const line = this.buffer.slice(0, idx)
        this.buffer = this.buffer.slice(idx + 2)
        this.lines.push(line)
        // Multi-line SMTP responses use "-" after the 3-digit code; final line uses space.
        if (/^\d{3}(?: |$)/.test(line)) {
          const code = Number(line.slice(0, 3))
          const out = { code, lines: this.lines }
          this.lines = []
          this.waiters.shift()?.resolve(out)
        }
      }
    })
    const fail = (err: Error) => {
      while (this.waiters.length) this.waiters.shift()?.reject(err)
    }
    sock.on("error", fail)
    sock.on("timeout", () => {
      sock.destroy()
      fail(new Error("SMTP connection timed out"))
    })
    sock.on("close", () => fail(new Error("SMTP connection closed")))
  }

  readResponse(): Promise<{ code: number; lines: string[] }> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  async cmd(line: string, expected: number[]) {
    this.sock.write(`${line}\r\n`)
    const res = await this.readResponse()
    if (!expected.includes(res.code)) {
      throw new Error(`SMTP ${res.code}: ${res.lines.join(" | ")}`)
    }
    return res
  }

  async upgradeTls(host: string) {
    this.sock.removeAllListeners("data")
    this.sock.removeAllListeners("error")
    this.sock.removeAllListeners("timeout")
    this.sock.removeAllListeners("close")
    const upgraded = await new Promise<TLSSocket>((resolve, reject) => {
      const tls = tlsConnect({ socket: this.sock, servername: host }, () =>
        resolve(tls)
      )
      tls.once("error", reject)
    })
    this.sock = upgraded
    this.buffer = ""
    this.lines = []
    this.attach(upgraded)
  }

  close() {
    this.sock.end()
  }
}

async function sendViaSmtp(
  cfg: {
    from: string
    host: string
    port: number
    secure: boolean
    user?: string
    pass?: string
  },
  msg: MailMessage
): Promise<void> {
  const sock = await new Promise<Socket | TLSSocket>((resolve, reject) => {
    const s = cfg.secure
      ? tlsConnect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : netConnect({ host: cfg.host, port: cfg.port })
    s.once(cfg.secure ? "secureConnect" : "connect", () => resolve(s))
    s.once("error", reject)
  })
  const smtp = new SmtpClient(sock)
  try {
    const greeting = await smtp.readResponse()
    if (greeting.code !== 220)
      throw new Error(`SMTP greeting ${greeting.code}: ${greeting.lines[0]}`)
    let ehlo = await smtp.cmd("EHLO keyhall.local", [250])
    const hasStartTls = ehlo.lines.some((l) =>
      l.toUpperCase().includes("STARTTLS")
    )
    if (!cfg.secure && hasStartTls) {
      await smtp.cmd("STARTTLS", [220])
      await smtp.upgradeTls(cfg.host)
      ehlo = await smtp.cmd("EHLO keyhall.local", [250])
    }
    if (cfg.user && cfg.pass !== undefined) {
      const authLine = ehlo.lines
        .find((l) => l.toUpperCase().includes("AUTH"))
        ?.toUpperCase()
      if (authLine?.includes("LOGIN") && !authLine.includes("PLAIN")) {
        await smtp.cmd("AUTH LOGIN", [334])
        await smtp.cmd(Buffer.from(cfg.user).toString("base64"), [334])
        await smtp.cmd(Buffer.from(cfg.pass).toString("base64"), [235])
      } else {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`).toString(
          "base64"
        )
        await smtp.cmd(`AUTH PLAIN ${token}`, [235])
      }
    }
    const fromAddr = extractAddress(cfg.from)
    const toAddr = extractAddress(msg.to)
    await smtp.cmd(`MAIL FROM:<${fromAddr}>`, [250])
    await smtp.cmd(`RCPT TO:<${toAddr}>`, [250, 251])
    await smtp.cmd("DATA", [354])
    const body = msg.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..")
    const payload = [
      `From: ${sanitizeHeader(cfg.from)}`,
      `To: ${sanitizeHeader(msg.to)}`,
      `Subject: ${sanitizeHeader(msg.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="utf-8"',
      "",
      body,
      ".",
    ].join("\r\n")
    await smtp.cmd(payload, [250])
    await smtp.cmd("QUIT", [221]).catch(() => {})
  } finally {
    smtp.close()
  }
}

export async function sendEmail(msg: MailMessage): Promise<void> {
  const cfg = readEmailConfig()
  if (cfg.provider === "none" || !cfg.from) {
    throw new Error("email delivery is not configured")
  }
  if (cfg.provider === "resend") {
    if (!cfg.apiKey) throw new Error("Resend API key is not configured")
    await sendViaResend(cfg.from, cfg.apiKey, msg)
    return
  }
  if (!cfg.host) throw new Error("SMTP host is not configured")
  await sendViaSmtp(cfg, msg)
}

export async function sendOtpEmail(to: string, code: string) {
  await sendEmail({
    to,
    subject: `Your KeyHall sign-in code: ${code}`,
    text: [
      `Your one-time KeyHall sign-in code is: ${code}`,
      "",
      "It expires in 10 minutes. If you did not request this code, you can safely ignore this email.",
    ].join("\n"),
  })
}

export async function sendInviteEmail(
  to: string,
  orgName: string,
  inviteLink: string,
  mcpUrl: string
) {
  await sendEmail({
    to,
    subject: `You've been invited to ${orgName} on KeyHall`,
    text: [
      `You have been invited to join ${orgName} on KeyHall.`,
      "",
      `Accept your invitation: ${inviteLink}`,
      "",
      `Or connect directly from your MCP client (Claude, Cursor, VS Code) using:`,
      mcpUrl,
      "",
      "When prompted, sign in with this email address.",
    ].join("\n"),
  })
}
