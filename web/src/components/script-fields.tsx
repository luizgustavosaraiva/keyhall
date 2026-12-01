import { PlusIcon, Trash2Icon } from "lucide-react"
import { useId, useRef, useState } from "react"
import { SecretInput } from "@/components/secret-input"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { Project, ScriptConfig, Secret } from "@/lib/api"
import { useI18n } from "@/lib/i18n"

const emptyTool = {
  name: "",
  description: "",
  inputSchema: { type: "object", properties: {} },
  code: "",
  readOnly: false,
}
const value = (form: FormData, key: string) => String(form.get(key) ?? "")

export function scriptBody(form: FormData) {
  const version = value(form, "script-version").trim()
  return {
    ...(version && { version }),
    tools: form.getAll("script-tool").map((id) => ({
      name: value(form, `script-name-${id}`),
      description: value(form, `script-description-${id}`),
      inputSchema: JSON.parse(value(form, `script-schema-${id}`)),
      code: value(form, `script-code-${id}`),
      readOnly: form.has(`script-readonly-${id}`),
    })),
    allowedHosts: value(form, "script-hosts")
      .split(/[\s,]+/)
      .filter(Boolean),
    env: Object.fromEntries(
      form
        .getAll("script-env")
        .map((id) => [
          value(form, `script-variable-${id}`).trim(),
          value(form, `script-value-${id}`),
        ])
    ),
  }
}

export function ScriptFields({
  config,
  vault,
}: {
  config?: ScriptConfig
  vault: { projectId: string; projects: Project[]; secrets: Secret[] }
}) {
  const { t } = useI18n()
  const id = useId()
  const sequence = useRef(0)
  const [tools, setTools] = useState(() =>
    (config?.tools ?? [emptyTool]).map((tool, i) => ({
      key: `tool-${i}`,
      tool,
    }))
  )
  const [env, setEnv] = useState(() =>
    Object.entries(config?.env ?? {}).map(([name, value], i) => ({
      key: `env-${i}`,
      name,
      value,
    }))
  )
  return (
    <>
      {tools.map(({ key, tool }, index) => {
        const field = (name: string) => `script-${name}-${key}`
        return (
          <fieldset key={key} className="space-y-3 rounded-lg border p-4">
            <legend className="px-1 text-sm font-medium">
              {t("script.tool", { number: index + 1 })}
            </legend>
            <input type="hidden" name="script-tool" value={key} />
            <Field>
              <FieldLabel htmlFor={`${id}-${field("name")}`}>
                {t("script.name")}
              </FieldLabel>
              <Input
                id={`${id}-${field("name")}`}
                name={field("name")}
                defaultValue={tool.name}
                pattern="[A-Za-z0-9_\-]{1,64}"
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-${field("description")}`}>
                {t("script.description")}
              </FieldLabel>
              <Input
                id={`${id}-${field("description")}`}
                name={field("description")}
                defaultValue={tool.description}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-${field("schema")}`}>
                {t("script.schema")}
              </FieldLabel>
              <Textarea
                id={`${id}-${field("schema")}`}
                name={field("schema")}
                className="font-mono"
                rows={5}
                spellCheck={false}
                defaultValue={JSON.stringify(tool.inputSchema, null, 2)}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-${field("code")}`}>
                {t("script.code")}
              </FieldLabel>
              <Textarea
                id={`${id}-${field("code")}`}
                name={field("code")}
                className="font-mono"
                rows={6}
                spellCheck={false}
                defaultValue={tool.code}
                placeholder="return args"
                required
              />
              <FieldDescription>{t("script.codeHint")}</FieldDescription>
            </Field>
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name={field("readonly")}
                  defaultChecked={tool.readOnly}
                />
                {t("script.readOnly")}
              </label>
              {tools.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setTools(tools.filter((row) => row.key !== key))
                  }
                >
                  <Trash2Icon />
                  {t("script.removeTool")}
                </Button>
              )}
            </div>
          </fieldset>
        )
      })}
      <Button
        type="button"
        variant="outline"
        className="self-start"
        onClick={() =>
          setTools([
            ...tools,
            { key: `new-${sequence.current++}`, tool: emptyTool },
          ])
        }
      >
        <PlusIcon />
        {t("script.addTool")}
      </Button>
      <Field>
        <FieldLabel htmlFor={`${id}-hosts`}>{t("script.hosts")}</FieldLabel>
        <Textarea
          id={`${id}-hosts`}
          name="script-hosts"
          rows={2}
          placeholder="api.example.com"
          defaultValue={config?.allowedHosts.join("\n")}
        />
        <FieldDescription>{t("script.hostsHint")}</FieldDescription>
      </Field>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("script.env")}</legend>
        <FieldDescription>{t("script.envHint")}</FieldDescription>
        {env.map(({ key, name, value }) => (
          <div
            className="grid grid-cols-[1fr_1fr_auto] items-center gap-2"
            key={key}
          >
            <input type="hidden" name="script-env" value={key} />
            <Input
              aria-label={t("script.envName")}
              name={`script-variable-${key}`}
              placeholder="API_KEY"
              defaultValue={name}
              pattern="[A-Za-z_][A-Za-z0-9_]*"
              required
            />
            <SecretInput
              {...vault}
              id={`${id}-value-${key}`}
              label={t("script.envValue")}
              name={`script-value-${key}`}
              defaultValue={value}
              placeholder="{{secret:API_KEY}}"
            />
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t("script.removeVariable")}
              onClick={() => setEnv(env.filter((row) => row.key !== key))}
            >
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            setEnv([
              ...env,
              { key: `new-${sequence.current++}`, name: "", value: "" },
            ])
          }
        >
          <PlusIcon />
          {t("script.addVariable")}
        </Button>
      </fieldset>
      {config && (
        <Field>
          <FieldLabel htmlFor={`${id}-version`}>
            {t("script.version")}
          </FieldLabel>
          <Input
            id={`${id}-version`}
            name="script-version"
            placeholder="2.0"
            pattern="[1-9][0-9]{0,6}\.(0|[1-9][0-9]{0,6})"
          />
          <FieldDescription>{t("script.versionHint")}</FieldDescription>
        </Field>
      )}
    </>
  )
}
