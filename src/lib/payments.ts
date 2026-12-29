import type { SQL } from "drizzle-orm";

import { and, asc, desc, eq, exists, getTableColumns, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { accounts, admissions, allocations, bankPaymentChecks, cashierShifts, documents, encounters, invoices, memberships, mpesaTransactions, patientNumbers, patients, paymentReferenceAllowances, paymentReversals, payments, refunds, user } from "@/db/schema";

import type { PrintedContent } from "./document-content";
import type { PatientActor } from "./patients";
import type { RefundStatus } from "./refunds";

import { allocate, unallocatedCents } from "./allocations";
import { recordAudit } from "./audit";
import { billedFields, ensureAccount, linesOf } from "./billing";
import { addDays, businessDate, printedDate, startOfBusinessDay } from "./dates";
import { isUniqueViolation } from "./db-errors";
import { FIELD_LENGTH } from "./document-content";
import { issueDocument, voidDocument } from "./documents";
import { balanceCents } from "./invoice-balance";
import { memberNames, nameIn } from "./member-names";
import { formatKes, printedQuantity } from "./money";
import { nameWordMatches } from "./patients";

/**
 * Cashier shifts and payments (SCHEMA.md §7.4).
 *
 * Recording money and settling bills are two acts. A payment lands as credit
 * on the patient's account, with its receipt issued in the same transaction;
 * when it is taken against a bill, as much as the bill still owes is
 * allocated to it at once, and the rest stays as credit. Taken towards a
 * visit or admission, it settles that encounter's bills out that still owe,
 * oldest first; what is left (a deposit) settles each of its bills as it is
 * finalised. Cash and card are taken inside the cashier's open shift.
 */

/** Who takes money at the counter, and so closes their own shift. */
export const CASHIER_ROLES = ["cashier", "finance_manager", "facility_admin"] as const;

/**
 * A shift's cashier who can no longer close it: their access here has ended,
 * or they no longer hold a role that takes money (gap 56).
 */
const cashierHasLeft = sql<boolean>`(NOT ${memberships.isActive} OR NOT (${memberships.roles} && ARRAY[${sql.join(CASHIER_ROLES.map(r => sql`${r}`), sql`, `)}]::text[]))`;

type PaymentRow = typeof payments.$inferSelect;
type ShiftRow = typeof cashierShifts.$inferSelect;
export type PaymentMethod = PaymentRow["method"];

export class PaymentError extends Error {
  constructor(readonly code:
    | "shift_open"
    | "shift_required"
    | "shift_not_found"
    | "shift_closed"
    | "not_your_shift"
    | "cashier_still_here"
    | "payout_held"
    | "cashier_payout_held"
    | "patient_not_found"
    | "encounter_not_found"
    | "encounter_cancelled"
    | "invoice_not_found"
    | "not_finalised"
    | "other_patient"
    | "payment_not_found"
    | "already_reversed"
    | "same_person"
    | "has_refunds"
    | "reversal_not_found"
    | "reversal_open"
    | "not_pending"
    | "own_request"
    | "took_it"
    | "not_requester"
    | "reference_used"
    | "own_allowance"
    | "no_code"
    | "already_allowed"
    | "not_bank", said?: string) {
    super(said ?? {
      shift_open: "You already have a shift open",
      shift_required: "Open a shift before taking cash or card",
      shift_not_found: "No such shift",
      shift_closed: "This shift is already closed",
      payout_held: "Finish or release the refund payouts you started before closing your shift",
      not_your_shift: "Only the cashier whose shift it is can close it",
      cashier_still_here: "Only the cashier closes their own shift while they still take money here",
      cashier_payout_held: "Release the refund payouts this cashier started before closing their shift",
      patient_not_found: "No such patient",
      encounter_not_found: "No such visit or admission",
      encounter_cancelled: "That visit was cancelled",
      invoice_not_found: "No such invoice",
      not_finalised: "Only a finalised invoice is paid",
      other_patient: "That bill or visit is another patient's",
      payment_not_found: "No such payment",
      already_reversed: "This payment is already reversed",
      same_person: "Someone other than the person who took it must reverse it",
      has_refunds: "A refund from this payment stands; reverse the refund first",
      reversal_not_found: "No such reversal request",
      reversal_open: "A request to reverse this payment is already waiting",
      not_pending: "This reversal request has already been decided",
      own_request: "Someone other than the person who asked must decide this",
      took_it: "Someone other than the person who took the payment must decide this",
      not_requester: "Only the person who asked can withdraw it",
      reference_used: "This code is already on another receipt",
      own_allowance: "You allowed this code to be used again, so someone else must take the payment",
      no_code: "Only a bank transfer's code, or an M-Pesa one, can be allowed again",
      already_allowed: "This code is already allowed for one more payment today",
      not_bank: "Only a bank transfer is looked for on the bank's statement",
    }[code]);
    this.name = "PaymentError";
  }
}

// ---------------------------------------------------------------------------
// Shifts
// ---------------------------------------------------------------------------

/** Opens the cashier's shift. Opened and closed by the app's clock, so a quick close never precedes its open. */
export async function openShift(tx: AppDb, facilityId: string, openingFloatCents: number, actor: PatientActor, at = new Date()): Promise<string> {
  try {
    // A savepoint, so a refused second shift leaves the request's transaction usable.
    return await tx.transaction(async (sp) => {
      const [shift] = await sp.insert(cashierShifts)
        .values({ facilityId, cashierId: actor.membershipId, openingFloatCents, openedAt: at })
        .returning({ id: cashierShifts.id });
      await recordAudit(sp, {
        facilityId,
        actorId: actor.userId,
        action: "shift.opened",
        entityType: "cashier_shift",
        entityId: shift.id,
        summary: `Opened a shift with a float of ${formatKes(openingFloatCents)}`,
      });
      return shift.id;
    });
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new PaymentError("shift_open");
    throw err;
  }
}

export interface ShiftSummary extends ShiftRow {
  /** The cashier's name (gap 32). */
  cashierName: string | null;
  /** The name of whoever closed it: its cashier, or finance once the cashier's access ended (gap 56). */
  closedByName: string | null;
  cashCents: number;
  cardCents: number;
  paymentCount: number;
  cashRefundsCents: number;
  cardRefundsCents: number;
  refundCount: number;
  /** The opening float, plus cash taken, less cash refunded. */
  expectedCashCents: number;
  /** Counted less expected, once the shift is closed. */
  varianceCents: number | null;
}

/** A shift with its takings and refunds paid out, derived: cash expected in the drawer, and the variance once closed. */
export async function shiftSummary(tx: AppDb, shiftId: string): Promise<ShiftSummary> {
  // The cashier's name with the shift: a list of shifts reads each one.
  const [found] = await tx.select({ shift: cashierShifts, cashierName: user.name })
    .from(cashierShifts)
    .leftJoin(memberships, eq(memberships.id, cashierShifts.cashierId))
    .leftJoin(user, eq(user.id, memberships.userId))
    .where(eq(cashierShifts.id, shiftId))
    .limit(1);
  if (!found)
    throw new PaymentError("shift_not_found");
  const { shift } = found;

  const takings = await tx
    .select({
      method: payments.method,
      cents: sql<number>`coalesce(sum(${payments.amountCents}), 0)`.mapWith(Number),
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(payments)
    .where(and(eq(payments.cashierShiftId, shiftId), isNull(payments.reversedAt)))
    .groupBy(payments.method);
  const of = (method: PaymentMethod) => takings.find(t => t.method === method) ?? { cents: 0, count: 0 };

  // Only a refund paid out has a shift; a reversed one never left the drawer.
  const paidOut = await tx
    .select({
      method: refunds.method,
      cents: sql<number>`coalesce(sum(${refunds.amountCents}), 0)`.mapWith(Number),
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(refunds)
    .where(and(eq(refunds.cashierShiftId, shiftId), isNull(refunds.reversedAt)))
    .groupBy(refunds.method);
  const out = (method: "cash" | "card") => paidOut.find(r => r.method === method) ?? { cents: 0, count: 0 };

  const expectedCashCents = shift.openingFloatCents + of("cash").cents - out("cash").cents;
  return {
    ...shift,
    cashierName: found.cashierName,
    closedByName: shift.closedBy === null ? null : nameIn(await memberNames(tx, [shift.closedBy]), shift.closedBy),
    cashCents: of("cash").cents,
    cardCents: of("card").cents,
    paymentCount: of("cash").count + of("card").count,
    cashRefundsCents: out("cash").cents,
    cardRefundsCents: out("card").cents,
    refundCount: out("cash").count + out("card").count,
    expectedCashCents,
    varianceCents: shift.declaredCashCents === null ? null : shift.declaredCashCents - expectedCashCents,
  };
}

export async function currentShift(tx: AppDb, membershipId: string): Promise<ShiftRow | null> {
  const [shift] = await tx
    .select()
    .from(cashierShifts)
    .where(and(eq(cashierShifts.cashierId, membershipId), isNull(cashierShifts.closedAt)))
    .limit(1);
  return shift ?? null;
}

/**
 * Closes a shift with the cash counted. Its cashier closes their own; once
 * their access has ended, or they no longer take money, finance or the
 * facility admin counts the drawer and closes it for them (`mayCloseLeft`,
 * gap 56), and is recorded as closing it.
 */
export async function closeShift(
  tx: AppDb,
  facilityId: string,
  shiftId: string,
  declaredCashCents: number,
  actor: PatientActor,
  mayCloseLeft = false,
): Promise<ShiftSummary> {
  const [shift] = await tx.select().from(cashierShifts).where(eq(cashierShifts.id, shiftId)).for("update").limit(1);
  if (!shift)
    throw new PaymentError("shift_not_found");
  const own = shift.cashierId === actor.membershipId;
  if (!own) {
    if (!mayCloseLeft)
      throw new PaymentError("not_your_shift");
    // Held, so a cashier invited back at this moment finds their shift closed or theirs to close.
    const [cashier] = await tx
      .select({ left: cashierHasLeft })
      .from(memberships)
      .where(eq(memberships.id, shift.cashierId))
      .for("share")
      .limit(1);
    if (!cashier.left)
      throw new PaymentError("cashier_still_here");
  }
  if (shift.closedAt)
    throw new PaymentError("shift_closed");
  // A refund payout started is finished or released first, so it
  // is not left with someone gone home (decided 2026-12-20). For a cashier
  // who has left, finance releases it.
  const [held] = await tx.select({ id: refunds.id }).from(refunds).where(and(
    eq(refunds.payoutStartedBy, shift.cashierId),
    isNull(refunds.paidAt),
    isNull(refunds.reversedAt),
  )).limit(1);
  if (held)
    throw new PaymentError(own ? "payout_held" : "cashier_payout_held");

  await tx.update(cashierShifts).set({ closedAt: new Date(), declaredCashCents, closedBy: actor.membershipId }).where(eq(cashierShifts.id, shiftId));
  const summary = await shiftSummary(tx, shiftId);

  const counted = `${formatKes(declaredCashCents)} counted, ${formatKes(summary.expectedCashCents)} expected`;
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "shift.closed",
    entityType: "cashier_shift",
    entityId: shiftId,
    summary: own ? `Closed a shift: ${counted}` : `Closed the shift of ${summary.cashierName ?? "a cashier"}, who no longer takes money here: ${counted}`,
    detail: { declaredCashCents, expectedCashCents: summary.expectedCashCents, varianceCents: summary.varianceCents, ...(own ? {} : { cashierId: shift.cashierId }) },
  });
  return summary;
}

/**
 * Recent shifts, newest first, for finance to review. With `leftOpen`, every
 * shift still open whose cashier's access has ended or who no longer takes
 * money, oldest first: drawers for finance to count and close (gap 56).
 */
export async function listShifts(tx: AppDb, leftOpen = false): Promise<ShiftRow[]> {
  if (leftOpen) {
    return tx
      .select(getTableColumns(cashierShifts))
      .from(cashierShifts)
      .innerJoin(memberships, eq(memberships.id, cashierShifts.cashierId))
      .where(and(isNull(cashierShifts.closedAt), cashierHasLeft))
      .orderBy(asc(cashierShifts.openedAt), asc(cashierShifts.id));
  }
  return tx.select().from(cashierShifts).orderBy(desc(cashierShifts.openedAt), desc(cashierShifts.id)).limit(50);
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

const METHODS: Record<PaymentMethod, string> = { cash: "Cash", card: "Card", bank: "Bank transfer", mpesa_c2b: "M-Pesa", mpesa_stk: "M-Pesa" };

export interface PaymentInput {
  patientId: string;
  method: PaymentMethod;
  amountCents: number;
  /** The card slip's or bank transfer's reference, or the M-Pesa receipt number. */
  reference?: string;
  /** The M-Pesa transaction this records, for the M-Pesa methods. */
  mpesaTransactionId?: string;
  /** Paid towards this visit or admission: its bills out that still owe are settled, oldest first, and the rest is a deposit. */
  encounterId?: string;
  /** Paid against this bill: as much as it owes is applied at once. */
  invoiceId?: string;
}

type InvoiceRow = typeof invoices.$inferSelect;

/** A finalised bill a payment is taken towards: its number and what it still owes. */
interface Bill {
  invoice: InvoiceRow;
  number: string;
  owedCents: number;
}

/** What a payment is for: the visit or admission it is towards, if any, and the bills it settles, in the order it settles them. */
interface PaymentTarget {
  encounterId: string | null;
  bills: Bill[];
}

async function billOf(tx: AppDb, invoice: InvoiceRow, owedCents?: number): Promise<Bill> {
  const [document] = await tx.select({ number: documents.number }).from(documents).where(eq(documents.id, invoice.documentId!)).limit(1);
  return { invoice, number: document.number, owedCents: owedCents ?? await balanceCents(tx, invoice) };
}

/** What the payment is for, checked against the patient: an invoice, an encounter, or neither. */
async function paymentTarget(tx: AppDb, input: PaymentInput, accountId: string): Promise<PaymentTarget> {
  if (input.invoiceId) {
    // Locked now, before the payment exists (M8: payment, then invoice).
    const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId)).for("update").limit(1);
    if (!invoice)
      throw new PaymentError("invoice_not_found");
    if (invoice.accountId !== accountId)
      throw new PaymentError("other_patient");
    if (invoice.status !== "finalised")
      throw new PaymentError("not_finalised");
    return { encounterId: invoice.encounterId, bills: [await billOf(tx, invoice)] };
  }

  if (input.encounterId) {
    const [encounter] = await tx.select().from(encounters).where(eq(encounters.id, input.encounterId)).limit(1);
    if (!encounter)
      throw new PaymentError("encounter_not_found");
    if (encounter.patientId !== input.patientId)
      throw new PaymentError("other_patient");
    if (encounter.status === "cancelled")
      throw new PaymentError("encounter_cancelled");

    // Its bills already out that still owe, whatever their kind: the payment
    // settles them, oldest first, as a deposit taken earlier would have each
    // at finalising (decided 2026-11-04 for the final bill, and 2026-11-23 for
    // every bill, so a visit paid as it goes is paid in one payment). Locked
    // by id (M8), settled in the order they were finalised.
    const finalised = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.encounterId, encounter.id), eq(invoices.accountId, accountId), eq(invoices.status, "finalised")))
      .orderBy(asc(invoices.id))
      .for("update");
    finalised.sort((a, b) => a.finalisedAt!.getTime() - b.finalisedAt!.getTime() || a.id.localeCompare(b.id));
    // A bill's number is read only for those that still owe.
    const bills: Bill[] = [];
    for (const invoice of finalised) {
      const owedCents = await balanceCents(tx, invoice);
      if (owedCents > 0)
        bills.push(await billOf(tx, invoice, owedCents));
    }
    return { encounterId: encounter.id, bills };
  }

  return { encounterId: null, bills: [] };
}

