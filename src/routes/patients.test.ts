import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { AppDb } from "@/db";
import type { MembershipRole } from "@/lib/types";

import app from "@/app";
import db from "@/db";
import { auditLog, memberships } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { setSmsReminders } from "@/lib/appointments";
import { addDays, businessDate, dateOfBirthForAge } from "@/lib/dates";
import { registerSeries } from "@/lib/number-series";
import { addIdentifier, markSamePerson, refuseMarkedRecord } from "@/lib/patients";
import { backendPid, facilityHeaders, makeFacility, nextIp, resetDb, signedInUserAt, waitForBlockedBackend } from "@/test/helpers";

type Person = Awaited<ReturnType<typeof signedInUserAt>>;

/** A facility with an OP series, as onboarding leaves it. */
async function facilityWithRegister() {
  const facility = await makeFacility();
  await runAsFacility(facility.id, tx => registerSeries(tx, {
    facilityId: facility.id,
    kind: "outpatient",
    prefix: "OP",
    resetPeriod: "never",
  }));
  return facility;
}

function call(method: string, path: string, facilityId: string, person: Person, body?: unknown) {
  return app.request(path, {
    method,
    headers: { ...facilityHeaders(facilityId, person), "content-type": "application/json", "x-forwarded-for": nextIp() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A complete registration a clerk would send. */
function wanjiru(overrides: Record<string, unknown> = {}) {
  return {
    givenName: "Wanjiru",
    familyName: "Kamau",
    sex: "female",
    dateOfBirth: "1990-05-14",
    phone: "0712 345 678",
    identifiers: [{ type: "national_id", value: "12 345 678" }],
    ...overrides,
  };
}

function auditOf(action: string) {
  return db.select().from(auditLog).where(eq(auditLog.action, action as never));
}

describe("registering a patient", () => {
  let facility: Awaited<ReturnType<typeof facilityWithRegister>>;
  let clerk: Person;

  beforeEach(async () => {
    await resetDb();
    facility = await facilityWithRegister();
    clerk = await signedInUserAt(facility.id, ["records_clerk"]);
  });

  const register = (body: unknown, as = clerk) => call("POST", "/patients", facility.id, as, body);

  it("issues the OP number, stores the phone and ID one way, and audits it", async () => {
    const res = await register(wanjiru());

    expect(res.status).toBe(201);
    const patient = await res.json();
    expect(patient).toMatchObject({
      givenName: "Wanjiru",
      familyName: "Kamau",
      sex: "female",
      dateOfBirth: "1990-05-14",
      dobIsEstimated: false,
      phone: "+254712345678",
      noPhoneReason: null,
      noIdReason: null,
      numbers: [{ kind: "outpatient", number: "OP0001" }],
      identifiers: [{ type: "national_id", value: "12345678" }],
    });
    const [entry] = await auditOf("patient.registered");
    expect(entry).toMatchObject({ actorId: clerk.id, entityId: patient.id, summary: "Registered OP0001" });
    // The registration answer is not counted as someone opening the record.
    expect(await auditOf("patient.viewed")).toHaveLength(0);
  });

  it("takes an estimated age when the date of birth is not known", async () => {
    const res = await register(wanjiru({ dateOfBirth: undefined, estimatedAgeYears: 40 }));

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ dateOfBirth: dateOfBirthForAge(40), dobIsEstimated: true, age: 40 });
  });

  it.each([
    ["no phone and no reason", { phone: undefined }],
    ["no identity document and no reason", { identifiers: [] }],
    ["only an SHA number for an identity document", { identifiers: [{ type: "sha_number", value: "SHA123" }] }],
    ["no sex for an identified patient", { sex: null }],
    ["both a date of birth and an age", { estimatedAgeYears: 30 }],
    ["a date of birth in the future", { dateOfBirth: "2999-01-01" }],
    ["a phone that is not one", { phone: "12345" }],
    ["an 'unidentified' reason for someone identified", { phone: undefined, noPhoneReason: "unidentified" }],
  ])("refuses %s", async (_label, overrides) => {
    expect((await register(wanjiru(overrides))).status).toBe(422);
  });

  it("registers someone without a phone or ID, when the clerk says why", async () => {
    const res = await register(wanjiru({ phone: undefined, noPhoneReason: "no_phone", identifiers: [], noIdReason: "not_carried" }));

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ phone: null, noPhoneReason: "no_phone", noIdReason: "not_carried" });
  });

  it("registers an unidentified emergency patient, with no sex recorded yet", async () => {
    const res = await register({
      givenName: "Unknown",
      familyName: "Male",
      sex: null,
      estimatedAgeYears: 30,
      noPhoneReason: "unidentified",
      noIdReason: "unidentified",
      unidentified: true,
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ unidentified: true, sex: null, numbers: [{ number: "OP0001" }] });
  });

  it.each([
    ["the same ID number", { givenName: "Jane", familyName: "Otieno", phone: "0799000111" }, "same_id"],
    ["the same family name and phone", { givenName: "Jane", identifiers: [{ type: "national_id", value: "999" }] }, "same_name_and_phone"],
    ["the same names and date of birth", { phone: "0799000111", identifiers: [{ type: "passport", value: "A1" }] }, "same_name_and_birth_date"],
  ])("warns about a likely duplicate with %s, and registers once the clerk confirms", async (_label, overrides, reason) => {
    const first = await (await register(wanjiru())).json();

    const warned = await register(wanjiru(overrides));

    expect(warned.status).toBe(409);
    const body = await warned.json();
    expect(body.code).toBe("possible_duplicate");
    expect(body.candidates).toEqual([expect.objectContaining({ id: first.id, opNumber: "OP0001", reasons: [reason] })]);
    // Who was shown the other patient is on record, though the warning kept nothing else.
    expect(await auditOf("patient.duplicates_shown")).toEqual([
      expect.objectContaining({ actorId: clerk.id, entityId: null, detail: { shown: [{ id: first.id, reasons: [reason] }] } }),
    ]);

    const confirmed = await register(wanjiru({ ...overrides, confirmNotDuplicate: true }));
    expect(confirmed.status).toBe(201);
    expect((await confirmed.json()).numbers[0].number).toBe("OP0002");
  });

  it("is for front-desk staff, nurses and the admin, not the cashier", async () => {
    const cashier = await signedInUserAt(facility.id, ["cashier"]);
    const nurse = await signedInUserAt(facility.id, ["nurse"]);

    expect((await register(wanjiru(), cashier)).status).toBe(403);
    expect((await register(wanjiru(), nurse)).status).toBe(201);
  });

  it("keeps where they live, one line", async () => {
    const res = await register(wanjiru({ residence: " Mlimani village, near the church " }));

    expect(await res.json()).toMatchObject({ residence: "Mlimani village, near the church" });
    expect((await register(wanjiru({ residence: "Mlimani\nvillage", confirmNotDuplicate: true }))).status).toBe(422);
  });

  /** Someone the duplicate check takes for another person. */
  const akinyi = (overrides: Record<string, unknown> = {}) =>
    wanjiru({ givenName: "Akinyi", phone: "0799 000 111", identifiers: [{ type: "national_id", value: "555" }], ...overrides });

  it("enters a patient registered on paper during a blackout with their PO number, and issues no OP number", async () => {
    const res = await register(wanjiru({ paperNumber: " po 12 " }));

    expect(res.status).toBe(201);
    const patient = await res.json();
    expect(patient.numbers).toEqual([expect.objectContaining({ kind: "outpatient", number: "PO0012" })]);
    const [entry] = await auditOf("patient.registered");
    expect(entry).toMatchObject({ summary: "Registered PO0012, given on paper", detail: expect.objectContaining({ opNumber: "PO0012", givenOnPaper: true }) });
    // The OP series did not move.
    expect((await (await register(akinyi())).json()).numbers[0].number).toBe("OP0001");
    // Found by it as by any OP number.
    const found = await (await call("GET", "/patients?q=po0012", facility.id, clerk)).json();
    expect(found.patients).toEqual([expect.objectContaining({ id: patient.id, opNumber: "PO0012" })]);
  });

  it("accepts each PO number once", async () => {
    expect((await register(wanjiru({ paperNumber: "PO0012" }))).status).toBe(201);

    const again = await register(akinyi({ paperNumber: "PO-12" }));

    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ code: "paper_number_taken", message: "PO0012 is already another patient's number" });
    expect(await auditOf("patient.registered")).toHaveLength(1);
  });

  it.each(["OP0012", "PO", "PO0", "PO12A", "12"])("refuses %s as a PO number", async (typed) => {
    const res = await register(wanjiru({ paperNumber: typed }));

    expect(res.status).toBe(422);
    expect((await res.json()).error.issues).toEqual([
      expect.objectContaining({ path: ["paperNumber"], message: "Type the number from the paper book, such as PO0012" }),
    ]);
  });
});

