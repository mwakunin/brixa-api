import { desc, eq } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

import app from "@/app";
import db, { pool } from "@/db";
import { session, signInEvents, user, verification } from "@/db/schema";
import { developmentCode } from "@/dev/two-factor";
import { appOrigin, auth } from "@/lib/auth";
import { sentEmails } from "@/lib/email";
import { addMembership, cookieFrom, createTestAccount, makeFacility, nextEmail, nextIp, postJson, resetDb, signedInUser, signIn, TEST_PASSWORD, waitForBlockedBackend } from "@/test/helpers";

import { changeSuperadminEmail, endSuperadmin } from "./superadmins";

const NEW_PASSWORD = "a-brand-new-password";

function hospitals(headers: { cookie: string }) {
  return app.request("/superadmin/facilities", { headers: { ...headers, "x-forwarded-for": nextIp() } });
}

async function lastEvent() {
  const [{ event, userId, actorId, note }] = await db.select().from(signInEvents).orderBy(desc(signInEvents.at)).limit(1);
  return { event, userId, actorId, note };
}

const passwordSignIn = (email: string) => postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD }, { "x-forwarded-for": nextIp() });

describe("changing a superadmin's email", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("moves the account, its password and authenticator to the new address, signs it out, and tells both", async () => {
    const support = await signedInUser({ role: "superadmin" });
    const to = nextEmail();

    // Typed with capitals and a space: kept as Better Auth looks it up.
    const changed = await changeSuperadminEmail({ email: support.email.toUpperCase(), newEmail: ` ${to.toUpperCase()} ` });

    expect(changed).toEqual({ superadmins: [to], notTold: [] });
    expect((await hospitals(support.headers)).status).toBe(401);
    expect((await passwordSignIn(support.email)).status).toBe(401);
    // The same password, and a code from the same authenticator.
    expect((await hospitals(await signIn(to))).status).toBe(200);
    expect(sentEmails.filter(mail => mail.subject === "Your Brixa HMIS email was changed").map(mail => mail.to)).toEqual([support.email, to]);
    const [event] = await db.select().from(signInEvents).where(eq(signInEvents.event, "email_changed"));
    expect(event).toMatchObject({ userId: support.id, actorId: null, note: `${support.email} to ${to}` });
  });

  it("cancels a password reset link already sent to the old address", async () => {
    const support = await signedInUser({ role: "superadmin" });
    await postJson("/api/auth/request-password-reset", { email: support.email }, { "x-forwarded-for": nextIp(), "origin": appOrigin });
    const token = sentEmails.find(mail => mail.to === support.email && mail.subject.startsWith("Reset"))!.body.match(/token=([\w-]+)/)![1];

    await changeSuperadminEmail({ email: support.email, newEmail: nextEmail() });

    const reset = await postJson("/api/auth/reset-password", { token, newPassword: NEW_PASSWORD }, { "x-forwarded-for": nextIp(), "origin": appOrigin });
    expect(reset.status).toBe(400);
  });

  // It has found the account by its old address, and is about to send the link there.
  it("sends no link for a password reset asked for while the email is changing", async () => {
    const support = await signedInUser({ role: "superadmin" });
    const holder = await pool.connect();
    let asking: Promise<Response> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE \"user\" SET email = $1 WHERE id = $2", [nextEmail(), support.id]);
      await holder.query("DELETE FROM verification WHERE value = $1", [support.id]);
      const holderPid = Number((await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      asking = Promise.resolve(postJson("/api/auth/request-password-reset", { email: support.email }, { "x-forwarded-for": nextIp(), "origin": appOrigin }));
      expect(await waitForBlockedBackend(holderPid, 5000)).toBe(true);
      await holder.query("COMMIT");

      expect((await asking).status).toBe(200);
    }
    finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
      await asking?.catch(() => {});
    }
    expect(sentEmails.filter(mail => mail.to === support.email)).toEqual([]);
    expect(await db.select().from(verification).where(eq(verification.value, support.id))).toEqual([]);
  });

  // It has spent its challenge, and is about to make its session.
  it("refuses a session to a sign-in finishing as the email changes", async () => {
    const email = nextEmail();
    const support = await createTestAccount(email, "Brixa Support", "superadmin");
    const waiting = cookieFrom((await passwordSignIn(email)).headers.get("set-cookie")!);
    const { internalAdapter } = await auth.$context;
    const spend = internalAdapter.consumeVerificationValue.bind(internalAdapter);
    let changed: Awaited<ReturnType<typeof changeSuperadminEmail>> | undefined;
    const spy = vi.spyOn(internalAdapter, "consumeVerificationValue").mockImplementation(async (identifier) => {
      const spent = await spend(identifier);
      if (identifier.startsWith("2fa-") && !identifier.startsWith("2fa-attempts-") && !changed) {
        await sleep(5);
        changed = await changeSuperadminEmail({ email, newEmail: nextEmail() });
      }
      return spent;
    });

    const res = await postJson("/api/auth/two-factor/verify-totp", { code: await developmentCode() }, { "cookie": waiting, "origin": appOrigin, "x-forwarded-for": nextIp() });
    spy.mockRestore();

    expect(changed).toBeDefined();
    expect(res.ok).toBe(false);
    expect(await db.select().from(session).where(eq(session.userId, support.id))).toEqual([]);
  });

  it("refuses an address in use, the same address, and anyone who is not a superadmin, and changes nothing", async () => {
    const support = await signedInUser({ role: "superadmin" });
    const staff = await signedInUser();

    await expect(changeSuperadminEmail({ email: support.email, newEmail: staff.email })).rejects.toMatchObject({ code: "email_taken" });
    await expect(changeSuperadminEmail({ email: support.email, newEmail: support.email })).rejects.toMatchObject({ code: "same_email" });
    await expect(changeSuperadminEmail({ email: staff.email, newEmail: nextEmail() })).rejects.toMatchObject({ code: "not_found" });

    expect((await hospitals(support.headers)).status).toBe(200);
    expect(await db.select().from(session).where(eq(session.userId, staff.id))).toHaveLength(1);
  });
});

