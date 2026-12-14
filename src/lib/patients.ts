import type { SQL } from "drizzle-orm";

import { and, asc, eq, exists, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { facilities, memberships, numberSeries, patientContacts, patientIdentifiers, patientNumbers, patients, user } from "@/db/schema";

import { recordAudit } from "./audit";
import { isUniqueViolation, pgConstraintName } from "./db-errors";
import { formatNumber, issueNumber } from "./number-series";
import { normalizePhone } from "./phone";

/**
 * The patient register (SCHEMA.md §5): registration, search, viewing and
 * corrections. Every function takes the request's tenant transaction, so RLS
 * keeps each facility's register its own, and each read or change is audited
 * in the same transaction (rule 9).
 */

type PatientRow = typeof patients.$inferSelect;
export type Sex = NonNullable<PatientRow["sex"]>;
export type IdentifierType = (typeof patientIdentifiers.$inferSelect)["type"];

/** Who is acting: the person and their membership here. */
export interface PatientActor {
  userId: string;
  membershipId: string;
}

/** The documents that satisfy "an ID" at registration. */
export const IDENTITY_DOCUMENTS = ["national_id", "passport", "birth_certificate", "alien_id", "refugee_id"] as const;
export type IdentityDocument = (typeof IDENTITY_DOCUMENTS)[number];

/** An identity document as shown: its type, and its number as stored. */
export interface IdDocument {
  type: IdentityDocument;
  value: string;
}

export type DuplicateReason = "same_id" | "same_name_and_phone" | "same_name_and_birth_date";

export interface PatientSummary {
  id: string;
  opNumber: string | null;
  givenName: string;
  middleNames: string | null;
  familyName: string;
  sex: Sex | null;
  dateOfBirth: string;
  /** The age is "about" when the date was worked out from a stated age (gap 53). */
  dobIsEstimated: boolean;
  phone: string | null;
  /**
   * The identity document added most recently, which clerks check a match
   * against (decided 2026-11-20). An SHA or registry number does not count.
   */
  idDocument: IdDocument | null;
  /** Where they live, as they say it: tells apart patients with the same name (gap 53). */
  residence: string | null;
  /** Marked as the same person as this record, which is kept (gap 42); null for a record that is not. */
  sameAs: KeptRecord | null;
}

/** The record kept of a patient registered twice. */
export interface KeptRecord {
  id: string;
  opNumber: string | null;
}

/** Someone to reach about a patient, such as a child's guardian. */
export interface ContactInput {
  name: string;
  relationship?: string | null;
  /** E.164, already normalised. */
  phone?: string | null;
  idDocument?: IdDocument | null;
}

export interface PatientContact {
  id: string;
  name: string;
  relationship: string | null;
  phone: string | null;
  idDocument: IdDocument | null;
  addedAt: Date;
}

export class PatientError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "possible_duplicate"
      | "id_required"
      | "paper_number_invalid"
      | "paper_number_taken"
      | "same_record"
      | "already_same"
      | "not_marked"
      | "already_on_file",
    readonly candidates: (PatientSummary & { reasons: DuplicateReason[] })[] = [],
    message?: string,
  ) {
    super(message ?? {
      not_found: "No such patient",
      possible_duplicate: "This looks like a patient already on file",
      id_required: "Add an identity document, or give the reason there is none",
      paper_number_invalid: "Not a number from the paper series",
      paper_number_taken: "Another patient already has this number",
      same_record: "Choose another patient's record",
      already_same: "These two records are already marked as the same person",
      not_marked: "This record is not marked as the same person as another",
      already_on_file: "This patient already has this number",
    }[code]);
    this.name = "PatientError";
  }
}

/** Uppercase, no spaces or dots: `12 345 678` and `12345678` are one number. */
export function normalizeIdentifier(value: string): string {
  return value.toUpperCase().replace(/[\s.]/g, "");
}

