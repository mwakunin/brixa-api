import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, billableItems, charges, orderItems } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { addDays, businessDate } from "@/lib/dates";
import { pgErrorCode } from "@/lib/db-errors";
import { handOver } from "@/lib/dispensing";
import { pharmacyPrescription, pharmacyWorklist } from "@/lib/dispensing-views";
import { loadDrugCatalogue } from "@/lib/drug-catalogue-load";
import { addMembership, backendPid, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital, TODAY } from "@/test/hospital";

/** P4 slice 3a: dispensing. */

const SAMPLE = path.resolve(import.meta.dirname, "../test/fixtures/drug-catalogue-sample.csv");

let h: Hospital;
let doctor: StaffMember;
let pharmacist: StaffMember;
let pharmTech: StaffMember;
let storekeeper: StaffMember;
let pharmacy: string;
/** KES 2.50 a tablet, 3,000 on the shelf. */
let paracetamol: string;

async function staff(roles: Parameters<typeof addMembership>[2]): Promise<StaffMember> {
  const user = await signedInUser();
  const membership = await addMembership(user.id, h.facility.id, roles);
  return { ...user, actor: { userId: user.id, membershipId: membership.id } };
}

async function created(res: Response) {
  expect(res.status).toBe(201);
  return res.json();
}

const post = (url: string, who: StaffMember, body: unknown = {}) => call("POST", url, h.facility.id, who, body);

/** A stock item for a catalogue drug, priced per base unit and on the pharmacy's shelf. */
async function stocked(code: string, drugCode: string, baseUnit: string, unitPriceCents: number | null, units: number): Promise<string> {
  const item = (await created(await post("/billable-items", h.admin, { code, name: code, category: "drug" }))).id;
  if (unitPriceCents !== null) {
    const change = await (await post("/price-changes", h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: item, unitPriceCents }] })).json();
    await post(`/price-changes/${change.id}/approve`, h.finance);
  }
  const stockItem = (await created(await post("/stock-items", h.admin, { billableItemId: item, drugCode, baseUnit, packSize: 1 }))).id;
  await created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: stockItem, batchNumber: `B-${code}`, expiresOn: addDays(businessDate(), 300), units, totalCostCents: units * 100 }] }));
  return stockItem;
}

beforeEach(async () => {
  await resetDb();
  await loadDrugCatalogue(await readFile(SAMPLE, "utf8"));
  h = await hospital();
  doctor = await staff(["doctor"]);
  pharmacist = await staff(["pharmacist"]);
  pharmTech = await staff(["pharm_tech"]);
  storekeeper = await staff(["storekeeper"]);
  pharmacy = (await created(await post("/stores", h.admin, { name: "Pharmacy", kind: "pharmacy" }))).id;
  paracetamol = (await created(await post("/stock-items", h.admin, { billableItemId: h.items.tablet, drugCode: "PCM-500-TAB", baseUnit: "tablet", packSize: 100 }))).id;
  await created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: paracetamol, batchNumber: "P1", expiresOn: addDays(businessDate(), 300), units: 3000, totalCostCents: 300_000 }] }));
});

/** An open visit, an outpatient's unless said, with a prescription; answers the order and its medicines' ids. */
async function prescribed(items: Record<string, unknown>[] = [{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 5 }], kind: "opd" | "emergency" = "opd") {
  const patientId = await h.patient();
  const visit = await created(await post("/encounters", h.nurse, { patientId, kind }));
  const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items }));
  // A medicine goes by its catalogue code.
  const given = order.items as { id: string; code: string }[];
  return { patientId, encounterId: visit.id as string, orderId: order.id as string, medicines: given.map(i => i.id), byDrug: new Map(given.map(i => [i.code, i.id])) };
}

const prepare = (body: Record<string, unknown>, who: StaffMember = pharmacist) => post("/dispenses", who, body);

async function refusal(res: Response, status = 409): Promise<string> {
  expect(res.status).toBe(status);
  return (await res.json()).code;
}

async function shelf(): Promise<number> {
  const items = (await (await call("GET", `/stores/${pharmacy}/stock`, h.facility.id, storekeeper)).json()).items;
  return items.find((i: { stockItemId: string }) => i.stockItemId === paracetamol)?.onHand ?? 0;
}

async function medicineStatus(id: string): Promise<string> {
  return (await db.select({ status: orderItems.status }).from(orderItems).where(eq(orderItems.id, id)))[0].status;
}

