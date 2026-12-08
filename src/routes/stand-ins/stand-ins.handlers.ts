import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { ListedStandIn } from "@/lib/stand-ins";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import * as standIns from "@/lib/stand-ins";

import type { EndStandInRoute, ListStandInsRoute, NameStandInRoute } from "./stand-ins.routes";

function standInJson(row: ListedStandIn) {
  return {
    ...row,
    namedAt: row.namedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
  };
}

const NOT_FOUND = new Set(["member_not_found", "stand_in_not_found"]);

/** Runs an act on one stand-in and answers with it as it now stands, or with the refusal. */
async function answer<S extends 200 | 201>(c: Context<TenantBindings>, status: S, act: () => Promise<string>) {
  try {
    const id = await act();
    const [row] = await standIns.listStandIns(c.var.db, id);
    return c.json(standInJson(row), status);
  }
  catch (err) {
    if (!(err instanceof standIns.StandInError))
      throw err;
    if (NOT_FOUND.has(err.code))
      return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
    return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
  }
}

function actorOf(c: Context<TenantBindings>) {
  return { userId: c.var.user!.id, membershipId: c.var.membership.id };
}

export const listStandIns: TenantRouteHandler<ListStandInsRoute> = async (c) => {
  const rows = await standIns.listStandIns(c.var.db);
  return c.json({ standIns: rows.map(standInJson) }, HttpStatusCodes.OK);
};

export const nameStandIn: TenantRouteHandler<NameStandInRoute> = async (c) => {
  const input = c.req.valid("json");
  return answer(c, HttpStatusCodes.CREATED, () => standIns.nameStandIn(c.var.db, c.var.facility.id, input, actorOf(c)));
};

export const endStandIn: TenantRouteHandler<EndStandInRoute> = async (c) => {
  const { id } = c.req.valid("param");
  return answer(c, HttpStatusCodes.OK, async () => {
    await standIns.endStandIn(c.var.db, c.var.facility.id, id, actorOf(c));
    return id;
  });
};