const summaryColumns = {
  id: patients.id,
  opNumber: patientNumbers.number,
  givenName: patients.givenName,
  middleNames: patients.middleNames,
  familyName: patients.familyName,
  sex: patients.sex,
  dateOfBirth: patients.dateOfBirth,
  dobIsEstimated: patients.dobIsEstimated,
  phone: patients.phone,
  residence: patients.residence,
  sameAs: sql<KeptRecord | null>`CASE WHEN ${patients.sameAsPatientId} IS NULL THEN NULL ELSE json_build_object(
    'id', ${patients.sameAsPatientId},
    'opNumber', (SELECT kept.number FROM ${patientNumbers} kept WHERE kept.patient_id = ${patients.sameAsPatientId} AND kept.kind = 'outpatient')
  ) END`,
  // The latest; of documents added together, as at one registration, the first in IDENTITY_DOCUMENTS' order,
  // so a national ID comes before a passport and never by a random id.
  idDocument: sql<PatientSummary["idDocument"]>`(
    SELECT json_build_object('type', ${patientIdentifiers.type}, 'value', ${patientIdentifiers.value})
    FROM ${patientIdentifiers}
    WHERE ${patientIdentifiers.patientId} = ${patients.id}
      AND ${patientIdentifiers.type} IN (${sql.join(IDENTITY_DOCUMENTS.map(type => sql`${type}`), sql`, `)})
    ORDER BY ${patientIdentifiers.addedAt} DESC,
      array_position(ARRAY[${sql.join(IDENTITY_DOCUMENTS.map(type => sql`${type}`), sql`, `)}]::text[], ${patientIdentifiers.type}),
      ${patientIdentifiers.id} DESC
    LIMIT 1
  )`,
};

