import type { SQL } from "drizzle-orm";

import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AppDb } from "@/db";

import {
  billableItems,
  documents,
  encounters,
  labAnalytes,
  labReferenceRanges,
  labReports,
  labResults,
  labResultValues,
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

import type { PrintedContent } from "./document-content";
import type { PatientActor } from "./patients";
import type { Reader } from "./sensitivity";
import type { RequestedBy, WorklistPatient } from "./worklist-patient";

import { recordAudit } from "./audit";
import { businessDate, printedAge, printedDateTime } from "./dates";
import { FIELD_LENGTH, NOTE_LENGTH, packNotes } from "./document-content";
import { issueDocument, voidDocument } from "./documents";
import { returnWithResults } from "./results-return";
import { alertRecorders, filterFor, orderGuards, readDetail, readerOf, sight } from "./sensitivity";
import { orderer, orderingMembership, patientColumns, patientOf, requestedByOf, requesterColumns } from "./worklist-patient";

/**
 * Lab results and the lab report (SCHEMA.md §8, P3 slice 5b).
 *
 * A result is one test's values on one received specimen, each flagged
 * against the reference range and critical limits for the patient's sex and
 * age at collection, and frozen with them (rule 7). Entered results stay in
 * the lab; another lab member verifies one (decided 2026-11-10), or, with one
 * member on night duty, it is released unverified with a reason for the next
 * to verify (decided 2026-11-11). A critical value is not released or
 * verified until who was told, how and when is recorded. A correction is a
 * new version, which supersedes the one before at once.
 *
 * An order's report is issued once every lab test on it is resulted or
 * cancelled, and issued again, the old one voided, whenever what it would
 * say changes. Report work takes an advisory lock on the order, so two
 * changes to one order's results queue; it never touches money (M8 is
 * unaffected).
 */

type ResultRow = typeof labResults.$inferSelect;
type ValueRow = typeof labResultValues.$inferSelect;
export type ResultStatus = ResultRow["status"];
export type Flag = NonNullable<ValueRow["flag"]>;
export type ToldHow = NonNullable<ResultRow["toldHow"]>;

export type LabResultErrorCode
  = | "specimen_not_found"
    | "not_received"
    | "not_on_specimen"
    | "analyte_not_on_test"
    | "value_missing"
    | "value_invalid"
    | "reason_needed"
    | "not_found"
    | "not_pending"
    | "same_person"
    | "told_needed"
    | "told_in_future";

export class LabResultError extends Error {
  constructor(readonly code: LabResultErrorCode, detail?: string) {
    super({
      specimen_not_found: "No such specimen",
      not_received: "Results are entered on a specimen the lab has received, and not rejected",
      not_on_specimen: "That test is not on this specimen",
      analyte_not_on_test: "Each value must be for an analyte of this test, in use, once",
      value_missing: `Every number and choice of the test needs a value${detail ? `: ${detail} has none` : ""}`,
      value_invalid: `A number needs a number, a choice one of its answers, and text some text${detail ? `: check ${detail}` : ""}`,
      reason_needed: "This test already has a result; say why it is corrected",
      not_found: "No such result",
      not_pending: "Only a result not yet verified, and not corrected, is released or verified",
      same_person: "Another lab member verifies a result; it cannot be the one who entered it",
      told_needed: "A critical value: record who was told, how and when first",
      told_in_future: "Someone is told before this is recorded, not after: the time cannot be later than now",
    }[code]);
    this.name = "LabResultError";
  }
}

export interface Told {
  name: string;
  how: ToldHow;
  /** Now unless given. */
  at?: Date;
}

/**
 * How far ahead of now the time of a call may be: the desk works out this
 * API's time from its answers, so it is out by little more than one took to
 * arrive. Further ahead it is a mistake, not a clock.
 */
const TOLD_AHEAD_MS = 5 * 60_000;

/** Whole days from `from` to `to`, both Kenyan dates. */
function daysBetween(from: string, to: string): number {
  const utc = (d: string) => {
    const [y, m, day] = d.split("-").map(Number);
    return Date.UTC(y, m - 1, day);
  };
  return Math.round((utc(to) - utc(from)) / 86_400_000);
}

interface Judged {
  rangeLow: number | null;
  rangeHigh: number | null;
  flag: Flag | null;
}

function judge(value: number, range: { low: number | null; high: number | null } | undefined, critical: { low: number | null; high: number | null }): Judged {
  const flag: Flag | null
    = critical.low !== null && value < critical.low
      ? "critical_low"
      : critical.high !== null && value > critical.high
        ? "critical_high"
        : range?.low != null && value < range.low
          ? "low"
          : range?.high != null && value > range.high
            ? "high"
            : null;
  return { rangeLow: range?.low ?? null, rangeHigh: range?.high ?? null, flag };
}

type AnalyteRow = typeof labAnalytes.$inferSelect;
type SpecimenRow = typeof specimens.$inferSelect;
type RangeRow = typeof labReferenceRanges.$inferSelect;

/**
 * The values given, checked against the test as it stood when the specimen
 * was taken (its panel, recorded then): every number and choice in it is
 * needed, retired since or not; an analyte added since may be given, but
 * need not be. Unchanged by this: which analytes, and how each is judged.
 */
async function panelAnalytes(tx: AppDb, onIt: { labTestId: string | null; panel: string[] }, values: Map<string, number | string>): Promise<AnalyteRow[]> {
  const analytes = onPanel(await tx.select().from(labAnalytes).where(eq(labAnalytes.labTestId, onIt.labTestId!)), onIt.panel);
  if ([...values.keys()].some(id => !analytes.some(a => a.id === id)))
    throw new LabResultError("analyte_not_on_test");
  const missing = analytes.find(a => a.required && !values.has(a.id));
  if (missing)
    throw new LabResultError("value_missing", missing.code);
  return analytes.filter(a => values.has(a.id));
}

/**
 * The analytes a result on a specimen may give, in report order: those of
 * its test in use when it was taken (its panel), retired since or not, and
 * any in use added since. It must give each number and choice on its panel.
 */
export function onPanel<A extends Pick<AnalyteRow, "id" | "isActive" | "resultType" | "position">>(analytes: A[], panel: string[]): (A & { required: boolean })[] {
  return analytes
    .filter(a => panel.includes(a.id) || a.isActive)
    .sort((a, b) => a.position - b.position)
    .map(a => ({ ...a, required: a.resultType !== "text" && panel.includes(a.id) }));
}

type Sex = (typeof patients.$inferSelect)["sex"];

/** Whom a value is judged for: the patient's sex, and their age in days on the day the specimen was taken. */
export interface JudgedFor {
  sex: Sex;
  ageDays: number;
}

export function judgedFor(patient: { sex: Sex; dateOfBirth: string }, collectedAt: Date): JudgedFor {
  return { sex: patient.sex, ageDays: daysBetween(patient.dateOfBirth, businessDate(collectedAt)) };
}

/**
 * Whether a reference range is the patient's: for their sex or any, and
 * their age. An intersex patient, or one whose sex is not recorded, is
 * judged against `any` ranges only. A number's ranges never overlap
 * (`lab-catalogue.ts`), so at most one applies.
 */
export function rangeApplies(range: Pick<RangeRow, "sex" | "ageFromDays" | "ageToDays">, who: JudgedFor): boolean {
  const sexes: string[] = who.sex === "male" || who.sex === "female" ? ["any", who.sex] : ["any"];
  return sexes.includes(range.sex) && range.ageFromDays <= who.ageDays && (range.ageToDays === null || range.ageToDays > who.ageDays);
}

/** The current reference ranges of these analytes. */
async function currentRanges(tx: AppDb, analyteIds: string[]): Promise<RangeRow[]> {
  if (analyteIds.length === 0)
    return [];
  return tx.select().from(labReferenceRanges).where(and(inArray(labReferenceRanges.analyteId, analyteIds), isNull(labReferenceRanges.retiredAt)));
}

/** The current reference ranges that apply to this patient at collection, for these analytes. */
async function applicableRanges(tx: AppDb, specimen: SpecimenRow, analyteIds: string[]): Promise<RangeRow[]> {
  const [patient] = await tx
    .select({ sex: patients.sex, dateOfBirth: patients.dateOfBirth })
    .from(orders)
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .where(eq(orders.id, specimen.orderId))
    .limit(1);
  const who = judgedFor(patient, specimen.collectedAt);
  return (await currentRanges(tx, analyteIds)).filter(r => rangeApplies(r, who));
}

/** An analyte a test's result may give, as the lab is shown it to enter the result. */
export interface ShownAnalyte {
  id: string;
  code: string;
  name: string;
  resultType: AnalyteRow["resultType"];
  unit: string | null;
  choices: string[] | null;
  /** A number or a choice on the specimen's panel: the result must give it. */
  required: boolean;
  /** The reference range its value will be judged against, for this patient at collection; none for a choice or text, or when none applies. */
  range: { low: number | null; high: number | null } | null;
}

/** A test on a specimen: what its result may and must give, and its current result, if it has one. */
export interface TestToResult {
  analytes: ShownAnalyte[];
  result: { id: string; status: ResultStatus } | null;
}

/**
 * For each test on a specimen, keyed `specimenId|orderItemId`: the analytes
 * its result may give, each with the range it will be judged against
 * (`judged` gives each specimen's patient), and its current result.
 */
export async function testsToResult(
  tx: AppDb,
  links: { specimenId: string; orderItemId: string; labTestId: string | null; panel: string[] }[],
  judged: Map<string, JudgedFor>,
): Promise<Map<string, TestToResult>> {
  if (links.length === 0)
    return new Map();
  const analytes = await tx.select().from(labAnalytes).where(inArray(labAnalytes.labTestId, [...new Set(links.map(l => l.labTestId!))]));
  const ranges = await currentRanges(tx, analytes.filter(a => a.resultType === "numeric").map(a => a.id));
  const current = await tx
    .select({ id: labResults.id, status: labResults.status, specimenId: labResults.specimenId, orderItemId: labResults.orderItemId })
    .from(labResults)
    .where(and(inArray(labResults.specimenId, [...new Set(links.map(l => l.specimenId))]), ne(labResults.status, "superseded")));

  return new Map(links.map((l) => {
    const who = judged.get(l.specimenId)!;
    const shown = onPanel(analytes.filter(a => a.labTestId === l.labTestId), l.panel).map((a): ShownAnalyte => {
      const range = a.resultType === "numeric" ? ranges.find(r => r.analyteId === a.id && rangeApplies(r, who)) : undefined;
      return { id: a.id, code: a.code, name: a.name, resultType: a.resultType, unit: a.unit, choices: a.choices, required: a.required, range: range ? { low: range.low, high: range.high } : null };
    });
    const result = current.find(r => r.specimenId === l.specimenId && r.orderItemId === l.orderItemId);
    return [`${l.specimenId}|${l.orderItemId}`, { analytes: shown, result: result ? { id: result.id, status: result.status } : null }];
  }));
}

/** Each value given, checked for its kind and judged against its range and critical limits, as it will be stored. */
async function judgedValues(
  tx: AppDb,
  facilityId: string,
  specimen: SpecimenRow,
  onIt: { labTestId: string | null; panel: string[] },
  given: { analyteId: string; value: number | string }[],
) {
  const values = new Map(given.map(v => [v.analyteId, v.value]));
  if (values.size !== given.length)
    throw new LabResultError("analyte_not_on_test");
  const analytes = await panelAnalytes(tx, onIt, values);
  const ranges = await applicableRanges(tx, specimen, analytes.map(a => a.id));

  return analytes.map((a) => {
    const value = values.get(a.id)!;
    const base = { facilityId, analyteId: a.id, analyteCode: a.code, analyteName: a.name, resultType: a.resultType };
    if (a.resultType === "numeric") {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new LabResultError("value_invalid", a.code);
      const judged = judge(value, ranges.find(r => r.analyteId === a.id), { low: a.criticalLow, high: a.criticalHigh });
      return { ...base, unit: a.unit, valueNumeric: value, criticalLow: a.criticalLow, criticalHigh: a.criticalHigh, ...judged };
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || (a.resultType === "choice" && !a.choices!.includes(text)))
      throw new LabResultError("value_invalid", a.code);
    return { ...base, valueText: text, flag: a.resultType === "choice" && a.abnormalChoices!.includes(text) ? "abnormal" as const : null };
  });
}

/**
 * Enters a test's result on a received specimen, or a corrected version of
 * the one it has, which then supersedes it. Every number and choice of the
 * test needs a value; text is optional.
 */
export async function enterResult(
  tx: AppDb,
  facilityId: string,
  specimenId: string,
  input: { orderItemId: string; values: { analyteId: string; value: number | string }[]; correctionReason?: string },
  actor: PatientActor,
  at = new Date(),
): Promise<ResultRow> {
  // The visit first: a correction makes a test wait again, so a return for another result waits for it to settle.
  await lockVisitOfSpecimen(tx, specimenId);
  const [specimen] = await tx.select().from(specimens).where(eq(specimens.id, specimenId)).for("update").limit(1);
  if (!specimen)
    throw new LabResultError("specimen_not_found");
  if (specimen.status !== "received")
    throw new LabResultError("not_received");
  const [onIt] = await tx
    .select({ labTestId: orderItems.labTestId, panel: specimenTests.analyteIds })
    .from(specimenTests)
    .innerJoin(orderItems, eq(orderItems.id, specimenTests.orderItemId))
    .where(and(eq(specimenTests.specimenId, specimenId), eq(specimenTests.orderItemId, input.orderItemId)))
    .limit(1);
  if (!onIt)
    throw new LabResultError("not_on_specimen");

  const values = await judgedValues(tx, facilityId, specimen, onIt, input.values);

  const [previous] = await tx
    .select()
    .from(labResults)
    .where(and(eq(labResults.specimenId, specimenId), eq(labResults.orderItemId, input.orderItemId)))
    .orderBy(desc(labResults.version))
    .for("update")
    .limit(1);
  const current = previous && previous.status !== "superseded" ? previous : null;
  if (current && !input.correctionReason)
    throw new LabResultError("reason_needed");
  if (current)
    await tx.update(labResults).set({ status: "superseded", supersededAt: at }).where(eq(labResults.id, current.id));

  const version = (previous?.version ?? 0) + 1;
  const [result] = await tx.insert(labResults).values({
    facilityId,
    specimenId,
    orderItemId: input.orderItemId,
    version,
    correctionReason: version > 1 ? input.correctionReason ?? "Entered again" : null,
    status: "entered",
    enteredAt: at,
    enteredBy: actor.membershipId,
    hasCritical: values.some(v => v.flag === "critical_low" || v.flag === "critical_high"),
  }).returning();
  await tx.insert(labResultValues).values(values.map(v => ({ ...v, resultId: result.id })));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_result.entered",
    entityType: "specimen",
    entityId: specimenId,
    summary: `Entered ${version > 1 ? `version ${version} of ` : ""}a result on specimen ${specimen.accessionNumber}`,
    detail: { resultId: result.id, orderItemId: input.orderItemId, version, hasCritical: result.hasCritical, correctionReason: result.correctionReason },
  });
  // A correction takes the result it supersedes off the order's report.
  if (current && current.status !== "entered")
    await refreshReport(tx, facilityId, specimen.orderId, actor, at);
  return result;
}

