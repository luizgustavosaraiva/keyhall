import { lookup } from "node:dns"
import { isIP, type LookupFunction } from "node:net"
import ipaddr from "ipaddr.js"
import { Agent, fetch, Headers } from "undici"
import * as z from "zod"
import { refsIn, resolveRefs } from "../secrets/store.js"

const allowLocal = process.env.KEYHALL_ALLOW_LOCAL_HTTP === "true"
const address = (hostname: string) => hostname.replace(/^\[|\]$/g, "")
const publicV6 = ipaddr.IPv6.parse("2000::")
function isPublic(ip: string) {
  if (ip.includes("%")) return false
  try {
    const parsed = ipaddr.parse(ip)
    if (parsed instanceof ipaddr.IPv6)
      return parsed.range() === "unicast" && parsed.match(publicV6, 3)
    return parsed.range() === "unicast"
  } catch {
    return false
  }
}

// Validate the OS resolver's addresses inside the socket lookup. The socket receives only
// these checked answers, so a separate lookup can't change the IP between check and connect.
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { all: true }, (error, records) => {
    if (error) return callback(error, "", 0)
    if (!allowLocal && records.some(({ address }) => !isPublic(address)))
      return callback(new Error("Private HTTP address is blocked"), "", 0)
    const matching = records.filter(
      ({ family }) => !options.family || family === options.family
    )
    if (options.all) return callback(null, matching)
    const first = matching[0]
    if (!first) return callback(new Error("No HTTP address found"), "", 0)
    callback(null, first.address, first.family)
  })
}
const dispatcher = new Agent({
  allowH2: false,
  connect: { lookup: checkedLookup },
})
const requestOptions = z
  .object({
    method: z
      .enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
      .default("GET"),
    headers: z.record(z.string(), z.string()).default({}),
    body: z.json().optional(),
  })
  .default({ method: "GET", headers: {} })
const maxBytes = 1_048_576
const redirectCodes = new Set([301, 302, 303, 307, 308])
const forbiddenHeader =
  /^(?:host|content-length|connection|transfer-encoding|upgrade|proxy-.*)$/i
const envPattern = /\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g
const placeholder = /\{\{\s*(?:env|secret):[^{}]+\}\}/g
const refKey = ({ project, name }: { project?: string; name: string }) =>
  `${project ?? ""}/${name}`

export function scriptHttp(
  allowedHosts: string[],
  source: string,
  env: Record<string, string>,
  projectId: string
) {
  const allowed = new Set(allowedHosts)
  const declaredRefs = new Set(
    [source, ...Object.values(env)].flatMap((text) => refsIn(text).map(refKey))
  )
  return async (input: string, init: unknown, signal: AbortSignal) => {
    const parsed = requestOptions.safeParse(init)
    if (!parsed.success) throw new Error("Invalid HTTP options")
    const { method, headers: inputHeaders, body } = parsed.data
    const sensitive = new Set<string>()
    const interpolate = (text: string, encode: (s: string) => string) =>
      text.replace(placeholder, (marker) => {
        const fromEnv = [...marker.matchAll(envPattern)][0]?.[1]
        const value =
          fromEnv === undefined
            ? marker
            : Object.hasOwn(env, fromEnv)
              ? env[fromEnv]
              : undefined
        if (value === undefined)
          throw new Error("Unknown script environment variable")
        if (refsIn(value).some((ref) => !declaredRefs.has(refKey(ref))))
          throw new Error("Undeclared secret reference")
        const resolved = resolveRefs(value, projectId, (secret) => {
          if (secret) sensitive.add(secret)
          return secret
        })
        // Short literals commonly occur inside unrelated response text.
        if (resolved.length >= 4) sensitive.add(resolved)
        return encode(resolved)
      })
    function check(url: URL) {
      const host = url.hostname.toLowerCase().replace(/\.$/, "")
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        !allowed.has(host)
      )
        throw new Error("HTTP host is not allowed")
      const ip = address(host)
      if (
        !allowLocal &&
        (host === "localhost" ||
          host.endsWith(".localhost") ||
          (isIP(ip) && !isPublic(ip)))
      )
        throw new Error("Private HTTP address is blocked")
    }
    if (
      input.length > 16_384 ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject URL control characters before parsing.
      /[\u0000-\u0020\\]/.test(input.replace(placeholder, "value"))
    )
      throw new Error("Invalid HTTP URL")
    const template = new URL(input.replace(placeholder, "keyhall-placeholder"))
    const authority = input.match(/^https?:\/\/([^/?#]+)/i)?.[1]
    if (!authority || authority.includes("{{"))
      throw new Error("Invalid HTTP authority")
    check(template)
    let url = new URL(interpolate(input, encodeURIComponent))
    const headers = new Headers()
    for (const [name, value] of Object.entries(inputHeaders)) {
      if (forbiddenHeader.test(name))
        throw new Error("HTTP header is not allowed")
      try {
        headers.append(
          name,
          interpolate(value, (text) => text)
        )
      } catch {
        throw new Error("Invalid HTTP header or secret reference")
      }
    }
    const serialized =
      typeof body === "string" || body === undefined
        ? body
        : JSON.stringify(body)
    if (serialized && Buffer.byteLength(serialized) > maxBytes)
      throw new Error("HTTP body exceeds 1 MiB")
    if (
      serialized !== undefined &&
      typeof body !== "string" &&
      !headers.has("content-type")
    )
      headers.set("content-type", "application/json")
    let requestMethod = method
    let requestBody = serialized
    for (let redirects = 0; ; redirects++) {
      check(url)
      const response = await fetch(url, {
        dispatcher,
        method: requestMethod,
        headers,
        body: requestBody,
        signal,
        redirect: "manual",
      }).catch((error: unknown) => {
        if (
          (error as Error).cause instanceof Error &&
          ((error as Error).cause as Error).message ===
            "Private HTTP address is blocked"
        )
          throw new Error("Private HTTP address is blocked")
        throw new Error("HTTP request failed")
      })
      const location = response.headers.get("location")
      if (location && redirectCodes.has(response.status)) {
        await response.body?.cancel()
        const next = new URL(location, url)
        check(next)
        // Forward credentials only to the same origin; do not allow protocol downgrade.
        if (next.origin !== url.origin)
          throw new Error("Cross-origin HTTP redirect is blocked")
        if (redirects >= 3) throw new Error("Too many HTTP redirects")
        if (
          (response.status === 303 && requestMethod !== "HEAD") ||
          ([301, 302].includes(response.status) && requestMethod === "POST")
        ) {
          requestMethod = "GET"
          requestBody = undefined
        }
        url = next
        continue
      }
      const chunks: Buffer[] = []
      let size = 0
      if (response.body) {
        const reader = response.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > maxBytes) {
              await reader.cancel()
              throw new Error("HTTP response exceeds 1 MiB")
            }
            chunks.push(Buffer.from(value))
          }
        } finally {
          reader.releaseLock()
        }
      }
      // Remove exact credential reflections, including URL and JSON escaping.
      const redactions = [...sensitive]
        .flatMap((value) => [
          value,
          encodeURIComponent(value),
          JSON.stringify(value).slice(1, -1),
        ])
        .sort((a, b) => b.length - a.length)
      const redact = (value: string) =>
        redactions.reduce(
          (text, secret) => text.replaceAll(secret, "[REDACTED]"),
          value
        )
      return {
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].map(([key, value]) => [key, redact(value)])
        ),
        body: redact(Buffer.concat(chunks).toString("utf8")),
      }
    }
  }
}
