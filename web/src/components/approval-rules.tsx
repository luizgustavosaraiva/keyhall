import { PlusIcon, SearchIcon, XIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { ToolTree } from "@/components/tool-tree"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  type ApprovalOperator,
  type ApprovalRule,
  api,
  approvalOperators,
  type Connection,
  type Tool,
} from "@/lib/api"
import { useI18n } from "@/lib/i18n"

type ConditionDraft = {
  id: string
  path: string
  op: ApprovalOperator
  value: string
}
type RuleDraft = { id: string; tool: string; when: ConditionDraft[] }

let draftId = 0
const nextDraftId = () => String(++draftId)

function draftRule(rule: ApprovalRule): RuleDraft {
  return {
    id: nextDraftId(),
    tool: rule.tool,
    when: (rule.when ?? []).map((condition) => ({
      id: nextDraftId(),
      path: condition.path,
      op: condition.op,
      value:
        condition.value === undefined
          ? ""
          : condition.op === "regex"
            ? String(condition.value)
            : JSON.stringify(condition.value),
    })),
  }
}

function ruleValue(raw: string) {
  try {
    const value: unknown = JSON.parse(raw)
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      typeof value === "number"
    )
      return value
  } catch {
    // Unquoted text is a string.
  }
  return raw
}

// Each selected tool can require approval for all calls or for matching arguments.
export function ApprovalRulesDialog({
  connection,
  onClose,
  onSaved,
}: {
  connection?: Connection
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useI18n()
  const [tools, setTools] = useState<Tool[]>()
  const [error, setError] = useState<string>()
  const [rules, setRules] = useState<RuleDraft[]>([])
  const selected = [...new Set(rules.map((rule) => rule.tool))]
  const [query, setQuery] = useState("")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!connection) return
    setTools(undefined)
    setError(undefined)
    setQuery("")
    setRules(connection.approvalRules.map(draftRule))
    api<Tool[]>(`/connections/${connection.id}/tools`)
      .then(setTools)
      .catch((err: Error) => setError(err.message))
  }, [connection])

  function select(names: string[]) {
    setRules((previous) => [
      ...previous.filter(
        (rule) =>
          names.includes(rule.tool) ||
          !tools?.some((tool) => tool.name === rule.tool)
      ),
      ...names
        .filter((name) => !selected.includes(name))
        .map((tool) => draftRule({ tool })),
    ])
  }

  function changeConditions(
    id: string,
    change: (when: ConditionDraft[]) => ConditionDraft[]
  ) {
    setRules((previous) =>
      previous.map((rule) =>
        rule.id === id ? { ...rule, when: change(rule.when) } : rule
      )
    )
  }

  async function save() {
    if (!connection) return
    setSaving(true)
    try {
      await api(`/approvals/rules/${connection.id}`, {
        method: "PUT",
        body: {
          rules: rules.map(({ tool, when }) => ({
            tool,
            when: when.map(({ path, op, value }) => ({
              path: path.trim(),
              op,
              ...(op !== "exists" && {
                value: op === "regex" ? value : ruleValue(value),
              }),
            })),
          })),
        },
      })
      toast.success(t("approvals.rulesSaved"))
      onSaved()
      onClose()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={!!connection} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90svh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {t("approvals.rulesTitle", { name: connection?.name ?? "" })}
          </DialogTitle>
          <DialogDescription>
            {t("approvals.rulesDescription")}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-destructive text-sm">{error}</p>
        ) : !tools ? (
          <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
        ) : (
          <>
            <div className="relative">
              <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("tools.search")}
                className="pl-9"
              />
            </div>
            <p className="text-muted-foreground -mt-2 text-xs">
              {selected.length === 0
                ? t("approvals.rulesNone")
                : t("approvals.rulesCount", { n: selected.length })}
            </p>
            <div className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2">
              <ToolTree
                tools={tools}
                selected={selected}
                onChange={select}
                query={query}
              />
              {rules.length > 0 && (
                <div className="mt-4 grid gap-3 border-t pt-4">
                  {rules.map((rule) => (
                    <div
                      key={rule.id}
                      className="grid gap-2 rounded-lg border p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 font-mono text-xs break-all">
                          {rule.tool}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t("approvals.removeRule")}
                          onClick={() =>
                            setRules((previous) =>
                              previous.filter((item) => item.id !== rule.id)
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      </div>
                      {rule.when.length === 0 && (
                        <p className="text-muted-foreground text-xs">
                          {t("approvals.everyCall")}
                        </p>
                      )}
                      {rule.when.map((entry) => {
                        const update = (patch: Partial<ConditionDraft>) =>
                          changeConditions(rule.id, (when) =>
                            when.map((condition) =>
                              condition.id === entry.id
                                ? { ...condition, ...patch }
                                : condition
                            )
                          )
                        return (
                          <div
                            key={entry.id}
                            className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]"
                          >
                            <Input
                              aria-label={t("approvals.conditionPath")}
                              placeholder={t("approvals.conditionPath")}
                              value={entry.path}
                              onChange={(e) => update({ path: e.target.value })}
                            />
                            <select
                              className="bg-background rounded-md border px-2 text-sm"
                              aria-label={t("approvals.conditionOperator")}
                              value={entry.op}
                              onChange={(e) =>
                                update({
                                  op: e.target.value as ApprovalOperator,
                                  value: "",
                                })
                              }
                            >
                              {approvalOperators.map((op) => (
                                <option key={op} value={op}>
                                  {t(`approvals.op.${op}`)}
                                </option>
                              ))}
                            </select>
                            <Input
                              aria-label={t("approvals.conditionValue")}
                              placeholder={t("approvals.conditionValue")}
                              disabled={entry.op === "exists"}
                              value={entry.value}
                              onChange={(e) =>
                                update({ value: e.target.value })
                              }
                            />
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={t("approvals.removeCondition")}
                              onClick={() =>
                                changeConditions(rule.id, (when) =>
                                  when.filter(
                                    (condition) => condition.id !== entry.id
                                  )
                                )
                              }
                            >
                              <XIcon />
                            </Button>
                          </div>
                        )
                      })}
                      <Button
                        className="justify-self-start"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          changeConditions(rule.id, (when) => [
                            ...when,
                            {
                              id: nextDraftId(),
                              path: "",
                              op: "exists",
                              value: "",
                            },
                          ])
                        }
                      >
                        <PlusIcon />
                        {t("approvals.addCondition")}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={save}
            disabled={
              saving ||
              !tools ||
              rules.some((rule) =>
                rule.when.some((condition) => !condition.path.trim())
              )
            }
          >
            {t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