/** Locks a specimen's visit, before the specimen and its results (SCHEMA.md M8). */
async function lockVisitOfSpecimen(tx: AppDb, specimenId: string): Promise<void> {
  const [found] = await tx
    .select({ encounterId: orders.encounterId })
    .from(specimens)
    .innerJoin(orders, eq(orders.id, specimens.orderId))
    .where(eq(specimens.id, specimenId))
    .limit(1);
  if (found)
    await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, found.encounterId)).for("update");
}

/**
 * Locks the visit a result is on, before the result (the one lock order,
 * SCHEMA.md M8): releasing or verifying it may send the patient back to the
 * clinic. Answers the visit, or null for a result that is not there.
 */
async function lockVisitOf(tx: AppDb, resultId: string): Promise<string | null> {
  const [found] = await tx
    .select({ encounterId: orders.encounterId })
    .from(labResults)
    .innerJoin(specimens, eq(specimens.id, labResults.specimenId))
    .innerJoin(orders, eq(orders.id, specimens.orderId))
    .where(eq(labResults.id, resultId))
    .limit(1);
  if (!found)
    return null;
  await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, found.encounterId)).for("update");
  return found.encounterId;
}

async function lockPending(tx: AppDb, id: string): Promise<ResultRow> {
  const [result] = await tx.select().from(labResults).where(eq(labResults.id, id)).for("update").limit(1);
  if (!result)
    throw new LabResultError("not_found");
  if (result.status !== "entered" && result.status !== "released")
    throw new LabResultError("not_pending");
  return result;
}

