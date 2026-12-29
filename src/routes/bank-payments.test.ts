import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppDb } from "@/db";
import type { Hospital, Person } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, bankPaymentChecks, paymentReferenceAllowances, payments, user } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { allowCodeAgain } from "@/lib/bank-payments";
import { recordPayment } from "@/lib/payments";
import { backendPid, resetDb, waitForBlockedBackend } from "@/test/helpers";
import { at, call, hospital } from "@/test/hospital";

/** Bank transfers: a code pays once, and finance looks for each on the bank's statement. */

const CODE = "TLK4XY7Z9A";
let h: Hospital;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
});

async function refusal(res: Response) {
  return [res.status, (await res.json()).code];
}

/** A bank transfer from a new patient, by the cashier unless another is named. */
async function pay(body: Record<string, unknown> = {}, as: Person = h.cashier) {
  return call("POST", "/payments", h.facility.id, as, { patientId: await h.patient(), method: "bank", amountCents: 200_000, reference: CODE, ...body });
}
async function taken(body: Record<string, unknown> = {}, as: Person = h.cashier) {
  const res = await pay(body, as);
  expect(res.status).toBe(201);
  return res.json();
}
const allow = (id: string, as: Person = h.finance, reason = "One transfer for two children") => call("POST", `/payments/${id}/code-allowances`, h.facility.id, as, { reason });
const mark = (id: string, outcome: string, as: Person = h.finance) => call("POST", `/payments/${id}/bank-checks`, h.facility.id, as, { outcome });
const reverse = (id: string) => call("POST", `/payments/${id}/reverse`, h.facility.id, h.finance, { reason: "Not on the statement" });
const listed = async (show: string, as: Person = h.finance) => (await call("GET", `/bank-payments?show=${show}`, h.facility.id, as)).json();
const tx = <T>(run: (t: AppDb) => Promise<T>) => runAsFacility(h.facility.id, run);

describe("a bank transfer's code", () => {
  it("pays once: used again, in any case and spacing, it names the receipt that has it", async () => {
    const first = await taken();
    const again = await pay({ reference: " tlk4 xy7z9a " });
    expect(again.status).toBe(409);
    const body = await again.json();
    expect(body.code).toBe("reference_used");
    expect(body.message).toContain(first.receiptNumber);
    expect(body.message).toContain("KES 2,000.00");
    // Nothing is left behind, a receipt number included.
    const second = await taken({ reference: "TLK4XY7Z9B" });
    expect(Number(second.receiptNumber.slice(-6))).toBe(Number(first.receiptNumber.slice(-6)) + 1);
    // Another code that only holds it is another code.
    await taken({ reference: `${CODE}1` });
  });

  it("is free once its payment is reversed, and another facility's is its own", async () => {
    const first = await taken();
    expect((await reverse(first.id)).status).toBe(200);
    await taken();
    const other = await hospital();
    expect((await call("POST", "/payments", other.facility.id, other.cashier, { patientId: await other.patient(), method: "bank", amountCents: 1_000, reference: CODE })).status).toBe(201);
  });

  it("is not a card slip's number, which may come round again", async () => {
    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 0 });
    await taken({ method: "card" });
    await taken({ method: "card" });
    await taken();
  });

  it("allowed once more by finance, with why, pays one more and no other", async () => {
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const first = await taken();
    expect((await allow(first.id, h.cashier)).status).toBe(403);
    expect((await allow(first.id, h.finance, " ")).status).toBe(422);
    const allowed = await allow(first.id);
    expect(allowed.status).toBe(201);
    expect(await allowed.json()).toMatchObject({ codeAllowed: { byName: "Baraka Mwangi" } });
    expect(await refusal(await allow(first.id, h.admin))).toEqual([409, "already_allowed"]);

    const second = await taken();
    expect(await db.select().from(paymentReferenceAllowances)).toMatchObject([{ paymentId: first.id, usedByPaymentId: second.id, reason: "One transfer for two children" }]);
    expect(await (await call("GET", `/payments/${first.id}`, h.facility.id, h.finance)).json()).toMatchObject({ codeAllowed: null });
    expect(await refusal(await pay())).toEqual([409, "reference_used"]);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "payment.reference_allowed"));
    expect(entry).toMatchObject({ actorId: h.finance.id, entityId: first.id });
  });

  it("allowed once more is not used by whoever allowed it, in the service or the database", async () => {
    const first = await taken();
    await allow(first.id);
    expect(await refusal(await pay({}, h.finance))).toEqual([409, "own_allowance"]);
    const own = await taken({ reference: "ANOTHER1" }, h.finance);
    await expect(db.update(paymentReferenceAllowances).set({ usedByPaymentId: own.id })).rejects.toThrow();
    await taken({}, h.admin);
  });

  it("allowed once more lapses with the day", async () => {
    const first = await taken();
    await tx(t => allowCodeAgain(t, h.facility.id, first.id, "One transfer for two", h.finance.actor, at(-1, 12)));
    expect(await refusal(await pay())).toEqual([409, "reference_used"]);
    expect((await allow(first.id)).status).toBe(201);
    await taken();
  });

  it("allowed once more on a payment since reversed, is allowed again on the one that took its place", async () => {
    const first = await taken();
    await allow(first.id);
    await reverse(first.id);
    expect(await (await call("GET", `/payments/${first.id}`, h.facility.id, h.finance)).json()).toMatchObject({ codeAllowed: null });
    const instead = await taken();
    expect((await allow(instead.id)).status).toBe(201);
    expect(await refusal(await allow(instead.id, h.admin))).toEqual([409, "already_allowed"]);
    await taken();
    expect(await refusal(await pay())).toEqual([409, "reference_used"]);
  });

  it("is allowed again only for a standing payment that has one", async () => {
    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 0 });
    const cash = await taken({ method: "cash", reference: undefined });
    const card = await taken({ method: "card" });
    expect(await refusal(await allow(cash.id))).toEqual([409, "no_code"]);
    expect(await refusal(await allow(card.id))).toEqual([409, "no_code"]);
    const reversed = await taken();
    await reverse(reversed.id);
    expect(await refusal(await allow(reversed.id))).toEqual([409, "already_reversed"]);
    expect((await allow("00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("typed at two desks at once pays one of them", async () => {
    const [one, two] = [await h.patient(), await h.patient()];
    const record = (t: AppDb, patientId: string) => recordPayment(t, h.facility.id, { patientId, method: "bank", amountCents: 1_000, reference: CODE }, h.cashier.actor);
    let second: Promise<unknown> | undefined;
    await tx(async (t) => {
      await record(t, one);
      const pid = await backendPid(t);
      second = tx(u => record(u, two)).catch((err: unknown) => err);
      expect(await waitForBlockedBackend(pid)).toBe(true);
    });
    expect(await second).toMatchObject({ code: "reference_used" });
    expect(await db.select().from(payments)).toHaveLength(1);
  });
});

