import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { CLINICAL_ROLES } from "@/lib/professions";
import { COLLECTING_STAFF, LAB_STAFF } from "@/lib/specimens";
import { ONE_LINE, restrictedSchema } from "@/lib/validation";
import { requireClinicalRole, requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { clinicalResponses, facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { LabNumberSchema } from "@/routes/lab-tests/lab-tests.routes";
import { tooManyRequests } from "@/routes/patients/patients.routes";

/**
 * The lab's specimens: the worklist, taking a specimen (the lab, or a nurse),
 * receiving, rejecting and recollecting it. Each is an act under a current
 * licence (rule 25); the worklist is audited, since it names patients.
 */
const tags = ["Lab"];

const collectors = requireClinicalRole(...COLLECTING_STAFF);
const labOnly = requireClinicalRole(...LAB_STAFF);
const clinicalReaders = requireMembershipRole(...CLINICAL_ROLES);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });

const SPECIMEN_TYPES = ["blood", "urine", "stool", "sputum", "swab", "csf", "body_fluid", "other"] as const;
const REJECTION_REASONS = ["haemolysed", "clotted", "insufficient", "wrong_container", "mislabelled", "leaked", "too_old", "request_mismatch", "no_request_form", "lipaemic_or_icteric", "contaminated", "wrong_timing", "other"] as const;

const PatientSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  opNumber: z.string().nullable(),
  sex: z.enum(["male", "female", "intersex"]).nullable(),
  ageYears: z.number().int(),
});

const TestSchema = z.object({
  orderItemId: z.uuid(),
  code: z.string(),
  name: z.string(),
  /** Not yet paid for at an outpatient visit: a warning, never a block. */
  unpaid: z.boolean(),
});

/** Who asked for the tests: the clinician here (no facility), or the outside doctor and their facility. Null when the client asked themselves. */
const RequestedBySchema = z.object({ name: z.string(), facility: z.string().nullable() }).nullable();

const ResultStatusSchema = z.enum(["entered", "released", "verified", "superseded"]);

/** An analyte a test's result may give, in report order. */
const AnalyteToGiveSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  resultType: z.enum(["numeric", "choice", "text"]),
  unit: z.string().nullable(),
  /** A choice's answers, in the order offered. */
  choices: z.array(z.string()).nullable(),
  /** A number or a choice the test had when the specimen was taken: its result must give it. */
  required: z.boolean(),
  /** The reference range its value will be judged against, for this patient at collection; none for a choice or text, or when none applies. */
  range: z.object({ low: z.number().nullable(), high: z.number().nullable() }).nullable(),
});

/** A test on a specimen, with what its result may and must give, and its current result. */
const SpecimenTestSchema = TestSchema.extend({
  analytes: z.array(AnalyteToGiveSchema),
  /** Its current result, once entered: entered, released or verified. */
  result: z.object({ id: z.uuid(), status: ResultStatusSchema }).nullable(),
});

const SpecimenSchema = z.object({
  id: z.uuid(),
  accessionNumber: z.string(),
  orderId: z.uuid(),
  encounterId: z.uuid(),
  urgency: z.enum(["routine", "urgent"]),
  specimenType: z.enum(SPECIMEN_TYPES),
  status: z.enum(["collected", "received", "rejected"]),
  collectedAt: z.string(),
  collectedBy: z.object({ membershipId: z.uuid(), name: z.string() }),
  receivedAt: z.string().nullable(),
  rejectedAt: z.string().nullable(),
  rejectionReason: z.enum(REJECTION_REASONS).nullable(),
  rejectionNote: z.string().nullable(),
  /** The rejected specimen this one was taken again for. */
  recollectionOf: z.uuid().nullable(),
  patient: PatientSchema,
  requestedBy: RequestedBySchema,
  tests: z.array(SpecimenTestSchema),
});