function toldColumns(result: ResultRow, told: Told | undefined, actor: PatientActor, at: Date) {
  if (result.toldName)
    return {};
  if (!told) {
    if (result.hasCritical)
      throw new LabResultError("told_needed");
    return {};
  }
  if (told.at && told.at.getTime() > at.getTime() + TOLD_AHEAD_MS)
    throw new LabResultError("told_in_future");
  // A call is recorded no later than the release or verification it allows.
  const toldAt = told.at && told.at < at ? told.at : at;
  return { toldName: told.name, toldHow: told.how, toldAt, toldRecordedBy: actor.membershipId };
}

async function orderOf(tx: AppDb, result: ResultRow): Promise<{ orderId: string; accessionNumber: string }> {
  const [specimen] = await tx.select({ orderId: specimens.orderId, accessionNumber: specimens.accessionNumber }).from(specimens).where(eq(specimens.id, result.specimenId)).limit(1);
  return specimen;
}

/**
 * Releases a result unverified, for a stated reason (one lab member on
 * duty), for the next to verify. The last result of the visit's tests sends
 * the patient back to the clinic that asked (`results-return.ts`).
 */
export async function releaseResult(tx: AppDb, facilityId: string, id: string, input: { reason: string; told?: Told }, actor: PatientActor, at = new Date()): Promise<ResultRow> {
  const encounterId = await lockVisitOf(tx, id);
  const current = await lockPending(tx, id);
  if (current.status !== "entered")
    throw new LabResultError("not_pending");
  const [released] = await tx.update(labResults)
    .set({ status: "released", releasedAt: at, releasedBy: actor.membershipId, releaseReason: input.reason, ...toldColumns(current, input.told, actor, at) })
    .where(eq(labResults.id, id))
    .returning();
  const { orderId, accessionNumber } = await orderOf(tx, released);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_result.released",
    entityType: "specimen",
    entityId: released.specimenId,
    summary: `Released a result on specimen ${accessionNumber} unverified: ${input.reason}`,
    detail: { resultId: id, reason: input.reason, told: released.toldName !== null },
  });
  await refreshReport(tx, facilityId, orderId, actor, at);
  await returnWithResults(tx, facilityId, encounterId!, actor, at);
  return released;
}

