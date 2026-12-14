import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { DemographicChanges, PatientActor, PatientRecord, PatientSummary } from "@/lib/patients";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import { ageInYears, dateOfBirthForAge } from "@/lib/dates";
import { isCheckViolation, pgConstraintName } from "@/lib/db-errors";
import * as patients from "@/lib/patients";
import { normalizePhone } from "@/lib/phone";
import { recordRefusal } from "@/lib/refusal-audit";

import type {
  AddContactRoute,
  AddIdentifierRoute,
  CorrectIdentifierRoute,
  GetPatientRoute,
  ListSamePersonRoute,
  MarkSamePersonRoute,
  RegisterPatientRoute,
  SearchPatientsRoute,
  UndoSamePersonRoute,
  UpdateContactRoute,
  UpdatePatientRoute,
} from "./patients.routes";

function actorOf(c: Context<TenantBindings>): PatientActor {
  return { userId: c.var.user!.id, membershipId: c.var.membership.id };
}

function summaryJson(p: PatientSummary) {
  return { ...p, age: ageInYears(p.dateOfBirth) };
}

function recordJson(r: PatientRecord) {
  return {
    id: r.id,
    givenName: r.givenName,
    middleNames: r.middleNames,
    familyName: r.familyName,
    sex: r.sex,
    dateOfBirth: r.dateOfBirth,
    age: ageInYears(r.dateOfBirth),
    dobIsEstimated: r.dobIsEstimated,
    phone: r.phone,
    residence: r.residence,
    sameAs: r.sameAs,
    noPhoneReason: r.noPhoneReason,
    noIdReason: r.noIdReason,
    unidentified: r.unidentified,
    smsReminders: r.smsReminders,
    recordLock: r.recordLock,
    registeredAt: r.registeredAt.toISOString(),
    importedAt: r.importedAt?.toISOString() ?? null,
    numbers: r.numbers.map(n => ({ ...n, issuedAt: n.issuedAt.toISOString() })),
    identifiers: r.identifiers.map(i => ({ ...i, addedAt: i.addedAt.toISOString() })),
    contacts: r.contacts.map(contact => ({ ...contact, addedAt: contact.addedAt.toISOString() })),
  };
}

/** A contact as the clerk typed it, its phone normalised to E.164 (rule 13). */
function contactInput<T extends { phone?: string | null }>(contact: T): Omit<T, "phone"> & { phone?: string | null } {
  if (contact.phone === undefined)
    return contact;
  return { ...contact, phone: contact.phone === null ? null : normalizePhone(contact.phone) };
}

/** The rule each registration CHECK holds, as the clerk should read it. */
const RULES: Record<string, string> = {
  patients_sex_unless_unidentified: "Sex is required once a patient is identified",
  patients_unidentified_reasons: "Replace the 'unidentified' reason for the missing phone or ID",
  patients_phone_or_reason: "Give a phone number, or the reason there is none",
};

/** The field each refusal that is a validation issue is about. */
const FIELD_OF: Partial<Record<patients.PatientError["code"], string>> = {
  id_required: "noIdReason",
  paper_number_invalid: "paperNumber",
  same_record: "otherPatientId",
};

/**
 * The patients a duplicate warning names, recorded as shown (rule 9) in a
 * transaction of their own: the request's rolls back with its 409, and the
 * entry with it. `patientId` is the record the number was given for, or null
 * at registration.
 */
async function auditShown(c: Context<TenantBindings>, err: unknown, patientId: string | null) {
  if (!(err instanceof patients.PatientError) || err.code !== "possible_duplicate")
    return;
  await recordRefusal(c.var.facility.id, {
    actorId: c.var.user!.id,
    action: "patient.duplicates_shown",
    entityType: "patient",
    entityId: patientId,
    summary: `Warned of possible duplicates (${err.candidates.length} shown)`,
    detail: { shown: err.candidates.map(p => ({ id: p.id, reasons: p.reasons })) },
  });
}

/** A refusal the route declares, or null to let the error through. */
function refusal(c: Context<TenantBindings>, err: unknown) {
  if (err instanceof patients.PatientError) {
    if (err.code === "not_found")
      return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
    const field = FIELD_OF[err.code];
    if (field) {
      return c.json({
        success: false as const,
        error: { name: "ValidationError", issues: [{ code: "custom" as const, path: [field], message: err.message }] },
      }, HttpStatusCodes.UNPROCESSABLE_ENTITY);
    }
    if (err.code !== "possible_duplicate")
      return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
    return c.json({
      code: "possible_duplicate" as const,
      message: err.message,
      candidates: err.candidates.map(summaryJson),
    }, HttpStatusCodes.CONFLICT);
  }

  const rule = isCheckViolation(err) ? RULES[pgConstraintName(err) ?? ""] : undefined;
  if (rule) {
    return c.json({
      success: false as const,
      error: { name: "ValidationError", issues: [{ code: "custom" as const, path: [], message: rule }] },
    }, HttpStatusCodes.UNPROCESSABLE_ENTITY);
  }

  return null;
}

