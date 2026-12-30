import type { BetterAuthPlugin } from "better-auth";
import type { MiddlewareHandler } from "hono";

import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { twoFactor } from "better-auth/plugins/two-factor";
import { and, eq, like } from "drizzle-orm";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { authDb, withAdvisoryLock } from "@/db";
import * as authSchema from "@/db/auth-schema";
import env from "@/env";

import { emailEnabled, EmailError, sendEmail } from "./email";
import { errorLine, summarizeError } from "./error-summary";
import { logger } from "./logger";
import { markEnrolled, noteSignInEvent, signInLog } from "./sign-in-log";

/**
 * How long a sign-in lasts: 12 hours, about one shift (decided 2026-12-30).
 * The computers at a desk are shared, so one somebody forgot to sign out of
 * must not stay open for days, as Better Auth's own week would leave it.
 */
export const SIGN_IN_SECONDS = 12 * 60 * 60;

/** The staff app's origin: scheme, host and port, whatever path APP_URL carries. */
export const appOrigin = new URL(env.APP_URL).origin;

/**
 * Better Auth's own log lines, written through the process's logger. It logs
 * an unexpected error whole, and a database error's message carries its SQL
 * parameters: a reset token being looked up, an email address (rule 10). So
 * the message is cut to its first line without parameters, and each argument
 * to what errorLine keeps.
 */
export function logForBetterAuth(level: "debug" | "info" | "warn" | "error", message: string, ...args: unknown[]): void {
  const detail = args.map(errorLine);
  logger[level]({ source: "better-auth", ...(detail.length > 0 ? { detail } : {}) }, summarizeError(message).message);
}

/**
 * Sends a password email without letting its failure reach the response. A
 * reset request that failed only for a real account would tell a stranger
 * the account exists, and a notice that failed after the password changed
 * would report a change that happened as one that did not. The failure is
 * logged with the account's id and the kind of failure, never the
 * provider's message: Resend's can quote an email address (rule 10). The
 * person can ask again.
 */
async function sendQuietly(userId: string, what: string, mail: Parameters<typeof sendEmail>[0]): Promise<void> {
  try {
    await sendEmail(mail);
  }
  catch (err) {
    logger.error({ userId, failure: failureKind(err) }, `Could not send the ${what}`);
  }
}

/** Resend's error name (`rate_limit_exceeded`, `validation_error`…) when there is one, else the error's class. */
function failureKind(err: unknown): string {
  const cause = err instanceof EmailError ? err.cause : undefined;
  if (typeof cause === "object" && cause !== null && "name" in cause && typeof cause.name === "string")
    return cause.name;
  return err instanceof Error ? err.name : typeof err;
}

/**
 * How long a request for a reset link takes to answer, whatever happens
 * behind it (`middlewares/answer-time.ts`), so an address with an account is
 * not told apart by the wait.
 */
export const RESET_REQUEST_ANSWER_MS = 1_500;

/** What the sign-in being handled rests on, for the session and challenge hooks and `twoFactorRules` below. */
interface SignInBasis {
  /** When its sign-in began, before its password was checked; null when no password is behind it (setting an authenticator up). */
  checkedAt: Date | null;
}

const signInBasis = new AsyncLocalStorage<SignInBasis>();

/**
 * Runs a password sign-in inside a record of when it began, for the hooks
 * below to compare with the last password change. Mounted on POST
 * /api/auth/sign-in/email (create-app.ts).
 */
export const markSignInStart: MiddlewareHandler = (_c, next) => signInBasis.run({ checkedAt: new Date() }, next);

/**
 * The same for a code (create-app.ts, on the two verify routes). When its
 * sign-in began is read from its challenge, which carries it
 * (`databaseHooks.verification`), by `twoFactorRules` before the plugin
 * spends the challenge.
 */
export const markCodeCheck: MiddlewareHandler = (_c, next) => signInBasis.run({ checkedAt: null }, next);

/** The two routes that take a code. A session they make is one a code was given for. */
const isCodeCheck = (path: string | undefined) => path?.startsWith("/two-factor/verify-") === true;

/** Better Auth's routes that change, or give away, how someone signs in: for a session a code was given for (`twoFactorRules`). */
const NEEDS_A_CODE = new Set(["/two-factor/get-totp-uri", "/two-factor/generate-backup-codes", "/two-factor/disable", "/change-password"]);

/**
 * How long a change to how someone signs in waits for its notice before
 * answering. The Resend SDK sets no timeout, so a stalled provider would
 * otherwise hold the answer for minutes, and someone who gave up and pressed
 * again would be told their reset link was used. A slower notice finishes
 * after the answer.
 */
