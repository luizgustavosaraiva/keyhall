import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import type { BetterAuthPlugin } from "better-auth"
import { APIError, createAuthEndpoint } from "better-auth/api"
import { setSessionCookie } from "better-auth/cookies"
import { and, eq, isNull } from "drizzle-orm"
import * as z from "zod"
import { db } from "./db/index.js"
import { member, user, verification } from "./db/schema.js"
import { emailConfigured, sendOtpEmail } from "./email.js"

// Passwordless 6-digit email OTP sign-in for existing users and pre-authorized (invited)
// organization members. Only a SHA-256 hash of the code is stored in the verification table.
// Verifying an OTP for a pre-invited email automatically creates the account (if needed)
// and activates all pending organization memberships for that email.

const TTL_MS = 10 * 60_000
const MAX_ATTEMPTS = 5

const normalizeEmail = (email: string) => email.trim().toLowerCase()
const identifier = (email: string) => `email-otp:${normalizeEmail(email)}`
const hashOtp = (email: string, code: string) =>
  createHash("sha256")
    .update(`${normalizeEmail(email)}:${code.trim()}`)
    .digest("hex")

export const emailOtp = () =>
  ({
    id: "email-otp",
    endpoints: {
      requestEmailOtp: createAuthEndpoint(
        "/email-otp/request",
        {
          method: "POST",
          body: z.object({ email: z.email() }),
        },
        async (ctx) => {
          if (!emailConfigured()) {
            throw new APIError("BAD_REQUEST", {
              message: "email sign-in is not configured",
            })
          }
          const email = normalizeEmail(ctx.body.email)
          const [existingUser] = await db
            .select({ id: user.id, banned: user.banned })
            .from(user)
            .where(eq(user.email, email))
          const pendingMembers = await db
            .select({ id: member.id })
            .from(member)
            .where(eq(member.email, email))

          // Anti-enumeration: always return { ok: true } even if the email is not authorized.
          if (existingUser?.banned) return ctx.json({ ok: true })
          if (!existingUser && pendingMembers.length === 0) {
            return ctx.json({ ok: true })
          }

          const code = String(randomInt(100_000, 1_000_000))
          const id = identifier(email)
          await db.delete(verification).where(eq(verification.identifier, id))
          await db.insert(verification).values({
            id: randomUUID(),
            identifier: id,
            value: JSON.stringify({
              hash: hashOtp(email, code),
              attempts: 0,
            }),
            expiresAt: new Date(Date.now() + TTL_MS),
          })
          try {
            await sendOtpEmail(email, code)
          } catch (err) {
            await db.delete(verification).where(eq(verification.identifier, id))
            throw new APIError("INTERNAL_SERVER_ERROR", {
              message: `could not send sign-in email: ${(err as Error).message}`,
            })
          }
          return ctx.json({ ok: true })
        }
      ),
      verifyEmailOtp: createAuthEndpoint(
        "/email-otp/verify",
        {
          method: "POST",
          body: z.object({
            email: z.email(),
            code: z.string().trim().min(4).max(16),
          }),
        },
        async (ctx) => {
          const invalid = new APIError("BAD_REQUEST", {
            message: "invalid or expired code",
          })
          const email = normalizeEmail(ctx.body.email)
          const id = identifier(email)
          const [found] = await db
            .select()
            .from(verification)
            .where(eq(verification.identifier, id))
          if (!found || found.expiresAt < new Date()) {
            if (found)
              await db.delete(verification).where(eq(verification.id, found.id))
            throw invalid
          }
          let parsed: { hash: string; attempts: number }
          try {
            parsed = JSON.parse(found.value) as {
              hash: string
              attempts: number
            }
          } catch {
            await db.delete(verification).where(eq(verification.id, found.id))
            throw invalid
          }
          const given = Buffer.from(hashOtp(email, ctx.body.code))
          const expected = Buffer.from(parsed.hash)
          const matched =
            given.length === expected.length && timingSafeEqual(given, expected)
          if (!matched) {
            const nextAttempts = (parsed.attempts ?? 0) + 1
            if (nextAttempts >= MAX_ATTEMPTS) {
              await db.delete(verification).where(eq(verification.id, found.id))
            } else {
              await db
                .update(verification)
                .set({
                  value: JSON.stringify({
                    hash: parsed.hash,
                    attempts: nextAttempts,
                  }),
                })
                .where(eq(verification.id, found.id))
            }
            throw invalid
          }
          await db.delete(verification).where(eq(verification.id, found.id))

          let [account] = await db
            .select()
            .from(user)
            .where(eq(user.email, email))
          const memberships = await db
            .select()
            .from(member)
            .where(eq(member.email, email))

          if (!account) {
            if (memberships.length === 0) throw invalid
            const displayName = email.split("@")[0] || email
            const [created] = await db
              .insert(user)
              .values({
                id: randomUUID(),
                email,
                name: displayName,
                emailVerified: true,
                role: "user",
              })
              .returning()
            account = created
          }

          if (account.banned) {
            throw new APIError("FORBIDDEN", { message: "access denied" })
          }

          // Auto-activate any pending organization invites for this pre-authorized email.
          if (memberships.some((m) => !m.userId)) {
            await db
              .update(member)
              .set({
                userId: account.id,
                joinedAt: new Date(),
                inviteHash: null,
                inviteExpires: null,
              })
              .where(and(eq(member.email, email), isNull(member.userId)))
          }

          const session = await ctx.context.internalAdapter.createSession(
            account.id
          )
          if (!session) throw invalid
          const authUser = await ctx.context.internalAdapter.findUserById(
            account.id
          )
          if (!authUser) throw invalid
          await setSessionCookie(ctx, { session, user: authUser })
          return ctx.json({
            ok: true,
            user: {
              id: account.id,
              email: account.email,
              name: account.name,
              role: account.role,
            },
          })
        }
      ),
    },
    rateLimit: [
      {
        pathMatcher: (path) => path === "/email-otp/request",
        window: 60,
        max: 5,
      },
      {
        pathMatcher: (path) => path === "/email-otp/verify",
        window: 60,
        max: 10,
      },
    ],
  }) satisfies BetterAuthPlugin
