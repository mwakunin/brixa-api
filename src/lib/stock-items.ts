import { and, asc, desc, eq, ne, notInArray } from "drizzle-orm";

import type { AppDb } from "@/db";
import type { MembershipRole } from "@/db/schema";

import { billableItems, controlledDrugRegister, drugCatalogue, goodsReceived, stockBatches, stockItems, stockMovements } from "@/db/schema";

import type { PatientActor } from "./patients";

import { recordAudit } from "./audit";
import { isControlled } from "./controlled";
import { isUniqueViolation, pgConstraintName } from "./db-errors";
import { itemOnHand } from "./stock-levels";

/**
 * What the facility stocks (SCHEMA.md §8, P4 slice 1a): each a `drug` or
 * `consumable` billable item with stock details. Its code, name and price
 * are the item's, so a dispense is charged at the price the price list sets
 * (rule 21) and the shelf and the bill never disagree.
 *
 * Counted in a base unit with a pack size (decided 2026-11-15, per tablet).
 * The base unit and the drug are fixed once set; a different unit is a new
 * stock item. Every stock item of a drug kept on the controlled-drug
 * register (scheduled, or with a page here from when it was) is counted in
 * the same unit, so its register, kept per drug, adds like for like
 * (`stock_items_one_unit_per_drug`, migrations 0100 and 0103). Another drug
 * may be stocked in two (bottles, and loose mL), as dispensing allows.
 */

type StockItemRow = typeof stockItems.$inferSelect;

/** Who sets up stores, stock items and reorder levels. Not clinical acts, so no licence is asked. */
export const STOCK_KEEPERS = ["facility_admin", "pharmacist", "storekeeper"] as const satisfies readonly MembershipRole[];

export type StockItemErrorCode
  = | "not_found"
    | "not_a_stock_item"
    | "already_a_stock_item"
    | "drug_needed"
    | "not_a_drug_item"
    | "drug_not_found"
    | "base_unit_differs"
    | "holds_stock";

export class StockItemError extends Error {
  /** `unit`: the drug's base unit here, for `base_unit_differs`. */
  constructor(readonly code: StockItemErrorCode, unit?: string, options?: ErrorOptions) {
    super({
      not_found: "No such stock item",
      not_a_stock_item: "That item is not an active drug or consumable item",
      already_a_stock_item: "That item is already a stock item",
      drug_needed: "A drug item names the catalogue drug it is",
      not_a_drug_item: "A consumable names no catalogue drug; only a drug item does",
      drug_not_found: "No such drug in the catalogue, or it is retired",
      base_unit_differs: `This drug is kept on the controlled-drug register, counted in ${unit ?? "another unit"} here: count this item in it too, so its register adds like for like`,
      holds_stock: "Some of this item is still in stock; use it up, move it or write it off before retiring the item",
    }[code], options);
    this.name = "StockItemError";
  }
}

export interface StockItemInput {
  billableItemId: string;
  /** The catalogue drug; required for a `drug` item, refused for a consumable. */
  drugCode?: string | null;
  baseUnit: string;
  packSize: number;
}

/** Whether the register adds this drug here: it is controlled here, or a page opened while it was still records it. */
async function onRegister(tx: AppDb, drugCode: string, controlled: boolean): Promise<boolean> {
  if (controlled)
    return true;
  const [page] = await tx.select({ id: controlledDrugRegister.id }).from(controlledDrugRegister).where(eq(controlledDrugRegister.drugCode, drugCode)).limit(1);
  return page !== undefined;
}

/** Sets up a stock item on an active `drug` or `consumable` billable item. */
export async function createStockItem(tx: AppDb, facilityId: string, input: StockItemInput, actor: PatientActor): Promise<StockItemRow> {
  const [item] = await tx.select().from(billableItems).where(eq(billableItems.id, input.billableItemId)).limit(1);
  if (!item || !item.isActive || (item.category !== "drug" && item.category !== "consumable"))
    throw new StockItemError("not_a_stock_item");

  const drugCode = input.drugCode ?? null;
  if (item.category === "drug" && !drugCode)
    throw new StockItemError("drug_needed");
  if (item.category === "consumable" && drugCode)
    throw new StockItemError("not_a_drug_item");
  if (drugCode) {
    const [drug] = await tx.select({ retiredAt: drugCatalogue.retiredAt, controlled: isControlled(drugCatalogue.code) }).from(drugCatalogue).where(eq(drugCatalogue.code, drugCode)).limit(1);
    if (!drug || drug.retiredAt)
      throw new StockItemError("drug_not_found");
    const [other] = await onRegister(tx, drugCode, drug.controlled)
      ? await tx.select({ baseUnit: stockItems.baseUnit }).from(stockItems).where(and(eq(stockItems.drugCode, drugCode), ne(stockItems.baseUnit, input.baseUnit))).limit(1)
      : [];
    if (other)
      throw new StockItemError("base_unit_differs", other.baseUnit);
  }

  let stockItem: StockItemRow;
  try {
    [stockItem] = await tx.insert(stockItems).values({
      facilityId,
      billableItemId: item.id,
      drugCode,
      baseUnit: input.baseUnit,
      packSize: input.packSize,
    }).returning();
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new StockItemError("already_a_stock_item");
    // Another item of the drug, in another unit, set up meanwhile.
    if (pgConstraintName(err) === "stock_items_one_unit_per_drug")
      throw new StockItemError("base_unit_differs", undefined, { cause: err });
    throw err;
  }

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stock_item.created",
    entityType: "stock_item",
    entityId: stockItem.id,
    summary: `Set up stock item ${item.code} ${item.name}`,
    detail: { code: item.code, drugCode, baseUnit: stockItem.baseUnit, packSize: stockItem.packSize },
  });
  return stockItem;
}

