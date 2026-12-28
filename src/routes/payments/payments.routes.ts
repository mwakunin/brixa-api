import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { DOCUMENT_READERS } from "@/lib/documents";
import { ONE_LINE } from "@/lib/validation";
import { requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { BILLERS, FINANCE } from "@/routes/invoices/invoices.routes";
import { tooManyRequests } from "@/routes/patients/patients.routes";
import { CASHIERS } from "@/routes/shifts/shifts.routes";

/**
 * Payments and allocations (SCHEMA.md §7.4). A payment is credit on the
 * patient's account with its receipt; taken against a bill, as much as the
 * bill owes is applied at once. Reversals are finance's, never the person's
 * who took the money (decided 2026-11-04).
 */
const tags = ["Payments"];

const cashiersOnly = requireMembershipRole(...CASHIERS);
const billersOnly = requireMembershipRole(...BILLERS);
const financeOnly = requireMembershipRole(...FINANCE);
const readersOnly = requireMembershipRole(...DOCUMENT_READERS.receipt);

const RefusalSchema = z.object({ message: z.string(), code: z.string() });
const IdParamsSchema = z.object({ id: z.uuid() });
const Cents = z.number().int().positive().max(2_000_000_000).refine(c => c % 100 === 0, "Whole shillings only");
const ReasonSchema = z.object({ reason: z.string().trim().min(3).max(200).regex(ONE_LINE, "One line") });

const AllocationSchema = z.object({
  id: z.uuid(),
  invoiceId: z.uuid(),
  invoiceNumber: z.string().nullable(),
  amountCents: z.number().int(),
  allocatedAt: z.string(),
  reversedAt: z.string().nullable(),
});

const PaymentRefundSchema = z.object({
  id: z.uuid(),
  amountCents: z.number().int(),
  status: z.enum(["pending", "approved", "rejected", "withdrawn"]),
  /** Its own document (to print, `/documents/{id}/pdf`) and number, once paid out. */
  documentId: z.uuid().nullable(),
  number: z.string().nullable(),
  /** Who is paying it out, and since when: shown to all. Kept once paid out. */
  payoutStartedByName: z.string().nullable(),
  payoutStartedAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  reversedAt: z.string().nullable(),
});

/** The patient whose account it is, with their outpatient number; none on a payer's account. */
export const PaymentPatientSchema = z.object({ id: z.uuid(), name: z.string(), opNumber: z.string().nullable() }).nullable();

/** A request to reverse it that waits for a decision (`/payment-reversals`). */
const ReversalRequestIdSchema = z.uuid().nullable();

const PaymentSchema = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  patient: PaymentPatientSchema,
  method: z.enum(["cash", "card", "bank", "mpesa_c2b", "mpesa_stk"]),
  amountCents: z.number().int(),
  reference: z.string().nullable(),
  cashierShiftId: z.uuid().nullable(),
  encounterId: z.uuid().nullable(),
  receiptNumber: z.string(),
  documentId: z.uuid(),
  receivedAt: z.string(),
  /** Null for M-Pesa the system matched by itself. */
  receivedBy: z.uuid().nullable(),
  receivedByName: z.string().nullable(),
  reversedAt: z.string().nullable(),
  reversalReason: z.string().nullable(),
  reversalRequestId: ReversalRequestIdSchema,
  /** Its code allowed for one more payment today, and not used yet. */
  codeAllowed: z.object({ byName: z.string().nullable(), at: z.string() }).nullable(),
  /** Whether a bank transfer was found on the bank's statement, as last marked; null until looked for. */
  bankCheck: z.object({ outcome: z.enum(["found", "not_found"]), byName: z.string().nullable(), at: z.string() }).nullable(),
  /** Credit still on the account from this payment: not applied to a bill, nor refunded. */
  unallocatedCents: z.number().int(),
  allocations: z.array(AllocationSchema),
  refunds: z.array(PaymentRefundSchema),
});

