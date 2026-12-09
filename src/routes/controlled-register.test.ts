import type { SQL } from "drizzle-orm";

import { and, desc, eq, sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, controlledDrugRegister, dispenses, documents, memberships, stockAdjustments, stockTakes } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { addControlledDrug } from "@/lib/controlled";
import { addDays, businessDate } from "@/lib/dates";
import { pgErrorCode } from "@/lib/db-errors";
import { loadDrugCatalogue } from "@/lib/drug-catalogue-load";
import { receiveGoods } from "@/lib/goods-received";
import { reconcile } from "@/lib/reconciliation";
import { sendDirect } from "@/lib/transfers";
import { addMembership, backendPid, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** P4 slice 4: the controlled-drug register, written by the ledger itself. */

const SAMPLE = path.resolve(import.meta.dirname, "../test/fixtures/drug-catalogue-sample.csv");
const SCHEDULED_MORPHINE = "MOR-10-INJ,Morphine,10 mg/mL,Injection,mL,im,II";
const UNSCHEDULED_MORPHINE = "MOR-10-INJ,Morphine,10 mg/mL,Injection,mL,im,";

let h: Hospital;
let doctor: StaffMember;
let pharmacist: StaffMember;
let storekeeper: StaffMember;
let main: string;
let pharmacy: string;
/** Morphine 10 mg/mL, schedule II, counted in mL. */
let morphine: string;

const inDays = (days: number) => addDays(businessDate(), days);

async function staff(roles: Parameters<typeof addMembership>[2], licence?: string): Promise<StaffMember> {
  const user = await signedInUser();
  const membership = await addMembership(user.id, h.facility.id, roles, licence ? { licence: { number: licence, expiresOn: inDays(365) } } : {});
  return { ...user, actor: { userId: user.id, membershipId: membership.id } };
}

async function created(res: Response) {
  expect(res.status).toBe(201);
  return res.json();
}

const post = (url: string, who: StaffMember, body: unknown = {}) => call("POST", url, h.facility.id, who, body);

async function stockItem(code: string, drugCode: string, baseUnit: string): Promise<string> {
  const item = (await created(await post("/billable-items", h.admin, { code, name: code, category: "drug" }))).id;
  const change = await (await post("/price-changes", h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: item, unitPriceCents: 10_000 }] })).json();
  await post(`/price-changes/${change.id}/approve`, h.finance);
  return (await created(await post("/stock-items", h.admin, { billableItemId: item, drugCode, baseUnit, packSize: 1 }))).id;
}

async function receive(storeId: string, stockItemId: string, batchNumber: string, units: number) {
  return created(await post("/goods-received", storekeeper, { storeId, supplier: "KEMSA", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId, batchNumber, expiresOn: inDays(300), units, totalCostCents: units * 100 }] }));
}

async function page(storeId: string, drugCode = "MOR-10-INJ") {
  return db.select().from(controlledDrugRegister).where(sql`${controlledDrugRegister.storeId} = ${storeId} AND ${controlledDrugRegister.drugCode} = ${drugCode}`).orderBy(controlledDrugRegister.entry);
}

beforeEach(async () => {
  await resetDb();
  await loadDrugCatalogue(await readFile(SAMPLE, "utf8"));
  h = await hospital();
  doctor = await staff(["doctor"], "KMPDC-111");
  pharmacist = await staff(["pharmacist"], "PPB-222");
  storekeeper = await staff(["storekeeper"]);
  main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
  pharmacy = (await created(await post("/stores", h.admin, { name: "Pharmacy", kind: "pharmacy" }))).id;
  morphine = await stockItem("MOR-10", "MOR-10-INJ", "mL");
});

/** A patient given 2 mL of morphine at the pharmacy; answers the dispense line. */
async function dispensed(): Promise<{ lineId: string; patientId: string }> {
  const patientId = await h.patient();
  const visit = await created(await post("/encounters", h.nurse, { patientId, kind: "opd" }));
  const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode: "MOR-10-INJ", doseAmount: "2", frequency: "stat" }] }));
  const dispense = await created(await post("/dispenses", pharmacist, { orderId: order.id, storeId: pharmacy, lines: [{ orderItemId: order.items[0].id, stockItemId: morphine }] }));
  expect((await post(`/dispenses/${dispense.id}/hand-over`, pharmacist, { witnessId: storekeeper.actor.membershipId })).status).toBe(200);
  return { lineId: dispense.lines[0].id, patientId };
}

