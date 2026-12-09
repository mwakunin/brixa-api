import type { SQL, SQLWrapper } from "drizzle-orm";

import { and, asc, desc, eq, exists, isNotNull, or, sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import { controlledDrugRegister, drugCatalogue, facilityControlledDrugs, memberships, stockItems, stockMovements, stores, user } from "@/db/schema";

import type { PatientActor } from "./patients";

import { recordAudit } from "./audit";
import { isUniqueViolation, pgConstraintName } from "./db-errors";

/**
 * Which drugs are controlled here (CLAUDE.md rule 12, gap 46, board 20): those
 * on a national schedule (`drug_catalogue.controlled_schedule`), and those a
 * pharmacist added to the facility's own list, which is never shortened. A
 * drug added is controlled as a scheduled one is: its register, who adjusts,
 * counts, prepares, hands over and prescribes it, and its one base unit.
 */

/**
 * Whether the drug `drugCode` names is controlled here; false for none (a
 * consumable). Row security limits the facility's list to the facility in
 * hand. The code stays outside the subquery: a query of one table names its
 * columns bare, and a bare `code` inside would be the subquery's own.
 */
export function isControlled(drugCode: SQLWrapper): SQL<boolean> {
  return sql<boolean>`coalesce(${drugCode} IN (SELECT code FROM drug_catalogue WHERE controlled_schedule IS NOT NULL
    UNION ALL SELECT drug_code FROM facility_controlled_drugs), false)`;
}

/**
 * Holds off any change to which drugs are controlled until this transaction
 * commits. Adding a drug to the facility's list (migrations 0144, 0150) and
 * the catalogue scheduling one hold the ledger in a mode this conflicts with,
 * so one still being written commits first and is seen by what follows, and a
 * later one waits. Taken before any check of whether a drug is controlled
 * that decides a write (who may prescribe, give, take back or write it off,
 * and whether a witness is needed), so the check and what is written after it
 * agree (brixa-api #56 review). A stock item's unit needs none: its trigger
 * checks the list again as it writes.
 */
export async function holdControlledList(tx: AppDb): Promise<void> {
  await tx.execute(sql`LOCK TABLE ${stockMovements} IN ROW EXCLUSIVE MODE`);
}

export type WitnessRefusal = "witness_needed" | "witness_is_actor" | "witness_not_found";

/** What each refusal of a witness says, for each desk's own error. */
export const WITNESS_MESSAGES: Record<WitnessRefusal, string> = {
  witness_needed: "A controlled drug is witnessed: choose who saw it",
  witness_is_actor: "The witness is someone other than you",
  witness_not_found: "The witness is not a member of staff here",
};

/**
 * Who saw a controlled drug handed over, counted or written off (gap 46,
 * board 20): another active member here, chosen from the staff, named and
 * not asked to sign in. Needed when the drug is controlled, kept when given.
 * Answers the witness's membership, or why it is refused.
 */
export async function witnessFor(tx: AppDb, witnessId: string | null | undefined, needed: boolean, actor: { membershipId: string }): Promise<{ witnessId: string | null } | { refusal: WitnessRefusal }> {
  if (!witnessId)
    return needed ? { refusal: "witness_needed" } : { witnessId: null };
  const id = witnessId.toLowerCase();
  if (id === actor.membershipId)
    return { refusal: "witness_is_actor" };
  const [member] = await tx.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.id, id), eq(memberships.isActive, true))).for("share").limit(1);
  return member ? { witnessId: id } : { refusal: "witness_not_found" };
}

export type ControlledDrugErrorCode = "drug_not_found" | "already_controlled" | "two_units";

export class ControlledDrugError extends Error {
  constructor(readonly code: ControlledDrugErrorCode, options?: ErrorOptions) {
    super({
      drug_not_found: "No such drug in the catalogue",
      already_controlled: "That drug is already controlled here",
      two_units: "That drug is stocked here in two base units; give its stock items one unit first",
    }[code], options);
    this.name = "ControlledDrugError";
  }
}

export interface ControlledDrug {
  code: string;
  genericName: string;
  strength: string;
  form: string;
  /** Its national schedule; null for a drug added here. */
  schedule: "I" | "II" | "III" | "IV" | null;
  /** When and by whom it was added here; null for a scheduled drug. */
  addedAt: Date | null;
  addedByName: string | null;
  /** Each store with a register page for it, by name, with the balance on its last line. */
  stores: { storeId: string; storeName: string; balance: number }[];
}

