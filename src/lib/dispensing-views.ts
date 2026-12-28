import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { billableItems, charges, dispenseLines, dispenses, documents, drugCatalogue, encounters, memberships, orderItems, orders, patientNumbers, patients, stockBatches, stockItems, stockMovements, stores, user } from "@/db/schema";

import type { ShownAllergy } from "./allergies";
import type { DispenseActor } from "./dispensing";
import type { PatientActor } from "./patients";
import type { Frequency } from "./prescriptions";
import type { WorklistPatient } from "./worklist-patient";

import { allergiesOf } from "./allergies";
import { recordAudit } from "./audit";
import { isControlled } from "./controlled";
import { businessDate } from "./dates";
import { DispenseError, mayGiveControlled } from "./dispensing";
import { observationsOf } from "./observations";
import { cashPriceList, resolvePrices } from "./prices";
import { paidCharges } from "./specimens";
import { patientColumns, patientOf } from "./worklist-patient";

/** What the pharmacy sees (P4 slice 3a). Its list names patients, so viewing it is audited (rule 9). */

/** The most prescriptions the list shows at once, oldest first. */
export const WORKLIST_LIMIT = 200;

export interface WaitingMedicine {
  orderItemId: string;
  drugCode: string;
  /** As prescribed, e.g. `Paracetamol 500 mg Tablet`. */
  description: string;
  doseUnit: string;
  /** Prescribed, in the dose unit. */
  quantity: number;
  /** Handed over so far, in the prescription's dose unit. */
  given: number;
  /** Some was handed over in another unit, which `given` does not count. */
  givenOtherUnits: boolean;
  /** Prepared and waiting to be handed over. */
  prepared: boolean;
  controlledSchedule: string | null;
  /** Scheduled, or added to the facility's controlled list (gap 46). */
  controlled: boolean;
  /** How the pharmacy's shelf stands for it, measured against this medicine alone: `stockFlagOf`. */
  stockFlag: StockFlag;
}

/**
 * A medicine the pharmacy cannot fill from its shelf (gap 4, from the staff
 * walkthrough of 2026-11-20): `out` when it holds nothing in date that fills
 * it, `low` when it holds less than is still owed. Null flags nothing.
 */
export type StockFlag = "low" | "out" | null;

/** A pharmacy's in-date stock of one drug, from its items not retired, in base units. */
export interface DrugOnShelf {
  total: number;
  /** By base unit, lowercased: one unit is never counted as another. */
  byUnit: Map<string, number>;
}

/**
 * The flag of a medicine still to give. Null once it is prepared, as its
 * stock is taken. Low is told only where it can be measured: when all the
 * shelf holds of it is in the prescription's dose unit, and nothing has
 * gone out in another unit, since one unit is never counted as another.
 */
export function stockFlagOf(medicine: Pick<WaitingMedicine, "doseUnit" | "quantity" | "given" | "givenOtherUnits" | "prepared">, shelf: DrugOnShelf | undefined): StockFlag {
  if (medicine.prepared)
    return null;
  if (!shelf || shelf.total <= 0)
    return "out";
  const inDoseUnit = shelf.byUnit.get(medicine.doseUnit.toLowerCase()) ?? 0;
  if (medicine.givenOtherUnits || inDoseUnit < shelf.total)
    return null;
  return inDoseUnit < Math.ceil(medicine.quantity - medicine.given) ? "low" : null;
}

/** In-date stock of each of these drugs on a store's shelf, from items not retired. */
async function onShelf(tx: AppDb, storeId: string, drugCodes: string[], today: string): Promise<Map<string, DrugOnShelf>> {
  if (drugCodes.length === 0)
    return new Map();
  const rows = await tx
    .select({ drugCode: stockItems.drugCode, unit: sql<string>`lower(${stockItems.baseUnit})`, onHand: sql<string>`sum(${stockMovements.quantity})` })
    .from(stockMovements)
    .innerJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
    .innerJoin(stockItems, eq(stockItems.id, stockBatches.stockItemId))
    .where(and(
      eq(stockMovements.storeId, storeId),
      inArray(stockItems.drugCode, [...new Set(drugCodes)]),
      eq(stockItems.isActive, true),
      sql`(${stockBatches.expiresOn} IS NULL OR ${stockBatches.expiresOn} >= ${today})`,
    ))
    .groupBy(stockItems.drugCode, sql`lower(${stockItems.baseUnit})`);
  const shelf = new Map<string, DrugOnShelf>();
  for (const r of rows) {
    const drug = shelf.get(r.drugCode!) ?? { total: 0, byUnit: new Map() };
    drug.total += Number(r.onHand);
    drug.byUnit.set(r.unit, Number(r.onHand));
    shelf.set(r.drugCode!, drug);
  }
  return shelf;
}

