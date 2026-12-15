import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { businessDate } from "@/lib/dates";
import { IDENTITY_DOCUMENTS, MARKS_PAGE, normalizeIdentifier } from "@/lib/patients";
import { normalizePhone } from "@/lib/phone";
import { RECORD_LOCKS } from "@/lib/sensitivity";
import { ONE_LINE, personNameSchema } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { facilityHeaders, keyReused, KeyReusedSchema, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * The patient register. Front-desk staff register and correct; every member
 * may search and open a record, because every department has to find the
 * patient in front of it. Each search and each opening is audited.
 */
const tags = ["Patients"];

/** Who may register a patient or correct their details. */
export const REGISTRARS = ["records_clerk", "nurse", "facility_admin"] as const;
const registrarsOnly = requireMembershipRole(...REGISTRARS);

const IDENTIFIER_TYPES = [
  "national_id",
  "passport",
  "birth_certificate",
  "alien_id",
  "refugee_id",
  "sha_number",
  "client_registry_id",
  "other",
] as const;

const SexSchema = z.enum(["male", "female", "intersex"]);
const NoPhoneReasonSchema = z.enum(["no_phone", "unidentified"]);
const NoIdReasonSchema = z.enum(["none_held", "not_carried", "unidentified"]);
/** As kept: `not_recorded` only on a patient imported from the paper register's list (gap 51), never given at the desk. */
const StoredNoPhoneReasonSchema = z.enum([...NoPhoneReasonSchema.options, "not_recorded"]);
const StoredNoIdReasonSchema = z.enum([...NoIdReasonSchema.options, "not_recorded"]);

const PhoneSchema = z.string().trim().max(30).refine(v => normalizePhone(v) !== null, "Not a phone number we recognise");

const IdentifierValueSchema = z.string().trim().min(1).max(60).refine(
  v => /^[A-Z0-9/-]{1,40}$/.test(normalizeIdentifier(v)),
  "Letters, digits, / and - only",
);

const IdentifierSchema = z.object({
  type: z.enum(IDENTIFIER_TYPES),
  value: IdentifierValueSchema,
});

/** A contact's identity document. */
const IdDocumentSchema = z.object({ type: z.enum(IDENTITY_DOCUMENTS), value: IdentifierValueSchema });

/** How a contact is related to the patient, as told: mother, father, aunt. */
const RelationshipSchema = z.string().trim().min(2).max(40).regex(ONE_LINE, "One line, without control characters");

/** Someone to reach about the patient, such as a child's guardian. */
const ContactSchema = z.object({
  name: personNameSchema,
  relationship: RelationshipSchema.optional(),
  phone: PhoneSchema.optional(),
  idDocument: IdDocumentSchema.optional(),
});

/** Where they live, as they say it: a village, estate or landmark. */
const ResidenceSchema = z.string().trim().min(1).max(100).regex(ONE_LINE, "One line, without control characters");

/** A date of birth: a real day, not in the future, not before 1900. */
const DateOfBirthSchema = z.iso.date().refine(d => d >= "1900-01-01" && d <= businessDate(), "Not a possible date of birth");

const RegisterBodySchema = z.object({
  givenName: personNameSchema,
  middleNames: personNameSchema.optional(),
  familyName: personNameSchema,
  /** Null only for an unidentified patient. */
  sex: SexSchema.nullable(),
  /** Either this or `estimatedAgeYears`. */
  dateOfBirth: DateOfBirthSchema.optional(),
  estimatedAgeYears: z.number().int().min(0).max(120).optional(),
  /** Either this or `noPhoneReason`. */
  phone: PhoneSchema.optional(),
  noPhoneReason: NoPhoneReasonSchema.optional(),
  /** An identity document, or `noIdReason`. */
  identifiers: z.array(IdentifierSchema).max(5).default([]),
  noIdReason: NoIdReasonSchema.optional(),
  /** Brought in unable to say who they are. */
  unidentified: z.boolean().default(false),
  /** Where they live, if they say: tells apart patients with the same name. Never searched. */
  residence: ResidenceSchema.optional(),
  paperNumber: z.string().trim().min(1).max(30).optional().openapi({
    description:
      "The number given on paper while the system was down, from the facility's pre-printed series (`paperNumberPrefix` "
      + "on `GET /facility`, PO0001 onwards), as typed: `po 12` is `PO0012`. It becomes the patient's OP number and none is "
      + "issued. Each is accepted once.",
  }),
  /** A child's guardian, for example. Never part of the duplicate check. */
  contacts: z.array(ContactSchema).max(3).default([]).openapi({
    description: "At most three at registration; add more afterwards with `POST /patients/{id}/contacts`.",
  }),
  /** The clerk saw the likely duplicates and says this is someone else. */
  confirmNotDuplicate: z.boolean().default(false),
}).superRefine((body, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });

  if ((body.dateOfBirth === undefined) === (body.estimatedAgeYears === undefined))
    issue("dateOfBirth", "Give a date of birth or an estimated age, not both");
  if ((body.phone === undefined) === (body.noPhoneReason === undefined))
    issue("phone", "Give a phone number, or the reason there is none");

  const hasDocument = body.identifiers.some(i => (IDENTITY_DOCUMENTS as readonly string[]).includes(i.type));
  if (hasDocument === (body.noIdReason !== undefined))
    issue("identifiers", "Give an identity document, or the reason there is none");

  if (body.sex === null && !body.unidentified)
    issue("sex", "Required unless the patient is unidentified");
  if (!body.unidentified && (body.noPhoneReason === "unidentified" || body.noIdReason === "unidentified"))
    issue("unidentified", "Only an unidentified patient can be missing details for that reason");
});

