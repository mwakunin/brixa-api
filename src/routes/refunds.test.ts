import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, Person, StaffMember } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, documents, refunds, standInActs, user } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { allocate } from "@/lib/allocations";
import { recordPayment } from "@/lib/payments";
import { approveRefund, requestRefund } from "@/lib/refunds";
import { addMembership, resetDb, signedInUser } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** The Kenyan year now: read when used, since TODAY is re-read for each test. */
const year = () => TODAY.slice(0, 4);

let h: Hospital;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
  // The cashier's drawer: a KES 5,000 float.
  await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
});

const tx = <T>(fn: Parameters<typeof runAsFacility<T>>[1]) => runAsFacility(h.facility.id, fn);

async function refusal(res: Response) {
  return [res.status, (await res.json()).code];
}

const pay = (body: Record<string, unknown>, as: Person = h.cashier) => call("POST", "/payments", h.facility.id, as, body);
const payment = async (id: string) => (await call("GET", `/payments/${id}`, h.facility.id, h.finance)).json();
const shift = async () => (await (await call("GET", "/cashier-shifts/current", h.facility.id, h.cashier)).json()).shift;

function ask(paymentId: string, body: Record<string, unknown> = {}, as: Person = h.clerk) {
  return call("POST", `/payments/${paymentId}/refunds`, h.facility.id, as, { reason: "Cover came through", ...body });
}
function decide(id: string, action: "approve" | "reject" | "withdraw", as: Person = h.finance) {
  return call("POST", `/refunds/${id}/${action}`, h.facility.id, as, action === "reject" ? { reason: "wrong_amount_or_item", note: "Only the X-ray was cancelled" } : undefined);
}
function payOut(id: string, body: Record<string, unknown> = { method: "cash" }, as: Person = h.cashier) {
  return call("POST", `/refunds/${id}/pay`, h.facility.id, as, body);
}
function reverse(id: string, as: Person = h.finance) {
  return call("POST", `/refunds/${id}/reverse`, h.facility.id, as, { reason: "Recorded in error" });
}
function start(id: string, as: Person = h.cashier) {
  return call("POST", `/refunds/${id}/start-payout`, h.facility.id, as);
}
function release(id: string, as: Person = h.cashier, body: Record<string, unknown> = {}) {
  return call("POST", `/refunds/${id}/release-payout`, h.facility.id, as, body);
}

/** A KES 600 cash deposit on a new patient's account, nothing yet owed. */
async function deposit(amountCents = 60_000) {
  const patientId = await h.patient();
  return (await (await pay({ patientId, method: "cash", amountCents })).json()) as { id: string; documentId: string };
}

/** A refund of the whole deposit, asked for and approved. */
async function approved(paymentId: string) {
  const refund = await (await ask(paymentId)).json();
  expect((await decide(refund.id, "approve")).status).toBe(200);
  return refund.id as string;
}

/** A patient's closed visit with a finalised KES 508 bill. */
async function billed(patientId: string) {
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
  for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
    await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
  const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id;
  expect((await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk)).status).toBe(200);
  await call("POST", `/encounters/${encounterId}/close`, h.facility.id, h.nurse);
  return invoiceId as string;
}

