import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { TenantRouteHandler } from "@/lib/types";

import * as controlled from "@/lib/controlled";
import * as register from "@/lib/controlled-register";

import type { AddControlledDrugRoute, ListControlledDrugsRoute, ViewRegisterRoute } from "./controlled-register.routes";

function drugJson(drug: controlled.ControlledDrug) {
  return { ...drug, addedAt: drug.addedAt?.toISOString() ?? null };
}

export const viewRegister: TenantRouteHandler<ViewRegisterRoute> = async (c) => {
  const query = c.req.valid("query");
  try {
    const m = c.var.membership;
    const page = await register.viewRegister(c.var.db, c.var.facility.id, query, { userId: c.var.user!.id, membershipId: m.id, roles: m.roles, licenceProfession: m.licenceProfession });
    return c.json({ ...page, lines: page.lines.map(l => ({ ...l, at: l.at.toISOString() })) }, HttpStatusCodes.OK);
  }
  catch (err) {
    // The page asked for is the resource: a drug or store that is not there answers as nothing.
    if (err instanceof register.RegisterError)
      return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
    throw err;
  }
};

export const listControlledDrugs: TenantRouteHandler<ListControlledDrugsRoute> = async (c) => {
  return c.json({ drugs: (await controlled.listControlledDrugs(c.var.db)).map(drugJson) }, HttpStatusCodes.OK);
};

export const addControlledDrug: TenantRouteHandler<AddControlledDrugRoute> = async (c) => {
  const { drugCode } = c.req.valid("json");
  try {
    const drug = await controlled.addControlledDrug(c.var.db, c.var.facility.id, drugCode, { userId: c.var.user!.id, membershipId: c.var.membership.id });
    return c.json(drugJson(drug), HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (err instanceof controlled.ControlledDrugError)
      return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
    throw err;
  }
};
