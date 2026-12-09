import type { SQL } from "drizzle-orm";

import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";

import type { AppDb } from "@/db";
import type { MembershipRole } from "@/db/schema";

import { memberships, standInActs, standIns } from "@/db/schema";

import type { PatientActor } from "./patients";

import { recordAudit } from "./audit";
import { businessDate, printedDate } from "./dates";
import { memberNames, nameIn } from "./member-names";

/**
 * Stand-ins (gap 47, decided 2026-12-08): the facility admin names someone
 * to decide, from one Kenyan day to another, everything finance or the
 * in-charge decides in Approvals, and nothing else of theirs. At most 31
 * days. A stand-in ends by itself after its last day, or earlier when the
 * admin ends it. Each decision a stand-in makes is kept with the request.
 */
export type StandInRole = (typeof standIns.$inferSelect)["forRole"];

/** Each kind of request a stand-in decides, and the column of `stand_in_acts` that names it. */
const ACT_COLUMNS = {
  invoice_adjustment: "invoiceAdjustmentId",
  adjustment_reversal: "adjustmentReversalId",
  refund: "refundId",
  payment_reversal: "paymentReversalId",
  price_change: "priceChangeId",
  stock_adjustment: "stockAdjustmentId",
  break_glass: "breakGlassGrantId",
} as const satisfies Record<string, keyof typeof standInActs.$inferInsert>;

export type StandInEntity = keyof typeof ACT_COLUMNS;

export const STAND_IN_ROLES = ["finance_manager", "facility_admin"] as const satisfies readonly StandInRole[];

/** The longest stand-in, in days, its first and last included. */
export const STAND_IN_MAX_DAYS = 31;

const ROLE_WORDS: Record<StandInRole, string> = {
  finance_manager: "the finance manager",
  facility_admin: "the in-charge",
};

export type StandInErrorCode = "member_not_found" | "stand_in_not_found" | "own_stand_in" | "holds_role" | "already_ended";

const MESSAGES: Record<StandInErrorCode, string> = {
  member_not_found: "No such member of staff",
  stand_in_not_found: "No such stand-in",
  own_stand_in: "Name someone else to stand in for you",
  holds_role: "This person already holds that role, and decides these themselves",
  already_ended: "This stand-in has already ended",
};

export class StandInError extends Error {
  constructor(readonly code: StandInErrorCode) {
    super(MESSAGES[code]);
    this.name = "StandInError";
  }
}

/**
 * Standing in today: from its first day through its last, not ended, and
 * named since the member last came back. One whose access ended and who was
 * invited again returns with what the invitation offers (SCHEMA.md §4), as a
 * break-glass made before then counts no more.
 */
export function standingInOn(today: string): SQL | undefined {
  return and(
    lte(standIns.startsOn, today),
    gte(standIns.endsOn, today),
    isNull(standIns.endedAt),
    sql`NOT EXISTS (SELECT 1 FROM ${memberships} WHERE ${memberships.id} = ${standIns.membershipId} AND ${memberships.returnedAt} > ${standIns.namedAt})`,
  );
}

/** Whose decisions this member makes today, as a stand-in. */
export async function currentStandIns(tx: AppDb, membershipId: string, today: string = businessDate()): Promise<{ id: string; forRole: StandInRole; endsOn: string }[]> {
  return tx.select({ id: standIns.id, forRole: standIns.forRole, endsOn: standIns.endsOn })
    .from(standIns)
    .where(and(eq(standIns.membershipId, membershipId), standingInOn(today)))
    .orderBy(standIns.endsOn);
}

/** This member's stand-in today for one of these roles, or null. */
export async function standInFor(tx: AppDb, membershipId: string, roles: readonly MembershipRole[]): Promise<{ id: string; forRole: StandInRole } | null> {
  const wanted = STAND_IN_ROLES.filter(role => roles.includes(role));
  if (wanted.length === 0)
    return null;
  const [row] = await tx.select({ id: standIns.id, forRole: standIns.forRole })
    .from(standIns)
    .where(and(eq(standIns.membershipId, membershipId), inArray(standIns.forRole, wanted), standingInOn(businessDate())))
    .limit(1);
  return row ?? null;
}

/** Keeps a decision a stand-in made, with the request it decided. */
export async function recordStandInAct(tx: AppDb, facilityId: string, standInId: string, entityType: StandInEntity, entityId: string): Promise<void> {
  await tx.insert(standInActs).values({ facilityId, standInId, [ACT_COLUMNS[entityType]]: entityId });
}