/**
 * Verifies a result, by a lab member other than the one who entered it. The
 * last result of the visit's tests sends the patient back to the clinic that
 * asked (`results-return.ts`).
 */
export async function verifyResult(tx: AppDb, facilityId: string, id: string, input: { told?: Told }, actor: PatientActor, at = new Date()): Promise<ResultRow> {
  const encounterId = await lockVisitOf(tx, id);
  const current = await lockPending(tx, id);
  if (current.enteredBy === actor.membershipId)
    throw new LabResultError("same_person");
  const [verified] = await tx.update(labResults)
    .set({ status: "verified", verifiedAt: at, verifiedBy: actor.membershipId, ...toldColumns(current, input.told, actor, at) })
    .where(eq(labResults.id, id))
    .returning();
  const { orderId, accessionNumber } = await orderOf(tx, verified);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_result.verified",
    entityType: "specimen",
    entityId: verified.specimenId,
    summary: `Verified a result on specimen ${accessionNumber}`,
    detail: { resultId: id, told: verified.toldName !== null },
  });
  await refreshReport(tx, facilityId, orderId, actor, at);
  await returnWithResults(tx, facilityId, encounterId!, actor, at);
  return verified;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface ShownValue {
  analyteId: string;
  code: string;
  name: string;
  resultType: ValueRow["resultType"];
  /** A number, or a choice's answer or text. */
  value: number | string;
  unit: string | null;
  range: { low: number | null; high: number | null } | null;
  flag: Flag | null;
}

