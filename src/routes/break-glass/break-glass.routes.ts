import { createRoute, z } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import type { TenantBindings } from "@/lib/types";

import { CLINICAL_ROLES } from "@/lib/professions";
import { recordRefusal } from "@/lib/refusal-audit";
import { RECORD_LOCKS } from "@/lib/sensitivity";
import { ONE_LINE } from "@/lib/validation";
import { requireApprover, requireClinicalRole, requireMembershipRole } from "@/middlewares/auth";
import { clinicalResponses, facilityHeaders, keyReused, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * Break-glass (rule 27, SPEC.md D5): a clinician opens a patient's restricted
 * records outside their normal access, with a reason, until the visit closes
 * or for 4 hours. Those who recorded them are alerted in an in-app list, and
 * the facility admin reviews each one. The facility admin may also lock a
 * patient's whole record.
 */
const tags = ["Break-glass"];

const clinicalGuard = requireClinicalRole(...CLINICAL_ROLES);

/**
 * The clinical guard, with each refusal (no clinical role, or a lapsed
 * licence) recorded against the patient in its own transaction (rule 27).
 */
const clinicians = createMiddleware<TenantBindings>(async (c, next) => {
  let passed = false;
  const refused = await clinicalGuard(c, async () => {
    passed = true;
    await next();
  });
  if (!passed) {
    await recordRefusal(c.var.facility.id, {
      actorId: c.var.user!.id,
      action: "patient.break_glass_refused",
      entityType: "patient",
      entityId: z.uuid().safeParse(c.req.param("id")).data ?? null,
      summary: "Refused breaking the glass: no clinical role, or no current licence",
      detail: { membershipId: c.var.membership.id },
    });
  }
  return refused;
});
const alerted = requireMembershipRole("facility_admin", ...CLINICAL_ROLES);
const adminOnly = requireMembershipRole("facility_admin");
const reviewers = requireApprover("break_glass", "facility_admin");

const IdParamsSchema = z.object({ id: z.uuid() });
const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const oneLine = (max: number) => z.string().trim().min(3).max(max).regex(ONE_LINE, "One line");

const BreakBodySchema = z.strictObject({
  /** Why, always: an emergency too. Kept with the grant for the review. */
  reason: oneLine(300),
});
const ReviewBodySchema = z.strictObject({ note: oneLine(300).optional() });
const LockBodySchema = z.strictObject({
  /** A staff member's, a relative's or a known person's record; null unlocks it. */
  recordLock: z.enum(RECORD_LOCKS).nullable(),
  /** Why, always: kept in the audit log. */
  reason: oneLine(300),
});
const ListQuerySchema = z.object({
  /** Only those not yet reviewed. */
  unreviewed: z.enum(["true", "false"]).transform(v => v === "true").optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

const GrantSchema = z.object({
  id: z.uuid(),
  patientId: z.uuid(),
  expiresAt: z.string(),
  /** The visit it ends with, if that closes before `expiresAt`; null when none was open. */
  encounterId: z.uuid().nullable(),
});

const ListedSchema = z.object({
  id: z.uuid(),
  patient: z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }),
  grantedTo: z.object({ membershipId: z.uuid(), name: z.string() }),
  reason: z.string(),
  grantedAt: z.string(),
  expiresAt: z.string(),
  encounterId: z.uuid().nullable(),
  /** The patient's whole record was locked: for the facility admin to look at first. */
  patientLocked: z.boolean(),
  review: z.object({ at: z.string(), by: z.object({ membershipId: z.uuid(), name: z.string() }), note: z.string().nullable() }).nullable(),
});

export const breakGlass = createRoute({
  tags,
  method: "post",
  path: "/patients/{id}/break-glass",
  summary: "Break the glass on a patient's restricted records",
  description:
    "Until the visit open now closes, or for 4 hours, whichever comes first, "
    + "the patient's restricted records open for you: those in a sensitive "
    + "category, or every clinical record of a locked patient. Each read is "
    + "audited as one made through this. Those who recorded them are alerted, "
    + "and the facility admin reviews it. Breaking it again, with a new "
    + "reason, renews it: a new grant with its own end. Each grant keeps its "
    + "own end, so breaking it again never shortens an earlier one.",
  middleware: [clinicians] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(BreakBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(GrantSchema, "Open until `expiresAt`"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(BreakBodySchema), "No reason"),
    ...keyReused,
    ...clinicalResponses,
  },
});

export const listBreakGlass = createRoute({
  tags,
  method: "get",
  path: "/break-glass",
  summary: "Break-glass alerts",
  description:
    "Latest first, 100 at a time. The facility admin sees every one; a "
    + "clinician, those on patients whose restricted records they recorded. "
    + "Audited.",
  middleware: [alerted] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      breakGlass: z.array(ListedSchema),
      /** The facility admin's: who broke the glass on the openings not yet reviewed, and how often, most first. Empty for a clinician. */
      byPerson: z.array(z.object({ membershipId: z.uuid(), name: z.string(), unreviewed: z.number().int(), locked: z.number().int() })),
    }), "Break-glass grants"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const reviewBreakGlass = createRoute({
  tags,
  method: "post",
  path: "/break-glass/{id}/review",
  summary: "Review a break-glass",
  description: "The facility admin's review, once, with a note if wanted; or their stand-in's (gap 47). Never of one's own.",
  middleware: [reviewers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReviewBodySchema, "The review") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ id: z.uuid(), reviewedAt: z.string(), reviewNote: z.string().nullable() }), "Reviewed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Already reviewed, or one's own"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReviewBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const setRecordLock = createRoute({
  tags,
  method: "put",
  path: "/patients/{id}/record-lock",
  summary: "Lock or unlock a patient's whole record",
  description:
    "A staff member's, a relative's or a known person's record: every "
    + "clinical record of the patient is then restricted, whatever its "
    + "category, to all but who recorded it, until they break the glass. "
    + "The facility admin's, always with a reason; audited.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(LockBodySchema, "The lock, and why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ patientId: z.uuid(), recordLock: z.enum(RECORD_LOCKS).nullable(), setAt: z.string().nullable() }), "Locked or unlocked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(LockBodySchema), "Invalid request"),
    ...keyReused,
    ...tenantResponses,
  },
});

export type BreakGlassRoute = typeof breakGlass;
export type SetRecordLockRoute = typeof setRecordLock;
export type ListBreakGlassRoute = typeof listBreakGlass;
export type ReviewBreakGlassRoute = typeof reviewBreakGlass;
