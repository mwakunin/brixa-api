import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { billableItems, stockAdjustmentLines, stockAdjustments, stockBatches, stockItems, stockMovements, stockTakeLines, stockTakes, stores } from "@/db/schema";

import type { WitnessRefusal } from "./controlled";
import type { DispenseActor } from "./dispensing";
import type { PrintedContent } from "./document-content";
import type { PatientActor } from "./patients";
import type { Rejection, RejectionReason } from "./rejections";

import { recordAudit } from "./audit";
import { holdControlledList, isControlled, WITNESS_MESSAGES, witnessFor } from "./controlled";
import { businessDate } from "./dates";
import { mayGiveControlled } from "./dispensing";
import { issueDocument } from "./documents";
import { memberNames, nameIn } from "./member-names";
import { formatKes } from "./money";
import { rejectionColumns, rejectionWords } from "./rejections";
import { lockBatches } from "./stock-levels";

/**
 * Stock adjustments (SCHEMA.md §8, P4 slice 3b, decided 2026-11-15):
 * write-offs (expired, damaged, lost), stock found, corrections, and
 * `other`, which says why (board 14). The stores' staff ask, a reason
 * optional but for `other`; the in-charge or the finance manager
 * approves (board 14), never the asker (rule 24). A batch moves only on approval.
 */

type AdjustmentRow = typeof stockAdjustments.$inferSelect;
export type StockAdjustmentKind = AdjustmentRow["kind"];
export type StockAdjustmentStatus = AdjustmentRow["status"];

export type StockAdjustmentErrorCode
  = | "not_found"
    | "store_not_found"
    | "batch_not_found"
    | "wrong_sign"
    | "not_expired"
    | "not_enough_stock"
    | "controlled_dispenser"
    | "not_pending"
    | "same_person"
    | "counted_it"
    | "witnessed_it"
    | "not_requester"
    | "value_too_large"
    | "store_retired"
    | "became_controlled"
    | WitnessRefusal;

export class StockAdjustmentError extends Error {
  constructor(readonly code: StockAdjustmentErrorCode, readonly line?: number) {
    super(`${line === undefined ? "" : `Line ${line}: `}${{
      not_found: "No such stock adjustment",
      store_not_found: "No such store",
      batch_not_found: "No such batch",
      wrong_sign: "A write-off takes stock off the shelf, and stock found puts it on",
      not_expired: "That batch has not expired; write it off as damaged or lost",
      not_enough_stock: "The store does not hold that much of that batch",
      controlled_dispenser: "A controlled drug is adjusted by a pharmacist with a pharmacy licence",
      not_pending: "This adjustment has already been decided",
      same_person: "Someone other than whoever asked for it decides it",
      counted_it: "A stock take's correction is approved by someone whose count is on none of its lines",
      witnessed_it: "Someone other than its witness approves it",
      not_requester: "Only whoever asked for it may withdraw it",
      value_too_large: "That line is worth more than one adjustment records; split it",
      store_retired: "That store has been retired since this was asked for",
      became_controlled: "That drug was made controlled after this was asked for, with no witness: reject it, and ask again naming one",
      ...WITNESS_MESSAGES,
    }[code]}`);
    this.name = "StockAdjustmentError";
  }
}

/** The most a line's value may be, either way: what an integer column holds. */
const MAX_VALUE_CENTS = 2_147_483_647;

/** Which way each kind moves stock: off the shelf, onto it, or either. */
const SIGN: Record<StockAdjustmentKind, -1 | 1 | 0> = { expired: -1, damaged: -1, lost: -1, found: 1, correction: 0, other: 0 };

interface BatchFacts {
  id: string;
  expiresOn: string | null;
  totalCostCents: number;
  quantityReceived: number;
  controlled: boolean;
  onHand: number;
}

