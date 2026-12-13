import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db, { pool } from "@/db";
import { auditLog, documents } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { releaseResult } from "@/lib/lab-results";
import { addMembership, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** P3 slice 5b: results, flagged and verified, and the printed lab report. */

let h: Hospital;
let doctor: StaffMember;
let labTech: StaffMember;
let supervisor: StaffMember;
let tests: { hb: string; mrdt: string; urine: string };
let analytes: { hgb: string; comment: string; mps: string; urine: string };

async function staff(roles: Parameters<typeof addMembership>[2]): Promise<StaffMember> {
  const user = await signedInUser();
  const membership = await addMembership(user.id, h.facility.id, roles);
  return { ...user, actor: { userId: user.id, membershipId: membership.id } };
}

async function labTest(code: string, specimenType: string, testAnalytes: unknown[]) {
  const item = (await (await call("POST", "/billable-items", h.facility.id, h.admin, { code, name: `${code} test`, category: "lab" })).json()).id;
  const change = await (await call("POST", "/price-changes", h.facility.id, h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: item, unitPriceCents: 30_000 }] })).json();
  await call("POST", `/price-changes/${change.id}/approve`, h.facility.id, h.finance);
  return (await call("POST", "/lab-tests", h.facility.id, h.admin, { billableItemId: item, specimenType, analytes: testAnalytes })).json();
}

beforeEach(async () => {
  await resetDb();
  h = await hospital();
  doctor = await staff(["doctor"]);
  labTech = await staff(["lab_tech"]);
  supervisor = await staff(["lab_supervisor"]);
  const hb = await labTest("HB", "blood", [
    {
      code: "HGB",
      name: "Haemoglobin",
      resultType: "numeric",
      unit: "g/dL",
      criticalLow: 7,
      criticalHigh: 20,
      ranges: [
        { sex: "male", ageFromDays: 6570, low: 13.5, high: 17.5 },
        { sex: "female", ageFromDays: 6570, low: 12, high: 15.5 },
        { sex: "any", ageFromDays: 0, ageToDays: 6570, low: 11, high: 16 },
      ],
    },
    { code: "COMMENT", name: "Comment", resultType: "text" },
  ]);
  const mrdt = await labTest("MRDT", "blood", [{ code: "MPS", name: "Malaria parasites", resultType: "choice", choices: ["Negative", "Positive"], abnormalChoices: ["Positive"] }]);
  const urine = await labTest("URINE", "urine", [{ code: "APP", name: "Appearance", resultType: "text" }]);
  tests = { hb: hb.id, mrdt: mrdt.id, urine: urine.id };
  analytes = { hgb: hb.analytes[0].id, comment: hb.analytes[1].id, mps: mrdt.analytes[0].id, urine: urine.analytes[0].id };
});

/** A visit with `labTestIds` ordered, and a blood specimen taken in the lab for the blood ones. */
async function tested(labTestIds = [tests.hb, tests.mrdt]) {
  const patientId = await h.patient();
  const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd", queueAt: null })).json()).id as string;
  const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: labTestIds.map(labTestId => ({ labTestId })) })).json();
  const item = (code: string) => order.items.find((i: { code: string }) => i.code === code).id as string;
  const specimen = await (await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" })).json();
  return { patientId, encounterId, orderId: order.id as string, item, specimenId: specimen.id as string };
}

function enter(specimenId: string, body: Record<string, unknown>, who: StaffMember = labTech) {
  return call("POST", `/specimens/${specimenId}/results`, h.facility.id, who, body);
}
function act(resultId: string, action: "release" | "verify", body: Record<string, unknown> = {}, who: StaffMember = supervisor) {
  return call("POST", `/lab-results/${resultId}/${action}`, h.facility.id, who, body);
}
async function clinicianSees(encounterId: string) {
  return (await call("GET", `/encounters/${encounterId}/lab-results`, h.facility.id, doctor)).json();
}
function hb(t: { item: (code: string) => string }, hgb: number, more: Record<string, unknown> = {}) {
  return { orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: hgb }], ...more };
}

