import type { SQL } from "drizzle-orm";

import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";
import type { MembershipRole } from "@/db/schema";

import {
  billableItems,
  chargeAssignments,
  charges,
  encounters,
  invoiceLines,
  invoices,
  labAnalytes,
  labResults,
  labTests,
  memberships,
  orderItems,
  orders,
  patientNumbers,
  patients,
  specimens,
  specimenTests,
  user,
} from "@/db/schema";

import type { JudgedFor, ShownResult, TestToResult } from "./lab-results";
import type { OrderActor } from "./orders";
import type { PatientActor } from "./patients";
import type { RequestedBy, WorklistPatient } from "./worklist-patient";

import { recordAudit } from "./audit";
import { isUniqueViolation } from "./db-errors";
import { balancesCents } from "./invoice-balance";
import { hasResults, judgedFor, pendingResults, resultsWhere, testsToResult } from "./lab-results";
import { issueNumber } from "./number-series";
import { likePrefix } from "./patients";
import { orderer, orderingMembership, patientColumns, patientOf, requestedByOf, requesterColumns } from "./worklist-patient";

/**
 * Specimens (SCHEMA.md §8, P3 slice 5a), decided 2026-11-11: a specimen is
 * taken for ordered lab tests of one type on one order, and takes the next
 * accession number of the day. Taking it marks its tests done, so they can no
 * longer be cancelled and their charges stand. Taken by the lab, it is
 * received at once; taken by a nurse, the lab receives it. A rejected
 * specimen keeps its number, and its tests are recollected on a new one.
 *
 * The lab's worklist shows what is waiting, urgent first, then oldest, with
 * a warning on a test not yet paid for at an outpatient visit; the warning
 * never blocks the work (decided 2026-11-10).
 *
 * Collection locks the encounter, then its items (M8); receiving and
 * rejecting lock only the specimen, which no money hangs on.
 */

type SpecimenRow = typeof specimens.$inferSelect;
export type SpecimenType = SpecimenRow["specimenType"];
export type SpecimenStatus = SpecimenRow["status"];
export type RejectionReason = NonNullable<SpecimenRow["rejectionReason"]>;

/** Who takes a specimen: the lab, and nurses on the wards and at the clinics. */
export const COLLECTING_STAFF = ["lab_tech", "lab_supervisor", "nurse", "ward_nurse"] as const;
/** Who receives and rejects specimens, and works from the worklist. */
export const LAB_STAFF = ["lab_tech", "lab_supervisor"] as const;

const WORKLIST_LIMIT = 200;
/** A search is for finding one specimen, not for listing the lab's work. */
const SEARCH_LIMIT = 20;
/**
 * How long a test not yet collected stays on the worklist after its visit
 * ends: the patient may come back for the sample, fasting or once they have
 * paid (decided 2026-11-12). After that it is still collected from its order.
 */
const AFTER_VISIT_DAYS = 7;

export type SpecimenErrorCode
  = | "order_not_found"
    | "nothing_to_collect"
    | "not_collectable"
    | "not_found"
    | "test_has_no_analytes"
    | "already_received"
    | "already_rejected"
    | "has_results"
    | "not_rejected"
    | "already_recollected";

export class SpecimenError extends Error {
  constructor(readonly code: SpecimenErrorCode) {
    super({
      order_not_found: "No such order",
      nothing_to_collect: "No test of that specimen type on this order is waiting to be collected",
      not_collectable: "Each test must be a lab test on this order, of this specimen type, not yet collected or cancelled",
      not_found: "No such specimen",
      test_has_no_analytes: "A test on it has no analyte in use, so it could never be resulted; the lab supervisor sets one up first",
      already_received: "This specimen has already been received",
      already_rejected: "This specimen was rejected; recollect it instead",
      has_results: "This specimen has results; correct them rather than rejecting it",
      not_rejected: "Only a rejected specimen is recollected",
      already_recollected: "This specimen has already been recollected; recollect the new one if that was rejected too",
    }[code]);
    this.name = "SpecimenError";
  }
}