const UpdateBodySchema = z.object({
  givenName: personNameSchema,
  middleNames: personNameSchema.nullable(),
  familyName: personNameSchema,
  sex: SexSchema.nullable(),
  dateOfBirth: DateOfBirthSchema,
  estimatedAgeYears: z.number().int().min(0).max(120),
  phone: PhoneSchema,
  noPhoneReason: NoPhoneReasonSchema,
  noIdReason: NoIdReasonSchema.nullable(),
  /** Only ever to false: a patient once identified stays identified. */
  unidentified: z.literal(false),
  residence: ResidenceSchema.nullable(),
}).partial().refine(body => Object.keys(body).length > 0, "Nothing to change").refine(
  body => body.dateOfBirth === undefined || body.estimatedAgeYears === undefined,
  "Give a date of birth or an estimated age, not both",
).refine(
  body => body.phone === undefined || body.noPhoneReason === undefined,
  "Give a phone number or the reason there is none, not both",
);

const UpdateContactBodySchema = z.object({
  name: personNameSchema,
  relationship: RelationshipSchema.nullable(),
  phone: PhoneSchema.nullable(),
  idDocument: IdDocumentSchema.nullable(),
}).partial().refine(body => Object.keys(body).length > 0, "Nothing to change");

const AddIdentifierBodySchema = IdentifierSchema.extend({
  confirmNotDuplicate: z.boolean().default(false),
});

const CorrectIdentifierBodySchema = IdentifierSchema.partial().extend({
  confirmNotDuplicate: z.boolean().default(false),
}).refine(body => body.type !== undefined || body.value !== undefined, "Nothing to change");

/** The record kept of a patient registered twice. */
const KeptRecordSchema = z.object({ id: z.uuid(), opNumber: z.string().nullable() });

/** Refused: a new visit or booking on a record marked as the same person as another. */
export const SamePersonRefusalSchema = z.object({
  message: z.string(),
  code: z.literal("same_person"),
  keptPatient: KeptRecordSchema,
});

