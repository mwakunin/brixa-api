import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, Person, StaffMember } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, breakGlassGrants, memberships, standInActs, user } from "@/db/schema";
import { addDays } from "@/lib/dates";
import { addMembership, resetDb, signedInUser } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** Stand-ins (gap 47) and the Approvals list (gap 32). */

let h: Hospital;
/** A senior nurse, who decides nothing in Approvals unless named to stand in. */
let deputy: StaffMember;

beforeEach(async () => {
  await resetDb();
  h = await hospital();
  const person = await signedInUser();
  const membership = await addMembership(person.id, h.facility.id, ["nurse"]);
  deputy = { ...person, actor: { userId: person.id, membershipId: membership.id } };
  await call("POST", "/cashier-shifts", h.facility.id, h.cashier, { openingFloatCents: 500_000 });
});

async function refusal(res: Response) {
  return [res.status, (await res.json()).code];
}

function name(who: StaffMember, forRole: string, startsOn = TODAY, endsOn = addDays(TODAY, 6), as: Person = h.admin) {
  return call("POST", "/stand-ins", h.facility.id, as, { membershipId: who.actor.membershipId, forRole, startsOn, endsOn });
}

/** A KES 508 bill, finalised, for a patient; returns the invoice. */
async function billed() {
  const patientId = await h.patient();
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd" })).json()).id;
  for (const [item, quantity] of [[h.items.consultation, "1"], [h.items.tablet, "3"]])
    await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: item, quantity, reason: "Before P3" });
  const invoiceId = (await (await call("POST", `/encounters/${encounterId}/invoices`, h.facility.id, h.clerk, { kind: "final" })).json()).id as string;
  await call("POST", `/invoices/${invoiceId}/finalise`, h.facility.id, h.clerk);
  return { patientId, invoiceId };
}

async function waiver() {
  const { invoiceId } = await billed();
  return (await call("POST", `/invoices/${invoiceId}/adjustments`, h.facility.id, h.cashier, { kind: "waiver", amountCents: 10_000, reason: "Staff discount" })).json();
}

const approvals = async (as: Person, query = "") => call("GET", `/approvals${query}`, h.facility.id, as);