describe("dispensing a prescription", () => {
  it("is prepared from the pharmacy's stock with its charge, then handed over, finishing the medicine", async () => {
    const rx = await prescribed();
    const list = await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json();
    expect(list.waiting).toEqual([expect.objectContaining({ orderId: rx.orderId, number: expect.stringMatching(/^RX-/), medicines: [expect.objectContaining({ quantity: 15, given: 0, prepared: false })] })]);

    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));

    expect(dispense).toMatchObject({ status: "prepared", unpaid: true, payLater: null, store: { name: "Pharmacy" } });
    // 15 tablets at KES 2.50 is KES 37.50, charged as KES 38: whole shillings, once.
    expect(dispense.lines).toEqual([expect.objectContaining({ quantity: 15, completes: true, amountCents: 3800, batches: [expect.objectContaining({ batchNumber: "P1", quantity: 15 })] })]);
    expect(await shelf()).toBe(2985);
    expect(await medicineStatus(rx.medicines[0])).toBe("ordered");
    const waiting = await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json();
    expect(waiting.waiting[0].medicines[0].prepared).toBe(true);
    expect(waiting.prepared.map((d: { id: string }) => d.id)).toEqual([dispense.id]);

    const handed = await (await post(`/dispenses/${dispense.id}/hand-over`, pharmTech)).json();
    // Handed over is final, for every role.
    const undo = await db.execute(sql`UPDATE dispenses SET status = 'prepared', handed_over_by = NULL, handed_over_at = NULL WHERE id = ${dispense.id}`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(undo)).toBe("23001");
    expect(handed).toMatchObject({ status: "handed_over", unpaid: true, handedOver: { byName: "Test User" } });
    expect(await medicineStatus(rx.medicines[0])).toBe("done");
    expect((await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json()).waiting).toEqual([]);
    const actions = (await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, rx.encounterId))).map(a => a.action);
    expect(actions).toEqual(expect.arrayContaining(["dispense.prepared", "dispense.handed_over"]));
  });

  it("says an emergency's medicines are paid later while they are owed, never unpaid, and neither once paid", async () => {
    const rx = await prescribed(undefined, "emergency");
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));
    expect(dispense).toMatchObject({ unpaid: false, payLater: "emergency" });

    const bill = await (await post(`/encounters/${rx.encounterId}/bill-now`, h.cashier)).json();
    await created(await post("/payments", h.cashier, { patientId: rx.patientId, method: "bank", reference: "BANK 0001", amountCents: bill.totalCents, invoiceId: bill.id }));
    const { prepared } = await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json();
    expect(prepared).toEqual([expect.objectContaining({ id: dispense.id, unpaid: false, payLater: null })]);
  });

  it("gives a medicine in parts, never more than is owed", async () => {
    const rx = await prescribed();
    const line = (extra: Record<string, unknown> = {}) => ({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol, ...extra }] });

    expect((await (await prepare(line({ quantity: 16 }))).json()).code).toBe("more_than_owed");
    const first = await created(await prepare(line({ quantity: 10 })));
    expect(first.lines[0].completes).toBe(false);
    expect(await refusal(await prepare(line({ quantity: 5 })))).toBe("already_prepared");
    await post(`/dispenses/${first.id}/hand-over`, pharmacist);
    expect(await medicineStatus(rx.medicines[0])).toBe("ordered");

    expect(await refusal(await prepare(line({ quantity: 6 })))).toBe("more_than_owed");
    const rest = await created(await prepare(line()));
    expect(rest.lines[0]).toMatchObject({ quantity: 5, completes: true });
    await post(`/dispenses/${rest.id}/hand-over`, pharmacist);
    expect(await medicineStatus(rx.medicines[0])).toBe("done");
    expect(await refusal(await prepare(line()))).toBe("medicine_finished");
  });

  it("refuses a line whose charge would exceed what one charge holds, before taking anything", async () => {
    const dear = await stocked("PCM-PK", "PCM-120-SUSP", "pack", 1_000_000, 3000);
    const rx = await prescribed([{ drugCode: "PCM-120-SUSP", doseAmount: "5", frequency: "tds", durationDays: 5 }]);

    const res = await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: dear, quantity: 2001 }] });

    expect(await res.json()).toMatchObject({ code: "amount_too_large", line: 1 });
  });

  it("asks the quantity of an item counted in another unit than the prescription, and lets it finish the medicine", async () => {
    const syrup = await stocked("PCM-SYR", "PCM-120-SUSP", "bottle", 15_000, 10);
    const rx = await prescribed([{ drugCode: "PCM-120-SUSP", doseAmount: "5", frequency: "tds", durationDays: 5 }]);
    const line = (extra: Record<string, unknown> = {}) => ({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: syrup, ...extra }] });

    expect(await refusal(await prepare(line()))).toBe("quantity_needed");
    const dispense = await created(await prepare(line({ quantity: 1 })));

    expect(dispense.lines[0]).toMatchObject({ quantity: 1, completes: true, amountCents: 15_000 });
  });

  it("refuses the wrong drug, an unpriced item, a store that is not a pharmacy, and a closed visit", async () => {
    const amoxil = await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 100);
    const unpriced = await stocked("PCM-B", "PCM-500-TAB", "tablet", null, 100);
    const main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
    const rx = await prescribed();
    const line = (stockItemId: string, extra: Record<string, unknown> = {}) => ({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId }], ...extra });

    expect(await refusal(await prepare(line(amoxil)))).toBe("wrong_drug");
    expect(await refusal(await prepare(line(unpriced)))).toBe("not_priced");
    expect(await refusal(await prepare(line(paracetamol, { storeId: main })))).toBe("not_a_pharmacy");
    await post("/stores", h.admin, { name: "IPD pharmacy", kind: "pharmacy" });
    expect(await refusal(await prepare(line(paracetamol)))).toBe("store_needed");
    expect((await prepare(line(paracetamol, { storeId: pharmacy }))).status).toBe(201);

    const other = await prescribed();
    await post(`/encounters/${other.encounterId}/close`, h.nurse, {});
    expect(await refusal(await prepare({ orderId: other.orderId, storeId: pharmacy, lines: [{ orderItemId: other.medicines[0], stockItemId: paracetamol }] }))).toBe("visit_closed");
  });

  it("asks the quantity again once some was given in another unit, never subtracting one from the other", async () => {
    const bottles = await stocked("PCM-SYR", "PCM-120-SUSP", "bottle", 15_000, 10);
    const loose = await stocked("PCM-ML", "PCM-120-SUSP", "mL", 100, 500);
    const rx = await prescribed([{ drugCode: "PCM-120-SUSP", doseAmount: "5", frequency: "tds", durationDays: 5 }]);
    const line = (stockItemId: string, extra: Record<string, unknown> = {}) => ({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId, ...extra }] });

    const first = await created(await prepare(line(bottles, { quantity: 1, complete: false })));
    await post(`/dispenses/${first.id}/hand-over`, pharmacist);
    // The list never counts a bottle as a mL.
    const listed = (await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json()).waiting[0].medicines[0];
    expect(listed).toMatchObject({ quantity: 75, given: 0, givenOtherUnits: true });

    // One bottle is not 1 mL of the 75 mL prescribed.
    expect(await refusal(await prepare(line(loose)))).toBe("quantity_needed");
    const rest = await created(await prepare(line(loose, { quantity: 30 })));
    expect(rest.lines[0]).toMatchObject({ quantity: 30, completes: true });
  });

  it("gives a controlled drug only from a pharmacist with a pharmacy licence", async () => {
    const morphine = await stocked("MOR-10", "MOR-10-INJ", "mL", 10_000, 50);
    const nursePharmTech = await staff(["nurse", "pharm_tech"]);
    const rx = await prescribed([{ drugCode: "MOR-10-INJ", doseAmount: "1", frequency: "stat" }]);
    const body = { orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: morphine }] };

    expect(await refusal(await prepare(body, pharmTech), 403)).toBe("controlled_dispenser");
    expect(await refusal(await prepare(body, nursePharmTech), 403)).toBe("controlled_dispenser");
    const dispense = await created(await prepare(body, pharmacist));
    // Nor is it handed over by anyone else.
    expect(await refusal(await post(`/dispenses/${dispense.id}/hand-over`, pharmTech), 403)).toBe("controlled_dispenser");
    expect((await post(`/dispenses/${dispense.id}/hand-over`, pharmacist, { witnessId: pharmTech.actor.membershipId })).status).toBe(200);
  });

  it("is done by pharmacists and pharmacy technicians alone", async () => {
    const rx = await prescribed();

    expect((await call("GET", "/pharmacy/worklist", h.facility.id, h.nurse)).status).toBe(403);
    expect((await call("GET", "/pharmacy/worklist", h.facility.id, storekeeper)).status).toBe(403);
    expect((await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }, doctor)).status).toBe(403);
    // What is not there answers as nothing.
    expect((await prepare({ orderId: randomUUID(), lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] })).status).toBe(404);
    expect((await post(`/order-items/${randomUUID()}/not-supplied`, pharmacist, { reason: "out_of_stock" })).status).toBe(404);
  });

  it("is never handed over from a batch that expired after it was prepared", async () => {
    const rx = await prescribed();
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));

    // Batch P1 expires in 300 days: handed over a year on, it has.
    const late = await runAsFacility(h.facility.id, tx => handOver(tx, h.facility.id, dispense.id, {}, { ...pharmacist.actor, roles: ["pharmacist"], licenceProfession: "pharmacy" }, new Date(Date.now() + 365 * 86_400_000)))
      .then(() => null, (e: unknown) => e);

    expect(late).toMatchObject({ code: "batch_expired" });
  });

  it("reads the day of a hand-over once it holds the dispense, so a wait past the batch's last day still refuses it", async () => {
    const rx = await prescribed();
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));
    const actor = { ...pharmacist.actor, roles: ["pharmacist" as const], licenceProfession: "pharmacy" as const };

    let handed: Promise<unknown> | undefined;
    try {
      // The visit is held while the hand-over is asked for; when it is let go, batch P1 (300 days) has expired.
      await db.transaction(async (holder) => {
        await holder.execute(sql`SELECT id FROM encounters WHERE id = ${rx.encounterId} FOR UPDATE`);
        handed = runAsFacility(h.facility.id, tx => handOver(tx, h.facility.id, dispense.id, {}, actor)).then(() => null, (e: unknown) => e);
        expect(await waitForBlockedBackend(await backendPid(holder))).toBe(true);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 365 * 86_400_000);
      });
      expect(await handed).toMatchObject({ code: "batch_expired" });
    }
    finally {
      await handed;
      vi.useRealTimers();
    }
  });

  it("audits opening a dispense on its own, as it names the patient", async () => {
    const rx = await prescribed();
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));

    expect((await call("GET", `/dispenses/${dispense.id}`, h.facility.id, pharmTech)).status).toBe(200);
    expect((await call("GET", `/dispenses/${dispense.id.toUpperCase()}`, h.facility.id, pharmTech)).status).toBe(200);

    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "dispense.viewed"));
    expect(entry).toMatchObject({ actorId: pharmTech.id, entityId: rx.encounterId, detail: { dispenseId: dispense.id } });
  });
});