const CollectionDueSchema = z.object({
  orderId: z.uuid(),
  encounterId: z.uuid(),
  urgency: z.enum(["routine", "urgent"]),
  orderedAt: z.string(),
  /** When its visit ended: such tests stay listed for a week, after the open visits. Null while the visit is open. */
  visitEndedAt: z.string().nullable(),
  patient: PatientSchema,
  requestedBy: RequestedBySchema,
  specimenType: z.enum(SPECIMEN_TYPES),
  tests: z.array(TestSchema),
});

// Request bodies are strict: a misspelt field is refused, never dropped. A
// misspelt `orderItemIds` would otherwise collect every waiting test.
const CollectBodySchema = z.strictObject({
  specimenType: z.enum(SPECIMEN_TYPES),
  /** The tests it is for; every ordered test of this type on the order if left out. */
  orderItemIds: z.array(z.uuid()).min(1).max(30).optional(),
});

const RejectBodySchema = z.strictObject({
  reason: z.enum(REJECTION_REASONS),
  /** Required for `other`. */
  note: z.string().trim().min(1).max(200).regex(ONE_LINE, "One line").optional(),
}).refine(b => b.reason !== "other" || b.note !== undefined, { message: "Say what was wrong", path: ["note"] });

const PersonSchema = z.object({ membershipId: z.uuid(), name: z.string() });

const ValueSchema = z.object({
  analyteId: z.uuid(),
  code: z.string(),
  name: z.string(),
  resultType: z.enum(["numeric", "choice", "text"]),
  value: z.union([z.number(), z.string()]),
  unit: z.string().nullable(),
  /** The reference range applied, as frozen with the value. */
  range: z.object({ low: z.number().nullable(), high: z.number().nullable() }).nullable(),
  flag: z.enum(["low", "high", "critical_low", "critical_high", "abnormal"]).nullable(),
});

export const ResultSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  encounterId: z.uuid(),
  /** Whose result it is. */
  patient: PatientSchema,
  /** Who asked for the test: whom to tell of a critical value. */
  requestedBy: RequestedBySchema,
  orderItemId: z.uuid(),
  specimenId: z.uuid(),
  accessionNumber: z.string(),
  code: z.string(),
  name: z.string(),
  version: z.number().int(),
  correctionReason: z.string().nullable(),
  /** `entered` stays in the lab; `released` (unverified) and `verified` reach the clinician. */
  status: ResultStatusSchema,
  enteredAt: z.string(),
  enteredBy: PersonSchema,
  releasedAt: z.string().nullable(),
  releaseReason: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  verifiedBy: PersonSchema.nullable(),
  hasCritical: z.boolean(),
  told: z.object({ name: z.string(), how: z.enum(["in_person", "phone"]), at: z.string() }).nullable(),
  values: z.array(ValueSchema),
});

const ReportSchema = z.object({ documentId: z.uuid(), number: z.string() });

/** A result once released or verified, with its order's printed report: the result slip, once every lab test on the order is resulted or cancelled. */
export const ActedResultSchema = ResultSchema.extend({
  report: ReportSchema.nullable(),
});

const ToldSchema = z.strictObject({
  /** Who was told: the clinician, or the ward. */
  name: z.string().trim().min(1).max(120).regex(ONE_LINE, "One line"),
  how: z.enum(["in_person", "phone"]),
  /** Now unless given. At most a few minutes ahead, as a desk's clock may be, and recorded as now then. */
  at: z.iso.datetime({ offset: true }).optional(),
});

const EnterBodySchema = z.strictObject({
  orderItemId: z.uuid(),
  values: z.array(z.strictObject({ analyteId: z.uuid(), value: z.union([LabNumberSchema, z.string().trim().min(1).max(2000)]) })).min(1).max(60),
  /** Why, when the test already has a result: this one corrects it. */
  correctionReason: z.string().trim().min(1).max(200).regex(ONE_LINE, "One line").optional(),
});

const ReleaseBodySchema = z.strictObject({
  /** Why it goes out unverified, e.g. "Only lab member on night duty". */
  reason: z.string().trim().min(1).max(200).regex(ONE_LINE, "One line"),
  told: ToldSchema.optional(),
});