async function depositFor(tx: AppDb, encounterId: string): Promise<string> {
  const [admission] = await tx.select({ number: admissions.admissionNumber }).from(admissions).where(eq(admissions.encounterId, encounterId)).limit(1);
  return admission ? `Deposit, admission ${admission.number}` : "Deposit for this visit";
}

/** Who the receipt says received the money: the member at the desk, or nobody for M-Pesa the system matched by itself. */
async function receivedBy(tx: AppDb, actor: PatientActor | null): Promise<string> {
  if (!actor)
    return "M-Pesa, matched automatically";
  const [member] = await tx.select({ name: user.name }).from(memberships).innerJoin(user, eq(user.id, memberships.userId)).where(eq(memberships.id, actor.membershipId)).limit(1);
  return member.name;
}

/**
 * What a receipt says a payment on bills was for: each bill's number, while
 * they fit in one printed field; else how many, each listed in the table
 * with its lines. A visit or admission may run to any number of bills.
 */
export function billsPaidFor(numbers: string[]): string {
  if (numbers.length === 1)
    return `Invoice ${numbers[0]}`;
  const listed = `Invoices ${numbers.join(", ")}`;
  return listed.length <= FIELD_LENGTH ? listed : `${numbers.length} invoices, each listed below`;
}

/** What a payment on bills prints under them: each bill's lines as the bill prints them, with the bill's number when there are several. */
async function billedTable(tx: AppDb, bills: Bill[]): Promise<PrintedContent["table"]> {
  const several = bills.length > 1;
  const rows: string[][] = [];
  for (const bill of bills) {
    for (const l of await linesOf(tx, bill.invoice.id))
      rows.push([...(several ? [bill.number] : []), l.description, printedQuantity(l.quantity), formatKes(l.amountCents)]);
  }
  if (rows.length === 0)
    return undefined;
  return {
    columns: [...(several ? [{ label: "Bill" }] : []), { label: "Item" }, { label: "Qty", align: "right" as const }, { label: "Amount", align: "right" as const }],
    rows,
  };
}