/** These batches, with what the store holds of each. */
async function batchFacts(tx: AppDb, storeId: string, ids: string[]): Promise<Map<string, BatchFacts>> {
  const rows = await tx
    .select({
      id: stockBatches.id,
      expiresOn: stockBatches.expiresOn,
      totalCostCents: stockBatches.totalCostCents,
      quantityReceived: stockBatches.quantityReceived,
      controlled: isControlled(stockItems.drugCode),
      onHand: sql<string>`coalesce((SELECT sum(m.quantity) FROM stock_movements m WHERE m.batch_id = ${stockBatches.id} AND m.store_id = ${storeId}), 0)`,
    })
    .from(stockBatches)
    .innerJoin(stockItems, eq(stockItems.id, stockBatches.stockItemId))
    .where(inArray(stockBatches.id, ids));
  return new Map(rows.map(r => [r.id, { ...r, onHand: Number(r.onHand) }]));
}

/** Asks for batches in a store to be adjusted; nothing moves until a second person approves. */
export async function requestStockAdjustment(
  tx: AppDb,
  facilityId: string,
  /** A reason is needed for `other` alone, which the route and the database both hold to. */
  /** A witness is needed when a controlled drug is taken off the shelf (gap 46). */
  input: { storeId: string; kind: StockAdjustmentKind; reason?: string | null; witnessId?: string | null; lines: { batchId: string; quantity: number }[] },
  actor: DispenseActor,
  today = businessDate(),
): Promise<AdjustmentRow> {
  const [store] = await tx.select({ id: stores.id }).from(stores).where(eq(stores.id, input.storeId)).limit(1);
  if (!store)
    throw new StockAdjustmentError("store_not_found");
  const lines = input.lines.map(l => ({ ...l, batchId: l.batchId.toLowerCase() }));
  // Held before the check, so a drug being added to the controlled list meanwhile is seen as controlled (brixa-api #56 review).
  await holdControlledList(tx);
  const facts = await batchFacts(tx, store.id, lines.map(l => l.batchId));

  const values = lines.map((line, index) => {
    const number = index + 1;
    const batch = facts.get(line.batchId);
    if (!batch)
      throw new StockAdjustmentError("batch_not_found", number);
    const sign = SIGN[input.kind];
    if (sign !== 0 && Math.sign(line.quantity) !== sign)
      throw new StockAdjustmentError("wrong_sign", number);
    if (input.kind === "expired" && !(batch.expiresOn !== null && batch.expiresOn < today))
      throw new StockAdjustmentError("not_expired", number);
    // A first look; approval looks again under the batch's lock.
    if (line.quantity < 0 && batch.onHand < -line.quantity)
      throw new StockAdjustmentError("not_enough_stock", number);
    if (batch.controlled && !mayGiveControlled(actor))
      throw new StockAdjustmentError("controlled_dispenser", number);
    const valueCents = Math.round(line.quantity * batch.totalCostCents / batch.quantityReceived);
    // Held in an integer column: KES 21 million either way.
    if (Math.abs(valueCents) > MAX_VALUE_CENTS)
      throw new StockAdjustmentError("value_too_large", number);
    return { batchId: line.batchId, quantity: line.quantity, valueCents };
  });
  const offTheShelf = lines.some(l => l.quantity < 0 && facts.get(l.batchId)!.controlled);
  const witness = await witnessFor(tx, input.witnessId, offTheShelf, actor);
  if ("refusal" in witness)
    throw new StockAdjustmentError(witness.refusal);

  const [adjustment] = await tx.insert(stockAdjustments).values({ facilityId, storeId: store.id, kind: input.kind, reason: input.reason ?? null, status: "pending", requestedBy: actor.membershipId, witnessId: witness.witnessId }).returning();
  await tx.insert(stockAdjustmentLines).values(values.map(v => ({ facilityId, adjustmentId: adjustment.id, ...v })));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stock_adjustment.requested",
    entityType: "stock_adjustment",
    entityId: adjustment.id,
    summary: `Asked for a stock adjustment (${input.kind}) of ${values.length} batch${values.length === 1 ? "" : "es"}`,
    detail: { storeId: store.id, kind: input.kind, reason: input.reason ?? null, ...(witness.witnessId ? { witnessId: witness.witnessId } : {}), lines: values },
  });
  return adjustment;
}

