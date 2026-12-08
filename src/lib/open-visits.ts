import { sql } from "drizzle-orm";

import type { AppDb } from "@/db";

import type { PatientActor } from "./patients";
import type { LiveEntry } from "./queues";

import { recordAudit } from "./audit";
import { moneyDueSql } from "./cashier";

/**
 * Where an open outpatient visit stands (gap 44, decided 2026-12-08): the
 * front desk's list at closing, the patient marked as having left, and the
 * visit closing by itself 24 hours after it opened all read it here, so
 * "nothing left to do" means one thing.
 */

/** How long a visit with nothing left to do stays open before closing by itself. */
export const AUTO_CLOSE_AFTER_MS = 24 * 60 * 60 * 1000;

/** What the visit still waits for, by kind; never which test or medicine, which may be private. */
export interface Unfinished {
  testsToCollect: number;
  resultsToCome: number;
  medicinesToGive: number;
  servicesToDo: number;
}

/**
 * `unfinished`: the patient is being seen, work is unfinished or money is
 * owed, and it never closes by itself. `waiting`: the patient waits in a
 * queue, nobody has called them in there, and nothing else is left.
 * `nothing_left`: in no queue, and nothing is left.
 */
export type VisitState = "unfinished" | "waiting" | "nothing_left";

export interface VisitStanding {
  queue: LiveEntry | null;
  /** When the patient was last seen at a desk or tested; null if never. */
  seenAt: Date | null;
  unfinished: Unfinished;
  /**
   * What the patient owes on the visit, as the cashier's list counts it,
   * less a fee of the clinic they wait at that no bill asks for yet: marking
   * them as having left cancels it.
   */
  owedCents: number;
  state: VisitState;
}

interface StandingRow extends Record<string, unknown> {
  id: string;
  tests_to_collect: string;
  results_to_come: string;
  medicines_to_give: string;
  services_to_do: string;
  seen_at: Date | string | null;
  waiting_fee_cents: string;
  due_cents: string;
  /** The live queue entry, built as JSON, so its instants are text. */
  live: { entryId: string; servicePointId: string; servicePointName: string; status: LiveEntry["status"]; joinedAt: string; servingAt: string | null } | null;
}

/** Visits read in one statement: each is named twice, far below Postgres's 65,535 parameters. */
const STANDING_BATCH = 1000;

/**
 * Where each of these open visits stands, read under whatever locks the
 * caller holds, a thousand at a time. A visit's queue, work, fee and what is
 * due are read in one statement, so they agree.
 */
export async function standingOf(tx: AppDb, encounterIds: string[]): Promise<Map<string, VisitStanding>> {
  const standing = new Map<string, VisitStanding>();
  for (let i = 0; i < encounterIds.length; i += STANDING_BATCH) {
    for (const [id, s] of await standingOfBatch(tx, encounterIds.slice(i, i + STANDING_BATCH)))
      standing.set(id, s);
  }
  return standing;
}

