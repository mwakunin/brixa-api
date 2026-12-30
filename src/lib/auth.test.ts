import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "@/app";
import db, { authDb } from "@/db";
import { session, signInEvents, user } from "@/db/schema";
import { developmentCode } from "@/dev/two-factor";
import { AccountExistsError, createAccount, discardAccount } from "@/lib/accounts";
import { appOrigin, auth, logForBetterAuth, RESET_REQUEST_ANSWER_MS } from "@/lib/auth";
import { sentEmails } from "@/lib/email";
import { logger } from "@/lib/logger";
import { cookieFrom, createTestAccount, nextEmail, nextIp, postJson, resetDb, signIn, TEST_PASSWORD } from "@/test/helpers";

/**
 * Accounts are invite-only (lib/auth.ts): a hospital's staff are known to it,
 * so nobody may create an account by visiting the sign-up endpoint.
 */
describe("accounts", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("refuses public sign-up and creates no user", async () => {
    const res = await postJson("/api/auth/sign-up/email", {
      email: nextEmail(),
      password: "correct-horse-battery",
      name: "Stranger",
    });

    expect(res.status).toBe(404);
    expect(await db.select().from(user)).toEqual([]);
  });

  // Better Auth lets anyone signed in change their own name, which prints on receipts and records.
  it("serves none of Better Auth's other routes, so nobody can take another's name", async () => {
    const email = nextEmail();
    const { id } = await createTestAccount(email, "Achieng Odhiambo");
    const headers = { ...await signIn(email), origin: appOrigin };

    for (const [path, body] of [
      ["update-user", { name: "Dr. Somebody Else" }],
      ["update-user/", { name: "Dr. Somebody Else" }],
      ["update%2Duser", { name: "Dr. Somebody Else" }],
      ["change-email", { newEmail: nextEmail() }],
      ["delete-user", { password: TEST_PASSWORD }],
      ["revoke-sessions", {}],
      ["two-factor/send-otp", {}],
    ] as const) {
      expect((await postJson(`/api/auth/${path}`, body, headers)).status, path).toBe(404);
    }
    expect((await app.request("/api/auth/list-sessions", { headers: { ...headers, "x-forwarded-for": nextIp() } })).status).toBe(404);

    const [kept] = await db.select().from(user).where(eq(user.id, id));
    expect(kept).toMatchObject({ name: "Achieng Odhiambo", email });
  });

  describe("a sign-in", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const HOUR = 3_600_000;
    const mine = (headers: { cookie: string }) => app.request("/me/facilities", { headers });
    const signedInFor = async (userId: string) => {
      const rows = await db.select().from(session).where(eq(session.userId, userId));
      expect(rows).toHaveLength(1);
      return (rows[0].expiresAt.getTime() - Date.now()) / HOUR;
    };

    it("lasts 12 hours from its start, however much it is used", async () => {
      const email = nextEmail();
      const { id } = await createTestAccount(email);
      const headers = await signIn(email);
      expect(await signedInFor(id)).toBeCloseTo(12, 1);

      // An hour from its end, in use: Better Auth would otherwise start its time again.
      await db.update(session).set({ createdAt: new Date(Date.now() - 11 * HOUR), updatedAt: new Date(Date.now() - 11 * HOUR), expiresAt: new Date(Date.now() + HOUR) }).where(eq(session.userId, id));
      expect((await mine(headers)).status).toBe(200);
      expect(await signedInFor(id)).toBeCloseTo(1, 1);

      await db.update(session).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(session.userId, id));
      expect((await mine(headers)).status).toBe(401);
    });

    it("lasts no longer when asked not to be remembered, which Better Auth gives a day", async () => {
      const email = nextEmail();
      const { id } = await createTestAccount(email);
      const password = await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD, rememberMe: false });
      const code = await postJson("/api/auth/two-factor/verify-totp", { code: await developmentCode() }, { cookie: cookieFrom(password.headers.get("set-cookie")!), origin: appOrigin });

      expect(code.status).toBe(200);
      expect(await signedInFor(id)).toBeCloseTo(12, 1);
    });

    it("counts from the password, however long the code took", async () => {
      const email = nextEmail();
      const { id } = await createTestAccount(email);
      const password = await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60_000 });
      const code = await postJson("/api/auth/two-factor/verify-totp", { code: await developmentCode() }, { cookie: cookieFrom(password.headers.get("set-cookie")!), origin: appOrigin });

      expect(code.status).toBe(200);
      expect(await signedInFor(id)).toBeCloseTo(11.9, 2);
    });

    it("lasts no longer for changing the password, which makes a new session", async () => {
      const email = nextEmail();
      const { id } = await createTestAccount(email);
      const headers = { ...await signIn(email), origin: appOrigin };
      await db.update(session).set({ expiresAt: new Date(Date.now() + HOUR) }).where(eq(session.userId, id));
      const [before] = await db.select().from(session).where(eq(session.userId, id));

      const changed = await postJson("/api/auth/change-password", { currentPassword: TEST_PASSWORD, newPassword: "a-brand-new-password", revokeOtherSessions: true }, headers);

      expect(changed.status).toBe(200);
      const [after] = await db.select().from(session).where(eq(session.userId, id));
      expect(after.id).not.toBe(before.id);
      expect(await signedInFor(id)).toBeCloseTo(1, 1);
    });

    it("starts its time again when they sign in again, over one near its end", async () => {
      const email = nextEmail();
      const { id } = await createTestAccount(email);
      const old = await signIn(email);
      await db.update(session).set({ expiresAt: new Date(Date.now() + HOUR) }).where(eq(session.userId, id));
      const [before] = await db.select().from(session).where(eq(session.userId, id));

      // The browser still holds the old session's cookie, until the password step takes it away.
      const password = await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD }, { ...old, origin: appOrigin });
      const code = await postJson("/api/auth/two-factor/verify-totp", { code: await developmentCode() }, { cookie: cookieFrom(password.headers.get("set-cookie")!), origin: appOrigin });

      expect(code.status).toBe(200);
      const made = (await db.select().from(session).where(eq(session.userId, id))).filter(s => s.id !== before.id);
      expect(made).toHaveLength(1);
      expect((made[0].expiresAt.getTime() - Date.now()) / HOUR).toBeCloseTo(12, 1);
    });

    it("has a cookie that ends with it", async () => {
      const email = nextEmail();
      await createTestAccount(email);
      const password = await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD });
      const code = await postJson("/api/auth/two-factor/verify-totp", { code: await developmentCode() }, { cookie: cookieFrom(password.headers.get("set-cookie")!), origin: appOrigin });

      expect(code.headers.get("set-cookie")).toMatch(/session_token=[^;]+; Max-Age=43200;/);
    });
  });

  it("signs in an account created on the server", async () => {
    const email = nextEmail();
    const created = await createTestAccount(email);

    // The password, then the code (lib/two-factor.test.ts).
    const { cookie } = await signIn(email);

    const session = await app.request("/api/auth/get-session", { headers: { cookie, "x-forwarded-for": nextIp() } });
    expect((await session.json()).user.id).toBe(created.id);
  });

  it("finishes an account a failed run left without a password, instead of colliding with it", async () => {
    const email = nextEmail();
    // What a run that died between its two writes leaves behind.
    const context = await auth.$context;
    await context.internalAdapter.createUser({ email, name: "Half Made", emailVerified: true }, { method: "admin" });

    await createTestAccount(email);

    const res = await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    // A finished account is not made twice.
    await expect(createTestAccount(email)).rejects.toBeInstanceOf(AccountExistsError);
  });

  it("refuses a wrong password", async () => {
    const email = nextEmail();
    await createTestAccount(email);

    const res = await postJson("/api/auth/sign-in/email", { email, password: "not-the-password" });

    expect(res.status).toBe(401);
  });

  /*
   * An acceptance that failed removes the account it made (lib/invitations.ts).
   * A sign-in tried on the address in that moment is in the sign-in log,
   * which keeps its rows, so the account itself stays; its password goes.
   */
  it("takes the password from a discarded account even when the sign-in log keeps the account", async () => {
    const email = nextEmail();
    const made = await createAccount({ email, name: "Wanjiru Kamau", password: TEST_PASSWORD });
    await authDb.insert(signInEvents).values({ event: "password_failed", factor: "password", userId: made.id });

    await discardAccount(made.id);

    expect((await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD })).status).toBe(401);
    expect(await db.select({ id: user.id }).from(user).where(eq(user.email, email))).toEqual([{ id: made.id }]);
  });
});

