import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AppDb } from "@/db";

import { accounts, cashierShifts, documents, patientNumbers, patients, payments, refunds } from "@/db/schema";

import type { PrintedContent } from "./document-content";
import type { PatientActor } from "./patients";
import type { Rejection, RejectionReason } from "./rejections";

import { unallocatedCents } from "./allocations";
import { recordAudit } from "./audit";
import { billedFields } from "./billing";
import { issueDocument, voidDocument } from "./documents";
import { memberNames, nameIn } from "./member-names";
import { formatKes } from "./money";
import { rejectionColumns, rejectionWords } from "./rejections";

/**
 * Refunds (SCHEMA.md §7.4): unused credit paid back from one payment.
 *
 * A biller asks; the finance manager or the facility admin approves, never
 * the person who asked (rule 24; decided 2026-11-06). Approving takes the
 * payment's lock, then the refund's (M8), and from then until it is reversed
 * the refund holds its share of the payment (M2). A cashier pays it out
 * later, and only then is it numbered and printed (rule 20). Cash and card go
 * back through the cashier's open shift, and cash lowers what the drawer
 * should hold. Reversing cancels an approval not yet paid out, or corrects a
 * payout recorded in error; it is finance's, never whoever paid it out.
 *
 * M-Pesa and bank money moves outside the app, so a cashier starts that
 * payout first (decided 2026-12-20): from then only they record it, nobody
 * else starts or pays it, and finance does not reverse it. They release it
 * if it does not go ahead, or finance or the in-charge does, with a reason;
 * their shift does not close while they hold one. Cash and card are paid at
 * the desk in one step.
 */

type RefundRow = typeof refunds.$inferSelect;
type PaymentRow = typeof payments.$inferSelect;
export type RefundStatus = RefundRow["status"];
export type RefundMethod = NonNullable<RefundRow["method"]>;

export class RefundError extends Error {
  constructor(readonly code:
    | "payment_not_found"
    | "payment_reversed"
    | "nothing_to_refund"
    | "exceeds_payment"
    | "not_found"
    | "not_pending"
    | "same_person"
    | "not_requester"
    | "not_approved"
    | "already_paid"
    | "already_reversed"
    | "shift_required"
    | "paid_by_you"
    | "payout_held"
    | "start_first"
    | "not_started"
    | "not_starter"
    | "reason_required"
    | "release_first") {
    super({
      payment_not_found: "No such payment",
      payment_reversed: "This payment has been reversed",
      nothing_to_refund: "Nothing is left on this payment to refund",
      exceeds_payment: "That is more than is left on the payment",
      not_found: "No such refund",
      not_pending: "This refund has already been decided",
      same_person: "Someone other than the requester must decide this",
      not_requester: "Only the person who asked can withdraw it",
      not_approved: "Only an approved refund is paid out or reversed",
      already_paid: "This refund has already been paid out",
      already_reversed: "This refund is already reversed",
      shift_required: "Open a shift before paying out cash or card",
      paid_by_you: "Someone other than the person who paid it out must reverse it",
      payout_held: "Another cashier has started paying this refund out",
      start_first: "Start the payout before paying out by M-Pesa or bank",
      not_started: "Nobody has started paying this refund out",
      not_starter: "Only the cashier who started this payout, finance or the in-charge can release it",
      reason_required: "Say why you are releasing another cashier's payout",
      release_first: "This refund is being paid out: release the payout first",
    }[code]);
    this.name = "RefundError";
  }
}

const METHODS: Record<RefundMethod, string> = { cash: "Cash", card: "Card", bank: "Bank transfer", mpesa: "M-Pesa" };

async function findPayment(tx: AppDb, paymentId: string, lock: boolean): Promise<PaymentRow> {
  const query = tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  const [payment] = lock ? await query.for("update") : await query;
  if (!payment)
    throw new RefundError("payment_not_found");
  if (payment.reversedAt)
    throw new RefundError("payment_reversed");
  return payment;
}

