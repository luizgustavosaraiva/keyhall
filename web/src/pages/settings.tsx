import { MailIcon, SendIcon, ShieldCheckIcon } from "lucide-react"
import { type FormEvent, useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { PageHeader } from "@/components/page-header"
import { Segmented } from "@/components/segmented"
import { StatusPill } from "@/components/status-pill"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { api, type EmailSetting, type InstanceSettings } from "@/lib/api"
import { useI18n } from "@/lib/i18n"

type Provider = EmailSetting["provider"]

export function Settings() {
  const { t } = useI18n()
  const [settings, setSettings] = useState<InstanceSettings>()
  const [provider, setProvider] = useState<Provider>("none")
  const [from, setFrom] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [host, setHost] = useState("")
  const [port, setPort] = useState("587")
  const [secure, setSecure] = useState(false)
  const [user, setUser] = useState("")
  const [pass, setPass] = useState("")
  const [allowManualTokens, setAllowManualTokens] = useState(true)
  const [savingEmail, setSavingEmail] = useState(false)
  const [testingEmail, setTestingEmail] = useState(false)
  const [savingPolicy, setSavingPolicy] = useState(false)

  const load = useCallback(() => {
    api<InstanceSettings>("/settings")
      .then((s) => {
        setSettings(s)
        setProvider(s.email.provider)
        setFrom(s.email.from)
        setHost(s.email.host)
        setPort(String(s.email.port || 587))
        setSecure(s.email.secure)
        setUser(s.email.user)
        setApiKey("")
        setPass("")
        setAllowManualTokens(s.memberPolicy.allowManualTokens)
      })
      .catch((err: Error) => toast.error(err.message))
  }, [])

  useEffect(load, [load])

  async function saveEmail(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setSavingEmail(true)
    try {
      const body =
        provider === "none"
          ? { provider: "none", from }
          : provider === "resend"
            ? {
                provider: "resend",
                from,
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              }
            : {
                provider: "smtp",
                from,
                host,
                port: Number(port) || 587,
                secure,
                user,
                ...(pass ? { pass } : {}),
              }
      const saved = await api<EmailSetting>("/settings/email", {
        method: "PUT",
        body,
      })
      setSettings((cur) => (cur ? { ...cur, email: saved } : cur))
      setApiKey("")
      setPass("")
      toast.success(t("settings.emailSaved"))
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setSavingEmail(false)
    }
  }

  async function testEmail() {
    setTestingEmail(true)
    try {
      const res = await api<{ ok: boolean; to: string }>(
        "/settings/email/test",
        { method: "POST", body: {} }
      )
      toast.success(t("settings.emailTestSent", { to: res.to }))
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setTestingEmail(false)
    }
  }

  async function toggleManualTokens(checked: boolean) {
    setAllowManualTokens(checked)
    setSavingPolicy(true)
    try {
      const saved = await api<{ allowManualTokens: boolean }>(
        "/settings/member-policy",
        { method: "PUT", body: { allowManualTokens: checked } }
      )
      setAllowManualTokens(saved.allowManualTokens)
      toast.success(t("settings.policySaved"))
    } catch (err) {
      setAllowManualTokens(!checked)
      toast.error((err as Error).message)
    } finally {
      setSavingPolicy(false)
    }
  }

  if (!settings) return null

  return (
    <>
      <PageHeader
        title={t("settings.title")}
        description={t("settings.description")}
      />

      <div className="flex flex-col gap-6">
        {/* Email delivery */}
        <section className="surface p-6">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <MailIcon className="text-muted-foreground size-5" />
              <div>
                <h2 className="text-base font-medium">
                  {t("settings.emailTitle")}
                </h2>
                <p className="text-muted-foreground text-xs">
                  {t("settings.emailDescription")}
                </p>
              </div>
            </div>
            <StatusPill
              tone={
                settings.email.provider !== "none" &&
                settings.email.from &&
                (settings.email.provider === "smtp"
                  ? !!settings.email.host
                  : settings.email.hasSecret)
                  ? "success"
                  : "neutral"
              }
            >
              {settings.email.provider === "none"
                ? t("settings.emailOff")
                : settings.email.provider === "resend"
                  ? "Resend"
                  : "SMTP"}
            </StatusPill>
          </div>

          <form onSubmit={saveEmail}>
            <FieldGroup>
              <Field>
                <FieldLabel>{t("settings.emailProvider")}</FieldLabel>
                <Segmented
                  aria-label={t("settings.emailProvider")}
                  value={provider}
                  onChange={setProvider}
                  options={[
                    { value: "none", label: t("settings.emailOff") },
                    { value: "resend", label: "Resend" },
                    { value: "smtp", label: "SMTP" },
                  ]}
                />
              </Field>

              {provider !== "none" && (
                <Field>
                  <FieldLabel htmlFor="email-from">
                    {t("settings.emailFrom")}
                  </FieldLabel>
                  <Input
                    id="email-from"
                    value={from}
                    onChange={(e) => setFrom(e.target.value)}
                    placeholder="KeyHall <no-reply@example.com>"
                    required
                  />
                </Field>
              )}

              {provider === "resend" && (
                <Field>
                  <FieldLabel htmlFor="resend-key">
                    {t("settings.resendApiKey")}
                  </FieldLabel>
                  <Input
                    id="resend-key"
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      settings.email.provider === "resend" &&
                      settings.email.hasSecret
                        ? t("settings.secretSavedPlaceholder")
                        : "re_..."
                    }
                    required={
                      !(
                        settings.email.provider === "resend" &&
                        settings.email.hasSecret
                      )
                    }
                  />
                </Field>
              )}

              {provider === "smtp" && (
                <>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field className="sm:col-span-2">
                      <FieldLabel htmlFor="smtp-host">
                        {t("settings.smtpHost")}
                      </FieldLabel>
                      <Input
                        id="smtp-host"
                        value={host}
                        onChange={(e) => setHost(e.target.value)}
                        placeholder="smtp.example.com"
                        required
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="smtp-port">
                        {t("settings.smtpPort")}
                      </FieldLabel>
                      <Input
                        id="smtp-port"
                        type="number"
                        min={1}
                        max={65535}
                        value={port}
                        onChange={(e) => setPort(e.target.value)}
                        required
                      />
                    </Field>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="smtp-user">
                        {t("settings.smtpUser")}
                      </FieldLabel>
                      <Input
                        id="smtp-user"
                        value={user}
                        onChange={(e) => setUser(e.target.value)}
                        autoComplete="off"
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="smtp-pass">
                        {t("settings.smtpPass")}
                      </FieldLabel>
                      <Input
                        id="smtp-pass"
                        type="password"
                        value={pass}
                        onChange={(e) => setPass(e.target.value)}
                        placeholder={
                          settings.email.provider === "smtp" &&
                          settings.email.hasSecret
                            ? t("settings.secretSavedPlaceholder")
                            : ""
                        }
                        autoComplete="new-password"
                      />
                    </Field>
                  </div>
                  <label
                    htmlFor="smtp-secure"
                    className="flex items-center gap-2.5 text-sm"
                  >
                    <Checkbox
                      id="smtp-secure"
                      checked={secure}
                      onCheckedChange={(v) => setSecure(v === true)}
                    />
                    <span>{t("settings.smtpSecure")}</span>
                  </label>
                </>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" disabled={savingEmail}>
                  {t("common.save")}
                </Button>
                {settings.email.provider !== "none" && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={testingEmail}
                    onClick={testEmail}
                  >
                    <SendIcon />
                    {testingEmail
                      ? t("settings.emailTesting")
                      : t("settings.emailTest")}
                  </Button>
                )}
              </div>
            </FieldGroup>
          </form>
        </section>

        {/* Member access policy */}
        <section className="surface p-6">
          <div className="mb-4 flex items-center gap-2.5">
            <ShieldCheckIcon className="text-muted-foreground size-5" />
            <div>
              <h2 className="text-base font-medium">
                {t("settings.memberPolicyTitle")}
              </h2>
              <p className="text-muted-foreground text-xs">
                {t("settings.memberPolicyDescription")}
              </p>
            </div>
          </div>

          <label
            htmlFor="allow-manual-tokens"
            className="flex items-start gap-3 text-sm"
          >
            <Checkbox
              id="allow-manual-tokens"
              checked={allowManualTokens}
              disabled={savingPolicy}
              onCheckedChange={(v) => toggleManualTokens(v === true)}
              className="mt-0.5"
            />
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">
                {t("settings.allowManualTokens")}
              </span>
              <span className="text-muted-foreground text-xs">
                {t("settings.allowManualTokensHint")}
              </span>
            </span>
          </label>
        </section>

        {/* Environment read-only summary */}
        <section className="surface p-6">
          <h2 className="mb-1 text-base font-medium">
            {t("settings.envTitle")}
          </h2>
          <p className="text-muted-foreground mb-4 text-xs">
            {t("settings.envDescription")}
          </p>
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div className="rounded-lg border px-3.5 py-2.5">
              <dt className="text-muted-foreground text-xs">BETTER_AUTH_URL</dt>
              <dd className="mt-0.5 truncate font-mono text-xs">
                {settings.env.betterAuthUrl}
              </dd>
            </div>
            <div className="rounded-lg border px-3.5 py-2.5">
              <dt className="text-muted-foreground text-xs">
                KEYHALL_ALLOW_STDIO
              </dt>
              <dd className="mt-0.5 font-mono text-xs">
                {settings.stdio ? "true" : "false"}
              </dd>
            </div>
            <div className="rounded-lg border px-3.5 py-2.5">
              <dt className="text-muted-foreground text-xs">Google OAuth</dt>
              <dd className="mt-0.5 font-mono text-xs">
                {settings.env.googleConfigured
                  ? t("settings.enabled")
                  : t("settings.disabled")}
              </dd>
            </div>
          </dl>
          <FieldDescription className="mt-3">
            {t("settings.envSecurityNote")}
          </FieldDescription>
        </section>
      </div>
    </>
  )
}