/**
 * A password changed by its owner is told to them by email, as a reset is
 * (lib/auth.ts): Better Auth's own route sends nothing.
 */
describe("changing a password", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("tells the person, and sends nothing for a change refused", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    const { cookie } = await signIn(email);
    const headers = { cookie, origin: appOrigin };
    const notices = () => sentEmails.filter(m => m.to === email && m.subject === "Your Brixa HMIS password was changed");

    const refused = await postJson("/api/auth/change-password", { currentPassword: "not-the-password", newPassword: "a-brand-new-password" }, headers);
    expect(refused.status).toBe(400);
    expect(notices()).toHaveLength(0);

    const changed = await postJson("/api/auth/change-password", { currentPassword: TEST_PASSWORD, newPassword: "a-brand-new-password" }, headers);

    expect(changed.status).toBe(200);
    expect(notices()).toHaveLength(1);
    expect(notices()[0].body).toContain("tell your administrator");
  });
});

/**
 * A forgotten password is reset by email (lib/auth.ts): the link goes to the
 * staff app, works for an hour and once, and resetting ends every session.
 */
describe("resetting a forgotten password", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const NEW_PASSWORD = "a-brand-new-password";

  function requestReset(email: string) {
    return postJson("/api/auth/request-password-reset", { email });
  }

  /** The link in the last email sent. */
  function lastLink(): URL {
    const found = sentEmails.at(-1)?.body.match(/https?:\/\/\S+/);
    if (!found)
      throw new Error("no link was emailed");
    return new URL(found[0]);
  }

  it("emails a link to the staff app's reset page, which works for an hour", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    const asked = Date.now();

    const res = await requestReset(email);

    expect(res.status).toBe(200);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].to).toBe(email);
    const link = lastLink();
    expect(link.origin).toBe(appOrigin);
    expect(link.pathname).toBe("/reset-password");
    const context = await auth.$context;
    const stored = await context.internalAdapter.findVerificationValue(`reset-password:${link.searchParams.get("token")}`);
    const lasts = stored!.expiresAt.getTime() - asked;
    expect(lasts).toBeGreaterThan(59 * 60_000);
    expect(lasts).toBeLessThanOrEqual(61 * 60_000);
  });

  it("answers an address with no account exactly as one with an account, and sends nothing", async () => {
    const known = nextEmail();
    await createTestAccount(known);
    const forKnown = await requestReset(known);
    sentEmails.length = 0;

    const forUnknown = await requestReset(nextEmail());

    expect(forUnknown.status).toBe(forKnown.status);
    expect(await forUnknown.json()).toEqual(await forKnown.json());
    expect(sentEmails).toEqual([]);
  });

  it("takes the same fixed time to answer either, so the wait does not tell who has an account", async () => {
    const known = nextEmail();
    await createTestAccount(known);

    for (const email of [known, nextEmail()]) {
      const asked = performance.now();
      await requestReset(email);
      // A timer may fire a millisecond early.
      expect(performance.now() - asked, email).toBeGreaterThanOrEqual(RESET_REQUEST_ANSWER_MS - 2);
    }
  });

  it("refuses a request over the rate limit at once, since a refusal says nothing about the address", async () => {
    const oneAddress = { "x-forwarded-for": "10.77.0.1" };
    await Promise.all(Array.from({ length: 10 }, () => postJson("/api/auth/request-password-reset", { email: nextEmail() }, oneAddress)));

    const asked = performance.now();
    const refused = await postJson("/api/auth/request-password-reset", { email: nextEmail() }, oneAddress);

    expect(refused.status).toBe(429);
    expect(performance.now() - asked).toBeLessThan(RESET_REQUEST_ANSWER_MS / 2);
  });

  it("sets the new password, ends every session the person had, and tells them", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    const elsewhere = await signIn(email);
    await requestReset(email);

    const res = await postJson("/api/auth/reset-password", { token: lastLink().searchParams.get("token"), newPassword: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect((await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD })).status).toBe(401);
    expect((await postJson("/api/auth/sign-in/email", { email, password: NEW_PASSWORD })).status).toBe(200);
    const session = await app.request("/api/auth/get-session", { headers: { "cookie": elsewhere.cookie, "x-forwarded-for": nextIp() } });
    expect(await session.json()).toBeNull();
    expect(sentEmails.at(-1)).toMatchObject({ to: email, subject: "Your Brixa HMIS password was changed" });
    expect(sentEmails.at(-1)!.body).toContain("tell your administrator");
  });

  it("refuses a link that has been used", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    await requestReset(email);
    const token = lastLink().searchParams.get("token");
    await postJson("/api/auth/reset-password", { token, newPassword: NEW_PASSWORD });

    const again = await postJson("/api/auth/reset-password", { token, newPassword: "yet-another-password" });

    expect(again.status).toBe(400);
    expect((await again.json()).code).toBe("INVALID_TOKEN");
    expect((await postJson("/api/auth/sign-in/email", { email, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("lets only one of two resets sent at once with the same link through", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    await requestReset(email);
    const token = lastLink().searchParams.get("token");
    const passwords = ["first-new-password", "second-new-password"];

    const answers = await Promise.all(passwords.map(newPassword => postJson("/api/auth/reset-password", { token, newPassword })));

    expect(answers.map(a => a.status).sort()).toEqual([200, 400]);
    const [won, lost] = answers[0].status === 200 ? passwords : [...passwords].reverse();
    expect((await postJson("/api/auth/sign-in/email", { email, password: won })).status).toBe(200);
    expect((await postJson("/api/auth/sign-in/email", { email, password: lost })).status).toBe(401);
  });

  /*
   * A sign-in reads the stored password, checks it (slowly, by design), then
   * creates a session. One that read the old password just before a reset
   * committed would create its session after the reset had signed everyone
   * out. The race cannot be timed reliably here, so the sign-in's clock is
   * set back instead: to the API, it began before the password changed.
   */
  it("refuses a session to a sign-in that began before the password changed", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    await requestReset(email);
    await postJson("/api/auth/reset-password", { token: lastLink().searchParams.get("token"), newPassword: NEW_PASSWORD });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - 5_000);
    const begunBefore = await postJson("/api/auth/sign-in/email", { email, password: NEW_PASSWORD });
    vi.useRealTimers();

    expect(begunBefore.status).toBe(401);
    expect(begunBefore.headers.get("set-cookie") ?? "").not.toContain("session_token");
    // One begun now, after the change, signs in.
    expect((await postJson("/api/auth/sign-in/email", { email, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("refuses a link after its hour, leaving the password and the person's sessions as they were", async () => {
    const email = nextEmail();
    await createTestAccount(email);
    const signedIn = await signIn(email);
    await requestReset(email);
    const token = lastLink().searchParams.get("token");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    const late = await postJson("/api/auth/reset-password", { token, newPassword: NEW_PASSWORD });
    vi.useRealTimers();

    expect(late.status).toBe(400);
    expect((await late.json()).code).toBe("INVALID_TOKEN");
    expect((await postJson("/api/auth/sign-in/email", { email, password: TEST_PASSWORD })).status).toBe(200);
    const session = await app.request("/api/auth/get-session", { headers: { "cookie": signedIn.cookie, "x-forwarded-for": nextIp() } });
    expect(await session.json()).not.toBeNull();
  });
});

/**
 * Better Auth logs an unexpected error whole, and a database error's message
 * carries its SQL parameters: a reset token, an address. Its log lines go
 * through the process's logger, cut as errorLine cuts them (rule 10).
 */
describe("the log lines Better Auth writes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const failedLookup = "Failed query: select \"value\" from \"verification\" where \"identifier\" = $1\nparams: reset-password:secret-token-123";

  it("keep a database error's first line and drop its parameters", () => {
    const written = vi.spyOn(logger, "error").mockImplementation(() => {});

    logForBetterAuth("error", "Error", new Error(failedLookup));
    logForBetterAuth("error", failedLookup);

    const lines = JSON.stringify(written.mock.calls);
    expect(lines).toContain("Failed query: select");
    expect(lines).not.toContain("secret-token-123");
  });

  it("are where Better Auth writes", async () => {
    const written = vi.spyOn(logger, "warn").mockImplementation(() => {});
    await resetDb();
    const email = nextEmail();
    await createTestAccount(email);

    await postJson("/api/auth/sign-in/email", { email, password: "not-the-password" });

    expect(written).toHaveBeenCalledWith({ source: "better-auth" }, "Invalid password");
  });
});