/**
 * What the receipt prints, frozen when it is issued (rule 7). A payment on
 * bills lists what each was for, as the bill prints it, and what they still
 * owe; every receipt says who received it (the staff walkthrough,
 * 2026-11-20).
 */
async function printedReceipt(
  tx: AppDb,
  input: PaymentInput,
  accountId: string,
  target: PaymentTarget,
  appliedCents: number,
  actor: PatientActor | null,
): Promise<PrintedContent> {
  const { bills } = target;
  const forWhat = bills.length > 0
    ? billsPaidFor(bills.map(bill => bill.number))
    : target.encounterId ? await depositFor(tx, target.encounterId) : "Credit on account";
  const table = await billedTable(tx, bills);
  const owedCents = bills.reduce((sum, bill) => sum + bill.owedCents, 0);
  const theBills = bills.length > 1 ? "the bills" : "the bill";

  return {
    title: "Receipt",
    fields: [
      ...(await billedFields(tx, accountId, input.patientId)).map(f => f.label === "Bill to" ? { label: "Received from", value: f.value } : f),
      { label: "For", value: forWhat },
      { label: "Paid by", value: METHODS[input.method] },
      ...(input.reference ? [{ label: "Reference", value: input.reference }] : []),
      { label: "Received by", value: await receivedBy(tx, actor) },
    ],
    ...(table ? { table } : {}),
    totals: [
      { label: "Amount received", value: formatKes(input.amountCents) },
      ...(bills.length > 0
        ? [
            { label: `Applied to ${theBills}`, value: formatKes(appliedCents) },
            { label: `Still owed on ${theBills}`, value: formatKes(owedCents - appliedCents) },
          ]
        : []),
    ],
  };
}

