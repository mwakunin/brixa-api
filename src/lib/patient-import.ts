import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { AppDb } from "@/db";

import { numberSeries, numberSeriesCounters, patientNumbers, patients } from "@/db/schema";

import type { CsvRecord } from "./drug-catalogue-load";
import type { PatientActor } from "./patients";

import { recordAudit } from "./audit";
import { businessDate, dateOfBirthForAge, isWrittenDate } from "./dates";
import { isUniqueViolation } from "./db-errors";
import { DrugFileError, parseCsv } from "./drug-catalogue-load";
import { formatNumber, periodOf } from "./number-series";
import { paperNumberOf } from "./patients";
import { normalizePhone } from "./phone";
import { ONE_LINE } from "./validation";

/**
 * The paper register's patient list, loaded once at go-live (gap 51, decided
 * 2026-12-07 and 08) by the facility admin, so a returning patient is found
 * on the first day. Previewed first, writing nothing; loaded whole or not at
 * all.
 *
 * Each row becomes a patient marked `imported_at`: the name split by word,
 * the age on the day it was recorded made an estimated date of birth, and
 * the ID, with any phone the list lacks, `not_recorded`. An OP number written
 * as this facility's series writes them (`op 1234` for `OP1234`) is stored
 * that way, and the series continues above the highest; any other is kept as
 * written, and listed; a row with none is given the next. Real patients'
 * names never leave this module but into the database: one audit entry
 * counts the rows.
 */

export const PATIENT_HEADER = ["name", "sex", "age", "seen_on", "phone", "op_number", "residence"] as const;
export const MAX_PATIENT_ROWS = 10_000;
const INSERT_CHUNK = 1000;
const SEXES = new Map<string, "male" | "female" | "intersex">([["m", "male"], ["male", "male"], ["f", "female"], ["female", "female"], ["i", "intersex"], ["intersex", "intersex"]]);
/** The same person, probably: the same names and sex, born within this many years of each other by the ages given. */
const SAME_PERSON_YEARS = 2;

export class PatientImportError extends Error {
  constructor(readonly code: "unreadable" | "has_problems" | "changed_meanwhile" | "already_imported", message: string, readonly rows?: ImportedPatientRow[], options?: ErrorOptions) {
    super(message, options);
    this.name = "PatientImportError";
  }
}

export interface ImportedPatientRow {
  /** Its record in the file, the header being 1. */
  row: number;
  givenName: string | null;
  middleNames: string | null;
  familyName: string | null;
  sex: "male" | "female" | "intersex" | null;
  /** Estimated, from the age on the day it was recorded. */
  dateOfBirth: string | null;
  /** E.164; null when the list has none, which is then `not_recorded`. */
  phone: string | null;
  /** As it will be stored; null when one is given from the series at loading. */
  opNumber: string | null;
  /** Not of the series' shape, so kept as written (in capitals) and not counted by the series. */
  opNumberKept: boolean;
  residence: string | null;
  /** Loaded all the same: another row that is probably the same person. */
  warnings: string[];
  problems: string[];
}

interface OpSeries { id: string; prefix: string; padding: number; periodKey: string }

