import { and, eq, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, charges, documents, user } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { addDays, businessDate } from "@/lib/dates";
import { pgConstraintName, pgErrorCode } from "@/lib/db-errors";
import { recordReturn } from "@/lib/dispense-returns";
import { loadDrugCatalogue } from "@/lib/drug-catalogue-load";
import { receiveGoods } from "@/lib/goods-received";
import { addMembership, resetDb, signedInUser } from "@/test/helpers";
import { call, hospital } from "@/test/hospital";

/** P4 slice 3b: patients' returns, and stock adjustments. */

const SAMPLE = path.resolve(import.meta.dirname, "../test/fixtures/drug-catalogue-sample.csv");

let h: Hospital;
let doctor: StaffMember;
let pharmacist: StaffMember;
let pharmTech: StaffMember;
let storekeeper: StaffMember;
let pharmacy: string;
/** KES 2.50 a tablet; 3,000 on the shelf in batch P1, expiring in 300 days. */
let paracetamol: string;
let p1: string;

const inDays = (days: number) => addDays(businessDate(), days);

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

async function refusal(res: Response, status = 409): Promise<string> {
  expect(res.status).toBe(status);
  return (await res.json()).code;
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
  const note = await created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: paracetamol, batchNumber: "P1", expiresOn: inDays(300), units: 3000, totalCostCents: 300_000 }] }));
  p1 = note.items[0].batchId;
});

async function shelf(): Promise<number> {
  const items = (await (await call("GET", `/stores/${pharmacy}/stock`, h.facility.id, storekeeper)).json()).items;
  return items.find((i: { stockItemId: string }) => i.stockItemId === paracetamol)?.onHand ?? 0;
}

/** 15 tablets handed over on an open outpatient visit: charged KES 38. */
async function handedOver(): Promise<{ encounterId: string; lineId: string; patientId: string; dispenseId: string }> {
  const patientId = await h.patient();
  const visit = await created(await post("/encounters", h.nurse, { patientId, kind: "opd" }));
  const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode: "PCM-500-TAB", doseAmount: "1", frequency: "tds", durationDays: 5 }] }));
  const dispense = await created(await post("/dispenses", pharmacist, { orderId: order.id, lines: [{ orderItemId: order.items[0].id, stockItemId: paracetamol }] }));
  await post(`/dispenses/${dispense.id}/hand-over`, pharmacist);
  return { encounterId: visit.id, lineId: dispense.lines[0].id, patientId, dispenseId: dispense.id };
}

async function standing(encounterId: string) {
  return db.select({ quantity: charges.quantity, amountCents: charges.amountCents }).from(charges).where(and(eq(charges.encounterId, encounterId), isNull(charges.cancelledAt)));
}

const giveBack = (lineId: string, body: Record<string, unknown>, who: StaffMember = pharmacist) => post(`/dispense-lines/${lineId}/returns`, who, body);

