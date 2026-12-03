import { eq } from "drizzle-orm"
import { decrypt, encrypt } from "./crypto.js"
import { db } from "./db/index.js"
import { setting } from "./db/schema.js"

// Instance settings kept in the database, so the panel can change them. Each one starts from an
// environment variable (or a built-in default) until someone saves it.

export function readSetting<T>(key: string): T | undefined {
  const row = db
    .select({ value: setting.value })
    .from(setting)
    .where(eq(setting.key, key))
    .get()
  return row?.value as T | undefined
}

export function writeSetting(key: string, value: unknown) {
  db.insert(setting)
    .values({ key, value })
    .onConflictDoUpdate({ target: setting.key, set: { value } })
    .run()
}

export type EmailProvider = "none" | "resend" | "smtp"

export type StoredEmailSetting = {
  provider: EmailProvider
  from: string
  // Encrypted JSON: { apiKey } for resend, { host, port, secure, user, pass } for smtp.
  configEnc?: string
}

export type DecryptedEmailConfig =
  | { provider: "none"; from: string }
  | { provider: "resend"; from: string; apiKey: string }
  | {
      provider: "smtp"
      from: string
      host: string
      port: number
      secure: boolean
      user?: string
      pass?: string
    }

export type PublicEmailSetting = {
  provider: EmailProvider
  from: string
  host: string
  port: number
  secure: boolean
  user: string
  hasSecret: boolean
}

export function readEmailConfig(): DecryptedEmailConfig {
  const saved = readSetting<StoredEmailSetting>("email")
  if (!saved || saved.provider === "none")
    return { provider: "none", from: saved?.from ?? "" }
  const cfg = saved.configEnc
    ? decrypt<Record<string, unknown>>(saved.configEnc)
    : undefined
  if (saved.provider === "resend") {
    const apiKey = typeof cfg?.apiKey === "string" ? cfg.apiKey : ""
    return { provider: "resend", from: saved.from ?? "", apiKey }
  }
  return {
    provider: "smtp",
    from: saved.from ?? "",
    host: typeof cfg?.host === "string" ? cfg.host : "",
    port: typeof cfg?.port === "number" ? cfg.port : 587,
    secure: Boolean(cfg?.secure),
    user: typeof cfg?.user === "string" ? cfg.user : undefined,
    pass: typeof cfg?.pass === "string" ? cfg.pass : undefined,
  }
}

export function publicEmailSetting(): PublicEmailSetting {
  const cfg = readEmailConfig()
  if (cfg.provider === "resend") {
    return {
      provider: "resend",
      from: cfg.from,
      host: "",
      port: 587,
      secure: false,
      user: "",
      hasSecret: !!cfg.apiKey,
    }
  }
  if (cfg.provider === "smtp") {
    return {
      provider: "smtp",
      from: cfg.from,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      user: cfg.user ?? "",
      hasSecret: !!cfg.pass,
    }
  }
  return {
    provider: "none",
    from: cfg.from,
    host: "",
    port: 587,
    secure: false,
    user: "",
    hasSecret: false,
  }
}

export function writeEmailConfig(input: {
  provider: EmailProvider
  from?: string
  apiKey?: string
  host?: string
  port?: number
  secure?: boolean
  user?: string
  pass?: string
}) {
  const current = readEmailConfig()
  const from = (input.from ?? current.from ?? "").trim()
  if (input.provider === "none") {
    writeSetting("email", {
      provider: "none",
      from,
    } satisfies StoredEmailSetting)
    return
  }
  if (input.provider === "resend") {
    const existingKey = current.provider === "resend" ? current.apiKey : ""
    const apiKey = input.apiKey?.trim() || existingKey
    writeSetting("email", {
      provider: "resend",
      from,
      configEnc: encrypt({ apiKey }),
    } satisfies StoredEmailSetting)
    return
  }
  const existingSmtp = current.provider === "smtp" ? current : undefined
  const host = (input.host ?? existingSmtp?.host ?? "").trim()
  const port = input.port ?? existingSmtp?.port ?? 587
  const secure = input.secure ?? existingSmtp?.secure ?? false
  const user = (input.user ?? existingSmtp?.user ?? "").trim()
  const pass = input.pass !== undefined ? input.pass : existingSmtp?.pass
  writeSetting("email", {
    provider: "smtp",
    from,
    configEnc: encrypt({
      host,
      port,
      secure,
      ...(user ? { user } : {}),
      ...(pass ? { pass } : {}),
    }),
  } satisfies StoredEmailSetting)
}

export type MemberPolicy = { allowManualTokens: boolean }

export function memberPolicy(): MemberPolicy {
  const saved = readSetting<Partial<MemberPolicy>>("member_policy")
  return {
    allowManualTokens: saved?.allowManualTokens ?? true,
  }
}

export function writeMemberPolicy(policy: MemberPolicy) {
  writeSetting("member_policy", {
    allowManualTokens: Boolean(policy.allowManualTokens),
  } satisfies MemberPolicy)
}

// How long a call that needs approval waits for a decision, and how long an approval holds.
export type ApprovalTiming = { waitSeconds: number; validMinutes: number }

export const APPROVAL_LIMITS = {
  // Under the usual 60 s client timeout and Code Mode's 60 s run limit.
  waitSeconds: { min: 0, max: 55 },
  validMinutes: { min: 1, max: 24 * 60 },
}

const envNumber = (name: string, fallback: number) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && process.env[name]?.trim() ? n : fallback
}

const clamp = (n: number, { min, max }: { min: number; max: number }) =>
  Math.min(max, Math.max(min, Math.round(n)))

export function approvalTiming(): ApprovalTiming {
  const saved = readSetting<Partial<ApprovalTiming>>("approvals") ?? {}
  return {
    waitSeconds: clamp(
      saved.waitSeconds ?? envNumber("KEYHALL_APPROVAL_WAIT_SECONDS", 45),
      APPROVAL_LIMITS.waitSeconds
    ),
    validMinutes: clamp(
      saved.validMinutes ?? envNumber("KEYHALL_APPROVAL_VALID_MINUTES", 15),
      APPROVAL_LIMITS.validMinutes
    ),
  }
}
