import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { AppDb } from "@/db";
import type { Hospital, Person } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, documents, user } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { approvePaymentReversal } from "@/lib/payment-reversals";
import { reversePayment } from "@/lib/payments";
import { backendPid, resetDb, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** Asking for a payment to be reversed (gap 54). */

let h: Hospital;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
  await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
});

async function refusal(res: Response) {
  return [res.status, (await res.json()).code];
}

/** A KES 508 bill, finalised. */
async function billed() {
  const patientId = await h.patient();
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
  for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
    await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
  const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id;
  await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk);
  return { patientId, invoiceId: invoiceId as string };
}

/** A payment: in cash by the cashier, or by bank transfer by whoever is named. */
async function paid(body: Record<string, unknown> = {}, as: Person = h.cashier) {
  const { patientId, invoiceId } = await billed();
  const method = as === h.cashier ? { method: "cash" } : { method: "bank", reference: "FT1234" };
  return (await call("POST", "/payments", h.facility.id, as, { patientId, invoiceId, amountCents: 50_800, ...method, ...body })).json();
}

function ask(paymentId: string, as: Person = h.clerk, why: unknown = { reason: "wrong_patient" }) {
  return call("POST", `/payments/${paymentId}/reversals`, h.facility.id, as, why);
}
function decide(id: string, decision: "approve" | "reject" | "withdraw", as: Person, why: unknown = { reason: "not_justified" }) {
  return call("POST", `/payment-reversals/${id}/${decision}`, h.facility.id, as, decision === "reject" ? why : undefined);
}
const payment = async (id: string) => (await call("GET", `/payments/${id}`, h.facility.id, h.finance)).json();