/** Patients with their OP number, filtered by `where`. */
function summaries(tx: AppDb, where: SQL | undefined, limit: number) {
  return tx
    .select(summaryColumns)
    .from(patients)
    .leftJoin(patientNumbers, and(
      eq(patientNumbers.patientId, patients.id),
      eq(patientNumbers.kind, "outpatient"),
    ))
    .where(where)
    .orderBy(asc(sql`lower(${patients.familyName})`), asc(sql`lower(${patients.givenName})`), asc(patients.id))
    .limit(limit);
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

/**
 * Patients already on file who are probably this person: the same identity
 * number, the same family name and phone, or the same names and date of
 * birth. A warning, never a block: phones are shared and IDs mistyped.
 */
export async function likelyDuplicates(
  tx: AppDb,
  person: {
    givenName: string;
    familyName: string;
    dateOfBirth: string;
    phone: string | null;
    identifiers: { type: IdentifierType; value: string }[];
  },
  excludeId?: string,
): Promise<(PatientSummary & { reasons: DuplicateReason[] })[]> {
  const reasons = new Map<string, Set<DuplicateReason>>();
  const note = (ids: string[], reason: DuplicateReason) => {
    for (const id of ids) {
      if (id !== excludeId)
        reasons.set(id, (reasons.get(id) ?? new Set()).add(reason));
    }
  };

  if (person.identifiers.length > 0) {
    const rows = await tx
      .selectDistinct({ id: patientIdentifiers.patientId })
      .from(patientIdentifiers)
      .where(or(...person.identifiers.map(i => and(eq(patientIdentifiers.type, i.type), eq(patientIdentifiers.value, i.value)))));
    note(rows.map(r => r.id), "same_id");
  }

  const sameFamily = sql`lower(${patients.familyName}) = lower(${person.familyName})`;
  if (person.phone) {
    const rows = await tx.select({ id: patients.id }).from(patients).where(and(eq(patients.phone, person.phone), sameFamily));
    note(rows.map(r => r.id), "same_name_and_phone");
  }

  const sameNamesAndBirth = await tx.select({ id: patients.id }).from(patients).where(and(
    sameFamily,
    sql`lower(${patients.givenName}) = lower(${person.givenName})`,
    eq(patients.dateOfBirth, person.dateOfBirth),
  ));
  note(sameNamesAndBirth.map(r => r.id), "same_name_and_birth_date");

  if (reasons.size === 0)
    return [];

  const found = await summaries(tx, inArray(patients.id, [...reasons.keys()]), 5);
  return found.map(p => ({ ...p, reasons: [...reasons.get(p.id)!] }));
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface Registration {
  givenName: string;
  middleNames?: string | null;
  familyName: string;
  sex: Sex | null;
  dateOfBirth: string;
  dobIsEstimated: boolean;
  phone: string | null;
  noPhoneReason: PatientRow["noPhoneReason"];
  identifiers: { type: IdentifierType; value: string }[];
  noIdReason: PatientRow["noIdReason"];
  unidentified: boolean;
  residence?: string | null;
  /**
   * The number given on paper while the system was down, as the clerk typed
   * it (gap 52): it becomes the patient's OP number, and none is issued.
   */
  paperNumber?: string;
  /** A child's guardian, for example. Never part of the duplicate check. */
  contacts?: ContactInput[];
  /** The clerk has seen the likely duplicates and says this is someone else. */
  confirmNotDuplicate?: boolean;
}

/**
 * A paper number as the clerk typed it, as the series prints it: `po 12` is
 * `PO0012`. Spaces, case and the prefix's punctuation do not matter; the
 * digits are padded as the facility's OP numbers are, so one number has one
 * spelling and is accepted once. Null for anything else.
 */
export function paperNumberOf(typed: string, prefix: string, padding: number): string | null {
  const core = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const typedCore = core(typed);
  const prefixCore = core(prefix);
  if (!typedCore.startsWith(prefixCore))
    return null;
  const digits = typedCore.slice(prefixCore.length);
  if (!/^\d{1,9}$/.test(digits) || Number(digits) < 1)
    return null;
  return formatNumber(prefix.toUpperCase(), null, Number(digits), padding);
}

/** The paper number typed at registration, as stored, or the refusal of it. */
async function paperNumber(tx: AppDb, facilityId: string, typed: string): Promise<string> {
  const [series] = await tx
    .select({ prefix: facilities.paperNumberPrefix, padding: numberSeries.padding })
    .from(facilities)
    .innerJoin(numberSeries, and(eq(numberSeries.facilityId, facilities.id), eq(numberSeries.kind, "outpatient")))
    .where(eq(facilities.id, facilityId))
    .limit(1);
  const number = series ? paperNumberOf(typed, series.prefix, series.padding) : null;
  if (!number) {
    const example = series ? formatNumber(series.prefix.toUpperCase(), null, 12, series.padding) : "PO0012";
    throw new PatientError("paper_number_invalid", [], `Type the number from the paper book, such as ${example}`);
  }
  return number;
}

/**
 * Registers a patient and issues their OP number, in one transaction: a
 * failed registration spends no number (SCHEMA.md §6). A patient registered
 * on paper during a blackout keeps the number they were given there instead,
 * and the OP series does not move.
 */
export async function registerPatient(
  tx: AppDb,
  facilityId: string,
  input: Registration,
  actor: PatientActor,
): Promise<{ id: string; opNumber: string }> {
  const identifiers = input.identifiers.map(i => ({ type: i.type, value: normalizeIdentifier(i.value) }));

  const paper = input.paperNumber === undefined ? null : await paperNumber(tx, facilityId, input.paperNumber);

  if (!input.confirmNotDuplicate) {
    const candidates = await likelyDuplicates(tx, { ...input, identifiers });
    if (candidates.length > 0)
      throw new PatientError("possible_duplicate", candidates);
  }

  const [patient] = await tx.insert(patients).values({
    facilityId,
    givenName: input.givenName,
    middleNames: input.middleNames || null,
    familyName: input.familyName,
    dateOfBirth: input.dateOfBirth,
    dobIsEstimated: input.dobIsEstimated,
    sex: input.sex,
    phone: input.phone,
    noPhoneReason: input.noPhoneReason,
    noIdReason: input.noIdReason,
    unidentified: input.unidentified,
    residence: input.residence || null,
    registeredBy: actor.membershipId,
  }).returning({ id: patients.id });

  const opNumber = paper ?? await issueNumber(tx, facilityId, "outpatient");
  try {
    await tx.insert(patientNumbers).values({ facilityId, patientId: patient.id, kind: "outpatient", number: opNumber });
  }
  catch (err) {
    // Only a paper number can already be someone's: the series never repeats one.
    if (paper && isUniqueViolation(err) && pgConstraintName(err) === "patient_numbers_facility_id_number_key")
      throw new PatientError("paper_number_taken", [], `${paper} is already another patient's number`);
    throw err;
  }

  if (identifiers.length > 0) {
    await tx.insert(patientIdentifiers).values(identifiers.map(i => ({
      facilityId,
      patientId: patient.id,
      type: i.type,
      value: i.value,
      addedBy: actor.membershipId,
    })));
  }

  const contacts = input.contacts ?? [];
  for (const contact of contacts)
    await insertContact(tx, facilityId, patient.id, contact, actor);

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.registered",
    entityType: "patient",
    entityId: patient.id,
    summary: paper ? `Registered ${opNumber}, given on paper` : `Registered ${opNumber}`,
    detail: { opNumber, givenOnPaper: Boolean(paper), duplicateWarningOverridden: Boolean(input.confirmNotDuplicate), contacts: contacts.length },
  });

  return { id: patient.id, opNumber };
}

// ---------------------------------------------------------------------------
// Search and viewing
// ---------------------------------------------------------------------------

/** LIKE treats `%`, `_` and `\` as syntax; a name typed with one means it literally. */
export function likePrefix(token: string): string {
  return `${token.replace(/[\\%_]/g, c => `\\${c}`)}%`;
}

/**
 * Whether a word typed starts a word of one of the patient's names: "wanj"
 * finds Jane Wanjiru, whose middle names are two. The patient search and the
 * payment search both read names this way.
 */
export function nameWordMatches(word: string): SQL {
  const start = likePrefix(word);
  return or(...[patients.givenName, patients.middleNames, patients.familyName].flatMap(name => [
    sql`lower(${name}) LIKE ${start}`,
    sql`lower(${name}) LIKE ${`% ${start}`}`,
    sql`lower(${name}) LIKE ${`%-${start}`}`,
  ]))!;
}

