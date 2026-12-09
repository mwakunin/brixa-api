import { and, eq } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, charges, encounters, orderItems, patients, queueEntries } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { SCHEDULED_JOBS } from "@/jobs/scheduled";
import { closeStaleVisits } from "@/jobs/visits";
import { loadDrugCatalogue } from "@/lib/drug-catalogue-load";
import { loadIcd11 } from "@/lib/icd11-load";
import { standingOf } from "@/lib/open-visits";
import { addMembership, backendPid, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/**
 * Gaps 43 and 44 of the second staff walkthrough (decided 2026-12-08): a
 * patient who has gone, even once called in; the visits still open at
 * closing; and what closes by itself.
 */

let h: Hospital;
let frontDesk: StaffMember;
let doctor: StaffMember;
let labTech: StaffMember;
let clinic: string;
let mrdt: string;

async function staff(roles: Parameters<typeof addMembership>[2]): Promise<StaffMember> {
  const user = await signedInUser();
  const membership = await addMembership(user.id, h.facility.id, roles);
  return { ...user, actor: { userId: user.id, membershipId: membership.id } };
}

beforeEach(async () => {
  await resetDb();
  await loadDrugCatalogue(await readFile(path.resolve(import.meta.dirname, "../test/fixtures/drug-catalogue-sample.csv"), "utf8"));
  h = await hospital();
  frontDesk = await staff(["records_clerk"]);
  doctor = await staff(["doctor"]);
  labTech = await staff(["lab_tech"]);
  // The facility's one triage point, which every visit joins as it opens unless told otherwise.
  await call("POST", "/service-points", h.facility.id, h.admin, { name: "Triage", kind: "triage" });
  clinic = (await (await call("POST", "/service-points", h.facility.id, h.admin, { name: "General OPD", kind: "consultation" })).json()).id;
  await call("PATCH", `/service-points/${clinic}`, h.facility.id, h.admin, { consultationItemId: h.items.consultation });
  const item = (await (await call("POST", "/billable-items", h.facility.id, h.admin, { code: "MRDT", name: "Malaria RDT", category: "lab" })).json()).id;
  const change = await (await call("POST", "/price-changes", h.facility.id, h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: item, unitPriceCents: 30_000 }] })).json();
  await call("POST", `/price-changes/${change.id}/approve`, h.facility.id, h.finance);
  mrdt = (await (await call("POST", "/lab-tests", h.facility.id, h.admin, {
    billableItemId: item,
    specimenType: "blood",
    analytes: [{ code: "MPS", name: "Malaria parasites", resultType: "choice", choices: ["Negative", "Positive"] }],
  })).json()).id;
});

/** A visit waiting at triage, or at `queueAt`; `seen` finishes the patient at triage. */
async function visit(options: { seen?: boolean; queueAt?: string; patientId?: string } = {}) {
  const patientId = options.patientId ?? await h.patient();
  const opened = await (await call("POST", "/encounters", h.facility.id, frontDesk, { patientId, kind: "opd", queueAt: options.queueAt })).json();
  if (options.seen) {
    await call("POST", `/queue-entries/${opened.queue.entryId}/serve`, h.facility.id, h.nurse);
    await call("POST", `/queue-entries/${opened.queue.entryId}/finish`, h.facility.id, h.nurse, { priority: "routine" });
  }
  return { patientId, encounterId: opened.id as string, entryId: opened.queue?.entryId as string, startedAt: opened.startedAt as string };
}

async function orderTest(encounterId: string) {
  return (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: [{ labTestId: mrdt }] })).json();
}

async function owe(encounterId: string) {
  await call("POST", `/encounters/${encounterId}/charges`, h.facility.id, h.clerk, { billableItemId: h.items.consultation, quantity: "1", reason: "Before P3" });
}

const leftUnseen = (encounterId: string, who: StaffMember) => call("POST", `/encounters/${encounterId}/left-unseen`, h.facility.id, who);
const code = async (res: Response) => [res.status, (await res.json()).code];
const row = async (encounterId: string) => (await db.select().from(encounters).where(eq(encounters.id, encounterId)))[0];
const entry = async (entryId: string) => (await db.select().from(queueEntries).where(eq(queueEntries.id, entryId)))[0];
const feeOf = async (entryId: string) => (await db.select().from(charges).where(eq(charges.queueEntryId, entryId)))[0];

