import { type FormEvent, useEffect, useState } from "react"
import { AuthLayout } from "@/components/auth-layout"
import { door } from "@/components/doorway"
import { GoogleMark } from "@/components/google-mark"
import { Segmented } from "@/components/segmented"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { authClient } from "@/lib/auth-client"
import { useI18n } from "@/lib/i18n"
import { safeNextPath } from "@/lib/safe-next"

export function Login({
  google,
  emailOtp,
  onSignedIn,
}: {
  google?: boolean
  emailOtp?: boolean
  onSignedIn?: () => void
}) {
  const { t } = useI18n()
  const [method, setMethod] = useState<"otp" | "password">(
    emailOtp ? "otp" : "password"
  )
  const [otpEmail, setOtpEmail] = useState("")
  const [otpSent, setOtpSent] = useState(false)
  const [otpCode, setOtpCode] = useState("")
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState(false)

  useEffect(() => {
    if (emailOtp) setMethod("otp")
  }, [emailOtp])

  // Back from Google without a session (an account no keyhall user has): say why once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: first load only
  useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has("error")) return
    setError(t("login.googleFailed"))
    door.fail()
    url.searchParams.delete("error")
    window.history.replaceState(null, "", url.pathname + url.search + url.hash)
  }, [])

  const nextParam = new URLSearchParams(window.location.search).get("next")
  const validNext = safeNextPath(nextParam)

  function finishSignIn(role?: string) {
    if (nextParam !== null) {
      if (validNext && role === "admin") {
        window.location.assign(validNext)
        return
      }
      window.location.assign("/")
      return
    }
    if (window.location.pathname === "/login") {
      window.history.replaceState(null, "", `/${window.location.hash}`)
    }
    onSignedIn?.()
  }

  async function withGoogle() {
    setPending(true)
    setError(undefined)
    door.open()
    const fallbackCallback =
      window.location.pathname === "/login"
        ? "/"
        : window.location.pathname +
          window.location.search +
          window.location.hash
    const { error } = await authClient.signIn.social({
      provider: "google",
      // Back to where sign-in started (e.g. OAuth callback or MCP authorization), never open-redirecting.
      callbackURL: validNext ?? fallbackCallback,
      errorCallbackURL: window.location.pathname + window.location.search,
    })
    if (error) {
      setPending(false)
      door.fail()
      setError(error.message ?? t("login.failed"))
    }
  }

  async function onSubmitPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setPending(true)
    setError(undefined)
    door.open()
    const { data, error } = await authClient.signIn.email({
      email: String(form.get("email")),
      password: String(form.get("password")),
    })
    setPending(false)
    if (error) {
      door.fail()
      setError(error.message ?? t("login.failed"))
      return
    }
    finishSignIn((data?.user as { role?: string } | undefined)?.role)
  }

  async function onRequestOtp(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setPending(true)
    setError(undefined)
    try {
      const res = await fetch("/api/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: otpEmail.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok)
        throw new Error(data.message ?? data.error ?? t("login.failed"))
      setOtpSent(true)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setPending(false)
    }
  }

  async function onVerifyOtp(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setPending(true)
    setError(undefined)
    door.open()
    try {
      const res = await fetch("/api/auth/email-otp/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: otpEmail.trim(), code: otpCode.trim() }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        message?: string
        error?: string
        user?: { role?: string }
      }
      if (!res.ok)
        throw new Error(data.message ?? data.error ?? t("login.otpInvalid"))
      finishSignIn(data.user?.role)
    } catch (err) {
      door.fail()
      setError((err as Error).message)
    } finally {
      setPending(false)
    }
  }

  return (
    <AuthLayout title={t("login.title")} description={t("login.description")}>
      <FieldGroup>
        {emailOtp && (
          <Segmented
            aria-label={t("login.method")}
            value={method}
            onChange={(next) => {
              setMethod(next)
              setError(undefined)
            }}
            options={[
              { value: "otp", label: t("login.methodOtp") },
              { value: "password", label: t("login.methodPassword") },
            ]}
          />
        )}

        {method === "otp" && emailOtp ? (
          !otpSent ? (
            <form onSubmit={onRequestOtp}>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="otp-email">
                    {t("common.email")}
                  </FieldLabel>
                  <Input
                    id="otp-email"
                    type="email"
                    value={otpEmail}
                    onChange={(e) => setOtpEmail(e.target.value)}
                    autoComplete="email"
                    autoFocus
                    required
                  />
                  <FieldDescription>{t("login.otpHint")}</FieldDescription>
                </Field>
                {error && <FieldError>{error}</FieldError>}
                <Button type="submit" size="lg" disabled={pending}>
                  {pending ? t("login.otpSending") : t("login.otpSend")}
                </Button>
              </FieldGroup>
            </form>
          ) : (
            <form onSubmit={onVerifyOtp}>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="otp-code">
                    {t("login.otpCode")}
                  </FieldLabel>
                  <Input
                    id="otp-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="123456"
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    autoFocus
                    required
                  />
                  <FieldDescription>
                    {t("login.otpSentTo", { email: otpEmail })}
                  </FieldDescription>
                </Field>
                {error && <FieldError>{error}</FieldError>}
                <Button type="submit" size="lg" disabled={pending}>
                  {pending ? t("login.pending") : t("login.submit")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    setOtpSent(false)
                    setOtpCode("")
                    setError(undefined)
                  }}
                >
                  {t("login.otpChangeEmail")}
                </Button>
              </FieldGroup>
            </form>
          )
        ) : (
          <form onSubmit={onSubmitPassword}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="email">{t("common.email")}</FieldLabel>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="username"
                  autoFocus
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="password">
                  {t("common.password")}
                </FieldLabel>
                <Input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </Field>
              {error && <FieldError>{error}</FieldError>}
              <Button type="submit" size="lg" disabled={pending}>
                {pending ? t("login.pending") : t("login.submit")}
              </Button>
            </FieldGroup>
          </form>
        )}

        {google && (
          <>
            <div className="text-muted-foreground flex items-center gap-3 text-xs">
              <span className="bg-border h-px flex-1" />
              {t("login.or")}
              <span className="bg-border h-px flex-1" />
            </div>
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={pending}
              onClick={withGoogle}
            >
              <GoogleMark className="size-4" />
              {t("login.google")}
            </Button>
          </>
        )}
      </FieldGroup>
    </AuthLayout>
  )
}
