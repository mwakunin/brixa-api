import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, Person, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, cashierShifts, mpesaSettings, mpesaTransactions } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { approveAdjustment, approveReversal, requestAdjustment, requestReversal } from "@/lib/adjustments";
import { addDays } from "@/lib/dates";
import { assignTransaction, rejectTransaction } from "@/lib/mpesa";
import { openShift, recordPayment } from "@/lib/payments";
import { resetDb } from "@/test/helpers";
import { at, call, hospital, TODAY } from "@/test/hospital";

let h: Hospital;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
});

const tx = <T>(fn: Parameters<typeof runAsFacility<T>>[1]) => runAsFacility(h.facility.id, fn);
const yesterday = () => addDays(TODAY, -1);

function report(query = "", as: Person = h.finance) {
  return call("GET", `/reports/takings${query}`, h.facility.id, as);
}
const takings = async (query = "") => (await report(query)).json();
const pay = async (body: Record<string, unknown>, as: Person = h.cashier) => (await call("POST", "/payments", h.facility.id, as, body)).json();

/** A patient's closed visit with a finalised KES 508 bill (a consultation and three tablets). */
async function billed() {
  const patientId = await h.patient();
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
  for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
    await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
  const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id;
  expect((await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk)).status).toBe(200);
  await call("POST", `/encounters/${encounterId}/close`, h.facility.id, h.nurse);
  return { patientId, invoiceId: invoiceId as string };
}

let receipts = 0;
/** An M-Pesa transaction Safaricom took at `transactedAt`, waiting to be placed on a patient. */
async function paybill(source: "c2b" | "stk", amountCents: number, transactedAt: Date, sent: { shortcode?: string; cameOnReplacedToken?: boolean } = {}) {
  receipts += 1;
  const [transaction] = await db.insert(mpesaTransactions).values({
    facilityId: h.facility.id,
    source,
    transactionId: `SKT${String(receipts).padStart(7, "0")}`,
    shortcode: "600100",
    msisdn: "+254712345678",
    amountCents,
    transactedAt,
    rawPayload: {},
    ...sent,
  }).returning();
  return transaction.id;
}
/** The same, placed on the patient by finance. */
async function mpesa(patientId: string, source: "c2b" | "stk", amountCents: number, transactedAt: Date) {
  const id = await paybill(source, amountCents, transactedAt);
  return tx(t => assignTransaction(t, h.facility.id, id, { patientId }, h.finance.actor));
}

const zero = { count: 0, amountCents: 0 };