function isLab(roles: readonly MembershipRole[]): boolean {
  return roles.some(r => (LAB_STAFF as readonly string[]).includes(r));
}

async function lockEncounterOf(tx: AppDb, orderId: string): Promise<string> {
  const [order] = await tx.select({ encounterId: orders.encounterId }).from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order)
    throw new SpecimenError("order_not_found");
  await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, order.encounterId)).for("update");
  return order.encounterId;
}

/** Writes a specimen for `itemIds`, numbered now; received at once when the lab took it. */
async function writeSpecimen(
  tx: AppDb,
  facilityId: string,
  input: { orderId: string; specimenType: SpecimenType; itemIds: string[]; recollectionOf?: string },
  actor: OrderActor,
  at: Date,
): Promise<SpecimenRow> {
  const accessionNumber = await issueNumber(tx, facilityId, "lab_accession", at);
  const received = isLab(actor.roles);
  let specimen: SpecimenRow;
  try {
    [specimen] = await tx.insert(specimens).values({
      facilityId,
      orderId: input.orderId,
      accessionNumber,
      specimenType: input.specimenType,
      status: received ? "received" : "collected",
      collectedAt: at,
      collectedBy: actor.membershipId,
      receivedAt: received ? at : null,
      receivedBy: received ? actor.membershipId : null,
      recollectionOf: input.recollectionOf ?? null,
    }).returning();
  }
  catch (err) {
    if (isUniqueViolation(err) && input.recollectionOf)
      throw new SpecimenError("already_recollected");
    throw err;
  }
  // Each test's analytes as they stand now: what its result must give (lib/lab-results.ts).
  // Share-locked, so a change `updateAnalyte` is making (an answer removed, the
  // analyte retired) settles first, and one it makes later sees this specimen.
  const panels = await tx
    .select({ orderItemId: orderItems.id, analyteId: labAnalytes.id })
    .from(orderItems)
    .innerJoin(labAnalytes, and(eq(labAnalytes.labTestId, orderItems.labTestId), eq(labAnalytes.isActive, true)))
    .where(inArray(orderItems.id, input.itemIds))
    .orderBy(asc(labAnalytes.position))
    .for("share", { of: labAnalytes });
  // A test with nothing in use could never be resulted: refused, so nothing is collected in vain.
  if (input.itemIds.some(id => !panels.some(p => p.orderItemId === id)))
    throw new SpecimenError("test_has_no_analytes");
  await tx.insert(specimenTests).values(input.itemIds.map(orderItemId => ({
    facilityId,
    specimenId: specimen.id,
    orderItemId,
    analyteIds: panels.filter(p => p.orderItemId === orderItemId).map(p => p.analyteId),
  })));
  return specimen;
}

/**
 * Takes a specimen for ordered lab tests on one order, all of one specimen
 * type: those named, or else every such test still waiting. Marks them done.
 */
export async function collectSpecimen(
  tx: AppDb,
  facilityId: string,
  orderId: string,
  input: { specimenType: SpecimenType; orderItemIds?: string[] },
  actor: OrderActor,
  at = new Date(),
): Promise<SpecimenRow> {
  const encounterId = await lockEncounterOf(tx, orderId);
  const items = await tx
    .select({ id: orderItems.id, status: orderItems.status, specimenType: orderItems.specimenType })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNotNull(orderItems.labTestId)))
    .orderBy(asc(orderItems.id))
    .for("update");
  const waiting = items.filter(i => i.status === "ordered" && i.specimenType === input.specimenType).map(i => i.id);

  const itemIds = input.orderItemIds ?? waiting;
  if (itemIds.length === 0)
    throw new SpecimenError("nothing_to_collect");
  if (new Set(itemIds).size !== itemIds.length || !itemIds.every(id => waiting.includes(id)))
    throw new SpecimenError("not_collectable");

  const specimen = await writeSpecimen(tx, facilityId, { orderId, specimenType: input.specimenType, itemIds }, actor, at);
  await tx.update(orderItems)
    .set({ status: "done", doneAt: at, doneBy: actor.membershipId })
    .where(inArray(orderItems.id, itemIds));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "specimen.collected",
    entityType: "encounter",
    entityId: encounterId,
    summary: `Collected specimen ${specimen.accessionNumber} (${input.specimenType}, ${itemIds.length} test(s))`,
    detail: { specimenId: specimen.id, accessionNumber: specimen.accessionNumber, orderItemIds: itemIds, received: specimen.status === "received" },
  });
  return specimen;
}

