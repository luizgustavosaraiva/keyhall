import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
  SearchIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { Monogram } from "@/components/monogram"
import { StatusPill } from "@/components/status-pill"
import { ToolTree } from "@/components/tool-tree"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  ApiError,
  type ApprovalOperator,
  type ArgCondition,
  api,
  approvalOperators,
  type Connection,
  type Secret,
  type Skill,
  type Tool,
  type ToolArgPolicy,
} from "@/lib/api"
import { useI18n } from "@/lib/i18n"
import { cn } from "@/lib/utils"

type ToolLoadError = { message: string; code?: string }

function effectiveStatus(
  conn: Connection,
  error?: ToolLoadError
): Connection["status"] {
  if (error?.code === "reauth_required") return "error"
  if (error?.code === "not_connected") return "pending"
  return conn.status
}

// Connections, their tools, secrets and skills picked for a scope or granted to a member.
export type AccessValue = {
  connectionIds: string[]
  // Per connection: allowed tools; missing or null = all.
  allowedTools: Record<string, string[] | null>
  // Per connection: argument policies (lock/allow/deny).
  argPolicies?: Record<string, ToolArgPolicy[]>
  secretIds: string[]
  skillIds: string[]
}

type PolicyMode = "lock" | "allow" | "deny"

function parsePolicyValue(
  raw: string,
  op?: ApprovalOperator
): string | number | boolean | null {
  if (op === "gt" || op === "lt") {
    const n = Number(raw)
    return raw.trim() !== "" && Number.isFinite(n) ? n : null
  }
  if (op === "regex") return raw
  if (raw === "true") return true
  if (raw === "false") return false
  if (raw.trim() !== "" && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim())
    if (Number.isFinite(n)) return n
  }
  return raw
}

function summarizePolicy(policy: ToolArgPolicy): string {
  const parts: string[] = []
  if (policy.lock) {
    for (const [k, v] of Object.entries(policy.lock)) {
      parts.push(`lock ${k} = ${JSON.stringify(v)}`)
    }
  }
  if (policy.allow?.length) {
    parts.push(
      `allow ${policy.allow
        .map((c) =>
          c.op === "exists"
            ? `${c.path} exists`
            : `${c.path} ${c.op} ${JSON.stringify(c.value)}`
        )
        .join(" && ")}`
    )
  }
  if (policy.deny?.length) {
    parts.push(
      `deny ${policy.deny
        .map((c) =>
          c.op === "exists"
            ? `${c.path} exists`
            : `${c.path} ${c.op} ${JSON.stringify(c.value)}`
        )
        .join(" && ")}`
    )
  }
  return parts.join(" · ")
}