export interface StandInInput {
  membershipId: string;
  forRole: StandInRole;
  startsOn: string;
  endsOn: string;
}

/** Names a stand-in; the body has been checked for its days already. */
export async function nameStandIn(tx: AppDb, facilityId: string, input: StandInInput, actor: PatientActor): Promise<string> {
  const [member] = await tx.select({ id: memberships.id, roles: memberships.roles })
    .from(memberships)
    .where(and(eq(memberships.id, input.membershipId), eq(memberships.isActive, true)));
  if (!member)
    throw new StandInError("member_not_found");
  // The id as the database writes it: one typed in capitals is still one's own.
  if (member.id === actor.membershipId)
    throw new StandInError("own_stand_in");
  if (member.roles.includes(input.forRole))
    throw new StandInError("holds_role");

  const [row] = await tx.insert(standIns).values({ facilityId, ...input, namedBy: actor.membershipId }).returning({ id: standIns.id });
  const names = await memberNames(tx, [input.membershipId]);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stand_in.named",
    entityType: "stand_in",
    entityId: row.id,
    summary: `Named ${nameIn(names, input.membershipId) ?? "a member of staff"} to stand in for ${ROLE_WORDS[input.forRole]}, ${printedDate(input.startsOn)} to ${printedDate(input.endsOn)}`,
    detail: { membershipId: input.membershipId, forRole: input.forRole, startsOn: input.startsOn, endsOn: input.endsOn },
  });
  return row.id;
}

/** Ends a stand-in before its last day. */
export async function endStandIn(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const [row] = await tx.select().from(standIns).where(eq(standIns.id, id)).for("update");
  if (!row)
    throw new StandInError("stand_in_not_found");
  if (row.endedAt !== null || row.endsOn < businessDate())
    throw new StandInError("already_ended");

  await tx.update(standIns).set({ endedAt: new Date(), endedBy: actor.membershipId }).where(eq(standIns.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stand_in.ended",
    entityType: "stand_in",
    entityId: id,
    summary: `Ended a stand-in for ${ROLE_WORDS[row.forRole]}`,
    detail: { membershipId: row.membershipId, forRole: row.forRole },
  });
}

export type StandInState = "upcoming" | "current" | "ended";

export interface ListedStandIn {
  id: string;
  membershipId: string;
  name: string | null;
  forRole: StandInRole;
  startsOn: string;
  endsOn: string;
  /**
   * Derived from the days and today: ended early, past its last day, or named
   * before the member's access ended and they came back (it lapsed, as
   * `standingInOn` holds), is `ended`.
   */
  state: StandInState;
  namedBy: string;
  namedByName: string | null;
  namedAt: Date;
  endedAt: Date | null;
  endedBy: string | null;
  endedByName: string | null;
}

/** The facility's stand-ins, the latest named first; one by its id. */
export async function listStandIns(tx: AppDb, id?: string): Promise<ListedStandIn[]> {
  const rows = (await tx
    // In the database, to the microsecond, as `standingInOn` compares them.
    .select({ standIn: standIns, lapsed: sql<boolean>`coalesce(${memberships.returnedAt} > ${standIns.namedAt}, false)` })
    .from(standIns)
    .innerJoin(memberships, eq(memberships.id, standIns.membershipId))
    .where(id ? eq(standIns.id, id) : undefined)
    .orderBy(desc(standIns.namedAt))
    .limit(200)).map(r => ({ ...r.standIn, lapsed: r.lapsed }));
  const names = await memberNames(tx, rows.flatMap(r => [r.membershipId, r.namedBy, r.endedBy]));
  const today = businessDate();
  return rows.map(r => ({
    id: r.id,
    membershipId: r.membershipId,
    name: nameIn(names, r.membershipId),
    forRole: r.forRole,
    startsOn: r.startsOn,
    endsOn: r.endsOn,
    state: r.endedAt !== null || r.endsOn < today || r.lapsed ? "ended" : r.startsOn > today ? "upcoming" : "current",
    namedBy: r.namedBy,
    namedByName: nameIn(names, r.namedBy),
    namedAt: r.namedAt,
    endedAt: r.endedAt,
    endedBy: r.endedBy,
    endedByName: nameIn(names, r.endedBy),
  }));
}