async function openedAgo(encounterId: string, hours: number) {
  await pool.query("UPDATE encounters SET started_at = started_at - make_interval(hours => $2) WHERE id = $1", [encounterId, hours]);
}

const NOTHING = { testsToCollect: 0, resultsToCome: 0, medicinesToGive: 0, servicesToDo: 0 };

describe("a patient who has gone", () => {
  it("is marked as left from the queue they wait in, which cancels the clinic's fee and closes the visit", async () => {
    const v = await visit({ queueAt: clinic });
    expect(await feeOf(v.entryId)).toMatchObject({ amountCents: 50_000, cancelledAt: null });

    const res = await leftUnseen(v.encounterId, frontDesk);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      encounter: { id: v.encounterId, status: "closed", closedHow: "left_unseen", queue: null },
      unfinished: NOTHING,
      owedCents: 0,
    });
    expect(await row(v.encounterId)).toMatchObject({ closedBy: frontDesk.actor.membershipId, closedHow: "left_unseen" });
    expect(await entry(v.entryId)).toMatchObject({ status: "left", servingAt: null, endedBy: frontDesk.actor.membershipId });
    expect(await feeOf(v.entryId)).toMatchObject({ cancelledBy: frontDesk.actor.membershipId, cancellationReason: "Left without being seen" });
    expect(await code(await leftUnseen(v.encounterId, frontDesk))).toEqual([409, "not_open"]);
  });

  it("is marked as left once called in, by a clinician, while nothing was recorded since the call", async () => {
    // A test ordered before the call: the patient had gone, and the visit stays open for the test.
    const v = await visit();
    await orderTest(v.encounterId);
    await call("POST", `/queue-entries/${v.entryId}/serve`, h.facility.id, h.nurse);

    expect(await code(await leftUnseen(v.encounterId, frontDesk))).toEqual([409, "being_seen"]);
    const res = await leftUnseen(v.encounterId, h.nurse);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      encounter: { status: "open", closedHow: null, queue: null },
      unfinished: { ...NOTHING, testsToCollect: 1 },
    });
    expect(await entry(v.entryId)).toMatchObject({ status: "left", servedBy: h.nurse.actor.membershipId, endedBy: h.nurse.actor.membershipId });
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.action, "queue.removed"), eq(auditLog.entityId, v.entryId)));
    expect(audit.summary).toBe("The patient had gone when called in");

    // A test ordered since the call: the patient was seen, and the clinician finishes instead.
    const w = await visit();
    await call("POST", `/queue-entries/${w.entryId}/serve`, h.facility.id, h.nurse);
    await orderTest(w.encounterId);
    expect(await code(await leftUnseen(w.encounterId, h.nurse))).toEqual([409, "seen_already"]);
    expect((await entry(w.entryId)).status).toBe("serving");
  });

  it("counts a diagnosis ruled out since the call as seeing the patient, and not one entered in error", async () => {
    await loadIcd11(await readFile(path.resolve(import.meta.dirname, "../test/fixtures/icd11-mms-sample.txt"), "utf8"));
    async function diagnosedThenEnded(reason: "ruled_out" | "entered_in_error") {
      const v = await visit({ queueAt: clinic });
      await call("POST", `/queue-entries/${v.entryId}/serve`, h.facility.id, doctor);
      const diagnosis = await (await call("POST", `/encounters/${v.encounterId}/diagnoses`, h.facility.id, doctor, { code: "1F40.Z", certainty: "provisional" })).json();
      await call("POST", `/diagnoses/${diagnosis.id}/end`, h.facility.id, doctor, { reason });
      return leftUnseen(v.encounterId, doctor);
    }

    expect(await code(await diagnosedThenEnded("ruled_out"))).toEqual([409, "seen_already"]);
    expect((await diagnosedThenEnded("entered_in_error")).status).toBe(200);
  });

  it("counts a diagnosis made before the call and confirmed or ended since as seeing the patient", async () => {
    await loadIcd11(await readFile(path.resolve(import.meta.dirname, "../test/fixtures/icd11-mms-sample.txt"), "utf8"));
    async function diagnosedThenCalled(since?: (diagnosisId: string) => Promise<Response>) {
      const v = await visit({ queueAt: clinic });
      const diagnosis = await (await call("POST", `/encounters/${v.encounterId}/diagnoses`, h.facility.id, doctor, { code: "1F40.Z", certainty: "provisional" })).json();
      await call("POST", `/queue-entries/${v.entryId}/serve`, h.facility.id, doctor);
      if (since)
        expect((await since(diagnosis.id)).status).toBe(200);
      return leftUnseen(v.encounterId, doctor);
    }

    expect(await code(await diagnosedThenCalled(id => call("POST", `/diagnoses/${id}/confirm`, h.facility.id, doctor)))).toEqual([409, "seen_already"]);
    expect(await code(await diagnosedThenCalled(id => call("POST", `/diagnoses/${id}/end`, h.facility.id, doctor, { reason: "ruled_out" })))).toEqual([409, "seen_already"]);
    expect((await diagnosedThenCalled()).status).toBe(200);
  });

  it("counts a service ordered before the call and done since as seeing the patient", async () => {
    const dressing = (await (await call("POST", "/billable-items", h.facility.id, h.admin, { code: "DRESS", name: "Wound dressing", category: "procedure" })).json()).id;
    const change = await (await call("POST", "/price-changes", h.facility.id, h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: dressing, unitPriceCents: 20_000 }] })).json();
    await call("POST", `/price-changes/${change.id}/approve`, h.facility.id, h.finance);
    async function orderedThenCalled(doneSince: boolean) {
      const v = await visit({ queueAt: clinic });
      const [item] = (await (await call("POST", `/encounters/${v.encounterId}/orders`, h.facility.id, doctor, { items: [{ billableItemId: dressing }] })).json()).items;
      await call("POST", `/queue-entries/${v.entryId}/serve`, h.facility.id, doctor);
      if (doneSince)
        expect((await call("POST", `/order-items/${item.id}/done`, h.facility.id, doctor)).status).toBe(200);
      return leftUnseen(v.encounterId, doctor);
    }

    expect(await code(await orderedThenCalled(true))).toEqual([409, "seen_already"]);
    expect((await orderedThenCalled(false)).status).toBe(200);
  });

  it("counts a note begun before the call and signed since as seeing the patient", async () => {
    async function draftedThenCalled(signSince: boolean) {
      const v = await visit({ queueAt: clinic });
      const note = await (await call("POST", `/encounters/${v.encounterId}/notes`, h.facility.id, doctor, { kind: "consultation", plan: "Review in two weeks" })).json();
      await call("POST", `/queue-entries/${v.entryId}/serve`, h.facility.id, doctor);
      if (signSince)
        expect((await call("POST", `/notes/${note.id}/sign`, h.facility.id, doctor)).status).toBe(200);
      return leftUnseen(v.encounterId, doctor);
    }

    expect(await code(await draftedThenCalled(true))).toEqual([409, "seen_already"]);
    expect((await draftedThenCalled(false)).status).toBe(200);
  });

  it("times the patient's leaving after the visit's lock, so a call made while it waits comes first", async () => {
    const v = await visit({ queueAt: clinic });
    let go!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      go = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // A call into the room, committed while the doctor's request waits for the visit.
    const calling = runAsFacility(h.facility.id, async (tx) => {
      try {
        await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, v.encounterId)).for("update");
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
      }
      await mayGo;
      // Read as the API reads its time, in milliseconds: the database's microseconds could fall after the leaving.
      await tx.update(queueEntries)
        .set({ status: "serving", servingAt: new Date(), servedBy: doctor.actor.membershipId })
        .where(eq(queueEntries.id, v.entryId));
    });
    await started;

    const left = leftUnseen(v.encounterId, doctor);
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      go();
    }

    await calling;
    expect((await left).status).toBe(200);
    const ended = await entry(v.entryId);
    expect(ended.status).toBe("left");
    expect(ended.endedAt!.getTime()).toBeGreaterThanOrEqual(ended.servingAt!.getTime());
  });

  it("leaves the visit open while money is owed on it, and says how much", async () => {
    const v = await visit();
    await owe(v.encounterId);

    const res = await leftUnseen(v.encounterId, frontDesk);

    expect(await res.json()).toMatchObject({ encounter: { status: "open", queue: null }, unfinished: NOTHING, owedCents: 50_000 });
    expect((await entry(v.entryId)).status).toBe("left");
  });

  it("is refused for a patient in no queue, and to those who do not open visits", async () => {
    const v = await visit({ seen: true });
    expect(await code(await leftUnseen(v.encounterId, frontDesk))).toEqual([409, "not_queued"]);
    expect((await leftUnseen((await visit()).encounterId, h.cashier)).status).toBe(403);
  });
});

