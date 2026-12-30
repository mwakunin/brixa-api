import type { Context, MiddlewareHandler } from "hono";

import { createMiddleware } from "hono/factory";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { Session } from "@/lib/auth";
import type { ClinicalRole } from "@/lib/professions";
import type { StandInEntity } from "@/lib/stand-ins";
import type { AppBindings, Membership, MembershipRole, TenantBindings, UserRole } from "@/lib/types";

import { auth } from "@/lib/auth";
import { businessDate, printedDate } from "@/lib/dates";
import { recordStandInAct, standInFor } from "@/lib/stand-ins";

/**
 * A session made by the password alone, for someone who has an
 * authenticator: before setup, or by a sign-in still running as setup
 * finished. It counts for nothing (`twoFactorVerified`, lib/auth.ts).
 */
function passwordOnly(session: Session): boolean {
  return session.user.twoFactorEnabled === true && session.session.twoFactorVerified !== true;
}

/**
 * The routes of Better Auth staff sign in with, and all that is served of it
 * (create-app.ts). It brings many more, open to anyone signed in unless each
 * is turned off: `/update-user` let any member of staff take another's name,
 * which prints on receipts and records. So a route is closed until it is
 * named here, and one a later version adds stays closed.
 */
const STAFF_AUTH_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/auth/get-session",
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "POST /api/auth/change-password",
  "POST /api/auth/request-password-reset",
  "POST /api/auth/reset-password",
  "POST /api/auth/two-factor/enable",
  "POST /api/auth/two-factor/disable",
  "POST /api/auth/two-factor/get-totp-uri",
  "POST /api/auth/two-factor/generate-backup-codes",
  "POST /api/auth/two-factor/verify-totp",
  "POST /api/auth/two-factor/verify-backup-code",
]);

/** Answers any other route of Better Auth's as one that does not exist. */
export const staffAuthRoutesOnly = createMiddleware<AppBindings>(async (c, next) => {
  if (!STAFF_AUTH_ROUTES.has(`${c.req.method} ${c.req.path}`))
    return c.notFound();
  await next();
});

async function endSession(session: Session): Promise<void> {
  await (await auth.$context).internalAdapter.deleteSession(session.session.token);
}

/**
 * Ends a session made by the password alone, for someone who has an
 * authenticator, before any of Better Auth's routes sees it (create-app.ts).
 * Those routes run ahead of `withSession`, and several take a session and
 * the password: reading the authenticator's secret back, turning two-step
 * sign-in off, renewing the backup codes. With the session gone, each
 * answers as for someone signed out, get-session says so too, and signing in
 * asks for a code.
 */
export const endPasswordOnlySessions = createMiddleware<AppBindings>(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers, query: { disableRefresh: true } });
  if (session && passwordOnly(session))
    await endSession(session);

  await next();
});

/**
 * Resolves the Better Auth session (if any) onto the context. Always runs and
 * never rejects: routes decide whether a session is required.
 *
 * Every member of staff signs in with a code from an authenticator app
 * (SPEC.md §2). Someone who has signed in with a password but not yet set one
 * up has a session, and it is good for Better Auth's own routes alone, which
 * are mounted ahead of this: setting the authenticator up, signing out. Here
 * they count as not signed in, so no route can act as them by forgetting to
 * check, and the refusal says what to do (`notSignedIn`).
 *
 * Once a person has an authenticator, only a session a code was given for
 * counts (`twoFactorVerified`, lib/auth.ts). Any other of theirs was made by
 * the password alone, before setup or while it finished: it is ended here,
 * and the request is answered as from someone signed out, who signs in again
 * with a code.
 */
export const withSession = createMiddleware<AppBindings>(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  const enrolled = session?.user.twoFactorEnabled === true;
  const ready = enrolled && !passwordOnly(session);
  if (session && enrolled && !ready)
    await endSession(session);

  c.set("user", ready ? session.user : null);
  c.set("session", ready ? session.session : null);
  c.set("twoFactorSetupPending", session !== null && !enrolled);

  await next();
});

/**
 * The answer to a request that needs someone signed in and has nobody: 401,
 * or for a person still to set up their authenticator, 403 with
 * `two_factor_setup_required`, which sends the staff app to its setup screen.
 */
export function notSignedIn<E extends AppBindings>(c: Context<E>): Response {
  if (c.var.twoFactorSetupPending) {
    return c.json(
      { message: "Set up two-step sign-in before you start work.", code: "two_factor_setup_required" },
      HttpStatusCodes.FORBIDDEN,
    );
  }
  return c.json({ message: HttpStatusPhrases.UNAUTHORIZED }, HttpStatusCodes.UNAUTHORIZED);
}