const NOTICE_WAIT_MS = 1_000;

/**
 * Tells a person that how they sign in has changed, so a change they did not
 * make does not go unnoticed. Waits for the email no longer than
 * NOTICE_WAIT_MS, and never fails the change it reports.
 */
export async function notify(
  changed: { id: string; email: string; name: string },
  what: string,
  subject: string,
  news: string,
  closing = "If you did not do this, tell your administrator straight away.",
): Promise<void> {
  const notice = sendQuietly(changed.id, what, {
    to: changed.email,
    subject,
    body: `Hello ${changed.name},\n\n${news}\n\n${closing}`,
  });
  await Promise.race([notice, sleep(NOTICE_WAIT_MS)]);
}

/**
 * One backup code: ten digits, five and five, as `12345-67890`. They are
 * printed or written down, and typed back at a desk, so they have no letter
 * to mistake for a digit and no case to get wrong. Ten digits are plenty
 * here: each try needs the password first, a challenge takes five tries, and
 * five wrong codes in a row lock the account.
 */
function backupCode(): string {
  const five = () => String(randomInt(100_000)).padStart(5, "0");
  return `${five()}-${five()}`;
}

/**
 * Whether this person's credential changed after `since`: a new password,
 * Brixa support resetting their two-step sign-in (sign-in-support.ts), or a
 * superadmin's email changed (superadmins.ts), which both write the same
 * time. A sign-in begun before then rests on what was there before, and gets
 * no session.
 */
async function passwordChangedSince(userId: string, since: Date): Promise<boolean> {
  const [credential] = await authDb
    .select({ changedAt: authSchema.account.updatedAt })
    .from(authSchema.account)
    .where(and(eq(authSchema.account.userId, userId), eq(authSchema.account.providerId, "credential")));
  return credential !== undefined && credential.changedAt > since;
}

/**
 * Whether this is still the person's address. Reads it under a share lock, so
 * a change of email under way (superadmins.ts) finishes first. One that starts
 * after this finds the reset link already saved, and deletes it.
 */
async function isStillTheirEmail(userId: string, email: string): Promise<boolean> {
  const [person] = await authDb
    .select({ email: authSchema.user.email })
    .from(authSchema.user)
    .where(eq(authSchema.user.id, userId))
    .for("share");
  return person?.email === email;
}

/**
 * Brixa's rules on top of the two-factor plugin's own.
 *
 * No computer is ever remembered: the computers at a desk are shared, so a
 * code is asked at every sign-in, and a request to skip it next time is
 * refused rather than ignored.
 *
 * A code's sign-in rests on the password checked at its password step, and
 * its challenge carries when that sign-in began. A code whose password has
 * changed since is refused before the plugin spends the challenge, as a
 * sign-in to start again. The time is also kept for the session hook below,
 * which refuses the session when a reset commits after the challenge is
 * spent; that rare race answers 500 (Better Auth's "failed to create
 * session"), with no session made.
 *
 * Reading the authenticator's secret back, renewing the backup codes,
 * turning two-step sign-in off and changing the password need a session a
 * code was given for (`twoFactorVerified`), whether or not the person has
 * an authenticator yet. Setting one up needs none of them, and a session's
 * flag never changes once it is made, so the check holds however the
 * request is timed against a setup finishing elsewhere.
 */
function twoFactorRules(): BetterAuthPlugin {
  return {
    id: "brixa-two-factor-rules",
    hooks: {
      before: [{
        matcher: context => NEEDS_A_CODE.has(context.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          const current = await getSessionFromCtx(ctx);
          if (current && (current.session as { twoFactorVerified?: boolean | null }).twoFactorVerified !== true) {
            throw new APIError("UNAUTHORIZED", {
              message: "Sign in with a code from your authenticator app first.",
              code: "TWO_FACTOR_CODE_REQUIRED",
            });
          }
        }),
      }, {
        matcher: context => isCodeCheck(context.path),
        handler: createAuthMiddleware(async (ctx) => {
          const body = ctx.body as { trustDevice?: unknown } | undefined;
          if (body?.trustDevice === true) {
            throw new APIError("BAD_REQUEST", {
              message: "This computer cannot be remembered: a code is asked at every sign-in.",
              code: "TRUST_DEVICE_NOT_ALLOWED",
            });
          }
          const basis = signInBasis.getStore();
          const cookie = ctx.context.createAuthCookie("two_factor");
          const challenge = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
          const found = challenge ? await ctx.context.internalAdapter.findVerificationValue(challenge) : null;
          if (!basis || !found)
            return;
          // Stamped with when its sign-in began (databaseHooks.verification).
          basis.checkedAt = found.createdAt;
          if (await passwordChangedSince(found.value, found.createdAt)) {
            throw new APIError("UNAUTHORIZED", {
              message: "The password changed after this sign-in began. Sign in again.",
              code: "INVALID_TWO_FACTOR_COOKIE",
            });
          }
        }),
      }],
    },
  };
}