async function lockRefund(tx: AppDb, id: string): Promise<RefundRow> {
  const [refund] = await tx.select().from(refunds).where(eq(refunds.id, id)).for("update").limit(1);
  if (!refund)
    throw new RefundError("not_found");
  return refund;
}

async function lockPending(tx: AppDb, id: string): Promise<RefundRow> {
  const refund = await lockRefund(tx, id);
  if (refund.status !== "pending")
    throw new RefundError("not_pending");
  return refund;
}

/** The refund, locked, approved and neither paid out nor reversed. */
async function lockToPay(tx: AppDb, id: string): Promise<RefundRow> {
  const refund = await lockRefund(tx, id);
  if (refund.status !== "approved")
    throw new RefundError("not_approved");
  if (refund.reversedAt)
    throw new RefundError("already_reversed");
  if (refund.paidAt)
    throw new RefundError("already_paid");
  return refund;
}

/** Asks to refund `amountCents` of a payment, or by default all it has left. */
export async function requestRefund(
  tx: AppDb,
  facilityId: string,
  input: { paymentId: string; amountCents?: number; reason: string },
  actor: PatientActor,
): Promise<string> {
  // No lock: a request holds nothing, and approval checks again under the payment's lock.
  const payment = await findPayment(tx, input.paymentId, false);
  const free = await unallocatedCents(tx, payment);
  const amountCents = input.amountCents ?? free;
  if (amountCents <= 0)
    throw new RefundError("nothing_to_refund");
  if (amountCents > free)
    throw new RefundError("exceeds_payment");

  const [refund] = await tx.insert(refunds).values({
    facilityId,
    paymentId: payment.id,
    accountId: payment.accountId,
    amountCents,
    reason: input.reason,
    requestedBy: actor.membershipId,
  }).returning({ id: refunds.id });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.requested",
    entityType: "refund",
    entityId: refund.id,
    summary: `Asked to refund ${formatKes(amountCents)}`,
    detail: { paymentId: payment.id, amountCents },
  });
  return refund.id;
}

