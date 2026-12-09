import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { Hospital, StaffMember } from "@/test/hospital";

import db from "@/db";
import { auditLog, controlledDrugRegister, goodsReceived, stockMovements } from "@/db/schema";
import { runAsFacility } from "@/db/tenant-transaction";
import { addDays, businessDate } from "@/lib/dates";
import { pgConstraintName } from "@/lib/db-errors";
import { loadDrugCatalogue } from "@/lib/drug-catalogue-load";
import { receiveGoods } from "@/lib/goods-received";
import { loadOpeningStock } from "@/lib/opening-stock";
import { addMembership, backendPid, resetDb, signedInUser, waitForBlockedBackend } from "@/test/helpers";
import { call, hospital } from "@/test/hospital";

/** Gap 33: a store's opening stock, counted onto a sheet before go-live and loaded once. */

const SAMPLE = path.resolve(import.meta.dirname, "../test/fixtures/drug-catalogue-sample.csv");
const HEADER = "code,batch_number,expires_on,quantity,unit_cost";

let h: Hospital;
let storekeeper: StaffMember;
let pharmacy: string;
let main: string;

const inDays = (days: number) => addDays(businessDate(), days);
const post = (url: string, who: StaffMember, body: unknown) => call("POST", url, h.facility.id, who, body);
const preview = (csv: string, store = pharmacy, who: StaffMember = h.admin) => post(`/stores/${store}/opening-stock/preview`, who, { csv });
const load = (csv: string, store = pharmacy, who: StaffMember = h.admin) => post(`/stores/${store}/opening-stock`, who, { csv });

async function created(res: Response) {
  expect(res.status).toBe(201);
  return res.json();
}

async function refusal(res: Response) {
  expect(res.status).toBe(409);
  return res.json();
}

beforeEach(async () => {
  await resetDb();
  await loadDrugCatalogue(await readFile(SAMPLE, "utf8"));
  h = await hospital();
  const user = await signedInUser();
  storekeeper = { ...user, actor: { userId: user.id, membershipId: (await addMembership(user.id, h.facility.id, ["storekeeper"])).id } };
  pharmacy = (await created(await post("/stores", h.admin, { name: "Pharmacy", kind: "pharmacy" }))).id;
  main = (await created(await post("/stores", h.admin, { name: "Main store", kind: "main" }))).id;
  await created(await post("/stock-items", h.admin, { billableItemId: h.items.tablet, drugCode: "PCM-500-TAB", baseUnit: "tablet", packSize: 1000 }));
  const gloves = (await created(await post("/billable-items", h.admin, { code: "GLV-M", name: "Gloves, medium", category: "consumable" }))).id;
  await created(await post("/stock-items", h.admin, { billableItemId: gloves, baseUnit: "pair", packSize: 50 }));
  const morphine = (await created(await post("/billable-items", h.admin, { code: "MOR-10", name: "Morphine 10 mg/mL", category: "drug" }))).id;
  await created(await post("/stock-items", h.admin, { billableItemId: morphine, drugCode: "MOR-10-INJ", baseUnit: "mL", packSize: 1 }));
});

