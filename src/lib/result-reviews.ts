import { and, asc, desc, eq, inArray, isNotNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AppDb } from "@/db";

import {
  billableItems,
  encounters,
  labResultReviews,
  labResults,
  labResultValues,
  labTests,
  memberships,
  orderItems,
  orders,
  patientNumbers,
  patients,
  specimens,
  user,
} from "@/db/schema";

import type { PatientActor } from "./patients";
import type { SensitiveCategory } from "./sensitivity";

import { recordAudit } from "./audit";
import { isUniqueViolation } from "./db-errors";
import { isRestricted, lockedOf, orderGuards, sight } from "./sensitivity";

/**
 * The results-to-review list (decided 2026-11-17, ROADMAP.md P3): each
 * clinician's results not yet marked reviewed, so none is missed, whether
 * the patient came back for it or had gone home. A walk-in's results are
 * the outside requester's, on the printed report, and are not listed.
 */

/** The most one read lists: `offset` shows the next. */
export const REVIEW_PAGE = 100;

export type ReviewErrorCode = "not_found" | "not_reviewable" | "already_reviewed" | "action_needed";

/** What was done about a result, said when it is marked reviewed (gap 36). */
export const REVIEW_ACTIONS = ["called_back", "advised_by_phone", "no_action_needed", "other"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export class ReviewError extends Error {
  constructor(readonly code: ReviewErrorCode) {
    super({
      not_found: "No such result",
      not_reviewable: "Only a result the lab has released or verified is reviewed",
      already_reviewed: "This result has been reviewed already",
      action_needed: "Say what was done: this result is not normal, and the patient has gone home",
    }[code]);
    this.name = "ReviewError";
  }
}

export interface ToReview {
  resultId: string;
  status: "released" | "verified";
  hasCritical: boolean;
  /** Any value outside its range, or a choice marked abnormal. */
  abnormal: boolean;
  /** When the lab released or verified it, whichever came first. */
  resultedAt: Date;
  /** It replaces a result already sent, for this reason (gap 40). */
  correctionReason: string | null;
  test: { code: string; name: string };
  patient: { id: string; name: string; opNumber: string | null };
  encounterId: string;
  visitOpen: boolean;
  orderedBy: { membershipId: string; name: string };
}

const orderer = alias(memberships, "orderer");
const ordererUser = alias(user, "orderer_user");

const abnormal = sql<boolean>`EXISTS (SELECT 1 FROM ${labResultValues} v WHERE v.result_id = ${labResults.id} AND v.flag IS NOT NULL)`;
const resultedAt = sql<Date>`coalesce(${labResults.releasedAt}, ${labResults.verifiedAt})`;

/** A page of results to review, critical first, then abnormal, then the longest waiting. */
function unreviewed(tx: AppDb, mine: string | null, offset: number) {
  return tx
    .select({
      resultId: labResults.id,
      status: labResults.status,
      hasCritical: labResults.hasCritical,
      abnormal,
      resultedAt,
      correctionReason: labResults.correctionReason,
      enteredBy: labResults.enteredBy,
      verifiedBy: labResults.verifiedBy,
      code: billableItems.code,
      name: billableItems.name,
      orderId: orders.id,
      orderedBy: orders.orderedBy,
      ordererName: ordererUser.name,
      encounterId: encounters.id,
      encounterStatus: encounters.status,
      patientId: patients.id,
      givenName: patients.givenName,
      middleNames: patients.middleNames,
      familyName: patients.familyName,
      opNumber: patientNumbers.number,
    })
    .from(labResults)
    .innerJoin(specimens, eq(specimens.id, labResults.specimenId))
    .innerJoin(orders, eq(orders.id, specimens.orderId))
    .innerJoin(orderItems, eq(orderItems.id, labResults.orderItemId))
    .innerJoin(labTests, eq(labTests.id, orderItems.labTestId))
    .innerJoin(billableItems, eq(billableItems.id, labTests.billableItemId))
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .innerJoin(orderer, eq(orderer.id, orders.orderedBy))
    .innerJoin(ordererUser, eq(ordererUser.id, orderer.userId))
    .where(and(
      inArray(labResults.status, ["released", "verified"]),
      isNotNull(orders.orderedBy),
      mine ? eq(orders.orderedBy, mine) : undefined,
      notExists(tx.select({ id: labResultReviews.id }).from(labResultReviews).where(eq(labResultReviews.labResultId, labResults.id))),
    ))
    .orderBy(desc(labResults.hasCritical), desc(abnormal), asc(resultedAt), asc(labResults.id))
    .limit(REVIEW_PAGE)
    .offset(offset);
}

/**
 * The results to review: the reader's own orders (`mine`), or every
 * clinician's (`all`), so none waits on someone off duty. A result the
 * reader may not see (a sensitive test, rule 27) is left off and counted.
 * Audited with the patients it names (rule 9).
 */
export async function resultsToReview(
  tx: AppDb,
  facilityId: string,
  input: { scope: "mine" | "all"; offset?: number },
  actor: PatientActor,
): Promise<{ results: ToReview[]; restricted: number }> {
  const rows = await unreviewed(tx, input.scope === "mine" ? actor.membershipId : null, input.offset ?? 0);
  const [member] = await tx.select({ categories: memberships.sensitiveCategories }).from(memberships).where(eq(memberships.id, actor.membershipId)).limit(1);
  // Across many patients, so no one patient's break-glass grant opens anything here.
  const reader = { membershipId: actor.membershipId, categories: new Set<SensitiveCategory>(member?.categories ?? []), grantId: null, grantEnds: null };
  const guards = await orderGuards(tx, [...new Set(rows.map(r => r.orderId))]);
  const locked = await lockedOf(tx, [...new Set([...guards.values()].map(g => g.patientId))]);
  const seen = rows.filter((r) => {
    const order = guards.get(r.orderId)!;
    return sight({ ...reader, locked: locked.has(order.patientId) }, { categories: order.categories, recordedBy: [...order.recordedBy, r.enteredBy, r.verifiedBy] }) === "open";
  });

  const results = seen.map((r): ToReview => ({
    resultId: r.resultId,
    status: r.status as ToReview["status"],
    hasCritical: r.hasCritical,
    abnormal: r.abnormal,
    resultedAt: new Date(r.resultedAt),
    correctionReason: r.correctionReason,
    test: { code: r.code, name: r.name },
    patient: { id: r.patientId, name: [r.givenName, r.middleNames, r.familyName].filter(Boolean).join(" "), opNumber: r.opNumber },
    encounterId: r.encounterId,
    visitOpen: r.encounterStatus === "open",
    orderedBy: { membershipId: r.orderedBy!, name: r.ordererName },
  }));
  const restricted = rows.length - seen.length;
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_result.review_list_viewed",
    entityType: "membership",
    entityId: actor.membershipId,
    summary: `Viewed results to review (${results.length})`,
    detail: { scope: input.scope, patients: [...new Set(results.map(r => r.patient.id))], ...(restricted > 0 ? { restricted } : {}) },
  });
  return { results, restricted };
}

