import type { Context } from "hono";

import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { TenantBindings, TenantRouteHandler } from "@/lib/types";

import { facilities } from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import { sampleDefinition } from "@/lib/document-pdf";
import { dataUrl, FACILITY_IMAGE_TYPES, facilityImage, FacilityImageError, picturesOf, prepareImage, setFacilityImage as setImage } from "@/lib/facility-images";
import { renderPdf } from "@/lib/pdf";
import { normalizePhone } from "@/lib/phone";
import { currentStandIns } from "@/lib/stand-ins";

import type { GetFacilityImageRoute, GetFacilityRoute, SampleFacilityImageRoute, SetFacilityImageRoute, UpdateFacilityRoute } from "./facility.routes";

/**
 * The facility's own row. No WHERE clause, on purpose: RLS scopes
 * `facilities` by its own primary key, so the tenant transaction can see
 * exactly one row.
 */
async function facilityRow(tx: AppDb) {
  const [row] = await tx
    .select({
      id: facilities.id,
      name: facilities.name,
      status: facilities.status,
      kmhfrCode: facilities.kmhfrCode,
      kephLevel: facilities.kephLevel,
      county: facilities.county,
      phone: facilities.phone,
      address: facilities.address,
      smsSenderId: facilities.smsSenderId,
      paperNumberPrefix: facilities.paperNumberPrefix,
      logoId: facilities.logoId,
      letterheadId: facilities.letterheadId,
    })
    .from(facilities);
  return row;
}

/** With the caller's membership: their roles, and whose they hold today as a stand-in (gap 47). */
async function facilityJson(c: Context<TenantBindings>, row: Awaited<ReturnType<typeof facilityRow>>) {
  const standingIn = (await currentStandIns(c.var.db, c.var.membership.id)).map(({ forRole, endsOn }) => ({ forRole, endsOn }));
  return { ...row, membershipId: c.var.membership.id, roles: c.var.membership.roles, standingIn };
}

export const getFacility: TenantRouteHandler<GetFacilityRoute> = async (c) => {
  return c.json(await facilityJson(c, await facilityRow(c.var.db)), HttpStatusCodes.OK);
};

const NAMED = { phone: "phone number", address: "address" } as const;

export const updateFacility: TenantRouteHandler<UpdateFacilityRoute> = async (c) => {
  const body = c.req.valid("json");
  const wanted = {
    ...(body.phone === undefined ? {} : { phone: body.phone === null ? null : normalizePhone(body.phone) }),
    ...(body.address === undefined ? {} : { address: body.address }),
  };
  // Locked, so a change in flight commits first and the audit names what it left.
  const [current] = await c.var.db.select({ phone: facilities.phone, address: facilities.address }).from(facilities).where(eq(facilities.id, c.var.facility.id)).for("update");
  const changed = (Object.keys(wanted) as (keyof typeof wanted)[]).filter(key => current[key] !== wanted[key]);
  if (changed.length > 0) {
    await c.var.db.update(facilities).set(Object.fromEntries(changed.map(key => [key, wanted[key]]))).where(eq(facilities.id, c.var.facility.id));
    await recordAudit(c.var.db, {
      facilityId: c.var.facility.id,
      actorId: c.var.user!.id,
      action: "facility.updated",
      entityType: "facility",
      entityId: c.var.facility.id,
      summary: changed.map(key => `${wanted[key] ? "Set" : "Cleared"} the facility's ${NAMED[key]}`).join("; "),
      detail: Object.fromEntries(changed.map(key => [key, { from: current[key], to: wanted[key] }])),
    });
  }
  return c.json(await facilityJson(c, await facilityRow(c.var.db)), HttpStatusCodes.OK);
};

/** The picture as it will be kept, or why it cannot be used. */
async function prepared(kind: Parameters<typeof prepareImage>[0], file: string) {
  try {
    return await prepareImage(kind, Buffer.from(file, "base64"));
  }
  catch (err) {
    if (err instanceof FacilityImageError)
      return err;
    throw err;
  }
}

export const setFacilityImage: TenantRouteHandler<SetFacilityImageRoute> = async (c) => {
  const { kind } = c.req.valid("param");
  const { file } = c.req.valid("json");
  const image = file === null ? null : await prepared(kind, file);
  if (image instanceof FacilityImageError)
    return c.json({ message: image.message, code: image.code }, HttpStatusCodes.CONFLICT);
  await setImage(c.var.db, { facilityId: c.var.facility.id, kind, image, actor: { userId: c.var.user!.id, membershipId: c.var.membership.id } });
  return c.json(await facilityJson(c, await facilityRow(c.var.db)), HttpStatusCodes.OK);
};

export const sampleFacilityImage: TenantRouteHandler<SampleFacilityImageRoute> = async (c) => {
  const { kind } = c.req.valid("param");
  const image = await prepared(kind, c.req.valid("json").file);
  if (image instanceof FacilityImageError)
    return c.json({ message: image.message, code: image.code }, HttpStatusCodes.CONFLICT);
  const issuer = await facilityRow(c.var.db);
  // As it would print once set: a logo gives way to a letterhead the facility has.
  const pictures = { ...await picturesOf(c.var.db, issuer.id, issuer), [kind]: dataUrl(kind, image.bytes) };
  const pdf = await renderPdf(sampleDefinition(issuer.id, issuer, pictures));
  return c.body(new Uint8Array(pdf), HttpStatusCodes.OK, { "content-type": "application/pdf", "cache-control": "no-store" });
};

export const getFacilityImage: TenantRouteHandler<GetFacilityImageRoute> = async (c) => {
  const image = await facilityImage(c.var.db, c.var.facility.id, c.req.valid("param").id);
  if (!image)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
  return c.body(new Uint8Array(image.bytes), HttpStatusCodes.OK, {
    "content-type": FACILITY_IMAGE_TYPES[image.kind],
    // Asked for again each time, so a browser shows it to nobody whose membership has ended, or who signs in after.
    "cache-control": "private, no-cache",
  });
};
