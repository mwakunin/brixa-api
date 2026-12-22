import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, Person } from "@/test/hospital";

import db, { pool } from "@/db";
import { allocations, auditLog, documents, invoices, payments, user } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { approveAdjustment, requestAdjustment } from "@/lib/adjustments";
import { allocate, reverseAllocation } from "@/lib/allocations";
import { finaliseInvoice } from "@/lib/billing";
import { addDays } from "@/lib/dates";
import { PG_ERRORS, pgErrorCode } from "@/lib/db-errors";
import { FIELD_LENGTH } from "@/lib/document-content";
import { admitPatient, dischargePatient } from "@/lib/encounters";
import { billsPaidFor, recordPayment } from "@/lib/payments";
import { addMembership, backendPid, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { at, call, hospital, TODAY } from "@/test/hospital";

/** The Kenyan year now: read when used, since TODAY is re-read for each test. */
const year = () => TODAY.slice(0, 4);

let h: Hospital;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
});

const tx = <T>(fn: Parameters<typeof runAsFacility<T>>[1]) => runAsFacility(h.facility.id, fn);

async function refusal(res: Response) {
  return [res.status, (await res.json()).code];
}

/**
 * Runs `statements` with the triggers off, as only a superuser can: to give
 * rows the order a test needs, which the database refuses to edit otherwise.
 */
async function triggersOff(statements: [string, unknown[]][]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    for (const [text, values] of statements)
      await client.query(text, values);
    await client.query("COMMIT");
  }
  catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
  finally {
    client.release();
  }
}

function openShift(as: Person = h.cashier, openingFloatCents = 500_000) {
  return call("POST", "/cashier-shifts", h.facility.id, as, { openingFloatCents });
}
const pay = (body: Record<string, unknown>, as: Person = h.cashier) => call("POST", "/payments", h.facility.id, as, body);
const invoice = async (id: string) => (await call("GET", `/invoices/${id}`, h.facility.id, h.finance)).json();

/** A patient's closed visit with a finalised KES 508 bill (a consultation and three tablets). */
async function billed(patientId?: string) {
  const patient = patientId ?? await h.patient();
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId: patient, kind: "opd" })).json()).id;
  for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
    await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
  const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id;
  expect((await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk)).status).toBe(200);
  // Closed, so the same patient can come back for another visit.
  await call("POST", `/encounters/${encounterId}/close`, h.facility.id, h.nurse);
  return { patientId: patient, encounterId, invoiceId: invoiceId as string };
}

describe("cashier shifts", () => {
  it("open once per cashier, and close with the cash counted", async () => {
    const opened = await openShift();
    expect(opened.status).toBe(201);
    const shift = await opened.json();
    expect(await refusal(await openShift())).toEqual([409, "shift_open"]);
    expect((await (await call("GET", "/cashier-shifts/current", h.facility.id, h.cashier)).json()).shift.id).toBe(shift.id);

    const { patientId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 30_000 });
    await pay({ patientId, method: "card", amountCents: 20_000, reference: "AUTH 1234" });

    const close = (declaredCashCents: number, as: Person = h.cashier) =>
      call("POST", `/cashier-shifts/${shift.id}/close`, h.facility.id, as, { declaredCashCents });
    // Finance closes it only once the cashier's access has ended (gap 56).
    expect(await refusal(await close(0, h.finance))).toEqual([409, "cashier_still_here"]);
    const closed = await close(520_000);
    expect(await closed.json()).toMatchObject({
      closedBy: h.cashier.actor.membershipId,
      cashCents: 30_000,
      cardCents: 20_000,
      paymentCount: 2,
      expectedCashCents: 530_000,
      declaredCashCents: 520_000,
      varianceCents: -10_000,
    });
    expect(await refusal(await close(520_000))).toEqual([409, "shift_closed"]);
    expect((await (await call("GET", "/cashier-shifts/current", h.facility.id, h.cashier)).json()).shift).toBeNull();
  });

  it("left open by a cashier whose access has ended are counted and closed by finance or the admin", async () => {
    const shift = await (await openShift()).json();
    const { patientId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 30_000 });
    const leftOpen = async (as: Person = h.finance) => (await (await call("GET", "/cashier-shifts?leftOpen=true", h.facility.id, as)).json()).shifts;
    const close = (as: Person, declaredCashCents = 520_000) =>
      call("POST", `/cashier-shifts/${shift.id}/close`, h.facility.id, as, { declaredCashCents });

    // Finance's own open shift is not one left open.
    await openShift(h.finance);
    expect(await leftOpen()).toEqual([]);
    expect((await call("POST", `/staff/members/${h.cashier.actor.membershipId}/end-access`, h.facility.id, h.admin)).status).toBe(200);
    await db.update(user).set({ name: "Amina Otieno" }).where(eq(user.id, h.cashier.id));
    expect(await leftOpen(h.auditor)).toMatchObject([{ id: shift.id, cashierName: "Amina Otieno", closedAt: null }]);

    // Another cashier may not; the auditor reads, never closes.
    const otherUser = await signedInUser();
    const other = { ...otherUser, actor: { userId: otherUser.id, membershipId: (await addMembership(otherUser.id, h.facility.id, ["cashier"])).id } };
    expect(await refusal(await close(other))).toEqual([409, "not_your_shift"]);
    expect((await close(h.auditor)).status).toBe(403);

    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const closed = await close(h.finance);
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({
      cashierId: h.cashier.actor.membershipId,
      closedBy: h.finance.actor.membershipId,
      closedByName: "Baraka Mwangi",
      expectedCashCents: 530_000,
      declaredCashCents: 520_000,
      varianceCents: -10_000,
    });
    expect(await refusal(await close(h.admin))).toEqual([409, "shift_closed"]);
    expect(await leftOpen()).toEqual([]);
    const [entry] = await db.select().from(auditLog).where(and(eq(auditLog.action, "shift.closed"), eq(auditLog.entityId, shift.id)));
    expect(entry).toMatchObject({
      actorId: h.finance.id,
      summary: "Closed the shift of Amina Otieno, who no longer takes money here: KES 5,200.00 counted, KES 5,300.00 expected",
      detail: { cashierId: h.cashier.actor.membershipId, varianceCents: -10_000 },
    });
  });

  it("left open by one who no longer takes money are closed by the facility admin too", async () => {
    const shift = await (await openShift()).json();
    // Still here, but no longer at the counter: their own close is refused by role.
    expect((await call("PUT", `/staff/members/${h.cashier.actor.membershipId}/roles`, h.facility.id, h.admin, { roles: ["records_clerk"] })).status).toBe(200);
    expect((await (await call("GET", "/cashier-shifts?leftOpen=true", h.facility.id, h.finance)).json()).shifts).toMatchObject([{ id: shift.id }]);
    const closed = await call("POST", `/cashier-shifts/${shift.id}/close`, h.facility.id, h.admin, { declaredCashCents: 500_000 });
    expect(await closed.json()).toMatchObject({ closedBy: h.admin.actor.membershipId, varianceCents: 0 });
  });

  it("are needed for cash and card, not for a bank transfer", async () => {
    const { patientId } = await billed();

    expect(await refusal(await pay({ patientId, method: "cash", amountCents: 1_000 }))).toEqual([409, "shift_required"]);
    expect(await refusal(await pay({ patientId, method: "card", amountCents: 1_000, reference: "AUTH 1" }))).toEqual([409, "shift_required"]);
    expect((await pay({ patientId, method: "bank", amountCents: 1_000, reference: "FT26110412345" }, h.finance)).status).toBe(201);
  });

  it("are seen by their cashier and by finance, not by another cashier", async () => {
    const shift = await (await openShift(h.finance)).json();

    expect((await call("GET", `/cashier-shifts/${shift.id}`, h.facility.id, h.cashier)).status).toBe(404);
    expect((await call("GET", `/cashier-shifts/${shift.id}`, h.facility.id, h.auditor)).status).toBe(200);
    expect((await call("GET", "/cashier-shifts", h.facility.id, h.cashier)).status).toBe(403);
    // Finance's list names each shift's cashier (gap 32).
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    expect((await (await call("GET", "/cashier-shifts", h.facility.id, h.auditor)).json()).shifts).toMatchObject([{ id: shift.id, cashierName: "Baraka Mwangi" }]);
    expect(await (await call("GET", `/cashier-shifts/${shift.id}`, h.facility.id, h.auditor)).json()).toMatchObject({ cashierName: "Baraka Mwangi" });
  });
});

