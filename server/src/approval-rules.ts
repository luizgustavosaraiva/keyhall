import { RE2JS } from "re2js"
import * as z from "zod"

const path = z
  .string()
  .max(256)
  .regex(/^[^.]+(?:\.[^.]+)*$/)
const value = z.union([z.string(), z.number(), z.boolean()])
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

const approvalCondition = z.discriminatedUnion("op", [
  z.object({ path, op: z.literal("exists") }),
  z.object({ path, op: z.literal("eq"), value }),
  z.object({ path, op: z.literal("neq"), value }),
  z.object({ path, op: z.literal("contains"), value }),
  z.object({ path, op: z.literal("regex"), value: pattern }),
  z.object({ path, op: z.literal("gt"), value: z.number() }),
  z.object({ path, op: z.literal("lt"), value: z.number() }),
])

export const approvalRule = z.object({
  tool: z.string().min(1),
  when: z.array(approvalCondition).max(32).optional(),
})
export type ApprovalRule = z.infer<typeof approvalRule>

type RuleSource = {
  approvalRules: ApprovalRule[] | null
  approvalTools: string[] | null
}

export function rulesFor(connection: RuleSource): ApprovalRule[] {
  return (
    connection.approvalRules ??
    (connection.approvalTools ?? []).map((tool) => ({ tool }))
  )
}

function atPath(args: unknown, path: string): unknown {
  let current = args
  for (const part of path.split(".")) {
    if (
      !current ||
      typeof current !== "object" ||
      !Object.hasOwn(current, part)
    )
      return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function matches(args: unknown, condition: z.infer<typeof approvalCondition>) {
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

export function needsApproval(
  connection: RuleSource,
  tool: string,
  args: unknown
) {
  return rulesFor(connection).some(
    (rule) =>
      rule.tool === tool &&
      (rule.when?.every((condition) => matches(args, condition)) ?? true)
  )
}