/**
 * Marks a released or verified result reviewed, once: it leaves every
 * results-to-review list. A sensitive one is reviewed only by someone who
 * may see it, through their break-glass grant if need be. What was done
 * about it is asked for once the patient has gone home (the visit closed)
 * and the result is not normal; a patient still here is seen about it
 * (decided in the second walkthrough, 2026-12-03 and 04, gap 36).
 */
export async function markReviewed(
  tx: AppDb,
  facilityId: string,
  resultId: string,
  input: { action?: ReviewAction; note?: string },
  actor: PatientActor,
  at = new Date(),
): Promise<{ resultId: string; reviewedBy: { membershipId: string; name: string }; reviewedAt: Date; action: ReviewAction | null; note: string | null }> {
  const [result] = await tx
    .select({ id: labResults.id, status: labResults.status, specimenId: labResults.specimenId, enteredBy: labResults.enteredBy, verifiedBy: labResults.verifiedBy, orderId: specimens.orderId })
    .from(labResults)
    .innerJoin(specimens, eq(specimens.id, labResults.specimenId))
    .where(eq(labResults.id, resultId.toLowerCase()))
    // Held, so a correction being written settles first and is read as superseded, never reviewed.
    .for("share", { of: labResults })
    .limit(1);
  if (!result)
    throw new ReviewError("not_found");
  const order = (await orderGuards(tx, [result.orderId])).get(result.orderId)!;
  const guard = { categories: order.categories, recordedBy: [...order.recordedBy, result.enteredBy, result.verifiedBy] };
  if (await isRestricted(tx, { facilityId, patientId: order.patientId, encounterId: order.encounterId }, guard, actor))
    throw new ReviewError("not_found");
  if (result.status !== "released" && result.status !== "verified")
    throw new ReviewError("not_reviewable");
  if (!input.action) {
    const [state] = await tx
      .select({ abnormal, visitOpen: sql<boolean>`${encounters.status} = 'open'` })
      .from(labResults)
      .innerJoin(encounters, eq(encounters.id, order.encounterId))
      .where(eq(labResults.id, result.id))
      .limit(1);
    if (state.abnormal && !state.visitOpen) {
      // One already reviewed is told so, not asked for an action it cannot take.
      const [reviewed] = await tx.select({ id: labResultReviews.id }).from(labResultReviews).where(eq(labResultReviews.labResultId, result.id)).limit(1);
      throw new ReviewError(reviewed ? "already_reviewed" : "action_needed");
    }
  }

  const action = input.action ?? null;
  const note = input.note ?? null;
  try {
    await tx.insert(labResultReviews).values({ facilityId, labResultId: result.id, reviewedBy: actor.membershipId, reviewedAt: at, action, note });
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new ReviewError("already_reviewed");
    throw err;
  }
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_result.reviewed",
    entityType: "specimen",
    entityId: result.specimenId,
    summary: "Reviewed a result",
    detail: { resultId: result.id, ...(action ? { action } : {}) },
  });
  const [me] = await tx.select({ name: user.name }).from(memberships).innerJoin(user, eq(user.id, memberships.userId)).where(eq(memberships.id, actor.membershipId)).limit(1);
  return { resultId: result.id, reviewedBy: { membershipId: actor.membershipId, name: me?.name ?? "" }, reviewedAt: at, action, note };
}
