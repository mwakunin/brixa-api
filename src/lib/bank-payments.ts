import type { SQL } from "drizzle-orm";

import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { accounts, bankPaymentChecks, documents, patientNumbers, patients, paymentReferenceAllowances, paymentReversals, payments } from "@/db/schema";

import type { PatientActor } from "./patients";
import type { PaymentPatient } from "./payments";

import { recordAudit } from "./audit";
import { memberNames, nameIn } from "./member-names";
import { formatKes } from "./money";
import { allowanceOpen, CODED_METHODS, comparedCode, lockCode, PaymentError, sameCode } from "./payments";

/**
 * Bank transfers, and M-Pesa paid to a bank's own paybill, which come in the
 * same way (SCHEMA.md §7.4). Brixa hears nothing from the bank: the receipt
 * rests on the code the cashier typed. So a code pays once (`recordPayment`),
 * unless finance allows it once more, and finance looks for each payment on
 * the bank's statement and marks it found or not. One not found is reversed
 * as any other payment is: marking it changes no money.
 */

type PaymentRow = typeof payments.$inferSelect;
export type BankCheckOutcome = (typeof bankPaymentChecks.$inferSelect)["outcome"];

/** The payment, locked, while it stands. */
async function lockPayment(tx: AppDb, paymentId: string): Promise<PaymentRow> {
  const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update").limit(1);
  if (!payment)
    throw new PaymentError("payment_not_found");
  if (payment.reversedAt)
    throw new PaymentError("already_reversed");
  return payment;
}

/** Lets one more payment be taken today with this payment's code, by somebody else. */
export async function allowCodeAgain(tx: AppDb, facilityId: string, paymentId: string, reason: string, actor: PatientActor, at = new Date()): Promise<void> {
  const [coded] = await tx.select({ reference: payments.reference }).from(payments).where(eq(payments.id, paymentId)).limit(1);
  // The code before the payment, as taking a payment does.
  if (coded?.reference)
    await lockCode(tx, facilityId, coded.reference);
  const payment = await lockPayment(tx, paymentId);
  if (!(CODED_METHODS as readonly PaymentRow["method"][]).includes(payment.method) || payment.reference === null)
    throw new PaymentError("no_code");
  // By the code, not this payment: two payments with it would otherwise each let another through. One left on a
  // payment since reversed lets nothing through (`codeAllowance`), so it does not count.
  const [open] = await tx
    .select({ id: paymentReferenceAllowances.id })
    .from(paymentReferenceAllowances)
    .innerJoin(payments, eq(payments.id, paymentReferenceAllowances.paymentId))
    .where(and(sameCode(payment.reference), isNull(payments.reversedAt), allowanceOpen(at)))
    .limit(1);
  if (open)
    throw new PaymentError("already_allowed");

  await tx.insert(paymentReferenceAllowances).values({ facilityId, paymentId, reason, allowedBy: actor.membershipId, allowedAt: at });
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.reference_allowed",
    entityType: "payment",
    entityId: paymentId,
    summary: `Allowed the code of a payment of ${formatKes(payment.amountCents)} once more: ${reason}`,
  });
}

/** Marks a bank transfer found on the bank's statement, or not. Marked again, the latest stands. */
export async function checkBankPayment(tx: AppDb, facilityId: string, paymentId: string, outcome: BankCheckOutcome, actor: PatientActor): Promise<void> {
  const payment = await lockPayment(tx, paymentId);
  if (payment.method !== "bank")
    throw new PaymentError("not_bank");
  if (payment.receivedBy === actor.membershipId)
    throw new PaymentError("took_it");

  // Under the payment's lock, by the database's clock, which every server shares, so the last one marked is the latest.
  await tx.insert(bankPaymentChecks).values({ facilityId, paymentId, outcome, checkedBy: actor.membershipId, checkedAt: sql`clock_timestamp()` });
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.bank_checked",
    entityType: "payment",
    entityId: paymentId,
    summary: `${outcome === "found" ? "Found" : "Did not find"} a payment of ${formatKes(payment.amountCents)} on the bank's statement`,
    detail: { outcome },
  });
}

/** Which bank transfers: not looked for yet, looked for and not found, or found. */
export type BankPaymentsShown = "waiting" | "not_found" | "found";

export interface BankPayment {
  id: string;
  receiptNumber: string;
  amountCents: number;
  reference: string;
  receivedAt: Date;
  receivedBy: string | null;
  receivedByName: string | null;
  patient: PaymentPatient | null;
  /** The other standing receipts with the same code: one line on the statement paid for them all. */
  sameCodeReceipts: string[];
  checkedByName: string | null;
  checkedAt: Date | null;
  /** A request to reverse it that waits for a decision. */
  reversalRequestId: string | null;
}

