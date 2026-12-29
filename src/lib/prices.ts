import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { billableItems, priceChangeLines, priceChanges, priceListItems, priceLists, stockItems } from "@/db/schema";

import type { PatientActor } from "./patients";
import type { Rejection } from "./rejections";

import { recordAudit } from "./audit";
import { businessDate } from "./dates";
import { isUniqueViolation } from "./db-errors";
import { memberNames, nameIn } from "./member-names";
import { rejectionColumns, rejectionWords } from "./rejections";

/**
 * The item catalogue and its prices (SCHEMA.md §7.2).
 *
 * `resolvePrices`, which `resolvePrice` reads through, is the only place a
 * price is chosen (rule 21). Prices change only through a request a second
 * person approves (rule 24), and each approval records every item's old and
 * new price (CLAUDE.md §6).
 */

type BillableItemRow = typeof billableItems.$inferSelect;
type PriceChangeRow = typeof priceChanges.$inferSelect;
export type ItemCategory = BillableItemRow["category"];

export class PriceError extends Error {
  constructor(readonly code:
    | "code_taken"
    | "item_not_found"
    | "item_inactive"
    | "duplicate_item"
    | "effective_in_past"
    | "change_not_found"
    | "not_pending"
    | "same_person"
    | "not_requester"
    | "no_cash_list") {
    super({
      code_taken: "Another item has that code",
      item_not_found: "No such item",
      item_inactive: "That item is retired",
      duplicate_item: "An item appears twice in one change",
      effective_in_past: "The effective date has passed; choose today or later",
      change_not_found: "No such price change",
      not_pending: "This price change has already been decided",
      same_person: "A price change is approved or rejected by someone other than its requester",
      not_requester: "Only the requester can withdraw a price change",
      no_cash_list: "This facility has no cash price list",
    }[code]);
    this.name = "PriceError";
  }
}

/** The facility's cash list, which prices the patient account. */
export async function cashPriceList(tx: AppDb): Promise<string> {
  const [list] = await tx.select({ id: priceLists.id }).from(priceLists).where(eq(priceLists.kind, "cash")).limit(1);
  if (!list)
    throw new PriceError("no_cash_list");
  return list.id;
}

interface Price { priceListItemId: string; unitPriceCents: number }

/**
 * The price of each of these items on `priceListId` for `serviceDate`, by
 * item, in one query. An item the list does not cover is not in it. Never
 * falls back to another list.
 */
export async function resolvePrices(
  tx: AppDb,
  input: { billableItemIds: string[]; priceListId: string; serviceDate: string },
): Promise<Map<string, Price>> {
  const prices = await tx
    .select({ billableItemId: priceListItems.billableItemId, priceListItemId: priceListItems.id, unitPriceCents: priceListItems.unitPriceCents })
    .from(priceListItems)
    .where(and(
      eq(priceListItems.priceListId, input.priceListId),
      inArray(priceListItems.billableItemId, input.billableItemIds),
      lte(priceListItems.validFrom, input.serviceDate),
      or(isNull(priceListItems.validTo), gt(priceListItems.validTo, input.serviceDate)),
    ));
  return new Map(prices.map(({ billableItemId, ...price }) => [billableItemId, price]));
}

/**
 * The price of `billableItemId` on `priceListId` for `serviceDate`, or null
 * when the list does not cover it. Never falls back to another list.
 */
export async function resolvePrice(
  tx: AppDb,
  { billableItemId, ...input }: { billableItemId: string; priceListId: string; serviceDate: string },
): Promise<Price | null> {
  const [price] = (await resolvePrices(tx, { ...input, billableItemIds: [billableItemId] })).values();
  return price ?? null;
}

// ---------------------------------------------------------------------------
// The catalogue
// ---------------------------------------------------------------------------

