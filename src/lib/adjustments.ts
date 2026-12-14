import { and, desc, eq, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AppDb } from "@/db";

import { accounts, adjustmentReversals, allocations, documents, encounters, invoiceAdjustments, invoices, memberships, patientNumbers, patients, payments, user } from "@/db/schema";

import type { PrintedContent } from "./document-content";
import type { PatientActor } from "./patients";
import type { Rejection, RejectionReason } from "./rejections";

import { lockPaymentsOn, takeBack } from "./allocations";
import { recordAudit } from "./audit";
import { billedFields } from "./billing";
import { isUniqueViolation, MetAnother } from "./db-errors";
import { issueDocument, voidDocument } from "./documents";
import { adjustedCents, balanceCents } from "./invoice-balance";
import { formatKes } from "./money";
import { rejectionColumns, rejectionWords } from "./rejections";

/**
 * Invoice adjustments (SCHEMA.md §7.5): credit notes, waivers and write-offs
 * against a finalised invoice. One person asks, a finance manager or the
 * facility admin approves, and never the same person (rule 24).
 *
 * Approving takes the invoice's lock before the adjustment's, so two
 * approvals on one invoice queue and M3 holds: approved adjustments and
 * allocations never exceed the total. An approved credit note
 * is a numbered fiscal document, issued in the approving transaction.
 *
 * A waiver or write-off comes off what is still owed. A credit note may
 * credit what was paid as well: approved, it takes that back from the
 * payments on the bill, newest first, and the money returns to their
 * credit, to be refunded. Their locks come before the invoice's (M8).
 */

type AdjustmentRow = typeof invoiceAdjustments.$inferSelect;
export type AdjustmentKind = AdjustmentRow["kind"];
export type AdjustmentStatus = AdjustmentRow["status"];

export class AdjustmentError extends Error {
  constructor(readonly code:
    | "invoice_not_found"
    | "not_finalised"
    | "exceeds_balance"
    | "not_found"
    | "not_pending"
    | "same_person"
    | "not_requester"
    | "not_approved"
    | "already_reversed"
    | "reversal_open"
    | "reversal_not_found", message?: string) {
    super(message ?? {
      invoice_not_found: "No such invoice",
      not_finalised: "Only a finalised invoice is adjusted",
      exceeds_balance: "That is more than is left on the invoice",
      not_found: "No such adjustment",
      not_pending: "This adjustment has already been decided",
      same_person: "Someone other than the requester must decide this",
      not_requester: "Only the person who asked can withdraw it",
      not_approved: "Only an approved adjustment is reversed",
      already_reversed: "This adjustment is already reversed",
      reversal_open: "A request to reverse this adjustment is already open",
      reversal_not_found: "No such reversal request",
    }[code]);
    this.name = "AdjustmentError";
  }
}

const LABELS: Record<AdjustmentKind, string> = {
  credit_note: "Credit note",
  waiver: "Waiver",
  write_off: "Write-off",
};

/**
 * What is left on an invoice for an adjustment (M3): for a waiver or a
 * write-off, its total less approved adjustments and live allocations; for
 * a credit note, which takes back what was paid, its total less approved
 * adjustments.
 */
async function roomOn(tx: AppDb, invoice: typeof invoices.$inferSelect, kind: AdjustmentKind): Promise<number> {
  return kind === "credit_note" ? (invoice.totalCents ?? 0) - await adjustedCents(tx, invoice.id) : balanceCents(tx, invoice);
}

/** Asks for an amount to come off a finalised invoice. */
export async function requestAdjustment(
  tx: AppDb,
  facilityId: string,
  input: { invoiceId: string; kind: AdjustmentKind; amountCents: number; reason: string },
  actor: PatientActor,
): Promise<string> {
  const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId)).limit(1);
  if (!invoice)
    throw new AdjustmentError("invoice_not_found");
  if (invoice.status !== "finalised")
    throw new AdjustmentError("not_finalised");
  // A first look; approval checks again under the invoice's lock.
  if (input.amountCents > await roomOn(tx, invoice, input.kind))
    throw new AdjustmentError("exceeds_balance");

  const [adjustment] = await tx.insert(invoiceAdjustments).values({
    facilityId,
    invoiceId: invoice.id,
    accountId: invoice.accountId,
    kind: input.kind,
    amountCents: input.amountCents,
    reason: input.reason,
    requestedBy: actor.membershipId,
  }).returning({ id: invoiceAdjustments.id });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.requested",
    entityType: "invoice_adjustment",
    entityId: adjustment.id,
    summary: `Asked for a ${LABELS[input.kind].toLowerCase()} of ${formatKes(input.amountCents)}`,
    detail: { invoiceId: invoice.id, kind: input.kind, amountCents: input.amountCents, reason: input.reason },
  });
  return adjustment.id;
}