/** The pharmacy named, or the facility's open pharmacies when none is: stock is measured in one of them only. */
async function openPharmacies(tx: AppDb, storeId: string | undefined): Promise<{ id: string; name: string }[]> {
  const open = await tx.select({ id: stores.id, name: stores.name }).from(stores).where(and(eq(stores.kind, "pharmacy"), eq(stores.isActive, true), storeId ? eq(stores.id, storeId) : undefined));
  if (storeId && open.length === 0)
    throw new DispenseError("not_a_pharmacy");
  return open;
}

export interface WaitingPrescription {
  orderId: string;
  /** The prescription's `RX-` number. */
  number: string;
  encounterId: string;
  patient: WorklistPatient;
  prescribedByName: string | null;
  orderedAt: Date;
  medicines: WaitingMedicine[];
}

const visitPatient = and(eq(encounters.id, orders.encounterId), eq(encounters.status, "open"));

/** Medicines neither finished nor cancelled on open visits, by prescription (or on this one alone), oldest first, flagged against this pharmacy's shelf if one is given. */
async function waiting(tx: AppDb, pharmacyId: string | null, today: string, orderId?: string): Promise<WaitingPrescription[]> {
  const pending = and(isNotNull(orderItems.drugCode), eq(orderItems.status, "ordered"));
  // The oldest prescriptions first, a bounded number, each then read whole.
  const oldest = await tx
    .select({ id: orders.id, orderedAt: orders.orderedAt })
    .from(orders)
    .innerJoin(encounters, visitPatient)
    .where(and(
      sql`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${orders.id} AND ${pending})`,
      orderId ? eq(orders.id, orderId) : undefined,
    ))
    .orderBy(asc(orders.orderedAt), asc(orders.id))
    .limit(WORKLIST_LIMIT);
  if (oldest.length === 0)
    return [];
  const rows = await tx
    .select({
      orderId: orders.id,
      number: documents.number,
      encounterId: orders.encounterId,
      orderedAt: orders.orderedAt,
      prescribedByName: user.name,
      medicine: orderItems,
      controlledSchedule: drugCatalogue.controlledSchedule,
      controlled: isControlled(orderItems.drugCode),
      ...patientColumns,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .innerJoin(documents, eq(documents.id, orders.documentId))
    .innerJoin(encounters, visitPatient)
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .leftJoin(memberships, eq(memberships.id, orders.orderedBy))
    .leftJoin(user, eq(user.id, memberships.userId))
    .leftJoin(drugCatalogue, eq(drugCatalogue.code, orderItems.drugCode))
    .where(and(pending, inArray(orders.id, oldest.map(o => o.id))))
    // Each prescription's medicines as its paper lists them.
    .orderBy(asc(orders.orderedAt), asc(orders.id), asc(orderItems.position));

  const ids = rows.map(r => r.medicine.id);
  const lines = await tx
    .select({ orderItemId: dispenseLines.orderItemId, status: dispenses.status, quantity: dispenseLines.quantity, baseUnit: stockItems.baseUnit })
    .from(dispenseLines)
    .innerJoin(dispenses, eq(dispenses.id, dispenseLines.dispenseId))
    .innerJoin(stockItems, eq(stockItems.id, dispenseLines.stockItemId))
    .where(and(inArray(dispenseLines.orderItemId, ids), inArray(dispenses.status, ["prepared", "handed_over"])));
  const doseUnitOf = new Map(rows.map(r => [r.medicine.id, (r.medicine.doseUnit ?? "").toLowerCase()]));
  const given = new Map<string, number>();
  const otherUnits = new Set<string>();
  const prepared = new Set<string>();
  for (const l of lines) {
    if (l.status === "prepared")
      prepared.add(l.orderItemId);
    // Never one unit added to another: a bottle is not a mL.
    else if (l.baseUnit.toLowerCase() === doseUnitOf.get(l.orderItemId))
      given.set(l.orderItemId, (given.get(l.orderItemId) ?? 0) + l.quantity);
    else
      otherUnits.add(l.orderItemId);
  }
  const shelf = pharmacyId ? await onShelf(tx, pharmacyId, rows.map(r => r.medicine.drugCode!), today) : null;

  const byOrder = new Map<string, WaitingPrescription>();
  for (const r of rows) {
    const prescription = byOrder.get(r.orderId) ?? { orderId: r.orderId, number: r.number, encounterId: r.encounterId, patient: patientOf(r), prescribedByName: r.prescribedByName, orderedAt: r.orderedAt, medicines: [] };
    const medicine = {
      orderItemId: r.medicine.id,
      drugCode: r.medicine.drugCode!,
      description: r.medicine.drugDescription!,
      doseUnit: r.medicine.doseUnit!,
      quantity: Number(r.medicine.quantity),
      given: given.get(r.medicine.id) ?? 0,
      givenOtherUnits: otherUnits.has(r.medicine.id),
      prepared: prepared.has(r.medicine.id),
      controlledSchedule: r.controlledSchedule,
      controlled: r.controlled,
    };
    prescription.medicines.push({ ...medicine, stockFlag: shelf ? stockFlagOf(medicine, shelf.get(medicine.drugCode)) : null });
    byOrder.set(r.orderId, prescription);
  }
  return [...byOrder.values()];
}

/**
 * The pharmacy's list: prescriptions with a medicine still to give, and
 * dispenses prepared and not yet collected. Audited, as it names patients.
 * Each medicine is flagged against the shelf of the pharmacy named, or of
 * the facility's only open one; with several or none and none named,
 * nothing is flagged and `stockIn` is null.
 */
export async function pharmacyWorklist(
  tx: AppDb,
  facilityId: string,
  actor: PatientActor,
  options: { storeId?: string; today?: string } = {},
): Promise<{ stockIn: { id: string; name: string } | null; waiting: WaitingPrescription[]; prepared: ShownDispense[] }> {
  const open = await openPharmacies(tx, options.storeId);
  const stockIn = open.length === 1 ? open[0] : null;
  const list = await waiting(tx, stockIn?.id ?? null, options.today ?? businessDate());
  const preparedIds = await tx.select({ id: dispenses.id }).from(dispenses).where(eq(dispenses.status, "prepared")).orderBy(asc(dispenses.preparedAt)).limit(WORKLIST_LIMIT);
  const prepared = await dispensesShown(tx, preparedIds.map(d => d.id));
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "pharmacy.worklist_viewed",
    entityType: "facility",
    entityId: facilityId,
    summary: `Viewed the pharmacy's list (${list.length} prescriptions waiting, ${prepared.length} prepared)`,
  });
  return { stockIn, waiting: list, prepared };
}