function parseRow(fields: string[], row: number, series: OpSeries, today: string): ImportedPatientRow {
  const [name = "", sex = "", age = "", seenOn = "", phone = "", opNumber = "", residence = ""] = fields.map(f => f.trim());
  const words = name.split(/\s+/).filter(w => w !== "");
  const middle = words.slice(1, -1).join(" ");
  const parsed: ImportedPatientRow = {
    row,
    givenName: words.length >= 2 ? words[0] : null,
    middleNames: middle === "" ? null : middle,
    familyName: words.length >= 2 ? words.at(-1)! : null,
    sex: SEXES.get(sex.toLowerCase()) ?? null,
    dateOfBirth: null,
    phone: phone === "" ? null : normalizePhone(phone),
    opNumber: null,
    opNumberKept: false,
    residence: residence === "" ? null : residence,
    warnings: [],
    problems: [],
  };
  const problem = (text: string) => parsed.problems.push(text);

  if (fields.length !== PATIENT_HEADER.length)
    problem(`has ${fields.length} fields, not ${PATIENT_HEADER.length}`);
  if (words.length < 2)
    problem("name: at least two names, given name first");
  else if (!ONE_LINE.test(name) || [parsed.givenName!, parsed.familyName!].some(n => n.length < 2 || n.length > 100) || middle.length > 100)
    problem("name: each name 2 to 100 characters, on one line");
  if (!parsed.sex)
    problem("sex: M or F (or I for intersex)");
  const years = /^\d{1,3}$/.test(age) ? Number(age) : null;
  if (years === null || years > 120)
    problem("age: whole years, 0 to 120");
  if (!isWrittenDate(seenOn) || seenOn > today) {
    problem("seen_on: the day the age was recorded, written 2024-03-31, not after today");
  }
  else if (years !== null && years <= 120) {
    const born = dateOfBirthForAge(years, seenOn);
    if (born < "1900-01-01")
      problem("age: born before 1900 by the day it was recorded");
    else
      parsed.dateOfBirth = born;
  }
  if (phone !== "" && !parsed.phone)
    problem("phone: a phone number, such as 0712 345 678, or +256 for one abroad; or empty");
  if (opNumber !== "") {
    const inSeries = paperNumberOf(opNumber, series.prefix, series.padding);
    const kept = opNumber.toUpperCase().replace(/\s+/g, " ");
    if (inSeries) {
      parsed.opNumber = inSeries;
    }
    else if (spelledWith(opNumber, series.prefix)) {
      // OP and digits the series does not read: kept as written, the desk could issue it later.
      problem(`op_number: ${kept} is not a number the OP series gives`);
    }
    else if (kept.length > 30 || !ONE_LINE.test(kept)) {
      problem("op_number: up to 30 characters on one line");
    }
    else {
      parsed.opNumber = kept;
      parsed.opNumberKept = true;
    }
  }
  if (residence.length > 100 || (residence !== "" && !ONE_LINE.test(residence)))
    problem("residence: up to 100 characters on one line");
  return parsed;
}

/**
 * Whether `typed` is `prefix` and digits alone, however spaced or punctuated:
 * a number that series could give, at any length. One kept as written would
 * share the key of a number the desk issues later.
 */
function spelledWith(typed: string, prefix: string): boolean {
  const core = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const typedCore = core(typed);
  const prefixCore = core(prefix);
  return typedCore.startsWith(prefixCore) && /^\d+$/.test(typedCore.slice(prefixCore.length));
}

async function outpatientSeries(tx: AppDb): Promise<OpSeries> {
  const [series] = await tx.select().from(numberSeries).where(eq(numberSeries.kind, "outpatient")).limit(1);
  if (!series)
    throw new Error("No outpatient number series is registered for this facility");
  return { id: series.id, prefix: series.prefix, padding: series.padding, periodKey: periodOf(series.resetPeriod, new Date()).key };
}

function readFile(csv: string, series: OpSeries, today: string): ImportedPatientRow[] {
  let records: CsvRecord[];
  try {
    records = parseCsv(csv);
  }
  catch (err) {
    if (err instanceof DrugFileError)
      throw new PatientImportError("unreadable", `The file cannot be read: ${err.message.replace(/^Not a usable drug catalogue file: /, "")}`);
    throw err;
  }
  const [header, ...rows] = records;
  if (!header || header.fields.map(h => h.trim().toLowerCase()).join(",") !== PATIENT_HEADER.join(","))
    throw new PatientImportError("unreadable", `The header must be ${PATIENT_HEADER.join(",")}`);
  if (rows.length === 0)
    throw new PatientImportError("unreadable", "The file has no patients");
  if (rows.length > MAX_PATIENT_ROWS)
    throw new PatientImportError("unreadable", `The patient list is loaded once, in one file of at most ${MAX_PATIENT_ROWS.toLocaleString("en")} patients`);
  return rows.map(r => parseRow(r.fields, r.row, series, today));
}

/**
 * An OP number on two rows, or already a patient's here, is a problem, as is
 * one kept as written that the IP series would issue: a patient's numbers
 * share one key, so the admission given it would be refused. The same person
 * twice is only a warning: the paper register has some, and the desk marks
 * them once seen (gap 42).
 */
