import type { z } from "@hono/zod-openapi";
import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { OrderActor } from "@/lib/orders";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import * as results from "@/lib/lab-results";
import * as lab from "@/lib/specimens";
import { restrictedJson } from "@/lib/validation";

import type { CollectSpecimenRoute, EnterResultRoute, ListResultsRoute, ReadOrderReportRoute, ReceiveSpecimenRoute, RecollectSpecimenRoute, RejectSpecimenRoute, ReleaseResultRoute, ResultSchema, SearchSpecimensRoute, VerifyResultRoute, ViewSpecimenRoute, ViewWorklistRoute } from "./lab.routes";

function actorOf(c: Context<TenantBindings>): OrderActor {
  return { userId: c.var.user!.id, membershipId: c.var.membership.id, roles: c.var.membership.roles };
}

const NOT_FOUND = new Set(["order_not_found", "not_found", "specimen_not_found"]);
/** Refusals about the values sent: a validation failure on `values`, not a conflict. */
const ABOUT_THE_VALUES = new Set(["analyte_not_on_test", "value_missing", "value_invalid"]);

function refusal(c: Context, err: unknown) {
  if (!(err instanceof lab.SpecimenError) && !(err instanceof results.LabResultError))
    return null;
  if (NOT_FOUND.has(err.code))
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
  if (ABOUT_THE_VALUES.has(err.code) || err.code === "told_in_future") {
    return c.json({
      success: false as const,
      error: { name: "ValidationError", issues: [{ code: "custom" as const, path: err.code === "told_in_future" ? ["told", "at"] : ["values"], message: err.message }] },
    }, HttpStatusCodes.UNPROCESSABLE_ENTITY);
  }
  return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
}

function iso(d: Date | null) {
  return d ? d.toISOString() : null;
}

function specimenJson(s: lab.ShownSpecimen) {
  return { ...s, collectedAt: s.collectedAt.toISOString(), receivedAt: iso(s.receivedAt), rejectedAt: iso(s.rejectedAt) };
}

export function resultJson(r: results.ShownResult): z.infer<typeof ResultSchema> {
  return {
    ...r,
    enteredAt: r.enteredAt.toISOString(),
    releasedAt: iso(r.releasedAt),
    verifiedAt: iso(r.verifiedAt),
    told: r.told ? { ...r.told, at: r.told.at.toISOString() } : null,
  };
}

/**
 * Runs a change to a result, answering with it as the worklist shows it;
 * a release or a verification with its order's report too, once issued.
 */
async function answerResult(c: Context<TenantBindings>, act: () => Promise<{ id: string }>, status: 200 | 201 = HttpStatusCodes.OK, withReport = false) {
  try {
    const changed = await act();
    const shown = resultJson(await results.resultShown(c.var.db, changed.id));
    return c.json(withReport ? { ...shown, report: await results.currentReport(c.var.db, shown.orderId) } : shown, status);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused;
    throw err;
  }
}

function toldOf(told: { name: string; how: results.ToldHow; at?: string } | undefined): results.Told | undefined {
  return told ? { name: told.name, how: told.how, at: told.at ? new Date(told.at) : undefined } : undefined;
}

/** Runs a change, answering with the specimen as the worklist shows it, without a second audit entry. */
async function answer(c: Context<TenantBindings>, act: () => Promise<{ id: string }>, status: 200 | 201 = HttpStatusCodes.OK) {
  try {
    const changed = await act();
    return c.json(specimenJson(await lab.specimenShown(c.var.db, changed.id)), status);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused;
    throw err;
  }
}

export const viewWorklist: TenantRouteHandler<ViewWorklistRoute> = async (c) => {
  const list = await lab.viewWorklist(c.var.db, c.var.facility.id, actorOf(c));
  return c.json({
    toCollect: list.toCollect.map(d => ({ ...d, orderedAt: d.orderedAt.toISOString(), visitEndedAt: d.visitEndedAt?.toISOString() ?? null })),
    toRecollect: list.toRecollect.map(specimenJson),
    toReceive: list.toReceive.map(specimenJson),
    inLab: list.inLab.map(specimenJson),
    toVerify: list.toVerify.map(resultJson),
  }, HttpStatusCodes.OK);
};

export const searchSpecimens: TenantRouteHandler<SearchSpecimensRoute> = async (c) => {
  const { q } = c.req.valid("query");
  const found = await lab.searchSpecimens(c.var.db, c.var.facility.id, q, actorOf(c));
  return c.json({ specimens: found.map(specimenJson) }, HttpStatusCodes.OK);
};

export const viewSpecimen: TenantRouteHandler<ViewSpecimenRoute> = async (c) => {
  const { id } = c.req.valid("param");
  try {
    const opened = await lab.viewSpecimen(c.var.db, c.var.facility.id, id, actorOf(c));
    return c.json({ ...specimenJson(opened), results: opened.results.map(resultJson) }, HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const enterResult: TenantRouteHandler<EnterResultRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  return answerResult(c, () => results.enterResult(c.var.db, c.var.facility.id, id, body, actorOf(c)), HttpStatusCodes.CREATED) as never;
};

export const releaseResult: TenantRouteHandler<ReleaseResultRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { reason, told } = c.req.valid("json");
  return answerResult(c, () => results.releaseResult(c.var.db, c.var.facility.id, id, { reason, told: toldOf(told) }, actorOf(c)), HttpStatusCodes.OK, true) as never;
};

export const verifyResult: TenantRouteHandler<VerifyResultRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { told } = c.req.valid("json");
  return answerResult(c, () => results.verifyResult(c.var.db, c.var.facility.id, id, { told: toldOf(told) }, actorOf(c)), HttpStatusCodes.OK, true) as never;
};

export const listResults: TenantRouteHandler<ListResultsRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { offset } = c.req.valid("query");
  const listed = await results.listResults(c.var.db, c.var.facility.id, id, actorOf(c), offset);
  if (!listed)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
  return c.json({ results: listed.results.map(resultJson), reports: listed.reports, restricted: restrictedJson(listed.restricted) }, HttpStatusCodes.OK);
};

export const readOrderReport: TenantRouteHandler<ReadOrderReportRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const report = await results.orderReport(c.var.db, id);
  if (report === undefined)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
  return c.json({ report }, HttpStatusCodes.OK);
};

export const collectSpecimen: TenantRouteHandler<CollectSpecimenRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  return answer(c, () => lab.collectSpecimen(c.var.db, c.var.facility.id, id, body, actorOf(c)), HttpStatusCodes.CREATED) as never;
};

export const receiveSpecimen: TenantRouteHandler<ReceiveSpecimenRoute> = async (c) => {
  const { id } = c.req.valid("param");
  return answer(c, () => lab.receiveSpecimen(c.var.db, c.var.facility.id, id, actorOf(c))) as never;
};

export const rejectSpecimen: TenantRouteHandler<RejectSpecimenRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  return answer(c, () => lab.rejectSpecimen(c.var.db, c.var.facility.id, id, body, actorOf(c))) as never;
};

export const recollectSpecimen: TenantRouteHandler<RecollectSpecimenRoute> = async (c) => {
  const { id } = c.req.valid("param");
  return answer(c, () => lab.recollectSpecimen(c.var.db, c.var.facility.id, id, actorOf(c)), HttpStatusCodes.CREATED) as never;
};