describe("payment reversals", () => {
  it("are asked for by whoever handles bills, and approving one reverses the payment at once", async () => {
    await db.update(user).set({ name: "Neema Cashier" }).where(eq(user.id, h.cashier.id));
    await db.update(user).set({ name: "Juma Clerk" }).where(eq(user.id, h.clerk.id));
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const taken = await paid();

    expect((await ask(taken.id, h.nurse)).status).toBe(403);
    expect((await ask(taken.id, h.clerk, { reason: "other" })).status).toBe(422);
    const asked = await ask(taken.id);
    expect(asked.status).toBe(201);
    const request = await asked.json();
    expect(request).toMatchObject({
      paymentId: taken.id,
      receiptNumber: taken.receiptNumber,
      amountCents: 50_800,
      method: "cash",
      receivedByName: "Neema Cashier",
      patient: { name: "Test Patient" },
      reason: "wrong_patient",
      note: null,
      status: "pending",
      requestedByName: "Juma Clerk",
      decidedBy: null,
      rejectionReason: null,
    });
    expect(await payment(taken.id)).toMatchObject({ reversedAt: null, reversalRequestId: request.id });
    expect(await refusal(await ask(taken.id, h.cashier))).toEqual([409, "reversal_open"]);
    expect((await decide(request.id, "approve", h.cashier)).status).toBe(403);

    const approved = await decide(request.id, "approve", h.finance);
    expect(await approved.json()).toMatchObject({ status: "approved", decidedByName: "Baraka Mwangi" });
    const after = await payment(taken.id);
    expect(after).toMatchObject({ reversedAt: expect.any(String), reversalReason: "Wrong patient", reversalRequestId: null, unallocatedCents: 0 });
    expect((await (await call("GET", `/invoices/${after.allocations[0].invoiceId}`, h.facility.id, h.finance)).json()).balanceCents).toBe(50_800);
    const [receipt] = await db.select().from(documents).where(eq(documents.id, taken.documentId));
    expect(receipt.voidReason).toBe("Wrong patient");
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "payment.reversed"));
    expect(entry).toMatchObject({ actorId: h.finance.id, entityId: taken.id, detail: { requestId: request.id } });

    expect(await refusal(await ask(taken.id))).toEqual([409, "already_reversed"]);
    expect(await refusal(await decide(request.id, "approve", h.admin))).toEqual([409, "not_pending"]);
  });

  it("keep the note with the reason, on the payment and its receipt", async () => {
    const taken = await paid();
    const request = await (await ask(taken.id, h.cashier, { reason: "wrong_amount", note: "Was KES 580" })).json();
    expect(request).toMatchObject({ reason: "wrong_amount", note: "Was KES 580", requestedBy: h.cashier.actor.membershipId });

    await decide(request.id, "approve", h.admin);
    expect(await payment(taken.id)).toMatchObject({ reversalReason: "Wrong amount: Was KES 580" });
  });

  it("are decided by neither the asker nor whoever took the payment, and withdrawn only by the asker", async () => {
    const taken = await paid({}, h.finance);
    const first = await (await ask(taken.id)).json();
    expect(await refusal(await decide(first.id, "approve", h.finance))).toEqual([409, "took_it"]);
    expect(await refusal(await decide(first.id, "reject", h.finance))).toEqual([409, "took_it"]);
    expect((await decide(first.id, "reject", h.admin, {})).status).toBe(422);
    expect(await (await decide(first.id, "reject", h.admin, { reason: "talk_first", note: "See me" })).json())
      .toMatchObject({ status: "rejected", rejectionReason: "talk_first", rejectionNote: "See me" });
    expect(await payment(taken.id)).toMatchObject({ reversedAt: null, reversalRequestId: null });

    const second = await (await ask(taken.id, h.admin)).json();
    expect(await refusal(await decide(second.id, "approve", h.admin))).toEqual([409, "own_request"]);
    expect(await refusal(await decide(second.id, "reject", h.admin))).toEqual([409, "own_request"]);
    expect(await refusal(await decide(second.id, "withdraw", h.clerk))).toEqual([409, "not_requester"]);
    expect(await (await decide(second.id, "withdraw", h.admin)).json()).toMatchObject({ status: "withdrawn" });
    expect(await refusal(await decide(second.id, "approve", h.admin))).toEqual([409, "not_pending"]);

    // Whoever took it may ask, too.
    expect((await ask(taken.id, h.finance)).status).toBe(201);
    const audited = await db.select().from(auditLog).where(eq(auditLog.entityId, taken.id));
    expect(audited.map(a => a.action)).toEqual(expect.arrayContaining(["payment.reversal_requested", "payment.reversal_rejected", "payment.reversal_withdrawn"]));
  });

  it("are decided by reversing the payment directly: approved, or withdrawn when the asker reverses it", async () => {
    const first = await paid();
    const byClerk = await (await ask(first.id)).json();
    await call("POST", `/payments/${first.id}/reverse`, h.facility.id, h.finance, { reason: "Recorded twice" });
    expect((await (await call("GET", "/payment-reversals", h.facility.id, h.finance)).json()).reversals)
      .toMatchObject([{ id: byClerk.id, status: "approved", decidedBy: h.finance.actor.membershipId }]);

    const second = await paid();
    const byFinance = await (await ask(second.id, h.finance)).json();
    expect((await call("POST", `/payments/${second.id}/reverse`, h.facility.id, h.finance, { reason: "Recorded twice" })).status).toBe(200);
    expect((await (await call("GET", "/payment-reversals", h.facility.id, h.finance)).json()).reversals[0])
      .toMatchObject({ id: byFinance.id, status: "withdrawn", decidedBy: h.finance.actor.membershipId });
  });

  it("wait while a refund out of the payment stands", async () => {
    const { patientId } = await billed();
    const deposit = await (await call("POST", "/payments", h.facility.id, h.cashier, { patientId, method: "cash", amountCents: 50_000 })).json();
    const request = await (await ask(deposit.id)).json();
    const refund = await (await call("POST", `/payments/${deposit.id}/refunds`, h.facility.id, h.clerk, { reason: "Cover came through", amountCents: 10_000 })).json();
    await call("POST", `/refunds/${refund.id}/approve`, h.facility.id, h.finance);

    expect(await refusal(await decide(request.id, "approve", h.finance))).toEqual([409, "has_refunds"]);
    await decide(request.id, "withdraw", h.clerk);
    expect(await refusal(await ask(deposit.id))).toEqual([409, "has_refunds"]);
  });

  it("are listed for those who read receipts, audited, and found on the payment's search", async () => {
    const taken = await paid();
    const request = await (await ask(taken.id)).json();

    const listed = await (await call("GET", "/payment-reversals?status=pending", h.facility.id, h.auditor)).json();
    expect(listed.reversals.map((r: { id: string }) => r.id)).toEqual([request.id]);
    expect((await (await call("GET", "/payment-reversals?status=approved", h.facility.id, h.finance)).json()).reversals).toEqual([]);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "payment.reversals_listed"))).toHaveLength(2);
    expect((await call("GET", "/payment-reversals", h.facility.id, h.nurse)).status).toBe(403);

    const found = await (await call("GET", `/payments?q=${taken.receiptNumber}&on=${TODAY}`, h.facility.id, h.cashier)).json();
    expect(found.payments).toMatchObject([{ id: taken.id, reversalRequestId: request.id }]);
  });

  it("are neither asked for, decided nor seen from another facility", async () => {
    const taken = await paid();
    const request = await (await ask(taken.id)).json();
    const elsewhere = await hospital();

    expect((await call("POST", `/payments/${taken.id}/reversals`, elsewhere.facility.id, elsewhere.clerk, { reason: "wrong_patient" })).status).toBe(404);
    expect((await call("POST", `/payment-reversals/${request.id}/approve`, elsewhere.facility.id, elsewhere.finance)).status).toBe(404);
    expect((await (await call("GET", "/payment-reversals", elsewhere.facility.id, elsewhere.finance)).json()).reversals).toEqual([]);
  });
});