/**
 * Finds patients by OP or IP number, phone, identity number, or names (each
 * word typed matches the start of a word of the patient's names), in name
 * order. At most 20: a search is for finding one person, not for listing the
 * register.
 */
export async function searchPatients(
  tx: AppDb,
  facilityId: string,
  query: string,
  actor: PatientActor,
): Promise<PatientSummary[]> {
  const q = query.trim();
  const matches: SQL[] = [
    exists(tx.select({ one: sql`1` }).from(patientNumbers).where(and(
      eq(patientNumbers.patientId, patients.id),
      sql`upper(${patientNumbers.number}) = ${q.toUpperCase()}`,
    ))),
    exists(tx.select({ one: sql`1` }).from(patientIdentifiers).where(and(
      eq(patientIdentifiers.patientId, patients.id),
      eq(patientIdentifiers.value, normalizeIdentifier(q)),
    ))),
  ];

  const phone = normalizePhone(q);
  if (phone)
    matches.push(eq(patients.phone, phone));

  // Four words bound the query's cost; more could only narrow the matches.
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
  if (words.length > 0) {
    matches.push(and(...words.map(nameWordMatches))!);
  }

  const results = await summaries(tx, or(...matches), 20);

  // Who searched for what (rule 9): the query, which is the patient detail
  // typed, stays in the database like the rest of the record.
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.searched",
    entityType: "patient",
    summary: `Searched the register (${results.length} found)`,
    detail: { query: q, results: results.length },
  });

  return results;
}

export interface PatientRecord extends Omit<PatientRow, "facilityId" | "registeredBy" | "updatedAt"> {
  sameAs: KeptRecord | null;
  numbers: { kind: "outpatient" | "inpatient"; number: string; issuedAt: Date }[];
  identifiers: { id: string; type: IdentifierType; value: string; addedAt: Date }[];
  contacts: PatientContact[];
}

/**
 * A patient's record, unaudited: for answering the act that just wrote it
 * (registration is audited as such). Opening a record is `viewPatient`.
 */
export async function patientRecord(tx: AppDb, id: string): Promise<PatientRecord | null> {
  return load(tx, id);
}

async function load(tx: AppDb, id: string): Promise<PatientRecord | null> {
  const [patient] = await tx.select().from(patients).where(eq(patients.id, id)).limit(1);
  if (!patient)
    return null;

  const numbers = await tx
    .select({ kind: patientNumbers.kind, number: patientNumbers.number, issuedAt: patientNumbers.issuedAt })
    .from(patientNumbers)
    .where(eq(patientNumbers.patientId, id))
    .orderBy(asc(patientNumbers.issuedAt));
  const identifiers = await tx
    .select({ id: patientIdentifiers.id, type: patientIdentifiers.type, value: patientIdentifiers.value, addedAt: patientIdentifiers.addedAt })
    .from(patientIdentifiers)
    .where(eq(patientIdentifiers.patientId, id))
    .orderBy(asc(patientIdentifiers.addedAt));
  const contacts = await tx
    .select()
    .from(patientContacts)
    .where(eq(patientContacts.patientId, id))
    .orderBy(asc(patientContacts.addedAt), asc(patientContacts.id));

  const { facilityId: _f, registeredBy: _r, updatedAt: _u, ...rest } = patient;
  return {
    ...rest,
    sameAs: patient.sameAsPatientId ? await keptRecord(tx, patient.sameAsPatientId) : null,
    numbers,
    identifiers,
    contacts: contacts.map(c => ({
      id: c.id,
      name: c.name,
      relationship: c.relationship,
      phone: c.phone,
      idDocument: c.idType && c.idValue ? { type: c.idType, value: c.idValue } : null,
      addedAt: c.addedAt,
    })),
  };
}

/** A patient's record, and an audit entry saying who opened it (rule 9). */
export async function viewPatient(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<PatientRecord> {
  const record = await load(tx, id);
  if (!record)
    throw new PatientError("not_found");

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.viewed",
    entityType: "patient",
    entityId: id,
    summary: `Opened ${record.numbers[0]?.number ?? "a patient record"}`,
  });

  return record;
}

// ---------------------------------------------------------------------------
// Corrections
// ---------------------------------------------------------------------------

export type DemographicChanges = Partial<Pick<
  PatientRow,
  "givenName" | "middleNames" | "familyName" | "dateOfBirth" | "dobIsEstimated" | "sex" | "phone" | "noPhoneReason" | "noIdReason" | "unidentified" | "residence"
>>;