export const PatientSummarySchema = z.object({
  id: z.uuid(),
  opNumber: z.string().nullable(),
  givenName: z.string(),
  middleNames: z.string().nullable(),
  familyName: z.string(),
  sex: SexSchema.nullable(),
  dateOfBirth: z.string(),
  age: z.number().int(),
  /** The age is "about": the date was worked out from a stated age. */
  dobIsEstimated: z.boolean(),
  phone: z.string().nullable(),
  /** Where they live, as they said it. */
  residence: z.string().nullable(),
  sameAs: KeptRecordSchema.nullable().openapi({
    description:
      "Registered twice: this record is marked as the same person as the one kept. Open that one; no new visit or "
      + "booking starts on this.",
  }),
  idDocument: z.object({ type: z.enum(IDENTITY_DOCUMENTS), value: z.string() }).nullable().openapi({
    description:
      "The identity document added most recently; of several added together, as at one registration, the first of "
      + "national ID, passport, birth certificate, alien ID and refugee ID. An SHA or registry number does not count.",
  }),
});

const ContactRecordSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  relationship: z.string().nullable(),
  phone: z.string().nullable(),
  idDocument: z.object({ type: z.enum(IDENTITY_DOCUMENTS), value: z.string() }).nullable(),
  addedAt: z.string(),
});

const PatientRecordSchema = PatientSummarySchema.omit({ opNumber: true, idDocument: true }).extend({
  noPhoneReason: StoredNoPhoneReasonSchema.nullable(),
  noIdReason: StoredNoIdReasonSchema.nullable(),
  unidentified: z.boolean(),
  /** Whether they want SMS reminders of appointments; null until asked. */
  smsReminders: z.boolean().nullable(),
  /** The whole record locked by the facility admin: a staff member's, a relative's or a known person's. Its clinical records then open only by breaking the glass. */
  recordLock: z.enum(RECORD_LOCKS).nullable(),
  registeredAt: z.string(),
  /** Loaded from the paper register's list at go-live, not registered at the desk: worth checking with the patient. */
  importedAt: z.string().nullable(),
  numbers: z.array(z.object({ kind: z.enum(["outpatient", "inpatient"]), number: z.string(), issuedAt: z.string() })),
  identifiers: z.array(z.object({ id: z.uuid(), type: z.enum(IDENTIFIER_TYPES), value: z.string(), addedAt: z.string() })),
  contacts: z.array(ContactRecordSchema),
});

const DuplicateSchema = z.object({
  code: z.literal("possible_duplicate"),
  message: z.string(),
  candidates: z.array(PatientSummarySchema.extend({
    reasons: z.array(z.enum(["same_id", "same_name_and_phone", "same_name_and_birth_date"])),
  })),
});

/** A refusal of the paper number given at registration. */
const PaperNumberTakenSchema = z.object({ message: z.string(), code: z.literal("paper_number_taken") });

const SamePersonBodySchema = z.object({
  otherPatientId: z.uuid().openapi({ description: "The other record: the older of the two is kept, whichever this is" }),
});

const UndoSamePersonBodySchema = z.object({
  reason: z.string().trim().min(3).max(500).openapi({ description: "Why the two are not the same person after all" }),
});

const MarksQuerySchema = z.object({ offset: z.coerce.number().int().min(0).max(100_000).default(0) });

const PatientParamsSchema = z.object({ id: z.uuid() });
const ContactParamsSchema = z.object({ id: z.uuid(), contactId: z.uuid() });
const IdentifierParamsSchema = z.object({ id: z.uuid(), identifierId: z.uuid() });
const SearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(100).openapi({ description: "An OP or IP number, phone, ID number, or names" }),
});

export const tooManyRequests = jsonContent(
  z.object({ message: z.string(), retryAfterSeconds: z.number().int().positive() }),
  "Too many searches",
);