describe("finding and opening a patient", () => {
  let facility: Awaited<ReturnType<typeof facilityWithRegister>>;
  let clerk: Person;
  let patient: { id: string };

  beforeEach(async () => {
    await resetDb();
    facility = await facilityWithRegister();
    clerk = await signedInUserAt(facility.id, ["records_clerk"]);
    patient = await (await call("POST", "/patients", facility.id, clerk, wanjiru({ middleNames: "Njeri Wairimu" }))).json();
  });

  async function search(q: string, as: Person = clerk) {
    const res = await call("GET", `/patients?q=${encodeURIComponent(q)}`, facility.id, as);
    return { status: res.status, ids: res.status === 200 ? (await res.json()).patients.map((p: { id: string }) => p.id) : [] };
  }

  it.each([
    ["the OP number, in any case", "op0001"],
    ["the phone, typed another way", "+254 712 345 678"],
    ["the ID number, with spaces", "12 345 678"],
    ["the start of two names", "wan kam"],
    ["a middle name", "Njeri"],
    ["the start of a name's second word", "wair kam"],
  ])("finds them by %s", async (_label, q) => {
    expect((await search(q)).ids).toEqual([patient.id]);
  });

  it("shows each match's identity document, the one added last", async () => {
    const first = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();
    expect(first.patients[0].idDocument).toEqual({ type: "national_id", value: "12345678" });

    await call("POST", `/patients/${patient.id}/identifiers`, facility.id, clerk, { type: "passport", value: "AK123456" });
    await call("POST", `/patients/${patient.id}/identifiers`, facility.id, clerk, { type: "sha_number", value: "SHA99" });

    const later = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();
    // An SHA number is not an identity document, however recent.
    expect(later.patients[0].idDocument).toEqual({ type: "passport", value: "AK123456" });
  });

  it("shows, of documents added together, the first by kind: a national ID before a passport", async () => {
    // Given at one registration, both are stamped with its moment, copied in the database to the microsecond;
    // the passport's id is the highest there is.
    await db.execute(sql`
      INSERT INTO patient_identifiers (id, facility_id, patient_id, type, value, added_at, added_by)
      SELECT 'ffffffff-ffff-4fff-bfff-ffffffffffff', facility_id, patient_id, 'passport', 'AK123456', added_at, added_by
      FROM patient_identifiers WHERE patient_id = ${patient.id} AND type = 'national_id'`);

    const found = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();

    expect(found.patients[0].idDocument).toEqual({ type: "national_id", value: "12345678" });
  });

  it("shows the document added last, though its request began before another's was added", async () => {
    const [membership] = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, clerk.id));
    let go!: () => void;
    const gate = new Promise<void>(resolve => (go = resolve));
    let added!: Promise<unknown>;
    // One clerk's request begins, and waits before adding a passport...
    await new Promise<void>((begun) => {
      added = runAsFacility(facility.id, async (tx) => {
        await tx.execute(sql`SELECT 1`);
        begun();
        await gate;
        await addIdentifier(tx, facility.id, patient.id, { type: "passport", value: "AK123456" }, { userId: clerk.id, membershipId: membership.id });
      });
    });
    // ...while another adds an alien card, and is done first.
    try {
      expect((await call("POST", `/patients/${patient.id}/identifiers`, facility.id, clerk, { type: "alien_id", value: "AC55555" })).status).toBe(200);
    }
    finally {
      // Let go on a failure too, so the held transaction gives its connection back; the failure above is the one reported.
      go();
      await added.catch(() => undefined);
    }
    await added;

    const found = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();
    expect(found.patients[0].idDocument).toEqual({ type: "passport", value: "AK123456" });
  });

  it("says where each match lives, and whether their age is estimated", async () => {
    const estimated = await (await call("POST", "/patients", facility.id, clerk, wanjiru({
      givenName: "Akinyi",
      dateOfBirth: undefined,
      estimatedAgeYears: 40,
      residence: "Soko estate",
      confirmNotDuplicate: true,
    }))).json();

    const found = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();

    expect(found.patients).toEqual([
      expect.objectContaining({ id: estimated.id, age: 40, dobIsEstimated: true, residence: "Soko estate", sameAs: null }),
      expect.objectContaining({ id: patient.id, dobIsEstimated: false, residence: null, sameAs: null }),
    ]);
  });

  it("does not search where a patient lives", async () => {
    await call("PATCH", `/patients/${patient.id}`, facility.id, clerk, { residence: "Mlimani village" });
    expect((await search("Mlimani")).ids).toEqual([]);
  });

  it("shows no identity document for a patient who has none", async () => {
    await call("POST", "/patients", facility.id, clerk, wanjiru({
      givenName: "Baraka",
      phone: "0799000111",
      identifiers: [{ type: "sha_number", value: "SHA12" }],
      noIdReason: "none_held",
    }));

    const found = await (await call("GET", "/patients?q=Baraka", facility.id, clerk)).json();
    expect(found.patients).toEqual([expect.objectContaining({ givenName: "Baraka", idDocument: null })]);
  });

  it("finds nobody for a name that is not on file", async () => {
    expect((await search("Otieno")).ids).toEqual([]);
  });

  it("treats LIKE wildcards in a search as letters", async () => {
    expect((await search("%%")).ids).toEqual([]);
  });

  it("records each search, with what was searched for", async () => {
    await search("Kamau");

    const [entry] = await auditOf("patient.searched");
    expect(entry).toMatchObject({ actorId: clerk.id, detail: { query: "Kamau", results: 1 } });
  });

  it("lets any member find and open a record, and records each opening", async () => {
    const cashier = await signedInUserAt(facility.id, ["cashier"]);
    expect((await search("Kamau", cashier)).ids).toEqual([patient.id]);

    const res = await call("GET", `/patients/${patient.id}`, facility.id, cashier);

    expect(res.status).toBe(200);
    const [entry] = await auditOf("patient.viewed");
    expect(entry).toMatchObject({ actorId: cashier.id, entityId: patient.id });
  });

  it("keeps another facility's register out of reach", async () => {
    const elsewhere = await facilityWithRegister();
    const theirClerk = await signedInUserAt(elsewhere.id, ["records_clerk"]);

    const found = await call("GET", "/patients?q=Kamau", elsewhere.id, theirClerk);
    expect((await found.json()).patients).toEqual([]);
    expect((await call("GET", `/patients/${patient.id}`, elsewhere.id, theirClerk)).status).toBe(404);
  });

  it("refuses a search too short to mean anything", async () => {
    expect((await search("k")).status).toBe(422);
  });

  it("limits how fast one person can search", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1)
      statuses.push((await search("Kamau")).status);

    expect(statuses.slice(0, 60).every(s => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });
});

