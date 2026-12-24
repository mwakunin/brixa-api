import { and, asc, eq, gte, isNull, lt, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { allocations, billableItems, cashierShifts, chargeAssignments, charges, invoiceAdjustments, invoiceLines, mpesaSettings, mpesaTransactions, payments, refunds } from "@/db/schema";

import type { AdjustmentKind } from "./adjustments";
import type { PatientActor } from "./patients";
import type { PaymentMethod, ShiftSummary } from "./payments";
import type { RefundMethod } from "./refunds";

import { recordAudit } from "./audit";
import { addDays, businessDate, printedDate, startOfBusinessDay } from "./dates";
import { shiftSummary } from "./payments";

/**
 * The cashier's takings for a range of Kenyan days (gap 34, the day-one
 * report of the second staff walkthrough's board 23): the money taken, by way
 * of paying, less what was given back; what was let go instead of collected;
 * and each cashier's shift, its cash expected against its cash counted.
 *
 * The money taken is told two ways that come to the same total: by way of
 * paying, and by what it paid for. A payment is applied to bills, not to
 * their lines, so each amount applied is split over what its bill charges for
 * each service (its lines' items' categories), in proportion, in whole
 * shillings. Each service's share is rounded, not each line's, so it is within
 * a shilling of its exact share; what a payment has on no bill is a row of its
 * own. And the paybill's own count of the days'
 * M-Pesa, placed or not, is there to tick against the M-Pesa statement, with
 * what is not on that statement, or may not be, kept apart to check.
 *
 * Worked out when read, from what each desk recorded, never stored (rule 4),
 * with the same "live" as everywhere else: a payment reversed as recorded in
 * error is not money taken, whenever it was reversed, as a shift's expected
 * cash already treats it. So a past day's figures change when one of its
 * payments is reversed later, and `reversed` says by how much.
 *
 * Each record belongs to one Kenyan day (rule 26): a payment to the day it was
 * received (for M-Pesa, Safaricom's time for the transaction), a refund to
 * the day it was paid out, an adjustment to the day it was approved. A shift
 * is listed whole, on the day it was closed and counted, since its drawer is
 * counted once, at its close: one that runs past midnight shows on the day it
 * ended. One still open is listed today, and on no past day.
 */

/** Who reads the takings: those who review cashiers' shifts. */
export const TAKINGS_READERS = ["finance_manager", "facility_admin", "auditor"] as const;

/** The most days one read covers: a month. */
export const TAKINGS_MAX_DAYS = 31;

/** Every way of paying, in the order the report prints them: M-Pesa first, as the cashier's desk offers it. */
export const PAYMENT_METHODS = ["mpesa_c2b", "mpesa_stk", "cash", "card", "bank"] as const satisfies readonly PaymentMethod[];
export const REFUND_METHODS = ["mpesa", "cash", "card", "bank"] as const satisfies readonly RefundMethod[];
/** What is let go instead of collected: each takes a second person's approval. */
export const LET_GO_KINDS = ["waiver", "credit_note", "write_off"] as const satisfies readonly AdjustmentKind[];

export type BillableCategory = typeof billableItems.$inferSelect.category;
/** What a payment paid for, in the order the report prints it: the outpatient's journey, then the rest. */
export const SERVICE_CATEGORIES = [
  "consultation",
  "lab",
  "imaging",
  "procedure",
  "drug",
  "consumable",
  "service",
  "bed_day",
  "other",
] as const satisfies readonly BillableCategory[];
type Unlisted = Exclude<BillableCategory, (typeof SERVICE_CATEGORIES)[number]>;
// A compile error here names a category the column allows and the report would leave out.
const _everyCategory: [Unlisted] extends [never] ? true : Unlisted = true;
void _everyCategory;

export interface Tally {
  count: number;
  amountCents: number;
}

export interface Takings {
  from: string;
  to: string;
  /** Payments received in the range and standing, every way of paying listed. */
  byMethod: ({ method: PaymentMethod } & Tally)[];
  /** All of `byMethod`. */
  taken: Tally;
  /** Refunds paid out in the range and standing, in all and by how they were paid out. */
  givenBack: Tally & { byMethod: ({ method: RefundMethod } & Tally)[] };
  /** Taken less given back. */
  netCents: number;
  /**
   * `taken` by what it paid for: each category with money in it, in the
   * report's order. With `notOnABillCents` it comes to `taken` exactly.
   */
  byService: { category: BillableCategory; amountCents: number }[];
  /** Taken in the range and on no bill now: the patient's credit, or since given back. */
  notOnABillCents: number;
  /** Payments received in the range and reversed since, as recorded in error: in none of the figures above. */
  reversed: Tally;
  /** Waivers, credit notes and write-offs approved in the range and standing: not money taken. */
  letGo: ({ kind: AdjustmentKind } & Tally)[];
  /** Every shift closed in the range, in the order closed, each whole; then, when the range has today in it, each still open, oldest first. */
  shifts: ShiftSummary[];
  /**
   * The paybill's transactions in the range, by Safaricom's time: placed on a patient, waiting to be,
   * waiting for a person to check it first, or set aside. `toCheck` is waiting money this paybill's
   * statement may not show: it came to a replaced callback address, which anyone holding it could
   * have sent, or it was paid to another paybill. Once placed or set aside, it counts as such.
   */
  mpesa: { received: Tally; placed: Tally; waiting: Tally; toCheck: Tally; setAside: Tally };
}

function tally(rows: { amountCents: number }[]): Tally {
  return { count: rows.length, amountCents: rows.reduce((sum, r) => sum + r.amountCents, 0) };
}

/**
 * `cents` (whole shillings) split over parts in proportion to their weights,
 * in whole shillings, summing to `cents` exactly: each part its share rounded
 * down, then the shillings left over to the largest remainders, the earlier
 * part first on a tie. BigInt, since a share's numerator can pass 2^53.
 */
export function splitInProportion(cents: number, weights: number[]): number[] {
  const shillings = BigInt(cents / 100);
  const total = weights.reduce((sum, w) => sum + BigInt(w), 0n);
  const exact = weights.map(w => shillings * BigInt(w));
  const shares = exact.map(e => e / total);
  let left = shillings - shares.reduce((sum, share) => sum + share, 0n);
  const byRemainder = exact
    .map((e, i) => ({ i, remainder: e % total }))
    .sort((a, b) => (a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1));
  for (const { i } of byRemainder) {
    if (left === 0n)
      break;
    shares[i] += 1n;
    left -= 1n;
  }
  return shares.map(share => Number(share) * 100);
}

/** Days from `from` to `to`, both counted. */
export function daysIn(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
}

/** The takings for the Kenyan days `from` to `to`, both included. Audited: it is the facility's money. */
export async function takings(tx: AppDb, facilityId: string, from: string, to: string, actor: PatientActor): Promise<Takings> {
  const start = startOfBusinessDay(from);
  const end = startOfBusinessDay(addDays(to, 1));

  const received = await tx
    .select({ id: payments.id, method: payments.method, amountCents: payments.amountCents, reversedAt: payments.reversedAt })
    .from(payments)
    .where(and(gte(payments.receivedAt, start), lt(payments.receivedAt, end)));
  const standing = received.filter(p => p.reversedAt === null);

  // What each of them has on bills, each bill's lines summed by category. An itemised
  // line, the only kind, bills one charge. Only the payments read above count,
  // so the two tables come to the same total whatever commits in between.
  const applied = await tx
    .select({
      allocationId: allocations.id,
      paymentId: allocations.paymentId,
      allocatedCents: allocations.amountCents,
      category: billableItems.category,
      lineCents: sql<number>`sum(${invoiceLines.amountCents})`.mapWith(Number),
    })
    .from(allocations)
    .innerJoin(payments, eq(payments.id, allocations.paymentId))
    .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, allocations.invoiceId))
    .innerJoin(chargeAssignments, eq(chargeAssignments.invoiceLineId, invoiceLines.id))
    .innerJoin(charges, eq(charges.id, chargeAssignments.chargeId))
    .innerJoin(billableItems, eq(billableItems.id, charges.billableItemId))
    .where(and(isNull(allocations.reversedAt), isNull(payments.reversedAt), gte(payments.receivedAt, start), lt(payments.receivedAt, end)))
    .groupBy(allocations.id, allocations.paymentId, allocations.amountCents, billableItems.category);

  const paidOut = await tx
    .select({ method: refunds.method, amountCents: refunds.amountCents })
    .from(refunds)
    .where(and(gte(refunds.paidAt, start), lt(refunds.paidAt, end), isNull(refunds.reversedAt)));

  const approved = await tx
    .select({ kind: invoiceAdjustments.kind, amountCents: invoiceAdjustments.amountCents })
    .from(invoiceAdjustments)
    .where(and(
      eq(invoiceAdjustments.status, "approved"),
      gte(invoiceAdjustments.decidedAt, start),
      lt(invoiceAdjustments.decidedAt, end),
      isNull(invoiceAdjustments.reversedAt),
    ));

  // Each shift on the day it was closed and counted, whole, in the order they were closed; one still
  // open only when the range has today in it, after them, oldest first. Closed, a shift is on one day.
  const today = businessDate();
  const closed = await tx
    .select({ id: cashierShifts.id })
    .from(cashierShifts)
    .where(and(gte(cashierShifts.closedAt, start), lt(cashierShifts.closedAt, end)))
    .orderBy(asc(cashierShifts.closedAt), asc(cashierShifts.openedAt), asc(cashierShifts.id));
  const open = from <= today && today <= to
    ? await tx
        .select({ id: cashierShifts.id })
        .from(cashierShifts)
        .where(isNull(cashierShifts.closedAt))
        .orderBy(asc(cashierShifts.openedAt), asc(cashierShifts.id))
    : [];
  const shifts: ShiftSummary[] = [];
  for (const { id } of [...closed, ...open])
    shifts.push(await shiftSummary(tx, id));

  // Another paybill than the facility's today: the old one, while a change settles.
  const [settings] = await tx.select({ shortcode: mpesaSettings.shortcode }).from(mpesaSettings).limit(1);
  const elsewhere = settings ? sql`${mpesaTransactions.shortcode} <> ${settings.shortcode}` : sql`false`;
  const paybill = await tx
    .select({
      status: mpesaTransactions.status,
      toCheck: sql<boolean>`${mpesaTransactions.cameOnReplacedToken} or ${elsewhere}`.as("to_check"),
      count: sql<number>`count(*)`.mapWith(Number),
      amountCents: sql<number>`coalesce(sum(${mpesaTransactions.amountCents}), 0)`.mapWith(Number),
    })
    .from(mpesaTransactions)
    .where(and(gte(mpesaTransactions.transactedAt, start), lt(mpesaTransactions.transactedAt, end)))
    .groupBy(mpesaTransactions.status, sql`to_check`);
  const tallyOf = (rows: typeof paybill): Tally => ({
    count: rows.reduce((sum, r) => sum + r.count, 0),
    amountCents: rows.reduce((sum, r) => sum + r.amountCents, 0),
  });
  const waiting = paybill.filter(r => r.status === "unmatched");

  const taken = tally(standing);
  const givenBack = tally(paidOut);
  const { byService, notOnABillCents } = byWhatItPaidFor(standing, applied);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "report.takings_viewed",
    entityType: "facility",
    entityId: facilityId,
    summary: from === to ? `Viewed the takings for ${printedDate(from)}` : `Viewed the takings from ${printedDate(from)} to ${printedDate(to)}`,
    detail: { from, to },
  });

  return {
    from,
    to,
    byMethod: PAYMENT_METHODS.map(method => ({ method, ...tally(standing.filter(p => p.method === method)) })),
    taken,
    givenBack: { ...givenBack, byMethod: REFUND_METHODS.map(method => ({ method, ...tally(paidOut.filter(r => r.method === method)) })) },
    netCents: taken.amountCents - givenBack.amountCents,
    byService,
    notOnABillCents,
    reversed: tally(received.filter(p => p.reversedAt !== null)),
    letGo: LET_GO_KINDS.map(kind => ({ kind, ...tally(approved.filter(a => a.kind === kind)) })),
    shifts,
    mpesa: {
      received: tallyOf(paybill),
      placed: tallyOf(paybill.filter(r => r.status === "allocated")),
      waiting: tallyOf(waiting.filter(r => !r.toCheck)),
      toCheck: tallyOf(waiting.filter(r => r.toCheck)),
      setAside: tallyOf(paybill.filter(r => r.status === "rejected")),
    },
  };
}