/**
 * Corrects demographics, auditing each changed field's old and new value.
 * A phone added clears the reason there was none. The database refuses a
 * combination that breaks a rule (no sex unless unidentified, a phone and a
 * reason at once), which the route reports as a 422.
 */
export async function updatePatient(
  tx: AppDb,
  facilityId: string,
  id: string,
  changes: DemographicChanges,
  actor: PatientActor,
): Promise<PatientRecord> {
  const [current] = await tx.select().from(patients).where(eq(patients.id, id)).for("update").limit(1);
  if (!current)
    throw new PatientError("not_found");

  const next = { ...changes };
  if (next.phone)
    next.noPhoneReason = null;
  // Clearing the reason there is no ID needs an ID on file (as at registration).
  if (next.noIdReason === null && current.noIdReason !== null && !await holdsIdentityDocument(tx, id))
    throw new PatientError("id_required");

  const changed = Object.fromEntries(
    Object.entries(next).filter(([field, value]) => current[field as keyof PatientRow] !== value),
  ) as DemographicChanges;

  if (Object.keys(changed).length > 0) {
    await tx.update(patients).set(changed).where(eq(patients.id, id));
    await recordAudit(tx, {
      facilityId,
      actorId: actor.userId,
      action: "patient.updated",
      entityType: "patient",
      entityId: id,
      summary: `Corrected ${Object.keys(changed).join(", ")}`,
      detail: Object.fromEntries(Object.entries(changed).map(([field, to]) => [
        field,
        { from: current[field as keyof PatientRow] ?? null, to: to ?? null },
      ])),
    });
  }

  // Changing nothing still answers with the record, so it is audited as a read.
  return Object.keys(changed).length > 0 ? (await load(tx, id))! : viewPatient(tx, facilityId, id, actor);
}

async function holdsIdentityDocument(tx: AppDb, patientId: string): Promise<boolean> {
  const [held] = await tx
    .select({ id: patientIdentifiers.id })
    .from(patientIdentifiers)
    .where(and(eq(patientIdentifiers.patientId, patientId), inArray(patientIdentifiers.type, [...IDENTITY_DOCUMENTS])))
    .limit(1);
  return held !== undefined;
}

/**
 * Adds an identifier, warning first if another patient already has it. An
 * identity document clears the reason the patient had none.
 */
export async function addIdentifier(
  tx: AppDb,
  facilityId: string,
  id: string,
  input: { type: IdentifierType; value: string; confirmNotDuplicate?: boolean },
  actor: PatientActor,
): Promise<PatientRecord> {
  const [current] = await tx.select().from(patients).where(eq(patients.id, id)).for("update").limit(1);
  if (!current)
    throw new PatientError("not_found");

  const value = normalizeIdentifier(input.value);
  if (!input.confirmNotDuplicate) {
    const holders = await tx
      .selectDistinct({ id: patientIdentifiers.patientId })
      .from(patientIdentifiers)
      .where(and(eq(patientIdentifiers.type, input.type), eq(patientIdentifiers.value, value)));
    const others = holders.map(h => h.id).filter(other => other !== id);
    if (others.length > 0) {
      const found = await summaries(tx, inArray(patients.id, others), 5);
      throw new PatientError("possible_duplicate", found.map(p => ({ ...p, reasons: ["same_id"] })));
    }
  }

  // Stamped as it is added, with the patient held, so the document added last is the latest even when
  // its request began before another's was added: the default, now(), is when the transaction began.
  const added = await tx.insert(patientIdentifiers)
    .values({ facilityId, patientId: id, type: input.type, value, addedBy: actor.membershipId, addedAt: sql`clock_timestamp()` })
    .onConflictDoNothing()
    .returning({ id: patientIdentifiers.id });
  // Already on file: nothing changed, but the answer is the record, audited as a read.
  if (added.length === 0)
    return viewPatient(tx, facilityId, id, actor);

  if (current.noIdReason && (IDENTITY_DOCUMENTS as readonly string[]).includes(input.type))
    await tx.update(patients).set({ noIdReason: null }).where(eq(patients.id, id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.identifier_added",
    entityType: "patient",
    entityId: id,
    summary: `Added a ${input.type.replaceAll("_", " ")}`,
    detail: { type: input.type, value },
  });

  return (await load(tx, id))!;
}

/**
 * Corrects an ID number typed wrong, in place, as a patient's details are:
 * the old and new values are audited, and another patient who already has
 * the new number is shown first. An identity document corrected to another
 * kind of number leaves the patient one, or a reason there is none.
 */