async function lockPending(tx: AppDb, id: string): Promise<AdjustmentRow> {
  const [adjustment] = await tx.select().from(invoiceAdjustments).where(eq(invoiceAdjustments.id, id)).for("update").limit(1);
  if (!adjustment)
    throw new AdjustmentError("not_found");
  if (adjustment.status !== "pending")
    throw new AdjustmentError("not_pending");
  return adjustment;
}

/** What an approved credit note prints, frozen when it is issued (rule 7). */
async function printedCreditNote(tx: AppDb, invoice: typeof invoices.$inferSelect, adjustment: AdjustmentRow): Promise<PrintedContent> {
  const [encounter] = await tx.select({ patientId: encounters.patientId }).from(encounters).where(eq(encounters.id, invoice.encounterId)).limit(1);
  const [invoiceDocument] = await tx.select({ number: documents.number }).from(documents).where(eq(documents.id, invoice.documentId!)).limit(1);

  return {
    title: "Credit note",
    fields: [
      ...await billedFields(tx, invoice.accountId, encounter.patientId),
      { label: "Against invoice", value: invoiceDocument.number },
      { label: "Reason", value: adjustment.reason },
    ],
    totals: [
      { label: "Invoice total", value: formatKes(invoice.totalCents ?? 0) },
      { label: "Credited", value: formatKes(adjustment.amountCents) },
    ],
  };
}

/** Whether a payment other than those locked has a live allocation to the invoice. */
async function paidByOthers(tx: AppDb, invoiceId: string, locked: string[]): Promise<boolean> {
  const [other] = await tx
    .select({ id: allocations.id })
    .from(allocations)
    // A payment reversed leaves its allocations as they were, and pays nothing: the balance counts neither.
    .innerJoin(payments, eq(payments.id, allocations.paymentId))
    .where(and(eq(allocations.invoiceId, invoiceId), isNull(allocations.reversedAt), isNull(payments.reversedAt), locked.length > 0 ? notInArray(allocations.paymentId, locked) : undefined))
    .limit(1);
  return other !== undefined;
}

/**
 * Approves an adjustment, by someone other than the requester. A credit note
 * takes its number now, and takes back what it credits of the bill's payments.
 */
export async function approveAdjustment(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<{ number: string | null }> {
  const [found] = await tx.select({ invoiceId: invoiceAdjustments.invoiceId, kind: invoiceAdjustments.kind }).from(invoiceAdjustments).where(eq(invoiceAdjustments.id, id)).limit(1);
  if (!found)
    throw new AdjustmentError("not_found");
  // A credit note's payments first (M8), then the invoice's lock, then the adjustment's.
  const paying = found.kind === "credit_note" ? await lockPaymentsOn(tx, found.invoiceId) : [];
  const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, found.invoiceId)).for("update").limit(1);
  const adjustment = await lockPending(tx, id);
  if (adjustment.requestedBy === actor.membershipId)
    throw new AdjustmentError("same_person");
  if (invoice.status !== "finalised")
    throw new AdjustmentError("not_finalised");
  if (adjustment.amountCents > await roomOn(tx, invoice, adjustment.kind))
    throw new AdjustmentError("exceeds_balance");
  // A payment applied to the bill after its payments were locked, and before
  // the bill was, is not among them: what is taken back could come off the
  // wrong one, or come up short. Nothing is kept, and it is sent again.
  if (adjustment.kind === "credit_note" && await paidByOthers(tx, invoice.id, paying))
    throw new MetAnother("A payment was applied to the bill while its credit note was approved");
  const paid = adjustment.amountCents - await balanceCents(tx, invoice);
  if (adjustment.kind === "credit_note" && paid > 0
    && await takeBack(tx, facilityId, invoice.id, paid, paying, `Credit note: ${adjustment.reason}`, actor, at) > 0) {
    throw new MetAnother("A payment was applied to the bill while its credit note was approved");
  }

  const document = adjustment.kind === "credit_note"
    ? await issueDocument(tx, { facilityId, kind: "credit_note", content: await printedCreditNote(tx, invoice, adjustment), issuedBy: actor, at })
    : null;

  await tx.update(invoiceAdjustments)
    .set({ status: "approved", decidedBy: actor.membershipId, decidedAt: at, documentId: document?.id ?? null })
    .where(eq(invoiceAdjustments.id, id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.approved",
    entityType: "invoice_adjustment",
    entityId: id,
    summary: `Approved a ${LABELS[adjustment.kind].toLowerCase()} of ${formatKes(adjustment.amountCents)}${document ? ` (${document.number})` : ""}`,
    detail: { invoiceId: invoice.id, kind: adjustment.kind, amountCents: adjustment.amountCents, number: document?.number ?? null },
  });
  return { number: document?.number ?? null };
}

