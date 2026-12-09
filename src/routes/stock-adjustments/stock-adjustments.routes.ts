import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { STOCK_READERS } from "@/lib/goods-received";
import { SHORTFALL_APPROVERS, TRANSFER_STAFF } from "@/lib/transfers";
import { ONE_LINE, rejectBodySchema, rejectionSchema } from "@/lib/validation";
import { requireApprover, requireMembershipRole, requireRoleOrStandIn } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * Write-offs, stock found and corrections: asked for by the stores' staff,
 * approved by the in-charge or the finance manager (board 14), never the
 * asker (rule 24). A batch moves only on approval.
 */
const tags = ["Stock adjustments"];
const staff = requireMembershipRole(...TRANSFER_STAFF);
const approvers = requireApprover("stock_adjustment", ...SHORTFALL_APPROVERS);
const readers = requireRoleOrStandIn(...STOCK_READERS);

const RefusalSchema = z.object({ message: z.string(), code: z.string(), line: z.number().optional() });
const IdParamsSchema = z.object({ id: z.uuid() });
const KINDS = ["expired", "damaged", "lost", "found", "correction", "other"] as const;
const STATUSES = ["pending", "approved", "rejected", "withdrawn"] as const;

const AdjustmentSchema = z.object({
  id: z.uuid(),
  storeId: z.uuid(),
  kind: z.enum(KINDS),
  reason: z.string().nullable(),
  status: z.enum(STATUSES),
  /** Memberships, with their people's names. */
  requestedBy: z.uuid(),
  requestedByName: z.string().nullable(),
  requestedAt: z.string(),
  decidedBy: z.uuid().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Why a second person rejected it, shown to the asker; null unless rejected. */
  ...rejectionSchema,
  /** Who saw a controlled drug written off (gap 46). */
  witnessId: z.uuid().nullable(),
  witnessName: z.string().nullable(),
  /** An approved write-off of expired or damaged stock: its disposal form, printed at `/documents/{id}/pdf` (gap 46). */
  disposalFormId: z.uuid().nullable(),
  /** Signed, at the batches' cost: below zero a loss. */
  valueCents: z.number(),
  lines: z.array(z.object({ batchId: z.uuid(), batchNumber: z.string().nullable(), expiresOn: z.string().nullable(), code: z.string(), name: z.string(), baseUnit: z.string(), quantity: z.number(), valueCents: z.number() })),
});

const RequestBodySchema = z.strictObject({
  storeId: z.uuid(),
  /** A write-off (`expired`, `damaged`, `lost`) takes stock off; `found` puts it on an existing batch; `correction` and `other` either. */
  kind: z.enum(KINDS),
  /** Needed for `other` alone (board 14). */
  reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line").optional(),
  /** Who saw it: another member, chosen from `GET /staff/names`. Needed when a controlled drug is taken off the shelf (gap 46). */
  witnessId: z.uuid().optional(),
  lines: z.array(z.strictObject({
    batchId: z.uuid(),
    /** In base units: below zero off the shelf, above zero onto it. */
    quantity: z.number().int().min(-100_000_000).max(100_000_000).refine(q => q !== 0, "Not zero"),
  })).min(1).max(200).refine(l => new Set(l.map(x => x.batchId.toLowerCase())).size === l.length, "Each batch once"),
}).refine(b => b.kind !== "other" || b.reason !== undefined, { message: "Say why", path: ["reason"] });

const ListQuerySchema = z.object({
  status: z.enum(STATUSES).optional(),
  storeId: z.uuid().optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const refusals = { [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as the store and batches are") };
const forbidden = {
  [HttpStatusCodes.FORBIDDEN]: jsonContent(
    z.union([z.object({ message: z.string(), code: z.literal("controlled_dispenser") }), z.object({ message: z.string() })]),
    "Role not allowed, or a controlled drug from anyone but a pharmacist with a pharmacy licence (`controlled_dispenser`)",
  ),
};

export const requestAdjustment = createRoute({
  tags,
  method: "post",
  path: "/stock-adjustments",
  summary: "Ask for a stock adjustment",
  description: "Naming batches and quantities; a reason for `other`, optional otherwise (board 14); `expired` only for batches past their date; a witness (`witnessId`) when a controlled drug is taken off the shelf (gap 46: `witness_needed`, `witness_is_actor`, `witness_not_found`). Nothing moves until it is approved.",
  middleware: [staff] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(RequestBodySchema, "The adjustment") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(AdjustmentSchema, "Asked for"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RequestBodySchema), "Invalid adjustment"),
    ...tenantResponses,
    ...forbidden,
  },
});

export const listAdjustments = createRoute({
  tags,
  method: "get",
  path: "/stock-adjustments",
  summary: "Stock adjustments",
  description: "Newest first, 50 a page. `?status=pending` is the approvers' list.",
  middleware: [readers] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ adjustments: z.array(AdjustmentSchema) }), "Adjustments"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Invalid filter"),
    ...tenantResponses,
  },
});

function decision(path: string, summary: string, description: string, middleware: typeof staff) {
  return createRoute({
    tags,
    method: "post",
    path,
    summary,
    description,
    middleware: [middleware] as const,
    request: { headers: facilityHeaders, params: IdParamsSchema },
    responses: {
      [HttpStatusCodes.OK]: jsonContent(AdjustmentSchema, "Decided"),
      ...refusals,
      [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an adjustment id"),
      ...tenantResponses,
    },
  });
}

export const approveAdjustment = decision("/stock-adjustments/{id}/approve", "Approve a stock adjustment", "By someone other than its asker (rule 24) and, for a stock take's correction, than anyone whose count stands on a line of it (`counted_it`), and than its witness (`witnessed_it`, gap 46); its batches move now. A write-off of a drug made controlled after it was asked for, so with no witness, is refused (`became_controlled`): reject it, and ask again naming one.", approvers);
export const rejectAdjustment = createRoute({
  tags,
  method: "post",
  path: "/stock-adjustments/{id}/reject",
  summary: "Reject a stock adjustment",
  description: "By someone other than its asker, with why: one of four reasons, `other` with a note. Nothing moves; the asker sees why.",
  middleware: [approvers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(rejectBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(AdjustmentSchema, "Rejected"),
    ...refusals,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(rejectBodySchema), "Not an adjustment id, or no reason"),
    ...tenantResponses,
  },
});
export const withdrawAdjustment = decision("/stock-adjustments/{id}/withdraw", "Withdraw a stock adjustment", "By its asker, while pending.", staff);

export type RequestAdjustmentRoute = typeof requestAdjustment;
export type ListAdjustmentsRoute = typeof listAdjustments;
export type ApproveAdjustmentRoute = typeof approveAdjustment;
export type RejectAdjustmentRoute = typeof rejectAdjustment;
export type WithdrawAdjustmentRoute = typeof withdrawAdjustment;
