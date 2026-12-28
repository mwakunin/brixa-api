import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, unauthorizedSchema } from "@/lib/constants";
import { facilityNameSchema, ONE_LINE, personNameSchema } from "@/lib/validation";
import { requireAuth, requireRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";

/**
 * The superadmin plane: onboarding facilities, across tenants by design
 * (CLAUDE.md §4). Platform staff only, by the global `user.role`.
 */
const tags = ["Superadmin"];
const superadminOnly = [requireAuth, requireRole("superadmin")];

/** A prefix's letters and digits, uppercase: how a typed number is matched against it. */
const prefixCore = (prefix: string) => prefix.toUpperCase().replace(/[^A-Z0-9]/g, "");
const overlap = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** Matches the `number_series_prefix_shape` CHECK. */
const prefixSchema = z.string().trim().regex(/^[A-Z0-9/-]{1,12}$/i, "Letters, digits, / or -, at most 12");

/** What a facility is, as given at onboarding and corrected after it. */
const detailsSchema = z.object({
  name: facilityNameSchema,
  /** Kenya Master Health Facility List code. */
  kmhfrCode: z.string().trim().regex(/^[0-9A-Z-]{1,20}$/i, "A KMHFR facility code"),
  kephLevel: z.number().int().min(1).max(6),
  county: z.string().trim().min(2).max(100),
});

export const CreateFacilitySchema = z.object({
  ...detailsSchema.shape,
  county: detailsSchema.shape.county.optional(),
  /**
   * The facility's own prefixes, and where to continue counting from when it
   * moves from a paper register (SCHEMA.md §6).
   */
  numbering: z.object({
    outpatientPrefix: prefixSchema.default("OP"),
    inpatientPrefix: prefixSchema.default("IP"),
    nextOutpatientNumber: z.number().int().min(1).max(100_000_000).default(1),
    nextInpatientNumber: z.number().int().min(1).max(100_000_000).default(1),
    /** The pre-printed numbers given on paper while the system is down, which the API never issues. */
    paperNumberPrefix: prefixSchema.default("PO"),
  }).default({
    outpatientPrefix: "OP",
    inpatientPrefix: "IP",
    nextOutpatientNumber: 1,
    nextInpatientNumber: 1,
    paperNumberPrefix: "PO",
  }).refine(
    // Told apart however typed: a paper number is matched by its letters and digits alone. Nor may
    // one begin the other: paper number 12 under P1 would be P10012, as OP number 10012 under P is.
    n => ![n.outpatientPrefix, n.inpatientPrefix].some(p => overlap(prefixCore(p), prefixCore(n.paperNumberPrefix))),
    { message: "The paper numbers' prefix must differ from the OP and IP prefixes, and neither may begin the other", path: ["paperNumberPrefix"] },
  ).refine(
    // The OP and IP numbers share one key: under P and P1, OP number 10012 and IP number 12 are both P10012.
    n => !overlap(prefixCore(n.outpatientPrefix), prefixCore(n.inpatientPrefix)),
    { message: "The OP and IP prefixes must differ, and neither may begin the other", path: ["inpatientPrefix"] },
  ),
  /** The first facility admin, who is emailed an invitation. */
  admin: z.object({
    name: personNameSchema,
    email: z.email().max(254),
  }),
});

/** Only the fields to correct; a null county takes it off. */
const CorrectFacilityBodySchema = z
  .strictObject({ ...detailsSchema.shape, county: detailsSchema.shape.county.nullable() })
  .partial()
  .refine(b => Object.values(b).some(value => value !== undefined), { message: "Give at least one field to correct" });

const FirstAdminBodySchema = z.strictObject({
  name: personNameSchema,
  email: z.email().max(254),
});

/** A first admin invited who has not joined: whom, and until when their link works. */
const AwaitedAdminSchema = z.object({
  name: z.string(),
  email: z.string(),
  expiresAt: z.string(),
});

/** Matches the `facilities_sms_sender_id_shape` CHECK: an alphanumeric sender is at most 11 characters. */
const SmsSenderBodySchema = z.strictObject({
  senderId: z.string().trim().regex(/^[A-Z0-9][A-Z0-9 ]{0,10}$/i, "At most 11 letters, digits or spaces").nullable(),
});

const FacilitySummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kmhfrCode: z.string(),
  kephLevel: z.number().int(),
  county: z.string().nullable(),
  status: z.enum(["active", "suspended"]),
  createdAt: z.string(),
});

export const createFacility = createRoute({
  tags,
  method: "post",
  path: "/superadmin/facilities",
  summary: "Onboard a facility",
  description:
    "Creates the facility, registers its outpatient and inpatient number "
    + "series, and invites its first facility admin, in one transaction. The "
    + "invitation email is sent by the outbox once it commits.",
  middleware: superadminOnly,
  request: { body: jsonContentRequired(CreateFacilitySchema, "The facility and its first admin") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(
      FacilitySummarySchema.extend({ adminInvitationId: z.uuid() }),
      "Onboarded",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("A facility with that KMHFR code already exists"),
      "Duplicate KMHFR code",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(CreateFacilitySchema), "Invalid request"),
  },
});

export const listFacilities = createRoute({
  tags,
  method: "get",
  path: "/superadmin/facilities",
  summary: "Every facility",
  middleware: superadminOnly,
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.object({
        facilities: z.array(FacilitySummarySchema.extend({
          /** The latest invitation of its first admin, while nobody has joined; null once anybody has. */
          awaitedAdmin: AwaitedAdminSchema.nullable(),
        })),
      }),
      "Facilities, by name",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
  },
});