export async function rejectAdjustment(tx: AppDb, facilityId: string, id: string, rejection: Rejection, actor: PatientActor): Promise<void> {
  const adjustment = await lockPending(tx, id);
  if (adjustment.requestedBy === actor.membershipId)
    throw new AdjustmentError("same_person");

  await tx.update(invoiceAdjustments).set({ status: "rejected", decidedBy: actor.membershipId, decidedAt: new Date(), ...rejectionColumns(rejection) }).where(eq(invoiceAdjustments.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.rejected",
    entityType: "invoice_adjustment",
    entityId: id,
    summary: `Rejected a ${LABELS[adjustment.kind].toLowerCase()} of ${formatKes(adjustment.amountCents)}: ${rejectionWords(rejection)}`,
    detail: { invoiceId: adjustment.invoiceId, reason: rejection.reason },
  });
}

export async function withdrawAdjustment(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const adjustment = await lockPending(tx, id);
  if (adjustment.requestedBy !== actor.membershipId)
    throw new AdjustmentError("not_requester");

  await tx.update(invoiceAdjustments).set({ status: "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date() }).where(eq(invoiceAdjustments.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.withdrawn",
    entityType: "invoice_adjustment",
    entityId: id,
    summary: `Withdrew a ${LABELS[adjustment.kind].toLowerCase()} of ${formatKes(adjustment.amountCents)}`,
    detail: { invoiceId: adjustment.invoiceId },
  });
}

export interface ListedAdjustment {
  id: string;
  invoiceId: string;
  invoiceNumber: string | null;
  /** What the bill is for, in all: the size of what is asked for beside it. */
  invoiceTotalCents: number | null;
  encounterId: string;
  /** The patient billed; none on a payer's bill. */
  patient: { id: string; name: string; opNumber: string | null } | null;
  /** An approved credit note's own document and number. */
  documentId: string | null;
  number: string | null;
  kind: AdjustmentKind;
  amountCents: number;
  reason: string;
  status: AdjustmentStatus;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: Date;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  /** Why a second person rejected it; null unless rejected. */
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  reversedAt: Date | null;
  reversalReason: string | null;
}

/**
 * Adjustments, newest first: the approver's queue when filtered to
 * `pending`, or one visit's for the cashier with `encounterId`. Each names
 * the patient billed and who asked and decided, as the approver chooses by
 * who the waiver is for (brixa-web, 2026-11-24).
 */
