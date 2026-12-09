import { and, eq, isNotNull, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, patientNumbers, patients } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { addDays, businessDate } from "@/lib/dates";
import { pgConstraintName } from "@/lib/db-errors";
import { importPatients } from "@/lib/patient-import";
import { backendPid, resetDb, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital } from "@/test/hospital";

/** Gap 51: the paper register's patient list, loaded once at go-live. Made-up people only. */

const HEADER = "name,sex,age,seen_on,phone,op_number,residence";

let h: Hospital;

const file = (...rows: string[]) => [HEADER, ...rows].join("\n");
const preview = (csv: string, who: StaffMember = h.admin) => call("POST", "/patients/import/preview", h.facility.id, who, { csv });
const load = (csv: string, who: StaffMember = h.admin) => call("POST", "/patients/import", h.facility.id, who, { csv });

async function registerAtDesk(givenName: string): Promise<{ id: string; opNumber: string }> {
  const res = await call("POST", "/patients", h.facility.id, h.nurse, { givenName, familyName: "Deskpatient", sex: "female", estimatedAgeYears: 30, noPhoneReason: "no_phone", noIdReason: "not_carried" });
  expect(res.status).toBe(201);
  const record = await res.json();
  return { id: record.id, opNumber: record.numbers[0].number };
}

async function refusal(res: Response) {
  expect(res.status).toBe(409);
  return res.json();
}

const LIST = file(
  "Amani Test Wekesa,F,34,2024-03-10,0712 345 678,op 1234,Kibera",
  "Baraka Otieno,m,5,2023-11-02,,OP-0099,",
  "Chausiku Mwende Nduta,F,0,2025-01-15,,12/2019,Kariobangi North",
  "Daudi Kiprono,M,70,2022-06-30,+256 772 123456,,",
  "Amani Wekesa,F,35,2025-02-01,0712345678,OP1300,Kibera",
);

beforeEach(async () => {
  await resetDb();
  h = await hospital();
});

