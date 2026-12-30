import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { badRequestSchema, forbiddenSchema, notFoundSchema, unauthorizedSchema } from "@/lib/constants";
import { FACILITY_IMAGE_KINDS, FACILITY_IMAGE_MAX_BYTES } from "@/lib/facility-images";
import { normalizePhone } from "@/lib/phone";
import { ONE_LINE } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { MyFacilitySchema } from "@/routes/me/me.routes";

const tags = ["Facility"];

/**
 * The header every tenant route takes. Declared on the route so the OpenAPI
 * document says how to address a facility.
 */
export const facilityHeaders = z.object({
  "x-facility-id": z.uuid().openapi({ description: "The facility this request acts in" }),
  "idempotency-key": z.string().optional().openapi({
    description:
      "On a write: a key made once per action (8 to 200 letters, digits, or . _ : -) and sent again with any retry. "
      + "A repeat is answered with the first answer (`Idempotent-Replayed: true`) and not done again; a key sent with another request is refused "
      + "(`idempotency_key_reused`). A refused write keeps nothing, so its retry runs afresh. Keys are kept a day.",
  }),
});

/**
 * The responses `withFacility` itself can produce, shared by tenant routes.
 * Their 404 is also the route's own when what the request names (in its path,
 * query or body) is not there, or not the caller's to see: one description
 * serves both.
 */
export const tenantResponses = {
  [HttpStatusCodes.BAD_REQUEST]: jsonContent(badRequestSchema, "No facility named"),
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Facility suspended, or role not allowed"),
  [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "Not found, or not yours: the facility, a membership there, or what the request names, in its path, query or body (a `patientId`, for one)"),
  [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(
    z.union([z.object({ message: z.string(), code: z.literal("try_again") }), z.object({ message: z.string() })]),
    "Nothing was done: the write met another changing the same records (`try_again`, `lib/on-error.ts`), or the API is still starting. "
    + "Send it again after `Retry-After`, with the same Idempotency-Key",
  ),
};

/**
 * A tenant write's 409 where the route declares none of its own: an
 * Idempotency-Key already used for another request (`middlewares/tenant.ts`).
 */
export const KeyReusedSchema = z.object({ message: z.string(), code: z.literal("idempotency_key_reused") });

export const keyReused = {
  [HttpStatusCodes.CONFLICT]: jsonContent(KeyReusedSchema, "An Idempotency-Key already used for another request (`idempotency_key_reused`)"),
};

/**
 * A tenant write's 422 where the route validates nothing of its own: a
 * malformed Idempotency-Key, refused before the route runs (`middlewares/tenant.ts`).
 */
export const keyMalformed = {
  [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(facilityHeaders), "A malformed Idempotency-Key"),
};

/** As `tenantResponses`, for a route behind `requireClinicalRole`: a lapsed licence answers 403 with a code. */
export const clinicalResponses = {
  ...tenantResponses,
  [HttpStatusCodes.FORBIDDEN]: jsonContent(
    z.union([z.object({ message: z.string(), code: z.literal("licence_expired") }), forbiddenSchema]),
    "Facility suspended, role not allowed, or a lapsed licence (`licence_expired`)",
  ),
};

const FacilitySchema = MyFacilitySchema.extend({
  kmhfrCode: z.string(),
  kephLevel: z.number().int(),
  county: z.string().nullable(),
  /** The number appointment reminders tell patients to call. */
  phone: z.string().nullable(),
  /** One line, printed under the name at the head of every document it issues. */
  address: z.string().nullable(),
  /** The sender its SMS go out under; null for the platform account's default. */
  smsSenderId: z.string().nullable(),
  /** The prefix of the pre-printed numbers given on paper while the system is down: PO0001 onwards. */
  paperNumberPrefix: z.string(),
  /** Its letterhead, printed across the top of every document it issues; null when it has none. */
  letterheadId: z.uuid().nullable(),
});

const UpdateBodySchema = z.strictObject({
  phone: z.string().trim().max(30).refine(v => normalizePhone(v) !== null, "Not a phone number we recognise").nullable().optional(),
  address: z.string().trim().min(1).max(200).regex(ONE_LINE, "One line").nullable().optional(),
}).refine(b => b.phone !== undefined || b.address !== undefined, "Give the phone, the address, or both");

export const getFacility = createRoute({
  tags,
  method: "get",
  path: "/facility",
  summary: "The facility I am working in",
  description:
    "The facility named by X-Facility-Id, with the caller's roles there. "
    + "Open to every member: `withFacility` has already refused anyone without "
    + "an active membership.",
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(FacilitySchema, "The facility and my roles there"),
    ...tenantResponses,
  },
});

