import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { CASHIER_ROLES } from "@/lib/payments";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * Cashier shifts (SCHEMA.md §7.4). Cash and card are taken inside the
 * cashier's own open shift; at close they declare the cash counted, and the
 * expected cash and variance are derived.
 */
const tags = ["Cashier shifts"];

/** Who takes money at the counter. */
export const CASHIERS = CASHIER_ROLES;
/** Who reviews shifts. */
const REVIEWERS = ["finance_manager", "facility_admin", "auditor"] as const;

const cashiersOnly = requireMembershipRole(...CASHIERS);
const reviewersOnly = requireMembershipRole(...REVIEWERS);
const cashiersOrReviewers = requireMembershipRole(...CASHIERS, "auditor");

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });
const WholeShillings = z.number().int().min(0).max(2_000_000_000).refine(c => c % 100 === 0, "Whole shillings only");

export const ShiftSchema = z.object({
  id: z.uuid(),
  /** The cashier's membership, and their name. */
  cashierId: z.uuid(),
  cashierName: z.string().nullable(),
  openedAt: z.string(),
  openingFloatCents: z.number().int(),
  closedAt: z.string().nullable(),
  declaredCashCents: z.number().int().nullable(),
  /**
   * Who counted the drawer and closed it, a membership, and their name: the
   * cashier, or finance or the facility admin once the cashier's access had
   * ended. Null while open.
   */
  closedBy: z.uuid().nullable(),
  closedByName: z.string().nullable(),
  cashCents: z.number().int(),
  cardCents: z.number().int(),
  paymentCount: z.number().int(),
  /** Refunds paid out from this shift, less any reversed. */
  cashRefundsCents: z.number().int(),
  cardRefundsCents: z.number().int(),
  refundCount: z.number().int(),
  /** The float plus cash taken, less cash refunded. */
  expectedCashCents: z.number().int(),
  /** Declared less expected, once closed: negative is a shortage. */
  varianceCents: z.number().int().nullable(),
});

export const openShift = createRoute({
  tags,
  method: "post",
  path: "/cashier-shifts",
  summary: "Open my shift",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(z.object({ openingFloatCents: WholeShillings }), "The float in the drawer") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ShiftSchema, "Opened"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "A shift is already open"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(z.object({ openingFloatCents: WholeShillings })), "Invalid float"),
    ...tenantResponses,
  },
});

export const currentShift = createRoute({
  tags,
  method: "get",
  path: "/cashier-shifts/current",
  summary: "My open shift, if any",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ shift: ShiftSchema.nullable() }), "The open shift, or null"),
    ...tenantResponses,
  },
});

const ListQuerySchema = z.object({
  /** Only the shifts still open whose cashier's access has ended, or who no longer takes money, oldest first, all of them. */
  leftOpen: z.enum(["true"]).optional(),
});

export const listShifts = createRoute({
  tags,
  method: "get",
  path: "/cashier-shifts",
  summary: "Recent shifts, newest first",
  description: "At most 50, for finance to review. With `leftOpen=true`, every shift still open whose "
    + "cashier's access has ended, or who no longer holds a role that takes money: a drawer for "
    + "finance or the facility admin to count and close.",
  middleware: [reviewersOnly] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ shifts: z.array(ShiftSchema) }), "Shifts"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Unknown filter"),
    ...tenantResponses,
  },
});

export const getShift = createRoute({
  tags,
  method: "get",
  path: "/cashier-shifts/{id}",
  summary: "A shift and its takings",
  description: "A cashier sees their own; finance and auditors see any.",
  middleware: [cashiersOrReviewers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(ShiftSchema, "The shift"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a shift id"),
    ...tenantResponses,
  },
});

const CloseBodySchema = z.object({ declaredCashCents: WholeShillings });

export const closeShift = createRoute({
  tags,
  method: "post",
  path: "/cashier-shifts/{id}/close",
  summary: "Close a shift",
  description: "With the cash counted in the drawer. Answers with what was expected and the variance. "
    + "A cashier closes their own (`not_your_shift`). Once its cashier's access has ended, or they no "
    + "longer hold a role that takes money, the finance manager or the facility admin counts the drawer "
    + "and closes it, and is recorded as closing it; until then it is theirs (`cashier_still_here`). "
    + "Refunds the cashier "
    + "started paying out are finished or released first (`payout_held`, `cashier_payout_held`).",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(CloseBodySchema, "The cash counted") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(ShiftSchema, "Closed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(CloseBodySchema), "Invalid amount"),
    ...tenantResponses,
  },
});

export type OpenShiftRoute = typeof openShift;
export type CurrentShiftRoute = typeof currentShift;
export type ListShiftsRoute = typeof listShifts;
export type GetShiftRoute = typeof getShift;
export type CloseShiftRoute = typeof closeShift;
