import { RE2JS } from "re2js"
import * as z from "zod"

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"])

export function isSafePath(p: string): boolean {
  if (!p || p.length > 256 || !/^[^.]+(?:\.[^.]+)*$/.test(p)) return false
  return p.split(".").every((part) => !FORBIDDEN_SEGMENTS.has(part))
}

const argPath = z
  .string()
  .max(256)
  .regex(/^[^.]+(?:\.[^.]+)*$/)
  .refine(
    (p) => p.split(".").every((part) => !FORBIDDEN_SEGMENTS.has(part)),
    "Forbidden path segment"
  )

const argValue = z.union([z.string(), z.number(), z.boolean()])

const pattern = z
  .string()
  .max(256)
  .refine((source) => {
    try {
      RE2JS.compile(source)
      return true
    } catch {
      return false
    }
  }, "Invalid RE2 pattern")

export const argCondition = z.discriminatedUnion("op", [
  z.object({ path: argPath, op: z.literal("exists") }),
  z.object({ path: argPath, op: z.literal("eq"), value: argValue }),
  z.object({ path: argPath, op: z.literal("neq"), value: argValue }),
  z.object({ path: argPath, op: z.literal("contains"), value: argValue }),
  z.object({ path: argPath, op: z.literal("regex"), value: pattern }),
  z.object({ path: argPath, op: z.literal("gt"), value: z.number() }),
  z.object({ path: argPath, op: z.literal("lt"), value: z.number() }),
])
export type ArgCondition = z.infer<typeof argCondition>

const lockMap = z
  .record(argPath, argValue)
  .refine((map) => Object.keys(map).length <= 32, "At most 32 locked paths")

export const toolArgPolicy = z.object({
  tool: z.string().min(1).max(256),
  lock: lockMap.optional(),
  allow: z.array(argCondition).max(32).optional(),
  deny: z.array(argCondition).max(32).optional(),
})
export type ToolArgPolicy = z.infer<typeof toolArgPolicy>

export type ArgPolicyResult =
  | {
      allowed: true
      args: Record<string, unknown>
      locked: Record<string, string | number | boolean>
    }
  | { allowed: false; reason: string }

function cloneValue(val: unknown): unknown {
  if (val === null || typeof val !== "object") return val
  if (Array.isArray(val)) return val.map(cloneValue)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_SEGMENTS.has(k)) continue
    out[k] = cloneValue(v)
  }
  return out
}

function atPath(args: unknown, path: string): unknown {
  let current = args
  for (const part of path.split(".")) {
    if (
      FORBIDDEN_SEGMENTS.has(part) ||
      !current ||
      typeof current !== "object" ||
      !Object.hasOwn(current, part)
    )
      return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

export function setAtPath(
  target: Record<string, unknown>,
  path: string,
  val: unknown
): boolean {
  const parts = path.split(".")
  if (parts.some((part) => !part || FORBIDDEN_SEGMENTS.has(part))) return false
  let current: Record<string, unknown> = target
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]
    const next = Object.hasOwn(current, part) ? current[part] : undefined
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      const fresh: Record<string, unknown> = {}
      current[part] = fresh
      current = fresh
    } else {
      current = next as Record<string, unknown>
    }
  }
  current[parts[parts.length - 1]] = val
  return true
}

function matchesCondition(args: unknown, condition: ArgCondition): boolean {
  const actual = atPath(args, condition.path)
  if (condition.op === "neq") return actual !== condition.value
  if (actual === undefined) return false
  switch (condition.op) {
    case "exists":
      return true
    case "eq":
      return actual === condition.value
    case "contains":
      return (
        (typeof actual === "string" &&
          typeof condition.value === "string" &&
          actual.includes(condition.value)) ||
        (Array.isArray(actual) && actual.includes(condition.value))
      )
    case "regex":
      return (
        typeof actual === "string" &&
        RE2JS.compile(condition.value).test(actual)
      )
    case "gt":
      return typeof actual === "number" && actual > condition.value
    case "lt":
      return typeof actual === "number" && actual < condition.value
  }
}

function formatCondition(c: ArgCondition): string {
  return "value" in c
    ? `${c.path} ${c.op} ${JSON.stringify(c.value)}`
    : `${c.path} ${c.op}`
}

export function applyArgPolicies(
  policies: ToolArgPolicy[] | null | undefined,
  toolName: string,
  args: Record<string, unknown>
): ArgPolicyResult {
  const nextArgs = cloneValue(args ?? {}) as Record<string, unknown>
  const locked: Record<string, string | number | boolean> = {}
  if (!policies?.length) return { allowed: true, args: nextArgs, locked }

  const matching = policies.filter((p) => p.tool === "*" || p.tool === toolName)
  if (!matching.length) return { allowed: true, args: nextArgs, locked }

  // Step 1: Apply all locked/injected paths unconditionally.
  for (const policy of matching) {
    if (!policy.lock) continue
    for (const [p, v] of Object.entries(policy.lock)) {
      if (!isSafePath(p)) {
        return { allowed: false, reason: `forbidden path in lock: ${p}` }
      }
      setAtPath(nextArgs, p, v)
      locked[p] = v
    }
  }

  // Step 2: Evaluate allow conditions (every condition must match).
  for (const policy of matching) {
    if (!policy.allow?.length) continue
    for (const cond of policy.allow) {
      if (!matchesCondition(nextArgs, cond)) {
        return {
          allowed: false,
          reason: `allow condition failed (${formatCondition(cond)})`,
        }
      }
    }
  }

  // Step 3: Evaluate deny conditions (if all conditions in a deny array match, deny).
  for (const policy of matching) {
    if (!policy.deny?.length) continue
    if (policy.deny.every((cond) => matchesCondition(nextArgs, cond))) {
      return {
        allowed: false,
        reason: `matched deny policy (${policy.deny.map(formatCondition).join(" && ")})`,
      }
    }
  }

  return { allowed: true, args: nextArgs, locked }
}