export interface ShownResult {
  id: string;
  orderId: string;
  encounterId: string;
  /** Whose result it is, so whoever verifies it from the worklist can tell. */
  patient: WorklistPatient;
  /** Who asked for the test: whom to tell of a critical value. */
  requestedBy: RequestedBy | null;
  orderItemId: string;
  specimenId: string;
  accessionNumber: string;
  /** The test's code and name. */
  code: string;
  name: string;
  version: number;
  correctionReason: string | null;
  status: ResultStatus;
  enteredAt: Date;
  enteredBy: { membershipId: string; name: string };
  releasedAt: Date | null;
  releaseReason: string | null;
  verifiedAt: Date | null;
  verifiedBy: { membershipId: string; name: string } | null;
  hasCritical: boolean;
  told: { name: string; how: ToldHow; at: Date } | null;
  values: ShownValue[];
}

/** A page of results: an encounter's are paged by `offset`; the lab's backlog to verify shows its first page, oldest and urgent first. */
const RESULTS_PAGE = 500;

/** Current results matching `where`, urgent first, then by entry, each with its values in report order. */
export async function resultsWhere(tx: AppDb, where: SQL | undefined, offset = 0): Promise<ShownResult[]> {
  const enterer = alias(user, "enterer");
  const verifier = alias(user, "verifier");
  const enteringMembership = alias(memberships, "entering_membership");
  const verifyingMembership = alias(memberships, "verifying_membership");
  const rows = await tx
    .select({
      result: labResults,
      orderId: specimens.orderId,
      encounterId: orders.encounterId,
      accessionNumber: specimens.accessionNumber,
      ...patientColumns,
      ...requesterColumns,
      code: billableItems.code,
      name: billableItems.name,
      enteredByName: enterer.name,
      verifiedByName: verifier.name,
    })
    .from(labResults)
    .innerJoin(specimens, eq(specimens.id, labResults.specimenId))
    .innerJoin(orders, eq(orders.id, specimens.orderId))
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(orderingMembership, eq(orderingMembership.id, orders.orderedBy))
    .leftJoin(orderer, eq(orderer.id, orderingMembership.userId))
    .innerJoin(orderItems, eq(orderItems.id, labResults.orderItemId))
    .innerJoin(labTests, eq(labTests.id, orderItems.labTestId))
    .innerJoin(billableItems, eq(billableItems.id, labTests.billableItemId))
    .innerJoin(enteringMembership, eq(enteringMembership.id, labResults.enteredBy))
    .innerJoin(enterer, eq(enterer.id, enteringMembership.userId))
    .leftJoin(verifyingMembership, eq(verifyingMembership.id, labResults.verifiedBy))
    .leftJoin(verifier, eq(verifier.id, verifyingMembership.userId))
    .where(and(ne(labResults.status, "superseded"), where))
    // Urgent first, before the limit, so a late urgent result is never cut off.
    .orderBy(asc(sql`CASE ${orders.urgency} WHEN 'urgent' THEN 0 ELSE 1 END`), asc(labResults.enteredAt), asc(billableItems.code))
    .limit(RESULTS_PAGE)
    .offset(offset);
  if (rows.length === 0)
    return [];

  const values = await tx
    .select({ value: labResultValues, position: labAnalytes.position })
    .from(labResultValues)
    .innerJoin(labAnalytes, eq(labAnalytes.id, labResultValues.analyteId))
    .where(inArray(labResultValues.resultId, rows.map(r => r.result.id)))
    .orderBy(asc(labAnalytes.position));

  return rows.map(({ result: r, ...row }) => ({
    id: r.id,
    orderId: row.orderId,
    encounterId: row.encounterId,
    patient: patientOf(row),
    requestedBy: requestedByOf(row),
    orderItemId: r.orderItemId,
    specimenId: r.specimenId,
    accessionNumber: row.accessionNumber,
    code: row.code,
    name: row.name,
    version: r.version,
    correctionReason: r.correctionReason,
    status: r.status,
    enteredAt: r.enteredAt,
    enteredBy: { membershipId: r.enteredBy, name: row.enteredByName },
    releasedAt: r.releasedAt,
    releaseReason: r.releaseReason,
    verifiedAt: r.verifiedAt,
    verifiedBy: r.verifiedBy ? { membershipId: r.verifiedBy, name: row.verifiedByName! } : null,
    hasCritical: r.hasCritical,
    told: r.toldName ? { name: r.toldName, how: r.toldHow!, at: r.toldAt! } : null,
    values: values.filter(v => v.value.resultId === r.id).map(({ value: v }) => ({
      analyteId: v.analyteId,
      code: v.analyteCode,
      name: v.analyteName,
      resultType: v.resultType,
      value: v.resultType === "numeric" ? v.valueNumeric! : v.valueText!,
      unit: v.unit,
      range: v.rangeLow === null && v.rangeHigh === null ? null : { low: v.rangeLow, high: v.rangeHigh },
      flag: v.flag,
    })),
  }));
}

