import type { Context } from "hono";

import * as HttpStatusCodes from "stoker/http-status-codes";

import type { TenantRouteHandler } from "@/lib/types";

import * as patientImport from "@/lib/patient-import";

import type { ImportPatientsRoute, PreviewPatientImportRoute } from "./patient-import.routes";

function refusal(c: Context, err: unknown) {
  if (!(err instanceof patientImport.PatientImportError))
    return null;
  return c.json({ message: err.message, code: err.code, ...(err.rows ? { rows: err.rows } : {}) }, HttpStatusCodes.CONFLICT);
}

export const previewPatientImport: TenantRouteHandler<PreviewPatientImportRoute> = async (c) => {
  const { csv } = c.req.valid("json");
  try {
    return c.json(await patientImport.previewPatientImport(c.var.db, csv), HttpStatusCodes.OK);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};

export const importPatients: TenantRouteHandler<ImportPatientsRoute> = async (c) => {
  const { csv } = c.req.valid("json");
  try {
    const actor = { userId: c.var.user!.id, membershipId: c.var.membership.id };
    return c.json(await patientImport.importPatients(c.var.db, c.var.facility.id, csv, actor), HttpStatusCodes.CREATED);
  }
  catch (err) {
    const refused = refusal(c, err);
    if (refused)
      return refused as never;
    throw err;
  }
};