export const correctFacility = createRoute({
  tags,
  method: "patch",
  path: "/superadmin/facilities/{id}",
  summary: "Correct a facility's name, KMHFR code, level or county",
  description:
    "For what was typed wrong at onboarding, or has changed since. Only the "
    + "fields sent are changed. A document already issued keeps what it was "
    + "issued with; the next one prints the correction. Audited in the "
    + "facility's log, with the old and new values.",
  middleware: superadminOnly,
  request: {
    params: z.object({ id: z.uuid() }),
    body: jsonContentRequired(CorrectFacilityBodySchema, "What to correct"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(FacilitySummarySchema, "Corrected"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(createMessageObjectSchema("Not Found"), "No such facility"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("A facility with that KMHFR code already exists"),
      "Duplicate KMHFR code",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(CorrectFacilityBodySchema), "Invalid request"),
  },
});

export const inviteFirstAdmin = createRoute({
  tags,
  method: "post",
  path: "/superadmin/facilities/{id}/admin-invitation",
  summary: "Invite a facility's first admin again",
  description:
    "For a first invitation that never arrived or has lapsed, to the same "
    + "address or a corrected one. The earlier invitation is withdrawn, so "
    + "only the newest link works. Refused once anybody has joined: the "
    + "facility's own admins invite from then on. Audited in its log.",
  middleware: [...superadminOnly, rateLimits.invitationsSent()],
  request: {
    params: z.object({ id: z.uuid() }),
    body: jsonContentRequired(FirstAdminBodySchema, "Who"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(AwaitedAdminSchema, "Invited; the email follows"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(createMessageObjectSchema("Not Found"), "No such facility"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.object({ message: z.string(), code: z.enum(["admin_joined", "facility_suspended"]) }),
      "Somebody has joined, or the facility is suspended",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(FirstAdminBodySchema), "Invalid request"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      z.object({ message: z.string(), retryAfterSeconds: z.number().int().positive() }),
      "Too many invitations",
    ),
  },
});

export const setSmsSender = createRoute({
  tags,
  method: "put",
  path: "/superadmin/facilities/{id}/sms-sender",
  summary: "Set a facility's SMS sender",
  description:
    "The sender name its reminders go out under, once Africa's Talking has "
    + "registered it on the platform's account; null for the account's default. "
    + "Audited in the facility's log.",
  middleware: superadminOnly,
  request: {
    params: z.object({ id: z.uuid() }),
    body: jsonContentRequired(SmsSenderBodySchema, "The sender"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ id: z.uuid(), smsSenderId: z.string().nullable() }), "Set"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(createMessageObjectSchema("Not Found"), "No such facility"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SmsSenderBodySchema), "Invalid request"),
  },
});

/** The longest export: a year, so four quarters' reviews fit in one. */
export const EXPORT_MAX_DAYS = 366;

export const SignInEventsQuerySchema = z
  .object({
    /** The first and last Nairobi dates the export covers, both included. */
    from: z.iso.date(),
    to: z.iso.date(),
  })
  .refine(q => q.from <= q.to, { message: "The first date comes before the last", path: ["to"] })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < EXPORT_MAX_DAYS, { message: `At most ${EXPORT_MAX_DAYS} days`, path: ["to"] });

export const exportSignInEvents = createRoute({
  tags,
  method: "get",
  path: "/superadmin/sign-in-events",
  summary: "Export the sign-in log",
  description:
    "Every sign-in, failed attempt, lock and change to how someone signs in, "
    + "between two Nairobi dates, as CSV, for the quarterly review "
    + "(regulation 12). The export is recorded in the log before any of it "
    + "is read, is sent a page at a time, and is limited to ten an hour per "
    + "member of Brixa support. A download that ends unfinished was cut off: "
    + "ask for it again.",
  middleware: [...superadminOnly, rateLimits.signInLogExport()],
  request: { query: SignInEventsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: {
      content: { "text/csv": { schema: z.string() } },
      description: "The log, oldest first",
    },
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SignInEventsQuerySchema), "Not a range of dates"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      z.object({ message: z.string(), retryAfterSeconds: z.number().int().positive() }),
      "Too many exports",
    ),
  },
});

export const TwoFactorResetBodySchema = z.strictObject({
  email: z.email().max(254),
  /** How who they are was checked, in a sentence: kept with the reset. */
  reason: z.string().trim().min(10).max(500).regex(ONE_LINE, "One line, without control characters"),
});

export const resetTwoFactor = createRoute({
  tags,
  method: "post",
  path: "/superadmin/two-factor-resets",
  summary: "Reset someone's two-step sign-in",
  description:
    "For someone who has lost both their phone and their backup codes, once "
    + "Brixa support has checked who they are. Their authenticator and backup "
    + "codes are removed and every session ends; signing in next, they set up "
    + "an authenticator again. Recorded in the sign-in log with the reason, "
    + "and emailed to them. Never one's own. Refused while the person is "
    + "changing their own two-step sign-in, to be tried again.",
  middleware: superadminOnly,
  request: { body: jsonContentRequired(TwoFactorResetBodySchema, "Whose, and how they were checked") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ userId: z.string() }), "Reset"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not platform staff"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(createMessageObjectSchema("No account with that email"), "No such account"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      z.object({ message: z.string(), code: z.enum(["own_account", "TWO_FACTOR_CHANGE_UNDER_WAY"]) }),
      "One's own, or a change to it under way",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(TwoFactorResetBodySchema), "Invalid request"),
  },
});

export type CreateFacilityRoute = typeof createFacility;
export type ListFacilitiesRoute = typeof listFacilities;
export type CorrectFacilityRoute = typeof correctFacility;
export type InviteFirstAdminRoute = typeof inviteFirstAdmin;
export type SetSmsSenderRoute = typeof setSmsSender;
export type ExportSignInEventsRoute = typeof exportSignInEvents;
export type ResetTwoFactorRoute = typeof resetTwoFactor;