describe("a result", () => {
  it("is entered per test, flagged from the range for the patient's sex and age, and frozen with it", async () => {
    const t = await tested();

    const res = await enter(t.specimenId, { orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: 12.4 }, { analyteId: analytes.comment, value: "Mild hypochromia" }] });

    expect(res.status).toBe(201);
    const result = await res.json();
    expect(result).toMatchObject({ code: "HB", version: 1, status: "entered", hasCritical: false, enteredBy: { membershipId: labTech.actor.membershipId } });
    // The patient is a man of 46: the adult male range applies.
    expect(result.values).toEqual([
      expect.objectContaining({ code: "HGB", value: 12.4, unit: "g/dL", range: { low: 13.5, high: 17.5 }, flag: "low" }),
      expect.objectContaining({ code: "COMMENT", value: "Mild hypochromia", range: null, flag: null }),
    ]);
    const mrdt = await (await enter(t.specimenId, { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Positive" }] })).json();
    expect(mrdt.values[0]).toMatchObject({ value: "Positive", flag: "abnormal" });

    // A later change to the ranges leaves the value as judged.
    await call("PUT", `/lab-analytes/${analytes.hgb}/ranges`, h.facility.id, h.admin, { ranges: [{ sex: "any", low: 10, high: 12 }] });
    const { toVerify } = await (await call("GET", "/lab/worklist", h.facility.id, labTech)).json();
    expect(toVerify.find((r: { id: string }) => r.id === result.id).values[0]).toMatchObject({ range: { low: 13.5, high: 17.5 }, flag: "low" });
    // Entered results stay in the lab.
    expect((await clinicianSees(t.encounterId)).results).toEqual([]);
  });

  it("takes a number of at most 6 decimal places, and prints it as entered", async () => {
    const t = await tested([tests.hb]);

    expect((await enter(t.specimenId, hb(t, 0.0000004))).status).toBe(422);
    const result = await (await enter(t.specimenId, hb(t, 0.000004))).json();
    // Critically low, so who was told goes with it.
    expect((await act(result.id, "verify", { told: { name: "Dr Achieng", how: "phone" } })).status).toBe(200);

    const [report] = (await clinicianSees(t.encounterId)).reports;
    const [doc] = await db.select().from(documents).where(eq(documents.id, report.documentId));
    expect(doc.content.table!.rows[0][2]).toBe("0.000004");
  });

  it("takes every number and choice of its test, each of the right kind", async () => {
    const t = await tested();
    const code = async (body: Record<string, unknown>) => (await (await enter(t.specimenId, body)).json()).code;

    // A value that does not fit is a validation failure on `values`, not a conflict.
    const invalid = async (body: Record<string, unknown>) => {
      const res = await enter(t.specimenId, body);
      return [res.status, (await res.json()).error?.issues?.[0]?.path];
    };
    expect(await invalid({ orderItemId: t.item("HB"), values: [{ analyteId: analytes.comment, value: "x" }] })).toEqual([422, ["values"]]);
    expect(await invalid({ orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: "high" }] })).toEqual([422, ["values"]]);
    expect(await invalid({ orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Maybe" }] })).toEqual([422, ["values"]]);
    expect(await invalid({ orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: 14 }, { analyteId: analytes.mps, value: "Negative" }] })).toEqual([422, ["values"]]);
    const other = await tested([tests.hb]);
    expect(await code({ orderItemId: other.item("HB"), values: [{ analyteId: analytes.hgb, value: 14 }] })).toBe("not_on_specimen");
    expect((await enter(t.specimenId, hb(t, 14), doctor)).status).toBe(403);
  });

  it("reaches the clinician once another lab member verifies it", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 14.2))).json();

    expect((await (await act(result.id, "verify", {}, labTech)).json()).code).toBe("same_person");
    const verified = await (await act(result.id, "verify")).json();

    expect(verified).toMatchObject({ status: "verified", verifiedBy: { membershipId: supervisor.actor.membershipId } });
    expect((await clinicianSees(t.encounterId)).results).toEqual([expect.objectContaining({ id: result.id, status: "verified" })]);
    expect((await (await act(result.id, "release", { reason: "x" })).json()).code).toBe("not_pending");
    expect((await call("GET", `/encounters/${t.encounterId}/lab-results`, h.facility.id, h.cashier)).status).toBe(403);
    const [viewed] = await db.select().from(auditLog).where(eq(auditLog.action, "encounter.viewed"));
    expect(viewed).toMatchObject({ actorId: doctor.id, summary: "Viewed lab results (1)" });
  });

  it("is released unverified by the one lab member on night duty, and verified by the next", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 14.2))).json();

    const released = await (await act(result.id, "release", { reason: "Only lab member on night duty" }, labTech)).json();

    expect(released).toMatchObject({ status: "released", releaseReason: "Only lab member on night duty", verifiedBy: null });
    expect((await clinicianSees(t.encounterId)).results).toEqual([expect.objectContaining({ status: "released" })]);
    expect((await (await act(result.id, "verify", {}, labTech)).json()).code).toBe("same_person");
    expect(await (await act(result.id, "verify")).json()).toMatchObject({ status: "verified", releaseReason: "Only lab member on night duty" });
  });

  it("with a critical value is not released or verified until who was told is recorded", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 6.1))).json();
    expect(result).toMatchObject({ hasCritical: true, values: [expect.objectContaining({ flag: "critical_low" })] });

    expect((await (await act(result.id, "verify")).json()).code).toBe("told_needed");
    expect((await (await act(result.id, "release", { reason: "Night" }, labTech)).json()).code).toBe("told_needed");
    const res = await act(result.id, "verify", { told: { name: "Dr Achieng, OPD", how: "phone" } });

    expect(await res.json()).toMatchObject({ status: "verified", told: { name: "Dr Achieng, OPD", how: "phone", at: expect.any(String) } });
    const refused = await pool.query("UPDATE lab_results SET told_name = NULL, told_how = NULL, told_at = NULL, told_recorded_by = NULL WHERE id = $1", [result.id]).then(() => "accepted", (err: { message: string }) => err.message);
    expect(refused).toMatch(/once/);
  });

  it("is corrected by a new version, the old one superseded at once and kept", async () => {
    const t = await tested([tests.hb]);
    const first = await (await enter(t.specimenId, hb(t, 14.2))).json();
    await act(first.id, "verify");

    expect((await (await enter(t.specimenId, hb(t, 12.1))).json()).code).toBe("reason_needed");
    const second = await (await enter(t.specimenId, hb(t, 12.1, { correctionReason: "Transcribed from the wrong sample" }))).json();

    expect(second).toMatchObject({ version: 2, status: "entered", correctionReason: "Transcribed from the wrong sample" });
    const { rows } = await pool.query("SELECT version, status FROM lab_results ORDER BY version");
    expect(rows).toEqual([{ version: 1, status: "superseded" }, { version: 2, status: "entered" }]);
    // The wrong value is withdrawn at once; the right one reaches the clinician once verified.
    expect((await clinicianSees(t.encounterId)).results).toEqual([]);
    await act(second.id, "verify");
    expect((await clinicianSees(t.encounterId)).results).toEqual([expect.objectContaining({ version: 2, values: [expect.objectContaining({ value: 12.1 })] })]);
  });

  it("is entered against the test as it stood when the specimen was taken", async () => {
    const t = await tested([tests.hb]);
    // Since collection: a new number added, and the comment retired.
    await call("POST", `/lab-tests/${tests.hb}/analytes`, h.facility.id, h.admin, { code: "MCV", name: "Mean cell volume", resultType: "numeric", unit: "fL" });
    await call("PATCH", `/lab-analytes/${analytes.comment}`, h.facility.id, h.admin, { isActive: false });

    const res = await enter(t.specimenId, { orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: 14 }, { analyteId: analytes.comment, value: "Normal film" }] });

    expect(res.status).toBe(201);
    expect((await res.json()).values.map((v: { code: string }) => v.code)).toEqual(["HGB", "COMMENT"]);
  });

  it("still needs every number it needed when the specimen was taken, though retired since", async () => {
    const t = await tested([tests.hb]);
    await call("PATCH", `/lab-analytes/${analytes.hgb}`, h.facility.id, h.admin, { isActive: false });

    const res = await enter(t.specimenId, { orderItemId: t.item("HB"), values: [{ analyteId: analytes.comment, value: "Film only" }] });

    expect([res.status, (await res.json()).error?.issues?.[0]?.message]).toEqual([422, expect.stringContaining("HGB")]);
  });

  it("does not need an analyte added while the specimen was being taken", async () => {
    // An analyte whose addition began before the collection, and committed after it read the test.
    const t = await tested([tests.hb]);
    await pool.query(
      "INSERT INTO lab_analytes (facility_id, lab_test_id, code, name, position, result_type, created_at) VALUES ($1, $2, 'PLT', 'Platelets', 9, 'numeric', now() - interval '1 hour')",
      [h.facility.id, tests.hb],
    );

    expect((await enter(t.specimenId, hb(t, 14))).status).toBe(201);
  });

  it("needs no analyte whose addition was still uncommitted when the specimen was taken", async () => {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd", queueAt: null })).json()).id;
    const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: [{ labTestId: tests.hb }] })).json();
    // The addition begins first, and commits only after the collection has read the test.
    const adding = await pool.connect();
    try {
      await adding.query("BEGIN");
      await adding.query(
        "INSERT INTO lab_analytes (facility_id, lab_test_id, code, name, position, result_type) VALUES ($1, $2, 'PLT', 'Platelets', 9, 'numeric')",
        [h.facility.id, tests.hb],
      );
      const specimen = await (await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" })).json();
      await adding.query("COMMIT");

      const res = await enter(specimen.id, { orderItemId: order.items[0].id, values: [{ analyteId: analytes.hgb, value: 14 }] });
      expect(res.status).toBe(201);
    }
    finally {
      await adding.query("ROLLBACK").catch(() => {});
      adding.release();
    }
  });

  it("keeps every answer a specimen waiting for its result may be given", async () => {
    const t = await tested([tests.mrdt]);
    const answers = (choices: string[]) => call("PATCH", `/lab-analytes/${analytes.mps}`, h.facility.id, supervisor, { choices, abnormalChoices: [] });

    expect((await (await answers(["Negative", "Reactive"])).json()).code).toBe("answer_in_use");
    // Adding one is fine.
    expect((await answers(["Negative", "Positive", "Invalid"])).status).toBe(200);
    expect((await enter(t.specimenId, { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Positive" }] })).status).toBe(201);
    // Resulted, the answer may go.
    expect((await answers(["Negative", "Invalid"])).status).toBe(200);
  });

  it("takes a specimen only once an answer being removed from its test has settled", async () => {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd", queueAt: null })).json()).id;
    const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: [{ labTestId: tests.mrdt }] })).json();
    // The removal locks the analyte, as `updateAnalyte` does before it checks for waiting specimens.
    const removing = await pool.connect();
    try {
      await removing.query("BEGIN");
      await removing.query("SELECT id FROM lab_analytes WHERE id = $1 FOR UPDATE", [analytes.mps]);
      const holderPid = Number((await removing.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      const collecting = call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" });

      // Not past it: the removal's check could not have seen this specimen.
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
      await removing.query("COMMIT");
      expect((await collecting).status).toBe(201);
    }
    finally {
      await removing.query("ROLLBACK").catch(() => {});
      removing.release();
    }
  });

  it("records who was told of a critical value no later than now", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 6.1))).json();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    const res = await act(result.id, "verify", { told: { name: "Dr Achieng", how: "phone", at: tomorrow } });

    expect([res.status, (await res.json()).error?.issues?.[0]?.path]).toEqual([422, ["told", "at"]]);
    // A misspelt time is refused, not replaced by now.
    expect((await act(result.id, "verify", { told: { name: "Dr Achieng", how: "phone", time: "2026-11-12T08:00:00+03:00" } })).status).toBe(422);
  });

  it("takes the time of a call a few minutes ahead, as a desk's clock may be, as now, and one in the past as given", async () => {
    const ahead = await tested([tests.hb]);
    const told = { name: "Dr Achieng", how: "phone" };
    const released = await (await act((await (await enter(ahead.specimenId, hb(ahead, 6.1))).json()).id, "release", { reason: "Alone on duty", told: { ...told, at: new Date(Date.now() + 4 * 60_000).toISOString() } }, labTech)).json();
    expect([released.status, released.told.at]).toEqual(["released", released.releasedAt]);

    const past = await tested([tests.hb]);
    const at = new Date(Date.now() - 20 * 60_000).toISOString();
    const verified = await (await act((await (await enter(past.specimenId, hb(past, 6.1))).json()).id, "verify", { told: { ...told, at } })).json();
    expect([verified.status, verified.told.at]).toEqual(["verified", at]);
  });

  it("takes no call more than five minutes ahead, and records none later than the release", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 6.1))).json();
    const now = new Date();
    const release = (ahead: number) => runAsFacility(h.facility.id, tx =>
      releaseResult(tx, h.facility.id, result.id, { reason: "Alone on duty", told: { name: "Dr Achieng", how: "phone", at: new Date(now.getTime() + ahead) } }, labTech.actor, now));

    await expect(release(5 * 60_000 + 1)).rejects.toMatchObject({ code: "told_in_future" });
    expect((await release(5 * 60_000)).toldAt).toEqual(now);
  });

  it("keeps its specimen from being rejected", async () => {
    const t = await tested([tests.hb]);
    await enter(t.specimenId, hb(t, 14.2));

    const res = await call("POST", `/specimens/${t.specimenId}/reject`, h.facility.id, labTech, { reason: "clotted" });
    expect([res.status, (await res.json()).code]).toEqual([409, "has_results"]);
  });
});