describe("the bank's statement", () => {
  it("is looked through by finance: each transfer found or not, oldest first, and marked again", async () => {
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const first = await taken();
    const second = await taken({ reference: "TLK4XY7Z9B" });
    const third = await taken({ reference: "TLK4XY7Z9C" });
    expect((await call("GET", "/bank-payments", h.facility.id, h.cashier)).status).toBe(403);
    expect(await listed("waiting")).toMatchObject({
      waiting: 3,
      notFound: 0,
      payments: [{ id: first.id, reference: CODE, patient: { name: "Test Patient" }, checkedAt: null, sameCodeReceipts: [] }, { id: second.id }, { id: third.id }],
    });

    expect((await mark(first.id, "found", h.cashier)).status).toBe(403);
    expect((await mark(first.id, "maybe")).status).toBe(422);
    const found = await mark(first.id, "found");
    expect(found.status).toBe(201);
    expect(await found.json()).toMatchObject({ bankCheck: { outcome: "found", byName: "Baraka Mwangi" }, reversedAt: null });
    await mark(second.id, "not_found");
    expect(await listed("waiting")).toMatchObject({ waiting: 1, notFound: 1, payments: [{ id: third.id }] });
    expect(await listed("not_found")).toMatchObject({ payments: [{ id: second.id, checkedByName: "Baraka Mwangi" }] });

    // Found after all: the latest stands, and both are kept.
    await mark(second.id, "found");
    const { payments: seen, waiting, notFound } = await listed("found");
    expect([seen.map((p: { id: string }) => p.id), waiting, notFound]).toEqual([[second.id, first.id], 1, 0]);
    expect(await db.select().from(bankPaymentChecks).where(eq(bankPaymentChecks.paymentId, second.id))).toHaveLength(2);
    expect(await db.select().from(auditLog).where(and(eq(auditLog.action, "payment.bank_checked"), eq(auditLog.entityId, second.id)))).toHaveLength(2);
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "payment.bank_payments_listed"))).length).toBeGreaterThan(0);
  });

  it("stands as last marked, though the server that marked it has a slow clock", async () => {
    const payment = await taken();
    await mark(payment.id, "found");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60_000 });
    try {
      expect((await mark(payment.id, "not_found")).status).toBe(201);
    }
    finally {
      vi.useRealTimers();
    }
    expect(await listed("not_found")).toMatchObject({ notFound: 1, payments: [{ id: payment.id }] });
  });

  it("is not for whoever took the payment, nor for one reversed or paid another way", async () => {
    const own = await taken({}, h.finance);
    expect(await refusal(await mark(own.id, "found"))).toEqual([409, "took_it"]);
    expect((await mark(own.id, "not_found", h.admin)).status).toBe(201);
    await call("POST", `/payments/${own.id}/reverse`, h.facility.id, h.admin, { reason: "Not on the statement" });
    expect(await listed("not_found")).toMatchObject({ notFound: 0, payments: [] });
    expect(await refusal(await mark(own.id, "found", h.admin))).toEqual([409, "already_reversed"]);

    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 0 });
    const cash = await taken({ method: "cash", reference: undefined });
    expect(await refusal(await mark(cash.id, "found"))).toEqual([409, "not_bank"]);
    expect(await listed("waiting")).toMatchObject({ waiting: 0, payments: [] });
  });

  it("shows which receipts one transfer paid", async () => {
    const first = await taken();
    await allow(first.id);
    const second = await taken({ reference: CODE.toLowerCase() });
    const { payments: waiting } = await listed("waiting");
    expect(waiting.map((p: { sameCodeReceipts: string[] }) => p.sameCodeReceipts)).toEqual([[second.receiptNumber], [first.receiptNumber]]);
  });

  it("keeps what was marked, for every role", async () => {
    const payment = await taken();
    await mark(payment.id, "not_found");
    await expect(pool.query("UPDATE bank_payment_checks SET outcome = 'found'")).rejects.toThrow(/marked again/);
    await expect(pool.query("DELETE FROM bank_payment_checks")).rejects.toThrow(/marked again/);
    await allow(payment.id);
    await expect(pool.query("UPDATE payment_reference_allowances SET reason = 'Other'")).rejects.toThrow(/never edited/);
    await expect(pool.query("DELETE FROM payment_reference_allowances")).rejects.toThrow(/never removed/);
  });
});
