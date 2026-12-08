import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { ONE_LINE } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { SamePersonRefusalSchema } from "@/routes/patients/patients.routes";

/**
 * Visits and admissions. Front desk and clinical staff open and close them;
 * every member may read them, and each read is audited.
 */
const tags = ["Encounters"];

/** Who opens, closes and cancels a visit. */
export const VISIT_STAFF = ["records_clerk", "nurse", "doctor", "clinical_officer", "facility_admin"] as const;
/** Of those, who calls patients in, and so may find that one called in has gone. */
export const CALLING_IN = ["nurse", "doctor", "clinical_officer"] as const;
/** Who lists the visits still open at closing: the front desk and the administrator. */
const OPEN_VISIT_READERS = ["records_clerk", "facility_admin"] as const;
/** Who admits, transfers and discharges. */
export const WARD_STAFF = ["records_clerk", "nurse", "ward_nurse", "doctor", "clinical_officer", "facility_admin"] as const;

const visitStaff = requireMembershipRole(...VISIT_STAFF);
const wardStaff = requireMembershipRole(...WARD_STAFF);
const openVisitReaders = requireMembershipRole(...OPEN_VISIT_READERS);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const LiveEntrySchema = z.object({
  entryId: z.uuid(),
  servicePointId: z.uuid(),
  servicePointName: z.string(),
  status: z.enum(["waiting", "serving"]),
  joinedAt: z.string(),
  servingAt: z.string().nullable(),
});
const UnfinishedSchema = z.object({
  testsToCollect: z.number().int(),
  resultsToCome: z.number().int(),
  medicinesToGive: z.number().int(),
  servicesToDo: z.number().int(),
}).openapi({ description: "What the visit still waits for, by kind; never which test or medicine, which may be private." });
const OWED = "What the patient owes on the visit, as the cashier's list counts it, less a fee of the clinic they wait at that no bill asks for yet: marking them as having left cancels it.";
const DISPOSITIONS = ["home", "referred", "died", "absconded", "against_advice"] as const;

export const EncounterSchema = z.object({
  id: z.uuid(),
  patientId: z.uuid(),
  kind: z.enum(["opd", "emergency", "ipd"]),
  status: z.enum(["open", "closed", "cancelled"]),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  closedHow: z.enum(["by_staff", "finished", "left_unseen", "auto_closed"]).nullable().openapi({
    description: "How a closed visit closed: by a member of staff, by itself once nothing was pending, as the patient left without being seen, or by itself (`auto_closed`: 24 hours after it opened with nothing left to do, or as the patient began a new visit on a later day). Null unless closed.",
  }),
  cancelReason: z.string().nullable(),
  parentEncounterId: z.uuid().nullable(),
  /** The queue the patient is in now; null in none, and for an admission. */
  queue: LiveEntrySchema.nullable(),
  /** Whoever most recently saw the patient at a consultation point. */
  attending: z.object({ membershipId: z.uuid(), name: z.string() }).nullable(),
  admission: z.object({
    admissionNumber: z.string(),
    admittedAt: z.string(),
    dischargedAt: z.string().nullable(),
    dischargeDisposition: z.enum(DISPOSITIONS).nullable(),
    stays: z.array(z.object({
      bedId: z.uuid(),
      bedLabel: z.string(),
      wardName: z.string(),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
    })),
  }).nullable(),
});