describe("the lab report", () => {
  it("is issued once every test on the order is resulted or cancelled, and issued again when a result changes", async () => {
    const t = await tested([tests.hb, tests.urine]);
    const year = TODAY.slice(0, 4);
    const first = await (await enter(t.specimenId, hb(t, 14.2, { values: [{ analyteId: analytes.hgb, value: 14.2 }, { analyteId: analytes.comment, value: "Normal film" }] }))).json();
    await act(first.id, "verify");
    expect((await clinicianSees(t.encounterId)).reports).toEqual([]);

    await call("POST", `/order-items/${t.item("URINE")}/cancel`, h.facility.id, doctor, { reason: "Patient could not give a sample" });
    const { reports } = await clinicianSees(t.encounterId);
    expect(reports).toEqual([{ orderId: t.orderId, documentId: expect.any(String), number: `LR-${year}-000001` }]);
    const [report] = await db.select().from(documents).where(eq(documents.id, reports[0].documentId));
    expect(report.content.table!.rows).toEqual([
      ["HB test", "Haemoglobin", "14.2", "g/dL", "13.5–17.5", ""],
      ["", "Comment", "Normal film", "", "", ""],
      ["URINE test", "", "Not done", "", "", "Cancelled: Patient could not give a sample"],
    ]);
    expect(report.content.fields).toEqual(expect.arrayContaining([
      { label: "Requested by", value: expect.any(String) },
      { label: "Specimens", value: expect.stringMatching(/^L-\d{8}-001 \(blood, /) },
    ]));
    const { rows: [verifier] } = await pool.query<{ name: string }>("SELECT name FROM \"user\" WHERE id = $1", [supervisor.id]);
    expect(report.content.notes).toEqual([`Verified: HB by ${verifier.name}.`]);
    expect((await call("GET", `/documents/${report.id}/pdf`, h.facility.id, labTech)).status).toBe(200);
    expect((await call("GET", `/documents/${report.id}/pdf`, h.facility.id, h.cashier)).status).toBe(403);

    // Corrected: the report is withdrawn, then issued again with the new value.
    const second = await (await enter(t.specimenId, hb(t, 12.0, { correctionReason: "Recalibrated analyser" }))).json();
    expect((await clinicianSees(t.encounterId)).reports).toEqual([]);
    await act(second.id, "release", { reason: "Only lab member on night duty" }, labTech);
    const reissued = (await clinicianSees(t.encounterId)).reports;
    expect(reissued).toEqual([expect.objectContaining({ number: `LR-${year}-000002` })]);
    const [again] = await db.select().from(documents).where(eq(documents.id, reissued[0].documentId));
    expect(again.content.table!.rows[0]).toEqual(["HB test (unverified)", "Haemoglobin", "12", "g/dL", "13.5–17.5", "L"]);
    expect(again.content.notes).toEqual(expect.arrayContaining([
      "Released unverified, to be verified: HB (Only lab member on night duty).",
      "Corrected: HB (Recalibrated analyser).",
    ]));
    const [old] = await db.select().from(documents).where(eq(documents.id, report.id));
    expect(old.voidedAt).not.toBeNull();
  });
});

describe("the lab reading an order's report", () => {
  const read = (orderId: string, who: StaffMember = labTech) => call("GET", `/orders/${orderId}/lab-report`, h.facility.id, who);

  it("finds the one that stands: none until every test is back, the new one after a verification, none once a result is corrected", async () => {
    const t = await tested([tests.hb, tests.mrdt]);
    const blood = await (await enter(t.specimenId, hb(t, 14.2))).json();
    await act(blood.id, "release", { reason: "Alone on duty" }, labTech);
    const none = await read(t.orderId);
    expect([none.status, await none.json()]).toEqual([200, { report: null }]);

    // The order's last result, by another member: the one who released the first still finds the report.
    const malaria = await (await enter(t.specimenId, { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Negative" }] }, supervisor)).json();
    const issued = (await (await act(malaria.id, "release", { reason: "Alone on duty" }, supervisor)).json()).report;
    expect(await (await read(t.orderId)).json()).toEqual({ report: issued });

    await act(blood.id, "verify");
    const { report } = await (await read(t.orderId, supervisor)).json();
    expect(report).toEqual({ documentId: expect.any(String), number: expect.stringMatching(/^LR-/) });
    expect(report.documentId).not.toBe(issued.documentId);
    const [voided] = await db.select().from(documents).where(eq(documents.id, issued.documentId));
    expect(voided.voidedAt).not.toBeNull();

    await enter(t.specimenId, hb(t, 12.0, { correctionReason: "Recalibrated analyser" }));
    expect(await (await read(t.orderId)).json()).toEqual({ report: null });
  });

  it("finds none of an order that is not there, or another facility's, and is the lab's alone", async () => {
    const t = await tested([tests.hb]);
    const other = await hospital();
    const otherTech = await signedInUser();
    await addMembership(otherTech.id, other.facility.id, ["lab_tech"]);

    expect((await read(randomUUID())).status).toBe(404);
    expect((await read("not-an-id")).status).toBe(422);
    expect((await call("GET", `/orders/${t.orderId}/lab-report`, other.facility.id, otherTech as never)).status).toBe(404);
    for (const who of [doctor, h.nurse, h.cashier, h.admin])
      expect((await read(t.orderId, who)).status).toBe(403);
  });

  it("names no patient, so it adds no entry to the log: opening the report is the audited act", async () => {
    const t = await tested([tests.hb]);
    await act((await (await enter(t.specimenId, hb(t, 14.2))).json()).id, "verify");
    const entries = async () => (await db.select({ id: auditLog.id }).from(auditLog)).length;
    const before = await entries();

    const { report } = await (await read(t.orderId)).json();
    expect([Object.keys(report).sort(), await entries()]).toEqual([["documentId", "number"], before]);
    expect((await call("GET", `/documents/${report.documentId}/pdf`, h.facility.id, labTech)).status).toBe(200);
    expect(await entries()).toBe(before + 1);
  });
});

describe("the lab opening a specimen", () => {
  const open = (specimenId: string, who: StaffMember = labTech) => call("GET", `/specimens/${specimenId}`, h.facility.id, who);

  it("gives each test's result as it stands, in full, a corrected one with its reason, and is audited", async () => {
    const t = await tested([tests.hb, tests.mrdt]);
    const first = await (await enter(t.specimenId, hb(t, 14.2))).json();
    await act(first.id, "verify");
    const corrected = await (await enter(t.specimenId, hb(t, 12.1, { correctionReason: "Read wrong" }))).json();

    const res = await open(t.specimenId);

    expect(res.status).toBe(200);
    const opened = await res.json();
    expect(opened).toMatchObject({
      id: t.specimenId,
      status: "received",
      tests: [{ code: "HB", result: { id: corrected.id, status: "entered" } }, { code: "MRDT", result: null }],
    });
    // The superseded version is not shown: the one that stands is, with every value.
    expect(opened.results).toEqual([expect.objectContaining({
      id: corrected.id,
      version: 2,
      status: "entered",
      correctionReason: "Read wrong",
      values: [expect.objectContaining({ code: "HGB", value: 12.1, flag: "low" })],
    })]);

    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "lab.specimen_viewed"));
    expect(audit).toMatchObject({ entityType: "specimen", entityId: t.specimenId, actorId: labTech.id });
  });

  it("shows a sensitive test's result to any lab member, which a clinician outside it is not shown", async () => {
    await call("PATCH", `/lab-tests/${tests.hb}`, h.facility.id, h.admin, { sensitiveCategory: "hiv" });
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 13.1))).json();
    await act(result.id, "release", { reason: "Alone on duty" }, labTech);

    const opened = await (await open(t.specimenId, supervisor)).json();
    expect(opened.results).toEqual([expect.objectContaining({ id: result.id, values: [expect.objectContaining({ value: 13.1 })] })]);

    const otherDoctor = await staff(["doctor"]);
    const listed = await (await call("GET", `/encounters/${t.encounterId}/lab-results`, h.facility.id, otherDoctor)).json();
    expect([listed.results, listed.restricted.length]).toEqual([[], 1]);
  });

  it("finds no specimen that is not there, or another facility's, and is the lab's alone", async () => {
    const t = await tested([tests.hb]);
    const other = await hospital();
    const otherTech = await signedInUser();
    await addMembership(otherTech.id, other.facility.id, ["lab_tech"]);

    expect((await open(randomUUID())).status).toBe(404);
    expect((await open("not-an-id")).status).toBe(422);
    expect((await call("GET", `/specimens/${t.specimenId}`, other.facility.id, otherTech as never)).status).toBe(404);
    for (const who of [doctor, h.nurse, h.cashier, h.admin])
      expect((await open(t.specimenId, who)).status).toBe(403);
  });
});

