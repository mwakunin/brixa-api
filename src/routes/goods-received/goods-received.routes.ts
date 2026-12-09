import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { MAX_LINE_QUANTITY, RECEIVERS, STOCK_READERS } from "@/lib/goods-received";
import { MAX_OPENING_ROWS, OPENING_HEADER } from "@/lib/opening-stock";
import { ONE_LINE } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, KeyReusedSchema, tenantResponses } from "@/routes/facility/facility.routes";

/**
 * Deliveries into the stores: received by storekeepers, pharmacists and
 * pharmacy technicians; read by them, the facility admin, the finance
 * manager and the auditor, since a note shows what stock cost. A store's
 * opening stock is loaded by the facility admin (gap 33).
 */
const tags = ["Goods received"];
const receivers = requireMembershipRole(...RECEIVERS);
const readers = requireMembershipRole(...STOCK_READERS);
const adminOnly = requireMembershipRole("facility_admin");

const RefusalSchema = z.object({ message: z.string(), code: z.string(), line: z.number().optional() });
const IdParamsSchema = z.object({ id: z.uuid() });
const oneLine = (max: number) => z.string().trim().min(1).max(max).regex(ONE_LINE, "One line");

const LineBodySchema = z.strictObject({
  stockItemId: z.uuid(),
  /** The supplier's; needed for a drug. */
  batchNumber: oneLine(40).optional(),
  /** The last day it may be used; needed for a drug. */
  expiresOn: z.iso.date().optional(),
  /** Whole packs, at the item's pack size. */
  packs: z.number().int().min(1).max(MAX_LINE_QUANTITY).optional(),
  /** Or loose base units, for a broken pack. */
  units: z.number().int().min(1).max(MAX_LINE_QUANTITY).optional(),
  /** The line's total, as the delivery note shows it; zero for donated stock. */
  totalCostCents: z.number().int().min(0).max(2_000_000_000),
}).refine(l => (l.packs === undefined) !== (l.units === undefined), { message: "Give packs or units, one of them", path: ["packs"] });

const ReceiveBodySchema = z.strictObject({
  storeId: z.uuid(),
  /** The supplier, or the donor for donated stock. */
  supplier: oneLine(120),
  /** Their delivery note or invoice number. */
  supplierReference: oneLine(60).optional(),
  /** The day it arrived; today unless given. */
  receivedOn: z.iso.date().optional(),
  /** The membership of who checked it against its note: another member here, never the receiver (gap 46). */
  checkedBy: z.uuid(),
  lines: z.array(LineBodySchema).min(1).max(100),
});

const ReverseBodySchema = z.strictObject({ reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line") });

const ListQuerySchema = z.object({
  storeId: z.uuid().optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const ListedNoteSchema = z.object({
  id: z.uuid(),
  number: z.string(),
  storeId: z.uuid(),
  storeName: z.string(),
  /** A delivery, or a store's opening stock (gap 33). */
  kind: z.enum(["delivery", "opening"]),
  /** None for opening stock. */
  supplier: z.string().nullable(),
  supplierReference: z.string().nullable(),
  receivedOn: z.string(),
  receivedByName: z.string(),
  /** Null only on a note from before a checker was asked. */
  checkedByName: z.string().nullable(),
  createdAt: z.string(),
  lines: z.number(),
  totalCostCents: z.number(),
});

const NoteSchema = ListedNoteSchema.extend({
  items: z.array(z.object({
    batchId: z.uuid(),
    line: z.number(),
    stockItemId: z.uuid(),
    code: z.string(),
    name: z.string(),
    batchNumber: z.string().nullable(),
    expiresOn: z.string().nullable(),
    /** In base units. */
    quantity: z.number(),
    packSize: z.number(),
    totalCostCents: z.number(),
    reversal: z.object({ at: z.string(), reason: z.string() }).nullable(),
  })),
});

const ReceivedSchema = NoteSchema.extend({
  /** Lines taken though they expire within 90 days. */
  warnings: z.array(z.object({ line: z.number(), code: z.literal("expires_soon"), expiresOn: z.string() })),
});

export const receiveGoods = createRoute({
  tags,
  method: "post",
  path: "/goods-received",
  summary: "Receive a delivery into a store",
  description:
    "Numbered `GRN-`. Each line is its own batch at its own cost, on the "
    + "store's shelf at once. A drug's line needs its batch number and expiry; "
    + "an expired batch is refused, and one expiring within 90 days is taken "
    + "with a warning. A refused line refuses the whole note, naming the line. "
    + "Another member here checks it against its note, never its receiver "
    + "(`checker_is_receiver`, `checker_not_found`).",
  middleware: [receivers] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(ReceiveBodySchema, "The delivery") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(ReceivedSchema, "Received"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not receivable as given"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReceiveBodySchema), "Invalid delivery"),
    ...tenantResponses,
  },
});

export const listNotes = createRoute({
  tags,
  method: "get",
  path: "/goods-received",
  summary: "Goods-received notes",
  description: "Newest first, 50 a page: `?offset=` for older. `?storeId=` for one store's.",
  middleware: [readers] as const,
  request: { headers: facilityHeaders, query: ListQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ notes: z.array(ListedNoteSchema) }), "Notes"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ListQuerySchema), "Invalid filter"),
    ...tenantResponses,
  },
});