describe("opening stock", () => {
  it("is previewed row by row, writing nothing, then loaded whole as one opening note, expired stock flagged", async () => {
    const sheet = [
      HEADER,
      `pcm-500,PC2611A,${inDays(400)},1500,1.1667`,
      "GLV-M,,,40,12.5",
      `MOR-10,MO77,${inDays(30)},25,150`,
      `PCM-500,PC2509Z,${inDays(-10)},200,1`,
    ].join("\n");

    const shown = await preview(sheet);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual({
      rows: [
        { row: 2, code: "PCM-500", name: "PCM-500", batchNumber: "PC2611A", expiresOn: inDays(400), quantity: 1500, baseUnit: "tablet", totalCostCents: 175_005, warnings: [], problems: [] },
        { row: 3, code: "GLV-M", name: "Gloves, medium", batchNumber: null, expiresOn: null, quantity: 40, baseUnit: "pair", totalCostCents: 50_000, warnings: [], problems: [] },
        { row: 4, code: "MOR-10", name: "Morphine 10 mg/mL", batchNumber: "MO77", expiresOn: inDays(30), quantity: 25, baseUnit: "mL", totalCostCents: 375_000, warnings: ["expires_soon"], problems: [] },
        { row: 5, code: "PCM-500", name: "PCM-500", batchNumber: "PC2509Z", expiresOn: inDays(-10), quantity: 200, baseUnit: "tablet", totalCostCents: 20_000, warnings: ["expired"], problems: [] },
      ],
      totalCostCents: 620_005,
    });
    expect(await db.select().from(goodsReceived)).toEqual([]);

    const note = await created(await load(sheet));
    expect(note).toMatchObject({
      kind: "opening",
      number: `GRN-${businessDate().slice(0, 4)}-000001`,
      storeName: "Pharmacy",
      supplier: null,
      supplierReference: null,
      receivedOn: businessDate(),
      checkedByName: null,
      lines: 4,
      totalCostCents: 620_005,
      warnings: [{ line: 3, code: "expires_soon", expiresOn: inDays(30) }, { line: 4, code: "expired", expiresOn: inDays(-10) }],
    });
    expect(note.items.map((i: { code: string; quantity: number; totalCostCents: number }) => [i.code, i.quantity, i.totalCostCents])).toEqual([
      ["PCM-500", 1500, 175_005],
      ["GLV-M", 40, 50_000],
      ["MOR-10", 25, 375_000],
      ["PCM-500", 200, 20_000],
    ]);
    const movements = await db.select({ kind: stockMovements.kind, quantity: stockMovements.quantity, storeId: stockMovements.storeId }).from(stockMovements);
    expect(movements.every(m => m.kind === "opening_balance" && m.storeId === pharmacy)).toBe(true);
    expect(movements.map(m => m.quantity).sort((a, b) => a - b)).toEqual([25, 40, 200, 1500]);

    // On the shelf, and on the controlled-drug register from its first line.
    const stock = await (await call("GET", `/stores/${pharmacy}/stock`, h.facility.id, storekeeper)).json();
    expect(stock.items.find((i: { code: string }) => i.code === "PCM-500")).toMatchObject({ onHand: 1700 });
    const page = await db.select().from(controlledDrugRegister).where(eq(controlledDrugRegister.drugCode, "MOR-10-INJ"));
    expect(page).toMatchObject([{ storeId: pharmacy, kind: "opening_balance", quantity: 25, balance: 25, recordedBy: h.admin.actor.membershipId }]);
    const register = await (await call("GET", `/controlled-register?drugCode=MOR-10-INJ&storeId=${pharmacy}`, h.facility.id, h.admin)).json();
    expect(register.lines).toMatchObject([{ kind: "opening_balance", quantityIn: 25, quantityOut: 0, balance: 25, supplier: null }]);

    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, "opening_stock.loaded"));
    expect(entry).toMatchObject({ entityType: "goods_received", entityId: note.id, summary: `Loaded the opening stock of Pharmacy as ${note.number}` });
    expect(entry.detail).toMatchObject({ lines: 4, totalCostCents: 620_005, expired: 1 });

    // Listed with the deliveries, as opening stock.
    const { notes } = await (await call("GET", "/goods-received", h.facility.id, storekeeper)).json();
    expect(notes).toMatchObject([{ id: note.id, kind: "opening", supplier: null }]);

    // Once per store; a wrong row is corrected by an adjustment, never reversed.
    expect((await refusal(await preview(sheet))).code).toBe("already_opened");
    expect((await refusal(await load(sheet))).code).toBe("already_opened");
    const reversed = await post(`/stock-batches/${note.items[0].batchId}/reverse`, storekeeper, { reason: "Miscounted" });
    expect(reversed.status).toBe(409);
    expect((await reversed.json()).code).toBe("opening_stock");

    // Another store opens its own.
    expect((await created(await load(`${HEADER}\nGLV-M,,,10,12.5`, main))).number).toBe(`GRN-${businessDate().slice(0, 4)}-000002`);
  });

  it("refuses the whole file, listing every row with a problem, and a store where stock has already moved", async () => {
    const sheet = [
      HEADER,
      `PCM-500,,${inDays(400)},100,1`,
      `MOR-10,MO1,31/03/2027,0,abc`,
      `NOPE-1,B1,${inDays(400)},10,1`,
      `PCM-500,PC1,${inDays(400)},10,1`,
      `PCM-500,PC1,${inDays(300)},5,1`,
      "GLV-M,,,10,1,extra",
      `PCM-500,PC2,${inDays(400)},100000000,9999999`,
      // A day the calendar has, but the database does not.
      "GLV-M,G-0000,0000-01-01,1,0",
    ].join("\n");

    const res = await load(sheet);
    const body = await refusal(res);
    expect(body).toMatchObject({ code: "has_problems", message: "7 rows have problems; nothing was loaded" });
    expect(body.rows.map((r: { row: number; problems: string[] }) => [r.row, r.problems])).toEqual([
      [2, ["batch_number: needed for a drug"]],
      [3, ["expires_on: a date written 2027-03-31", "quantity: a whole number of base units from 1 to 100,000,000", "unit_cost: shillings a base unit, up to four decimals (11.6667), or 0 for donated stock"]],
      [4, ["code NOPE-1 is not a stock item here; import the item list first"]],
      [6, ["code PCM-500, batch PC1, is also on row 5; add them into one row"]],
      [7, ["has 6 fields, not 5"]],
      [8, ["unit_cost: the row's value comes to more than KES 20,000,000"]],
      [9, ["expires_on: a date written 2027-03-31"]],
    ]);
    expect(await db.select().from(goodsReceived)).toEqual([]);

    expect(await refusal(await load("code,name\nPCM-500,x"))).toMatchObject({ code: "unreadable", message: `The header must be ${HEADER}` });
    expect(await refusal(await load(HEADER))).toMatchObject({ code: "unreadable", message: "The file has no stock" });
    expect((await preview(`${HEADER}\nGLV-M,,,1,1`, pharmacy, storekeeper)).status).toBe(403);
    expect((await load(`${HEADER}\nGLV-M,,,1,1`, randomUUID())).status).toBe(404);

    // Stock has moved in the main store: it is received or adjusted from now on.
    const [tablets] = (await (await call("GET", "/stock-items", h.facility.id, h.admin)).json()).items.filter((i: { code: string }) => i.code === "PCM-500");
    await created(await post("/goods-received", storekeeper, { storeId: main, supplier: "KEMSA", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: tablets.id, batchNumber: "PC9", expiresOn: inDays(300), units: 10, totalCostCents: 1000 }] }));
    expect((await refusal(await preview(`${HEADER}\nGLV-M,,,1,1`, main))).code).toBe("store_has_stock");
    expect((await refusal(await load(`${HEADER}\nGLV-M,,,1,1`, main))).code).toBe("store_has_stock");

    // The database keeps an opening note to itself: no supplier and no checker, and one per store.
    const write = (supplier: string | null) => db.execute(sql`INSERT INTO goods_received (facility_id, number, store_id, kind, supplier, received_on, received_by) VALUES (${h.facility.id}, ${`GRN-X-${randomUUID()}`}, ${pharmacy}, 'opening', ${supplier}, ${businessDate()}, ${h.admin.actor.membershipId})`).then(() => null, (e: unknown) => e);
    expect(pgConstraintName(await write("KEMSA"))).toBe("goods_received_opening");
    expect(await write(null)).toBeNull();
    expect(pgConstraintName(await write(null))).toBe("goods_received_one_opening");
  });

  it("waits for a first delivery into the store still going in, then refuses", async () => {
    const [tablets] = (await (await call("GET", "/stock-items", h.facility.id, h.admin)).json()).items.filter((i: { code: string }) => i.code === "PCM-500");
    let release!: () => void;
    const mayCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let holderPid = 0;
    const delivering = runAsFacility(h.facility.id, async (tx) => {
      try {
        await receiveGoods(tx, h.facility.id, { storeId: main, supplier: "KEMSA", checkedBy: h.admin.actor.membershipId, lines: [{ stockItemId: tablets.id, batchNumber: "PC9", expiresOn: inDays(300), units: 10, totalCostCents: 1000 }] }, storekeeper.actor);
        holderPid = await backendPid(tx);
      }
      finally {
        ready();
        await mayCommit;
      }
    });
    await started;

    const loading = runAsFacility(h.facility.id, tx => loadOpeningStock(tx, h.facility.id, main, `${HEADER}\nGLV-M,,,1,1`, h.admin.actor));
    try {
      expect(await waitForBlockedBackend(holderPid)).toBe(true);
    }
    finally {
      release();
      await Promise.allSettled([delivering, loading]);
    }

    await expect(loading).rejects.toMatchObject({ code: "store_has_stock" });
  });
});