/** One result as the lab sees it. */
export async function resultShown(tx: AppDb, id: string): Promise<ShownResult> {
  const [shown] = await resultsWhere(tx, eq(labResults.id, id));
  if (!shown)
    throw new LabResultError("not_found");
  return shown;
}

/** An order's current printed report, once every lab test on it is resulted or cancelled; null until then. */
export async function currentReport(tx: AppDb, orderId: string): Promise<{ documentId: string; number: string } | null> {
  const [report] = await tx
    .select({ documentId: documents.id, number: documents.number })
    .from(labReports)
    .innerJoin(documents, and(eq(documents.id, labReports.documentId), isNull(documents.voidedAt)))
    .where(eq(labReports.orderId, orderId))
    .limit(1);
  return report ?? null;
}

/**
 * An order's current report, for the lab to print as the result slip: its
 * own work, whatever the order's category (rule 27), as `documentSight` has
 * it. It names no patient, so it is not audited: opening the document is.
 * Undefined when there is no such order here.
 */
export async function orderReport(tx: AppDb, orderId: string): Promise<Awaited<ReturnType<typeof currentReport>> | undefined> {
  const [order] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).limit(1);
  return order ? currentReport(tx, orderId) : undefined;
}

/** Results waiting for verification, entered or released unverified: the lab's to verify. */
export async function pendingResults(tx: AppDb): Promise<ShownResult[]> {
  return resultsWhere(tx, inArray(labResults.status, ["entered", "released"]));
}

export interface EncounterResults {
  /** Released and verified results: what reaches the clinician. */
  results: ShownResult[];
  /** Each order's current printed report. */
  reports: { orderId: string; documentId: string; number: string }[];
  /** Results the reader may not see (rule 27), by date only. */
  restricted: { recordedAt: Date }[];
}

/** An encounter's results as clinicians see them, and its reports. Audited (rule 9). */
export async function listResults(tx: AppDb, facilityId: string, encounterId: string, actor: PatientActor, offset = 0): Promise<EncounterResults | null> {
  const [encounter] = await tx.select({ id: encounters.id, patientId: encounters.patientId }).from(encounters).where(eq(encounters.id, encounterId)).limit(1);
  if (!encounter)
    return null;
  const seen = await resultsSeen(tx, encounterId, await readerOf(tx, encounter.patientId, actor), offset);
  await alertRecorders(tx, facilityId, seen.viaGrant, seen.viaGrantRecorders, actor);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "encounter.viewed",
    entityType: "encounter",
    entityId: encounterId,
    summary: `Viewed lab results (${seen.results.length})`,
    detail: readDetail(seen),
  });
  return { results: seen.results, reports: seen.reports, restricted: seen.restricted };
}