const RecordBodySchema = z.object({
  patientId: z.uuid(),
  method: z.enum(["cash", "card", "bank"]),
  amountCents: Cents,
  /** The card slip's or bank transfer's reference; required for those, refused for cash. */
  reference: z.string().trim().min(3).max(40).regex(/^[\w /-]+$/, "Letters, digits, spaces, / and -").optional(),
  /** Paid against this bill: as much as it owes is applied now, the rest kept as credit. */
  invoiceId: z.uuid().optional(),
  /** Paid towards this visit or admission: its bills out that still owe are settled, oldest first, and the rest is a deposit, applied as its next bill is finalised. */
  encounterId: z.uuid().optional(),
}).refine(b => (b.method === "cash") === (b.reference === undefined), {
  message: "Card and bank payments need a reference; cash has none",
  path: ["reference"],
}).refine(b => !(b.invoiceId && b.encounterId), {
  message: "Name the bill or the visit, not both",
  path: ["encounterId"],
});

export const recordPayment = createRoute({
  tags,
  method: "post",
  path: "/payments",
  summary: "Receive a payment",
  description:
    "Issues its receipt. Cash and card need my open shift. A bank transfer whose code a standing payment already has "
    + "is refused (`reference_used`), naming that receipt, unless finance allowed the code once more today.",
  middleware: [cashiersOnly] as const,
  request: { headers: facilityHeaders, body: jsonContentRequired(RecordBodySchema, "The payment") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(PaymentSchema, "Received"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(RecordBodySchema), "Invalid payment"),
    ...tenantResponses,
  },
});

const FoundPaymentSchema = z.object({
  id: z.uuid(),
  receiptNumber: z.string(),
  /** The receipt, to print (`/documents/{id}/pdf`). */
  documentId: z.uuid(),
  method: PaymentSchema.shape.method,
  amountCents: z.number().int(),
  reference: z.string().nullable(),
  receivedAt: z.string(),
  receivedBy: z.uuid().nullable(),
  receivedByName: z.string().nullable(),
  encounterId: z.uuid().nullable(),
  patient: PaymentPatientSchema,
  /** Set when reversed: it then counts for nothing. */
  reversedAt: z.string().nullable(),
  reversalRequestId: ReversalRequestIdSchema,
});

const SearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(100).openapi({ description: "A receipt number, an M-Pesa code or other reference, a patient's number, or their names" }),
  /** The Kenyan day it was paid: needed to find one by names, and narrowing any search. */
  on: z.iso.date().optional(),
});

export const searchPayments = createRoute({
  tags,
  method: "get",
  path: "/payments",
  summary: "Find a payment",
  description:
    "By the receipt number, the M-Pesa code or other reference, or the patient's number, each whole and in any case; "
    + "by the patient's names only with the day it was paid (`on`). At most 20, newest first, reversed ones too. "
    + "Audited with the query, and rate limited with the patient search.",
  middleware: [readersOnly, rateLimits.patientSearch()] as const,
  request: { headers: facilityHeaders, query: SearchQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ payments: z.array(FoundPaymentSchema) }), "Matches"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(SearchQuerySchema), "Search too short, or not a day"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
    ...tenantResponses,
  },
});

export const getPayment = createRoute({
  tags,
  method: "get",
  path: "/payments/{id}",
  summary: "A payment and where it went",
  middleware: [readersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PaymentSchema, "The payment"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a payment id"),
    ...tenantResponses,
  },
});

export const reversePayment = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/reverse",
  summary: "Reverse a payment recorded in error",
  description: "Voids its receipt; its allocations stop counting. Not by whoever took it. A request to reverse it that waits is decided by this: approved, or withdrawn if the one reversing it asked.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReasonSchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PaymentSchema, "Reversed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReasonSchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const allowCodeAgain = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/code-allowances",
  summary: "Allow a payment's code once more",
  description: "For one bank transfer that paid for two: one more payment with this code may be taken today, by somebody other than whoever allows it.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReasonSchema, "Why") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(PaymentSchema, "Allowed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReasonSchema), "Invalid request"),
    ...tenantResponses,
  },
});

const BankCheckBodySchema = z.strictObject({ outcome: z.enum(["found", "not_found"]) });

export const checkBankPayment = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/bank-checks",
  summary: "Mark a bank transfer found on the bank's statement, or not",
  description: "Not by whoever took it. Marked again, the latest stands. No money changes: one not found is reversed as any other payment is.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(BankCheckBodySchema, "Found or not") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(PaymentSchema, "Marked"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(BankCheckBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