describe("the patient list", () => {
  it("is previewed row by row, writing nothing, then loaded whole, the OP series going on above the highest", async () => {
    const desk = await registerAtDesk("Rehema");
    expect(desk.opNumber).toBe("OP0001");

    const shown = await preview(LIST);
    expect(shown.status).toBe(200);
    const none = { warnings: [], problems: [] };
    expect(await shown.json()).toEqual({
      rows: [
        { row: 2, givenName: "Amani", middleNames: "Test", familyName: "Wekesa", sex: "female", dateOfBirth: "1990-03-10", phone: "+254712345678", opNumber: "OP1234", opNumberKept: false, residence: "Kibera", ...none },
        { row: 3, givenName: "Baraka", middleNames: null, familyName: "Otieno", sex: "male", dateOfBirth: "2018-11-02", phone: null, opNumber: "OP0099", opNumberKept: false, residence: null, ...none },
        { row: 4, givenName: "Chausiku", middleNames: "Mwende", familyName: "Nduta", sex: "female", dateOfBirth: "2025-01-15", phone: null, opNumber: "12/2019", opNumberKept: true, residence: "Kariobangi North", ...none },
        { row: 5, givenName: "Daudi", middleNames: null, familyName: "Kiprono", sex: "male", dateOfBirth: "1952-06-30", phone: "+256772123456", opNumber: null, opNumberKept: false, residence: null, ...none },
        { row: 6, givenName: "Amani", middleNames: null, familyName: "Wekesa", sex: "female", dateOfBirth: "1990-02-01", phone: "+254712345678", opNumber: "OP1300", opNumberKept: false, residence: "Kibera", warnings: ["may be the same person as row 2"], problems: [] },
      ],
      nextOpNumber: "OP1302",
    });
    expect(await db.select({ id: patients.id }).from(patients)).toHaveLength(1);

    const res = await load(LIST);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ imported: 5, numbersKept: 1, numbersIssued: 1, nextOpNumber: "OP1302" });

    const imported = await db.select().from(patients).where(isNotNull(patients.importedAt));
    expect(imported).toHaveLength(5);
    expect(imported.every(p => p.dobIsEstimated && p.noIdReason === "not_recorded" && p.registeredBy === h.admin.actor.membershipId)).toBe(true);
    expect(imported.filter(p => p.noPhoneReason === "not_recorded").map(p => p.givenName).sort()).toEqual(["Baraka", "Chausiku"]);
    const numbers = await db.select({ number: patientNumbers.number }).from(patientNumbers);
    expect(numbers.map(n => n.number).sort()).toEqual(["12/2019", "OP0001", "OP0099", "OP1234", "OP1300", "OP1301"]);

    // The desk goes on above the list.
    expect((await registerAtDesk("Neema")).opNumber).toBe("OP1302");
    const [daudi] = imported.filter(p => p.givenName === "Daudi");
    const record = await (await call("GET", `/patients/${daudi.id}`, h.facility.id, h.nurse)).json();
    expect(record).toMatchObject({ importedAt: expect.any(String), noIdReason: "not_recorded", noPhoneReason: null, dobIsEstimated: true, numbers: [{ number: "OP1301" }] });
    const found = await (await call("GET", "/patients?q=op1234", h.facility.id, h.nurse)).json();
    expect(found.patients.map((p: { givenName: string }) => p.givenName)).toEqual(["Amani"]);

    // One audit entry, naming nobody; no registration of each.
    const [entry, ...more] = await db.select().from(auditLog).where(eq(auditLog.action, "patients.imported"));
    expect(more).toEqual([]);
    expect(entry).toMatchObject({ actorId: h.admin.id, summary: "Imported 5 patients from the paper register", detail: { imported: 5, numbersKept: 1, numbersIssued: 1, nextOpNumber: "OP1302", likelyDuplicates: 1 } });
    expect(JSON.stringify(entry)).not.toMatch(/Wekesa|Amani/);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "patient.registered"))).toHaveLength(2);

    // Loaded once: a second file, even of rows the series would number, is refused before it is read.
    const again = file("Juma Ali,M,40,2024-01-01,,,");
    for (const res of [await preview(again), await load(again)])
      expect(await refusal(res)).toMatchObject({ code: "already_imported", message: "The patient list is loaded once, and it has been: register anyone it missed at the front desk" });
    expect(await db.select({ id: patients.id }).from(patients)).toHaveLength(7);
  });

  it("refuses the whole file, listing every row with a problem; not_recorded is the list's alone", async () => {
    const desk = await registerAtDesk("Rehema");
    const res = await load(file(
      "Zawadi,F,30,2024-01-01,,,",
      "Imani Njeri,X,abc,01/01/2024,12345,,",
      `Imani Njeri,F,30,${addDays(businessDate(), 1)},,,`,
      `Juma Ali,M,40,2024-01-01,,${desk.opNumber.toLowerCase()},`,
      "Juma Ali,M,40,2024-01-01,,op 7,",
      "Juma Bakari,M,41,2024-01-01,,OP0007,",
      "Juma Ali,M,40,2024-01-01,,",
      "Juma Ali,M,130,2024-01-01,,,",
      // A blank line is a row of the sheet: the rows after it are numbered as the sheet shows them.
      "",
      "Kito Mwangi,__proto__,40,2024-01-01,,,",
      // Kept as written, it would be the number the first admission is given.
      "Baraka Juma,M,40,2024-01-01,,IP-0001,",
      // Of the OP series' spelling, past what it reads, which the desk would be given next; and an IP number of any length.
      "Neema Atieno,F,30,2024-01-01,,OP1000000000,",
      "Neema Wanjiku,F,30,2024-01-01,,ip 0000000001,",
    ));
    const body = await refusal(res);
    expect(body).toMatchObject({ code: "has_problems", message: "11 rows have problems; nothing was loaded" });
    expect(body.rows.map((r: { row: number; problems: string[] }) => [r.row, r.problems])).toEqual([
      [2, ["name: at least two names, given name first"]],
      [3, [
        "sex: M or F (or I for intersex)",
        "age: whole years, 0 to 120",
        "seen_on: the day the age was recorded, written 2024-03-31, not after today",
        "phone: a phone number, such as 0712 345 678, or +256 for one abroad; or empty",
      ]],
      [4, ["seen_on: the day the age was recorded, written 2024-03-31, not after today"]],
      [5, ["op_number: OP0001 is already a patient's number here"]],
      [7, ["op_number: OP0007 is also on row 6"]],
      [8, ["has 6 fields, not 7"]],
      [9, ["age: whole years, 0 to 120"]],
      [11, ["sex: M or F (or I for intersex)"]],
      [12, ["op_number: IP-0001 is written as this facility's inpatient numbers are"]],
      [13, ["op_number: OP1000000000 is not a number the OP series gives"]],
      [14, ["op_number: IP 0000000001 is written as this facility's inpatient numbers are"]],
    ]);
    expect(await db.select({ id: patients.id }).from(patients)).toHaveLength(1);

    expect(await refusal(await load("name,sex\nA B,F"))).toMatchObject({ code: "unreadable", message: `The header must be ${HEADER}` });
    expect(await refusal(await preview(HEADER))).toMatchObject({ code: "unreadable", message: "The file has no patients" });
    expect((await preview(LIST, h.clerk)).status).toBe(403);
    expect((await load(LIST, h.nurse)).status).toBe(403);

    // The desk never says a detail was not recorded, and the database keeps that to imported patients.
    expect((await call("PATCH", `/patients/${desk.id}`, h.facility.id, h.nurse, { noPhoneReason: "not_recorded" })).status).toBe(422);
    const marked = await db.execute(sql`UPDATE patients SET no_id_reason = 'not_recorded' WHERE id = ${desk.id}`).then(() => null, (e: unknown) => e);
    expect(pgConstraintName(marked)).toBe("patients_not_recorded_imported");

    // A refused file loaded nothing, so the list can still be loaded.
    expect((await load(file("Zawadi Njeri,F,30,2024-01-01,,,"))).status).toBe(201);
  });

  it("finds a number already a patient's, whatever its case, as search does", async () => {
    await db.execute(sql`UPDATE number_series SET prefix = 'op' WHERE facility_id = ${h.facility.id} AND kind = 'outpatient'`);
    expect((await registerAtDesk("Rehema")).opNumber).toBe("op0001");

    const body = await refusal(await load(file("Juma Ali,M,40,2024-01-01,,OP 1,")));

    expect(body.rows.map((r: { problems: string[] }) => r.problems)).toEqual([["op_number: OP0001 is already a patient's number here"]]);
  });

  it("makes a registration at the desk wait for the load, then go on above it", async () => {
    let release!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    const loading = runAsFacility(h.facility.id, async (tx) => {
      try {
        await importPatients(tx, h.facility.id, LIST, h.admin.actor);
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const registering = registerAtDesk("Neema");
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
      await Promise.allSettled([loading, registering]);
    }

    expect((await registering).opNumber).toBe("OP1302");
    expect(await db.select({ id: patients.id }).from(patients).where(and(isNotNull(patients.importedAt), eq(patients.givenName, "Neema")))).toEqual([]);
  });
});