describe("payment reversals in the database", () => {
  it("keep one waiting per payment, decided by someone else, and never changed once decided", async () => {
    const taken = await paid();
    const request = await (await ask(taken.id)).json();

    await expect(pool.query(
      "INSERT INTO payment_reversals (facility_id, payment_id, reason, requested_by) VALUES ($1, $2, 'wrong_amount', $3)",
      [h.facility.id, taken.id, h.cashier.actor.membershipId],
    )).rejects.toMatchObject({ code: "23505" });
    await expect(pool.query(
      "UPDATE payment_reversals SET status = 'approved', decided_by = requested_by, decided_at = now() WHERE id = $1",
      [request.id],
    )).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE payment_reversals SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1", [request.id, h.finance.actor.membershipId]))
      .rejects
      .toMatchObject({ code: "23514" });

    await decide(request.id, "reject", h.finance);
    await expect(pool.query("UPDATE payment_reversals SET rejection_note = 'Changed my mind' WHERE id = $1", [request.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("DELETE FROM payment_reversals WHERE id = $1", [request.id])).rejects.toMatchObject({ code: "23001" });
  });

  it("reverse a payment once when a request is approved as finance reverses it directly, whichever comes first", async () => {
    /** Runs `first` and holds its locks until `second` is seen waiting on them; both outcomes, in that order. */
    async function oneAfterTheOther(first: (tx: AppDb) => Promise<unknown>, second: (tx: AppDb) => Promise<unknown>) {
      let release!: () => void;
      let ready!: () => void;
      const mayCommit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let holderPid = 0;
      const held = runAsFacility(h.facility.id, async (tx) => {
        try {
          await first(tx);
          holderPid = await backendPid(tx);
        }
        finally {
          ready();
          await mayCommit;
        }
      });
      await started;
      const waited = runAsFacility(h.facility.id, second);
      try {
        expect(await waitForBlockedBackend(holderPid)).toBe(true);
      }
      finally {
        release();
      }
      return Promise.allSettled([held, waited]);
    }

    for (const approvedFirst of [true, false]) {
      const taken = await paid();
      const request = await (await ask(taken.id)).json();
      const approve = (t: AppDb) => approvePaymentReversal(t, h.facility.id, request.id, h.finance.actor);
      const reverse = (t: AppDb) => reversePayment(t, h.facility.id, taken.id, "Recorded twice", h.admin.actor);

      const [held, waited] = await (approvedFirst ? oneAfterTheOther(approve, reverse) : oneAfterTheOther(reverse, approve));

      expect(held.status).toBe("fulfilled");
      expect(waited).toMatchObject({ status: "rejected", reason: { code: approvedFirst ? "already_reversed" : "not_pending" } });
      expect(await payment(taken.id)).toMatchObject({ reversedAt: expect.any(String), reversalRequestId: null });
    }
  });
});
