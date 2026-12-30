import type { HasDefault, NotNull, SQL } from "drizzle-orm";
import type { AnyPgColumn, CheckBuilder, PgTableExtraConfigValue, PgTimestampBuilderInitial } from "drizzle-orm/pg-core";
import type { Buffer } from "node:buffer";

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { DocumentContent } from "@/lib/document-content";

import { CLINICAL_ROLES, LICENCE_NUMBER_PATTERN, PROFESSIONS } from "@/lib/professions";
import { VITAL_SIGNS } from "@/lib/vital-signs";

import { account, session, twoFactor, user, verification } from "./auth-schema";

// Re-exported so the rest of the app imports every table from one module,
// without caring that identity tables live in a Better-Auth-generated file.
export { account, session, twoFactor, user, verification };

// One file past the 800-line guideline, deliberately: nearly every table
// reaches others through composite (facility_id, id) foreign keys, the CHECKs
// share helpers and lists, `TENANT_TABLES` must name every tenant table, and
// drizzle-kit generates migrations from this file. Splitting it by domain is
// a refactor of its own, not a side effect of a feature.

// ---------------------------------------------------------------------------
// Shared column builders
// ---------------------------------------------------------------------------

/** A file's bytes, for the few small ones kept in the database. */
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/** Instants are timestamptz (CLAUDE.md rule 14). */
export function createdAt(): HasDefault<NotNull<PgTimestampBuilderInitial<"created_at">>> {
  return timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
}

// `.$onUpdate` is what makes updated_at move; `.defaultNow()` alone freezes it
// at insert time.
export function updatedAt(): HasDefault<HasDefault<NotNull<PgTimestampBuilderInitial<"updated_at">>>> {
  return timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
}

/**
 * A foreign key to the Better Auth user table: `text`, not `uuid`, because
 * Better Auth generates its own string ids.
 */
function userRef(name: string) {
  return text(name);
}

/**
 * Values that may reach DDL through `sql.raw` below. Nothing here is user
 * input, and this keeps it that way: no quote, no statement terminator.
 */
function assertDdlSafe(name: string, values: readonly string[]) {
  for (const value of values) {
    if (!/^[\w.]+$/.test(value))
      throw new Error(`${name}: unexpected value ${JSON.stringify(value)}`);
  }
}

/**
 * A text column restricted to a known set of values (CLAUDE.md rule 15).
 *
 * `.$type<"a" | "b">()` constrains this codebase and nothing else; a seed or a
 * hand-run correction can put any string in a text column, and the failure is
 * silent: the row stops matching filters. `enum-checks.test.ts` cross-checks
 * every such column against one of these.
 *
 * A CHECK rather than a pgEnum because it changes in one ordinary migration.
 * The values are literals, not bind parameters: DDL cannot take `$1`.
 */
export function oneOf(name: string, column: unknown, values: readonly string[]): CheckBuilder {
  assertDdlSafe(name, values);
  const list = values.map(v => `'${v}'`).join(", ");
  return check(name, sql`${column} IN (${sql.raw(list)})`);
}

/**
 * Why a request was rejected (gap 32, `lib/rejections.ts`), kept in its
 * `rejection_reason` and `rejection_note`: set exactly when the request is
 * rejected, a note never blank, and always with `other`. Added NOT VALID
 * (migration 0138): a request rejected before reasons were kept has none.
 */
function rejectionCheck(table: string, t: { status: unknown; rejectionReason: unknown; rejectionNote: unknown }): CheckBuilder {
  return check(
    `${table}_rejection`,
    sql`(${t.status} = 'rejected') = (${t.rejectionReason} IS NOT NULL)
        AND (${t.rejectionNote} IS NULL OR (${t.rejectionReason} IS NOT NULL AND length(btrim(${t.rejectionNote})) > 0))
        AND (${t.rejectionReason} IS DISTINCT FROM 'other' OR ${t.rejectionNote} IS NOT NULL)`,
  );
}

/**
 * A number as an M-Pesa payer might type it, made comparable: uppercased,
 * spaces and separators dropped (`inv-2026 000123` reads as `INV2026000123`).
 * One definition for the matching queries (`lib/mpesa.ts`) and the indexes
 * that serve them: Postgres uses an expression index only for the very same
 * expression.
 */
export function normalisedNumber(column: unknown): SQL {
  return sql`upper(regexp_replace(${column}, '[\\s/\\-_.]', '', 'g'))`;
}

/**
 * An STK callback's checkout id, read from its stored payload. One
 * definition for the early-callback lookups (`lib/mpesa-stk.ts`) and the
 * indexes that serve them, as with `normalisedNumber`.
 */
export function stkCheckoutId(column: unknown): SQL {
  return sql`(${column} #>> '{Body,stkCallback,CheckoutRequestID}')`;
}

/**
 * The array form of `oneOf`: every element of a `text[]` column is a known
 * value. An empty array passes `<@`, so "at least one" is a separate CHECK
 * where it matters.
 */
export function allOf(name: string, column: unknown, values: readonly string[]): CheckBuilder {
  assertDdlSafe(name, values);
  const list = values.map(v => `'${v}'`).join(", ");
  return check(name, sql`${column} <@ ARRAY[${sql.raw(list)}]::text[]`);
}

/** `ARRAY['a', 'b']::text[]` for DDL, from known literals. */
function textArray(name: string, values: readonly string[]) {
  assertDdlSafe(name, values);
  return sql.raw(`ARRAY[${values.map(v => `'${v}'`).join(", ")}]::text[]`);
}

/**
 * Keeps a practising licence in step with the roles it is held for (rule 25),
 * on a membership and on the invitation that will become one:
 *
 *   licence_iff_clinical a licence exactly when a clinical role is held, and
 *                        its profession, number and expiry always together
 *   licence_fits_roles   the licence's profession is that of a role held, so
 *                        it covers other professions' roles only alongside
 *                        one of its own
 *   licence_number_shape as `normaliseLicenceNumber` leaves it
 *
 * Every operand is non-null (`roles` is NOT NULL, and `IS NULL` never is), so
 * no branch can pass by evaluating to NULL.
 */
function licenceChecks(table: string, t: { roles: unknown; licenceProfession: unknown; licenceNumber: unknown; licenceExpiresOn: unknown }) {
  const { roles, licenceProfession, licenceNumber, licenceExpiresOn } = t;
  const fits = Object.entries(PROFESSIONS).map(([profession, p]) => {
    assertDdlSafe(table, [profession]);
    return sql`WHEN ${sql.raw(`'${profession}'`)} THEN ${roles} && ${textArray(table, p.roles)}`;
  });
  return [
    check(
      `${table}_licence_fits_roles`,
      sql`${licenceProfession} IS NULL OR (CASE ${licenceProfession} ${sql.join(fits, sql` `)} ELSE false END)`,
    ),
    check(
      `${table}_licence_iff_clinical`,
      sql`(${roles} && ${textArray(table, CLINICAL_ROLES)}) = (${licenceNumber} IS NOT NULL)
        AND (${licenceNumber} IS NULL) = (${licenceExpiresOn} IS NULL)
        AND (${licenceNumber} IS NULL) = (${licenceProfession} IS NULL)`,
    ),
    check(
      `${table}_licence_number_shape`,
      sql`${licenceNumber} IS NULL OR ${licenceNumber} ~ ${sql.raw(`'${LICENCE_NUMBER_PATTERN}'`)}`,
    ),
  ];
}

// ---------------------------------------------------------------------------
// Tenancy and access (SCHEMA.md §3)
// ---------------------------------------------------------------------------

/**
 * One tenant: one KMHFR facility code, one SHA contract (CLAUDE.md §1).
 *
 * RLS scopes this table by its own primary key, so a tenant reads its own row
 * and nothing else. Creating, listing and suspending facilities happens on the
 * superadmin plane.
 */
export const facilities = pgTable("facilities", {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  /** Kenya Master Health Facility List code. */
  kmhfrCode: text().notNull().unique(),
  /** KEPH level, 1 (community) to 6 (national referral). v1 targets level 4. */
  kephLevel: integer().notNull(),
  county: text(),
  /** Set once SHA contracts the facility. */
  shaContractRef: text(),
  status: text().$type<"active" | "suspended">().notNull(),
  /** E.164 (rule 13): the number a reminder tells patients to call. Set by the facility admin. */
  phone: text(),
  /**
   * One line, as printed under the name at the head of every document it
   * issues, e.g. a P.O. box and town (the staff walkthrough, 2026-11-20). Set
   * by the facility admin.
   */
  address: text(),
  /**
   * The sender name its SMS go out under, once registered with Africa's
   * Talking on the platform's account; null for the account's default. Set
   * on the superadmin plane, since an unregistered one fails every message.
   */
  smsSenderId: text(),
  /**
   * The prefix of the pre-printed numbers given on paper while the system is
   * down, PO0001 onwards (gap 52). The API never issues one: a patient
   * registered on paper is entered with theirs, which becomes their OP number.
   * Chosen at onboarding, unlike the facility's OP and IP prefixes.
   */
  paperNumberPrefix: text().default("PO").notNull(),
  /** The pictures in use, uploaded by the facility admin (`facility_images`); null when there is none. */
  logoId: uuid(),
  letterheadId: uuid(),
  createdAt: createdAt(),
  // The type is named because the two tables refer to each other.
}, (t): PgTableExtraConfigValue[] => [
  // This facility's own pictures (§4, layer 4). Their table comes after, since it names a membership.
  /* eslint-disable ts/no-use-before-define */
  foreignKey({
    name: "facilities_logo_fk",
    columns: [t.id, t.logoId],
    foreignColumns: [facilityImages.facilityId, facilityImages.id] as [AnyPgColumn, AnyPgColumn],
  }),
  foreignKey({
    name: "facilities_letterhead_fk",
    columns: [t.id, t.letterheadId],
    foreignColumns: [facilityImages.facilityId, facilityImages.id] as [AnyPgColumn, AnyPgColumn],
  }),
  /* eslint-enable ts/no-use-before-define */
  // `suspended` is what stops a facility's requests; a status this table does
  // not recognise is a facility that is neither serving nor stopped.
  oneOf("facilities_status_known", t.status, ["active", "suspended"]),
  check("facilities_keph_level_valid", sql`${t.kephLevel} BETWEEN 1 AND 6`),
  check("facilities_phone_e164", sql`${t.phone} IS NULL OR ${t.phone} ~ '^\\+[1-9][0-9]{7,14}$'`),
  check("facilities_address_length", sql`${t.address} IS NULL OR char_length(${t.address}) BETWEEN 1 AND 200`),
  // An alphanumeric sender is at most 11 characters.
  check("facilities_sms_sender_id_shape", sql`${t.smsSenderId} IS NULL OR ${t.smsSenderId} ~ '^[A-Za-z0-9][A-Za-z0-9 ]{0,10}$'`),
  check("facilities_paper_number_prefix_shape", sql`${t.paperNumberPrefix} ~ '^[A-Za-z0-9/-]{1,12}$'`),
]);

/**
 * Who may act at which facility, and as what (CLAUDE.md §4).
 *
 * One row per person per facility, holding a SET of roles: a doctor may also
 * be the facility admin, and a clinical act names one membership (rule 25),
 * not one of several rows for the same person.
 *
 * A member holding a clinical role carries their practising licence: their
 * profession (which names the council), the number and the last day it is
 * valid. Their roles may span professions, a nurse who also dispenses at
 * night, and all of them are exercised under that one licence.
 */
export const memberships = pgTable("memberships", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  userId: userRef("user_id").notNull().references(() => user.id),
  roles: text().array().$type<(
    | "facility_admin"
    | "auditor"
    | "records_clerk"
    | "doctor"
    | "clinical_officer"
    | "nurse"
    | "ward_nurse"
    | "lab_tech"
    | "lab_supervisor"
    | "pharmacist"
    | "pharm_tech"
    | "storekeeper"
    | "cashier"
    | "billing_clerk"
    | "claims_officer"
    | "finance_manager"
  )[]>().notNull(),
  /** The profession the licence is held in, which names its council (`lib/professions.ts`). */
  licenceProfession: text().$type<"medical_practitioner" | "clinical_officer" | "nurse" | "laboratory" | "pharmacy">(),
  /** As the council issued it, normalised by `normaliseLicenceNumber`. */
  licenceNumber: text(),
  /** The last Kenyan day the licence is valid; a clinical act after it is refused. */
  licenceExpiresOn: date({ mode: "string" }),
  isActive: boolean().default(true).notNull(),
  /** When a former member was last let back in, by an invitation; null for one who never left. No grant from before it counts. */
  returnedAt: timestamp({ withTimezone: true }),
  /**
   * The sensitive categories this member works with, set by the facility
   * admin (the HIV clinic's staff: `hiv`). They read records in them without
   * breaking the glass (rule 27; ROADMAP.md P3, 2026-11-15).
   */
  sensitiveCategories: text().array().$type<("hiv" | "mental_health" | "gbv" | "reproductive_health")[]>().default(sql`'{}'::text[]`).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [
  // Also the index for the lookup every tenant request makes.
  unique("memberships_user_id_facility_id_key").on(t.userId, t.facilityId),
  // Composite FK target: a clinical act at one facility cannot name a
  // membership at another (CLAUDE.md §4, layer 4).
  unique("memberships_facility_id_id_key").on(t.facilityId, t.id),
  allOf("memberships_roles_known", t.roles, [
    "facility_admin",
    "auditor",
    "records_clerk",
    "doctor",
    "clinical_officer",
    "nurse",
    "ward_nurse",
    "lab_tech",
    "lab_supervisor",
    "pharmacist",
    "pharm_tech",
    "storekeeper",
    "cashier",
    "billing_clerk",
    "claims_officer",
    "finance_manager",
  ]),
  // A membership with no role passes no guard and fails every one.
  check("memberships_roles_not_empty", sql`cardinality(${t.roles}) > 0`),
  allOf("memberships_sensitive_categories_known", t.sensitiveCategories, ["hiv", "mental_health", "gbv", "reproductive_health"]),
  oneOf("memberships_licence_profession_known", t.licenceProfession, ["medical_practitioner", "clinical_officer", "nurse", "laboratory", "pharmacy"]),
  ...licenceChecks("memberships", t),
]);

/**
 * A facility's logos and letterheads, as drawn afresh from what its admin
 * uploaded (`lib/facility-images.ts`). Never changed or removed: a document
 * names the one it was issued with, and is printed with it again (rule 7).
 */
export const facilityImages = pgTable("facility_images", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references((): AnyPgColumn => facilities.id),
  kind: text().$type<"logo" | "letterhead">().notNull(),
  /** A logo's PNG, a letterhead's JPEG. */
  bytes: bytea().notNull(),
  width: integer().notNull(),
  height: integer().notNull(),
  uploadedBy: uuid().notNull(),
  uploadedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("facility_images_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({
    name: "facility_images_uploaded_by_fk",
    columns: [t.facilityId, t.uploadedBy],
    foreignColumns: [memberships.facilityId, memberships.id] as [AnyPgColumn, AnyPgColumn],
  }),
  oneOf("facility_images_kind_known", t.kind, ["logo", "letterhead"]),
  check("facility_images_size", sql`octet_length(${t.bytes}) BETWEEN 1 AND 5242880 AND ${t.width} > 0 AND ${t.height} > 0`),
]);

/**
 * The actions an audit entry may name: `audit_log.action` references this
 * table instead of carrying a CHECK.
 *
 * A CHECK listing them would be rewritten for every new action, and Postgres
 * re-reads the whole log to validate it while holding a lock that blocks
 * every audit write. A new action is instead one `INSERT INTO audit_actions`
 * in the migration of the change that adds it. `enum-checks.test.ts` keeps
 * the rows equal to the union on `audit_log.action`. Reference data like
 * `icd_codes` (CLAUDE.md rule 1): no facility, read-only to the app role, and
 * written only by migrations.
 */
export const auditActions = pgTable("audit_actions", {
  action: text().primaryKey(),
});

/**
 * Who did what, and who viewed what (CLAUDE.md rule 9).
 *
 * Written inside the same transaction as the action it records, so it commits
 * with the change or not at all. Append-only in the database: the runtime role
 * holds INSERT and SELECT, and a trigger refuses UPDATE and DELETE from every
 * role, the owner included.
 */
export const auditLog = pgTable("audit_log", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** Null for something the system did with nobody asking. */
  actorId: userRef("actor_id").references(() => user.id),
  /*
   * Written inline, not as a named type: `enum-checks.test.ts` reads this
   * file's syntax tree and can only cross-check an inline union against the
   * rows of `audit_actions`, which the foreign key below enforces.
   */
  action: text().$type<
    | "facility.created"
    | "invitation.created"
    | "invitation.revoked"
    | "membership.granted"
    | "membership.roles_changed"
    | "membership.ended"
    | "membership.revoked"
    | "membership.licence_changed"
    | "document.issued"
    | "document.voided"
    | "document.viewed"
    | "document.verified"
    | "patient.registered"
    | "patient.updated"
    | "patient.identifier_added"
    | "patient.identifier_corrected"
    | "patient.contact_added"
    | "patient.contact_updated"
    | "patient.viewed"
    | "patient.searched"
    | "patient.duplicates_shown"
    | "encounter.opened"
    | "encounter.closed"
    | "encounter.open_listed"
    | "encounter.cancelled"
    | "encounter.viewed"
    | "encounter.complaint_recorded"
    | "patient.admitted"
    | "patient.transferred"
    | "patient.discharged"
    | "ward.created"
    | "bed.created"
    | "billable_item.created"
    | "price_change.requested"
    | "price_change.approved"
    | "price_change.rejected"
    | "price_change.withdrawn"
    | "ward.bed_day_item_set"
    | "charge.posted"
    | "charge.accrued"
    | "charge.cancelled"
    | "invoice.drafted"
    | "invoice.finalised"
    | "invoice.voided"
    | "invoice.viewed"
    | "adjustment.requested"
    | "adjustment.approved"
    | "adjustment.rejected"
    | "adjustment.withdrawn"
    | "adjustment.listed"
    | "shift.opened"
    | "shift.closed"
    | "payment.recorded"
    | "payment.reversed"
    | "allocation.recorded"
    | "allocation.reversed"
    | "account.viewed"
    | "payment.viewed"
    | "payment.searched"
    | "payment.reversal_requested"
    | "payment.reversal_rejected"
    | "payment.reversal_withdrawn"
    | "payment.reversals_listed"
    | "payment.reference_allowed"
    | "payment.bank_checked"
    | "payment.bank_payments_listed"
    | "stand_in.named"
    | "stand_in.ended"
    | "approval.listed"
    | "refund.requested"
    | "refund.approved"
    | "refund.rejected"
    | "refund.withdrawn"
    | "refund.paid"
    | "refund.reversed"
    | "refund.listed"
    | "refund.payout_started"
    | "refund.payout_released"
    | "mpesa.settings_changed"
    | "mpesa.received"
    | "mpesa.assigned"
    | "mpesa.rejected"
    | "mpesa.listed"
    | "mpesa.stk_requested"
    | "mpesa.stk_viewed"
    | "mpesa.callback_token_rotated"
    | "mpesa.callback_replayed"
    | "adjustment.reversal_requested"
    | "adjustment.reversed"
    | "adjustment.reversal_rejected"
    | "adjustment.reversal_withdrawn"
    | "adjustment.reversals_listed"
    | "service_point.created"
    | "service_point.updated"
    | "queue.joined"
    | "queue.served"
    | "queue.finished"
    | "queue.removed"
    | "queue.viewed"
    | "charge.captured"
    | "billing.due_listed"
    | "report.takings_viewed"
    | "observation.recorded"
    | "observation.entered_in_error"
    | "allergy.recorded"
    | "allergy.removed"
    | "diagnosis.recorded"
    | "diagnosis.confirmed"
    | "diagnosis.principal_set"
    | "diagnosis.ended"
    | "note.drafted"
    | "note.edited"
    | "note.signed"
    | "note.discarded"
    | "note.addendum_added"
    | "note.entered_in_error"
    | "lab_test.created"
    | "lab_test.updated"
    | "lab_analyte.added"
    | "lab_analyte.updated"
    | "lab_analyte.ranges_set"
    | "order.placed"
    | "order_item.cancelled"
    | "order_item.done"
    | "prescription.issued"
    | "prescription.cancelled"
    | "prescription.allergy_overridden"
    | "specimen.collected"
    | "specimen.received"
    | "specimen.rejected"
    | "lab.worklist_viewed"
    | "lab.specimens_searched"
    | "lab.specimen_viewed"
    | "lab_result.entered"
    | "lab_result.released"
    | "lab_result.verified"
    | "lab_result.reviewed"
    | "lab_result.review_list_viewed"
    | "lab_report.issued"
    | "appointment.booked"
    | "appointment.moved"
    | "appointment.cancelled"
    | "appointment.checked_in"
    | "appointment.listed"
    | "patient.sms_reminders_set"
    | "facility.updated"
    | "patient.break_glass"
    | "patient.record_locked"
    | "patient.record_unlocked"
    | "patient.marked_same_person"
    | "patient.same_person_undone"
    | "patient.same_person_listed"
    | "break_glass.listed"
    | "break_glass.reviewed"
    | "membership.sensitive_access_changed"
    | "note.marked_sensitive"
    | "billable_item.updated"
    | "patient.break_glass_refused"
    | "document.view_refused"
    | "store.created"
    | "store.updated"
    | "stock_item.created"
    | "stock_item.updated"
    | "reorder_levels.set"
    | "goods.received"
    | "stock_batch.reversed"
    | "stock_items.imported"
    | "stock_transfer.requested"
    | "stock_transfer.sent"
    | "stock_transfer.received"
    | "stock_transfer.shortfall_accepted"
    | "stock_transfer.cancelled"
    | "stock_transfer.declined"
    | "dispense.prepared"
    | "dispense.handed_over"
    | "dispense.cancelled"
    | "medicine.not_supplied"
    | "pharmacy.worklist_viewed"
    | "dispense.returned"
    | "dispense_return.approved"
    | "dispense_return.rejected"
    | "stock_adjustment.requested"
    | "stock_adjustment.approved"
    | "stock_adjustment.rejected"
    | "stock_adjustment.withdrawn"
    | "drug.sensitivity_set"
    | "dispense.viewed"
    | "dispense_return.listed"
    | "controlled_register.viewed"
    | "controlled_drug.added"
    | "stock_take.opened"
    | "stock_take.counted"
    | "stock_take.submitted"
    | "stock_take.cancelled"
    | "opening_stock.loaded"
    | "patients.imported"
  >().notNull().references(() => auditActions.action),
  /** What it happened to. Not a foreign key: the log outlives what it names. */
  entityType: text().notNull(),
  entityId: uuid(),
  /** One line a human can read without joining anything. */
  summary: text().notNull(),
  detail: jsonb(),
  at: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  index().on(t.facilityId, t.at),
  index().on(t.facilityId, t.entityType, t.entityId),
]);

// ---------------------------------------------------------------------------
// Signing in (SPEC.md §2, docs/certification/sign-in.md)
// ---------------------------------------------------------------------------

/**
 * Every sign-in, failed attempt, lock and change to how someone signs in,
 * kept as the Digital Health regulations ask (regulation 12): append-only for
 * every role, and kept for 20 years, so nothing ever deletes from it.
 *
 * Global, not a tenant table: a person signs in once, whichever of their
 * facilities they then work in, so there is no facility to file it under.
 * Better Auth's role writes it (lib/sign-in-log.ts) and cannot read it back;
 * the app role cannot touch it at all; Brixa support exports it on the owner
 * connection, for the quarterly review.
 */
export const signInEvents = pgTable("sign_in_events", {
  id: uuid().primaryKey().defaultRandom(),
  at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  event: text().$type<
    | "password_failed"
    | "password_accepted"
    | "signed_in"
    | "code_failed"
    | "locked"
    | "refused_locked"
    | "signed_out"
    | "password_reset"
    | "password_changed"
    | "two_factor_enabled"
    | "two_factor_disabled"
    | "backup_codes_renewed"
    | "two_factor_reset"
    | "log_exported"
    | "email_changed"
    | "superadmin_ended"
  >().notNull(),
  /** Whose sign-in. Null for a password tried on an address with no account, which is never stored. */
  userId: userRef("user_id").references(() => user.id),
  /** Who did it, when not the person: Brixa support resetting their authenticator, or exporting this log. */
  actorId: userRef("actor_id").references(() => user.id),
  /** What was tried, for a sign-in, a failure or a lock. */
  factor: text().$type<"password" | "totp" | "backup_code">(),
  /** Support's stated reason for a reset; the dates an export covered; a superadmin's old and new email, or why they were turned off. */
  note: text(),
  /** As the API's trusted proxies report it (middlewares/rate-limit.ts). */
  ipAddress: text(),
  userAgent: text(),
}, t => [
  index().on(t.at),
  index().on(t.userId, t.at),
  oneOf("sign_in_events_event_known", t.event, ["password_failed", "password_accepted", "signed_in", "code_failed", "locked", "refused_locked", "signed_out", "password_reset", "password_changed", "two_factor_enabled", "two_factor_disabled", "backup_codes_renewed", "two_factor_reset", "log_exported", "email_changed", "superadmin_ended"]),
  oneOf("sign_in_events_factor_known", t.factor, ["password", "totp", "backup_code"]),
  // A reset is support's act on someone else, with a reason; an export is support's, of the whole log.
  check("sign_in_events_reset_by_someone_else", sql`${t.event} <> 'two_factor_reset' OR (${t.userId} IS NOT NULL AND ${t.actorId} IS NOT NULL AND ${t.actorId} <> ${t.userId} AND ${t.note} IS NOT NULL)`),
  check("sign_in_events_export_has_actor", sql`${t.event} <> 'log_exported' OR ${t.actorId} IS NOT NULL`),
]);

// ---------------------------------------------------------------------------
// Number series (SCHEMA.md §6)
// ---------------------------------------------------------------------------

/**
 * How a facility numbers one kind of thing: its prefix, its padding, and
 * whether the count restarts each year or each day.
 *
 * Configuration only. The counts live in `number_series_counters`, one row per
 * period, so a prefix change applies going forward without touching a count,
 * and a new year's count starts without copying the configuration. Kinds are
 * added as the modules that issue them land (SCHEMA.md §6.1); patient numbers
 * are registered when a facility is onboarded.
 */
export const numberSeries = pgTable("number_series", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  kind: text().$type<"outpatient" | "inpatient" | "admission" | "receipt" | "invoice" | "credit_note" | "refund" | "prescription" | "lab_accession" | "lab_report" | "goods_received" | "stock_transfer" | "stock_take" | "disposal_form">().notNull(),
  /** Facility-chosen, e.g. `OP`. Applies to numbers issued from now on. */
  prefix: text().notNull(),
  /** Zero-padded width: 4 gives OP0001. A number grows past it, never truncates. */
  padding: integer().default(4).notNull(),
  resetPeriod: text().$type<"never" | "yearly" | "daily">().notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [
  unique("number_series_facility_id_kind_key").on(t.facilityId, t.kind),
  unique("number_series_facility_id_id_key").on(t.facilityId, t.id),
  oneOf("number_series_kind_known", t.kind, ["outpatient", "inpatient", "admission", "receipt", "invoice", "credit_note", "refund", "prescription", "lab_accession", "lab_report", "goods_received", "stock_transfer", "stock_take", "disposal_form"]),
  oneOf("number_series_reset_period_known", t.resetPeriod, ["never", "yearly", "daily"]),
  check("number_series_prefix_shape", sql`${t.prefix} ~ '^[A-Za-z0-9/-]{1,12}$'`),
  check("number_series_padding_range", sql`${t.padding} BETWEEN 1 AND 12`),
]);

/**
 * The next value of one series in one period: `all` for a series that never
 * resets, `2026` for a yearly one, `2026-11-03` for a daily one, all computed
 * in Africa/Nairobi (CLAUDE.md rule 26).
 *
 * A counter row rather than a Postgres sequence, because a sequence is not
 * transactional: a rolled-back finalisation would leave a gap in a fiscal
 * series (SCHEMA.md §6). Locking this row serializes issuance per series and
 * period, which is why nothing slow may happen while it is held (rule 18).
 */
export const numberSeriesCounters = pgTable("number_series_counters", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  seriesId: uuid().notNull(),
  periodKey: text().notNull(),
  nextValue: integer().default(1).notNull(),
}, t => [
  unique("number_series_counters_series_id_period_key_key").on(t.seriesId, t.periodKey),
  // Composite, so a counter at one facility cannot drive another's series.
  foreignKey({
    name: "number_series_counters_series_fk",
    columns: [t.facilityId, t.seriesId],
    foreignColumns: [numberSeries.facilityId, numberSeries.id],
  }),
  check("number_series_counters_next_value_positive", sql`${t.nextValue} >= 1`),
  check(
    "number_series_counters_period_key_shape",
    sql`${t.periodKey} ~ '^(all|[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2})$'`,
  ),
]);

// ---------------------------------------------------------------------------
// Repeat-safe writes (decided 2026-11-22)
// ---------------------------------------------------------------------------

