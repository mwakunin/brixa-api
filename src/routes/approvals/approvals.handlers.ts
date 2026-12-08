import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { Approval } from "@/lib/approvals";
import type { TenantRouteHandler } from "@/lib/types";

import { APPROVAL_TYPES, listApprovals as list } from "@/lib/approvals";
import { addDays, businessDate } from "@/lib/dates";
import { currentStandIns } from "@/lib/stand-ins";

import type { ListApprovalsRoute } from "./approvals.routes";

import { DECIDERS } from "./approvals.routes";

function approvalJson(a: Approval) {
  return {
    ...a,
    requestedAt: a.requestedAt.toISOString(),
    decidedAt: a.decidedAt ? a.decidedAt.toISOString() : null,
  };
}

export const listApprovals: TenantRouteHandler<ListApprovalsRoute> = async (c) => {
  const membership = c.var.membership;
  const standing = await currentStandIns(c.var.db, membership.id);
  const roles = [...membership.roles, ...standing.map(s => s.forRole)];
  const types = APPROVAL_TYPES.filter(t => DECIDERS[t].some(r => roles.includes(r)));
  if (types.length === 0)
    return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

  const decidedSince = c.req.valid("query").decidedSince ?? addDays(businessDate(), -7);
  const { waiting, decided } = await list(c.var.db, c.var.facility.id, types, decidedSince, { userId: c.var.user!.id, membershipId: membership.id });
  return c.json({
    types: types.map(type => ({ type, waiting: waiting.filter(a => a.type === type).length })),
    waiting: waiting.map(approvalJson),
    decided: decided.map(approvalJson),
  }, HttpStatusCodes.OK);
};