describe("a prepared dispense", () => {
  it("is cancelled with its stock put back and its charge cancelled, while unbilled", async () => {
    const rx = await prescribed();
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));

    const cancelled = await (await post(`/dispenses/${dispense.id}/cancel`, pharmacist, { reason: "Patient left" })).json();

    expect(cancelled).toMatchObject({ status: "cancelled", unpaid: false, cancelled: { reason: "Patient left" } });
    expect(await shelf()).toBe(3000);
    const [charge] = await db.select().from(charges).where(eq(charges.encounterId, rx.encounterId));
    expect(charge.cancellationReason).toBe("Patient left");
    expect(await refusal(await post(`/dispenses/${dispense.id}/hand-over`, pharmacist))).toBe("not_prepared");
    // The medicine is back on the list, to prepare again.
    expect((await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] })).status).toBe(201);
  });

  it("cannot be cancelled once its charge is on a bill, and holds its prescription from being cancelled", async () => {
    const rx = await prescribed();
    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }));

    expect(await refusal(await post(`/prescriptions/${rx.orderId}/cancel`, doctor, { reason: "Changed my mind" }))).toBe("being_dispensed");
    const bill = await post(`/encounters/${rx.encounterId}/bill-now`, h.cashier);
    expect(bill.status).toBe(201);

    const billed = await post(`/dispenses/${dispense.id}/cancel`, pharmacist, { reason: "Patient left" });
    // It names the way out: the bill voided first, not a return, which a prepared dispense cannot take.
    expect([billed.status, (await billed.json()).message]).toEqual([409, expect.stringContaining("voids the bill first")]);
  });
});