describe("the controlled-drug register", () => {
  it("records every movement of a controlled drug, per store, with its running balance and who moved it", async () => {
    await receive(main, morphine, "M1", 50);
    const sent = await created(await post("/stock-transfers/send", storekeeper, { fromStoreId: main, toStoreId: pharmacy, lines: [{ stockItemId: morphine, quantity: 20 }] }));
    await post(`/stock-transfers/${sent.id}/receive`, pharmacist);
    const { lineId, patientId } = await dispensed();
    await created(await post(`/dispense-lines/${lineId}/returns`, pharmacist, { quantity: 1, reason: "One ampoule unopened", fitForResale: true }));

    expect((await page(main)).map(l => [l.kind, l.quantity, l.balance])).toEqual([["receipt", 50, 50], ["transfer_out", -20, 30]]);
    const shelf = await page(pharmacy);
    expect(shelf.map(l => [l.kind, l.quantity, l.balance])).toEqual([["transfer_in", 20, 20], ["dispense", -2, 18], ["dispense_returned", 1, 19]]);
    // The patient, and both prescriber and dispenser with the licence they held then.
    expect(shelf[1]).toMatchObject({ patientId, prescribedBy: doctor.actor.membershipId, prescriberLicence: "KMPDC-111", recordedBy: pharmacist.actor.membershipId, recorderLicence: "PPB-222" });
  });

  it("writes nothing for a drug that is not controlled", async () => {
    const paracetamol = await stockItem("PCM-B", "PCM-500-TAB", "tablet");

    await receive(main, paracetamol, "P1", 100);

    expect(await db.select().from(controlledDrugRegister)).toEqual([]);
  });

  it("keeps one page per drug and store, whatever brand or batch moves, a line at a time", async () => {
    const otherBrand = await stockItem("MOR-10-B", "MOR-10-INJ", "mL");
    await receive(pharmacy, morphine, "M1", 3);
    await receive(pharmacy, morphine, "M2", 5);
    await receive(pharmacy, otherBrand, "B1", 4);
    const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
    const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode: "MOR-10-INJ", doseAmount: "6", frequency: "stat" }] }));

    // Six from two batches, written in one statement: each line follows the one before.
    await created(await post("/dispenses", pharmacist, { orderId: order.id, storeId: pharmacy, lines: [{ orderItemId: order.items[0].id, stockItemId: morphine }] }));

    expect((await page(pharmacy)).map(l => [l.kind, l.quantity, l.balance])).toEqual([
      ["receipt", 3, 3],
      ["receipt", 5, 8],
      ["receipt", 4, 12],
      ["dispense", -3, 9],
      ["dispense", -3, 6],
    ]);
  });

  it("brings stock held before a drug was scheduled into the register as the catalogue schedules it, and keeps its page if unscheduled", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await receive(pharmacy, ibuprofen, "I1", 40);
    expect(await page(pharmacy, "IBU-400-TAB")).toEqual([]);
    const catalogue = await readFile(SAMPLE, "utf8");

    // A later catalogue load schedules it: the stock held is brought forward then, under a lock on the ledger.
    await loadDrugCatalogue(catalogue.replace("IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,", "IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,IV"));
    await receive(pharmacy, ibuprofen, "I2", 10);
    expect((await page(pharmacy, "IBU-400-TAB")).map(l => [l.kind, l.quantity, l.balance])).toEqual([["brought_forward", 40, 40], ["receipt", 10, 50]]);

    // Unscheduled again, its page keeps every movement, so the register never falls behind the ledger.
    await loadDrugCatalogue(catalogue);
    await receive(pharmacy, ibuprofen, "I3", 5);
    expect((await page(pharmacy, "IBU-400-TAB")).map(l => l.balance)).toEqual([40, 50, 55]);
    expect((await runAsFacility(h.facility.id, tx => reconcile(tx))).drift.filter(d => d.identity === "controlled_register")).toEqual([]);
  });

  it("is written by the ledger alone: a request cannot write it, and nobody changes it", async () => {
    await receive(main, morphine, "M1", 50);
    const [line] = await page(main);

    const asApp = await runAsFacility(h.facility.id, tx => tx.execute(sql`INSERT INTO controlled_drug_register (facility_id, store_id, drug_code, kind, quantity, balance) VALUES (${h.facility.id}, ${main}, 'MOR-10-INJ', 'brought_forward', 5, 55)`))
      .then(() => null, (e: unknown) => e);
    expect(pgErrorCode(asApp)).toBe("42501");
    const asOwner = await db.execute(sql`UPDATE controlled_drug_register SET balance = 0 WHERE id = ${line.id}`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(asOwner)).toBe("23001");
  });

  it("balances against the ledger in the daily check", async () => {
    await receive(main, morphine, "M1", 50);
    expect((await runAsFacility(h.facility.id, tx => reconcile(tx))).drift.filter(d => d.identity === "controlled_register")).toEqual([]);

    // A line written behind the ledger's back, as only the owner could.
    await db.insert(controlledDrugRegister).values({ facilityId: h.facility.id, storeId: main, drugCode: "MOR-10-INJ", kind: "brought_forward", quantity: 5, balance: 55 });

    const { drift } = await runAsFacility(h.facility.id, tx => reconcile(tx));
    expect(drift.filter(d => d.identity === "controlled_register")).toEqual([expect.objectContaining({ detail: "controlled_register: 50 against 55" })]);
  });

  it("is never made to add two units: the catalogue does not schedule a drug a facility stocks in two", async () => {
    await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await stockItem("IBU-400-S", "IBU-400-TAB", "strip");
    const catalogue = await readFile(SAMPLE, "utf8");

    const load = loadDrugCatalogue(catalogue.replace("IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,", "IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,IV"));

    await expect(load).rejects.toThrow(/IBU-400-TAB controlled, which a facility stocks in two base units/);
    const [ibuprofen] = (await db.execute(sql`SELECT controlled_schedule FROM drug_catalogue WHERE code = 'IBU-400-TAB'`)).rows;
    expect(ibuprofen).toEqual({ controlled_schedule: null });
  });

  it("keeps a load that unschedules a drug waiting for a movement still being written, so no later one misses its page", async () => {
    let release!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // The drug's first receipt in the store, its page not yet committed.
    const first = runAsFacility(h.facility.id, async (tx) => {
      try {
        await receiveGoods(tx, h.facility.id, { storeId: main, supplier: "KEMSA", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: morphine, batchNumber: "M1", expiresOn: inDays(300), units: 10, totalCostCents: 1000 }] }, storekeeper.actor);
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const load = loadDrugCatalogue((await readFile(SAMPLE, "utf8")).replace(SCHEDULED_MORPHINE, UNSCHEDULED_MORPHINE));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
      await Promise.allSettled([first, load]);
    }
    await load;
    await receive(main, morphine, "M2", 5);

    expect((await page(main)).map(l => l.balance)).toEqual([10, 15]);
  });

  it("lets two movements of the same two drugs in a store, in opposite orders, both through: one waits for the other", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await loadDrugCatalogue((await readFile(SAMPLE, "utf8")).replace("IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,", "IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,IV"));
    await receive(main, morphine, "M1", 50);
    await receive(main, ibuprofen, "I1", 40);
    const sender = { ...storekeeper.actor, roles: ["storekeeper" as const] };
    const send = (tx: Parameters<Parameters<typeof runAsFacility>[1]>[0], stockItemId: string) => sendDirect(tx, h.facility.id, { fromStoreId: main, toStoreId: pharmacy, lines: [{ stockItemId, quantity: 1 }] }, sender);
    let release!: () => void;
    const mayGoOn = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    // Morphine leaves, then ibuprofen, in one transaction...
    const leaving = runAsFacility(h.facility.id, async (tx) => {
      try {
        await send(tx, morphine);
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayGoOn;
      }
      await send(tx, ibuprofen);
    });
    await started;

    // ...while a delivery brings ibuprofen, then morphine.
    const line = (stockItemId: string, batchNumber: string) => ({ stockItemId, batchNumber, expiresOn: inDays(300), units: 5, totalCostCents: 500 });
    const arriving = runAsFacility(h.facility.id, tx => receiveGoods(tx, h.facility.id, { storeId: main, supplier: "KEMSA", checkedBy: h.admin.actor.membershipId, lines: [line(ibuprofen, "I2"), line(morphine, "M2")] }, storekeeper.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
    }

    expect((await Promise.allSettled([leaving, arriving])).map(o => o.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await page(main)).map(l => l.balance)).toEqual([50, 49, 54]);
    expect((await page(main, "IBU-400-TAB")).map(l => l.balance)).toEqual([40, 39, 44]);
  });

  it("keeps a drug to one unit while it has a page, though no longer scheduled", async () => {
    await receive(main, morphine, "M1", 10);
    await loadDrugCatalogue((await readFile(SAMPLE, "utf8")).replace(SCHEDULED_MORPHINE, UNSCHEDULED_MORPHINE));
    const ampoules = (await created(await post("/billable-items", h.admin, { code: "MOR-10-A", name: "Morphine ampoules", category: "drug" }))).id;

    // Its page still adds every movement of it, so an ampoule must not be added to the mL.
    const refused = await post("/stock-items", h.admin, { billableItemId: ampoules, drugCode: "MOR-10-INJ", baseUnit: "ampoule", packSize: 1 });
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("base_unit_differs");
    const preview = await (await post("/stock-items/import/preview", h.admin, { csv: "code,name,category,drug_code,base_unit,pack_size,unit_price\nMOR-10-B,Morphine another brand,drug,MOR-10-INJ,ampoule,10,100" })).json();
    expect(preview.rows[0].problems).toEqual(["base_unit: MOR-10-INJ is kept on the controlled-drug register, and already counted in mL by another item"]);
    const direct = await db.execute(sql`INSERT INTO stock_items (facility_id, billable_item_id, drug_code, base_unit, pack_size) VALUES (${h.facility.id}, ${ampoules}, 'MOR-10-INJ', 'ampoule', 1)`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(direct)).toBe("23514");
  });

  it("is opened, at the upgrade that brings it, with the stock of a drug scheduled before it existed (migration 0101)", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await receive(pharmacy, ibuprofen, "I1", 40);
    // Scheduled with no page opened: as a database upgraded from before the register held it.
    await db.execute(sql`UPDATE drug_catalogue SET controlled_schedule = 'IV' WHERE code = 'IBU-400-TAB'`);
    const upgrade = await readFile(path.resolve(import.meta.dirname, "../db/migrations/0101_register_bring_forward.sql"), "utf8");
    const statements = upgrade.split("--> statement-breakpoint").map(s => s.trim()).filter(Boolean);

    for (const _ of [1, 2]) {
      await db.transaction(async (tx) => {
        for (const statement of statements)
          await tx.execute(sql.raw(statement));
      });
    }
    await receive(pharmacy, ibuprofen, "I2", 5);

    // Once only, though run twice; the next receipt follows it.
    expect((await page(pharmacy, "IBU-400-TAB")).map(l => [l.kind, l.quantity, l.balance])).toEqual([["brought_forward", 40, 40], ["receipt", 5, 45]]);
    expect((await runAsFacility(h.facility.id, tx => reconcile(tx))).drift.filter(d => d.identity === "controlled_register")).toEqual([]);
  });

  it("finds a scheduled drug held in a store with no page there", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await receive(pharmacy, ibuprofen, "I1", 40);

    // Scheduled behind the catalogue load's back, so nothing was brought forward.
    await db.execute(sql`UPDATE drug_catalogue SET controlled_schedule = 'IV' WHERE code = 'IBU-400-TAB'`);

    const { drift } = await runAsFacility(h.facility.id, tx => reconcile(tx));
    expect(drift.filter(d => d.identity === "controlled_register")).toEqual([{ identity: "controlled_register", subjectId: ibuprofen, detail: "controlled_register: 40 against 0" }]);
  });

  it("is read by the pharmacist, the facility admin and the auditor, audited with the patients it names", async () => {
    await receive(pharmacy, morphine, "M1", 50);
    const { patientId } = await dispensed();
    const read = (who: StaffMember, query = `drugCode=mor-10-inj&storeId=${pharmacy}`) => call("GET", `/controlled-register?${query}`, h.facility.id, who);

    const res = await read(pharmacist);
    expect(res.status).toBe(200);
    const shown = await res.json();
    expect(shown).toMatchObject({ drug: { code: "MOR-10-INJ", controlledSchedule: "II" }, store: { name: "Pharmacy" }, balanceBefore: 0 });
    expect(shown.lines).toEqual([
      expect.objectContaining({ kind: "receipt", quantityIn: 50, quantityOut: 0, balance: 50, patient: null }),
      expect.objectContaining({ kind: "dispense", quantityIn: 0, quantityOut: 2, balance: 48, patient: expect.objectContaining({ id: patientId }), prescriber: { name: "Test User", licence: "KMPDC-111" } }),
    ]);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "controlled_register.viewed"));
    expect(entry).toMatchObject({ actorId: pharmacist.id, entityId: pharmacy, detail: { drugCode: "MOR-10-INJ", patients: [patientId] } });

    for (const who of [h.admin, h.auditor])
      expect((await read(who)).status).toBe(200);
    expect((await read(await staff(["pharm_tech"], "PPB-333"))).status).toBe(403);
    // Days after the last line show nothing, with the balance carried.
    const later = await (await read(pharmacist, `drugCode=MOR-10-INJ&storeId=${pharmacy}&from=${inDays(1)}`)).json();
    expect([later.balanceBefore, later.lines]).toEqual([48, []]);
    // The next page carries on from the line before it.
    const next = await (await read(pharmacist, `drugCode=MOR-10-INJ&storeId=${pharmacy}&offset=1`)).json();
    expect([next.balanceBefore, next.lines.map((l: { balance: number }) => l.balance)]).toEqual([50, [48]]);
    // A drug or store that is not there answers as nothing.
    expect((await read(pharmacist, `drugCode=NOPE-1&storeId=${pharmacy}`)).status).toBe(404);
  });

  it("hides the patient on a sensitive medicine's lines outside the pharmacy, unless given its category or through the glass", async () => {
    await receive(pharmacy, morphine, "M1", 50);
    const { patientId } = await dispensed();
    expect((await call("PUT", "/sensitive-drugs", h.facility.id, h.admin, { drugCode: "MOR-10-INJ", category: "mental_health" })).status).toBe(200);
    const dispenseLine = async (who: StaffMember) => (await (await call("GET", `/controlled-register?drugCode=MOR-10-INJ&storeId=${pharmacy}`, h.facility.id, who)).json()).lines[1];
    const audited = async (who: StaffMember) => (await db.select().from(auditLog).where(and(eq(auditLog.action, "controlled_register.viewed"), eq(auditLog.actorId, who.id))).orderBy(desc(auditLog.at)).limit(1))[0].detail;
    const named = expect.objectContaining({ id: patientId });

    expect(await dispenseLine(pharmacist)).toMatchObject({ patient: named, patientHidden: false });
    // The auditor sees the line, its balance and who prescribed it, never whose it was.
    expect(await dispenseLine(h.auditor)).toMatchObject({ kind: "dispense", quantityOut: 2, balance: 48, patient: null, patientHidden: true, prescriber: { licence: "KMPDC-111" } });
    expect(await audited(h.auditor)).toMatchObject({ patients: [], hidden: 1 });

    expect((await call("PUT", `/staff/members/${h.auditor.actor.membershipId}/sensitive-access`, h.facility.id, h.admin, { categories: ["mental_health"] })).status).toBe(200);
    expect(await dispenseLine(h.auditor)).toMatchObject({ patient: named, patientHidden: false });

    // An admin who is also a doctor sees the patient only after breaking the glass, and the dispenser is told.
    const medicalAdmin = await staff(["facility_admin", "doctor"], "KMPDC-444");
    expect((await dispenseLine(medicalAdmin)).patientHidden).toBe(true);
    const grant = await created(await post(`/patients/${patientId}/break-glass`, medicalAdmin, { reason: "A missing ampoule" }));
    expect(await dispenseLine(medicalAdmin)).toMatchObject({ patient: named });
    expect(await audited(medicalAdmin)).toMatchObject({ patients: [patientId], viaGrants: [grant.id] });
    // Let back in after their access had ended: a grant from before opens nothing.
    await db.update(memberships).set({ returnedAt: new Date(Date.now() + 1_000) }).where(eq(memberships.id, medicalAdmin.actor.membershipId));
    expect((await dispenseLine(medicalAdmin)).patientHidden).toBe(true);
  });
});