async function lockSpecimen(tx: AppDb, id: string): Promise<SpecimenRow> {
  const [specimen] = await tx.select().from(specimens).where(eq(specimens.id, id)).for("update").limit(1);
  if (!specimen)
    throw new SpecimenError("not_found");
  return specimen;
}

/** The lab receives a specimen a nurse took. */
export async function receiveSpecimen(tx: AppDb, facilityId: string, id: string, actor: PatientActor, at = new Date()): Promise<SpecimenRow> {
  const current = await lockSpecimen(tx, id);
  if (current.status === "received")
    throw new SpecimenError("already_received");
  if (current.status === "rejected")
    throw new SpecimenError("already_rejected");

  const [received] = await tx.update(specimens)
    .set({ status: "received", receivedAt: at, receivedBy: actor.membershipId })
    .where(eq(specimens.id, id))
    .returning();
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "specimen.received",
    entityType: "specimen",
    entityId: id,
    summary: `Received specimen ${received.accessionNumber}`,
  });
  return received;
}

/** Rejects a specimen that cannot be tested, for a reason from the list; it keeps its number. */
export async function rejectSpecimen(
  tx: AppDb,
  facilityId: string,
  id: string,
  input: { reason: RejectionReason; note?: string },
  actor: PatientActor,
  at = new Date(),
): Promise<SpecimenRow> {
  const current = await lockSpecimen(tx, id);
  if (current.status === "rejected")
    throw new SpecimenError("already_rejected");
  if (await hasResults(tx, id))
    throw new SpecimenError("has_results");

  const [rejected] = await tx.update(specimens)
    .set({ status: "rejected", rejectedAt: at, rejectedBy: actor.membershipId, rejectionReason: input.reason, rejectionNote: input.note ?? null })
    .where(eq(specimens.id, id))
    .returning();
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "specimen.rejected",
    entityType: "specimen",
    entityId: id,
    summary: `Rejected specimen ${rejected.accessionNumber}: ${input.reason.replaceAll("_", " ")}`,
    detail: { reason: input.reason, note: input.note ?? null },
  });
  return rejected;
}

/** Takes a rejected specimen again: a new specimen, with a new number, for the same tests. */
export async function recollectSpecimen(tx: AppDb, facilityId: string, id: string, actor: OrderActor, at = new Date()): Promise<SpecimenRow> {
  const [found] = await tx.select({ orderId: specimens.orderId }).from(specimens).where(eq(specimens.id, id)).limit(1);
  if (!found)
    throw new SpecimenError("not_found");
  const encounterId = await lockEncounterOf(tx, found.orderId);
  const rejected = await lockSpecimen(tx, id);
  if (rejected.status !== "rejected")
    throw new SpecimenError("not_rejected");

  const tests = await tx.select({ orderItemId: specimenTests.orderItemId }).from(specimenTests).where(eq(specimenTests.specimenId, id));
  const itemIds = tests.map(t => t.orderItemId);
  const specimen = await writeSpecimen(tx, facilityId, { orderId: rejected.orderId, specimenType: rejected.specimenType, itemIds, recollectionOf: id }, actor, at);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "specimen.collected",
    entityType: "encounter",
    entityId: encounterId,
    summary: `Recollected specimen ${rejected.accessionNumber} as ${specimen.accessionNumber}`,
    detail: { specimenId: specimen.id, accessionNumber: specimen.accessionNumber, orderItemIds: itemIds, recollectionOf: id, received: specimen.status === "received" },
  });
  return specimen;
}

// ---------------------------------------------------------------------------
// Paid or not, and the worklist
// ---------------------------------------------------------------------------