describe("the lab's worklist with results", () => {
  it("pages an encounter's results", async () => {
    const t = await tested();
    for (const body of [hb(t, 14), { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Negative" }] }]) {
      const result = await (await enter(t.specimenId, body)).json();
      await act(result.id, "verify");
    }

    const page = async (offset: number) => (await (await call("GET", `/encounters/${t.encounterId}/lab-results?offset=${offset}`, h.facility.id, doctor)).json()).results.map((r: { code: string }) => r.code);
    expect([await page(0), await page(1)]).toEqual([["HB", "MRDT"], ["MRDT"]]);
  });

  it("prints a long text result whole", async () => {
    const t = await tested([tests.hb]);
    const film = `Film: ${"normocytic normochromic cells, ".repeat(40)}no parasites seen.`;
    const result = await (await enter(t.specimenId, { orderItemId: t.item("HB"), values: [{ analyteId: analytes.hgb, value: 14 }, { analyteId: analytes.comment, value: film }] })).json();
    await act(result.id, "verify");

    const [report] = (await clinicianSees(t.encounterId)).reports;
    const [doc] = await db.select().from(documents).where(eq(documents.id, report.documentId));
    expect(film.length).toBeGreaterThan(1000);
    expect(doc.content.table!.rows[1][2]).toBe(film);
  });

  it("lists every specimen whole, in the notes when they do not fit their field", async () => {
    const t = await tested([tests.hb]);
    // Twelve more samples on the order, as for serial tests through a day.
    await pool.query(
      `INSERT INTO specimens (facility_id, order_id, accession_number, specimen_type, status, collected_at, collected_by)
       SELECT facility_id, order_id, 'L-20260101-' || n, 'body_fluid', 'collected', collected_at, collected_by
       FROM specimens, generate_series(101, 112) n WHERE id = $1`,
      [t.specimenId],
    );
    const result = await (await enter(t.specimenId, hb(t, 14))).json();
    await act(result.id, "verify");

    const [report] = (await clinicianSees(t.encounterId)).reports;
    const [doc] = await db.select().from(documents).where(eq(documents.id, report.documentId));
    expect(doc.content.fields).toContainEqual({ label: "Specimens", value: "13, listed in the notes" });
    const listed = doc.content.notes.filter(n => n.startsWith("Specimens")).join(" ");
    const { rows } = await pool.query<{ accession_number: string }>("SELECT accession_number FROM specimens WHERE order_id = $1", [t.orderId]);
    expect(rows).toHaveLength(13);
    for (const { accession_number } of rows)
      expect(listed).toMatch(new RegExp(`${accession_number} \\((blood|body fluid), [^)]+\\)`));
  });

  it("lists urgent results to verify first", async () => {
    const routine = await tested([tests.hb]);
    const urgentPatient = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId: urgentPatient, kind: "opd", queueAt: null })).json()).id;
    const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { urgency: "urgent", items: [{ labTestId: tests.hb }] })).json();
    const specimen = await (await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" })).json();
    await enter(routine.specimenId, hb(routine, 14));
    await enter(specimen.id, { orderItemId: order.items[0].id, values: [{ analyteId: analytes.hgb, value: 9 }] });

    const { toVerify } = await (await call("GET", "/lab/worklist", h.facility.id, labTech)).json();
    expect(toVerify.map((r: { orderId: string }) => r.orderId)).toEqual([order.id, routine.orderId]);
    // Each names whose result it is.
    expect(toVerify[0]).toMatchObject({ encounterId, patient: { id: urgentPatient, name: "Test Patient", opNumber: expect.any(String) } });
  });

  it("keeps a specimen in the lab until each of its tests is resulted, and lists results to verify", async () => {
    const t = await tested();
    const list = async () => (await call("GET", "/lab/worklist", h.facility.id, labTech)).json();

    const hbResult = await (await enter(t.specimenId, hb(t, 14.2))).json();
    expect((await list()).inLab.map((s: { id: string }) => s.id)).toEqual([t.specimenId]);
    await enter(t.specimenId, { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Negative" }] });

    const after = await list();
    expect(after.inLab).toEqual([]);
    expect(after.toVerify.map((r: { code: string }) => r.code)).toEqual(["HB", "MRDT"]);
    await act(hbResult.id, "verify");
    expect((await list()).toVerify.map((r: { code: string }) => r.code)).toEqual(["MRDT"]);
  });
});