/**
 * Email and password, for staff at a desk. Invite-only.
 *
 * There is no public sign-up: a hospital's staff are known to it, so an
 * account is created on the server for a specific person, and staff accounts
 * will come from an invitation by the facility admin (the onboarding slice).
 * An open sign-up endpoint would only hand strangers accounts with no
 * membership, and an address to squat on: `user.email` is UNIQUE.
 *
 * Phone OTP (the school SaaS keeps it dormant) is not ported: v1 has no
 * patient portal, and staff accounts all have an email address.
 *
 * Two-step sign-in (SPEC.md §2): after the password, a code from an
 * authenticator app, or one of ten printed backup codes, at every sign-in.
 * Nobody may skip it: until a person has set their authenticator up, their
 * session is good for setting it up and nothing else (middlewares/auth.ts).
 *
 * The adapter uses its own connection (`authDb`, role `hospital_auth`): the
 * only role that can read sessions and password hashes. The auth tables carry
 * no tenant policies, because identity is global and one person may hold
 * memberships at several facilities, so the role tenant handlers run as is
 * kept away from them.
 */
export const auth = betterAuth({
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  /*
   * The staff app runs at its own origin (APP_URL), not the API's. Better
   * Auth refuses a cookie-bearing request from any origin it does not trust,
   * which is its CSRF defence, so the app's origin is the one it adds.
   */
  trustedOrigins: [appOrigin],
  logger: { log: logForBetterAuth },
  /*
   * Better Auth's own rate limiter is off. create-app.ts limits every auth
   * route in Redis, shared by every instance, by the address the trusted
   * proxies report (middlewares/rate-limit.ts). Better Auth's counts in each
   * instance's memory, and allows three sign-ins or code checks in ten
   * seconds from one address: a hospital's staff share one, and a shift
   * change would trip it.
   */
  rateLimit: { enabled: false },
  advanced: {
    // Better Auth turns the origin check off by default under NODE_ENV=test.
    // Stated here so the suite tests the CSRF defence production runs.
    disableOriginCheck: false,
  },

  database: drizzleAdapter(authDb, {
    provider: "pg",
    schema: authSchema,
    // A reset spends its link, ends the sessions and writes the password together, or does none of it.
    transaction: true,
  }),

  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    /**
     * Required wherever mail can be sent, which is production (RESEND_* is
     * mandatory there): a person signs in only once their address is proven.
     * Off in dev and test only because there is no mail provider there.
     */
    requireEmailVerification: emailEnabled,
    minPasswordLength: 10,

    /*
     * A forgotten password, reset by email. Better Auth answers the request
     * with the same words whether or not the address has an account, and
     * RESET_REQUEST_ANSWER_MS makes it take the same time, so it tells nobody
     * who has one; the /api/auth rate limit covers it too. The link goes
     * straight to the staff app's reset page, as an invitation's does, and
     * works for an hour, once.
     *
     * No administrator resets someone else's password, and none ever sees a
     * reset link: an account can belong to several facilities, and one
     * facility's admin must not be able to take over its access at another.
     */
    resetPasswordTokenExpiresIn: 60 * 60,
    async sendResetPassword({ user: recipient, token }) {
      // Better Auth found the account by an address that may have changed since: the link would go to the old mailbox.
      if (!await isStillTheirEmail(recipient.id, recipient.email)) {
        await authDb.delete(authSchema.verification).where(eq(authSchema.verification.identifier, `reset-password:${token}`));
        return;
      }
      const link = new URL("/reset-password", env.APP_URL);
      link.searchParams.set("token", token);
      /*
       * Not awaited, so the provider's time never reaches the answer. The
       * answer is held to RESET_REQUEST_ANSWER_MS anyway, which gives the
       * send that long inside the request; a slower one finishes after it.
       * sendQuietly never rejects, so a failure goes only into the log.
       */
      void sendQuietly(recipient.id, "password reset link", {
        to: recipient.email,
        subject: "Reset your Brixa HMIS password",
        body: `Hello ${recipient.name},\n\n`
          + "Someone asked to reset the password for your Brixa HMIS account. Open this link to choose a new one:\n\n"
          + `${link.toString()}\n\n`
          + "The link works once, for one hour. If you did not ask for this, you can ignore it: your password stays as it is.",
      });
    },
    // A reset often follows "someone else may know my password", and the computers at a desk are shared.
    revokeSessionsOnPasswordReset: true,
    async onPasswordReset({ user: changed }) {
      logger.info({ userId: changed.id }, "Password reset");
      await noteSignInEvent({ event: "password_reset", userId: changed.id });
      /*
       * A sign-in waiting for its code began with the old password, so it
       * ends too, as a session would. Its challenge is a verification row
       * named `2fa-…` holding the person's id (the two-factor plugin's).
       */
      await authDb
        .delete(authSchema.verification)
        .where(and(eq(authSchema.verification.value, changed.id), like(authSchema.verification.identifier, "2fa-%")));
      await notify(
        changed,
        "password changed notice",
        "Your Brixa HMIS password was changed",
        "The password for your Brixa HMIS account was changed, and every device that was signed in has been signed out.",
      );
    },
  },

  hooks: {
    /*
     * A password changed by its owner is told to them, as a reset is
     * (onPasswordReset): Better Auth's /change-password calls no hook of its
     * own. This runs once it has answered, and only for a change made.
     */
    after: createAuthMiddleware(async (ctx) => {
      const changed = ctx.context.session?.user;
      if (ctx.path !== "/change-password" || isAPIError(ctx.context.returned) || !changed)
        return;
      await notify(
        changed,
        "password changed notice",
        "Your Brixa HMIS password was changed",
        "The password for your Brixa HMIS account was changed.",
      );
    }),
  },

  databaseHooks: {
    user: {
      update: {
        /*
         * Setting an authenticator up, or turning two-step sign-in off, is
         * told to the person as a password change is. The plugin sets the
         * flag on only once the first code from a new authenticator is
         * right, and off only through /two-factor/disable, which asks for
         * the password; turned off, the next thing the API asks of them is a
         * new authenticator.
         */
        async after(updated, ctx) {
          const enabled = (updated as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true;
          if (ctx?.path === "/two-factor/verify-totp" && enabled) {
            // For the sign-in log: the session this request now issues is the same person carrying on, not a sign-in.
            markEnrolled();
            await noteSignInEvent({ event: "two_factor_enabled", userId: updated.id });
            await notify(
              updated,
              "authenticator set up notice",
              "Two-step sign-in is set up on your Brixa HMIS account",
              "An authenticator app was set up for your Brixa HMIS account. From now on, signing in asks for a code from it.",
            );
          }
          else if (ctx?.path === "/two-factor/disable" && !enabled) {
            await noteSignInEvent({ event: "two_factor_disabled", userId: updated.id });
            await notify(
              updated,
              "two-step sign-in off notice",
              "Two-step sign-in was turned off on your Brixa HMIS account",
              "Two-step sign-in was turned off for your Brixa HMIS account. You will be asked to set up an authenticator app again before you can work.",
            );
          }
        },
      },
    },
    session: {
      delete: {
        // Signing out, for the sign-in log. Sessions also end by a reset or by expiring, which is not someone leaving.
        async after(ended, ctx) {
          if (ctx?.path === "/sign-out")
            await noteSignInEvent({ event: "signed_out", userId: ended.userId });
        },
      },
      create: {
        /*
         * Better Auth checks a password, slowly by design, and then creates
         * the session without looking at the password again. A sign-in that
         * checked the old password while a reset was committing would get a
         * session after the reset had signed everyone out. So a session is
         * refused when the password changed after the sign-in's password was
         * checked: a password sign-in then answers as for a wrong password.
         * With two-step sign-in the password step's session becomes the
         * challenge for a code, and the same check runs again when the code
         * makes the real session, against when the challenge was made
         * (twoFactorRules), since a reset can commit after the challenge is
         * spent; onPasswordReset ends the challenges not yet spent. One begun
         * after the change goes through.
         *
         * This narrows the race; it does not close it. The read below and
         * Better Auth's session insert are separate statements, so a reset
         * that commits between them still leaves an old-password session.
         * Closing it needs a lock or a credential version inside Better Auth,
         * where sign-in and reset could be ordered against each other.
         */
        async before(session, ctx) {
          const began = signInBasis.getStore()?.checkedAt;
          if (began && await passwordChangedSince(session.userId, began))
            return false;
          /*
           * Whether a code was given for this session. The person's flag
           * (`user.twoFactorEnabled`) says they have an authenticator, not
           * that this session was given a code: a session made by the
           * password alone before setup, or by a password sign-in still
           * running as setup finished, would otherwise count as signed in
           * with one (middlewares/auth.ts). A session the code routes make
           * was given one; one made from a session (a password change, two-
           * step sign-in turned off) keeps what that session had; any other
           * was not.
           */
          const verified = isCodeCheck(ctx?.path) || ctx?.context.session?.session.twoFactorVerified === true;
          // The sign-in's time counts from its password, not from the code, and
          // a session made from another (a password change, an authenticator
          // set up) ends when that one would have. Better Auth's own time
          // starts afresh at each, and is a day for `rememberMe: false`.
          const replaced = ctx?.context.session?.session.expiresAt.getTime();
          const ends = replaced ?? (began?.getTime() ?? Date.now()) + SIGN_IN_SECONDS * 1000;
          const expiresAt = new Date(Math.min(session.expiresAt.getTime(), ends));
          return { data: { ...session, expiresAt, twoFactorVerified: verified } };
        },
      },
    },
    verification: {
      create: {
        /*
         * A challenge for a code is stamped with when its sign-in began,
         * not when the plugin wrote it, so a reset that commits between the
         * password check and the challenge still ends that sign-in at its
         * code (twoFactorRules).
         */
        async before(verification, ctx) {
          const began = signInBasis.getStore()?.checkedAt;
          if (ctx?.path === "/sign-in/email" && began && verification.identifier.startsWith("2fa-"))
            return { data: { ...verification, createdAt: began } };
        },
      },
    },
  },

  emailVerification: {
    autoSignInAfterVerification: true,
    async sendVerificationEmail({ user: recipient, url }) {
      await sendEmail({
        to: recipient.email,
        subject: "Confirm your email address",
        body: `Confirm your email address to finish setting up your account:\n\n${url}\n\n`
          + "If you were not expecting this, you can ignore it.",
      });
    },
  },

  plugins: [
    twoFactor({
      issuer: "Brixa HMIS",
      // Five wrong codes in a row lock the account for fifteen minutes,
      // wherever they come from: reaching the code takes the password already.
      accountLockout: { maxFailedAttempts: 5, durationSeconds: 15 * 60 },
      backupCodeOptions: { customBackupCodesGenerate: () => Array.from({ length: 10 }, backupCode) },
    }),
    twoFactorRules(),
    // After the two-factor plugin, so it sees a password sign-in as the challenge the plugin made of it.
    signInLog(),
  ],

  session: {
    expiresIn: SIGN_IN_SECONDS,
    // It ends that long after the sign-in, not after the last use: on a shared computer the next person's work would keep it going.
    disableSessionRefresh: true,
    additionalFields: {
      // Set by databaseHooks.session: whether a code was given for this session.
      twoFactorVerified: { type: "boolean", required: false, defaultValue: false, input: false },
    },
  },

  user: {
    additionalFields: {
      role: {
        type: "string",
        defaultValue: "user",
        // Never settable from the client: privilege escalation otherwise.
        input: false,
      },
    },
  },
});