/** As many as one read gives. What is marked leaves the list, and the next come. */
export const BANK_PAYMENTS_SHOWN = 100;

/**
 * Standing bank transfers against the bank's statement: those waiting, and
 * those not found, oldest received first; those found, last marked first. At
 * most 100, with how many wait and how many were not found in all. Not
 * audited here: the route records the read.
 */
export async function listBankPayments(tx: AppDb, shown: BankPaymentsShown): Promise<{ payments: BankPayment[]; waiting: number; notFound: number }> {
  const latest = tx
    .selectDistinctOn([bankPaymentChecks.paymentId], {
      paymentId: bankPaymentChecks.paymentId,
      outcome: bankPaymentChecks.outcome,
      checkedBy: bankPaymentChecks.checkedBy,
      checkedAt: bankPaymentChecks.checkedAt,
    })
    .from(bankPaymentChecks)
    .orderBy(bankPaymentChecks.paymentId, desc(bankPaymentChecks.checkedAt), desc(bankPaymentChecks.id))
    .as("latest");
  const standing = and(eq(payments.method, "bank"), isNull(payments.reversedAt));
  const ofKind: Record<BankPaymentsShown, SQL> = {
    waiting: isNull(latest.outcome),
    not_found: eq(latest.outcome, "not_found"),
    found: eq(latest.outcome, "found"),
  };

  const rows = await tx
    .select({
      payment: payments,
      receiptNumber: documents.number,
      code: sql<string>`${comparedCode}`,
      patientId: patients.id,
      patientName: sql<string>`concat_ws(' ', ${patients.givenName}, ${patients.middleNames}, ${patients.familyName})`,
      opNumber: patientNumbers.number,
      checkedBy: latest.checkedBy,
      checkedAt: latest.checkedAt,
      reversalRequestId: paymentReversals.id,
    })
    .from(payments)
    .innerJoin(documents, eq(documents.id, payments.documentId))
    .innerJoin(accounts, eq(accounts.id, payments.accountId))
    .leftJoin(patients, eq(patients.id, accounts.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(paymentReversals, and(eq(paymentReversals.paymentId, payments.id), eq(paymentReversals.status, "pending")))
    .leftJoin(latest, eq(latest.paymentId, payments.id))
    .where(and(standing, ofKind[shown]))
    .orderBy(...(shown === "found" ? [desc(latest.checkedAt), desc(payments.id)] : [asc(payments.receivedAt), asc(payments.id)]))
    .limit(BANK_PAYMENTS_SHOWN);

  const codes = [...new Set(rows.map(r => r.code))];
  const sharing = codes.length === 0
    ? []
    : await tx
        .select({ code: sql<string>`${comparedCode}`, receiptNumber: documents.number })
        .from(payments)
        .innerJoin(documents, eq(documents.id, payments.documentId))
        .where(and(inArray(comparedCode, codes), inArray(payments.method, [...CODED_METHODS]), isNull(payments.reversedAt)))
        .orderBy(asc(payments.receivedAt), asc(payments.id));
  const names = await memberNames(tx, rows.flatMap(r => [r.payment.receivedBy, r.checkedBy]));

  const [totals] = await tx
    .select({
      waiting: count(sql`CASE WHEN ${latest.outcome} IS NULL THEN 1 END`),
      notFound: count(sql`CASE WHEN ${latest.outcome} = 'not_found' THEN 1 END`),
    })
    .from(payments)
    .leftJoin(latest, eq(latest.paymentId, payments.id))
    .where(standing);

  return {
    ...totals,
    payments: rows.map(r => ({
      id: r.payment.id,
      receiptNumber: r.receiptNumber,
      amountCents: r.payment.amountCents,
      reference: r.payment.reference!,
      receivedAt: r.payment.receivedAt,
      receivedBy: r.payment.receivedBy,
      receivedByName: nameIn(names, r.payment.receivedBy),
      patient: r.patientId ? { id: r.patientId, name: r.patientName, opNumber: r.opNumber } : null,
      sameCodeReceipts: sharing.filter(s => s.code === r.code && s.receiptNumber !== r.receiptNumber).map(s => s.receiptNumber),
      checkedByName: nameIn(names, r.checkedBy),
      checkedAt: r.checkedAt,
      reversalRequestId: r.reversalRequestId,
    })),
  };
}
