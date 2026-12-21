import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { DOCUMENT_READERS } from "@/lib/documents";
import { ONE_LINE, rejectBodySchema, rejectionSchema } from "@/lib/validation";
import { requireApprover, requireMembershipRole, requireRoleOrStandIn } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { BILLERS, FINANCE } from "@/routes/invoices/invoices.routes";
import { CASHIERS } from "@/routes/shifts/shifts.routes";

/**
 * Refunds (SCHEMA.md §7.4). A biller asks; the finance manager or the
 * facility admin approves, never the one who asked; a cashier pays it out,
 * numbered and printed then (decided 2026-11-06).
 */
const tags = ["Refunds"];

const billersOnly = requireMembershipRole(...BILLERS);
const financeOnly = requireMembershipRole(...FINANCE);
const refundDeciders = requireApprover("refund", ...FINANCE);
const cashiersOnly = requireMembershipRole(...CASHIERS);
/**
 * A cashier releases their own payout; finance, or the in-charge standing in,
 * anyone's. A release is not a decision on the refund: it keeps no stand-in
 * act, which is the refund's approval in Approvals.
 */
const releasers = requireRoleOrStandIn(...CASHIERS);
const readersOnly = requireMembershipRole(...DOCUMENT_READERS.refund);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });
const StatusSchema = z.enum(["pending", "approved", "rejected", "withdrawn"]);
const MethodSchema = z.enum(["cash", "card", "bank", "mpesa"]);
const ReasonSchema = z.object({ reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line") });

const RefundSchema = z.object({
  id: z.uuid(),
  paymentId: z.uuid(),
  /** The receipt of the payment it returns. */
  receiptNumber: z.string(),
  /** The patient refunded, with their outpatient number; none on a payer's account. */
  patient: z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }).nullable(),
  /** Its own document (to print, `/documents/{id}/pdf`) and number, once paid out. */
  documentId: z.uuid().nullable(),
  number: z.string().nullable(),
  amountCents: z.number().int(),
  reason: z.string(),
  status: StatusSchema,
  /** Memberships, with their people's names. */
  requestedBy: z.uuid(),
  requestedByName: z.string().nullable(),
  requestedAt: z.string(),
  decidedBy: z.uuid().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** The cashier paying it out by M-Pesa or bank, and since when: only they record it. Kept once paid out. */
  payoutStartedBy: z.uuid().nullable(),
  payoutStartedByName: z.string().nullable(),
  payoutStartedAt: z.string().nullable(),
  /** Why a second person rejected it, shown to the asker; null unless rejected. */
  ...rejectionSchema,
  paidBy: z.uuid().nullable(),
  paidByName: z.string().nullable(),
  paidAt: z.string().nullable(),
  method: MethodSchema.nullable(),
  reference: z.string().nullable(),
  reversedAt: z.string().nullable(),
  reversalReason: z.string().nullable(),
});

const RequestBodySchema = z.object({
  /** Whole shillings, in cents. Defaults to all the payment has left. */
  amountCents: z.number().int().positive().max(2_000_000_000).refine(c => c % 100 === 0, "Whole shillings only").optional(),
  reason: ReasonSchema.shape.reason,
});

const PayBodySchema = z.object({
  method: MethodSchema,
  /** The card slip's, bank transfer's or M-Pesa transaction's reference; required for those, refused for cash. */
  reference: z.string().trim().min(3).max(40).regex(/^[\w /-]+$/, "Letters, digits, spaces, / and -").optional(),
}).refine(b => (b.method === "cash") === (b.reference === undefined), {
  message: "Card, bank and M-Pesa refunds need a reference; cash has none",
  path: ["reference"],
});

const actionResponses = {
  [HttpStatusCodes.OK]: jsonContent(RefundSchema, "Done"),
  [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
  [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a refund id"),
  ...tenantResponses,
};

export const requestRefund = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/refunds",
  summary: "Ask to refund a payment's unused credit",
  description: "By default all it has left. Takes effect when a finance manager or the facility admin approves it.",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(RequestBodySchema, "The refund") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(RefundSchema, "Asked for"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RequestBodySchema), "Invalid refund"),
    ...tenantResponses,
  },
});

const ListQuerySchema = z.object({
  status: StatusSchema.optional(),
  /** `true`: approved, not yet paid out, not reversed. */
  toPay: z.enum(["true"]).optional(),
});

export const listRefunds = createRoute({
  tags,
  method: "get",
  path: "/refunds",
  summary: "Refunds, newest first",
  description: "`?status=pending` is the approver's queue; `?toPay=true` is the cashier's. At most 100. Audited.",
  middleware: [readersOnly] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ refunds: z.array(RefundSchema) }), "Refunds"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Unknown filter"),
    ...tenantResponses,
  },
});

export const approveRefund = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/approve",
  summary: "Approve a refund",
  description: "By someone other than the requester. Holds its share of the payment from now on.",
  middleware: [refundDeciders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: actionResponses,
});

export const rejectRefund = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/reject",
  summary: "Reject a refund",
  description: "By someone other than the requester, with why: one of four reasons, `other` with a note. The requester sees it.",
  middleware: [refundDeciders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(rejectBodySchema, "Why") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(rejectBodySchema), "Not a refund id, or no reason"),
  },
});

export const withdrawRefund = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/withdraw",
  summary: "Withdraw a refund you asked for",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: actionResponses,
});

export const startPayout = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/start-payout",
  summary: "Start paying out an approved refund by M-Pesa or bank",
  description: "Before the money moves. From then only I record it, nobody else starts or pays it out, finance does not reverse it, and my shift does not close, until I record it or it is released. Starting one already mine changes nothing.",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: actionResponses,
});

const ReleaseBodySchema = z.object({
  /** Needed to release another cashier's payout. */
  reason: ReasonSchema.shape.reason.optional(),
});

export const releasePayout = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/release-payout",
  summary: "Release a refund payout started and not recorded",
  description: "By the cashier who started it; or by finance or the in-charge, with a reason. Anyone may then pay it out, or finance reverse it.",
  middleware: [releasers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReleaseBodySchema, "Why, for another's") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReleaseBodySchema), "Invalid request"),
  },
});

export const payRefund = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/pay",
  summary: "Pay out an approved refund",
  description: "Numbered and printed now. Cash and card need my open shift; cash comes out of its drawer. M-Pesa and bank need the payout started by me first; a payout another cashier started is theirs.",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(PayBodySchema, "How it was paid") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(PayBodySchema), "Invalid payout"),
  },
});

export const reverseRefund = createRoute({
  tags,
  method: "post",
  path: "/refunds/{id}/reverse",
  summary: "Cancel an approved refund, or reverse one paid out in error",
  description: "Its amount returns to the payment's credit; a paid one's document is voided. Not by whoever paid it out, and not while a payout is started: release it first.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReasonSchema, "Why") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReasonSchema), "Invalid request"),
  },
});

export type RequestRefundRoute = typeof requestRefund;
export type ListRefundsRoute = typeof listRefunds;
export type ApproveRefundRoute = typeof approveRefund;
export type RejectRefundRoute = typeof rejectRefund;
export type WithdrawRefundRoute = typeof withdrawRefund;
export type PayRefundRoute = typeof payRefund;
export type StartPayoutRoute = typeof startPayout;
export type ReleasePayoutRoute = typeof releasePayout;
export type ReverseRefundRoute = typeof reverseRefund;