/**
 * A write sent with an Idempotency-Key, and the answer it got, so the same
 * write sent again (a retry after a dropped connection) is answered with that
 * answer instead of being done twice (`middlewares/tenant.ts`).
 *
 * Written in the request's own transaction: a write that commits keeps its
 * key and answer, and one refused or failed keeps neither, so its retry runs
 * afresh. A second request with the same key waits on the first's unique
 * entry until it commits. Keys are a person's own at one facility. The
 * nightly close forgets those more than a day old (`jobs/idempotency.ts`).
 *
 * `answer` is the response as sent, which may name a patient: it is kept
 * under the facility's row-level security, as the record it came from.
 */
export const idempotentRequests = pgTable("idempotent_requests", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** Kept no longer than the account: a key's answer goes with it. */
  userId: text().notNull().references(() => user.id, { onDelete: "cascade" }),
  key: text().notNull(),
  /** The method and path, and a hash of the body: the same key for another write is refused. */
  request: text().notNull(),
  bodyHash: text().notNull(),
  /** Null only within the transaction that is doing the write. */
  status: integer(),
  answer: text(),
  contentType: text(),
  createdAt: createdAt(),
}, t => [
  uniqueIndex("idempotent_requests_key").on(t.facilityId, t.userId, t.key),
  index("idempotent_requests_age").on(t.facilityId, t.userId, t.createdAt),
  check("idempotent_requests_key_shape", sql`${t.key} ~ '^[A-Za-z0-9._:-]{8,200}$'`),
]);

// ---------------------------------------------------------------------------
// Outbox (CLAUDE.md rule 18, §7)
// ---------------------------------------------------------------------------

/**
 * An external call to make, written in the same transaction as the business
 * change that needs it, and made only after that transaction commits.
 *
 * It names an operation and a subject id and nothing else: no addresses, no
 * names, no payload (rule 10). The handler re-reads current state, so a call
 * that is no longer wanted (a revoked invitation) is simply skipped. The
 * subject id carries no foreign key, the exception rule 22 lists.
 */
export const outbox = pgTable("outbox", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  operation: text().$type<"invitation.send" | "mpesa.register_urls" | "mpesa.stk_push" | "appointment.remind">().notNull(),
  subjectId: uuid().notNull(),
  status: text().$type<"pending" | "done" | "skipped" | "failed">().default("pending").notNull(),
  attempts: integer().default(0).notNull(),
  /** Not before this instant: the retry backoff, and a claimed job's lease. */
  availableAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /**
   * New on every claim. Only the attempt holding the current one may record
   * an outcome, so an attempt that outlived its lease cannot finish a job a
   * later attempt now holds.
   */
  claimToken: uuid(),
  /** The last failure, for an operator. Never a payload. */
  lastError: text(),
  createdAt: createdAt(),
  completedAt: timestamp({ withTimezone: true }),
}, t => [
  index("outbox_pending_index").on(t.availableAt).where(sql`${t.status} = 'pending'`),
  index().on(t.facilityId, t.operation, t.subjectId),
  oneOf("outbox_operation_known", t.operation, ["invitation.send", "mpesa.register_urls", "mpesa.stk_push", "appointment.remind"]),
  oneOf("outbox_status_known", t.status, ["pending", "done", "skipped", "failed"]),
  check("outbox_attempts_nonnegative", sql`${t.attempts} >= 0`),
]);

// ---------------------------------------------------------------------------
// Invitations (SPEC.md §2: accounts are invite-only)
// ---------------------------------------------------------------------------

/**
 * An offer of a membership, sent to an email address.
 *
 * Accepting it creates the account if there is none, sets its password, and
 * grants the membership with these roles. The link carries a secret token;
 * only its SHA-256 is stored, issued when the email is sent, so a database
 * reader cannot accept someone else's invitation.
 *
 * Expiry is derived from `expires_at`, never a status (rule 17 in spirit):
 * a pending invitation past its expiry is simply expired.
 */