async function checkAcross(tx: AppDb, rows: ImportedPatientRow[]): Promise<void> {
  const [inpatient] = await tx.select({ prefix: numberSeries.prefix }).from(numberSeries).where(eq(numberSeries.kind, "inpatient")).limit(1);
  for (const r of rows) {
    if (inpatient && r.opNumberKept && spelledWith(r.opNumber!, inpatient.prefix))
      r.problems.push(`op_number: ${r.opNumber} is written as this facility's inpatient numbers are`);
  }
  const firstWith = new Map<string, number>();
  for (const r of rows) {
    if (!r.opNumber)
      continue;
    const first = firstWith.get(r.opNumber);
    if (first === undefined)
      firstWith.set(r.opNumber, r.row);
    else
      r.problems.push(`op_number: ${r.opNumber} is also on row ${first}`);
  }
  const numbers = [...firstWith.keys()];
  const taken = new Set<string>();
  for (let i = 0; i < numbers.length; i += INSERT_CHUNK) {
    // In capitals, as search matches a number: the desk writes the series' prefix as it was set, which may be lowercase.
    const found = await tx.select({ number: sql<string>`upper(${patientNumbers.number})` }).from(patientNumbers).where(inArray(sql`upper(${patientNumbers.number})`, numbers.slice(i, i + INSERT_CHUNK)));
    for (const f of found)
      taken.add(f.number);
  }
  for (const r of rows) {
    if (r.opNumber && taken.has(r.opNumber))
      r.problems.push(`op_number: ${r.opNumber} is already a patient's number here`);
  }

  const byName = new Map<string, ImportedPatientRow[]>();
  const byFamilyAndPhone = new Map<string, number>();
  for (const r of rows) {
    if (!r.givenName || !r.familyName)
      continue;
    const nameKey = `${r.givenName.toLowerCase()}\u0000${r.familyName.toLowerCase()}\u0000${r.sex}`;
    const earlier = (byName.get(nameKey) ?? []).find(e => e.dateOfBirth && r.dateOfBirth && Math.abs(Number(e.dateOfBirth.slice(0, 4)) - Number(r.dateOfBirth.slice(0, 4))) <= SAME_PERSON_YEARS);
    byName.set(nameKey, [...(byName.get(nameKey) ?? []), r]);
    const phoneKey = r.phone && `${r.familyName.toLowerCase()}\u0000${r.phone}`;
    const samePhone = phoneKey ? byFamilyAndPhone.get(phoneKey) : undefined;
    if (phoneKey && samePhone === undefined)
      byFamilyAndPhone.set(phoneKey, r.row);
    const other = earlier?.row ?? samePhone;
    if (other !== undefined && other !== r.row)
      r.warnings.push(`may be the same person as row ${other}`);
  }
}

async function planRows(tx: AppDb, csv: string, today: string): Promise<{ rows: ImportedPatientRow[]; series: OpSeries }> {
  const series = await outpatientSeries(tx);
  const rows = readFile(csv, series, today);
  await checkAcross(tx, rows);
  return { rows, series };
}

/** The highest number of the series' shape among the rows, as a count. */
function highestInSeries(rows: ImportedPatientRow[], series: OpSeries): number {
  return rows.reduce((highest, r) => r.opNumber && !r.opNumberKept ? Math.max(highest, Number(r.opNumber.slice(series.prefix.length))) : highest, 0);
}

async function counterValue(tx: AppDb, series: OpSeries, lock: boolean): Promise<number> {
  const query = tx.select({ nextValue: numberSeriesCounters.nextValue }).from(numberSeriesCounters).where(and(eq(numberSeriesCounters.seriesId, series.id), eq(numberSeriesCounters.periodKey, series.periodKey))).limit(1);
  const [counter] = lock ? await query.for("update") : await query;
  return counter?.nextValue ?? 1;
}

/**
 * Refuses a second list once one is loaded: its rows without an OP number
 * would be numbered again, as new patients. A refused load kept nothing, so
 * it does not count.
 */
async function notYetImported(tx: AppDb): Promise<void> {
  const [loaded] = await tx.select({ id: patients.id }).from(patients).where(isNotNull(patients.importedAt)).limit(1);
  if (loaded)
    throw new PatientImportError("already_imported", "The patient list is loaded once, and it has been: register anyone it missed at the front desk");
}

export interface PatientImportPreview {
  rows: ImportedPatientRow[];
  /** The OP number the desk gives next once the list is loaded, rows without one taken first. */
  nextOpNumber: string;
}

/** What loading the list would do, row by row, with every problem found. Writes nothing; reads no patient's record, so not audited. */
export async function previewPatientImport(tx: AppDb, csv: string, today = businessDate()): Promise<PatientImportPreview> {
  await notYetImported(tx);
  const { rows, series } = await planRows(tx, csv, today);
  const next = Math.max(await counterValue(tx, series, false), highestInSeries(rows, series) + 1) + rows.filter(r => !r.opNumber).length;
  return { rows, nextOpNumber: formatNumber(series.prefix, null, next, series.padding) };
}

