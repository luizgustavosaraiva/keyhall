/**
 * Validates a post-login `next` redirect target against open redirects.
 * Accepts ONLY internal relative paths starting with `/` and NOT `//`,
 * with no scheme, host, backslashes, or control characters.
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null
  if (trimmed.includes("\\") || /[\r\n\t\0]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed, "https://keyhall.local")
    if (parsed.origin !== "https://keyhall.local") return null
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return null
  }
}
