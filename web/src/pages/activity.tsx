import { ActivityIcon, RefreshCwIcon } from "lucide-react"
import { type FormEvent, useEffect, useState } from "react"
import { Choice } from "@/components/choice"
import { EmptyState, PageHeader } from "@/components/page-header"
import { StatusPill } from "@/components/status-pill"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  type AuditEntry,
  api,
  type Connection,
  type Token,
  type View,
} from "@/lib/api"
import { useI18n } from "@/lib/i18n"

const tones = {
  ok: "success",
  error: "danger",
  denied: "danger",
  rate_limited: "warning",
} as const
type Result = { items: AuditEntry[]; nextCursor: string | null }
const all = "all"

export function Activity({
  view,
  tokens,
  connections,
}: {
  view: View
  tokens: Token[]
  connections: Connection[]
}) {
  const { t, date } = useI18n()
  const [q, setQuery] = useState("")
  const [status, setStatus] = useState(all)
  const [tokenId, setToken] = useState(all)
  const [connectionId, setConnection] = useState(all)
  const [cursors, setCursors] = useState<string[]>([])
  const [result, setResult] = useState<Result>()
  const [error, setError] = useState<string>()
  const [refresh, setRefresh] = useState(0)
  const orgId = view.org.id
  const projectId = view.project?.id
  const cursor = cursors.at(-1)

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh repeats the current query even when filters are unchanged.
  useEffect(() => {
    let current = true
    const params = new URLSearchParams({ orgId })
    if (projectId) params.set("projectId", projectId)
    if (q) params.set("q", q)
    if (status !== all) params.set("status", status)
    if (tokenId !== all) params.set("tokenId", tokenId)
    if (connectionId !== all) params.set("connectionId", connectionId)
    if (cursor) params.set("cursor", cursor)
    api<Result>(`/audit?${params}`)
      .then((data) => {
        if (current) setResult(data)
      })
      .catch((err: Error) => {
        if (current) setError(err.message)
      })
    return () => {
      current = false
    }
  }, [orgId, projectId, q, status, tokenId, connectionId, cursor, refresh])

  function reload() {
    setResult(undefined)
    setError(undefined)
    setRefresh((n) => n + 1)
  }

  function filter(set: (value: string) => void, value: string) {
    set(value)
    setCursors([])
    reload()
  }

  function search(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    filter(setQuery, String(new FormData(e.currentTarget).get("q") ?? ""))
  }

  return (
    <>
      <PageHeader
        title={t("activity.title")}
        description={t("activity.description")}
        action={
          <Button
            variant="outline"
            onClick={() => {
              setCursors([])
              reload()
            }}
          >
            <RefreshCwIcon />
            {t("activity.refresh")}
          </Button>
        }
      />
      <div className="surface grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr]">
        <form onSubmit={search}>
          <Field>
            <FieldLabel htmlFor="activity-query">
              {t("activity.search")}
            </FieldLabel>
            <div className="flex gap-2">
              <Input
                id="activity-query"
                name="q"
                type="search"
                maxLength={200}
                placeholder={t("activity.searchHint")}
              />
              <Button type="submit" variant="outline">
                {t("activity.search")}
              </Button>
            </div>
          </Field>
        </form>
        <Field>
          <FieldLabel htmlFor="activity-status">
            {t("activity.status")}
          </FieldLabel>
          <Choice
            id="activity-status"
            value={status}
            onChange={(value) => filter(setStatus, value)}
            options={[
              { value: all, label: t("activity.all") },
              ...Object.keys(tones).map((value) => ({
                value,
                label: t(`activity.status.${value as AuditEntry["status"]}`),
              })),
            ]}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="activity-token">
            {t("activity.token")}
          </FieldLabel>
          <Choice
            id="activity-token"
            value={tokenId}
            onChange={(value) => filter(setToken, value)}
            options={[
              { value: all, label: t("activity.all") },
              ...tokens.map((token) => ({
                value: token.id,
                label: `${token.name ?? token.id}${token.start ? ` (${token.start}…)` : ""}`,
              })),
            ]}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="activity-connection">
            {t("activity.connection")}
          </FieldLabel>
          <Choice
            id="activity-connection"
            value={connectionId}
            onChange={(value) => filter(setConnection, value)}
            options={[
              { value: all, label: t("activity.all") },
              ...connections.map((connection) => ({
                value: connection.id,
                label: connection.name,
              })),
            ]}
          />
        </Field>
      </div>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      {!result && !error && (
        <p role="status" className="text-muted-foreground text-sm">
          {t("activity.loading")}
        </p>
      )}
      {result &&
        (result.items.length ? (
          <ul className="surface divide-y">
            {result.items.map((entry) => (
              <li key={entry.id} className="px-4 py-3">
                <details>
                  <summary className="cursor-pointer text-sm">
                    <span className="ml-2 inline-flex max-w-[calc(100%-2rem)] flex-wrap items-center gap-x-3 gap-y-1 align-middle">
                      <span className="font-mono font-medium wrap-anywhere">
                        {entry.tool}
                      </span>
                      <StatusPill tone={tones[entry.status]}>
                        {t(`activity.status.${entry.status}`)}
                      </StatusPill>
                      <span className="text-muted-foreground text-xs">
                        {entry.tokenName} · {entry.durationMs} ms ·{" "}
                        {date(entry.createdAt)}
                      </span>
                    </span>
                  </summary>
                  <div className="mt-3 space-y-2 pl-5 text-sm">
                    <p className="text-muted-foreground wrap-anywhere">
                      {[entry.actor, entry.connectionSlug, entry.mode]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {entry.argsSummary && (
                      <div>
                        <p className="font-medium">{t("activity.args")}</p>
                        <pre className="bg-muted rounded-lg p-3 text-xs wrap-anywhere whitespace-pre-wrap">
                          {entry.argsSummary}
                        </pre>
                      </div>
                    )}
                    {entry.errorMessage && (
                      <div>
                        <p className="font-medium">{t("activity.error")}</p>
                        <p>{entry.errorMessage}</p>
                      </div>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState
            icon={<ActivityIcon />}
            title={t("activity.empty")}
            description={t("activity.emptyHint")}
          />
        ))}
      {(cursors.length > 0 || result?.nextCursor) && (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            disabled={!result || !cursors.length}
            onClick={() => {
              setCursors(cursors.slice(0, -1))
              reload()
            }}
          >
            {t("activity.previous")}
          </Button>
          <Button
            variant="outline"
            disabled={!result?.nextCursor}
            onClick={() => {
              if (result?.nextCursor) {
                setCursors([...cursors, result.nextCursor])
                reload()
              }
            }}
          >
            {t("activity.next")}
          </Button>
        </div>
      )}
    </>
  )
}