export interface PatientImportResult {
  imported: number;
  /** Numbers not of the series' shape, kept as written. */
  numbersKept: number;
  /** Rows with no number, given the series' next. */
  numbersIssued: number;
  nextOpNumber: string;
}

/**
 * Loads the list: refused whole, with every row that has a problem, if any
 * has one. The OP series is held from the first check to the commit, so no
 * number is given at the desk meanwhile that the list also holds.
 */
export async function importPatients(tx: AppDb, facilityId: string, csv: string, actor: PatientActor, today = businessDate()): Promise<PatientImportResult> {
  // One load at a time, and the series held: a registration waits for the load, then continues above it.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patient_import:${facilityId}`}, 0))`);
  // Under the lock, so a second load waits for the first and then sees it.
  await notYetImported(tx);
  const series = await outpatientSeries(tx);
  await tx.insert(numberSeriesCounters).values({ facilityId, seriesId: series.id, periodKey: series.periodKey }).onConflictDoNothing({ target: [numberSeriesCounters.seriesId, numberSeriesCounters.periodKey] });
  await counterValue(tx, series, true);
  const { rows } = await planRows(tx, csv, today);
  const refused = rows.filter(r => r.problems.length > 0);
  if (refused.length > 0)
    throw new PatientImportError("has_problems", `${refused.length} row${refused.length === 1 ? " has" : "s have"} problems; nothing was loaded`, refused);

  // The counter goes above the highest number kept, and past the numbers issued here, in one update.
  const issuing = rows.filter(r => !r.opNumber).length;
  const [reserved] = await tx.update(numberSeriesCounters)
    .set({ nextValue: sql`greatest(${numberSeriesCounters.nextValue}, ${highestInSeries(rows, series) + 1}) + ${issuing}` })
    .where(and(eq(numberSeriesCounters.seriesId, series.id), eq(numberSeriesCounters.periodKey, series.periodKey)))
    .returning({ first: sql<number>`${numberSeriesCounters.nextValue} - ${issuing}` });
  let next = Number(reserved.first);

  const loaded = rows.map(r => ({ id: randomUUID(), row: r }));
  try {
    for (let i = 0; i < loaded.length; i += INSERT_CHUNK) {
      await tx.insert(patients).values(loaded.slice(i, i + INSERT_CHUNK).map(({ id, row: r }) => ({
        id,
        facilityId,
        givenName: r.givenName!,
        middleNames: r.middleNames,
        familyName: r.familyName!,
        dateOfBirth: r.dateOfBirth!,
        dobIsEstimated: true,
        sex: r.sex,
        phone: r.phone,
        noPhoneReason: r.phone ? null : "not_recorded" as const,
        noIdReason: "not_recorded" as const,
        residence: r.residence,
        registeredBy: actor.membershipId,
        importedAt: sql`now()`,
      })));
    }
    const numbers: { id: string; number: string }[] = [];
    for (const { id, row: r } of loaded)
      numbers.push({ id, number: r.opNumber ?? formatNumber(series.prefix, null, next++, series.padding) });
    for (let i = 0; i < numbers.length; i += INSERT_CHUNK)
      await tx.insert(patientNumbers).values(numbers.slice(i, i + INSERT_CHUNK).map(n => ({ facilityId, patientId: n.id, kind: "outpatient" as const, number: n.number })));
  }
  catch (err) {
    // A number given on paper during a blackout, after the check, that the list also holds.
    if (isUniqueViolation(err))
      throw new PatientImportError("changed_meanwhile", "A number in this list was given to a patient meanwhile; preview it again", undefined, { cause: err });
    throw err;
  }

  const result = {
    imported: rows.length,
    numbersKept: rows.filter(r => r.opNumberKept).length,
    numbersIssued: rows.filter(r => !r.opNumber).length,
    nextOpNumber: formatNumber(series.prefix, null, await counterValue(tx, series, false), series.padding),
  };
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patients.imported",
    entityType: "patient",
    summary: `Imported ${result.imported} patients from the paper register`,
    detail: { ...result, likelyDuplicates: rows.filter(r => r.warnings.length > 0).length },
  });
  return result;
}