describe("a medicine not supplied", () => {
  it("is ended with a reason and no charge, and never while it is prepared", async () => {
    const rx = await prescribed([
      { drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 5 },
      { drugCode: "AMX-500-CAP", doseAmount: "1", frequency: "tds", durationDays: 5 },
    ]);
    const notSupplied = (id: string, body: Record<string, unknown>) => post(`/order-items/${id}/not-supplied`, pharmTech, body);
    const [pcm, amx] = ["PCM-500-TAB", "AMX-500-CAP"].map(code => rx.byDrug.get(code)!);

    expect((await notSupplied(amx, { reason: "other" })).status).toBe(422);
    expect((await notSupplied(amx, { reason: "out_of_stock" })).status).toBe(204);
    expect(await medicineStatus(amx)).toBe("done");
    expect(await refusal(await notSupplied(amx, { reason: "out_of_stock" }))).toBe("medicine_finished");

    await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: pcm, stockItemId: paracetamol }] }));
    expect(await refusal(await notSupplied(pcm, { reason: "patient_declined" }))).toBe("already_prepared");
    const charged = await db.select().from(charges).where(and(eq(charges.encounterId, rx.encounterId)));
    expect(charged).toHaveLength(1);
  });
});

describe("the stock flag on the pharmacy's list", () => {
  const course = (drugCode: string) => ({ drugCode, doseAmount: "1", frequency: "tds", durationDays: 5 });

  async function listed(query = "") {
    const res = await call("GET", `/pharmacy/worklist${query}`, h.facility.id, pharmacist);
    expect(res.status).toBe(200);
    const list = await res.json();
    const medicines = list.waiting.flatMap((w: { medicines: { drugCode: string; stockFlag: string | null }[] }) => w.medicines);
    return { stockIn: list.stockIn, flags: Object.fromEntries(medicines.map((m: { drugCode: string; stockFlag: string | null }) => [m.drugCode, m.stockFlag])) };
  }

  it("flags a medicine the pharmacy is out of, or holds less of than is still owed", async () => {
    await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 10);
    // 15 of each: 3,000 paracetamol on the shelf, 10 amoxicillin, no ibuprofen.
    await prescribed([course("PCM-500-TAB"), course("AMX-500-CAP"), course("IBU-400-TAB")]);

    expect(await listed()).toEqual({
      stockIn: { id: pharmacy, name: "Pharmacy" },
      flags: { "PCM-500-TAB": null, "AMX-500-CAP": "low", "IBU-400-TAB": "out" },
    });
  });

  it("measures what is still owed, and flags nothing once a medicine is prepared", async () => {
    const amoxil = await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 20);
    const rx = await prescribed([course("AMX-500-CAP")]);
    const first = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: amoxil, quantity: 12 }] }));

    // Its stock is taken: 8 are left, but nothing is to be told until it is handed over or cancelled.
    expect((await listed()).flags).toEqual({ "AMX-500-CAP": null });
    await post(`/dispenses/${first.id}/hand-over`, pharmacist);

    // 8 on the shelf, 3 still owed of the 15.
    expect((await listed()).flags).toEqual({ "AMX-500-CAP": null });
  });

  it("never counts one unit as another, so stock held in bottles is not low on mL", async () => {
    await stocked("PCM-SYR", "PCM-120-SUSP", "bottle", 15_000, 2);
    // 75 mL prescribed: two bottles may well fill it.
    await prescribed([{ drugCode: "PCM-120-SUSP", doseAmount: "5", frequency: "tds", durationDays: 5 }]);

    expect((await listed()).flags).toEqual({ "PCM-120-SUSP": null });
  });

  it("counts only stock in date", async () => {
    await prescribed([course("PCM-500-TAB")]);
    const actor = { ...pharmacist.actor, roles: ["pharmacist" as const], licenceProfession: "pharmacy" };

    // Batch P1 expires in 300 days: a year on, it has.
    const later = await runAsFacility(h.facility.id, tx => pharmacyWorklist(tx, h.facility.id, actor, { today: addDays(businessDate(), 365) }));

    expect(later.waiting[0].medicines[0].stockFlag).toBe("out");
  });

  it("is measured in the pharmacy named, or the facility's only one, and refuses a store that is not a pharmacy", async () => {
    await prescribed([course("PCM-500-TAB")]);
    const main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
    const ipd = (await created(await post("/stores", h.admin, { name: "IPD pharmacy", kind: "pharmacy" }))).id;

    // Two pharmacies, and neither named: nothing is flagged.
    expect(await listed()).toEqual({ stockIn: null, flags: { "PCM-500-TAB": null } });
    expect(await listed(`?storeId=${pharmacy}`)).toEqual({ stockIn: { id: pharmacy, name: "Pharmacy" }, flags: { "PCM-500-TAB": null } });
    expect(await listed(`?storeId=${ipd}`)).toEqual({ stockIn: { id: ipd, name: "IPD pharmacy" }, flags: { "PCM-500-TAB": "out" } });
    expect(await refusal(await call("GET", `/pharmacy/worklist?storeId=${main}`, h.facility.id, pharmacist))).toBe("not_a_pharmacy");
  });
});