/** A payment's code as it is compared: in any case, with or without spaces. Indexed so (`payments_reference_index`). */
export const comparedCode = sql`upper(replace(${payments.reference}, ' ', ''))`;

export function sameCode(reference: string): SQL {
  return sql`${comparedCode} = ${reference.replaceAll(" ", "").toUpperCase()}`;
}

/** The payments whose codes come from a transfer or an M-Pesa message, so one code is one sum of money. A card slip's number may come round again. */
export const CODED_METHODS = ["bank", "mpesa_c2b", "mpesa_stk"] as const satisfies readonly PaymentMethod[];

/** A code finance allowed once more and nobody has used, on the day it was allowed: it lapses with the day. */
export function allowanceOpen(at: Date): SQL {
  return and(isNull(paymentReferenceAllowances.usedByPaymentId), gte(paymentReferenceAllowances.allowedAt, startOfBusinessDay(businessDate(at))))!;
}

/** One act at a time on a code: taking a payment with it, or allowing it once more. */
export async function lockCode(tx: AppDb, facilityId: string, reference: string): Promise<void> {
  const code = reference.replaceAll(" ", "").toUpperCase();
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payment_code:${facilityId}:${code}`}, 0))`);
}

/**
 * Refuses a bank transfer whose code a standing payment already has, since
 * Brixa hears nothing from the bank and one message could pay two bills.
 * Finance may allow a code once more, for a transfer that paid for two
 * (lib/bank-payments.ts): the allowance this payment then uses, or null when
 * the code is new.
 */
