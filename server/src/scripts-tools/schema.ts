import { Ajv, type ValidateFunction } from "ajv"
import { Ajv2020 } from "ajv/dist/2020.js"
import * as z from "zod"

const draft07 = new Ajv({ strict: false, addUsedSchema: false })
const draft2020 = new Ajv2020({ strict: false, addUsedSchema: false })
const validators = new Map<string, ValidateFunction>()
const inputSchema = z
  .looseObject({ type: z.literal("object") })
  .superRefine((schema, ctx) => {
    try {
      validator(schema)
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message })
    }
  })

export function validator(schema: z.input<typeof inputSchema>) {
  const canonical = JSON.stringify(schema)
  if (Buffer.byteLength(canonical) > 32_768)
    throw new Error("Input schema exceeds 32 KiB")
  if (schema.$async) throw new Error("Async schemas are unsupported")
  const cached = validators.get(canonical)
  if (cached) return cached
  const ajv =
    typeof schema.$schema === "string" && schema.$schema.includes("2020-12")
      ? draft2020
      : draft07
  const validate = ajv.compile(schema)
  ajv.removeSchema(schema)
  if (validators.size >= 100) {
    const oldest = validators.keys().next().value
    if (oldest !== undefined) validators.delete(oldest)
  }
  validators.set(canonical, validate)
  return validate
}

const tool = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  description: z.string().trim().min(1).max(4000),
  inputSchema,
  code: z.string().min(1).max(65_536),
  readOnly: z.boolean().optional(),
})
export type ScriptTool = z.output<typeof tool>
export const scriptConfig = z.object({
  tools: z
    .array(tool)
    .min(1)
    .max(50)
    .refine(
      (tools) => new Set(tools.map((item) => item.name)).size === tools.length,
      "Tool names must be unique"
    ),
  allowedHosts: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(253)
        .transform((input, ctx) => {
          try {
            if (
              /[\s:/@?#%\\]/.test(input) &&
              !/^\[[a-fA-F0-9:]+\]$/.test(input)
            )
              throw new Error()
            const { hostname } = new URL(`https://${input}`)
            return hostname.toLowerCase().replace(/\.$/, "")
          } catch {
            ctx.addIssue({
              code: "custom",
              message: "Enter an exact hostname or IP address",
            })
            return z.NEVER
          }
        })
    )
    .max(50)
    .default([]),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096))
    .optional(),
})