const VerifyBodySchema = z.strictObject({ told: ToldSchema.optional() });

const refusals = {
  [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible in the specimen's or order's state"),
};

export const viewWorklist = createRoute({
  tags,
  method: "get",
  path: "/lab/worklist",
  summary: "The lab's worklist",
  description:
    "Tests waiting to be collected (by order and specimen type), rejected "
    + "specimens not yet taken again, specimens a nurse took that the lab has "
    + "not received, specimens in the lab with a test still to result, and "
    + "results to verify, each naming its patient. Urgent first, then "
    + "oldest. Tests to collect come from open encounters first, then from "
    + "visits that ended in the last 7 days (`visitEndedAt`), since the "
    + "patient may come back for the sample. A test not yet paid for at an "
    + "outpatient visit is marked `unpaid`. Audited.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      toCollect: z.array(CollectionDueSchema),
      /** Rejected and not yet taken again, from open visits and those ended in the last 7 days. */
      toRecollect: z.array(SpecimenSchema),
      toReceive: z.array(SpecimenSchema),
      inLab: z.array(SpecimenSchema),
      toVerify: z.array(ResultSchema),
    }), "The worklist"),
    ...clinicalResponses,
  },
});

const SpecimenSearchSchema = z.object({
  q: z.string().trim().min(2).max(100).openapi({ description: "A lab number, or the patient's OP or IP number or names" }),
});

export const searchSpecimens = createRoute({
  tags,
  method: "get",
  path: "/lab/specimens",
  summary: "Find a specimen",
  description:
    "From any day, so a result can be corrected once the worklist no longer "
    + "shows it: by its lab number, which comes first, or by the patient's OP "
    + "or IP number or names. Newest first, at most 20. Each search is audited, "
    + "and rate limited per person together with the patient search.",
  middleware: [labOnly, rateLimits.patientSearch()] as const,
  request: { headers: facilityHeaders, query: SpecimenSearchSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ specimens: z.array(SpecimenSchema) }), "Matches"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SpecimenSearchSchema), "Search too short"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
    ...clinicalResponses,
  },
});

export const viewSpecimen = createRoute({
  tags,
  method: "get",
  path: "/specimens/{id}",
  summary: "Open a specimen with its results",
  description:
    "As found, with each test's current result in full (`results`), "
    + "whatever its status: what a result is corrected from, the values as "
    + "sent beside the corrected ones. The lab's own work, so a sensitive "
    + "test's result shows to any lab member. Audited.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(SpecimenSchema.extend({ results: z.array(ResultSchema) }), "The specimen"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a specimen id"),
    ...clinicalResponses,
  },
});

export const collectSpecimen = createRoute({
  tags,
  method: "post",
  path: "/orders/{id}/specimens",
  summary: "Take a specimen",
  description:
    "For ordered lab tests of one specimen type on the order, which are then "
    + "done: no longer cancellable, their charges standing. It takes the "
    + "day's next accession number. Taken by the lab, it is received at once.",
  middleware: [collectors] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(CollectBodySchema, "What it is for") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(SpecimenSchema, "Taken"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(CollectBodySchema), "Invalid request"),
    ...clinicalResponses,
  },
});

export const receiveSpecimen = createRoute({
  tags,
  method: "post",
  path: "/specimens/{id}/receive",
  summary: "Receive a specimen in the lab",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(SpecimenSchema, "Received"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a specimen id"),
    ...clinicalResponses,
  },
});

export const rejectSpecimen = createRoute({
  tags,
  method: "post",
  path: "/specimens/{id}/reject",
  summary: "Reject a specimen",
  description: "For a reason from the list (`other` with a note). It keeps its number; recollect its tests on a new one.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(RejectBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(SpecimenSchema, "Rejected"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RejectBodySchema), "No such reason, or no note for other"),
    ...clinicalResponses,
  },
});