/**
 * The charges paid for: each on finalised bills only, every one of which
 * owes nothing, for its whole amount (decided 2026-11-11). Derived (rule 4).
 */
export async function paidCharges(tx: AppDb, chargeIds: string[]): Promise<Set<string>> {
  if (chargeIds.length === 0)
    return new Set();
  const rows = await tx
    .select({
      chargeId: charges.id,
      chargeCents: charges.amountCents,
      assignedCents: chargeAssignments.amountCents,
      invoiceId: invoices.id,
      invoiceStatus: invoices.status,
      invoiceTotalCents: invoices.totalCents,
    })
    .from(charges)
    .innerJoin(chargeAssignments, eq(chargeAssignments.chargeId, charges.id))
    .innerJoin(invoiceLines, eq(invoiceLines.id, chargeAssignments.invoiceLineId))
    .innerJoin(invoices, and(eq(invoices.id, invoiceLines.invoiceId), ne(invoices.status, "void")))
    .where(inArray(charges.id, chargeIds));

  const finalised = rows.filter(r => r.invoiceStatus === "finalised");
  const owing = await balancesCents(tx, [...new Map(finalised.map(r => [r.invoiceId, { id: r.invoiceId, totalCents: r.invoiceTotalCents }])).values()]);

  const paid = new Set<string>();
  for (const chargeId of new Set(rows.map(r => r.chargeId))) {
    const mine = rows.filter(r => r.chargeId === chargeId);
    const assigned = mine.reduce((sum, r) => sum + r.assignedCents, 0);
    if (assigned >= mine[0].chargeCents && mine.every(r => r.invoiceStatus === "finalised" && owing.get(r.invoiceId)! <= 0))
      paid.add(chargeId);
  }
  return paid;
}

export interface WorklistTest {
  orderItemId: string;
  code: string;
  name: string;
  /** Not yet paid for, at an outpatient visit: a warning, never a block. */
  unpaid: boolean;
}

/** Ordered lab tests of one specimen type on one order, waiting to be collected. */
export interface CollectionDue {
  orderId: string;
  encounterId: string;
  urgency: (typeof orders.$inferSelect)["urgency"];
  orderedAt: Date;
  /** When its visit ended, for tests still waiting after it; null while the visit is open. */
  visitEndedAt: Date | null;
  patient: WorklistPatient;
  requestedBy: RequestedBy | null;
  specimenType: SpecimenType;
  tests: WorklistTest[];
}

/** A test on a specimen: as on the worklist, with what its result may and must give, and its current result. */
export type SpecimenTest = WorklistTest & TestToResult;

export interface ShownSpecimen {
  id: string;
  accessionNumber: string;
  orderId: string;
  encounterId: string;
  urgency: (typeof orders.$inferSelect)["urgency"];
  specimenType: SpecimenType;
  status: SpecimenStatus;
  collectedAt: Date;
  collectedBy: { membershipId: string; name: string };
  receivedAt: Date | null;
  rejectedAt: Date | null;
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  recollectionOf: string | null;
  patient: WorklistPatient;
  requestedBy: RequestedBy | null;
  tests: SpecimenTest[];
}

export interface Worklist {
  toCollect: CollectionDue[];
  /** Rejected and not yet taken again: until then its tests have no sample. */
  toRecollect: ShownSpecimen[];
  /** Taken by a nurse, not yet in the lab. */
  toReceive: ShownSpecimen[];
  /** In the lab, with a test still to be resulted. */
  inLab: ShownSpecimen[];
  /** Results entered or released unverified, for another lab member to verify. */
  toVerify: ShownResult[];
}