describe("a quote before preparing", () => {
  const course = (drugCode: string) => ({ drugCode, doseAmount: "1", frequency: "tds", durationDays: 5 });
  const quote = (body: Record<string, unknown>, who: StaffMember = pharmacist) => post("/dispenses/quote", who, body);

  it("prices each line and the total as preparing would charge them, taking and recording nothing", async () => {
    const amoxil = await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 100);
    const rx = await prescribed([course("PCM-500-TAB"), course("AMX-500-CAP")]);
    const [pcm, amx] = ["PCM-500-TAB", "AMX-500-CAP"].map(code => rx.byDrug.get(code)!);
    const body = { orderId: rx.orderId, lines: [{ orderItemId: pcm, stockItemId: paracetamol }, { orderItemId: amx, stockItemId: amoxil, quantity: 10 }] };
    const audited = (await db.select({ id: auditLog.id }).from(auditLog)).length;

    const res = await quote(body, pharmTech);

    expect(res.status).toBe(200);
    // 15 tablets at KES 2.50 is KES 37.50, charged as KES 38; 10 of the 15 capsules at KES 5 is KES 50.
    expect(await res.json()).toEqual({
      lines: [
        { orderItemId: pcm, stockItemId: paracetamol, code: "PCM-500", name: "PCM-500", baseUnit: "tablet", quantity: 15, completes: true, unitPriceCents: 250, amountCents: 3800 },
        { orderItemId: amx, stockItemId: amoxil, code: "AMX-500", name: "AMX-500", baseUnit: "capsule", quantity: 10, completes: false, unitPriceCents: 500, amountCents: 5000 },
      ],
      totalCents: 8800,
    });
    expect(await shelf()).toBe(3000);
    expect(await db.select().from(charges).where(eq(charges.encounterId, rx.encounterId))).toEqual([]);
    expect((await db.select({ id: auditLog.id }).from(auditLog)).length).toBe(audited);

    // Preparing it charges what was quoted.
    const dispense = await created(await prepare(body));
    expect(Object.fromEntries(dispense.lines.map((l: { orderItemId: string; amountCents: number }) => [l.orderItemId, l.amountCents]))).toEqual({ [pcm]: 3800, [amx]: 5000 });
  });

  it("refuses as preparing refuses, naming the line", async () => {
    const unpriced = await stocked("PCM-B", "PCM-500-TAB", "tablet", null, 100);
    const few = await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 10);
    const morphine = await stocked("MOR-10", "MOR-10-INJ", "mL", 10_000, 50);
    const rx = await prescribed([course("PCM-500-TAB"), course("AMX-500-CAP"), { drugCode: "MOR-10-INJ", doseAmount: "1", frequency: "stat" }]);
    const [pcm, amx, mor] = ["PCM-500-TAB", "AMX-500-CAP", "MOR-10-INJ"].map(code => rx.byDrug.get(code)!);
    const lines = (...l: [string, string][]) => ({ orderId: rx.orderId, lines: l.map(([orderItemId, stockItemId]) => ({ orderItemId, stockItemId })) });

    expect(await (await quote(lines([pcm, unpriced]))).json()).toMatchObject({ code: "not_priced", line: 1 });
    expect(await (await quote(lines([pcm, paracetamol], [amx, few]))).json()).toMatchObject({ code: "not_enough_stock", line: 2 });
    expect(await refusal(await quote(lines([mor, morphine]), pharmTech), 403)).toBe("controlled_dispenser");
    expect((await quote(lines([mor, morphine]))).status).toBe(200);
    await created(await prepare(lines([pcm, paracetamol])));
    expect(await refusal(await quote(lines([pcm, paracetamol])))).toBe("already_prepared");
    expect((await quote(lines([amx, few]), doctor)).status).toBe(403);
    expect((await quote({ orderId: randomUUID(), lines: [{ orderItemId: amx, stockItemId: few }] })).status).toBe(404);
  });
});