async function codeAllowance(tx: AppDb, facilityId: string, reference: string, actor: PatientActor | null, at: Date): Promise<string | null> {
  await lockCode(tx, facilityId, reference);
  const using = await tx
    .select({ id: payments.id, amountCents: payments.amountCents, receivedAt: payments.receivedAt, receiptNumber: documents.number })
    .from(payments)
    .innerJoin(documents, eq(documents.id, payments.documentId))
    .where(and(sameCode(reference), inArray(payments.method, [...CODED_METHODS]), isNull(payments.reversedAt)))
    .orderBy(desc(payments.receivedAt), desc(payments.id));
  if (using.length === 0)
    return null;
  const open = await tx
    .select({ id: paymentReferenceAllowances.id, allowedBy: paymentReferenceAllowances.allowedBy })
    .from(paymentReferenceAllowances)
    .where(and(inArray(paymentReferenceAllowances.paymentId, using.map(one => one.id)), allowanceOpen(at)))
    .orderBy(asc(paymentReferenceAllowances.allowedAt));
  const usable = open.find(one => one.allowedBy !== actor?.membershipId);
  if (usable)
    return usable.id;
  if (open.length > 0)
    throw new PaymentError("own_allowance");
  const [last] = using;
  throw new PaymentError(
    "reference_used",
    `This code is already on receipt ${last.receiptNumber}, for ${formatKes(last.amountCents)} on ${printedDate(businessDate(last.receivedAt))}. If one transfer paid for both, ask finance to allow the code once more.`,
  );
}

/**
 * Records money received from a patient, issues its receipt, and applies it
 * to the bill named. `actor` is null only for M-Pesa the system matched by
 * itself; the receipt then has no issuer and the payment no receiver.
 */
export async function recordPayment(tx: AppDb, facilityId: string, input: PaymentInput, actor: PatientActor | null, at = new Date()): Promise<string> {
  const [patient] = await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, input.patientId)).limit(1);
  if (!patient)
    throw new PaymentError("patient_not_found");

  let shiftId: string | null = null;
  if (input.method === "cash" || input.method === "card") {
    if (!actor)
      throw new PaymentError("shift_required");
    // A share lock, so the shift cannot close under this payment.
    const [shift] = await tx
      .select({ id: cashierShifts.id })
      .from(cashierShifts)
      .where(and(eq(cashierShifts.cashierId, actor.membershipId), isNull(cashierShifts.closedAt)))
      .for("share")
      .limit(1);
    if (!shift)
      throw new PaymentError("shift_required");
    shiftId = shift.id;
  }
  const allowanceId = input.method === "bank" && input.reference ? await codeAllowance(tx, facilityId, input.reference, actor, at) : null;

  const accountId = await ensureAccount(tx, facilityId, { patientId: patient.id });
  const target = await paymentTarget(tx, input, accountId);
  // Each bill in turn, as much as it owes, while the money lasts.
  let leftCents = input.amountCents;
  const applied = target.bills.map((bill) => {
    const cents = Math.min(leftCents, bill.owedCents);
    leftCents -= cents;
    return { bill, cents };
  });

  const receipt = await issueDocument(tx, {
    facilityId,
    kind: "receipt",
    content: await printedReceipt(tx, input, accountId, target, input.amountCents - leftCents, actor),
    issuedBy: actor,
    at,
  });
  const [payment] = await tx.insert(payments).values({
    facilityId,
    accountId,
    method: input.method,
    amountCents: input.amountCents,
    reference: input.method === "cash" ? null : input.reference,
    cashierShiftId: shiftId,
    encounterId: target.encounterId,
    documentId: receipt.id,
    receivedAt: at,
    receivedBy: actor?.membershipId ?? null,
    mpesaTransactionId: input.mpesaTransactionId ?? null,
  }).returning({ id: payments.id });
  if (allowanceId)
    await tx.update(paymentReferenceAllowances).set({ usedByPaymentId: payment.id }).where(eq(paymentReferenceAllowances.id, allowanceId));

  await recordAudit(tx, {
    facilityId,
    actorId: actor?.userId ?? null,
    action: "payment.recorded",
    entityType: "payment",
    entityId: payment.id,
    summary: `Received ${formatKes(input.amountCents)} by ${METHODS[input.method].toLowerCase()}, receipt ${receipt.number}`,
    detail: { patientId: patient.id, method: input.method, amountCents: input.amountCents, receipt: receipt.number, invoiceId: input.invoiceId ?? null },
  });

  for (const { bill, cents } of applied) {
    if (cents > 0)
      await allocate(tx, facilityId, { paymentId: payment.id, invoiceId: bill.invoice.id, amountCents: cents }, actor);
  }
  return payment.id;
}

