import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { daysIn, LET_GO_KINDS, PAYMENT_METHODS, REFUND_METHODS, SERVICE_CATEGORIES, TAKINGS_MAX_DAYS, TAKINGS_READERS } from "@/lib/takings";
import { requireMembershipRole } from "@/middlewares/auth";
import { facilityHeaders, tenantResponses } from "@/routes/facility/facility.routes";
import { ShiftSchema } from "@/routes/shifts/shifts.routes";

/** Reports: worked out when read, from what each desk recorded (gap 34). */
const tags = ["Reports"];
const readers = requireMembershipRole(...TAKINGS_READERS);

const Tally = { count: z.number().int(), amountCents: z.number().int() };
const TallySchema = z.object(Tally);

const TakingsSchema = z.object({
  from: z.string(),
  to: z.string(),
  /** Payments received in the range and standing, every way of paying listed, M-Pesa first. */
  byMethod: z.array(z.object({ method: z.enum(PAYMENT_METHODS), ...Tally })),
  /** All of `byMethod`. */
  taken: TallySchema,
  /** Refunds paid out in the range and standing, in all and by how they were paid out. */
  givenBack: z.object({ ...Tally, byMethod: z.array(z.object({ method: z.enum(REFUND_METHODS), ...Tally })) }),
  /** Taken less given back. */
  netCents: z.number().int(),
  /**
   * `taken` by what it paid for: each amount applied to a bill split over what the bill charges for
   * each category, in proportion, in whole shillings. Only categories with money in them, in the
   * report's order. With `notOnABillCents` it comes to `taken` exactly.
   */
  byService: z.array(z.object({ category: z.enum(SERVICE_CATEGORIES), amountCents: z.number().int() })),
  /** Taken in the range and on no bill now: the patient's credit, or since given back. */
  notOnABillCents: z.number().int(),
  /** Payments received in the range and reversed since, as recorded in error: in none of the figures above. */
  reversed: TallySchema,
  /** Waivers, credit notes and write-offs approved in the range and standing: not money taken, so in no other figure. */
  letGo: z.array(z.object({ kind: z.enum(LET_GO_KINDS), ...Tally })),
  /**
   * Every shift closed in the range, each whole, in the order closed: one past midnight shows on the day
   * it was closed and counted. Then, when the range has today in it, each shift still open, oldest first.
   */
  shifts: z.array(ShiftSchema),
  /**
   * The paybill's own count of the range, by Safaricom's time, to tick against the M-Pesa statement:
   * every transaction, those placed on a patient (the M-Pesa rows of `byMethod`), those waiting to be
   * placed, those waiting for a person to check them first, and those finance set aside. `toCheck` may
   * not be on this paybill's statement: it came to a replaced callback address, which anyone holding it
   * could have sent, or it was paid to another paybill. The four come to `received`.
   */
  mpesa: z.object({ received: TallySchema, placed: TallySchema, waiting: TallySchema, toCheck: TallySchema, setAside: TallySchema }),
});

/**
 * A day the report can read. From 1900, the floor of a file's dates (`isWrittenDate`): before it, a
 * Nairobi midnight can fall in year 0000, which the database refuses. Before 3000, so the day after
 * still has a four-digit year.
 */
const Day = z.iso.date().refine(d => d >= "1900-01-01" && d < "3000-01-01", "A day from 1900 to 2999");

const QuerySchema = z.object({
  from: Day.optional().openapi({ description: "The first Kenyan day; today when left out" }),
  to: Day.optional().openapi({ description: "The last Kenyan day, with `from`; `from` when left out" }),
})
  .refine(q => q.to === undefined || q.from !== undefined, { message: "Give from with to", path: ["from"] })
  .refine(q => !q.from || !q.to || q.from <= q.to, { message: "From before to", path: ["to"] })
  .refine(q => !q.from || !q.to || daysIn(q.from, q.to) <= TAKINGS_MAX_DAYS, { message: `At most ${TAKINGS_MAX_DAYS} days`, path: ["to"] });

export const viewTakings = createRoute({
  tags,
  method: "get",
  path: "/reports/takings",
  summary: "The takings for a day, or a range of days",
  description:
    "The money taken by way of paying and by what it paid for, less what was given back; payments since "
    + "reversed; the paybill's own count, with what to check before it is placed; waivers, credit "
    + "notes and write-offs; and each cashier's shift, its cash expected against its cash counted. "
    + "Each record counts on its Kenyan day: a payment the day it was received (M-Pesa, the day "
    + "Safaricom took it), a refund the day it was paid out, an adjustment the day it was approved. "
    + `At most ${TAKINGS_MAX_DAYS} days. Names no patient. For finance, the facility admin and the auditor. Audited.`,
  middleware: [readers] as const,
  request: { headers: facilityHeaders, query: QuerySchema },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(TakingsSchema, "The takings"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(createErrorSchema(QuerySchema), "Not a range of days"),
    ...tenantResponses,
  },
});

export type ViewTakingsRoute = typeof viewTakings;