/** One of the facility's products of a medicine: what the pharmacy may give it from. */
export interface FillingProduct {
  stockItemId: string;
  code: string;
  name: string;
  baseUnit: string;
  /** Per base unit, on the cash price list today; null until it is priced, and it is not given. */
  unitPriceCents: number | null;
  /** On this pharmacy's shelf, in date. */
  onHand: number;
  /** In date and held here, earliest expiry first: the order they are taken in. */
  batches: { batchId: string; batchNumber: string | null; expiresOn: string | null; onHand: number }[];
}

export interface MedicineToFill extends WaitingMedicine {
  /** In the dose unit, each time. */
  doseAmount: number;
  route: NonNullable<(typeof orderItems.$inferSelect)["route"]>;
  frequency: Frequency;
  durationDays: number | null;
  instructions: string | null;
  /** Why it was prescribed despite a recorded allergy. */
  allergyOverrideReason: string | null;
  /** A controlled medicine, and this member is not a pharmacist under a pharmacy licence. */
  needsPharmacist: boolean;
  products: FillingProduct[];
}

export interface PrescriptionToFill extends Omit<WaitingPrescription, "medicines"> {
  store: { id: string; name: string };
  allergies: ShownAllergy[];
  /** The latest taken on this visit. */
  weight: { value: number; unit: string; observedAt: Date } | null;
  medicines: MedicineToFill[];
}