describe("a patient's return", () => {
  it("fit to sell again, goes back on the shelf and replaces the unbilled charge with one for what was kept", async () => {
    const { encounterId, lineId, dispenseId } = await handedOver();
    expect(await shelf()).toBe(2985);

    const back = await created(await giveBack(lineId, { quantity: 5, reason: "Fever gone", fitForResale: true }));

    expect(back).toMatchObject({ status: "done", quantity: 5, invoiceAdjustmentId: null });
    expect(await shelf()).toBe(2990);
    // Ten kept, at the price first charged: KES 25.
    expect(await standing(encounterId)).toEqual([{ quantity: "10.000", amountCents: 2500 }]);
    // The dispense shows its one line at the charge standing now, not once per charge it has had.
    const dispense = await (await call("GET", `/dispenses/${dispenseId}`, h.facility.id, pharmacist)).json();
    expect(dispense.lines.map((l: { amountCents: number }) => l.amountCents)).toEqual([2500]);

    expect(await refusal(await giveBack(lineId, { quantity: 11, reason: "All of it", fitForResale: true }))).toBe("more_than_given");
    await created(await giveBack(lineId, { quantity: 10, reason: "All of it", fitForResale: true }));
    expect(await standing(encounterId)).toEqual([]);
    expect(await shelf()).toBe(3000);
    // Given back whole, the line has no charge left to show.
    const after = await (await call("GET", `/dispenses/${dispenseId}`, h.facility.id, pharmacist)).json();
    expect(after.lines.map((l: { amountCents: number }) => l.amountCents)).toEqual([0]);
  });

  it("once billed, asks for a credit note instead, which a second person approves", async () => {
    const { encounterId, lineId } = await handedOver();
    expect((await post(`/encounters/${encounterId}/bill-now`, h.cashier)).status).toBe(201);

    const back = await created(await giveBack(lineId, { quantity: 5, reason: "Fever gone", fitForResale: true }));

    expect(back.invoiceAdjustmentId).toEqual(expect.any(String));
    // KES 38 charged; KES 25 for the ten kept: KES 13 to credit.
    const pending = (await (await call("GET", "/adjustments?status=pending", h.facility.id, h.finance)).json()).adjustments;
    expect(pending).toEqual([expect.objectContaining({ id: back.invoiceAdjustmentId, kind: "credit_note", amountCents: 1300 })]);
    expect(await standing(encounterId)).toEqual([{ quantity: "15.000", amountCents: 3800 }]);
  });

  it("once paid, asks for a credit note as well, which approved gives the money back as credit to refund; refused once the bill has had too much taken off for it", async () => {
    const { encounterId, lineId, patientId } = await handedOver();
    const bill = await created(await post(`/encounters/${encounterId}/bill-now`, h.cashier));
    const paid = await created(await post("/payments", h.cashier, { patientId, method: "bank", amountCents: 3800, reference: "FT5678", invoiceId: bill.id }));

    const back = await created(await giveBack(lineId, { quantity: 5, reason: "Fever gone", fitForResale: true }));
    expect((await post(`/adjustments/${back.invoiceAdjustmentId}/approve`, h.finance)).status).toBe(200);
    const payment = await (await call("GET", `/payments/${paid.id}`, h.facility.id, h.finance)).json();
    expect(payment.unallocatedCents).toBe(1300);

    // KES 25 left on the bill; a credit note of KES 20 leaves KES 5, too little for five more tablets.
    const credit = await created(await post(`/invoices/${bill.id}/adjustments`, h.cashier, { kind: "credit_note", amountCents: 2000, reason: "Goodwill" }));
    expect((await post(`/adjustments/${credit.id}/approve`, h.finance)).status).toBe(200);
    expect(await refusal(await giveBack(lineId, { quantity: 5, reason: "All of it", fitForResale: true }))).toBe("bill_credited");
  });

  it("unfit to sell again, waits for a second person and puts nothing back", async () => {
    const { encounterId, lineId } = await handedOver();
    const back = await created(await giveBack(lineId, { quantity: 5, reason: "Strip opened and wet", fitForResale: false }));

    expect(back.status).toBe("pending");
    expect(await shelf()).toBe(2985);
    expect(await standing(encounterId)).toEqual([{ quantity: "15.000", amountCents: 3800 }]);
    // Counted against what may still come back.
    expect(await refusal(await giveBack(lineId, { quantity: 11, reason: "More", fitForResale: true }))).toBe("more_than_given");
    expect((await (await call("GET", "/dispense-returns?status=pending", h.facility.id, h.finance)).json()).returns).toHaveLength(1);
    const [listed] = await db.select().from(auditLog).where(eq(auditLog.action, "dispense_return.listed"));
    expect(listed).toMatchObject({ actorId: h.finance.id, detail: { status: "pending", encounters: [encounterId] } });

    // Decided by the in-charge or the finance manager (board 14), never by the pharmacy.
    expect((await post(`/dispense-returns/${back.id}/approve`, pharmacist)).status).toBe(403);
    const approved = await (await post(`/dispense-returns/${back.id}/approve`, h.finance)).json();
    expect(approved.status).toBe("done");
    expect(await shelf()).toBe(2985);
    const undo = await db.execute(sql`UPDATE dispense_returns SET status = 'rejected' WHERE id = ${back.id}`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(undo)).toBe("23001");
    expect(await standing(encounterId)).toEqual([{ quantity: "10.000", amountCents: 2500 }]);
    expect(await refusal(await post(`/dispense-returns/${back.id}/reject`, h.finance))).toBe("not_pending");
  });

  it("is rejected without credit, and has nowhere to go once its batch has expired", async () => {
    const { encounterId, lineId } = await handedOver();
    const back = await created(await giveBack(lineId, { quantity: 5, reason: "Strip opened", fitForResale: false }));
    expect((await (await post(`/dispense-returns/${back.id}/reject`, h.finance)).json()).status).toBe("rejected");
    expect(await standing(encounterId)).toEqual([{ quantity: "15.000", amountCents: 3800 }]);

    // A year on, batch P1 has expired: nothing goes back on the shelf.
    const late = await runAsFacility(h.facility.id, tx => recordReturn(tx, h.facility.id, lineId, { quantity: 1, reason: "Late", fitForResale: true }, { ...pharmacist.actor, roles: ["pharmacist"], licenceProfession: "pharmacy" }, inDays(400)))
      .then(() => null, (e: unknown) => e);
    expect(late).toMatchObject({ code: "nowhere_to_return" });
  });

  it("is taken back by the pharmacy only, and a controlled drug by a pharmacist", async () => {
    const { lineId } = await handedOver();

    expect((await giveBack(lineId, { quantity: 1, reason: "Back", fitForResale: true }, h.nurse)).status).toBe(403);
    expect((await giveBack(lineId, { quantity: 1, reason: "Back", fitForResale: true }, pharmTech)).status).toBe(201);
    expect((await giveBack(randomUUID(), { quantity: 1, reason: "Back", fitForResale: true })).status).toBe(404);

    // Morphine, a controlled drug: a pharmacy technician cannot take it back.
    const morphineItem = (await created(await post("/billable-items", h.admin, { code: "MOR-10", name: "Morphine", category: "drug" }))).id;
    const change = await (await post("/price-changes", h.admin, { effectiveFrom: businessDate(), reason: "Tariff", lines: [{ billableItemId: morphineItem, unitPriceCents: 10_000 }] })).json();
    await post(`/price-changes/${change.id}/approve`, h.finance);
    const morphine = (await created(await post("/stock-items", h.admin, { billableItemId: morphineItem, drugCode: "MOR-10-INJ", baseUnit: "mL", packSize: 1 }))).id;
    await created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: morphine, batchNumber: "M1", expiresOn: inDays(300), units: 20, totalCostCents: 2000 }] }));
    const visit = await created(await post("/encounters", h.nurse, { patientId: await h.patient(), kind: "opd" }));
    const order = await created(await post(`/encounters/${visit.id}/prescriptions`, doctor, { items: [{ drugCode: "MOR-10-INJ", doseAmount: "2", frequency: "stat" }] }));
    const dispense = await created(await post("/dispenses", pharmacist, { orderId: order.id, lines: [{ orderItemId: order.items[0].id, stockItemId: morphine }] }));
    expect((await post(`/dispenses/${dispense.id}/hand-over`, pharmacist, { witnessId: pharmTech.actor.membershipId })).status).toBe(200);

    expect(await refusal(await giveBack(dispense.lines[0].id, { quantity: 1, reason: "Not used", fitForResale: true }, pharmTech), 403)).toBe("controlled_dispenser");
    expect((await giveBack(dispense.lines[0].id, { quantity: 1, reason: "Not used", fitForResale: true }, pharmacist)).status).toBe(201);
  });

  it("names a sensitive medicine outside the pharmacy as bills name it, and keeps why it came back", async () => {
    const { lineId } = await handedOver();
    expect((await call("PUT", "/sensitive-drugs", h.facility.id, h.admin, { drugCode: "PCM-500-TAB", category: "hiv" })).status).toBe(200);
    await created(await giveBack(lineId, { quantity: 5, reason: "Side effects", fitForResale: true }));

    const seen = async (who: StaffMember) => (await (await call("GET", "/dispense-returns", h.facility.id, who)).json()).returns[0];

    // Its code is masked too: a code can name a medicine as well as its name can.
    expect(await seen(h.finance)).toMatchObject({ sensitive: true, code: "-", name: "Medicine", reason: "Not shown: a sensitive medicine" });
    expect(await seen(pharmTech)).toMatchObject({ sensitive: true, name: "PCM-500", reason: "Side effects" });

    // As it is where an unfit return is decided, outside the pharmacy too.
    for (const [decision, who] of [["approve", h.finance], ["reject", h.admin]] as const) {
      const unfit = await created(await giveBack(lineId, { quantity: 1, reason: "Damaged", fitForResale: false }));
      expect(unfit).toMatchObject({ name: "PCM-500", reason: "Damaged" });
      const decided = await post(`/dispense-returns/${unfit.id}/${decision}`, who);
      expect(decided.status).toBe(200);
      expect(await decided.json()).toMatchObject({ sensitive: true, code: "-", name: "Medicine", reason: "Not shown: a sensitive medicine" });
    }
  });

  it("credits a sensitive medicine under the name bills give it, without why it came back, where billing reads it", async () => {
    const { encounterId, lineId } = await handedOver();
    expect((await call("PUT", "/sensitive-drugs", h.facility.id, h.admin, { drugCode: "PCM-500-TAB", category: "hiv" })).status).toBe(200);

    // Unbilled: the charge is replaced.
    await created(await giveBack(lineId, { quantity: 5, reason: "Side effects", fitForResale: true }));
    const cancelled = await db.select({ reason: charges.cancellationReason }).from(charges).where(eq(charges.encounterId, encounterId));
    expect(cancelled.map(c => c.reason).filter(Boolean)).toEqual(["Returned 5 of Medicine"]);

    // Billed: a credit note is asked for, and prints its reason.
    expect((await post(`/encounters/${encounterId}/bill-now`, h.cashier)).status).toBe(201);
    const back = await created(await giveBack(lineId, { quantity: 1, reason: "Side effects", fitForResale: true }));
    const pending = (await (await call("GET", "/adjustments?status=pending", h.facility.id, h.finance)).json()).adjustments;
    expect(pending).toEqual([expect.objectContaining({ id: back.invoiceAdjustmentId, reason: "Returned 1 of Medicine" })]);
    // The pharmacy keeps why it came back.
    expect(await (await call("GET", "/dispense-returns", h.facility.id, pharmacist)).json()).toMatchObject({ returns: expect.arrayContaining([expect.objectContaining({ id: back.id, reason: "Side effects" })]) });
  });
});