describe("refunds", () => {
  it("are asked for, approved by finance, paid out from the drawer, and numbered then", async () => {
    const credit = await deposit();
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    await db.update(user).set({ name: "Akinyi Otieno" }).where(eq(user.id, h.cashier.id));

    const asked = await ask(credit.id);
    expect(asked.status).toBe(201);
    const refund = await asked.json();
    expect(refund).toMatchObject({ amountCents: 60_000, status: "pending", number: null, receiptNumber: `RCT-${year()}-000001` });
    expect((await decide(refund.id, "approve", h.clerk)).status).toBe(403);
    expect(await (await decide(refund.id, "approve")).json()).toMatchObject({ status: "approved", decidedBy: h.finance.actor.membershipId });
    expect(await payment(credit.id)).toMatchObject({ unallocatedCents: 0, refunds: [{ id: refund.id, status: "approved", number: null }] });

    expect((await start(refund.id)).status).toBe(200);
    const paid = await payOut(refund.id);
    expect(paid.status).toBe(200);
    const done = await paid.json();
    expect(done).toMatchObject({ number: `RFD-${year()}-000001`, method: "cash", reference: null, paidBy: h.cashier.actor.membershipId });
    expect(done.documentId).toEqual(expect.any(String));
    // Its slip is printed again from the payment's details.
    expect(await payment(credit.id)).toMatchObject({ refunds: [{ id: refund.id, documentId: done.documentId, number: done.number }] });
    expect(await refusal(await payOut(refund.id))).toEqual([409, "already_paid"]);

    expect(await shift()).toMatchObject({ cashCents: 60_000, cashRefundsCents: 60_000, refundCount: 1, expectedCashCents: 500_000 });
    const [row] = await db.select().from(refunds).where(eq(refunds.id, refund.id));
    expect(row.documentId).toBe(done.documentId);
    const [printed] = await db.select().from(documents).where(eq(documents.id, row.documentId!));
    expect(printed).toMatchObject({ kind: "refund", number: `RFD-${year()}-000001` });
    expect(printed.content).toMatchObject({
      title: "Refund",
      fields: expect.arrayContaining([
        { label: "Paid to", value: "Test Patient" },
        { label: "Refund of", value: `Receipt RCT-${year()}-000001` },
        { label: "Reason", value: "Cover came through" },
        { label: "Method", value: "Cash" },
        { label: "Approved by", value: "Baraka Mwangi" },
        { label: "Paid out by", value: "Akinyi Otieno" },
      ]),
      totals: [{ label: "Amount refunded", value: "KES 600.00" }],
      // The patient signs for it (gap 49).
      blanks: ["Patient's signature"],
    });
  });

  it("are decided by someone other than the asker, and withdrawn only by the asker", async () => {
    const credit = await deposit();

    const own = await (await ask(credit.id, { amountCents: 10_000 }, h.finance)).json();
    expect(await refusal(await decide(own.id, "approve"))).toEqual([409, "same_person"]);
    expect(await refusal(await decide(own.id, "reject"))).toEqual([409, "same_person"]);
    expect((await decide(own.id, "approve", h.admin)).status).toBe(200);

    const second = await (await ask(credit.id, { amountCents: 10_000 })).json();
    expect(await refusal(await decide(second.id, "withdraw", h.cashier))).toEqual([409, "not_requester"]);
    expect(await (await decide(second.id, "withdraw", h.clerk)).json()).toMatchObject({ status: "withdrawn" });
    expect(await refusal(await decide(second.id, "approve"))).toEqual([409, "not_pending"]);

    const third = await (await ask(credit.id, { amountCents: 10_000 })).json();
    expect(await (await decide(third.id, "reject")).json()).toMatchObject({ status: "rejected", rejectionReason: "wrong_amount_or_item", rejectionNote: "Only the X-ray was cancelled" });
    expect(await refusal(await payOut(third.id))).toEqual([409, "not_approved"]);

    expect((await ask(credit.id, {}, h.nurse)).status).toBe(403);
    expect(await payment(credit.id)).toMatchObject({ unallocatedCents: 50_000 });
  });

  it("never return more than the payment has left, and hold it once approved", async () => {
    const patientId = await h.patient();
    const invoiceId = await billed(patientId);
    // KES 600 against a KES 508 bill: KES 92 left as credit.
    const overpaid = await (await pay({ patientId, method: "cash", amountCents: 60_000, invoiceId })).json();

    expect(await refusal(await ask(overpaid.id, { amountCents: 10_000 }))).toEqual([409, "exceeds_payment"]);
    const first = await (await ask(overpaid.id)).json();
    const second = await (await ask(overpaid.id)).json();
    expect([first.amountCents, second.amountCents]).toEqual([9_200, 9_200]);

    expect((await decide(first.id, "approve")).status).toBe(200);
    expect(await refusal(await decide(second.id, "approve"))).toEqual([409, "exceeds_payment"]);
    expect(await refusal(await ask(overpaid.id))).toEqual([409, "nothing_to_refund"]);

    // The approved refund's credit is not applied to the next bill.
    const next = await billed(patientId);
    expect(await refusal(await call("POST", `/payments/${overpaid.id}/allocations`, h.facility.id, h.clerk, { invoiceId: next })))
      .toEqual([409, "nothing_to_allocate"]);
  });

  it("are paid out in cash or card from the payer's shift, and by bank or M-Pesa with a reference", async () => {
    const credit = await deposit();
    const cash = await (await ask(credit.id, { amountCents: 20_000 })).json();
    const mpesa = await (await ask(credit.id, { amountCents: 20_000 })).json();
    const card = await (await ask(credit.id, { amountCents: 20_000 })).json();
    await decide(cash.id, "approve");
    await decide(mpesa.id, "approve");
    await decide(card.id, "approve");

    expect(await refusal(await payOut(cash.id, { method: "cash" }, h.finance))).toEqual([409, "shift_required"]);
    expect((await payOut(mpesa.id, { method: "mpesa" }, h.finance)).status).toBe(422);
    expect((await payOut(cash.id, { method: "cash", reference: "X123" })).status).toBe(422);

    expect((await start(mpesa.id, h.finance)).status).toBe(200);
    const sent = await (await payOut(mpesa.id, { method: "mpesa", reference: "SKL4H7XQ2P" }, h.finance)).json();
    expect(sent).toMatchObject({ method: "mpesa", reference: "SKL4H7XQ2P", number: `RFD-${year()}-000001` });

    expect(await refusal(await payOut(card.id, { method: "card", reference: "AUTH 4455" }, h.finance))).toEqual([409, "shift_required"]);
    expect((await payOut(card.id, { method: "card" })).status).toBe(422);
    expect(await refusal(await payOut(card.id, { method: "card", reference: "AUTH 4455" }))).toEqual([409, "start_first"]);
    await start(card.id);
    const swiped = await (await payOut(card.id, { method: "card", reference: "AUTH 4455" })).json();
    expect(swiped).toMatchObject({ method: "card", reference: "AUTH 4455", number: `RFD-${year()}-000002` });
    const [row] = await db.select().from(refunds).where(eq(refunds.id, card.id));
    expect(row.cashierShiftId).toBe((await shift()).id);
    expect(await shift()).toMatchObject({ cashRefundsCents: 0, cardRefundsCents: 20_000, refundCount: 1, expectedCashCents: 560_000 });
  });

  it("are reversed by finance, never by whoever paid them out, returning the credit and the cash", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    await start(refundId, h.finance);
    await payOut(refundId, { method: "bank", reference: "FT26110612345" }, h.finance);

    expect(await refusal(await reverse(refundId))).toEqual([409, "paid_by_you"]);
    expect((await reverse(refundId, h.cashier)).status).toBe(403);
    expect(await (await reverse(refundId, h.admin)).json()).toMatchObject({ reversalReason: "Recorded in error" });
    expect(await refusal(await reverse(refundId, h.admin))).toEqual([409, "already_reversed"]);

    const [row] = await db.select().from(refunds).where(eq(refunds.id, refundId));
    const [printed] = await db.select().from(documents).where(eq(documents.id, row.documentId!));
    expect(printed.voidReason).toBe("Recorded in error");
    expect(await payment(credit.id)).toMatchObject({ unallocatedCents: 60_000 });

    const again = await approved(credit.id);
    await start(again);
    await payOut(again);
    expect(await shift()).toMatchObject({ cashRefundsCents: 60_000, expectedCashCents: 500_000 });
    await reverse(again);
    expect(await shift()).toMatchObject({ cashRefundsCents: 0, refundCount: 0, expectedCashCents: 560_000 });
  });

  it("approved but not paid out are cancelled by reversal", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);

    expect(await (await reverse(refundId)).json()).toMatchObject({ number: null, reversalReason: "Recorded in error" });
    expect(await refusal(await payOut(refundId))).toEqual([409, "already_reversed"]);
    expect(await payment(credit.id)).toMatchObject({ unallocatedCents: 60_000 });
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "refund.reversed"));
    expect(entry.summary).toMatch(/^Cancelled an approved refund/);
  });

  it("keep their payment from being reversed while one stands", async () => {
    const credit = await deposit();
    const refund = await (await ask(credit.id, { amountCents: 30_000 })).json();
    await decide(refund.id, "approve");
    const refundId = refund.id as string;
    // A request holds nothing, so it does not stand in the way.
    const pending = await (await ask(credit.id, { amountCents: 10_000 })).json();
    const reversePayment = () => call("POST", `/payments/${credit.id}/reverse`, h.facility.id, h.finance, { reason: "Wrong patient" });

    expect(await refusal(await reversePayment())).toEqual([409, "has_refunds"]);
    await reverse(refundId);
    expect((await reversePayment()).status).toBe(200);
    expect(await refusal(await decide(pending.id, "approve"))).toEqual([409, "payment_reversed"]);
  });

  it("are listed to those who handle money, naming the patient and each person, audited, and not found from elsewhere", async () => {
    const credit = await deposit();
    const refund = await (await ask(credit.id)).json();
    await db.update(user).set({ name: "Zawadi Clerk" }).where(eq(user.id, h.clerk.id));

    const listed = await (await call("GET", "/refunds?status=pending", h.facility.id, h.finance)).json();
    expect(listed.refunds.map((r: { id: string }) => r.id)).toEqual([refund.id]);
    const opNumber = (await (await call("GET", `/patients/${refund.patient.id}`, h.facility.id, h.nurse)).json()).numbers[0].number;
    expect(listed.refunds[0]).toMatchObject({
      patient: { name: "Test Patient", opNumber },
      requestedByName: "Zawadi Clerk",
      decidedByName: null,
      paidByName: null,
    });
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "refund.listed"));
    expect(entry).toMatchObject({ actorId: h.finance.id, detail: { status: "pending", ids: [refund.id] } });
    expect((await call("GET", "/refunds", h.facility.id, h.nurse)).status).toBe(403);

    const toPay = async () => (await (await call("GET", "/refunds?toPay=true", h.facility.id, h.cashier)).json()).refunds.map((r: { id: string }) => r.id);
    expect(await toPay()).toEqual([]);
    await decide(refund.id, "approve");
    expect(await toPay()).toEqual([refund.id]);
    await start(refund.id);
    await payOut(refund.id);
    expect(await toPay()).toEqual([]);

    const elsewhere = await hospital();
    expect((await call("POST", `/refunds/${refund.id}/approve`, elsewhere.facility.id, elsewhere.finance)).status).toBe(404);
    expect((await call("POST", `/payments/${credit.id}/refunds`, elsewhere.facility.id, elsewhere.clerk, { reason: "Test" })).status).toBe(404);
  });
});