export async function createBillableItem(
  tx: AppDb,
  facilityId: string,
  input: { code: string; name: string; category: ItemCategory; printedName?: string },
  actor: PatientActor,
): Promise<BillableItemRow> {
  try {
    const [item] = await tx.insert(billableItems).values({ facilityId, ...input }).returning();
    await recordAudit(tx, {
      facilityId,
      actorId: actor.userId,
      action: "billable_item.created",
      entityType: "billable_item",
      entityId: item.id,
      summary: `Added ${input.code} ${input.name}`,
      detail: { code: input.code, category: input.category, printedName: input.printedName ?? null },
    });
    return item;
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new PriceError("code_taken");
    throw err;
  }
}

/**
 * Sets what bills print for an item in place of its name (rule 27: an HIV
 * test prints as "Laboratory test"), or null to print its name. Charges
 * captured from now on copy it; a charge already captured keeps what it
 * copied (rule 7).
 */
export async function setPrintedName(tx: AppDb, facilityId: string, id: string, printedName: string | null, actor: PatientActor): Promise<BillableItemRow> {
  const [current] = await tx.select().from(billableItems).where(eq(billableItems.id, id)).for("update").limit(1);
  if (!current)
    throw new PriceError("item_not_found");
  if (current.printedName === printedName)
    return current;
  const [item] = await tx.update(billableItems).set({ printedName }).where(eq(billableItems.id, id)).returning();
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "billable_item.updated",
    entityType: "billable_item",
    entityId: id,
    summary: printedName ? `Bills print ${current.code} under a neutral name` : `Bills print ${current.code} under its name`,
    detail: { printedName: { from: current.printedName, to: printedName } },
  });
  return item;
}

export interface ListedBillableItem {
  id: string;
  code: string;
  name: string;
  category: ItemCategory;
  isActive: boolean;
  /** What bills print instead of the name; null prints the name. */
  printedName: string | null;
  cashPriceCents: number | null;
  /** The next cash price approved from a later day, and that day; null when none waits (gap 58). */
  nextCashPriceCents: number | null;
  nextCashPriceFrom: string | null;
  /** What a stocked item's price is for one of (a tablet, a mL), and how many a pack holds; null for what is not stocked. */
  baseUnit: string | null;
  packSize: number | null;
}

/** The catalogue, each item with its cash price today (null when it has none) and the next one approved, if any. */
export async function listBillableItems(tx: AppDb, today = businessDate()): Promise<ListedBillableItem[]> {
  const listId = await cashPriceList(tx);
  // The next price from a later day, in the same statement as today's, so
  // an approval committing meanwhile never pairs one with the other. One
  // replaced before it took effect ends on its own first day, and never applies.
  const next = tx
    .selectDistinctOn([priceListItems.billableItemId], {
      billableItemId: priceListItems.billableItemId,
      unitPriceCents: priceListItems.unitPriceCents,
      validFrom: priceListItems.validFrom,
    })
    .from(priceListItems)
    .where(and(
      eq(priceListItems.priceListId, listId),
      gt(priceListItems.validFrom, today),
      or(isNull(priceListItems.validTo), gt(priceListItems.validTo, priceListItems.validFrom)),
    ))
    .orderBy(priceListItems.billableItemId, asc(priceListItems.validFrom))
    .as("next");
  return tx
    .select({
      id: billableItems.id,
      code: billableItems.code,
      name: billableItems.name,
      category: billableItems.category,
      isActive: billableItems.isActive,
      printedName: billableItems.printedName,
      cashPriceCents: priceListItems.unitPriceCents,
      nextCashPriceCents: next.unitPriceCents,
      nextCashPriceFrom: next.validFrom,
      baseUnit: stockItems.baseUnit,
      packSize: stockItems.packSize,
    })
    .from(billableItems)
    .leftJoin(priceListItems, and(
      eq(priceListItems.billableItemId, billableItems.id),
      eq(priceListItems.priceListId, listId),
      lte(priceListItems.validFrom, today),
      or(isNull(priceListItems.validTo), gt(priceListItems.validTo, today)),
    ))
    .leftJoin(next, eq(next.billableItemId, billableItems.id))
    // At most one stock item each (`stock_items_billable_item_key`), so no item is listed twice.
    .leftJoin(stockItems, eq(stockItems.billableItemId, billableItems.id))
    .orderBy(asc(billableItems.code));
}