/** Gap 37 of brixa-web: opening a prescription to fill it, in one read. */
describe("a prescription opened at the pharmacy", () => {
  const open = (orderId: string, who: StaffMember = pharmacist, query = "") => call("GET", `/pharmacy/prescriptions/${orderId}${query}`, h.facility.id, who);
  const opened = async (orderId: string, who: StaffMember = pharmacist) => {
    const res = await open(orderId, who);
    expect(res.status).toBe(200);
    return res.json();
  };
  const receive = async (stockItemId: string, batchNumber: string, days: number, units: number) =>
    created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId, batchNumber, expiresOn: addDays(businessDate(), days), units, totalCostCents: units * 100 }] }));
  const viewed = async (encounterId: string) =>
    (await db.select({ summary: auditLog.summary, actorId: auditLog.actorId }).from(auditLog).where(and(eq(auditLog.entityId, encounterId), eq(auditLog.action, "encounter.viewed"))));

  it("says how each medicine is taken and what is still to give, the patient's allergies and weight, and is audited once", async () => {
    const rx = await prescribed([
      { drugCode: "PCM-500-TAB", doseAmount: "1.5", frequency: "tds", durationDays: 4, instructions: "After food" },
      { drugCode: "AMX-500-CAP", doseAmount: "1", frequency: "stat" },
    ]);
    await created(await post(`/patients/${rx.patientId}/allergies`, doctor, { category: "food", allergen: "Peanuts", reaction: "Rash", severity: "mild" }));
    for (const reading of [{ code: "weight", value: 60.5 }, { code: "weight", value: 62 }, { code: "pulse", value: 80 }])
      await created(await post(`/encounters/${rx.encounterId}/observations`, h.nurse, { readings: [reading] }));
    const before = (await viewed(rx.encounterId)).length;

    const shown = await opened(rx.orderId, pharmTech);

    expect(shown).toMatchObject({
      orderId: rx.orderId,
      number: expect.stringMatching(/^RX-/),
      encounterId: rx.encounterId,
      patient: { id: rx.patientId, ageYears: expect.any(Number) },
      prescribedByName: "Test User",
      store: { id: pharmacy, name: "Pharmacy" },
      weight: { value: 62, unit: "kg", observedAt: expect.any(String) },
    });
    expect(shown.allergies).toEqual([{ category: "food", allergen: "Peanuts", reaction: "Rash", severity: "mild" }]);
    const [amx, pcm] = ["AMX-500-CAP", "PCM-500-TAB"].map(code => shown.medicines.find((m: { drugCode: string }) => m.drugCode === code));
    expect(pcm).toMatchObject({ orderItemId: rx.byDrug.get("PCM-500-TAB"), doseAmount: 1.5, doseUnit: "tablet", route: "oral", frequency: "tds", durationDays: 4, instructions: "After food", allergyOverrideReason: null, quantity: 18, given: 0, prepared: false, needsPharmacist: false });
    expect(amx).toMatchObject({ doseAmount: 1, frequency: "stat", durationDays: null, instructions: null, quantity: 1 });
    expect((await viewed(rx.encounterId)).slice(before)).toEqual([{ summary: `Opened prescription ${shown.number} at the pharmacy`, actorId: pharmTech.id }]);
  });

  it("says nobody has asked about allergies, or that there are none, as the record has it, and no weight when none stands", async () => {
    const rx = await prescribed();
    expect(await opened(rx.orderId)).toMatchObject({ allergies: [], weight: null });

    await created(await post(`/patients/${rx.patientId}/allergies`, doctor, { noKnownAllergies: true }));
    const { observations } = await created(await post(`/encounters/${rx.encounterId}/observations`, h.nurse, { readings: [{ code: "weight", value: 62 }] }));
    expect((await post(`/observations/${observations[0].id}/entered-in-error`, h.nurse, { reason: "Another patient's" })).status).toBe(200);

    expect(await opened(rx.orderId)).toMatchObject({ allergies: [{ category: "none_known" }], weight: null });
  });

  it("offers every product of the medicine here, none of another, with what is in date on this shelf, its batches and its price", async () => {
    const dear = await stocked("PCM-DEAR", "PCM-500-TAB", "tablet", 400, 60);
    await receive(dear, "SOON", 100, 40);
    const unpriced = await stocked("PCM-NEW", "PCM-500-TAB", "tablet", null, 5);
    const none = (await created(await post("/billable-items", h.admin, { code: "PCM-NONE", name: "Paracetamol, none left", category: "drug" }))).id;
    const empty = (await created(await post("/stock-items", h.admin, { billableItemId: none, drugCode: "PCM-500-TAB", baseUnit: "tablet", packSize: 1 }))).id;
    await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 100);
    // Stock elsewhere is not on this shelf.
    const main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
    await created(await post("/goods-received", storekeeper, { storeId: main, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: empty, batchNumber: "ELSEWHERE", expiresOn: addDays(businessDate(), 300), units: 900, totalCostCents: 1000 }] }));
    const rx = await prescribed([{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 5 }, { drugCode: "AMX-500-CAP", doseAmount: "1", frequency: "tds", durationDays: 5 }]);

    const { medicines } = await opened(rx.orderId);
    const of = (code: string) => medicines.find((m: { drugCode: string }) => m.drugCode === code);
    expect(of("AMX-500-CAP").products.map((p: { code: string }) => p.code)).toEqual(["AMX-500"]);
    const medicine = of("PCM-500-TAB");

    const product = (id: string) => medicine.products.find((p: { stockItemId: string }) => p.stockItemId === id);
    expect(medicine.products.map((p: { code: string }) => p.code)).toEqual(["PCM-500", "PCM-DEAR", "PCM-NEW", "PCM-NONE"]);
    expect(product(dear)).toEqual({
      stockItemId: dear,
      code: "PCM-DEAR",
      name: "PCM-DEAR",
      baseUnit: "tablet",
      unitPriceCents: 400,
      onHand: 100,
      batches: [
        { batchId: expect.any(String), batchNumber: "SOON", expiresOn: addDays(businessDate(), 100), onHand: 40 },
        { batchId: expect.any(String), batchNumber: "B-PCM-DEAR", expiresOn: addDays(businessDate(), 300), onHand: 60 },
      ],
    });
    expect(product(unpriced)).toMatchObject({ unitPriceCents: null, onHand: 5 });
    expect(product(empty)).toMatchObject({ onHand: 0, batches: [] });
    // No cost, which is not the pharmacy's to see here.
    expect(JSON.stringify(medicine)).not.toMatch(/value|cost/i);
  });

  it("gives each product the price in force that day: not one that begins the next", async () => {
    const tomorrow = addDays(businessDate(), 1);
    const rising = await stocked("PCM-RISING", "PCM-500-TAB", "tablet", 300, 10);
    const coming = await stocked("PCM-COMING", "PCM-500-TAB", "tablet", null, 10);
    const items = (await db.select({ id: billableItems.id, code: billableItems.code }).from(billableItems));
    const itemOf = (code: string) => items.find(i => i.code === code)!.id;
    const change = await created(await post("/price-changes", h.admin, { effectiveFrom: tomorrow, reason: "Tariff", lines: [{ billableItemId: itemOf("PCM-RISING"), unitPriceCents: 900 }, { billableItemId: itemOf("PCM-COMING"), unitPriceCents: 700 }] }));
    expect((await post(`/price-changes/${change.id}/approve`, h.finance)).status).toBe(200);
    const rx = await prescribed();

    const priceOf = (products: { stockItemId: string; unitPriceCents: number | null }[], id: string) => products.find(p => p.stockItemId === id)?.unitPriceCents;
    const { products } = (await opened(rx.orderId)).medicines[0];
    expect([priceOf(products, rising), priceOf(products, coming)]).toEqual([300, null]);
    const then = await runAsFacility(h.facility.id, tx => pharmacyPrescription(tx, h.facility.id, rx.orderId, { ...pharmacist.actor, roles: ["pharmacist"], licenceProfession: "pharmacy" }, { today: tomorrow }));
    expect([priceOf(then.medicines[0].products, rising), priceOf(then.medicines[0].products, coming)]).toEqual([900, 700]);
  });

  it("asks for its products' prices once, however many there are", async () => {
    await stocked("PCM-TWO", "PCM-500-TAB", "tablet", 300, 10);
    await stocked("PCM-THREE", "PCM-500-TAB", "tablet", 350, 10);
    const rx = await prescribed();
    const pricesAsked = await runAsFacility(h.facility.id, async (tx) => {
      const asked = vi.spyOn(tx, "select");
      const { medicines } = await pharmacyPrescription(tx, h.facility.id, rx.orderId, { ...pharmacist.actor, roles: ["pharmacist"], licenceProfession: "pharmacy" });
      expect(medicines[0].products.map(p => p.unitPriceCents)).toEqual([250, 350, 300]);
      return asked.mock.calls.filter(([fields]) => fields && "unitPriceCents" in fields).length;
    });
    expect(pricesAsked).toBe(1);
  });

  it("leaves out a batch that has expired and one with nothing left, and a product retired", async () => {
    const other = await stocked("PCM-B", "PCM-500-TAB", "tablet", 300, 30);
    const rx = await prescribed();
    // All of it given to another patient, then retired.
    const taken = await prescribed([{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 10 }]);
    const dispense = await created(await prepare({ orderId: taken.orderId, lines: [{ orderItemId: taken.medicines[0], stockItemId: other }] }));
    expect((await post(`/dispenses/${dispense.id}/hand-over`, pharmacist)).status).toBe(200);
    const left = (await opened(rx.orderId)).medicines[0].products.find((p: { stockItemId: string }) => p.stockItemId === other);
    expect(left).toMatchObject({ onHand: 0, batches: [] });
    expect((await call("PATCH", `/stock-items/${other}`, h.facility.id, h.admin, { isActive: false })).status).toBe(200);

    const later = await runAsFacility(h.facility.id, tx => pharmacyPrescription(tx, h.facility.id, rx.orderId, { ...pharmacist.actor, roles: ["pharmacist"], licenceProfession: "pharmacy" }, { today: addDays(businessDate(), 301) }));

    expect((await opened(rx.orderId)).medicines[0].products.map((p: { stockItemId: string }) => p.stockItemId)).toEqual([paracetamol]);
    expect(later.medicines[0].products).toMatchObject([{ stockItemId: paracetamol, onHand: 0, batches: [] }]);
  });

  it("says what was given and what is prepared, and drops a medicine that is finished", async () => {
    const amoxil = await stocked("AMX-500", "AMX-500-CAP", "capsule", 500, 100);
    const rx = await prescribed([{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 5 }, { drugCode: "AMX-500-CAP", doseAmount: "1", frequency: "tds", durationDays: 5 }]);
    const [pcm, amx] = ["PCM-500-TAB", "AMX-500-CAP"].map(code => rx.byDrug.get(code)!);
    const part = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: pcm, stockItemId: paracetamol, quantity: 10 }] }));
    const of = async (id: string) => (await opened(rx.orderId)).medicines.find((m: { orderItemId: string }) => m.orderItemId === id);
    expect(await of(pcm)).toMatchObject({ given: 0, prepared: true });

    await post(`/dispenses/${part.id}/hand-over`, pharmacist);
    expect(await of(pcm)).toMatchObject({ given: 10, quantity: 15, prepared: false });

    const whole = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: amx, stockItemId: amoxil }] }));
    await post(`/dispenses/${whole.id}/hand-over`, pharmacist);
    expect(await of(amx)).toBeUndefined();

    expect((await post(`/order-items/${pcm}/not-supplied`, pharmacist, { reason: "buying_elsewhere" })).status).toBe(204);
    expect((await open(rx.orderId)).status).toBe(404);
  });

  it("opens a private prescription to whoever fills it, as their own work, with no grant, while there is something to give", async () => {
    expect((await call("PUT", "/sensitive-drugs", h.facility.id, h.admin, { drugCode: "PCM-500-TAB", category: "hiv" })).status).toBe(200);
    const rx = await prescribed([{ drugCode: "PCM-500-TAB", doseAmount: "2", frequency: "bd", durationDays: 3, instructions: "At the same hours" }]);
    // Withheld from them on the record, as from anyone without the category.
    const onRecord = await (await call("GET", `/encounters/${rx.encounterId}/orders`, h.facility.id, pharmTech)).json();
    expect([onRecord.orders, onRecord.restricted.length]).toEqual([[], 1]);

    expect((await opened(rx.orderId, pharmTech)).medicines).toMatchObject([{ doseAmount: 2, frequency: "bd", instructions: "At the same hours" }]);

    const dispense = await created(await prepare({ orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] }, pharmTech));
    expect((await post(`/dispenses/${dispense.id}/hand-over`, pharmTech)).status).toBe(200);
    expect((await open(rx.orderId, pharmTech)).status).toBe(404);
  });

  it("says a controlled medicine needs a pharmacist to whoever may not give it", async () => {
    await stocked("MOR-10", "MOR-10-INJ", "mL", 10_000, 50);
    const nurseLicensed = await signedInUser();
    const membership = await addMembership(nurseLicensed.id, h.facility.id, ["pharmacist", "nurse"], { licence: { profession: "nurse", number: "NCK1", expiresOn: addDays(businessDate(), 30) } });
    const borrowed = { ...nurseLicensed, actor: { userId: nurseLicensed.id, membershipId: membership.id } };
    const rx = await prescribed([{ drugCode: "MOR-10-INJ", doseAmount: "1", frequency: "stat" }]);
    const told = async (who: StaffMember) => (await opened(rx.orderId, who)).medicines[0].needsPharmacist;

    expect([await told(pharmacist), await told(pharmTech), await told(borrowed)]).toEqual([false, true, true]);
  });

  it("is of an open visit's prescription, here, for those who dispense", async () => {
    const rx = await prescribed();
    const dressing = (await created(await post("/billable-items", h.admin, { code: "DRESS", name: "Dressing", category: "procedure" }))).id;
    const change = await (await post("/price-changes", h.admin, { effectiveFrom: TODAY, reason: "Tariff", lines: [{ billableItemId: dressing, unitPriceCents: 10_000 }] })).json();
    await post(`/price-changes/${change.id}/approve`, h.finance);
    const procedure = await created(await post(`/encounters/${rx.encounterId}/orders`, doctor, { items: [{ billableItemId: dressing }] }));
    const elsewhere = await hospital();
    const stranger = await signedInUser();
    await addMembership(stranger.id, elsewhere.facility.id, ["pharmacist"]);
    expect((await call("POST", "/stores", elsewhere.facility.id, elsewhere.admin, { name: "Their pharmacy", kind: "pharmacy" })).status).toBe(201);

    expect((await open(rx.orderId, doctor)).status).toBe(403);
    expect((await open(rx.orderId, storekeeper)).status).toBe(403);
    expect((await open(randomUUID())).status).toBe(404);
    expect((await open("not-an-id")).status).toBe(422);
    expect((await call("GET", `/pharmacy/prescriptions/${rx.orderId}`, elsewhere.facility.id, stranger)).status).toBe(404);
    // An order that is not a prescription, and one whose visit is closed.
    expect((await open(procedure.id)).status).toBe(404);
    expect((await post(`/encounters/${rx.encounterId}/close`, h.nurse)).status).toBe(200);
    expect((await open(rx.orderId)).status).toBe(404);
  });

  it("is measured on the pharmacy named, or the facility's only one, and asks for it when there are several", async () => {
    const rx = await prescribed();
    const second = (await created(await post("/stores", h.admin, { name: "Night pharmacy", kind: "pharmacy" }))).id;

    expect(await refusal(await open(rx.orderId))).toBe("store_needed");
    const there = await (await open(rx.orderId, pharmacist, `?storeId=${second}`)).json();
    expect([there.store.name, there.medicines[0].products[0].onHand]).toEqual(["Night pharmacy", 0]);
    const main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
    expect(await refusal(await open(rx.orderId, pharmacist, `?storeId=${main}`))).toBe("not_a_pharmacy");
  });

  it("says so when the facility has no open pharmacy, rather than asking to name one", async () => {
    const rx = await prescribed();
    // Retired by hand: the API keeps a pharmacy that holds stock open.
    await db.execute(sql`UPDATE stores SET is_active = false WHERE id = ${pharmacy}`);
    const line = { orderId: rx.orderId, lines: [{ orderItemId: rx.medicines[0], stockItemId: paracetamol }] };

    expect(await refusal(await open(rx.orderId))).toBe("no_pharmacy");
    expect(await refusal(await prepare(line))).toBe("no_pharmacy");
    expect(await refusal(await post("/dispenses/quote", pharmacist, line))).toBe("no_pharmacy");
    const res = await prepare(line);
    expect((await res.json()).message).toBe("This facility has no open pharmacy");
    expect(await refusal(await open(rx.orderId, pharmacist, `?storeId=${pharmacy}`))).toBe("not_a_pharmacy");
    // The list still opens, measuring no shelf.
    const list = await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json();
    expect([list.stockIn, list.waiting.length]).toEqual([null, 1]);
  });

  it("lists its medicines in the order they were written, as the list does", async () => {
    // Neither by code nor by name, and five, so an order by random id matches it once in 120 runs.
    const written = ["IBU-400-TAB", "PCM-500-TAB", "AMX-500-CAP", "AL-20/120-TAB", "CRO-1G-INJ"];
    const rx = await prescribed(written.map(drugCode => ({ drugCode, doseAmount: "1", frequency: "bd", durationDays: 3 })));

    // The prescription's own answer, as every read of the visit's orders gives it.
    expect([...rx.byDrug.keys()]).toEqual(written);
    const list = await (await call("GET", "/pharmacy/worklist", h.facility.id, pharmacist)).json();
    expect(list.waiting[0].medicines.map((m: { drugCode: string }) => m.drugCode)).toEqual(written);
    expect((await opened(rx.orderId)).medicines.map((m: { drugCode: string }) => m.drugCode)).toEqual(written);
  });
});