const IdParamsSchema = z.object({ id: z.uuid() });
const OpenBodySchema = z.object({
  patientId: z.uuid(),
  kind: z.enum(["opd", "emergency"]),
  /**
   * The service point the patient waits at first. Left out, they join the
   * facility's triage point if it has exactly one in use, or for an emergency
   * the emergency area while one is marked and in use; with neither, they
   * join no queue. `null` joins no queue whatever the facility has (a walk-in
   * for the lab).
   */
  queueAt: z.uuid().nullable().optional().openapi({
    description: "Where the patient waits first. Left out: the facility's triage point when it has exactly one in use, or for an emergency the emergency area while one is marked and in use; with neither, no queue (`queue` is null). `null`: no queue, whatever the facility has (a walk-in for the lab).",
  }),
});
const CancelBodySchema = z.object({ reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line") });
const AdmitBodySchema = z.object({
  patientId: z.uuid(),
  bedId: z.uuid(),
  /** The visit the admission followed, e.g. an emergency attendance. */
  parentEncounterId: z.uuid().optional(),
});
const TransferBodySchema = z.object({ bedId: z.uuid() });
const DischargeBodySchema = z.object({ disposition: z.enum(DISPOSITIONS) });
const OffsetQuerySchema = z.object({
  /** Skip this many, for the next page. */
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const ListQuerySchema = z.object({
  patientId: z.uuid(),
  /** Skip this many, for the next page. */
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const refusals = {
  [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible in the encounter's current state"),
};

function changeRoute<P extends string, B extends z.ZodType>(path: P, summary: string, body: B, middleware: typeof visitStaff) {
  return createRoute({
    tags,
    method: "post",
    path,
    summary,
    middleware: [middleware] as const,
    request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(body, "The change") },
    responses: {
      [HttpStatusCodes.OK]: jsonContent(EncounterSchema, "Done"),
      [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(body), "Invalid request"),
      ...refusals,
      ...tenantResponses,
    },
  });
}

export const openEncounter = createRoute({
  tags,
  method: "post",
  path: "/encounters",
  summary: "Open an outpatient visit or emergency attendance",
  middleware: [visitStaff] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(OpenBodySchema, "Who, and which kind") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(EncounterSchema, "Opened"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(OpenBodySchema), "Invalid request"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.union([SamePersonRefusalSchema, RefusalSchema]),
      "Not possible as things stand; `same_person` names the record kept of a patient registered twice",
    ),
    ...tenantResponses,
  },
});

export const listEncounters = createRoute({
  tags,
  method: "get",
  path: "/encounters",
  summary: "A patient's encounters",
  description: "Newest first, 100 at a time: pass `offset` for the next page. Audited as a read of the patient's record.",
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ encounters: z.array(EncounterSchema) }), "Encounters"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const listOpenVisits = createRoute({
  tags,
  method: "get",
  path: "/encounters/open",
  summary: "The visits still open",
  description:
    "Every open outpatient visit, from any day, oldest first, 200 at a time (`offset` for the next page): the front desk's list at closing. "
    + "`state` is `unfinished` while the patient is being seen, work is unfinished or money is owed: it never closes by itself. "
    + "`waiting`: the patient waits in a queue, nobody has called them in there, and nothing else is left. `nothing_left`: in no queue, and nothing left. "
    + "A `nothing_left` visit whose patient was seen or tested closes at the next finish check, within 15 minutes, marked `finished`. "
    + "Any other `waiting` or `nothing_left` visit closes by itself at `closesAt`, 24 hours after it opened, marked `auto_closed`, a patient still waiting marked as having left. Audited.",
  middleware: [openVisitReaders] as const,
  request: { headers: facilityHeaders, query: OffsetQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      visits: z.array(z.object({
        encounterId: z.uuid(),
        startedAt: z.string(),
        patient: z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }),
        queue: LiveEntrySchema.nullable(),
        seenAt: z.string().nullable().openapi({ description: "When the patient was last seen at a desk or tested; null if never." }),
        unfinished: UnfinishedSchema,
        owedCents: z.number().int().openapi({ description: OWED }),
        state: z.enum(["unfinished", "waiting", "nothing_left"]),
        closesAt: z.string().nullable(),
      })),
    }), "The visits still open"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(OffsetQuerySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const getEncounter = createRoute({
  tags,
  method: "get",
  path: "/encounters/{id}",
  summary: "Open an encounter",
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(EncounterSchema, "The encounter"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an encounter id"),
    ...tenantResponses,
  },
});

export const closeEncounter = createRoute({
  tags,
  method: "post",
  path: "/encounters/{id}/close",
  summary: "Close a visit",
  description: "An admission ends by discharge instead.",
  middleware: [visitStaff] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(EncounterSchema, "Closed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an encounter id"),
    ...refusals,
    ...tenantResponses,
  },
});

export const leftUnseen = createRoute({
  tags,
  method: "post",
  path: "/encounters/{id}/left-unseen",
  summary: "Mark a patient who has gone as having left without being seen",
  description:
    "Ends the patient's turn in the queue they are in as `left`, cancelling the clinic's fee while no bill asks for it, "
    + "and closes the visit (`closedHow: left_unseen`) unless work is unfinished or money owed: then it stays open, and the answer says what is left. "
    + "A patient already called in is marked by a nurse or clinician only (`being_seen` for others), and not once vital signs, a note, a diagnosis "
    + "or an order was recorded since the call (`seen_already`): they were seen, and are finished with instead. `not_queued` for a patient in no queue.",
  middleware: [visitStaff] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      encounter: EncounterSchema,
      unfinished: UnfinishedSchema,
      owedCents: z.number().int().openapi({ description: OWED }),
    }), "Marked; the encounter says whether the visit closed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an encounter id"),
    ...refusals,
    ...tenantResponses,
  },
});

export const cancelEncounter = changeRoute("/encounters/{id}/cancel", "Cancel an encounter opened by mistake", CancelBodySchema, visitStaff);

export const admitPatient = createRoute({
  tags,
  method: "post",
  path: "/admissions",
  summary: "Admit a patient to a bed",
  description:
    "Opens an inpatient encounter, issues the patient's IP number if this is "
    + "their first admission, and issues an admission number.",
  middleware: [wardStaff] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(AdmitBodySchema, "Who, and which bed") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(EncounterSchema, "Admitted"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(AdmitBodySchema), "Invalid request"),
    ...refusals,
    ...tenantResponses,
  },
});

export const transferPatient = changeRoute("/encounters/{id}/transfer", "Move an admitted patient to another bed", TransferBodySchema, wardStaff);
export const dischargePatient = changeRoute("/encounters/{id}/discharge", "Discharge an admitted patient", DischargeBodySchema, wardStaff);

export type OpenEncounterRoute = typeof openEncounter;
export type ListEncountersRoute = typeof listEncounters;
export type GetEncounterRoute = typeof getEncounter;
export type ListOpenVisitsRoute = typeof listOpenVisits;
export type LeftUnseenRoute = typeof leftUnseen;
export type CloseEncounterRoute = typeof closeEncounter;
export type CancelEncounterRoute = typeof cancelEncounter;
export type AdmitPatientRoute = typeof admitPatient;
export type TransferPatientRoute = typeof transferPatient;
export type DischargePatientRoute = typeof dischargePatient;