/** Changes a stock item's pack size, or retires it or brings it back. An item still in stock stays open. */
export async function updateStockItem(
  tx: AppDb,
  facilityId: string,
  id: string,
  input: { packSize?: number; isActive?: boolean },
  actor: PatientActor,
): Promise<StockItemRow> {
  const [current] = await tx.select().from(stockItems).where(eq(stockItems.id, id)).for("update").limit(1);
  if (!current)
    throw new StockItemError("not_found");
  // The row lock queues this behind any delivery of it still going in (it holds the item shared).
  if (input.isActive === false && current.isActive && await itemOnHand(tx, id) > 0)
    throw new StockItemError("holds_stock");
  const [updated] = await tx.update(stockItems).set(input).where(eq(stockItems.id, id)).returning();

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stock_item.updated",
    entityType: "stock_item",
    entityId: id,
    summary: "Updated a stock item",
    detail: {
      before: { packSize: current.packSize, isActive: current.isActive },
      after: { packSize: updated.packSize, isActive: updated.isActive },
    },
  });
  return updated;
}

export interface ShownDrug {
  code: string;
  genericName: string;
  strength: string;
  form: string;
  doseUnit: string;
  controlledSchedule: "I" | "II" | "III" | "IV" | null;
  /** Scheduled, or added to the facility's controlled list (gap 46). */
  controlled: boolean;
}

export interface ShownStockItem {
  id: string;
  billableItemId: string;
  /** The billable item's code and name. */
  code: string;
  name: string;
  category: "drug" | "consumable";
  /** The catalogue drug, for a drug item. */
  drug: ShownDrug | null;
  baseUnit: string;
  packSize: number;
  isActive: boolean;
}

/** The facility's stock items, by code. Not patient data, so not audited. */
export async function listStockItems(tx: AppDb, filter: { id?: string; drugCode?: string } = {}): Promise<ShownStockItem[]> {
  const rows = await tx
    .select({ stockItem: stockItems, code: billableItems.code, name: billableItems.name, category: billableItems.category, drug: drugCatalogue, controlled: isControlled(stockItems.drugCode) })
    .from(stockItems)
    .innerJoin(billableItems, eq(billableItems.id, stockItems.billableItemId))
    .leftJoin(drugCatalogue, eq(drugCatalogue.code, stockItems.drugCode))
    .where(and(
      filter.id ? eq(stockItems.id, filter.id) : undefined,
      filter.drugCode ? eq(stockItems.drugCode, filter.drugCode) : undefined,
    ))
    .orderBy(asc(billableItems.code));

  return rows.map(({ stockItem, code, name, category, drug, controlled }) => ({
    id: stockItem.id,
    billableItemId: stockItem.billableItemId,
    code,
    name,
    // Set up only on these two categories, and an item's category never changes.
    category: category as "drug" | "consumable",
    drug: drug
      ? { code: drug.code, genericName: drug.genericName, strength: drug.strength, form: drug.form, doseUnit: drug.doseUnit, controlledSchedule: drug.controlledSchedule, controlled }
      : null,
    baseUnit: stockItem.baseUnit,
    packSize: stockItem.packSize,
    isActive: stockItem.isActive,
  }));
}

/** One stock item as the list shows it. */
export async function stockItemShown(tx: AppDb, id: string): Promise<ShownStockItem> {
  const [item] = await listStockItems(tx, { id });
  if (!item)
    throw new StockItemError("not_found");
  return item;
}

/** As many of an item's batches as a count is offered: the latest received. */
const BATCHES_SHOWN = 100;

/**
 * The batches of an item received here, the latest first, whatever is left
 * of them, for a count to add one its sheet does not have. Never how many:
 * a count is blind. One reversed as typed wrong never came.
 */
export async function itemBatches(tx: AppDb, stockItemId: string): Promise<{ batchId: string; batchNumber: string | null; expiresOn: string | null }[]> {
  const [item] = await tx.select({ id: stockItems.id }).from(stockItems).where(eq(stockItems.id, stockItemId)).limit(1);
  if (!item)
    throw new StockItemError("not_found");
  const reversed = tx.select({ id: stockMovements.batchId }).from(stockMovements).where(eq(stockMovements.kind, "receipt_reversed"));
  return tx
    .select({ batchId: stockBatches.id, batchNumber: stockBatches.batchNumber, expiresOn: stockBatches.expiresOn })
    .from(stockBatches)
    .innerJoin(goodsReceived, eq(goodsReceived.id, stockBatches.goodsReceivedId))
    .where(and(eq(stockBatches.stockItemId, stockItemId), notInArray(stockBatches.id, reversed)))
    .orderBy(desc(goodsReceived.receivedOn), desc(stockBatches.createdAt), desc(stockBatches.line))
    .limit(BATCHES_SHOWN);
}