// ---------------------------------------------------------------------------
// Price changes
// ---------------------------------------------------------------------------

export async function requestPriceChange(
  tx: AppDb,
  facilityId: string,
  input: { effectiveFrom: string; reason: string; lines: { billableItemId: string; unitPriceCents: number }[] },
  actor: PatientActor,
): Promise<PriceChangeRow> {
  if (input.effectiveFrom < businessDate())
    throw new PriceError("effective_in_past");

  const ids = input.lines.map(l => l.billableItemId);
  if (new Set(ids).size !== ids.length)
    throw new PriceError("duplicate_item");

  const items = await tx.select({ id: billableItems.id, isActive: billableItems.isActive }).from(billableItems).where(inArray(billableItems.id, ids));
  if (items.length !== ids.length)
    throw new PriceError("item_not_found");
  if (items.some(i => !i.isActive))
    throw new PriceError("item_inactive");

  const priceListId = await cashPriceList(tx);
  const [change] = await tx.insert(priceChanges).values({
    facilityId,
    priceListId,
    effectiveFrom: input.effectiveFrom,
    reason: input.reason,
    requestedBy: actor.membershipId,
  }).returning();
  await tx.insert(priceChangeLines).values(input.lines.map(l => ({ facilityId, priceChangeId: change.id, ...l })));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "price_change.requested",
    entityType: "price_change",
    entityId: change.id,
    summary: `Requested ${input.lines.length} price change(s) from ${input.effectiveFrom}`,
    detail: { effectiveFrom: input.effectiveFrom, reason: input.reason, lines: input.lines },
  });
  return change;
}

async function lockPending(tx: AppDb, id: string) {
  const [change] = await tx.select().from(priceChanges).where(eq(priceChanges.id, id)).for("update").limit(1);
  if (!change)
    throw new PriceError("change_not_found");
  if (change.status !== "pending")
    throw new PriceError("not_pending");
  return change;
}

/**
 * Applies a price change: from its effective day, each item's new price
 * replaces whatever would have applied. An earlier price ends that day; a
 * later one already approved ends on its own start, so it never applies.
 */
export async function approvePriceChange(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const change = await lockPending(tx, id);
  if (change.requestedBy === actor.membershipId)
    throw new PriceError("same_person");
  if (change.effectiveFrom < businessDate())
    throw new PriceError("effective_in_past");

  const lines = await tx
    .select({ billableItemId: priceChangeLines.billableItemId, unitPriceCents: priceChangeLines.unitPriceCents, code: billableItems.code })
    .from(priceChangeLines)
    .innerJoin(billableItems, eq(billableItems.id, priceChangeLines.billableItemId))
    .where(eq(priceChangeLines.priceChangeId, id));

  const from = change.effectiveFrom;
  const applied: { code: string; from: number | null; to: number }[] = [];

  for (const line of lines) {
    const before = await resolvePrice(tx, { billableItemId: line.billableItemId, priceListId: change.priceListId, serviceDate: from });
    const sameItem = and(eq(priceListItems.priceListId, change.priceListId), eq(priceListItems.billableItemId, line.billableItemId));

    // Already-approved prices starting on or after this one never apply.
    await tx.update(priceListItems)
      .set({ validTo: sql`${priceListItems.validFrom}` })
      .where(and(sameItem, gte(priceListItems.validFrom, from), or(isNull(priceListItems.validTo), gt(priceListItems.validTo, priceListItems.validFrom))));
    // The price running into this one ends the day it starts.
    await tx.update(priceListItems)
      .set({ validTo: from })
      .where(and(sameItem, lt(priceListItems.validFrom, from), or(isNull(priceListItems.validTo), gt(priceListItems.validTo, from))));
    await tx.insert(priceListItems).values({
      facilityId,
      priceListId: change.priceListId,
      billableItemId: line.billableItemId,
      unitPriceCents: line.unitPriceCents,
      validFrom: from,
      priceChangeId: id,
    });

    applied.push({ code: line.code, from: before?.unitPriceCents ?? null, to: line.unitPriceCents });
  }

  await tx.update(priceChanges)
    .set({ status: "approved", decidedBy: actor.membershipId, decidedAt: new Date() })
    .where(eq(priceChanges.id, id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "price_change.approved",
    entityType: "price_change",
    entityId: id,
    summary: `Approved ${applied.length} price change(s) from ${from}`,
    detail: { effectiveFrom: from, prices: applied },
  });
}