function ArgPoliciesSection({
  connectionId,
  tools,
  policies,
  onChange,
}: {
  connectionId: string
  tools?: Tool[]
  policies: ToolArgPolicy[]
  onChange: (next: ToolArgPolicy[]) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(policies.length > 0)
  const [tool, setTool] = useState("*")
  const [mode, setMode] = useState<PolicyMode>("lock")
  const [path, setPath] = useState("")
  const [op, setOp] = useState<ApprovalOperator>("eq")
  const [rawValue, setRawValue] = useState("")

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset draft when switching connection
  useEffect(() => {
    setOpen(policies.length > 0)
    setTool("*")
    setMode("lock")
    setPath("")
    setOp("eq")
    setRawValue("")
  }, [connectionId])

  const needsValue = mode === "lock" || op !== "exists"
  const canAdd =
    tool.trim().length > 0 &&
    path.trim().length > 0 &&
    (!needsValue || rawValue.length > 0)

  function addPolicy() {
    const cleanTool = tool.trim() || "*"
    const cleanPath = path.trim()
    if (!cleanPath) return
    let nextPolicy: ToolArgPolicy
    if (mode === "lock") {
      const parsed = parsePolicyValue(rawValue)
      if (parsed === null) return
      nextPolicy = { tool: cleanTool, lock: { [cleanPath]: parsed } }
    } else {
      let cond: ArgCondition
      if (op === "exists") {
        cond = { path: cleanPath, op: "exists" }
      } else {
        const parsed = parsePolicyValue(rawValue, op)
        if (parsed === null) return
        cond = { path: cleanPath, op, value: parsed }
      }
      nextPolicy =
        mode === "allow"
          ? { tool: cleanTool, allow: [cond] }
          : { tool: cleanTool, deny: [cond] }
    }
    onChange([...policies, nextPolicy])
    setPath("")
    setRawValue("")
  }

  const datalistId = `arg-policy-tools-${connectionId}`

  return (
    <div className="bg-muted/40 ring-border flex flex-col rounded-xl ring-1 ring-inset">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex items-center justify-between gap-2 px-4 py-2.5 text-left"
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          <ShieldIcon className="text-muted-foreground size-4 shrink-0" />
          {t("scopes.argPolicies")}
          {policies.length > 0 && (
            <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs font-normal">
              {t("scopes.argPoliciesCount", { n: policies.length })}
            </span>
          )}
        </span>
        {open ? (
          <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
        ) : (
          <ChevronRightIcon className="text-muted-foreground size-4 shrink-0" />
        )}
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          <p className="text-muted-foreground text-xs">
            {t("scopes.argPoliciesHint")}
          </p>

          {policies.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              {t("scopes.argPoliciesEmpty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {policies.map((p, idx) => (
                <li
                  key={`${p.tool}:${JSON.stringify(p)}`}
                  className="bg-card ring-border flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs ring-1 ring-inset"
                >
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 font-mono">
                    <span className="bg-muted rounded px-1.5 py-0.5 font-semibold">
                      {p.tool}
                    </span>
                    <span className="text-muted-foreground break-all">
                      {summarizePolicy(p)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("scopes.argPoliciesRemove")}
                    onClick={() =>
                      onChange(policies.filter((_, i) => i !== idx))
                    }
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              value={tool}
              list={tools?.length ? datalistId : undefined}
              onChange={(e) => setTool(e.target.value)}
              placeholder={t("scopes.argPoliciesToolPlaceholder")}
              className="h-8 font-mono text-xs"
            />
            {tools?.length ? (
              <datalist id={datalistId}>
                <option value="*" />
                {tools.map((item) => (
                  <option key={item.name} value={item.name} />
                ))}
              </datalist>
            ) : null}
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as PolicyMode)}
              className="border-input bg-background h-8 rounded-md border px-2 text-xs"
            >
              <option value="lock">{t("scopes.argPoliciesModeLock")}</option>
              <option value="allow">{t("scopes.argPoliciesModeAllow")}</option>
              <option value="deny">{t("scopes.argPoliciesModeDeny")}</option>
            </select>
            <Input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={t("scopes.argPoliciesPathPlaceholder")}
              className="h-8 font-mono text-xs"
            />
            <div className="flex items-center gap-1.5">
              {mode !== "lock" && (
                <select
                  value={op}
                  onChange={(e) => setOp(e.target.value as ApprovalOperator)}
                  className="border-input bg-background h-8 rounded-md border px-2 font-mono text-xs"
                >
                  {approvalOperators.map((operator) => (
                    <option key={operator} value={operator}>
                      {operator}
                    </option>
                  ))}
                </select>
              )}
              {needsValue && (
                <Input
                  value={rawValue}
                  onChange={(e) => setRawValue(e.target.value)}
                  placeholder={t("scopes.argPoliciesValuePlaceholder")}
                  className="h-8 flex-1 font-mono text-xs"
                />
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canAdd}
                onClick={addPolicy}
                className="h-8 shrink-0"
              >
                <PlusIcon className="size-3.5" />
                {t("scopes.argPoliciesAdd")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// Right pane of the editor: a connection's tools within the scope.
function ToolPanel({
  connection,
  tools,
  error,
  value,
  policies,
  onChange,
  onPoliciesChange,
}: {
  connection: Connection
  tools?: Tool[]
  error?: ToolLoadError
  value: string[] | null
  policies: ToolArgPolicy[]
  onChange: (tools: string[] | null) => void
  onPoliciesChange: (policies: ToolArgPolicy[]) => void
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState("")
  // biome-ignore lint/correctness/useExhaustiveDependencies: clears the search when the connection changes
  useEffect(() => setQuery(""), [connection.id])

  const status = effectiveStatus(connection, error)
  const isReauth = error?.code === "reauth_required"
  const isNotConnected = error?.code === "not_connected"

  return (
    <div className="flex flex-col gap-4 md:min-h-0 md:flex-1">
      <div className="flex items-center gap-3">
        <Monogram name={connection.name} className="size-9 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium">{connection.name}</span>
            {status !== "connected" && (
              <StatusPill
                tone={status === "error" ? "danger" : "warning"}
                title={
                  status === "error"
                    ? (error?.message ??
                      connection.lastError ??
                      t("status.error"))
                    : t("status.pending")
                }
                className="h-5 shrink-0 gap-1 px-2 text-[11px]"
              >
                {status === "error" ? t("status.error") : t("status.pending")}
              </StatusPill>
            )}
          </div>
          <span className="text-muted-foreground truncate font-mono text-xs">
            {connection.slug}__…
          </span>
        </div>
      </div>

      <div className="bg-muted/50 ring-border flex items-center justify-between gap-4 rounded-xl px-4 py-3 ring-1 ring-inset">
        <label
          htmlFor="scope-all-tools"
          className="flex cursor-pointer flex-col gap-0.5"
        >
          <span className="text-sm font-medium">{t("scopes.allTools")}</span>
          <span className="text-muted-foreground text-xs">
            {t("scopes.allToolsHint")}
          </span>
        </label>
        <Switch
          id="scope-all-tools"
          checked={value === null}
          disabled={!tools}
          onCheckedChange={(checked) =>
            // When restricting, everything starts checked; the admin unchecks what isn't wanted.
            onChange(checked ? null : (tools?.map((tool) => tool.name) ?? []))
          }
        />
      </div>

      <ArgPoliciesSection
        connectionId={connection.id}
        tools={tools}
        policies={policies}
        onChange={onPoliciesChange}
      />

      {error && (isReauth || isNotConnected) && (
        <div
          role="alert"
          className={cn(
            "flex flex-col gap-3 rounded-xl p-4 ring-1 ring-inset",
            isReauth
              ? "bg-destructive/10 ring-destructive/25"
              : "bg-warning/12 ring-warning/30"
          )}
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangleIcon
              className={cn(
                "mt-0.5 size-4 shrink-0",
                isReauth
                  ? "text-destructive"
                  : "dark:text-warning text-amber-700"
              )}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p
                className={cn(
                  "text-sm font-medium",
                  isReauth
                    ? "text-destructive"
                    : "dark:text-warning text-amber-800"
                )}
              >
                {isReauth
                  ? t("scopes.toolsReauthTitle")
                  : t("scopes.toolsNotConnectedTitle")}
              </p>
              <p className="text-muted-foreground text-xs">
                {isReauth
                  ? t("scopes.toolsReauthDescription")
                  : t("scopes.toolsNotConnectedDescription")}
              </p>
            </div>
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                window.location.hash = "#connections"
              }}
            >
              {t("scopes.toolsGoToConnections")}
              <ArrowRightIcon />
            </Button>
          </div>
        </div>
      )}
      {error && !isReauth && !isNotConnected && (
        <div
          role="alert"
          className="bg-destructive/10 ring-destructive/25 flex items-start gap-2.5 rounded-xl p-4 ring-1 ring-inset"
        >
          <AlertTriangleIcon className="text-destructive mt-0.5 size-4 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="text-destructive text-sm font-medium">
              {t("scopes.toolsUpstreamError")}
            </p>
            <p className="text-muted-foreground text-xs break-words">
              {error.message}
            </p>
          </div>
        </div>
      )}
      {!tools && !error && (
        <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
      )}

      {tools && value !== null && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-48 flex-1">
              <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("tools.search")}
                className="pl-9"
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChange(tools.map((tool) => tool.name))}
            >
              {t("scopes.selectAll")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChange([])}
            >
              {t("scopes.clear")}
            </Button>
          </div>
          <p className="text-muted-foreground -mt-2 text-xs">
            {value.length === 0
              ? t("scopes.noneSelected")
              : t("scopes.selectedOf", {
                  n: value.length,
                  total: tools.length,
                })}
          </p>
          <div className="-mx-2 px-2 md:min-h-0 md:flex-1 md:overflow-y-auto">
            <ToolTree
              tools={tools}
              selected={value}
              onChange={onChange}
              query={query}
            />
          </div>
        </>
      )}
    </div>
  )
}

// Two panes: connections and secrets on the left (plus `extra`), the open connection's tools
// on the right. `projectName` prefixes names with their project, for picks across projects.
export function AccessPicker({
  connections,
  secrets,
  skills = [],
  value,
  onChange,
  projectName,
  onStatusChange,
  extra,
}: {
  connections: Connection[]
  secrets: Secret[]
  skills?: Skill[]
  value: AccessValue
  onChange: (value: AccessValue) => void
  projectName?: (projectId: string) => string | undefined
  onStatusChange?: () => void
  extra?: ReactNode
}) {
  const { t } = useI18n()
  const [active, setActive] = useState(value.connectionIds[0])
  const [tools, setTools] = useState<Record<string, Tool[]>>({})
  const [toolErrors, setToolErrors] = useState<Record<string, ToolLoadError>>(
    {}
  )
  const activeConn = connections.find((c) => c.id === active)
  const label = (projectId: string, name: string) =>
    projectName ? `${projectName(projectId) ?? "?"} / ${name}` : name
  const toolSummary = (list: string[] | null | undefined) =>
    list == null
      ? t("scopes.chipAll")
      : t("scopes.chipCount", { n: list.length })

  // Loads the tools of the connection open in the pane (once per connection).
  useEffect(() => {
    if (!active || tools[active] || toolErrors[active]) return
    api<Tool[]>(`/connections/${active}/tools`)
      .then((list) => setTools((prev) => ({ ...prev, [active]: list })))
      .catch((err: unknown) => {
        const code = err instanceof ApiError ? err.code : undefined
        const message = err instanceof Error ? err.message : String(err)
        setToolErrors((prev) => ({ ...prev, [active]: { message, code } }))
        if (code === "reauth_required") onStatusChange?.()
      })
  }, [active, tools, toolErrors, onStatusChange])

  function togglePicked(id: string, checked: boolean) {
    onChange({
      ...value,
      connectionIds: checked
        ? [...value.connectionIds, id]
        : value.connectionIds.filter((x) => x !== id),
    })
    if (checked) setActive(id)
  }

  return (
    <div className="flex flex-col gap-4 md:grid md:min-h-0 md:flex-1 md:grid-cols-[minmax(240px,300px)_1fr]">
      {/* Connections */}
      <div className="bg-muted/40 ring-border flex max-h-48 flex-col gap-1 overflow-y-auto rounded-2xl p-2 ring-1 ring-inset md:max-h-none md:min-h-0">
        <span className="text-muted-foreground px-2 pt-1 pb-1.5 text-xs font-medium">
          {t("scopes.connections")}
        </span>
        {connections.length === 0 && (
          <p className="text-muted-foreground px-2 text-sm">
            {t("scopes.createConnectionFirst")}
          </p>
        )}
        {connections.map((c) => {
          const included = value.connectionIds.includes(c.id)
          const list = value.allowedTools[c.id]
          const toolError = toolErrors[c.id]
          const status = effectiveStatus(c, toolError)
          return (
            <div
              key={c.id}
              className={cn(
                "flex items-center gap-2.5 rounded-xl px-2 py-2 transition-colors",
                active === c.id
                  ? "bg-card ring-border shadow-[var(--shadow-surface)] ring-1"
                  : "hover:bg-card/60"
              )}
            >
              <Checkbox
                checked={included}
                onCheckedChange={(checked) => togglePicked(c.id, checked)}
                aria-label={c.name}
              />
              <button
                type="button"
                className="flex min-w-0 flex-1 flex-col text-left outline-none"
                onClick={() => setActive(c.id)}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm font-medium">
                    {label(c.projectId, c.name)}
                  </span>
                  {status !== "connected" && (
                    <StatusPill
                      tone={status === "error" ? "danger" : "warning"}
                      title={
                        status === "error"
                          ? (toolError?.message ??
                            c.lastError ??
                            t("status.error"))
                          : t("status.pending")
                      }
                      className="h-5 shrink-0 gap-1 px-1.5 text-[11px]"
                    >
                      {status === "error"
                        ? t("status.error")
                        : t("status.pending")}
                    </StatusPill>
                  )}
                </span>
                <span className="text-muted-foreground truncate text-xs">
                  {included ? toolSummary(list) : t("scopes.notIncluded")}
                </span>
              </button>
            </div>
          )
        })}
        {secrets.length > 0 && (
          <>
            <span className="text-muted-foreground mt-3 px-2 pt-1 pb-1.5 text-xs font-medium">
              {t("scopes.secrets")}
            </span>
            {secrets.map((x) => (
              <div
                key={x.id}
                className="hover:bg-card/60 flex items-center gap-2.5 rounded-xl px-2 py-2"
              >
                <Checkbox
                  id={`sec-${x.id}`}
                  checked={value.secretIds.includes(x.id)}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...value,
                      secretIds: checked
                        ? [...value.secretIds, x.id]
                        : value.secretIds.filter((id) => id !== x.id),
                    })
                  }
                />
                <label
                  htmlFor={`sec-${x.id}`}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col"
                >
                  <span className="truncate font-mono text-xs font-medium">
                    {label(x.projectId, x.name)}
                  </span>
                  <span className="text-muted-foreground truncate text-xs">
                    {x.agentAccess
                      ? t("scopes.secretAgents")
                      : t("scopes.secretRest")}
                  </span>
                </label>
              </div>
            ))}
          </>
        )}
        {skills.length > 0 && (
          <>
            <span className="text-muted-foreground mt-3 px-2 pt-1 pb-1.5 text-xs font-medium">
              {t("scopes.skills")}
            </span>
            {skills.map((sk) => (
              <div
                key={sk.id}
                className="hover:bg-card/60 flex items-center gap-2.5 rounded-xl px-2 py-2"
              >
                <Checkbox
                  id={`sk-${sk.id}`}
                  checked={value.skillIds.includes(sk.id)}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...value,
                      skillIds: checked
                        ? [...value.skillIds, sk.id]
                        : value.skillIds.filter((id) => id !== sk.id),
                    })
                  }
                />
                <label
                  htmlFor={`sk-${sk.id}`}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col"
                >
                  <span className="truncate font-mono text-xs font-medium">
                    {label(sk.projectId, sk.slug)}
                  </span>
                  <span className="text-muted-foreground truncate text-xs">
                    v{sk.activeVersion}
                  </span>
                </label>
              </div>
            ))}
          </>
        )}
        {extra}
      </div>

      {/* Tools */}
      <div className="ring-border flex min-h-64 flex-col rounded-2xl p-4 ring-1 ring-inset md:min-h-0">
        {!activeConn ? (
          <div className="text-muted-foreground m-auto flex max-w-xs flex-col items-center gap-2 text-center text-sm">
            <SlidersHorizontalIcon className="size-6" />
            {t("scopes.pickConnection")}
          </div>
        ) : !value.connectionIds.includes(activeConn.id) ? (
          <div className="m-auto flex max-w-xs flex-col items-center gap-3 text-center">
            <Monogram name={activeConn.name} />
            <p className="text-muted-foreground text-sm">
              {t("scopes.notIncludedHint", { name: activeConn.name })}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => togglePicked(activeConn.id, true)}
            >
              <PlusIcon />
              {t("scopes.include")}
            </Button>
          </div>
        ) : (
          <ToolPanel
            connection={activeConn}
            tools={tools[activeConn.id]}
            error={toolErrors[activeConn.id]}
            value={value.allowedTools[activeConn.id] ?? null}
            policies={value.argPolicies?.[activeConn.id] ?? []}
            onChange={(list) =>
              onChange({
                ...value,
                allowedTools: { ...value.allowedTools, [activeConn.id]: list },
              })
            }
            onPoliciesChange={(next) =>
              onChange({
                ...value,
                argPolicies: {
                  ...(value.argPolicies ?? {}),
                  [activeConn.id]: next,
                },
              })
            }
          />
        )}
      </div>
    </div>
  )
}