describe("a stock adjustment", () => {
  const ask = (body: Record<string, unknown>, who: StaffMember = storekeeper) => post("/stock-adjustments", who, body);

  it("writes off an expired batch only once a second person approves, at the batch's cost", async () => {
    expect(await refusal(await ask({ storeId: pharmacy, kind: "expired", reason: "Past date", lines: [{ batchId: p1, quantity: -10 }] }))).toBe("not_expired");
    const old = await runAsFacility(h.facility.id, tx => receiveGoods(tx, h.facility.id, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: paracetamol, batchNumber: "OLD", expiresOn: inDays(-1), units: 40, totalCostCents: 4000 }] }, storekeeper.actor, inDays(-30)));
    const oldBatch = (await (await call("GET", `/goods-received/${old.note.id}`, h.facility.id, storekeeper)).json()).items[0].batchId;

    const asked = await created(await ask({ storeId: pharmacy, kind: "expired", reason: "Past date", lines: [{ batchId: oldBatch, quantity: -40 }] }));

    expect(asked).toMatchObject({ status: "pending", valueCents: -4000, lines: [expect.objectContaining({ batchNumber: "OLD", quantity: -40 })] });
    expect(await shelf()).toBe(3040);
    expect((await post(`/stock-adjustments/${asked.id}/approve`, storekeeper)).status).toBe(403);
    const approved = await (await post(`/stock-adjustments/${asked.id}/approve`, h.finance)).json();
    expect(approved.status).toBe("approved");
    expect(await shelf()).toBe(3000);
    expect(await refusal(await post(`/stock-adjustments/${asked.id}/approve`, h.finance))).toBe("not_pending");
  });

  it("prints a disposal form once expired or damaged stock is approved, to sign by hand (gap 46)", async () => {
    const damaged = await created(await post("/stock-adjustments", storekeeper, { storeId: pharmacy, kind: "damaged", reason: "Wet in the store", lines: [{ batchId: p1, quantity: -10 }] }));
    expect(damaged).toMatchObject({ disposalFormId: null, witnessId: null, witnessName: null });

    const approved = await (await post(`/stock-adjustments/${damaged.id}/approve`, h.finance)).json();
    expect(approved).toMatchObject({ status: "approved", disposalFormId: expect.any(String), lines: [expect.objectContaining({ baseUnit: "tablet", quantity: -10 })] });
    const [form] = await db.select().from(documents).where(eq(documents.id, approved.disposalFormId));
    expect(form).toMatchObject({ kind: "disposal_form", number: `DSP-${businessDate().slice(0, 4)}-000001`, issuedBy: h.finance.actor.membershipId });
    expect(form.content).toMatchObject({
      title: "Disposal form",
      fields: [
        { label: "Store", value: "Pharmacy" },
        { label: "Written off as", value: "Damaged" },
        { label: "Reason", value: "Wet in the store" },
        { label: "Asked for by", value: "Test User" },
        { label: "Approved by", value: "Test User" },
      ],
      table: { rows: [["PCM-500 (PCM-500)", "P1", inDays(300), "10 tablet", "KES 10.00"]] },
      totals: [{ label: "Total value", value: "KES 10.00" }],
      blanks: ["Date destroyed", "Method of destruction", "Pharmacist", "In-charge", "Witness"],
    });
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "stock_adjustment.approved"));
    expect(entry.detail).toMatchObject({ disposalForm: form.number });
    // Printed by the stores, the approvers and the auditor.
    for (const who of [storekeeper, pharmacist, h.admin, h.auditor])
      expect((await call("GET", `/documents/${form.id}/pdf`, h.facility.id, who)).status).toBe(200);
    expect((await call("GET", `/documents/${form.id}/pdf`, h.facility.id, h.cashier)).status).toBe(403);

    // Stock lost, or found, is not destroyed: no form.
    const lost = await created(await post("/stock-adjustments", storekeeper, { storeId: pharmacy, kind: "lost", lines: [{ batchId: p1, quantity: -1 }] }));
    expect((await (await post(`/stock-adjustments/${lost.id}/approve`, h.finance)).json()).disposalFormId).toBeNull();
  });

  it("puts found stock into no store retired since it was asked for", async () => {
    const lost = await created(await ask({ storeId: pharmacy, kind: "lost", reason: "Stolen", lines: [{ batchId: p1, quantity: -3000 }] }));
    await post(`/stock-adjustments/${lost.id}/approve`, h.finance);
    const found = await created(await ask({ storeId: pharmacy, kind: "found", reason: "Behind the shelf", lines: [{ batchId: p1, quantity: 5 }] }));
    expect((await call("PATCH", `/stores/${pharmacy}`, h.facility.id, h.admin, { isActive: false })).status).toBe(200);

    expect(await refusal(await post(`/stock-adjustments/${found.id}/approve`, h.finance))).toBe("store_retired");
  });

  it("refuses a line worth more than one adjustment records", async () => {
    const dear = await created(await post("/goods-received", storekeeper, { storeId: pharmacy, supplier: "MEDS", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: paracetamol, batchNumber: "DEAR", expiresOn: inDays(300), units: 1, totalCostCents: 2_000_000_000 }] }));

    const res = await ask({ storeId: pharmacy, kind: "found", reason: "Counted twice", lines: [{ batchId: dear.items[0].batchId, quantity: 2 }] });

    expect(await refusal(res)).toBe("value_too_large");
  });

  it("takes off only what the store holds, by the sign its kind moves, and puts found stock on an existing batch", async () => {
    expect(await refusal(await ask({ storeId: pharmacy, kind: "damaged", reason: "Wet", lines: [{ batchId: p1, quantity: 5 }] }))).toBe("wrong_sign");
    expect(await refusal(await ask({ storeId: pharmacy, kind: "lost", reason: "Missing", lines: [{ batchId: p1, quantity: -3001 }] }))).toBe("not_enough_stock");
    expect(await refusal(await ask({ storeId: pharmacy, kind: "found", reason: "Behind shelf", lines: [{ batchId: randomUUID(), quantity: 5 }] }))).toBe("batch_not_found");

    const found = await created(await ask({ storeId: pharmacy, kind: "found", reason: "Behind the shelf", lines: [{ batchId: p1, quantity: 20 }] }));
    await post(`/stock-adjustments/${found.id}/approve`, h.admin);
    expect(await shelf()).toBe(3020);
  });

  it("is approved by the in-charge or the finance manager, never by the stores' staff (board 14)", async () => {
    const one = await created(await ask({ storeId: pharmacy, kind: "damaged", reason: "Wet", lines: [{ batchId: p1, quantity: -1 }] }));
    const two = await created(await ask({ storeId: pharmacy, kind: "damaged", reason: "Wet", lines: [{ batchId: p1, quantity: -1 }] }));

    for (const who of [pharmacist, pharmTech, storekeeper])
      expect((await post(`/stock-adjustments/${one.id}/approve`, who)).status).toBe(403);
    expect((await (await post(`/stock-adjustments/${one.id}/approve`, h.admin)).json()).status).toBe("approved");
    expect((await (await post(`/stock-adjustments/${two.id}/approve`, h.finance)).json()).status).toBe("approved");
    expect(await shelf()).toBe(2998);
  });

  it("is `other` either way with a note, any other kind with or without one, and Approvals says which (board 14)", async () => {
    expect((await ask({ storeId: pharmacy, kind: "other", lines: [{ batchId: p1, quantity: -1 }] })).status).toBe(422);
    expect((await ask({ storeId: pharmacy, kind: "other", reason: " ", lines: [{ batchId: p1, quantity: -1 }] })).status).toBe(422);
    const off = await created(await ask({ storeId: pharmacy, kind: "other", reason: "Used to train the new staff", lines: [{ batchId: p1, quantity: -3 }] }));
    const on = await created(await ask({ storeId: pharmacy, kind: "other", reason: "Sent back by the ward", lines: [{ batchId: p1, quantity: 1 }] }));
    const damaged = await created(await ask({ storeId: pharmacy, kind: "damaged", lines: [{ batchId: p1, quantity: -1 }] }));
    expect(damaged).toMatchObject({ kind: "damaged", reason: null });

    const { waiting } = await (await call("GET", "/approvals", h.facility.id, h.admin)).json();
    expect(waiting.filter((a: { type: string }) => a.type === "stock_adjustment").map((a: { id: string; reason: string }) => [a.id, a.reason])).toEqual([
      [damaged.id, "Damaged"],
      [on.id, "Other: Sent back by the ward"],
      [off.id, "Other: Used to train the new staff"],
    ]);
    for (const { id } of [off, on, damaged])
      expect((await post(`/stock-adjustments/${id}/approve`, h.admin)).status).toBe(200);
    expect(await shelf()).toBe(2997);

    const write = (kind: string, reason: string | null) => db.execute(sql`INSERT INTO stock_adjustments (facility_id, store_id, kind, reason, status, requested_by) VALUES (${h.facility.id}, ${pharmacy}, ${kind}, ${reason}, 'pending', ${storekeeper.actor.membershipId})`).then(() => null, (e: unknown) => e);
    expect(pgConstraintName(await write("other", null))).toBe("stock_adjustments_reason_present");
    expect(pgConstraintName(await write("lost", " "))).toBe("stock_adjustments_reason_present");
    expect(await write("lost", null)).toBeNull();
  });

  it("is decided by someone other than its asker, withdrawn only by them, and rechecks stock when approved", async () => {
    // An in-charge who is also the pharmacist asks, and so does not approve.
    const inCharge = await staff(["pharmacist", "facility_admin"]);
    const one = await created(await ask({ storeId: pharmacy, kind: "lost", reason: "Stolen", lines: [{ batchId: p1, quantity: -3000 }] }, inCharge));
    const two = await created(await ask({ storeId: pharmacy, kind: "damaged", reason: "Flood", lines: [{ batchId: p1, quantity: -3000 }] }));

    expect(await refusal(await post(`/stock-adjustments/${one.id}/approve`, inCharge))).toBe("same_person");
    expect(await refusal(await post(`/stock-adjustments/${one.id}/withdraw`, storekeeper))).toBe("not_requester");
    expect((await (await post(`/stock-adjustments/${one.id}/approve`, h.finance)).json()).status).toBe("approved");
    // The batch is empty now: the second cannot take the same stock again.
    expect(await refusal(await post(`/stock-adjustments/${two.id}/approve`, h.finance))).toBe("not_enough_stock");
    expect((await (await post(`/stock-adjustments/${two.id}/withdraw`, storekeeper)).json()).status).toBe("withdrawn");

    const err = await db.execute(sql`UPDATE stock_adjustments SET status = 'approved', decided_by = requested_by, decided_at = now() WHERE id = ${two.id}`).then(() => null, (e: unknown) => e);
    // Nor is a line added to an adjustment once it is decided.
    const line = await db.execute(sql`INSERT INTO stock_adjustment_lines (facility_id, adjustment_id, batch_id, quantity, value_cents) VALUES (${h.facility.id}, ${one.id}, ${p1}, -1, -100)`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(line)).toBe("23001");
    // Withdrawn is decided: nothing changes it, not even the owner.
    expect(pgErrorCode(err)).toBe("23001");
    const undo = await db.execute(sql`UPDATE stock_adjustments SET status = 'rejected' WHERE id = ${one.id}`).then(() => null, (e: unknown) => e);
    expect(pgErrorCode(undo)).toBe("23001");
    expect((await call("GET", "/stock-adjustments?status=approved", h.facility.id, h.auditor)).status).toBe(200);
    expect((await call("GET", "/stock-adjustments", h.facility.id, h.cashier)).status).toBe(403);
  });

  it("are listed naming who asked and who decided (gap 32)", async () => {
    await db.update(user).set({ name: "Juma Stores" }).where(eq(user.id, storekeeper.id));
    await db.update(user).set({ name: "Baraka Mwangi" }).where(eq(user.id, h.finance.id));
    const asked = await created(await ask({ storeId: pharmacy, kind: "damaged", reason: "Flood", lines: [{ batchId: p1, quantity: -1 }] }));
    expect(asked).toMatchObject({ requestedBy: storekeeper.actor.membershipId, requestedByName: "Juma Stores", decidedBy: null, decidedByName: null });
    expect((await post(`/stock-adjustments/${asked.id}/reject`, h.finance)).status).toBe(422);
    await post(`/stock-adjustments/${asked.id}/reject`, h.finance, { reason: "other", note: "Count it again" });

    const { adjustments } = await (await call("GET", "/stock-adjustments", h.facility.id, h.auditor)).json();
    expect(adjustments).toMatchObject([{ id: asked.id, requestedByName: "Juma Stores", decidedBy: h.finance.actor.membershipId, decidedByName: "Baraka Mwangi", rejectionReason: "other", rejectionNote: "Count it again" }]);
  });
});
