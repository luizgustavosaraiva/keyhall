import { Hono } from "hono"
import type { Access } from "../access.js"
import {
  authHeaders,
  fetchSameOrigin,
  matchOperation,
  type Operation,
  operations,
  UpstreamRedirectError,
  upstreamUrl,
} from "../api/openapi.js"
import { needsApproval, rulesFor } from "../approval-rules.js"
import { requestApproval } from "../approvals.js"
import { applyArgPolicies, setAtPath } from "../arg-policies.js"
import { allowed } from "../mcp/gateway.js"
import { approvalTiming } from "../settings.js"

function extractPathParams(template: string, actualPath: string) {
  const names: string[] = []
  const pattern = template
    .split(/(\{[^}]+\})/)
    .map((part) => {
      if (part.startsWith("{") && part.endsWith("}")) {
        names.push(part.slice(1, -1))
        return "([^/]+)"
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    })
    .join("")
  const match = new RegExp(`^${pattern}/?$`).exec(actualPath)
  const out: Record<string, string> = {}
  if (match) {
    names.forEach((name, i) => {
      try {
        out[name] = decodeURIComponent(match[i + 1] ?? "")
      } catch {
        out[name] = match[i + 1] ?? ""
      }
    })
  }
  return out
}

function parseProxyBody(
  rawBody: ArrayBuffer | undefined,
  contentType: string | undefined
): unknown {
  if (!rawBody || rawBody.byteLength === 0) return undefined
  const text = new TextDecoder().decode(rawBody)
  if (contentType?.toLowerCase().includes("json")) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

function proxyApprovalArgs(
  op: Operation,
  method: string,
  path: string,
  searchParams: URLSearchParams,
  body: unknown
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    ...extractPathParams(op.path, path),
    ...Object.fromEntries(searchParams.entries()),
  }
  if (body !== undefined) {
    if (
      op.params.length === 0 &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body)
    ) {
      Object.assign(args, body as Record<string, unknown>)
    } else {
      args.body = body
    }
  }
  return { ...args, _proxy: { method, path } }
}

