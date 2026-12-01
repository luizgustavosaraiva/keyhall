import { lookup as dnsLookup } from "node:dns/promises"
import { isIP } from "node:net"

export class SsrfError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SsrfError"
  }
}

export type LookupFn = (
  hostname: string
) => Promise<{ address: string; family: number }[]>

const defaultLookup: LookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true })

function allowlistedHosts(): Set<string> {
  const raw = process.env.KEYHALL_SSRF_ALLOW_HOSTS ?? ""
  return new Set(
    raw
      .split(",")
      .map((h) =>
        h
          .trim()
          .toLowerCase()
          .replace(/^\[|\]$/g, "")
      )
      .filter(Boolean)
  )
}

function normalizeHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".")
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    octets.push(n)
  }
  return octets
}

function isBlockedIpv4(ip: string): boolean {
  const o = parseIpv4(ip)
  if (!o) return true
  const [a, b] = o
  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true
  // 100.64.0.0/10 (CGNAT / Tailscale, RFC 6598)
  if (a === 100 && b >= 64 && b <= 127) return true
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && o[2] === 0) return true
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true
  return false
}

// Expands an IPv6 address (including IPv4-embedded forms like ::ffff:127.0.0.1) into 8 16-bit groups.
function expandIpv6(raw: string): number[] | null {
  let ip = raw.toLowerCase().split("%")[0]
  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":")
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(ip.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = ip.split("::")
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 1) return null
  const groups = [
    ...left,
    ...(halves.length === 2 ? Array(missing).fill("0") : []),
    ...right,
  ]
  if (groups.length !== 8) return null
  const nums: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    nums.push(Number.parseInt(g, 16))
  }
  return nums
}

function isBlockedIpv6(ip: string): boolean {
  const g = expandIpv6(ip)
  if (!g) return true
  // :: (unspecified) and ::1 (loopback)
  const allZeroPrefix =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  if (allZeroPrefix && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`
    return isBlockedIpv4(v4)
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`
    return isBlockedIpv4(v4)
  }
  // fc00::/7 (Unique Local Address, fc00:: - fdff::)
  if ((g[0] & 0xfe00) === 0xfc00) return true
  // fe80::/10 (Link-Local, fe80:: - febf::)
  if ((g[0] & 0xffc0) === 0xfe80) return true
  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true
  return false
}

export function isBlockedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, "")
  const version = isIP(cleaned.split("%")[0])
  if (version === 4) return isBlockedIpv4(cleaned)
  if (version === 6) return isBlockedIpv6(cleaned)
  return true
}

/**
 * Validates a custom URL (MCP endpoint, API base URL, or OpenAPI spec URL) against SSRF:
 * - Requires https: (http: only when KEYHALL_ALLOW_INSECURE_CUSTOM_URLS=true).
 * - Resolves DNS and blocks loopback, RFC 1918, link-local/metadata, ULA, and CGNAT/Tailscale IPs.
 * - Honors KEYHALL_SSRF_ALLOW_HOSTS (comma-separated hostnames).
 */
export async function assertSafeCustomUrl(
  rawUrl: string,
  { lookup = defaultLookup }: { lookup?: LookupFn } = {}
): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SsrfError("Invalid URL")
  }

  const allowInsecure =
    process.env.KEYHALL_ALLOW_INSECURE_CUSTOM_URLS === "true"
  if (url.protocol === "http:") {
    if (!allowInsecure) {
      throw new SsrfError(
        "Custom URLs must use https: (set KEYHALL_ALLOW_INSECURE_CUSTOM_URLS=true to allow http:)"
      )
    }
  } else if (url.protocol !== "https:") {
    throw new SsrfError(`Unsupported URL scheme: ${url.protocol}`)
  }

  if (url.username || url.password) {
    throw new SsrfError("Custom URLs must not contain embedded credentials")
  }

  const host = normalizeHost(url.hostname)
  if (!host) throw new SsrfError("URL host is required")

  if (allowlistedHosts().has(host)) return url

  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new SsrfError(`SSRF blocked: host '${host}' is not allowed`)
  }

  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      throw new SsrfError(`SSRF blocked: IP address '${host}' is not allowed`)
    }
    return url
  }

  let resolved: { address: string; family: number }[]
  try {
    resolved = await lookup(host)
  } catch {
    throw new SsrfError(`SSRF blocked: failed to resolve host '${host}'`)
  }
  if (!resolved.length) {
    throw new SsrfError(`SSRF blocked: host '${host}' resolved to no addresses`)
  }
  for (const entry of resolved) {
    if (isBlockedIp(entry.address)) {
      throw new SsrfError(
        `SSRF blocked: host '${host}' resolves to a private or reserved address (${entry.address})`
      )
    }
  }
  return url
}