/** The standing payments split by what they paid for, and what they have on no bill. */
function byWhatItPaidFor(
  standing: { id: string; amountCents: number }[],
  applied: { allocationId: string; paymentId: string; allocatedCents: number; category: BillableCategory; lineCents: number }[],
): Pick<Takings, "byService" | "notOnABillCents"> {
  const amounts = new Map(standing.map(p => [p.id, p.amountCents]));
  const onBills = new Map<string, number>();
  const byCategory = new Map<BillableCategory, number>();

  const ofAllocation = new Map<string, typeof applied>();
  for (const part of applied) {
    if (amounts.has(part.paymentId))
      ofAllocation.set(part.allocationId, [...(ofAllocation.get(part.allocationId) ?? []), part]);
  }
  for (const parts of ofAllocation.values()) {
    const { paymentId, allocatedCents } = parts[0];
    // In the report's order, so a tie in the rounding always goes the same way.
    parts.sort((a, b) => SERVICE_CATEGORIES.indexOf(a.category) - SERVICE_CATEGORIES.indexOf(b.category));
    const shares = splitInProportion(allocatedCents, parts.map(p => p.lineCents));
    parts.forEach((p, i) => byCategory.set(p.category, (byCategory.get(p.category) ?? 0) + shares[i]));
    onBills.set(paymentId, (onBills.get(paymentId) ?? 0) + allocatedCents);
  }

  return {
    byService: SERVICE_CATEGORIES
      .filter(category => (byCategory.get(category) ?? 0) > 0)
      .map(category => ({ category, amountCents: byCategory.get(category)! })),
    notOnABillCents: standing.reduce((sum, p) => sum + p.amountCents - (onBills.get(p.id) ?? 0), 0),
  };
}
