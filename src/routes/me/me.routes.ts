import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent } from "stoker/openapi/helpers";

import { unauthorizedSchema } from "@/lib/constants";
import { MEMBERSHIP_ROLES } from "@/lib/roles";
import { STAND_IN_ROLES } from "@/lib/stand-ins";
import { requireAuth } from "@/middlewares/auth";

const tags = ["Me"];

const MembershipRoleSchema = z.enum(MEMBERSHIP_ROLES);

export const MyFacilitySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.enum(["active", "suspended"]),
  /** Its logo, to show beside its name (`GET /facility/images/{id}`); null when it has none. */
  logoId: z.uuid().nullable(),
  /** The membership itself: how the API names this person in what it returns, such as who is serving a queue entry. */
  membershipId: z.uuid(),
  roles: z.array(MembershipRoleSchema),
  /** Whose decisions this person makes here today as a stand-in, and until when (gap 47): they see Approvals. */
  standingIn: z.array(z.object({ forRole: z.enum(STAND_IN_ROLES), endsOn: z.string() })),
});

export const listMyFacilities = createRoute({
  tags,
  method: "get",
  path: "/me/facilities",
  summary: "Facilities I can work in",
  description:
    "The facility picker. Lists the signed-in user's active memberships, one "
    + "per facility, with the roles held there. A user with one membership goes "
    + "straight in; a user with several picks one and sends its id in the "
    + "X-Facility-Id header on every tenant request. Suspended facilities are "
    + "listed so the user can see why they are locked out; a suspended one's "
    + "logo, like the rest of it, cannot be read.",
  middleware: [requireAuth] as const,
  responses: {
    [HttpStatusCodes.OK]: jsonContent(
      z.object({ facilities: z.array(MyFacilitySchema) }),
      "Active memberships, by facility name",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  },
});

export type ListMyFacilitiesRoute = typeof listMyFacilities;
