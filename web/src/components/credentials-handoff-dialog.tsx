import { ExternalLinkIcon, KeyRoundIcon } from "lucide-react"
import { type FormEvent, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  api,
  type Catalog,
  type CatalogEntry,
  type Connection,
  type ConnectResult,
} from "@/lib/api"
import { useI18n } from "@/lib/i18n"

export function CredentialsHandoffDialog({
  connection,
  catalog,
  onClose,
  onCompleted,
}: {
  connection?: Connection
  catalog: Catalog
  onClose: () => void
  onCompleted: () => void
}) {
  const { t, locale } = useI18n()
  const [saving, setSaving] = useState(false)

  const entry: CatalogEntry | undefined = connection?.plugin
    ? catalog.entries.find((e) => e.slug === connection.plugin)
    : undefined
  const mcpConnect = entry?.connect.kind === "mcp" ? entry.connect : undefined
  const stdioConnect =
    entry?.connect.kind === "stdio" ? entry.connect : undefined
  const nativeSpec =
    connection?.kind === "native"
      ? catalog.native[connection.native?.native ?? ""]
      : undefined
  const isMcpOAuthClient = !!mcpConnect?.oauthClient

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!connection) return
    const form = new FormData(e.currentTarget)
    let body: Record<string, unknown> = {}

    if (connection.kind === "api") {
      body = { secret: String(form.get("secret") ?? "").trim() }
    } else if (connection.kind === "mcp" && isMcpOAuthClient) {
      body = {
        clientId: String(form.get("clientId") ?? "").trim(),
        clientSecret:
          String(form.get("clientSecret") ?? "").trim() || undefined,
      }
    } else if (connection.kind === "mcp") {
      body = {
        secret: String(form.get("secret") ?? "").trim(),
        ...(!mcpConnect?.key
          ? {
              headerName:
                String(form.get("headerName") ?? "").trim() || "Authorization",
              headerPrefix: String(form.get("headerPrefix") ?? ""),
            }
          : {}),
      }
    } else if (connection.kind === "stdio") {
      const envKey =
        stdioConnect?.key.env ?? String(form.get("envKey") ?? "").trim()
      const envVal = String(form.get("envValue") ?? "").trim()
      body = { values: { [envKey]: envVal } }
    } else if (connection.kind === "native" && nativeSpec) {
      const values: Record<string, string> = {}
      for (const f of nativeSpec.fields) {
        const val = String(form.get(`field:${f.name}`) ?? "").trim()
        if (val) values[f.name] = val
      }
      body = { values }
    }

    setSaving(true)
    try {
      const result = await api<{
        connection: Connection
        connectResult: ConnectResult
      }>(`/connections/${connection.id}/credentials`, {
        method: "POST",
        body,
      })
      onClose()
      onCompleted()
      if (result.connectResult.status === "authorize") {
        toast.info(t("connections.redirecting", { name: connection.name }))
        window.location.href = result.connectResult.authorizationUrl
      } else if (result.connectResult.status === "connected") {
        toast.success(
          t("connections.credentialsSaved", { name: connection.name })
        )
      } else {
        toast.error(result.connectResult.error)
      }
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const keyUrl =
    mcpConnect?.key?.url ??
    mcpConnect?.oauthClient?.consoleUrl ??
    stdioConnect?.key.url ??
    nativeSpec?.consoleUrl

  return (
    <Dialog open={!!connection} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRoundIcon className="size-4" />
            {connection
              ? t("connections.credentialsTitle", { name: connection.name })
              : ""}
          </DialogTitle>
          <DialogDescription>
            {t("connections.credentialsDescription")}
          </DialogDescription>
        </DialogHeader>
        {connection && (
          <form onSubmit={onSubmit} className="flex flex-col gap-5">
            {keyUrl && (
              <a
                href={keyUrl}
                target="_blank"
                rel="noreferrer"
                className="text-primary inline-flex items-center gap-1.5 text-xs underline-offset-4 hover:underline"
              >
                {t("connections.credentialsGetKey")}
                <ExternalLinkIcon className="size-3" />
              </a>
            )}
            <FieldGroup>
              {connection.kind === "api" && (
                <Field>
                  <FieldLabel htmlFor="hc-secret">
                    {t("connections.credentialsApiKey")}
                  </FieldLabel>
                  <Input
                    id="hc-secret"
                    name="secret"
                    type="password"
                    autoFocus
                    required
                    placeholder="sk-..."
                  />
                  <FieldDescription>
                    {t("connections.credentialsVaultHint")}
                  </FieldDescription>
                </Field>
              )}

              {connection.kind === "mcp" && isMcpOAuthClient && (
                <>
                  <Field>
                    <FieldLabel htmlFor="hc-client-id">Client ID</FieldLabel>
                    <Input
                      id="hc-client-id"
                      name="clientId"
                      autoFocus
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="hc-client-secret">
                      Client Secret
                    </FieldLabel>
                    <Input
                      id="hc-client-secret"
                      name="clientSecret"
                      type="password"
                    />
                  </Field>
                </>
              )}

              {connection.kind === "mcp" && !isMcpOAuthClient && (
                <>
                  {!mcpConnect?.key && (
                    <div className="grid grid-cols-2 gap-3">
                      <Field>
                        <FieldLabel htmlFor="hc-header">
                          {t("connections.credentialsHeader")}
                        </FieldLabel>
                        <Input
                          id="hc-header"
                          name="headerName"
                          defaultValue="Authorization"
                          required
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="hc-prefix">
                          {t("connections.credentialsPrefix")}
                        </FieldLabel>
                        <Input
                          id="hc-prefix"
                          name="headerPrefix"
                          defaultValue="Bearer "
                        />
                      </Field>
                    </div>
                  )}
                  <Field>
                    <FieldLabel htmlFor="hc-mcp-secret">
                      {mcpConnect?.key?.label[locale] ??
                        t("connections.credentialsApiKey")}
                    </FieldLabel>
                    <Input
                      id="hc-mcp-secret"
                      name="secret"
                      type="password"
                      autoFocus
                      required
                      placeholder={mcpConnect?.key?.placeholder ?? "sk-..."}
                    />
                    <FieldDescription>
                      {t("connections.credentialsVaultHint")}
                    </FieldDescription>
                  </Field>
                </>
              )}

              {connection.kind === "stdio" && (
                <>
                  {!stdioConnect && (
                    <Field>
                      <FieldLabel htmlFor="hc-env-key">
                        {t("connections.credentialsEnvKey")}
                      </FieldLabel>
                      <Input
                        id="hc-env-key"
                        name="envKey"
                        placeholder="API_KEY"
                        required
                      />
                    </Field>
                  )}
                  <Field>
                    <FieldLabel htmlFor="hc-env-val">
                      {stdioConnect
                        ? `${stdioConnect.key.label[locale]} (${stdioConnect.key.env})`
                        : t("connections.credentialsApiKey")}
                    </FieldLabel>
                    <Input
                      id="hc-env-val"
                      name="envValue"
                      type="password"
                      autoFocus
                      required
                      placeholder={stdioConnect?.key.placeholder}
                    />
                    <FieldDescription>
                      {t("connections.credentialsVaultHint")}
                    </FieldDescription>
                  </Field>
                </>
              )}

              {connection.kind === "native" &&
                nativeSpec &&
                nativeSpec.fields.map((field) => (
                  <Field key={field.name}>
                    <FieldLabel htmlFor={`hc-native-${field.name}`}>
                      {field.label[locale]}
                    </FieldLabel>
                    <Input
                      id={`hc-native-${field.name}`}
                      name={`field:${field.name}`}
                      type={field.secret ? "password" : "text"}
                      placeholder={field.placeholder}
                      required
                    />
                  </Field>
                ))}
            </FieldGroup>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={onClose}
                disabled={saving}
              >
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {saving
                  ? t("common.working")
                  : t("connections.credentialsSaveConnect")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