export async function correctIdentifier(
  tx: AppDb,
  facilityId: string,
  patientId: string,
  identifierId: string,
  input: { type?: IdentifierType; value?: string; confirmNotDuplicate?: boolean },
  actor: PatientActor,
): Promise<PatientRecord> {
  // The patient's lock first, as adding a number takes it.
  const [patient] = await tx.select().from(patients).where(eq(patients.id, patientId)).for("update").limit(1);
  if (!patient)
    throw new PatientError("not_found");
  const [current] = await tx
    .select()
    .from(patientIdentifiers)
    .where(and(eq(patientIdentifiers.id, identifierId), eq(patientIdentifiers.patientId, patientId)))
    .limit(1);
  if (!current)
    throw new PatientError("not_found");

  const type = input.type ?? current.type;
  const value = input.value === undefined ? current.value : normalizeIdentifier(input.value);
  // Changing nothing still answers with the record, so it is audited as a read.
  if (type === current.type && value === current.value)
    return viewPatient(tx, facilityId, patientId, actor);

  const [held] = await tx
    .select({ id: patientIdentifiers.id })
    .from(patientIdentifiers)
    .where(and(eq(patientIdentifiers.patientId, patientId), eq(patientIdentifiers.type, type), eq(patientIdentifiers.value, value)))
    .limit(1);
  if (held)
    throw new PatientError("already_on_file");
  if (!input.confirmNotDuplicate) {
    const holders = await tx
      .selectDistinct({ id: patientIdentifiers.patientId })
      .from(patientIdentifiers)
      .where(and(eq(patientIdentifiers.type, type), eq(patientIdentifiers.value, value)));
    const others = holders.map(h => h.id).filter(other => other !== patientId);
    if (others.length > 0) {
      const found = await summaries(tx, inArray(patients.id, others), 5);
      throw new PatientError("possible_duplicate", found.map(p => ({ ...p, reasons: ["same_id"] })));
    }
  }

  const isDocument = (kind: IdentifierType) => (IDENTITY_DOCUMENTS as readonly string[]).includes(kind);
  await tx.update(patientIdentifiers).set({ type, value }).where(eq(patientIdentifiers.id, identifierId));
  if (isDocument(current.type) && !isDocument(type) && !patient.noIdReason && !await holdsIdentityDocument(tx, patientId))
    throw new PatientError("id_required");
  // A document on file says why there was none: the reason given is cleared, and the audit says so.
  const reasonCleared = patient.noIdReason !== null && isDocument(type);
  if (reasonCleared)
    await tx.update(patients).set({ noIdReason: null }).where(eq(patients.id, patientId));

  const changed = { type: { from: current.type, to: type }, value: { from: current.value, to: value }, ...(reasonCleared ? { noIdReason: { from: patient.noIdReason, to: null } } : {}) };
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.identifier_corrected",
    entityType: "patient",
    entityId: patientId,
    summary: `Corrected a ${current.type.replaceAll("_", " ")}`,
    detail: {
      identifierId,
      ...Object.fromEntries(Object.entries(changed).filter(([, { from, to }]) => from !== to)),
    },
  });

  return (await load(tx, patientId))!;
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

type ContactRow = typeof patientContacts.$inferSelect;
type ContactColumns = Pick<ContactRow, "name" | "relationship" | "phone" | "idType" | "idValue">;

/** A contact as stored: an ID number normalised as identifiers are. */
function contactColumns(contact: ContactInput): ContactColumns {
  return {
    name: contact.name,
    relationship: contact.relationship || null,
    phone: contact.phone ?? null,
    idType: contact.idDocument?.type ?? null,
    idValue: contact.idDocument ? normalizeIdentifier(contact.idDocument.value) : null,
  };
}

/**
 * Adds someone to reach about the patient, such as a child's guardian: the
 * record as it is now, and which of its contacts was added, since another
 * may have the same name.
 */
export async function addContact(
  tx: AppDb,
  facilityId: string,
  patientId: string,
  input: ContactInput,
  actor: PatientActor,
): Promise<{ record: PatientRecord; contactId: string }> {
  const [patient] = await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, patientId)).limit(1);
  if (!patient)
    throw new PatientError("not_found");

  const contactId = await insertContact(tx, facilityId, patientId, input, actor);
  return { record: (await load(tx, patientId))!, contactId };
}

/** Stores a contact and audits its addition, whether at registration or later: its id. */
async function insertContact(tx: AppDb, facilityId: string, patientId: string, input: ContactInput, actor: PatientActor): Promise<string> {
  const columns = contactColumns(input);
  const [contact] = await tx.insert(patientContacts)
    .values({ facilityId, patientId, ...columns, addedBy: actor.membershipId })
    .returning({ id: patientContacts.id });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.contact_added",
    entityType: "patient",
    entityId: patientId,
    summary: columns.relationship ? `Added a contact (${columns.relationship})` : "Added a contact",
    detail: { contactId: contact.id, ...columns },
  });
  return contact.id;
}