async function lockPending(tx: AppDb, id: string): Promise<AdjustmentRow> {
  const [adjustment] = await tx.select().from(stockAdjustments).where(eq(stockAdjustments.id, id)).for("update").limit(1);
  if (!adjustment)
    throw new StockAdjustmentError("not_found");
  if (adjustment.status !== "pending")
    throw new StockAdjustmentError("not_pending");
  return adjustment;
}

/** Approves an adjustment, by someone other than its asker: its batches move now. */
export async function approveStockAdjustment(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<AdjustmentRow> {
  const adjustment = await lockPending(tx, id);
  if (adjustment.requestedBy === actor.membershipId)
    throw new StockAdjustmentError("same_person");
  // A stock take's correction is another's to approve than whoever counted it, as well as whoever submitted it
  // (P4 slice 5, point 5): whoever's count stands on a line. A recount replaces the count and its counter, so
  // no figure in the correction is the earlier counter's. Lines are final once submitted, so this is settled.
  const [counted] = await tx
    .select({ id: stockTakeLines.id })
    .from(stockTakeLines)
    .innerJoin(stockTakes, eq(stockTakes.id, stockTakeLines.stockTakeId))
    .where(and(eq(stockTakes.adjustmentId, id), eq(stockTakeLines.countedBy, actor.membershipId)))
    .limit(1);
  if (counted)
    throw new StockAdjustmentError("counted_it");
  // The witness signs apart from the pharmacist and the in-charge (gap 46, the disposal form).
  if (adjustment.witnessId === actor.membershipId)
    throw new StockAdjustmentError("witnessed_it");
  // Held shared, as a delivery or transfer holds it, so the store is not retired while stock moves into it.
  const [store] = await tx.select({ isActive: stores.isActive }).from(stores).where(eq(stores.id, adjustment.storeId)).for("share");
  if (!store.isActive)
    throw new StockAdjustmentError("store_retired");
  const lines = await tx.select().from(stockAdjustmentLines).where(eq(stockAdjustmentLines.adjustmentId, id)).orderBy(asc(stockAdjustmentLines.id));
  await lockBatches(tx, facilityId, lines.map(l => l.batchId));
  await holdControlledList(tx);
  const facts = await batchFacts(tx, adjustment.storeId, lines.map(l => l.batchId));
  for (const [index, line] of lines.entries()) {
    if (line.quantity < 0 && facts.get(line.batchId)!.onHand < -line.quantity)
      throw new StockAdjustmentError("not_enough_stock", index + 1);
    // Asked for before its drug was made controlled, so with no witness: asked again before one.
    if (line.quantity < 0 && facts.get(line.batchId)!.controlled && !adjustment.witnessId)
      throw new StockAdjustmentError("became_controlled", index + 1);
  }

  await tx.insert(stockMovements).values(lines.map(l => ({
    facilityId,
    storeId: adjustment.storeId,
    batchId: l.batchId,
    kind: "adjustment" as const,
    quantity: l.quantity,
    stockAdjustmentLineId: l.id,
    recordedBy: actor.membershipId,
  })));
  // Expired or damaged stock is destroyed: its form is printed now, and signed as it is (gap 46).
  const disposalForm = adjustment.kind === "expired" || adjustment.kind === "damaged"
    ? await issueDocument(tx, { facilityId, kind: "disposal_form", content: await printedDisposal(tx, adjustment, actor.membershipId), issuedBy: actor })
    : null;
  const [approved] = await tx.update(stockAdjustments).set({ status: "approved", decidedBy: actor.membershipId, decidedAt: new Date(), disposalFormId: disposalForm?.id ?? null }).where(eq(stockAdjustments.id, id)).returning();
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "stock_adjustment.approved",
    entityType: "stock_adjustment",
    entityId: id,
    summary: `Approved a stock adjustment (${adjustment.kind})${disposalForm ? `, disposal form ${disposalForm.number}` : ""}`,
    detail: { valueCents: lines.reduce((sum, l) => sum + l.valueCents, 0), ...(disposalForm ? { disposalForm: disposalForm.number } : {}) },
  });
  return approved;
}