/**
 * The drugs controlled here that the facility has to do with: every drug it
 * added, and every scheduled one it stocks or has a register page for, by
 * name. Not patient data, so not audited.
 */
export async function listControlledDrugs(tx: AppDb): Promise<ControlledDrug[]> {
  const drugs = await tx
    .select({
      code: drugCatalogue.code,
      genericName: drugCatalogue.genericName,
      strength: drugCatalogue.strength,
      form: drugCatalogue.form,
      schedule: drugCatalogue.controlledSchedule,
      addedAt: facilityControlledDrugs.addedAt,
      addedByName: user.name,
    })
    .from(drugCatalogue)
    .leftJoin(facilityControlledDrugs, eq(facilityControlledDrugs.drugCode, drugCatalogue.code))
    .leftJoin(memberships, eq(memberships.id, facilityControlledDrugs.addedBy))
    .leftJoin(user, eq(user.id, memberships.userId))
    .where(or(
      isNotNull(facilityControlledDrugs.id),
      and(isNotNull(drugCatalogue.controlledSchedule), or(
        exists(tx.select({ id: stockItems.id }).from(stockItems).where(eq(stockItems.drugCode, drugCatalogue.code))),
        exists(tx.select({ id: controlledDrugRegister.id }).from(controlledDrugRegister).where(eq(controlledDrugRegister.drugCode, drugCatalogue.code))),
      )),
    ))
    .orderBy(asc(drugCatalogue.genericName), asc(drugCatalogue.strength), asc(drugCatalogue.code));
  if (drugs.length === 0)
    return [];

  const pages = await tx
    .selectDistinctOn([controlledDrugRegister.drugCode, controlledDrugRegister.storeId], {
      drugCode: controlledDrugRegister.drugCode,
      storeId: controlledDrugRegister.storeId,
      storeName: stores.name,
      balance: controlledDrugRegister.balance,
    })
    .from(controlledDrugRegister)
    .innerJoin(stores, eq(stores.id, controlledDrugRegister.storeId))
    .orderBy(controlledDrugRegister.drugCode, controlledDrugRegister.storeId, desc(controlledDrugRegister.entry));
  return drugs.map(d => ({
    ...d,
    addedByName: d.addedAt === null ? null : d.addedByName,
    stores: pages
      .filter(p => p.drugCode === d.code)
      .map(({ storeId, storeName, balance }) => ({ storeId, storeName, balance }))
      .sort((a, b) => a.storeName.localeCompare(b.storeName) || a.storeId.localeCompare(b.storeId)),
  }));
}

/**
 * Adds a drug no schedule lists to the facility's controlled list, for good.
 * A trigger brings what each store holds of it into the register, with the
 * stock held still meanwhile, and refuses a drug counted here in two units.
 */
export async function addControlledDrug(tx: AppDb, facilityId: string, code: string, actor: PatientActor): Promise<ControlledDrug> {
  const drugCode = code.toUpperCase();
  const [drug] = await tx
    .select({ code: drugCatalogue.code, genericName: drugCatalogue.genericName, schedule: drugCatalogue.controlledSchedule, retiredAt: drugCatalogue.retiredAt })
    .from(drugCatalogue)
    .where(eq(drugCatalogue.code, drugCode))
    .limit(1);
  if (!drug || drug.retiredAt)
    throw new ControlledDrugError("drug_not_found");
  if (drug.schedule)
    throw new ControlledDrugError("already_controlled");

  let added: { id: string };
  try {
    [added] = await tx.insert(facilityControlledDrugs).values({ facilityId, drugCode: drug.code, addedBy: actor.membershipId }).returning({ id: facilityControlledDrugs.id });
  }
  catch (err) {
    if (isUniqueViolation(err))
      throw new ControlledDrugError("already_controlled", { cause: err });
    if (pgConstraintName(err) === "stock_items_one_unit_per_drug")
      throw new ControlledDrugError("two_units", { cause: err });
    throw err;
  }
  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "controlled_drug.added",
    entityType: "facility_controlled_drug",
    entityId: added.id,
    summary: `Added ${drug.code} ${drug.genericName} to the controlled-drug list`,
    detail: { drugCode: drug.code },
  });
  return (await listControlledDrugs(tx)).find(d => d.code === drug.code)!;
}