describe("the visits still open", () => {
  it("lists every open outpatient visit, oldest first, with where the patient is, what is left and when it closes by itself", async () => {
    const waiting = await visit({ queueAt: clinic });
    const tested = await visit({ seen: true });
    const order = await orderTest(tested.encounterId);
    await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" });
    await call("POST", `/encounters/${tested.encounterId}/prescriptions`, h.facility.id, doctor, { items: [{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 3 }] });
    const owing = await visit({ seen: true });
    await owe(owing.encounterId);
    const called = await visit();
    await call("POST", `/queue-entries/${called.entryId}/serve`, h.facility.id, h.nurse);
    // Neither an emergency attendance nor a visit cancelled is listed.
    await call("POST", "/encounters", h.facility.id, frontDesk, { patientId: await h.patient(), kind: "emergency" });
    const cancelled = await visit();
    await call("POST", `/encounters/${cancelled.encounterId}/cancel`, h.facility.id, frontDesk, { reason: "Opened in error" });

    const res = await call("GET", "/encounters/open", h.facility.id, frontDesk);

    expect(res.status).toBe(200);
    const { visits } = await res.json();
    expect(visits.map((v: { encounterId: string }) => v.encounterId)).toEqual([waiting, tested, owing, called].map(v => v.encounterId));
    expect(visits[0]).toEqual({
      encounterId: waiting.encounterId,
      startedAt: waiting.startedAt,
      patient: { id: waiting.patientId, name: "Test Patient", opNumber: expect.any(String) },
      queue: expect.objectContaining({ servicePointId: clinic, servicePointName: "General OPD", status: "waiting", servingAt: null }),
      seenAt: null,
      unfinished: NOTHING,
      // The clinic's fee is not counted: marking the patient as left cancels it.
      owedCents: 0,
      state: "waiting",
      closesAt: new Date(new Date(waiting.startedAt).getTime() + 24 * 3600_000).toISOString(),
    });
    expect(visits[1]).toMatchObject({
      queue: null,
      seenAt: expect.any(String),
      unfinished: { ...NOTHING, resultsToCome: 1, medicinesToGive: 1 },
      state: "unfinished",
      closesAt: null,
    });
    expect(visits[2]).toMatchObject({ unfinished: NOTHING, owedCents: 50_000, state: "unfinished", closesAt: null });
    expect(visits[3]).toMatchObject({ queue: { status: "serving" }, state: "unfinished", closesAt: null });

    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "encounter.open_listed"));
    expect(audit).toMatchObject({ actorId: frontDesk.id, entityId: h.facility.id, summary: "Listed the visits still open (4)" });
    expect((await call("GET", "/encounters/open", h.facility.id, doctor)).status).toBe(403);
  });
});