/** Closes a pending adjustment unmoved: rejected by a second person, with why, or withdrawn by its asker. */
export async function closeStockAdjustment(tx: AppDb, facilityId: string, id: string, how: Rejection | "withdrawn", actor: PatientActor): Promise<AdjustmentRow> {
  const adjustment = await lockPending(tx, id);
  const rejection = how === "withdrawn" ? null : how;
  if (rejection && adjustment.requestedBy === actor.membershipId)
    throw new StockAdjustmentError("same_person");
  if (!rejection && adjustment.requestedBy !== actor.membershipId)
    throw new StockAdjustmentError("not_requester");
  const [closed] = await tx.update(stockAdjustments)
    .set({ status: rejection ? "rejected" : "withdrawn", decidedBy: actor.membershipId, decidedAt: new Date(), ...(rejection && rejectionColumns(rejection)) })
    .where(eq(stockAdjustments.id, id))
    .returning();
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: rejection ? "stock_adjustment.rejected" : "stock_adjustment.withdrawn",
    entityType: "stock_adjustment",
    entityId: id,
    summary: rejection ? `Rejected a stock adjustment (${adjustment.kind}): ${rejectionWords(rejection)}` : `Withdrew a stock adjustment (${adjustment.kind})`,
    ...(rejection && { detail: { reason: rejection.reason } }),
  });
  return closed;
}

export interface ShownStockAdjustment {
  id: string;
  storeId: string;
  kind: StockAdjustmentKind;
  reason: string | null;
  status: StockAdjustmentStatus;
  /** Memberships, each with their person's name (gap 32). */
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: Date;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  /** Why a second person rejected it; null unless rejected. */
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
  /** Who saw a controlled drug written off (gap 46). */
  witnessId: string | null;
  witnessName: string | null;
  /** The form an approved write-off of expired or damaged stock printed (gap 46). */
  disposalFormId: string | null;
  /** Signed: below zero a loss, at the batches' cost. */
  valueCents: number;
  lines: AdjustmentLine[];
}

interface AdjustmentLine { batchId: string; batchNumber: string | null; expiresOn: string | null; code: string; name: string; baseUnit: string; quantity: number; valueCents: number }

/** Adjustments' lines, by item code, with their batch and item. */
async function linesOf(tx: AppDb, adjustmentIds: string[]): Promise<Map<string, AdjustmentLine[]>> {
  const lines = await tx
    .select({ adjustmentId: stockAdjustmentLines.adjustmentId, batchId: stockAdjustmentLines.batchId, batchNumber: stockBatches.batchNumber, expiresOn: stockBatches.expiresOn, code: billableItems.code, name: billableItems.name, baseUnit: stockItems.baseUnit, quantity: stockAdjustmentLines.quantity, valueCents: stockAdjustmentLines.valueCents })
    .from(stockAdjustmentLines)
    .innerJoin(stockBatches, eq(stockBatches.id, stockAdjustmentLines.batchId))
    .innerJoin(stockItems, eq(stockItems.id, stockBatches.stockItemId))
    .innerJoin(billableItems, eq(billableItems.id, stockItems.billableItemId))
    .where(inArray(stockAdjustmentLines.adjustmentId, adjustmentIds))
    .orderBy(asc(billableItems.code));
  return new Map([...Map.groupBy(lines, l => l.adjustmentId)].map(([id, own]) => [id, own.map(({ adjustmentId: _, ...l }) => l)]));
}

/**
 * The disposal form (gap 46, board 19): what is written off, by batch, at
 * its cost, who asked and approved, and the witness; then blanks for the
 * day and method of destruction and the three signatures.
 */