/**
 * Reverses a payment recorded in error: its receipt is voided, and its
 * allocations stop counting. By finance, never by whoever took it
 * (decided 2026-11-04). Refused while a refund from it stands: approved
 * and not reversed, whether paid out yet or not.
 */
export async function reversePayment(tx: AppDb, facilityId: string, paymentId: string, reason: string, actor: PatientActor, at = new Date()): Promise<void> {
  const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update").limit(1);
  if (!payment)
    throw new PaymentError("payment_not_found");
  if (payment.reversedAt)
    throw new PaymentError("already_reversed");
  if (payment.receivedBy === actor.membershipId)
    throw new PaymentError("same_person");
  if (await refundStands(tx, paymentId))
    throw new PaymentError("has_refunds");

  await voidDocument(tx, { facilityId, documentId: payment.documentId, reason, voidedBy: actor, at });
  await tx.update(payments)
    .set({ reversedAt: at, reversedBy: actor.membershipId, reversalReason: reason })
    .where(eq(payments.id, paymentId));
  // Its M-Pesa money is still real: back to the queue, to be put where it belongs.
  if (payment.mpesaTransactionId) {
    await tx.update(mpesaTransactions)
      .set({ status: "unmatched", statusReason: "Returned to the queue when its payment was reversed" })
      .where(eq(mpesaTransactions.id, payment.mpesaTransactionId));
  }
  // A request waiting to reverse it is decided by this (gap 54): approved, or
  // withdrawn when its own asker reversed it, as nobody approves their own.
  const [request] = await tx.update(paymentReversals)
    .set({
      status: sql`CASE WHEN ${paymentReversals.requestedBy} = ${actor.membershipId}::uuid THEN 'withdrawn' ELSE 'approved' END`,
      decidedBy: actor.membershipId,
      decidedAt: at,
    })
    .where(and(eq(paymentReversals.paymentId, paymentId), eq(paymentReversals.status, "pending")))
    .returning({ id: paymentReversals.id });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.reversed",
    entityType: "payment",
    entityId: paymentId,
    summary: `Reversed a payment of ${formatKes(payment.amountCents)}: ${reason}`,
    detail: { amountCents: payment.amountCents, method: payment.method, reason, requestId: request?.id ?? null },
  });
}

/** Whether an approved refund out of this payment stands, which keeps it from being reversed. */
export async function refundStands(tx: AppDb, paymentId: string): Promise<boolean> {
  const [standing] = await tx
    .select({ id: refunds.id })
    .from(refunds)
    .where(and(eq(refunds.paymentId, paymentId), eq(refunds.status, "approved"), isNull(refunds.reversedAt)))
    .limit(1);
  return standing !== undefined;
}

/** Where part of a payment went: a bill it settles. */
export interface PaymentAllocation {
  id: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amountCents: number;
  allocatedAt: Date;
  reversedAt: Date | null;
}

/** A refund asked for out of a payment. */
export interface PaymentRefund {
  id: string;
  amountCents: number;
  status: RefundStatus;
  /** Its slip, to print again, once paid out. */
  documentId: string | null;
  number: string | null;
  /** Who is paying it out, and since when; kept once paid out. */
  payoutStartedByName: string | null;
  payoutStartedAt: Date | null;
  paidAt: Date | null;
  reversedAt: Date | null;
}

/** The patient a payment's account is, with their outpatient number; none for a payer's account. */
export interface PaymentPatient {
  id: string;
  name: string;
  opNumber: string | null;
}

export interface PaymentDetail extends PaymentRow {
  receiptNumber: string;
  patient: PaymentPatient | null;
  /** Who took it; null for M-Pesa the system matched by itself. */
  receivedByName: string | null;
  /** A request to reverse it, waiting for a decision (gap 54). */
  reversalRequestId: string | null;
  /** Its code allowed for one more payment today, by whom, and not used yet; none on a reversed payment. */
  codeAllowed: { byName: string | null; at: Date } | null;
  /** Whether a bank transfer was found on the bank's statement, as last marked; null until looked for. */
  bankCheck: { outcome: (typeof bankPaymentChecks.$inferSelect)["outcome"]; byName: string | null; at: Date } | null;
  /** What is left as credit; nothing on a reversed payment. */
  unallocatedCents: number;
  allocations: PaymentAllocation[];
  refunds: PaymentRefund[];
}