/** Each item's test code and name, and whether it is unpaid at an outpatient visit. */
async function testsOf(tx: AppDb, itemIds: string[]): Promise<Map<string, WorklistTest>> {
  if (itemIds.length === 0)
    return new Map();
  const rows = await tx
    .select({ orderItemId: orderItems.id, code: billableItems.code, name: billableItems.name, chargeId: charges.id, chargeCents: charges.amountCents, kind: encounters.kind })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(labTests, eq(labTests.id, orderItems.labTestId))
    .innerJoin(billableItems, eq(billableItems.id, labTests.billableItemId))
    .leftJoin(charges, and(eq(charges.orderItemId, orderItems.id), isNull(charges.cancelledAt)))
    .where(inArray(orderItems.id, itemIds));
  const paid = await paidCharges(tx, rows.flatMap(r => (r.chargeId ? [r.chargeId] : [])));
  return new Map(rows.map(r => [r.orderItemId, {
    orderItemId: r.orderItemId,
    code: r.code,
    name: r.name,
    // An emergency or an admission is never held up over money (decided
    // 2026-11-10/11); nor a free test, which no bill ever carries.
    unpaid: r.kind === "opd" && !(r.chargeId && (r.chargeCents === 0 || paid.has(r.chargeId))),
  }]));
}

/**
 * Specimens as the lab sees them, most urgent first, then oldest; or, for a
 * search, those matching `first` first, then newest.
 */
export async function specimensWhere(tx: AppDb, where: SQL | undefined, today?: string, first?: SQL): Promise<ShownSpecimen[]> {
  const rows = await tx
    .select({ specimen: specimens, urgency: orders.urgency, encounterId: orders.encounterId, collectedByName: user.name, ...patientColumns, ...requesterColumns })
    .from(specimens)
    .innerJoin(orders, eq(orders.id, specimens.orderId))
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(orderingMembership, eq(orderingMembership.id, orders.orderedBy))
    .leftJoin(orderer, eq(orderer.id, orderingMembership.userId))
    .innerJoin(memberships, eq(memberships.id, specimens.collectedBy))
    .innerJoin(user, eq(user.id, memberships.userId))
    .where(where)
    .orderBy(...(first
      ? [desc(first), desc(specimens.collectedAt), desc(specimens.id)]
      : [asc(sql`CASE ${orders.urgency} WHEN 'urgent' THEN 0 ELSE 1 END`), asc(specimens.collectedAt), asc(specimens.id)]))
    .limit(first ? SEARCH_LIMIT : WORKLIST_LIMIT);
  if (rows.length === 0)
    return [];

  const links = await tx
    .select({ specimenId: specimenTests.specimenId, orderItemId: specimenTests.orderItemId, labTestId: orderItems.labTestId, panel: specimenTests.analyteIds })
    .from(specimenTests)
    .innerJoin(orderItems, eq(orderItems.id, specimenTests.orderItemId))
    .where(inArray(specimenTests.specimenId, rows.map(r => r.specimen.id)));
  const tests = await testsOf(tx, [...new Set(links.map(l => l.orderItemId))]);
  const judged = new Map<string, JudgedFor>(rows.map(r => [r.specimen.id, judgedFor(r, r.specimen.collectedAt)]));
  const toResult = await testsToResult(tx, links, judged);

  return rows.map((r) => {
    const s = r.specimen;
    return {
      id: s.id,
      accessionNumber: s.accessionNumber,
      orderId: s.orderId,
      encounterId: r.encounterId,
      urgency: r.urgency,
      specimenType: s.specimenType,
      status: s.status,
      collectedAt: s.collectedAt,
      collectedBy: { membershipId: s.collectedBy, name: r.collectedByName },
      receivedAt: s.receivedAt,
      rejectedAt: s.rejectedAt,
      rejectionReason: s.rejectionReason,
      rejectionNote: s.rejectionNote,
      recollectionOf: s.recollectionOf,
      patient: patientOf(r, today),
      requestedBy: requestedByOf(r),
      tests: links
        .filter(l => l.specimenId === s.id)
        .map(l => ({ ...tests.get(l.orderItemId)!, ...toResult.get(`${s.id}|${l.orderItemId}`)! }))
        .sort((a, b) => a.code.localeCompare(b.code)),
    };
  });
}

/** One specimen as the lab sees it. Not audited: for answering a write. */
export async function specimenShown(tx: AppDb, id: string): Promise<ShownSpecimen> {
  const [shown] = await specimensWhere(tx, eq(specimens.id, id));
  if (!shown)
    throw new SpecimenError("not_found");
  return shown;
}

