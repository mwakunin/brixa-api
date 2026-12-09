import { and, asc, eq, inArray } from "drizzle-orm";

import type { AppDb } from "@/db";

import { billableItems, goodsReceived, stockBatches, stockItems, stockMovements, stores } from "@/db/schema";

import type { CsvRecord } from "./drug-catalogue-load";
import type { PatientActor } from "./patients";

import { recordAudit } from "./audit";
import { addDays, businessDate } from "./dates";
import { DrugFileError, parseCsv } from "./drug-catalogue-load";
import { EXPIRY_WARNING_DAYS, MAX_LINE_QUANTITY } from "./goods-received";
import { issueNumber } from "./number-series";
import { ONE_LINE } from "./validation";

/**
 * A store's opening stock (gap 33, decided 2026-12-08): what it held when the
 * system began, counted onto a sheet just before go-live and loaded once by
 * the facility admin. Previewed first, writing nothing; loaded whole or not
 * at all, as one `opening` goods-received note whose lines go on the shelf by
 * `opening_balance` movements. Refused once anything has moved in the store.
 * Expired stock is loaded as counted, and flagged, so it is written off.
 */

export const OPENING_HEADER = ["code", "batch_number", "expires_on", "quantity", "unit_cost"] as const;
export const MAX_OPENING_ROWS = 5000;
/** A line's value at most, as a delivery's. */
const MAX_LINE_COST_CENTS = 2_000_000_000;
/** Shillings a base unit, to four decimals: a tablet from a pack of 30 at KES 350 is 11.6667. */
const UNIT_COST_SHAPE = /^\d{1,7}(?:\.\d{1,4})?$/;
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export type OpeningStockErrorCode = "unreadable" | "has_problems" | "store_not_found" | "store_retired" | "already_opened" | "store_has_stock";

export class OpeningStockError extends Error {
  constructor(readonly code: OpeningStockErrorCode, message?: string, readonly rows?: OpeningRow[]) {
    super(message ?? {
      unreadable: "The file cannot be read",
      has_problems: "Some rows have problems; nothing was loaded",
      store_not_found: "No such store",
      store_retired: "That store is retired",
      already_opened: "This store's opening stock is already loaded; correct a quantity with an adjustment",
      store_has_stock: "Stock has already moved in this store, so its opening stock cannot be loaded; receive it or adjust it instead",
    }[code]);
    this.name = "OpeningStockError";
  }
}

export interface OpeningRow {
  /** Its record in the file, the header being 1. */
  row: number;
  code: string;
  /** The item's, once its code is found. */
  name: string | null;
  batchNumber: string | null;
  expiresOn: string | null;
  /** In the item's base unit. */
  quantity: number | null;
  baseUnit: string | null;
  /** Its quantity at its unit cost, to the cent. */
  totalCostCents: number | null;
  /** Loaded all the same: expired stock waits to be written off. */
  warnings: ("expired" | "expires_soon")[];
  problems: string[];
}

interface FoundItem { stockItemId: string; name: string; drugCode: string | null; baseUnit: string; packSize: number; isActive: boolean }

function isDate(text: string): boolean {
  return DATE_SHAPE.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().startsWith(text);
}

/** Quantity times shillings a unit (to four decimals), rounded to the cent; in BigInt, since the product passes 2^53. */
function lineCostCents(quantity: number, unitCost: string): number {
  const [whole, fraction = ""] = unitCost.split(".");
  const tenThousandths = BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, "0"));
  return Number((BigInt(quantity) * tenThousandths + 50n) / 100n);
}

function parseRow(fields: string[], row: number): OpeningRow {
  const [code = "", batchNumber = "", expiresOn = "", quantity = "", unitCost = ""] = fields.map(f => f.trim());
  const parsed: OpeningRow = {
    row,
    code: code.toUpperCase(),
    name: null,
    batchNumber: batchNumber === "" ? null : batchNumber,
    expiresOn: isDate(expiresOn) ? expiresOn : null,
    quantity: /^\d{1,9}$/.test(quantity) && Number(quantity) >= 1 && Number(quantity) <= MAX_LINE_QUANTITY ? Number(quantity) : null,
    baseUnit: null,
    totalCostCents: null,
    warnings: [],
    problems: [],
  };
  const problem = (text: string) => parsed.problems.push(text);

  if (fields.length !== OPENING_HEADER.length)
    problem(`has ${fields.length} fields, not ${OPENING_HEADER.length}`);
  if (parsed.code === "")
    problem("code: the item's code, as on the item list");
  if (batchNumber.length > 40 || (batchNumber !== "" && !ONE_LINE.test(batchNumber)))
    problem("batch_number: up to 40 characters on one line");
  if (expiresOn !== "" && !parsed.expiresOn)
    problem("expires_on: a date written 2027-03-31");
  if (parsed.quantity === null)
    problem(`quantity: a whole number of base units from 1 to ${MAX_LINE_QUANTITY.toLocaleString("en")}`);
  if (!UNIT_COST_SHAPE.test(unitCost)) {
    problem("unit_cost: shillings a base unit, up to four decimals (11.6667), or 0 for donated stock");
  }
  else if (parsed.quantity !== null) {
    const total = lineCostCents(parsed.quantity, unitCost);
    if (total > MAX_LINE_COST_CENTS)
      problem(`unit_cost: the row's value comes to more than KES ${(MAX_LINE_COST_CENTS / 100).toLocaleString("en")}`);
    else
      parsed.totalCostCents = total;
  }
  return parsed;
}