describe("payments", () => {
  beforeEach(async () => {
    await openShift();
  });

  it("settle as much of the bill as it owes, keep the rest as credit, and issue a receipt", async () => {
    const { patientId, invoiceId } = await billed();

    const res = await pay({ patientId, method: "cash", amountCents: 60_000, invoiceId });
    expect(res.status).toBe(201);
    const payment = await res.json();
    expect(payment).toMatchObject({ receiptNumber: `RCT-${year()}-000001`, amountCents: 60_000, unallocatedCents: 9_200 });
    expect(payment.allocations).toMatchObject([{ invoiceId, invoiceNumber: `INV-${year()}-000001`, amountCents: 50_800 }]);
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 50_800, balanceCents: 0 });

    const [receipt] = await db.select().from(documents).where(eq(documents.id, payment.documentId));
    const [cashier] = await db.select({ name: user.name }).from(user).where(eq(user.id, h.cashier.id));
    expect(receipt.content).toMatchObject({
      title: "Receipt",
      fields: expect.arrayContaining([
        { label: "Received from", value: "Test Patient" },
        { label: "For", value: `Invoice INV-${year()}-000001` },
        { label: "Paid by", value: "Cash" },
        { label: "Received by", value: cashier.name },
      ]),
      // What the bill was for, as the bill prints it.
      table: {
        columns: [{ label: "Item" }, { label: "Qty", align: "right" }, { label: "Amount", align: "right" }],
        rows: [["CONS", "1", "KES 500.00"], ["PCM-500", "3", "KES 8.00"]],
      },
      totals: [
        { label: "Amount received", value: "KES 600.00" },
        { label: "Applied to the bill", value: "KES 508.00" },
        { label: "Still owed on the bill", value: "KES 0.00" },
      ],
    });
  });

  it("settle part of a bill", async () => {
    const { patientId, invoiceId } = await billed();

    await pay({ patientId, method: "card", amountCents: 20_000, invoiceId, reference: "AUTH 778899" });

    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 20_000, balanceCents: 30_800 });
  });

  it("need a reference for card and bank, and none for cash", async () => {
    const { patientId } = await billed();

    expect((await pay({ patientId, method: "card", amountCents: 1_000 })).status).toBe(422);
    expect((await pay({ patientId, method: "bank", amountCents: 1_000 }, h.finance)).status).toBe(422);
    expect((await pay({ patientId, method: "cash", amountCents: 1_000, reference: "X123" })).status).toBe(422);
    expect((await pay({ patientId, method: "cash", amountCents: 1_050 })).status).toBe(422);
  });

  it("are not taken against another patient's bill", async () => {
    const { invoiceId } = await billed();
    const stranger = await h.patient();

    expect(await refusal(await pay({ patientId: stranger, method: "cash", amountCents: 1_000, invoiceId }))).toEqual([409, "other_patient"]);
  });

  it("taken as a deposit settle the admission's bill when it is finalised", async () => {
    const patientId = await h.patient();
    const { encounterId } = await tx(t => admitPatient(t, h.facility.id, { patientId, bedId: h.beds.general }, h.nurse.actor, at(0, 10)));
    const deposit = await (await pay({ patientId, method: "cash", amountCents: 600_000, encounterId })).json();
    const topUp = await (await pay({ patientId, method: "cash", amountCents: 1_000, encounterId })).json();
    const [receipt] = await db.select().from(documents).where(eq(documents.id, deposit.documentId));
    expect(receipt.content.fields).toContainEqual({ label: "For", value: `Deposit, admission ADM-${year()}-0001` });

    // Two nights at KES 2,500.
    await tx(t => dischargePatient(t, h.facility.id, encounterId, "home", h.nurse.actor, at(2, 9)));
    const { id: invoiceId } = await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json();
    await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk);

    expect(await invoice(invoiceId)).toMatchObject({ totalCents: 500_000, paidCents: 500_000, balanceCents: 0 });
    const account = await (await call("GET", `/patients/${patientId}/account`, h.facility.id, h.cashier)).json();
    expect(account).toMatchObject({ creditCents: 101_000, owedCents: 0 });
    // The first deposit covered the bill; the top-up was not applied, and the audit says so.
    const [applied] = await db.select().from(auditLog).where(eq(auditLog.action, "allocation.recorded"));
    expect(applied.detail).toMatchObject({ invoiceId, amountCents: 500_000, payments: [deposit.id] });
    expect(await (await call("GET", `/payments/${topUp.id}`, h.facility.id, h.finance)).json()).toMatchObject({ unallocatedCents: 1_000 });
  });

  it("taken towards a visit whose final bill is out settle that bill", async () => {
    const { patientId, encounterId, invoiceId } = await billed();

    const payment = await (await pay({ patientId, method: "cash", amountCents: 60_000, encounterId })).json();

    expect(payment).toMatchObject({ unallocatedCents: 9_200, allocations: [{ invoiceId, amountCents: 50_800 }] });
    expect(await invoice(invoiceId)).toMatchObject({ balanceCents: 0 });
    const [receipt] = await db.select().from(documents).where(eq(documents.id, payment.documentId));
    expect(receipt.content.fields).toContainEqual({ label: "For", value: `Invoice INV-${year()}-000001` });

    // Once it owes nothing, more money towards the visit stays as its credit.
    const more = await (await pay({ patientId, method: "cash", amountCents: 1_000, encounterId })).json();
    expect(more).toMatchObject({ encounterId, unallocatedCents: 1_000, allocations: [] });
  });

  /** An open visit with a consultation billed and paid in part, KES 200 still owed, then two tablets billed after it. */
  async function twoBillsOwing() {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id as string;
    const charge = (item: string, quantity: string) => call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
    const billNow = async () => (await (await call("POST", `/encounters/${encounterId}/bill-now`, h.facility.id, h.cashier)).json()).id as string;
    await charge(h.items.consultation, "1");
    const first = await billNow();
    await pay({ patientId, method: "cash", amountCents: 30_000, invoiceId: first });
    await charge(h.items.tablet, "2");
    const second = await billNow();
    return { patientId, encounterId, first, second };
  }

  it("taken towards a visit settle each of its bills that still owe, oldest first, on one receipt", async () => {
    const { patientId, encounterId, first, second } = await twoBillsOwing();

    const payment = await (await pay({ patientId, method: "cash", amountCents: 30_000, encounterId })).json();

    // What is left over stays as the visit's credit.
    expect(payment).toMatchObject({ encounterId, unallocatedCents: 9_500 });
    // Applied in one transaction, so listed in no particular order.
    expect(payment.allocations).toHaveLength(2);
    expect(payment.allocations).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoiceId: first, amountCents: 20_000 }),
      expect.objectContaining({ invoiceId: second, amountCents: 500 }),
    ]));
    expect(await invoice(first)).toMatchObject({ balanceCents: 0 });
    expect(await invoice(second)).toMatchObject({ balanceCents: 0 });
    const [receipt] = await db.select().from(documents).where(eq(documents.id, payment.documentId));
    expect(receipt.content).toMatchObject({
      fields: expect.arrayContaining([{ label: "For", value: `Invoices INV-${year()}-000001, INV-${year()}-000002` }]),
      // What each bill was for, as each bill prints it.
      table: {
        columns: [{ label: "Bill" }, { label: "Item" }, { label: "Qty", align: "right" }, { label: "Amount", align: "right" }],
        rows: [[`INV-${year()}-000001`, "CONS", "1", "KES 500.00"], [`INV-${year()}-000002`, "PCM-500", "2", "KES 5.00"]],
      },
      totals: [
        { label: "Amount received", value: "KES 300.00" },
        { label: "Applied to the bills", value: "KES 205.00" },
        { label: "Still owed on the bills", value: "KES 0.00" },
      ],
    });
  });

  it("taken towards a visit in part settle its oldest bill first, and the receipt says what all of them still owe", async () => {
    const { patientId, encounterId, first, second } = await twoBillsOwing();

    const payment = await (await pay({ patientId, method: "cash", amountCents: 10_000, encounterId })).json();

    expect(payment).toMatchObject({ unallocatedCents: 0, allocations: [{ invoiceId: first, amountCents: 10_000 }] });
    expect(await invoice(first)).toMatchObject({ balanceCents: 10_000 });
    expect(await invoice(second)).toMatchObject({ balanceCents: 500 });
    const [receipt] = await db.select().from(documents).where(eq(documents.id, payment.documentId));
    expect(receipt.content.totals).toEqual([
      { label: "Amount received", value: "KES 100.00" },
      { label: "Applied to the bills", value: "KES 100.00" },
      { label: "Still owed on the bills", value: "KES 105.00" },
    ]);
  });

  it("taken towards a visit with more bills than one printed field holds name how many, each listed below", () => {
    const numbers = Array.from({ length: 40 }, (_, at) => `INV-2026-${String(at + 1).padStart(6, "0")}`);

    expect(billsPaidFor(numbers.slice(0, 1))).toBe("Invoice INV-2026-000001");
    expect(billsPaidFor(numbers.slice(0, 2))).toBe("Invoices INV-2026-000001, INV-2026-000002");
    expect(billsPaidFor(numbers.slice(0, 29)).length).toBeLessThanOrEqual(FIELD_LENGTH);
    expect(billsPaidFor(numbers.slice(0, 29))).toMatch(/^Invoices INV-/);
    expect(billsPaidFor(numbers.slice(0, 30))).toBe("30 invoices, each listed below");
    expect(billsPaidFor(numbers)).toBe("40 invoices, each listed below");
  });

  it("left as credit are applied to a bill on request", async () => {
    const { patientId, invoiceId } = await billed();
    const credit = await (await pay({ patientId, method: "cash", amountCents: 30_000 })).json();

    const res = await call("POST", `/payments/${credit.id}/allocations`, h.facility.id, h.clerk, { invoiceId });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ unallocatedCents: 0 });
    expect(await invoice(invoiceId)).toMatchObject({ balanceCents: 20_800 });

    const more = await (await pay({ patientId, method: "cash", amountCents: 30_000 })).json();
    const apply = (amountCents: number) => call("POST", `/payments/${more.id}/allocations`, h.facility.id, h.clerk, { invoiceId, amountCents });
    expect(await refusal(await apply(25_000))).toEqual([409, "exceeds_invoice"]);
    expect((await apply(20_800)).status).toBe(201);
    expect(await refusal(await call("POST", `/payments/${more.id}/allocations`, h.facility.id, h.clerk, { invoiceId }))).toEqual([409, "nothing_to_allocate"]);
  });

  it("are reversed by finance, never by whoever took them, voiding the receipt and reopening the bill", async () => {
    const { patientId, invoiceId } = await billed();
    const payment = await (await pay({ patientId, method: "cash", amountCents: 50_800, invoiceId })).json();
    const reverse = (as: Person) => call("POST", `/payments/${payment.id}/reverse`, h.facility.id, as, { reason: "Wrong patient" });

    expect((await reverse(h.cashier)).status).toBe(403);
    const reversed = await reverse(h.finance);
    expect(reversed.status).toBe(200);
    expect(await reversed.json()).toMatchObject({ reversalReason: "Wrong patient", unallocatedCents: 0 });
    expect(await refusal(await reverse(h.admin))).toEqual([409, "already_reversed"]);

    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 0, balanceCents: 50_800 });
    const [receipt] = await db.select().from(documents).where(eq(documents.id, payment.documentId));
    expect(receipt.voidReason).toBe("Wrong patient");
    const shift = (await (await call("GET", "/cashier-shifts/current", h.facility.id, h.cashier)).json()).shift;
    expect(shift).toMatchObject({ cashCents: 0, paymentCount: 0 });

    const own = await (await pay({ patientId, method: "bank", amountCents: 1_000, reference: "FT1234" }, h.finance)).json();
    expect(await refusal(await call("POST", `/payments/${own.id}/reverse`, h.facility.id, h.finance, { reason: "Typo" }))).toEqual([409, "same_person"]);
  });

  it("keep a paid bill from being voided until the allocation is reversed", async () => {
    const { patientId, invoiceId } = await billed();
    const payment = await (await pay({ patientId, method: "cash", amountCents: 10_000, invoiceId })).json();
    const voidIt = () => call("POST", `/invoices/${invoiceId}/void`, h.facility.id, h.finance, { reason: "Wrong patient" });

    expect(await refusal(await voidIt())).toEqual([409, "has_payments"]);
    const reversed = await call("POST", `/allocations/${payment.allocations[0].id}/reverse`, h.facility.id, h.finance, { reason: "Wrong bill" });
    expect(await reversed.json()).toMatchObject({ unallocatedCents: 10_000 });
    expect((await voidIt()).status).toBe(200);
  });

  it("share the bill with adjustments, never together exceeding it", async () => {
    const { patientId, invoiceId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 50_000, invoiceId });

    const asked = await call("POST", `/invoices/${invoiceId}/adjustments`, h.facility.id, h.cashier, { kind: "waiver", amountCents: 1_000, reason: "Charity" });
    expect(await refusal(asked)).toEqual([409, "exceeds_balance"]);
  });

  it("take back what a credit note credits on a paid bill once it is approved, newest payment first, as credit to refund; a waiver still needs what is owed", async () => {
    const { patientId, invoiceId } = await billed();
    const older = await (await pay({ patientId, method: "cash", amountCents: 20_000, invoiceId })).json();
    const newer = await (await pay({ patientId, method: "cash", amountCents: 30_800, invoiceId })).json();
    const ask = (body: Record<string, unknown>) =>
      call("POST", `/invoices/${invoiceId}/adjustments`, h.facility.id, h.cashier, { reason: "Returned unused", ...body });
    const payment = async (id: string) => (await call("GET", `/payments/${id}`, h.facility.id, h.finance)).json();

    expect(await refusal(await ask({ kind: "waiver", amountCents: 1_000 }))).toEqual([409, "exceeds_balance"]);
    expect(await refusal(await ask({ kind: "credit_note", amountCents: 50_900 }))).toEqual([409, "exceeds_balance"]);
    const asked = await ask({ kind: "credit_note", amountCents: 40_000 });
    expect(asked.status).toBe(201);
    // Nothing moves until it is approved.
    expect((await payment(newer.id)).unallocatedCents).toBe(0);
    const approved = await call("POST", `/adjustments/${(await asked.json()).id}/approve`, h.facility.id, h.finance);
    expect(approved.status).toBe(200);

    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 10_800, balanceCents: 0 });
    expect([(await payment(newer.id)).unallocatedCents, (await payment(older.id)).unallocatedCents]).toEqual([30_800, 9_200]);
    const account = await (await call("GET", `/patients/${patientId}/account`, h.facility.id, h.cashier)).json();
    expect(account.creditCents).toBe(40_000);
    // Each payment taken back says why, and by whom.
    const takenBack = await db.select().from(auditLog).where(and(eq(auditLog.facilityId, h.facility.id), eq(auditLog.action, "allocation.reversed")));
    expect(takenBack.map(entry => [entry.actorId, (entry.detail as { reason: string }).reason])).toEqual([
      [h.finance.id, "Credit note: Returned unused"],
      [h.finance.id, "Credit note: Returned unused"],
    ]);
    // What the older keeps is allocated at its first time, to the microsecond, so it keeps its place for the next credit note.
    const olders = await db.select({ allocatedAt: sql<string>`${allocations.allocatedAt}::text`, reversedAt: allocations.reversedAt }).from(allocations).where(eq(allocations.paymentId, older.id));
    expect(olders).toHaveLength(2);
    expect(olders.find(row => row.reversedAt === null)?.allocatedAt).toBe(olders.find(row => row.reversedAt !== null)?.allocatedAt);
    // The credit is refunded as any other.
    expect((await call("POST", `/payments/${newer.id}/refunds`, h.facility.id, h.cashier, { reason: "Returned unused" })).status).toBe(201);
  });

  it("take back from the deposit applied last when finalising applied two at once, though they share a time", async () => {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
    for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
      await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
    const older = (await (await pay({ patientId, method: "cash", amountCents: 30_000, encounterId })).json()).id as string;
    const newer = (await (await pay({ patientId, method: "cash", amountCents: 30_000, encounterId })).json()).id as string;
    const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id as string;
    expect((await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk)).status).toBe(200);
    const applied = await db.select({ id: allocations.id, paymentId: allocations.paymentId, at: sql<string>`${allocations.allocatedAt}::text` }).from(allocations).where(eq(allocations.invoiceId, invoiceId));
    const of = (paymentId: string) => applied.find(row => row.paymentId === paymentId)!;
    expect(of(older).at).toBe(of(newer).at);
    // The older deposit's allocation is given the higher id, which an order by id alone would take back first.
    await triggersOff([
      ["UPDATE allocations SET id = $2 WHERE id = $1", [of(older).id, `ffffffff${of(older).id.slice(8)}`]],
      ["UPDATE allocations SET id = $2 WHERE id = $1", [of(newer).id, `00000000${of(newer).id.slice(8)}`]],
    ]);
    const payment = async (id: string) => (await call("GET", `/payments/${id}`, h.facility.id, h.finance)).json();
    // 30,000 and then 20,800 of the second were applied to the KES 508 bill.
    expect([(await payment(older)).unallocatedCents, (await payment(newer)).unallocatedCents]).toEqual([0, 9_200]);

    const asked = await call("POST", `/invoices/${invoiceId}/adjustments`, h.facility.id, h.cashier, { kind: "credit_note", amountCents: 10_000, reason: "Returned unused" });
    expect((await call("POST", `/adjustments/${(await asked.json()).id}/approve`, h.facility.id, h.finance)).status).toBe(200);

    expect([(await payment(older)).unallocatedCents, (await payment(newer)).unallocatedCents]).toEqual([0, 19_200]);
  });

  it("leave a credit note free to be approved once the bill's only payment is reversed: a payment reversed pays nothing", async () => {
    const { patientId, invoiceId } = await billed();
    const paid = await (await pay({ patientId, method: "cash", amountCents: 50_800, invoiceId })).json();
    expect((await call("POST", `/payments/${paid.id}/reverse`, h.facility.id, h.finance, { reason: "Wrong patient" })).status).toBe(200);
    const asked = await call("POST", `/invoices/${invoiceId}/adjustments`, h.facility.id, h.cashier, { kind: "credit_note", amountCents: 5_000, reason: "Returned unused" });
    expect(asked.status).toBe(201);

    const approved = await call("POST", `/adjustments/${(await asked.json()).id}/approve`, h.facility.id, h.finance);
    expect(approved.status).toBe(200);
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 0, balanceCents: 45_800 });
  });

  it("show on the patient's account, oldest first, which is audited and kept to those who handle money", async () => {
    const { patientId, invoiceId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 10_000 });
    const { invoiceId: later } = await billed(patientId);

    const res = await call("GET", `/patients/${patientId}/account`, h.facility.id, h.cashier);
    const account = await res.json();
    expect(account).toMatchObject({ creditCents: 10_000, owedCents: 101_600 });
    expect(account.invoices.map((i: { id: string }) => i.id)).toEqual([invoiceId, later]);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "account.viewed"));
    expect(entry).toMatchObject({ actorId: h.cashier.id, entityId: patientId });
    expect((await call("GET", `/patients/${patientId}/account`, h.facility.id, h.nurse)).status).toBe(403);
  });

  it("show on the account in the order of their numbers when finalised in the same instant", async () => {
    const patientId = await h.patient();
    // Two bills drafted in turn, then finalised at one instant in the other order: the later draft takes the earlier number.
    const drafts: string[] = [];
    for (const kind of ["opd", "emergency"] as const) {
      const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind })).json()).id;
      await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: h.items.consultation, quantity: "1", reason: "Before P3" });
      drafts.push((await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id);
    }
    const instant = new Date();
    for (const invoiceId of [...drafts].reverse())
      await runAsFacility(h.facility.id, tx => finaliseInvoice(tx, h.facility.id, invoiceId, h.clerk.actor, instant));

    const account = await (await call("GET", `/patients/${patientId}/account`, h.facility.id, h.cashier)).json();
    expect(account.invoices.map((i: { id: string }) => i.id)).toEqual([...drafts].reverse());
  });

  it("are not found from another facility", async () => {
    const { patientId } = await billed();
    const payment = await (await pay({ patientId, method: "cash", amountCents: 1_000 })).json();
    const elsewhere = await hospital();

    expect((await call("GET", `/payments/${payment.id}`, elsewhere.facility.id, elsewhere.cashier)).status).toBe(404);
    expect((await call("GET", `/payments/${payment.id}`, h.facility.id, h.auditor)).status).toBe(200);
    const [look] = await db.select().from(auditLog).where(eq(auditLog.action, "payment.viewed"));
    expect(look).toMatchObject({ actorId: h.auditor.id, entityId: payment.id });
    expect((await call("POST", `/payments/${payment.id}/reverse`, elsewhere.facility.id, elsewhere.finance, { reason: "Test" })).status).toBe(404);
  });
});