/** A payment, its receipt number, where it went (bills and refunds), and what is left of it. */
export async function paymentDetail(tx: AppDb, paymentId: string): Promise<PaymentDetail> {
  const [row] = await paymentRows(tx, eq(payments.id, paymentId), 1);
  if (!row)
    throw new PaymentError("payment_not_found");

  const applied = await tx
    .select({
      id: allocations.id,
      invoiceId: allocations.invoiceId,
      invoiceNumber: documents.number,
      amountCents: allocations.amountCents,
      allocatedAt: allocations.allocatedAt,
      reversedAt: allocations.reversedAt,
    })
    .from(allocations)
    .innerJoin(invoices, eq(invoices.id, allocations.invoiceId))
    .leftJoin(documents, eq(documents.id, invoices.documentId))
    .where(eq(allocations.paymentId, paymentId))
    .orderBy(asc(allocations.allocatedAt), asc(allocations.id));

  const refunded = await tx
    .select({
      id: refunds.id,
      amountCents: refunds.amountCents,
      status: refunds.status,
      documentId: refunds.documentId,
      number: documents.number,
      payoutStartedBy: refunds.payoutStartedBy,
      payoutStartedAt: refunds.payoutStartedAt,
      paidAt: refunds.paidAt,
      reversedAt: refunds.reversedAt,
    })
    .from(refunds)
    .leftJoin(documents, eq(documents.id, refunds.documentId))
    .where(eq(refunds.paymentId, paymentId))
    .orderBy(asc(refunds.requestedAt), asc(refunds.id));
  const [allowed] = await tx
    .select({ by: paymentReferenceAllowances.allowedBy, at: paymentReferenceAllowances.allowedAt })
    .from(paymentReferenceAllowances)
    .where(and(eq(paymentReferenceAllowances.paymentId, paymentId), allowanceOpen(new Date())))
    .limit(1);
  const [check] = await tx
    .select({ outcome: bankPaymentChecks.outcome, by: bankPaymentChecks.checkedBy, at: bankPaymentChecks.checkedAt })
    .from(bankPaymentChecks)
    .where(eq(bankPaymentChecks.paymentId, paymentId))
    .orderBy(desc(bankPaymentChecks.checkedAt), desc(bankPaymentChecks.id))
    .limit(1);
  const names = await memberNames(tx, [...refunded.map(r => r.payoutStartedBy), allowed?.by ?? null, check?.by ?? null]);

  return {
    ...row.payment,
    receiptNumber: row.receiptNumber,
    patient: row.patient,
    receivedByName: row.receivedByName,
    reversalRequestId: row.reversalRequestId,
    codeAllowed: allowed && !row.payment.reversedAt ? { byName: nameIn(names, allowed.by), at: allowed.at } : null,
    bankCheck: check ? { outcome: check.outcome, byName: nameIn(names, check.by), at: check.at } : null,
    unallocatedCents: row.payment.reversedAt ? 0 : await unallocatedCents(tx, row.payment),
    allocations: applied,
    refunds: refunded.map(({ payoutStartedBy, ...refund }) => ({ ...refund, payoutStartedByName: nameIn(names, payoutStartedBy) })),
  };
}

/** Opens a payment: a read of a patient's money, audited (rule 9). */
export async function viewPayment(tx: AppDb, facilityId: string, paymentId: string, actor: PatientActor): Promise<PaymentDetail> {
  const detail = await paymentDetail(tx, paymentId);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.viewed",
    entityType: "payment",
    entityId: paymentId,
    summary: `Opened payment ${detail.receiptNumber}`,
  });
  return detail;
}