export const recollectSpecimen = createRoute({
  tags,
  method: "post",
  path: "/specimens/{id}/recollect",
  summary: "Take a rejected specimen again",
  description: "A new specimen, with a new accession number, for the same tests.",
  middleware: [collectors] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(SpecimenSchema, "Taken again"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a specimen id"),
    ...clinicalResponses,
  },
});

export const enterResult = createRoute({
  tags,
  method: "post",
  path: "/specimens/{id}/results",
  summary: "Enter a test's result",
  description:
    "On a received specimen: every number and choice of the test, text "
    + "optional. Each value is flagged from the range for the patient's sex "
    + "and age at collection, and frozen with it. A test with a result is "
    + "corrected by entering again, with `correctionReason`: the old version "
    + "is superseded at once. It reaches the clinician once released or verified.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(EnterBodySchema, "The values") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ResultSchema, "Entered"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(EnterBodySchema), "Invalid values"),
    ...clinicalResponses,
  },
});

export const releaseResult = createRoute({
  tags,
  method: "post",
  path: "/lab-results/{id}/release",
  summary: "Release a result unverified",
  description:
    "For one lab member on duty: it reaches the clinician marked unverified, "
    + "for the next lab member to verify. A critical value needs `told`.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReleaseBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(ActedResultSchema, "Released, with the order's report once issued"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReleaseBodySchema), "No reason given"),
    ...clinicalResponses,
  },
});

export const verifyResult = createRoute({
  tags,
  method: "post",
  path: "/lab-results/{id}/verify",
  summary: "Verify a result",
  description: "By a lab member other than the one who entered it. A critical value needs `told`, unless recorded at release.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(VerifyBodySchema, "Who was told, for a critical value") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(ActedResultSchema, "Verified, with the order's report once issued"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(VerifyBodySchema), "Invalid request"),
    ...clinicalResponses,
  },
});

export const listResults = createRoute({
  tags,
  method: "get",
  path: "/encounters/{id}/lab-results",
  summary: "An encounter's lab results",
  description: "Released and verified results, with each order's current printed report (`/documents/{id}/pdf`). A result you may not see (rule 27) is listed under `restricted`, by date only, and its report left out. Audited.",
  middleware: [clinicalReaders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, query: z.object({ offset: z.coerce.number().int().min(0).default(0) }) },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      results: z.array(ResultSchema),
      reports: z.array(z.object({ orderId: z.uuid(), documentId: z.uuid(), number: z.string() })),
      restricted: restrictedSchema,
    }), "Results"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an encounter id"),
    ...tenantResponses,
  },
});

export const readOrderReport = createRoute({
  tags,
  method: "get",
  path: "/orders/{id}/lab-report",
  summary: "An order's current lab report, for the lab",
  description:
    "The report to print as the result slip (`/documents/{id}/pdf`), as it "
    + "stands now: none until every lab test on the order is resulted or "
    + "cancelled, and another each time a result on it changes. Lab members "
    + "only, whatever the order's category, as with the document itself. Not "
    + "audited: it names no patient, and opening the document is.",
  middleware: [labOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ report: ReportSchema.nullable() }), "The report, if there is one"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an order id"),
    ...clinicalResponses,
  },
});

export type ViewWorklistRoute = typeof viewWorklist;
export type SearchSpecimensRoute = typeof searchSpecimens;
export type ViewSpecimenRoute = typeof viewSpecimen;
export type EnterResultRoute = typeof enterResult;
export type ReleaseResultRoute = typeof releaseResult;
export type VerifyResultRoute = typeof verifyResult;
export type ListResultsRoute = typeof listResults;
export type ReadOrderReportRoute = typeof readOrderReport;
export type CollectSpecimenRoute = typeof collectSpecimen;
export type ReceiveSpecimenRoute = typeof receiveSpecimen;
export type RejectSpecimenRoute = typeof rejectSpecimen;
export type RecollectSpecimenRoute = typeof recollectSpecimen;