describe("finding a payment (gap 35)", () => {
  beforeEach(async () => {
    await openShift();
    await db.update(user).set({ name: "Akinyi Otieno" }).where(eq(user.id, h.cashier.id));
  });

  const find = (query: string, as: Person = h.cashier) => call("GET", `/payments?${query}`, h.facility.id, as);
  const found = async (query: string) => (await (await find(query)).json()).payments as { id: string }[];
  const opNumberOf = async (patientId: string) =>
    (await (await call("GET", `/patients/${patientId}`, h.facility.id, h.nurse)).json()).numbers[0].number as string;

  it("by its receipt number, its reference, or the patient's number, newest first, naming the patient and who took it", async () => {
    const { patientId } = await billed();
    const cash = await (await pay({ patientId, method: "cash", amountCents: 60_000 })).json();
    const card = await (await pay({ patientId, method: "card", amountCents: 20_000, reference: "AUTH 1234" })).json();
    const other = await (await pay({ patientId: await h.patient(), method: "cash", amountCents: 1_000 })).json();
    const opNumber = await opNumberOf(patientId);

    const byReceipt = await find(`q=${encodeURIComponent(` ${cash.receiptNumber.toLowerCase()} `)}`);
    expect(byReceipt.status).toBe(200);
    expect((await byReceipt.json()).payments).toEqual([{
      id: cash.id,
      receiptNumber: cash.receiptNumber,
      documentId: cash.documentId,
      method: "cash",
      amountCents: 60_000,
      reference: null,
      receivedAt: cash.receivedAt,
      receivedBy: h.cashier.actor.membershipId,
      receivedByName: "Akinyi Otieno",
      encounterId: null,
      patient: { id: patientId, name: "Test Patient", opNumber },
      reversedAt: null,
      reversalRequestId: null,
    }]);
    // The M-Pesa code is a payment's reference, as a card slip's is.
    expect((await found("q=auth%201234")).map(p => p.id)).toEqual([card.id]);
    expect((await found(`q=${opNumber.toLowerCase()}`)).map(p => p.id)).toEqual([card.id, cash.id]);
    expect((await found(`q=${opNumber}`)).map(p => p.id)).not.toContain(other.id);

    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "payment.searched"));
    expect(entry).toMatchObject({ actorId: h.cashier.id, entityType: "payment", detail: { query: cash.receiptNumber.toLowerCase(), on: null, results: 1 } });
  });

  it("by the patient's names only with the day it was paid, and marks one reversed", async () => {
    const { patientId } = await billed();
    const cash = await (await pay({ patientId, method: "cash", amountCents: 60_000 })).json();
    await call("POST", `/payments/${cash.id}/reverse`, h.facility.id, h.finance, { reason: "Wrong patient" });

    expect(await found("q=test%20pat")).toEqual([]);
    expect(await found(`q=test%20pat&on=${TODAY}`)).toMatchObject([{ id: cash.id, reversedAt: expect.any(String) }]);
    expect(await found(`q=test%20pat&on=${addDays(TODAY, -1)}`)).toEqual([]);
    // Each word typed starts a word of the names, a second middle name too.
    await pool.query("UPDATE patients SET middle_names = 'Jane Wanjiru' WHERE id = $1", [patientId]);
    expect(await found(`q=wanj%20test&on=${TODAY}`)).toMatchObject([{ id: cash.id }]);
    // The day narrows a number too.
    expect(await found(`q=${cash.receiptNumber}&on=${addDays(TODAY, -1)}`)).toEqual([]);
  });

  it("is kept to those who read receipts, and refuses a search too short or a day that is not one", async () => {
    expect((await find("q=RCT-1", h.nurse)).status).toBe(403);
    expect((await find("q=RCT-1", h.auditor)).status).toBe(200);
    expect((await find("q=R")).status).toBe(422);
    expect((await find("q=Test&on=yesterday")).status).toBe(422);
  });

  it("opened, names the patient and who took it", async () => {
    const { patientId } = await billed();
    const cash = await (await pay({ patientId, method: "cash", amountCents: 1_000 })).json();
    expect(cash).toMatchObject({ receivedByName: "Akinyi Otieno", patient: { id: patientId, name: "Test Patient", opNumber: await opNumberOf(patientId) } });
    expect(await (await call("GET", `/payments/${cash.id}`, h.facility.id, h.auditor)).json()).toMatchObject({ receivedByName: "Akinyi Otieno" });
  });
});