describe("a visit closing by itself", () => {
  it("reads the standing of more open visits than one statement may name", async () => {
    const v = await visit();
    const many = [...Array.from({ length: 33_000 }, () => crypto.randomUUID()), v.encounterId];

    const standing = await runAsFacility(h.facility.id, tx => standingOf(tx, many));

    expect(standing.size).toBe(1);
    expect(standing.get(v.encounterId)).toMatchObject({ state: "waiting", owedCents: 0 });
  });

  it("closes 24 hours after it opened with nothing left, marking a patient still waiting as having left", async () => {
    const old = await visit({ queueAt: clinic });
    const recent = await visit({ queueAt: clinic });
    await openedAgo(old.encounterId, 24);
    await openedAgo(recent.encounterId, 23);

    expect(await closeStaleVisits()).toMatchObject({ closed: 1, failed: 0 });

    expect(await row(old.encounterId)).toMatchObject({ status: "closed", closedBy: null, closedHow: "auto_closed" });
    expect(await entry(old.entryId)).toMatchObject({ status: "left", endedBy: null });
    expect(await feeOf(old.entryId)).toMatchObject({ cancelledBy: null, cancellationReason: "Left without being seen; the visit closed by itself" });
    expect((await row(recent.encounterId)).status).toBe("open");
  });

  it("never closes a visit with work unfinished, money owed, or a patient being seen", async () => {
    const tested = await visit({ seen: true });
    await orderTest(tested.encounterId);
    const owing = await visit({ seen: true });
    await owe(owing.encounterId);
    const called = await visit();
    await call("POST", `/queue-entries/${called.entryId}/serve`, h.facility.id, h.nurse);
    for (const v of [tested, owing, called])
      await openedAgo(v.encounterId, 48);

    expect(await closeStaleVisits()).toMatchObject({ closed: 0, failed: 0 });

    for (const v of [tested, owing, called])
      expect((await row(v.encounterId)).status).toBe("open");
  });

  it("is checked every 15 minutes, with the visits that finished", async () => {
    const old = await visit();
    await openedAgo(old.encounterId, 25);

    expect(await SCHEDULED_JOBS["finish-visits"].run()).toMatchObject({ closed: 1 });
    expect((await row(old.encounterId)).closedHow).toBe("auto_closed");
  });
});

