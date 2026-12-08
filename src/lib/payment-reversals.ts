import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AppDb } from "@/db";
import type { PaymentReversalReason } from "@/db/schema";

import { accounts, documents, patientNumbers, patients, paymentReversals, payments } from "@/db/schema";

import type { PatientActor } from "./patients";
import type { PaymentMethod, PaymentPatient } from "./payments";
import type { Rejection, RejectionReason } from "./rejections";

import { recordAudit } from "./audit";
import { memberNames, nameIn } from "./member-names";
import { formatKes } from "./money";
import { PaymentError, refundStands, reversePayment } from "./payments";
import { rejectionColumns, rejectionWords } from "./rejections";

/**
 * Asking for a payment to be reversed (gap 54, decided 2026-12-08), as an
 * adjustment's reversal is asked for: anyone who handles bills asks, with one
 * press of why; finance or the in-charge decides, never the asker nor whoever
 * took the payment. Approving reverses the payment at once, and a refund
 * standing on it still blocks that. One request waits on a payment at a time;
 * finance reversing the payment directly decides it too (`reversePayment`).
 * Each act locks the payment, then the request (M8).
 */

type ReversalRow = typeof paymentReversals.$inferSelect;
type PaymentRow = typeof payments.$inferSelect;
export type PaymentReversalStatus = ReversalRow["status"];
export type { PaymentReversalReason };

/** Each reason the column takes, for a request's body. */
export const PAYMENT_REVERSAL_REASONS = ["wrong_patient", "wrong_amount", "recorded_twice", "other"] as const satisfies readonly PaymentReversalReason[];

const WORDS: Record<PaymentReversalReason, string> = {
  wrong_patient: "Wrong patient",
  wrong_amount: "Wrong amount",
  recorded_twice: "Recorded twice",
  other: "Other",
};

/** Why, in words, as the reversed payment and its voided receipt keep it: "Wrong patient", or the note for `other`. */
export function reversalWords(reason: PaymentReversalReason, note: string | null): string {
  if (!note)
    return WORDS[reason];
  return reason === "other" ? note : `${WORDS[reason]}: ${note}`;
}

async function lockPayment(tx: AppDb, paymentId: string): Promise<PaymentRow> {
  const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update").limit(1);
  if (!payment)
    throw new PaymentError("payment_not_found");
  return payment;
}

/** The request and its payment, locked payment first (M8), while it waits. */
async function lockPending(tx: AppDb, id: string): Promise<{ request: ReversalRow; payment: PaymentRow }> {
  const [found] = await tx.select({ paymentId: paymentReversals.paymentId }).from(paymentReversals).where(eq(paymentReversals.id, id)).limit(1);
  if (!found)
    throw new PaymentError("reversal_not_found");
  const payment = await lockPayment(tx, found.paymentId);
  const [request] = await tx.select().from(paymentReversals).where(eq(paymentReversals.id, id)).for("update").limit(1);
  if (request.status !== "pending")
    throw new PaymentError("not_pending");
  return { request, payment };
}

/** Neither the asker nor whoever took the payment decides. */
function mayDecide(request: ReversalRow, payment: PaymentRow, actor: PatientActor) {
  if (request.requestedBy === actor.membershipId)
    throw new PaymentError("own_request");
  if (payment.receivedBy === actor.membershipId)
    throw new PaymentError("took_it");
}

export async function requestPaymentReversal(
  tx: AppDb,
  facilityId: string,
  paymentId: string,
  why: { reason: PaymentReversalReason; note?: string },
  actor: PatientActor,
): Promise<string> {
  const payment = await lockPayment(tx, paymentId);
  if (payment.reversedAt)
    throw new PaymentError("already_reversed");
  if (await refundStands(tx, paymentId))
    throw new PaymentError("has_refunds");
  // Under the payment's lock, so a second ask waits and then sees the first.
  const [waiting] = await tx.select({ id: paymentReversals.id }).from(paymentReversals).where(and(eq(paymentReversals.paymentId, paymentId), eq(paymentReversals.status, "pending"))).limit(1);
  if (waiting)
    throw new PaymentError("reversal_open");

  const [request] = await tx.insert(paymentReversals).values({
    facilityId,
    paymentId,
    reason: why.reason,
    note: why.note ?? null,
    requestedBy: actor.membershipId,
  }).returning({ id: paymentReversals.id });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.reversal_requested",
    entityType: "payment",
    entityId: paymentId,
    summary: `Asked to reverse a payment of ${formatKes(payment.amountCents)}: ${reversalWords(why.reason, why.note ?? null)}`,
    detail: { requestId: request.id, reason: why.reason },
  });
  return request.id;
}