export async function listAdjustments(tx: AppDb, filter: { status?: AdjustmentStatus; id?: string; encounterId?: string } = {}): Promise<ListedAdjustment[]> {
  const invoiceDocument = alias(documents, "invoice_document");
  const asker = alias(memberships, "asker");
  const askerUser = alias(user, "asker_user");
  const decider = alias(memberships, "decider");
  const deciderUser = alias(user, "decider_user");
  const rows = await tx
    .select({
      id: invoiceAdjustments.id,
      invoiceId: invoiceAdjustments.invoiceId,
      invoiceNumber: invoiceDocument.number,
      invoiceTotalCents: invoices.totalCents,
      encounterId: invoices.encounterId,
      patientId: patients.id,
      patientName: sql<string>`concat_ws(' ', ${patients.givenName}, ${patients.middleNames}, ${patients.familyName})`,
      opNumber: patientNumbers.number,
      documentId: invoiceAdjustments.documentId,
      number: documents.number,
      kind: invoiceAdjustments.kind,
      amountCents: invoiceAdjustments.amountCents,
      reason: invoiceAdjustments.reason,
      status: invoiceAdjustments.status,
      requestedBy: invoiceAdjustments.requestedBy,
      requestedByName: askerUser.name,
      requestedAt: invoiceAdjustments.requestedAt,
      decidedBy: invoiceAdjustments.decidedBy,
      decidedByName: deciderUser.name,
      decidedAt: invoiceAdjustments.decidedAt,
      rejectionReason: invoiceAdjustments.rejectionReason,
      rejectionNote: invoiceAdjustments.rejectionNote,
      reversedAt: invoiceAdjustments.reversedAt,
      reversalReason: invoiceAdjustments.reversalReason,
    })
    .from(invoiceAdjustments)
    .innerJoin(invoices, eq(invoices.id, invoiceAdjustments.invoiceId))
    .innerJoin(accounts, eq(accounts.id, invoices.accountId))
    .leftJoin(patients, eq(patients.id, accounts.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(invoiceDocument, eq(invoiceDocument.id, invoices.documentId))
    .leftJoin(documents, eq(documents.id, invoiceAdjustments.documentId))
    .leftJoin(asker, eq(asker.id, invoiceAdjustments.requestedBy))
    .leftJoin(askerUser, eq(askerUser.id, asker.userId))
    .leftJoin(decider, eq(decider.id, invoiceAdjustments.decidedBy))
    .leftJoin(deciderUser, eq(deciderUser.id, decider.userId))
    .where(and(
      filter.status ? eq(invoiceAdjustments.status, filter.status) : undefined,
      filter.id ? eq(invoiceAdjustments.id, filter.id) : undefined,
      filter.encounterId ? eq(invoices.encounterId, filter.encounterId) : undefined,
    ))
    .orderBy(desc(invoiceAdjustments.requestedAt), desc(invoiceAdjustments.id))
    .limit(100);
  return rows.map(({ patientId, patientName, opNumber, ...row }) => ({
    ...row,
    patient: patientId ? { id: patientId, name: patientName, opNumber } : null,
  }));
}

// ---------------------------------------------------------------------------
// Reversing an approved adjustment (SCHEMA.md §7.5)
// ---------------------------------------------------------------------------

/**
 * Asks to undo an approved adjustment. A second person approves (rule 24);
 * until then nothing changes. At most one request is open per adjustment.
 */
export async function requestReversal(tx: AppDb, facilityId: string, adjustmentId: string, reason: string, actor: PatientActor): Promise<string> {
  const [adjustment] = await tx.select().from(invoiceAdjustments).where(eq(invoiceAdjustments.id, adjustmentId)).limit(1);
  if (!adjustment)
    throw new AdjustmentError("not_found");
  if (adjustment.status !== "approved")
    throw new AdjustmentError("not_approved");
  if (adjustment.reversedAt)
    throw new AdjustmentError("already_reversed");

  let id: string;
  try {
    // A savepoint, so a second open request leaves the transaction usable.
    id = await tx.transaction(async (sp) => {
      const [row] = await sp.insert(adjustmentReversals)
        .values({ facilityId, adjustmentId, reason, requestedBy: actor.membershipId })
        .returning({ id: adjustmentReversals.id });
      return row.id;
    });
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new AdjustmentError("reversal_open");
    throw err;
  }
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.reversal_requested",
    entityType: "invoice_adjustment",
    entityId: adjustmentId,
    summary: `Asked to reverse a ${LABELS[adjustment.kind].toLowerCase()} of ${formatKes(adjustment.amountCents)}`,
    detail: { reversalId: id, invoiceId: adjustment.invoiceId, reason },
  });
  return id;
}

async function lockPendingReversal(tx: AppDb, id: string) {
  const [reversal] = await tx.select().from(adjustmentReversals).where(eq(adjustmentReversals.id, id)).for("update").limit(1);
  if (!reversal)
    throw new AdjustmentError("reversal_not_found");
  if (reversal.status !== "pending")
    throw new AdjustmentError("not_pending", "This reversal request has already been decided");
  return reversal;
}

/**
 * Approves a reversal: the adjustment stops counting, so its amount owes
 * again, and a credit note's document is voided (it keeps its number).
 * Locks the adjustment, then the request (M8: adjustments after invoices).
 */