async function standingOfBatch(tx: AppDb, encounterIds: string[]): Promise<Map<string, VisitStanding>> {
  const { rows } = await tx.execute<StandingRow>(sql`
    SELECT e.id,
      count(i.id) FILTER (WHERE i.lab_test_id IS NOT NULL AND i.status = 'ordered') AS tests_to_collect,
      count(i.id) FILTER (WHERE i.lab_test_id IS NOT NULL AND i.status = 'done' AND NOT EXISTS (
        SELECT 1 FROM lab_results r WHERE r.order_item_id = i.id AND r.status IN ('released', 'verified'))) AS results_to_come,
      count(i.id) FILTER (WHERE i.drug_code IS NOT NULL AND i.status = 'ordered') AS medicines_to_give,
      count(i.id) FILTER (WHERE i.billable_item_id IS NOT NULL AND i.status = 'ordered') AS services_to_do,
      greatest(
        (SELECT max(q.serving_at) FROM queue_entries q WHERE q.encounter_id = e.id AND q.status = 'done'),
        max(i.done_at)
      ) AS seen_at,
      (SELECT coalesce(sum(c.amount_cents), 0) FROM charges c
        JOIN queue_entries q ON q.id = c.queue_entry_id AND q.status = 'waiting'
        WHERE c.encounter_id = e.id AND c.cancelled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM charge_assignments ca
            JOIN invoice_lines il ON il.id = ca.invoice_line_id
            JOIN invoices v ON v.id = il.invoice_id
            WHERE ca.charge_id = c.id AND v.status <> 'void')) AS waiting_fee_cents,
      coalesce(due.cents, 0) AS due_cents,
      (SELECT json_build_object('entryId', q.id, 'servicePointId', q.service_point_id, 'servicePointName', sp.name,
          'status', q.status, 'joinedAt', q.joined_at, 'servingAt', q.serving_at)
        FROM queue_entries q JOIN service_points sp ON sp.id = q.service_point_id
        WHERE q.encounter_id = e.id AND q.status IN ('waiting', 'serving')
        LIMIT 1) AS live
    FROM encounters e
    LEFT JOIN (${moneyDueSql(encounterIds)}) due ON due.encounter_id = e.id
    LEFT JOIN orders o ON o.encounter_id = e.id
    LEFT JOIN order_items i ON i.order_id = o.id
    WHERE e.id IN (${sql.join(encounterIds.map(id => sql`${id}::uuid`), sql`, `)})
    GROUP BY e.id, due.cents
  `);
  return new Map(rows.map((r) => {
    const unfinished = {
      testsToCollect: Number(r.tests_to_collect),
      resultsToCome: Number(r.results_to_come),
      medicinesToGive: Number(r.medicines_to_give),
      servicesToDo: Number(r.services_to_do),
    };
    const queue = r.live && { ...r.live, joinedAt: new Date(r.live.joinedAt), servingAt: r.live.servingAt === null ? null : new Date(r.live.servingAt) };
    const owedCents = Math.max(Number(r.due_cents) - Number(r.waiting_fee_cents), 0);
    const state: VisitState = queue?.status === "serving" || owedCents > 0 || Object.values(unfinished).some(n => n > 0)
      ? "unfinished"
      : queue ? "waiting" : "nothing_left";
    return [r.id, { queue, seenAt: r.seen_at === null ? null : new Date(r.seen_at), unfinished, owedCents, state }];
  }));
}

/** When a visit in this state closes by itself, if it does. */
export function closesAt(state: VisitState, startedAt: Date): Date | null {
  return state === "unfinished" ? null : new Date(startedAt.getTime() + AUTO_CLOSE_AFTER_MS);
}

/** A page: more than a Level 4 outpatient department has open at closing. */
const OPEN_LIMIT = 200;

export interface OpenVisit extends VisitStanding {
  encounterId: string;
  startedAt: Date;
  patient: { id: string; name: string; opNumber: string | null };
  closesAt: Date | null;
}

interface OpenRow extends Record<string, unknown> {
  id: string;
  started_at: Date | string;
  patient_id: string;
  given_name: string;
  middle_names: string | null;
  family_name: string;
  op_number: string | null;
}

/**
 * Every open outpatient visit, from any day, oldest first, a page of 200 at
 * a time, with where it stands: the front desk's list at closing. Audited,
 * as it names patients and where they are.
 */
export async function listOpenVisits(tx: AppDb, facilityId: string, actor: PatientActor, offset = 0): Promise<OpenVisit[]> {
  const { rows } = await tx.execute<OpenRow>(sql`
    SELECT e.id, e.started_at, p.id AS patient_id, p.given_name, p.middle_names, p.family_name, pn.number AS op_number
    FROM encounters e
    JOIN patients p ON p.id = e.patient_id
    LEFT JOIN patient_numbers pn ON pn.patient_id = p.id AND pn.kind = 'outpatient'
    WHERE e.status = 'open' AND e.kind = 'opd'
    ORDER BY e.started_at, e.id
    LIMIT ${OPEN_LIMIT} OFFSET ${offset}
  `);
  const standing = await standingOf(tx, rows.map(r => r.id));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "encounter.open_listed",
    entityType: "facility",
    entityId: facilityId,
    summary: `Listed the visits still open (${rows.length}${offset ? `, from ${offset + 1}` : ""})`,
  });

  return rows.map((r) => {
    const startedAt = new Date(r.started_at);
    const stands = standing.get(r.id)!;
    return {
      encounterId: r.id,
      startedAt,
      patient: {
        id: r.patient_id,
        name: [r.given_name, r.middle_names, r.family_name].filter(Boolean).join(" "),
        opNumber: r.op_number,
      },
      ...stands,
      closesAt: closesAt(stands.state, startedAt),
    };
  });
}