/** The facility's products of these drugs, by drug, not retired, with what of each is on the store's shelf. */
async function productsOf(tx: AppDb, storeId: string, drugCodes: string[], today: string): Promise<Map<string, FillingProduct[]>> {
  const items = await tx
    .select({ id: stockItems.id, drugCode: stockItems.drugCode, billableItemId: stockItems.billableItemId, baseUnit: stockItems.baseUnit, code: billableItems.code, name: billableItems.name })
    .from(stockItems)
    .innerJoin(billableItems, eq(billableItems.id, stockItems.billableItemId))
    .where(and(inArray(stockItems.drugCode, drugCodes), eq(stockItems.isActive, true)))
    .orderBy(asc(billableItems.code));
  if (items.length === 0)
    return new Map();
  const onHand = sql<string>`sum(${stockMovements.quantity})`;
  const batches = await tx
    .select({ batchId: stockBatches.id, stockItemId: stockBatches.stockItemId, batchNumber: stockBatches.batchNumber, expiresOn: stockBatches.expiresOn, onHand })
    .from(stockMovements)
    .innerJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
    .where(and(
      eq(stockMovements.storeId, storeId),
      inArray(stockBatches.stockItemId, items.map(i => i.id)),
      sql`(${stockBatches.expiresOn} IS NULL OR ${stockBatches.expiresOn} >= ${today})`,
    ))
    .groupBy(stockBatches.id)
    .having(sql`${onHand} > 0`)
    // As they are taken (`allocate`).
    .orderBy(sql`${stockBatches.expiresOn} ASC NULLS LAST`, asc(stockBatches.createdAt), asc(stockBatches.id));
  const prices = await resolvePrices(tx, { billableItemIds: items.map(i => i.billableItemId), priceListId: await cashPriceList(tx), serviceDate: today });
  const products = new Map<string, FillingProduct[]>();
  for (const item of items) {
    const held = batches.filter(b => b.stockItemId === item.id).map(({ stockItemId: _, ...b }) => ({ ...b, onHand: Number(b.onHand) }));
    const product = { stockItemId: item.id, code: item.code, name: item.name, baseUnit: item.baseUnit, unitPriceCents: prices.get(item.billableItemId)?.unitPriceCents ?? null, onHand: held.reduce((sum, b) => sum + b.onHand, 0), batches: held };
    products.set(item.drugCode!, [...(products.get(item.drugCode!) ?? []), product]);
  }
  return products;
}

/**
 * A prescription opened to fill it, in one read (gap 37 of brixa-web): how
 * each medicine still to give is taken, the patient's allergies and weight,
 * and each product it may be given from, with what is on the shelf.
 *
 * Filling it is the pharmacy's own work: a private prescription (rule 27)
 * opens here to whoever dispenses, as its printed page does (`documentSight`),
 * though they may not see it on the record. Only while there is something to
 * give, on an open visit. Audited as a view of the visit (rule 9).
 */
export async function pharmacyPrescription(
  tx: AppDb,
  facilityId: string,
  orderId: string,
  actor: DispenseActor,
  options: { storeId?: string; today?: string } = {},
): Promise<PrescriptionToFill> {
  const today = options.today ?? businessDate();
  const open = await openPharmacies(tx, options.storeId);
  if (open.length !== 1)
    throw new DispenseError(open.length === 0 ? "no_pharmacy" : "store_needed");
  const store = open[0];
  const [prescription] = await waiting(tx, store.id, today, orderId);
  if (!prescription)
    throw new DispenseError("prescription_not_found");

  const rows = await tx.select().from(orderItems).where(inArray(orderItems.id, prescription.medicines.map(m => m.orderItemId)));
  const prescribed = new Map(rows.map(r => [r.id, r]));
  const products = await productsOf(tx, store.id, [...new Set(prescription.medicines.map(m => m.drugCode))], today);
  const weight = (await observationsOf(tx, prescription.encounterId)).find(o => o.code === "weight" && !o.enteredInError);
  const medicines = prescription.medicines.map((m) => {
    const as = prescribed.get(m.orderItemId)!;
    return {
      ...m,
      doseAmount: Number(as.doseAmount),
      route: as.route!,
      frequency: as.frequency!,
      durationDays: as.durationDays,
      instructions: as.instructions,
      allergyOverrideReason: as.allergyOverrideReason,
      needsPharmacist: m.controlled && !mayGiveControlled(actor),
      products: products.get(m.drugCode) ?? [],
    };
  });

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "encounter.viewed",
    entityType: "encounter",
    entityId: prescription.encounterId,
    summary: `Opened prescription ${prescription.number} at the pharmacy`,
    detail: { orderId: prescription.orderId },
  });
  return {
    ...prescription,
    store,
    allergies: await allergiesOf(tx, prescription.patient.id),
    weight: weight ? { value: weight.value, unit: weight.unit, observedAt: weight.observedAt } : null,
    medicines,
  };
}

