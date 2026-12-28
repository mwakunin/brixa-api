import { and, asc, eq } from "drizzle-orm";

import type { AppDb } from "@/db";

import db from "@/db";
import { account, session, user, verification } from "@/db/schema";

import { isUniqueViolation } from "./db-errors";
import { sendEmail } from "./email";
import { summarizeError } from "./error-summary";
import { logger } from "./logger";
import { recordSignInEvent } from "./sign-in-log";

/**
 * Looking after Brixa support's own accounts, from the server's command line
 * alone (src/cli/change-superadmin-email.ts, src/cli/end-superadmin.ts): no
 * route does either, so a superadmin's stolen session cannot lock the others
 * out. On the owner connection, each change with its event in the sign-in
 * log. The log names no actor: whoever holds the server ran it.
 */

export class SuperadminError extends Error {
  constructor(readonly code: "not_found" | "same_email" | "email_taken" | "only_one") {
    super({
      not_found: "No superadmin has that email",
      same_email: "That is already their email",
      email_taken: "Another account has the new email",
      only_one: "This is the only superadmin. Create another first, or nobody could add hospitals.",
    }[code]);
    this.name = "SuperadminError";
  }
}

export interface SuperadminChanged {
  /** Every superadmin's email, once it is done. */
  superadmins: string[];
  /** The addresses whose notice could not be sent. The change is done all the same. */
  notTold: string[];
}

/** Every superadmin, locked in one order, so two commands at once cannot end the last two. */
function lockSuperadmins(tx: AppDb) {
  return tx.select({ id: user.id, name: user.name, email: user.email }).from(user).where(eq(user.role, "superadmin")).orderBy(asc(user.id)).for("update");
}

/** Sends each notice and waits for it: the command ends the process next. Gives the addresses that were not told. */
async function tell(name: string, addresses: string[], subject: string, news: string): Promise<string[]> {
  const notTold: string[] = [];
  for (const to of addresses) {
    try {
      await sendEmail({ to, subject, body: `Hello ${name},\n\n${news}\n\nIf you did not expect this, tell Brixa support straight away.` });
    }
    catch (err) {
      logger.error({ error: summarizeError(err) }, "Could not send a superadmin's notice");
      notTold.push(to);
    }
  }
  return notTold;
}

/**
 * Moves a superadmin to another email, keeping the account, its password and
 * its authenticator. Every session ends, and so does every sign-in waiting
 * for a code and every password reset link, which went to the old mailbox
 * and would still work for an hour. Both addresses are told, and one whose
 * notice could not be sent is named in what this returns.
 */
export async function changeSuperadminEmail(input: { email: string; newEmail: string }): Promise<SuperadminChanged> {
  const from = input.email.trim().toLowerCase();
  const to = input.newEmail.trim().toLowerCase();

  const { name, superadmins } = await db.transaction(async (tx) => {
    const all = await lockSuperadmins(tx);
    const person = all.find(one => one.email === from);
    if (!person)
      throw new SuperadminError("not_found");
    if (from === to)
      throw new SuperadminError("same_email");
    // Whoever runs this vouches for the address, as when creating the account.
    await tx.update(user).set({ email: to, emailVerified: true }).where(eq(user.id, person.id));
    await tx.delete(session).where(eq(session.userId, person.id));
    await tx.delete(verification).where(eq(verification.value, person.id));
    // A fence for a sign-in already under way: like a password change, this time refuses it a session (lib/auth.ts).
    await tx.update(account).set({ updatedAt: new Date() }).where(and(eq(account.userId, person.id), eq(account.providerId, "credential")));
    await recordSignInEvent({ event: "email_changed", userId: person.id, note: `${from} to ${to}` }, tx);
    return { name: person.name, superadmins: all.map(one => (one.id === person.id ? to : one.email)) };
  }).catch((err: unknown) => {
    throw isUniqueViolation(err) ? new SuperadminError("email_taken") : err;
  });

  const notTold = await tell(name, [from, to], "Your Brixa HMIS email was changed", `Your Brixa HMIS account now signs in as ${to}, not ${from}. Your password and authenticator app are the same. Every device that was signed in has been signed out.`);
  return { superadmins, notTold };
}

/**
 * Ends someone's time as a superadmin. The account stays, for what the logs
 * recorded to name, as an ordinary one: someone who also works at a hospital
 * goes on working there. Every session ends. Never the last superadmin.
 */
export async function endSuperadmin(input: { email: string; reason: string }): Promise<SuperadminChanged> {
  const email = input.email.trim().toLowerCase();

  const { name, superadmins } = await db.transaction(async (tx) => {
    const all = await lockSuperadmins(tx);
    const person = all.find(one => one.email === email);
    if (!person)
      throw new SuperadminError("not_found");
    if (all.length === 1)
      throw new SuperadminError("only_one");
    await tx.update(user).set({ role: "user" }).where(eq(user.id, person.id));
    await tx.delete(session).where(eq(session.userId, person.id));
    await recordSignInEvent({ event: "superadmin_ended", userId: person.id, note: input.reason }, tx);
    return { name: person.name, superadmins: all.filter(one => one.id !== person.id).map(one => one.email) };
  });

  const notTold = await tell(name, [email], "You are no longer a Brixa HMIS superadmin", "Your Brixa HMIS account can no longer add hospitals or give Brixa support, and every device that was signed in has been signed out. If you also work at a hospital on Brixa, sign in again to go on working there.");
  return { superadmins, notTold };
}
