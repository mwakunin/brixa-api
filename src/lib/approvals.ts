import { sql } from "drizzle-orm";

import type { AppDb } from "@/db";
import type { RejectionReason } from "@/db/schema";

import type { PatientActor } from "./patients";
import type { StandInRole } from "./stand-ins";

import { recordAudit } from "./audit";
import { startOfBusinessDay } from "./dates";
import { memberNames, nameIn } from "./member-names";
import { reversalWords } from "./payment-reversals";

/**
 * Approvals (gap 32, decided in the second walkthrough): one list of every
 * request a person may decide, by role or as a stand-in (gap 47), each
 * naming who asked and the patient where there is one; and what was decided
 * since a day, by whom, so the in-charge looks back over the days away.
 */
export const APPROVAL_TYPES = [
  "waiver",
  "credit_note",
  "write_off",
  "adjustment_reversal",
  "refund",
  "payment_reversal",
  "price_change",
  "stock_adjustment",
  "break_glass",
] as const;

export type ApprovalType = (typeof APPROVAL_TYPES)[number];

/** A break-glass is reviewed, not approved. */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "reviewed";

export interface Approval {
  type: ApprovalType;
  id: string;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: Date;
  /** The patient it is about; none for prices, stock, or a payer's bill. */
  patient: { id: string; name: string; opNumber: string | null } | null;
  /** What it is worth: the adjustment, refund or payment; a stock adjustment's value, signed. */
  amountCents: number | null;
  /** What it is on: the bill's or credit note's number, the receipt's, the price list's name, the store's. */
  reference: string | null;
  reason: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: Date | null;
  /** Whose role the decider stood in for, when they did. */
  standingIn: StandInRole | null;
  rejectionReason: RejectionReason | null;
  rejectionNote: string | null;
}

interface ApprovalRow extends Record<string, unknown> {
  type: ApprovalType;
  id: string;
  requested_by: string;
  /** Rows read as JSON carry instants as text. */
  requested_at: string;
  patient_id: string | null;
  given_name: string | null;
  middle_names: string | null;
  family_name: string | null;
  op_number: string | null;
  amount_cents: string | number | null;
  reference: string | null;
  reason: string;
  reversal_note: string | null;
  status: ApprovalStatus | "withdrawn";
  decided_by: string | null;
  decided_at: string | null;
  stand_in_id: string | null;
  stood_in_for: StandInRole | null;
  rejection_reason: RejectionReason | null;
  rejection_note: string | null;
  /** Who took the payment, for a payment reversal: never its decider. */
  received_by: string | null;
}

/** The one statement's one row: what waits (a page), how many wait of each type, and what was decided. */
interface ListRow extends Record<string, unknown> {
  waiting: ApprovalRow[];
  waiting_by_type: Record<string, number>;
  decided: ApprovalRow[];
}

/**
 * Every request, of every type, in one shape. A credit note, waiver or
 * write-off is typed by its kind; a reversal names the credit note it would
 * undo, or the bill. Each finds the stand-in who decided it by its own column.
 */