/** Rejects anyone without a valid session. */
export const requireAuth = createMiddleware<AppBindings>(async (c, next) => {
  if (!c.var.user)
    return notSignedIn(c);

  await next();
});

/**
 * Rejects anyone whose PLATFORM role isn't in `allowed`: in practice, the
 * superadmin plane and nothing else. Inside a facility, use
 * `requireMembershipRole`; the global role cannot say "cashier at this
 * hospital".
 */
export function requireRole(...allowed: UserRole[]): MiddlewareHandler<AppBindings> {
  return createMiddleware<AppBindings>(async (c, next) => {
    const user = c.var.user;

    if (!user)
      return notSignedIn(c);

    if (!allowed.includes(user.role as UserRole)) {
      return c.json(
        { message: HttpStatusPhrases.FORBIDDEN },
        HttpStatusCodes.FORBIDDEN,
      );
    }

    await next();
  });
}

/**
 * Rejects anyone who holds none of `allowed` at the facility being addressed.
 *
 * Roles are a set: a doctor who is also the facility admin holds both, so this
 * asks whether the two sets intersect. `withFacility` has already refused a
 * caller with no membership here (404), so reaching this guard means the
 * caller is a member and an honest 403 reveals nothing.
 */
export function requireMembershipRole(...allowed: MembershipRole[]): MiddlewareHandler<TenantBindings> {
  return createMiddleware<TenantBindings>(async (c, next) => {
    if (!holdsAnyOf(c.var.membership, allowed))
      return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

    await next();
  });
}

/**
 * `requireMembershipRole`, or a stand-in today for one of these roles (gap
 * 47): for the lists a stand-in reads to decide, such as a price change's
 * lines.
 */
export function requireRoleOrStandIn(...allowed: MembershipRole[]): MiddlewareHandler<TenantBindings> {
  return createMiddleware<TenantBindings>(async (c, next) => {
    const membership = c.var.membership;
    if (!membership.roles.some(role => allowed.includes(role)) && !(await standInFor(c.var.db, membership.id, allowed)))
      return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

    await next();
  });
}

/**
 * For deciding a request in Approvals: `requireMembershipRole` over these
 * roles, or a stand-in for one of them today (gap 47). A stand-in's decision
 * that stands is kept with the request decided, the route's `{id}`, so
 * Approvals can say who stood in.
 */
export function requireApprover(entityType: StandInEntity, ...allowed: MembershipRole[]): MiddlewareHandler<TenantBindings> {
  return createMiddleware<TenantBindings>(async (c, next) => {
    const membership = c.var.membership;
    if (membership.roles.some(role => allowed.includes(role))) {
      await next();
      return;
    }
    const standIn = await standInFor(c.var.db, membership.id, allowed);
    if (!standIn)
      return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

    await next();
    if (c.res.status < 400)
      await recordStandInAct(c.var.db, c.var.facility.id, standIn.id, entityType, c.req.param("id")!);
  });
}

/**
 * For a clinical act (rule 25): `requireMembershipRole` over clinical roles
 * only, and a practising licence still valid on today's Kenyan date. A
 * licence is valid through its last day.
 *
 * The refusal says why in plain words and who can help (SPEC.md §7.9), with
 * `licence_expired` as its code. Only clinical roles may be listed, so an
 * admin who is also a doctor acts clinically on their licence, never on
 * their admin role.
 */
export function requireClinicalRole(...allowed: ClinicalRole[]): MiddlewareHandler<TenantBindings> {
  return createMiddleware<TenantBindings>(async (c, next) => {
    const membership = c.var.membership;
    if (!holdsAnyOf(membership, allowed))
      return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

    const expiresOn = membership.licenceExpiresOn;
    if (!expiresOn || expiresOn < businessDate()) {
      const lapsed = expiresOn
        ? `Your practising licence on record expired on ${printedDate(expiresOn)}.`
        : "No practising licence is on record for you.";
      return c.json(
        { message: `${lapsed} Ask the facility admin to record your current licence.`, code: "licence_expired" },
        HttpStatusCodes.FORBIDDEN,
      );
    }

    await next();
  });
}

function holdsAnyOf(membership: Membership | undefined, allowed: readonly MembershipRole[]): membership is Membership {
  return (membership?.roles ?? []).some(role => allowed.includes(role));
}