describe("what the lab is given to enter a result", () => {
  const list = async () => (await call("GET", "/lab/worklist", h.facility.id, labTech)).json();

  /** A visit for a patient of `sex` born on `dateOfBirth`, with `labTestIds` ordered and a blood specimen taken. */
  async function testedFor(sex: string, dateOfBirth: string, labTestIds: string[]) {
    const patientId = (await (await call("POST", "/patients", h.facility.id, h.nurse, {
      givenName: "Range",
      familyName: "Patient",
      sex,
      dateOfBirth,
      noPhoneReason: "no_phone",
      noIdReason: "not_carried",
      confirmNotDuplicate: true,
    })).json()).id as string;
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd", queueAt: null })).json()).id as string;
    const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: labTestIds.map(labTestId => ({ labTestId })) })).json();
    return (await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" })).json();
  }

  it("gives each test on a specimen the values its result needs, with the range for the patient", async () => {
    const t = await tested();

    const [inLab] = (await list()).inLab;

    // The patient is a man of 46: the adult male range applies.
    expect(inLab.id).toBe(t.specimenId);
    expect(inLab.tests).toEqual([
      expect.objectContaining({
        code: "HB",
        result: null,
        analytes: [
          { id: analytes.hgb, code: "HGB", name: "Haemoglobin", resultType: "numeric", unit: "g/dL", choices: null, required: true, range: { low: 13.5, high: 17.5 } },
          { id: analytes.comment, code: "COMMENT", name: "Comment", resultType: "text", unit: null, choices: null, required: false, range: null },
        ],
      }),
      expect.objectContaining({
        code: "MRDT",
        result: null,
        analytes: [{ id: analytes.mps, code: "MPS", name: "Malaria parasites", resultType: "choice", unit: null, choices: ["Negative", "Positive"], required: true, range: null }],
      }),
    ]);
  });

  it("gives the range the value will be judged against, for the patient's sex and age at collection", async () => {
    const woman = await testedFor("female", "1990-03-01", [tests.hb]);
    const girl = await testedFor("female", `${Number(TODAY.slice(0, 4)) - 10}-01-01`, [tests.hb]);
    // Intersex: the ranges for any sex only, and here there is none for an adult.
    const intersex = await testedFor("intersex", "1990-03-01", [tests.hb]);
    const wanted = [{ low: 12, high: 15.5 }, { low: 11, high: 16 }, null];

    const range = (specimen: { tests: { analytes: { code: string; range: unknown }[] }[] }) => specimen.tests[0].analytes.find(a => a.code === "HGB")!.range;
    expect([woman, girl, intersex].map(range)).toEqual(wanted);
    const shown = new Map((await list()).inLab.map((s: { id: string }) => [s.id, s]));
    expect([woman, girl, intersex].map(s => range(shown.get(s.id) as typeof s))).toEqual(wanted);

    const judged = [];
    for (const specimen of [woman, girl, intersex])
      judged.push((await (await enter(specimen.id, { orderItemId: specimen.tests[0].orderItemId, values: [{ analyteId: analytes.hgb, value: 14 }] })).json()).values[0].range);
    expect(judged).toEqual(wanted);
  });

  it("asks for what the test needed when the specimen was taken: a number retired since, and not one added since", async () => {
    const t = await tested([tests.hb]);
    await call("PATCH", `/lab-analytes/${analytes.hgb}`, h.facility.id, h.admin, { isActive: false });
    const added = await (await call("POST", `/lab-tests/${tests.hb}/analytes`, h.facility.id, h.admin, { code: "MCV", name: "Mean cell volume", resultType: "numeric", unit: "fL" })).json();
    const mcv = added.analytes.find((a: { code: string }) => a.code === "MCV").id;

    const [inLab] = (await list()).inLab;

    expect(inLab.tests[0].analytes.map((a: { id: string; required: boolean }) => [a.id, a.required])).toEqual([[analytes.hgb, true], [analytes.comment, false], [mcv, false]]);
    expect((await enter(t.specimenId, hb(t, 14))).status).toBe(201);
  });

  it("names each test's current result while the specimen waits for another", async () => {
    const t = await tested();
    const entered = await (await enter(t.specimenId, hb(t, 14.2))).json();
    const results = async () => (await list()).inLab[0].tests.map((x: { code: string; result: unknown }) => [x.code, x.result]);

    expect(await results()).toEqual([["HB", { id: entered.id, status: "entered" }], ["MRDT", null]]);
    await act(entered.id, "release", { reason: "Alone on duty" }, labTech);
    expect(await results()).toEqual([["HB", { id: entered.id, status: "released" }], ["MRDT", null]]);
    const corrected = await (await enter(t.specimenId, hb(t, 12, { correctionReason: "Wrong sample" }))).json();
    expect(await results()).toEqual([["HB", { id: corrected.id, status: "entered" }], ["MRDT", null]]);
  });

  it("gives what each test needs with the specimen as it is taken", async () => {
    const patientId = await h.patient();
    const encounterId = (await (await call("POST", "/encounters", h.facility.id, h.nurse, { patientId, kind: "opd", queueAt: null })).json()).id;
    const order = await (await call("POST", `/encounters/${encounterId}/orders`, h.facility.id, doctor, { items: [{ labTestId: tests.mrdt }] })).json();

    const taken = await (await call("POST", `/orders/${order.id}/specimens`, h.facility.id, labTech, { specimenType: "blood" })).json();

    expect(taken.tests).toEqual([expect.objectContaining({ code: "MRDT", result: null, analytes: [expect.objectContaining({ id: analytes.mps, required: true, choices: ["Negative", "Positive"] })] })]);
  });

  it("answers a release or a verification with the order's result slip, once every test on it is back", async () => {
    const t = await tested();
    const year = TODAY.slice(0, 4);
    const first = await (await enter(t.specimenId, hb(t, 14.2))).json();
    const second = await (await enter(t.specimenId, { orderItemId: t.item("MRDT"), values: [{ analyteId: analytes.mps, value: "Negative" }] })).json();

    expect(await (await act(first.id, "release", { reason: "Alone on duty" }, labTech)).json()).toMatchObject({ status: "released", report: null });
    const last = await (await act(second.id, "release", { reason: "Alone on duty" }, labTech)).json();
    expect(last).toMatchObject({ status: "released", report: { documentId: expect.any(String), number: `LR-${year}-000001` } });
    expect((await clinicianSees(t.encounterId)).reports).toEqual([{ orderId: t.orderId, ...last.report }]);

    // Verifying issues the slip again, now verified: the answer gives the new one.
    const verified = await (await act(first.id, "verify")).json();
    expect(verified).toMatchObject({ status: "verified", report: { number: `LR-${year}-000002` } });
    expect((await clinicianSees(t.encounterId)).reports).toEqual([{ orderId: t.orderId, ...verified.report }]);
  });
});