export const registerPatient = createRoute({
  tags,
  method: "post",
  path: "/patients",
  summary: "Register a patient",
  description:
    "Issues the OP number, unless a `paperNumber` was given on paper during a blackout, which becomes it "
    + "(`paper_number_taken` if another patient has it). If the patient looks like one already on file (same "
    + "ID number, same name and phone, or same names and date of birth), "
    + "answers 409 with the candidates: open the existing record, or send "
    + "again with `confirmNotDuplicate` if this is someone else.",
  middleware: [registrarsOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(RegisterBodySchema, "The patient") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(PatientRecordSchema, "Registered"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.union([DuplicateSchema, PaperNumberTakenSchema, KeyReusedSchema]),
      "Possibly already registered, a paper number another patient has, or an Idempotency-Key already used for another request",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RegisterBodySchema), "Missing or invalid details, or not a paper number"),
    ...tenantResponses,
  },
});

export const searchPatients = createRoute({
  tags,
  method: "get",
  path: "/patients",
  summary: "Find a patient",
  description:
    "At most 20 matches, in name order. Each search is audited and rate limited per person. A record marked as the "
    + "same person as another is still found, saying which is kept (`sameAs`).",
  middleware: [rateLimits.patientSearch()] as const,
  request: { headers: facilityHeaders, query: SearchQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ patients: z.array(PatientSummarySchema) }), "Matches"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SearchQuerySchema), "Search too short"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
    ...tenantResponses,
  },
});

export const getPatient = createRoute({
  tags,
  method: "get",
  path: "/patients/{id}",
  summary: "Open a patient's record",
  description: "Every opening is recorded in the audit log.",
  request: { headers: facilityHeaders, params: PatientParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "The record"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(PatientParamsSchema), "Not a patient id"),
    ...tenantResponses,
  },
});

export const updatePatient = createRoute({
  tags,
  method: "patch",
  path: "/patients/{id}",
  summary: "Correct a patient's details",
  description: "Each changed field's old and new value is recorded in the audit log.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: PatientParamsSchema,
    body: jsonContentRequired(UpdateBodySchema, "The fields to change"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "Corrected"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(UpdateBodySchema), "Invalid change"),
    ...keyReused,
    ...tenantResponses,
  },
});

export const addIdentifier = createRoute({
  tags,
  method: "post",
  path: "/patients/{id}/identifiers",
  summary: "Add an ID number",
  description:
    "Answers 409 with the other patient if someone else already has this "
    + "number; send again with `confirmNotDuplicate` to add it anyway.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: PatientParamsSchema,
    body: jsonContentRequired(AddIdentifierBodySchema, "The identifier"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "Added"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([DuplicateSchema, KeyReusedSchema]), "Another patient has this number, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(AddIdentifierBodySchema), "Invalid identifier"),
    ...tenantResponses,
  },
});

export const correctIdentifier = createRoute({
  tags,
  method: "patch",
  path: "/patients/{id}/identifiers/{identifierId}",
  summary: "Correct an ID number",
  description:
    "Its type, its number or both, in place; the old and new values are recorded in the audit log. "
    + "Answers 409 with the other patient if someone else already has the new number (send again with "
    + "`confirmNotDuplicate` to correct it anyway), and `already_on_file` if this patient has it already. "
    + "An identity document corrected to another kind of number needs another one on file, or the reason there is none.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: IdentifierParamsSchema,
    body: jsonContentRequired(CorrectIdentifierBodySchema, "What to correct"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "Corrected"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.union([DuplicateSchema, z.object({ message: z.string(), code: z.literal("already_on_file") }), KeyReusedSchema]),
      "Another patient has this number, this patient has it already, or an Idempotency-Key already used for another request",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(CorrectIdentifierBodySchema), "Invalid correction"),
    ...tenantResponses,
  },
});

export const addContact = createRoute({
  tags,
  method: "post",
  path: "/patients/{id}/contacts",
  summary: "Add a contact, such as a child's guardian",
  description: "A contact's ID number is not the patient's: it is never searched or checked for duplicates.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: PatientParamsSchema,
    body: jsonContentRequired(ContactSchema, "The contact"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      PatientRecordSchema.extend({ addedContactId: z.uuid().openapi({ description: "Which of the record's contacts this request added: another may have the same name" }) }),
      "Added",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ContactSchema), "Invalid contact"),
    ...keyReused,
    ...tenantResponses,
  },
});