describe("stand-ins", () => {
  it("are named by the facility admin, from today for at most 31 days, never oneself nor someone who holds the role", async () => {
    await db.update(user).set({ name: "Wanjiku Deputy" }).where(eq(user.id, deputy.id));
    await db.update(user).set({ name: "Amina Admin" }).where(eq(user.id, h.admin.id));

    expect((await name(deputy, "finance_manager", TODAY, TODAY, h.finance)).status).toBe(403);
    expect((await name(deputy, "finance_manager", addDays(TODAY, -1))).status).toBe(422);
    expect((await name(deputy, "finance_manager", TODAY, addDays(TODAY, 31))).status).toBe(422);
    expect((await name(deputy, "finance_manager", addDays(TODAY, 2), addDays(TODAY, 1))).status).toBe(422);
    expect(await refusal(await name(h.admin, "finance_manager"))).toEqual([409, "own_stand_in"]);
    // However the id is typed, and a day that is not one is refused as such.
    const shouting = { ...h.admin, actor: { ...h.admin.actor, membershipId: h.admin.actor.membershipId.toUpperCase() } };
    expect(await refusal(await name(shouting, "finance_manager"))).toEqual([409, "own_stand_in"]);
    expect((await name(deputy, "finance_manager", "soon")).status).toBe(422);
    expect(await refusal(await name(h.finance, "finance_manager"))).toEqual([409, "holds_role"]);
    expect((await call("POST", "/stand-ins", h.facility.id, h.admin, { membershipId: crypto.randomUUID(), forRole: "facility_admin", startsOn: TODAY, endsOn: TODAY })).status).toBe(404);

    const named = await name(deputy, "facility_admin", TODAY, addDays(TODAY, 30));
    expect(named.status).toBe(201);
    const standIn = await named.json();
    expect(standIn).toMatchObject({
      membershipId: deputy.actor.membershipId,
      name: "Wanjiku Deputy",
      forRole: "facility_admin",
      startsOn: TODAY,
      endsOn: addDays(TODAY, 30),
      state: "current",
      namedByName: "Amina Admin",
      endedAt: null,
    });
    const later = await (await name(deputy, "finance_manager", addDays(TODAY, 1), addDays(TODAY, 1))).json();
    expect(later.state).toBe("upcoming");
    expect((await (await call("GET", "/stand-ins", h.facility.id, h.admin)).json()).standIns.map((s: { id: string }) => s.id)).toEqual([later.id, standIn.id]);

    const end = () => call("POST", `/stand-ins/${standIn.id}/end`, h.facility.id, h.admin);
    expect(await (await end()).json()).toMatchObject({ state: "ended", endedByName: "Amina Admin" });
    expect(await refusal(await end())).toEqual([409, "already_ended"]);

    const actions = await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, standIn.id));
    expect(actions.map(a => a.action).sort()).toEqual(["stand_in.ended", "stand_in.named"]);

    // Ended, never edited or removed.
    await expect(pool.query("UPDATE stand_ins SET ends_on = ends_on + 1 WHERE id = $1", [later.id])).rejects.toMatchObject({ code: "23001" });
    await expect(pool.query("DELETE FROM stand_ins WHERE id = $1", [later.id])).rejects.toMatchObject({ code: "23001" });
  });

  it("decide what the absent person decides, from the first day to the last, and say so", async () => {
    await db.update(user).set({ name: "Wanjiku Deputy" }).where(eq(user.id, deputy.id));
    const first = await waiver();
    const approve = (id: string) => call("POST", `/adjustments/${id}/approve`, h.facility.id, deputy);

    expect((await approve(first.id)).status).toBe(403);
    expect((await approvals(deputy)).status).toBe(403);
    const upcoming = await (await name(deputy, "finance_manager", addDays(TODAY, 1), addDays(TODAY, 3))).json();
    expect((await approve(first.id)).status).toBe(403);
    expect((await call("GET", "/me/facilities", h.facility.id, deputy).then(r => r.json())).facilities[0].standingIn).toEqual([]);

    await call("POST", `/stand-ins/${upcoming.id}/end`, h.facility.id, h.admin);
    const standIn = await (await name(deputy, "finance_manager", TODAY, addDays(TODAY, 3))).json();
    const standing = [{ forRole: "finance_manager", endsOn: addDays(TODAY, 3) }];
    expect((await (await call("GET", "/me/facilities", h.facility.id, deputy)).json()).facilities[0].standingIn).toEqual(standing);
    expect((await (await call("GET", "/facility", h.facility.id, deputy)).json()).standingIn).toEqual(standing);

    // What they read to decide, and the decision.
    expect((await call("GET", "/price-changes", h.facility.id, deputy)).status).toBe(200);
    expect((await call("GET", "/stock-adjustments", h.facility.id, deputy)).status).toBe(200);
    const waiting = await (await approvals(deputy)).json();
    expect(waiting.types.map((t: { type: string }) => t.type)).toEqual(["waiver", "credit_note", "write_off", "adjustment_reversal", "refund", "payment_reversal", "price_change", "stock_adjustment"]);
    expect(waiting.waiting.map((a: { id: string }) => a.id)).toEqual([first.id]);
    expect((await approve(first.id)).status).toBe(200);
    expect(await refusal(await approve(first.id))).toEqual([409, "not_pending"]);
    expect(await db.select({ standInId: standInActs.standInId, invoiceAdjustmentId: standInActs.invoiceAdjustmentId }).from(standInActs)).toEqual([{ standInId: standIn.id, invoiceAdjustmentId: first.id }]);
    // Each act names exactly one request, by its own column.
    await expect(pool.query("INSERT INTO stand_in_acts (facility_id, stand_in_id) VALUES ($1, $2)", [h.facility.id, standIn.id])).rejects.toMatchObject({ code: "23514" });

    // The hospital's opening prices were decided today too.
    const { decided } = await (await approvals(h.finance)).json();
    expect(decided.filter((a: { type: string }) => a.type === "waiver")).toEqual([expect.objectContaining({ type: "waiver", id: first.id, status: "approved", decidedByName: "Wanjiku Deputy", standingIn: "finance_manager" })]);

    // Ended early, they decide nothing more; what they decided stands.
    await call("POST", `/stand-ins/${standIn.id}/end`, h.facility.id, h.admin);
    const second = await waiver();
    expect((await approve(second.id)).status).toBe(403);
    expect((await (await call("GET", "/me/facilities", h.facility.id, deputy)).json()).facilities[0].standingIn).toEqual([]);
    await expect(pool.query("DELETE FROM stand_in_acts")).rejects.toMatchObject({ code: "23001" });
  });

  it("lapse when the member's access ends: one who returns stands in only if named again", async () => {
    const approve = (id: string) => call("POST", `/adjustments/${id}/approve`, h.facility.id, deputy);
    const standingIn = async () => (await (await call("GET", "/me/facilities", h.facility.id, deputy)).json()).facilities[0].standingIn;
    const states = async () => Object.fromEntries((await (await call("GET", "/stand-ins", h.facility.id, h.admin)).json()).standIns.map((s: { id: string; state: string }) => [s.id, s.state]));
    const before = await (await name(deputy, "finance_manager")).json();
    const upcoming = await (await name(deputy, "facility_admin", addDays(TODAY, 1), addDays(TODAY, 2))).json();
    // Their access ended and they were invited back, after the stand-in was named.
    await db.update(memberships).set({ returnedAt: sql`now()` }).where(eq(memberships.id, deputy.actor.membershipId));

    expect((await approve((await waiver()).id)).status).toBe(403);
    expect(await standingIn()).toEqual([]);
    expect((await (await call("GET", "/facility", h.facility.id, deputy)).json()).standingIn).toEqual([]);
    // The list says so: neither will ever stand.
    expect(await states()).toEqual({ [before.id]: "ended", [upcoming.id]: "ended" });

    const again = await (await name(deputy, "finance_manager")).json();
    expect((await approve((await waiver()).id)).status).toBe(200);
    expect(await standingIn()).toEqual([{ forRole: "finance_manager", endsOn: addDays(TODAY, 6) }]);
    expect((await states())[again.id]).toBe("current");
  });

  it("review a break-glass for the in-charge, never their own", async () => {
    const patientId = await h.patient();
    const grant = async (to: StaffMember) => (await db.insert(breakGlassGrants).values({
      facilityId: h.facility.id,
      patientId,
      grantedTo: to.actor.membershipId,
      reason: "Collapsed in casualty",
      grantedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    }).returning())[0];
    const own = await grant(deputy);
    const other = await grant(h.nurse);
    await name(deputy, "facility_admin");
    const review = (id: string) => call("POST", `/break-glass/${id}/review`, h.facility.id, deputy, {});

    const { waiting } = await (await approvals(deputy)).json();
    expect(waiting).toEqual([expect.objectContaining({ type: "break_glass", id: other.id, patient: expect.objectContaining({ id: patientId }), reason: "Collapsed in casualty", status: "pending" })]);
    expect(await refusal(await review(own.id))).toEqual([409, "own_grant"]);
    expect((await review(other.id)).status).toBe(200);
    const { decided } = await (await approvals(h.admin)).json();
    expect(decided.filter((a: { type: string }) => a.type === "break_glass")).toEqual([expect.objectContaining({ type: "break_glass", id: other.id, status: "reviewed", standingIn: "facility_admin" })]);
  });
});