function readFile(csv: string): OpeningRow[] {
  let records: CsvRecord[];
  try {
    records = parseCsv(csv);
  }
  catch (err) {
    if (err instanceof DrugFileError)
      throw new OpeningStockError("unreadable", `The file cannot be read: ${err.message.replace(/^Not a usable drug catalogue file: /, "")}`);
    throw err;
  }
  const [header, ...rows] = records;
  if (!header || header.fields.map(h => h.trim().toLowerCase()).join(",") !== OPENING_HEADER.join(","))
    throw new OpeningStockError("unreadable", `The header must be ${OPENING_HEADER.join(",")}`);
  if (rows.length === 0)
    throw new OpeningStockError("unreadable", "The file has no stock");
  if (rows.length > MAX_OPENING_ROWS)
    throw new OpeningStockError("unreadable", `A store's opening stock is loaded once, in one file of at most ${MAX_OPENING_ROWS.toLocaleString("en")} rows`);
  return rows.map(r => parseRow(r.fields, r.row));
}

/** The store, held against a first movement while the load is written; refused once it has opening stock or any movement. */
async function openableStore(tx: AppDb, id: string, lock: boolean): Promise<{ id: string; name: string }> {
  const query = tx.select({ id: stores.id, name: stores.name, isActive: stores.isActive }).from(stores).where(eq(stores.id, id.toLowerCase())).limit(1);
  // Every first movement into a store holds it shared (a delivery, a transfer in, a dispense), so this waits for one in flight and holds the next.
  const [store] = lock ? await query.for("update") : await query;
  if (!store)
    throw new OpeningStockError("store_not_found");
  if (!store.isActive)
    throw new OpeningStockError("store_retired");
  const [opened] = await tx.select({ id: goodsReceived.id }).from(goodsReceived).where(and(eq(goodsReceived.storeId, store.id), eq(goodsReceived.kind, "opening"))).limit(1);
  if (opened)
    throw new OpeningStockError("already_opened");
  const [moved] = await tx.select({ id: stockMovements.id }).from(stockMovements).where(eq(stockMovements.storeId, store.id)).limit(1);
  if (moved)
    throw new OpeningStockError("store_has_stock");
  return store;
}

/** The stock items the rows name, by code; held shared for a load, in id order (the lock order for stock), so none is retired meanwhile. */
async function itemsOf(tx: AppDb, rows: OpeningRow[], lock: boolean): Promise<Map<string, FoundItem>> {
  const codes = [...new Set(rows.map(r => r.code).filter(c => c !== ""))];
  if (codes.length === 0)
    return new Map();
  const query = tx
    .select({ code: billableItems.code, name: billableItems.name, stockItemId: stockItems.id, drugCode: stockItems.drugCode, baseUnit: stockItems.baseUnit, packSize: stockItems.packSize, itemActive: billableItems.isActive, stockActive: stockItems.isActive })
    .from(billableItems)
    .innerJoin(stockItems, eq(stockItems.billableItemId, billableItems.id))
    .where(inArray(billableItems.code, codes))
    .orderBy(asc(stockItems.id));
  const found = lock ? await query.for("share", { of: stockItems }) : await query;
  return new Map(found.map(f => [f.code, { ...f, isActive: f.itemActive && f.stockActive }]));
}

