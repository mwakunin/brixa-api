import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { DOCUMENT_READERS } from "@/lib/documents";
import { PAYMENT_REVERSAL_REASONS } from "@/lib/payment-reversals";
import { ONE_LINE, rejectBodySchema, rejectionSchema } from "@/lib/validation";
import { requireApprover, requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { BILLERS, FINANCE } from "@/routes/invoices/invoices.routes";
import { PaymentPatientSchema } from "@/routes/payments/payments.routes";

/**
 * Asking for a payment to be reversed (gap 54, SCHEMA.md §7.4). Anyone who
 * handles bills asks; finance or the in-charge decides, never the asker nor
 * whoever took the payment. Approving reverses it at once.
 */
const tags = ["Payments"];

const billersOnly = requireMembershipRole(...BILLERS);
const deciders = requireApprover("payment_reversal", ...FINANCE);
const readersOnly = requireMembershipRole(...DOCUMENT_READERS.receipt);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });
const StatusSchema = z.enum(["pending", "approved", "rejected", "withdrawn"]);

const ReversalSchema = z.object({
  id: z.uuid(),
  paymentId: z.uuid(),
  /** The payment, as its receipt says it. */
  receiptNumber: z.string(),
  amountCents: z.number().int(),
  method: z.enum(["cash", "card", "bank", "mpesa_c2b", "mpesa_stk"]),
  reference: z.string().nullable(),
  receivedAt: z.string(),
  /** Who took it, with their name; null for M-Pesa the system matched by itself. */
  receivedBy: z.uuid().nullable(),
  receivedByName: z.string().nullable(),
  patient: PaymentPatientSchema,
  reason: z.enum(PAYMENT_REVERSAL_REASONS),
  note: z.string().nullable(),
  status: StatusSchema,
  /** Memberships, with their people's names. */
  requestedBy: z.uuid(),
  requestedByName: z.string().nullable(),
  requestedAt: z.string(),
  decidedBy: z.uuid().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Why a second person rejected it, shown to the asker; null unless rejected. */
  ...rejectionSchema,
});

const RequestBodySchema = z.strictObject({
  /** One press: the payment went to the wrong patient, was the wrong amount, was recorded twice, or `other`. */
  reason: z.enum(PAYMENT_REVERSAL_REASONS),
  /** Needed for `other`; allowed with any. */
  note: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line").optional(),
}).refine(b => b.reason !== "other" || b.note !== undefined, { message: "Say why, for other", path: ["note"] });

const decisionResponses = {
  [HttpStatusCodes.OK]: jsonContent(ReversalSchema, "Decided"),
  [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
  [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a request id"),
  ...tenantResponses,
};

export const requestReversal = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/reversals",
  summary: "Ask to reverse a payment",
  description: "By anyone who handles bills, the one who took it too. One request waits on a payment at a time; refused while a refund out of it stands. Takes effect when a finance manager or the facility admin approves it.",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(RequestBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ReversalSchema, "Asked for"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RequestBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

const ListQuerySchema = z.object({
  status: StatusSchema.optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export const listReversals = createRoute({
  tags,
  method: "get",
  path: "/payment-reversals",
  summary: "Requests to reverse payments, newest first",
  description: "`?status=pending` is the approver's queue. Each names the payment, its patient, who took it, and who asked and decided. 100 a page, `?offset=` for older. Audited.",
  middleware: [readersOnly] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ reversals: z.array(ReversalSchema) }), "Requests"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Unknown filter"),
    ...tenantResponses,
  },
});

export const approveReversal = createRoute({
  tags,
  method: "post",
  path: "/payment-reversals/{id}/approve",
  summary: "Approve reversing a payment",
  description: "Reverses it now, as `/payments/{id}/reverse` does, with the request's reason: not by the asker, nor by whoever took it.",
  middleware: [deciders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: decisionResponses,
});

export const rejectReversal = createRoute({
  tags,
  method: "post",
  path: "/payment-reversals/{id}/reject",
  summary: "Reject reversing a payment",
  description: "Not by the asker, nor by whoever took it, with why: one of four reasons, `other` with a note. The asker sees it.",
  middleware: [deciders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(rejectBodySchema, "Why") },
  responses: {
    ...decisionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(rejectBodySchema), "Not a request id, or no reason"),
  },
});

export const withdrawReversal = createRoute({
  tags,
  method: "post",
  path: "/payment-reversals/{id}/withdraw",
  summary: "Withdraw your request to reverse a payment",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: decisionResponses,
});

export type RequestReversalRoute = typeof requestReversal;
export type ListReversalsRoute = typeof listReversals;
export type ApproveReversalRoute = typeof approveReversal;
export type RejectReversalRoute = typeof rejectReversal;
export type WithdrawReversalRoute = typeof withdrawReversal;