export const updateFacility = createRoute({
  tags,
  method: "patch",
  path: "/facility",
  summary: "Change the facility's details",
  description:
    "The phone number appointment reminders tell patients to call, and the address printed at the head of every document issued from now on. "
    + "Either or both; null clears one. Facility admin only; audited with the old and new.",
  middleware: [requireMembershipRole("facility_admin")] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(UpdateBodySchema, "The change") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(FacilitySchema, "Changed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(UpdateBodySchema), "Invalid change"),
    ...keyReused,
    ...tenantResponses,
  },
});

/** A file as JSON carries it. The most characters are the most bytes, a little over; the bytes themselves are counted after. */
const FileSchema = z.base64().min(1).max(Math.ceil(FACILITY_IMAGE_MAX_BYTES / 3) * 4 + 4).openapi({ description: "A PNG or JPEG picture, in base64, at most 5 MB" });
const ImageParamsSchema = z.object({ kind: z.enum(FACILITY_IMAGE_KINDS) });
const ImageBodySchema = z.strictObject({ file: FileSchema.nullable() });
const SampleBodySchema = z.strictObject({ file: FileSchema });
const ImageRefusedSchema = z.object({ message: z.string(), code: z.enum(["not_a_picture", "too_large", "too_small", "not_a_letterhead"]) });
const pdfOf = (description: string) => ({ content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } }, description });

export const setFacilityImage = createRoute({
  tags,
  method: "put",
  path: "/facility/images/{kind}",
  summary: "Set the facility's logo or letterhead",
  description:
    "The logo shows beside the facility's name in the staff app, and at the head of what it prints when it has no letterhead. "
    + "The letterhead, a wide strip, runs across the top of every document issued from now on; one issued before prints as it did. "
    + "The picture is drawn afresh: nothing else in the file is kept. Null takes it off. Facility admin only; audited.",
  middleware: [requireMembershipRole("facility_admin")] as const,
  request: { headers: facilityHeaders, params: ImageParamsSchema, body: jsonContentRequired(ImageBodySchema, "The picture, or null") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(FacilitySchema, "Set"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([ImageRefusedSchema, KeyReusedSchema]), "Not a picture that can be used, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ImageBodySchema), "Not base64, or too long"),
    ...tenantResponses,
  },
});

export const sampleFacilityImage = createRoute({
  tags,
  method: "post",
  path: "/facility/images/{kind}/sample",
  summary: "See how a logo or letterhead would print",
  description: "A made-up receipt with this picture at its head, marked SAMPLE. Nothing is kept, so an Idempotency-Key is ignored.",
  middleware: [requireMembershipRole("facility_admin")] as const,
  request: { headers: facilityHeaders, params: ImageParamsSchema, body: jsonContentRequired(SampleBodySchema, "The picture") },
  responses: {
    [HttpStatusCodes.OK]: pdfOf("The sample, as a PDF"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([ImageRefusedSchema, KeyReusedSchema]), "Not a picture that can be used, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SampleBodySchema), "Not base64, or too long"),
    ...tenantResponses,
  },
});

const ImageIdParamsSchema = z.object({ id: z.uuid() });

export const getFacilityImage = createRoute({
  tags,
  method: "get",
  path: "/facility/images/{id}",
  summary: "A logo or letterhead of the facility",
  description: "The picture itself. Open to every member; it holds nothing of a patient's, and never changes under its id.",
  request: { headers: facilityHeaders, params: ImageIdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: {
      content: { "image/png": { schema: z.string().openapi({ format: "binary" }) }, "image/jpeg": { schema: z.string().openapi({ format: "binary" }) } },
      description: "The picture",
    },
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ImageIdParamsSchema), "Not an id"),
    ...tenantResponses,
  },
});

export type SetFacilityImageRoute = typeof setFacilityImage;
export type SampleFacilityImageRoute = typeof sampleFacilityImage;
export type GetFacilityImageRoute = typeof getFacilityImage;
export type GetFacilityRoute = typeof getFacility;
export type UpdateFacilityRoute = typeof updateFacility;