/** Whose visit is open, or ended in the last `AFTER_VISIT_DAYS`: the patient may come back for the sample. */
function visitListed(): SQL | undefined {
  return or(
    eq(encounters.status, "open"),
    and(eq(encounters.status, "closed"), sql`${encounters.endedAt} > now() - make_interval(days => ${AFTER_VISIT_DAYS})`),
  );
}

/**
 * The lab's worklist: tests waiting to be collected, on open encounters and
 * for a week after a visit ends, and rejected specimens to take again (in the
 * same window), then specimens waiting to be received, then those in the lab. Audited, since it names patients and what they are
 * tested for (rule 9).
 */
export async function viewWorklist(tx: AppDb, facilityId: string, actor: PatientActor, today?: string, limit = WORKLIST_LIMIT): Promise<Worklist> {
  // The groups first (an order's tests of one specimen type), then every test
  // in them, so a group is never shown in part. Patients still here come
  // first; then each part urgent first, then oldest.
  const hereFirst = sql`CASE ${encounters.status} WHEN 'open' THEN 0 ELSE 1 END`;
  const urgentFirst = sql`CASE ${orders.urgency} WHEN 'urgent' THEN 0 ELSE 1 END`;
  const waiting = and(eq(orderItems.status, "ordered"), isNotNull(orderItems.labTestId), visitListed());
  const chosen = await tx
    .selectDistinct({ orderId: orders.id, specimenType: orderItems.specimenType, here: hereFirst, urgent: urgentFirst, orderedAt: orders.orderedAt })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .where(waiting)
    .orderBy(asc(hereFirst), asc(urgentFirst), asc(orders.orderedAt), asc(orders.id), asc(orderItems.specimenType))
    .limit(limit);
  const due = chosen.length === 0
    ? []
    : await tx
        .select({
          orderItemId: orderItems.id,
          orderId: orders.id,
          encounterId: orders.encounterId,
          urgency: orders.urgency,
          orderedAt: orders.orderedAt,
          visitEndedAt: encounters.endedAt,
          specimenType: orderItems.specimenType,
          ...patientColumns,
          ...requesterColumns,
        })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .innerJoin(encounters, eq(encounters.id, orders.encounterId))
        .innerJoin(patients, eq(patients.id, encounters.patientId))
        .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
        .leftJoin(orderingMembership, eq(orderingMembership.id, orders.orderedBy))
        .leftJoin(orderer, eq(orderer.id, orderingMembership.userId))
        .where(and(waiting, sql`(${orders.id}, ${orderItems.specimenType}) IN (${sql.join(chosen.map(g => sql`(${g.orderId}::uuid, ${g.specimenType})`), sql`, `)})`))
        // An order's specimen types in a fixed order, so its groups do not shuffle between views.
        .orderBy(asc(hereFirst), asc(urgentFirst), asc(orders.orderedAt), asc(orders.id), asc(orderItems.specimenType));
  const tests = await testsOf(tx, due.map(d => d.orderItemId));

  const groups = new Map<string, CollectionDue>();
  for (const d of due) {
    const key = `${d.orderId}|${d.specimenType}`;
    const group = groups.get(key) ?? {
      orderId: d.orderId,
      encounterId: d.encounterId,
      urgency: d.urgency,
      orderedAt: d.orderedAt,
      visitEndedAt: d.visitEndedAt,
      patient: patientOf(d, today),
      requestedBy: requestedByOf(d),
      // A lab item always has one (`order_items_specimen_type_of_a_test`).
      specimenType: d.specimenType!,
      tests: [],
    };
    group.tests.push(tests.get(d.orderItemId)!);
    groups.set(key, group);
  }
  const toCollect = [...groups.values()];
  for (const group of toCollect)
    group.tests.sort((a, b) => a.code.localeCompare(b.code));

  const toRecollect = await specimensWhere(tx, and(
    eq(specimens.status, "rejected"),
    sql`NOT EXISTS (SELECT 1 FROM ${specimens} again WHERE again.recollection_of = ${specimens.id})`,
    visitListed(),
  ), today);
  const toReceive = await specimensWhere(tx, eq(specimens.status, "collected"), today);
  const inLab = await specimensWhere(tx, and(eq(specimens.status, "received"), sql`EXISTS (
    SELECT 1 FROM ${specimenTests} st WHERE st.specimen_id = ${specimens.id}
      AND NOT EXISTS (SELECT 1 FROM ${labResults} r
        WHERE r.specimen_id = st.specimen_id AND r.order_item_id = st.order_item_id AND r.status <> 'superseded')
  )`), today);
  const toVerify = await pendingResults(tx);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab.worklist_viewed",
    entityType: "facility",
    entityId: facilityId,
    summary: `Viewed the lab worklist (${toCollect.length} to collect, ${toRecollect.length} to recollect, ${toReceive.length} to receive, ${inLab.length} in the lab, ${toVerify.length} to verify)`,
  });
  return { toCollect, toRecollect, toReceive, inLab, toVerify };
}

