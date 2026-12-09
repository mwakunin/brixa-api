import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent } from "stoker/openapi/helpers";
import { createErrorSchema } from "stoker/openapi/schemas";

import { daysIn, LET_GO_KINDS, PAYMENT_METHODS, REFUND_METHODS, TAKINGS_MAX_DAYS, TAKINGS_READERS } from "@/lib/takings";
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
  /** Payments received in the range and reversed since, as recorded in error: in none of the figures above. */
  reversed: TallySchema,
  /** Waivers, credit notes and write-offs approved in the range and standing: not money taken, so in no other figure. */
  letGo: z.array(z.object({ kind: z.enum(LET_GO_KINDS), ...Tally })),
  /** Every shift open at any moment of the range, oldest first, each whole: one past midnight shows on both days. */
  shifts: z.array(ShiftSchema),
});

const QuerySchema = z.object({
  from: z.iso.date().optional().openapi({ description: "The first Kenyan day; today when left out" }),
  to: z.iso.date().optional().openapi({ description: "The last Kenyan day, with `from`; `from` when left out" }),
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
    "The money taken by way of paying, less what was given back; payments since reversed; waivers, credit "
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