/** An encounter's results and reports as `reader` may see them (rule 27), for a read that audits itself and alerts. */
export async function resultsSeen(
  tx: AppDb,
  encounterId: string,
  reader: Reader,
  offset = 0,
): Promise<EncounterResults & { viaGrant: string | null; viaGrantRecorders: (string | null)[] }> {
  const orderIds = (await tx.select({ id: orders.id }).from(orders).where(eq(orders.encounterId, encounterId))).map(o => o.id);
  const all = orderIds.length === 0
    ? []
    : await resultsWhere(tx, and(inArray(specimens.orderId, orderIds), inArray(labResults.status, ["released", "verified"])), offset);
  const allReports = orderIds.length === 0
    ? []
    : await tx
        .select({ orderId: labReports.orderId, documentId: documents.id, number: documents.number })
        .from(labReports)
        .innerJoin(documents, and(eq(documents.id, labReports.documentId), isNull(documents.voidedAt)))
        .where(inArray(labReports.orderId, orderIds))
        .orderBy(asc(documents.issuedAt));

  // A result is judged with its order (rule 27): one sensitive test restricts the order's results and its report.
  const guards = await orderGuards(tx, orderIds);
  const results = filterFor(reader, all, (r) => {
    const order = guards.get(r.orderId)!;
    return { categories: order.categories, recordedBy: [...order.recordedBy, r.enteredBy.membershipId, r.verifiedBy?.membershipId ?? null] };
  }, r => r.enteredAt);
  const reportSights = allReports.map(r => ({ report: r, seen: sight(reader, guards.get(r.orderId)!) }));
  const reports = reportSights.filter(r => r.seen !== "restricted").map(r => r.report);
  const viaGrant = results.viaGrant ?? (reportSights.some(r => r.seen === "via_grant") ? reader.grantId : null);
  const reportRecorders = reportSights.filter(r => r.seen === "via_grant").flatMap(r => guards.get(r.report.orderId)!.recordedBy);
  return {
    results: results.shown,
    reports,
    restricted: results.restricted,
    viaGrant,
    viaGrantRecorders: [...results.viaGrantRecorders, ...reportRecorders],
  };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const FLAGS: Record<Flag, string> = { low: "L", high: "H", critical_low: "LL (critical)", critical_high: "HH (critical)", abnormal: "Abnormal" };

/**
 * One kind of note: "Verified: HB by A; MRDT by B.", every entry whole,
 * continued on another note when one cannot hold them all.
 */
function labelled(label: string, entries: string[]): string[] {
  if (entries.length === 0)
    return [];
  const prefix = `${label} (continued): `;
  const packed = packNotes(entries, NOTE_LENGTH - prefix.length - 1);
  // Every entry is a code and a line of at most a few hundred characters.
  if (!packed)
    throw new Error(`lab report: the "${label}" notes cannot be printed whole`);
  return packed.map((note, i) => `${i === 0 ? `${label}: ` : prefix}${note}.`);
}

/** A number as entered: entry allows at most 6 decimal places, so it never prints in exponent form. */
function printedNumber(n: number): string {
  return String(n);
}

function printedRange(range: ShownValue["range"]): string {
  if (!range)
    return "";
  if (range.low !== null && range.high !== null)
    return `${printedNumber(range.low)}–${printedNumber(range.high)}`;
  return range.low !== null ? `≥ ${printedNumber(range.low)}` : `≤ ${printedNumber(range.high!)}`;
}

async function printedReport(tx: AppDb, orderId: string, results: ShownResult[], cancelled: { code: string; name: string; reason: string }[]): Promise<PrintedContent> {
  const [order] = await tx
    .select({
      order: orders,
      givenName: patients.givenName,
      middleNames: patients.middleNames,
      familyName: patients.familyName,
      sex: patients.sex,
      dateOfBirth: patients.dateOfBirth,
      opNumber: patientNumbers.number,
      ordererName: user.name,
    })
    .from(orders)
    .innerJoin(encounters, eq(encounters.id, orders.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(memberships, eq(memberships.id, orders.orderedBy))
    .leftJoin(user, eq(user.id, memberships.userId))
    .where(eq(orders.id, orderId))
    .limit(1);
  const o = order.order;
  const requestedBy = o.orderedBy
    ? order.ordererName!
    : o.requesterName
      ? `${o.requesterName}, ${o.requesterFacility}${o.requesterLicence ? ` (licence ${o.requesterLicence})` : ""}`
      : "Self-requested";
  const taken = await tx
    .select({ accessionNumber: specimens.accessionNumber, specimenType: specimens.specimenType, collectedAt: specimens.collectedAt })
    .from(specimens)
    .where(and(eq(specimens.orderId, orderId), ne(specimens.status, "rejected")))
    .orderBy(asc(specimens.accessionNumber));
  const today = businessDate();
  const sex = order.sex ? `${order.sex[0].toUpperCase()}${order.sex.slice(1)}, ` : "";

  // Every specimen whole: in its field when they fit, else in the notes.
  const specimenEntries = taken.map(t => `${t.accessionNumber} (${t.specimenType.replaceAll("_", " ")}, ${printedDateTime(t.collectedAt)})`);
  const specimenLine = specimenEntries.join("; ");
  const specimensFit = specimenLine.length <= FIELD_LENGTH;
  const notes = [
    ...(specimensFit ? [] : labelled("Specimens", specimenEntries)),
    ...labelled("Released unverified, to be verified", results.filter(r => r.status === "released").map(r => `${r.code} (${r.releaseReason})`)),
    ...labelled("Verified", results.filter(r => r.verifiedBy).map(r => `${r.code} by ${r.verifiedBy!.name}`)),
    ...labelled("Critical values reported", results.filter(r => r.told).map(r => `${r.code} to ${r.told!.name} (${r.told!.how === "phone" ? "by phone" : "in person"}, ${printedDateTime(r.told!.at)})`)),
    ...labelled("Corrected", results.filter(r => r.version > 1).map(r => `${r.code} (${r.correctionReason})`)),
  ];

  return {
    title: "Laboratory report",
    fields: [
      { label: "Patient", value: [order.givenName, order.middleNames, order.familyName].filter(Boolean).join(" ") },
      { label: "Patient number", value: order.opNumber ?? "" },
      { label: "Sex and age", value: `${sex}${printedAge(order.dateOfBirth, today)}` },
      { label: "Requested by", value: requestedBy.slice(0, 500) },
      { label: "Requested", value: printedDateTime(o.orderedAt) },
      { label: "Specimens", value: specimensFit ? specimenLine : `${taken.length}, listed in the notes` },
    ],
    table: {
      columns: [
        { label: "Test" },
        { label: "Analyte" },
        { label: "Result", align: "right" },
        { label: "Unit" },
        { label: "Reference range" },
        { label: "Flag" },
      ],
      rows: [
        ...results.flatMap(r => r.values.map((v, i) => [
          i === 0 ? `${r.name}${r.status === "released" ? " (unverified)" : ""}` : "",
          v.name,
          typeof v.value === "number" ? printedNumber(v.value) : v.value,
          v.unit ?? "",
          printedRange(v.range),
          v.flag ? FLAGS[v.flag] : "",
        ])),
        ...cancelled.map(c => [c.name, "", "Not done", "", "", `Cancelled: ${c.reason}`.slice(0, 500)]),
      ],
    },
    notes,
  };
}

/**
 * Brings an order's report up to date after its results change: the
 * current one is voided, and a new one issued if every lab test on the order
 * is now resulted (released or verified) or cancelled.
 */
export async function refreshReport(tx: AppDb, facilityId: string, orderId: string, actor: PatientActor, at = new Date()): Promise<void> {
  // Serializes report work for one order: an order row takes no lock (it is
  // written once, so the app role cannot lock it), hence a transaction-scoped
  // advisory lock, released when the transaction ends.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lab_report:${orderId}`}, 0))`);

  const live = await tx
    .select({ documentId: documents.id })
    .from(labReports)
    .innerJoin(documents, and(eq(documents.id, labReports.documentId), isNull(documents.voidedAt)))
    .where(eq(labReports.orderId, orderId));
  for (const { documentId } of live)
    await voidDocument(tx, { facilityId, documentId, reason: "A result on it changed; a new report replaces it", voidedBy: actor, at });

  const items = await tx
    .select({ id: orderItems.id, status: orderItems.status, reason: orderItems.cancellationReason, code: billableItems.code, name: billableItems.name })
    .from(orderItems)
    .innerJoin(labTests, eq(labTests.id, orderItems.labTestId))
    .innerJoin(billableItems, eq(billableItems.id, labTests.billableItemId))
    .where(eq(orderItems.orderId, orderId))
    .orderBy(asc(billableItems.code));
  if (items.length === 0)
    return;
  const results = await resultsWhere(tx, and(eq(specimens.orderId, orderId), inArray(labResults.status, ["released", "verified"])));
  const resulted = new Set(results.map(r => r.orderItemId));
  if (!items.every(i => i.status === "cancelled" || resulted.has(i.id)))
    return;

  const cancelled = items.filter(i => i.status === "cancelled").map(i => ({ code: i.code, name: i.name, reason: i.reason! }));
  if (results.length === 0)
    return;
  const byCode = [...results].sort((a, b) => a.code.localeCompare(b.code));
  const document = await issueDocument(tx, {
    facilityId,
    kind: "lab_report",
    content: await printedReport(tx, orderId, byCode, cancelled),
    issuedBy: actor,
    at,
  });
  await tx.insert(labReports).values({ facilityId, orderId, documentId: document.id });

  const [order] = await tx.select({ encounterId: orders.encounterId }).from(orders).where(eq(orders.id, orderId)).limit(1);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "lab_report.issued",
    entityType: "encounter",
    entityId: order.encounterId,
    summary: `Issued lab report ${document.number}`,
    detail: { orderId, number: document.number, results: results.map(r => r.id), replaced: live.length > 0 },
  });
}

/** Whether a specimen has a current result. */
export async function hasResults(tx: AppDb, specimenId: string): Promise<boolean> {
  const [row] = await tx.select({ id: labResults.id }).from(labResults).where(and(eq(labResults.specimenId, specimenId), ne(labResults.status, "superseded"))).limit(1);
  return Boolean(row);
}
