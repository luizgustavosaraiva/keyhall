import {
  BellIcon,
  CheckIcon,
  SettingsIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react"
import { type FormEvent, useEffect, useState } from "react"
import { toast } from "sonner"
import { CodeBlock } from "@/components/copy-button"
import { NotificationChannels } from "@/components/notification-channels"
import { EmptyState, PageHeader } from "@/components/page-header"
import { StatusPill } from "@/components/status-pill"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { type Approval, api } from "@/lib/api"
import { useI18n } from "@/lib/i18n"

const MAX_ARGS = 4000

type Range = { min: number; max: number }
type Timing = {
  waitSeconds: number
  validMinutes: number
  limits: { waitSeconds: Range; validMinutes: Range }
}

const argsText = (args: unknown) => {
  const text = JSON.stringify(args ?? {}, null, 2)
  return text.length > MAX_ARGS ? `${text.slice(0, MAX_ARGS)}\n…` : text
}

type AdminActionKey =
  | "create_stdio"
  | "create_custom_url"
  | "update_scope"
  | "delete_connection"

const adminActionKeys: readonly AdminActionKey[] = [
  "create_stdio",
  "create_custom_url",
  "update_scope",
  "delete_connection",
]

function isAdminActionKey(tool: string): tool is AdminActionKey {
  return (adminActionKeys as readonly string[]).includes(tool)
}

function adminSummary(
  a: Approval,
  t: ReturnType<typeof useI18n>["t"]
): { label: string; value: string }[] {
  if (!a.args || typeof a.args !== "object") return []
  const data = a.args as Record<string, unknown>
  const items: { label: string; value: string }[] = []
  if (a.tool === "create_stdio" && typeof data.command === "string") {
    const cmdArgs = Array.isArray(data.args)
      ? data.args.map(String).join(" ")
      : ""
    items.push({
      label: t("approvals.adminSummaryCommand"),
      value: cmdArgs ? `${data.command} ${cmdArgs}` : data.command,
    })
  }
  if (a.tool === "create_custom_url" && typeof data.url === "string") {
    items.push({
      label: t("approvals.adminSummaryUrl"),
      value: data.url,
    })
  }
  if (a.tool === "update_scope") {
    const scopeName =
      typeof data.scopeName === "string"
        ? data.scopeName
        : typeof data.scopeId === "string"
          ? data.scopeId
          : ""
    if (scopeName) {
      items.push({
        label: t("approvals.adminSummaryScope"),
        value: scopeName,
      })
    }
    const diff = data.diff as
      | { added?: unknown[]; removed?: unknown[]; changed?: unknown[] }
      | undefined
    if (diff) {
      items.push({
        label: t("approvals.adminBadge"),
        value: t("approvals.adminSummaryDiff", {
          added: diff.added?.length ?? 0,
          removed: diff.removed?.length ?? 0,
          changed: diff.changed?.length ?? 0,
        }),
      })
    }
  }
  if (a.tool === "delete_connection") {
    const connLabel = [data.name, data.slug ? `(${String(data.slug)})` : ""]
      .filter(Boolean)
      .join(" ")
    if (connLabel) {
      items.push({
        label: t("approvals.adminSummaryConnection"),
        value: connLabel,
      })
    }
  }
  return items
}

// Calls waiting for a decision, and the latest decisions. The agent's call waits a little; after
// that, an approval holds for the same call for 15 minutes.
export function Approvals({
  approvals,
  reload,
}: {
  // The organization's, newest first.
  approvals: Approval[]
  reload: () => void
}) {
  const { t, date } = useI18n()
  const [busy, setBusy] = useState<string>()
  const [timing, setTiming] = useState<Timing>()
  const [editing, setEditing] = useState(false)
  const [notifying, setNotifying] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api<Timing>("/approvals/settings")
      .then(setTiming)
      .catch(() => {})
  }, [])

  async function saveTiming(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!timing) return
    const form = new FormData(e.currentTarget)
    setSaving(true)
    try {
      const saved = await api<Omit<Timing, "limits">>("/approvals/settings", {
        method: "PUT",
        body: {
          waitSeconds: Number(form.get("wait")),
          validMinutes: Number(form.get("valid")),
        },
      })
      setTiming({ ...timing, ...saved })
      setEditing(false)
      toast.success(t("approvals.settingsSaved"))
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const pending = approvals.filter((a) => a.status === "pending")
  const history = approvals.filter((a) => a.status !== "pending").slice(0, 30)

  async function decide(a: Approval, approve: boolean) {
    setBusy(a.id)
    try {
      await api(`/approvals/${a.id}/${approve ? "approve" : "deny"}`, {
        method: "POST",
      })
      toast.success(approve ? t("approvals.approved") : t("approvals.denied"))
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setBusy(undefined)
      reload()
    }
  }

  const tone = {
    approved: "success",
    used: "success",
    denied: "danger",
    expired: "neutral",
    pending: "warning",
  } as const

  return (
    <>
      <PageHeader
        title={t("approvals.title")}
        description={
          timing
            ? t("approvals.description", {
                wait: timing.waitSeconds,
                valid: timing.validMinutes,
              })
            : ""
        }
        action={
          <>
            <Button variant="outline" onClick={() => setNotifying(true)}>
              <BellIcon />
              {t("notify.button")}
            </Button>
            <Button
              variant="outline"
              disabled={!timing}
              onClick={() => setEditing(true)}
            >
              <SettingsIcon />
              {t("approvals.settings")}
            </Button>
          </>
        }
      />
      {pending.length === 0 ? (
        <EmptyState
          icon={<ShieldCheckIcon />}
          title={t("approvals.emptyTitle")}
          description={t("approvals.emptyDescription")}
        />
      ) : (
        <ul className="flex flex-col gap-4">
          {pending.map((a) => {
            const isAdmin = a.kind === "admin_action"
            const summary = isAdmin ? adminSummary(a, t) : []
            return (
              <li
                key={a.id}
                className="surface ring-warning/40 flex flex-col gap-4 p-5 ring-1"
              >
                <div className="flex flex-wrap items-start gap-3">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {isAdmin && (
                        <StatusPill tone="warning" dot={false}>
                          {t("approvals.adminBadge")}
                        </StatusPill>
                      )}
                      <span className="font-mono text-sm font-medium break-all">
                        {isAdmin && isAdminActionKey(a.tool)
                          ? t(`approvals.adminAction.${a.tool}`)
                          : a.exposedName}
                      </span>
                    </div>
                    <span className="text-muted-foreground text-xs">
                      {isAdmin || !a.connection
                        ? t("approvals.whoAdmin", {
                            token: a.tokenName,
                            person: a.requestedBy,
                            project: a.project.name,
                          })
                        : t("approvals.who", {
                            token: a.tokenName,
                            person: a.requestedBy,
                            connection: a.connection.name,
                            project: a.project.name,
                          })}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {t("approvals.when", {
                        at: date(a.createdAt),
                        until: date(a.expiresAt),
                      })}
                    </span>
                    {summary.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                        {summary.map((item) => (
                          <span
                            key={`${item.label}:${item.value}`}
                            className="break-all"
                          >
                            <span className="text-muted-foreground">
                              {item.label}:{" "}
                            </span>
                            <code className="font-mono">{item.value}</code>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2 max-sm:w-full max-sm:*:flex-1">
                    <Button
                      variant="outline"
                      disabled={busy === a.id}
                      onClick={() => decide(a, false)}
                    >
                      <XIcon />
                      {t("approvals.deny")}
                    </Button>
                    <Button
                      disabled={busy === a.id}
                      onClick={() => decide(a, true)}
                    >
                      <CheckIcon />
                      {t("approvals.approve")}
                    </Button>
                  </div>
                </div>
                <CodeBlock value={argsText(a.args)} />
              </li>
            )
          })}
        </ul>
      )}

      {history.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-muted-foreground text-sm font-medium">
            {t("approvals.history")}
          </h2>
          <ul className="surface divide-y overflow-hidden">
            {history.map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3"
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {a.kind === "admin_action" && (
                    <StatusPill tone="neutral" dot={false}>
                      {t("approvals.adminBadge")}
                    </StatusPill>
                  )}
                  <span className="truncate font-mono text-xs">
                    {a.kind === "admin_action" && isAdminActionKey(a.tool)
                      ? `${t(`approvals.adminAction.${a.tool}`)} · ${a.project.name}`
                      : a.exposedName}
                  </span>
                </span>
                <span className="text-muted-foreground text-xs">
                  {a.tokenName} · {date(a.decidedAt ?? a.createdAt)}
                  {a.decidedBy ? ` · ${a.decidedBy}` : ""}
                </span>
                <StatusPill tone={tone[a.status]}>
                  {t(`approvals.status.${a.status}`)}
                </StatusPill>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("approvals.settings")}</DialogTitle>
            <DialogDescription>
              {t("approvals.settingsDescription")}
            </DialogDescription>
          </DialogHeader>
          {timing && (
            <form onSubmit={saveTiming} className="flex flex-col gap-5">
              <Field>
                <FieldLabel htmlFor="ap-wait">{t("approvals.wait")}</FieldLabel>
                <Input
                  id="ap-wait"
                  name="wait"
                  type="number"
                  required
                  min={timing.limits.waitSeconds.min}
                  max={timing.limits.waitSeconds.max}
                  defaultValue={timing.waitSeconds}
                />
                <FieldDescription>
                  {t("approvals.waitHint", {
                    max: timing.limits.waitSeconds.max,
                  })}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="ap-valid">
                  {t("approvals.valid")}
                </FieldLabel>
                <Input
                  id="ap-valid"
                  name="valid"
                  type="number"
                  required
                  min={timing.limits.validMinutes.min}
                  max={timing.limits.validMinutes.max}
                  defaultValue={timing.validMinutes}
                />
                <FieldDescription>
                  {t("approvals.validHint", {
                    max: timing.limits.validMinutes.max,
                  })}
                </FieldDescription>
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditing(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button type="submit" disabled={saving}>
                  {t("common.save")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <NotificationChannels open={notifying} onOpenChange={setNotifying} />
    </>
  )
}