describe("in the database", () => {
  beforeEach(async () => {
    await openShift();
  });

  it("payments and allocations change only by reversal, whoever writes", async () => {
    const { patientId, invoiceId } = await billed();
    const payment = await (await pay({ patientId, method: "cash", amountCents: 10_000, invoiceId })).json();

    await expect(pool.query("UPDATE payments SET amount_cents = 100 WHERE id = $1", [payment.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("UPDATE allocations SET amount_cents = 100 WHERE payment_id = $1", [payment.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("DELETE FROM allocations WHERE payment_id = $1", [payment.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("DELETE FROM payments WHERE id = $1", [payment.id])).rejects.toMatchObject({ code: "23001" });
    // Reversed only with a reason, and never by the person who took it.
    await expect(pool.query("UPDATE payments SET reversed_at = now(), reversed_by = $2 WHERE id = $1", [payment.id, h.finance.actor.membershipId]))
      .rejects
      .toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE payments SET reversed_at = now(), reversed_by = received_by, reversal_reason = 'x' WHERE id = $1", [payment.id]))
      .rejects
      .toMatchObject({ code: "23514" });
  });

  it("an allocation never exceeds its payment (M2) or its bill (M3)", async () => {
    const { patientId, invoiceId } = await billed();
    const payment = await (await pay({ patientId, method: "cash", amountCents: 60_000 })).json();
    const [row] = await db.select().from(payments).where(eq(payments.id, payment.id));
    const insert = (cents: number) => pool.query(
      "INSERT INTO allocations (facility_id, payment_id, invoice_id, account_id, amount_cents, allocated_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [h.facility.id, payment.id, invoiceId, row.accountId, cents, row.receivedBy],
    );

    await expect(insert(50_900)).rejects.toMatchObject({ code: "23514" });
    await expect(insert(50_800)).resolves.toBeDefined();
    const { invoiceId: other } = await billed(patientId);
    await expect(pool.query(
      "INSERT INTO allocations (facility_id, payment_id, invoice_id, account_id, amount_cents, allocated_by) VALUES ($1, $2, $3, $4, 10000, $5)",
      [h.facility.id, payment.id, other, row.accountId, row.receivedBy],
    )).rejects.toMatchObject({ code: "23514" });
  });

  it("a closed shift never changes", async () => {
    const shift = (await (await call("GET", "/cashier-shifts/current", h.facility.id, h.cashier)).json()).shift;
    // Closed only with the cash counted.
    await expect(pool.query("UPDATE cashier_shifts SET closed_at = now() WHERE id = $1", [shift.id])).rejects.toMatchObject({ code: "23514" });
    await call("POST", `/cashier-shifts/${shift.id}/close`, h.facility.id, h.cashier, { declaredCashCents: 500_000 });

    await expect(pool.query("UPDATE cashier_shifts SET declared_cash_cents = 0 WHERE id = $1", [shift.id])).rejects.toMatchObject({ code: "23001" });
  });
});

describe("races", () => {
  beforeEach(async () => {
    await openShift();
  });

  it("one payment applied to two bills at once is never spent twice", async () => {
    const { patientId, invoiceId: first } = await billed();
    const { invoiceId: second } = await billed(patientId);
    const paymentId = await tx(t => recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 50_000 }, h.cashier.actor));

    const results = await Promise.allSettled([first, second].map(invoiceId =>
      tx(t => allocate(t, h.facility.id, { paymentId, invoiceId, amountCents: 40_000 }, h.clerk.actor))));

    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "exceeds_payment" });
  });

  it("a credit note taking back a payment waits for that payment's lock before the bill's, so it never deadlocks with the payment being applied (M8)", async () => {
    const { patientId, invoiceId } = await billed();
    const paymentId = (await (await pay({ patientId, method: "cash", amountCents: 50_000, invoiceId })).json()).id as string;
    const adjustmentId = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind: "credit_note", amountCents: 20_000, reason: "Returned unused" }, h.cashier.actor));
    let release!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // As allocate does: the payment's lock, then the bill's.
    const applying = tx(async (t) => {
      try {
        await t.select({ id: payments.id }).from(payments).where(eq(payments.id, paymentId)).for("update");
        holderPid = await backendPid(t);
      }
      finally {
        ready();
        await mayGo;
      }
      await t.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, invoiceId)).for("update");
    });
    await started;

    const approving = tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
    }
    const results = await Promise.allSettled([applying, approving]);
    expect(results.map(r => r.status === "rejected" ? (r.reason as { code?: string }).code ?? String(r.reason) : r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 30_800, balanceCents: 0 });
  });

  it("an allocation reversed by hand while a credit note is approved holds its payment's lock, then the bill's, so the take-back reads the bill as the reversal left it (M8)", async () => {
    const { patientId, invoiceId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 20_000, invoiceId });
    // Paid in full, by two payments.
    const newer = (await (await pay({ patientId, method: "cash", amountCents: 30_800, invoiceId })).json()).id as string;
    const [applied] = await db.select({ id: allocations.id }).from(allocations).where(eq(allocations.paymentId, newer));
    const adjustmentId = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind: "credit_note", amountCents: 5_000, reason: "Returned unused" }, h.cashier.actor));
    let release!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // The newer payment taken off the bill by hand, not yet committed.
    const reversing = tx(async (t) => {
      try {
        await reverseAllocation(t, h.facility.id, applied.id, "Applied to the wrong bill", h.finance.actor);
        holderPid = await backendPid(t);
      }
      finally {
        ready();
        await mayGo;
      }
    });
    await started;

    const approving = tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
    }
    const results = await Promise.allSettled([reversing, approving]);
    expect(results.map(r => r.status === "rejected" ? (r.reason as { code?: string }).code ?? String(r.reason) : r.status)).toEqual(["fulfilled", "fulfilled"]);
    // 30,800 was owed once the reversal committed, so the credit note took nothing back from the older payment.
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 20_000, balanceCents: 25_800 });
    expect((await (await call("GET", `/payments/${newer}`, h.facility.id, h.finance)).json()).unallocatedCents).toBe(30_800);
  });

  it("an allocation reversed by hand waits for its payment's lock before it takes the bill's (M8), so it never holds the bill while a credit note's approval holds the payment", async () => {
    const { patientId, invoiceId } = await billed();
    const paymentId = (await (await pay({ patientId, method: "cash", amountCents: 50_800, invoiceId })).json()).id as string;
    const [applied] = await db.select({ id: allocations.id }).from(allocations).where(eq(allocations.paymentId, paymentId));
    let release!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // As a credit note's approval does: the payment's lock first.
    const holding = tx(async (t) => {
      try {
        await t.select({ id: payments.id }).from(payments).where(eq(payments.id, paymentId)).for("update");
        holderPid = await backendPid(t);
      }
      finally {
        ready();
        await mayGo;
      }
    });
    await started;

    const reversing = tx(t => reverseAllocation(t, h.facility.id, applied.id, "Applied to the wrong bill", h.finance.actor));
    let bill: unknown;
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
      // Waiting for the payment, the reversal has not taken the bill.
      bill = await tx(async t => (await t.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, invoiceId)).for("update", { noWait: true })).length)
        .catch(err => pgErrorCode(err));
    }
    finally {
      release();
    }
    expect(bill).toBe(1);
    const results = await Promise.allSettled([holding, reversing]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 0 });
  });

  it("a payment applied to the bill after a credit note locked its payments, before it locked the bill, keeps the approval from finishing: nothing is kept, it is sent again, and then takes from that payment, the newest", async () => {
    const { patientId, invoiceId } = await billed();
    const older = (await (await pay({ patientId, method: "cash", amountCents: 20_000, invoiceId })).json()).id as string;
    const adjustmentId = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind: "credit_note", amountCents: 5_000, reason: "Returned unused" }, h.cashier.actor));
    const paymentId = await tx(t => recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 30_800 }, h.cashier.actor));
    let release!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // The rest of the bill paid, not yet committed: the credit note locks the first payment alone, then waits for the bill.
    const applying = tx(async (t) => {
      try {
        await allocate(t, h.facility.id, { paymentId, invoiceId, amountCents: 30_800 }, h.clerk.actor);
        holderPid = await backendPid(t);
      }
      finally {
        ready();
        await mayGo;
      }
    });
    await started;

    const approving = tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
    }
    const results = await Promise.allSettled([applying, approving]);
    expect(results.map(r => r.status === "rejected" ? pgErrorCode(r.reason) ?? (r.reason as { code?: string }).code ?? String(r.reason) : r.status)).toEqual(["fulfilled", PG_ERRORS.SERIALIZATION_FAILURE]);
    // Nothing kept: both payments are still on the bill whole, and the credit note still waits.
    const unallocated = async (id: string) => (await (await call("GET", `/payments/${id}`, h.facility.id, h.finance)).json()).unallocatedCents;
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 50_800, balanceCents: 0 });
    expect([await unallocated(older), await unallocated(paymentId)]).toEqual([0, 0]);
    await tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor));
    // The older alone could have covered it: taken from the newest, as a credit note takes back.
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 45_800, balanceCents: 0 });
    expect([await unallocated(older), await unallocated(paymentId)]).toEqual([0, 5_000]);
  });

  it("a credit note locks the bill's payments oldest first, then by id, as finalising locks a visit's, so the two never wait on each other (M8)", async () => {
    const { patientId, invoiceId } = await billed();
    // Two payments, and the one with the id that sorts after received an hour before: by id alone, the credit note
    // would lock the newer first.
    const [newer, older] = (await tx(async t => [
      await recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 20_000, invoiceId }, h.cashier.actor),
      await recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 20_000, invoiceId }, h.cashier.actor),
    ])).sort();
    await triggersOff([["UPDATE payments SET received_at = received_at - interval '1 hour' WHERE id = $1", [older]]]);
    const adjustmentId = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind: "credit_note", amountCents: 5_000, reason: "Returned unused" }, h.cashier.actor));
    let release!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // As finalising another bill of the visit does: its payments, oldest first; the first held.
    const finalising = tx(async (t) => {
      try {
        await t.select({ id: payments.id }).from(payments).where(eq(payments.id, older)).for("update");
        holderPid = await backendPid(t);
      }
      finally {
        ready();
        await mayGo;
      }
      await t.select({ id: payments.id }).from(payments).where(eq(payments.id, newer)).for("update");
    });
    await started;

    const approving = tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
    }
    const results = await Promise.allSettled([finalising, approving]);
    expect(results.map(r => r.status === "rejected" ? pgErrorCode(r.reason) ?? String(r.reason) : r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await invoice(invoiceId)).toMatchObject({ paidCents: 40_000, balanceCents: 5_800 });
  });

  it("a payment and an adjustment at once never take off more than the bill", async () => {
    const { patientId, invoiceId } = await billed();
    const adjustmentId = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind: "waiver", amountCents: 30_000, reason: "Charity" }, h.cashier.actor));
    const paymentId = await tx(t => recordPayment(t, h.facility.id, { patientId, method: "cash", amountCents: 30_000 }, h.cashier.actor));

    const results = await Promise.allSettled([
      tx(t => approveAdjustment(t, h.facility.id, adjustmentId, h.finance.actor)),
      tx(t => allocate(t, h.facility.id, { paymentId, invoiceId, amountCents: 30_000 }, h.clerk.actor)),
    ]);

    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(["exceeds_balance", "exceeds_invoice"]).toContain((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code);
  });
});
