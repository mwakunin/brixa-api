import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { ONE_LINE, rejectBodySchema, rejectionSchema } from "@/lib/validation";
import { requireApprover, requireMembershipRole, requireRoleOrStandIn } from "@/middlewares/auth";
import { facilityHeaders, keyReused, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * The item catalogue and its prices. The facility admin and the finance
 * manager keep both (CLAUDE.md §6); every price change needs the other one,
 * or a second of either, to approve it (rule 24). Everyone may read prices.
 */
const tags = ["Prices"];

export const PRICE_KEEPERS = ["facility_admin", "finance_manager"] as const;
const keepersOnly = requireMembershipRole(...PRICE_KEEPERS);
const deciders = requireApprover("price_change", ...PRICE_KEEPERS);
const changeReaders = requireRoleOrStandIn(...PRICE_KEEPERS);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const CATEGORIES = ["consultation", "bed_day", "lab", "imaging", "procedure", "drug", "consumable", "service", "other"] as const;

/**
 * What a stocked item's price is for one of (`tablet`, `mL`), and how many
 * a pack holds; both null for what is not stocked, whose price is for the
 * whole service.
 */
const unitSchema = {
  baseUnit: z.string().nullable(),
  packSize: z.number().int().nullable(),
};

const ItemSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  category: z.enum(CATEGORIES),
  isActive: z.boolean(),
  /** What bills print instead of the name; null prints the name. */
  printedName: z.string().nullable(),
  /** Today's cash price in cents, or null if the item has none. */
  cashPriceCents: z.number().int().nullable(),
  /**
   * The next cash price approved from a later day, in cents, and that day
   * (`YYYY-MM-DD`); both null when none waits.
   */
  nextCashPriceCents: z.number().int().nullable(),
  nextCashPriceFrom: z.string().nullable(),
  ...unitSchema,
});

const PrintedNameSchema = z.string().trim().min(2).max(120).regex(ONE_LINE, "One line");

const ItemBodySchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9./-]{0,23}$/, "Letters, digits and . / - only, up to 24"),
  name: z.string().trim().min(2).max(120).regex(ONE_LINE, "One line"),
  category: z.enum(CATEGORIES),
  /**
   * What bills print instead of the name, for an item whose name discloses a
   * condition (rule 27). Choose a code that does not name it either: bills
   * print the code too.
   */
  printedName: PrintedNameSchema.optional(),
});

const PrintedNameBodySchema = z.strictObject({ printedName: PrintedNameSchema.nullable() });

const ChangeLineSchema = z.object({
  billableItemId: z.uuid(),
  /** Cents; a fractional shilling is allowed in a unit price (SPEC.md D2). */
  /** Up to KES 10 million: well inside a Postgres integer of cents. */
  unitPriceCents: z.number().int().min(0).max(1_000_000_000),
});

const ChangeBodySchema = z.object({
  effectiveFrom: z.iso.date(),
  reason: z.string().trim().min(3).max(300).regex(ONE_LINE, "One line"),
  lines: z.array(ChangeLineSchema).min(1).max(2000),
});

const STATUSES = ["pending", "approved", "rejected", "withdrawn"] as const;

const ChangeSchema = z.object({
  id: z.uuid(),
  status: z.enum(STATUSES),
  effectiveFrom: z.string(),
  reason: z.string(),
  /** Memberships, with their people's names. */
  requestedBy: z.uuid(),
  requestedByName: z.string().nullable(),
  requestedAt: z.string(),
  decidedBy: z.uuid().nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Why a second person rejected it, shown to the asker; null unless rejected. */
  ...rejectionSchema,
  lines: z.array(z.object({ billableItemId: z.uuid(), code: z.string(), name: z.string(), unitPriceCents: z.number().int(), ...unitSchema })),
});

const IdParamsSchema = z.object({ id: z.uuid() });

export const listItems = createRoute({
  tags,
  method: "get",
  path: "/billable-items",
  summary: "The item catalogue, with today's cash prices and the next ones approved",
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ items: z.array(ItemSchema) }), "Items"),
    ...tenantResponses,
  },
});

export const createItem = createRoute({
  tags,
  method: "post",
  path: "/billable-items",
  summary: "Add an item to the catalogue",
  description: "An item has no price until a price change for it is approved.",
  middleware: [keepersOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(ItemBodySchema, "The item") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ItemSchema, "Added"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Another item has that code"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ItemBodySchema), "Invalid item"),
    ...tenantResponses,
  },
});

export const setPrintedName = createRoute({
  tags,
  method: "put",
  path: "/billable-items/{id}/printed-name",
  summary: "Set what bills print for an item",
  description: "A neutral name in place of one that discloses a condition, or null for the item's name. Charges captured from now on copy it; those already captured keep theirs. Audited.",
  middleware: [keepersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(PrintedNameBodySchema, "The printed name") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ id: z.uuid(), printedName: z.string().nullable() }), "Set"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(PrintedNameBodySchema), "Invalid name"),
    ...keyReused,
    ...tenantResponses,
  },
});

const ListQuerySchema = z.object({ status: z.enum(STATUSES).optional() });

export const listChanges = createRoute({
  tags,
  method: "get",
  path: "/price-changes",
  summary: "Price change requests, newest first",
  description: "At most 100. Pending requests are few in practice; approve or reject them from here.",
  middleware: [changeReaders] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ changes: z.array(ChangeSchema) }), "Changes"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "No such status"),
    ...tenantResponses,
  },
});

export const requestChange = createRoute({
  tags,
  method: "post",
  path: "/price-changes",
  summary: "Request a price change",
  description:
    "Takes effect only once a second person approves it. One request may "
    + "carry the whole tariff, so a facility's first prices are one approval.",
  middleware: [keepersOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(ChangeBodySchema, "The new prices") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ChangeSchema, "Requested"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ChangeBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

function decision(path: string, summary: string, description: string, middleware: typeof keepersOnly) {
  return createRoute({
    tags,
    method: "post",
    path,
    summary,
    description,
    middleware: [middleware] as const,
    request: { headers: facilityHeaders, params: IdParamsSchema },
    responses: {
      [HttpStatusCodes.OK]: jsonContent(ChangeSchema, "Decided"),
      [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
      [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a price change id"),
      ...tenantResponses,
    },
  });
}

export const approveChange = decision(
  "/price-changes/{id}/approve",
  "Approve a price change",
  "By someone other than its requester. Applies the new prices from the effective day.",
  deciders,
);
export const rejectChange = createRoute({
  tags,
  method: "post",
  path: "/price-changes/{id}/reject",
  summary: "Reject a price change",
  description: "By someone other than its requester, with why: one of four reasons, `other` with a note. The requester sees it.",
  middleware: [deciders] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(rejectBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(ChangeSchema, "Rejected"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(rejectBodySchema), "Not a price change id, or no reason"),
    ...tenantResponses,
  },
});
export const withdrawChange = decision("/price-changes/{id}/withdraw", "Withdraw a price change", "By its requester, while pending.", keepersOnly);

export type ListItemsRoute = typeof listItems;
export type SetPrintedNameRoute = typeof setPrintedName;
export type CreateItemRoute = typeof createItem;
export type ListChangesRoute = typeof listChanges;
export type RequestChangeRoute = typeof requestChange;
export type ApproveChangeRoute = typeof approveChange;
export type RejectChangeRoute = typeof rejectChange;
export type WithdrawChangeRoute = typeof withdrawChange;
