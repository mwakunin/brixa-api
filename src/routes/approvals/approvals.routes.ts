import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import type { ApprovalType } from "@/lib/approvals";
import type { MembershipRole } from "@/lib/types";

import { APPROVAL_TYPES } from "@/lib/approvals";
import { addDays, businessDate } from "@/lib/dates";
import { STAND_IN_ROLES } from "@/lib/stand-ins";
import { SHORTFALL_APPROVERS } from "@/lib/transfers";
import { rejectionSchema } from "@/lib/validation";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { FINANCE } from "@/routes/invoices/invoices.routes";
import { PRICE_KEEPERS } from "@/routes/prices/prices.routes";

/**
 * Approvals (gaps 32 and 47, SCHEMA.md §7.4): one list of what a person may
 * decide, by their roles or as a stand-in, and what was decided.
 */
const tags = ["Approvals"];

/** Who decides each type: the roles its approve and reject routes take. */
export const DECIDERS: Record<ApprovalType, readonly MembershipRole[]> = {
  waiver: FINANCE,
  credit_note: FINANCE,
  write_off: FINANCE,
  adjustment_reversal: FINANCE,
  refund: FINANCE,
  payment_reversal: FINANCE,
  price_change: PRICE_KEEPERS,
  stock_adjustment: SHORTFALL_APPROVERS,
  break_glass: ["facility_admin"],
};

/** How far back the decided list reaches, in days. */
export const DECIDED_DAYS = 31;

const ApprovalSchema = z.object({
  type: z.enum(APPROVAL_TYPES),
  /** The request's id, as its own approve and reject routes take it. */
  id: z.uuid(),
  /** Memberships, with their people's names. */
  requestedBy: z.uuid(),
  requestedByName: z.string().nullable(),
  requestedAt: z.string(),
  /** None for prices, stock, or a payer's bill. */
  patient: z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }).nullable(),
  /** The adjustment, refund or payment; a stock adjustment's value, signed; none for prices or a break-glass. */
  amountCents: z.number().int().nullable(),
  /** The bill's or credit note's number, the receipt's, the price list's name, or the store's. */
  reference: z.string().nullable(),
  reason: z.string(),
  /** A break-glass is `reviewed`, not approved. */
  status: z.enum(["pending", "approved", "rejected", "reviewed"]),
  decidedBy: z.uuid().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Whose role the decider stood in for, when they did (gap 47). */
  standingIn: z.enum(STAND_IN_ROLES).nullable(),
  ...rejectionSchema,
}).openapi("Approval");

const QuerySchema = z.object({
  /** A Kenyan day: decisions from it on. A week back when not given; at most 31 days. */
  decidedSince: z.iso.date().optional(),
  /** How many of what waits to skip, for the next page. */
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
}).refine(q => !q.decidedSince || q.decidedSince >= addDays(businessDate(), -DECIDED_DAYS), {
  message: `At most ${DECIDED_DAYS} days back`,
  path: ["decidedSince"],
});

export const listApprovals = createRoute({
  tags,
  method: "get",
  path: "/approvals",
  summary: "What I may decide, and what was decided",
  description:
    "Every request of the types the caller decides, by role or as a stand-in today: waivers, credit notes, "
    + "write-offs and their reversals, refunds and payment reversals (finance, the in-charge); price changes "
    + "(the same); stock adjustments (finance, the in-charge), whose reason is their kind and any words; break-glass reviews (the in-charge). `waiting` "
    + "leaves out the caller's own requests, payments they took and their own break-glass; newest first, "
    + "200 at a time (`offset` for the next page). "
    + "`decided` is every decision since `decidedSince`, by anyone, latest first, 200 at most. `types` lists "
    + "the types the caller decides, with how many wait in all. 403 for someone who decides none. Audited.",
  request: { headers: facilityHeaders, query: QuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      types: z.array(z.object({ type: z.enum(APPROVAL_TYPES), waiting: z.number().int() })),
      waiting: z.array(ApprovalSchema),
      decided: z.array(ApprovalSchema),
    }), "Approvals"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(QuerySchema), "Not a day, or too far back"),
    ...tenantResponses,
  },
});

export type ListApprovalsRoute = typeof listApprovals;