export const invitations = pgTable("invitations", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** Stored lowercased, which is how Better Auth stores `user.email`. */
  email: text().notNull(),
  name: text().notNull(),
  roles: text().array().$type<(
    | "facility_admin"
    | "auditor"
    | "records_clerk"
    | "doctor"
    | "clinical_officer"
    | "nurse"
    | "ward_nurse"
    | "lab_tech"
    | "lab_supervisor"
    | "pharmacist"
    | "pharm_tech"
    | "storekeeper"
    | "cashier"
    | "billing_clerk"
    | "claims_officer"
    | "finance_manager"
  )[]>().notNull(),
  /** The licence the membership will carry, for a clinical role (as on `memberships`). */
  licenceProfession: text().$type<"medical_practitioner" | "clinical_officer" | "nurse" | "laboratory" | "pharmacy">(),
  licenceNumber: text(),
  licenceExpiresOn: date({ mode: "string" }),
  invitedBy: userRef("invited_by").notNull().references(() => user.id),
  status: text().$type<"pending" | "accepted" | "revoked">().default("pending").notNull(),
  tokenHash: text().unique(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  acceptedAt: timestamp({ withTimezone: true }),
  acceptedUserId: userRef("accepted_user_id").references(() => user.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, t => [
  // One open invitation per address per facility.
  uniqueIndex("invitations_one_pending_per_email")
    .on(t.facilityId, t.email)
    .where(sql`${t.status} = 'pending'`),
  unique("invitations_facility_id_id_key").on(t.facilityId, t.id),
  allOf("invitations_roles_known", t.roles, [
    "facility_admin",
    "auditor",
    "records_clerk",
    "doctor",
    "clinical_officer",
    "nurse",
    "ward_nurse",
    "lab_tech",
    "lab_supervisor",
    "pharmacist",
    "pharm_tech",
    "storekeeper",
    "cashier",
    "billing_clerk",
    "claims_officer",
    "finance_manager",
  ]),
  check("invitations_roles_not_empty", sql`cardinality(${t.roles}) > 0`),
  oneOf("invitations_licence_profession_known", t.licenceProfession, ["medical_practitioner", "clinical_officer", "nurse", "laboratory", "pharmacy"]),
  ...licenceChecks("invitations", t),
  oneOf("invitations_status_known", t.status, ["pending", "accepted", "revoked"]),
  check("invitations_email_lowercase", sql`${t.email} = lower(${t.email})`),
  // Accepted means by someone, at some time; anything else means neither.
  check(
    "invitations_acceptance_matches_status",
    sql`(${t.status} = 'accepted' AND ${t.acceptedAt} IS NOT NULL AND ${t.acceptedUserId} IS NOT NULL)
      OR (${t.status} <> 'accepted' AND ${t.acceptedAt} IS NULL AND ${t.acceptedUserId} IS NULL)`,
  ),
]);

// ---------------------------------------------------------------------------
// Printed documents (SCHEMA.md §6.2)
// ---------------------------------------------------------------------------

/**
 * Every printed document the facility issues: its number, the code its QR
 * carries, and exactly what it says.
 *
 * Issued in the transaction that finalises whatever it documents, which is
 * also the one that takes its number (rule 20). From then on it is frozen
 * (rule 19): a trigger refuses any change except voiding it once, and refuses
 * deletion from every role, so a voided document keeps its number and the
 * series has no gaps. Modules point at a document (a receipt row at its
 * document), never the other way, so no polymorphic reference is needed
 * (rule 22).
 */
export const documents = pgTable("documents", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  kind: text().$type<"receipt" | "invoice" | "credit_note" | "refund" | "prescription" | "lab_report" | "disposal_form">().notNull(),
  /** From this facility's number series of the same kind. */
  number: text().notNull(),
  /**
   * The QR's payload and the public verify endpoint's only credential: 160
   * random bits, base64url. Unguessable because that endpoint has no session.
   */
  verificationCode: text().notNull().unique(),
  /** What is printed, and all that the PDF is rendered from (rule 7). */
  content: jsonb().$type<DocumentContent>().notNull(),
  issuedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** The membership that issued it; null when the system did. */
  issuedBy: uuid(),
  voidedAt: timestamp({ withTimezone: true }),
  /** Kept with the document, never shown on the public verify page. */
  voidReason: text(),
}, t => [
  unique("documents_facility_id_id_key").on(t.facilityId, t.id),
  unique("documents_facility_id_kind_number_key").on(t.facilityId, t.kind, t.number),
  // M-Pesa matching: an invoice number as a payer typed it.
  index("documents_normalised_invoice_number_index").on(t.facilityId, normalisedNumber(t.number)).where(sql`${t.kind} = 'invoice'`),
  foreignKey({
    name: "documents_issued_by_fk",
    columns: [t.facilityId, t.issuedBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  oneOf("documents_kind_known", t.kind, ["receipt", "invoice", "credit_note", "refund", "prescription", "lab_report", "disposal_form"]),
  // 20 bytes of base64url: a shorter code typed in by hand would be guessable.
  check("documents_verification_code_shape", sql`${t.verificationCode} ~ '^[A-Za-z0-9_-]{27}$'`),
  // Voided means at some time, for a stated reason; otherwise neither. The
  // explicit IS NOT NULL matters: on a NULL reason `length(...) > 0` is NULL,
  // and a CHECK passes on NULL.
  check(
    "documents_void_has_reason",
    sql`(${t.voidedAt} IS NULL AND ${t.voidReason} IS NULL)
      OR (${t.voidedAt} IS NOT NULL AND ${t.voidReason} IS NOT NULL AND length(btrim(${t.voidReason})) > 0)`,
  ),
]);

// ---------------------------------------------------------------------------
// Patients (SCHEMA.md §5)
// ---------------------------------------------------------------------------

/**
 * A person this facility treats. One register per facility (SPEC.md D6).
 *
 * Registration asks for names, sex, a date of birth (or an age, stored as an
 * estimated date), a phone number and an identity document. A phone or a
 * document may be missing only with a stated reason, so an unconscious
 * patient can still be registered and treated, and the record shows what is
 * still to be collected. An unidentified patient carries placeholder names
 * and may have no recorded sex until identified.
 */
export const patients = pgTable("patients", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  // Kenyan names do not split reliably into a fixed given/surname order.
  givenName: text().notNull(),
  middleNames: text(),
  familyName: text().notNull(),
  dateOfBirth: date({ mode: "string" }).notNull(),
  /** True when the date was worked out from a stated age. */
  dobIsEstimated: boolean().default(false).notNull(),
  sex: text().$type<"male" | "female" | "intersex">(),
  /** E.164 (rule 13). */
  phone: text(),
  /** `not_recorded` only on a patient imported from the paper register's list, which kept none (gap 51). */
  noPhoneReason: text().$type<"no_phone" | "unidentified" | "not_recorded">(),
  noIdReason: text().$type<"none_held" | "not_carried" | "unidentified" | "not_recorded">(),
  /** Brought in unable to say who they are; names are placeholders until identified. */
  unidentified: boolean().default(false).notNull(),
  /**
   * Whether they want SMS reminders of appointments: asked once, null until
   * then, and nothing is sent without a yes (ROADMAP.md P3, 2026-11-13). Who
   * recorded the answer and when; each change is audited with the old one.
   */
  smsReminders: boolean(),
  smsRemindersSetAt: timestamp({ withTimezone: true }),
  smsRemindersSetBy: uuid(),
  /**
   * A staff member's, a relative's or a known person's record, locked as a
   * whole (decided in the second staff walkthrough, 2026-12-04): every
   * clinical record is restricted, whatever its category, until the reader
   * breaks the glass. Set and cleared by the facility admin with a reason,
   * audited; who set it and when.
   */
  recordLock: text().$type<"staff" | "relative" | "known_person">(),
  recordLockSetAt: timestamp({ withTimezone: true }),
  recordLockSetBy: uuid(),
  /**
   * Where they live, as they say it: a village, estate or landmark (gap 53 of
   * the second staff walkthrough, 2026-12-07). One optional line, shown with
   * each search result to tell apart patients with the same name; never searched.
   */
  residence: text(),
  /**
   * Registered twice (gap 42): this record is the same person as the one kept,
   * the older of the two. Searches still find it, saying which record is kept;
   * no new visit or booking starts on it. Always points at an unmarked record.
   * Who marked it and when; undone with a reason, audited. Joining the two
   * comes later.
   */
  sameAsPatientId: uuid(),
  sameAsMarkedAt: timestamp({ withTimezone: true }),
  sameAsMarkedBy: uuid(),
  registeredAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** The membership that registered them. */
  registeredBy: uuid().notNull(),
  /**
   * Loaded from the paper register's patient list at go-live (gap 51), by the
   * facility admin, rather than registered at the desk: its ID, and perhaps its
   * phone, were never recorded, and its date of birth is worked out from an age.
   */
  importedAt: timestamp({ withTimezone: true }),
  updatedAt: updatedAt(),
}, t => [
  unique("patients_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({
    name: "patients_registered_by_fk",
    columns: [t.facilityId, t.registeredBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  foreignKey({
    name: "patients_sms_reminders_set_by_fk",
    columns: [t.facilityId, t.smsRemindersSetBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  check(
    "patients_sms_reminders_recorded",
    sql`num_nonnulls(${t.smsReminders}, ${t.smsRemindersSetAt}, ${t.smsRemindersSetBy}) IN (0, 3)`,
  ),
  foreignKey({
    name: "patients_record_lock_set_by_fk",
    columns: [t.facilityId, t.recordLockSetBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  check(
    "patients_record_lock_recorded",
    sql`num_nonnulls(${t.recordLock}, ${t.recordLockSetAt}, ${t.recordLockSetBy}) IN (0, 3)`,
  ),
  oneOf("patients_record_lock_known", t.recordLock, ["staff", "relative", "known_person"]),
  check("patients_residence_length", sql`${t.residence} IS NULL OR char_length(${t.residence}) BETWEEN 1 AND 100`),
  foreignKey({
    name: "patients_same_as_fk",
    columns: [t.facilityId, t.sameAsPatientId],
    foreignColumns: [t.facilityId, t.id],
  }),
  foreignKey({
    name: "patients_same_as_marked_by_fk",
    columns: [t.facilityId, t.sameAsMarkedBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  check(
    "patients_same_as_recorded",
    sql`num_nonnulls(${t.sameAsPatientId}, ${t.sameAsMarkedAt}, ${t.sameAsMarkedBy}) IN (0, 3)`,
  ),
  check("patients_same_as_another", sql`${t.sameAsPatientId} IS DISTINCT FROM ${t.id}`),
  index("patients_same_as_index").on(t.sameAsPatientId).where(sql`${t.sameAsPatientId} IS NOT NULL`),
  index("patients_family_name_index").on(t.facilityId, sql`lower(${t.familyName})`),
  index("patients_phone_index").on(t.facilityId, t.phone),
  oneOf("patients_sex_known", t.sex, ["male", "female", "intersex"]),
  oneOf("patients_no_phone_reason_known", t.noPhoneReason, ["no_phone", "unidentified", "not_recorded"]),
  oneOf("patients_no_id_reason_known", t.noIdReason, ["none_held", "not_carried", "unidentified", "not_recorded"]),
  check(
    "patients_not_recorded_imported",
    sql`(${t.noPhoneReason} IS DISTINCT FROM 'not_recorded' AND ${t.noIdReason} IS DISTINCT FROM 'not_recorded') OR ${t.importedAt} IS NOT NULL`,
  ),
  check("patients_names_present", sql`length(btrim(${t.givenName})) > 0 AND length(btrim(${t.familyName})) > 0`),
  check("patients_phone_e164", sql`${t.phone} IS NULL OR ${t.phone} ~ '^\\+[1-9][0-9]{7,14}$'`),
  // A phone, or the reason there is none: never neither, never both.
  check("patients_phone_or_reason", sql`(${t.phone} IS NULL) = (${t.noPhoneReason} IS NOT NULL)`),
  check("patients_sex_unless_unidentified", sql`${t.sex} IS NOT NULL OR ${t.unidentified}`),
  check(
    "patients_unidentified_reasons",
    sql`(${t.noPhoneReason} IS DISTINCT FROM 'unidentified' AND ${t.noIdReason} IS DISTINCT FROM 'unidentified') OR ${t.unidentified}`,
  ),
]);

/**
 * The numbers a patient is known by here: the OP number from registration,
 * the IP number from their first admission (P2, encounters). Frozen text,
 * never rebuilt from the current prefix (SCHEMA.md §6).
 */
export const patientNumbers = pgTable("patient_numbers", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  kind: text().$type<"outpatient" | "inpatient">().notNull(),
  number: text().notNull(),
  issuedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("patient_numbers_facility_id_number_key").on(t.facilityId, t.number),
  // M-Pesa matching: an OP or IP number as a payer typed it.
  index("patient_numbers_normalised_number_index").on(t.facilityId, normalisedNumber(t.number)),
  // At most one OP and one IP number per patient.
  unique("patient_numbers_patient_id_kind_key").on(t.patientId, t.kind),
  index("patient_numbers_number_search_index").on(t.facilityId, sql`upper(${t.number})`),
  foreignKey({
    name: "patient_numbers_patient_fk",
    columns: [t.facilityId, t.patientId],
    foreignColumns: [patients.facilityId, patients.id],
  }),
  oneOf("patient_numbers_kind_known", t.kind, ["outpatient", "inpatient"]),
]);

/**
 * Identity documents and registry numbers. Stored uppercase without spaces,
 * so a search matches however the number was typed. Not unique across
 * patients: a mistyped number must not block the person it really belongs
 * to, so a match is a warning at registration instead.
 */
export const patientIdentifiers = pgTable("patient_identifiers", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  type: text().$type<
    | "national_id"
    | "passport"
    | "birth_certificate"
    | "alien_id"
    | "refugee_id"
    | "sha_number"
    | "client_registry_id"
    | "other"
  >().notNull(),
  value: text().notNull(),
  addedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  addedBy: uuid().notNull(),
}, t => [
  index("patient_identifiers_lookup_index").on(t.facilityId, t.value),
  unique("patient_identifiers_patient_id_type_value_key").on(t.patientId, t.type, t.value),
  foreignKey({
    name: "patient_identifiers_patient_fk",
    columns: [t.facilityId, t.patientId],
    foreignColumns: [patients.facilityId, patients.id],
  }),
  foreignKey({
    name: "patient_identifiers_added_by_fk",
    columns: [t.facilityId, t.addedBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  oneOf("patient_identifiers_type_known", t.type, [
    "national_id",
    "passport",
    "birth_certificate",
    "alien_id",
    "refugee_id",
    "sha_number",
    "client_registry_id",
    "other",
  ]),
  check("patient_identifiers_value_shape", sql`${t.value} ~ '^[A-Z0-9/-]{1,40}$'`),
]);

/**
 * Someone to reach about a patient: a child's guardian, recorded at the front
 * desk with their own phone and ID (decided 2026-11-20, after the staff
 * walkthrough). Not the patient's own details: a contact's ID number is never
 * an identifier of the patient, so it takes no part in duplicate warnings or
 * search, where it would match the guardian's own record. Corrected in place,
 * each change audited with its old and new values; never deleted.
 */
export const patientContacts = pgTable("patient_contacts", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  name: text().notNull(),
  /** As told: mother, father, aunt. */
  relationship: text(),
  /** E.164 (rule 13). */
  phone: text(),
  idType: text().$type<"national_id" | "passport" | "birth_certificate" | "alien_id" | "refugee_id">(),
  /** Stored as identifiers are: uppercase, no spaces or dots. */
  idValue: text(),
  addedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  addedBy: uuid().notNull(),
  updatedAt: updatedAt(),
}, t => [
  unique("patient_contacts_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({
    name: "patient_contacts_patient_fk",
    columns: [t.facilityId, t.patientId],
    foreignColumns: [patients.facilityId, patients.id],
  }),
  foreignKey({
    name: "patient_contacts_added_by_fk",
    columns: [t.facilityId, t.addedBy],
    foreignColumns: [memberships.facilityId, memberships.id],
  }),
  index("patient_contacts_patient_index").on(t.facilityId, t.patientId),
  oneOf("patient_contacts_id_type_known", t.idType, ["national_id", "passport", "birth_certificate", "alien_id", "refugee_id"]),
  check("patient_contacts_name_present", sql`length(btrim(${t.name})) > 0`),
  check("patient_contacts_relationship_present", sql`${t.relationship} IS NULL OR length(btrim(${t.relationship})) > 0`),
  check("patient_contacts_phone_e164", sql`${t.phone} IS NULL OR ${t.phone} ~ '^\\+[1-9][0-9]{7,14}$'`),
  // An ID is its type and its number together, or neither.
  check("patient_contacts_id_complete", sql`(${t.idType} IS NULL) = (${t.idValue} IS NULL)`),
  check("patient_contacts_id_value_shape", sql`${t.idValue} IS NULL OR ${t.idValue} ~ '^[A-Z0-9/-]{1,40}$'`),
]);

// ---------------------------------------------------------------------------
// Billable items and prices (SCHEMA.md §7.2)
// ---------------------------------------------------------------------------

/**
 * What the facility charges for: a consultation, a bed-day, a test, a drug.
 * The catalogue holds identity only; what it costs lives in price lists.
 */
export const billableItems = pgTable("billable_items", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** The facility's own code, printed on bills and used in claims (rule 8). */
  code: text().notNull(),
  name: text().notNull(),
  category: text().$type<
    "consultation" | "bed_day" | "lab" | "imaging" | "procedure" | "drug" | "consumable" | "service" | "other"
  >().notNull(),
  isActive: boolean().default(true).notNull(),
  /**
   * What bills print instead of the name, for an item whose name discloses a
   * condition ("Laboratory test" for an HIV test). Null prints the name.
   */
  printedName: text(),
  createdAt: createdAt(),
}, t => [
  unique("billable_items_facility_id_id_key").on(t.facilityId, t.id),
  check("billable_items_printed_name_present", sql`${t.printedName} IS NULL OR length(btrim(${t.printedName})) > 0`),
  unique("billable_items_facility_id_code_key").on(t.facilityId, t.code),
  oneOf("billable_items_category_known", t.category, [
    "consultation",
    "bed_day",
    "lab",
    "imaging",
    "procedure",
    "drug",
    "consumable",
    "service",
    "other",
  ]),
  check("billable_items_code_shape", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9./-]{0,23}$'`),
  check("billable_items_name_present", sql`length(btrim(${t.name})) > 0`),
]);

/**
 * A set of prices. Each facility has one cash list, which prices the patient
 * account; payers' lists arrive in P7. An item absent from a list is not
 * covered by it, never priced from another (rule 21).
 */
export const priceLists = pgTable("price_lists", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  name: text().notNull(),
  kind: text().$type<"cash">().notNull(),
  createdAt: createdAt(),
}, t => [
  unique("price_lists_facility_id_id_key").on(t.facilityId, t.id),
  uniqueIndex("price_lists_one_cash_list").on(t.facilityId).where(sql`${t.kind} = 'cash'`),
  oneOf("price_lists_kind_known", t.kind, ["cash"]),
]);

/**
 * A request to change prices, approved by a second person before it applies
 * (rule 24). One request may carry many lines, so loading a facility's
 * whole tariff is one approval. `status` is its lifecycle.
 */
export const priceChanges = pgTable("price_changes", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  priceListId: uuid().notNull(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().default("pending").notNull(),
  /** The Kenyan day the new prices take effect. */
  effectiveFrom: date({ mode: "string" }).notNull(),
  reason: text().notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
}, t => [
  unique("price_changes_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "price_changes_price_list_fk", columns: [t.facilityId, t.priceListId], foreignColumns: [priceLists.facilityId, priceLists.id] }),
  foreignKey({ name: "price_changes_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "price_changes_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  oneOf("price_changes_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  check("price_changes_reason_present", sql`length(btrim(${t.reason})) > 0`),
  // Approved or rejected by someone else; withdrawn only by the requester.
  check(
    "price_changes_decision",
    sql`(${t.status} = 'pending' AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL)
      OR (${t.status} IN ('approved', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND ${t.decidedBy} <> ${t.requestedBy})
      OR (${t.status} = 'withdrawn' AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} = ${t.requestedBy} AND ${t.decidedAt} IS NOT NULL)`,
  ),
  oneOf("price_changes_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("price_changes", t),
]);

export const priceChangeLines = pgTable("price_change_lines", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  priceChangeId: uuid().notNull(),
  billableItemId: uuid().notNull(),
  /** Cents, which allows fractional shillings in a unit price (SPEC.md D2). */
  unitPriceCents: integer().notNull(),
}, t => [
  unique("price_change_lines_change_item_key").on(t.priceChangeId, t.billableItemId),
  foreignKey({ name: "price_change_lines_change_fk", columns: [t.facilityId, t.priceChangeId], foreignColumns: [priceChanges.facilityId, priceChanges.id] }),
  foreignKey({ name: "price_change_lines_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  check("price_change_lines_price_nonnegative", sql`${t.unitPriceCents} >= 0`),
]);

/**
 * One item's price on one list, from `valid_from` until `valid_to`
 * (exclusive; open-ended when null). Written only by an approved price
 * change. Migration 0012 adds the exclusion constraint that forbids two
 * overlapping prices for one item on one list. A superseded price only has
 * `valid_to` set; a price replaced before it took effect ends on its own
 * start day, so it never applied.
 */
export const priceListItems = pgTable("price_list_items", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  priceListId: uuid().notNull(),
  billableItemId: uuid().notNull(),
  unitPriceCents: integer().notNull(),
  validFrom: date({ mode: "string" }).notNull(),
  validTo: date({ mode: "string" }),
  /** The approved change that set this price. */
  priceChangeId: uuid().notNull(),
}, t => [
  unique("price_list_items_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "price_list_items_list_fk", columns: [t.facilityId, t.priceListId], foreignColumns: [priceLists.facilityId, priceLists.id] }),
  foreignKey({ name: "price_list_items_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  foreignKey({ name: "price_list_items_change_fk", columns: [t.facilityId, t.priceChangeId], foreignColumns: [priceChanges.facilityId, priceChanges.id] }),
  index("price_list_items_lookup_index").on(t.priceListId, t.billableItemId, t.validFrom),
  check("price_list_items_price_nonnegative", sql`${t.unitPriceCents} >= 0`),
  check("price_list_items_valid_range", sql`${t.validTo} IS NULL OR ${t.validTo} >= ${t.validFrom}`),
]);

// ---------------------------------------------------------------------------
// Encounters, wards and admissions (SCHEMA.md §8)
// ---------------------------------------------------------------------------

/** A ward. Its beds are where a patient's bed-days are counted (P2, charges). */
export const wards = pgTable("wards", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  name: text().notNull(),
  /** What a night in this ward is charged as; its price comes from the price list. */
  bedDayItemId: uuid(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("wards_facility_id_id_key").on(t.facilityId, t.id),
  unique("wards_facility_id_name_key").on(t.facilityId, t.name),
  foreignKey({
    name: "wards_bed_day_item_fk",
    columns: [t.facilityId, t.bedDayItemId],
    foreignColumns: [billableItems.facilityId, billableItems.id],
  }),
  check("wards_name_present", sql`length(btrim(${t.name})) > 0`),
]);

export const beds = pgTable("beds", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  wardId: uuid().notNull(),
  /** As painted on the bed, e.g. `B12`. */
  label: text().notNull(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("beds_facility_id_id_key").on(t.facilityId, t.id),
  unique("beds_ward_id_label_key").on(t.wardId, t.label),
  foreignKey({ name: "beds_ward_fk", columns: [t.facilityId, t.wardId], foreignColumns: [wards.facilityId, wards.id] }),
  check("beds_label_present", sql`length(btrim(${t.label})) > 0`),
]);

/**
 * A patient's contact with the facility: an outpatient visit, an emergency
 * attendance, or an admission (`ipd`). Charges, notes and orders all hang off
 * one (SCHEMA.md §7.2, §8).
 *
 * `status` is lifecycle only (rule 17): open while care is under way, closed
 * when it ends, cancelled if it was opened by mistake. One open encounter of
 * each kind per patient at a time.
 */
export const encounters = pgTable("encounters", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  kind: text().$type<"opd" | "emergency" | "ipd">().notNull(),
  status: text().$type<"open" | "closed" | "cancelled">().default("open").notNull(),
  startedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp({ withTimezone: true }),
  openedBy: uuid().notNull(),
  /** Who closed or cancelled it; null for a visit that closed by itself. */
  closedBy: uuid(),
  /**
   * How a closed visit closed (decided 2026-12-08, gap 44): by a member of
   * staff, by itself once nothing was pending, as the patient left without
   * being seen, or by itself 24 hours on, or when a new visit began.
   */
  closedHow: text().$type<"by_staff" | "finished" | "left_unseen" | "auto_closed">(),
  cancelReason: text(),
  /** The visit this one came from, e.g. the emergency attendance an admission followed. */
  parentEncounterId: uuid(),
  /**
   * Why the patient came today, in a few words, as triage hears it (decided
   * 2026-11-20, after the staff walkthrough): the doctor reads it first.
   * Clinical content, so hidden with the rest of a sensitive clinic's visit
   * (rule 27). Corrected in place while the visit is open, each change
   * audited with the old text.
   */
  complaint: text(),
  complaintRecordedAt: timestamp({ withTimezone: true }),
  complaintRecordedBy: uuid(),
  updatedAt: updatedAt(),
}, t => [
  unique("encounters_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "encounters_complaint_recorded_by_fk", columns: [t.facilityId, t.complaintRecordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  check(
    "encounters_complaint_recorded",
    sql`num_nonnulls(${t.complaint}, ${t.complaintRecordedAt}, ${t.complaintRecordedBy}) IN (0, 3)
      AND (${t.complaint} IS NULL OR length(btrim(${t.complaint})) > 0)`,
  ),
  foreignKey({ name: "encounters_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "encounters_opened_by_fk", columns: [t.facilityId, t.openedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "encounters_closed_by_fk", columns: [t.facilityId, t.closedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({
    name: "encounters_parent_fk",
    columns: [t.facilityId, t.parentEncounterId],
    foreignColumns: [t.facilityId, t.id],
  }),
  uniqueIndex("encounters_one_open_per_patient_and_kind")
    .on(t.facilityId, t.patientId, t.kind)
    .where(sql`${t.status} = 'open'`),
  index("encounters_patient_index").on(t.facilityId, t.patientId, t.startedAt),
  oneOf("encounters_kind_known", t.kind, ["opd", "emergency", "ipd"]),
  oneOf("encounters_status_known", t.status, ["open", "closed", "cancelled"]),
  oneOf("encounters_closed_how_known", t.closedHow, ["by_staff", "finished", "left_unseen", "auto_closed"]),
  // Only a closed visit says how; a person closed it exactly when one is named.
  check(
    "encounters_closed_how",
    sql`(${t.status} = 'closed') = (${t.closedHow} IS NOT NULL)
      AND (${t.closedHow} IS NULL OR (${t.closedHow} IN ('by_staff', 'left_unseen')) = (${t.closedBy} IS NOT NULL))`,
  ),
  check(
    "encounters_lifecycle",
    sql`(${t.status} = 'open' AND ${t.endedAt} IS NULL AND ${t.closedBy} IS NULL AND ${t.cancelReason} IS NULL)
      OR (${t.status} = 'closed' AND ${t.endedAt} IS NOT NULL AND ${t.cancelReason} IS NULL)
      OR (${t.status} = 'cancelled' AND ${t.endedAt} IS NOT NULL AND ${t.closedBy} IS NOT NULL
          AND ${t.cancelReason} IS NOT NULL AND length(btrim(${t.cancelReason})) > 0)`,
  ),
  check("encounters_ends_after_start", sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`),
]);

/**
 * An inpatient stay: one per `ipd` encounter, carrying its admission number
 * (yearly, e.g. `ADM-2026-0153`). Discharge closes the encounter and ends the
 * bed stay; the clinical discharge summary is P5.
 */
export const admissions = pgTable("admissions", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  admissionNumber: text().notNull(),
  admittedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  admittedBy: uuid().notNull(),
  dischargedAt: timestamp({ withTimezone: true }),
  dischargedBy: uuid(),
  /** How the stay ended, for MOH 717 and the ward's own count. */
  dischargeDisposition: text().$type<"home" | "referred" | "died" | "absconded" | "against_advice">(),
}, t => [
  unique("admissions_facility_id_id_key").on(t.facilityId, t.id),
  unique("admissions_encounter_id_key").on(t.encounterId),
  unique("admissions_facility_id_admission_number_key").on(t.facilityId, t.admissionNumber),
  // M-Pesa matching: an admission number as a payer typed it.
  index("admissions_normalised_number_index").on(t.facilityId, normalisedNumber(t.admissionNumber)),
  foreignKey({ name: "admissions_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "admissions_admitted_by_fk", columns: [t.facilityId, t.admittedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "admissions_discharged_by_fk", columns: [t.facilityId, t.dischargedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  oneOf("admissions_discharge_disposition_known", t.dischargeDisposition, ["home", "referred", "died", "absconded", "against_advice"]),
  check(
    "admissions_discharge_complete",
    sql`(${t.dischargedAt} IS NULL AND ${t.dischargedBy} IS NULL AND ${t.dischargeDisposition} IS NULL)
      OR (${t.dischargedAt} IS NOT NULL AND ${t.dischargedBy} IS NOT NULL AND ${t.dischargeDisposition} IS NOT NULL)`,
  ),
]);

/**
 * Which bed an admission occupied, and when. A transfer ends one stay and
 * starts the next; discharge ends the last. Bed-days are derived from these
 * (SCHEMA.md §7.2), never counted by hand.
 *
 * Migration 0010 adds `during`, a `tstzrange` computed from the two
 * instants, and two exclusion constraints on it: no bed holds two patients
 * at once, and no admission is in two beds at once. Drizzle cannot express
 * either, so they live in SQL only.
 */
export const bedStays = pgTable("bed_stays", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  admissionId: uuid().notNull(),
  bedId: uuid().notNull(),
  startedAt: timestamp({ withTimezone: true }).notNull(),
  endedAt: timestamp({ withTimezone: true }),
  startedBy: uuid().notNull(),
  endedBy: uuid(),
}, t => [
  unique("bed_stays_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "bed_stays_admission_fk", columns: [t.facilityId, t.admissionId], foreignColumns: [admissions.facilityId, admissions.id] }),
  foreignKey({ name: "bed_stays_bed_fk", columns: [t.facilityId, t.bedId], foreignColumns: [beds.facilityId, beds.id] }),
  foreignKey({ name: "bed_stays_started_by_fk", columns: [t.facilityId, t.startedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "bed_stays_ended_by_fk", columns: [t.facilityId, t.endedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("bed_stays_admission_index").on(t.facilityId, t.admissionId, t.startedAt),
  check("bed_stays_ends_after_start", sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`),
  check("bed_stays_ended_by_whom", sql`(${t.endedAt} IS NULL) = (${t.endedBy} IS NULL)`),
]);

// ---------------------------------------------------------------------------
// Service points and queues (SCHEMA.md §8)
// ---------------------------------------------------------------------------

/**
 * Where a patient waits to be seen: a triage desk, or a clinic (General OPD,
 * MCH, a specialist clinic). Set up by the facility admin; renamed or
 * retired, never removed, since past queue entries name it.
 *
 * Only triage and consultation have queues of their own. The lab, the
 * pharmacy and the cashier work from what is waiting for them (orders not
 * yet done, charges not yet paid), so their lists are derived, not stored.
 *
 * A clinic may name the billable item its consultation is charged as; its
 * price comes from the price list on the day, as a ward's bed-day does.
 */
export const servicePoints = pgTable("service_points", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  name: text().notNull(),
  kind: text().$type<"triage" | "consultation">().notNull(),
  /** What being seen here is charged as, once per visit; null for no fee. */
  consultationItemId: uuid(),
  /** A sensitive clinic (the HIV clinic, psychiatry): everything clinical recorded in a visit here is restricted (rule 27). */
  sensitiveCategory: text().$type<"hiv" | "mental_health" | "gbv" | "reproductive_health">(),
  /**
   * The clinic an emergency attendance joins unless told otherwise, so the
   * front desk's Emergency button skips triage (the staff walkthrough,
   * 2026-11-20). One a facility, set by the facility admin.
   */
  isEmergencyArea: boolean().default(false).notNull(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("service_points_facility_id_id_key").on(t.facilityId, t.id),
  unique("service_points_facility_id_name_key").on(t.facilityId, t.name),
  uniqueIndex("service_points_one_emergency_area").on(t.facilityId).where(sql`${t.isEmergencyArea}`),
  check("service_points_emergency_area_a_clinic", sql`${t.kind} = 'consultation' OR NOT ${t.isEmergencyArea}`),
  foreignKey({
    name: "service_points_consultation_item_fk",
    columns: [t.facilityId, t.consultationItemId],
    foreignColumns: [billableItems.facilityId, billableItems.id],
  }),
  oneOf("service_points_kind_known", t.kind, ["triage", "consultation"]),
  check("service_points_fee_at_a_clinic", sql`${t.kind} = 'consultation' OR ${t.consultationItemId} IS NULL`),
  check("service_points_name_present", sql`length(btrim(${t.name})) > 0`),
  oneOf("service_points_sensitive_category_known", t.sensitiveCategory, ["hiv", "mental_health", "gbv", "reproductive_health"]),
  check("service_points_sensitive_at_a_clinic", sql`${t.kind} = 'consultation' OR ${t.sensitiveCategory} IS NULL`),
]);

/**
 * One patient's turn at one service point during a visit: waiting, then
 * being served, then done; or taken out while still waiting, because they
 * left unseen or were sent there in error. `status` is lifecycle only.
 *
 * A patient is in one queue at a time (a partial unique index), so moving on
 * is finishing here and joining the next. Migration 0042 adds the trigger
 * that holds the lifecycle for every role: an entry is inserted waiting, into
 * an open outpatient or emergency visit, at a service point in use; it moves
 * waiting → serving → done, or waiting → left or cancelled; what it was
 * never changes, and an ended entry never changes again.
 */
export const queueEntries = pgTable("queue_entries", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  servicePointId: uuid().notNull(),
  status: text().$type<"waiting" | "serving" | "done" | "left" | "cancelled">().default("waiting").notNull(),
  joinedAt: timestamp({ withTimezone: true }).notNull(),
  joinedBy: uuid().notNull(),
  /**
   * When the patient was called in, and by whom: the clinician who saw them,
   * or, on a turn that ended as `left`, who found they had gone.
   */
  servingAt: timestamp({ withTimezone: true }),
  servedBy: uuid(),
  endedAt: timestamp({ withTimezone: true }),
  /** Null when the visit closing by itself ended it. */
  endedBy: uuid(),
  /**
   * How soon the patient must be seen, set as triage finishes with them. The
   * clinic queues order by the visit's latest one (derived, not copied).
   */
  priority: text().$type<"emergency" | "urgent" | "routine">(),
  /**
   * Set as a clinic finishes with a patient whose lab tests are still
   * waiting: they come back to this clinic once every result is ready
   * (decided 2026-11-17). The clinician may say there is no need.
   */
  comeBackWithResults: boolean().default(false).notNull(),
  /** This turn is that return, made as the last result was released or verified. */
  returnedWithResults: boolean().default(false).notNull(),
}, t => [
  unique("queue_entries_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "queue_entries_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "queue_entries_service_point_fk", columns: [t.facilityId, t.servicePointId], foreignColumns: [servicePoints.facilityId, servicePoints.id] }),
  foreignKey({ name: "queue_entries_joined_by_fk", columns: [t.facilityId, t.joinedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "queue_entries_served_by_fk", columns: [t.facilityId, t.servedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "queue_entries_ended_by_fk", columns: [t.facilityId, t.endedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("queue_entries_one_live_per_encounter")
    .on(t.encounterId)
    .where(sql`${t.status} IN ('waiting', 'serving')`),
  index("queue_entries_live_index")
    .on(t.facilityId, t.servicePointId, t.joinedAt)
    .where(sql`${t.status} IN ('waiting', 'serving')`),
  index("queue_entries_encounter_index").on(t.facilityId, t.encounterId, t.joinedAt),
  oneOf("queue_entries_status_known", t.status, ["waiting", "serving", "done", "left", "cancelled"]),
  oneOf("queue_entries_priority_known", t.priority, ["emergency", "urgent", "routine"]),
  check("queue_entries_priority_when_done", sql`${t.priority} IS NULL OR ${t.status} = 'done'`),
  check("queue_entries_come_back_when_done", sql`NOT ${t.comeBackWithResults} OR ${t.status} = 'done'`),
  check(
    "queue_entries_lifecycle",
    sql`(${t.status} = 'waiting' AND ${t.servingAt} IS NULL AND ${t.servedBy} IS NULL AND ${t.endedAt} IS NULL AND ${t.endedBy} IS NULL)
      OR (${t.status} = 'serving' AND ${t.servingAt} IS NOT NULL AND ${t.servedBy} IS NOT NULL AND ${t.endedAt} IS NULL AND ${t.endedBy} IS NULL)
      OR (${t.status} = 'done' AND ${t.servingAt} IS NOT NULL AND ${t.servedBy} IS NOT NULL AND ${t.endedAt} IS NOT NULL)
      OR (${t.status} = 'left' AND (${t.servingAt} IS NULL) = (${t.servedBy} IS NULL) AND ${t.endedAt} IS NOT NULL)
      OR (${t.status} = 'cancelled' AND ${t.servingAt} IS NULL AND ${t.servedBy} IS NULL AND ${t.endedAt} IS NOT NULL AND ${t.endedBy} IS NOT NULL)`,
  ),
  check(
    "queue_entries_in_order",
    sql`(${t.servingAt} IS NULL OR ${t.servingAt} >= ${t.joinedAt})
      AND (${t.endedAt} IS NULL OR ${t.endedAt} >= coalesce(${t.servingAt}, ${t.joinedAt}))`,
  ),
]);

// ---------------------------------------------------------------------------
// Appointments (SCHEMA.md §8, P3 slice 6)
// ---------------------------------------------------------------------------

/**
 * A patient booked at a clinic for a Kenyan day, with a time and a clinician
 * if wanted. `status` is lifecycle only: booked, then checked in (into the
 * visit it opened or joined) or cancelled with a reason. One still booked
 * after its day was missed: derived, never stored (rule 4).
 *
 * Moving changes the day or time while it is booked, audited with the old and
 * new. Migration 0069's trigger holds the rest for every role: written booked
 * at a clinic, for and during the patient's own encounters; who, where and
 * when it was booked never change; an ended appointment never changes; none
 * is deleted.
 */
export const appointments = pgTable("appointments", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  /** The clinic: a consultation point. */
  servicePointId: uuid().notNull(),
  /** Whom the patient is to see, if anyone in particular: a membership. */
  clinicianId: uuid(),
  scheduledOn: date({ mode: "string" }).notNull(),
  /** Kenyan wall-clock time, when a time was given. */
  scheduledTime: time({ precision: 0 }),
  status: text().$type<"booked" | "checked_in" | "cancelled">().default("booked").notNull(),
  bookedAt: timestamp({ withTimezone: true }).notNull(),
  bookedBy: uuid().notNull(),
  /** The visit or admission it was booked during: a follow-up, a review after discharge. */
  bookedDuring: uuid(),
  checkedInAt: timestamp({ withTimezone: true }),
  checkedInBy: uuid(),
  /** The visit it was checked into. */
  encounterId: uuid(),
  cancelledAt: timestamp({ withTimezone: true }),
  cancelledBy: uuid(),
  cancelReason: text(),
  updatedAt: updatedAt(),
}, t => [
  unique("appointments_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "appointments_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "appointments_service_point_fk", columns: [t.facilityId, t.servicePointId], foreignColumns: [servicePoints.facilityId, servicePoints.id] }),
  foreignKey({ name: "appointments_clinician_fk", columns: [t.facilityId, t.clinicianId], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "appointments_booked_by_fk", columns: [t.facilityId, t.bookedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "appointments_booked_during_fk", columns: [t.facilityId, t.bookedDuring], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "appointments_checked_in_by_fk", columns: [t.facilityId, t.checkedInBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "appointments_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "appointments_cancelled_by_fk", columns: [t.facilityId, t.cancelledBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  // Booking the same patient twice at one clinic on one day is a slip.
  uniqueIndex("appointments_one_booked_per_clinic_day")
    .on(t.patientId, t.servicePointId, t.scheduledOn)
    .where(sql`${t.status} = 'booked'`),
  index("appointments_day_index").on(t.facilityId, t.scheduledOn, t.servicePointId),
  // A queue row shows the time its visit was booked for, found by the visit.
  index("appointments_encounter_index").on(t.facilityId, t.encounterId),
  index("appointments_patient_index").on(t.facilityId, t.patientId, t.scheduledOn),
  // Retiring a clinic counts what is still booked there.
  index("appointments_booked_at_clinic_index").on(t.facilityId, t.servicePointId, t.scheduledOn).where(sql`${t.status} = 'booked'`),
  oneOf("appointments_status_known", t.status, ["booked", "checked_in", "cancelled"]),
  check(
    "appointments_lifecycle",
    sql`(${t.status} = 'booked'
          AND num_nonnulls(${t.checkedInAt}, ${t.checkedInBy}, ${t.encounterId}, ${t.cancelledAt}, ${t.cancelledBy}, ${t.cancelReason}) = 0)
      OR (${t.status} = 'checked_in'
          AND num_nonnulls(${t.checkedInAt}, ${t.checkedInBy}, ${t.encounterId}) = 3
          AND num_nonnulls(${t.cancelledAt}, ${t.cancelledBy}, ${t.cancelReason}) = 0)
      OR (${t.status} = 'cancelled'
          AND num_nonnulls(${t.cancelledAt}, ${t.cancelledBy}, ${t.cancelReason}) = 3
          AND num_nonnulls(${t.checkedInAt}, ${t.checkedInBy}, ${t.encounterId}) = 0)`,
  ),
  check("appointments_cancel_reason_present", sql`${t.cancelReason} IS NULL OR length(btrim(${t.cancelReason})) > 0`),
  check(
    "appointments_in_order",
    sql`(${t.checkedInAt} IS NULL OR ${t.checkedInAt} >= ${t.bookedAt})
      AND (${t.cancelledAt} IS NULL OR ${t.cancelledAt} >= ${t.bookedAt})`,
  ),
]);

/**
 * The SMS reminding a patient of an appointment, one per appointment per day
 * it was booked for: written `scheduled` when the appointment is booked or
 * moved, with the outbox job that sends it held back to `due_at` (rule 18).
 *
 * Each job serves one row, so a moved appointment's old reminder and its new
 * one never race each other: the old finds the appointment on another day and
 * is skipped. Each attempt re-reads everything and copies what it sends
 * (`to_phone`, `body`), so a retry goes to the patient's number and time as
 * they stand then; a finished row keeps what its last attempt sent. A send
 * that may have reached Africa's Talking and is retried can arrive twice;
 * that is accepted for a reminder. Migration 0069's trigger moves a row only
 * forward.
 */
export const appointmentReminders = pgTable("appointment_reminders", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  appointmentId: uuid().notNull(),
  /** The appointment day it reminds of. */
  remindsOf: date({ mode: "string" }).notNull(),
  /** When it goes: 17:00 Kenyan time the day before. */
  dueAt: timestamp({ withTimezone: true }).notNull(),
  status: text().$type<"scheduled" | "sending" | "sent" | "rejected" | "failed" | "skipped">().default("scheduled").notNull(),
  createdAt: createdAt(),
  /** E.164, as sent: a Kenyan mobile number. */
  toPhone: text(),
  body: text(),
  sendingAt: timestamp({ withTimezone: true }),
  completedAt: timestamp({ withTimezone: true }),
  /** Africa's Talking's id for the message. */
  providerMessageId: text(),
  /** What Africa's Talking charged, in cents: a message costs under a shilling. */
  costCents: integer(),
  /** Why it was rejected, failed or skipped. */
  outcomeNote: text(),
}, t => [
  unique("appointment_reminders_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "appointment_reminders_appointment_fk", columns: [t.facilityId, t.appointmentId], foreignColumns: [appointments.facilityId, appointments.id] }),
  unique("appointment_reminders_one_per_day").on(t.appointmentId, t.remindsOf),
  index("appointment_reminders_facility_index").on(t.facilityId, t.createdAt),
  oneOf("appointment_reminders_status_known", t.status, ["scheduled", "sending", "sent", "rejected", "failed", "skipped"]),
  check("appointment_reminders_kenyan_mobile", sql`${t.toPhone} IS NULL OR ${t.toPhone} ~ '^\\+254[17][0-9]{8}$'`),
  check("appointment_reminders_cost_nonnegative", sql`${t.costCents} IS NULL OR ${t.costCents} >= 0`),
  check(
    "appointment_reminders_lifecycle",
    sql`(${t.status} = 'scheduled'
          AND num_nonnulls(${t.toPhone}, ${t.body}, ${t.sendingAt}, ${t.completedAt}, ${t.providerMessageId}, ${t.costCents}, ${t.outcomeNote}) = 0)
      OR (${t.status} = 'sending'
          AND num_nonnulls(${t.toPhone}, ${t.body}, ${t.sendingAt}) = 3
          AND num_nonnulls(${t.completedAt}, ${t.providerMessageId}, ${t.costCents}, ${t.outcomeNote}) = 0)
      OR (${t.status} = 'sent'
          AND num_nonnulls(${t.toPhone}, ${t.body}, ${t.sendingAt}, ${t.completedAt}) = 4 AND ${t.outcomeNote} IS NULL)
      OR (${t.status} = 'rejected'
          AND num_nonnulls(${t.toPhone}, ${t.body}, ${t.sendingAt}, ${t.completedAt}, ${t.outcomeNote}) = 5)
      OR (${t.status} IN ('failed', 'skipped')
          AND num_nonnulls(${t.completedAt}, ${t.outcomeNote}) = 2
          AND num_nonnulls(${t.providerMessageId}, ${t.costCents}) = 0
          AND (${t.toPhone} IS NULL) = (${t.sendingAt} IS NULL) AND (${t.body} IS NULL) = (${t.sendingAt} IS NULL))`,
  ),
  check("appointment_reminders_note_present", sql`${t.outcomeNote} IS NULL OR length(btrim(${t.outcomeNote})) > 0`),
]);

// ---------------------------------------------------------------------------
// Break-glass (CLAUDE.md rule 27, SPEC.md D5; P3 slice 7)
// ---------------------------------------------------------------------------

/**
 * A clinician opening a patient's restricted records outside their normal
 * access: who, why, and until when (4 hours, or until the visit closes). Reads during it are audited
 * as usual, marked with its id. The facility admin reviews each one, once.
 * Migration 0071's trigger freezes it but for that review.
 */
export const breakGlassGrants = pgTable("break_glass_grants", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  /** The membership that broke the glass. */
  grantedTo: uuid().notNull(),
  reason: text().notNull(),
  grantedAt: timestamp({ withTimezone: true }).notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  /** The patient's open visit when the glass was broken: the grant ends when it closes, if before `expiresAt`. */
  encounterId: uuid(),
  /** Whether the patient's whole record was locked: such an opening is the in-charge's to look at first. */
  patientLocked: boolean().default(false).notNull(),
  reviewedAt: timestamp({ withTimezone: true }),
  reviewedBy: uuid(),
  reviewNote: text(),
}, t => [
  unique("break_glass_grants_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "break_glass_grants_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "break_glass_grants_granted_to_fk", columns: [t.facilityId, t.grantedTo], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "break_glass_grants_reviewed_by_fk", columns: [t.facilityId, t.reviewedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "break_glass_grants_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  // The lookup every restricted read makes: this reader's grants for this patient.
  index("break_glass_grants_reader_index").on(t.facilityId, t.patientId, t.grantedTo, t.expiresAt),
  index("break_glass_grants_recent_index").on(t.facilityId, t.grantedAt),
  check("break_glass_grants_reason_present", sql`length(btrim(${t.reason})) > 0`),
  check("break_glass_grants_expires_after", sql`${t.expiresAt} > ${t.grantedAt}`),
  check(
    "break_glass_grants_review",
    sql`(${t.reviewedAt} IS NULL) = (${t.reviewedBy} IS NULL)
      AND (${t.reviewNote} IS NULL OR (${t.reviewedAt} IS NOT NULL AND length(btrim(${t.reviewNote})) > 0))`,
  ),
]);

/**
 * Who is told of a break-glass: the clinicians who recorded the patient's
 * restricted records when the glass was broken, and anyone whose record the
 * grant opens later (the facility admin sees every one). One row per member
 * per grant, never changed.
 */
export const breakGlassAlerts = pgTable("break_glass_alerts", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  grantId: uuid().notNull(),
  membershipId: uuid().notNull(),
}, t => [
  unique("break_glass_alerts_grant_member_key").on(t.grantId, t.membershipId),
  foreignKey({ name: "break_glass_alerts_grant_fk", columns: [t.facilityId, t.grantId], foreignColumns: [breakGlassGrants.facilityId, breakGlassGrants.id] }),
  foreignKey({ name: "break_glass_alerts_membership_fk", columns: [t.facilityId, t.membershipId], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("break_glass_alerts_membership_index").on(t.facilityId, t.membershipId),
]);

// ---------------------------------------------------------------------------
// The clinical record (SCHEMA.md §8)
// ---------------------------------------------------------------------------

/** The plausible-range CHECK for each vital sign, from `lib/vital-signs.ts`. */
function plausibleVitalSign(code: unknown, value: unknown) {
  const branches = Object.entries(VITAL_SIGNS).map(([vital, range]) => {
    assertDdlSafe("observations", [vital]);
    if (!Number.isFinite(range.min) || !Number.isFinite(range.max))
      throw new Error(`observations: no numeric range for ${vital}`);
    return sql`WHEN ${sql.raw(`'${vital}'`)} THEN ${value} BETWEEN ${sql.raw(`${range.min} AND ${range.max}`)}`;
  });
  return check("observations_value_plausible", sql`CASE ${code} ${sql.join(branches, sql` `)} ELSE false END`);
}

/**
 * One vital sign taken during an encounter: at triage, in the clinic, on the
 * ward. A reading taken with others (a set at triage) shares their
 * `observed_at`. Values outside what a real reading can be are refused by a
 * CHECK; a wrong value is marked entered in error, with a reason, and never
 * edited (a trigger, migration 0046).
 */
export const observations = pgTable("observations", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  code: text().$type<
    | "temperature"
    | "pulse"
    | "respiratory_rate"
    | "bp_systolic"
    | "bp_diastolic"
    | "spo2"
    | "weight"
    | "height"
    | "muac"
    | "blood_glucose"
    | "pain_score"
  >().notNull(),
  /** In the vital sign's one unit (`lib/vital-signs.ts`). */
  value: numeric({ precision: 7, scale: 2, mode: "string" }).notNull(),
  observedAt: timestamp({ withTimezone: true }).notNull(),
  recordedAt: timestamp({ withTimezone: true }).notNull(),
  /** The membership that took it (rule 25). */
  recordedBy: uuid().notNull(),
  enteredInErrorAt: timestamp({ withTimezone: true }),
  enteredInErrorBy: uuid(),
  enteredInErrorReason: text(),
}, t => [
  unique("observations_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "observations_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "observations_recorded_by_fk", columns: [t.facilityId, t.recordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "observations_entered_in_error_by_fk", columns: [t.facilityId, t.enteredInErrorBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("observations_encounter_index").on(t.facilityId, t.encounterId, t.observedAt),
  oneOf("observations_code_known", t.code, [
    "temperature",
    "pulse",
    "respiratory_rate",
    "bp_systolic",
    "bp_diastolic",
    "spo2",
    "weight",
    "height",
    "muac",
    "blood_glucose",
    "pain_score",
  ]),
  plausibleVitalSign(t.code, t.value),
  check(
    "observations_error_complete",
    sql`(${t.enteredInErrorAt} IS NULL AND ${t.enteredInErrorBy} IS NULL AND ${t.enteredInErrorReason} IS NULL)
      OR (${t.enteredInErrorAt} IS NOT NULL AND ${t.enteredInErrorBy} IS NOT NULL
          AND ${t.enteredInErrorReason} IS NOT NULL AND length(btrim(${t.enteredInErrorReason})) > 0)`,
  ),
]);

/**
 * The medicines a prescription may name, at generic level (P3 slice 4b): a
 * shared reference table (CLAUDE.md rule 1), with no facility_id, read-only
 * to the app role and loaded by `pnpm drugs:load` from a file in this
 * system's own format (`lib/drug-catalogue-load.ts`), to be filled from
 * PPB's Generic Products list (SPEC.md §2); a code a later load lacks is retired,
 * never deleted, since past prescriptions name it.
 */
export const drugCatalogue = pgTable("drug_catalogue", {
  /** e.g. `PCM-500-TAB`. */
  code: text().primaryKey(),
  /** The generic name, combinations joined with `/`: `Amoxicillin/Clavulanic acid`. */
  genericName: text().notNull(),
  /** As printed, e.g. `500 mg` or `125 mg/5 mL`. */
  strength: text().notNull(),
  /** As printed, e.g. `Tablet`, `Oral suspension`. */
  form: text().notNull(),
  /** What a dose is counted in, e.g. `tablet`, `mL`: prescribed quantities are in it. */
  doseUnit: text().notNull(),
  /** The usual route; a prescription may give another. */
  route: text().$type<
    "oral" | "sublingual" | "iv" | "im" | "sc" | "intradermal" | "topical" | "rectal" | "vaginal" | "inhaled" | "nasal" | "ophthalmic" | "otic"
  >().notNull(),
  /** A controlled drug's schedule (rule 12); null for one that is not. */
  controlledSchedule: text().$type<"I" | "II" | "III" | "IV">(),
  loadedAt: timestamp({ withTimezone: true }).notNull(),
  retiredAt: timestamp({ withTimezone: true }),
}, t => [
  check("drug_catalogue_code_shape", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9._/-]{0,31}$'`),
  check(
    "drug_catalogue_text_present",
    sql`length(btrim(${t.genericName})) > 0 AND length(btrim(${t.strength})) > 0
      AND length(btrim(${t.form})) > 0 AND length(btrim(${t.doseUnit})) > 0`,
  ),
  oneOf("drug_catalogue_route_known", t.route, ["oral", "sublingual", "iv", "im", "sc", "intradermal", "topical", "rectal", "vaginal", "inhaled", "nasal", "ophthalmic", "otic"]),
  oneOf("drug_catalogue_controlled_schedule_known", t.controlledSchedule, ["I", "II", "III", "IV"]),
]);

/**
 * What a patient is allergic to, or a recorded "no known allergies", which
 * is not the same as nobody having asked. Kept per patient, not per visit,
 * and shown wherever a drug is prescribed or given.
 *
 * Ended, never deleted: entered in error, or no longer applying (recording an
 * allergy ends a standing "no known allergies"). A drug allergy may name a
 * catalogue drug (P3 slice 4b), which prescribing checks by generic name; it
 * is still described as told. Other alerts get their own table when one is
 * needed.
 */
export const patientAllergies = pgTable("patient_allergies", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  category: text().$type<"drug" | "food" | "environment" | "other" | "none_known">().notNull(),
  /** What the patient reacts to, as told; null for "no known allergies". */
  allergen: text(),
  /** The catalogue drug a drug allergy is to, when one fits; prescribing checks it. */
  drugCode: text().references(() => drugCatalogue.code),
  reaction: text(),
  severity: text().$type<"mild" | "moderate" | "severe">(),
  recordedAt: timestamp({ withTimezone: true }).notNull(),
  recordedBy: uuid().notNull(),
  removedAt: timestamp({ withTimezone: true }),
  removedBy: uuid(),
  removalReason: text().$type<"entered_in_error" | "no_longer_applies">(),
}, t => [
  unique("patient_allergies_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "patient_allergies_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "patient_allergies_recorded_by_fk", columns: [t.facilityId, t.recordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "patient_allergies_removed_by_fk", columns: [t.facilityId, t.removedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("patient_allergies_patient_index").on(t.facilityId, t.patientId),
  uniqueIndex("patient_allergies_one_none_known")
    .on(t.patientId)
    .where(sql`${t.category} = 'none_known' AND ${t.removedAt} IS NULL`),
  oneOf("patient_allergies_category_known", t.category, ["drug", "food", "environment", "other", "none_known"]),
  oneOf("patient_allergies_severity_known", t.severity, ["mild", "moderate", "severe"]),
  oneOf("patient_allergies_removal_reason_known", t.removalReason, ["entered_in_error", "no_longer_applies"]),
  check("patient_allergies_drug_is_a_drug_allergy", sql`${t.drugCode} IS NULL OR ${t.category} = 'drug'`),
  check(
    "patient_allergies_allergen_unless_none_known",
    sql`(${t.category} = 'none_known' AND ${t.allergen} IS NULL AND ${t.reaction} IS NULL AND ${t.severity} IS NULL)
      OR (${t.category} <> 'none_known' AND ${t.allergen} IS NOT NULL AND length(btrim(${t.allergen})) > 0)`,
  ),
  check(
    "patient_allergies_removal_complete",
    sql`(${t.removedAt} IS NULL AND ${t.removedBy} IS NULL AND ${t.removalReason} IS NULL)
      OR (${t.removedAt} IS NOT NULL AND ${t.removedBy} IS NOT NULL AND ${t.removalReason} IS NOT NULL)`,
  ),
]);

/**
 * ICD-11 for Mortality and Morbidity Statistics (MMS), the diagnosis codes
 * SHA claims and MOH reports use (SPEC.md §4, question 8, decided
 * 2026-11-10). A shared reference table (CLAUDE.md rule 1): no `facility_id`,
 * read-only to the app role, loaded by `pnpm icd11:load` from WHO's release
 * file (`lib/icd11-load.ts`).
 *
 * WHO's licence (CC BY-ND 3.0 IGO, icd.who.int) lets software store the
 * classification provided each code keeps its title and URI, which is why
 * all three are here, and why a diagnosis copies all three. Chapters 01–25
 * only: extension codes (X) qualify other codes and are never a diagnosis on
 * their own, and the supplementary chapters (V, 26) are not loaded.
 * `is_residual` and `retired_at` are this system's own fields, not WHO's.
 */
export const icdCodes = pgTable("icd_codes", {
  /** e.g. `1F40.0`. */
  code: text().primaryKey(),
  /** As WHO titles it, without the depth markers its file prefixes. */
  title: text().notNull(),
  /** The MMS linearization URI, which every code has (residual ones have no foundation URI). */
  uri: text().notNull(),
  /** `01` to `25`. */
  chapter: text().notNull(),
  /** Only a leaf is coded as a diagnosis: a code with children is too broad. */
  isLeaf: boolean().notNull(),
  /** "Other specified" (`.Y`) or "unspecified" (`.Z`). */
  isResidual: boolean().notNull(),
  /** The release this code was last loaded from, e.g. `2026-01`. */
  release: text().notNull(),
  /** Set when a later release no longer has the code. Past diagnoses keep it. */
  retiredAt: timestamp({ withTimezone: true }),
}, t => [
  check("icd_codes_code_shape", sql`${t.code} ~ '^[0-9A-Z]{4}(\\.[0-9A-Z]{1,2})*$'`),
  check("icd_codes_chapter_shape", sql`${t.chapter} ~ '^(0[1-9]|1[0-9]|2[0-5])$'`),
  check("icd_codes_release_shape", sql`${t.release} ~ '^[0-9]{4}-[0-9]{2}$'`),
  check("icd_codes_uri_shape", sql`${t.uri} LIKE 'http://id.who.int/icd/release/11/%'`),
]);

/**
 * A diagnosis made during an encounter, coded in ICD-11 (rule 8). The code's
 * title, URI and release are copied as diagnosed (rule 7, and WHO's licence),
 * so a later release never changes what was recorded.
 *
 * Provisional or confirmed; principal or secondary, with at most one standing
 * principal per encounter (what a claim names first). It moves only forward:
 * a provisional diagnosis is confirmed once; the principal may be moved to
 * another; a diagnosis is ended once, as ruled out or entered in error, and
 * never edited or deleted (trigger, migration 0049).
 */
export const diagnoses = pgTable("diagnoses", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  icdCode: text().notNull().references(() => icdCodes.code),
  icdTitle: text().notNull(),
  icdUri: text().notNull(),
  icdRelease: text().notNull(),
  certainty: text().$type<"provisional" | "confirmed">().notNull(),
  rank: text().$type<"principal" | "secondary">().notNull(),
  diagnosedAt: timestamp({ withTimezone: true }).notNull(),
  /** The membership that made it (rule 25). */
  diagnosedBy: uuid().notNull(),
  /** When a provisional diagnosis was confirmed, and by whom. */
  confirmedAt: timestamp({ withTimezone: true }),
  confirmedBy: uuid(),
  endedAt: timestamp({ withTimezone: true }),
  endedBy: uuid(),
  endReason: text().$type<"ruled_out" | "entered_in_error">(),
}, t => [
  unique("diagnoses_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "diagnoses_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "diagnoses_diagnosed_by_fk", columns: [t.facilityId, t.diagnosedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "diagnoses_confirmed_by_fk", columns: [t.facilityId, t.confirmedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "diagnoses_ended_by_fk", columns: [t.facilityId, t.endedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("diagnoses_encounter_index").on(t.facilityId, t.encounterId, t.diagnosedAt),
  uniqueIndex("diagnoses_one_standing_principal")
    .on(t.encounterId)
    .where(sql`${t.rank} = 'principal' AND ${t.endedAt} IS NULL`),
  oneOf("diagnoses_certainty_known", t.certainty, ["provisional", "confirmed"]),
  oneOf("diagnoses_rank_known", t.rank, ["principal", "secondary"]),
  oneOf("diagnoses_end_reason_known", t.endReason, ["ruled_out", "entered_in_error"]),
  check(
    "diagnoses_confirmation",
    sql`(${t.confirmedAt} IS NULL AND ${t.confirmedBy} IS NULL)
      OR (${t.confirmedAt} IS NOT NULL AND ${t.confirmedBy} IS NOT NULL AND ${t.certainty} = 'confirmed')`,
  ),
  check(
    "diagnoses_end_complete",
    sql`(${t.endedAt} IS NULL AND ${t.endedBy} IS NULL AND ${t.endReason} IS NULL)
      OR (${t.endedAt} IS NOT NULL AND ${t.endedBy} IS NOT NULL AND ${t.endReason} IS NOT NULL)`,
  ),
]);

/**
 * A clinical note on an encounter (P3 slice 3b): a consultation note in the
 * sections of an outpatient card, a nursing note, or an addendum to a signed
 * note. `status` is lifecycle only.
 *
 * A note is drafted and edited by its author alone, then signed, which
 * freezes it (rule 19): a signed note is corrected only by an addendum, which
 * is written signed. A draft may be discarded, never deleted. A signed note
 * written on the wrong patient's record is marked entered in error, with a
 * reason, and stays on the record. The trigger `clinical_notes_lifecycle`
 * (migration 0051) holds all of this for every role.
 */
export const clinicalNotes = pgTable("clinical_notes", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  kind: text().$type<"consultation" | "nursing" | "addendum">().notNull(),
  /** The signed note an addendum corrects or adds to. */
  addendumOf: uuid(),
  /** A consultation note's sections; at least one is written. */
  presentingComplaint: text(),
  history: text(),
  examination: text(),
  plan: text(),
  /** A nursing note's or an addendum's text. */
  text: text(),
  status: text().$type<"draft" | "signed" | "discarded">().notNull(),
  /** The author: the membership that wrote it and signs it (rule 25). */
  writtenBy: uuid().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull(),
  signedAt: timestamp({ withTimezone: true }),
  discardedAt: timestamp({ withTimezone: true }),
  enteredInErrorAt: timestamp({ withTimezone: true }),
  enteredInErrorBy: uuid(),
  enteredInErrorReason: text(),
  /** Marked sensitive by its author, once and for good (rule 27). An addendum follows its note. */
  sensitiveCategory: text().$type<"hiv" | "mental_health" | "gbv" | "reproductive_health">(),
}, t => [
  unique("clinical_notes_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "clinical_notes_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "clinical_notes_addendum_of_fk", columns: [t.facilityId, t.addendumOf], foreignColumns: [t.facilityId, t.id] }),
  foreignKey({ name: "clinical_notes_written_by_fk", columns: [t.facilityId, t.writtenBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "clinical_notes_entered_in_error_by_fk", columns: [t.facilityId, t.enteredInErrorBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("clinical_notes_encounter_index").on(t.facilityId, t.encounterId, t.createdAt),
  index("clinical_notes_addendum_of_index").on(t.facilityId, t.addendumOf),
  oneOf("clinical_notes_kind_known", t.kind, ["consultation", "nursing", "addendum"]),
  oneOf("clinical_notes_status_known", t.status, ["draft", "signed", "discarded"]),
  oneOf("clinical_notes_sensitive_category_known", t.sensitiveCategory, ["hiv", "mental_health", "gbv", "reproductive_health"]),
  check("clinical_notes_addendum_follows_its_note", sql`${t.kind} <> 'addendum' OR ${t.sensitiveCategory} IS NULL`),
  check(
    "clinical_notes_shape",
    sql`(${t.kind} = 'consultation' AND ${t.text} IS NULL AND ${t.addendumOf} IS NULL
          AND num_nonnulls(${t.presentingComplaint}, ${t.history}, ${t.examination}, ${t.plan}) >= 1)
      OR (${t.kind} = 'nursing' AND ${t.text} IS NOT NULL AND ${t.addendumOf} IS NULL
          AND num_nonnulls(${t.presentingComplaint}, ${t.history}, ${t.examination}, ${t.plan}) = 0)
      OR (${t.kind} = 'addendum' AND ${t.text} IS NOT NULL AND ${t.addendumOf} IS NOT NULL
          AND num_nonnulls(${t.presentingComplaint}, ${t.history}, ${t.examination}, ${t.plan}) = 0)`,
  ),
  check(
    "clinical_notes_text_present",
    sql`(${t.text} IS NULL OR length(btrim(${t.text})) > 0)
      AND (${t.presentingComplaint} IS NULL OR length(btrim(${t.presentingComplaint})) > 0)
      AND (${t.history} IS NULL OR length(btrim(${t.history})) > 0)
      AND (${t.examination} IS NULL OR length(btrim(${t.examination})) > 0)
      AND (${t.plan} IS NULL OR length(btrim(${t.plan})) > 0)`,
  ),
  check(
    "clinical_notes_lifecycle",
    sql`(${t.status} = 'draft' AND ${t.signedAt} IS NULL AND ${t.discardedAt} IS NULL)
      OR (${t.status} = 'signed' AND ${t.signedAt} IS NOT NULL AND ${t.discardedAt} IS NULL)
      OR (${t.status} = 'discarded' AND ${t.discardedAt} IS NOT NULL AND ${t.signedAt} IS NULL)`,
  ),
  check(
    "clinical_notes_error_complete",
    sql`(${t.enteredInErrorAt} IS NULL AND ${t.enteredInErrorBy} IS NULL AND ${t.enteredInErrorReason} IS NULL)
      OR (${t.enteredInErrorAt} IS NOT NULL AND ${t.enteredInErrorBy} IS NOT NULL AND ${t.status} = 'signed'
          AND ${t.enteredInErrorReason} IS NOT NULL AND length(btrim(${t.enteredInErrorReason})) > 0)`,
  ),
]);

// ---------------------------------------------------------------------------
// Orders and the lab catalogue (SCHEMA.md §8, P3 slice 4a)
// ---------------------------------------------------------------------------

/**
 * A test the facility's lab does: the specimen it takes and the `lab`
 * billable item it is charged as, whose code and name it goes by. Kept by
 * the facility admin and the lab supervisor; retired, never removed.
 */
export const labTests = pgTable("lab_tests", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  billableItemId: uuid().notNull(),
  specimenType: text().$type<"blood" | "urine" | "stool" | "sputum" | "swab" | "csf" | "body_fluid" | "other">().notNull(),
  /** Offered for ordering; a test whose reagents run out is retired for a while. */
  isActive: boolean().default(true).notNull(),
  /** A sensitive test (an HIV test, a CD4 count): its orders and results are restricted (rule 27). */
  sensitiveCategory: text().$type<"hiv" | "mental_health" | "gbv" | "reproductive_health">(),
  createdAt: createdAt(),
}, t => [
  unique("lab_tests_facility_id_id_key").on(t.facilityId, t.id),
  // One test per item, so a lab charge names the test it was for.
  unique("lab_tests_billable_item_key").on(t.facilityId, t.billableItemId),
  foreignKey({ name: "lab_tests_billable_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  oneOf("lab_tests_specimen_type_known", t.specimenType, ["blood", "urine", "stool", "sputum", "swab", "csf", "body_fluid", "other"]),
  oneOf("lab_tests_sensitive_category_known", t.sensitiveCategory, ["hiv", "mental_health", "gbv", "reproductive_health"]),
]);

/**
 * One value a test reports, e.g. haemoglobin in a full blood count: a number
 * with a unit, a choice from a list, or free text. A number's reference
 * ranges are in `lab_reference_ranges`; a choice's abnormal answers here.
 */
export const labAnalytes = pgTable("lab_analytes", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  labTestId: uuid().notNull(),
  /** Unique within its test, e.g. `HGB` (rule 8). */
  code: text().notNull(),
  name: text().notNull(),
  /** Its place in the test's report, from 0. */
  position: integer().notNull(),
  resultType: text().$type<"numeric" | "choice" | "text">().notNull(),
  /** A number's unit, e.g. `g/dL`; none for a ratio or a count without one. */
  unit: text(),
  /** A choice's answers, in the order offered. */
  choices: text().array(),
  /** The answers flagged abnormal, among `choices`; may be none. */
  abnormalChoices: text().array(),
  /** A number below or above these is critical: someone is told at once (5b). */
  criticalLow: numeric({ mode: "number" }),
  criticalHigh: numeric({ mode: "number" }),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("lab_analytes_facility_id_id_key").on(t.facilityId, t.id),
  unique("lab_analytes_test_code_key").on(t.labTestId, t.code),
  foreignKey({ name: "lab_analytes_test_fk", columns: [t.facilityId, t.labTestId], foreignColumns: [labTests.facilityId, labTests.id] }),
  oneOf("lab_analytes_result_type_known", t.resultType, ["numeric", "choice", "text"]),
  check("lab_analytes_code_shape", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9._%#-]{0,15}$'`),
  check("lab_analytes_name_present", sql`length(btrim(${t.name})) > 0`),
  check("lab_analytes_position_nonnegative", sql`${t.position} >= 0`),
  check(
    "lab_analytes_shape",
    sql`(${t.resultType} = 'numeric' AND ${t.choices} IS NULL AND ${t.abnormalChoices} IS NULL
          AND (${t.unit} IS NULL OR length(btrim(${t.unit})) > 0)
          AND (${t.criticalLow} IS NULL OR ${t.criticalHigh} IS NULL OR ${t.criticalLow} < ${t.criticalHigh}))
      OR (${t.resultType} = 'choice' AND ${t.unit} IS NULL AND ${t.criticalLow} IS NULL AND ${t.criticalHigh} IS NULL
          AND ${t.choices} IS NOT NULL AND cardinality(${t.choices}) >= 2
          AND ${t.abnormalChoices} IS NOT NULL AND ${t.abnormalChoices} <@ ${t.choices})
      OR (${t.resultType} = 'text' AND ${t.unit} IS NULL AND ${t.choices} IS NULL AND ${t.abnormalChoices} IS NULL
          AND ${t.criticalLow} IS NULL AND ${t.criticalHigh} IS NULL)`,
  ),
]);

/**
 * A numeric analyte's normal range for one sex and age band. Ages are in
 * days, from (inclusive) and to (exclusive; none for every age after), so a
 * newborn's range can differ from an infant's. Replaced as a set: the old
 * rows are retired, never edited, and a result keeps the range it was
 * judged by (5b). Current ranges never overlap (`lab_reference_ranges_no_overlap`).
 */
export const labReferenceRanges = pgTable("lab_reference_ranges", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  analyteId: uuid().notNull(),
  sex: text().$type<"any" | "male" | "female">().notNull(),
  ageFromDays: integer().notNull(),
  ageToDays: integer(),
  low: numeric({ mode: "number" }),
  high: numeric({ mode: "number" }),
  createdAt: createdAt(),
  retiredAt: timestamp({ withTimezone: true }),
}, t => [
  unique("lab_reference_ranges_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "lab_reference_ranges_analyte_fk", columns: [t.facilityId, t.analyteId], foreignColumns: [labAnalytes.facilityId, labAnalytes.id] }),
  index("lab_reference_ranges_current_index").on(t.facilityId, t.analyteId).where(sql`${t.retiredAt} IS NULL`),
  oneOf("lab_reference_ranges_sex_known", t.sex, ["any", "male", "female"]),
  check("lab_reference_ranges_ages", sql`${t.ageFromDays} >= 0 AND (${t.ageToDays} IS NULL OR ${t.ageToDays} > ${t.ageFromDays})`),
  check(
    "lab_reference_ranges_bounds",
    sql`num_nonnulls(${t.low}, ${t.high}) >= 1 AND (${t.low} IS NULL OR ${t.high} IS NULL OR ${t.low} < ${t.high})`,
  ),
]);

/**
 * Work asked for on an encounter, at one time: lab tests and services
 * (P3 slice 4a; medicines in 4b). Ordered by a clinician (rule 25), or, for
 * a walk-in lab client, entered from an outside requester's form or asked
 * for by the client. Written once, never changed: its items carry the
 * lifecycle.
 */
export const orders = pgTable("orders", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  urgency: text().$type<"routine" | "urgent">().notNull(),
  /** Why it is asked for, for whoever does it, e.g. "fever for 3 days". */
  indication: text(),
  /** The clinician who ordered it; null for a walk-in's request. */
  orderedBy: uuid(),
  /** A walk-in's outside requester, as the request form names them. */
  requesterName: text(),
  requesterFacility: text(),
  requesterLicence: text(),
  /** A walk-in asking for a test themselves, with no requester. */
  selfRequested: boolean().default(false).notNull(),
  /** Who put it in: the ordering clinician, or the clerk or lab member for a walk-in. */
  enteredBy: uuid().notNull(),
  orderedAt: timestamp({ withTimezone: true }).notNull(),
  /** A prescription's printed `RX-` document, issued as it is signed. */
  documentId: uuid(),
}, t => [
  unique("orders_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "orders_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "orders_ordered_by_fk", columns: [t.facilityId, t.orderedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "orders_entered_by_fk", columns: [t.facilityId, t.enteredBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "orders_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  uniqueIndex("orders_one_per_document").on(t.documentId).where(sql`${t.documentId} IS NOT NULL`),
  index("orders_encounter_index").on(t.facilityId, t.encounterId, t.orderedAt),
  oneOf("orders_urgency_known", t.urgency, ["routine", "urgent"]),
  // A prescription is a clinician's.
  check("orders_prescription_prescribed", sql`${t.documentId} IS NULL OR ${t.orderedBy} IS NOT NULL`),
  // Exactly one of: a clinician here, an outside requester, the client themselves.
  check(
    "orders_one_requester",
    sql`num_nonnulls(${t.orderedBy}, ${t.requesterName}) + ${t.selfRequested}::int = 1
      AND (${t.requesterName} IS NULL) = (${t.requesterFacility} IS NULL)
      AND (${t.requesterLicence} IS NULL OR ${t.requesterName} IS NOT NULL)
      AND (${t.orderedBy} IS NULL OR ${t.orderedBy} = ${t.enteredBy})`,
  ),
  check(
    "orders_text_present",
    sql`(${t.indication} IS NULL OR length(btrim(${t.indication})) > 0)
      AND (${t.requesterName} IS NULL OR length(btrim(${t.requesterName})) > 0)
      AND (${t.requesterFacility} IS NULL OR length(btrim(${t.requesterFacility})) > 0)
      AND (${t.requesterLicence} IS NULL OR length(btrim(${t.requesterLicence})) > 0)`,
  ),
]);

/**
 * One thing an order asks for: a lab test or a billable service, by typed
 * foreign key (rule 22). Charged as it is ordered (`charges.order_item_id`).
 * `ordered` until done (a lab test once its specimen is collected, in 5a; a
 * service once a clinician marks it performed) or cancelled, which cancels
 * its charge while unbilled.
 */
export const orderItems = pgTable("order_items", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  orderId: uuid().notNull(),
  /** Its place on its order, from 0, as asked for: a prescription's paper lists its medicines in this order. */
  position: integer().notNull(),
  labTestId: uuid(),
  /** A lab test's specimen type as ordered, frozen with it: the catalogue may change since. */
  specimenType: text().$type<"blood" | "urine" | "stool" | "sputum" | "swab" | "csf" | "body_fluid" | "other">(),
  /** A service's item: a procedure, imaging or other service. */
  billableItemId: uuid(),
  /** A medicine (P3 slice 4b), charged when dispensed (P4), not when prescribed. */
  drugCode: text(),
  /** The drug as prescribed, copied from the catalogue (rule 7): `Paracetamol 500 mg Tablet`. */
  drugDescription: text(),
  /** Each dose, in `doseUnit` (copied from the catalogue): 1 tablet, 5 mL. */
  doseAmount: numeric({ precision: 11, scale: 3, mode: "string" }),
  doseUnit: text(),
  route: text().$type<
    "oral" | "sublingual" | "iv" | "im" | "sc" | "intradermal" | "topical" | "rectal" | "vaginal" | "inhaled" | "nasal" | "ophthalmic" | "otic"
  >(),
  frequency: text().$type<"od" | "bd" | "tds" | "qid" | "nocte" | "prn" | "stat">(),
  /** Days to take it: none for a single dose (stat), optional when needed (prn). */
  durationDays: integer(),
  /** In dose units: worked out from a regular frequency unless the prescriber gave it. */
  quantity: numeric({ precision: 11, scale: 3, mode: "string" }),
  instructions: text(),
  /** Why it is prescribed despite a recorded allergy to it (audited). */
  allergyOverrideReason: text(),
  status: text().$type<"ordered" | "done" | "cancelled">().notNull(),
  doneAt: timestamp({ withTimezone: true }),
  doneBy: uuid(),
  cancelledAt: timestamp({ withTimezone: true }),
  cancelledBy: uuid(),
  cancellationReason: text(),
}, t => [
  unique("order_items_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "order_items_order_fk", columns: [t.facilityId, t.orderId], foreignColumns: [orders.facilityId, orders.id] }),
  foreignKey({ name: "order_items_lab_test_fk", columns: [t.facilityId, t.labTestId], foreignColumns: [labTests.facilityId, labTests.id] }),
  foreignKey({ name: "order_items_billable_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  foreignKey({ name: "order_items_drug_fk", columns: [t.drugCode], foreignColumns: [drugCatalogue.code] }),
  foreignKey({ name: "order_items_done_by_fk", columns: [t.facilityId, t.doneBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "order_items_cancelled_by_fk", columns: [t.facilityId, t.cancelledBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("order_items_order_index").on(t.facilityId, t.orderId),
  unique("order_items_order_position_key").on(t.orderId, t.position),
  check("order_items_position_nonnegative", sql`${t.position} >= 0`),
  // The same test or service once per order; a repeat is a later order.
  uniqueIndex("order_items_lab_test_once").on(t.orderId, t.labTestId).where(sql`${t.labTestId} IS NOT NULL`),
  uniqueIndex("order_items_service_once").on(t.orderId, t.billableItemId).where(sql`${t.billableItemId} IS NOT NULL`),
  uniqueIndex("order_items_drug_once").on(t.orderId, t.drugCode).where(sql`${t.drugCode} IS NOT NULL`),
  oneOf("order_items_status_known", t.status, ["ordered", "done", "cancelled"]),
  oneOf("order_items_specimen_type_known", t.specimenType, ["blood", "urine", "stool", "sputum", "swab", "csf", "body_fluid", "other"]),
  check("order_items_specimen_type_of_a_test", sql`(${t.labTestId} IS NULL) = (${t.specimenType} IS NULL)`),
  oneOf("order_items_route_known", t.route, ["oral", "sublingual", "iv", "im", "sc", "intradermal", "topical", "rectal", "vaginal", "inhaled", "nasal", "ophthalmic", "otic"]),
  oneOf("order_items_frequency_known", t.frequency, ["od", "bd", "tds", "qid", "nocte", "prn", "stat"]),
  check("order_items_one_kind", sql`num_nonnulls(${t.labTestId}, ${t.billableItemId}, ${t.drugCode}) = 1`),
  // A medicine's columns exactly when it is one: the drug as prescribed, a
  // dose, a route, a frequency and a quantity; a duration for a regular
  // frequency, none for a single dose.
  check(
    "order_items_medication_shape",
    sql`(${t.drugCode} IS NULL AND num_nonnulls(${t.drugDescription}, ${t.doseAmount}, ${t.doseUnit}, ${t.route}, ${t.frequency},
          ${t.durationDays}, ${t.quantity}, ${t.instructions}, ${t.allergyOverrideReason}) = 0)
      OR (${t.drugCode} IS NOT NULL AND ${t.drugDescription} IS NOT NULL AND ${t.doseUnit} IS NOT NULL
          AND ${t.route} IS NOT NULL AND ${t.frequency} IS NOT NULL
          AND ${t.doseAmount} IS NOT NULL AND ${t.doseAmount} > 0 AND ${t.quantity} IS NOT NULL AND ${t.quantity} > 0
          AND CASE ${t.frequency}
                WHEN 'stat' THEN ${t.durationDays} IS NULL
                WHEN 'prn' THEN ${t.durationDays} IS NULL OR ${t.durationDays} > 0
                ELSE ${t.durationDays} IS NOT NULL AND ${t.durationDays} > 0
              END
          AND (${t.instructions} IS NULL OR length(btrim(${t.instructions})) > 0)
          AND (${t.allergyOverrideReason} IS NULL OR length(btrim(${t.allergyOverrideReason})) > 0))`,
  ),
  check(
    "order_items_lifecycle",
    sql`(${t.status} = 'ordered' AND num_nonnulls(${t.doneAt}, ${t.doneBy}, ${t.cancelledAt}, ${t.cancelledBy}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'done' AND ${t.doneAt} IS NOT NULL AND ${t.doneBy} IS NOT NULL
          AND num_nonnulls(${t.cancelledAt}, ${t.cancelledBy}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'cancelled' AND ${t.cancelledAt} IS NOT NULL AND ${t.cancelledBy} IS NOT NULL
          AND ${t.cancellationReason} IS NOT NULL AND length(btrim(${t.cancellationReason})) > 0
          AND num_nonnulls(${t.doneAt}, ${t.doneBy}) = 0)`,
  ),
]);

/**
 * A specimen taken for ordered lab tests (P3 slice 5a), with its accession
 * number from the facility's daily `L-` series. It covers the tests its
 * collector picked from one order, all of one specimen type, and taking it
 * marks them done (decided 2026-11-11). Collected, then received by the lab
 * (at once when the lab collected it), or rejected for a stated reason; a
 * rejected specimen keeps its number, and its tests are recollected on a
 * new one.
 */
export const specimens = pgTable("specimens", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  orderId: uuid().notNull(),
  /** `L-20261111-017`. */
  accessionNumber: text().notNull(),
  specimenType: text().$type<"blood" | "urine" | "stool" | "sputum" | "swab" | "csf" | "body_fluid" | "other">().notNull(),
  status: text().$type<"collected" | "received" | "rejected">().notNull(),
  collectedAt: timestamp({ withTimezone: true }).notNull(),
  /** Who took it (rule 25). */
  collectedBy: uuid().notNull(),
  receivedAt: timestamp({ withTimezone: true }),
  receivedBy: uuid(),
  rejectedAt: timestamp({ withTimezone: true }),
  rejectedBy: uuid(),
  rejectionReason: text().$type<"haemolysed" | "clotted" | "insufficient" | "wrong_container" | "mislabelled" | "leaked" | "too_old" | "request_mismatch" | "no_request_form" | "lipaemic_or_icteric" | "contaminated" | "wrong_timing" | "other">(),
  rejectionNote: text(),
  /** The rejected specimen this one was taken again for. */
  recollectionOf: uuid(),
  /**
   * The transaction that took it, set by the database and never changed:
   * only that transaction links tests to it (0066).
   */
  takenInXact: bigint({ mode: "number" }).notNull().default(sql`txid_current()`),
}, t => [
  unique("specimens_facility_id_id_key").on(t.facilityId, t.id),
  unique("specimens_facility_id_accession_number_key").on(t.facilityId, t.accessionNumber),
  foreignKey({ name: "specimens_order_fk", columns: [t.facilityId, t.orderId], foreignColumns: [orders.facilityId, orders.id] }),
  foreignKey({ name: "specimens_collected_by_fk", columns: [t.facilityId, t.collectedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "specimens_received_by_fk", columns: [t.facilityId, t.receivedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "specimens_rejected_by_fk", columns: [t.facilityId, t.rejectedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "specimens_recollection_of_fk", columns: [t.facilityId, t.recollectionOf], foreignColumns: [t.facilityId, t.id] }),
  // Taken again once: a second recollection is of the new specimen.
  uniqueIndex("specimens_recollected_once").on(t.recollectionOf).where(sql`${t.recollectionOf} IS NOT NULL`),
  index("specimens_order_index").on(t.facilityId, t.orderId),
  index("specimens_in_lab_index").on(t.facilityId, t.collectedAt).where(sql`${t.status} IN ('collected', 'received')`),
  oneOf("specimens_specimen_type_known", t.specimenType, ["blood", "urine", "stool", "sputum", "swab", "csf", "body_fluid", "other"]),
  oneOf("specimens_status_known", t.status, ["collected", "received", "rejected"]),
  oneOf("specimens_rejection_reason_known", t.rejectionReason, [
    "haemolysed",
    "clotted",
    "insufficient",
    "wrong_container",
    "mislabelled",
    "leaked",
    "too_old",
    "request_mismatch",
    "no_request_form",
    "lipaemic_or_icteric",
    "contaminated",
    "wrong_timing",
    "other",
  ]),
  check(
    "specimens_lifecycle",
    sql`(${t.status} = 'collected' AND num_nonnulls(${t.receivedAt}, ${t.receivedBy}, ${t.rejectedAt}, ${t.rejectedBy}, ${t.rejectionReason}, ${t.rejectionNote}) = 0)
      OR (${t.status} = 'received' AND ${t.receivedAt} IS NOT NULL AND ${t.receivedBy} IS NOT NULL
          AND num_nonnulls(${t.rejectedAt}, ${t.rejectedBy}, ${t.rejectionReason}, ${t.rejectionNote}) = 0)
      OR (${t.status} = 'rejected' AND ${t.rejectedAt} IS NOT NULL AND ${t.rejectedBy} IS NOT NULL AND ${t.rejectionReason} IS NOT NULL
          AND (${t.receivedAt} IS NULL) = (${t.receivedBy} IS NULL))`,
  ),
  check(
    "specimens_rejection_note",
    sql`(${t.rejectionNote} IS NULL OR length(btrim(${t.rejectionNote})) > 0)
      AND (${t.rejectionReason} IS DISTINCT FROM 'other' OR ${t.rejectionNote} IS NOT NULL)`,
  ),
  check(
    "specimens_in_order",
    sql`(${t.receivedAt} IS NULL OR ${t.receivedAt} >= ${t.collectedAt})
      AND (${t.rejectedAt} IS NULL OR ${t.rejectedAt} >= ${t.collectedAt})`,
  ),
]);

/**
 * Which ordered lab tests a specimen was taken for, each with its analytes
 * as the test had them then. Written with the specimen, never changed.
 */
export const specimenTests = pgTable("specimen_tests", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  specimenId: uuid().notNull(),
  orderItemId: uuid().notNull(),
  /**
   * The test's analytes in use when the specimen was taken: its numbers and
   * choices are what a result must give, whatever the catalogue says since.
   */
  analyteIds: uuid().array().notNull(),
}, t => [
  unique("specimen_tests_specimen_item_key").on(t.specimenId, t.orderItemId),
  // The target of a result's link to its test on the specimen (lab_results_specimen_test_fk).
  unique("specimen_tests_facility_specimen_item_key").on(t.facilityId, t.specimenId, t.orderItemId),
  foreignKey({ name: "specimen_tests_specimen_fk", columns: [t.facilityId, t.specimenId], foreignColumns: [specimens.facilityId, specimens.id] }),
  foreignKey({ name: "specimen_tests_order_item_fk", columns: [t.facilityId, t.orderItemId], foreignColumns: [orderItems.facilityId, orderItems.id] }),
  index("specimen_tests_order_item_index").on(t.facilityId, t.orderItemId),
]);

/**
 * One test's result on one specimen (P3 slice 5b): its analytes' values,
 * entered together and verified together by another lab member (decided
 * 2026-11-10). Entered results stay in the lab; a released or verified one
 * reaches the clinician. One lab member on night duty may release it
 * unverified, with a reason, for the next to verify (decided 2026-11-11). A
 * critical value needs who was told, how and when before it is released or
 * verified. A correction is a new version: the one it corrects is superseded
 * at once and stays on record.
 */
export const labResults = pgTable("lab_results", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  specimenId: uuid().notNull(),
  orderItemId: uuid().notNull(),
  /** 1, then one more for each correction. */
  version: integer().notNull(),
  /** Why a later version corrects the one before. */
  correctionReason: text(),
  status: text().$type<"entered" | "released" | "verified" | "superseded">().notNull(),
  enteredAt: timestamp({ withTimezone: true }).notNull(),
  enteredBy: uuid().notNull(),
  /** Any value outside its critical limits: someone must be told. */
  hasCritical: boolean().notNull(),
  releasedAt: timestamp({ withTimezone: true }),
  releasedBy: uuid(),
  releaseReason: text(),
  verifiedAt: timestamp({ withTimezone: true }),
  verifiedBy: uuid(),
  /** Who was told of a critical value, how and when, and who recorded it. */
  toldName: text(),
  toldHow: text().$type<"in_person" | "phone">(),
  toldAt: timestamp({ withTimezone: true }),
  toldRecordedBy: uuid(),
  supersededAt: timestamp({ withTimezone: true }),
}, t => [
  unique("lab_results_facility_id_id_key").on(t.facilityId, t.id),
  unique("lab_results_version_key").on(t.specimenId, t.orderItemId, t.version),
  foreignKey({ name: "lab_results_specimen_fk", columns: [t.facilityId, t.specimenId], foreignColumns: [specimens.facilityId, specimens.id] }),
  foreignKey({ name: "lab_results_order_item_fk", columns: [t.facilityId, t.orderItemId], foreignColumns: [orderItems.facilityId, orderItems.id] }),
  // A result is for a test the specimen was taken for, never another order's or another type's.
  foreignKey({ name: "lab_results_specimen_test_fk", columns: [t.facilityId, t.specimenId, t.orderItemId], foreignColumns: [specimenTests.facilityId, specimenTests.specimenId, specimenTests.orderItemId] }),
  foreignKey({ name: "lab_results_entered_by_fk", columns: [t.facilityId, t.enteredBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "lab_results_released_by_fk", columns: [t.facilityId, t.releasedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "lab_results_verified_by_fk", columns: [t.facilityId, t.verifiedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "lab_results_told_recorded_by_fk", columns: [t.facilityId, t.toldRecordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  // One current version of a test's result on a specimen.
  uniqueIndex("lab_results_one_current").on(t.specimenId, t.orderItemId).where(sql`${t.status} <> 'superseded'`),
  index("lab_results_order_item_index").on(t.facilityId, t.orderItemId),
  oneOf("lab_results_status_known", t.status, ["entered", "released", "verified", "superseded"]),
  oneOf("lab_results_told_how_known", t.toldHow, ["in_person", "phone"]),
  check("lab_results_version_positive", sql`${t.version} >= 1`),
  check(
    "lab_results_correction_reason",
    sql`(${t.version} = 1) = (${t.correctionReason} IS NULL)
      AND (${t.correctionReason} IS NULL OR length(btrim(${t.correctionReason})) > 0)`,
  ),
  check(
    "lab_results_lifecycle",
    sql`num_nonnulls(${t.releasedAt}, ${t.releasedBy}, ${t.releaseReason}) IN (0, 3)
      AND num_nonnulls(${t.verifiedAt}, ${t.verifiedBy}) IN (0, 2)
      AND (${t.releaseReason} IS NULL OR length(btrim(${t.releaseReason})) > 0)
      AND CASE ${t.status}
            WHEN 'entered' THEN num_nonnulls(${t.releasedAt}, ${t.verifiedAt}, ${t.supersededAt}) = 0
            WHEN 'released' THEN ${t.releasedAt} IS NOT NULL AND num_nonnulls(${t.verifiedAt}, ${t.supersededAt}) = 0
            WHEN 'verified' THEN ${t.verifiedAt} IS NOT NULL AND ${t.supersededAt} IS NULL
            ELSE ${t.supersededAt} IS NOT NULL
          END`,
  ),
  // Another lab member verifies (decided 2026-11-10), as rule 24 has it for money.
  check("lab_results_verified_by_another", sql`${t.verifiedBy} IS NULL OR ${t.verifiedBy} <> ${t.enteredBy}`),
  check(
    "lab_results_told",
    sql`num_nonnulls(${t.toldName}, ${t.toldHow}, ${t.toldAt}, ${t.toldRecordedBy}) IN (0, 4)
      AND (${t.toldName} IS NULL OR length(btrim(${t.toldName})) > 0)
      AND (NOT ${t.hasCritical} OR ${t.releasedAt} IS NULL AND ${t.verifiedAt} IS NULL OR ${t.toldName} IS NOT NULL)`,
  ),
]);

/**
 * One analyte's value in a result, frozen as judged: the analyte's code,
 * name and unit, the reference range and critical limits applied for the
 * patient's sex and age at collection, and the flag (rule 7). Written with
 * its result and never changed.
 */
export const labResultValues = pgTable("lab_result_values", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  resultId: uuid().notNull(),
  analyteId: uuid().notNull(),
  analyteCode: text().notNull(),
  analyteName: text().notNull(),
  resultType: text().$type<"numeric" | "choice" | "text">().notNull(),
  unit: text(),
  valueNumeric: numeric({ mode: "number" }),
  /** A choice's answer, or free text. */
  valueText: text(),
  rangeLow: numeric({ mode: "number" }),
  rangeHigh: numeric({ mode: "number" }),
  criticalLow: numeric({ mode: "number" }),
  criticalHigh: numeric({ mode: "number" }),
  flag: text().$type<"low" | "high" | "critical_low" | "critical_high" | "abnormal">(),
}, t => [
  unique("lab_result_values_result_analyte_key").on(t.resultId, t.analyteId),
  foreignKey({ name: "lab_result_values_result_fk", columns: [t.facilityId, t.resultId], foreignColumns: [labResults.facilityId, labResults.id] }),
  foreignKey({ name: "lab_result_values_analyte_fk", columns: [t.facilityId, t.analyteId], foreignColumns: [labAnalytes.facilityId, labAnalytes.id] }),
  oneOf("lab_result_values_result_type_known", t.resultType, ["numeric", "choice", "text"]),
  oneOf("lab_result_values_flag_known", t.flag, ["low", "high", "critical_low", "critical_high", "abnormal"]),
  check(
    "lab_result_values_shape",
    sql`(${t.resultType} = 'numeric' AND ${t.valueNumeric} IS NOT NULL AND ${t.valueText} IS NULL)
      OR (${t.resultType} <> 'numeric' AND ${t.valueText} IS NOT NULL AND length(btrim(${t.valueText})) > 0
          AND num_nonnulls(${t.valueNumeric}, ${t.unit}, ${t.rangeLow}, ${t.rangeHigh}, ${t.criticalLow}, ${t.criticalHigh}) = 0
          AND (${t.flag} IS NULL OR ${t.flag} = 'abnormal'))`,
  ),
]);

/**
 * A result the ordering clinician, or another, has seen and acted on
 * (decided 2026-11-17, ROADMAP.md P3): it leaves the results-to-review list.
 * Once per result version, so a correction is reviewed again. Append-only
 * for every role.
 */
export const labResultReviews = pgTable("lab_result_reviews", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  labResultId: uuid().notNull(),
  reviewedBy: uuid().notNull(),
  reviewedAt: timestamp({ withTimezone: true }).notNull(),
  /** What was done about it: asked for an abnormal result once the patient has gone home (gap 36). */
  action: text().$type<"called_back" | "advised_by_phone" | "no_action_needed" | "other">(),
  note: text(),
}, t => [
  unique("lab_result_reviews_facility_id_id_key").on(t.facilityId, t.id),
  oneOf("lab_result_reviews_action_known", t.action, ["called_back", "advised_by_phone", "no_action_needed", "other"]),
  check("lab_result_reviews_other_noted", sql`${t.action} IS DISTINCT FROM 'other' OR ${t.note} IS NOT NULL`),
  unique("lab_result_reviews_result_key").on(t.labResultId),
  foreignKey({ name: "lab_result_reviews_result_fk", columns: [t.facilityId, t.labResultId], foreignColumns: [labResults.facilityId, labResults.id] }),
  foreignKey({ name: "lab_result_reviews_reviewed_by_fk", columns: [t.facilityId, t.reviewedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
]);

/**
 * The printed lab report of an order (P3 slice 5b), from the yearly `LR-`
 * series: issued once every lab test on it is resulted or cancelled, and
 * issued again (the old one voided) whenever a result on it changes.
 */
export const labReports = pgTable("lab_reports", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  orderId: uuid().notNull(),
  documentId: uuid().notNull(),
}, t => [
  unique("lab_reports_document_key").on(t.documentId),
  foreignKey({ name: "lab_reports_order_fk", columns: [t.facilityId, t.orderId], foreignColumns: [orders.facilityId, orders.id] }),
  foreignKey({ name: "lab_reports_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  index("lab_reports_order_index").on(t.facilityId, t.orderId),
]);

// ---------------------------------------------------------------------------
// Pharmacy and stores (SCHEMA.md §8, P4)
// ---------------------------------------------------------------------------

/**
 * A place stock is kept and counted: the main store, the pharmacy, a ward's
 * or another department's sub-store (P4 slice 1a). Its stock is derived from
 * the movements into and out of it, per batch (slice 1b). Retired, never
 * removed.
 */
export const stores = pgTable("stores", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  name: text().notNull(),
  /** What it is for: the pharmacy dispenses (slice 3a), a ward's store holds ward stock. */
  kind: text().$type<"main" | "pharmacy" | "ward" | "other">().notNull(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("stores_facility_id_id_key").on(t.facilityId, t.id),
  unique("stores_facility_id_name_key").on(t.facilityId, t.name),
  check("stores_name_present", sql`length(btrim(${t.name})) > 0`),
  oneOf("stores_kind_known", t.kind, ["main", "pharmacy", "ward", "other"]),
]);

/**
 * Something the facility stocks: a catalogue drug, or a consumable that is
 * not one (P4 slice 1a). It is a `drug` or `consumable` billable item with
 * stock details, going by the item's code and name and sold at its price per
 * base unit, so the bill and the shelf never disagree.
 *
 * Counted in its base unit (a tablet, a mL, a vial, a piece; decided
 * 2026-11-15), and received in packs of `pack_size` of them. The base unit
 * and the drug are fixed once set: stock is counted in the one and
 * dispensed as the other. Retired, never removed.
 */
export const stockItems = pgTable("stock_items", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  billableItemId: uuid().notNull(),
  /** The catalogue drug a drug item is; null for a consumable. */
  drugCode: text(),
  /** What one is counted in: `tablet`, `mL`, `vial`, `piece`. */
  baseUnit: text().notNull(),
  /** How many base units a pack holds: received in packs, counted in units. */
  packSize: integer().notNull(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("stock_items_facility_id_id_key").on(t.facilityId, t.id),
  // One stock item per billable item, so each has its own price per base unit.
  unique("stock_items_billable_item_key").on(t.facilityId, t.billableItemId),
  foreignKey({ name: "stock_items_billable_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  foreignKey({ name: "stock_items_drug_fk", columns: [t.drugCode], foreignColumns: [drugCatalogue.code] }),
  index("stock_items_drug_index").on(t.facilityId, t.drugCode),
  check("stock_items_base_unit_shape", sql`length(btrim(${t.baseUnit})) BETWEEN 1 AND 20`),
  check("stock_items_pack_size_positive", sql`${t.packSize} > 0`),
]);

/**
 * A catalogue drug whose prescription discloses a condition at this
 * facility (P4 slice 3c, decided 2026-11-15): an HIV medicine, say. A
 * prescription naming one is restricted as a whole, as a sensitive lab test
 * restricts its order (rule 27), its past prescriptions included. Marked by
 * the facility admin or a pharmacist; a null category unmarks it, since a
 * mark is changed, never removed.
 */
export const sensitiveDrugs = pgTable("sensitive_drugs", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  drugCode: text().notNull(),
  /** Null once unmarked. */
  category: text().$type<"hiv" | "mental_health" | "gbv" | "reproductive_health">(),
  markedBy: uuid().notNull(),
  markedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("sensitive_drugs_drug_key").on(t.facilityId, t.drugCode),
  foreignKey({ name: "sensitive_drugs_drug_fk", columns: [t.drugCode], foreignColumns: [drugCatalogue.code] }),
  foreignKey({ name: "sensitive_drugs_marked_by_fk", columns: [t.facilityId, t.markedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  oneOf("sensitive_drugs_category_known", t.category, ["hiv", "mental_health", "gbv", "reproductive_health"]),
]);

/**
 * Below this many base units on hand, an item is flagged in that store (the
 * low-stock alert, slice 6). One per item per store; zero flags nothing, so
 * a level is set to zero rather than removed.
 */
export const reorderLevels = pgTable("reorder_levels", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  storeId: uuid().notNull(),
  stockItemId: uuid().notNull(),
  /** In the item's base unit. */
  level: integer().notNull(),
  createdAt: createdAt(),
}, t => [
  unique("reorder_levels_store_item_key").on(t.facilityId, t.storeId, t.stockItemId),
  foreignKey({ name: "reorder_levels_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "reorder_levels_stock_item_fk", columns: [t.facilityId, t.stockItemId], foreignColumns: [stockItems.facilityId, stockItems.id] }),
  index("reorder_levels_stock_item_index").on(t.facilityId, t.stockItemId),
  check("reorder_levels_level_nonnegative", sql`${t.level} >= 0`),
]);

/**
 * One delivery into a store (P4 slice 1b): who supplied it, their note's
 * number and the day it came, numbered from the yearly `GRN-` series. Its
 * lines are batches. Written once, never changed: a mistyped line is
 * reversed (`stock_movements`) and entered again.
 */
export const goodsReceived = pgTable("goods_received", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** `GRN-2026-000123`. */
  number: text().notNull(),
  storeId: uuid().notNull(),
  /**
   * A delivery, or the stock a store held when the system began (gap 33): one
   * per store, loaded from a counted sheet before anything moved there.
   */
  kind: text().$type<"delivery" | "opening">().notNull().default("delivery"),
  /** As text in v1, since supplier payables come later; the donor, for donated stock. None for opening stock. */
  supplier: text(),
  /** The supplier's delivery note or invoice number. */
  supplierReference: text(),
  /** The Kenyan day it arrived, which may be before the day it was entered. */
  receivedOn: date({ mode: "string" }).notNull(),
  receivedBy: uuid().notNull(),
  /**
   * Who checked the delivery against its note: another member, never its
   * receiver (gap 46, board 14). Null only on notes from before it was asked.
   */
  checkedBy: uuid(),
  createdAt: createdAt(),
}, t => [
  unique("goods_received_facility_id_id_key").on(t.facilityId, t.id),
  unique("goods_received_number_key").on(t.facilityId, t.number),
  foreignKey({ name: "goods_received_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "goods_received_received_by_fk", columns: [t.facilityId, t.receivedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "goods_received_checked_by_fk", columns: [t.facilityId, t.checkedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("goods_received_store_index").on(t.facilityId, t.storeId, t.receivedOn),
  check(
    "goods_received_text_present",
    sql`length(btrim(${t.supplier})) > 0 AND (${t.supplierReference} IS NULL OR length(btrim(${t.supplierReference})) > 0)`,
  ),
  // NOT VALID in its migration: notes from before it was asked name no checker.
  check("goods_received_checked", sql`${t.kind} = 'opening' OR (${t.checkedBy} IS NOT NULL AND ${t.checkedBy} <> ${t.receivedBy})`),
  oneOf("goods_received_kind_known", t.kind, ["delivery", "opening"]),
  // Opening stock was counted, not delivered: no supplier, and loaded by the facility admin alone.
  check(
    "goods_received_opening",
    sql`CASE WHEN ${t.kind} = 'opening' THEN ${t.supplier} IS NULL AND ${t.supplierReference} IS NULL AND ${t.checkedBy} IS NULL ELSE ${t.supplier} IS NOT NULL END`,
  ),
  uniqueIndex("goods_received_one_opening").on(t.facilityId, t.storeId).where(sql`${t.kind} = 'opening'`),
]);

/**
 * A batch of a stock item: one line of a goods-received note (decided
 * 2026-11-15), so it has one cost. Two deliveries of the supplier's batch
 * are two batches with the same number. Written once; where it is and how
 * much is left come from `stock_movements`.
 */
export const stockBatches = pgTable("stock_batches", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  stockItemId: uuid().notNull(),
  goodsReceivedId: uuid().notNull(),
  /** Its place on the note, from 1. */
  line: integer().notNull(),
  /** The supplier's batch number; null only for a consumable that has none. */
  batchNumber: text(),
  /** The last day it may be used; null only for a consumable that has none. */
  expiresOn: date({ mode: "string" }),
  /** In the item's base unit. */
  quantityReceived: integer().notNull(),
  /** Base units per pack when it came, copied from the item. */
  packSize: integer().notNull(),
  /**
   * The line's total, as the delivery note shows it; zero for donated stock.
   * The unit cost is derived (total over quantity), never stored: a pack of
   * 30 for KES 350 is 1,166.67 cents a tablet.
   */
  totalCostCents: integer().notNull(),
  createdAt: createdAt(),
}, t => [
  unique("stock_batches_facility_id_id_key").on(t.facilityId, t.id),
  unique("stock_batches_line_key").on(t.goodsReceivedId, t.line),
  foreignKey({ name: "stock_batches_stock_item_fk", columns: [t.facilityId, t.stockItemId], foreignColumns: [stockItems.facilityId, stockItems.id] }),
  foreignKey({ name: "stock_batches_goods_received_fk", columns: [t.facilityId, t.goodsReceivedId], foreignColumns: [goodsReceived.facilityId, goodsReceived.id] }),
  index("stock_batches_item_expiry_index").on(t.facilityId, t.stockItemId, t.expiresOn),
  check("stock_batches_line_positive", sql`${t.line} > 0`),
  check("stock_batches_quantity_positive", sql`${t.quantityReceived} > 0`),
  check("stock_batches_pack_size_positive", sql`${t.packSize} > 0`),
  check("stock_batches_cost_nonnegative", sql`${t.totalCostCents} >= 0`),
  check("stock_batches_batch_number_shape", sql`${t.batchNumber} IS NULL OR length(btrim(${t.batchNumber})) BETWEEN 1 AND 40`),
]);

/**
 * Stock moved from one store to another (P4 slice 2, decided 2026-11-15):
 * requested by the receiving side or sent without a request, sent by the
 * sending side (which approves it in the act), and received by someone
 * else. Its lifecycle is the columns' privileges; the batches it carries
 * are `stock_transfer_batches`, and their movements `transfer_out` when
 * sent and `transfer_in` when received.
 */
export const stockTransfers = pgTable("stock_transfers", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** `TRF-2026-000123`. */
  number: text().notNull(),
  fromStoreId: uuid().notNull(),
  toStoreId: uuid().notNull(),
  status: text().$type<"requested" | "sent" | "received" | "cancelled" | "declined">().notNull(),
  /** Null for one sent without a request. */
  requestedBy: uuid(),
  requestedAt: timestamp({ withTimezone: true }),
  sentBy: uuid(),
  sentAt: timestamp({ withTimezone: true }),
  receivedBy: uuid(),
  receivedAt: timestamp({ withTimezone: true }),
  /** Why less arrived than was sent; the loss waits for a second person. */
  shortfallReason: text(),
  shortfallAcceptedBy: uuid(),
  shortfallAcceptedAt: timestamp({ withTimezone: true }),
  /** Who cancelled (the requester) or declined (the sending side) it, and why. */
  closedBy: uuid(),
  closedAt: timestamp({ withTimezone: true }),
  closeReason: text(),
  createdAt: createdAt(),
}, t => [
  unique("stock_transfers_facility_id_id_key").on(t.facilityId, t.id),
  unique("stock_transfers_number_key").on(t.facilityId, t.number),
  foreignKey({ name: "stock_transfers_from_store_fk", columns: [t.facilityId, t.fromStoreId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "stock_transfers_to_store_fk", columns: [t.facilityId, t.toStoreId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "stock_transfers_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_transfers_sent_by_fk", columns: [t.facilityId, t.sentBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_transfers_received_by_fk", columns: [t.facilityId, t.receivedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_transfers_shortfall_accepted_by_fk", columns: [t.facilityId, t.shortfallAcceptedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_transfers_closed_by_fk", columns: [t.facilityId, t.closedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("stock_transfers_from_index").on(t.facilityId, t.fromStoreId, t.status),
  index("stock_transfers_to_index").on(t.facilityId, t.toStoreId, t.status),
  oneOf("stock_transfers_status_known", t.status, ["requested", "sent", "received", "cancelled", "declined"]),
  check("stock_transfers_two_stores", sql`${t.fromStoreId} <> ${t.toStoreId}`),
  // Each step's who and when together, and only the steps its status has reached.
  check(
    "stock_transfers_lifecycle",
    sql`(${t.requestedBy} IS NULL) = (${t.requestedAt} IS NULL)
      AND (${t.sentBy} IS NULL) = (${t.sentAt} IS NULL)
      AND (${t.receivedBy} IS NULL) = (${t.receivedAt} IS NULL)
      AND (${t.closedBy} IS NULL) = (${t.closedAt} IS NULL) AND (${t.closedBy} IS NULL) = (${t.closeReason} IS NULL)
      AND (${t.closeReason} IS NULL OR length(btrim(${t.closeReason})) > 0)
      AND CASE ${t.status}
        WHEN 'requested' THEN ${t.requestedBy} IS NOT NULL AND ${t.sentBy} IS NULL AND ${t.receivedBy} IS NULL AND ${t.closedBy} IS NULL
        WHEN 'sent' THEN ${t.sentBy} IS NOT NULL AND ${t.receivedBy} IS NULL AND ${t.closedBy} IS NULL
        WHEN 'received' THEN ${t.sentBy} IS NOT NULL AND ${t.receivedBy} IS NOT NULL AND ${t.closedBy} IS NULL
        ELSE ${t.requestedBy} IS NOT NULL AND ${t.sentBy} IS NULL AND ${t.receivedBy} IS NULL AND ${t.closedBy} IS NOT NULL
      END`,
  ),
  // Received by someone other than its sender (decided 2026-11-15).
  check("stock_transfers_received_by_another", sql`${t.receivedBy} IS NULL OR ${t.receivedBy} <> ${t.sentBy}`),
  // A shortfall only on receipt, with its reason; accepted by a second person (rule 24).
  check(
    "stock_transfers_shortfall",
    sql`(${t.shortfallReason} IS NULL OR (${t.receivedBy} IS NOT NULL AND length(btrim(${t.shortfallReason})) > 0))
      AND (${t.shortfallAcceptedBy} IS NULL) = (${t.shortfallAcceptedAt} IS NULL)
      AND (${t.shortfallAcceptedBy} IS NULL OR (${t.shortfallReason} IS NOT NULL AND ${t.shortfallAcceptedBy} <> ${t.receivedBy}))`,
  ),
]);

/** What a request asks for, per item, in base units. None for a transfer sent without one. */
export const stockTransferItems = pgTable("stock_transfer_items", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  transferId: uuid().notNull(),
  stockItemId: uuid().notNull(),
  quantityRequested: integer().notNull(),
}, t => [
  unique("stock_transfer_items_item_key").on(t.transferId, t.stockItemId),
  foreignKey({ name: "stock_transfer_items_transfer_fk", columns: [t.facilityId, t.transferId], foreignColumns: [stockTransfers.facilityId, stockTransfers.id] }),
  foreignKey({ name: "stock_transfer_items_stock_item_fk", columns: [t.facilityId, t.stockItemId], foreignColumns: [stockItems.facilityId, stockItems.id] }),
  check("stock_transfer_items_quantity_positive", sql`${t.quantityRequested} > 0`),
]);

/** Each batch a transfer carries: how much was sent, and, once received, how much arrived. */
export const stockTransferBatches = pgTable("stock_transfer_batches", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  transferId: uuid().notNull(),
  batchId: uuid().notNull(),
  quantitySent: integer().notNull(),
  quantityReceived: integer(),
}, t => [
  unique("stock_transfer_batches_batch_key").on(t.transferId, t.batchId),
  foreignKey({ name: "stock_transfer_batches_transfer_fk", columns: [t.facilityId, t.transferId], foreignColumns: [stockTransfers.facilityId, stockTransfers.id] }),
  foreignKey({ name: "stock_transfer_batches_batch_fk", columns: [t.facilityId, t.batchId], foreignColumns: [stockBatches.facilityId, stockBatches.id] }),
  index("stock_transfer_batches_batch_index").on(t.facilityId, t.batchId),
  check("stock_transfer_batches_quantities", sql`${t.quantitySent} > 0 AND (${t.quantityReceived} IS NULL OR ${t.quantityReceived} BETWEEN 0 AND ${t.quantitySent})`),
]);

/**
 * A prescription handed over, or being (P4 slice 3a, decided 2026-11-15):
 * prepared from a pharmacy's stock, which takes the stock and raises the
 * charges, then handed over, which finishes the medicines it completes. A
 * prepared one not handed over may be cancelled, giving both back while no
 * charge is billed. Its lines are `dispense_lines`.
 */
export const dispenses = pgTable("dispenses", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  /** The prescription: an order of medicines. */
  orderId: uuid().notNull(),
  /** The pharmacy it is dispensed from. */
  storeId: uuid().notNull(),
  status: text().$type<"prepared" | "handed_over" | "cancelled">().notNull(),
  preparedBy: uuid().notNull(),
  preparedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  handedOverBy: uuid(),
  handedOverAt: timestamp({ withTimezone: true }),
  /** Who saw a controlled drug handed over: another member, chosen from the staff (gap 46, board 20). */
  witnessId: uuid(),
  cancelledBy: uuid(),
  cancelledAt: timestamp({ withTimezone: true }),
  cancellationReason: text(),
}, t => [
  unique("dispenses_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "dispenses_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "dispenses_order_fk", columns: [t.facilityId, t.orderId], foreignColumns: [orders.facilityId, orders.id] }),
  foreignKey({ name: "dispenses_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "dispenses_prepared_by_fk", columns: [t.facilityId, t.preparedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "dispenses_handed_over_by_fk", columns: [t.facilityId, t.handedOverBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "dispenses_cancelled_by_fk", columns: [t.facilityId, t.cancelledBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "dispenses_witness_fk", columns: [t.facilityId, t.witnessId], foreignColumns: [memberships.facilityId, memberships.id] }),
  check("dispenses_witness", sql`${t.witnessId} IS NULL OR (${t.status} = 'handed_over' AND ${t.witnessId} <> ${t.handedOverBy})`),
  index("dispenses_order_index").on(t.facilityId, t.orderId),
  index("dispenses_status_index").on(t.facilityId, t.status),
  oneOf("dispenses_status_known", t.status, ["prepared", "handed_over", "cancelled"]),
  check(
    "dispenses_lifecycle",
    sql`(${t.status} = 'prepared' AND num_nonnulls(${t.handedOverBy}, ${t.handedOverAt}, ${t.cancelledBy}, ${t.cancelledAt}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'handed_over' AND ${t.handedOverBy} IS NOT NULL AND ${t.handedOverAt} IS NOT NULL
          AND num_nonnulls(${t.cancelledBy}, ${t.cancelledAt}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'cancelled' AND ${t.cancelledBy} IS NOT NULL AND ${t.cancelledAt} IS NOT NULL
          AND ${t.cancellationReason} IS NOT NULL AND length(btrim(${t.cancellationReason})) > 0
          AND num_nonnulls(${t.handedOverBy}, ${t.handedOverAt}) = 0)`,
  ),
]);

/**
 * One medicine of a dispense: the stock item that fills it and how much, in
 * the item's base unit. Its batches are its `dispense` movements, and its
 * price its charge. Written once.
 */
export const dispenseLines = pgTable("dispense_lines", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  dispenseId: uuid().notNull(),
  /** The medicine on the prescription. */
  orderItemId: uuid().notNull(),
  stockItemId: uuid().notNull(),
  quantity: integer().notNull(),
  /** Handing it over finishes the medicine: its quantity met, or, in other units, the pharmacist's word. */
  completes: boolean().notNull(),
}, t => [
  unique("dispense_lines_facility_id_id_key").on(t.facilityId, t.id),
  unique("dispense_lines_medicine_key").on(t.dispenseId, t.orderItemId),
  foreignKey({ name: "dispense_lines_dispense_fk", columns: [t.facilityId, t.dispenseId], foreignColumns: [dispenses.facilityId, dispenses.id] }),
  foreignKey({ name: "dispense_lines_order_item_fk", columns: [t.facilityId, t.orderItemId], foreignColumns: [orderItems.facilityId, orderItems.id] }),
  foreignKey({ name: "dispense_lines_stock_item_fk", columns: [t.facilityId, t.stockItemId], foreignColumns: [stockItems.facilityId, stockItems.id] }),
  index("dispense_lines_order_item_index").on(t.facilityId, t.orderItemId),
  check("dispense_lines_quantity_positive", sql`${t.quantity} > 0`),
]);

/**
 * A medicine the pharmacy did not supply, or not all of (P4 question 7):
 * why, which ends it without a charge for what was not given. Written once.
 */
export const medicinesNotSupplied = pgTable("medicines_not_supplied", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  orderItemId: uuid().notNull(),
  reason: text().$type<"out_of_stock" | "patient_declined" | "buying_elsewhere" | "other">().notNull(),
  /** In the pharmacist's words; needed for `other`. */
  note: text(),
  recordedBy: uuid().notNull(),
  recordedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("medicines_not_supplied_order_item_key").on(t.orderItemId),
  foreignKey({ name: "medicines_not_supplied_order_item_fk", columns: [t.facilityId, t.orderItemId], foreignColumns: [orderItems.facilityId, orderItems.id] }),
  foreignKey({ name: "medicines_not_supplied_recorded_by_fk", columns: [t.facilityId, t.recordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  oneOf("medicines_not_supplied_reason_known", t.reason, ["out_of_stock", "patient_declined", "buying_elsewhere", "other"]),
  check("medicines_not_supplied_note", sql`(${t.note} IS NULL OR length(btrim(${t.note})) > 0) AND (${t.reason} <> 'other' OR ${t.note} IS NOT NULL)`),
]);

/**
 * A change to a store's stock that no delivery, transfer or dispense
 * explains (P4 slice 3b): a write-off (expired, damaged, lost), stock found,
 * or a correction. Asked for by the stores' staff, approved by a second
 * person (rule 24); its batches move only on approval.
 */
export const stockAdjustments = pgTable("stock_adjustments", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  storeId: uuid().notNull(),
  /** `other` moves stock either way, and says why in its reason (board 14). */
  kind: text().$type<"expired" | "damaged" | "lost" | "found" | "correction" | "other">().notNull(),
  /** The asker's words; needed for `other` only (board 14). */
  reason: text(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().notNull(),
  requestedBy: uuid().notNull(),
  /** Who saw a controlled drug written off: another member (gap 46, board 20). */
  witnessId: uuid(),
  /** The disposal form an approved write-off of expired or damaged stock prints (gap 46). */
  disposalFormId: uuid(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
}, t => [
  unique("stock_adjustments_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "stock_adjustments_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "stock_adjustments_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_adjustments_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_adjustments_witness_fk", columns: [t.facilityId, t.witnessId], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_adjustments_disposal_form_fk", columns: [t.facilityId, t.disposalFormId], foreignColumns: [documents.facilityId, documents.id] }),
  check("stock_adjustments_disposal_form", sql`${t.disposalFormId} IS NULL OR (${t.status} = 'approved' AND ${t.kind} IN ('expired', 'damaged'))`),
  // Never its asker, nor whoever approves it.
  check("stock_adjustments_witness", sql`${t.witnessId} IS NULL OR (${t.witnessId} <> ${t.requestedBy} AND (${t.status} <> 'approved' OR ${t.witnessId} <> ${t.decidedBy}))`),
  index("stock_adjustments_status_index").on(t.facilityId, t.status),
  oneOf("stock_adjustments_kind_known", t.kind, ["expired", "damaged", "lost", "found", "correction", "other"]),
  oneOf("stock_adjustments_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  check("stock_adjustments_reason_present", sql`(${t.reason} IS NULL OR length(btrim(${t.reason})) > 0) AND (${t.kind} <> 'other' OR ${t.reason} IS NOT NULL)`),
  // Decided once, by someone other than its requester (rule 24); withdrawn by the requester.
  check(
    "stock_adjustments_decision",
    sql`(${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL)
      AND (${t.status} = 'pending') = (${t.decidedBy} IS NULL)
      AND (${t.decidedBy} IS NULL OR (${t.status} = 'withdrawn') = (${t.decidedBy} = ${t.requestedBy}))`,
  ),
  oneOf("stock_adjustments_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("stock_adjustments", t),
]);

/**
 * A count of a store's stock (P4 slice 5, decided 2026-11-16): blind, the
 * store open while it runs, one at a time per store. Its lines are the
 * batches counted; submitting it asks for one `correction` adjustment for
 * the differences, which a second person approves.
 */
export const stockTakes = pgTable("stock_takes", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** `STK-2026-000123`. */
  number: text().notNull(),
  storeId: uuid().notNull(),
  /** The whole store, or chosen items. */
  scope: text().$type<"store" | "items">().notNull(),
  status: text().$type<"counting" | "submitted" | "cancelled">().notNull(),
  openedBy: uuid().notNull(),
  openedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  submittedBy: uuid(),
  submittedAt: timestamp({ withTimezone: true }),
  /** Who saw a count with a controlled drug: another member (gap 46, board 20). */
  witnessId: uuid(),
  /** The correction its differences asked for; none when the count matched. */
  adjustmentId: uuid(),
  cancelledBy: uuid(),
  cancelledAt: timestamp({ withTimezone: true }),
  cancellationReason: text(),
}, t => [
  unique("stock_takes_facility_id_id_key").on(t.facilityId, t.id),
  unique("stock_takes_number_key").on(t.facilityId, t.number),
  // One count open per store at a time.
  uniqueIndex("stock_takes_one_open_per_store").on(t.facilityId, t.storeId).where(sql`${t.status} = 'counting'`),
  foreignKey({ name: "stock_takes_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "stock_takes_opened_by_fk", columns: [t.facilityId, t.openedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_takes_submitted_by_fk", columns: [t.facilityId, t.submittedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_takes_cancelled_by_fk", columns: [t.facilityId, t.cancelledBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stock_takes_adjustment_fk", columns: [t.facilityId, t.adjustmentId], foreignColumns: [stockAdjustments.facilityId, stockAdjustments.id] }),
  foreignKey({ name: "stock_takes_witness_fk", columns: [t.facilityId, t.witnessId], foreignColumns: [memberships.facilityId, memberships.id] }),
  check("stock_takes_witness", sql`${t.witnessId} IS NULL OR (${t.status} = 'submitted' AND ${t.witnessId} <> ${t.submittedBy})`),
  oneOf("stock_takes_scope_known", t.scope, ["store", "items"]),
  oneOf("stock_takes_status_known", t.status, ["counting", "submitted", "cancelled"]),
  check(
    "stock_takes_lifecycle",
    sql`(${t.status} = 'counting' AND num_nonnulls(${t.submittedBy}, ${t.submittedAt}, ${t.adjustmentId}, ${t.cancelledBy}, ${t.cancelledAt}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'submitted' AND ${t.submittedBy} IS NOT NULL AND ${t.submittedAt} IS NOT NULL AND num_nonnulls(${t.cancelledBy}, ${t.cancelledAt}, ${t.cancellationReason}) = 0)
      OR (${t.status} = 'cancelled' AND ${t.cancelledBy} IS NOT NULL AND ${t.cancelledAt} IS NOT NULL AND ${t.cancellationReason} IS NOT NULL AND length(btrim(${t.cancellationReason})) > 0
          AND num_nonnulls(${t.submittedBy}, ${t.submittedAt}, ${t.adjustmentId}) = 0)`,
  ),
]);

/**
 * One batch of a count: what was counted, when and by whom, and once the
 * count is submitted what the ledger expected at that moment.
 */
export const stockTakeLines = pgTable("stock_take_lines", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  stockTakeId: uuid().notNull(),
  batchId: uuid().notNull(),
  countedQuantity: integer(),
  countedAt: timestamp({ withTimezone: true }),
  countedBy: uuid(),
  /** What the ledger held at `countedAt`, set when the count is submitted. */
  expectedQuantity: integer(),
}, t => [
  unique("stock_take_lines_batch_key").on(t.stockTakeId, t.batchId),
  foreignKey({ name: "stock_take_lines_take_fk", columns: [t.facilityId, t.stockTakeId], foreignColumns: [stockTakes.facilityId, stockTakes.id] }),
  foreignKey({ name: "stock_take_lines_batch_fk", columns: [t.facilityId, t.batchId], foreignColumns: [stockBatches.facilityId, stockBatches.id] }),
  foreignKey({ name: "stock_take_lines_counted_by_fk", columns: [t.facilityId, t.countedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  check("stock_take_lines_counted", sql`(${t.countedQuantity} IS NULL) = (${t.countedAt} IS NULL) AND (${t.countedAt} IS NULL) = (${t.countedBy} IS NULL) AND (${t.countedQuantity} IS NULL OR (${t.countedQuantity} >= 0 AND ${t.expectedQuantity} IS NOT NULL))`),
]);

/** One batch of an adjustment: its signed quantity in base units, and its value at the batch's cost. Written once. */
export const stockAdjustmentLines = pgTable("stock_adjustment_lines", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  adjustmentId: uuid().notNull(),
  batchId: uuid().notNull(),
  /** Below zero takes stock off the shelf; above zero puts found stock on it. */
  quantity: integer().notNull(),
  /** At the batch's own cost, signed as the quantity, rounded once. */
  valueCents: integer().notNull(),
}, t => [
  unique("stock_adjustment_lines_facility_id_id_key").on(t.facilityId, t.id),
  unique("stock_adjustment_lines_batch_key").on(t.adjustmentId, t.batchId),
  foreignKey({ name: "stock_adjustment_lines_adjustment_fk", columns: [t.facilityId, t.adjustmentId], foreignColumns: [stockAdjustments.facilityId, stockAdjustments.id] }),
  foreignKey({ name: "stock_adjustment_lines_batch_fk", columns: [t.facilityId, t.batchId], foreignColumns: [stockBatches.facilityId, stockBatches.id] }),
  check("stock_adjustment_lines_quantity_nonzero", sql`${t.quantity} <> 0`),
]);

/**
 * Every change to what a store holds, per batch: a signed quantity in base
 * units (SCHEMA.md §8). Append-only, for every role. On hand per store and
 * batch is their sum, never stored (rule 4) and never negative, which a
 * trigger holds whatever wrote the row. Later slices add their kinds and
 * sources (transfers, dispenses, adjustments), each a typed foreign key.
 */
export const stockMovements = pgTable("stock_movements", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  storeId: uuid().notNull(),
  batchId: uuid().notNull(),
  kind: text().$type<"receipt" | "receipt_reversed" | "opening_balance" | "transfer_out" | "transfer_in" | "dispense" | "dispense_cancelled" | "dispense_returned" | "adjustment">().notNull(),
  quantity: integer().notNull(),
  /** The note a receipt, its reversal or an opening balance belongs to. */
  goodsReceivedId: uuid(),
  /** The transfer a batch left one store by, and entered another by (slice 2). */
  transferId: uuid(),
  /** The dispense line a batch was taken for, given back by if it was cancelled (slice 3a), or taken back by from the patient (slice 3b). */
  dispenseLineId: uuid(),
  /** An approved stock adjustment's line (slice 3b). */
  stockAdjustmentLineId: uuid(),
  /** Why, for a reversal. */
  reason: text(),
  recordedBy: uuid().notNull(),
  recordedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("stock_movements_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "stock_movements_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "stock_movements_batch_fk", columns: [t.facilityId, t.batchId], foreignColumns: [stockBatches.facilityId, stockBatches.id] }),
  foreignKey({ name: "stock_movements_goods_received_fk", columns: [t.facilityId, t.goodsReceivedId], foreignColumns: [goodsReceived.facilityId, goodsReceived.id] }),
  foreignKey({ name: "stock_movements_transfer_fk", columns: [t.facilityId, t.transferId], foreignColumns: [stockTransfers.facilityId, stockTransfers.id] }),
  foreignKey({ name: "stock_movements_dispense_line_fk", columns: [t.facilityId, t.dispenseLineId], foreignColumns: [dispenseLines.facilityId, dispenseLines.id] }),
  foreignKey({ name: "stock_movements_adjustment_line_fk", columns: [t.facilityId, t.stockAdjustmentLineId], foreignColumns: [stockAdjustmentLines.facilityId, stockAdjustmentLines.id] }),
  foreignKey({ name: "stock_movements_recorded_by_fk", columns: [t.facilityId, t.recordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("stock_movements_store_batch_index").on(t.facilityId, t.storeId, t.batchId),
  index("stock_movements_batch_index").on(t.facilityId, t.batchId),
  // A batch is received, or opened with, once, and its receipt reversed at most once.
  uniqueIndex("stock_movements_one_receipt").on(t.batchId).where(sql`${t.kind} IN ('receipt', 'opening_balance')`),
  uniqueIndex("stock_movements_one_receipt_reversal").on(t.batchId).where(sql`${t.kind} = 'receipt_reversed'`),
  // A batch leaves by a transfer once, and arrives by it once.
  uniqueIndex("stock_movements_one_transfer_out").on(t.transferId, t.batchId).where(sql`${t.kind} = 'transfer_out'`),
  uniqueIndex("stock_movements_one_transfer_in").on(t.transferId, t.batchId).where(sql`${t.kind} = 'transfer_in'`),
  // A dispense line takes from a batch once, and gives it back at most once.
  uniqueIndex("stock_movements_one_dispense").on(t.dispenseLineId, t.batchId).where(sql`${t.kind} = 'dispense'`),
  uniqueIndex("stock_movements_one_dispense_cancelled").on(t.dispenseLineId, t.batchId).where(sql`${t.kind} = 'dispense_cancelled'`),
  index("stock_movements_dispense_line_index").on(t.facilityId, t.dispenseLineId),
  // An adjustment's line moves its batch once.
  uniqueIndex("stock_movements_one_adjustment").on(t.stockAdjustmentLineId).where(sql`${t.kind} = 'adjustment'`),
  oneOf("stock_movements_kind_known", t.kind, ["receipt", "receipt_reversed", "opening_balance", "transfer_out", "transfer_in", "dispense", "dispense_cancelled", "dispense_returned", "adjustment"]),
  // Each kind's sign, its one source, and a reason only where one is asked for.
  check(
    "stock_movements_shape",
    sql`num_nonnulls(${t.goodsReceivedId}, ${t.transferId}, ${t.dispenseLineId}, ${t.stockAdjustmentLineId}) = 1
      AND ((${t.kind} = 'receipt' AND ${t.quantity} > 0 AND ${t.goodsReceivedId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'receipt_reversed' AND ${t.quantity} < 0 AND ${t.goodsReceivedId} IS NOT NULL
            AND ${t.reason} IS NOT NULL AND length(btrim(${t.reason})) > 0)
        OR (${t.kind} = 'opening_balance' AND ${t.quantity} > 0 AND ${t.goodsReceivedId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'transfer_out' AND ${t.quantity} < 0 AND ${t.transferId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'transfer_in' AND ${t.quantity} > 0 AND ${t.transferId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'dispense' AND ${t.quantity} < 0 AND ${t.dispenseLineId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'dispense_cancelled' AND ${t.quantity} > 0 AND ${t.dispenseLineId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'dispense_returned' AND ${t.quantity} > 0 AND ${t.dispenseLineId} IS NOT NULL AND ${t.reason} IS NULL)
        OR (${t.kind} = 'adjustment' AND ${t.quantity} <> 0 AND ${t.stockAdjustmentLineId} IS NOT NULL AND ${t.reason} IS NULL))`,
  ),
]);

/**
 * The controlled-drug register (CLAUDE.md rule 12, P4 slice 4, decided
 * 2026-11-15): a line for every movement of a scheduled drug, per
 * catalogue drug and store (two brands of one drug share a page, as on
 * paper), with the running balance after it. Written by a trigger on the
 * ledger in the same transaction as the movement, so no path moves a
 * controlled drug unrecorded; the app role only reads it. Append-only: a
 * wrong line is corrected by the movement that corrects the stock. Its
 * contents wait on PPB (SPEC.md §4, question 7); these are P4 question 8's.
 */
export const controlledDrugRegister = pgTable("controlled_drug_register", {
  id: uuid().primaryKey().defaultRandom(),
  /** The order lines were written in, across the facility: a balance follows the one before it. */
  entry: bigint({ mode: "number" }).generatedAlwaysAsIdentity().notNull(),
  facilityId: uuid().notNull().references(() => facilities.id),
  storeId: uuid().notNull(),
  drugCode: text().notNull(),
  /** The movement it records; none for the stock brought forward when a drug's first line is written, or a count. */
  movementId: uuid(),
  batchId: uuid(),
  kind: text().$type<"brought_forward" | "receipt" | "receipt_reversed" | "opening_balance" | "transfer_out" | "transfer_in" | "dispense" | "dispense_cancelled" | "dispense_returned" | "adjustment" | "count">().notNull(),
  /** A count's: the stock take, what was counted of the drug in the store, and what the ledger held as it was counted (gap 46). */
  stockTakeId: uuid(),
  counted: integer(),
  expected: integer(),
  /** In base units: in above zero, out below. */
  quantity: integer().notNull(),
  /** The drug's stock in the store after this line, across its items and batches. */
  balance: integer().notNull(),
  /** For a dispense, its cancellation or a return: the patient, and the prescriber with their licence then. */
  patientId: uuid(),
  prescribedBy: uuid(),
  prescriberLicence: text(),
  /** Who moved it, with their licence then, if they hold one. */
  recordedBy: uuid(),
  recorderLicence: text(),
  recordedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("controlled_drug_register_movement_key").on(t.movementId),
  foreignKey({ name: "controlled_drug_register_store_fk", columns: [t.facilityId, t.storeId], foreignColumns: [stores.facilityId, stores.id] }),
  foreignKey({ name: "controlled_drug_register_drug_fk", columns: [t.drugCode], foreignColumns: [drugCatalogue.code] }),
  foreignKey({ name: "controlled_drug_register_movement_fk", columns: [t.facilityId, t.movementId], foreignColumns: [stockMovements.facilityId, stockMovements.id] }),
  foreignKey({ name: "controlled_drug_register_batch_fk", columns: [t.facilityId, t.batchId], foreignColumns: [stockBatches.facilityId, stockBatches.id] }),
  foreignKey({ name: "controlled_drug_register_stock_take_fk", columns: [t.facilityId, t.stockTakeId], foreignColumns: [stockTakes.facilityId, stockTakes.id] }),
  foreignKey({ name: "controlled_drug_register_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "controlled_drug_register_prescribed_by_fk", columns: [t.facilityId, t.prescribedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "controlled_drug_register_recorded_by_fk", columns: [t.facilityId, t.recordedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("controlled_drug_register_page_index").on(t.facilityId, t.storeId, t.drugCode, t.entry),
  // A count once per drug and store.
  uniqueIndex("controlled_drug_register_one_count").on(t.stockTakeId, t.drugCode).where(sql`${t.kind} = 'count'`),
  oneOf("controlled_drug_register_kind_known", t.kind, ["brought_forward", "receipt", "receipt_reversed", "opening_balance", "transfer_out", "transfer_in", "dispense", "dispense_cancelled", "dispense_returned", "adjustment", "count"]),
  check("controlled_drug_register_balance_nonnegative", sql`${t.balance} >= 0`),
  check("controlled_drug_register_source", sql`(${t.kind} IN ('brought_forward', 'count')) = (${t.movementId} IS NULL)`),
  check(
    "controlled_drug_register_count",
    sql`num_nonnulls(${t.stockTakeId}, ${t.counted}, ${t.expected}) = CASE WHEN ${t.kind} = 'count' THEN 3 ELSE 0 END
      AND (${t.kind} <> 'count' OR (${t.quantity} = 0 AND ${t.counted} >= 0 AND ${t.expected} >= 0))`,
  ),
]);

/**
 * A drug this facility keeps on its controlled-drug register though no
 * national schedule lists it (gap 46, board 20): added by a pharmacist, never
 * removed. Controlled here as a scheduled drug is, everywhere
 * (`lib/controlled.ts`). Adding one brings what each store holds of it into
 * the register (a trigger, migration 0144). Append-only.
 */
export const facilityControlledDrugs = pgTable("facility_controlled_drugs", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  drugCode: text().notNull(),
  addedBy: uuid().notNull(),
  addedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("facility_controlled_drugs_drug_key").on(t.facilityId, t.drugCode),
  foreignKey({ name: "facility_controlled_drugs_drug_fk", columns: [t.drugCode], foreignColumns: [drugCatalogue.code] }),
  foreignKey({ name: "facility_controlled_drugs_added_by_fk", columns: [t.facilityId, t.addedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
]);

// ---------------------------------------------------------------------------
// Charges (SCHEMA.md §7.2)
// ---------------------------------------------------------------------------

/**
 * What the hospital did for a patient, at what price: captured by the
 * module that did the work (rule 16), never typed in at the cashier.
 *
 * The price is copied at capture (SPEC.md D3) and the amount rounded once to
 * whole shillings (D2), so a later price change never alters a past charge.
 * A charge has one typed source, or none and a reason (a manual posting);
 * P2's sources are bed-days, and P3 and P4 add order items, procedures and
 * dispenses. After capture only its cancellation columns change.
 */
export const charges = pgTable("charges", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  encounterId: uuid().notNull(),
  billableItemId: uuid().notNull(),
  quantity: numeric({ precision: 11, scale: 3, mode: "string" }).notNull(),
  unitPriceCents: integer().notNull(),
  amountCents: integer().notNull(),
  /** The price used, for audit and re-pricing. */
  priceListItemId: uuid().notNull(),
  /**
   * What a bill prints for it: the item's printed name, or its name, copied
   * at capture as the price is (rule 7). Migration 0071's trigger sets it on
   * every insert, so no capture path can leave it out or get it wrong; the
   * default is only a placeholder that trigger replaces.
   */
  printedName: text().default(sql`''`).notNull(),
  /** The Kenyan day the service was given; for a bed-day, the night it began. */
  serviceDate: date({ mode: "string" }).notNull(),
  bedStayId: uuid(),
  /** The consultation fee for being seen at a clinic (P3): its queue entry. */
  queueEntryId: uuid(),
  /** A lab test or service, charged as it is ordered (P3). */
  orderItemId: uuid(),
  /** A medicine, charged as it is prepared for dispensing (P4 slice 3a). */
  dispenseLineId: uuid(),
  /** Why it was posted by hand, when it has no source. */
  manualReason: text(),
  /** Who posted it; null when the system captured it (a bed-day). */
  capturedBy: uuid(),
  capturedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  cancelledAt: timestamp({ withTimezone: true }),
  /** Null when the system cancelled it: the nightly run, for a patient who left unseen. */
  cancelledBy: uuid(),
  cancellationReason: text(),
}, t => [
  unique("charges_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "charges_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  check("charges_printed_name_present", sql`length(btrim(${t.printedName})) > 0`),
  foreignKey({ name: "charges_item_fk", columns: [t.facilityId, t.billableItemId], foreignColumns: [billableItems.facilityId, billableItems.id] }),
  foreignKey({ name: "charges_price_fk", columns: [t.facilityId, t.priceListItemId], foreignColumns: [priceListItems.facilityId, priceListItems.id] }),
  foreignKey({ name: "charges_bed_stay_fk", columns: [t.facilityId, t.bedStayId], foreignColumns: [bedStays.facilityId, bedStays.id] }),
  foreignKey({ name: "charges_queue_entry_fk", columns: [t.facilityId, t.queueEntryId], foreignColumns: [queueEntries.facilityId, queueEntries.id] }),
  foreignKey({ name: "charges_order_item_fk", columns: [t.facilityId, t.orderItemId], foreignColumns: [orderItems.facilityId, orderItems.id] }),
  foreignKey({ name: "charges_dispense_line_fk", columns: [t.facilityId, t.dispenseLineId], foreignColumns: [dispenseLines.facilityId, dispenseLines.id] }),
  foreignKey({ name: "charges_captured_by_fk", columns: [t.facilityId, t.capturedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "charges_cancelled_by_fk", columns: [t.facilityId, t.cancelledBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("charges_encounter_index").on(t.facilityId, t.encounterId, t.serviceDate),
  // One bed-day per admission per night, however often accrual runs.
  uniqueIndex("charges_one_bed_day_per_night").on(t.encounterId, t.serviceDate).where(sql`${t.bedStayId} IS NOT NULL`),
  // One fee per turn at a clinic; once per visit per clinic is the service's, under the encounter's lock.
  uniqueIndex("charges_one_per_queue_entry").on(t.queueEntryId).where(sql`${t.queueEntryId} IS NOT NULL`),
  // An order item is charged once.
  uniqueIndex("charges_one_per_order_item").on(t.orderItemId).where(sql`${t.orderItemId} IS NOT NULL`),
  // A dispense line has one standing charge: a return replaces it for what was kept (slice 3b).
  uniqueIndex("charges_one_standing_per_dispense_line").on(t.dispenseLineId).where(sql`${t.dispenseLineId} IS NOT NULL AND ${t.cancelledAt} IS NULL`),
  check("charges_quantity_positive", sql`${t.quantity} > 0`),
  check("charges_unit_price_nonnegative", sql`${t.unitPriceCents} >= 0`),
  // Whole shillings: neither cash nor M-Pesa carries cents (SPEC.md D2).
  check("charges_amount_whole_shillings", sql`${t.amountCents} >= 0 AND ${t.amountCents} % 100 = 0`),
  // At most one source; none means a manual posting, which needs a reason and a person.
  check(
    "charges_source_or_reason",
    sql`num_nonnulls(${t.bedStayId}, ${t.queueEntryId}, ${t.orderItemId}, ${t.dispenseLineId}) <= 1
      AND ((num_nonnulls(${t.bedStayId}, ${t.queueEntryId}, ${t.orderItemId}, ${t.dispenseLineId}) = 0) = (${t.manualReason} IS NOT NULL AND length(btrim(${t.manualReason})) > 0))`,
  ),
  check("charges_manual_has_person", sql`${t.manualReason} IS NULL OR ${t.capturedBy} IS NOT NULL`),
  check(
    "charges_cancellation_complete",
    sql`(${t.cancelledAt} IS NULL AND ${t.cancelledBy} IS NULL AND ${t.cancellationReason} IS NULL)
      OR (${t.cancelledAt} IS NOT NULL AND ${t.cancellationReason} IS NOT NULL AND length(btrim(${t.cancellationReason})) > 0
          AND (${t.cancelledBy} IS NOT NULL OR ${t.queueEntryId} IS NOT NULL))`,
  ),
]);

/**
 * A background job that could not do part of its work, for a person to fix
 * and the job to retry (CLAUDE.md §7). An unresolved failure is recorded
 * once, however many runs meet it. Outbox jobs keep their own `failed`
 * status instead.
 */
export const jobFailures = pgTable("job_failures", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  job: text().$type<"bed_day_accrual" | "reconciliation" | "visit_close" | "visit_finish">().notNull(),
  /** What it was working on, e.g. the encounter. Not a foreign key: the log outlives it. */
  subjectId: uuid(),
  /** What is wrong, for whoever fixes it. Ids and codes only (rule 10). */
  error: text().notNull(),
  failedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  resolvedAt: timestamp({ withTimezone: true }),
}, t => [
  // A facility-level failure has no subject; coalesced, so it too is open once.
  uniqueIndex("job_failures_open_once")
    .on(t.facilityId, t.job, sql`coalesce(${t.subjectId}, '00000000-0000-0000-0000-000000000000'::uuid)`, t.error)
    .where(sql`${t.resolvedAt} IS NULL`),
  oneOf("job_failures_job_known", t.job, ["bed_day_accrual", "reconciliation", "visit_close", "visit_finish"]),
]);

// ---------------------------------------------------------------------------
// Accounts and invoices (SCHEMA.md §7.1, §7.3)
// ---------------------------------------------------------------------------

/**
 * A payer the facility bills: an insurer, or (P7) SHA. A thin P2 record, so
 * the money model can carry a payer split before payers are built out
 * (ROADMAP P2); the registry link, contract and schemes arrive in P7.
 */
export const payers = pgTable("payers", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  name: text().notNull(),
  isActive: boolean().default(true).notNull(),
  createdAt: createdAt(),
}, t => [
  unique("payers_facility_id_id_key").on(t.facilityId, t.id),
  unique("payers_facility_id_name_key").on(t.facilityId, t.name),
  check("payers_name_present", sql`length(btrim(${t.name})) > 0`),
]);

/**
 * A debtor: one per patient, one per payer. Every invoice, line, assignment,
 * payment, allocation, adjustment and refund belongs to exactly one, and the
 * references between them carry it (`facility_id, id, account_id`), so one
 * account's money can never settle another's bill (invariant M1).
 */
export const accounts = pgTable("accounts", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  kind: text().$type<"patient" | "payer">().notNull(),
  patientId: uuid(),
  payerId: uuid(),
  createdAt: createdAt(),
}, t => [
  unique("accounts_facility_id_id_key").on(t.facilityId, t.id),
  unique("accounts_facility_id_patient_id_key").on(t.facilityId, t.patientId),
  unique("accounts_facility_id_payer_id_key").on(t.facilityId, t.payerId),
  foreignKey({ name: "accounts_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "accounts_payer_fk", columns: [t.facilityId, t.payerId], foreignColumns: [payers.facilityId, payers.id] }),
  oneOf("accounts_kind_known", t.kind, ["patient", "payer"]),
  check("accounts_one_owner", sql`num_nonnulls(${t.patientId}, ${t.payerId}) = 1`),
  check("accounts_kind_matches", sql`(${t.kind} = 'patient') = (${t.patientId} IS NOT NULL)`),
]);

/**
 * Who is asked to pay which part of an encounter. A draft is built from the
 * encounter's charges; finalising it freezes its total and issues its
 * number and printed document (§6.2, rule 20). `status` is lifecycle only
 * (rule 17): an invoice's balance and whether it is paid are derived.
 */
export const invoices = pgTable("invoices", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  accountId: uuid().notNull(),
  encounterId: uuid().notNull(),
  kind: text().$type<"interim" | "final" | "supplementary">().notNull(),
  status: text().$type<"draft" | "finalised" | "void">().default("draft").notNull(),
  /** Frozen from the lines at finalisation. */
  totalCents: integer(),
  /** The printed invoice, carrying its number and QR code. */
  documentId: uuid(),
  createdBy: uuid().notNull(),
  createdAt: createdAt(),
  finalisedAt: timestamp({ withTimezone: true }),
  finalisedBy: uuid(),
  voidedAt: timestamp({ withTimezone: true }),
  voidedBy: uuid(),
  voidReason: text(),
}, t => [
  unique("invoices_facility_id_id_key").on(t.facilityId, t.id),
  // M1: what refers to an invoice names its account too.
  unique("invoices_facility_id_id_account_id_key").on(t.facilityId, t.id, t.accountId),
  foreignKey({ name: "invoices_account_fk", columns: [t.facilityId, t.accountId], foreignColumns: [accounts.facilityId, accounts.id] }),
  foreignKey({ name: "invoices_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "invoices_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  foreignKey({ name: "invoices_created_by_fk", columns: [t.facilityId, t.createdBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "invoices_finalised_by_fk", columns: [t.facilityId, t.finalisedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "invoices_voided_by_fk", columns: [t.facilityId, t.voidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  // One live final invoice per encounter per account.
  uniqueIndex("invoices_one_live_final")
    .on(t.encounterId, t.accountId)
    .where(sql`${t.kind} = 'final' AND ${t.status} <> 'void'`),
  index("invoices_encounter_index").on(t.facilityId, t.encounterId),
  oneOf("invoices_kind_known", t.kind, ["interim", "final", "supplementary"]),
  oneOf("invoices_status_known", t.status, ["draft", "finalised", "void"]),
  check(
    "invoices_lifecycle",
    sql`(${t.status} = 'draft' AND ${t.totalCents} IS NULL AND ${t.documentId} IS NULL AND ${t.finalisedAt} IS NULL
          AND ${t.finalisedBy} IS NULL AND ${t.voidedAt} IS NULL AND ${t.voidedBy} IS NULL AND ${t.voidReason} IS NULL)
      OR (${t.status} = 'finalised' AND ${t.totalCents} IS NOT NULL AND ${t.documentId} IS NOT NULL
          AND ${t.finalisedAt} IS NOT NULL AND ${t.finalisedBy} IS NOT NULL
          AND ${t.voidedAt} IS NULL AND ${t.voidedBy} IS NULL AND ${t.voidReason} IS NULL)
      OR (${t.status} = 'void' AND ${t.voidedAt} IS NOT NULL AND ${t.voidedBy} IS NOT NULL
          AND ${t.voidReason} IS NOT NULL AND length(btrim(${t.voidReason})) > 0)`,
  ),
  check("invoices_total_whole_shillings", sql`${t.totalCents} IS NULL OR (${t.totalCents} >= 0 AND ${t.totalCents} % 100 = 0)`),
]);

/**
 * One line of an invoice, its description and code snapshotted (rule 7).
 * P2 lines are itemised, one per charge assignment; P7 adds package lines
 * (absorbing many charges) and rebill lines (from a disallowance).
 */
export const invoiceLines = pgTable("invoice_lines", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  invoiceId: uuid().notNull(),
  accountId: uuid().notNull(),
  kind: text().$type<"itemised">().notNull(),
  code: text().notNull(),
  description: text().notNull(),
  quantity: numeric({ precision: 11, scale: 3, mode: "string" }).notNull(),
  unitPriceCents: integer().notNull(),
  amountCents: integer().notNull(),
  serviceDate: date({ mode: "string" }).notNull(),
}, t => [
  unique("invoice_lines_facility_id_id_account_id_key").on(t.facilityId, t.id, t.accountId),
  foreignKey({
    name: "invoice_lines_invoice_fk",
    columns: [t.facilityId, t.invoiceId, t.accountId],
    foreignColumns: [invoices.facilityId, invoices.id, invoices.accountId],
  }),
  index("invoice_lines_invoice_index").on(t.invoiceId),
  oneOf("invoice_lines_kind_known", t.kind, ["itemised"]),
  check("invoice_lines_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
]);

/**
 * How much of a charge an invoice line asks one account to pay. Splitting a
 * charge (an insurer's 80%, the patient's 20%) is two assignments. Live
 * while its invoice is not void; Σ live assignments of a charge never
 * exceed its amount (M4).
 */
export const chargeAssignments = pgTable("charge_assignments", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  chargeId: uuid().notNull(),
  invoiceLineId: uuid().notNull(),
  accountId: uuid().notNull(),
  amountCents: integer().notNull(),
  mode: text().$type<"itemised" | "absorbed">().notNull(),
}, t => [
  foreignKey({ name: "charge_assignments_charge_fk", columns: [t.facilityId, t.chargeId], foreignColumns: [charges.facilityId, charges.id] }),
  foreignKey({
    name: "charge_assignments_line_fk",
    columns: [t.facilityId, t.invoiceLineId, t.accountId],
    foreignColumns: [invoiceLines.facilityId, invoiceLines.id, invoiceLines.accountId],
  }),
  index("charge_assignments_charge_index").on(t.chargeId),
  index("charge_assignments_line_index").on(t.invoiceLineId),
  oneOf("charge_assignments_mode_known", t.mode, ["itemised", "absorbed"]),
  check("charge_assignments_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
]);

/**
 * An amount taken off a finalised invoice (SCHEMA.md §7.5): a `credit_note`
 * corrects a billing error and is a numbered fiscal document; a `waiver`
 * forgives part of a bill; a `write_off` gives up on a debt. Requested by
 * one person and approved by another (rule 24). Approved adjustments share
 * the invoice's total with allocations (M3), and the balance is derived.
 * P7 adds the `payer_disallowance` kind and its disposition.
 */
export const invoiceAdjustments = pgTable("invoice_adjustments", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  invoiceId: uuid().notNull(),
  accountId: uuid().notNull(),
  kind: text().$type<"credit_note" | "waiver" | "write_off">().notNull(),
  amountCents: integer().notNull(),
  reason: text().notNull(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().default("pending").notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
  /** An approved credit note's printed document, carrying its number. */
  documentId: uuid(),
  /** Set once, when a second person approves reversing it (`adjustment_reversals`). */
  reversedAt: timestamp({ withTimezone: true }),
  reversedBy: uuid(),
  reversalReason: text(),
}, t => [
  unique("invoice_adjustments_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "invoice_adjustments_reversed_by_fk", columns: [t.facilityId, t.reversedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  // Reversed only once approved, with a reason; each branch says IS NULL or IS NOT NULL outright.
  check(
    "invoice_adjustments_reversal",
    sql`(${t.reversedAt} IS NULL AND ${t.reversedBy} IS NULL AND ${t.reversalReason} IS NULL)
      OR (${t.status} = 'approved' AND ${t.reversedAt} IS NOT NULL AND ${t.reversedBy} IS NOT NULL
        AND ${t.reversalReason} IS NOT NULL AND length(btrim(${t.reversalReason})) > 0)`,
  ),
  foreignKey({
    name: "invoice_adjustments_invoice_fk",
    columns: [t.facilityId, t.invoiceId, t.accountId],
    foreignColumns: [invoices.facilityId, invoices.id, invoices.accountId],
  }),
  foreignKey({ name: "invoice_adjustments_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  foreignKey({ name: "invoice_adjustments_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "invoice_adjustments_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("invoice_adjustments_invoice_index").on(t.invoiceId),
  index("invoice_adjustments_pending_index").on(t.facilityId).where(sql`${t.status} = 'pending'`),
  // The takings: what was approved on a day (lib/takings.ts).
  index("invoice_adjustments_approved_index").on(t.facilityId, t.decidedAt).where(sql`${t.status} = 'approved'`),
  oneOf("invoice_adjustments_kind_known", t.kind, ["credit_note", "waiver", "write_off"]),
  oneOf("invoice_adjustments_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  check("invoice_adjustments_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check("invoice_adjustments_reason_present", sql`length(btrim(${t.reason})) > 0`),
  // Approved or rejected by someone else; withdrawn only by the requester.
  check(
    "invoice_adjustments_decision",
    sql`(${t.status} = 'pending' AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL)
      OR (${t.status} IN ('approved', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND ${t.decidedBy} <> ${t.requestedBy})
      OR (${t.status} = 'withdrawn' AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} = ${t.requestedBy} AND ${t.decidedAt} IS NOT NULL)`,
  ),
  check(
    "invoice_adjustments_credit_note_document",
    sql`(${t.kind} = 'credit_note' AND ${t.status} = 'approved') = (${t.documentId} IS NOT NULL)`,
  ),
  oneOf("invoice_adjustments_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("invoice_adjustments", t),
]);

/**
 * Medicines a patient brought back (P4 slice 3b, decided 2026-11-15). One
 * fit to sell again goes back on the shelf at once (`dispense_returned`)
 * and the patient is credited; one that is not is a write-off, and waits
 * for a second person before the patient is credited. Credited by a
 * replacement charge while unbilled, or by a credit note once billed.
 */
export const dispenseReturns = pgTable("dispense_returns", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  dispenseLineId: uuid().notNull(),
  /** In the line's base unit. */
  quantity: integer().notNull(),
  reason: text().notNull(),
  fitForResale: boolean().notNull(),
  /** `done` once credited; an unfit one is `pending` a second person, who may reject it. */
  status: text().$type<"done" | "pending" | "rejected">().notNull(),
  receivedBy: uuid().notNull(),
  receivedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** The credit note asked for, when the charge was already billed. */
  invoiceAdjustmentId: uuid(),
}, t => [
  unique("dispense_returns_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "dispense_returns_line_fk", columns: [t.facilityId, t.dispenseLineId], foreignColumns: [dispenseLines.facilityId, dispenseLines.id] }),
  foreignKey({ name: "dispense_returns_received_by_fk", columns: [t.facilityId, t.receivedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "dispense_returns_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "dispense_returns_adjustment_fk", columns: [t.facilityId, t.invoiceAdjustmentId], foreignColumns: [invoiceAdjustments.facilityId, invoiceAdjustments.id] }),
  index("dispense_returns_line_index").on(t.facilityId, t.dispenseLineId),
  index("dispense_returns_status_index").on(t.facilityId, t.status),
  oneOf("dispense_returns_status_known", t.status, ["done", "pending", "rejected"]),
  check("dispense_returns_quantity_positive", sql`${t.quantity} > 0`),
  check("dispense_returns_reason_present", sql`length(btrim(${t.reason})) > 0`),
  // Fit: done at once, by nobody else. Unfit: pending, then decided by someone other than its receiver (rule 24).
  check(
    "dispense_returns_lifecycle",
    sql`(${t.decidedBy} IS NULL) = (${t.decidedAt} IS NULL)
      AND ((${t.fitForResale} AND ${t.status} = 'done' AND ${t.decidedBy} IS NULL)
        OR (NOT ${t.fitForResale} AND ${t.status} = 'pending' AND ${t.decidedBy} IS NULL)
        OR (NOT ${t.fitForResale} AND ${t.status} IN ('done', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} <> ${t.receivedBy}))`,
  ),
]);

/**
 * A request to undo an approved adjustment (SCHEMA.md §7.5). Asked by one
 * person, approved by another (rule 24); approving sets the adjustment's
 * reversal columns, returning its amount to the invoice's balance, and voids
 * a credit note's document. At most one is open (pending or approved) per
 * adjustment.
 */
export const adjustmentReversals = pgTable("adjustment_reversals", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  adjustmentId: uuid().notNull(),
  reason: text().notNull(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().default("pending").notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
}, t => [
  unique("adjustment_reversals_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "adjustment_reversals_adjustment_fk", columns: [t.facilityId, t.adjustmentId], foreignColumns: [invoiceAdjustments.facilityId, invoiceAdjustments.id] }),
  foreignKey({ name: "adjustment_reversals_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "adjustment_reversals_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("adjustment_reversals_one_open").on(t.adjustmentId).where(sql`${t.status} IN ('pending', 'approved')`),
  oneOf("adjustment_reversals_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  check("adjustment_reversals_reason_present", sql`length(btrim(${t.reason})) > 0`),
  check(
    "adjustment_reversals_decision",
    sql`(${t.status} = 'pending' AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL)
      OR (${t.status} IN ('approved', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND ${t.decidedBy} <> ${t.requestedBy})
      OR (${t.status} = 'withdrawn' AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} = ${t.requestedBy} AND ${t.decidedAt} IS NOT NULL)`,
  ),
  oneOf("adjustment_reversals_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("adjustment_reversals", t),
]);

// ---------------------------------------------------------------------------
// Payments (SCHEMA.md §7.4)
// ---------------------------------------------------------------------------

/**
 * A cashier's turn at the counter. Cash and card are taken inside one
 * (decided 2026-11-04). At close the cashier declares the cash counted;
 * what was expected, and the variance, are derived from the shift's payments.
 */
export const cashierShifts = pgTable("cashier_shifts", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** The cashier's membership. */
  cashierId: uuid().notNull(),
  openedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  openingFloatCents: integer().default(0).notNull(),
  closedAt: timestamp({ withTimezone: true }),
  declaredCashCents: integer(),
  /**
   * Who counted the drawer and closed it: the cashier, or finance or the
   * facility admin once the cashier's access has ended (gap 56).
   */
  closedBy: uuid(),
}, t => [
  unique("cashier_shifts_facility_id_id_key").on(t.facilityId, t.id),
  // A payment's shift names its cashier too, so it is always the receiver's own.
  unique("cashier_shifts_facility_id_id_cashier_id_key").on(t.facilityId, t.id, t.cashierId),
  foreignKey({ name: "cashier_shifts_cashier_fk", columns: [t.facilityId, t.cashierId], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "cashier_shifts_closed_by_fk", columns: [t.facilityId, t.closedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("cashier_shifts_one_open").on(t.facilityId, t.cashierId).where(sql`${t.closedAt} IS NULL`),
  // The takings: the shifts open on a day (lib/takings.ts).
  index("cashier_shifts_opened_index").on(t.facilityId, t.openedAt),
  check("cashier_shifts_float_whole_shillings", sql`${t.openingFloatCents} >= 0 AND ${t.openingFloatCents} % 100 = 0`),
  check(
    "cashier_shifts_closing",
    sql`(${t.closedAt} IS NULL AND ${t.declaredCashCents} IS NULL AND ${t.closedBy} IS NULL)
      OR (${t.closedAt} IS NOT NULL AND ${t.declaredCashCents} IS NOT NULL AND ${t.declaredCashCents} >= 0 AND ${t.declaredCashCents} % 100 = 0
        AND ${t.closedBy} IS NOT NULL)`,
  ),
]);

// ---------------------------------------------------------------------------
// M-Pesa (SCHEMA.md §7.4, P2 slice 6)
// ---------------------------------------------------------------------------

/**
 * A facility's paybill and Daraja credentials, set by its admin (decided
 * 2026-11-06). The consumer key, secret and STK passkey are stored as one
 * value encrypted with CREDENTIALS_ENCRYPTION_KEY and never returned. The
 * callback token is the secret in this facility's callback URLs: a call
 * from Safaricom carries no session, and the token is what names the
 * facility (the shortcode in its body is caller-supplied and decides
 * nothing).
 *
 * A paybill belongs to one facility (decided 2026-11-20): Safaricom sends a
 * paybill's confirmations to one set of URLs, so a second facility
 * registering it would take the first one's. A replaced token keeps working
 * for a while (lib/mpesa.ts, `rotateCallbackToken`), so Safaricom's calls
 * already on their way, or still going to the old URLs, are not lost.
 */
export const mpesaSettings = pgTable("mpesa_settings", {
  facilityId: uuid().primaryKey().references(() => facilities.id),
  shortcode: text().notNull(),
  credentials: text().notNull(),
  callbackToken: text().notNull().unique(),
  /** When Safaricom last accepted this paybill's C2B callback URLs. */
  urlsRegisteredAt: timestamp({ withTimezone: true }),
  /** The token the last replacement retired, while it still works. */
  previousCallbackToken: text().unique(),
  /** Until when it works: null until the new URLs are registered, then an hour after. */
  previousTokenUntil: timestamp({ withTimezone: true }),
  /** When the token was last replaced. */
  callbackTokenRotatedAt: timestamp({ withTimezone: true }),
  updatedBy: uuid().notNull(),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ name: "mpesa_settings_updated_by_fk", columns: [t.facilityId, t.updatedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("mpesa_settings_shortcode_key").on(t.shortcode),
  check("mpesa_settings_shortcode_shape", sql`${t.shortcode} ~ '^[0-9]{5,7}$'`),
  check("mpesa_settings_callback_token_shape", sql`${t.callbackToken} ~ '^[A-Za-z0-9_-]{43}$'`),
  check("mpesa_settings_previous_token_shape", sql`${t.previousCallbackToken} ~ '^[A-Za-z0-9_-]{43}$'`),
  check("mpesa_settings_previous_token_rotated", sql`${t.previousCallbackToken} IS NULL OR ${t.callbackTokenRotatedAt} IS NOT NULL`),
  check("mpesa_settings_previous_token_until_has_token", sql`${t.previousTokenUntil} IS NULL OR ${t.previousCallbackToken} IS NOT NULL`),
]);

/**
 * Money Safaricom says arrived, exactly as it said it: a paybill (C2B)
 * confirmation or a successful STK push. Append-only but for its status
 * (unmatched → allocated, or rejected; back to unmatched if its payment is
 * reversed), so "where did this money go" always has the original evidence.
 * A payment points here; the receipt number is unique per facility, which is
 * what makes a Safaricom retry harmless.
 */
export const mpesaTransactions = pgTable("mpesa_transactions", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  source: text().$type<"c2b" | "stk">().notNull(),
  /** Safaricom's receipt number, e.g. `SKL4H7XQ2P`. */
  transactionId: text().notNull(),
  shortcode: text().notNull(),
  /** What the payer typed as the account number (C2B only). */
  accountReference: text(),
  /** The paying phone: E.164 when Safaricom sends it whole, else as sent (often masked). */
  msisdn: text().notNull(),
  payerName: text(),
  amountCents: integer().notNull(),
  transactedAt: timestamp({ withTimezone: true }).notNull(),
  rawPayload: jsonb().notNull(),
  /**
   * It came to a replaced callback token, which anyone holding it could
   * have used (lib/mpesa-callbacks.ts): never matched or placed by itself,
   * only by a person who has checked it against the M-Pesa statement.
   */
  cameOnReplacedToken: boolean().default(false).notNull(),
  status: text().$type<"unmatched" | "allocated" | "rejected">().default("unmatched").notNull(),
  statusReason: text(),
  receivedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  unique("mpesa_transactions_facility_id_id_key").on(t.facilityId, t.id),
  unique("mpesa_transactions_facility_id_transaction_id_key").on(t.facilityId, t.transactionId),
  index("mpesa_transactions_status_index").on(t.facilityId, t.status),
  // The takings: the paybill's transactions on a day (lib/takings.ts).
  index("mpesa_transactions_transacted_index").on(t.facilityId, t.transactedAt),
  // An early STK callback, found by its checkout id once the send records it.
  // Hash, not btree: a btree entry has a size limit, and an oversized id from a caller would make the insert fail.
  index("mpesa_transactions_stk_checkout_index").using("hash", stkCheckoutId(t.rawPayload)).where(sql`${t.source} = 'stk'`),
  oneOf("mpesa_transactions_source_known", t.source, ["c2b", "stk"]),
  oneOf("mpesa_transactions_status_known", t.status, ["unmatched", "allocated", "rejected"]),
  check("mpesa_transactions_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check(
    "mpesa_transactions_rejected_reason",
    sql`${t.status} <> 'rejected' OR (${t.statusReason} IS NOT NULL AND length(btrim(${t.statusReason})) > 0)`,
  ),
]);

/**
 * A prompt sent to a patient's phone to pay the paybill, asked for at the
 * counter and sent through the outbox (rule 18). Its outcome comes back on
 * Safaricom's callback: `completed` names the transaction that paid it.
 */
export const mpesaStkRequests = pgTable("mpesa_stk_requests", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  patientId: uuid().notNull(),
  /** What it pays: a bill, a visit or admission (a deposit), or neither (credit). */
  invoiceId: uuid(),
  encounterId: uuid(),
  /** The phone prompted, E.164 (rule 13). */
  phone: text().notNull(),
  amountCents: integer().notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** `sending` is set before Safaricom is called and never sent from again: a crash there must not prompt twice. */
  status: text().$type<"queued" | "sending" | "sent" | "completed" | "failed">().default("queued").notNull(),
  checkoutRequestId: text(),
  resultCode: integer(),
  resultDesc: text(),
  mpesaTransactionId: uuid(),
  completedAt: timestamp({ withTimezone: true }),
}, t => [
  unique("mpesa_stk_requests_facility_id_id_key").on(t.facilityId, t.id),
  uniqueIndex("mpesa_stk_requests_checkout_index").on(t.facilityId, t.checkoutRequestId).where(sql`${t.checkoutRequestId} IS NOT NULL`),
  foreignKey({ name: "mpesa_stk_requests_patient_fk", columns: [t.facilityId, t.patientId], foreignColumns: [patients.facilityId, patients.id] }),
  foreignKey({ name: "mpesa_stk_requests_invoice_fk", columns: [t.facilityId, t.invoiceId], foreignColumns: [invoices.facilityId, invoices.id] }),
  foreignKey({ name: "mpesa_stk_requests_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "mpesa_stk_requests_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "mpesa_stk_requests_transaction_fk", columns: [t.facilityId, t.mpesaTransactionId], foreignColumns: [mpesaTransactions.facilityId, mpesaTransactions.id] }),
  oneOf("mpesa_stk_requests_status_known", t.status, ["queued", "sending", "sent", "completed", "failed"]),
  check("mpesa_stk_requests_phone_e164", sql`${t.phone} ~ '^\\+254[0-9]{9}$'`),
  check("mpesa_stk_requests_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check("mpesa_stk_requests_one_target", sql`${t.invoiceId} IS NULL OR ${t.encounterId} IS NULL`),
  // Each branch says IS NULL or IS NOT NULL outright: a CHECK passes on NULL.
  check(
    "mpesa_stk_requests_lifecycle",
    sql`(${t.status} IN ('queued', 'sending') AND ${t.checkoutRequestId} IS NULL AND ${t.mpesaTransactionId} IS NULL AND ${t.completedAt} IS NULL)
      OR (${t.status} = 'sent' AND ${t.checkoutRequestId} IS NOT NULL AND ${t.mpesaTransactionId} IS NULL AND ${t.completedAt} IS NULL)
      OR (${t.status} = 'completed' AND ${t.checkoutRequestId} IS NOT NULL AND ${t.mpesaTransactionId} IS NOT NULL AND ${t.completedAt} IS NOT NULL)
      OR (${t.status} = 'failed' AND ${t.mpesaTransactionId} IS NULL AND ${t.completedAt} IS NOT NULL)`,
  ),
]);

/**
 * Each call to or from Safaricom that is not a C2B confirmation (those are
 * `mpesa_transactions`): what was sent, without secrets, and what came back.
 * Append-only (rule 18). Payloads live here, never in logs (rule 10).
 */
export const gatewayExchanges = pgTable("gateway_exchanges", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  gateway: text().$type<"daraja">().notNull(),
  operation: text().$type<"register_urls" | "stk_push" | "stk_callback" | "c2b_confirmation">().notNull(),
  /** The STK request an `stk_*` exchange belongs to, when it is known. */
  stkRequestId: uuid(),
  request: jsonb(),
  response: jsonb(),
  httpStatus: integer(),
  error: text(),
  createdAt: createdAt(),
}, t => [
  foreignKey({ name: "gateway_exchanges_stk_request_fk", columns: [t.facilityId, t.stkRequestId], foreignColumns: [mpesaStkRequests.facilityId, mpesaStkRequests.id] }),
  unique("gateway_exchanges_facility_id_id_key").on(t.facilityId, t.id),
  index("gateway_exchanges_stk_request_index").on(t.stkRequestId),
  // An early refusal, found by its checkout id once the send records it.
  // Hash, like the transactions' one: kept callbacks must never be refused for their id's size.
  index("gateway_exchanges_stk_checkout_index").using("hash", stkCheckoutId(t.response)).where(sql`${t.operation} = 'stk_callback'`),
  oneOf("gateway_exchanges_gateway_known", t.gateway, ["daraja"]),
  oneOf("gateway_exchanges_operation_known", t.operation, ["register_urls", "stk_push", "stk_callback", "c2b_confirmation"]),
  check("gateway_exchanges_register_has_no_request", sql`${t.operation} NOT IN ('register_urls', 'c2b_confirmation') OR ${t.stkRequestId} IS NULL`),
]);

/**
 * A prompt's callback that could not be recorded when it came (kept in
 * `gateway_exchanges` as "Could not be recorded": Safaricom does not call
 * back again), replayed by finance through the same steps as the first
 * attempt. Once each, by whom, and what came of it. Written once.
 */
export const mpesaCallbackReplays = pgTable("mpesa_callback_replays", {
  exchangeId: uuid().primaryKey(),
  facilityId: uuid().notNull().references(() => facilities.id),
  replayedBy: uuid().notNull(),
  replayedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** Paid towards its prompt, waiting in the queue, a refused prompt closed, or nothing that could be booked. */
  outcome: text().$type<"paid" | "queued" | "failed" | "unusable">().notNull(),
}, t => [
  foreignKey({ name: "mpesa_callback_replays_exchange_fk", columns: [t.facilityId, t.exchangeId], foreignColumns: [gatewayExchanges.facilityId, gatewayExchanges.id] }),
  foreignKey({ name: "mpesa_callback_replays_replayed_by_fk", columns: [t.facilityId, t.replayedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  oneOf("mpesa_callback_replays_outcome_known", t.outcome, ["paid", "queued", "failed", "unusable"]),
]);

/**
 * Money received, as credit on one account. Allocations decide which bills
 * it settles; what is not allocated is the account's credit (a deposit).
 * Every payment has its receipt, issued in the same transaction (rule 20).
 * Reversed, never edited (SCHEMA.md §10). Slice 6 adds the M-Pesa methods.
 */
export const payments = pgTable("payments", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  accountId: uuid().notNull(),
  method: text().$type<"cash" | "card" | "bank" | "mpesa_c2b" | "mpesa_stk">().notNull(),
  amountCents: integer().notNull(),
  /** The card slip's or bank transfer's reference, or the M-Pesa receipt number; cash has none. */
  reference: text(),
  /** Required for cash and card. */
  cashierShiftId: uuid(),
  /** The visit or admission it was paid towards, e.g. an admission deposit. */
  encounterId: uuid(),
  /** The receipt, carrying its number. */
  documentId: uuid().notNull(),
  receivedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** Who took it; null for M-Pesa the system matched by itself. */
  receivedBy: uuid(),
  /** The M-Pesa transaction it records, for the M-Pesa methods. */
  mpesaTransactionId: uuid(),
  reversedAt: timestamp({ withTimezone: true }),
  reversedBy: uuid(),
  reversalReason: text(),
}, t => [
  unique("payments_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "payments_mpesa_transaction_fk", columns: [t.facilityId, t.mpesaTransactionId], foreignColumns: [mpesaTransactions.facilityId, mpesaTransactions.id] }),
  // One live payment per M-Pesa transaction: a retry or a race cannot pay twice.
  uniqueIndex("payments_one_live_per_mpesa_transaction").on(t.mpesaTransactionId).where(sql`${t.reversedAt} IS NULL`),
  check("payments_mpesa_transaction", sql`(${t.method} IN ('mpesa_c2b', 'mpesa_stk')) = (${t.mpesaTransactionId} IS NOT NULL)`),
  check("payments_received_by", sql`${t.receivedBy} IS NOT NULL OR ${t.method} IN ('mpesa_c2b', 'mpesa_stk')`),
  // M1: what refers to a payment names its account too.
  unique("payments_facility_id_id_account_id_key").on(t.facilityId, t.id, t.accountId),
  foreignKey({ name: "payments_account_fk", columns: [t.facilityId, t.accountId], foreignColumns: [accounts.facilityId, accounts.id] }),
  foreignKey({
    name: "payments_shift_fk",
    columns: [t.facilityId, t.cashierShiftId, t.receivedBy],
    foreignColumns: [cashierShifts.facilityId, cashierShifts.id, cashierShifts.cashierId],
  }),
  foreignKey({ name: "payments_encounter_fk", columns: [t.facilityId, t.encounterId], foreignColumns: [encounters.facilityId, encounters.id] }),
  foreignKey({ name: "payments_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  foreignKey({ name: "payments_received_by_fk", columns: [t.facilityId, t.receivedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "payments_reversed_by_fk", columns: [t.facilityId, t.reversedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("payments_account_index").on(t.accountId),
  index("payments_shift_index").on(t.cashierShiftId),
  index("payments_encounter_index").on(t.encounterId),
  // The takings, and finding a payment by its day (lib/takings.ts, lib/payments.ts).
  index("payments_received_index").on(t.facilityId, t.receivedAt),
  // Whether a bank transfer's code was used before (lib/payments.ts).
  index("payments_reference_index").on(t.facilityId, sql`upper(replace(${t.reference}, ' ', ''))`),
  oneOf("payments_method_known", t.method, ["cash", "card", "bank", "mpesa_c2b", "mpesa_stk"]),
  check("payments_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check(
    "payments_reference",
    sql`(${t.method} = 'cash' AND ${t.reference} IS NULL)
      OR (${t.method} <> 'cash' AND ${t.reference} IS NOT NULL AND length(btrim(${t.reference})) > 0)`,
  ),
  check("payments_counter_shift", sql`(${t.method} IN ('cash', 'card')) = (${t.cashierShiftId} IS NOT NULL)`),
  // Reversed with a reason, and never by the person who took it (decided 2026-11-04).
  check(
    "payments_reversal",
    sql`(${t.reversedAt} IS NULL AND ${t.reversedBy} IS NULL AND ${t.reversalReason} IS NULL)
      OR (${t.reversedAt} IS NOT NULL AND ${t.reversedBy} IS NOT NULL AND ${t.reversalReason} IS NOT NULL AND length(btrim(${t.reversalReason})) > 0
          AND (${t.receivedBy} IS NULL OR ${t.reversedBy} <> ${t.receivedBy}))`,
  ),
]);

/**
 * Finance letting a payment's code be used once more, as for one bank
 * transfer that paid for two patients: with why, for one more payment, on the
 * day it is given and by somebody else (lib/bank-payments.ts). Used once,
 * never edited or removed.
 */
export const paymentReferenceAllowances = pgTable("payment_reference_allowances", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** The payment that has the code. */
  paymentId: uuid().notNull(),
  reason: text().notNull(),
  allowedBy: uuid().notNull(),
  allowedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** The payment then taken with the same code; null until one is. */
  usedByPaymentId: uuid(),
}, t => [
  foreignKey({ name: "payment_reference_allowances_payment_fk", columns: [t.facilityId, t.paymentId], foreignColumns: [payments.facilityId, payments.id] }),
  foreignKey({ name: "payment_reference_allowances_used_by_fk", columns: [t.facilityId, t.usedByPaymentId], foreignColumns: [payments.facilityId, payments.id] }),
  foreignKey({ name: "payment_reference_allowances_allowed_by_fk", columns: [t.facilityId, t.allowedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("payment_reference_allowances_used_by_key").on(t.usedByPaymentId),
  index("payment_reference_allowances_payment_index").on(t.paymentId),
  check("payment_reference_allowances_reason", sql`length(btrim(${t.reason})) > 0`),
  check("payment_reference_allowances_another", sql`${t.usedByPaymentId} IS NULL OR ${t.usedByPaymentId} <> ${t.paymentId}`),
]);

/**
 * A bank transfer looked for on the bank's statement by finance, never by
 * whoever took it: found, or not (lib/bank-payments.ts). Brixa hears nothing
 * from the bank, so until then its receipt rests on what was typed. The
 * latest is what stands; append-only, so one marked in error is marked again.
 */
export const bankPaymentChecks = pgTable("bank_payment_checks", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  paymentId: uuid().notNull(),
  outcome: text().$type<"found" | "not_found">().notNull(),
  checkedBy: uuid().notNull(),
  checkedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ name: "bank_payment_checks_payment_fk", columns: [t.facilityId, t.paymentId], foreignColumns: [payments.facilityId, payments.id] }),
  foreignKey({ name: "bank_payment_checks_checked_by_fk", columns: [t.facilityId, t.checkedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("bank_payment_checks_payment_index").on(t.paymentId, t.checkedAt),
  oneOf("bank_payment_checks_outcome_known", t.outcome, ["found", "not_found"]),
]);

/**
 * How much of a payment settles one invoice. Live while neither it nor its
 * payment is reversed. Σ live allocations of a payment never exceed it (M2);
 * of an invoice, together with approved adjustments, never its total (M3).
 */
export const allocations = pgTable("allocations", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  paymentId: uuid().notNull(),
  invoiceId: uuid().notNull(),
  accountId: uuid().notNull(),
  amountCents: integer().notNull(),
  /** Null when the system applied it: a matched M-Pesa payment. */
  allocatedBy: uuid(),
  allocatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  reversedAt: timestamp({ withTimezone: true }),
  reversedBy: uuid(),
  reversalReason: text(),
}, t => [
  foreignKey({
    name: "allocations_payment_fk",
    columns: [t.facilityId, t.paymentId, t.accountId],
    foreignColumns: [payments.facilityId, payments.id, payments.accountId],
  }),
  foreignKey({
    name: "allocations_invoice_fk",
    columns: [t.facilityId, t.invoiceId, t.accountId],
    foreignColumns: [invoices.facilityId, invoices.id, invoices.accountId],
  }),
  foreignKey({ name: "allocations_allocated_by_fk", columns: [t.facilityId, t.allocatedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "allocations_reversed_by_fk", columns: [t.facilityId, t.reversedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("allocations_payment_index").on(t.paymentId),
  index("allocations_invoice_index").on(t.invoiceId),
  check("allocations_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check(
    "allocations_reversal",
    sql`(${t.reversedAt} IS NULL AND ${t.reversedBy} IS NULL AND ${t.reversalReason} IS NULL)
      OR (${t.reversedAt} IS NOT NULL AND ${t.reversedBy} IS NOT NULL AND ${t.reversalReason} IS NOT NULL AND length(btrim(${t.reversalReason})) > 0)`,
  ),
]);

/**
 * Unused credit paid back from one payment (SCHEMA.md §7.4). A biller asks,
 * the finance manager or the facility admin approves, never the person who
 * asked (rule 24); a cashier then pays it out, and only then does it take its
 * number (rule 20). From approval until it is reversed it holds its share of
 * the payment: Σ live allocations + Σ live refunds ≤ the payment (M2).
 * Reversal cancels an approval not yet paid out, or corrects a payout
 * recorded in error; never by whoever paid it out.
 */
export const refunds = pgTable("refunds", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  paymentId: uuid().notNull(),
  accountId: uuid().notNull(),
  amountCents: integer().notNull(),
  reason: text().notNull(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().default("pending").notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
  /**
   * Set together when a cashier starts paying it out, by any means, before
   * the money moves: only they record it, and it is not
   * reversed meanwhile. Cleared when released; kept once paid out.
   */
  payoutStartedBy: uuid(),
  payoutStartedAt: timestamp({ withTimezone: true }),
  /** Set together when the money is paid out. */
  paidAt: timestamp({ withTimezone: true }),
  paidBy: uuid(),
  method: text().$type<"cash" | "card" | "bank" | "mpesa">(),
  /** The card slip's, bank transfer's or M-Pesa transaction's reference; cash has none. */
  reference: text(),
  /** Required for cash and card: the drawer the money came from. */
  cashierShiftId: uuid(),
  /** The refund's printed document, carrying its number. */
  documentId: uuid(),
  reversedAt: timestamp({ withTimezone: true }),
  reversedBy: uuid(),
  reversalReason: text(),
}, t => [
  unique("refunds_facility_id_id_key").on(t.facilityId, t.id),
  // M1: the refund's account is its payment's.
  foreignKey({
    name: "refunds_payment_fk",
    columns: [t.facilityId, t.paymentId, t.accountId],
    foreignColumns: [payments.facilityId, payments.id, payments.accountId],
  }),
  foreignKey({
    name: "refunds_shift_fk",
    columns: [t.facilityId, t.cashierShiftId, t.paidBy],
    foreignColumns: [cashierShifts.facilityId, cashierShifts.id, cashierShifts.cashierId],
  }),
  foreignKey({ name: "refunds_document_fk", columns: [t.facilityId, t.documentId], foreignColumns: [documents.facilityId, documents.id] }),
  foreignKey({ name: "refunds_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "refunds_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "refunds_paid_by_fk", columns: [t.facilityId, t.paidBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "refunds_reversed_by_fk", columns: [t.facilityId, t.reversedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "refunds_payout_started_by_fk", columns: [t.facilityId, t.payoutStartedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  index("refunds_payment_index").on(t.paymentId),
  // A shift does not close while its cashier holds a payout (lib/payments.ts).
  index("refunds_payout_held_index").on(t.payoutStartedBy).where(sql`${t.payoutStartedBy} IS NOT NULL AND ${t.paidAt} IS NULL AND ${t.reversedAt} IS NULL`),
  index("refunds_shift_index").on(t.cashierShiftId),
  // The takings: what was paid out on a day (lib/takings.ts).
  index("refunds_paid_index").on(t.facilityId, t.paidAt).where(sql`${t.paidAt} IS NOT NULL`),
  oneOf("refunds_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  oneOf("refunds_method_known", t.method, ["cash", "card", "bank", "mpesa"]),
  check("refunds_amount_whole_shillings", sql`${t.amountCents} > 0 AND ${t.amountCents} % 100 = 0`),
  check("refunds_reason_present", sql`length(btrim(${t.reason})) > 0`),
  // Approved or rejected by someone else; withdrawn only by the requester.
  check(
    "refunds_decision",
    sql`(${t.status} = 'pending' AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL)
      OR (${t.status} IN ('approved', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND ${t.decidedBy} <> ${t.requestedBy})
      OR (${t.status} = 'withdrawn' AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} = ${t.requestedBy} AND ${t.decidedAt} IS NOT NULL)`,
  ),
  // Paid out only once approved, with every payout detail, or none of them.
  // Each branch says IS NULL or IS NOT NULL outright: a CHECK passes on NULL.
  check(
    "refunds_payout",
    sql`(${t.paidAt} IS NULL AND ${t.paidBy} IS NULL AND ${t.method} IS NULL AND ${t.reference} IS NULL
        AND ${t.cashierShiftId} IS NULL AND ${t.documentId} IS NULL)
      OR (${t.status} = 'approved' AND ${t.paidAt} IS NOT NULL AND ${t.paidBy} IS NOT NULL AND ${t.documentId} IS NOT NULL
        AND ${t.method} IS NOT NULL
        AND ((${t.method} = 'cash' AND ${t.reference} IS NULL AND ${t.cashierShiftId} IS NOT NULL)
          OR (${t.method} = 'card' AND ${t.reference} IS NOT NULL AND length(btrim(${t.reference})) > 0 AND ${t.cashierShiftId} IS NOT NULL)
          OR (${t.method} IN ('bank', 'mpesa') AND ${t.reference} IS NOT NULL AND length(btrim(${t.reference})) > 0 AND ${t.cashierShiftId} IS NULL)))`,
  ),
  // Reversed only once approved, with a reason, and never by whoever paid it out.
  check(
    "refunds_reversal",
    sql`(${t.reversedAt} IS NULL AND ${t.reversedBy} IS NULL AND ${t.reversalReason} IS NULL)
      OR (${t.status} = 'approved' AND ${t.reversedAt} IS NOT NULL AND ${t.reversedBy} IS NOT NULL
        AND ${t.reversalReason} IS NOT NULL AND length(btrim(${t.reversalReason})) > 0
        AND (${t.paidBy} IS NULL OR ${t.reversedBy} <> ${t.paidBy}))`,
  ),
  // Started only once approved, by whoever then pays it out, and never
  // reversed while held: it is released first.
  check(
    "refunds_payout_started",
    sql`(${t.payoutStartedBy} IS NULL AND ${t.payoutStartedAt} IS NULL)
      OR (${t.status} = 'approved' AND ${t.payoutStartedBy} IS NOT NULL AND ${t.payoutStartedAt} IS NOT NULL
        AND (${t.paidBy} IS NULL OR ${t.paidBy} = ${t.payoutStartedBy})
        AND (${t.reversedAt} IS NULL OR ${t.paidAt} IS NOT NULL))`,
  ),
  oneOf("refunds_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("refunds", t),
]);

/**
 * A request to reverse a payment (gap 54, decided 2026-12-08), built like
 * an adjustment's reversal: anyone who handles bills asks; finance or the
 * in-charge decides, never the asker nor whoever took the payment, and
 * approving reverses the payment at once. Finance may still reverse a
 * payment directly, which decides a request waiting on it. At most one
 * waits per payment.
 */
export const paymentReversals = pgTable("payment_reversals", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  paymentId: uuid().notNull(),
  reason: text().$type<"wrong_patient" | "wrong_amount" | "recorded_twice" | "other">().notNull(),
  /** Needed for `other`; allowed with any. */
  note: text(),
  status: text().$type<"pending" | "approved" | "rejected" | "withdrawn">().default("pending").notNull(),
  requestedBy: uuid().notNull(),
  requestedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  decidedBy: uuid(),
  decidedAt: timestamp({ withTimezone: true }),
  /** Why it was rejected (gap 32): `lib/rejections.ts`. */
  rejectionReason: text().$type<"not_justified" | "wrong_amount_or_item" | "talk_first" | "other">(),
  rejectionNote: text(),
}, t => [
  unique("payment_reversals_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "payment_reversals_payment_fk", columns: [t.facilityId, t.paymentId], foreignColumns: [payments.facilityId, payments.id] }),
  foreignKey({ name: "payment_reversals_requested_by_fk", columns: [t.facilityId, t.requestedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "payment_reversals_decided_by_fk", columns: [t.facilityId, t.decidedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  uniqueIndex("payment_reversals_one_pending").on(t.paymentId).where(sql`${t.status} = 'pending'`),
  index("payment_reversals_status_idx").on(t.facilityId, t.status, t.requestedAt),
  oneOf("payment_reversals_status_known", t.status, ["pending", "approved", "rejected", "withdrawn"]),
  oneOf("payment_reversals_reason_known", t.reason, ["wrong_patient", "wrong_amount", "recorded_twice", "other"]),
  check("payment_reversals_note", sql`(${t.note} IS NULL OR length(btrim(${t.note})) > 0) AND (${t.reason} <> 'other' OR ${t.note} IS NOT NULL)`),
  check(
    "payment_reversals_decision",
    sql`(${t.status} = 'pending' AND ${t.decidedBy} IS NULL AND ${t.decidedAt} IS NULL)
      OR (${t.status} IN ('approved', 'rejected') AND ${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL
          AND ${t.decidedBy} <> ${t.requestedBy})
      OR (${t.status} = 'withdrawn' AND ${t.decidedBy} IS NOT NULL AND ${t.decidedBy} = ${t.requestedBy} AND ${t.decidedAt} IS NOT NULL)`,
  ),
  oneOf("payment_reversals_rejection_reason_known", t.rejectionReason, ["not_justified", "wrong_amount_or_item", "talk_first", "other"]),
  rejectionCheck("payment_reversals", t),
]);

/**
 * A stand-in (gap 47, decided 2026-12-08): someone the facility admin names
 * to decide, from one day to another, what finance or the in-charge (the
 * facility admin) decides in Approvals, and nothing else of theirs. At most
 * 31 days; it ends by itself after its last day, or earlier when ended.
 * Never one's own naming.
 */
export const standIns = pgTable("stand_ins", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  /** Who stands in. */
  membershipId: uuid().notNull(),
  /** Whose decisions they make. */
  forRole: text().$type<"finance_manager" | "facility_admin">().notNull(),
  /** Kenyan days, the last included. */
  startsOn: date({ mode: "string" }).notNull(),
  endsOn: date({ mode: "string" }).notNull(),
  namedBy: uuid().notNull(),
  namedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  /** Ended before its last day. */
  endedAt: timestamp({ withTimezone: true }),
  endedBy: uuid(),
}, t => [
  unique("stand_ins_facility_id_id_key").on(t.facilityId, t.id),
  foreignKey({ name: "stand_ins_membership_fk", columns: [t.facilityId, t.membershipId], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stand_ins_named_by_fk", columns: [t.facilityId, t.namedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  foreignKey({ name: "stand_ins_ended_by_fk", columns: [t.facilityId, t.endedBy], foreignColumns: [memberships.facilityId, memberships.id] }),
  // The look-up every decision by someone without the role makes.
  index("stand_ins_membership_idx").on(t.facilityId, t.membershipId, t.endsOn),
  oneOf("stand_ins_for_role_known", t.forRole, ["finance_manager", "facility_admin"]),
  check("stand_ins_days", sql`${t.endsOn} >= ${t.startsOn} AND ${t.endsOn} - ${t.startsOn} <= 30`),
  check("stand_ins_not_own", sql`${t.membershipId} <> ${t.namedBy}`),
  check("stand_ins_ended", sql`(${t.endedAt} IS NULL) = (${t.endedBy} IS NULL)`),
]);

/**
 * A decision made by a stand-in (gap 47): which request, so Approvals says
 * "standing in". Written with the decision, never changed.
 */
export const standInActs = pgTable("stand_in_acts", {
  id: uuid().primaryKey().defaultRandom(),
  facilityId: uuid().notNull().references(() => facilities.id),
  standInId: uuid().notNull(),
  /** The request decided: exactly one, each by its own table (rule 22). */
  invoiceAdjustmentId: uuid(),
  adjustmentReversalId: uuid(),
  refundId: uuid(),
  paymentReversalId: uuid(),
  priceChangeId: uuid(),
  stockAdjustmentId: uuid(),
  breakGlassGrantId: uuid(),
  actedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ name: "stand_in_acts_stand_in_fk", columns: [t.facilityId, t.standInId], foreignColumns: [standIns.facilityId, standIns.id] }),
  foreignKey({ name: "stand_in_acts_invoice_adjustment_fk", columns: [t.facilityId, t.invoiceAdjustmentId], foreignColumns: [invoiceAdjustments.facilityId, invoiceAdjustments.id] }),
  foreignKey({ name: "stand_in_acts_adjustment_reversal_fk", columns: [t.facilityId, t.adjustmentReversalId], foreignColumns: [adjustmentReversals.facilityId, adjustmentReversals.id] }),
  foreignKey({ name: "stand_in_acts_refund_fk", columns: [t.facilityId, t.refundId], foreignColumns: [refunds.facilityId, refunds.id] }),
  foreignKey({ name: "stand_in_acts_payment_reversal_fk", columns: [t.facilityId, t.paymentReversalId], foreignColumns: [paymentReversals.facilityId, paymentReversals.id] }),
  foreignKey({ name: "stand_in_acts_price_change_fk", columns: [t.facilityId, t.priceChangeId], foreignColumns: [priceChanges.facilityId, priceChanges.id] }),
  foreignKey({ name: "stand_in_acts_stock_adjustment_fk", columns: [t.facilityId, t.stockAdjustmentId], foreignColumns: [stockAdjustments.facilityId, stockAdjustments.id] }),
  foreignKey({ name: "stand_in_acts_break_glass_grant_fk", columns: [t.facilityId, t.breakGlassGrantId], foreignColumns: [breakGlassGrants.facilityId, breakGlassGrants.id] }),
  // A request is decided once.
  uniqueIndex("stand_in_acts_invoice_adjustment_key").on(t.invoiceAdjustmentId),
  uniqueIndex("stand_in_acts_adjustment_reversal_key").on(t.adjustmentReversalId),
  uniqueIndex("stand_in_acts_refund_key").on(t.refundId),
  uniqueIndex("stand_in_acts_payment_reversal_key").on(t.paymentReversalId),
  uniqueIndex("stand_in_acts_price_change_key").on(t.priceChangeId),
  uniqueIndex("stand_in_acts_stock_adjustment_key").on(t.stockAdjustmentId),
  uniqueIndex("stand_in_acts_break_glass_grant_key").on(t.breakGlassGrantId),
  check(
    "stand_in_acts_one_request",
    sql`num_nonnulls(${t.invoiceAdjustmentId}, ${t.adjustmentReversalId}, ${t.refundId}, ${t.paymentReversalId}, ${t.priceChangeId}, ${t.stockAdjustmentId}, ${t.breakGlassGrantId}) = 1`,
  ),
]);

/** What a membership may hold: taken from the column, never restated. */
export type MembershipRole = (typeof memberships.$inferSelect)["roles"][number];

/** What an audit entry may record: taken from the column, never restated. */
export type AuditAction = (typeof auditLog.$inferInsert)["action"];

/** Why a request was rejected (gap 32): taken from the column, never restated. */
export type RejectionReason = NonNullable<(typeof refunds.$inferSelect)["rejectionReason"]>;

/** Why a payment should be reversed (gap 54): taken from the column. */
export type PaymentReversalReason = (typeof paymentReversals.$inferSelect)["reason"];

/**
 * Every table scoped by `facility_id`. `facilities` itself is scoped by its
 * primary key and listed separately in the RLS tests.
 */
export const TENANT_TABLES = [
  "facility_images",
  "idempotent_requests",
  "memberships",
  "audit_log",
  "number_series",
  "number_series_counters",
  "outbox",
  "invitations",
  "documents",
  "patients",
  "patient_numbers",
  "patient_identifiers",
  "patient_contacts",
  "wards",
  "beds",
  "encounters",
  "admissions",
  "bed_stays",
  "service_points",
  "queue_entries",
  "appointments",
  "appointment_reminders",
  "break_glass_grants",
  "break_glass_alerts",
  "observations",
  "patient_allergies",
  "diagnoses",
  "clinical_notes",
  "lab_tests",
  "lab_analytes",
  "lab_reference_ranges",
  "orders",
  "order_items",
  "specimens",
  "specimen_tests",
  "lab_results",
  "lab_result_values",
  "lab_result_reviews",
  "lab_reports",
  "billable_items",
  "price_lists",
  "price_changes",
  "price_change_lines",
  "price_list_items",
  "charges",
  "job_failures",
  "payers",
  "accounts",
  "invoices",
  "invoice_lines",
  "charge_assignments",
  "invoice_adjustments",
  "adjustment_reversals",
  "cashier_shifts",
  "payments",
  "payment_reference_allowances",
  "bank_payment_checks",
  "allocations",
  "refunds",
  "payment_reversals",
  "stand_ins",
  "stand_in_acts",
  "mpesa_settings",
  "mpesa_transactions",
  "mpesa_stk_requests",
  "gateway_exchanges",
  "mpesa_callback_replays",
  "stores",
  "stock_items",
  "reorder_levels",
  "goods_received",
  "stock_batches",
  "stock_movements",
  "stock_transfers",
  "stock_transfer_items",
  "stock_transfer_batches",
  "dispenses",
  "dispense_lines",
  "medicines_not_supplied",
  "dispense_returns",
  "stock_adjustments",
  "stock_adjustment_lines",
  "sensitive_drugs",
  "controlled_drug_register",
  "facility_controlled_drugs",
  "stock_takes",
  "stock_take_lines",
] as const;