export async function approveRefund(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<void> {
  const [found] = await tx.select({ paymentId: refunds.paymentId }).from(refunds).where(eq(refunds.id, id)).limit(1);
  if (!found)
    throw new RefundError("not_found");
  // The payment's lock first, then the refund's (M8).
  const payment = await findPayment(tx, found.paymentId, true);
  const refund = await lockPending(tx, id);
  if (refund.requestedBy === actor.membershipId)
    throw new RefundError("same_person");
  if (refund.amountCents > await unallocatedCents(tx, payment))
    throw new RefundError("exceeds_payment");

  await tx.update(refunds).set({ status: "approved", decidedBy: actor.membershipId, decidedAt: at }).where(eq(refunds.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.approved",
    entityType: "refund",
    entityId: id,
    summary: `Approved a refund of ${formatKes(refund.amountCents)}`,
    detail: { paymentId: refund.paymentId, amountCents: refund.amountCents },
  });
}

export async function rejectRefund(tx: AppDb, facilityId: string, id: string, rejection: Rejection, actor: PatientActor): Promise<void> {
  const refund = await lockPending(tx, id);
  if (refund.requestedBy === actor.membershipId)
    throw new RefundError("same_person");

  await tx.update(refunds).set({ status: "rejected", decidedBy: actor.membershipId, decidedAt: new Date(), ...rejectionColumns(rejection) }).where(eq(refunds.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.rejected",
    entityType: "refund",
    entityId: id,
    summary: `Rejected a refund of ${formatKes(refund.amountCents)}: ${rejectionWords(rejection)}`,
    detail: { paymentId: refund.paymentId, reason: rejection.reason },
  });
}

export async function withdrawRefund(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const refund = await lockPending(tx, id);
  if (refund.requestedBy !== actor.membershipId)
    throw new RefundError("not_requester");

  await tx.update(refunds).set({ status: "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date() }).where(eq(refunds.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.withdrawn",
    entityType: "refund",
    entityId: id,
    summary: `Withdrew a refund of ${formatKes(refund.amountCents)}`,
    detail: { paymentId: refund.paymentId },
  });
}

/** What a refund prints, frozen when it is paid out (rule 7): who approved it, who paid it out, and a line for the patient to sign. */
async function printedRefund(tx: AppDb, refund: RefundRow, payout: { method: RefundMethod; reference: string | null }, paidBy: string): Promise<PrintedContent> {
  const names = await memberNames(tx, [refund.decidedBy, paidBy]);
  const [account] = await tx.select({ patientId: accounts.patientId }).from(accounts).where(eq(accounts.id, refund.accountId)).limit(1);
  const [receipt] = await tx
    .select({ number: documents.number })
    .from(payments)
    .innerJoin(documents, eq(documents.id, payments.documentId))
    .where(eq(payments.id, refund.paymentId))
    .limit(1);

  return {
    title: "Refund",
    fields: [
      ...(await billedFields(tx, refund.accountId, account.patientId!)).map(f => f.label === "Bill to" ? { label: "Paid to", value: f.value } : f),
      { label: "Refund of", value: `Receipt ${receipt.number}` },
      { label: "Reason", value: refund.reason },
      // "Method", as the receipt's "Paid by" would read as the person below.
      { label: "Method", value: METHODS[payout.method] },
      ...(payout.reference ? [{ label: "Reference", value: payout.reference }] : []),
      { label: "Approved by", value: nameIn(names, refund.decidedBy) ?? "" },
      { label: "Paid out by", value: nameIn(names, paidBy) ?? "" },
    ],
    totals: [{ label: "Amount refunded", value: formatKes(refund.amountCents) }],
    // The patient signs for the money (gap 49).
    blanks: ["Patient's signature"],
  };
}

/**
 * Pays out an approved refund: numbered and printed now. Cash and card come
 * from the cashier's own open shift, held with a share lock so it cannot
 * close underneath. M-Pesa and bank were started first, by this cashier; a
 * payout someone else started is theirs to record.
 */
export async function payRefund(
  tx: AppDb,
  facilityId: string,
  id: string,
  input: { method: RefundMethod; reference?: string },
  actor: PatientActor,
  at = new Date(),
): Promise<{ number: string }> {
  let shiftId: string | null = null;
  if (input.method === "cash" || input.method === "card") {
    const [shift] = await tx
      .select({ id: cashierShifts.id })
      .from(cashierShifts)
      .where(and(eq(cashierShifts.cashierId, actor.membershipId), isNull(cashierShifts.closedAt)))
      .for("share")
      .limit(1);
    if (!shift)
      throw new RefundError("shift_required");
    shiftId = shift.id;
  }

  const refund = await lockToPay(tx, id);
  if (refund.payoutStartedBy && refund.payoutStartedBy !== actor.membershipId)
    throw new RefundError("payout_held");
  if ((input.method === "mpesa" || input.method === "bank") && !refund.payoutStartedBy)
    throw new RefundError("start_first");

  const reference = input.method === "cash" ? null : input.reference ?? null;
  const document = await issueDocument(tx, {
    facilityId,
    kind: "refund",
    content: await printedRefund(tx, refund, { method: input.method, reference }, actor.membershipId),
    issuedBy: actor,
    at,
  });
  await tx.update(refunds).set({
    paidAt: at,
    paidBy: actor.membershipId,
    method: input.method,
    reference,
    cashierShiftId: shiftId,
    documentId: document.id,
  }).where(eq(refunds.id, id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.paid",
    entityType: "refund",
    entityId: id,
    summary: `Paid out a refund of ${formatKes(refund.amountCents)} by ${METHODS[input.method].toLowerCase()}, ${document.number}`,
    detail: { paymentId: refund.paymentId, amountCents: refund.amountCents, method: input.method, number: document.number },
  });
  return { number: document.number };
}

/**
 * Starts paying out an approved refund by M-Pesa or bank, before the money
 * moves: the cashier holds it until they record it or it is released, and
 * their shift does not close meanwhile. No shift is needed, as none is to
 * pay by M-Pesa or bank. Starting one already theirs changes nothing.
 */
export async function startPayout(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<void> {
  // My open shift, if any, held with a share lock as payRefund holds it: a
  // close running now either sees this payout or finishes first.
  await tx
    .select({ id: cashierShifts.id })
    .from(cashierShifts)
    .where(and(eq(cashierShifts.cashierId, actor.membershipId), isNull(cashierShifts.closedAt)))
    .for("share");
  const refund = await lockToPay(tx, id);
  if (refund.payoutStartedBy === actor.membershipId)
    return;
  if (refund.payoutStartedBy)
    throw new RefundError("payout_held");

  await tx.update(refunds).set({ payoutStartedBy: actor.membershipId, payoutStartedAt: at }).where(eq(refunds.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.payout_started",
    entityType: "refund",
    entityId: id,
    summary: `Started paying out a refund of ${formatKes(refund.amountCents)}`,
    detail: { paymentId: refund.paymentId, amountCents: refund.amountCents },
  });
}

/**
 * Releases a payout started and not recorded, so that anyone may pay it out
 * or finance reverse it: by the cashier who started it, or, with a reason,
 * by finance or the in-charge (`mayOverride`).
 */
export async function releasePayout(
  tx: AppDb,
  facilityId: string,
  id: string,
  input: { reason?: string; mayOverride: boolean },
  actor: PatientActor,
): Promise<void> {
  const refund = await lockToPay(tx, id);
  if (!refund.payoutStartedBy)
    throw new RefundError("not_started");
  const own = refund.payoutStartedBy === actor.membershipId;
  if (!own && !input.mayOverride)
    throw new RefundError("not_starter");
  if (!own && !input.reason)
    throw new RefundError("reason_required");

  await tx.update(refunds).set({ payoutStartedBy: null, payoutStartedAt: null }).where(eq(refunds.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.payout_released",
    entityType: "refund",
    entityId: id,
    summary: own
      ? `Released a refund payout of ${formatKes(refund.amountCents)}`
      : `Released another cashier's refund payout of ${formatKes(refund.amountCents)}: ${input.reason}`,
    detail: { paymentId: refund.paymentId, startedBy: refund.payoutStartedBy, startedAt: refund.payoutStartedAt!.toISOString(), reason: input.reason ?? null },
  });
}

/**
 * Reverses an approved refund: cancels it if not yet paid out, or corrects a
 * payout recorded in error, voiding its document. Either way its amount
 * returns to the payment's credit.
 */
export async function reverseRefund(tx: AppDb, facilityId: string, id: string, reason: string, actor: PatientActor, at = new Date()): Promise<void> {
  const refund = await lockRefund(tx, id);
  if (refund.status !== "approved")
    throw new RefundError("not_approved");
  if (refund.reversedAt)
    throw new RefundError("already_reversed");
  if (refund.paidBy === actor.membershipId)
    throw new RefundError("paid_by_you");
  if (refund.payoutStartedBy && !refund.paidAt)
    throw new RefundError("release_first");

  if (refund.documentId)
    await voidDocument(tx, { facilityId, documentId: refund.documentId, reason, voidedBy: actor, at });
  await tx.update(refunds)
    .set({ reversedAt: at, reversedBy: actor.membershipId, reversalReason: reason })
    .where(eq(refunds.id, id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "refund.reversed",
    entityType: "refund",
    entityId: id,
    summary: `${refund.paidAt ? "Reversed a refund paid out" : "Cancelled an approved refund"} of ${formatKes(refund.amountCents)}: ${reason}`,
    detail: { paymentId: refund.paymentId, amountCents: refund.amountCents, paid: refund.paidAt !== null, reason },
  });
}

export interface ListedRefund {
  id: string;
  paymentId: string;
  /** The receipt of the payment refunded. */
  receiptNumber: string;
  /** The patient refunded, with their outpatient number; none on a payer's account. */
  patient: { id: string; name: string; opNumber: string | null } | null;
  /** The refund's own document and number, once paid out. */
  documentId: string | null;
  number: string | null;
  amountCents: number;
  reason: string;
  status: RefundStatus;
  /** Memberships, each with their person's name (gap 32). */
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: Date;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  /** The cashier paying it out by M-Pesa or bank, and since when; kept once paid out. */
  payoutStartedBy: string | null;
  payoutStartedByName: string | null;
  payoutStartedAt: Date | null;
  /** Why a second person rejected it; null unless rejected. */
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  paidBy: string | null;
  paidByName: string | null;
  paidAt: Date | null;
  method: RefundMethod | null;
  reference: string | null;
  reversedAt: Date | null;
  reversalReason: string | null;
}

/**
 * Refunds, newest first: the approver's queue at `pending`; with `toPay`, the
 * cashier's (approved, not paid out, not reversed). Each names the patient
 * and who asked, decided and paid it out (gap 32).
 */
export async function listRefunds(tx: AppDb, filter: { status?: RefundStatus; toPay?: boolean; id?: string } = {}): Promise<ListedRefund[]> {
  const receipt = alias(documents, "receipt");
  const rows = await tx
    .select({
      id: refunds.id,
      paymentId: refunds.paymentId,
      receiptNumber: receipt.number,
      patientId: patients.id,
      patientName: sql<string>`concat_ws(' ', ${patients.givenName}, ${patients.middleNames}, ${patients.familyName})`,
      opNumber: patientNumbers.number,
      documentId: refunds.documentId,
      number: documents.number,
      amountCents: refunds.amountCents,
      reason: refunds.reason,
      status: refunds.status,
      requestedBy: refunds.requestedBy,
      requestedAt: refunds.requestedAt,
      decidedBy: refunds.decidedBy,
      decidedAt: refunds.decidedAt,
      payoutStartedBy: refunds.payoutStartedBy,
      payoutStartedAt: refunds.payoutStartedAt,
      rejectionReason: refunds.rejectionReason,
      rejectionNote: refunds.rejectionNote,
      paidBy: refunds.paidBy,
      paidAt: refunds.paidAt,
      method: refunds.method,
      reference: refunds.reference,
      reversedAt: refunds.reversedAt,
      reversalReason: refunds.reversalReason,
    })
    .from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .innerJoin(receipt, eq(receipt.id, payments.documentId))
    .innerJoin(accounts, eq(accounts.id, refunds.accountId))
    .leftJoin(patients, eq(patients.id, accounts.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(documents, eq(documents.id, refunds.documentId))
    .where(and(
      filter.status ? eq(refunds.status, filter.status) : undefined,
      filter.toPay ? and(eq(refunds.status, "approved"), isNull(refunds.paidAt), isNull(refunds.reversedAt)) : undefined,
      filter.id ? eq(refunds.id, filter.id) : undefined,
    ))
    .orderBy(desc(refunds.requestedAt), desc(refunds.id))
    .limit(100);
  const names = await memberNames(tx, rows.flatMap(r => [r.requestedBy, r.decidedBy, r.payoutStartedBy, r.paidBy]));
  return rows.map(({ patientId, patientName, opNumber, ...row }) => ({
    ...row,
    patient: patientId ? { id: patientId, name: patientName, opNumber } : null,
    requestedByName: nameIn(names, row.requestedBy),
    decidedByName: nameIn(names, row.decidedBy),
    payoutStartedByName: nameIn(names, row.payoutStartedBy),
    paidByName: nameIn(names, row.paidBy),
  }));
}
