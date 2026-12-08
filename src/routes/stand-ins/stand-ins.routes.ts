import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { addDays, businessDate } from "@/lib/dates";
import { STAND_IN_MAX_DAYS, STAND_IN_ROLES } from "@/lib/stand-ins";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * Stand-ins (gap 47, SCHEMA.md §7.4): the facility admin names someone to
 * decide what finance or the in-charge decides in Approvals, from one day to
 * another, while they are away. Nothing else of theirs passes with it.
 */
const tags = ["Staff"];
const adminOnly = requireMembershipRole("facility_admin");

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });

const StandInSchema = z.object({
  id: z.uuid(),
  /** Who stands in: a membership, with the person's name. */
  membershipId: z.uuid(),
  name: z.string().nullable(),
  /** Whose decisions they make. */
  forRole: z.enum(STAND_IN_ROLES),
  /** Kenyan days, the last included. */
  startsOn: z.string(),
  endsOn: z.string(),
  /** Derived from today: ended early, past its last day, or lapsed (named before the member's access ended and they came back), is `ended`. */
  state: z.enum(["upcoming", "current", "ended"]),
  namedBy: z.uuid(),
  namedByName: z.string().nullable(),
  namedAt: z.string(),
  endedAt: z.string().nullable(),
  endedBy: z.uuid().nullable(),
  endedByName: z.string().nullable(),
}).openapi("StandIn");

const DaysSchema = z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() });

const NameBodySchema = z.strictObject({
  membershipId: z.uuid(),
  forRole: z.enum(STAND_IN_ROLES),
  ...DaysSchema.shape,
})
  .refine(b => b.startsOn >= businessDate(), { message: "Starts today or later", path: ["startsOn"] })
  .refine(b => b.endsOn >= b.startsOn, { message: "Ends on or after its first day", path: ["endsOn"] })
  .refine(b => b.endsOn <= addDays(b.startsOn, STAND_IN_MAX_DAYS - 1), {
    message: `At most ${STAND_IN_MAX_DAYS} days`,
    path: ["endsOn"],
    // A day that is not one is refused as such, and never reaches the arithmetic.
    when: payload => DaysSchema.safeParse(payload.value).success,
  });

export const listStandIns = createRoute({
  tags,
  method: "get",
  path: "/stand-ins",
  summary: "Who stands in, and for whom",
  description: "The latest named first, 200 at most, each upcoming, current or ended.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ standIns: z.array(StandInSchema) }), "Stand-ins"),
    ...tenantResponses,
  },
});

export const nameStandIn = createRoute({
  tags,
  method: "post",
  path: "/stand-ins",
  summary: "Name a stand-in",
  description:
    "Someone to decide, from `startsOn` to `endsOn` (at most 31 days, starting today or later), "
    + "everything a finance manager or the facility admin decides in Approvals: waivers, credit notes, "
    + "write-offs and their reversals, refunds, payment reversals, price changes, stock adjustments and "
    + "break-glass reviews. Never their own request. Not oneself, nor someone who holds the role already.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(NameBodySchema, "Who, for whom, and when") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(StandInSchema, "Named"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(NameBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const endStandIn = createRoute({
  tags,
  method: "post",
  path: "/stand-ins/{id}/end",
  summary: "End a stand-in early",
  description: "From now: what they decided stands.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(StandInSchema, "Ended"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Already ended"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a stand-in id"),
    ...tenantResponses,
  },
});

export type ListStandInsRoute = typeof listStandIns;
export type NameStandInRoute = typeof nameStandIn;
export type EndStandInRoute = typeof endStandIn;