describe("a refund payout", () => {
  /** A second cashier, at the next desk. */
  let other: StaffMember;
  beforeEach(async () => {
    const person = await signedInUser();
    const membership = await addMembership(person.id, h.facility.id, ["cashier"]);
    other = { ...person, actor: { userId: person.id, membershipId: membership.id } };
    await call("POST", "/cashier-shifts", h.facility.id, other, { openingFloatCents: 0 });
  });

  it("is started before the money moves, and then only its starter records it", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    await db.update(user).set({ name: "Akinyi Otieno" }).where(eq(user.id, h.cashier.id));

    expect(await refusal(await payOut(refundId, { method: "mpesa", reference: "SKL4H7XQ2P" }))).toEqual([409, "start_first"]);
    expect(await refusal(await payOut(refundId, { method: "bank", reference: "FT26110612345" }))).toEqual([409, "start_first"]);
    // Cash and card too, though the money is at the desk (decided 2026-12-24).
    expect(await refusal(await payOut(refundId, { method: "cash" }))).toEqual([409, "start_first"]);
    expect(await refusal(await payOut(refundId, { method: "card", reference: "AUTH 4455" }))).toEqual([409, "start_first"]);
    expect((await start(refundId, h.clerk)).status).toBe(403);

    const started = await (await start(refundId)).json();
    expect(started).toMatchObject({ payoutStartedBy: h.cashier.actor.membershipId, payoutStartedByName: "Akinyi Otieno", paidAt: null });
    // Pressed again, it is still theirs from when they began.
    expect((await (await start(refundId)).json()).payoutStartedAt).toBe(started.payoutStartedAt);
    const toPay = await (await call("GET", "/refunds?toPay=true", h.facility.id, other)).json();
    expect(toPay.refunds).toMatchObject([{ id: refundId, payoutStartedByName: "Akinyi Otieno", payoutStartedAt: started.payoutStartedAt }]);
    expect(await payment(credit.id)).toMatchObject({ refunds: [{ id: refundId, payoutStartedByName: "Akinyi Otieno", payoutStartedAt: started.payoutStartedAt }] });

    // Nobody else starts it, pays it out by any means, or reverses it meanwhile.
    expect(await refusal(await start(refundId, other))).toEqual([409, "payout_held"]);
    expect(await refusal(await payOut(refundId, { method: "mpesa", reference: "SKL4H7XQ2P" }, other))).toEqual([409, "payout_held"]);
    expect(await refusal(await payOut(refundId, { method: "cash" }, other))).toEqual([409, "payout_held"]);
    expect(await refusal(await reverse(refundId))).toEqual([409, "release_first"]);

    const paid = await (await payOut(refundId, { method: "mpesa", reference: "SKL4H7XQ2P" })).json();
    expect(paid).toMatchObject({ method: "mpesa", paidBy: h.cashier.actor.membershipId, payoutStartedBy: h.cashier.actor.membershipId });
    expect(await refusal(await release(refundId))).toEqual([409, "already_paid"]);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "refund.payout_started"))).toHaveLength(1);
  });

  it("is paid by another method by its starter if the one meant does not go through", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    await start(refundId);

    expect(await (await payOut(refundId, { method: "cash" })).json()).toMatchObject({ method: "cash", paidBy: h.cashier.actor.membershipId });
  });

  it("is released by its starter, or by finance or the in-charge with a reason, and then is anyone's", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);

    expect(await refusal(await release(refundId))).toEqual([409, "not_started"]);
    await start(refundId);
    expect((await release(refundId, h.clerk, { reason: "Gone home" })).status).toBe(403);
    expect(await refusal(await release(refundId, other, { reason: "Gone home" }))).toEqual([409, "not_starter"]);
    expect(await (await release(refundId)).json()).toMatchObject({ payoutStartedBy: null, payoutStartedAt: null });

    // Another cashier takes it on, and goes home: finance releases it, saying why.
    await start(refundId, other);
    expect(await refusal(await release(refundId, h.finance))).toEqual([409, "reason_required"]);
    expect((await release(refundId, h.finance, { reason: "x" })).status).toBe(422);
    expect((await release(refundId, h.finance, { reason: "Left without recording it" })).status).toBe(200);
    const entries = await db.select().from(auditLog).where(eq(auditLog.action, "refund.payout_released"));
    expect(entries.map(e => e.summary)).toEqual(["Released a refund payout of KES 600.00", "Released another cashier's refund payout of KES 600.00: Left without recording it"]);

    // The in-charge, as admin; and whoever stands in for finance.
    await start(refundId);
    expect((await release(refundId, h.admin, { reason: "Patient will come back" })).status).toBe(200);
    const deputyUser = await signedInUser();
    const deputy = { ...deputyUser, actor: { userId: deputyUser.id, membershipId: (await addMembership(deputyUser.id, h.facility.id, ["nurse"])).id } };
    await start(refundId);
    expect((await release(refundId, deputy, { reason: "Cashier went home" })).status).toBe(403);
    await call("POST", "/stand-ins", h.facility.id, h.admin, { membershipId: deputy.actor.membershipId, forRole: "finance_manager", startsOn: TODAY, endsOn: TODAY });
    expect(await refusal(await release(refundId, deputy))).toEqual([409, "reason_required"]);
    expect((await release(refundId, deputy, { reason: "Cashier went home" })).status).toBe(200);
    // A release is not an approval: the stand-in may release it again, and Approvals still says finance approved it.
    await start(refundId);
    expect((await release(refundId, deputy, { reason: "Cashier went home again" })).status).toBe(200);
    expect(await db.select().from(standInActs).where(eq(standInActs.refundId, refundId))).toHaveLength(0);

    // Released, finance may cancel it.
    expect((await reverse(refundId)).status).toBe(200);
  });

  it("keeps its starter's shift open until it is recorded or released", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    const open = await shift();
    const close = () => call("POST", `/cashier-shifts/${open.id}/close`, h.facility.id, h.cashier, { declaredCashCents: 560_000 });

    await start(refundId);
    expect(await refusal(await close())).toEqual([409, "payout_held"]);
    await release(refundId);
    await start(refundId);
    await payOut(refundId, { method: "bank", reference: "FT26110612345" });
    expect((await close()).status).toBe(200);
  });

  it("keeps a departed cashier's shift open until finance releases their payout", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    const open = await shift();
    await start(refundId);
    await call("POST", `/staff/members/${h.cashier.actor.membershipId}/end-access`, h.facility.id, h.admin);
    const close = () => call("POST", `/cashier-shifts/${open.id}/close`, h.facility.id, h.finance, { declaredCashCents: 560_000 });

    expect(await refusal(await close())).toEqual([409, "cashier_payout_held"]);
    await release(refundId, h.finance, { reason: "Cashier has left" });
    expect((await close()).status).toBe(200);
  });
});