const BankPaymentSchema = z.object({
  id: z.uuid(),
  receiptNumber: z.string(),
  amountCents: z.number().int(),
  /** The code typed when it was taken. */
  reference: z.string(),
  receivedAt: z.string(),
  receivedBy: z.uuid().nullable(),
  receivedByName: z.string().nullable(),
  patient: PaymentPatientSchema,
  /** The other standing receipts with the same code: one line on the statement paid for them all. */
  sameCodeReceipts: z.array(z.string()),
  /** Who last marked it, and when; null while it waits. */
  checkedByName: z.string().nullable(),
  checkedAt: z.string().nullable(),
  reversalRequestId: ReversalRequestIdSchema,
});

const BankPaymentsQuerySchema = z.object({ show: z.enum(["waiting", "not_found", "found"]).default("waiting") });

export const listBankPayments = createRoute({
  tags,
  method: "get",
  path: "/bank-payments",
  summary: "Bank transfers to look for on the bank's statement",
  description:
    "Standing ones: `waiting` to be looked for and `not_found`, oldest first; `found`, last marked first. At most "
    + "100, with how many wait and how many were not found in all. Audited.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, query: BankPaymentsQuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(z.object({ payments: z.array(BankPaymentSchema), waiting: z.number().int(), notFound: z.number().int() }), "Bank transfers"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(BankPaymentsQuerySchema), "Unknown filter"),
    ...tenantResponses,
  },
});

const AllocateBodySchema = z.object({
  invoiceId: z.uuid(),
  /** Defaults to as much as the payment has left and the bill owes. */
  amountCents: Cents.optional(),
});

export const allocatePayment = createRoute({
  tags,
  method: "post",
  path: "/payments/{id}/allocations",
  summary: "Apply credit to a bill",
  middleware: [billersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(AllocateBodySchema, "Which bill") },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(PaymentSchema, "Applied"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Not possible as asked"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(AllocateBodySchema), "Invalid request"),
    ...tenantResponses,
  },
});

export const reverseAllocation = createRoute({
  tags,
  method: "post",
  path: "/allocations/{id}/reverse",
  summary: "Un-apply credit from a bill",
  description: "The money returns to the payment's credit, unless the payment itself is reversed.",
  middleware: [financeOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema, body: jsonContentRequired(ReasonSchema, "Why") },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(PaymentSchema, "Reversed"),
    [HttpStatusCodes.CONFLICT]: jsonContent(RefusalSchema, "Already reversed"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(ReasonSchema), "Invalid request"),
    ...tenantResponses,
  },
});

const AccountSchema = z.object({
  /** Credit not yet applied to any bill: deposits and overpayments. */
  creditCents: z.number().int(),
  /** What finalised bills still owe. */
  owedCents: z.number().int(),
  credit: z.array(z.object({ paymentId: z.uuid(), encounterId: z.uuid().nullable(), receivedAt: z.string(), unallocatedCents: z.number().int() })),
  invoices: z.array(z.object({ id: z.uuid(), number: z.string(), encounterId: z.uuid(), totalCents: z.number().int(), balanceCents: z.number().int() })),
});

export const getAccount = createRoute({
  tags,
  method: "get",
  path: "/patients/{id}/account",
  summary: "A patient's account",
  description: "Credit, oldest received first, and what each finalised bill still owes, oldest finalised first. Audited.",
  middleware: [readersOnly] as const,
  request: { headers: facilityHeaders, params: IdParamsSchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(AccountSchema, "The account"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(IdParamsSchema), "Not a patient id"),
    ...tenantResponses,
  },
});

export type RecordPaymentRoute = typeof recordPayment;
export type SearchPaymentsRoute = typeof searchPayments;
export type GetPaymentRoute = typeof getPayment;
export type ReversePaymentRoute = typeof reversePayment;
export type AllowCodeAgainRoute = typeof allowCodeAgain;
export type CheckBankPaymentRoute = typeof checkBankPayment;
export type ListBankPaymentsRoute = typeof listBankPayments;
export type AllocatePaymentRoute = typeof allocatePayment;
export type ReverseAllocationRoute = typeof reverseAllocation;
export type GetAccountRoute = typeof getAccount;
