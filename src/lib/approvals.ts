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
  /** Raw rows carry instants as text. */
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
  stood_in_for: StandInRole | null;
  rejection_reason: RejectionReason | null;
  rejection_note: string | null;
  /** Who took the payment, for a payment reversal: never its decider. */
  received_by: string | null;
}

/**
 * Every request, of every type, in one shape. A credit note, waiver or
 * write-off is typed by its kind; a reversal names the credit note it would
 * undo, or the bill.
 */
const REQUESTS = sql`
  SELECT a.kind AS type, a.id, a.requested_by, a.requested_at, ac.patient_id, a.amount_cents,
    d.number AS reference, a.reason, NULL AS reversal_note, a.status, a.decided_by, a.decided_at,
    a.rejection_reason, a.rejection_note, NULL::uuid AS received_by
  FROM invoice_adjustments a
  JOIN invoices i ON i.id = a.invoice_id
  JOIN accounts ac ON ac.id = i.account_id
  LEFT JOIN documents d ON d.id = i.document_id
  UNION ALL
  SELECT 'adjustment_reversal', r.id, r.requested_by, r.requested_at, ac.patient_id, a.amount_cents,
    coalesce(cn.number, d.number), r.reason, NULL, r.status, r.decided_by, r.decided_at,
    r.rejection_reason, r.rejection_note, NULL
  FROM adjustment_reversals r
  JOIN invoice_adjustments a ON a.id = r.adjustment_id
  JOIN invoices i ON i.id = a.invoice_id
  JOIN accounts ac ON ac.id = i.account_id
  LEFT JOIN documents d ON d.id = i.document_id
  LEFT JOIN documents cn ON cn.id = a.document_id
  UNION ALL
  SELECT 'refund', f.id, f.requested_by, f.requested_at, ac.patient_id, f.amount_cents,
    rc.number, f.reason, NULL, f.status, f.decided_by, f.decided_at,
    f.rejection_reason, f.rejection_note, NULL
  FROM refunds f
  JOIN payments p ON p.id = f.payment_id
  JOIN documents rc ON rc.id = p.document_id
  JOIN accounts ac ON ac.id = f.account_id
  UNION ALL
  SELECT 'payment_reversal', q.id, q.requested_by, q.requested_at, ac.patient_id, p.amount_cents,
    rc.number, q.reason, q.note, q.status, q.decided_by, q.decided_at,
    q.rejection_reason, q.rejection_note, p.received_by
  FROM payment_reversals q
  JOIN payments p ON p.id = q.payment_id
  JOIN documents rc ON rc.id = p.document_id
  JOIN accounts ac ON ac.id = p.account_id
  UNION ALL
  SELECT 'price_change', c.id, c.requested_by, c.requested_at, NULL, NULL,
    pl.name, c.reason, NULL, c.status, c.decided_by, c.decided_at,
    c.rejection_reason, c.rejection_note, NULL
  FROM price_changes c
  JOIN price_lists pl ON pl.id = c.price_list_id
  UNION ALL
  SELECT 'stock_adjustment', s.id, s.requested_by, s.requested_at, NULL,
    (SELECT sum(l.value_cents) FROM stock_adjustment_lines l WHERE l.adjustment_id = s.id),
    st.name, s.reason, NULL, s.status, s.decided_by, s.decided_at,
    s.rejection_reason, s.rejection_note, NULL
  FROM stock_adjustments s
  JOIN stores st ON st.id = s.store_id
  UNION ALL
  SELECT 'break_glass', g.id, g.granted_to, g.granted_at, g.patient_id, NULL,
    NULL, g.reason, NULL, CASE WHEN g.reviewed_at IS NULL THEN 'pending' ELSE 'reviewed' END, g.reviewed_by, g.reviewed_at,
    NULL, NULL, NULL
  FROM break_glass_grants g
`;

async function approvalRows(tx: AppDb, types: readonly ApprovalType[], where: ReturnType<typeof sql>, order: ReturnType<typeof sql>): Promise<ApprovalRow[]> {
  if (types.length === 0)
    return [];
  const { rows } = await tx.execute<ApprovalRow>(sql`
    SELECT u.*, pt.given_name, pt.middle_names, pt.family_name, pn.number AS op_number, si.for_role AS stood_in_for
    FROM (${REQUESTS}) u
    LEFT JOIN patients pt ON pt.id = u.patient_id
    LEFT JOIN patient_numbers pn ON pn.patient_id = pt.id AND pn.kind = 'outpatient'
    LEFT JOIN stand_in_acts sa ON sa.entity_id = u.id
    LEFT JOIN stand_ins si ON si.id = sa.stand_in_id
    WHERE u.type IN (${sql.join(types.map(t => sql`${t}`), sql`, `)}) AND ${where}
    ${order}
  `);
  return rows;
}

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

/**
 * What waits for this person, newest first, and what was decided from
 * `decidedSince` (a Kenyan day) on, latest first, 200 at most: of the types
 * they may decide. Never their own request, a payment they took, or a
 * break-glass of their own, in what waits. Audited.
 */
export async function listApprovals(
  tx: AppDb,
  facilityId: string,
  types: readonly ApprovalType[],
  decidedSince: string,
  actor: PatientActor,
): Promise<{ waiting: Approval[]; decided: Approval[] }> {
  const me = actor.membershipId;
  const waitingRows = await approvalRows(
    tx,
    types,
    sql`u.status = 'pending' AND u.requested_by <> ${me}::uuid AND u.received_by IS DISTINCT FROM ${me}::uuid`,
    sql`ORDER BY u.requested_at DESC, u.id DESC`,
  );
  const decidedRows = await approvalRows(
    tx,
    types,
    sql`u.status IN ('approved', 'rejected', 'reviewed') AND u.decided_at >= ${startOfBusinessDay(decidedSince).toISOString()}::timestamptz`,
    sql`ORDER BY u.decided_at DESC, u.id DESC LIMIT 200`,
  );
  const names = await memberNames(tx, [...waitingRows, ...decidedRows].flatMap(r => [r.requested_by, r.decided_by]));

  await recordAudit(tx, {
    facilityId,
    actorId: actor.userId,
    action: "approval.listed",
    entityType: "facility",
    entityId: facilityId,
    summary: `Listed approvals (${waitingRows.length} waiting, ${decidedRows.length} decided since ${decidedSince})`,
    detail: { types, decidedSince },
  });

  return { waiting: shown(waitingRows, names), decided: shown(decidedRows, names) };
}