describe("correcting a patient's details", () => {
  let facility: Awaited<ReturnType<typeof facilityWithRegister>>;
  let clerk: Person;

  beforeEach(async () => {
    await resetDb();
    facility = await facilityWithRegister();
    clerk = await signedInUserAt(facility.id, ["records_clerk"]);
  });

  async function registered(body: unknown) {
    return (await call("POST", "/patients", facility.id, clerk, body)).json();
  }

  const patch = (id: string, body: unknown, as: Person = clerk) => call("PATCH", `/patients/${id}`, facility.id, as, body);

  it("records each changed field's old and new value", async () => {
    const patient = await registered(wanjiru());

    const res = await patch(patient.id, { familyName: "Kamau-Otieno", phone: "0722 000 111" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ familyName: "Kamau-Otieno", phone: "+254722000111" });
    const [entry] = await auditOf("patient.updated");
    expect(entry.detail).toEqual({
      familyName: { from: "Kamau", to: "Kamau-Otieno" },
      phone: { from: "+254712345678", to: "+254722000111" },
    });
  });

  it("corrects where they live, and clears it", async () => {
    const patient = await registered(wanjiru({ residence: "Soko estate" }));

    expect(await (await patch(patient.id, { residence: "Mlimani village" })).json()).toMatchObject({ residence: "Mlimani village" });
    expect(await (await patch(patient.id, { residence: null })).json()).toMatchObject({ residence: null });

    expect((await auditOf("patient.updated")).map(entry => entry.detail)).toEqual(expect.arrayContaining([
      { residence: { from: "Soko estate", to: "Mlimani village" } },
      { residence: { from: "Mlimani village", to: null } },
    ]));
    // The same again changes nothing, and still answers with the record: audited as a read.
    expect(await auditOf("patient.viewed")).toHaveLength(0);
    expect((await patch(patient.id, { residence: null })).status).toBe(200);
    expect(await auditOf("patient.updated")).toHaveLength(2);
    expect(await auditOf("patient.viewed")).toMatchObject([{ actorId: clerk.id, entityId: patient.id }]);
  });

  it("removes the old phone when told there is none any more", async () => {
    const patient = await registered(wanjiru());

    const res = await patch(patient.id, { noPhoneReason: "no_phone" });

    expect(await res.json()).toMatchObject({ phone: null, noPhoneReason: "no_phone" });
  });

  it("identifies an unidentified patient only once their missing details are explained", async () => {
    const patient = await registered({
      givenName: "Unknown",
      familyName: "Female",
      sex: null,
      estimatedAgeYears: 25,
      noPhoneReason: "unidentified",
      noIdReason: "unidentified",
      unidentified: true,
    });

    const tooSoon = await patch(patient.id, { givenName: "Achieng", familyName: "Otieno", sex: "female", unidentified: false });
    expect(tooSoon.status).toBe(422);
    expect(JSON.stringify(await tooSoon.json())).toContain("'unidentified' reason");

    const done = await patch(patient.id, {
      givenName: "Achieng",
      familyName: "Otieno",
      sex: "female",
      unidentified: false,
      phone: "0733 111 222",
      noIdReason: "not_carried",
    });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ unidentified: false, givenName: "Achieng", noIdReason: "not_carried" });
  });

  it("adds an ID number, clearing the reason there was none", async () => {
    const patient = await registered(wanjiru({ identifiers: [], noIdReason: "not_carried" }));

    const res = await call("POST", `/patients/${patient.id}/identifiers`, facility.id, clerk, { type: "national_id", value: "87654321" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ noIdReason: null, identifiers: [{ type: "national_id", value: "87654321" }] });
    expect(await db.select().from(auditLog).where(and(
      eq(auditLog.action, "patient.identifier_added"),
      eq(auditLog.entityId, patient.id),
    ))).toHaveLength(1);
  });

  it("adds an ID number already on file without a second audit entry", async () => {
    const patient = await registered(wanjiru({ identifiers: [], noIdReason: "not_carried" }));
    const add = () => call("POST", `/patients/${patient.id}/identifiers`, facility.id, clerk, { type: "national_id", value: "87654321" });

    await add();
    expect(await auditOf("patient.viewed")).toHaveLength(0);
    expect((await add()).status).toBe(200);

    expect(await auditOf("patient.identifier_added")).toHaveLength(1);
    // The answer is still the record: audited as a read.
    expect(await auditOf("patient.viewed")).toMatchObject([{ actorId: clerk.id, entityId: patient.id }]);
  });

  it("keeps the reason there is no ID until an ID is on file", async () => {
    const patient = await registered(wanjiru({ identifiers: [], noIdReason: "not_carried" }));

    const res = await patch(patient.id, { noIdReason: null });

    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).toContain("identity document");
  });

  it("warns before adding an ID number another patient already has", async () => {
    const holder = await registered(wanjiru());
    const other = await registered(wanjiru({
      givenName: "Jane",
      familyName: "Otieno",
      phone: "0799000111",
      identifiers: [],
      noIdReason: "not_carried",
    }));

    const warned = await call("POST", `/patients/${other.id}/identifiers`, facility.id, clerk, { type: "national_id", value: "12345678" });

    expect(warned.status).toBe(409);
    expect((await warned.json()).candidates.map((p: { id: string }) => p.id)).toEqual([holder.id]);
    expect(await auditOf("patient.duplicates_shown")).toEqual([
      expect.objectContaining({ actorId: clerk.id, entityId: other.id, detail: { shown: [{ id: holder.id, reasons: ["same_id"] }] } }),
    ]);
  });

  it("corrects an ID number typed wrong, warning first if another patient has the new one, with the change audited", async () => {
    const holder = await registered(wanjiru());
    const patient = await registered(wanjiru({
      givenName: "Jane",
      familyName: "Otieno",
      phone: "0799000111",
      identifiers: [{ type: "national_id", value: "1234567" }],
    }));
    const [typed] = patient.identifiers;
    const correct = (body: unknown, as: Person = clerk) => call("PATCH", `/patients/${patient.id}/identifiers/${typed.id}`, facility.id, as, body);

    const warned = await correct({ value: "12345678" });
    expect(warned.status).toBe(409);
    expect((await warned.json()).candidates.map((p: { id: string }) => p.id)).toEqual([holder.id]);
    expect(await auditOf("patient.identifier_corrected")).toEqual([]);
    expect(await auditOf("patient.duplicates_shown")).toEqual([
      expect.objectContaining({ actorId: clerk.id, entityId: patient.id, detail: { shown: [{ id: holder.id, reasons: ["same_id"] }] } }),
    ]);

    const res = await correct({ type: "passport", value: "ak 765 432" });
    expect(res.status).toBe(200);
    expect((await res.json()).identifiers).toEqual([{ id: typed.id, type: "passport", value: "AK765432", addedAt: typed.addedAt }]);
    const [entry] = await auditOf("patient.identifier_corrected");
    expect(entry).toMatchObject({
      actorId: clerk.id,
      entityId: patient.id,
      detail: { identifierId: typed.id, type: { from: "national_id", to: "passport" }, value: { from: "1234567", to: "AK765432" } },
    });
    // Found by the number now on file, and no longer by the one typed wrong.
    const found = async (q: string) => (await (await call("GET", `/patients?q=${q}`, facility.id, clerk)).json()).patients.map((p: { id: string }) => p.id);
    expect([await found("AK765432"), await found("1234567")]).toEqual([[patient.id], []]);

    // The same again changes nothing, and is audited only as a read: the answer is still the record.
    expect(await auditOf("patient.viewed")).toHaveLength(0);
    expect((await correct({ value: "AK765432" })).status).toBe(200);
    expect(await auditOf("patient.identifier_corrected")).toHaveLength(1);
    expect(await auditOf("patient.viewed")).toMatchObject([{ actorId: clerk.id, entityId: patient.id }]);
    // Given anyway once the clerk has seen the other patient.
    expect((await correct({ value: "12345678", type: "national_id", confirmNotDuplicate: true })).status).toBe(200);
    expect(await auditOf("patient.duplicates_shown")).toHaveLength(1);
  });

  it("corrects an ID number only to one the patient does not have already, through its own patient, by front-desk staff", async () => {
    const patient = await registered(wanjiru({ identifiers: [{ type: "national_id", value: "12345678" }, { type: "passport", value: "AK123456" }] }));
    const other = await registered(wanjiru({ givenName: "Jane", familyName: "Otieno", phone: "0799000111", identifiers: [], noIdReason: "not_carried" }));
    const passport = patient.identifiers.find((i: { type: string }) => i.type === "passport");
    const correct = (patientId: string, body: unknown, as: Person = clerk) => call("PATCH", `/patients/${patientId}/identifiers/${passport.id}`, facility.id, as, body);

    expect(await (await correct(patient.id, { type: "national_id", value: "12345678" })).json()).toMatchObject({ code: "already_on_file" });
    expect((await correct(other.id, { value: "AK999999" })).status).toBe(404);
    expect((await correct(patient.id, {})).status).toBe(422);
    // A patient's only identity document stays one, unless there is a reason there is none.
    const only = await registered(wanjiru({ givenName: "Amani", familyName: "Mwangi", phone: "0711000222", identifiers: [{ type: "national_id", value: "55554444" }] }));
    const toSha = await call("PATCH", `/patients/${only.id}/identifiers/${only.identifiers[0].id}`, facility.id, clerk, { type: "sha_number" });
    expect([toSha.status, JSON.stringify(await toSha.json())]).toEqual([422, expect.stringContaining("identity document")]);
    const cashier = await signedInUserAt(facility.id, ["cashier"] as MembershipRole[]);
    expect((await correct(patient.id, { value: "AK999999" }, cashier)).status).toBe(403);
  });

  it("clears the reason there was no ID once a number is corrected into an identity document, and audits that too", async () => {
    const patient = await registered(wanjiru({ identifiers: [{ type: "sha_number", value: "SHA12" }], noIdReason: "not_carried" }));
    const sha = patient.identifiers[0];

    const res = await call("PATCH", `/patients/${patient.id}/identifiers/${sha.id}`, facility.id, clerk, { type: "national_id", value: "23456789" });
    expect(res.status).toBe(200);
    expect((await res.json()).noIdReason).toBeNull();
    const [entry] = await auditOf("patient.identifier_corrected");
    expect(entry.detail).toEqual({
      identifierId: sha.id,
      type: { from: "sha_number", to: "national_id" },
      value: { from: "SHA12", to: "23456789" },
      noIdReason: { from: "not_carried", to: null },
    });
  });

  it("is not for the cashier", async () => {
    const patient = await registered(wanjiru());
    const cashier = await signedInUserAt(facility.id, ["cashier"] as MembershipRole[]);

    expect((await patch(patient.id, { familyName: "Otieno" }, cashier)).status).toBe(403);
  });
});