describe("in the database", () => {
  it("refunds change only along their lifecycle, whoever writes", async () => {
    const credit = await deposit();
    const refund = await (await ask(credit.id, { amountCents: 10_000 })).json();
    const [row] = await db.select().from(refunds).where(eq(refunds.id, refund.id));

    await expect(pool.query(
      `INSERT INTO refunds (facility_id, payment_id, account_id, amount_cents, reason, status, requested_by, decided_by, decided_at)
       VALUES ($1, $2, $3, 100, 'x', 'approved', $4, $5, now())`,
      [h.facility.id, credit.id, row.accountId, row.requestedBy, h.finance.actor.membershipId],
    )).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("UPDATE refunds SET amount_cents = 100 WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("DELETE FROM refunds WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23001" });
    // Never approved by the asker.
    await expect(pool.query("UPDATE refunds SET status = 'approved', decided_by = requested_by, decided_at = now() WHERE id = $1", [refund.id]))
      .rejects
      .toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE refunds SET status = 'withdrawn', decided_at = now() WHERE id = $1", [refund.id]))
      .rejects
      .toMatchObject({ code: "23514" });

    await decide(refund.id, "approve");
    await expect(pool.query(
      "UPDATE refunds SET paid_at = now(), paid_by = $2, document_id = (SELECT document_id FROM payments WHERE id = refunds.payment_id) WHERE id = $1",
      [refund.id, h.finance.actor.membershipId],
    )).rejects.toMatchObject({ code: "23514" });
    // A payout started is never reversed, nor paid out by another.
    await start(refund.id);
    await expect(pool.query("UPDATE refunds SET reversed_at = now(), reversed_by = $2, reversal_reason = 'x' WHERE id = $1", [refund.id, h.finance.actor.membershipId]))
      .rejects
      .toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE refunds SET payout_started_at = NULL WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query(
      `UPDATE refunds SET paid_at = now(), paid_by = $2, method = 'bank', reference = 'FT1',
         document_id = (SELECT document_id FROM payments WHERE id = refunds.payment_id) WHERE id = $1`,
      [refund.id, h.finance.actor.membershipId],
    )).rejects.toMatchObject({ code: "23514" });
    await payOut(refund.id);
    await expect(pool.query("UPDATE refunds SET payout_started_by = NULL, payout_started_at = NULL WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("UPDATE refunds SET status = 'rejected' WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("UPDATE refunds SET paid_at = now() WHERE id = $1", [refund.id])).rejects.toMatchObject({ code: "23001" });
    // Never reversed by whoever paid it out, nor without a reason.
    await expect(pool.query("UPDATE refunds SET reversed_at = now(), reversed_by = paid_by, reversal_reason = 'x' WHERE id = $1", [refund.id]))
      .rejects
      .toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE refunds SET reversed_at = now(), reversed_by = $2 WHERE id = $1", [refund.id, h.finance.actor.membershipId]))
      .rejects
      .toMatchObject({ code: "23514" });
  });

  it("allocations and approved refunds never exceed their payment (M2), from either side", async () => {
    const patientId = await h.patient();
    const invoiceId = await billed(patientId);
    const credit = await (await pay({ patientId, method: "cash", amountCents: 60_000 })).json();
    const refund = await (await ask(credit.id, { amountCents: 20_000 })).json();
    await decide(refund.id, "approve");
    const [row] = await db.select().from(refunds).where(eq(refunds.id, refund.id));

    // KES 200 refunded and KES 508 applied would be KES 708 of KES 600.
    await expect(pool.query(
      "INSERT INTO allocations (facility_id, payment_id, invoice_id, account_id, amount_cents, allocated_by) VALUES ($1, $2, $3, $4, 50800, $5)",
      [h.facility.id, credit.id, invoiceId, row.accountId, h.clerk.actor.membershipId],
    )).rejects.toMatchObject({ code: "23514" });

    await call("POST", `/payments/${credit.id}/allocations`, h.facility.id, h.clerk, { invoiceId, amountCents: 40_000 });
    const late = await tx(t => requestRefund(t, h.facility.id, { paymentId: credit.id, amountCents: 100, reason: "Rounding" }, h.clerk.actor)).catch(e => e);
    expect(late).toMatchObject({ code: "exceeds_payment" });
    await expect(pool.query(
      "INSERT INTO refunds (facility_id, payment_id, account_id, amount_cents, reason, requested_by) VALUES ($1, $2, $3, 100, 'x', $4) RETURNING id",
      [h.facility.id, credit.id, row.accountId, h.clerk.actor.membershipId],
    ).then(r => pool.query(
      "UPDATE refunds SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1",
      [r.rows[0].id, h.finance.actor.membershipId],
    ))).rejects.toMatchObject({ code: "23514" });
  });

  it("a payment with a refund standing is not reversed, and a card or bank payment needs a reference", async () => {
    const credit = await deposit();
    await approved(credit.id);

    await expect(pool.query("UPDATE payments SET reversed_at = now(), reversed_by = $2, reversal_reason = 'x' WHERE id = $1", [credit.id, h.finance.actor.membershipId]))
      .rejects
      .toMatchObject({ code: "23001" });
    await expect(pool.query(
      `INSERT INTO payments (facility_id, account_id, method, amount_cents, reference, document_id, received_by)
       SELECT facility_id, account_id, 'bank', 100, NULL, document_id, received_by FROM payments WHERE id = $1`,
      [credit.id],
    )).rejects.toMatchObject({ code: "23514" });
  });
});

describe("a closed shift", () => {
  it("takes no payment and pays out no refund, whoever writes", async () => {
    const credit = await deposit();
    const refundId = await approved(credit.id);
    const closed = await shift();
    await call("POST", `/cashier-shifts/${closed.id}/close`, h.facility.id, h.cashier, { declaredCashCents: 560_000 });

    await expect(pool.query(
      `INSERT INTO payments (facility_id, account_id, method, amount_cents, cashier_shift_id, document_id, received_by)
       SELECT facility_id, account_id, 'cash', 100, cashier_shift_id, document_id, received_by FROM payments WHERE id = $1`,
      [credit.id],
    )).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query(
      `UPDATE refunds SET paid_at = now(), paid_by = $2, method = 'cash', cashier_shift_id = $3,
         document_id = (SELECT document_id FROM payments WHERE id = refunds.payment_id) WHERE id = $1`,
      [refundId, h.cashier.actor.membershipId, closed.id],
    )).rejects.toMatchObject({ code: "23001" });
  });
});

describe("races", () => {
  it("a refund approved while its payment is applied to a bill never spends it twice", async () => {
    const patientId = await h.patient();
    const invoiceId = await billed(patientId);
    const paymentId = await tx(t => recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 60_000 }, h.cashier.actor));
    const refundId = await tx(t => requestRefund(t, h.facility.id, { paymentId, amountCents: 30_000, reason: "Cover came through" }, h.clerk.actor));

    const results = await Promise.allSettled([
      tx(t => approveRefund(t, h.facility.id, refundId, h.finance.actor)),
      tx(t => allocate(t, h.facility.id, { paymentId, invoiceId, amountCents: 50_800 }, h.clerk.actor)),
    ]);

    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "exceeds_payment" });
  });
});
