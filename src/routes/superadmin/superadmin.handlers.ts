import { asc, desc, eq, isNull } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import { facilities, invitations, memberships, priceLists } from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import { isUniqueViolation, pgConstraintName } from "@/lib/db-errors";
import { createInvitation, FirstAdminError, inviteFirstAdminAgain } from "@/lib/invitations";
import { ACCESSION_SERIES, CLINICAL_SERIES, FISCAL_SERIES, registerSeries, STOCK_SERIES } from "@/lib/number-series";
import { nudgingAfterCommit } from "@/lib/outbox-nudge";
import { exportSignInLog, resetTwoStepSignIn, TwoFactorResetError } from "@/lib/sign-in-support";

import type { CreateFacilityRoute, ExportSignInEventsRoute, InviteFirstAdminRoute, ListFacilitiesRoute, ResetTwoFactorRoute, SetSmsSenderRoute } from "./superadmin.routes";

/**
 * The superadmin plane runs on the OWNER connection, by design: creating a
 * facility is the one write that happens before any tenant exists, and the
 * runtime role holds no INSERT on `facilities` at all. Everything onboarding
 * creates commits together, so a facility never exists without its number
 * series or its first admin's invitation.
 */
export const createFacility: AppRouteHandler<CreateFacilityRoute> = async (c) => {
  const body = c.req.valid("json");
  const superadmin = c.var.user!;

  try {
    // The first admin's invitation email is nudged out once this commits.
    const created = await nudgingAfterCommit(() => db.transaction(async (tx) => {
      const [facility] = await tx
        .insert(facilities)
        .values({
          name: body.name,
          kmhfrCode: body.kmhfrCode.toUpperCase(),
          kephLevel: body.kephLevel,
          county: body.county ?? null,
          status: "active",
          paperNumberPrefix: body.numbering.paperNumberPrefix.toUpperCase(),
        })
        .returning();

      await registerSeries(tx, {
        facilityId: facility.id,
        kind: "outpatient",
        prefix: body.numbering.outpatientPrefix,
        resetPeriod: "never",
        startAt: body.numbering.nextOutpatientNumber,
      });
      await registerSeries(tx, {
        facilityId: facility.id,
        kind: "inpatient",
        prefix: body.numbering.inpatientPrefix,
        resetPeriod: "never",
        startAt: body.numbering.nextInpatientNumber,
      });
      // Each admission's own number, restarting every year: ADM-2026-0001.
      await registerSeries(tx, {
        facilityId: facility.id,
        kind: "admission",
        prefix: "ADM-",
        resetPeriod: "yearly",
      });
      // Fiscal documents, numbered at finalisation (rule 20): INV-2026-000123.
      for (const [kind, prefix] of FISCAL_SERIES)
        await registerSeries(tx, { facilityId: facility.id, kind, prefix, padding: 6, resetPeriod: "yearly" });
      // Clinical documents, numbered as they are issued: RX-2026-000123.
      for (const [kind, prefix] of CLINICAL_SERIES)
        await registerSeries(tx, { facilityId: facility.id, kind, prefix, padding: 6, resetPeriod: "yearly" });
      // The stores' deliveries and transfers, numbered as they are entered: GRN-2026-000123, TRF-2026-000123.
      for (const [kind, prefix] of STOCK_SERIES)
        await registerSeries(tx, { facilityId: facility.id, kind, prefix, padding: 6, resetPeriod: "yearly" });
      // Specimens, numbered as they are taken: L-20261111-017.
      await registerSeries(tx, { facilityId: facility.id, ...ACCESSION_SERIES });
      // The list that prices the patient account; payers' lists come later.
      await tx.insert(priceLists).values({ facilityId: facility.id, name: "Cash", kind: "cash" });

      await recordAudit(tx, {
        facilityId: facility.id,
        actorId: superadmin.id,
        action: "facility.created",
        entityType: "facility",
        entityId: facility.id,
        summary: `Onboarded ${facility.name} (KMHFR ${facility.kmhfrCode})`,
      });

      const invitation = await createInvitation(tx, {
        facilityId: facility.id,
        email: body.admin.email,
        name: body.admin.name,
        roles: ["facility_admin"],
        invitedBy: superadmin.id,
      });

      return { facility, invitationId: invitation.id };
    }));

    const { facility } = created;
    return c.json({
      id: facility.id,
      name: facility.name,
      kmhfrCode: facility.kmhfrCode,
      kephLevel: facility.kephLevel,
      status: facility.status,
      createdAt: facility.createdAt.toISOString(),
      adminInvitationId: created.invitationId,
    }, HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (isUniqueViolation(err) && pgConstraintName(err) === "facilities_kmhfrCode_unique") {
      return c.json(
        { message: "A facility with that KMHFR code already exists" },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }
};

export const listFacilities: AppRouteHandler<ListFacilitiesRoute> = async (c) => {
  const rows = await db
    .select({
      id: facilities.id,
      name: facilities.name,
      kmhfrCode: facilities.kmhfrCode,
      kephLevel: facilities.kephLevel,
      status: facilities.status,
      createdAt: facilities.createdAt,
    })
    .from(facilities)
    .orderBy(asc(facilities.name), asc(facilities.id));

  // Where nobody has ever joined, the latest invitation is the first admin's: only a member can send any other.
  const awaited = await db
    .selectDistinctOn([invitations.facilityId], {
      facilityId: invitations.facilityId,
      name: invitations.name,
      email: invitations.email,
      expiresAt: invitations.expiresAt,
    })
    .from(invitations)
    .leftJoin(memberships, eq(memberships.facilityId, invitations.facilityId))
    .where(isNull(memberships.id))
    .orderBy(invitations.facilityId, desc(invitations.createdAt));
  const awaitedAt = new Map(awaited.map(({ facilityId, ...admin }) => [facilityId, awaitedAdmin(admin)]));

  return c.json({
    facilities: rows.map(r => ({ ...r, createdAt: r.createdAt.toISOString(), awaitedAdmin: awaitedAt.get(r.id) ?? null })),
  }, HttpStatusCodes.OK);
};

function awaitedAdmin(invitation: { name: string; email: string; expiresAt: Date }) {
  return { name: invitation.name, email: invitation.email, expiresAt: invitation.expiresAt.toISOString() };
}

/** A facility's first admin invited again, while nobody has joined it (lib/invitations.ts). */
export const inviteFirstAdmin: AppRouteHandler<InviteFirstAdminRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { name, email } = c.req.valid("json");
  try {
    const invitation = await nudgingAfterCommit(() => db.transaction(tx => inviteFirstAdminAgain(tx, { facilityId: id, name, email, invitedBy: c.var.user!.id })));
    return c.json(awaitedAdmin(invitation), HttpStatusCodes.CREATED);
  }
  catch (err) {
    if (!(err instanceof FirstAdminError))
      throw err;
    if (err.code === "not_found")
      return c.json({ message: err.message }, HttpStatusCodes.NOT_FOUND);
    return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
  }
};

/** Sets the sender a facility's SMS go out under, audited in its own log. */
export const setSmsSender: AppRouteHandler<SetSmsSenderRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { senderId } = c.req.valid("json");
  const superadmin = c.var.user!;

  const updated = await db.transaction(async (tx) => {
    const [current] = await tx.select({ smsSenderId: facilities.smsSenderId }).from(facilities).where(eq(facilities.id, id)).for("update").limit(1);
    if (!current)
      return null;
    const [facility] = await tx.update(facilities).set({ smsSenderId: senderId }).where(eq(facilities.id, id)).returning();
    await recordAudit(tx, {
      facilityId: id,
      actorId: superadmin.id,
      action: "facility.updated",
      entityType: "facility",
      entityId: id,
      summary: senderId ? `Set the SMS sender to ${senderId}` : "Cleared the SMS sender",
      detail: { smsSenderId: { from: current.smsSenderId, to: senderId } },
    });
    return facility;
  });

  if (!updated)
    return c.json({ message: "Not Found" }, HttpStatusCodes.NOT_FOUND);
  return c.json({ id: updated.id, smsSenderId: updated.smsSenderId }, HttpStatusCodes.OK);
};

/** The sign-in log between two Nairobi dates, as CSV (lib/sign-in-support.ts). */
export const exportSignInEvents: AppRouteHandler<ExportSignInEventsRoute> = async (c) => {
  const { from, to } = c.req.valid("query");
  const csv = await exportSignInLog(from, to, c.var.user!.id);
  return c.body(csv, HttpStatusCodes.OK, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="sign-in-log-${from}-to-${to}.csv"`,
    "cache-control": "no-store",
  });
};

/** Someone's two-step sign-in reset by Brixa support (lib/sign-in-support.ts). */
export const resetTwoFactor: AppRouteHandler<ResetTwoFactorRoute> = async (c) => {
  const { email, reason } = c.req.valid("json");
  try {
    return c.json(await resetTwoStepSignIn({ email, reason }, c.var.user!.id), HttpStatusCodes.OK);
  }
  catch (err) {
    if (!(err instanceof TwoFactorResetError))
      throw err;
    if (err.code === "not_found")
      return c.json({ message: err.message }, HttpStatusCodes.NOT_FOUND);
    return c.json({ message: err.message, code: err.code }, HttpStatusCodes.CONFLICT);
  }
};