export const getNote = createRoute({
  tags,
  method: "get",
  path: "/goods-received/{id}",
  summary: "One goods-received note, with its lines",
  middleware: [readers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(NoteSchema, "The note"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a note id"),
    ...tenantResponses,
  },
});

export const reverseBatch = createRoute({
  tags,
  method: "post",
  path: "/stock-batches/{id}/reverse",
  summary: "Reverse a mistyped line",
  description:
    "Takes the whole line back off the shelf, with a reason, while none of "
    + "its stock has moved; it is then received again correctly. Answers with "
    + "its note. A line of opening stock is never reversed (`opening_stock`): see `POST /stores/{id}/opening-stock`.",
  middleware: [receivers] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReverseBodySchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(NoteSchema, "Reversed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not reversible"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReverseBodySchema), "Invalid reason"),
    ...tenantResponses,
  },
});

const StoreParamsSchema = z.object({ id: z.uuid() });

const OpeningBodySchema = z.strictObject({
  /** `code,batch_number,expires_on,quantity,unit_cost`, then one row per batch counted: quantity in base units, unit cost in shillings a base unit. */
  csv: z.string().min(1).max(1_000_000),
});

const OpeningRowSchema = z.object({
  row: z.number(),
  code: z.string(),
  /** The item's, once its code is found. */
  name: z.string().nullable(),
  batchNumber: z.string().nullable(),
  expiresOn: z.string().nullable(),
  /** In the item's base unit. */
  quantity: z.number().nullable(),
  baseUnit: z.string().nullable(),
  totalCostCents: z.number().nullable(),
  /** Loaded all the same; expired stock waits to be written off. */
  warnings: z.array(z.enum(["expired", "expires_soon"])),
  problems: z.array(z.string()),
});

const OpeningRefusalSchema = z.object({
  message: z.string(),
  code: z.enum(["unreadable", "has_problems", "store_retired", "already_opened", "store_has_stock"]),
  /** The rows with problems, for `has_problems`. */
  rows: z.array(OpeningRowSchema).optional(),
});

const OPENING_RULES
  = `The file's header is \`${OPENING_HEADER.join(",")}\`, at most ${MAX_OPENING_ROWS.toLocaleString("en")} rows: an item's code, as on the item list; `
    + "its batch and expiry (needed for a drug); the quantity counted, in base units; and its cost, in shillings a base unit to four decimals. "
    + "Once per store, before anything has moved there (`already_opened`, `store_has_stock`). Expired stock is loaded as counted, and flagged.";

export const previewOpeningStock = createRoute({
  tags,
  method: "post",
  path: "/stores/{id}/opening-stock/preview",
  summary: "Check a store's opening stock before loading it",
  description: `Each row as it would be loaded, with its value, warnings and every problem in the file, writing nothing. ${OPENING_RULES}`,
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, params: StoreParamsSchema, body: jsonContentRequired(OpeningBodySchema, "The counted sheet") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({
      rows: z.array(OpeningRowSchema),
      /** Of the rows whose value is known. */
      totalCostCents: z.number(),
    }), "Row by row"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([OpeningRefusalSchema, KeyReusedSchema]), "Not a file this reads, a store whose opening stock cannot be loaded, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(OpeningBodySchema), "No file"),
    ...tenantResponses,
  },
});

export const loadOpeningStock = createRoute({
  tags,
  method: "post",
  path: "/stores/{id}/opening-stock",
  summary: "Load a store's opening stock",
  description:
    "Whole or not at all: one row with a problem refuses the file, listing every such row. The stock goes on the "
    + "store's shelf as one goods-received note of kind `opening`, numbered `GRN-`, each row its own batch at its own cost; "
    + `a controlled drug's register page opens with it. A row is never reversed: a wrong quantity is corrected with an adjustment, which changes only quantities, so a wrong batch, expiry or cost is written off (\`other\`, saying why) and received again on a delivery. A batch that has expired is only written off, at the cost it was loaded with. ${OPENING_RULES}`,
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, params: StoreParamsSchema, body: jsonContentRequired(OpeningBodySchema, "The counted sheet") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(NoteSchema.extend({
      /** Lines loaded though expired, or expiring within 90 days. */
      warnings: z.array(z.object({ line: z.number(), code: z.enum(["expired", "expires_soon"]), expiresOn: z.string() })),
    }), "Loaded"),
    [HttpStatusCodes.CONFLICT]: jsonContent(z.union([OpeningRefusalSchema, KeyReusedSchema]), "Not loaded, or an Idempotency-Key already used for another request"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(OpeningBodySchema), "No file"),
    ...tenantResponses,
  },
});

export type ReceiveGoodsRoute = typeof receiveGoods;
export type ListNotesRoute = typeof listNotes;
export type GetNoteRoute = typeof getNote;
export type ReverseBatchRoute = typeof reverseBatch;
export type PreviewOpeningStockRoute = typeof previewOpeningStock;
export type LoadOpeningStockRoute = typeof loadOpeningStock;