const REQUESTS = sql`
  SELECT a.kind AS type, a.id, a.requested_by, a.requested_at, ac.patient_id, a.amount_cents,
    d.number AS reference, a.reason, NULL AS reversal_note, a.status, a.decided_by, a.decided_at,
    a.rejection_reason, a.rejection_note, NULL::uuid AS received_by, sa.stand_in_id
  FROM invoice_adjustments a
  JOIN invoices i ON i.id = a.invoice_id
  JOIN accounts ac ON ac.id = i.account_id
  LEFT JOIN documents d ON d.id = i.document_id
  LEFT JOIN stand_in_acts sa ON sa.invoice_adjustment_id = a.id
  UNION ALL
  SELECT 'adjustment_reversal', r.id, r.requested_by, r.requested_at, ac.patient_id, a.amount_cents,
    coalesce(cn.number, d.number), r.reason, NULL, r.status, r.decided_by, r.decided_at,
    r.rejection_reason, r.rejection_note, NULL, sa.stand_in_id
  FROM adjustment_reversals r
  JOIN invoice_adjustments a ON a.id = r.adjustment_id
  JOIN invoices i ON i.id = a.invoice_id
  JOIN accounts ac ON ac.id = i.account_id
  LEFT JOIN documents d ON d.id = i.document_id
  LEFT JOIN documents cn ON cn.id = a.document_id
  LEFT JOIN stand_in_acts sa ON sa.adjustment_reversal_id = r.id
  UNION ALL
  SELECT 'refund', f.id, f.requested_by, f.requested_at, ac.patient_id, f.amount_cents,
    rc.number, f.reason, NULL, f.status, f.decided_by, f.decided_at,
    f.rejection_reason, f.rejection_note, NULL, sa.stand_in_id
  FROM refunds f
  JOIN payments p ON p.id = f.payment_id
  JOIN documents rc ON rc.id = p.document_id
  JOIN accounts ac ON ac.id = f.account_id
  LEFT JOIN stand_in_acts sa ON sa.refund_id = f.id
  UNION ALL
  SELECT 'payment_reversal', q.id, q.requested_by, q.requested_at, ac.patient_id, p.amount_cents,
    rc.number, q.reason, q.note, q.status, q.decided_by, q.decided_at,
    q.rejection_reason, q.rejection_note, p.received_by, sa.stand_in_id
  FROM payment_reversals q
  JOIN payments p ON p.id = q.payment_id
  JOIN documents rc ON rc.id = p.document_id
  JOIN accounts ac ON ac.id = p.account_id
  LEFT JOIN stand_in_acts sa ON sa.payment_reversal_id = q.id
  UNION ALL
  SELECT 'price_change', c.id, c.requested_by, c.requested_at, NULL, NULL,
    pl.name, c.reason, NULL, c.status, c.decided_by, c.decided_at,
    c.rejection_reason, c.rejection_note, NULL, sa.stand_in_id
  FROM price_changes c
  JOIN price_lists pl ON pl.id = c.price_list_id
  LEFT JOIN stand_in_acts sa ON sa.price_change_id = c.id
  UNION ALL
  SELECT 'stock_adjustment', s.id, s.requested_by, s.requested_at, NULL,
    (SELECT sum(l.value_cents) FROM stock_adjustment_lines l WHERE l.adjustment_id = s.id),
    -- Its kind in words, then the asker's own words, needed for other alone (board 14).
    st.name, CASE s.kind WHEN 'expired' THEN 'Expired' WHEN 'damaged' THEN 'Damaged' WHEN 'lost' THEN 'Lost'
      WHEN 'found' THEN 'Found' WHEN 'correction' THEN 'Correction' ELSE 'Other' END || coalesce(': ' || s.reason, ''), NULL, s.status, s.decided_by, s.decided_at,
    s.rejection_reason, s.rejection_note, NULL, sa.stand_in_id
  FROM stock_adjustments s
  JOIN stores st ON st.id = s.store_id
  LEFT JOIN stand_in_acts sa ON sa.stock_adjustment_id = s.id
  UNION ALL
  SELECT 'break_glass', g.id, g.granted_to, g.granted_at, g.patient_id, NULL,
    NULL, g.reason, NULL, CASE WHEN g.reviewed_at IS NULL THEN 'pending' ELSE 'reviewed' END, g.reviewed_by, g.reviewed_at,
    NULL, NULL, NULL, sa.stand_in_id
  FROM break_glass_grants g
  LEFT JOIN stand_in_acts sa ON sa.break_glass_grant_id = g.id
`;

function shown(rows: ApprovalRow[], names: Map<string, string>): Approval[] {
  return rows.map(r => ({
    type: r.type,
    id: r.id,
    requestedBy: r.requested_by,
    requestedByName: nameIn(names, r.requested_by),
    requestedAt: new Date(r.requested_at),
    patient: r.patient_id
      ? { id: r.patient_id, name: [r.given_name, r.middle_names, r.family_name].filter(Boolean).join(" "), opNumber: r.op_number }
      : null,
    amountCents: r.amount_cents === null ? null : Number(r.amount_cents),
    reference: r.reference,
    reason: r.type === "payment_reversal" ? reversalWords(r.reason as Parameters<typeof reversalWords>[0], r.reversal_note) : r.reason,
    status: r.status as ApprovalStatus,
    decidedBy: r.decided_by,
    decidedByName: nameIn(names, r.decided_by),
    decidedAt: r.decided_at === null ? null : new Date(r.decided_at),
    standingIn: r.stood_in_for,
    rejectionReason: r.rejection_reason,
    rejectionNote: r.rejection_note,
  }));
}

