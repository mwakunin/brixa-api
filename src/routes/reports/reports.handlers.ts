import * as HttpStatusCodes from "stoker/http-status-codes";

import type { TenantRouteHandler } from "@/lib/types";

import { businessDate } from "@/lib/dates";
import { takings } from "@/lib/takings";
import { shiftJson } from "@/routes/shifts/shifts.handlers";

import type { ViewTakingsRoute } from "./reports.routes";

export const viewTakings: TenantRouteHandler<ViewTakingsRoute> = async (c) => {
  const query = c.req.valid("query");
  const from = query.from ?? businessDate();
  const to = query.to ?? from;
  const report = await takings(c.var.db, c.var.facility.id, from, to, { userId: c.var.user!.id, membershipId: c.var.membership.id });
  return c.json({ ...report, shifts: report.shifts.map(shiftJson) }, HttpStatusCodes.OK);
};