/** Reverses the payment now, as `POST /payments/{id}/reverse` would; that decides the request. */
export async function approvePaymentReversal(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<void> {
  const { request, payment } = await lockPending(tx, id);
  mayDecide(request, payment, actor);
  await reversePayment(tx, facilityId, payment.id, reversalWords(request.reason, request.note), actor, at);
}

export async function rejectPaymentReversal(tx: AppDb, facilityId: string, id: string, rejection: Rejection, actor: PatientActor): Promise<void> {
  const { request, payment } = await lockPending(tx, id);
  mayDecide(request, payment, actor);
  await tx.update(paymentReversals)
    .set({ status: "rejected", decidedBy: actor.membershipId, decidedAt: new Date(), ...rejectionColumns(rejection) })
    .where(eq(paymentReversals.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.reversal_rejected",
    entityType: "payment",
    entityId: payment.id,
    summary: `Rejected reversing a payment of ${formatKes(payment.amountCents)}: ${rejectionWords(rejection)}`,
    detail: { requestId: id, reason: rejection.reason },
  });
}

export async function withdrawPaymentReversal(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const { request, payment } = await lockPending(tx, id);
  if (request.requestedBy !== actor.membershipId)
    throw new PaymentError("not_requester");
  await tx.update(paymentReversals)
    .set({ status: "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date() })
    .where(eq(paymentReversals.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.reversal_withdrawn",
    entityType: "payment",
    entityId: payment.id,
    summary: `Withdrew a request to reverse a payment of ${formatKes(payment.amountCents)}`,
    detail: { requestId: id },
  });
}

export interface ListedPaymentReversal {
  id: string;
  paymentId: string;
  /** The payment, as its receipt says it. */
  receiptNumber: string;
  amountCents: number;
  method: PaymentMethod;
  reference: string | null;
  receivedAt: Date;
  receivedBy: string | null;
  receivedByName: string | null;
  /** The patient whose account it went to; none for a payer's. */
  patient: PaymentPatient | null;
  reason: PaymentReversalReason;
  note: string | null;
  status: PaymentReversalStatus;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: Date;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  /** Why a second person rejected it; null unless rejected. */
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
}

/**
 * Requests to reverse payments, newest first, 100 a page: the approver's
 * queue at `pending`. Each names the payment, its patient, who took it and
 * who asked and decided. Not audited here: the route records the read.
 */
export async function listPaymentReversals(tx: AppDb, filter: { status?: PaymentReversalStatus; id?: string; offset?: number } = {}): Promise<ListedPaymentReversal[]> {
  const receipt = alias(documents, "receipt");
  const rows = await tx
    .select({
      request: paymentReversals,
      receiptNumber: receipt.number,
      amountCents: payments.amountCents,
      method: payments.method,
      reference: payments.reference,
      receivedAt: payments.receivedAt,
      receivedBy: payments.receivedBy,
      patientId: patients.id,
      patientName: sql<string>`concat_ws(' ', ${patients.givenName}, ${patients.middleNames}, ${patients.familyName})`,
      opNumber: patientNumbers.number,
    })
    .from(paymentReversals)
    .innerJoin(payments, eq(payments.id, paymentReversals.paymentId))
    .innerJoin(receipt, eq(receipt.id, payments.documentId))
    .innerJoin(accounts, eq(accounts.id, payments.accountId))
    .leftJoin(patients, eq(patients.id, accounts.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .where(and(
      filter.status ? eq(paymentReversals.status, filter.status) : undefined,
      filter.id ? eq(paymentReversals.id, filter.id) : undefined,
    ))
    .orderBy(desc(paymentReversals.requestedAt), desc(paymentReversals.id))
    .limit(100)
    .offset(filter.offset ?? 0);
  const names = await memberNames(tx, rows.flatMap(r => [r.receivedBy, r.request.requestedBy, r.request.decidedBy]));
  return rows.map(({ request: q, patientId, patientName, opNumber, ...row }) => ({
    id: q.id,
    paymentId: q.paymentId,
    receiptNumber: row.receiptNumber,
    amountCents: row.amountCents,
    method: row.method,
    reference: row.reference,
    receivedAt: row.receivedAt,
    receivedBy: row.receivedBy,
    receivedByName: nameIn(names, row.receivedBy),
    patient: patientId ? { id: patientId, name: patientName, opNumber } : null,
    reason: q.reason,
    note: q.note,
    status: q.status,
    requestedBy: q.requestedBy,
    requestedByName: nameIn(names, q.requestedBy),
    requestedAt: q.requestedAt,
    decidedBy: q.decidedBy,
    decidedByName: nameIn(names, q.decidedBy),
    decidedAt: q.decidedAt,
    rejectionReason: q.rejectionReason,
    rejectionNote: q.rejectionNote,
  }));
}
