import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { DOCUMENT_READERS } from "@/lib/documents";
import { ONE_LINE } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, keyMalformed, tenantResponses } from "@/routes/facility/facility.routes";
import { BILLERS, FINANCE } from "@/routes/invoices/invoices.routes";
import { CASHIERS } from "@/routes/shifts/shifts.routes";

/**
 * M-Pesa (P2 slice 6): the facility admin sets up the paybill (decided
 * 2026-11-06); payments matched by nothing wait in a queue for a biller;
 * cashiers prompt a patient's phone to pay (STK push).
 */
const tags = ["M-Pesa"];

const adminOnly = requireMembershipRole("facility_admin");
const billersOnly = requireMembershipRole(...BILLERS);
const financeOnly = requireMembershipRole(...FINANCE);
const cashiersOnly = requireMembershipRole(...CASHIERS);
const readersOnly = requireMembershipRole(...DOCUMENT_READERS.receipt);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });
const Cents = z.number().int().positive().max(25_000_000).refine(c => c % 100 === 0, "Whole shillings only");
const Secret = z.string().trim().min(8).max(200);

const SettingsSchema = z.object({
  shortcode: z.string(),
  /** Null until Safaricom accepts the paybill's callback URLs. */
  urlsRegisteredAt: z.string().nullable(),
  lastRegistrationError: z.string().nullable(),
  /** When Safaricom was last asked and how it went was known; null until then. */
  lastRegistrationAt: z.string().nullable(),
  /** Contain this facility's secret callback token. */
  callbackUrls: z.object({ confirmation: z.string(), validation: z.string(), stk: z.string() }),
  /** When the callback token was last replaced, if ever. */
  callbackTokenRotatedAt: z.string().nullable(),
  /** The replaced token while it still works: `until` is null while the new URLs wait to be registered. */
  previousToken: z.object({ until: z.string().nullable() }).nullable(),
});

const SettingsBodySchema = z.object({
  shortcode: z.string().regex(/^\d{5,7}$/, "The paybill number"),
  consumerKey: Secret,
  consumerSecret: Secret,
  passkey: Secret,
});

export const getSettings = createRoute({
  tags,
  method: "get",
  path: "/mpesa/settings",
  summary: "This facility's M-Pesa paybill",
  description: "Never shows the credentials, only the paybill and whether Safaricom has its callback URLs.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ settings: SettingsSchema.nullable() }), "The settings, or null"),
    ...tenantResponses,
  },
});

export const putSettings = createRoute({
  tags,
  method: "put",
  path: "/mpesa/settings",
  summary: "Set the M-Pesa paybill and its Daraja credentials",
  description: "Stored encrypted. The callback URLs are then registered with Safaricom in the background. A paybill another facility has is refused (`paybill_taken`): Safaricom sends a paybill's payments to one set of URLs.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(SettingsBodySchema, "The paybill") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ settings: SettingsSchema }), "Saved"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "The paybill is another facility's"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SettingsBodySchema), "Invalid settings"),
    ...tenantResponses,
  },
});

export const rotateCallbackToken = createRoute({
  tags,
  method: "post",
  path: "/mpesa/settings/callback-token",
  summary: "Replace the secret in the M-Pesa callback URLs",
  description:
    "For a callback token that may have leaked. Prompts sent from now carry the new one, and the new URLs are "
    + "registered with Safaricom in the background. In production Safaricom takes a paybill's URLs once: delete "
    + "the old registration on the Daraja portal, then ask again (`POST /mpesa/settings/registration`). Until the "
    + "new URLs are registered, and an hour after, the old token still takes the outcome of a prompt sent before "
    + "the replacement, and keeps a paybill payment for a person to check, never placing it by itself.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ settings: SettingsSchema }), "Replaced"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "M-Pesa is not set up"),
    ...keyMalformed,
    ...tenantResponses,
  },
});

export const requestRegistration = createRoute({
  tags,
  method: "post",
  path: "/mpesa/settings/registration",
  summary: "Register the M-Pesa callback URLs with Safaricom again",
  description: "In the background, for a registration Safaricom refused: for example once the old one is deleted on the Daraja portal.",
  middleware: [adminOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ settings: SettingsSchema }), "Asked"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "M-Pesa is not set up"),
    ...keyMalformed,
    ...tenantResponses,
  },
});

const StatusSchema = z.enum(["unmatched", "allocated", "rejected"]);

const TransactionSchema = z.object({
  id: z.uuid(),
  source: z.enum(["c2b", "stk"]),
  /** Safaricom's receipt number. */
  transactionId: z.string(),
  /** What the payer typed as the account number. */
  accountReference: z.string().nullable(),
  msisdn: z.string(),
  payerName: z.string().nullable(),
  amountCents: z.number().int(),
  transactedAt: z.string(),
  status: StatusSchema,
  statusReason: z.string().nullable(),
  /** The live payment it became, once placed. */
  paymentId: z.uuid().nullable(),
});

const TransactionQuerySchema = z.object({
  status: StatusSchema.optional(),
  /** Safaricom's receipt number, as the payer reads it out. */
  transactionId: z.string().trim().regex(/^[A-Z0-9]{8,12}$/i, "An M-Pesa receipt number").optional(),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export const listTransactions = createRoute({
  tags,
  method: "get",
  path: "/mpesa/transactions",
  summary: "M-Pesa transactions, newest first",
  description: "`?status=unmatched` is the queue of payments nothing matched; `?transactionId=` finds one by its receipt number. 100 a page, `?offset=` for older. Audited: it shows payers' names and phones.",
  middleware: [readersOnly] as const,
  request: { headers: facilityHeaders, query: TransactionQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ transactions: z.array(TransactionSchema) }), "Transactions"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(TransactionQuerySchema), "Unknown filter"),
    ...tenantResponses,
  },
});

