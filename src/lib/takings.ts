import { and, asc, eq, gt, gte, isNull, lt, or } from "drizzle-orm";

import type { AppDb } from "@/db";

import { cashierShifts, invoiceAdjustments, payments, refunds } from "@/db/schema";

import type { AdjustmentKind } from "./adjustments";
import type { PatientActor } from "./patients";
import type { PaymentMethod, ShiftSummary } from "./payments";
import type { RefundMethod } from "./refunds";

import { recordAudit } from "./audit";
import { addDays, printedDate, startOfBusinessDay } from "./dates";
import { shiftSummary } from "./payments";

/**
 * The cashier's takings for a range of Kenyan days (gap 34, the day-one
 * report of the second staff walkthrough's board 23): the money taken, by way
 * of paying, less what was given back; what was let go instead of collected;
 * and each cashier's shift, its cash expected against its cash counted.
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
 * is counted whole, on every day it was open, since its drawer is counted
 * once, at its close: one that runs past midnight shows on both days.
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
  /** Payments received in the range and reversed since, as recorded in error: in none of the figures above. */
  reversed: Tally;
  /** Waivers, credit notes and write-offs approved in the range and standing: not money taken. */
  letGo: ({ kind: AdjustmentKind } & Tally)[];
  /** Every shift open at any moment of the range, oldest first, each whole. */
  shifts: ShiftSummary[];
}

function tally(rows: { amountCents: number }[]): Tally {
  return { count: rows.length, amountCents: rows.reduce((sum, r) => sum + r.amountCents, 0) };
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
    .select({ method: payments.method, amountCents: payments.amountCents, reversedAt: payments.reversedAt })
    .from(payments)
    .where(and(gte(payments.receivedAt, start), lt(payments.receivedAt, end)));
  const standing = received.filter(p => p.reversedAt === null);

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

  // Open at any moment of the range: opened before it ended, and not closed before it began.
  const open = await tx
    .select({ id: cashierShifts.id })
    .from(cashierShifts)
    .where(and(lt(cashierShifts.openedAt, end), or(isNull(cashierShifts.closedAt), gt(cashierShifts.closedAt, start))))
    .orderBy(asc(cashierShifts.openedAt), asc(cashierShifts.id));
  const shifts: ShiftSummary[] = [];
  for (const { id } of open)
    shifts.push(await shiftSummary(tx, id));

  const taken = tally(standing);
  const givenBack = tally(paidOut);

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
    reversed: tally(received.filter(p => p.reversedAt !== null)),
    letGo: LET_GO_KINDS.map(kind => ({ kind, ...tally(approved.filter(a => a.kind === kind)) })),
    shifts,
  };
}