export const registerPatient: TenantRouteHandler<RegisterPatientRoute> = async (c) => {
  const body = c.req.valid("json");
  const dateOfBirth = body.dateOfBirth ?? dateOfBirthForAge(body.estimatedAgeYears!);

  try {
    const { id } = await patients.registerPatient(c.var.db, c.var.facility.id, {
      givenName: body.givenName,
      middleNames: body.middleNames,
      familyName: body.familyName,
      sex: body.sex,
      dateOfBirth,
      dobIsEstimated: body.dateOfBirth === undefined,
      phone: body.phone ? normalizePhone(body.phone) : null,
      noPhoneReason: body.noPhoneReason ?? null,
      identifiers: body.identifiers,
      noIdReason: body.noIdReason ?? null,
      unidentified: body.unidentified,
      residence: body.residence,
      paperNumber: body.paperNumber,
      contacts: body.contacts.map(contact => contactInput(contact)),
      confirmNotDuplicate: body.confirmNotDuplicate,
    }, actorOf(c));

    const record = await patients.patientRecord(c.var.db, id);
    return c.json(recordJson(record!), HttpStatusCodes.CREATED);
  }
  catch (err) {
    await auditShown(c, err, null);
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const searchPatients: TenantRouteHandler<SearchPatientsRoute> = async (c) => {
  const { q } = c.req.valid("query");
  const found = await patients.searchPatients(c.var.db, c.var.facility.id, q, actorOf(c));
  return c.json({ patients: found.map(summaryJson) }, HttpStatusCodes.OK);
};

export const getPatient: TenantRouteHandler<GetPatientRoute> = async (c) => {
  const { id } = c.req.valid("param");
  try {
    const record = await patients.viewPatient(c.var.db, c.var.facility.id, id, actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const updatePatient: TenantRouteHandler<UpdatePatientRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { estimatedAgeYears, phone, ...body } = c.req.valid("json");

  const changes: DemographicChanges = { ...body };
  if (estimatedAgeYears !== undefined) {
    changes.dateOfBirth = dateOfBirthForAge(estimatedAgeYears);
    changes.dobIsEstimated = true;
  }
  else if (body.dateOfBirth !== undefined) {
    changes.dobIsEstimated = false;
  }
  if (phone !== undefined)
    changes.phone = normalizePhone(phone);
  // Saying there is no phone any more removes the old one.
  else if (body.noPhoneReason !== undefined)
    changes.phone = null;

  try {
    const record = await patients.updatePatient(c.var.db, c.var.facility.id, id, changes, actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const addIdentifier: TenantRouteHandler<AddIdentifierRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  try {
    const record = await patients.addIdentifier(c.var.db, c.var.facility.id, id, body, actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    await auditShown(c, err, id);
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const correctIdentifier: TenantRouteHandler<CorrectIdentifierRoute> = async (c) => {
  const { id, identifierId } = c.req.valid("param");
  const body = c.req.valid("json");

  try {
    const record = await patients.correctIdentifier(c.var.db, c.var.facility.id, id, identifierId, body, actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    await auditShown(c, err, id);
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const addContact: TenantRouteHandler<AddContactRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  try {
    const { record, contactId } = await patients.addContact(c.var.db, c.var.facility.id, id, contactInput(body), actorOf(c));
    return c.json({ ...recordJson(record), addedContactId: contactId }, HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const updateContact: TenantRouteHandler<UpdateContactRoute> = async (c) => {
  const { id, contactId } = c.req.valid("param");
  const body = c.req.valid("json");

  try {
    const record = await patients.updateContact(c.var.db, c.var.facility.id, id, contactId, contactInput(body), actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const markSamePerson: TenantRouteHandler<MarkSamePersonRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { otherPatientId } = c.req.valid("json");

  try {
    return c.json(await patients.markSamePerson(c.var.db, c.var.facility.id, id, otherPatientId, actorOf(c)), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const undoSamePerson: TenantRouteHandler<UndoSamePersonRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");

  try {
    const record = await patients.undoSamePerson(c.var.db, c.var.facility.id, id, reason, actorOf(c));
    return c.json(recordJson(record), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const listSamePerson: TenantRouteHandler<ListSamePersonRoute> = async (c) => {
  const { offset } = c.req.valid("query");
  const marks = await patients.listSamePerson(c.var.db, c.var.facility.id, actorOf(c), offset);
  return c.json({
    marks: marks.map(m => ({
      patient: summaryJson(m.patient),
      kept: summaryJson(m.kept),
      markedAt: m.markedAt.toISOString(),
      markedBy: m.markedBy,
    })),
  }, HttpStatusCodes.OK);
};