describe("a patient's contacts", () => {
  let facility: Awaited<ReturnType<typeof facilityWithRegister>>;
  let clerk: Person;

  beforeEach(async () => {
    await resetDb();
    facility = await facilityWithRegister();
    clerk = await signedInUserAt(facility.id, ["records_clerk"]);
  });

  const mother = { name: "Grace Atieno", relationship: "mother", phone: "0722 111 222", idDocument: { type: "national_id", value: "22 333 444" } };

  /** A child of eight, with no ID of their own. */
  function child(overrides: Record<string, unknown> = {}) {
    return wanjiru({
      givenName: "Baraka",
      familyName: "Otieno",
      dateOfBirth: undefined,
      estimatedAgeYears: 8,
      phone: undefined,
      noPhoneReason: "no_phone",
      identifiers: [],
      noIdReason: "none_held",
      ...overrides,
    });
  }

  async function registered(body: unknown) {
    const res = await call("POST", "/patients", facility.id, clerk, body);
    expect(res.status).toBe(201);
    return res.json();
  }

  it("registers a child with their guardian, stored as phones and IDs are", async () => {
    const res = await call("POST", "/patients", facility.id, clerk, child({ contacts: [mother] }));

    expect(res.status).toBe(201);
    const patient = await res.json();
    expect(patient.contacts).toEqual([{
      id: expect.any(String),
      name: "Grace Atieno",
      relationship: "mother",
      phone: "+254722111222",
      idDocument: { type: "national_id", value: "22333444" },
      addedAt: expect.any(String),
    }]);
    const [entry] = await auditOf("patient.registered");
    expect(entry.detail).toMatchObject({ contacts: 1 });
    // Each contact is audited as added, as one added later is.
    const added = await auditOf("patient.contact_added");
    expect(added).toEqual([expect.objectContaining({
      actorId: clerk.id,
      entityId: patient.id,
      detail: {
        contactId: patient.contacts[0].id,
        name: "Grace Atieno",
        relationship: "mother",
        phone: "+254722111222",
        idType: "national_id",
        idValue: "22333444",
      },
    })]);
  });

  it("never treats a guardian's ID as the child's", async () => {
    await registered(child({ contacts: [mother] }));

    // Searching for the mother's ID number does not find the child...
    const found = await (await call("GET", "/patients?q=22333444", facility.id, clerk)).json();
    expect(found.patients).toEqual([]);

    // ...and registering the mother herself raises no duplicate warning.
    const herself = await call("POST", "/patients", facility.id, clerk, wanjiru({
      givenName: "Grace",
      familyName: "Atieno",
      phone: "0722 111 222",
      identifiers: [{ type: "national_id", value: "22333444" }],
    }));
    expect(herself.status).toBe(201);
  });

  it("says which contact it added, though another has the same name", async () => {
    const patient = await registered(child());
    const add = async () => (await call("POST", `/patients/${patient.id}/contacts`, facility.id, clerk, { name: "John Otieno" })).json();

    const first = await add();
    const second = await add();

    expect(second.addedContactId).not.toBe(first.addedContactId);
    expect(second.contacts.filter((contact: { id: string; name: string }) => contact.name === "John Otieno").map((contact: { id: string }) => contact.id).sort())
      .toEqual([first.addedContactId, second.addedContactId].sort());
  });

  it("adds a contact later, and corrects it with each change audited", async () => {
    const patient = await registered(child());

    const added = await call("POST", `/patients/${patient.id}/contacts`, facility.id, clerk, { name: "John Otieno", relationship: "father" });
    expect(added.status).toBe(200);
    const answer = await added.json();
    const [contact] = answer.contacts;
    expect(contact).toMatchObject({ name: "John Otieno", relationship: "father", phone: null, idDocument: null });
    expect(answer.addedContactId).toBe(contact.id);
    const [addedEntry] = await auditOf("patient.contact_added");
    expect(addedEntry).toMatchObject({ actorId: clerk.id, entityId: patient.id, detail: { contactId: contact.id } });

    const corrected = await call("PATCH", `/patients/${patient.id}/contacts/${contact.id}`, facility.id, clerk, {
      phone: "0733 444 555",
      idDocument: { type: "passport", value: "BK765432" },
    });

    expect(corrected.status).toBe(200);
    expect((await corrected.json()).contacts[0]).toMatchObject({ phone: "+254733444555", idDocument: { type: "passport", value: "BK765432" } });
    const [entry] = await auditOf("patient.contact_updated");
    expect(entry.detail).toEqual({
      contactId: contact.id,
      phone: { from: null, to: "+254733444555" },
      idType: { from: null, to: "passport" },
      idValue: { from: null, to: "BK765432" },
    });
  });

  it("clears a contact's details, and audits nothing when nothing changes", async () => {
    const patient = await registered(child({ contacts: [mother] }));
    const contactId = patient.contacts[0].id;
    const patchContact = (body: unknown) => call("PATCH", `/patients/${patient.id}/contacts/${contactId}`, facility.id, clerk, body);

    const cleared = await patchContact({ phone: null, idDocument: null });
    expect((await cleared.json()).contacts[0]).toMatchObject({ phone: null, idDocument: null });

    expect(await auditOf("patient.viewed")).toHaveLength(0);
    expect((await patchContact({ name: "Grace Atieno" })).status).toBe(200);
    expect(await auditOf("patient.contact_updated")).toHaveLength(1);
    // The answer is still the record: audited as a read.
    expect(await auditOf("patient.viewed")).toMatchObject([{ actorId: clerk.id, entityId: patient.id }]);
  });

  it.each([
    ["no name", { relationship: "mother" }],
    ["an SHA number for an ID", { name: "Grace Atieno", idDocument: { type: "sha_number", value: "SHA1" } }],
    ["a phone that is not one", { name: "Grace Atieno", phone: "12345" }],
  ])("refuses a contact with %s", async (_label, contact) => {
    const patient = await registered(child());

    expect((await call("POST", `/patients/${patient.id}/contacts`, facility.id, clerk, contact)).status).toBe(422);
  });

  it("finds no contact through another patient", async () => {
    const patient = await registered(child({ contacts: [mother] }));
    const other = await registered(wanjiru());

    const res = await call("PATCH", `/patients/${other.id}/contacts/${patient.contacts[0].id}`, facility.id, clerk, { name: "Someone Else" });

    expect(res.status).toBe(404);
  });

  it("is shown to any member who opens the record, and changed only by front-desk staff", async () => {
    const patient = await registered(child({ contacts: [mother] }));
    const cashier = await signedInUserAt(facility.id, ["cashier"] as MembershipRole[]);

    const opened = await call("GET", `/patients/${patient.id}`, facility.id, cashier);
    expect((await opened.json()).contacts).toHaveLength(1);
    expect((await call("POST", `/patients/${patient.id}/contacts`, facility.id, cashier, { name: "John Otieno" })).status).toBe(403);
  });
});