/**
 * Does `act` while a pharmacist's addition of a drug to the facility's list is
 * still being written, holding what the addition holds; answers what `act`
 * answered once the addition has committed.
 */
async function whileAdding<T>(drugCode: string, act: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const mayCommit = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let holderPid = 0;
  const adding = runAsFacility(h.facility.id, async (tx) => {
    try {
      await addControlledDrug(tx, h.facility.id, drugCode, pharmacist.actor);
      holderPid = await backendPid(tx);
    }
    finally {
      ready();
      await mayCommit;
    }
  });
  await started;

  const acting = act();
  try {
    expect(await waitForBlockedBackend(holderPid)).toBe(true);
  }
  finally {
    release();
    await Promise.allSettled([adding, acting]);
  }
  await adding;
  return acting;
}

describe("the facility's own controlled drugs (gap 46)", () => {
  const add = (drugCode: string, who: StaffMember = pharmacist) => post("/controlled-drugs", who, { drugCode });

  async function refused(res: Response, status = 409): Promise<string> {
    expect(res.status).toBe(status);
    return (await res.json()).code;
  }

  it("are added by a pharmacist, their stock brought into the register, then kept as a scheduled drug is", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    const ward = (await created(await post("/stores", h.admin, { name: "Ward 1", kind: "ward" }))).id;
    const held = await receive(main, ibuprofen, "I1", 100);
    await receive(pharmacy, ibuprofen, "I2", 30);
    expect(await page(pharmacy, "IBU-400-TAB")).toEqual([]);

    const added = await created(await add("IBU-400-TAB"));

    expect(added).toMatchObject({ code: "IBU-400-TAB", genericName: "Ibuprofen", schedule: null, addedAt: expect.any(String), addedByName: "Test User" });
    // What each store held is brought forward; what moves after is written as it moves, in a store with no page too.
    expect((await page(main, "IBU-400-TAB")).map(l => [l.kind, l.quantity, l.balance])).toEqual([["brought_forward", 100, 100]]);
    await receive(pharmacy, ibuprofen, "I3", 20);
    await receive(ward, ibuprofen, "I4", 5);
    expect((await page(pharmacy, "IBU-400-TAB")).map(l => [l.kind, l.balance])).toEqual([["brought_forward", 30], ["receipt", 50]]);
    expect((await page(ward, "IBU-400-TAB")).map(l => [l.kind, l.balance])).toEqual([["receipt", 5]]);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "controlled_drug.added"));
    expect(entry).toMatchObject({ actorId: pharmacist.id, detail: { drugCode: "IBU-400-TAB" } });

    // As a scheduled drug: adjusted by a pharmacist, prescribed by a doctor or clinical officer, counted in one unit.
    expect(await refused(await post("/stock-adjustments", storekeeper, { storeId: main, kind: "damaged", lines: [{ batchId: held.items[0].batchId, quantity: -1 }] }), 403)).toBe("controlled_dispenser");
    const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
    expect(await refused(await post(`/encounters/${visit.id}/prescriptions`, h.nurse, { items: [{ drugCode: "IBU-400-TAB", doseAmount: "1", frequency: "tds", durationDays: 3 }] }), 403)).toBe("controlled_prescriber");
    const strips = (await created(await post("/billable-items", h.admin, { code: "IBU-STRIP", name: "IBU-STRIP", category: "drug" }))).id;
    expect(await refused(await post("/stock-items", h.admin, { billableItemId: strips, drugCode: "IBU-400-TAB", baseUnit: "strip", packSize: 1 }))).toBe("base_unit_differs");
    // Shown as controlled where a drug is found, though it has no schedule.
    const found = (await (await call("GET", "/drugs?q=ibupro", h.facility.id, h.nurse)).json()).drugs;
    expect(found).toEqual([expect.objectContaining({ code: "IBU-400-TAB", controlledSchedule: null, controlled: true })]);

    const { drugs } = await (await call("GET", "/controlled-drugs", h.facility.id, h.auditor)).json();
    expect(drugs).toEqual([
      expect.objectContaining({
        code: "IBU-400-TAB",
        schedule: null,
        addedByName: "Test User",
        stores: [
          { storeId: main, storeName: "Main store", balance: 100 },
          { storeId: pharmacy, storeName: "Pharmacy", balance: 50 },
          { storeId: ward, storeName: "Ward 1", balance: 5 },
        ],
      }),
      // Scheduled, and stocked here, though nothing of it has come in.
      expect.objectContaining({ code: "MOR-10-INJ", schedule: "II", addedAt: null, addedByName: null, stores: [] }),
    ]);
    expect((await call("GET", "/controlled-drugs", h.facility.id, storekeeper)).status).toBe(403);
  });

  it("are added by a pharmacist alone, once, for a current drug counted in one unit, and never removed", async () => {
    for (const who of [storekeeper, h.admin, await staff(["pharm_tech"], "PPB-333")])
      expect((await add("PCM-500-TAB", who)).status).toBe(403);
    expect(await refused(await add("MOR-10-INJ"))).toBe("already_controlled");
    expect(await refused(await add("NOPE-1"))).toBe("drug_not_found");
    await db.execute(sql`UPDATE drug_catalogue SET retired_at = now() WHERE code = 'AMX-500-CAP'`);
    expect(await refused(await add("AMX-500-CAP"))).toBe("drug_not_found");
    // Two units are allowed of a drug no register counts, but it cannot then be added.
    await stockItem("IBU-A", "IBU-400-TAB", "tablet");
    await stockItem("IBU-B", "IBU-400-TAB", "strip");
    expect(await refused(await add("IBU-400-TAB"))).toBe("two_units");

    await created(await add("PCM-500-TAB"));
    expect(await refused(await add("PCM-500-TAB"))).toBe("already_controlled");
    const write = (statement: SQL) => db.execute(statement).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(await write(sql`DELETE FROM facility_controlled_drugs`))).toBe("23001");
    expect(pgErrorCode(await write(sql`UPDATE facility_controlled_drugs SET drug_code = 'AMX-125-SUSP'`))).toBe("23001");
  });

  it("waits for a movement of the drug still being written, so its stock is brought forward whole", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    let release!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    const arriving = runAsFacility(h.facility.id, async (tx) => {
      try {
        await receiveGoods(tx, h.facility.id, { storeId: main, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: ibuprofen, batchNumber: "I1", expiresOn: inDays(300), units: 10, totalCostCents: 1000 }] }, storekeeper.actor);
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const adding = add("IBU-400-TAB");
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
      await Promise.allSettled([arriving, adding]);
    }
    expect((await adding).status).toBe(201);
    await receive(main, ibuprofen, "I2", 5);

    expect((await page(main, "IBU-400-TAB")).map(l => [l.kind, l.balance])).toEqual([["brought_forward", 10], ["receipt", 15]]);
  });

  it("are brought forward once, though the catalogue schedules the drug as a pharmacist adds it", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    await receive(main, ibuprofen, "I1", 40);
    const scheduled = (await readFile(SAMPLE, "utf8")).replace("IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,", "IBU-400-TAB,Ibuprofen,400 mg,Tablet,tablet,oral,IV");

    // The load waits for the addition, then finds the page it opened.
    await whileAdding("IBU-400-TAB", () => loadDrugCatalogue(scheduled));

    expect((await page(main, "IBU-400-TAB")).map(l => [l.kind, l.quantity, l.balance])).toEqual([["brought_forward", 40, 40]]);
  });

  it("are judged as they stand once an addition still being written commits, by every act a controlled drug changes", async () => {
    const pharmTech = await staff(["pharm_tech"]);
    async function prescribed(code: string, drugCode: string, baseUnit: string) {
      const item = await stockItem(code, drugCode, baseUnit);
      await receive(pharmacy, item, `${code}-1`, 20);
      const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
      const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode, doseAmount: "2", frequency: "stat" }] }));
      return { item, order: { id: order.id, itemId: order.items[0].id } };
    }
    const prepare = (p: Awaited<ReturnType<typeof prescribed>>, who: StaffMember) =>
      post("/dispenses", who, { orderId: p.order.id, storeId: pharmacy, lines: [{ orderItemId: p.order.itemId, stockItemId: p.item }] });

    // Each act waits for the addition, then refuses as for a controlled drug.
    const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
    const byNurse = () => post(`/encounters/${visit.id}/prescriptions`, h.nurse, { items: [{ drugCode: "AMX-500-CAP", doseAmount: "1", frequency: "stat" }] });
    expect(await refused(await whileAdding("AMX-500-CAP", byNurse), 403)).toBe("controlled_prescriber");

    const syrup = await prescribed("T-SUSP", "PCM-120-SUSP", "mL");
    expect(await refused(await whileAdding("PCM-120-SUSP", () => prepare(syrup, pharmTech)), 403)).toBe("controlled_dispenser");

    const prepared = await created(await prepare(await prescribed("T-AMC", "AMC-625-TAB", "tablet"), pharmacist));
    expect(await refused(await whileAdding("AMC-625-TAB", () => post(`/dispenses/${prepared.id}/hand-over`, pharmacist, {})))).toBe("witness_needed");

    const given = await created(await prepare(await prescribed("T-AL", "AL-20/120-TAB", "tablet"), pharmacist));
    expect((await post(`/dispenses/${given.id}/hand-over`, pharmacist, {})).status).toBe(200);
    const giveBack = () => post(`/dispense-lines/${given.lines[0].id}/returns`, pharmTech, { quantity: 1, reason: "Not used", fitForResale: true });
    expect(await refused(await whileAdding("AL-20/120-TAB", giveBack), 403)).toBe("controlled_dispenser");

    const vials = await stockItem("T-CRO", "CRO-1G-INJ", "vial");
    const batchId = (await receive(main, vials, "C1", 10)).items[0].batchId;
    const writeOff = () => post("/stock-adjustments", storekeeper, { storeId: main, kind: "damaged", lines: [{ batchId, quantity: -1 }] });
    expect(await refused(await whileAdding("CRO-1G-INJ", writeOff), 403)).toBe("controlled_dispenser");
  });
});