// Forwards HTTP calls to an API connection, injecting the key stored in keyhall.
// The token was verified in index.ts and decides which connections it reaches.
// /api/proxy/<project>/<connection>/<API path>
export const proxy = new Hono<{ Variables: { access: Access } }>().all(
  "/:project/:conn/*",
  async (c) => {
    const access = c.get("access")
    const { project: projectSlug, conn: connSlug } = c.req.param()
    const link = access.links.find(
      (l) =>
        l.project.slug === projectSlug &&
        l.conn.slug === connSlug &&
        l.conn.kind === "api"
    )
    if (!link)
      return c.json({ error: "API connection out of this token's reach" }, 404)

    const prefix = `/api/proxy/${projectSlug}/${connSlug}`
    const path = c.req.path.slice(prefix.length) || "/"
    const method = c.req.method
    const reqUrl = new URL(c.req.url)
    const rawBody = ["GET", "HEAD"].includes(method)
      ? undefined
      : await c.req.arrayBuffer()

    // With a spec, only its operations pass, and only those allowed for the token.
    const ops = operations(link.conn)
    const forwardSearchParams = new URLSearchParams(reqUrl.searchParams)
    let forwardBody: ArrayBuffer | string | undefined = rawBody
    let forceJsonContentType = false

    if (ops.length) {
      const op = matchOperation(ops, method, path)
      if (!op)
        return c.json(
          { error: `operation not in the spec: ${method} ${path}` },
          403
        )
      if (!allowed(link.allowedTools, op.name))
        return c.json({ error: `operation not allowed: ${op.name}` }, 403)
      const contentType = c.req.header("content-type")
      const parsedBody = parseProxyBody(rawBody, contentType)
      let approvalArgs = proxyApprovalArgs(
        op,
        method,
        path,
        reqUrl.searchParams,
        parsedBody
      )
      if (link.argPolicies?.length) {
        const policyResult = applyArgPolicies(
          link.argPolicies,
          op.name,
          approvalArgs
        )
        if (!policyResult.allowed) {
          return c.json(
            { error: `argument policy denied: ${policyResult.reason}` },
            403
          )
        }
        approvalArgs = policyResult.args
        const lockedEntries = Object.entries(policyResult.locked)
        if (lockedEntries.length > 0) {
          let bodyObj: Record<string, unknown> | undefined
          let bodyDirty = false
          const ensureBodyObj = (): Record<string, unknown> | null => {
            if (bodyObj) return bodyObj
            if (rawBody && rawBody.byteLength > 0) {
              if (
                !contentType?.toLowerCase().includes("json") ||
                !parsedBody ||
                typeof parsedBody !== "object" ||
                Array.isArray(parsedBody)
              ) {
                return null
              }
              bodyObj = structuredClone(parsedBody) as Record<string, unknown>
            } else {
              bodyObj = {}
            }
            return bodyObj
          }

          for (const [lockPath, lockVal] of lockedEntries) {
            const topKey = lockPath.split(".")[0]
            const param = op.params.find((p) => p.name === topKey)
            if (param?.in === "query") {
              forwardSearchParams.set(topKey, String(lockVal))
            } else if (topKey === "body" && lockPath.includes(".")) {
              const target = ensureBodyObj()
              if (!target)
                return c.json(
                  {
                    error:
                      "argument policy lock targets body, but request body is not JSON",
                  },
                  400
                )
              setAtPath(target, lockPath.slice("body.".length), lockVal)
              bodyDirty = true
            } else if (
              !param &&
              ["GET", "HEAD"].includes(method) &&
              !op.hasBody
            ) {
              forwardSearchParams.set(lockPath, String(lockVal))
            } else if (!param) {
              const target = ensureBodyObj()
              if (!target)
                return c.json(
                  {
                    error:
                      "argument policy lock targets body, but request body is not JSON",
                  },
                  400
                )
              setAtPath(target, lockPath, lockVal)
              bodyDirty = true
            }
          }

          if (bodyDirty && bodyObj) {
            forwardBody = JSON.stringify(bodyObj)
            forceJsonContentType = true
          }
        }
      }
      if (needsApproval(link.conn, op.name, approvalArgs)) {
        const outcome = await requestApproval(
          access,
          link,
          op.name,
          `${link.prefix}${op.name}`,
          approvalArgs,
          Date.now() + approvalTiming().waitSeconds * 1000
        )
        if (outcome.status === "denied")
          return c.json({ error: "approval denied", by: outcome.by }, 403)
        if (outcome.status === "pending")
          return c.json(
            { error: "approval required", approvalId: outcome.id },
            403
          )
      }
    } else if (link.allowedTools !== null) {
      return c.json(
        {
          error: "without a spec, the connection must be allowed in full",
        },
        403
      )
    } else if (link.argPolicies?.length) {
      return c.json(
        {
          error:
            "connection has argument policies and requires an OpenAPI spec for proxy calls",
        },
        403
      )
    } else if (rulesFor(link.conn).length > 0) {
      return c.json(
        {
          error:
            "connection has approval rules and requires an OpenAPI spec for proxy calls",
        },
        403
      )
    }

    const forwardSearch = forwardSearchParams.toString()
    let url: URL
    try {
      url = upstreamUrl(
        link.conn,
        path,
        forwardSearch ? `?${forwardSearch}` : ""
      )
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400)
    }
    const headers = authHeaders(link.conn)
    for (const name of ["content-type", "accept"]) {
      const value = c.req.header(name)
      if (value) headers.set(name, value)
    }
    if (forceJsonContentType) headers.set("content-type", "application/json")
    let res: Response
    try {
      res = await fetchSameOrigin(url, {
        method,
        headers,
        body: forwardBody,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      if (err instanceof UpstreamRedirectError)
        return c.json({ error: err.message }, 502)
      throw err
    }
    const out = new Headers()
    const type = res.headers.get("content-type")
    if (type) out.set("content-type", type)
    return new Response(res.body, { status: res.status, headers: out })
  }
)