export async function rejectPriceChange(tx: AppDb, facilityId: string, id: string, rejection: Rejection, actor: PatientActor): Promise<void> {
  const change = await lockPending(tx, id);
  if (change.requestedBy === actor.membershipId)
    throw new PriceError("same_person");

  await tx.update(priceChanges).set({ status: "rejected", decidedBy: actor.membershipId, decidedAt: new Date(), ...rejectionColumns(rejection) }).where(eq(priceChanges.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "price_change.rejected",
    entityType: "price_change",
    entityId: id,
    summary: `Rejected a price change: ${rejectionWords(rejection)}`,
    detail: { reason: rejection.reason },
  });
}

export async function withdrawPriceChange(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<void> {
  const change = await lockPending(tx, id);
  if (change.requestedBy !== actor.membershipId)
    throw new PriceError("not_requester");

  await tx.update(priceChanges).set({ status: "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date() }).where(eq(priceChanges.id, id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "price_change.withdrawn",
    entityType: "price_change",
    entityId: id,
    summary: "Withdrew a price change",
  });
}

/** One item's new price in a price change. */
export interface PriceChangeLine {
  priceChangeId: string;
  billableItemId: string;
  code: string;
  name: string;
  unitPriceCents: number;
  /** What the price is for one of, and how many a pack holds, so an approver sees a pack's price typed for a tablet's; null for what is not stocked. */
  baseUnit: string | null;
  packSize: number | null;
}

export interface ListedPriceChange extends PriceChangeRow {
  /** Who asked and who decided, by name (gap 32). */
  requestedByName: string | null;
  decidedByName: string | null;
  lines: PriceChangeLine[];
}

/** Price changes, newest first, each with its lines and who asked and decided: all, one status's, or one. */
export async function listPriceChanges(
  tx: AppDb,
  filter: { status?: PriceChangeRow["status"]; id?: string } = {},
): Promise<ListedPriceChange[]> {
  const changes = await tx
    .select()
    .from(priceChanges)
    .where(and(
      filter.status ? eq(priceChanges.status, filter.status) : undefined,
      filter.id ? eq(priceChanges.id, filter.id) : undefined,
    ))
    .orderBy(sql`${priceChanges.requestedAt} DESC`)
    .limit(100);
  if (changes.length === 0)
    return [];

  const lines = await tx
    .select({
      priceChangeId: priceChangeLines.priceChangeId,
      billableItemId: priceChangeLines.billableItemId,
      code: billableItems.code,
      name: billableItems.name,
      unitPriceCents: priceChangeLines.unitPriceCents,
      baseUnit: stockItems.baseUnit,
      packSize: stockItems.packSize,
    })
    .from(priceChangeLines)
    .innerJoin(billableItems, eq(billableItems.id, priceChangeLines.billableItemId))
    .leftJoin(stockItems, eq(stockItems.billableItemId, billableItems.id))
    .where(inArray(priceChangeLines.priceChangeId, changes.map(c => c.id)))
    .orderBy(asc(billableItems.code));

  const names = await memberNames(tx, changes.flatMap(c => [c.requestedBy, c.decidedBy]));
  return changes.map(c => ({
    ...c,
    requestedByName: nameIn(names, c.requestedBy),
    decidedByName: nameIn(names, c.decidedBy),
    lines: lines.filter(l => l.priceChangeId === c.id),
  }));
}