describe("approvals", () => {
  it("list what each person may decide, never their own, and what was decided by anyone", async () => {
    await db.update(user).set({ name: "Neema Cashier" }).where(eq(user.id, h.cashier.id));
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const asked = await waiver();
    const itemId = h.items.consultation;
    const change = await (await call("POST", "/price-changes", h.facility.id, h.finance, { effectiveFrom: TODAY, reason: "Tariff review", lines: [{ billableItemId: itemId, unitPriceCents: 60_000 }] })).json();
    // A payment finance took, which the clerk asks to reverse: never finance's to decide.
    const { patientId, invoiceId } = await billed();
    const taken = await (await call("POST", "/payments", h.facility.id, h.finance, { patientId, invoiceId, amountCents: 50_800, method: "bank", reference: "FT1234" })).json();
    const reversal = await (await call("POST", `/payments/${taken.id}/reversals`, h.facility.id, h.clerk, { reason: "wrong_amount", note: "Was KES 580" })).json();

    expect((await approvals(h.cashier)).status).toBe(403);
    expect((await approvals(h.auditor)).status).toBe(403);
    expect((await approvals(h.finance, `?decidedSince=${addDays(TODAY, -32)}`)).status).toBe(422);

    const finance = await (await approvals(h.finance)).json();
    expect(finance.types).toContainEqual({ type: "waiver", waiting: 1 });
    expect(finance.types).toContainEqual({ type: "price_change", waiting: 0 });
    expect(finance.types.map((t: { type: string }) => t.type)).not.toContain("break_glass");
    expect(finance.waiting).toEqual([expect.objectContaining({
      type: "waiver",
      id: asked.id,
      requestedBy: h.cashier.actor.membershipId,
      requestedByName: "Neema Cashier",
      patient: expect.objectContaining({ name: "Test Patient" }),
      amountCents: 10_000,
      reference: expect.any(String),
      reason: "Staff discount",
      status: "pending",
      decidedBy: null,
      standingIn: null,
      rejectionReason: null,
    })]);

    const admin = await (await approvals(h.admin)).json();
    expect(admin.types.map((t: { type: string }) => t.type)).toEqual(["waiver", "credit_note", "write_off", "adjustment_reversal", "refund", "payment_reversal", "price_change", "stock_adjustment", "break_glass"]);
    expect(admin.waiting.map((a: { type: string; id: string }) => [a.type, a.id])).toEqual([
      ["payment_reversal", reversal.id],
      ["price_change", change.id],
      ["waiver", asked.id],
    ]);
    expect(admin.waiting[0]).toMatchObject({ amountCents: 50_800, reference: taken.receiptNumber, reason: "Wrong amount: Was KES 580" });
    expect(admin.waiting[1]).toMatchObject({ patient: null, amountCents: null, requestedByName: "Baraka Mwangi" });

    await call("POST", `/adjustments/${asked.id}/approve`, h.facility.id, h.finance);
    await call("POST", `/price-changes/${change.id}/reject`, h.facility.id, h.admin, { reason: "talk_first" });
    const after = await (await approvals(h.admin)).json();
    expect(after.waiting.map((a: { id: string }) => a.id)).toEqual([reversal.id]);
    // Then the hospital's opening prices, decided today too.
    expect(after.decided.slice(0, 2)).toEqual([
      expect.objectContaining({ type: "price_change", id: change.id, status: "rejected", rejectionReason: "talk_first", standingIn: null }),
      expect.objectContaining({ type: "waiver", id: asked.id, status: "approved", decidedByName: "Baraka Mwangi" }),
    ]);
    expect((await approvals(h.admin, `?decidedSince=${addDays(TODAY, 1)}`).then(r => r.json())).decided).toEqual([]);

    const listed = await db.select({ actorId: auditLog.actorId }).from(auditLog).where(eq(auditLog.action, "approval.listed"));
    expect(listed.length).toBe(4);
  });

  it("give what waits a page at a time, newest first, with how many of each type wait in all", async () => {
    const asked = [await waiver(), await waiver(), await waiver()];

    const page = await (await approvals(h.finance, "?offset=1")).json();

    expect(page.types).toContainEqual({ type: "waiver", waiting: 3 });
    expect(page.waiting.map((a: { id: string }) => a.id)).toEqual([asked[1].id, asked[0].id]);
    expect((await approvals(h.finance, "?offset=-1")).status).toBe(422);
  });
});