export type ContactChanges = Partial<ContactInput>;

/**
 * Corrects one of the patient's contacts in place, auditing each changed
 * field's old and new value. A contact of another patient is not found.
 */
export async function updateContact(
  tx: AppDb,
  facilityId: string,
  patientId: string,
  contactId: string,
  changes: ContactChanges,
  actor: PatientActor,
): Promise<PatientRecord> {
  const [current] = await tx
    .select()
    .from(patientContacts)
    .where(and(eq(patientContacts.id, contactId), eq(patientContacts.patientId, patientId)))
    .for("update")
    .limit(1);
  if (!current)
    throw new PatientError("not_found");

  const next: Partial<ContactColumns> = {};
  if (changes.name !== undefined)
    next.name = changes.name;
  if (changes.relationship !== undefined)
    next.relationship = changes.relationship || null;
  if (changes.phone !== undefined)
    next.phone = changes.phone;
  if (changes.idDocument !== undefined) {
    next.idType = changes.idDocument?.type ?? null;
    next.idValue = changes.idDocument ? normalizeIdentifier(changes.idDocument.value) : null;
  }

  const changed = Object.fromEntries(
    Object.entries(next).filter(([field, value]) => current[field as keyof ContactColumns] !== value),
  ) as Partial<ContactColumns>;

  if (Object.keys(changed).length > 0) {
    await tx.update(patientContacts).set(changed).where(eq(patientContacts.id, contactId));
    await recordAudit(tx, {
      facilityId,
      actorId: actor.userId,
      action: "patient.contact_updated",
      entityType: "patient",
      entityId: patientId,
      summary: `Corrected a contact's ${Object.keys(changed).join(", ")}`,
      detail: {
        contactId,
        ...Object.fromEntries(Object.entries(changed).map(([field, to]) => [
          field,
          { from: current[field as keyof ContactColumns] ?? null, to: to ?? null },
        ])),
      },
    });
  }

  // Changing nothing still answers with the record, so it is audited as a read.
  return Object.keys(changed).length > 0 ? (await load(tx, patientId))! : viewPatient(tx, facilityId, patientId, actor);
}

// ---------------------------------------------------------------------------
// Registered twice (gap 42 of the second staff walkthrough, 2026-12-07)
// ---------------------------------------------------------------------------

/** A record and its OP number. */
async function keptRecord(tx: AppDb, id: string): Promise<KeptRecord> {
  const [number] = await tx
    .select({ opNumber: patientNumbers.number })
    .from(patientNumbers)
    .where(and(eq(patientNumbers.patientId, id), eq(patientNumbers.kind, "outpatient")))
    .limit(1);
  return { id, opNumber: number?.opNumber ?? null };
}

/** A new visit or booking refused on a record marked as the same person as another: it starts on the one kept. */
export class SamePersonError extends Error {
  readonly code = "same_person";

  constructor(readonly kept: KeptRecord) {
    super(`This record is marked as the same person as ${kept.opNumber ?? "another"}: use that record`);
    this.name = "SamePersonError";
  }
}

/**
 * Refuses new work on a record marked as the same person as another. A visit
 * already open carries on. Read under the patient's lock: a mark being made
 * is waited for, and refuses this; one begun after waits for this to commit.
 * A lock that waits for itself, so two bookings for one patient queue here
 * rather than both reaching their reminders' answer and deadlocking there.
 */
export async function refuseMarkedRecord(tx: AppDb, patientId: string): Promise<void> {
  const [patient] = await tx.select({ sameAs: patients.sameAsPatientId }).from(patients).where(eq(patients.id, patientId)).for("no key update").limit(1);
  if (patient?.sameAs)
    throw new SamePersonError(await keptRecord(tx, patient.sameAs));
}

/**
 * Marks change one at a time at a facility, so each reads the marks the last
 * one left; the list reads them between changes (`shared`), so a record and
 * the one kept agree.
 */
async function lockMarks(tx: AppDb, facilityId: string, shared = false) {
  const key = sql`hashtextextended(${`same_person:${facilityId}`}, 0)`;
  await tx.execute(shared ? sql`SELECT pg_advisory_xact_lock_shared(${key})` : sql`SELECT pg_advisory_xact_lock(${key})`);
}

/**
 * Marks two records as one person registered twice. The older is kept,
 * whichever the clerk started from; the other is marked as the same person
 * as it. A mark always points at an unmarked record: a record already marked
 * stands for the one it is marked to, and records marked as the same person
 * as the one now marked move along to the one kept.
 */