/** The advisory lock a change to one person's two-step sign-in runs under: Better Auth's routes, and Brixa support's reset. */
export function twoFactorChangeKey(userId: string): string {
  return `two-factor:${userId}`;
}

/**
 * One change to a person's two-step sign-in at a time (create-app.ts, on the
 * two-factor routes). The plugin confirms an authenticator by reading it,
 * checking the code against its secret, then marking it confirmed by its id;
 * a second setup in between would put a secret nobody checked in its place,
 * and the mark would confirm that one. Under a per-person advisory lock
 * (`withAdvisoryLock`), a second change while one runs is refused at once,
 * to be tried again, rather than queued: nothing waits, so no burst of
 * requests can tie up connections. A request with no session (a sign-in's
 * code) takes no lock.
 */
export const oneTwoFactorChangeAtATime: MiddlewareHandler = async (c, next) => {
  const current = await auth.api.getSession({ headers: c.req.raw.headers, query: { disableRefresh: true } });
  if (!current)
    return next();
  const locked = await withAdvisoryLock(twoFactorChangeKey(current.user.id), () => next());
  if (!locked.held) {
    return c.json(
      { message: "Another change to your two-step sign-in is under way. Try again in a moment.", code: "TWO_FACTOR_CHANGE_UNDER_WAY" },
      409,
    );
  }
};

export type Auth = typeof auth;
export type Session = Auth["$Infer"]["Session"];
