import {
  BracesIcon,
  GaugeIcon,
  KeyRoundIcon,
  ListIcon,
  MoreHorizontalIcon,
  PlusIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react"
import { type FormEvent, useState } from "react"
import { toast } from "sonner"
import { Choice } from "@/components/choice"
import { useConfirm } from "@/components/confirm"
import { CodeBlock, CopyButton } from "@/components/copy-button"
import { EmptyState, PageHeader } from "@/components/page-header"
import { Segmented } from "@/components/segmented"
import { StatusPill } from "@/components/status-pill"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { api, meApi, type Scope, type Token, type View } from "@/lib/api"
import { useI18n } from "@/lib/i18n"

type Level = Token["target"]["kind"]
type Mode = Token["mode"]
type Audience = NonNullable<Token["audience"]>
type AdminPolicy = "direct" | "provisioner"
type TokenKind = "data" | "admin"
type Expiry = "never" | "30" | "90" | "365"
type Snippet = "claude" | "json" | "curl" | "secrets"

function snippet(
  kind: Snippet,
  endpoint: string,
  key: string,
  serverName = "keyhall"
) {
  if (kind === "secrets") {
    const base = endpoint.replace(/\/mcp$/, "/api/secrets")
    return `# list the secrets this token reaches\ncurl ${base} -H "Authorization: Bearer ${key}"\n\n# read one\ncurl ${base}/NAME -H "Authorization: Bearer ${key}"`
  }
  if (kind === "claude")
    return `claude mcp add --transport http --scope user ${serverName} ${endpoint} \\\n  --header "Authorization: Bearer ${key}"`
  if (kind === "json")
    return JSON.stringify(
      {
        mcpServers: {
          [serverName]: {
            type: "http",
            url: endpoint,
            headers: { Authorization: `Bearer ${key}` },
          },
        },
      },
      null,
      2
    )
  return `curl -X POST ${endpoint} \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "content-type: application/json" \\\n  -H "accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`
}

// A member's own tokens: everything granted to them, or one of the scopes granted to them.
export type MemberTokens = {
  id: string
  scopes: Pick<Scope, "id" | "name">[]
  allowManualTokens?: boolean
}

export function Tokens({
  view,
  member,
  tokens,
  scopes,
  reload,
}: {
  view?: View
  member?: MemberTokens
  // Already filtered for the current view.
  tokens: Token[]
  scopes: Scope[]
  reload: () => void
}) {
  const { t, date } = useI18n()
  const confirm = useConfirm()
  const org = view?.org
  const client = member ? meApi : api
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<{ key: string; admin?: boolean }>()
  const [tokenKind, setTokenKind] = useState<TokenKind>("data")
  const [adminPolicy, setAdminPolicy] = useState<AdminPolicy>("provisioner")
  const [level, setLevel] = useState<Level>("scope")
  const [expiry, setExpiry] = useState<Expiry>("never")
  const [mode, setMode] = useState<Mode>("code")
  const [audience, setAudience] = useState<Audience>("mcp")
  const [shown, setShown] = useState<Snippet>("claude")
  const [pending, setPending] = useState(false)
  const [editingSettings, setEditingSettings] = useState<Token>()
  const [editAdminPolicy, setEditAdminPolicy] =
    useState<AdminPolicy>("provisioner")
  const [editAudience, setEditAudience] = useState<Audience>("mcp")
  const orgScopes = scopes.filter((s) => s.orgId === org?.id)
  const viewScopes: Pick<Scope, "id" | "name">[] =
    member?.scopes ??
    (view?.project
      ? orgScopes.filter((s) => s.projectId === view.project?.id)
      : orgScopes)

  // Describes the token's target: organization, project or scope (with its project).
  function describe(target: Token["target"]) {
    if (target.kind === "member") return t("tokens.targetMember")
    if (target.kind === "org")
      return target.id === org?.id
        ? t("tokens.targetOrg", { name: org.name })
        : t("tokens.targetOtherOrg")
    if (target.kind === "project") {
      const p = org?.projects.find((x) => x.id === target.id)
      return p ? t("tokens.targetProject", { name: p.name }) : "?"
    }
    const s = (member?.scopes ?? scopes).find((x) => x.id === target.id)
    if (!s) return t("tokens.targetRemoved")
    return t("tokens.targetScope", { name: s.name })
  }

  function openCreate() {
    setTokenKind("data")
    setAdminPolicy("provisioner")
    setLevel(
      member
        ? "member"
        : viewScopes.length
          ? "scope"
          : view?.project
            ? "project"
            : "org"
    )
    setExpiry("never")
    setMode("code")
    setAudience("mcp")
    setShown("claude")
    setCreated(undefined)
    setCreating(true)
  }

  function changeTokenKind(next: TokenKind) {
    setTokenKind(next)
    if (next === "admin" && level !== "project" && level !== "org") {
      setLevel(view?.project || org?.projects.length ? "project" : "org")
    }
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const isAdminToken = !member && tokenKind === "admin"
    const id =
      level === "member"
        ? member?.id
        : level === "org"
          ? org?.id
          : String(form.get(level === "project" ? "project" : "scope"))
    setPending(true)
    try {
      const { key } = await client<{ key: string }>("/tokens", {
        body: {
          name: form.get("name"),
          target: { kind: level, id },
          expiresInDays: expiry === "never" ? undefined : Number(expiry),
          mode: isAdminToken ? "tools" : mode,
          ...(isAdminToken ? { adminPolicy } : { audience }),
          rateLimitPerMin: member ? undefined : formRateLimit(form),
        },
      })
      setCreated({ key, admin: isAdminToken })
      setShown(!isAdminToken && audience === "rest" ? "secrets" : "claude")
      reload()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setPending(false)
    }
  }

  async function revoke(token: Token) {
    const ok = await confirm({
      title: t("tokens.revokeTitle", { name: token.name ?? "" }),
      description: t("tokens.revokeDescription"),
      confirm: t("tokens.revoke"),
      destructive: true,
    })
    if (!ok) return
    await client(`/tokens/${token.id}`, { method: "DELETE" })
    reload()
  }

  async function switchMode(token: Token) {
    try {
      await client(`/tokens/${token.id}`, {
        method: "PATCH",
        body: { mode: token.mode === "code" ? "tools" : "code" },
      })
      toast.success(t("tokens.modeChanged"))
      reload()
    } catch (err) {
      toast.error((err as Error).message)
    }
  }

  async function saveSettings(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!editingSettings) return
    const form = new FormData(e.currentTarget)
    const rateLimitPerMin = formRateLimit(form)
    setPending(true)
    try {
      await api(`/tokens/${editingSettings.id}`, {
        method: "PATCH",
        body: editingSettings.adminPolicy
          ? {
              rateLimitPerMin,
              adminPolicy: editAdminPolicy,
            }
          : {
              rateLimitPerMin,
              audience: editAudience,
              approvalElicitation: form.has("approvalElicitation"),
            },
      })
      setEditingSettings(undefined)
      reload()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setPending(false)
    }
  }

  const endpoint = `${window.location.origin}/mcp`
  const adminEndpoint = `${window.location.origin}/mcp/admin`
  const expired = (tk: Token) =>
    !!tk.expiresAt && new Date(tk.expiresAt) < new Date()

  const canCreate = member?.allowManualTokens !== false

  return (
    <>
      <PageHeader
        title={t("tokens.title")}
        description={t("tokens.description")}
        action={
          canCreate ? (
            <Button onClick={openCreate}>
              <PlusIcon />
              {t("tokens.new")}
            </Button>
          ) : undefined
        }
      />

      <div className="surface flex flex-col gap-3 p-5 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-sm font-medium">{t("tokens.endpoint")}</span>
          <span className="text-muted-foreground text-xs">
            {t("tokens.endpointHint")}
          </span>
        </div>
        <div className="bg-muted/60 ring-border flex min-w-0 items-center gap-1 rounded-xl py-1 pr-1 pl-3 ring-1 ring-inset">
          <code className="truncate font-mono text-xs">{endpoint}</code>
          <CopyButton value={endpoint} />
        </div>
      </div>

      {tokens.length === 0 ? (
        <EmptyState
          icon={<KeyRoundIcon />}
          title={t("tokens.emptyTitle")}
          description={
            canCreate ? t("tokens.emptyDescription") : t("tokens.oauthOnlyHint")
          }
          action={
            canCreate ? (
              <Button variant="outline" onClick={openCreate}>
                <PlusIcon />
                {t("tokens.new")}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul className="surface divide-y overflow-hidden">
          {tokens.map((tk) => (
            <li
              key={tk.id}
              className="flex flex-wrap items-center gap-3 px-5 py-4 sm:flex-nowrap"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span className="bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-lg">
                  <KeyRoundIcon className="size-5" />
                </span>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium">{tk.name}</span>
                  <span className="text-muted-foreground truncate font-mono text-xs">
                    {tk.start}…
                  </span>
                </div>
              </div>
              {/* On a phone the details drop to their own line, under the name. */}
              <div className="order-last flex basis-full flex-wrap items-center gap-x-6 gap-y-2 text-xs max-sm:pl-13 sm:order-none sm:basis-auto sm:justify-end">
                <StatusPill tone="neutral" dot={false}>
                  {describe(tk.target)}
                </StatusPill>
                {tk.adminPolicy && (
                  <StatusPill tone="warning" dot={false}>
                    <ShieldCheckIcon className="size-3" />
                    {tk.adminPolicy === "direct"
                      ? t("tokens.adminBadgeDirect")
                      : t("tokens.adminBadgeProvisioner")}
                  </StatusPill>
                )}
                {!tk.adminPolicy && tk.mode === "code" && (
                  <StatusPill tone="neutral" dot={false}>
                    <BracesIcon className="size-3" />
                    {t("tokens.modeCode")}
                  </StatusPill>
                )}
                {!tk.adminPolicy && tk.audience && (
                  <StatusPill
                    tone={tk.audience === "mcp" ? "neutral" : "warning"}
                    dot={false}
                  >
                    {tk.audience === "mcp"
                      ? t("tokens.audienceMcp")
                      : tk.audience === "rest"
                        ? t("tokens.audienceRest")
                        : t("tokens.audienceBoth")}
                  </StatusPill>
                )}
                {tk.rateLimitPerMin != null && (
                  <StatusPill tone="neutral" dot={false}>
                    <GaugeIcon className="size-3" />
                    {t("tokens.rateLimitValue", { count: tk.rateLimitPerMin })}
                  </StatusPill>
                )}
                <span className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground">
                    {t("tokens.lastUsed")}
                  </span>
                  <span>{date(tk.lastRequest)}</span>
                </span>
                <span className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground">
                    {t("tokens.expires")}
                  </span>
                  <span className={expired(tk) ? "text-destructive" : ""}>
                    {tk.expiresAt ? date(tk.expiresAt) : t("tokens.never")}
                  </span>
                </span>
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full"
                      aria-label={t("common.more")}
                    />
                  }
                >
                  <MoreHorizontalIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-60">
                  {!tk.adminPolicy && (
                    <DropdownMenuItem onClick={() => switchMode(tk)}>
                      {tk.mode === "code" ? <ListIcon /> : <BracesIcon />}
                      {tk.mode === "code"
                        ? t("tokens.toTools")
                        : t("tokens.toCode")}
                    </DropdownMenuItem>
                  )}
                  {!member && (
                    <DropdownMenuItem
                      onClick={() => {
                        setEditAdminPolicy(tk.adminPolicy ?? "provisioner")
                        setEditAudience(tk.audience ?? "mcp")
                        setEditingSettings(tk)
                      }}
                    >
                      <GaugeIcon />
                      {t("tokens.editSettings")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => revoke(tk)}
                  >
                    <Trash2Icon />
                    {t("tokens.revoke")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={creating}
        onOpenChange={(o) => {
          if (!o) {
            setCreating(false)
            setCreated(undefined)
          }
        }}
      >
        <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {created ? t("tokens.created") : t("tokens.new")}
            </DialogTitle>
            <DialogDescription>
              {created ? t("tokens.copyNow") : t("tokens.newDescription")}
            </DialogDescription>
          </DialogHeader>
          {created ? (
            <div className="flex flex-col gap-5">
              <div className="bg-primary/10 ring-primary/30 flex items-center gap-2 rounded-xl p-3 ring-1 ring-inset">
                <code className="min-w-0 flex-1 font-mono text-xs break-all">
                  {created.key}
                </code>
                <CopyButton value={created.key} />
              </div>
              <div className="flex flex-col gap-3">
                <span className="text-sm font-medium">{t("tokens.useIt")}</span>
                {created.admin && (
                  <span className="text-muted-foreground text-xs">
                    {t("tokens.adminEndpointHint")}
                  </span>
                )}
                <Segmented
                  value={shown}
                  onChange={setShown}
                  options={
                    created.admin
                      ? [
                          { value: "claude", label: "Claude Code" },
                          { value: "json", label: "mcpServers JSON" },
                          { value: "curl", label: "curl" },
                        ]
                      : [
                          { value: "claude", label: "Claude Code" },
                          { value: "json", label: "mcpServers JSON" },
                          { value: "curl", label: "curl" },
                          { value: "secrets", label: "Secrets" },
                        ]
                  }
                />
                <CodeBlock
                  value={snippet(
                    shown,
                    created.admin ? adminEndpoint : endpoint,
                    created.key,
                    created.admin ? "keyhall-admin" : "keyhall"
                  )}
                />
              </div>
              <DialogFooter>
                <Button
                  onClick={() => {
                    setCreating(false)
                    setCreated(undefined)
                  }}
                >
                  {t("common.done")}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <form onSubmit={create} className="flex flex-col gap-5">
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="t-name">{t("common.name")}</FieldLabel>
                  <Input
                    id="t-name"
                    name="name"
                    placeholder="Claude Code (laptop)"
                    required
                  />
                </Field>
                {!member && (
                  <Field>
                    <FieldLabel>{t("tokens.kind")}</FieldLabel>
                    <Segmented
                      aria-label={t("tokens.kind")}
                      value={tokenKind}
                      onChange={changeTokenKind}
                      options={[
                        { value: "data", label: t("tokens.kindData") },
                        { value: "admin", label: t("tokens.kindAdmin") },
                      ]}
                    />
                    <FieldDescription>
                      {tokenKind === "admin"
                        ? t("tokens.kindAdminHint")
                        : t("tokens.kindDataHint")}
                    </FieldDescription>
                  </Field>
                )}
                {!member && tokenKind === "admin" && (
                  <p className="bg-warning/12 dark:text-warning flex gap-2 rounded-xl px-3 py-2 text-xs text-amber-800">
                    <ShieldAlertIcon className="size-4 shrink-0" />
                    {t("tokens.adminWarning")}
                  </p>
                )}
                <Field>
                  <FieldLabel>{t("tokens.access")}</FieldLabel>
                  <Segmented
                    aria-label={t("tokens.access")}
                    value={level}
                    onChange={setLevel}
                    options={
                      member
                        ? [
                            { value: "member", label: t("tokens.levelMember") },
                            { value: "scope", label: t("tokens.levelScope") },
                          ]
                        : tokenKind === "admin"
                          ? [
                              {
                                value: "project",
                                label: t("tokens.levelProject"),
                              },
                              { value: "org", label: t("tokens.levelOrg") },
                            ]
                          : [
                              { value: "scope", label: t("tokens.levelScope") },
                              {
                                value: "project",
                                label: t("tokens.levelProject"),
                              },
                              { value: "org", label: t("tokens.levelOrg") },
                            ]
                    }
                  />
                  <FieldDescription>
                    {
                      {
                        member: t("tokens.levelMemberHint"),
                        scope: t("tokens.levelScopeHint"),
                        project: t("tokens.levelProjectHint"),
                        org: t("tokens.levelOrgHint", {
                          name: org?.name ?? "",
                        }),
                      }[level]
                    }
                  </FieldDescription>
                </Field>
                {tokenKind !== "admin" &&
                  (level === "project" || level === "org") && (
                    <p className="bg-warning/12 dark:text-warning flex gap-2 rounded-xl px-3 py-2 text-xs text-amber-800">
                      <ShieldAlertIcon className="size-4 shrink-0" />
                      {t("tokens.broadWarning")}
                    </p>
                  )}
                {level === "project" && org && (
                  <Field>
                    <FieldLabel htmlFor="t-project">
                      {t("project.label")}
                    </FieldLabel>
                    <Choice
                      id="t-project"
                      name="project"
                      defaultValue={view?.project?.id ?? org.projects[0]?.id}
                      options={org.projects.map((p) => ({
                        value: p.id,
                        label: p.name,
                      }))}
                    />
                  </Field>
                )}
                {level === "scope" && (
                  <Field>
                    <FieldLabel htmlFor="t-scope">
                      {t("tokens.scope")}
                    </FieldLabel>
                    <Choice
                      id="t-scope"
                      name="scope"
                      required
                      defaultValue={viewScopes[0]?.id}
                      options={viewScopes.map((s) => ({
                        value: s.id,
                        label: s.name,
                      }))}
                    />
                    {viewScopes.length === 0 && (
                      <FieldDescription>
                        {t("tokens.createScopeFirst")}
                      </FieldDescription>
                    )}
                  </Field>
                )}
                {!member && tokenKind === "admin" ? (
                  <Field>
                    <FieldLabel>{t("tokens.adminPolicy")}</FieldLabel>
                    <Segmented
                      aria-label={t("tokens.adminPolicy")}
                      value={adminPolicy}
                      onChange={setAdminPolicy}
                      options={[
                        {
                          value: "provisioner",
                          label: t("tokens.adminPolicyProvisioner"),
                        },
                        {
                          value: "direct",
                          label: t("tokens.adminPolicyDirect"),
                        },
                      ]}
                    />
                    <FieldDescription>
                      {adminPolicy === "direct"
                        ? t("tokens.adminPolicyDirectHint")
                        : t("tokens.adminPolicyProvisionerHint")}
                    </FieldDescription>
                  </Field>
                ) : (
                  <>
                    <Field>
                      <FieldLabel>{t("tokens.audience")}</FieldLabel>
                      <Segmented
                        aria-label={t("tokens.audience")}
                        value={audience}
                        onChange={setAudience}
                        options={[
                          { value: "mcp", label: t("tokens.audienceMcp") },
                          { value: "rest", label: t("tokens.audienceRest") },
                          { value: "both", label: t("tokens.audienceBoth") },
                        ]}
                      />
                      <FieldDescription>
                        {
                          {
                            mcp: t("tokens.audienceMcpHint"),
                            rest: t("tokens.audienceRestHint"),
                            both: t("tokens.audienceBothHint"),
                          }[audience]
                        }
                      </FieldDescription>
                    </Field>
                    {audience !== "mcp" && (
                      <p className="bg-warning/12 dark:text-warning flex gap-2 rounded-xl px-3 py-2 text-xs text-amber-800">
                        <ShieldAlertIcon className="size-4 shrink-0" />
                        {t("tokens.audienceRestWarning")}
                      </p>
                    )}
                    {audience !== "rest" && (
                      <Field>
                        <FieldLabel>{t("tokens.mode")}</FieldLabel>
                        <Segmented
                          aria-label={t("tokens.mode")}
                          value={mode}
                          onChange={setMode}
                          options={[
                            { value: "code", label: t("tokens.modeCode") },
                            { value: "tools", label: t("tokens.modeTools") },
                          ]}
                        />
                        <FieldDescription>
                          {mode === "code"
                            ? t("tokens.modeCodeHint")
                            : t("tokens.modeToolsHint")}
                        </FieldDescription>
                      </Field>
                    )}
                  </>
                )}
                {!member && <RateLimitField id="t-create-limit" />}
                <Field>
                  <FieldLabel>{t("tokens.expiry")}</FieldLabel>
                  <Segmented
                    aria-label={t("tokens.expiry")}
                    value={expiry}
                    onChange={setExpiry}
                    options={[
                      { value: "never", label: t("tokens.never") },
                      { value: "30", label: t("tokens.days", { n: 30 }) },
                      { value: "90", label: t("tokens.days", { n: 90 }) },
                      { value: "365", label: t("tokens.year") },
                    ]}
                  />
                </Field>
              </FieldGroup>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCreating(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  disabled={
                    pending || (level === "scope" && viewScopes.length === 0)
                  }
                >
                  {t("tokens.create")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      {editingSettings && (
        <Dialog
          open
          onOpenChange={(open) => !open && setEditingSettings(undefined)}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("tokens.editSettings")}</DialogTitle>
              <DialogDescription>
                {editingSettings.name ?? editingSettings.start}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={saveSettings} className="space-y-4">
              <RateLimitField
                id="t-edit-limit"
                value={editingSettings.rateLimitPerMin}
              />
              {editingSettings.adminPolicy ? (
                <Field>
                  <FieldLabel>{t("tokens.adminPolicy")}</FieldLabel>
                  <Segmented
                    aria-label={t("tokens.adminPolicy")}
                    value={editAdminPolicy}
                    onChange={setEditAdminPolicy}
                    options={[
                      {
                        value: "provisioner",
                        label: t("tokens.adminPolicyProvisioner"),
                      },
                      {
                        value: "direct",
                        label: t("tokens.adminPolicyDirect"),
                      },
                    ]}
                  />
                  <FieldDescription>
                    {editAdminPolicy === "direct"
                      ? t("tokens.adminPolicyDirectHint")
                      : t("tokens.adminPolicyProvisionerHint")}
                  </FieldDescription>
                </Field>
              ) : (
                <>
                  <Field>
                    <FieldLabel>{t("tokens.audience")}</FieldLabel>
                    <Segmented
                      aria-label={t("tokens.audience")}
                      value={editAudience}
                      onChange={setEditAudience}
                      options={[
                        { value: "mcp", label: t("tokens.audienceMcp") },
                        { value: "rest", label: t("tokens.audienceRest") },
                        { value: "both", label: t("tokens.audienceBoth") },
                      ]}
                    />
                    <FieldDescription>
                      {
                        {
                          mcp: t("tokens.audienceMcpHint"),
                          rest: t("tokens.audienceRestHint"),
                          both: t("tokens.audienceBothHint"),
                        }[editAudience]
                      }
                    </FieldDescription>
                  </Field>
                  <Field orientation="horizontal">
                    <Checkbox
                      id="t-approval-elicitation"
                      name="approvalElicitation"
                      defaultChecked={editingSettings.approvalElicitation}
                    />
                    <div className="flex flex-col gap-0.5">
                      <FieldLabel htmlFor="t-approval-elicitation">
                        {t("tokens.approvalElicitation")}
                      </FieldLabel>
                      <FieldDescription>
                        {t("tokens.approvalElicitationHelp")}
                      </FieldDescription>
                    </div>
                  </Field>
                </>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditingSettings(undefined)}
                >
                  {t("common.cancel")}
                </Button>
                <Button type="submit" disabled={pending}>
                  {t("common.save")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

function formRateLimit(form: FormData) {
  const value = form.get("rateLimitPerMin")
  return value ? Number(value) : null
}

function RateLimitField({ id, value }: { id: string; value?: number | null }) {
  const { t } = useI18n()
  return (
    <Field>
      <FieldLabel htmlFor={id}>{t("tokens.rateLimit")}</FieldLabel>
      <Input
        id={id}
        name="rateLimitPerMin"
        type="number"
        min={1}
        max={Number.MAX_SAFE_INTEGER}
        step={1}
        defaultValue={value ?? undefined}
        aria-describedby={`${id}-hint`}
      />
      <FieldDescription id={`${id}-hint`}>
        {t("tokens.rateLimitHint")}
      </FieldDescription>
    </Field>
  )
}