export async function markSamePerson(
  tx: AppDb,
  facilityId: string,
  id: string,
  otherId: string,
  actor: PatientActor,
  at = new Date(),
): Promise<{ kept: KeptRecord; marked: KeptRecord }> {
  if (id === otherId)
    throw new PatientError("same_record");
  await lockMarks(tx, facilityId);

  const both = await tx.select({ id: patients.id, sameAs: patients.sameAsPatientId }).from(patients).where(inArray(patients.id, [id, otherId]));
  if (both.length < 2)
    throw new PatientError("not_found");
  const roots = [...new Set(both.map(p => p.sameAs ?? p.id))];
  if (roots.length < 2)
    throw new PatientError("already_same");

  const [keep, mark] = await tx
    .select({ id: patients.id })
    .from(patients)
    .where(inArray(patients.id, roots))
    .orderBy(asc(patients.registeredAt), asc(patients.id));
  await tx
    .update(patients)
    .set({ sameAsPatientId: keep.id, sameAsMarkedAt: at, sameAsMarkedBy: actor.membershipId })
    .where(eq(patients.id, mark.id));
  const movedAlong = await tx
    .update(patients)
    .set({ sameAsPatientId: keep.id })
    .where(eq(patients.sameAsPatientId, mark.id))
    .returning({ id: patients.id });

  const kept = await keptRecord(tx, keep.id);
  const marked = await keptRecord(tx, mark.id);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.marked_same_person",
    entityType: "patient",
    entityId: mark.id,
    summary: `Marked ${marked.opNumber} as the same person as ${kept.opNumber}`,
    detail: { keptPatientId: kept.id, kept: kept.opNumber, marked: marked.opNumber, movedAlong: movedAlong.map(p => p.id) },
  });
  return { kept, marked };
}

/**
 * Undoes a mark made in error, with the reason, audited. Records that moved
 * along to the kept record when this one was marked stay with it.
 */
export async function undoSamePerson(tx: AppDb, facilityId: string, id: string, reason: string, actor: PatientActor): Promise<PatientRecord> {
  await lockMarks(tx, facilityId);
  const [patient] = await tx
    .select({ sameAs: patients.sameAsPatientId, markedAt: patients.sameAsMarkedAt, markedBy: patients.sameAsMarkedBy })
    .from(patients)
    .where(eq(patients.id, id))
    .limit(1);
  if (!patient)
    throw new PatientError("not_found");
  if (!patient.sameAs)
    throw new PatientError("not_marked");

  await tx.update(patients).set({ sameAsPatientId: null, sameAsMarkedAt: null, sameAsMarkedBy: null }).where(eq(patients.id, id));
  const kept = await keptRecord(tx, patient.sameAs);
  const own = await keptRecord(tx, id);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.same_person_undone",
    entityType: "patient",
    entityId: id,
    summary: `${own.opNumber} is no longer marked as the same person as ${kept.opNumber}`,
    detail: { keptPatientId: kept.id, kept: kept.opNumber, markedAt: patient.markedAt, markedBy: patient.markedBy, reason },
  });
  return (await load(tx, id))!;
}

export interface SamePersonMark {
  patient: PatientSummary;
  kept: PatientSummary;
  markedAt: Date;
  markedBy: string;
}

/** A page of the list of records marked as the same person as another. */
export const MARKS_PAGE = 50;

/**
 * The records marked as the same person as another, oldest mark first, for
 * the administrator who will join them; audited as a read (rule 9).
 */
export async function listSamePerson(tx: AppDb, facilityId: string, actor: PatientActor, offset = 0): Promise<SamePersonMark[]> {
  await lockMarks(tx, facilityId, true);
  const rows = await tx
    .select({ id: patients.id, keptId: patients.sameAsPatientId, markedAt: patients.sameAsMarkedAt, markedBy: user.name })
    .from(patients)
    .innerJoin(memberships, eq(memberships.id, patients.sameAsMarkedBy))
    .innerJoin(user, eq(user.id, memberships.userId))
    .where(isNotNull(patients.sameAsPatientId))
    .orderBy(asc(patients.sameAsMarkedAt), asc(patients.id))
    .limit(MARKS_PAGE)
    .offset(offset);
  const ids = [...new Set(rows.flatMap(r => [r.id, r.keptId!]))];
  const found = ids.length > 0 ? await summaries(tx, inArray(patients.id, ids), ids.length) : [];
  const byId = new Map(found.map(p => [p.id, p]));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "patient.same_person_listed",
    entityType: "patient",
    summary: `Listed the records marked as the same person as another (${rows.length})`,
    detail: { offset, results: rows.length },
  });

  return rows.map(r => ({ patient: byId.get(r.id)!, kept: byId.get(r.keptId!)!, markedAt: r.markedAt!, markedBy: r.markedBy }));
}