interface Step { byName: string; at: Date }

export interface ShownDispenseLine {
  /** What a patient's return names. */
  id: string;
  orderItemId: string;
  description: string;
  stockItemId: string;
  code: string;
  name: string;
  baseUnit: string;
  quantity: number;
  completes: boolean;
  amountCents: number;
  /** Where it was taken from; given back if the dispense was cancelled. */
  batches: { batchId: string; batchNumber: string | null; expiresOn: string | null; quantity: number }[];
}

export interface ShownDispense {
  id: string;
  status: (typeof dispenses.$inferSelect)["status"];
  orderId: string;
  /** The prescription's `RX-` number. */
  number: string;
  encounterId: string;
  patient: WorklistPatient;
  store: { id: string; name: string };
  prepared: Step;
  handedOver: Step | null;
  cancelled: (Step & { reason: string }) | null;
  /** An outpatient's medicines not yet paid for: a warning at the hand-over, never a block. */
  unpaid: boolean;
  /** Not yet paid for either, at a visit never held up over money: which kind, so it is not taken for paid. Null otherwise. */
  payLater: "emergency" | "admission" | null;
  lines: ShownDispenseLine[];
}

async function namesOf(tx: AppDb, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0)
    return new Map();
  const rows = await tx.select({ id: memberships.id, name: user.name }).from(memberships).innerJoin(user, eq(user.id, memberships.userId)).where(inArray(memberships.id, wanted));
  return new Map(rows.map(r => [r.id, r.name]));
}

/**
 * Each line's charge as the dispense shows it: the standing one, which a
 * return may have replaced; for a cancelled dispense, the last it had.
 * A line given back whole has none (`cancelledDispenseLines` decides which
 * lines fall back).
 */
async function lineCharges(tx: AppDb, lineIds: string[], cancelledLines: Set<string>): Promise<Map<string, { id: string; amountCents: number }>> {
  if (lineIds.length === 0)
    return new Map();
  const rows = await tx
    .select({ id: charges.id, lineId: charges.dispenseLineId, amountCents: charges.amountCents, cancelledAt: charges.cancelledAt })
    .from(charges)
    .where(inArray(charges.dispenseLineId, lineIds))
    .orderBy(asc(charges.capturedAt), asc(charges.id));
  const chosen = new Map<string, { id: string; amountCents: number; standing: boolean }>();
  for (const r of rows) {
    const standing = r.cancelledAt === null;
    // A standing charge wins; a cancelled dispense's line falls back to its latest.
    if (!standing && !cancelledLines.has(r.lineId!))
      continue;
    if (!chosen.get(r.lineId!)?.standing || standing)
      chosen.set(r.lineId!, { id: r.id, amountCents: r.amountCents, standing });
  }
  return chosen;
}

async function linesOf(tx: AppDb, dispenseIds: string[]): Promise<Map<string, (ShownDispenseLine & { chargeId: string | null })[]>> {
  const rows = await tx
    .select({ line: dispenseLines, description: orderItems.drugDescription, code: billableItems.code, name: billableItems.name, baseUnit: stockItems.baseUnit, dispenseStatus: dispenses.status })
    .from(dispenseLines)
    .innerJoin(dispenses, eq(dispenses.id, dispenseLines.dispenseId))
    .innerJoin(orderItems, eq(orderItems.id, dispenseLines.orderItemId))
    .innerJoin(stockItems, eq(stockItems.id, dispenseLines.stockItemId))
    .innerJoin(billableItems, eq(billableItems.id, stockItems.billableItemId))
    .where(inArray(dispenseLines.dispenseId, dispenseIds))
    .orderBy(asc(billableItems.code));
  const chargeOf = await lineCharges(tx, rows.map(r => r.line.id), new Set(rows.filter(r => r.dispenseStatus === "cancelled").map(r => r.line.id)));
  const taken = rows.length === 0
    ? []
    : await tx
        .select({ lineId: stockMovements.dispenseLineId, batchId: stockBatches.id, batchNumber: stockBatches.batchNumber, expiresOn: stockBatches.expiresOn, quantity: sql<number>`-${stockMovements.quantity}` })
        .from(stockMovements)
        .innerJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
        .where(and(inArray(stockMovements.dispenseLineId, rows.map(r => r.line.id)), eq(stockMovements.kind, "dispense")))
        .orderBy(sql`${stockBatches.expiresOn} ASC NULLS LAST`);
  const batchesOf = Map.groupBy(taken, t => t.lineId!);
  const result = new Map<string, (ShownDispenseLine & { chargeId: string | null })[]>();
  for (const r of rows) {
    const shown = {
      id: r.line.id,
      orderItemId: r.line.orderItemId,
      description: r.description!,
      stockItemId: r.line.stockItemId,
      code: r.code,
      name: r.name,
      baseUnit: r.baseUnit,
      quantity: r.line.quantity,
      completes: r.line.completes,
      amountCents: chargeOf.get(r.line.id)?.amountCents ?? 0,
      chargeId: chargeOf.get(r.line.id)?.id ?? null,
      batches: (batchesOf.get(r.line.id) ?? []).map(b => ({ batchId: b.batchId, batchNumber: b.batchNumber, expiresOn: b.expiresOn, quantity: Number(b.quantity) })),
    };
    result.set(r.line.dispenseId, [...(result.get(r.line.dispenseId) ?? []), shown]);
  }
  return result;
}