describe("the takings", () => {
  it("count each way of paying on the day it was received, M-Pesa when Safaricom took it, less what was given back", async () => {
    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
    const { patientId, invoiceId } = await billed();

    // Today: cash over the bill, the rest kept as credit and given back in cash; card; a bank transfer.
    const cash = await pay({ patientId, method: "cash", amountCents: 60_000, invoiceId });
    await pay({ patientId, method: "card", amountCents: 20_000, reference: "AUTH 1234" });
    await pay({ patientId, method: "bank", amountCents: 10_000, reference: "FT26120912345" }, h.finance);
    const refund = await (await call("POST", `/payments/${cash.id}/refunds`, h.facility.id, h.clerk, { reason: "Paid over the bill" })).json();
    expect((await call("POST", `/refunds/${refund.id}/approve`, h.facility.id, h.finance)).status).toBe(200);
    expect((await call("POST", `/refunds/${refund.id}/start-payout`, h.facility.id, h.cashier)).status).toBe(200);
    expect((await call("POST", `/refunds/${refund.id}/pay`, h.facility.id, h.cashier, { method: "cash" })).status).toBe(200);
    // M-Pesa by the time Safaricom took it, not when it was placed: one just after midnight, one just before.
    await mpesa(patientId, "c2b", 30_000, at(0, 0.01));
    await mpesa(patientId, "stk", 5_000, at(0, 0.02));
    await mpesa(patientId, "c2b", 7_000, at(-1, 23.99));
    // Yesterday evening.
    await tx(t => recordPayment(t, h.facility.id, { patientId, method: "bank", amountCents: 40_000, reference: "FT26120800001" }, h.finance.actor, at(-1, 20)));

    expect(await takings()).toMatchObject({
      from: TODAY,
      to: TODAY,
      byMethod: [
        { method: "mpesa_c2b", count: 1, amountCents: 30_000 },
        { method: "mpesa_stk", count: 1, amountCents: 5_000 },
        { method: "cash", count: 1, amountCents: 60_000 },
        { method: "card", count: 1, amountCents: 20_000 },
        { method: "bank", count: 1, amountCents: 10_000 },
      ],
      taken: { count: 5, amountCents: 125_000 },
      givenBack: {
        count: 1,
        amountCents: 9_200,
        byMethod: [
          { method: "mpesa", ...zero },
          { method: "cash", count: 1, amountCents: 9_200 },
          { method: "card", ...zero },
          { method: "bank", ...zero },
        ],
      },
      netCents: 115_800,
      reversed: zero,
    });
    expect(await takings(`?from=${yesterday()}`)).toMatchObject({
      from: yesterday(),
      to: yesterday(),
      byMethod: [
        { method: "mpesa_c2b", count: 1, amountCents: 7_000 },
        { method: "mpesa_stk", ...zero },
        { method: "cash", ...zero },
        { method: "card", ...zero },
        { method: "bank", count: 1, amountCents: 40_000 },
      ],
      taken: { count: 2, amountCents: 47_000 },
      givenBack: zero,
      netCents: 47_000,
    });
    // Both days at once.
    expect(await takings(`?from=${yesterday()}&to=${TODAY}`)).toMatchObject({ taken: { count: 7, amountCents: 172_000 }, netCents: 162_800 });
  });

  it("leave out a payment reversed as recorded in error, and say how much was", async () => {
    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
    const { patientId } = await billed();
    await pay({ patientId, method: "cash", amountCents: 50_800 });
    const twice = await pay({ patientId, method: "cash", amountCents: 50_800 });
    // A refund paid out and then found recorded in error is not given back either.
    const refund = await (await call("POST", `/payments/${twice.id}/refunds`, h.facility.id, h.clerk, { reason: "Paid twice" })).json();
    await call("POST", `/refunds/${refund.id}/approve`, h.facility.id, h.finance);
    await call("POST", `/refunds/${refund.id}/start-payout`, h.facility.id, h.cashier);
    await call("POST", `/refunds/${refund.id}/pay`, h.facility.id, h.cashier, { method: "cash" });
    expect((await call("POST", `/refunds/${refund.id}/reverse`, h.facility.id, h.finance, { reason: "Recorded in error" })).status).toBe(200);
    expect((await call("POST", `/payments/${twice.id}/reverse`, h.facility.id, h.finance, { reason: "Recorded twice" })).status).toBe(200);

    const found = await takings();
    expect(found).toMatchObject({
      taken: { count: 1, amountCents: 50_800 },
      givenBack: { count: 0, amountCents: 0 },
      netCents: 50_800,
      reversed: { count: 1, amountCents: 50_800 },
    });
    expect(found.byMethod.find((m: { method: string }) => m.method === "cash")).toEqual({ method: "cash", count: 1, amountCents: 50_800 });
    // The shift's cash expected leaves it out in the same way.
    expect(found.shifts).toMatchObject([{ cashCents: 50_800, expectedCashCents: 550_800 }]);
  });

  it("count waivers, credit notes and write-offs on the day they were approved, as money let go, never as money taken", async () => {
    const bills = [await billed(), await billed(), await billed(), await billed()];
    const adjust = async (invoiceId: string, kind: "waiver" | "credit_note" | "write_off", amountCents: number, approvedAt?: Date) => {
      const id = await tx(t => requestAdjustment(t, h.facility.id, { invoiceId, kind, amountCents, reason: "Charity" }, h.clerk.actor));
      if (approvedAt)
        await tx(t => approveAdjustment(t, h.facility.id, id, h.finance.actor, approvedAt));
      return id;
    };
    await adjust(bills[0].invoiceId, "waiver", 10_000, new Date());
    await adjust(bills[1].invoiceId, "credit_note", 5_000, new Date());
    await adjust(bills[1].invoiceId, "waiver", 3_000, at(-1, 12));
    await adjust(bills[2].invoiceId, "write_off", 50_800);
    // Approved today, then reversed: it stands no more.
    const reversedId = await adjust(bills[3].invoiceId, "waiver", 2_000, new Date());
    const reversal = await tx(t => requestReversal(t, h.facility.id, reversedId, "Waived by mistake", h.clerk.actor));
    await tx(t => approveReversal(t, h.facility.id, reversal, h.finance.actor));

    const found = await takings();
    expect(found.letGo).toEqual([
      { kind: "waiver", count: 1, amountCents: 10_000 },
      { kind: "credit_note", count: 1, amountCents: 5_000 },
      { kind: "write_off", ...zero },
    ]);
    expect(found).toMatchObject({ taken: zero, netCents: 0 });
    expect((await takings(`?from=${yesterday()}`)).letGo[0]).toEqual({ kind: "waiver", count: 1, amountCents: 3_000 });
  });

  it("split what was taken by the service it paid for, in proportion over the bill, the rest not on a bill", async () => {
    await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
    const [first, second, third] = [await billed(), await billed(), await billed()];
    // KES 600 over a KES 508 bill: 500 for the consultation, 8 for the tablets, 92 kept as credit.
    await pay({ patientId: first.patientId, method: "cash", amountCents: 60_000, invoiceId: first.invoiceId });
    // KES 100 towards a bill: 98 to the consultation and 2 to the tablets, by the largest remainders.
    const part = await pay({ patientId: second.patientId, method: "card", amountCents: 10_000, reference: "AUTH 1", invoiceId: second.invoiceId });
    // Paid on a bill, then reversed: neither taken nor paid for anything.
    const wrong = await pay({ patientId: third.patientId, method: "cash", amountCents: 50_800, invoiceId: third.invoiceId });
    expect((await call("POST", `/payments/${wrong.id}/reverse`, h.facility.id, h.finance, { reason: "Recorded on the wrong patient" })).status).toBe(200);

    const found = await takings();
    expect(found).toMatchObject({
      taken: { count: 2, amountCents: 70_000 },
      byService: [{ category: "consultation", amountCents: 59_800 }, { category: "drug", amountCents: 1_000 }],
      notOnABillCents: 9_200,
    });

    // Taken off the bill again, the KES 100 is credit: on no bill.
    expect((await call("POST", `/allocations/${part.allocations[0].id}/reverse`, h.facility.id, h.finance, { reason: "Wrong bill" })).status).toBe(200);
    expect(await takings()).toMatchObject({
      byService: [{ category: "consultation", amountCents: 50_000 }, { category: "drug", amountCents: 800 }],
      notOnABillCents: 19_200,
    });

    // Received yesterday and placed on a bill today: it belongs to the day it was received.
    const earlier = await tx(t => recordPayment(t, h.facility.id, { patientId: second.patientId, method: "bank", amountCents: 40_000, reference: "FT26120800002" }, h.finance.actor, at(-1, 20)));
    expect((await call("POST", `/payments/${earlier}/allocations`, h.facility.id, h.finance, { invoiceId: second.invoiceId })).status).toBe(201);
    expect((await takings()).byService).toEqual([{ category: "consultation", amountCents: 50_000 }, { category: "drug", amountCents: 800 }]);
    expect(await takings(`?from=${yesterday()}`)).toMatchObject({
      taken: { count: 1, amountCents: 40_000 },
      byService: [{ category: "consultation", amountCents: 39_400 }, { category: "drug", amountCents: 600 }],
      notOnABillCents: 0,
    });
  });

  it("round each service's share of a payment, not each line's", async () => {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
    // Two consultations of KES 500 and KES 600 of tablets: one shilling of it is 0.625 consultation, 0.375 drug.
    for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.consultation, "1"], [h.items.tablet, "240"]])
      expect((await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" })).status).toBe(201);
    const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id;
    expect((await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk)).status).toBe(200);
    await pay({ patientId, method: "bank", amountCents: 100, reference: "FT26120900003", invoiceId }, h.finance);

    // Line by line, each consultation's 0.3125 would lose to the tablets' 0.375.
    expect((await takings()).byService).toEqual([{ category: "consultation", amountCents: 100 }]);
  });

  it("count the paybill's own transactions by Safaricom's time: placed on a patient, waiting, or set aside", async () => {
    const patientId = await h.patient();
    await mpesa(patientId, "c2b", 30_000, at(0, 1));
    await paybill("c2b", 7_000, at(0, 2));
    const paidInError = await paybill("stk", 2_000, at(0, 3));
    await tx(t => rejectTransaction(t, h.facility.id, paidInError, "Paid in error", h.finance.actor));
    await paybill("c2b", 9_000, at(-1, 12));

    const found = await takings();
    expect(found.mpesa).toEqual({
      received: { count: 3, amountCents: 39_000 },
      placed: { count: 1, amountCents: 30_000 },
      waiting: { count: 1, amountCents: 7_000 },
      toCheck: zero,
      setAside: { count: 1, amountCents: 2_000 },
    });
    // Only what was placed is money taken.
    expect(found.taken).toEqual({ count: 1, amountCents: 30_000 });
    expect((await takings(`?from=${yesterday()}`)).mpesa).toMatchObject({ received: { count: 1, amountCents: 9_000 }, waiting: { count: 1, amountCents: 9_000 } });
  });

  it("keep apart, to check, what waits and may not be on the paybill's statement", async () => {
    await db.insert(mpesaSettings).values({ facilityId: h.facility.id, shortcode: "600100", credentials: "sealed", callbackToken: "t".repeat(43), updatedBy: h.finance.actor.membershipId });
    const patientId = await h.patient();
    await paybill("c2b", 7_000, at(0, 1));
    await paybill("c2b", 3_000, at(0, 2), { cameOnReplacedToken: true });
    await paybill("c2b", 4_000, at(0, 3), { shortcode: "600200" });
    // Checked and placed: placed, like any other.
    const checked = await paybill("c2b", 5_000, at(0, 4), { cameOnReplacedToken: true });
    await tx(t => assignTransaction(t, h.facility.id, checked, { patientId }, h.finance.actor));

    expect((await takings()).mpesa).toEqual({
      received: { count: 4, amountCents: 19_000 },
      placed: { count: 1, amountCents: 5_000 },
      waiting: { count: 1, amountCents: 7_000 },
      toCheck: { count: 2, amountCents: 7_000 },
      setAside: zero,
    });
  });

  it("list each shift on the day it was closed, in the order closed, and one still open only today", async () => {
    const shift = async (as: StaffMember, openedAt: Date, closedAt?: Date) => {
      const id = await tx(t => openShift(t, h.facility.id, 200_000, as.actor, openedAt));
      if (closedAt)
        await db.update(cashierShifts).set({ closedAt, declaredCashCents: 195_000, closedBy: as.actor.membershipId }).where(eq(cashierShifts.id, id));
      return id;
    };
    // Closed at the very start of a day: on that day.
    const midnight = await shift(h.finance, at(-3, 20), at(-2, 0));
    const before = await shift(h.cashier, at(-2, 8), at(-2, 17));
    const night = await shift(h.cashier, at(-1, 20), at(0, 0.5));
    // Open since yesterday, and since just after midnight.
    const sinceYesterday = await shift(h.finance, at(-1, 9));
    const now = await shift(h.cashier, at(0, 0.6));

    const ids = async (query: string) => (await takings(query)).shifts.map((s: { id: string }) => s.id);
    expect(await ids("")).toEqual([night, sinceYesterday, now]);
    // Yesterday: the night shift ended today, and one still open is not yet counted.
    expect(await ids(`?from=${yesterday()}`)).toEqual([]);
    expect(await ids(`?from=${addDays(TODAY, -2)}`)).toEqual([midnight, before]);
    expect(await ids(`?from=${addDays(TODAY, -3)}&to=${TODAY}`)).toEqual([midnight, before, night, sinceYesterday, now]);
    expect(await ids(`?from=${addDays(TODAY, 1)}`)).toEqual([]);

    const [closed, open] = (await takings("")).shifts;
    expect(closed).toMatchObject({ openingFloatCents: 200_000, expectedCashCents: 200_000, declaredCashCents: 195_000, varianceCents: -5_000 });
    expect(open).toMatchObject({ closedAt: null, varianceCents: null });
  });

  it("are read by finance, the facility admin and the auditor, each read audited", async () => {
    for (const person of [h.cashier, h.clerk, h.nurse])
      expect((await report("", person)).status).toBe(403);
    for (const person of [h.finance, h.admin, h.auditor])
      expect((await report(`?from=${yesterday()}&to=${TODAY}`, person)).status).toBe(200);

    const entries = await db.select().from(auditLog).where(and(eq(auditLog.facilityId, h.facility.id), eq(auditLog.action, "report.takings_viewed")));
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ entityType: "facility", entityId: h.facility.id, detail: { from: yesterday(), to: TODAY } });
    expect(entries[0].summary).toMatch(/^Viewed the takings from \d{1,2} \w+ \d{4} to \d{1,2} \w+ \d{4}$/);
  });

  it("cover at most 31 days, given from the first", async () => {
    const status = async (query: string) => (await report(query)).status;
    expect(await status(`?from=${addDays(TODAY, -30)}&to=${TODAY}`)).toBe(200);
    expect(await status(`?from=${addDays(TODAY, -31)}&to=${TODAY}`)).toBe(422);
    expect(await status(`?from=${TODAY}&to=${yesterday()}`)).toBe(422);
    expect(await status(`?to=${TODAY}`)).toBe(422);
    expect(await status("?from=2026-02-30")).toBe(422);
    // Days whose instants the database cannot hold, or whose next day has five digits.
    for (const day of ["0000-06-15", "0001-01-01", "1899-12-31", "9999-12-31"])
      expect(await status(`?from=${day}`)).toBe(422);
    expect(await status(`?from=1900-01-01`)).toBe(200);
  });
});