const AssignBodySchema = z.object({
  patientId: z.uuid(),
  /** Settle this bill with it. */
  invoiceId: z.uuid().optional(),
  /** Or pay it towards this visit or admission: its bills out that still owe are settled, oldest first, and the rest is a deposit. */
  encounterId: z.uuid().optional(),
}).refine(b => !(b.invoiceId && b.encounterId), { message: "Name the bill or the visit, not both", path: ["encounterId"] });

const actionResponses = {
  [HttpStatusCodes.OK]: jsonContent(TransactionSchema, "Done"),
  [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
  ...tenantResponses,
};

export const assignTransaction = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/{id}/assign",
  summary: "Place an unmatched M-Pesa payment",
  description: "On a patient's account, and optionally against their bill or visit. Issues its receipt.",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(AssignBodySchema, "Where it goes") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(AssignBodySchema), "Invalid request"),
  },
});

const ReasonSchema = z.object({ reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line") });

export const rejectTransaction = createRoute({
  tags,
  method: "post",
  path: "/mpesa/transactions/{id}/reject",
  summary: "Set aside an unmatched M-Pesa payment",
  description: "For example, paid in error and reversed with Safaricom. Kept, never placed.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReasonSchema, "Why") },
  responses: {
    ...actionResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReasonSchema), "Invalid request"),
  },
});

const StkRequestSchema = z.object({
  id: z.uuid(),
  patientId: z.uuid(),
  invoiceId: z.uuid().nullable(),
  encounterId: z.uuid().nullable(),
  phone: z.string(),
  amountCents: z.number().int(),
  /** `queued`, `sending`, then `sent` once Safaricom has it; `completed` when paid, or `failed`. */
  status: z.enum(["queued", "sending", "sent", "completed", "failed"]),
  resultDesc: z.string().nullable(),
  /** The M-Pesa receipt number, once paid. */
  receiptNumber: z.string().nullable(),
  /** The payment it became, and whether finance has since reversed it. */
  paymentId: z.uuid().nullable(),
  paymentReversed: z.boolean(),
  requestedAt: z.string(),
});

const StkBodySchema = z.object({
  patientId: z.uuid(),
  /** The phone to prompt, e.g. 0712 345 678. */
  phone: z.string().trim().min(9).max(16),
  amountCents: Cents,
  /** Settle this bill with the payment. */
  invoiceId: z.uuid().optional(),
  /** Or pay towards this visit or admission: its bills out that still owe are settled, oldest first, and the rest is a deposit. */
  encounterId: z.uuid().optional(),
}).refine(b => !(b.invoiceId && b.encounterId), { message: "Name the bill or the visit, not both", path: ["encounterId"] });

export const requestStk = createRoute({
  tags,
  method: "post",
  path: "/mpesa/stk",
  summary: "Prompt a patient's phone to pay",
  description: "Sent to Safaricom in the background. Poll the request: the payment is recorded when the patient pays.",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(StkBodySchema, "The prompt") },
  responses: {
    [HttpStatusCodes.ACCEPTED]: jsonContent(StkRequestSchema, "Queued"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(StkBodySchema), "Invalid prompt"),
    ...tenantResponses,
  },
});

export const getStk = createRoute({
  tags,
  method: "get",
  path: "/mpesa/stk/{id}",
  summary: "An M-Pesa prompt and its outcome",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(StkRequestSchema, "The prompt"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a prompt id"),
    ...tenantResponses,
  },
});

const UnrecordedCallbackSchema = z.object({
  id: z.uuid(),
  receivedAt: z.string(),
  /** Whether Safaricom said the payer paid. */
  paid: z.boolean(),
  receiptNumber: z.string().nullable(),
  amountCents: z.number().int().nullable(),
});

export const listUnrecordedCallbacks = createRoute({
  tags,
  method: "get",
  path: "/mpesa/unrecorded-callbacks",
  summary: "M-Pesa prompt callbacks that could not be recorded",
  description: "Safaricom does not call back again, so each is kept for finance to replay. Oldest first, up to 200. Receipt numbers and amounts only.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ callbacks: z.array(UnrecordedCallbackSchema) }), "Waiting to be replayed"),
    ...tenantResponses,
  },
});

export const replayCallback = createRoute({
  tags,
  method: "post",
  path: "/mpesa/unrecorded-callbacks/{id}/replay",
  summary: "Replay an M-Pesa prompt callback that could not be recorded",
  description:
    "Through the same steps as when it came, once: a receipt already on file is never booked twice. `paid`: "
    + "placed towards its prompt; `queued`: waiting in the queue for a person; `failed`: the payer did not pay, "
    + "and the prompt is closed; `unusable`: Safaricom sent nothing that could be booked.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ outcome: z.enum(["paid", "queued", "failed", "unusable"]) }), "Replayed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Replayed already"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not an id"),
    ...tenantResponses,
  },
});

export type GetSettingsRoute = typeof getSettings;
export type RotateCallbackTokenRoute = typeof rotateCallbackToken;
export type RequestRegistrationRoute = typeof requestRegistration;
export type ListUnrecordedCallbacksRoute = typeof listUnrecordedCallbacks;
export type ReplayCallbackRoute = typeof replayCallback;
export type PutSettingsRoute = typeof putSettings;
export type ListTransactionsRoute = typeof listTransactions;
export type AssignTransactionRoute = typeof assignTransaction;
export type RejectTransactionRoute = typeof rejectTransaction;
export type RequestStkRoute = typeof requestStk;
export type GetStkRoute = typeof getStk;