export async function approveReversal(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<void> {
  const [found] = await tx.select({ adjustmentId: adjustmentReversals.adjustmentId }).from(adjustmentReversals).where(eq(adjustmentReversals.id, id)).limit(1);
  if (!found)
    throw new AdjustmentError("reversal_not_found");
  const [adjustment] = await tx.select().from(invoiceAdjustments).where(eq(invoiceAdjustments.id, found.adjustmentId)).for("update").limit(1);
  const reversal = await lockPendingReversal(tx, id);
  if (reversal.requestedBy === actor.membershipId)
    throw new AdjustmentError("same_person");
  if (adjustment.reversedAt)
    throw new AdjustmentError("already_reversed");

  await tx.update(adjustmentReversals).set({ status: "approved", decidedBy: actor.membershipId, decidedAt: at }).where(eq(adjustmentReversals.id, id));
  // Voided before the adjustment is marked, which the trigger would otherwise do without the audit.
  if (adjustment.documentId)
    await voidDocument(tx, { facilityId, documentId: adjustment.documentId, reason: reversal.reason, voidedBy: actor, at });
  await tx.update(invoiceAdjustments)
    .set({ reversedAt: at, reversedBy: actor.membershipId, reversalReason: reversal.reason })
    .where(eq(invoiceAdjustments.id, adjustment.id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.reversed",
    entityType: "invoice_adjustment",
    entityId: adjustment.id,
    summary: `Reversed a ${LABELS[adjustment.kind].toLowerCase()} of ${formatKes(adjustment.amountCents)}: ${reversal.reason}`,
    detail: { reversalId: id, invoiceId: adjustment.invoiceId, amountCents: adjustment.amountCents },
  });
}

export async function rejectReversal(tx: AppDb, facilityId: string, id: string, rejection: Rejection, actor: PatientActor): Promise<void> {
  const reversal = await lockPendingReversal(tx, id);
  if (reversal.requestedBy === actor.membershipId)
    throw new AdjustmentError("same_person");
  await tx.update(adjustmentReversals).set({ status: "rejected", decidedBy: actor.membershipId, decidedAt: new Date(), ...rejectionColumns(rejection) }).where(eq(adjustmentReversals.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.reversal_rejected",
    entityType: "invoice_adjustment",
    entityId: reversal.adjustmentId,
    summary: `Rejected reversing an adjustment: ${rejectionWords(rejection)}`,
    detail: { reversalId: id, reason: rejection.reason },
  });
}

export async function withdrawReversal(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const reversal = await lockPendingReversal(tx, id);
  if (reversal.requestedBy !== actor.membershipId)
    throw new AdjustmentError("not_requester");
  await tx.update(adjustmentReversals).set({ status: "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date() }).where(eq(adjustmentReversals.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "adjustment.reversal_withdrawn",
    entityType: "invoice_adjustment",
    entityId: reversal.adjustmentId,
    summary: "Withdrew a request to reverse an adjustment",
    detail: { reversalId: id },
  });
}

export interface ListedReversal {
  id: string;
  adjustmentId: string;
  invoiceId: string;
  kind: AdjustmentKind;
  amountCents: number;
  reason: string;
  status: AdjustmentStatus;
  requestedBy: string;
  requestedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
}

/** Reversal requests, newest first: the approver's queue at `pending`. At most 100. Names no patient. */
export async function listReversals(tx: AppDb, filter: { status?: AdjustmentStatus; id?: string; offset?: number } = {}): Promise<ListedReversal[]> {
  return tx
    .select({
      id: adjustmentReversals.id,
      adjustmentId: adjustmentReversals.adjustmentId,
      invoiceId: invoiceAdjustments.invoiceId,
      kind: invoiceAdjustments.kind,
      amountCents: invoiceAdjustments.amountCents,
      reason: adjustmentReversals.reason,
      status: adjustmentReversals.status,
      requestedBy: adjustmentReversals.requestedBy,
      requestedAt: adjustmentReversals.requestedAt,
      decidedBy: adjustmentReversals.decidedBy,
      decidedAt: adjustmentReversals.decidedAt,
      rejectionReason: adjustmentReversals.rejectionReason,
      rejectionNote: adjustmentReversals.rejectionNote,
    })
    .from(adjustmentReversals)
    .innerJoin(invoiceAdjustments, eq(invoiceAdjustments.id, adjustmentReversals.adjustmentId))
    .where(and(
      filter.status ? eq(adjustmentReversals.status, filter.status) : undefined,
      filter.id ? eq(adjustmentReversals.id, filter.id) : undefined,
    ))
    .orderBy(desc(adjustmentReversals.requestedAt), desc(adjustmentReversals.id))
    .limit(100)
    .offset(filter.offset ?? 0);
}