describe("a patient registered twice", () => {
  let facility: Awaited<ReturnType<typeof facilityWithRegister>>;
  let clerk: Person;
  let admin: Person;

  beforeEach(async () => {
    await resetDb();
    facility = await facilityWithRegister();
    clerk = await signedInUserAt(facility.id, ["records_clerk"]);
    admin = await signedInUserAt(facility.id, ["facility_admin"]);
  });

  /** Registers one more record of the family, in order: each registered after the last. */
  async function registered(givenName: string) {
    return (await (await call("POST", "/patients", facility.id, clerk, wanjiru({ givenName, confirmNotDuplicate: true }))).json()).id as string;
  }

  const mark = (id: string, otherPatientId: string, as: Person = clerk) =>
    call("POST", `/patients/${id}/same-person`, facility.id, as, { otherPatientId });
  const undo = (id: string, as: Person = clerk) =>
    call("POST", `/patients/${id}/same-person/undo`, facility.id, as, { reason: "Two sisters, not one person" });
  const openVisit = (patientId: string, kind = "opd") =>
    call("POST", "/encounters", facility.id, clerk, { patientId, kind, queueAt: null });

  async function found(id: string) {
    const { patients } = await (await call("GET", "/patients?q=Kamau", facility.id, clerk)).json();
    return patients.find((p: { id: string }) => p.id === id);
  }

  it("keeps the older record, whichever the clerk starts from, and search says which is kept", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");

    const res = await mark(older, newer);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kept: { id: older, opNumber: "OP0001" }, marked: { id: newer, opNumber: "OP0002" } });
    expect(await found(newer)).toMatchObject({ sameAs: { id: older, opNumber: "OP0001" } });
    expect(await found(older)).toMatchObject({ sameAs: null });
    expect(await (await call("GET", `/patients/${newer}`, facility.id, clerk)).json()).toMatchObject({ sameAs: { id: older, opNumber: "OP0001" } });
    const [entry] = await auditOf("patient.marked_same_person");
    expect(entry).toMatchObject({ actorId: clerk.id, entityId: newer, summary: "Marked OP0002 as the same person as OP0001" });
  });

  it("points every mark at a record that is not marked", async () => {
    const first = await registered("Akinyi");
    const second = await registered("Amina");
    const third = await registered("Aminah");
    const fourth = await registered("Ameena");

    expect(await (await mark(third, second)).json()).toMatchObject({ kept: { id: second } });
    // The second is now marked, so the third, marked as the same person as it, moves along to the first.
    expect(await (await mark(second, first)).json()).toMatchObject({ kept: { id: first }, marked: { id: second } });
    expect(await found(third)).toMatchObject({ sameAs: { id: first } });
    expect((await auditOf("patient.marked_same_person")).find(e => e.entityId === second)!.detail).toMatchObject({ movedAlong: [third] });
    // A marked record stands for the one kept.
    expect(await (await mark(fourth, third)).json()).toMatchObject({ kept: { id: first }, marked: { id: fourth } });

    const again = await mark(third, fourth);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "already_same" });
    expect((await mark(first, first)).status).toBe(422);
  });

  it("refuses a new visit or booking on the marked record, naming the one kept, while a visit already open carries on", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const visit = await (await openVisit(newer)).json();
    await mark(newer, older);

    const refused = await openVisit(newer, "emergency");

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "same_person",
      message: "This record is marked as the same person as OP0001: use that record",
      keptPatient: { id: older, opNumber: "OP0001" },
    });
    const gopd = (await (await call("POST", "/service-points", facility.id, admin, { name: "General OPD", kind: "consultation" })).json()).id;
    const booking = await call("POST", "/appointments", facility.id, clerk, { patientId: newer, servicePointId: gopd, date: addDays(businessDate(), 2) });
    expect(booking.status).toBe(409);
    expect(await booking.json()).toMatchObject({ code: "same_person", keptPatient: { id: older } });
    expect((await call("POST", `/encounters/${visit.id}/close`, facility.id, clerk)).status).toBe(200);
    expect((await openVisit(older)).status).toBe(201);
  });

  it("checks in a marked record's booking only to a visit open from today: one from an earlier day is not carried on", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const gopd = (await (await call("POST", "/service-points", facility.id, admin, { name: "General OPD", kind: "consultation" })).json()).id;
    const booking = await (await call("POST", "/appointments", facility.id, clerk, { patientId: newer, servicePointId: gopd, date: businessDate(), smsReminders: false })).json();
    const visit = await (await openVisit(newer)).json();
    await db.execute(sql`UPDATE encounters SET started_at = started_at - interval '2 days' WHERE id = ${visit.id}`);
    await mark(newer, older);

    const refused = await call("POST", `/appointments/${booking.id}/check-in`, facility.id, clerk, {});

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "same_person", keptPatient: { id: older } });
    expect((await (await call("GET", `/encounters/${visit.id}`, facility.id, clerk)).json()).status).toBe("open");
  });

  /** Runs `first` in a transaction that waits, once it has run, until `go` is called; then `then`. */
  function held(first: (tx: AppDb) => Promise<unknown>, then: (tx: AppDb) => Promise<unknown> = async () => {}) {
    let go!: () => void;
    let ready!: () => void;
    const mayGo = new Promise<void>((resolve) => {
      go = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let pid = 0;
    const done = runAsFacility(facility.id, async (tx) => {
      try {
        await first(tx);
        pid = await backendPid(tx);
      }
      finally {
        ready();
      }
      await mayGo;
      await then(tx);
    });
    return { started, done, go, pid: () => pid };
  }

  async function clerkActor() {
    const [membership] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.userId, clerk.id), eq(memberships.facilityId, facility.id)));
    return { userId: clerk.id, membershipId: membership.id };
  }

  it("books two of a patient's appointments at once one after the other, never deadlocked", async () => {
    const patient = await registered("Amina");
    const gopd = (await (await call("POST", "/service-points", facility.id, admin, { name: "General OPD", kind: "consultation" })).json()).id;
    const actor = await clerkActor();
    // A first booking, held between its mark check and its reminders' answer.
    const first = held(tx => refuseMarkedRecord(tx, patient), tx => setSmsReminders(tx, facility.id, patient, false, actor));
    await first.started;

    const second = call("POST", "/appointments", facility.id, clerk, { patientId: patient, servicePointId: gopd, date: businessDate(), smsReminders: false });
    try {
      expect(await waitForBlockedBackend(first.pid())).toBe(true);
    }
    finally {
      first.go();
    }

    const [booked] = await Promise.allSettled([first.done]);
    expect(booked.status).toBe("fulfilled");
    expect((await second).status).toBe(201);
  });

  it("lists the marks once a mark being made is made, so a record and the one kept never disagree", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const actor = await clerkActor();
    const marking = held(tx => markSamePerson(tx, facility.id, newer, older, actor));
    await marking.started;

    const listed = call("GET", "/patients/same-person", facility.id, admin);
    try {
      expect(await waitForBlockedBackend(marking.pid())).toBe(true);
    }
    finally {
      marking.go();
      await marking.done;
    }

    expect((await (await listed).json()).marks).toEqual([
      expect.objectContaining({ patient: expect.objectContaining({ id: newer }), kept: expect.objectContaining({ id: older }) }),
    ]);
  });

  it("waits for a mark being made, so a visit asked for meanwhile is refused", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const [membership] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.userId, clerk.id), eq(memberships.facilityId, facility.id)));
    let release!: () => void;
    let ready!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    const marking = runAsFacility(facility.id, async (tx) => {
      try {
        await markSamePerson(tx, facility.id, newer, older, { userId: clerk.id, membershipId: membership.id });
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const opened = openVisit(newer);
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
      await marking;
    }

    const res = await opened;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "same_person", keptPatient: { id: older } });
  });

  it("undoes a mark made in error, with the reason", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    await mark(newer, older);

    const res = await undo(newer);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: newer, sameAs: null });
    expect((await openVisit(newer)).status).toBe(201);
    const [entry] = await auditOf("patient.same_person_undone");
    expect(entry).toMatchObject({
      entityId: newer,
      summary: "OP0002 is no longer marked as the same person as OP0001",
      detail: expect.objectContaining({ kept: "OP0001", reason: "Two sisters, not one person" }),
    });
    const again = await undo(newer);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "not_marked" });
  });

  it("is marked and undone by front-desk staff, nurses and the admin, not the cashier", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const cashier = await signedInUserAt(facility.id, ["cashier"]);
    const nurse = await signedInUserAt(facility.id, ["nurse"]);

    expect((await mark(newer, older, cashier)).status).toBe(403);
    expect((await mark(newer, older, nurse)).status).toBe(200);
    expect((await undo(newer, cashier)).status).toBe(403);
    expect((await undo(newer, admin)).status).toBe(200);
  });

  it("lists the marks for the facility admin alone, oldest first, audited", async () => {
    const older = await registered("Amina");
    const newer = await registered("Aminah");
    const newest = await registered("Ameena");
    await mark(newest, older);
    await mark(newer, older);

    expect((await call("GET", "/patients/same-person", facility.id, clerk)).status).toBe(403);
    const res = await call("GET", "/patients/same-person", facility.id, admin);

    expect(res.status).toBe(200);
    expect((await res.json()).marks).toEqual([
      { patient: expect.objectContaining({ id: newest, opNumber: "OP0003" }), kept: expect.objectContaining({ id: older, opNumber: "OP0001" }), markedAt: expect.any(String), markedBy: "Test User" },
      { patient: expect.objectContaining({ id: newer, opNumber: "OP0002" }), kept: expect.objectContaining({ id: older }), markedAt: expect.any(String), markedBy: "Test User" },
    ]);
    expect(await auditOf("patient.same_person_listed")).toEqual([expect.objectContaining({ actorId: admin.id, detail: { offset: 0, results: 2 } })]);
  });
});