export const updateContact = createRoute({
  tags,
  method: "patch",
  path: "/patients/{id}/contacts/{contactId}",
  summary: "Correct a patient's contact",
  description: "Each changed field's old and new value is recorded in the audit log. Null clears a field other than the name.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: ContactParamsSchema,
    body: jsonContentRequired(UpdateContactBodySchema, "The fields to change"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "Corrected"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(UpdateContactBodySchema), "Invalid change"),
    ...keyReused,
    ...tenantResponses,
  },
});

export const markSamePerson = createRoute({
  tags,
  method: "post",
  path: "/patients/{id}/same-person",
  summary: "Mark two records as one person registered twice",
  description:
    "The older record is kept, whichever the clerk starts from, and the other is marked as the same person as it. "
    + "Searches still find the marked one, saying which is kept; no new visit or booking starts on it "
    + "(`same_person`), while a visit already open carries on. A record already marked stands for the one kept, "
    + "and records marked as the same person as the one now marked move along to it. Joining the two comes later. "
    + "By the roles that register patients; audited.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: PatientParamsSchema,
    body: jsonContentRequired(SamePersonBodySchema, "The other record"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ kept: KeptRecordSchema, marked: KeptRecordSchema }), "Marked"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.union([z.object({ message: z.string(), code: z.literal("already_same") }), KeyReusedSchema]),
      "Already marked as the same person, or an Idempotency-Key already used for another request",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SamePersonBodySchema), "Not another record"),
    ...tenantResponses,
  },
});

export const undoSamePerson = createRoute({
  tags,
  method: "post",
  path: "/patients/{id}/same-person/undo",
  summary: "Undo a mark made in error",
  description:
    "The record is no longer the same person as the one kept. Records that moved along to the kept record when "
    + "this one was marked stay with it. By the roles that register patients, with the reason; audited.",
  middleware: [registrarsOnly] as const,
  request: {
    headers: facilityHeaders,
    params: PatientParamsSchema,
    body: jsonContentRequired(UndoSamePersonBodySchema, "Why"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PatientRecordSchema, "Undone"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.union([z.object({ message: z.string(), code: z.literal("not_marked") }), KeyReusedSchema]),
      "Not marked, or an Idempotency-Key already used for another request",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(UndoSamePersonBodySchema), "No reason"),
    ...tenantResponses,
  },
});

export const listSamePerson = createRoute({
  tags,
  method: "get",
  path: "/patients/same-person",
  summary: "Records marked as the same person as another",
  description:
    `Oldest mark first, ${MARKS_PAGE} at a time: each marked record, the one kept, who marked it and when. `
    + "For the facility admin, who joins them; audited.",
  middleware: [requireMembershipRole("facility_admin")] as const,
  request: { headers: facilityHeaders, query: MarksQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      marks: z.array(z.object({
        patient: PatientSummarySchema,
        kept: PatientSummarySchema,
        markedAt: z.string(),
        markedBy: z.string(),
      })),
    }), "The marks"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(MarksQuerySchema), "Invalid offset"),
    ...tenantResponses,
  },
});

export type RegisterPatientRoute = typeof registerPatient;
export type SearchPatientsRoute = typeof searchPatients;
export type GetPatientRoute = typeof getPatient;
export type UpdatePatientRoute = typeof updatePatient;
export type AddIdentifierRoute = typeof addIdentifier;
export type CorrectIdentifierRoute = typeof correctIdentifier;
export type AddContactRoute = typeof addContact;
export type UpdateContactRoute = typeof updateContact;
export type MarkSamePersonRoute = typeof markSamePerson;
export type UndoSamePersonRoute = typeof undoSamePerson;
export type ListSamePersonRoute = typeof listSamePerson;