/**
 * Finds specimens from any day, so the lab can correct a result once its
 * work is done and the worklist no longer shows it (decided in the second
 * staff walkthrough, 2026-12-03): by the lab number, which comes first, or by
 * the patient's OP or IP number or names, matched as the patient search
 * matches them. Newest first, at most 20.
 */
export async function searchSpecimens(tx: AppDb, facilityId: string, query: string, actor: PatientActor, today?: string): Promise<ShownSpecimen[]> {
  const q = query.trim();
  const labNumber = sql`upper(${specimens.accessionNumber}) = ${q.toUpperCase()}`;
  // Four words bound the query's cost, as in the patient search.
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
  const found = await specimensWhere(tx, or(
    labNumber,
    sql`EXISTS (SELECT 1 FROM ${patientNumbers} n WHERE n.patient_id = ${patients.id} AND upper(n.number) = ${q.toUpperCase()})`,
    and(...words.map(word => or(
      sql`lower(${patients.givenName}) LIKE ${likePrefix(word)}`,
      sql`lower(${patients.middleNames}) LIKE ${likePrefix(word)}`,
      sql`lower(${patients.familyName}) LIKE ${likePrefix(word)}`,
    ))),
  ), today, labNumber);

  // As with the patient search, the query stays in the database with the rest of the record.
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab.specimens_searched",
    entityType: "facility",
    entityId: facilityId,
    summary: `Searched the lab's specimens (${found.length} found)`,
    detail: { query: q, results: found.length },
  });
  return found;
}

export interface OpenedSpecimen extends ShownSpecimen {
  /** Each test's current result in full, whatever its status: what the lab corrects. */
  results: ShownResult[];
}

/**
 * One specimen, with each of its tests' current results in full: what a
 * lab member opens to correct a result once the worklist no longer shows it
 * (gap 55, found building the lab's correction screen, 2026-12-10). The
 * values as sent stand beside the corrected ones. The lab's own work, so a
 * sensitive test's result is shown to any lab member (rule 27), as the
 * worklist shows it to verify. Audited, since it names the patient and their
 * results (rule 9).
 */
export async function viewSpecimen(tx: AppDb, facilityId: string, id: string, actor: PatientActor, today?: string): Promise<OpenedSpecimen> {
  const [specimen] = await specimensWhere(tx, eq(specimens.id, id), today);
  if (!specimen)
    throw new SpecimenError("not_found");
  const results = await resultsWhere(tx, and(eq(labResults.specimenId, id), ne(labResults.status, "superseded")));
  // Each test's result as the full results say: one corrected between the two reads is named once, as it now stands.
  const tests = specimen.tests.map((test) => {
    const result = results.find(r => r.orderItemId === test.orderItemId);
    return { ...test, result: result ? { id: result.id, status: result.status } : null };
  });
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab.specimen_viewed",
    entityType: "specimen",
    entityId: id,
    summary: `Opened specimen ${specimen.accessionNumber} with its results (${results.length})`,
  });
  return { ...specimen, tests, results };
}