async function printedDisposal(tx: AppDb, adjustment: AdjustmentRow, approvedBy: string): Promise<PrintedContent> {
  const [store] = await tx.select({ name: stores.name }).from(stores).where(eq(stores.id, adjustment.storeId)).limit(1);
  const lines = (await linesOf(tx, [adjustment.id])).get(adjustment.id) ?? [];
  const names = await memberNames(tx, [adjustment.requestedBy, approvedBy, adjustment.witnessId]);
  return {
    title: "Disposal form",
    fields: [
      { label: "Store", value: store.name },
      { label: "Written off as", value: adjustment.kind === "expired" ? "Expired" : "Damaged" },
      ...(adjustment.reason ? [{ label: "Reason", value: adjustment.reason }] : []),
      { label: "Asked for by", value: nameIn(names, adjustment.requestedBy) ?? "" },
      { label: "Approved by", value: nameIn(names, approvedBy) ?? "" },
      ...(adjustment.witnessId ? [{ label: "Witness", value: nameIn(names, adjustment.witnessId) ?? "" }] : []),
    ],
    table: {
      columns: [{ label: "Item" }, { label: "Batch" }, { label: "Expires" }, { label: "Quantity", align: "right" }, { label: "Value", align: "right" }],
      rows: lines.map(l => [`${l.name} (${l.code})`, l.batchNumber ?? "", l.expiresOn ?? "", `${-l.quantity} ${l.baseUnit}`, formatKes(-l.valueCents)]),
    },
    totals: [{ label: "Total value", value: formatKes(-lines.reduce((sum, l) => sum + l.valueCents, 0)) }],
    blanks: ["Date destroyed", "Method of destruction", "Pharmacist", "In-charge", "Witness"],
  };
}

/** Adjustments, newest first, 50 a page; `pending` is the approvers' list. Not patient data, so not audited. */
export async function listStockAdjustments(tx: AppDb, filter: { status?: StockAdjustmentStatus; storeId?: string; id?: string; offset?: number } = {}): Promise<ShownStockAdjustment[]> {
  const adjustments = await tx.select().from(stockAdjustments).where(and(
    filter.status ? eq(stockAdjustments.status, filter.status) : undefined,
    filter.storeId ? eq(stockAdjustments.storeId, filter.storeId) : undefined,
    filter.id ? eq(stockAdjustments.id, filter.id) : undefined,
  )).orderBy(desc(stockAdjustments.requestedAt), desc(stockAdjustments.id)).limit(50).offset(filter.offset ?? 0);
  if (adjustments.length === 0)
    return [];
  const lines = await linesOf(tx, adjustments.map(a => a.id));
  const names = await memberNames(tx, adjustments.flatMap(a => [a.requestedBy, a.decidedBy, a.witnessId]));
  return adjustments.map((a) => {
    const own = lines.get(a.id) ?? [];
    return {
      id: a.id,
      storeId: a.storeId,
      kind: a.kind,
      reason: a.reason,
      status: a.status,
      requestedBy: a.requestedBy,
      requestedByName: nameIn(names, a.requestedBy),
      requestedAt: a.requestedAt,
      decidedBy: a.decidedBy,
      decidedByName: nameIn(names, a.decidedBy),
      decidedAt: a.decidedAt,
      rejectionReason: a.rejectionReason,
      rejectionNote: a.rejectionNote,
      witnessId: a.witnessId,
      witnessName: nameIn(names, a.witnessId),
      disposalFormId: a.disposalFormId,
      valueCents: own.reduce((sum, l) => sum + l.valueCents, 0),
      lines: own,
    };
  });
}

export async function stockAdjustmentShown(tx: AppDb, id: string): Promise<ShownStockAdjustment> {
  const [found] = await listStockAdjustments(tx, { id });
  if (!found)
    throw new StockAdjustmentError("not_found");
  return found;
}