/** Each row checked against the items it names, the others in the file, and today. */
function planRows(rows: OpeningRow[], itemOf: Map<string, FoundItem>, today: string): OpeningRow[] {
  const seen = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.code}\u0000${r.batchNumber ?? ""}`;
    const first = seen.get(key);
    if (first === undefined)
      seen.set(key, r.row);
    else
      r.problems.push(r.batchNumber === null ? `code ${r.code} with no batch is also on row ${first}; add them into one row` : `code ${r.code}, batch ${r.batchNumber}, is also on row ${first}; add them into one row`);

    const item = itemOf.get(r.code);
    if (r.code !== "" && !item)
      r.problems.push(`code ${r.code} is not a stock item here; import the item list first`);
    if (item) {
      r.name = item.name;
      r.baseUnit = item.baseUnit;
      if (!item.isActive)
        r.problems.push(`code ${r.code} is a retired item`);
      if (item.drugCode && r.batchNumber === null)
        r.problems.push("batch_number: needed for a drug");
      if (item.drugCode && r.expiresOn === null && !r.problems.some(p => p.startsWith("expires_on")))
        r.problems.push("expires_on: needed for a drug");
    }
    if (r.expiresOn && r.expiresOn < today)
      r.warnings.push("expired");
    else if (r.expiresOn && r.expiresOn < addDays(today, EXPIRY_WARNING_DAYS))
      r.warnings.push("expires_soon");
  }
  return rows;
}

export interface OpeningWarning {
  line: number;
  code: "expired" | "expires_soon";
  expiresOn: string;
}

export interface OpeningPreview {
  rows: OpeningRow[];
  /** Of the rows whose value is known. */
  totalCostCents: number;
}

/** What loading the file into the store would do, row by row, with every problem found. Writes nothing. Not patient data, so not audited. */
export async function previewOpeningStock(tx: AppDb, storeId: string, csv: string, today = businessDate()): Promise<OpeningPreview> {
  await openableStore(tx, storeId, false);
  const rows = readFile(csv);
  const planned = planRows(rows, await itemsOf(tx, rows, false), today);
  return { rows: planned, totalCostCents: planned.reduce((total, r) => total + (r.totalCostCents ?? 0), 0) };
}

/**
 * Loads the store's opening stock: refused whole, with every row that has a
 * problem, if any has one. Answers the note and its lines' warnings.
 */
export async function loadOpeningStock(
  tx: AppDb,
  facilityId: string,
  storeId: string,
  csv: string,
  actor: PatientActor,
  today = businessDate(),
): Promise<{ noteId: string; warnings: OpeningWarning[] }> {
  const store = await openableStore(tx, storeId, true);
  const rows = readFile(csv);
  const itemOf = await itemsOf(tx, rows, true);
  const planned = planRows(rows, itemOf, today);
  const refused = planned.filter(r => r.problems.length > 0);
  if (refused.length > 0)
    throw new OpeningStockError("has_problems", `${refused.length} row${refused.length === 1 ? " has" : "s have"} problems; nothing was loaded`, refused);

  const [note] = await tx.insert(goodsReceived).values({
    facilityId,
    number: await issueNumber(tx, facilityId, "goods_received"),
    storeId: store.id,
    kind: "opening",
    receivedOn: today,
    receivedBy: actor.membershipId,
  }).returning({ id: goodsReceived.id, number: goodsReceived.number });
  const batches = await tx.insert(stockBatches).values(planned.map((r, i) => {
    const item = itemOf.get(r.code)!;
    return {
      facilityId,
      stockItemId: item.stockItemId,
      goodsReceivedId: note.id,
      line: i + 1,
      batchNumber: r.batchNumber,
      expiresOn: r.expiresOn,
      quantityReceived: r.quantity!,
      packSize: item.packSize,
      totalCostCents: r.totalCostCents!,
    };
  })).returning({ id: stockBatches.id, quantityReceived: stockBatches.quantityReceived });
  await tx.insert(stockMovements).values(batches.map(b => ({
    facilityId,
    storeId: store.id,
    batchId: b.id,
    kind: "opening_balance" as const,
    quantity: b.quantityReceived,
    goodsReceivedId: note.id,
    recordedBy: actor.membershipId,
  })));

  const warnings = planned.flatMap((r, i) => r.warnings.map(code => ({ line: i + 1, code, expiresOn: r.expiresOn! })));
  const totalCostCents = planned.reduce((total, r) => total + r.totalCostCents!, 0);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "opening_stock.loaded",
    entityType: "goods_received",
    entityId: note.id,
    summary: `Loaded the opening stock of ${store.name} as ${note.number}`,
    detail: { number: note.number, storeId: store.id, lines: planned.length, totalCostCents, expired: warnings.filter(w => w.code === "expired").length },
  });
  return { noteId: note.id, warnings };
}
