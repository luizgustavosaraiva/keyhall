import { createHmac, timingSafeEqual } from "node:crypto"
import { key } from "./crypto.js"

type Decision = "approve" | "deny"

// Binary UUID, decision, expiry (seconds), and 128 bits of HMAC fit Telegram's 64-byte limit.
const DATA_BYTES = 21
const SIGNATURE_BYTES = 16

function signature(channelId: string, data: Buffer) {
  return createHmac("sha256", key())
    .update(`keyhall:approval-action:${channelId}:`)
    .update(data)
    .digest()
    .subarray(0, SIGNATURE_BYTES)
}

export function signAction(
  channelId: string,
  id: string,
  decision: Decision,
  expiresAt: Date
) {
  const data = Buffer.alloc(DATA_BYTES)
  Buffer.from(id.replaceAll("-", ""), "hex").copy(data)
  data[16] = decision === "approve" ? 1 : 0
  data.writeUInt32BE(Math.ceil(expiresAt.getTime() / 1000), 17)
  return Buffer.concat([data, signature(channelId, data)]).toString("base64url")
}

export function verifyAction(channelId: string, action: string) {
  if (!/^[A-Za-z0-9_-]{50}$/.test(action)) return undefined
  const bytes = Buffer.from(action, "base64url")
  if (bytes.toString("base64url") !== action) return undefined
  const data = bytes.subarray(0, DATA_BYTES)
  if (!timingSafeEqual(signature(channelId, data), bytes.subarray(DATA_BYTES)))
    return undefined
  if (Date.now() >= data.readUInt32BE(17) * 1000 || data[16] > 1)
    return undefined
  const uuid = data.subarray(0, 16).toString("hex")
  const id = [
    uuid.slice(0, 8),
    uuid.slice(8, 12),
    uuid.slice(12, 16),
    uuid.slice(16, 20),
    uuid.slice(20),
  ].join("-")
  const decision: Decision = data[16] === 1 ? "approve" : "deny"
  return { id, decision }
}

export function sameSecret(expected: string, actual: string) {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}