describe("the database's result guards", () => {
  it("keep a result's values and its verifier apart from its enterer, for every role", async () => {
    const t = await tested([tests.hb]);
    const result = await (await enter(t.specimenId, hb(t, 14.2))).json();
    const refusal = (query: string, params: unknown[] = [result.id]) => pool.query(query, params).then(() => "accepted", (err: { message: string }) => err.message);

    expect(await refusal("UPDATE lab_result_values SET value_numeric = 15 WHERE result_id = $1")).toMatch(/written once/);
    expect(await refusal("UPDATE lab_results SET status = 'verified', verified_at = now(), verified_by = entered_by WHERE id = $1")).toMatch(/lab_results_verified_by_another/);
    expect(await refusal("UPDATE lab_results SET entered_at = now() - interval '1 day' WHERE id = $1")).toMatch(/never change/);
    expect(await refusal("DELETE FROM lab_results WHERE id = $1")).toMatch(/never deleted/);
    // A result for a test its specimen was not taken for: here, another visit's.
    const other = await tested([tests.hb]);
    expect(await refusal(
      "INSERT INTO lab_results SELECT * FROM jsonb_populate_record(NULL::lab_results, (SELECT to_jsonb(r) || jsonb_build_object('id', gen_random_uuid(), 'order_item_id', $2::uuid) FROM lab_results r WHERE id = $1))",
      [result.id, other.item("HB")],
    )).toMatch(/lab_results_specimen_test_fk/);
    // Nor a value for another test's analyte, printed under this one.
    expect(await refusal(
      "INSERT INTO lab_result_values (facility_id, result_id, analyte_id, analyte_code, analyte_name, result_type, value_text) SELECT facility_id, id, $2, 'MPS', 'Malaria parasites', 'choice', 'Positive' FROM lab_results WHERE id = $1",
      [result.id, analytes.mps],
    )).toMatch(/of its own test/);
    // Verified, it takes no value added afterwards.
    await act(result.id, "verify");
    expect(await refusal(
      "INSERT INTO lab_result_values (facility_id, result_id, analyte_id, analyte_code, analyte_name, result_type, value_text) SELECT facility_id, id, $2, 'COMMENT', 'Comment', 'text', 'Added later' FROM lab_results WHERE id = $1",
      [result.id, analytes.comment],
    )).toMatch(/entered/);
    // Nor, verified without a release, a release set afterwards.
    expect(await refusal("UPDATE lab_results SET released_at = now(), released_by = entered_by, release_reason = 'Late' WHERE id = $1")).toMatch(/once/);
    // Nor, verified with no critical value, a record of someone told.
    expect(await refusal("UPDATE lab_results SET told_name = 'Late', told_how = 'phone', told_at = now(), told_recorded_by = entered_by WHERE id = $1")).toMatch(/once/);
  });
});