describe("witnesses (gap 46)", () => {
  const read = (storeId: string) => call("GET", `/controlled-register?drugCode=MOR-10-INJ&storeId=${storeId}`, h.facility.id, pharmacist).then(r => r.json());
  async function refused(res: Response): Promise<string> {
    expect(res.status).toBe(409);
    return (await res.json()).code;
  }

  it("see a controlled drug handed over: another active member, named on its register line", async () => {
    await receive(pharmacy, morphine, "M1", 50);
    const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
    const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode: "MOR-10-INJ", doseAmount: "2", frequency: "stat" }] }));
    const dispense = await created(await post("/dispenses", pharmacist, { orderId: order.id, storeId: pharmacy, lines: [{ orderItemId: order.items[0].id, stockItemId: morphine }] }));
    const handOver = (body: unknown) => post(`/dispenses/${dispense.id}/hand-over`, pharmacist, body);

    expect(await refused(await handOver({}))).toBe("witness_needed");
    expect(await refused(await handOver({ witnessId: pharmacist.actor.membershipId }))).toBe("witness_is_actor");
    expect(await refused(await handOver({ witnessId: crypto.randomUUID() }))).toBe("witness_not_found");
    await db.update(memberships).set({ isActive: false }).where(eq(memberships.id, doctor.actor.membershipId));
    expect(await refused(await handOver({ witnessId: doctor.actor.membershipId }))).toBe("witness_not_found");
    expect((await handOver({ witnessId: storekeeper.actor.membershipId.toUpperCase() })).status).toBe(200);

    const [handed] = await db.select().from(dispenses).where(eq(dispenses.id, dispense.id));
    expect(handed.witnessId).toBe(storekeeper.actor.membershipId);
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "dispense.handed_over"));
    expect(entry.detail).toMatchObject({ witnessId: storekeeper.actor.membershipId });
    // The receipt names its supplier; what was given, the witness.
    expect((await read(pharmacy)).lines).toEqual([
      expect.objectContaining({ kind: "receipt", supplier: "KEMSA", supplierReference: null, witness: null, adjustment: null, count: null }),
      expect.objectContaining({ kind: "dispense", quantityOut: 2, witness: "Test User", supplier: null }),
    ]);
  });

  it("see a controlled drug counted, which writes the count on its page against the book, and its correction", async () => {
    const note = await receive(main, morphine, "M1", 50);
    const batchId = note.items[0].batchId;
    const take = await created(await post("/stock-takes", pharmacist, { storeId: main }));
    expect((await call("PUT", `/stock-takes/${take.id}/counts`, h.facility.id, pharmacist, { counts: [{ batchId, quantity: 48 }] })).status).toBe(200);

    expect(await refused(await post(`/stock-takes/${take.id}/submit`, pharmacist))).toBe("witness_needed");
    expect((await post(`/stock-takes/${take.id}/submit`, pharmacist, { witnessId: storekeeper.actor.membershipId })).status).toBe(200);

    const [submitted] = await db.select().from(stockTakes).where(eq(stockTakes.id, take.id));
    expect(submitted.witnessId).toBe(storekeeper.actor.membershipId);
    // The count changes no balance: its correction does, once approved, witnessed as the count was.
    expect((await page(main)).map(l => [l.kind, l.quantity, l.balance, l.counted, l.expected])).toEqual([["receipt", 50, 50, null, null], ["count", 0, 50, 48, 50]]);
    const [correction] = await db.select().from(stockAdjustments).where(eq(stockAdjustments.id, submitted.adjustmentId!));
    expect(correction.witnessId).toBe(storekeeper.actor.membershipId);
    expect((await post(`/stock-adjustments/${correction.id}/approve`, h.finance)).status).toBe(200);

    expect((await read(main)).lines).toEqual([
      expect.objectContaining({ kind: "receipt", balance: 50 }),
      expect.objectContaining({ kind: "count", quantityIn: 0, quantityOut: 0, balance: 50, count: { number: take.number, counted: 48, expected: 50 }, witness: "Test User", recordedBy: { name: "Test User", licence: "PPB-222" } }),
      expect.objectContaining({ kind: "adjustment", quantityOut: 2, balance: 48, adjustment: { kind: "correction", reason: `Stock take ${take.number}` }, witness: "Test User" }),
    ]);
    // Once per drug and count, the owner included.
    const again = await db.insert(controlledDrugRegister).values({ facilityId: h.facility.id, storeId: main, drugCode: "MOR-10-INJ", stockTakeId: take.id, kind: "count", quantity: 0, balance: 48, counted: 48, expected: 48 }).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(again)).toBe("23505");
  });

  it("see a controlled drug written off, which they do not approve, and are not asked for what goes on the shelf, or a drug not controlled", async () => {
    const note = await receive(main, morphine, "M1", 50);
    const batchId = note.items[0].batchId;
    const ask = (body: Record<string, unknown>) => post("/stock-adjustments", pharmacist, { storeId: main, ...body });

    expect(await refused(await ask({ kind: "damaged", lines: [{ batchId, quantity: -1 }] }))).toBe("witness_needed");
    expect(await refused(await ask({ kind: "damaged", witnessId: pharmacist.actor.membershipId, lines: [{ batchId, quantity: -1 }] }))).toBe("witness_is_actor");
    const damaged = await created(await ask({ kind: "damaged", witnessId: h.admin.actor.membershipId, lines: [{ batchId, quantity: -1 }] }));
    expect((await created(await ask({ kind: "found", lines: [{ batchId, quantity: 1 }] }))).status).toBe("pending");
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    const tablets = await receive(main, ibuprofen, "I1", 100);
    expect((await created(await post("/stock-adjustments", storekeeper, { storeId: main, kind: "damaged", lines: [{ batchId: tablets.items[0].batchId, quantity: -1 }] }))).status).toBe("pending");

    const [row] = await db.select().from(stockAdjustments).where(eq(stockAdjustments.id, damaged.id));
    expect(row.witnessId).toBe(h.admin.actor.membershipId);
    // Approved by another than its witness.
    const byWitness = await post(`/stock-adjustments/${damaged.id}/approve`, h.admin);
    expect([byWitness.status, (await byWitness.json()).code]).toEqual([403, "witnessed_it"]);
    const approved = await (await post(`/stock-adjustments/${damaged.id}/approve`, h.finance)).json();
    expect(approved.witnessName).toBe("Test User");
    // Its disposal form names the witness, who signs it too.
    const [form] = await db.select().from(documents).where(eq(documents.id, approved.disposalFormId));
    expect(form.content.fields).toContainEqual({ label: "Witness", value: "Test User" });
    expect((await read(main)).lines.at(-1)).toMatchObject({ kind: "adjustment", quantityOut: 1, adjustment: { kind: "damaged", reason: null }, witness: "Test User" });
  });

  it("see a count submitted as its drug is added: the count waits for the addition, then asks for one", async () => {
    const ibuprofen = await stockItem("IBU-400", "IBU-400-TAB", "tablet");
    const batchId = (await receive(main, ibuprofen, "I1", 40)).items[0].batchId;
    const take = await created(await post("/stock-takes", pharmacist, { storeId: main }));
    expect((await call("PUT", `/stock-takes/${take.id}/counts`, h.facility.id, pharmacist, { counts: [{ batchId, quantity: 40 }] })).status).toBe(200);

    expect(await refused(await whileAdding("IBU-400-TAB", () => post(`/stock-takes/${take.id}/submit`, pharmacist)))).toBe("witness_needed");

    expect((await post(`/stock-takes/${take.id}/submit`, pharmacist, { witnessId: storekeeper.actor.membershipId })).status).toBe(200);
    expect((await page(main, "IBU-400-TAB")).map(l => [l.kind, l.balance, l.counted])).toEqual([["brought_forward", 40, null], ["count", 40, 40]]);
  });

  it("see a write-off asked for before its drug was made controlled, which is not approved without one", async () => {
    async function damaged(code: string, drugCode: string): Promise<string> {
      const item = await stockItem(code, drugCode, "tablet");
      const batchId = (await receive(main, item, `${code}-1`, 40)).items[0].batchId;
      return (await created(await post("/stock-adjustments", storekeeper, { storeId: main, kind: "damaged", lines: [{ batchId, quantity: -1 }] }))).id;
    }
    const ibuprofen = await damaged("IBU-400", "IBU-400-TAB");
    const paracetamol = await damaged("PARA-500", "PCM-500-TAB");
    await created(await post("/controlled-drugs", pharmacist, { drugCode: "IBU-400-TAB" }));

    expect(await refused(await post(`/stock-adjustments/${ibuprofen}/approve`, h.finance))).toBe("became_controlled");
    // Approved as its drug is added: it waits for the addition, then is refused too.
    expect(await refused(await whileAdding("PCM-500-TAB", () => post(`/stock-adjustments/${paracetamol}/approve`, h.finance)))).toBe("became_controlled");

    // Nothing moved: each page holds what was brought forward.
    for (const drugCode of ["IBU-400-TAB", "PCM-500-TAB"])
      expect((await page(main, drugCode)).map(l => [l.kind, l.balance])).toEqual([["brought_forward", 40]]);
  });
});