describe("turning a superadmin off", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("signs them out and refuses them the hospitals, with why in the log, and leaves the others", async () => {
    const leaving = await signedInUser({ role: "superadmin" });
    const staying = await signedInUser({ role: "superadmin" });

    const ended = await endSuperadmin({ email: leaving.email, reason: "Left Brixa" });

    expect(ended).toEqual({ superadmins: [staying.email], notTold: [] });
    expect(await lastEvent()).toEqual({ event: "superadmin_ended", userId: leaving.id, actorId: null, note: "Left Brixa" });
    expect((await hospitals(leaving.headers)).status).toBe(401);
    expect((await hospitals(await signIn(leaving.email))).status).toBe(403);
    expect((await hospitals(staying.headers)).status).toBe(200);
    expect(sentEmails.at(-1)).toMatchObject({ to: leaving.email, subject: "You are no longer a Brixa HMIS superadmin" });
  });

  it("leaves their work at a hospital as it was", async () => {
    const leaving = await signedInUser({ role: "superadmin" });
    await signedInUser({ role: "superadmin" });
    const facility = await makeFacility();
    await addMembership(leaving.id, facility.id, ["cashier"]);

    await endSuperadmin({ email: leaving.email, reason: "Left Brixa" });

    const mine = await app.request("/me/facilities", { headers: { ...await signIn(leaving.email), "x-forwarded-for": nextIp() } });
    expect((await mine.json()).facilities).toMatchObject([{ id: facility.id, roles: ["cashier"] }]);
  });

  it("never ends the last one, even when two are ended at once", async () => {
    const one = await signedInUser({ role: "superadmin" });
    const two = await signedInUser({ role: "superadmin" });

    const both = await Promise.allSettled([one, two].map(({ email }) => endSuperadmin({ email, reason: "Left Brixa" })));

    expect(both.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "only_one" } });
    expect(await db.select().from(user).where(eq(user.role, "superadmin"))).toHaveLength(1);
  });

  it("refuses anyone who is not a superadmin", async () => {
    await signedInUser({ role: "superadmin" });
    const staff = await signedInUser();
    await expect(endSuperadmin({ email: staff.email, reason: "Left Brixa" })).rejects.toMatchObject({ code: "not_found" });
  });
});