/** Payments with their receipt numbers, patients, takers and any request to reverse them, newest first. */
async function paymentRows(tx: AppDb, where: SQL | undefined, limit: number) {
  const rows = await tx
    .select({
      payment: payments,
      receiptNumber: documents.number,
      patientId: patients.id,
      patientName: sql<string>`concat_ws(' ', ${patients.givenName}, ${patients.middleNames}, ${patients.familyName})`,
      opNumber: patientNumbers.number,
      reversalRequestId: paymentReversals.id,
    })
    .from(payments)
    .innerJoin(documents, eq(documents.id, payments.documentId))
    .innerJoin(accounts, eq(accounts.id, payments.accountId))
    .leftJoin(patients, eq(patients.id, accounts.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    // At most one waits on a payment (`payment_reversals_one_pending`).
    .leftJoin(paymentReversals, and(eq(paymentReversals.paymentId, payments.id), eq(paymentReversals.status, "pending")))
    .where(where)
    .orderBy(desc(payments.receivedAt), desc(payments.id))
    .limit(limit);
  const names = await memberNames(tx, rows.map(r => r.payment.receivedBy));
  return rows.map(r => ({
    payment: r.payment,
    receiptNumber: r.receiptNumber,
    patient: r.patientId ? { id: r.patientId, name: r.patientName, opNumber: r.opNumber } : null,
    receivedByName: nameIn(names, r.payment.receivedBy),
    reversalRequestId: r.reversalRequestId,
  }));
}

export interface FoundPayment extends PaymentRow {
  receiptNumber: string;
  patient: PaymentPatient | null;
  receivedByName: string | null;
  reversalRequestId: string | null;
}

/**
 * Finds payments (gap 35): by the receipt's number, the payment's reference
 * (an M-Pesa code, a card slip's or bank transfer's), or the patient's
 * number, each whole and in any case; or by the patient's names, each word
 * the start of one, only with the day it was paid (`on`), since a name alone
 * finds too many. `on` narrows any search to that Kenyan day. At most 20,
 * newest first, reversed ones too. Audited with the query, as a patient
 * search is: it is a read of patients' money.
 */
export async function searchPayments(
  tx: AppDb,
  facilityId: string,
  search: { q: string; on?: string },
  actor: PatientActor,
): Promise<FoundPayment[]> {
  const q = search.q.trim();
  const upper = q.toUpperCase();
  const matches: SQL[] = [
    sql`upper(${documents.number}) = ${upper}`,
    sql`upper(${payments.reference}) = ${upper}`,
    exists(tx.select({ one: sql`1` }).from(patientNumbers).where(and(
      eq(patientNumbers.patientId, accounts.patientId),
      sql`upper(${patientNumbers.number}) = ${upper}`,
    ))),
  ];
  if (search.on) {
    // Four words, as the patient search takes.
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
    matches.push(and(...words.map(nameWordMatches))!);
  }
  const day = search.on
    ? and(gte(payments.receivedAt, startOfBusinessDay(search.on)), lt(payments.receivedAt, startOfBusinessDay(addDays(search.on, 1))))
    : undefined;

  const rows = await paymentRows(tx, and(or(...matches), day), 20);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "payment.searched",
    entityType: "payment",
    summary: `Searched payments (${rows.length} found)`,
    detail: { query: q, on: search.on ?? null, results: rows.length },
  });

  return rows.map(r => ({ ...r.payment, receiptNumber: r.receiptNumber, patient: r.patient, receivedByName: r.receivedByName, reversalRequestId: r.reversalRequestId }));
}

/** A payment with credit left on it. */
export interface AccountCredit {
  paymentId: string;
  encounterId: string | null;
  receivedAt: Date;
  unallocatedCents: number;
}

/** A finalised bill on the account, with what it still owes. */
export interface AccountInvoice {
  id: string;
  number: string;
  encounterId: string;
  totalCents: number;
  balanceCents: number;
}

export interface AccountView {
  creditCents: number;
  owedCents: number;
  credit: AccountCredit[];
  invoices: AccountInvoice[];
}

/**
 * A patient's account as the cashier sees it: credit not yet applied, and
 * every finalised bill with what it still owes. Opening it is audited (rule 9).
 */
export async function viewAccount(tx: AppDb, facilityId: string, patientId: string, actor: PatientActor): Promise<AccountView> {
  const [patient] = await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, patientId)).limit(1);
  if (!patient)
    throw new PaymentError("patient_not_found");

  const [account] = await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.patientId, patientId)).limit(1);
  const standing = account
    ? await tx.select().from(payments).where(and(eq(payments.accountId, account.id), isNull(payments.reversedAt))).orderBy(asc(payments.receivedAt))
    : [];
  const bills = account
    ? await tx
        .select({ invoice: invoices, number: documents.number })
        .from(invoices)
        .innerJoin(documents, eq(documents.id, invoices.documentId))
        .where(and(eq(invoices.accountId, account.id), eq(invoices.status, "finalised")))
        // Bills finalised in the same instant keep the order of their numbers, which are issued in sequence.
        .orderBy(asc(invoices.finalisedAt), asc(documents.number))
    : [];

  let creditCents = 0;
  const credit = [];
  for (const payment of standing) {
    const freeCents = await unallocatedCents(tx, payment);
    creditCents += freeCents;
    if (freeCents > 0)
      credit.push({ paymentId: payment.id, encounterId: payment.encounterId, receivedAt: payment.receivedAt, unallocatedCents: freeCents });
  }
  const invoiceRows = [];
  for (const bill of bills)
    invoiceRows.push({ id: bill.invoice.id, number: bill.number, encounterId: bill.invoice.encounterId, totalCents: bill.invoice.totalCents!, balanceCents: await balanceCents(tx, bill.invoice) });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "account.viewed",
    entityType: "patient",
    entityId: patientId,
    summary: "Opened a patient's account",
  });
  return {
    creditCents,
    owedCents: invoiceRows.reduce((sum, i) => sum + i.balanceCents, 0),
    credit,
    invoices: invoiceRows,
  };
}
