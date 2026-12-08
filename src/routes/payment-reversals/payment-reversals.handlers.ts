import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { PatientActor } from "@/lib/patients";
import type { ListedPaymentReversal } from "@/lib/payment-reversals";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import { recordAudit } from "@/lib/audit";
import * as reversals from "@/lib/payment-reversals";
import { PaymentError } from "@/lib/payments";

import type {
  ApproveReversalRoute,
  ListReversalsRoute,
  RejectReversalRoute,
  RequestReversalRoute,
  WithdrawReversalRoute,
} from "./payment-reversals.routes";

function actorOf(c: Context<TenantBindings>): PatientActor {
  return { userId: c.var.user!.id, membershipId: c.var.membership.id };
}

function iso(d: Date | null) {
  return d ? d.toISOString() : null;
}

function reversalJson(row: ListedPaymentReversal) {
  return {
    ...row,
    receivedAt: row.receivedAt.toISOString(),
    requestedAt: row.requestedAt.toISOString(),
    decidedAt: iso(row.decidedAt),
  };
}

const NOT_FOUND = new Set(["payment_not_found", "reversal_not_found"]);

/** Runs an act on one request and answers with it as it now stands, or with the refusal. */
async function answer<S extends 200 | 201>(c: Context<TenantBindings>, status: S, act: () => Promise<string>) {
  try {
    const id = await act();
    const [row] = await reversals.listPaymentReversals(c.var.db, { id });
    return c.json(reversalJson(row), status);
  }
  catch (err) {
    if (!(err instanceof PaymentError))
      throw err;
    if (NOT_FOUND.has(err.code))
      return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
    return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
  }
}

export const requestReversal: TenantRouteHandler<RequestReversalRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const why = c.req.valid("json");
  return answer(c, HttpStatusCodes.CREATED, () =>
    reversals.requestPaymentReversal(c.var.db, c.var.facility.id, id, why, actorOf(c))) as never;
};

export const listReversals: TenantRouteHandler<ListReversalsRoute> = async (c) => {
  const { status, offset } = c.req.valid("query");
  const rows = await reversals.listPaymentReversals(c.var.db, { status, offset });
  // Patients' payments and why they would be undone: a read worth recording (rule 9).
  await recordAudit(c.var.db, {
    facilityId: c.var.facility.id,
    actorId: c.var.user!.id,
    action: "payment.reversals_listed",
    entityType: "payment",
    summary: `Listed requests to reverse payments (${rows.length})`,
    detail: { status: status ?? null, ids: rows.map(r => r.id) },
  });
  return c.json({ reversals: rows.map(reversalJson) }, HttpStatusCodes.OK);
};

export const approveReversal: TenantRouteHandler<ApproveReversalRoute> = async (c) => {
  const { id } = c.req.valid("param");
  return answer(c, HttpStatusCodes.OK, async () => {
    await reversals.approvePaymentReversal(c.var.db, c.var.facility.id, id, actorOf(c));
    return id;
  }) as never;
};

export const rejectReversal: TenantRouteHandler<RejectReversalRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const rejection = c.req.valid("json");
  return answer(c, HttpStatusCodes.OK, async () => {
    await reversals.rejectPaymentReversal(c.var.db, c.var.facility.id, id, rejection, actorOf(c));
    return id;
  }) as never;
};

export const withdrawReversal: TenantRouteHandler<WithdrawReversalRoute> = async (c) => {
  const { id } = c.req.valid("param");
  return answer(c, HttpStatusCodes.OK, async () => {
    await reversals.withdrawPaymentReversal(c.var.db, c.var.facility.id, id, actorOf(c));
    return id;
  }) as never;
};