describe("a new visit", () => {
  it.each([
    ["a new visit opened", async (patientId: string) => () => call("POST", "/encounters", h.facility.id, frontDesk, { patientId, kind: "opd" })],
    ["a booking checked in", async (patientId: string) => {
      const booked = await call("POST", "/appointments", h.facility.id, frontDesk, { patientId, servicePointId: clinic, date: TODAY, smsReminders: false });
      expect(booked.status).toBe(201);
      const booking = await booked.json();
      return () => call("POST", `/appointments/${booking.id}/check-in`, h.facility.id, frontDesk, {});
    }],
    ["a follow-up booked during it", async (patientId: string) => () =>
      call("POST", "/appointments", h.facility.id, frontDesk, { patientId, servicePointId: clinic, date: TODAY, smsReminders: false })],
  ])("takes the visit's lock before the patient's, as triage does, so the two never deadlock: %s", async (_, prepare) => {
    const old = await visit();
    await openedAgo(old.encounterId, 48);
    const begin = await prepare(old.patientId);
    let go!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      go = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // Triage's order: the visit, then the patient (allergies).
    const triage = runAsFacility(h.facility.id, async (tx) => {
      try {
        await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, old.encounterId)).for("update");
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
      }
      await mayGo;
      await tx.select({ id: patients.id }).from(patients).where(eq(patients.id, old.patientId)).for("update");
    });
    await started;

    const opened = begin();
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      go();
    }

    const [triaged] = await Promise.allSettled([triage]);
    expect(triaged.status).toBe("fulfilled");
    expect((await opened).status).toBeLessThan(300);
  });

  it("closes the patient's open visit from an earlier day, whatever is left in it; one from today still blocks it", async () => {
    const old = await visit();
    const order = await orderTest(old.encounterId);
    await openedAgo(old.encounterId, 48);

    const res = await call("POST", "/encounters", h.facility.id, frontDesk, { patientId: old.patientId, kind: "opd" });

    expect(res.status).toBe(201);
    expect(await row(old.encounterId)).toMatchObject({ status: "closed", closedBy: null, closedHow: "auto_closed" });
    expect(await entry(old.entryId)).toMatchObject({ status: "left", endedBy: null });
    // Its test stays with the lab.
    const [item] = await db.select().from(orderItems).where(eq(orderItems.id, order.items[0].id));
    expect(item.status).toBe("ordered");
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.action, "encounter.closed"), eq(auditLog.entityId, old.encounterId)));
    expect(audit).toMatchObject({ actorId: frontDesk.id, summary: "Closed by itself as the patient began a new visit: it was open from an earlier day" });

    const again = await call("POST", "/encounters", h.facility.id, frontDesk, { patientId: old.patientId, kind: "opd" });
    expect(await code(again)).toEqual([409, "already_open"]);
  });

  it("closes the earlier visit when it has its lock, not when the new one was asked for", async () => {
    const old = await visit();
    await openedAgo(old.encounterId, 48);
    let release!: () => void;
    let ready!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    const held = runAsFacility(h.facility.id, async (tx) => {
      try {
        await tx.select({ id: encounters.id }).from(encounters).where(eq(encounters.id, old.encounterId)).for("update");
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const opened = call("POST", "/encounters", h.facility.id, frontDesk, { patientId: old.patientId, kind: "opd" });
    let releasedAt: Date;
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    finally {
      releasedAt = new Date();
      release();
      await held;
    }

    expect((await opened).status).toBe(201);
    expect((await row(old.encounterId)).endedAt!.getTime()).toBeGreaterThanOrEqual(releasedAt.getTime());
    expect((await entry(old.entryId)).endedAt!.getTime()).toBeGreaterThanOrEqual(releasedAt.getTime());
  });
});