/** These dispenses, in the order given. */
async function dispensesShown(tx: AppDb, given: string[]): Promise<ShownDispense[]> {
  if (given.length === 0)
    return [];
  // Postgres answers a uuid in lowercase, however it was asked for.
  const ids = given.map(id => id.toLowerCase());
  const rows = await tx
    .select({ dispense: dispenses, number: documents.number, storeName: stores.name, kind: encounters.kind, ...patientColumns })
    .from(dispenses)
    .innerJoin(orders, eq(orders.id, dispenses.orderId))
    .innerJoin(documents, eq(documents.id, orders.documentId))
    .innerJoin(stores, eq(stores.id, dispenses.storeId))
    .innerJoin(encounters, eq(encounters.id, dispenses.encounterId))
    .innerJoin(patients, eq(patients.id, encounters.patientId))
    .leftJoin(patientNumbers, and(eq(patientNumbers.patientId, patients.id), eq(patientNumbers.kind, "outpatient")))
    .where(inArray(dispenses.id, ids));
  const names = await namesOf(tx, rows.flatMap(r => [r.dispense.preparedBy, r.dispense.handedOverBy, r.dispense.cancelledBy]));
  const lines = await linesOf(tx, ids);
  const charged = [...lines.values()].flat().filter(l => l.chargeId && l.amountCents > 0).map(l => l.chargeId!);
  const paid = await paidCharges(tx, charged);
  const step = (by: string | null, at: Date | null): Step | null => (by && at ? { byName: names.get(by) ?? "", at } : null);

  const byId = new Map(rows.map((r) => {
    const d = r.dispense;
    const own = lines.get(d.id) ?? [];
    const cancelled = step(d.cancelledBy, d.cancelledAt);
    const owing = d.status !== "cancelled" && own.some(l => l.chargeId && l.amountCents > 0 && !paid.has(l.chargeId));
    return [d.id, {
      id: d.id,
      status: d.status,
      orderId: d.orderId,
      number: r.number,
      encounterId: d.encounterId,
      patient: patientOf(r),
      store: { id: d.storeId, name: r.storeName },
      prepared: step(d.preparedBy, d.preparedAt)!,
      handedOver: step(d.handedOverBy, d.handedOverAt),
      cancelled: cancelled && { ...cancelled, reason: d.cancellationReason! },
      // An emergency or an admission is never held up over money, as at the lab.
      unpaid: owing && r.kind === "opd",
      payLater: !owing || r.kind === "opd" ? null : r.kind === "emergency" ? "emergency" : "admission",
      lines: own.map(({ chargeId: _, ...l }) => l),
    } satisfies ShownDispense];
  }));
  return ids.flatMap(id => byId.get(id) ?? []);
}

/** One dispense as the pharmacy sees it. Not audited: for answering a write, which is. */
export async function dispenseShown(tx: AppDb, id: string): Promise<ShownDispense> {
  const [shown] = await dispensesShown(tx, [id]);
  if (!shown)
    throw new DispenseError("not_found");
  return shown;
}

/** One dispense opened on its own: it names its patient and medicines, so the read is audited (rule 9). */
export async function viewDispense(tx: AppDb, facilityId: string, id: string, actor: PatientActor): Promise<ShownDispense> {
  const shown = await dispenseShown(tx, id);
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "dispense.viewed",
    entityType: "encounter",
    entityId: shown.encounterId,
    summary: "Viewed a dispense",
    detail: { dispenseId: id },
  });
  return shown;
}