/** What waits, a page at a time: more than an in-charge decides in a week. */
export const WAITING_PAGE = 200;

/** What was decided since the day asked for, at most. */
const DECIDED_LIMIT = 200;

/**
 * What waits for this person, newest first, a page from `offset`, with how
 * many wait of each type in all; and what was decided from `decidedSince` (a
 * Kenyan day) on, latest first, 200 at most: of the types they may decide.
 * Never their own request, a payment they took, or a break-glass of their
 * own, in what waits. One statement, so the page, the counts and the
 * decisions agree. Audited.
 */
export async function listApprovals(
  tx: AppDb,
  facilityId: string,
  types: readonly ApprovalType[],
  decidedSince: string,
  offset: number,
  actor: PatientActor,
): Promise<{ waiting: Approval[]; waitingByType: Map<ApprovalType, number>; decided: Approval[] }> {
  if (types.length === 0)
    return { waiting: [], waitingByType: new Map(), decided: [] };
  const me = actor.membershipId;
  const since = startOfBusinessDay(decidedSince).toISOString();
  // Only what waits, or was decided since, is joined to its patient: the
  // filter reaches each request table before the joins.
  const { rows: [row] } = await tx.execute<ListRow>(sql`
    WITH requests AS (
      SELECT u.*, pt.given_name, pt.middle_names, pt.family_name, pn.number AS op_number, si.for_role AS stood_in_for
      FROM (${REQUESTS}) u
      LEFT JOIN patients pt ON pt.id = u.patient_id
      LEFT JOIN patient_numbers pn ON pn.patient_id = pt.id AND pn.kind = 'outpatient'
      LEFT JOIN stand_ins si ON si.id = u.stand_in_id
      WHERE u.type IN (${sql.join(types.map(t => sql`${t}`), sql`, `)})
        AND (u.status = 'pending' OR (u.status IN ('approved', 'rejected', 'reviewed') AND u.decided_at >= ${since}::timestamptz))
    ),
    pending AS (
      SELECT * FROM requests r
      WHERE r.status = 'pending' AND r.requested_by <> ${me}::uuid AND r.received_by IS DISTINCT FROM ${me}::uuid
    )
    SELECT
      (SELECT coalesce(json_agg(w ORDER BY w.requested_at DESC, w.id DESC), '[]')
        FROM (SELECT * FROM pending ORDER BY requested_at DESC, id DESC LIMIT ${WAITING_PAGE} OFFSET ${offset}) w) AS waiting,
      (SELECT coalesce(json_object_agg(c.type, c.n), '{}')
        FROM (SELECT type, count(*) AS n FROM pending GROUP BY type) c) AS waiting_by_type,
      (SELECT coalesce(json_agg(d ORDER BY d.decided_at DESC, d.id DESC), '[]')
        FROM (SELECT * FROM requests
          WHERE status <> 'pending'
          ORDER BY decided_at DESC, id DESC LIMIT ${DECIDED_LIMIT}) d) AS decided
  `);
  const names = await memberNames(tx, [...row.waiting, ...row.decided].flatMap(r => [r.requested_by, r.decided_by]));
  const waitingByType = new Map(types.map(type => [type, Number(row.waiting_by_type[type] ?? 0)]));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "approval.listed",
    entityType: "facility",
    entityId: facilityId,
    summary: `Listed approvals (${row.waiting.length} waiting from ${offset}, ${row.decided.length} decided since ${decidedSince})`,
    detail: { types, decidedSince, offset },
  });

  return { waiting: shown(row.waiting, names), waitingByType, decided: shown(row.decided, names) };
}
