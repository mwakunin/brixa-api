# Schema Design

Status: proposed · Last updated: 2026-11-03

`SPEC.md` is the source of truth for decisions and open questions; `CLAUDE.md` holds the conventions code must follow; `ROADMAP.md` orders the work. This document covers the data model.

- Patient numbering (§5–§6) is designed in detail.
- The money model (§7) and payers and claims (§9) are designed to the level of tables, key columns and invariants, because every other module depends on them.
- Everything else is an entity map with the rules each table must carry.

---

## 1. Decided

- **The tenant is one facility** (`facility_id`): one KMHFR facility code, one SHA contract. Hospital groups with several branches are later (see `SPEC.md` D6).
- Patient numbers are **auto-generated and sequential**, per facility.
- Each facility **chooses its own prefix** per series, e.g. `OP` for outpatient and `IP` for inpatient.
- The **IP number is issued once per patient and linked to their OP number**. It is not issued per admission; each admission gets its own admission number (§6.1).

## 2. Assumptions to confirm

- The OP number is issued at registration. The IP number is issued at the patient's first admission.
- The zero-padded width is configurable per series, default 4 (`OP0001`).
- A facility may change its prefix later. The change applies to newly issued numbers only.
- ~~The `sex` option set needs confirming.~~ **Confirmed 2026-11-04:** `male`, `female`, `intersex`; blank only for an unidentified patient (§5.1).
- ~~The bed-day counting rule.~~ **Decided 2026-11-04:** midnight census, minimum one day (§7.2). To confirm with the pilot.

---

## 3. Entity map

Every table carries `facility_id` except the shared reference group.

| Module | Tables |
|---|---|
| Tenancy and access | `facilities` (kmhfr_code, level, SHA contract ref), `memberships` (roles[], licence number and expiry; cadre and council derived, §8), `departments`, `service_points`, `number_series`, `audit_log` (its actions are the rows of `audit_actions`, a reference table), `outbox`, `job_failures`, `files`; and, global like the identity tables, `sign_in_events` |
| Shared reference (no `facility_id`; read-only to the app role) | `icd_codes`, `drug_catalogue`, `sha_tariffs` (versioned), `payer_registry` |
| Patients | `patients`, `patient_numbers`, `patient_identifiers` (incl. SHA number, client-registry ID), `patient_contacts` (next of kin; guardian for minors), `patient_alerts` (allergies and similar), `consents` |
| Encounters | `encounters` (opd \| ipd \| emergency), `appointments`, `queue_entries`, `observations`, `diagnoses`, `clinical_notes`, `orders`, `order_items`, `procedures_performed` |
| Inpatient | `wards`, `beds`, `admissions`, `bed_stays`, `medication_administrations`, `discharge_summaries` |
| Lab | `lab_tests`, `specimens`, `lab_results` |
| Pharmacy and stores | `inventory_items`, `stores`, `stock_batches`, `stock_movements`, `stock_transfers`, `goods_received`, `dispenses`, `controlled_drug_register` |
| Billing | `billable_items`, `price_lists`, `price_list_items`, `charges`, `accounts`, `invoices`, `invoice_lines`, `charge_assignments`, `invoice_adjustments`, `payments`, `mpesa_transactions`, `allocations`, `refunds`, `cashier_shifts` |
| Payers and claims | `payers`, `payer_schemes`, `patient_coverages`, `encounter_coverages`, `eligibility_checks`, `preauthorizations`, `claims`, `claim_items`, `gateway_exchanges`, `remittances`, `remittance_lines` |

A **visit** in the earlier clinic design is an OPD encounter. A **prescription** is a medication order; the printed prescription is its frozen snapshot (rule 7).

---

## 4. Conventions that apply (see `CLAUDE.md` section 3)

- `facility_id` on every tenant table, with RLS policies and composite foreign keys `(facility_id, id)`. The Drizzle sketches below use simple references for readability; the real tables must use the composite form.
- Text columns typed with `.$type<...>()` carry a matching `CHECK`.
- Nothing hard-deletes, but for day-old Idempotency-Keys, which are no record (`CLAUDE.md` rule 5). Phone numbers are E.164. Dates are `date`; instants are `timestamp`.
- **Repeat-safe writes** (decided 2026-11-22, as blackouts make a retry normal at the pilot): a tenant write may send an `Idempotency-Key`, made once per action by the screen and sent again with any retry. `withFacility` claims it in the request's own transaction (`idempotent_requests`, unique per facility, person and key) and keeps the answer there, so a write that commits keeps both and a refused one keeps neither, and its retry runs afresh.
  - A repeat is answered with the first answer, marked `Idempotent-Replayed: true`, and not done again. A second request with the key at once waits on the first's unique entry, then gets its answer.
  - The key with another method, path or body is refused (`idempotency_key_reused`). A key not 8 to 200 of letters, digits and `. _ : -` is a 422.
  - The answer, which may name a patient, is kept under the facility's row-level security. The nightly close forgets keys more than a day old (`jobs/idempotency.ts`). The runtime role cannot delete them.
  - The staff app's CORS preflight allows the header. Every tenant write declares the 409 (`keyReused`, checked across the description by `app.test.ts`).
  - **A write that met another** and was ended by Postgres (a deadlock, `40P01`, or a serialization failure, `40001`) kept nothing, its key included. It is answered 503 `{ message, code: "try_again" }` with `Retry-After: 1`, and the screen sends it again with the same key (`lib/on-error.ts`, PR 3).
  - **Known limit, accepted (brixa-api #39):** a replay is not checked again against the reader's access. Within the day a key is kept, the same person resending the same write gets the answer they already had, even if a break-glass grant that let them see a restricted record has since ended. Nothing new is disclosed, and only to them. Checking it again would mean running each route's own access rules on the replay.
- **Work refused on a closed visit** says why, in one sentence for every route (`lib/visit-closed.ts`, after the design review of 2026-11-21): what happened, when, by whom, and what to do. "This visit was cancelled at 09:40 by Joyce Mwangi. Ask the front desk whether to start a new one." A visit that closed by itself says so. A visit to a sensitive clinic says only "This visit is no longer open", as when and by whom it closed would be told to readers who may not see it (rule 27). The refusal's code is the route's own (`not_open`, or the pharmacy's `visit_closed`).
- No patient data in URLs, logs, Redis keys, queue payloads, or object keys. A search's query is the exception (what was typed: a name, a phone): the API logs a request by its path alone, and Caddy's error log replaces the query (`deploy/vm/Caddyfile`, PR 3).
- Typed nullable foreign keys plus `CHECK (num_nonnulls(...) = 1)`, never a polymorphic `source_type` / `source_id` pair (rule 22).

---

## 5. Tables (Drizzle sketch): patient numbering

```ts
// One counter per facility per series. Extending `kind` later (e.g. 'invoice', 'receipt')
// lets the same table issue gap-free sequential numbers for financial documents (§6.1).
export const numberSeries = pgTable('number_series', {
  id: uuid('id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull().references(() => facilities.id),
  kind: text('kind').$type<'outpatient' | 'inpatient'>().notNull(), // + oneOf CHECK
  prefix: text('prefix').notNull(),                  // 'OP', 'IP'
  padding: integer('padding').default(4).notNull(),  // OP0001; grows past the width, never truncates
  nextValue: integer('next_value').default(1).notNull(),
}, (t) => [unique().on(t.facilityId, t.kind)]);

export const patients = pgTable('patients', {
  id: uuid('id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull().references(() => facilities.id),

  // Kenyan names do not split reliably into a fixed given/surname order
  givenName: text('given_name').notNull(),
  middleNames: text('middle_names'),
  familyName: text('family_name').notNull(),

  dateOfBirth: date('date_of_birth'),
  dobIsEstimated: boolean('dob_is_estimated').default(false).notNull(),
  sex: text('sex').$type<'male' | 'female'>(),       // confirm the option set
  phone: text('phone'),                              // E.164

  status: text('status').$type<'active' | 'inactive' | 'deceased'>().notNull(), // + CHECK
  mergedIntoId: uuid('merged_into_id'),              // duplicate merges: point, never delete
  registeredAt: timestamp('registered_at').defaultNow().notNull(),
}, (t) => [
  index().on(t.facilityId, t.familyName),
  index().on(t.facilityId, t.phone),
]);

// One row per number issued to a patient. The OP row and the IP row share a patient_id,
// which is what "linked with the OP" means.
export const patientNumbers = pgTable('patient_numbers', {
  id: uuid('id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  patientId: uuid('patient_id').notNull().references(() => patients.id),
  kind: text('kind').$type<'outpatient' | 'inpatient'>().notNull(), // + oneOf CHECK
  number: text('number').notNull(),                  // frozen text, e.g. 'OP0042'
  issuedAt: timestamp('issued_at').defaultNow().notNull(),
}, (t) => [
  unique().on(t.facilityId, t.number),               // no two patients share a number
  unique().on(t.patientId, t.kind),                  // at most one OP and one IP number per patient
]);

export const patientIdentifiers = pgTable('patient_identifiers', {
  id: uuid('id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  patientId: uuid('patient_id').notNull().references(() => patients.id),
  type: text('type')
    .$type<'national_id' | 'passport' | 'birth_certificate' | 'sha_number' | 'client_registry_id' | 'other'>()
    .notNull(),                                      // + oneOf CHECK
  value: text('value').notNull(),
}, (t) => [index().on(t.facilityId, t.type, t.value)]); // index, not unique: warn on duplicates instead
```

`client_registry_id` is the national Client Registry identifier. Its name and format are to be verified with DHA (`SPEC.md` §10).

### 5.1 As built (P2, slice 1)

Decided 2026-11-04 with the product owner:

- **Required at registration:** given and family names, sex, a date of birth or an estimated age, a phone number, and an identity document (`national_id`, `passport`, `birth_certificate`, `alien_id` or `refugee_id`; an SHA number alone does not count).
  - A phone or a document may be missing only with a stated reason: `no_phone_reason` (`no_phone` | `unidentified`), `no_id_reason` (`none_held` | `not_carried` | `unidentified`). The database enforces "a phone or a reason, never neither, never both". Records with a reason are the follow-up list. A patient loaded from the paper register may also carry `not_recorded` for either (§5.4).
  - An **unidentified** emergency patient (`unidentified = true`) carries placeholder names and may have no sex recorded until identified. `unidentified` reasons are allowed only on such a patient, and identifying them requires the reasons to be replaced in the same edit.
- **Sex** is `male` | `female` | `intersex`.
- **An estimated age** is stored as the date of birth it implies (today's Kenyan date, that many years earlier), with `dob_is_estimated`.
- **Identifier types** add `alien_id` and `refugee_id` to the sketch above. Values are stored uppercase without spaces or dots. Identifiers are insert-only for the runtime role; marking one entered in error is a follow-up.
- **Duplicates warn, never block.** Registration (and adding an ID) answers 409 with the likely matches: the same identity number, the same family name and phone, or the same names and date of birth. The clerk opens the existing record or confirms it is someone else (`confirmNotDuplicate`, recorded in the audit entry). Merging is a later slice.
- **Search** matches an OP or IP number (exact, any case), a phone in any format, an ID number, or names (each word typed matches the start of a word of the patient's names: "wanj" finds Jane Wanjiru, whose middle names are two). It returns at most 20 matches and is rate limited per person. Looking up a number without its prefix is still the open question in §11.
- **Reads are audited** (rule 9): every search (with its query) and every opening of a record. Corrections record each changed field's old and new value; one that changes nothing (a detail, a next of kin or an ID number given as it stands, an ID number already on file) still answers with the record, so it is audited as an opening (`patient.viewed`). A duplicate warning names patients already on file, so who was shown them is audited too (`patient.duplicates_shown`, 2026-12-14: each one's id and why it matched, and the record the number was given for, if any), in a transaction of its own, since the request's rolls back with its 409.
- **Roles:** `records_clerk`, `nurse` and `facility_admin` register and correct; every member may search and open a record.
- The runtime role holds `SELECT`, `INSERT` and a column-level `UPDATE` on demographics only; `patient_numbers` is insert-only. `patient_identifiers` is insert-only but for a column-level `UPDATE` on `type` and `value` (2026-12-14): an ID number typed wrong is corrected in place (`PATCH /patients/{id}/identifiers/{identifierId}`, audited `patient.identifier_corrected` with the old and new values), with the same warning as adding one when another patient has the new number, `already_on_file` when this patient has it, and an identity document corrected to another kind of number only while another one, or the reason there is none, stays on file.

### 5.2 As built: what the staff walkthrough asked of the front desk (2026-11-20)

- **Each search result carries an identity document** (`idDocument`): the patient's identity document added most recently, its type and number, or null. Documents added together, as at one registration, share a moment: of those, the first of national ID, passport, birth certificate, alien ID and refugee ID is shown. Clerks confirm a match by two or three names and the phone or the ID number, and opening each record to check would audit each opening. An SHA or registry number does not count. Duplicate candidates carry it too.
- **`patient_contacts`:** someone to reach about a patient, such as a child's guardian.
  - **Only the name is required.** A relationship as told (mother, aunt), a phone (E.164) and an identity document may each be left out at first, and later added or cleared. The identity document's type and number go together, or neither, normalised as identifiers are.
  - Staff said a guardian's ID is recorded "sometimes", so nothing more is required.
  - **Never the patient's identity.** A contact's ID number takes no part in duplicate warnings or search, where it would match the guardian's own record.
  - **Who:** up to three are given at registration; `POST /patients/{id}/contacts` adds one, answering the record with the added contact's id (`addedContactId`: another may have the same name), and `PATCH /patients/{id}/contacts/{contactId}` corrects one, by the roles that register patients. A contact of another patient is not found. Every member who opens the record sees them.
  - **Corrected in place, never deleted.** Each correction is audited with its fields' old and new values (`patient.contact_updated`), and each addition as `patient.contact_added`. The runtime role holds `SELECT`, `INSERT` and a column-level `UPDATE` on the contact's details; whose contact it is, who added it and when never change.
  - Next of kin for adults uses the same table when a facility asks for it.

### 5.3 As built: what the second staff walkthrough asked of the front desk (2026-12-07)

- **Where a patient lives** (`patients.residence`, gap 53): one optional line of at most 100 characters, as they say it (a village, estate or landmark), given at registration and corrected like the other details, each change audited with the old and new. It is never searched. Each search result and duplicate candidate carries it, with `dobIsEstimated`, so two patients with the same name and no phone or ID are told apart, and an estimated age reads "about".
- **Numbers given on paper during a blackout** (gap 52): new patients registered on paper while the system is down take numbers from a pre-printed series, PO0001 onwards, and are entered afterwards with theirs (`paperNumber` at registration).
  - **It is their OP number:** a `patient_numbers` row of kind `outpatient`, found by search like any other. None is issued, and the OP series does not move.
  - **One spelling, accepted once.** Spaces, case and the prefix's punctuation do not matter, and the digits are padded as the facility's OP numbers are, so `po 12` is `PO0012`. Another patient's number is refused (`paper_number_taken`) by `patient_numbers`' unique number; anything else is not one (422).
  - **The prefix** is `facilities.paper_number_prefix`, `PO` by default, chosen at onboarding like the OP and IP prefixes, and refused there when its letters and digits are an OP or IP prefix's, begin one, or are begun by one: paper number 12 under `P1` would be `P10012`, as OP number 10012 under `P` is. Migration 0135 stops, naming them, if a facility's OP or IP prefix overlaps `PO` that way: which prefix changes is a person's decision. `GET /facility` says it.
  - The API never issues one, and never adds one to a patient already registered.
- **A patient registered twice** (gap 42): marked as the same person as another on day one; joining the two comes later, within the first month.
  - **The older record is kept**, by registration, whichever the clerk starts from (`POST /patients/{id}/same-person`). The other carries `same_as_patient_id`, who marked it and when (all or none, `patients_same_as_recorded`), never itself.
  - **A mark always points at an unmarked record.** A record already marked stands for the one it is marked to, and records marked as the same person as one now marked move along to the one kept, so a search leads straight there. Marks change one at a time at a facility (an advisory lock). Two records already marked to one another are refused (`already_same`).
  - **Searches still find a marked record**, with `sameAs`: the kept record's id and number. So does its record. No new visit, emergency attendance or booking starts on it (`same_person`, naming the kept record); a visit already open carries on, and so does checking in a booking to one open from today. A booking checked in while the only open visit is from an earlier day would start a new visit, so it is refused, and the earlier visit stays open, as on any record whose next visit starts elsewhere. A visit or booking asked for while the record is being marked waits for the mark, under the patient's lock, and is refused once it is made. The list of marks reads between marks, so a record and the one kept agree.
  - **Undone** with a reason (`POST /patients/{id}/same-person/undo`). Records that moved along to the kept one stay with it.
  - **Who:** the roles that register patients mark and undo; the facility admin lists the marks, oldest first (`GET /patients/same-person`). All three are audited, the list as a read.
- **A patient who left without being seen** (gap 43): `POST /encounters/{id}/left-unseen` ends their turn in the queue as `left`, cancels a clinic fee no bill asks for yet, and closes the visit when nothing else is left in it.
  - **Even once called in:** a clinician (doctor, clinical officer, nurse) may mark a patient they called in and found gone; anyone else is refused while the patient is being seen (`being_seen`). The turn keeps who called them in and when, so the trigger `queue_entries_lifecycle` now allows `serving` → `left`, and a CHECK still ties the columns to the status. Such a turn never makes its caller the attending clinician.
  - **Refused once the patient was seen** (`seen_already`): anything recorded since they were called in (vital signs, a note written or signed since, a diagnosis made, confirmed or ruled out since, but not one entered in error, an order made or done since) means they were seen, and the clinician finishes with them instead. Refused too when the patient is in no queue (`not_queued`): cancelling the visit, or its closing by itself, covers that.
  - **The visit stays open** when tests, results, medicines or services are unfinished, or money is owed. The answer says what is left, by kind and count, and what is owed.
  - **Who:** those who open and close visits (records clerks, nurses, doctors, clinical officers, the facility admin). Audited as `queue.removed`, with `outcome: left` and whether they had been called in. Taking a patient out as queued by mistake stays `POST /queue-entries/{id}/remove`.
- **The visits still open at closing** (gap 44): `GET /encounters/open` lists every open outpatient visit, from any day, oldest first, 200 at a time (`offset`), for the records clerk and the facility admin. Audited as `encounter.open_listed`.
  - **Each says where it stands,** worked out in one place (`lib/open-visits.ts`) for this list, for marking a patient as having left, and for closing by itself: its queue and turn, when the patient was last seen, what is unfinished by kind (tests to collect, results to come, medicines to give, services to do; never which, since a clinic's work may be private), and what is owed. A clinic fee for the queue the patient still waits in is not counted as owed, since marking them as having left cancels it.
  - **Its state:** `unfinished` (being seen, work unfinished, or money owed), `waiting` (in a queue, nothing else left) or `nothing_left`, and when the first two close by themselves (`closesAt`).
- **A visit closes by itself 24 hours after it opened** (gap 44, replacing the nightly close of every visit from an earlier day), when it is `waiting` or `nothing_left`. A waiting patient's turn ends as `left`, and its unbilled fee is cancelled with no actor. The 15-minute run (`POST /internal/jobs/finish-visits`) and the nightly run both do it.
  - **An unfinished visit never closes by itself:** a test or medicine is never lost from the lists, nor a debt from the cashier's.
  - **Until the patient comes back on a later day.** Opening their new visit, or checking in their booking, first closes the visit open from an earlier day, whatever is left in it, timed once the visit is locked, so nothing done in it meanwhile is backdated. Its tests stay on the lab's list, which keeps a visit's tests for a week after it ends, and what it owes stays on its bill. Its medicines not given leave the pharmacy's list, which serves open visits only (P4 slice 3a, "Open visits only"): the clinician prescribes again in the new visit. A visit open from today still refuses a second one (`already_open`).
- **How each visit closed:** `encounters.closed_how` is `by_staff`, `finished` (nothing was pending), `left_unseen` or `auto_closed` (24 hours, or the patient's next visit). A CHECK ties it to the status, and `closed_by` is set exactly when staff closed it. Visits closed before it are backfilled from `closed_by` and the audit trail.

### 5.4 As built (PR 3, gap 51): the patient list

Decided 2026-12-07 (second walkthrough). Migration 0149; `src/lib/patient-import.ts`.

- **The paper register's patients, loaded once before go-live** by the facility admin: `POST /patients/import/preview`, then `POST /patients/import`, each `{ csv }`. The real list is loaded on the live system only, never in development, a repository or a test.
  - **Once:** after a list is loaded, the preview and the load both answer `already_imported`, checked under the load's lock, so a second load waiting on the first is refused too. A second file's rows with no OP number would otherwise be numbered again, as new patients. A refused load kept nothing, so the list can be loaded after it. Anyone the list missed is registered at the desk.
  - **The file:** `name,sex,age,seen_on,phone,op_number,residence`, at most 10,000 rows, read by the drug loader's parser, which skips a blank line but numbers each row as a spreadsheet shows it. The name is split by word: the first is the given name, the last the family name, any between middle names. `sex` is M, F or I (or the word). `age` is whole years on `seen_on`, the day it was written down, and becomes an estimated date of birth that many years before it. `phone` is read as at the desk. `op_number` in the OP series' spelling (`op 12`, `OP-0012`) is stored as the series writes it (`OP0012`); any other is kept as written, uppercased, at most 30 characters; an empty one is issued at the load. One in the OP or IP series' spelling that is not stored as the OP series writes it (`OP0`, ten digits or more, `IP 12`) is refused: kept as written, it could be a number the desk issues later.
  - **A problem refuses the whole file** (`has_problems`), listing every such row: fewer than two names, a sex, age or date not as above, a date before 1900 or after today, a phone that is not one, an OP number on two rows or already a patient's here, an OP number in the OP or IP series' spelling that the OP series does not write (a patient's OP and IP numbers share one key, so the patient or admission given it later would be refused), a row with the wrong number of fields. The preview shows each row as it would be stored, and the next OP number the desk will issue.
  - An OP number is compared with those already here in capitals, as search compares them: the desk writes the series' prefix as it was set, which may be lowercase.
  - **The same person twice is a warning**, not a problem: the same given and family names and sex, born within two years, or the same family name and phone. The desk marks them once seen (§5.3). Patients already in the system are not compared, which would be an audited read of each; the list is loaded into an empty one.
- **Each row is a patient** with an estimated date of birth, `imported_at`, and `no_id_reason` `not_recorded`, as `no_phone_reason` when there is no phone. `not_recorded` is the list's alone: the desk's forms do not take it, and `patients_not_recorded_imported` refuses it on a patient not imported. The record says `importedAt`.
- **The OP series goes on above the list.** The load holds the series' counter for update, so a registration at the desk waits for it, then takes the number after the highest in the series' spelling. One load runs at a time (an advisory lock). A number taken meanwhile refuses the load (`changed_meanwhile`).
- Audited once, as `patients.imported`: how many, how many numbers were kept and issued, the next OP number, and how many rows were warned of; no names. No `patient.registered` entry is written for each.

---

## 6. Issuing numbers

Allocate inside the same transaction that creates the patient (OP) or admits them for the first time (IP):

```ts
async function issuePatientNumber(
  tx: Tx, facilityId: string, patientId: string, kind: 'outpatient' | 'inpatient',
) {
  // Idempotent: a patient has at most one number per kind.
  const [existing] = await tx.select().from(patientNumbers)
    .where(and(eq(patientNumbers.patientId, patientId), eq(patientNumbers.kind, kind)))
    .limit(1);
  if (existing) return existing.number;

  const [row] = await tx.update(numberSeries)
    .set({ nextValue: sql`${numberSeries.nextValue} + 1` })
    .where(and(eq(numberSeries.facilityId, facilityId), eq(numberSeries.kind, kind)))
    .returning({
      prefix: numberSeries.prefix,
      padding: numberSeries.padding,
      issued: sql<number>`${numberSeries.nextValue} - 1`,
    });

  const number = `${row.prefix}${String(row.issued).padStart(row.padding, '0')}`;
  await tx.insert(patientNumbers).values({ facilityId, patientId, kind, number });
  return number;
}
```

Rules and reasoning:

- **A counter row, not a Postgres sequence.** The row lock serializes concurrent registrations per facility and series, which is fine at hospital scale. Because it is in the same transaction as the insert, a failed registration does not burn a number. Native sequences are not transactional (a rollback leaves a gap), and per-facility sequences would need dynamic DDL.
- **Constraints are the backstop.** `unique(facility_id, number)` prevents duplicates. `unique(patient_id, kind)` means that if two requests try to issue the same patient's first IP number at once, the second fails and rolls back, taking its counter increment with it. The caller then re-reads the existing number.
- **Issued numbers are frozen text.** Never rebuild a number from the current prefix.
- **Prefix changes apply going forward.** The counter keeps counting, so the numeric part never repeats within a series.
- **Onboarding needs a start value.** A hospital moving from a paper register continues from its current number. Import legacy numbers as-is (free text), and set the counter above the highest legacy number so generated numbers cannot collide.
- **Merging duplicate patients.** A record registered twice is first marked as the same person as the one kept (§5.3); joining the two, later, never deletes either. The duplicate's numbers keep resolving by following the pointer, and numbers are never reused.
- **Sequential means guessable.** Never put a patient number in a URL or treat it as a secret. URLs use the UUID; the number is for humans and search. Access is protected by RLS, roles, and the audit log (including reads).
- **Register the series at facility onboarding.** Create the OP and IP series when a facility is created, with the facility's chosen prefixes. The two are refused there when their letters and digits are the same or one begins the other: a patient's OP and IP numbers share one key, and under `P` and `P1`, OP number 10012 and IP number 12 are both `P10012`.

### 6.1 Generalised series (documents and accessions)

The same counter issues every human-facing sequential number:

| Kind | Example | Reset period | Gap-free? |
|---|---|---|---|
| `outpatient`, `inpatient` | `OP0042`, `IP0007` | never | yes |
| `admission` | `ADM-2026-0153` | yearly | yes |
| `invoice`, `receipt`, `credit_note`, `refund` | `INV-2026-004211` | yearly | **yes: fiscal documents** |
| `lab_accession` | `L-20261103-017` | daily | no (a rejected specimen keeps its number) |
| `prescription`, `lab_report` | `RX-2026-000123`, `LR-2026-000045` | yearly | yes (a voided one keeps its number) |
| `grn`, `transfer` | `GRN-2026-0091` | yearly | yes |

- **As built (P1), the configuration and the count are separate tables.** `number_series` holds one row per `(facility_id, kind)` with `prefix`, `padding` and `reset_period` (`never` \| `yearly` \| `daily`). `number_series_counters` holds one row per `(series_id, period_key)` with its `next_value`, where `period_key` is `'all'`, `'2026'` or `'2026-11-03'`, computed in Africa/Nairobi (rule 26). So a prefix change applies going forward without touching a count, and a new period needs no configuration copied. The counter for a new period is created on first use with `INSERT … ON CONFLICT DO NOTHING`, then locked as above (`src/lib/number-series.ts`). The §5 sketch keeps the single-table form for readability.
- A number with a period carries it: prefix, period, `-`, padded value. So `ADM-` yearly gives `ADM-2026-0153`, and `L-` daily gives `L-20261103-017`.
- Kinds are added to the `kind` CHECK as the modules that issue them land. P1 registers `outpatient` and `inpatient` at onboarding.
- **Fiscal numbers are issued at finalisation**, in the same transaction that freezes the document, never at draft (rule 20). A draft invoice has no number. A voided document keeps its number, so the sequence has no gaps an auditor must explain.
- The counter lock serializes finalisations per facility and kind. This is acceptable because finalisation is fast and does no external I/O (rule 18). A SHA call must never run while the lock is held.

### 6.2 Printed documents (as built, P1)

Every printed, numbered document goes through one table, `documents`. The module whose work it records (payments for a receipt, billing for an invoice) issues it in the same transaction that finalises that work, by calling `issueDocument` (`src/lib/documents.ts`):

1. It takes the number from the facility's series of the same `kind` (§6.1, rule 20).
2. It mints a `verification_code`: 160 random bits, base64url, the payload of the QR printed on every page.
3. It freezes `content`: exactly what is printed (title, label and value pairs, a table, totals, notes, all as formatted text), plus the facility's name, KMHFR code, county, address, phone and pictures as they are at that moment (rule 7). The PDF is rendered from `content` and the picture it names, which never changes, so a reprint years later says what the original said.
   - **The address** (`facilities.address`, one line of at most 200 characters, such as a P.O. box and town) prints under the name. Staff asked for it in the walkthrough of 2026-11-20. The facility admin sets it with `PATCH /facility`, as they set the phone, and each change is audited (`facility.updated`) with the old and new.
   - A document issued before the facility had an address has none in its `content`, and prints as it always did.
   - **The logo and letterhead** (`facility_images`, asked for by the owner 2026-12-29): the facility admin uploads each as a PNG or JPEG of at most 5 MB, with `PUT /facility/images/{kind}`, and sees a made-up receipt first with `POST /facility/images/{kind}/sample`. The letterhead, a wide strip, prints across the top of the first page. Without one, the logo prints beside the name, address and phone; without either, those print alone. The name and KMHFR code are always printed as text too.
     - `content.issuer` names the ones in use at issue (`logoId`, `letterheadId`), and the row is never changed or removed (trigger), so a reprint carries the picture the original did. `facilities.logo_id` and `letterhead_id` name the ones in use now; each change is audited (`facility.updated`).
     - What is stored is drawn afresh from the file (`src/lib/facility-images.ts`), so nothing else in it is kept: a logo as a PNG of at most 400 pixels, a letterhead as a JPEG 1,600 wide. Refused, saying why: not a picture, too large, too small, or a whole page sent as a letterhead.
     - The bytes are in the database, not in file storage: they are small, printing a receipt then depends on nothing else, and the database's backup and RLS cover them. File storage (rule 11) stays the place for patients' files.
     - `GET /facility/images/{id}` gives a picture to any member, and `GET /me/facilities` names the logo, for the staff app to show beside the facility's name. A suspended facility's cannot be read, like the rest of it. A browser asks for a picture again each time (`no-cache`), so it shows it to nobody whose membership has ended.
     - The sample ignores an `Idempotency-Key`: it writes nothing, and its PDF is not kept.
   - **Blank lines** (`blanks`, added 2026-12-08, gap 49): lines to sign or write on by hand, each over its label, two to a row and kept on one page, such as the patient's signature on a refund. A document issued before has none.
4. It records the issuing membership in `issued_by` (rule 25) and writes `document.issued` to the audit log.

| Column | Notes |
|---|---|
| `kind` | `receipt` so far. Kinds are added to the CHECK as the modules that issue them land; each needs a number series of the same kind |
| `number` | Unique per `(facility_id, kind)` |
| `verification_code` | Globally unique; `CHECK` holds the 27-character shape |
| `content` | jsonb, validated by `documentContentSchema` (`src/lib/document-content.ts`) |
| `issued_at`, `issued_by` | `issued_by` → `memberships (facility_id, id)`; null when the system issued it |
| `voided_at`, `void_reason` | Both or neither; the reason is never shown publicly |

- **Modules point at their document**, never the reverse: a receipt row will carry `document_id` with a composite foreign key to `documents (facility_id, id)`. So the document's number and code live on the document row, and no polymorphic reference is needed (rule 22). This replaces the `number` column the §7 sketches put on invoices and adjustments.
- **Frozen by a trigger** (`documents_frozen`, migration 0006) for every role, the owner included: a document is inserted standing, never already voided; the only change allowed is voiding once (setting `voided_at` and `void_reason`); a voided document never changes again; and no document is deleted. The runtime role holds `SELECT`, `INSERT` and `UPDATE (voided_at, void_reason)` only.
- **Voiding** (`voidDocument`) is done by the module whose correction made the document untrue, in the same transaction as that correction. The PDF then prints VOID across it.
- **Printing:** `GET /documents/{id}/pdf`. Who may open a document depends on its kind (`DOCUMENT_READERS`). Each opening writes `document.viewed` on the request transaction, so a failed render leaves no entry (rule 9).
- **Public verification:** `GET /verify/{code}`, with no session and no facility, rate limited per address. It answers only the kind, title, number, issue time, the issuer as printed, and whether the document still stands (`valid` or `withdrawn`): nothing about the patient, and not when or why it was voided. Each check writes `document.verified`, with no actor, to the issuing facility's audit log. The QR opens the staff app's page at `{APP_URL}/verify/{code}`, which calls this endpoint.

---

## 7. The money model

Money moves at four levels: **charge → invoice → claim → remittance**. Each level has its own job and its own invariant. Collapsing two of them is the most common way hospital billing systems end up with two answers to "what is owed".

| Level | Question it answers | Table |
|---|---|---|
| Charge | What did the hospital do for this patient, at what price? | `charges` |
| Invoice | Who is asked to pay which part of it? | `invoices`, `invoice_lines`, `charge_assignments` |
| Claim | What did we ask a payer for, and what did they approve? | `claims`, `claim_items` (§9) |
| Remittance / payment | What money arrived, and what did it settle? | `payments`, `allocations`, `remittances` (§9) |

### 7.1 Accounts: who owes

```ts
// A debtor. Every invoice, payment, allocation, adjustment and refund belongs to exactly one.
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  kind: text('kind').$type<'patient' | 'payer'>().notNull(),        // + oneOf CHECK
  patientId: uuid('patient_id'),
  payerId: uuid('payer_id'),
}, (t) => [
  // exactly one owner, and it matches the kind
  check('accounts_one_owner', sql`num_nonnulls(${t.patientId}, ${t.payerId}) = 1`),
  check('accounts_kind_matches', sql`(${t.kind} = 'patient') = (${t.patientId} IS NOT NULL)`),
  unique().on(t.facilityId, t.patientId),
  unique().on(t.facilityId, t.payerId),
]);
```

Rule 6 becomes the **debtor-account rule** (invariant M1). Invoices, payments, allocations, adjustments and refunds all carry `account_id`. Their references to each other are three columns wide, `(facility_id, id, account_id)`. This is the same pattern school-saas uses with `student_id` on allocations. A patient's deposit allocated to SHA's invoice cannot be stored at all, so no code has to remember to refuse it.

### 7.2 Charges: what was done

Captured at source by the module that did the work, never typed in at the cashier (rule 16). Manual posting exists for the gaps, needs a reason, and is audited.

| Column | Notes |
|---|---|
| `encounter_id` | Every charge belongs to an encounter (OPD visit or admission) |
| `billable_item_id` | The facility's catalogue item (consultation, test, drug, bed-day, procedure) |
| source: `order_item_id` \| `dispense_id` \| `bed_stay_id` + `charge_date` \| `procedure_performed_id` | Typed nullable FKs, `num_nonnulls(...) <= 1`; zero sources means a manual posting, which requires `manual_reason` |
| `quantity`, `unit_price_cents`, `amount_cents` | Snapshotted at capture (`SPEC.md` D3). The unit price may carry fractional shillings; the amount is rounded to whole shillings once, here (D2) |
| `price_list_item_id` | Which price was used, for audit and re-pricing |
| `service_date` | `date`, in Africa/Nairobi |
| `captured_by` | Membership |
| `cancelled_at`, `cancellation_reason` | A charge can be cancelled only while it is unassigned (M4) |

**Pricing basis.** One function prices every charge: `resolvePrice(item, scheme, serviceDate)` (rule 21). It looks in the scheme's price list, then the payer's default list, and otherwise answers **not covered**. It never falls back to the cash price on a payer's bill. The cash list applies only to the patient account. `price_list_items` cannot have overlapping effective ranges for one item (an `EXCLUDE` constraint).

- **Itemised schemes** (most private insurers) price each charge from their own list.
- **Package schemes** (SHA per-diem and surgical packages: verify the package structure) price charges at the facility's gross tariff. The money is recovered through package lines that absorb those charges (§7.3).
- Items not covered by the encounter's billing plan are priced from the cash list and land on the patient account.

Re-pricing an encounter (for example, coverage confirmed after the charges were captured) is an explicit, audited act. It applies only to unassigned charges.

**As built (P2, slice 3): the catalogue and prices.**

- `billable_items`: the facility's own `code` (uppercase, never changes, printed on bills), `name`, `category` (consultation \| bed_day \| lab \| imaging \| procedure \| drug \| consumable \| service \| other). Identity only.
- `price_lists`: one `cash` list per facility (created at onboarding, backfilled for existing facilities). Payers' lists join it in P7.
- `price_list_items`: one item's price on one list from `valid_from` until `valid_to` (exclusive, open when null). An exclusion constraint forbids two overlapping prices for one item on one list. A trigger lets `valid_to` only move earlier and never reopens it, and no other column changes.
- **Price changes need a second person (rule 24).** `price_changes` (pending \| approved \| rejected \| withdrawn) carry `price_change_lines`; a CHECK requires the approver or rejecter to differ from the requester, and only the requester may withdraw. A decided change is frozen by a trigger. One request may carry a whole tariff, so a facility's first prices are one approval.
- **Applying a change** from day E: the price running into E ends on E; a price already approved to start on or after E ends on its own start, so it never applies; the new price runs from E. E must be today or later at request and at approval. The approval's audit entry records each item's old and new price.
- **The price list** (`GET /billable-items`, anyone here) gives each item its cash price today and the next one approved from a later day, with that day (`nextCashPriceCents`, `nextCashPriceFrom`; gap 58, 2026-12-22), so the desk need not find it among the requests. Both come from one statement, so an approval committing meanwhile never pairs today's price with a later one it replaced. A price replaced before it took effect is not one.
- **`resolvePrice(item, list, serviceDate)`** (`src/lib/prices.ts`) is the only lookup, with `resolvePrices`, which it reads through, for several items in one query. In P2 the list is the cash list; P7 adds the scheme and payer lists in front of it, and keeps "not covered" as the answer when none has the item.
- The facility admin and the finance manager keep the catalogue and request and approve changes; every member reads prices.

**As built (P2, slice 3): charges and bed-days.**

- `charges`: `encounter_id`, `billable_item_id`, `quantity` (numeric, 3 decimals), `unit_price_cents` and `amount_cents` copied at capture, `price_list_item_id`, `service_date`, one typed source (`bed_stay_id` so far) or a `manual_reason`, `captured_by` (null for a system capture), and cancellation columns (all-or-none, with a reason). `amount_cents` is a whole number of shillings (CHECK), computed once by `chargeAmountCents` (`src/lib/money.ts`, exact, half up). A trigger lets a charge change only by being cancelled, once. An encounter with live charges cannot be cancelled. `GET /encounters/{id}/charges` names the live invoice each charge is on (`invoiceId`, and `invoiceNumber` once finalised; the newest should a charge be split across bills): one on a finalised bill is taken off by a credit note, one on a draft is cancelled once the draft is discarded, and one not yet billed is cancelled. It is read by the roles that read the bill, since a charge says what was done for the patient, and names each item as the bill does (decided 2026-12-30; every member before).
- **Manual postings** need a reason, are priced from the cash list for the service date (which must fall within the encounter, not in the future), and are audited. Billing clerks, finance managers and the facility admin post and cancel.
- **Bed-days, by the midnight rule (decided 2026-11-04):** one bed-day for each Nairobi midnight the patient is in a bed, at the rate of the bed-day item of the ward they are in at that midnight, with `service_date` the day the night began. A stay that ended before its first midnight is one day, dated the admission day. A unique index allows one bed-day per encounter per night, and inserts use `ON CONFLICT DO NOTHING`, so `accrueBedDays` is idempotent under repeats and concurrency. Discharge calls it, and so does the nightly run (`POST /internal/jobs/bed-days`, `src/jobs/bed-days.ts`).
- `wards.bed_day_item_id` names the bed-day item a night in the ward is charged as; its price comes from the price list on each night's date. The item is read when the night is charged, not kept per night, so changing a ward's item affects only nights not yet charged: normally the current night, since the run is nightly.
- A night with no item or no price is not charged: it is recorded once in **`job_failures`** (`job`, `subject_id`, `error`, unique while unresolved). The nightly run retries every encounter with an unresolved failure, discharged or not, and marks the failure resolved once nothing it named is missing.
- The nightly run charges each admission in its own transaction, as the visit close does (§8, slice 1b), so one admission that fails leaves the rest charged. Its failure names the admission and is resolved when the admission is next charged without one; a facility whose admissions cannot be listed becomes a failure with no subject, resolved by a later run for that facility with no failure, but not one an overlapping run recorded since (the run's start is read from the database clock, and a failure met again keeps the later `failed_at`).
- **Prices are never backdated**, so a night before its item's first price can never be charged, and its failure stays open for a person to see. Each ward's bed-day item and price are therefore set before the first admission (the P6 cutover, `ROADMAP.md`).

**Bed-days** are derived from `bed_stays` time ranges and turned into charges by one idempotent function. A partial unique index on `(encounter_id, charge_date)` for bed-day charges makes a second run a no-op. The nightly job, the running bill and discharge all call that function, so a missed night is caught up rather than lost.

### 7.3 Invoices: who is asked to pay

| Table | Key columns and rules |
|---|---|
| `invoices` | `account_id`, `encounter_id`, `kind` (interim \| final \| supplementary), `status` (draft \| finalised \| void, lifecycle only, rule 17), `number` (issued at finalisation, §6.1), `total_cents` (frozen from the lines at finalisation), `finalised_at`, `voided_at` + reason. **One live `final` invoice per (encounter, account)** via a partial unique index. |
| `invoice_lines` | `kind` (itemised \| package \| rebill), description and code snapshot, `quantity`, `unit_price_cents`, `amount_cents`. Package lines carry the SHA package/tariff reference. Rebill lines carry `source_adjustment_id` (§7.5). |
| `charge_assignments` | `charge_id`, `invoice_line_id`, `amount_cents`, `mode` (itemised \| absorbed). Splits a charge across accounts: an insurer's 80% and the patient's 20% co-pay are two assignments of one charge. |

- **The running bill** for a long admission is a derived, unnumbered view of charges and their likely split, plus deposit top-up requests. For an admission, numbered interim invoices exist only where a payer requires them (pilot question). An outpatient paying as they go is billed on an interim invoice at each point instead (P3, slice 1c, §8).
- **Package lines absorb charges.** A SHA package line (for example per-diem × days) is linked to the charges it covers through `absorbed` assignments. The contractual allowance (absorbed charges minus the package amount) is **derived, never stored**. Whether the remainder may be billed to a secondary payer or the patient depends on SHA's top-up rules (verify, `SPEC.md` §10).
- An encounter cannot be final-billed while any live charge is not fully assigned (M4).

**As built (P2, slice 4a): accounts and invoices.**

- `payers` is a thin P2 table (name, active), so a payer split can be stored and tested; the app role only reads it until P7 builds payers out. `accounts` is created on first billing (`ensureAccount`, `src/lib/billing.ts`).
- `invoices` carries no `number` column: the number lives on its printed document (`document_id`, §6.2), issued at finalisation from the `invoice` series (`INV-2026-000123`, yearly, six digits). `receipt` (`RCT-`) and `credit_note` (`CN-`) series are registered with it, at onboarding and by backfill.
- `invoice_lines` (`itemised` only in P2) and `charge_assignments` (`itemised` mode) are insert-only. An assignment is **live** while its invoice is not void.
- **Drafting** (`draftInvoice`) locks the encounter, then its standing charges by id, and puts on one draft every charge's unbilled remainder, or the given `portions` (charge id → whole shillings) for a split. A draft has no number. One live `final` per encounter and account; `interim` is refused once a final exists; `supplementary` needs a finalised final.
- **Finalising** (`finaliseInvoice`) freezes `total_cents` from the lines and issues the invoice document in the same transaction. A `final` invoice is refused while any standing charge of the encounter has an unbilled remainder. The printed invoice names who is billed, the patient and OP number, the visit or admission, and each line.
- **Voiding** releases the invoice's charges to be billed again. A draft is discarded by any biller; a finalised invoice is voided only by the finance manager or the facility admin, keeps its number, and voids its document. Slice 5 refuses it while money is allocated to it.
- **Who:** cashiers, billing clerks, the finance manager and the facility admin draft and finalise; those plus claims officers and auditors read. Opening an invoice writes `invoice.viewed`; listing an encounter's invoices writes `encounter.viewed`.
- **Triggers** (every role, the owner included): `invoices_lifecycle` allows draft → finalised, draft → void and finalised → void only, and freezes everything else; `invoice_lines_draft_only` adds lines to drafts only and never changes or removes one; `charge_assignments_within_charge` assigns on drafts only, never a cancelled charge, and never beyond the charge's amount (M4).
- A charge on a live invoice cannot be cancelled; void the invoice first.
- **Payer invoices are not offered over the API in P2.** The cash list prices every charge, and rule 21 forbids billing a payer at cash prices; P7 adds payers' lists. The split is proven by a library test (`src/lib/billing.test.ts`), the dummy-insurer check of `ROADMAP.md` P2.

### 7.4 Payments, allocations, deposits and refunds

| Table | Key columns and rules |
|---|---|
| `payments` | `account_id`, `method` (cash \| mpesa_c2b \| mpesa_stk \| card \| bank \| remittance), `amount_cents`, `reference`, `mpesa_transaction_id`, `cashier_shift_id` (required for counter methods), `encounter_id` (optional: tags a deposit to an admission), `receipt_number`, `received_at`, `reversed_at` + reason |
| `mpesa_transactions` | Raw and append-only, exactly as in school-saas: everything Daraja sends, never edited, guarded by a trigger |
| `allocations` | `payment_id`, `invoice_id`, `account_id`, `amount_cents`, `allocated_by`, `reversed_at` + reason. Ported from school-saas `src/lib/allocations.ts` with `account_id` in the role of `student_id` |
| `refunds` | `payment_id`, `account_id`, `amount_cents`, `method`, `reference`, `number`, `requested_by`, `approved_by` (rule 24), `paid_at`, `reversed_at` |
| `cashier_shifts` | Cashier membership, `opened_at`, `closed_at`, `opening_float_cents`, `declared_cash_cents`. Expected cash and the variance are derived. A counter payment needs an open shift |

- **Recording money and settling bills are two acts**, as in school-saas. A payment lands as credit on its account; allocations decide which invoices it settles, possibly several.
- **A deposit is simply a payment on the patient account** before there is anything to allocate it to. Unallocated credit summed by account is the patient-deposits liability, reported directly because there is no ledger in v1.
- **Refunds are in v1.** If SHA or an insurer covers more than expected, the deposit's unused credit must go back. A refund uses up the payment's unallocated capacity (M2).
- **An invoice's balance** is `total − Σ live allocations − Σ live adjustments`. It is never stored (rule 4), and "paid" is never a status (rule 17).

**As built (P2, slice 5a): shifts, payments, receipts, allocations and deposits.** Decided 2026-11-04: cash and card need an open shift; only finance reverses a payment, never whoever took it; a deposit settles its encounter's bill automatically.

- `cashier_shifts`: the cashier's membership, `opened_at`, `opening_float_cents`, and `closed_at` with `declared_cash_cents` and `closed_by` (all or none; `closed_by` from migration 0157, filled with the cashier for shifts closed before). One open shift per cashier (partial unique index). Cash and card taken, cash and card refunded, the expected cash (float plus cash taken, less cash refunded) and the variance are derived. A trigger closes a shift once and freezes the rest, and another refuses a payment or a refund payout through a closed shift, for every role, holding the shift's share lock so a close waits. Opened and closed by the app's clock.
- `payments`: `account_id`, `method` (cash \| card \| bank; slice 6 adds M-Pesa), `amount_cents` (whole shillings), `reference` (required for card and bank, none for cash), `cashier_shift_id` (required exactly for cash and card, by CHECK), `encounter_id` (what it was paid towards), `document_id` (the receipt, `RCT-`), `received_by`, and reversal columns. The shift foreign key is `(facility_id, cashier_shift_id, received_by)`, so a payment's shift is always its receiver's own. A CHECK forbids reversal by the receiver.
- **Taking a payment** issues its receipt in the same transaction. Taken against a bill, as much as the bill owes is allocated at once and the rest stays as credit; the receipt prints what was applied and what is still owed. Taken towards a visit or admission, it settles that encounter's bills already out that still owe, whatever their kind, oldest first, and the rest is a deposit (decided 2026-11-23, widening 2026-11-04's final bill alone, so a visit paid as it goes takes one payment for all it owes). A receipt on several bills names each, and lists each bill's lines beside its number.
  - **What else the receipt prints** (the staff walkthrough, 2026-11-20): a payment on a bill lists the bill's lines (item, quantity, amount), as the bill prints them, neutral names included (rule 27).
  - **"Received by"** names the member who took the payment, or says "M-Pesa, matched automatically" for one the system matched by itself.
- **Deposits:** finalising an invoice locks the standing payments tagged to its encounter on the same account (before the invoice, M8) and applies their credit, oldest first, up to the total. Untagged credit is applied on request (`POST /payments/{id}/allocations`, by default as much as both have left).
- `allocations`: `payment_id` and `invoice_id`, each in a three-column FK with `account_id` (M1), `amount_cents`, `allocated_by`, and reversal columns. The service locks the payment, then the invoice, and checks M2 and M3; the `allocations_within_limits` trigger re-checks both for every role, and the adjustment trigger now counts allocations too.
- **Reversing a payment** voids its receipt; its allocations stop being live, so the bills it settled owe again. Reversing an allocation returns its money to the payment's credit. Both are finance's. An invoice with live allocations cannot be voided. A payment with a live refund cannot be reversed (5b).
- **Who:** cashiers, the finance manager and the facility admin take money; billers apply credit; those who read receipts read payments and accounts. `GET /patients/{id}/account` (credit and what each bill owes) writes `account.viewed`.
- A CHECK passes when it evaluates to NULL, so every branch of a CHECK says IS NULL or IS NOT NULL outright: `length(btrim(reference)) > 0` and `decided_by = requested_by` are both NULL on a NULL column. Fixed in 5b for `payments_reference`, and in review for the withdrawn branch of the price-change, adjustment and refund decision checks, a payout's method, and a closed shift's declared cash.

**As built (P2, slice 5b): refunds.** Decided 2026-11-06: billers ask, the finance manager or the facility admin approves, never the asker; payout by cash, card, bank, or M-Pesa sent by hand with its transaction code (no B2C in v1); each refund returns credit from one payment.

- `refunds`: `payment_id` and `account_id` (three-column FK to the payment, M1), `amount_cents` (whole shillings), a one-line `reason`, `status` (pending \| approved \| rejected \| withdrawn), `requested_by`/`requested_at`, `decided_by`/`decided_at` (CHECK: the decider is not the requester, rule 24; only the requester withdraws). Payout columns, all or none and only once approved: `paid_at`, `paid_by`, `method` (cash \| card \| bank \| mpesa), `reference` (none for cash, required otherwise), `cashier_shift_id` (exactly for cash and card; FK `(facility_id, cashier_shift_id, paid_by)`, so it is the payer's own shift), `document_id`. A payout started: `payout_started_by`/`payout_started_at`, both or neither, only once approved; whoever pays it out is its starter (CHECK), and it is not reversed while held (released first); cleared on release, kept once paid out. Reversal columns, all or none, only once approved, never by whoever paid it out. "Paid out" is `paid_at`, not a status (rule 17).
- **Asking** names a payment; the amount defaults to all it has left. A request holds nothing.
- **Approving** locks the payment, then the refund (M8), and checks that live allocations and live refunds stay within the payment (M2). From approval until it is reversed, the refund holds its share: credit it holds is not applied to bills, and the payment cannot be reversed.
- **Paying out** is a cashier's (cashier, finance manager, facility admin): cash and card need the payer's open shift, held with a share lock. The refund takes its number then (`RFD-`, yearly, six digits, a fiscal document) and prints who was paid, the receipt it returns, the reason, the method and the amount. Cash paid out lowers the shift's expected cash.
- **Starting a payout** (decided 2026-12-20 for M-Pesa and bank, whose money moves outside the app; for every method 2026-12-24, so a refund being paid is shown to everyone as such, whatever the method): a cashier starts the payout first (`POST /refunds/{id}/start-payout`, `refund.payout_started`), and pays it out only once started by them (`start_first`). From then nobody else starts or pays it out (`payout_held`), finance does not reverse it (`release_first`), and the starter's shift does not close (`payout_held` on closing; starting share-locks their open shift, as paying out does, so a close running at once sees it or finishes first). The starter may pay it by another method than they meant. It is released (`POST /refunds/{id}/release-payout`, `refund.payout_released`) by its starter, or by finance or the in-charge (facility admin, or whoever stands in for either) with a reason. `GET /refunds` names who started it and since when.
- **Reversing** is finance's: it cancels an approval not yet paid out, or corrects a payout recorded in error (voiding its document, and its cash returns to the shift's expected cash). Either way the amount returns to the payment's credit.
- **Trigger** `refunds_lifecycle` (every role, the owner included): written pending; what was asked never changes; decided once; approval locks the payment and checks M2; paid out once, with who started it (migration 0156); reversed once; a rejected, withdrawn or reversed refund never changes. `allocations_within_limits` now counts live refunds in M2, and `payments_reverse_only` refuses to reverse a payment with a live refund.
- `GET /refunds?status=` (at most 100, newest first) writes `refund.listed`; `?toPay=true` is the cashier's queue (approved, not paid out, not reversed). A refund, like a credit note, returns its `documentId` for printing. A payment's detail lists its refunds.

**As built (after the second staff walkthrough, 2026-12-08): finding a payment, the refund slip, and names on the lists.** Gaps 35, 49 and 32 in brixa-web's `docs/outpatient-journey.md`:

- **Finding a payment** (`GET /payments?q=&on=`, gap 35), by those who read receipts: the receipt's number, the payment's reference (an M-Pesa code, a card slip's or bank transfer's) or the patient's number, each whole and in any case; or the patient's names, each word the start of one, only with the Kenyan day it was paid (`on`), since a name alone finds too many. `on` narrows any search to that day. At most 20, newest first, reversed ones too.
  - Audited as `payment.searched` with the query, as a patient search is, and counted in the patient search's rate limit.
  - Each result, and every payment answer, names the patient (with their OP number) and who took it (`receivedByName`).
- **The refund slip** (gap 49) prints who approved the refund and who paid it out, and a line for the patient's signature. Its method is labelled "Method", since "Paid by" would read as the person. Slips already printed stay as they were.
- **Names on the lists** (gap 32): each refund names its patient and who asked, decided and paid it out; each price change and stock adjustment who asked and who decided, with their memberships; each cashier shift its cashier (`cashierName`).

**As built (after the second staff walkthrough, 2026-12-08): asking for a payment to be reversed, and why a request was rejected.** Gaps 54 and 32:

- **Asking to reverse a payment** (`POST /payments/{id}/reversals`, gap 54), by anyone who handles bills, whoever took it too: one press of why (`wrong_patient`, `wrong_amount`, `recorded_twice`, or `other` with a note; a note is allowed with any). One request waits on a payment at a time (`payment_reversals_one_pending`), none on a reversed payment, and none while a refund out of it stands (`has_refunds`). Audited as `payment.reversal_requested`.
  - `payment_reversals`: `payment_id` (FK with the facility), `reason`, `note`, `status` (pending \| approved \| rejected \| withdrawn), `requested_by`/`requested_at`, `decided_by`/`decided_at` (CHECK: approved or rejected by someone other than the asker, withdrawn only by the asker), and the rejection's reason. The trigger `payment_reversals_lifecycle` (every role) writes it pending, decides it once, changes nothing else, and never deletes it.
  - **Deciding** (`/payment-reversals/{id}/approve|reject`, finance or the facility admin): never the asker (`own_request`) nor whoever took the payment (`took_it`). Approving reverses the payment at once, as `POST /payments/{id}/reverse` does, with the request's why as its reason ("Wrong amount: Was KES 580"); a refund standing on it still refuses it. Each act locks the payment, then the request (M8). Only the asker withdraws.
  - **Finance reversing a payment directly** decides the request waiting on it: approved, or withdrawn when the one reversing it asked, as nobody approves their own. `payment.reversed` names the request.
  - Every payment answer, and each search result, carries `reversalRequestId`: the request waiting on it, if any. `GET /payment-reversals?status=` (100 a page, `?offset=`) is the approver's queue, for those who read receipts, naming the payment, its patient, who took it, and who asked and decided; audited as `payment.reversals_listed`.
- **Why a request was rejected** (gap 32): rejecting a waiver, credit note or write-off, an adjustment's or a payment's reversal, a refund, a price change or a stock adjustment now takes a body, `{ reason, note? }`: `not_justified`, `wrong_amount_or_item`, `talk_first`, or `other` with a note, one line. Each table keeps it in `rejection_reason` and `rejection_note`, which its list returns to the asker, and its audit entry says it. CHECK `<table>_rejection`: set exactly when rejected, a note never blank, `other` always with one. Added NOT VALID (migration 0138): a request rejected before reasons were kept has none.

**As built (2026-12-29): bank transfers.** A bank transfer, or M-Pesa paid to a bank's own paybill, reaches the bank and not Brixa, so its receipt rests on the code the cashier typed. At every hospital, whichever paybill it has:

- **A code pays once.** `POST /payments` by bank is refused (`reference_used`, naming the receipt, its amount and its day) while a standing payment has the same code, in any case and with or without spaces, by bank or M-Pesa. A card slip's number may come round again, and is not compared. Bank transfers with one code are taken one at a time (an advisory lock on the facility and the code, taken before any row's), with `payments_reference_index` to find it.
- **Allowed once more** (`POST /payments/{id}/code-allowances`, finance or the facility admin, with why), for one transfer that paid for two patients: one more payment, on that Kenyan day, by anyone but whoever allowed it (`own_allowance`). One waits on a code at a time (`already_allowed`); one left on a payment since reversed does not count. Audited as `payment.reference_allowed`.
  - `payment_reference_allowances`: `payment_id` (the payment that has the code), `reason`, `allowed_by`/`allowed_at`, and `used_by_payment_id`, once used. The trigger `payment_reference_allowances_lifecycle` (every role) has it used once, never by a payment its allower received, and never edited or deleted.
- **Looked for on the bank's statement** (`POST /payments/{id}/bank-checks`, finance or the facility admin): `found` or `not_found`, never by whoever took it (`took_it`). No money changes; one not found is reversed as any other payment is. Audited as `payment.bank_checked`.
  - `bank_payment_checks`: `payment_id`, `outcome`, `checked_by`/`checked_at`. Append-only for every role; the latest stands, so one marked in error is marked again.
- `GET /bank-payments?show=waiting|not_found|found`, for finance and the facility admin: standing bank transfers, at most 100, with the patient, who took each and the other receipts with the same code, and how many wait and were not found in all, read in one snapshot as a report is. Audited as `payment.bank_payments_listed`. A payment's own answer carries `codeAllowed` and `bankCheck`.

**As built (after the second staff walkthrough, 2026-12-08): stand-ins, and one Approvals list.** Gaps 47 and 32:

- **A stand-in** (gap 47): the facility admin names someone to decide, from one Kenyan day to another, everything a finance manager or the in-charge (the facility admin) decides in Approvals, and nothing else of theirs (`POST /stand-ins`, `GET /stand-ins`, `POST /stand-ins/{id}/end`, the facility admin only; audited `stand_in.named` and `stand_in.ended`). At most 31 days, the last included, starting today or later; never oneself (`own_stand_in`), nor someone who holds the role already (`holds_role`). It is current from its first day through its last, and ends by itself after it, or earlier when ended (`already_ended` once it has). A member whose access ended and who was invited back stands in only if named again after their return, as a break-glass made before it counts no more; the list shows one named before as `ended`.
  - `stand_ins`: `membership_id`, `for_role` (finance_manager \| facility_admin), `starts_on`, `ends_on` (CHECK: at most 30 days apart), `named_by` (CHECK: not the stand-in), `named_at`, `ended_at`/`ended_by` (both or neither). The trigger `stand_ins_lifecycle` (every role) writes it not ended, ends it once, changes nothing else, and never deletes it. The app role may update only the two `ended_` columns.
  - **Deciding as a stand-in:** approving or rejecting a waiver, credit note or write-off, an adjustment's or a payment's reversal, a refund, a price change or a stock adjustment, and reviewing a break-glass, take the roles they took before or a current stand-in for one of them (`requireApprover`). Paying a refund out, reversing a payment or a refund directly, and everything else of the role are not part of it. The rules of each decision hold as before: never one's own request, never a payment one took. The price change and stock adjustment lists, which hold their lines, are read by a stand-in too.
  - `stand_in_acts`: a decision a stand-in made that stood, with the stand-in it was made under, written with the decision and append-only. The request is one of seven typed references (`invoice_adjustment_id`, `adjustment_reversal_id`, `refund_id`, `payment_reversal_id`, `price_change_id`, `stock_adjustment_id`, `break_glass_grant_id`), each a foreign key on the facility and unique, exactly one set (CHECK `stand_in_acts_one_request`, rule 22). `adjustment_reversals`, `refunds` and `payment_reversals` gain the facility-and-id keys those foreign keys need.
  - `GET /me/facilities` and `GET /facility` carry `standingIn`: whose role the person holds today as a stand-in, and until when, so the staff app shows them Approvals.
- **Reviewing a break-glass** is never of one's own (`own_grant`), as nothing in Approvals is.
- **One Approvals list** (`GET /approvals`, gap 32): every request of the types the caller decides, by role or as a stand-in, in one shape: its type (waiver, credit_note, write_off, adjustment_reversal, refund, payment_reversal, price_change, stock_adjustment, break_glass), who asked, the patient where there is one, the amount, what it is on (the bill's, credit note's or receipt's number, the price list or the store), why, and who decided, when, whether standing in, and why a rejection. `waiting` leaves out the caller's own requests, payments they took and their own break-glass, newest first, 200 at a time (`offset` for the next page); `decided` is every decision since `?decidedSince=` (a Kenyan day, a week back by default, at most 31 days), by anyone, 200 at most, so the in-charge looks back over the days away. `types` lists the types the caller decides with how many wait in all, whatever the page; the lists and counts are read in one statement, so they agree. 403 for someone who decides none. Audited as `approval.listed`. Stock adjustments are decided by the in-charge and finance (board 14); their reason is their kind in words, then the asker's own words when given (`Damaged`, `Other: Sent back by the ward`).

**As built (P2, slice 6): M-Pesa paybill (C2B) and STK push.** Decided 2026-11-06: the facility admin sets up the paybill; what a payer types as the account number means an invoice number (settles that bill), an admission number (a deposit for that stay) or a patient's OP or IP number (credit on their account). Decided 2026-11-24, in three cases. A visit's prompt shows the patient's number, and its paybill confirmation can come before the prompt's own answer, so prompts still open to the patient towards an outpatient visit or emergency attendance, for this amount, are looked at first. If exactly one fits, the payment goes towards that prompt's visit. If more than one fits, it stays credit on the account, which either prompt accepts. If none fits, it goes towards their open outpatient visit or emergency attendance when exactly one has money due, as the cashier's list counts it. It settles that visit's bills oldest first, and the rest is a deposit on the visit. With none owing, or more than one, it stays credit on the account, for a person to place.

- `mpesa_settings` (one row per facility): `shortcode`, `credentials` (consumer key, secret and STK passkey as one value encrypted with AES-256-GCM under `CREDENTIALS_ENCRYPTION_KEY`, never returned), `callback_token` (256 random bits), `urls_registered_at`. Saving queues `mpesa.register_urls` on the outbox (rule 18); the job marks the URLs registered only if the settings are still the ones it sent, and asks again if they changed while it ran, so the last registration to land is the current one. Registrations of one paybill run one at a time, whichever facility they are for (an advisory lock on the paybill, from reading the settings to Safaricom's answer; one that finds it held is retried), so a paybill's later holder's registration lands after an earlier holder's. A paybill belongs to one facility (`mpesa_settings_shortcode_key`, decided 2026-11-20; a second facility gets `paybill_taken`). Migration 0116 stops, naming them, if two facilities hold one already: which keeps it is a person's decision.
- **Replacing the callback token** (`POST /mpesa/settings/callback-token`, the facility admin, audited `mpesa.callback_token_rotated`): the new token goes in, the old one into `previous_callback_token` with `callback_token_rotated_at`, and the URLs are registered again. `previous_token_until` stays null until they are, then is set an hour on. While the old token works it takes only what cannot harm on its own: the outcome of a prompt whose send was recorded before the replacement (any other prompt callback on it gets 404, and is kept in `gateway_exchanges` as "Came to the replaced callback address, for no prompt sent before the replacement", never applied to a prompt nor replayed), and paybill confirmations, kept but never matched by themselves ("Came to the replaced M-Pesa callback address; check it against the M-Pesa statement before placing it"). Such a confirmation is marked `came_on_replaced_token` (migration 0118), whatever paybill it names, and no path places it by itself: not matching, and not a prompt's result, early or naming its receipt. If the same receipt then comes to the current token, it is kept in `gateway_exchanges` rather than dropped as a repeat, and the one in the queue is flagged to check both against the statement. Replacements run one at a time (the row is locked), so a second meanwhile ends the oldest at once. `POST /mpesa/settings/registration` asks Safaricom again, for a registration it refused: in production a paybill's URLs are taken once, so the old registration is deleted on the Daraja portal first.
- **Callbacks** (`/webhooks/mpesa/{token}/…`) carry no session: the token is the whole look-up, on the owner connection (`lib/mpesa-callbacks.ts`, allowlisted), and everything after runs as that facility. The shortcode in a payload decides nothing; money for another paybill (the old one while a change settles) is never matched by itself but waits in the queue for a person. Validation always accepts, needs no body, so our outage never fails a payment at the till. A callback we cannot read is kept in `gateway_exchanges` (`c2b_confirmation` or `stk_callback`) and acknowledged.
- `mpesa_transactions`: what Safaricom said, exactly (`source` c2b \| stk, receipt number unique per facility, reference, phone as E.164 when sent whole, payer name, amount, time, raw payload). A trigger freezes everything but `status` (unmatched \| allocated \| rejected, with a reason) and refuses deletion. A confirmation is stored in one transaction and matched in another, so a failure to match never loses the record; a repeat finds the receipt number on file and is acknowledged.
- **Matching** normalises both sides (case, spaces and separators) and applies only an unambiguous match against a patient's bill, an admission, or an OP or IP number. All three are looked up, so a number that names records in two of them (a bill number that is also someone's patient number, once normalised) waits for a person. A payer's bill is never matched. A target that can no longer take the money (a bill voided since) leaves it as credit on the patient's account. Anything else waits in `GET /mpesa/transactions?status=unmatched` (audited `mpesa.listed`: it shows payers' names and phones), where a biller places it (`assign`) or finance sets it aside (`reject`).
- **Payments** gain `mpesa_c2b` and `mpesa_stk`, with `mpesa_transaction_id` (required exactly for those, by CHECK; one live payment per transaction, by partial unique index), the receipt number as `reference`, and no shift. `received_by` (and an allocation's `allocated_by`) is null only for M-Pesa the system matched by itself. Reversing an M-Pesa payment returns its transaction to the queue.
- `mpesa_stk_requests`: a cashier prompts a phone (E.164, Kenyan mobile) for an amount towards a bill, a visit or neither; `queued`, then `sending` (committed before Safaricom is called), then `sent` with Safaricom's checkout id (required: a response without one fails the prompt), then `completed` (naming the transaction) or `failed`. The outbox sends it **once**: Daraja has no idempotency key, so a job that finds a prompt `sending` (a worker died mid-call) closes it instead of prompting again. A paid callback records the payment, received by the cashier who asked; one paid in a different amount, or for a prompt not on record, lands in the queue for a person. A callback that arrives before the checkout id is recorded is applied to its prompt once it is. If the paybill confirmation of the same payment arrives first, the callback recognises its receipt number: still unplaced, it is placed against the prompt; already placed by its reference (an admission or patient number), the prompt is completed with that one payment, which for an outpatient visit's prompt is towards that visit (or patient credit, when two open prompts fit the payment), and has no cashier as receiver. Polling shows whether the payment was later reversed. The account reference shown on the phone is the bill, admission or patient number with separators dropped, its last 12 characters (Daraja's limit). A trigger freezes what was asked and a completed prompt.
- `gateway_exchanges`: every Daraja call and STK callback, request (without secrets or the STK password) and response, append-only (rule 18). An `stk_*` exchange names its prompt by foreign key, not a polymorphic id (rule 22).
- `mpesa_callback_replays`: a prompt's callback kept as "Could not be recorded" (its own transaction failed, and Safaricom does not call back again), replayed by finance (`GET /mpesa/unrecorded-callbacks`, `POST /mpesa/unrecorded-callbacks/{id}/replay`, audited `mpesa.callback_replayed`) through the same steps as when it came, the payment under the paybill its prompt was sent to (from the send's recorded request, as for a callback that just came): once each (the exchange is the key), with who replayed it and the outcome (`paid`, `queued`, `failed`, `unusable`). The app role holds `SELECT` and `INSERT`. A callback that could not be read is not replayable and stays for a person to read.
- **Not yet:** asking Safaricom about a prompt that never called back (it stays `sent`; the money, if taken, still arrives); B2C refunds (refunds are paid out by hand, 5b); a prompt whose send was with Safaricom as the callback token was replaced: its send is recorded after the replacement, so its outcome on the old token is kept for a person rather than applied (the prompt stays `sent`; its money still arrives as a paybill confirmation).

### 7.5 Adjustments: credit notes, waivers, write-offs, disallowances

`invoice_adjustments`: `invoice_id`, `account_id`, `kind` (credit_note \| waiver \| write_off \| payer_disallowance), `amount_cents`, `number` (credit notes are fiscal documents), `reason_code`, `disposition` (rebill \| absorb; set on payer disallowances only, `CHECK ((kind = 'payer_disallowance') = (disposition IS NOT NULL))`), `requested_by`, `approved_by` with `CHECK (approved_by <> requested_by)` (rule 24), `reversed_at` + reason.

Adjustments **share an invoice's capacity with allocations** (M3). An invoice cannot be both paid in full and credited.

**A rejected or reduced claim moves money by document, never by re-opening charges:**

1. Adjudication records `approved_cents` on the claim (§9).
2. A `payer_disallowance` adjustment for the difference is raised on the payer's invoice.
3. The facility's policy for that reason code (`SPEC.md` D4) sets the disallowance's **disposition** when it is raised, and a second person approves it. By default, facility-caused reasons are absorbed (what D4 calls a write-off) and patient-caused reasons are rebilled.
   - **`rebill`:** a **supplementary invoice** to the patient (or a secondary payer), whose `rebill` lines point at the disallowance. Σ rebilled ≤ the disallowance (M5).
   - **`absorb`:** nothing further is billed, and no rebill line may point at it. The disallowance itself is the facility's loss.

**One deduction per amount.** The disallowance already removed the amount from the payer's invoice. Absorbing it raises **no** second adjustment there: a `write_off` on the same invoice would deduct the amount twice, and M3 refuses it, because allocations plus the disallowance already equal the total. The `write_off` kind is for a different case: a patient-account invoice (including a supplementary one) that the facility stops pursuing, i.e. bad debt. Each amount is therefore deducted once, on exactly one invoice.

**Reversing an adjustment** changes only its reversal columns, needs a second person's approval like the original, and returns the amount to the invoice's balance. A disallowance cannot be reversed while a live rebill line points at it; credit the supplementary invoice first.

**As built (P2, slice 4b): credit notes, waivers and write-offs.**

- `invoice_adjustments`: `invoice_id` and `account_id` (three-column FK to the invoice, M1), `kind` (credit_note \| waiver \| write_off; P7 adds `payer_disallowance` and `disposition`), `amount_cents` (whole shillings), a one-line `reason`, `status` (pending \| approved \| rejected \| withdrawn), `requested_by`/`requested_at`, `decided_by`/`decided_at`, and `document_id` for an approved credit note. P2 has no reason codes; a code list waits for the pilot's answer on waivers (`SPEC.md` §9, question 8) and P7's disallowance policy (D4).
- **Who (decided 2026-11-04):** billers (cashier, billing clerk, finance manager, facility admin) ask; the finance manager or the facility admin approves or rejects; only the requester withdraws. A CHECK requires the decider to differ from the requester (rule 24).
- **Only against a finalised invoice, and within what is left (M3).** Approving locks the invoice, then the adjustment, and re-checks that approved adjustments stay within the total. The invoice's balance is its total less approved adjustments (slice 5 subtracts allocations).
- **A credit note takes its number when approved** (`CN-2026-000001`), and its printed document names the invoice it credits, the reason and the amount. Waivers and write-offs are not printed.
- **A credit note on a paid bill** (decided 2026-12-14, for the web's board 13): a credit note may credit what was paid, up to the bill's total less approved adjustments; a waiver or write-off still comes off only what is owed. Approving it locks the standing payments with live allocations to the bill, oldest first, then by id, as finalising locks a visit's (so the two never wait on each other), before the bill (M8), and takes the paid part back from them, newest allocation first (deposits applied together when the bill was finalised share a time: the newest payment's first): each is reversed (`Credit note: <reason>`, audited `allocation.reversed`), and what it keeps is allocated again, at the time it was first allocated, so it keeps its place in that order. The money returns to its payment's credit, to be refunded (§7.4) or used. Reversing an allocation by hand takes the same locks in the same order, so the two wait for each other and the take-back reads the bill as it stands. A payment applied to the bill after approval locked its payments, and before it locked the bill, is not among those locked, so the paid part could come off the wrong payment or come up short: the approval keeps nothing and is answered 503 `try_again`, to be sent again. A payment reversed earlier pays nothing (its allocations are left as they were) and counts as neither. Reversing such a credit note makes the bill owe again; the credit stays on the payment until it is used or refunded.
- An invoice with an approved adjustment cannot be voided.
- **Listing** (`GET /adjustments`, audited `adjustment.listed`): `?status=pending` is the approver's queue, and `?encounterId=` one visit's, for the cashier. Since 2026-11-24 each row names the patient billed (name and OP number; none on a payer's bill), the visit, the bill's total, and who asked and decided, because the in-charge chooses a waiver by who it is for.
- **Trigger** `invoice_adjustments_lifecycle` (every role, the owner included): written pending; decided once; what it asks for never changes; never removed; approval locks the invoice and refuses one that is not finalised or that would take off more than the total.
- **Reversing an approved adjustment** (P2, slice 7a; included in P2 by decision 2026-11-06): a biller asks (`POST /adjustments/{id}/reversals`, with a reason), and the finance manager or the facility admin approves or rejects, never the asker; only the asker withdraws. `adjustment_reversals` holds each request (pending \| approved \| rejected \| withdrawn, CHECK on the decider, at most one open per adjustment by partial unique index). Approving locks the adjustment, then the request, and sets the adjustment's `reversed_at`, `reversed_by` and `reversal_reason`, once (CHECK: only on an approved adjustment, all or none; the trigger requires an approved request decided by the same person, and voids a credit note's document if the writer did not). The adjustment then counts for nothing: its amount owes again, M3 in both triggers and the service skips it, and the invoice may be voided if nothing else stands on it. A credit note's document is voided and keeps its number. `GET /adjustment-reversals?status=pending` is the approver's queue, audited.

Resubmitting a claim does **not** raise a credit note. It creates a new claim version (§9), and money moves only at final adjudication.

### 7.6 Invariants

The cross-row invariants live in `lib/billing.ts` and `lib/allocations.ts`, the only writers of their tables. They run inside the caller's transaction under row locks and are tested under races, in the style of school-saas's `allocations.test.ts`.

| | Invariant | Enforced by |
|---|---|---|
| **M1** | Every money row belongs to one account, and rows that reference each other share it | Three-column composite FKs |
| **M2** | Σ live allocations + Σ live refunds ≤ the payment's amount | Service, payment locked; triggers on allocations and refunds re-check it |
| **M3** | Σ live allocations + Σ live adjustments ≤ the invoice's total | Service, invoices locked |
| **M4** | Σ live assignments ≤ the charge's amount; no final bill while a live charge is not fully assigned | Service, charges locked; a trigger re-checks the first half on every assignment |
| **M5** | Σ rebilled from a disallowance ≤ the disallowance, and zero if its disposition is `absorb`; a disallowance with live rebill lines cannot be reversed | Service |
| **M6** | A remittance is one payment on the payer's account; its lines become allocations plus disallowance adjustments in one transaction; an unexplained shortfall stays open | Service, one transaction |
| **M7** | Σ charges = Σ invoiced + derived allowances + waivers; Σ payments = Σ allocations + Σ refunds + unallocated credit | Reconciliation tests and a daily check |
| **M8** | Lock order: encounter → charges (by id) → payment → invoices (by id); a payment's refund after the payment | Documented once, followed everywhere (rule 23) |

**As built (P2, slice 7b): the reconciliation check.** `reconcile()` (`src/lib/reconciliation.ts`) runs inside one facility's tenant transaction and returns its totals (charged, invoiced, adjusted, received, allocated, refunded, credit, owed) and every drift: M2 (a payment over-applied), M3 (an invoice over-settled), M4 (a charge over-assigned), the second half of M4 (a live charge not fully billed once its encounter's final bill is out) and M-Pesa (a placed transaction without exactly one live payment of its amount, or one not placed with a payment). With no drift, M7 holds by construction: received = allocated + refunded + credit, and invoiced = allocated + adjusted + owed. The daily job (`POST /internal/jobs/reconciliation`, Cloud Scheduler) runs it for every facility; each finding is a `job_failures` row (`job = 'reconciliation'`, ids and amounts only) until a later run no longer finds it, and is logged as `money identities drifted` for alerting. The P2 exit's six-day admission (`src/lib/reconciliation.test.ts`) ends with no drift and these identities checked against the account view.

"Live" means the row is not reversed **and** neither is the payment behind it. That is derived from the `reversed_at` columns, never copied, exactly as in school-saas.

### 7.7 The takings (as built, PR 4, gap 34)

The day-one report of the second staff walkthrough (board 23, decided with the owner 2026-12-09): the cashier's takings for a day, by way of paying, with refunds and waivers, and each shift's cash expected against its cash counted. `GET /reports/takings?from=&to=` (`src/lib/takings.ts`) works it out when read, from what each desk recorded; nothing is stored (rule 4), and it is not a numbered document, since it is worked out again at each read. The screen prints it.

- **Days:** Kenyan days, midnight to midnight (rule 26), from 1900 to 2999. `from` is today when left out, `to` is `from`; at most 31 days. Each record counts on one day: a payment the day it was received (an M-Pesa payment carries Safaricom's time for the transaction, whenever it was placed; an M-Pesa prompt's callback that carries no usable time is dated when it was processed, which can be a later day), a refund the day it was paid out, an adjustment the day it was approved.
- **By way of paying:** the payments received in the range and standing, every method listed (M-Pesa paybill, M-Pesa prompt, cash, card, bank), with their count and amount, and all of them. **Given back** is the refunds paid out in the range and standing, in all and by how they were paid out. **Net** is taken less given back.
- **By service:** what the same payments paid for, by billable category (consultation, lab, imaging, procedure, drug, consumable, service, bed day, other), in that order and only those with money in them. A payment is applied to bills, not to lines (§7.4), so each standing allocation of a standing payment is split over what its bill charges for each category, in proportion, in whole shillings, the shillings left over going to the largest remainders (`splitInProportion`). Each category's share is rounded, not each line's, so it stays within a shilling of its exact share: rounded line by line, a service on several lines could lose a shilling on each. It counts on the payment's day, wherever and whenever it was applied. What a payment has on no bill (credit, a deposit, an allocation reversed) is **not on a bill**, so by service and not on a bill come to all taken, exactly.
- **The M-Pesa paybill:** the paybill's own transactions in the range, by Safaricom's time: received, then placed on a patient (and so a payment above), waiting to be placed, waiting to be checked first, and set aside. Received is the four together, to tick against Safaricom's statement. **To check** is waiting money that statement may not show: it came to a replaced callback address (`came_on_replaced_token`), which anyone holding it could have sent, or it names another paybill than the facility's today (the old one, while a change settles). Worked out when read, so a transaction still waiting from an old paybill counts as to check once the paybill has changed. Checked and placed, or set aside, it counts as such. A payment reversed as recorded in error puts its transaction back to waiting: it leaves the payment figures and is counted under reversed, but its money is still real, so the paybill's count keeps it, as waiting.
- **The live view:** a payment reversed as recorded in error is not money taken, whenever it was reversed, as a shift's expected cash already treats it; so is a refund payout reversed. A past day's figures therefore change when one of its payments is reversed later, and **reversed** says how many and how much: the payments received in the range and reversed since, in none of the other figures.
- **Let go:** waivers, credit notes and write-offs approved in the range and standing, each with its count and amount. They are not money taken, so no other figure counts them.
- **Shifts:** every shift closed in the range, in the order closed, each with its whole figures (`shiftSummary`): its drawer is counted once, at its close, so a shift is never split by day, and is listed on the day it was closed and counted (decided with the owner 2026-12-24; it was every day it was open). One that runs past midnight shows on the day it ended, and its cash then differs from that day's cash row. A shift still open is listed after them, oldest first, only when the range has today in it: on a past day it is not yet counted.
- **Read in one snapshot:** `withFacility` opens every `GET /reports/…` under REPEATABLE READ, chosen as the request's transaction begins, so every statement sees the database as it stood at the first. An M-Pesa transaction placed, or a payment reversed, while the report is read counts in every figure it belongs to, or in none. Its one write, the audit entry, is an insert, which cannot meet a serialization failure.
- **Who:** the finance manager, the facility admin and the auditor, who review shifts. Each read writes `report.takings_viewed` with the range. It names no patient.
- **Indexes** (migrations 0151 and 0152): payments by facility and time received, refunds paid out by time paid, adjustments approved by time decided, shifts by time opened, the paybill's transactions by Safaricom's time.

---

## 8. Clinical, inpatient, lab and stores

Designed to the level of key rules. Detailed sketches come with their phase (`ROADMAP.md`).

**Encounters.** `encounters` has `kind` (opd \| ipd \| emergency), a lifecycle status, `started_at` / `ended_at`, the department, and the attending membership. `parent_encounter_id` links a casualty encounter to the admission it led to; whether casualty charges roll into the inpatient bill is a pilot question. `queue_entries` tracks a patient through service points (triage → consultation → lab → pharmacy → cashier). `appointments` drive reminders (`CLAUDE.md` §7).

**As built (P2, slice 2).** A thin version of the above, enough to bill:

- `encounters`: `kind` (opd \| emergency \| ipd), `status` (open \| closed \| cancelled, lifecycle only), `started_at`, `ended_at`, `opened_by` and `closed_by` (memberships), `cancel_reason`, `parent_encounter_id`. A CHECK ties the columns to the status. A partial unique index allows **one open encounter of each kind per patient**. Departments and the attending clinician arrive with P3's queues.
- `admissions`: 1:1 with an ipd encounter; `admission_number` from a new yearly series `admission` (`ADM-2026-0001`, registered at onboarding and backfilled for existing facilities); `discharge_disposition` (home \| referred \| died \| absconded \| against_advice) for MOH 717. The **IP number** is issued at the patient's first admission and reused for every later one.
- `wards`, `beds`: created by the facility admin, renamed or retired, never removed. Occupancy is derived from open stays.
- `bed_stays`: `started_at`, `ended_at`, and a generated `during` tstzrange carrying the two exclusion constraints (no bed holds two patients at once; no admission is in two beds at once), with `btree_gist`. A transfer ends one stay and starts the next at the same instant; discharge or cancellation ends the last. A trigger refuses any change to a stay that has ended.
- Reading an encounter, or a patient's list of encounters, is audited as `encounter.viewed`.
- Roles: visits are opened and closed by records clerks, nurses, doctors, clinical officers and the facility admin; ward nurses can also admit, transfer and discharge. Every member may read.

**As built (P3, slice 1a): practitioners.** Rule 25, decided 2026-11-10 (`ROADMAP.md` P3):

- `memberships` and `invitations` gain `licence_profession`, `licence_number` (stored uppercase, without spaces or dots) and `licence_expires_on` (the last Kenyan day it is valid). This replaces the "cadre, licence body" columns sketched in §3.
- **One licence per member, in their own profession; their roles may span professions.** A nurse who also dispenses at night holds `nurse` and `pharm_tech` under her nursing licence. The council follows from the profession (`src/lib/professions.ts`):

  | Profession | Its roles | Council |
  |---|---|---|
  | `medical_practitioner` | `doctor` | KMPDC |
  | `clinical_officer` | `clinical_officer` | COC |
  | `nurse` | `nurse`, `ward_nurse` | NCK |
  | `laboratory` | `lab_tech`, `lab_supervisor` | KMLTTB |
  | `pharmacy` | `pharmacist`, `pharm_tech` | PPB |

- **The profession is derived when it can be:** a request may leave it out when the clinical roles belong to one profession, and must give it when they span several.
- **The licence must be in the profession of a role held** (`*_licence_fits_roles`, and the service). A licence covers another profession's roles only alongside one of its own, never instead of it: a nurse made a doctor needs a doctor's licence, and a changed set of roles keeps the licence on record only while it still fits.
- **CHECKs on both tables:**
  - a licence is present exactly when a clinical role is held, with its profession, number and expiry always together (`*_licence_iff_clinical`);
  - the profession is a known one (`*_licence_profession_known`);
  - the number has the normalised shape (`*_licence_number_shape`).
- **Inviting:**
  - a clinical role needs the licence, and any other role refuses one;
  - a licence already lapsed is refused;
  - the membership takes the licence on acceptance;
  - an active membership keeps its licence unless the invitation brings one, and a former member comes back with exactly what the invitation offers.
- `GET /staff/members` (facility admin) lists active members, each with their licence, its council and a derived state: `valid`, `expiring` within 30 days, or `expired`.
- `GET /staff/names` (any member) lists every active member's membership id and name, by name, to choose who checked a delivery or witnessed a controlled drug (gap 46). Names only, so not audited.
- `PUT /staff/members/{id}/licence` records a renewal (the profession is kept unless given), audited as `membership.licence_changed` with the old and new values.
- **`PUT /staff/members/{id}/roles`** (facility admin) replaces a member's roles, audited as `membership.roles_changed` with the old and new roles and licence:
  - gaining a clinical role needs a licence unless one is on record, and losing every clinical role clears it;
  - the facility's last admin cannot lose the admin role. Every active admin membership is locked, by id, before the count, so two admins demoting each other at once queue and the second is refused (tested). Ids are compared as the rows have them: one written in capitals used to slip past the count (fixed 2026-12-01).
- **`POST /staff/members/{id}/end-access`** (facility admin; decided 2026-12-01) ends a member's access when they leave, audited as `membership.ended` with the roles and the private-record access they had:
  - it clears `is_active` and `sensitive_categories`. Every tenant request reads the membership (`withFacility`), so the next one is answered as a stranger's is, whatever sign-in it carries. No session is ended, as the person may work at another facility; a request already past that read runs to its end;
  - the membership stays, for what it recorded to name. Invited again, they come back with exactly what the invitation offers, and no private records: `returned_at` (migration 0130) is when, and a break-glass grant from before it counts no more (`standingGrant`), one made by a request under way as access ended included. Grants are not changed;
  - nobody ends their own (`your_own_access`), and the admin must still be one once the lock is held, so of two ending each other's the second is refused and the facility keeps an admin (tested);
  - a cashier's open shift stays open, and the answer says so (`openShift`). Finance or the facility admin counts that drawer and closes it (below).
- **A shift left open by a cashier who has left** (gap 56, decided 2026-12-22): `GET /cashier-shifts?leftOpen=true` lists every shift still open whose cashier's access has ended, or who no longer holds a role that takes money (cashier, finance manager, facility admin), oldest first, to those who review shifts. `POST /cashier-shifts/{id}/close` then takes the count from the finance manager or the facility admin, who is recorded in `closed_by` (`closedBy`, `closedByName`), and audited as `shift.closed`, naming the cashier. While the cashier still takes money here the shift is theirs alone (`cashier_still_here`; another cashier is told `not_your_shift`). The cashier's membership is share-locked first, so one invited back at that moment finds the shift closed, or theirs to close. A refund payout the cashier started is released first (`cashier_payout_held`), which finance may do with a reason. Stand-ins are not part of it: counting a drawer is a cashier's act, not a decision.
- **`requireClinicalRole(...)`** guards clinical routes from slice 2 on: one of the named clinical roles, and a licence valid on today's Kenyan date (valid through its last day). Otherwise it answers 403, code `licence_expired`, saying when the licence lapsed and that the facility admin can record the current one.
- **Rows from before licences:** migration 0040 adds the two `*_licence_iff_clinical` CHECKs `NOT VALID`.
  - They hold for every row written or changed from then on, and an older clinical membership stays as it was.
  - That member cannot act clinically until the admin records a licence, which makes the row valid.
  - A pending clinical invitation without a licence is revoked by the migration, with an audit entry, to be sent again with it.
  - Once no such row is left, `VALIDATE CONSTRAINT` makes both CHECKs whole.
  - This was checked against a database migrated from 0039 with such rows.
- **Not yet:**
  - ending a membership;
  - a check against the health worker registry (AfyaConnect);
  - ~~whether a nurse's pharmacy role may also dispense controlled drugs~~: no. P4 decided (2026-11-15, `ROADMAP.md` P4, question 4) that a controlled drug needs the pharmacist role and a pharmacy licence.

**As built (P3, slice 1b): service points and queues.** Decided 2026-11-10 (`ROADMAP.md` P3):

- `service_points`: a facility's triage desks and clinics. `kind` is `triage` or `consultation`; the name is unique per facility. Set up by the facility admin, renamed or retired, never removed. One with patients still in its queue cannot be retired.
- **Only triage and consultation have queues.** The lab, pharmacy and cashier lists will be derived from the work waiting for them (orders not done, charges not paid), so no queue rows are kept for them.
- `queue_entries`: one patient's turn at one point during a visit.
  - Lifecycle: `waiting` → `serving` → `done`, or `waiting` → `left` (went unseen) or `cancelled` (sent in error). Since gap 44, `serving` → `left` too: called in and found gone (§5.3).
  - Columns: `joined_at`/`joined_by`; `serving_at`/`served_by` (who called the patient in); `ended_at`/`ended_by` (null when the visit closing by itself ended it). A CHECK ties them to the status.
  - **One queue at a time:** a partial unique index allows one live (`waiting` or `serving`) entry per encounter. Moving on is finishing here and joining the next, in one step.
- **The trigger `queue_entries_lifecycle`** holds the lifecycle for every role, the owner included:
  - an entry is inserted `waiting`, into an open `opd` or `emergency` encounter, at a service point in use;
  - it moves only along the lifecycle above;
  - its visit, point and joining never change, nor does who served the patient;
  - an ended entry never changes, and no entry is deleted.
- **Opening a visit joins a queue in the same step:**
  - `queueAt` names the point, and `null` joins none (a walk-in for the lab);
  - left out, the patient joins the facility's triage point when it has exactly one;
  - **an emergency attendance** left out joins the emergency area instead, while one is marked and in use, so the front desk's Emergency button skips triage (the staff walkthrough, 2026-11-20). Without one, it joins triage as before.
- **The emergency area** (`service_points.is_emergency_area`, added 2026-11-21): a clinic, and at most one a facility (a partial unique index, and a CHECK against triage). The facility admin marks it with `PATCH /service-points/{id}` (`emergencyArea`), audited with the point's other changes; marking a second is refused (`emergency_area_taken`) until the first is unmarked. `GET /service-points` shows it.
- **Who:**
  - the queue staff (records clerks, nurses, ward nurses, doctors, clinical officers, the facility admin) view queues, send patients to one, and take a waiting patient out;
  - calling a patient in and finishing with them is a clinical act: a doctor, clinical officer, nurse or ward nurse with a current licence (`requireClinicalRole`).
- **Locks:** every change locks the encounter first, then the entry (M8), so two clinicians calling the same patient queue and the second is refused (tested), and a visit cannot close while its patient is being queued.
- **Ending a visit:**
  - closing a visit is refused while its patient is in a queue (`still_queued`), so nobody waits for a call that cannot come;
  - cancelling a visit opened in error cancels its waiting entry, and is refused while a clinician is seeing the patient (`being_seen`): they finish with the patient first.
- **The attending clinician is derived, not stored:** whoever most recently called the patient in at a consultation point. The encounter's detail shows it, with the queue the patient is in now.
- **Reading a queue** (`GET /service-points/{id}/queue`) lists those being seen, then those waiting by arrival, each with name, OP number, sex and age. It is audited as `queue.viewed`, since it names patients and where they are.
- **The nightly close** (`POST /internal/jobs/close-visits`, `src/jobs/visits.ts`). Since gap 44 it closes only visits 24 hours old with nothing left to do, as the 15-minute run does too (§5.3):
  - such a visit closes with `closed_by` null (the `encounters_lifecycle` CHECK now allows that for a closed visit) and an audit entry with no actor;
  - a waiting patient's entry becomes `left`;
  - emergency attendances and admissions are left alone, since they may run overnight;
  - each visit is closed at the time the run locks it, not when the run began, and re-checked then, so a patient called in meanwhile is never ended before being seen;
  - each visit is closed in its own transaction, so one that cannot be closed leaves the rest closed. It becomes a `job_failures` row (`visit_close`) naming the visit; a facility whose visits cannot even be listed becomes one with no subject. A later run for that facility with no failure resolves the failures recorded before it began, but not one an overlapping run recorded since.
- **Not yet:**
  - a visit closing itself once nothing is pending, which needs lab orders that can finish (5b);
  - a triage priority ordering the consultation queue (slice 2).

**As built (P3, slice 1c): consultation fees and paying.** Decided 2026-11-10 (`ROADMAP.md` P3, `SPEC.md` §2):

- **A clinic's fee:** `service_points.consultation_item_id` names the billable item that a consultation at that clinic is charged as.
  - The facility admin sets it, to an active `consultation` item. A CHECK keeps it off triage points.
  - Its price comes from the cash list on the day, as a ward's bed-day does. A change applies to patients who join from then on.
- **Charged as the patient joins the clinic's queue**, so a patient paying as they go can pay before they are seen (rule 16: the clinic's work raises it). The charge's source is its queue entry: `charges.queue_entry_id`, a typed source alongside `bed_stay_id`.
  - **Once per visit per clinic:** a patient sent back with results is not charged again unless the earlier fee was cancelled, and a referral to another clinic with a fee is charged there. The service checks this under the encounter's lock; `charges_one_per_queue_entry` allows one fee per turn.
  - **A fee with no price refuses the join** (`fee_unpriced`), and the request writes nothing, so the setup is fixed rather than the fee lost (rule 21).
- **Leaving unseen cancels the fee while it is unbilled.** That covers taken out of the queue as left or sent in error, the visit cancelled as opened in error, or the visit closing by itself with the patient still waiting (§5.3). A fee already billed stands, and is credited or refunded like any billed charge.
  - Closing by itself cancels with `cancelled_by` null. The `charges_cancellation_complete` CHECK now allows that only for a fee, a charge with a queue entry.
  - `charges_cancel_only` freezes `queue_entry_id` with the other columns.
- **Paying, both ways and with no setting:**
  - `POST /encounters/{id}/bill-now` bills every charge not yet billed, drafted and finalised in one step. It is an interim invoice before the final one, and a supplementary one after it.
  - A patient billed at the end gets the final invoice as in P2.
  - Credit paid towards the visit is applied as the invoice is finalised, as in P2.
- **The cashier's list** (`GET /cashier/due`, billers) shows every open outpatient visit or emergency attendance with money due, oldest first, 200 at a time (`offset` for the next page).
  - What is due is the charges no live invoice asks for, what its patient bills still in draft ask for (`draftedCents`: a draft left unfinalised keeps the visit listed), and what its finalised patient bills still owe.
  - It is derived (rule 4) and audited as `billing.due_listed`.
  - Admissions keep their own running bill and are not listed.
- **Not yet:** the lab's warning on a test not yet paid for (5a).

**As built (P3, slice 2): triage, vital signs and allergies.** Decided 2026-11-10 (`ROADMAP.md` P3):

- **Vital signs** (`observations`): temperature, pulse, respiratory rate, systolic and diastolic blood pressure, SpO2, weight, height, MUAC, blood glucose and pain score.
  - Each sign has one unit, from `src/lib/vital-signs.ts`.
  - A set taken together shares its `observed_at`, which falls within the encounter and never in the future.
  - Blood pressure needs both readings.
- **Ranges catch typing slips, not illness.** A value outside what a real reading can be is refused by the route and by the `observations_value_plausible` CHECK, which is built from the same list. A value inside it is stored however abnormal.
  - Normal-range flags are not built: they depend on age and are still to confirm. NEWS2 belongs to the ward observation charts (P5, decided 2026-11-10).
  - Codes are this system's own. Mapping to LOINC waits for DHA's vital-sign profiles.
- **A wrong reading is marked entered in error**, with a reason, and stays on the record. The trigger `observations_error_only` refuses any other change, and any deletion, for every role.
- **A visit with readings still standing cannot be cancelled** as opened in error (`has_clinical_records`), whether or not its queue entry is finished. Once every reading is marked entered in error (the wrong patient's record), it can be.
- **Allergies** (`patient_allergies`, per patient rather than per visit): `category` (drug, food, environment, other), `allergen` as told, optional `reaction` and `severity`.
  - **"No known allergies"** is its own row (`none_known`), at most one standing per patient (partial unique index), since "asked, and none" differs from "never asked". An empty list means nobody has asked.
  - Recording an allergy ends a standing "no known allergies"; "no known allergies" is refused while an allergy stands.
  - An allergy is ended as entered in error or no longer applying, never edited or deleted (trigger `patient_allergies_end_only`).
  - Changes for one patient lock the patient's row.
  - Drug allergies are free text; slice 4b lets one name a catalogue drug, for prescribing checks.
- **The triage priority** (`queue_entries.priority`: emergency, urgent, routine) is set as triage finishes with the patient.
  - The CHECK `queue_entries_priority_when_done` holds it to a finished entry, and the queue trigger to a triage point.
  - **Clinic queues order by it:** emergency, urgent, then routine or untriaged, each by arrival.
  - The priority is the visit's latest triage entry's, derived per row and not copied, so a patient sent back to a clinic keeps it.
- **Triage in one step** (`POST /queue-entries/{id}/triage`, after the design review of 2026-11-21): today's complaint, the vital signs, the allergies asked about (or none known), how soon, and the next clinic, as the nurse presses one button.
  - Each part goes through its own route's code and refuses as it does. All of it is in the request's one transaction, which rolls back on any refusal, so either all is recorded or none is.
  - For licensed nurses, doctors and clinical officers. A visit no longer open refuses first, with the closed-visit sentence.
  - With an Idempotency-Key, a press sent again after a dropped connection records it once.
- **Who:**
  - recording vital signs is a clinical act for doctors, clinical officers, nurses and ward nurses, under a current licence;
  - pharmacists and pharmacy technicians may also record and remove allergies;
  - only clinical roles read either, as decided (2026-11-10). Each read is audited, as `encounter.viewed` and `patient.viewed`.

**As built (P3, slice 3a): diagnoses in ICD-11.** Decided 2026-11-10 (`SPEC.md` §4, question 8):

- **`icd_codes`**, the first shared reference table (CLAUDE.md rule 1): no `facility_id`, no row-level security, and `SELECT` only for the app role.
  - It holds the categories of ICD-11 MMS chapters 01–25: `code`, `title`, `uri` (the linearization URI, which residual codes have even without a foundation URI), `chapter`, `is_leaf`, `is_residual`, `release`, `retired_at`.
  - Extension codes (chapter X) qualify other codes and are never a diagnosis alone. The supplementary chapters (V, 26) are not loaded either.
  - The 2026-01 release gives 17,255 codes, 14,793 of them leaves.
- **Loaded per environment by `pnpm icd11:load <file>`** (`src/lib/icd11-load.ts`, on the owner connection), from the `.txt` in WHO's release zip, unmodified.
  - The release is read from the file's `Version:` column, and a release older than one already loaded is refused.
  - A file cut short is refused: WHO prints chapter X last, so a file that never reaches it lost its end, and loading it would retire every code it lost. So is a leaf or residual flag other than `True` or `False`.
  - So is a release that would retire more than 5% of the codes in use (at least 100 may always go). WHO's releases retire a few dozen: 2026-01 retired 22 of 2025-01's 17,231 codes. More means codes are missing from the file.
  - The release image has no `tsx`, so there it runs as `node ./dist/src/cli/load-icd11.js` (`docs/deployment.md` §3).
  - One transaction; a code a newer release no longer has is marked retired, never deleted.
- **WHO's licence** (CC BY-ND 3.0 IGO, icd.who.int) allows storing the classification in software provided each code keeps its title and URI, and the classification is not altered. So:
  - titles are kept as WHO wrote them (only the file's "- " depth markers are dropped);
  - `is_residual` and `retired_at` are this system's own fields;
  - a diagnosis copies all three of code, title and URI.
  - Mapping ICD-11 to another classification needs WHO's written agreement, which matters for the MOH 705 report in P6 (`ROADMAP.md` P3, still open).
- **Search** (`GET /icd-codes?q=`, clinical roles, not audited since it involves no patient data):
  - each word typed matches the start of a word in the title, or the text matches the start of a code (exact code first);
  - only leaves still in the current release, at most 20;
  - a GIN index on `to_tsvector('simple', title)`, the very expression the query uses.
  - WHO's synonym index is in its online API only, so titles are what is searched for now.
- **`diagnoses`**, on an encounter:
  - the code (foreign key to `icd_codes`) with its title, URI and release copied as diagnosed (rule 7), so a later release never changes the record;
  - `certainty` (provisional or confirmed) and `rank` (principal or secondary), with at most one standing principal per encounter (partial unique index). The first diagnosis is the principal; a later one is secondary unless made principal, which demotes the other.
  - Recorded only on an open encounter, and only under a leaf code still in the current release; the same code twice is refused.
  - **Confirmed once**, also after the visit has closed (a result arrives the next day), recording when and by whom. **Ended once**, as ruled out or entered in error; an ended diagnosis stays on the record and never changes.
  - Every change locks the encounter first (M8).
  - The trigger `diagnoses_lifecycle` holds the lifecycle for every role: written standing, what was diagnosed never changing, confirmed once with when and by whom, ranked only while standing, ended once, never deleted.
  - Which encounter and code a diagnosis may be recorded on (an open visit, a current leaf, not twice) is the service's check, under the encounter's lock, not the trigger's. A hand-run import of a hospital's past records must be able to bring in closed visits and codes since retired.
- **Who:**
  - doctors, clinical officers and nurses (in nurse-led clinics) diagnose, under a current licence;
  - clinical roles read diagnoses, audited as `encounter.viewed`.
- **Cancelling a visit** is refused while a diagnosis stands (`has_clinical_records`), as for vital signs.
- **Not yet:** postcoordinated (cluster) codes. Sensitive codes and break-glass came with slice 7, below.

**As built (P3, slice 3b): clinical notes.** Decided 2026-11-10 (`ROADMAP.md` P3):

- **`clinical_notes`, three kinds:**
  - a **consultation** note, in the sections of an outpatient card: presenting complaint, history, examination, plan (at least one);
  - a **nursing** note: text;
  - an **addendum** to a signed note: text, with `addendum_of`.
  - `clinical_notes_shape` holds each kind to its content.
- **Draft, then signed** (`status`: draft, signed, discarded, lifecycle only):
  - the author drafts and saves (each save replaces the draft's content), then signs, which freezes the note (rule 19);
  - a draft is the author's alone: anyone else is answered as if it did not exist, and it is not listed for them;
  - a draft may be discarded, which keeps it on the record, unshown, and never deletes it;
  - a draft is started only on an open encounter, and may be signed after the visit closes, for notes finished the next morning.
- **Corrections are addenda**, written signed by any note-writing clinician and shown under the note. An addendum is never added to another addendum.
- **The author saves and signs a draft only while still holding a role that writes its kind** (a nurse moved to the wards no longer signs a consultation note). Discarding needs neither a clinical role nor a current licence, since it is not a clinical act: an author whose licence lapsed, or whose roles changed, can still clear a draft that would keep a visit from being cancelled. Any note that is not the actor's own is answered as not found; their own signed or discarded note is refused as not a draft (`409 not_a_draft`), since the note is theirs to know about. A facility admin discarding someone else's draft waits for memberships that can end.
- **A signed note written on the wrong patient's record is marked entered in error**, with a reason, and stays on the record; it then takes no addendum. An addendum may be marked too (one added to the wrong patient's note), and is shown marked under its note.
- **The trigger `clinical_notes_lifecycle`** holds all of this for every role:
  - drafts are written as drafts, and addenda signed, to a signed note on the same encounter that is neither an addendum nor marked entered in error (locked while checked);
  - whose note it is, its kind and its encounter never change;
  - a signed note changes only by being marked entered in error, once;
  - a discarded draft never changes, and nothing is deleted.
- **Who:**
  - consultation notes: doctors, clinical officers and nurses (nurse-led clinics);
  - nursing notes: nurses and ward nurses;
  - all under a current licence (`requireClinicalRole`, then `NOTE_WRITERS` per kind).
  - Clinical roles read signed notes, audited as `encounter.viewed`. Each write is audited without the note's text, which stays in this table only (rule 10).
- **Cancelling a visit** is refused while a draft, or a signed note or addendum not marked entered in error, stands (`has_clinical_records`), as for vital signs and diagnoses. An addendum counts even under a marked note: once the visit is cancelled it could no longer be marked.
- **Not yet:** note templates by clinic, which the frontend can offer over these sections. Sensitive notes and break-glass came with slice 7, below.

**As built (after the staff walkthrough, 2026-11-20): today's complaint and the consultation read.**

- **Today's complaint:** `encounters.complaint`, with who recorded it and when (all three or none, by CHECK).
  - Doctors look first at "the complaint and vitals from triage", so the triage nurse records it in a few words (at most 200 characters, one line).
  - `PUT /encounters/{id}/complaint` records it, by nurses, doctors and clinical officers under a current licence, while the visit is open (`not_open`). Sending it again corrects it.
  - Each change is audited as `encounter.complaint_recorded`, with the old and new text. The same text sent again is no change.
  - It is clinical content: hidden with the rest of a sensitive clinic's visit (rule 27), seen by whoever recorded it and the staff assigned the category. Only someone who may see it changes it. Breaking the glass on the patient alerts whoever recorded it, as it alerts the recorders of other restricted records.
  - It is one line: no control character and no line or paragraph separator (`ONE_LINE`, `src/lib/validation.ts`), the check every one-line field uses since 2026-11-21.
- **`GET /encounters/{id}/consultation`** (clinical roles), audited once as `encounter.viewed` ("Viewed the consultation"). It answers SPEC §7.9's one or two calls for a screen, where the doctor's screen needed seven reads. It returns:
  - the patient (names, OP number, sex, age);
  - this visit's vital signs, the standing allergies and today's complaint;
  - this visit's notes (signed ones, and the reader's own drafts), diagnoses, orders, results and lab reports;
  - **the last visit:** the patient's most recent earlier outpatient visit or emergency attendance, with its date, its clinic, its standing diagnoses by name and the medicines prescribed.
- **Withheld as in the separate reads.** Each part goes through the same filter as its own read (`notesSeen`, `diagnosesSeen`, `ordersSeen`, `resultsSeen`, extracted from them).
  - Everything withheld is listed together under `restricted`, by date only.
  - A last visit to a sensitive clinic the reader may not see shows its date alone, since a clinic's name discloses. Only staff assigned its category, or a break-glass grant, see more. A locked patient's last visit shows its date and clinic to every clinician, since the lock restricts clinical records and not where the patient queued; its diagnoses and medicines show only to whoever recorded them, or through a grant.
  - Records seen through a grant alert their recorders, once.
  - **The reader's own grant** (`breakGlass`, decided 2026-12-13 for brixa-web #31): their break-glass on the patient while it stands, the last to end, with its `expiresAt` and the visit it ends with (`encounterId`), else null. A screen that kept what a grant opened learns from any read when to stop showing it, a reload included: the web keeps nothing of a grant outside memory. Nobody else's grant is shown.

**As built (P3, slice 4a): orders and the lab catalogue.** Decided 2026-11-10 and 2026-11-11 (`ROADMAP.md` P3):

- **The lab catalogue**, kept by the facility admin and the lab supervisor, read by every member (it holds no patient data):
  - `lab_tests`: a `lab` billable item with lab details. The test goes by the item's code and name and is charged at its price, so the bill and the lab never disagree; one test per item. `specimen_type` (blood, urine, stool, sputum, swab, csf, body fluid, other). Retired (`is_active`) while, say, reagents are out, never removed.
  - `lab_analytes`, in report order: `numeric` (a unit, critical low and high), `choice` (its answers, and those flagged abnormal) or `text`. `lab_analytes_shape` holds each type to its fields; the route refuses a field that does not fit rather than dropping it. The wording, unit, answers and critical limits change; the result type never does.
  - `lab_reference_ranges`, for numeric analytes: a sex (`any`, male, female) and an age band in days, from (inclusive) and to (exclusive, none for every age after), so a newborn's range can differ from an infant's; a low, a high or both. Set as a whole list: the current ones are retired and the new ones written, never edited, so a result can keep the range it was judged by (5b). `lab_reference_ranges_no_overlap` (an exclusion constraint) lets no two current ranges cover the same patient, `any` overlapping both sexes. A trigger lets a range only be retired, once.
  - Nothing is shipped: no test menu and no range is made up for a facility (decided 2026-11-11).
- **`orders`** and **`order_items`**:
  - An order is written once (trigger `orders_written_once`): its encounter, `urgency` (routine, urgent), an optional `indication`, who asked and who entered it. Its items carry the lifecycle.
  - **Who asked, exactly one** (`orders_one_requester`): the clinician who ordered it (`ordered_by`, who also entered it); a walk-in's outside requester (name and facility, the licence number if given); or the client themselves (`self_requested`).
  - An item is a lab test or a service's billable item (procedure, imaging or service; consumables wait for P4), by typed foreign key (rule 22), once per order.
  - **`position`** (migration 0131, 2026-12-06, brixa-web's gap 38): its place on its order, from 0, as asked for (`order_items_order_position_key`). An order's items are read in this order, so a prescription's medicines are listed as its paper prints them; before, they came by code or by random id. The lab's own lists keep their order, by specimen and by code, as its slip prints them. Items written before 0131 were numbered by id. Frozen with the rest of the item.
  - `status`: `ordered`, then `done` (`done_at`/`done_by`) or `cancelled` (with who and why). A lab test is done once its specimen is collected (5a); a service once a clinician marks it performed. The trigger `order_items_lifecycle` writes items ordered, never changes what they ask for, and freezes a done or cancelled item; nothing is deleted.
- **Charged as ordered** (rule 16; lab at order, decided 2026-11-10): each item raises a charge from the cash list on the day, with the item as its source (`charges.order_item_id`, one per item, `charges_one_per_order_item`), captured by whoever entered the order. An item with no price refuses the whole order, and nothing of it is kept (rule 21).
- **Cancelling an item** not yet done cancels its charge while no live invoice asks for it; one already billed stands, to be credited or refunded. Cancelled by whoever could have placed the order (the ordering roles for a clinician's order, records clerks and the lab for a walk-in's), or by the lab for a lab test. It is not a clinical act, so it needs no current licence.
- **Walk-in lab clients** are registered as ordinary patients, on an outpatient visit that joins no queue. `POST /encounters/{id}/walk-in-orders` (records clerks and lab members) enters their lab tests, from an outside requester's form or self-requested.
- **Who:**
  - doctors, clinical officers and nurses order (`POST /encounters/{id}/orders`), under a current licence;
  - doctors, clinical officers, nurses and ward nurses mark a service performed, under a current licence;
  - clinical roles read orders, audited as `encounter.viewed`. An order's audit entry names its items and urgency, not its indication (rule 10).
- **Cancelling a visit** is refused while an order item stands (`has_clinical_records`), checked before its charges, since cancelling the item cancels the charge it raised.
- **Not yet:** the lab worklist, collection and the unpaid-test warning (5a); results and the visit closing itself once nothing is pending (5b); medicines (4b, below).

**As built (P3, slice 4b): prescriptions.** Decided 2026-11-11 (`ROADMAP.md` P3):

- **`drug_catalogue`**, the second shared reference table (CLAUDE.md rule 1): no `facility_id`, no row-level security, `SELECT` only for the app role.
  - At generic level: `code`, `generic_name` (combinations joined with `/`), `strength` and `form` as printed, `dose_unit` (what a dose is counted in), the usual `route`, and `controlled_schedule` (I to IV, rule 12; null if not controlled). A code a later load lacks is retired (`retired_at`), never deleted.
  - **Loaded per environment by `pnpm drugs:load <file>`** (`src/lib/drug-catalogue-load.ts`, on the owner connection; `docs/deployment.md` §3), from a CSV in this system's own format, until PPB's Generic Products list (decided 2026-11-12, `SPEC.md` §2) can be converted into it. One transaction; a bad row refuses the file, and so does one that would retire more than a tenth of the drugs in use (at least 20 may always go). `src/test/fixtures/drug-catalogue-sample.csv` holds ten drugs for development and tests.
  - **PPB's Generic Products list** (decided 2026-11-12) converts into this file with `pnpm drugs:convert` (`src/lib/ppb-generics.ts`), which reads each product's name into generic name, strength, route and form, takes the dose unit from the form, and writes a review list of what it left out or cannot vouch for. It sets no controlled schedules: PPB's list has none.
  - `GET /drugs?q=` (clinical roles, not audited): each word typed matches the start of a word in the generic name, strength or form, or the text the start of a code; current drugs only, at most 20, a code typed in full first. A word is a run of letters or of digits, so "500mg" and "500 mg" find each other, as typed and as the catalogue writes them ("per 5ml"). The strength and form since 2026-12-06 (brixa-web's gap 22): "paracetamol 500" found nothing, and "paracetamol" gave 20 of the catalogue's 98, leaving the rest out of reach.
- **A prescription is an order of medicines** (`order_items.drug_code`, the third typed source, `order_items_one_kind`), written by `POST /encounters/{id}/prescriptions`, with its printed document issued in the same transaction (`orders.document_id`, kind `prescription`, from the yearly `RX-` series registered at onboarding and backfilled by migration 0055).
  - Each medicine copies the drug as prescribed (`drug_description`) and its `dose_unit` from the catalogue (rule 7), with `dose_amount`, `route` (the drug's own unless given), `frequency` (od, bd, tds, qid, nocte, prn, stat), `duration_days` (required at a regular frequency, none for stat, optional for prn), `quantity` in dose units (dose × doses a day × days, or the dose for stat, unless given; required for prn) and `instructions`. `order_items_medication_shape` holds the shape.
  - **Not charged when prescribed**: the charge comes with dispensing (P4), which is when the units-of-sale question (`SPEC.md` §4, question 2) is answered.
  - **What it prints:** the patient, their number, sex and age, a child's weight that day, the standing allergies (or "No known allergies", or "Not recorded"; a list longer than its 500-character field prints those that fit and says how many more to check on the patient's record), what it is for if given, the prescriber with their council and licence number (rule 25), the date, and each medicine (a controlled one marked with its schedule). A note names each drug prescribed despite an allergy, with the reason. Opened by prescribers, nurses and the pharmacy (`DOCUMENT_READERS`), audited.
- **Refused, writing nothing:**
  - a drug the patient is recorded as allergic to, unless `allergyOverride` gives a reason (`drug_allergy`, listing the allergies matched). The match is by generic name, any ingredient of a combination included, against the catalogue drug an allergy names or, for one recorded as text alone, its text. The reason is kept on the medicine and audited as `prescription.allergy_overridden`. Drug classes wait for a catalogue source that carries them;
  - for a child under 12 (`CHILD_UNDER_YEARS`, to be confirmed by a clinician), any prescription without a weight taken that Kenyan day on any of their encounters (`weight_needed`);
  - a controlled drug from anyone but a doctor or a clinical officer (`controlled_prescriber`, 403).
  - The patient's row is share-locked while allergies are checked, so an allergy recorded at the same moment waits for the prescription.
- **Changed by cancelling it** (`POST /prescriptions/{id}/cancel`, with a reason): what is left of it is cancelled and its document voided, keeping its number, so its verification code shows it withdrawn. A medicine is never cancelled on its own (`cancel_the_prescription`), since the paper would no longer say what stands; the prescriber writes a new one. `order_items_lifecycle` now compares every column but the lifecycle ones, so a medicine is frozen as prescribed.
- **Drug allergies** may name the catalogue drug (`patient_allergies.drug_code`, a drug allergy only), still described as told.
- **Who:** doctors, clinical officers and nurses prescribe, under a current licence (`requireClinicalRole`), and cancel; clinical roles read prescriptions with the encounter's orders (`GET /encounters/{id}/orders`).
- **Not yet:** dispensing, stock and the charge (P4); the controlled-drug register (P4, rule 12); drug classes and interactions (no licensed source in v1).

**As built (P3, slice 5a): specimens and the lab worklist.** Decided 2026-11-11 (`ROADMAP.md` P3):

- **`specimens`:** one per sample taken, for lab tests on one order, of one `specimen_type`.
  - Its `accession_number` comes from the facility's daily `lab_accession` series (`L-20261111-017`), registered at onboarding and backfilled by migration 0057. It is unique per facility, and a rejected specimen keeps its number.
  - `status` is `collected`, `received` or `rejected`, with who and when for each (`specimens_lifecycle`). A rejection carries a reason from a fixed list, with a note for `other`. `recollection_of` names the rejected specimen it was taken again for, at most once.
  - The trigger `specimens_lifecycle` writes a specimen collected (or received), moves it only forward, receives it once, freezes a rejected one, and never changes what it is, whose or when it was taken; nothing is deleted.
- **`specimen_tests`** names the order items a specimen is for, written with it and never changed. A trigger keeps them lab tests on the specimen's own order.
- **Taking a specimen** (`POST /orders/{id}/specimens`, lab members, nurses and ward nurses, under a current licence) covers the order's waiting tests of that type, or the ones named. It locks the encounter, then the items (M8), and marks them `done`: no longer cancellable, their charges standing. It share-locks the tests' analytes as it reads their panels, so an answer being removed settles first, and a removal after it sees the specimen waiting (`answer_in_use`). Taken by a lab member, the specimen is received at once; taken by a nurse, the lab receives it (`/specimens/{id}/receive`).
- **Rejecting** (`/specimens/{id}/reject`, lab members) and **recollecting** (`/specimens/{id}/recollect`, collectors): a new specimen, with a new number, for the same tests.
- **The worklist** (`GET /lab/worklist`, lab members, audited as `lab.worklist_viewed`) lists tests waiting to be collected, grouped by order and specimen type, then rejected specimens not yet taken again (`toRecollect`, with the rejection reason), then specimens to receive, then specimens in the lab, then results to verify. Each list is urgent first, then oldest, and names the patient with their number, sex and age. A test not collected by the time its visit ends stays listed for 7 days after it, after the open visits' tests and marked with `visitEndedAt`, since the patient may come back for the sample (decided 2026-11-12). A rejected specimen is listed to take again within the same window. Its charge stands, and it is collected from its order on the closed encounter, within the week or after it.
- **Finding a specimen** (`GET /lab/specimens?q=`, lab members, audited as `lab.specimens_searched` with the query) finds one from any day, so a result can be corrected once the worklist no longer shows it (gap 30, decided in the second staff walkthrough, 2026-12-03): by its lab number, in any case, which comes first, or by the patient's OP or IP number or names, matched as the patient search matches them. Newest first, at most 20, each as the worklist shows it. Rate limited per person together with the patient search.
- **Opening a specimen** (`GET /specimens/{id}`, lab members, audited as `lab.specimen_viewed`) gives it as the worklist shows it, with each of its tests' current results in full, whatever their status, and never a superseded one: what the lab corrects from once the worklist no longer shows the specimen, the values as sent beside the corrected ones (gap 55, found building the lab's correction screen, 2026-12-10). The lab's own work, so a sensitive test's result is shown to any lab member, as the worklist shows it to verify.
- **The unpaid warning:** a test is `unpaid` at an outpatient visit unless its charge is assigned in full to finalised bills that owe nothing (`paidCharges`, derived, rule 4). Emergencies and admissions never show it, and it never blocks taking a specimen.
- **Not yet:** results, verification and the lab report (5b, below).

**As built (P3, slice 5b): results, the lab report, and the visit closing itself.** Decided 2026-11-11 (`ROADMAP.md` P3):

- **`lab_results`:** one test's result on one specimen, in `version`s (`lab_results_version_key`), with one current version (`lab_results_one_current`, not superseded).
  - `status`: `entered` (in the lab only), `released` (unverified, with who, when and why), `verified` (by another lab member: `lab_results_verified_by_another`), or `superseded`.
  - `has_critical` is set at entry. A critical result is not released or verified until who was told, how and when is recorded (`lab_results_told`).
  - A correction is a new version with a `correction_reason`. It supersedes the one before at once, so a wrong value is withdrawn at once and the right one reaches the clinician once released or verified.
  - The trigger `lab_results_lifecycle` writes a result entered, moves it only forward, records release, verification and who was told once each, freezes a superseded result, and never changes what it is for, who entered it or when; nothing is deleted.
- **`lab_result_values`:** one per analyte, frozen as judged (rule 7). Each copies the analyte's code, name and unit, the reference range and critical limits applied, and the flag:
  - `critical_low` and `critical_high` beyond the critical limits;
  - `low` and `high` outside the range;
  - `abnormal` for an abnormal choice.
  - The range is chosen for the patient's sex and age in days on the collection date. A patient who is intersex, or whose sex is not recorded, is judged against `any` ranges only. A later change to the catalogue leaves past values as they were judged.
  - Written once (`lab_result_values_written_once`).
- **Entering** (`POST /specimens/{id}/results`, lab members) needs a received specimen and every number and choice of the test; text is optional. A specimen with results cannot be rejected (`has_results`). **Releasing** (`/lab-results/{id}/release`, with a reason) and **verifying** (`/lab-results/{id}/verify`) are lab acts under a current licence.
- **The lab report** (`lab_reports`, document kind `lab_report`, from the yearly `LR-` series registered at onboarding and backfilled by migration 0059):
  - It is issued once every lab test on the order is resulted (released or verified) or cancelled, and is issued again, the old one voided, whenever a result on it is released, verified or corrected, or a test on the order is cancelled. A transaction-scoped advisory lock on the order serializes this, since an order row takes no row lock.
  - It prints the patient, who requested the tests (the clinician, an outside requester or "Self-requested"), the specimens, each value with its unit, range and flag, a cancelled test as not done, and notes on what was released unverified, who verified, who was told of a critical value, and what was corrected.
  - Opened by clinicians and the lab (`DOCUMENT_READERS`), audited.
- **Reading:** `GET /encounters/{id}/lab-results` (clinical roles, audited) shows released and verified results and each order's current report. The lab reads an order's current report by the order (`GET /orders/{id}/lab-report`, lab members, whatever its category: the document is theirs to open), to print it as it stands; it names no patient and is not audited, as opening the document is. The lab's worklist adds the results to verify, and keeps a specimen "in the lab" until each of its tests has a result.
- **A visit closes itself** (`src/lib/visit-finish.ts`; `POST /internal/jobs/finish-visits`, Cloud Scheduler every 15 minutes) once all of these hold:
  - the open outpatient visit's patient is in no queue;
  - every lab test is resulted or cancelled, and every service done or cancelled. Since P4 slice 3a, every medicine is dispensed, marked not supplied, or cancelled too;
  - no money is due, as the cashier's list counts it (the same SQL, `lib/cashier.ts`);
  - the patient was seen or tested.
  - It is closed by nobody, re-checked under the encounter's lock. Failures are recorded as `visit_finish` by the runner the visit close shares (`src/jobs/visits.ts`).
- **Not yet:** analyser interfaces (out of v1).

**As built (2026-11-17): results back to the clinician.** Decided 2026-11-17 (`ROADMAP.md` P3). Migrations 0105–0106; `src/lib/results-return.ts`, `src/lib/result-reviews.ts`.

- **Coming back:** `queue_entries.come_back_with_results` is set as a clinic finishes with a patient whose lab tests still wait (`lab-pending.ts`), unless the clinician says `comeBackWithResults: false`; triage is refused it (`come_back_at_clinic_only`). Told `true` when no test waits, the finish is refused (`nothing_to_come_back_for`, 2026-12-01): the last result came out, or its test was cancelled, while the clinician had the patient, and they would wait for nothing. The finish and the release lock the visit first (M8), so one is always settled before the other looks.
- **The return:** releasing or verifying a result locks the visit first (M8), then the result; cancelling a lab test (which locks the visit first already) runs the same check, so a visit whose last waiting test is cancelled returns the patient too. When no lab test still waits, the patient is in no queue, and the visit's last queue entry is a finished one asking them back, they rejoin that clinic as `returned_with_results`, joined by whoever released or verified the last result and audited as "Back at … with results". It charges no fee, whatever became of the first: it is the rest of the consultation the clinic charged for, or waived, so the fee's price today cannot hold it up. A clinic out of use leaves them where they are. Entering a result locks the visit first too, so a correction settles before a return reads what still waits.
- **Held for every role** (the lifecycle trigger): an entry starts not asked back, is asked back only as a clinic finishes with it, and is a return only at a clinic, from its start.
- **`GET /service-points/{id}/queue`** rows carry `returnedWithResults`, and `appointment: { time }` for a visit opened by checking an appointment in (found through `appointments_encounter_index`, migration 0107).
- **`GET /results-to-review?scope=mine|all`** (doctors, clinical officers and nurses, under a current licence) lists released and verified results with no review, critical first, then abnormal, then the longest waiting, 100 at a time. A reviewed result leaves the list, so a client reads it again from `offset=0` after marking one. Walk-ins (no ordering clinician) are left out. A result that replaces one already sent carries its `correctionReason`, so the list says it was corrected and why (gap 40 of the second staff walkthrough, 2026-12-03 and 04). A result the reader may not see openly (a sensitive test, rule 27) is left off and counted in `restricted`; no patient's break-glass grant opens a list across patients. Audited as `lab_result.review_list_viewed`, with the patients shown.
- **`POST /lab-results/{id}/reviewed`** adds a `lab_result_reviews` row, once per result version (unique), so a correction is reviewed again. It reads the result `FOR SHARE`, so a correction being written settles first and the review is refused as `not_reviewable`. Append-only for every role, and only of a released or verified result. A sensitive result is reviewed only by someone who may see it, through a grant if need be (404 otherwise). The body may say what was done about it: `action` (`called_back`, `advised_by_phone`, `no_action_needed`, `other`) and a `note`, needed with `other` (422 without, and a CHECK). A result that is not normal (any value flagged), of a patient gone home (the visit closed), is refused without an `action` (`action_needed`); a patient still here is seen about it, on the consultation screen, which sends none (gap 36). Audited as `lab_result.reviewed`, with the action but not the note.

**Hardened in review (PR #15, 2026-11-12)**, across slices 4a–5b:

- **Frozen at the moment of the act:**
  - A lab order item keeps its test's specimen type (`order_items.specimen_type`).
  - A specimen keeps each test's analytes as they stood when it was taken (`specimen_tests.analyte_ids`). A result must give every number and choice in that panel, retired since or not, and may give an analyte added since. A test with no analyte in use is not collected.
  - A result's values are written only while it is entered (0061).
  - A verified result's record of who was told never changes (0063), nor its release, even when it was verified without one (0067).
  - An issued prescription takes no new medicine: its items are written in the transaction that wrote its order, which the trigger tells from the order row's `xmin` (0064).
  - A specimen's tests are linked only in the transaction that takes it, and only tests ordered on its specimen type. The database stamps each specimen with its taking transaction (`taken_in_xact`, 0066), which never changes. A result's specimen and test must be one of those links (`lab_results_specimen_test_fk`, 0065), and its values are for analytes of its own test (0066).
- **Refusals:**
  - An order item whose charge waits on a draft bill is not cancelled (`on_draft_invoice`): void the draft first.
  - A stat medicine takes no separate quantity.
  - Request bodies refuse unknown fields, nested objects included.
  - Result values that do not fit answer 422, as do a drug not in the catalogue (on a prescription or an allergy), an injected route (iv, im, sc, intradermal) for a product not made for injection, and a quantity past what `order_items.quantity` holds.
  - An offered test keeps an analyte in use: its last one is not retired (`last_analyte`), a test with none is not offered again (`no_analytes`), and one left that way is not ordered. An answer is not removed from a choice analyte while a specimen waiting for its result may be given it (`answer_in_use`).
  - A lab number (a result, a range or a critical limit) has at most 6 decimal places and is below 10^15, so the report prints it exactly as entered.
  - Who was told of a critical value cannot be later than now. A time up to 5 minutes ahead is taken as now (decided 2026-11-30), so a call is never recorded later than the release or verification it allows.
- **Printed whole:**
  - Allergy-override notes and the report's notes are packed whole into up to 50 notes (`packNotes`). A prescription that cannot print every override is refused.
  - A text result prints whole (cells up to 2,000 characters), and a long allergy list says how many more there are.
  - A test has at most 60 analytes, so a report of 30 tests fits its 2,000 rows.
  - A report's specimens move to its notes when they do not fit their field.
- **The unpaid warning** never shows for a test priced at nothing.
- **The allergy check** also matches a drug allergy told as text that names the drug anywhere ("Amoxicillin 500 mg caps"). Brands and drug classes are still not caught.
- **Lists:**
  - An encounter's results page by `offset`.
  - The worklist limits whole order-and-type groups.
  - The visit-finish check pages candidates on a full-precision cursor. A run that stops at its 500 visits resolves only those visits' failures; the facility's own wait for a run that lists every visit.
  - Invoice balances for the unpaid warning are read in one statement.

**As built (P3, slice 6): appointments and SMS reminders.** Decided 2026-11-13 (`ROADMAP.md` P3):

- **`appointments`:** a patient booked at a clinic (a consultation point) for a Kenyan day (`scheduled_on`), with a wall-clock `scheduled_time` and a `clinician_id` (a doctor, clinical officer or nurse) if wanted.
  - `status` is lifecycle only: `booked`, then `checked_in` (with the visit, `encounter_id`) or `cancelled` (with who, when and why). One still booked after its day is shown as `missed`, derived and never stored.
  - `booked_during` is the encounter the patient was in when it was booked, derived rather than asked: a follow-up from a visit, a review after discharge.
  - Booking the same patient twice at one clinic on one day is refused (`appointments_one_booked_per_clinic_day`, `already_booked`).
  - The trigger `appointments_lifecycle` (0069) holds it for every role: written booked, at a clinic, during one of the patient's own encounters; moved only while it stays booked; checked into the patient's own visit; whose it is, where, with whom and who booked it when never change; an ended appointment never changes; none is deleted.
- **Booking** (`POST /appointments`): from today (not a time already gone) to 365 days ahead, at a clinic in use. No slots or daily caps: the day's list says how many are booked. There is no free-text reason; the clinic says what it is for.
- **Moving** (`/appointments/{id}/move`) gives the new day and time (left out, no time), audited with the old and new. **Cancelling** (`/cancel`) needs a reason.
- **Checking in** (`/appointments/{id}/check-in`) is on the appointment's own day only (`not_today`: move it first). It opens the patient's outpatient visit through `openEncounter`, or uses the one already open, and the patient goes to triage like any visit, straight to a clinic (`queueAt`), or nowhere (`null`). A patient already in a queue stays there; naming another is refused (`already_queued`). Joining a clinic with a fee charges it, as in slice 1c. Booked patients take no priority in the queue.
- **Who:** records clerks, nurses, ward nurses, doctors, clinical officers and the facility admin book, move, cancel and list; none is a clinical act. Checking in opens a visit, so ward nurses, who do not open visits, do not check in.
- **Lists**, audited as `appointment.listed`: a day's (`GET /appointments?date=`, today if left out, by clinic or clinician if asked), by time with those without one last, cancelled ones left out, 200 a page with the `total`; and a patient's (`GET /patients/{id}/appointments`), latest first, cancelled ones included. Each row says who booked it (`bookedBy`, the membership and its name) and during which visit (`bookedDuring`), so a doctor's review reads as theirs.
- **A clinic with appointments booked from today on is not retired** (`has_appointments`). A booking share-locks the clinic, so retiring it (which locks it, then counts) waits for one in flight.
- **Locks:** the appointment first, then (checking in) the patient, `FOR NO KEY UPDATE`, then the encounter, then as M8. Two of a patient's appointments checked in at once queue on the patient, so the second joins the visit the first opened.
- **The patient's answer** (`patients.sms_reminders`, with `sms_reminders_set_at` and `_by`, all or none): null until asked. A booking for a patient with a phone who has not been asked is refused (`sms_answer_needed`) until the answer comes with it, unless a doctor, clinical officer or nurse books it (2026-12-14: the doctor's "Review in" from the consultation), when the front desk asks at the next visit; `PUT /patients/{id}/sms-reminders` changes it. Each change is audited with the old answer. It stands in for the `consents` table sketched in §3 until a second kind of consent needs one.
- **The facility's phone** (`facilities.phone`, E.164), set by the facility admin with `PATCH /facility`, is the number a reminder tells patients to call. The same route sets the address printed on its documents (§6.2); either or both may be sent. **Its SMS sender** (`facilities.sms_sender_id`) is set on the superadmin plane (`PUT /superadmin/facilities/{id}/sms-sender`), since a sender Africa's Talking has not registered fails every message; null uses the account's. **Its name, KMHFR code, level and county** are given at onboarding and corrected on the same plane (`PATCH /superadmin/facilities/{id}`, gap 61), each correction audited as `facility.updated` with the old and new values; a code another facility has is refused, and documents already issued keep what they froze.
- **`appointment_reminders`:** one per appointment per day it was booked for (`appointment_reminders_one_per_day`).
  - Booking or moving writes a `scheduled` row due at 17:00 Kenyan time the day before, with an outbox job (`appointment.remind`, its subject the row) held back to then by `outbox.available_at`. The minute's sweep delivers it; it is not a Cloud Task, which cannot be scheduled more than 30 days ahead. A booking made after that time gets none. A day already scheduled (moved away and back) keeps its one row and job.
  - The job locks its row and re-reads everything. It is skipped, with the reason in `outcome_note`, when SMS is not configured, the facility is suspended, the appointment is no longer booked or was moved to another day, the patient has not said yes, there is no Kenyan mobile number, or the appointment's day has come.
  - Otherwise it is marked `sending` with what it sends (`to_phone`, `body`, and `sending_at`, the attempt's fence), then sent through `lib/sms.ts`. Only the attempt that owns `sending_at` records the answer, so an attempt whose lease ran out while it waited is not recorded against a later attempt's message. A cost is read only in the shape Africa's Talking documents (`KES 0.8000`), and its own temporary failures for a number (500, 501) are retried rather than recorded as refusals. Africa's Talking's answer makes it `sent` (with its message id and the cost in cents) or `rejected` (with its reason). An answer that cannot be read, or a call that cannot reach Africa's Talking, throws, so the outbox retries; when it gives up, the row is `failed`. Each attempt composes the message again and copies it, so a retry never goes to a number the patient has since replaced, nor gives a time since moved. A send that reached Africa's Talking but whose answer was lost can arrive twice when retried, which is accepted for a reminder.
  - **What it says:** the patient's given name, the facility, the day and time, and the facility's number: "Hello Amina, this is a reminder of your appointment at Mercy Hospital on Tue 17 Nov 2026 at 9:30 am. To change it, call 0722 000 111." Never the clinic, the clinician or the reason.
  - The trigger `appointment_reminders_lifecycle` moves a row only forward (scheduled to sending, failed or skipped; sending to sent, rejected, failed or skipped), keeps what a finished reminder's last attempt sent, and never changes which appointment and day it is for, nor deletes it. Each message is a row here, not in `gateway_exchanges`, which is M-Pesa's.
- **Africa's Talking** (`src/lib/sms.ts`, ported from school-saas-api): one account for the platform, `AT_USERNAME` and `AT_API_KEY` (`docs/deployment.md` §1). Kenyan numbers only.
- **Not yet:** delivery reports (they need a public callback); a defaulter list from missed appointments; undoing a check-in when its visit is cancelled as opened in error (the appointment stays checked in, and is booked again); the review-visit fee (asked of the pilot).

**As built (P3, slice 7): sensitive records and break-glass.** Decided 2026-11-15 (`ROADMAP.md` P3; rule 27, `SPEC.md` D5). `src/lib/sensitivity.ts` holds it:

- **Four categories:** `hiv`, `mental_health`, `gbv` and `reproductive_health`, the last added in the second staff walkthrough (2026-12-04), which also widened the others: `hiv` covers STIs and TB, `gbv` child abuse, and `mental_health` substance use, named so by the app. The codes and the diagnosis list below are unchanged. A record is restricted when it falls in one:
  - a diagnosis under a code on the list in `sensitivity.ts`: HIV 1C60–1C62, and chapter 06 (codes beginning with 6) for mental health. The list is to be confirmed by a clinician, who also names the GBV codes; until then GBV is marked by its clinic and by notes. It is read at each view, not copied, so a code added to the list covers past diagnoses too;
  - an order with a lab test the catalogue marks (`lab_tests.sensitive_category`, set by the facility admin and the lab supervisor), with its results and its lab report. One sensitive test restricts its whole order, indication included;
  - a note its author marks (`clinical_notes.sensitive_category`), as they start it or later (`POST /notes/{id}/sensitive`), once and for good. An addendum follows its note, judged by the note's author: having added to a note is no way in once it is restricted;
  - anything clinical recorded in a visit queued at a clinic the facility admin marks (`service_points.sensitive_category`, clinics only, by CHECK): notes, diagnoses, orders, prescriptions, results and their documents.
    - The mark applies to the clinic's visits past and future, so once the clinic has had a visit, its mark can be neither removed nor changed (`sensitive_has_visits`, decided 2026-11-22): either would show their records to other staff. Before any visit it is set right freely, and a clinic that has had visits may still be marked, which only withholds more.
  - Vital signs, allergies, queues, appointments and the bill are not restricted. Unmarking a clinic or a test reopens its records.
- **A locked record** (`patients.record_lock`: `staff`, `relative` or `known_person`; decided 2026-12-04): every clinical record of the patient is restricted, whatever its category, and the categories a member was assigned open none of it. Only whoever recorded a record sees it, and anyone else breaks the glass, the treating clinician included. The facility admin locks and unlocks it with `PUT /patients/{id}/record-lock`, always with a reason, audited as `patient.record_locked` or `patient.record_unlocked` with the old lock and the reason. The patient's record (`GET /patients/{id}`) shows the lock. The lab's and the pharmacy's work is not restricted, as for a category.
  - **Known limit:** a request reads the lock once, before the records, under READ COMMITTED. A lock set while a request runs applies from the next request, not to the records that request has still to read.
- **Who sees a restricted record** (`sight`): whoever recorded it (the author, the diagnosing clinician, whoever ordered or entered the order, the lab member who entered or verified a result); a member the facility admin assigned every category it is in (`memberships.sensitive_categories`, `PUT /staff/members/{id}/sensitive-access`, audited with the old and new); and anyone holding a break-glass grant for the patient. The lab's worklist and result entry, and the lab cancelling a test it cannot run, are the lab's own work and not restricted. So are opening a lab report, for the lab, and a prescription, for the pharmacy.
- **The lists** (`/encounters/{id}/notes`, `/diagnoses`, `/orders`, `/lab-results`) leave a restricted record out and list it under `restricted` with its date only, never its category. The read's audit entry counts what it withheld (`restricted`) and names the grant a record was seen through (`breakGlassId`). A report of a restricted order is left out.
- **Writes on a restricted record** answer as if it did not exist: an addendum, marking a note entered in error, confirming, ranking or ending a diagnosis, cancelling an order item, marking a service done, cancelling a prescription. A write's answer would otherwise show the record.
- **A restricted document** (a prescription or lab report of a restricted order) is refused with `403 restricted` at `/documents/{id}/pdf`; opened through a grant, its audit entry names it.
- **Refusals are on record:** a refused document (`document.view_refused`) and a refused break-glass, for want of a clinical role or a current licence (`patient.break_glass_refused`), are audited in a transaction of their own (`lib/refusal-audit.ts`), since the request's rolls back with its 403.
- **Reads take the records first, then the clinics** they were recorded at, so a clinic joined before a record was written is always seen: each statement is its own snapshot.
- **Recording a diagnosis is judged against what the actor may see:** a hidden diagnosis with the same code does not refuse theirs, nor does a hidden principal make theirs secondary (it is demoted instead, as any principal is), so the answer never tells them a hidden one is there. A clinician may therefore record a code already recorded out of their sight.
- **Breaking the glass** (`POST /patients/{id}/break-glass`, any clinical role under a current licence, a reason always): a `break_glass_grants` row opens the patient's restricted records to that member until the visit open then closes (`encounter_id`), or for 4 hours, whichever comes first (decided 2026-12-04; 12 hours before). With no visit open, it lasts 4 hours. Breaking it again, with a new reason, renews it: a new grant, with its own end. Each grant keeps its own end, so breaking it again never shortens an earlier one (a grant changes only by its review, `break_glass_grants_reviewed_once`). `patient_locked` keeps whether the whole record was locked. It alerts the members who recorded the patient's restricted notes, diagnoses and orders (`break_glass_alerts`), and is audited as `patient.break_glass`. A record restricted or recorded since is alerted to its owner when the grant first opens it, once per grant. A change made through the grant (an addendum, a confirmed diagnosis, a cancelled item) answers with the record, so it is also audited as a read on the encounter, with the grant.
- **The alert list** (`GET /break-glass`, audited): every grant for the facility admin, and for a clinician those that alerted them, latest first, 100 a page, `unreviewed=true` for those still to review. Each says whether the record was locked. For the facility admin, `byPerson` counts the openings not yet reviewed by who made them, and how many were of locked records, most first: a pattern to look into. The facility admin reviews each once, with a note if wanted (`POST /break-glass/{id}/review`).
- **Triggers (0071):** a grant changes only by its review, once, and none is deleted; alerts are added, never changed; a note's mark is set once, as a change of its own, on a draft or signed note, and never taken off or changed.
- **Neutral names on bills:** `billable_items.printed_name` (set at creation or with `PUT /billable-items/{id}/printed-name`, by the price keepers, audited) prints in place of the name. `charges.printed_name` copies it, or the name, at capture: a trigger sets it on every insert, so no capture path can leave it out, and the charge's cancel-only trigger freezes it. Invoice lines print the charge's copy, so a later change never alters a bill (rule 7), and a visit's charges (`GET /encounters/{id}/charges`) are named by it too. Migration 0070 fills it for charges captured before. The bill also prints the item's code, so a facility should choose codes that do not name the test.
- **Not yet:** the GBV codes; ward and department scoping (later, D5). Medicines that disclose a condition came with P4 slice 3c.

**Clinical record.** `observations` (vitals and charted values, with `entered_in_error` instead of deletion), `diagnoses` (ICD code, provisional \| final \| secondary), `clinical_notes` (`signed_at`, `addendum_of`: a signed note is corrected only by an addendum), `orders` and `order_items` (lab, imaging, procedure, medication, service; medication items carry dose, route, frequency and duration). Every clinical act records the acting membership, whose licence details live on `memberships` (rule 25).

**Inpatient.** `admissions` is 1:1 with an ipd encounter and carries the admission number. `bed_stays` holds a `tstzrange` with two `EXCLUDE` constraints: no bed holds two patients at once, and no admission is in two beds at once. A transfer ends one stay and starts the next. `medication_administrations` records each dose against its order item (given \| held \| refused \| missed). `discharge_summaries` are immutable once signed.

**Lab.** `lab_tests` is the facility's catalogue (specimen type, reference ranges by sex and age, billable item). `specimens` carry the accession number (§6.1), collection and receipt times, and a rejection reason. `lab_results` are versioned. `verified_by` must differ from the person who entered the result, and a result reaches the clinician once verified, or released unverified by the one lab member on night duty (decided 2026-11-11; as built in slice 5b, above).

**Pharmacy and stores.** `inventory_items` reference the shared `drug_catalogue` (or describe a non-drug consumable) and a billable item. `stores` covers the main store, the pharmacy, wards and other sub-stores. `stock_batches` hold batch number and expiry; a batch's cost is its goods-received line's total, with the unit cost derived (`ROADMAP.md` P4, question 2). `stock_movements` are append-only signed quantities (opening balance, receipt, dispense, transfer out/in, adjustment, write-off, return) with typed source FKs. An opening balance loads counted stock at go-live; it is its own kind so it never reads as a purchase. Each item has a reorder level per store, which drives the low-stock alert. **On hand per store and batch = Σ movements, never stored, never negative** (checked under a batch lock). `dispenses` take stock first-expiry-first-out and raise the charge. `controlled_drug_register` is append-only with a running balance per catalogue drug and store, so two brands of one drug share a page, as on paper (question 8). `goods_received` records the supplier as text in v1, since supplier payables come later. Units of sale: loose units (decided 2026-11-15, `SPEC.md` §4, question 2): each item has a base unit and a pack size, and stock is counted in the base unit.

**As built (P4, slice 1a): stores, stock items and reorder levels.** Decided 2026-11-15 (`ROADMAP.md` P4). `inventory_items` above is built as `stock_items`.

- **`stores`:** a name unique in the facility, and a `kind`: `main`, `pharmacy` (which will dispense, slice 3a), `ward` or `other`. A store is renamed or retired, and never changes kind.
- **`stock_items`:** each sits on an active `drug` or `consumable` billable item, one per item (`stock_items_billable_item_key`). It goes by the item's code and name, and sells at the item's price per base unit through `resolvePrice` (rule 21), so the shelf and the bill never disagree.
  - A `drug` item names its catalogue drug (`drug_code`), current when set up. A consumable names none.
  - **`base_unit`** (what one is counted in: `tablet`, `mL`, `vial`, `pair`) and **`pack_size`** (base units per pack) are always given. They are not derived from the drug's dose unit, which for a cream is an "application" and cannot be counted on a shelf.
  - The billable item, the drug and the base unit are fixed once set, held by column privileges as well as the routes. Stock will be counted in that unit (1b), so a different unit is a new stock item. The pack size may change, and the item may be retired.
  - Controlled drugs are known from the catalogue's schedule and the facility's own list (gap 46, below). The list shows both with each drug: `controlledSchedule`, and `controlled`, true for either. Nothing about them is copied onto the item.
- **`reorder_levels`:** one per item per store, in base units. Zero flags nothing, so a level is set to zero, never removed. `PUT /stores/{id}/reorder-levels` sets the items given and leaves the store's others. Each change is audited with its old and new level, and a request that changes nothing writes nothing. The store's row is locked first, so two changes at once each audit what they replaced.
- **Audit actions:** `store.created`, `store.updated`, `stock_item.created`, `stock_item.updated` and `reorder_levels.set`, each with its old and new values where something changed. They are the first actions added as rows of `audit_actions` (migration 0075), not a CHECK rewrite.
- **Who** (`STOCK_KEEPERS`, `src/lib/stock-items.ts`):
  - the facility admin, pharmacists and storekeepers set up stores, stock items and levels. These aren't clinical acts, so no licence is asked;
  - every member reads them, since they hold no patient data;
  - `GET /drugs` is now open to the facility admin and storekeepers as well as clinical roles, so they can name an item's drug.
- **Not yet:**
  - a store linked to its ward (P5);
  - refusing to retire a store or item that still holds stock (1b, once stock exists);
  - prices shown with the items (the billable-item list has them);
  - sensitive medicines (question 12, slice 3a).

**As built (P4, slice 1b): goods received, batches and the stock ledger.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 1b).

- **`goods_received`**: one note per delivery. It holds:
  - the store, the supplier as text (the donor, for donated stock), and the supplier's delivery-note number;
  - the Kenyan day it arrived (today unless given, never later), and who received it;
  - who checked it against its note (`checked_by`, gap 46, migration 0142): another active member here, never the receiver (`checker_is_receiver`, `checker_not_found`; `goods_received_checked`, NOT VALID so notes from before keep none). The note's answers name both;
  - a number from the yearly `GRN-` series, registered at onboarding and backfilled by migration 0077.

  It is written once and never edited: the app role has `SELECT` and `INSERT` only, and triggers (migration 0079) refuse `UPDATE` and `DELETE` from every role, the owner included. The same holds for its batches.
- **`stock_batches`**: one per line, so each batch has one cost.
  - The supplier's batch number and expiry are needed for a drug and optional for a consumable.
  - The quantity is stored in base units, with the pack size it came at. A line gives whole `packs` or loose `units`, never both.
  - The line's `total_cost_cents` may be zero (donated). The unit cost is derived, never stored.
  - An expired batch is refused. One expiring within 90 days (`EXPIRY_WARNING_DAYS`) is taken, and the response lists a warning for it.
  - A refused line refuses the whole note, naming the line, and the series number it would have taken is still the next one.
- **`stock_movements`**: append-only. The app role has `INSERT` and `SELECT`, and triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` for every role.
  - Each row is a signed quantity in base units per store and batch. The kinds so far are `receipt` and `receipt_reversed`, each with its note as a typed source. `stock_movements_shape` holds each kind's sign, source and reason.
  - **On hand per store and batch is the sum of the movements, never stored and never negative.** `stock_movements_never_negative`, an after-insert trigger, holds this for any writer. The services also check it under the batch's lock.
- **The lock order for stock** (`src/lib/stock-levels.ts`): store, then stock items by id, then batches by id.
  - A batch is written once, so it is locked with a transaction advisory lock, not a row lock.
  - A delivery holds its store and items shared. Retiring either waits for the delivery to commit, then sees its stock (tested).
- **Reversing a line** (`POST /stock-batches/{id}/reverse`, with a reason) takes the whole line back off the shelf while none of its stock has moved. A line is reversed at most once (a partial unique index). One whose stock has moved is corrected by an adjustment (3b).
- **A store or item holding stock cannot be retired** (`holds_stock`).
- **`GET /stores/{id}/stock`** lists each item the store holds or has a reorder level for, with:
  - on hand;
  - its batches, earliest expiry first (expired ones marked);
  - the value at each batch's cost, rounded once per batch.
- **Who:**
  - storekeepers, pharmacists and pharmacy technicians receive and reverse (`RECEIVERS`);
  - they, the facility admin, the finance manager and the auditor read notes and stock (`STOCK_READERS`);
  - no licence is asked, and nothing here is patient data, so reads are not audited;
  - `goods.received` and `stock_batch.reversed` are audited.
- **Not yet:** opening balances (P6; built in PR 3, below); transfers (2); dispensing (3a); adjustments and write-offs (3b).

**As built (PR 3, gap 33): opening stock.** Decided 2026-12-08 (second walkthrough, board 15). Migration 0148; `src/lib/opening-stock.ts`.

- **What each store held when the system began**, counted onto a sheet just before go-live and loaded once by the facility admin: `POST /stores/{id}/opening-stock/preview`, then `POST /stores/{id}/opening-stock`, each `{ csv }`.
  - **The file:** `code,batch_number,expires_on,quantity,unit_cost`, at most 5,000 rows, read by the drug loader's parser, which skips a blank line but numbers each row as a spreadsheet shows it. `code` is an item's code, as on the item list (imported first); `quantity` is in its base unit; `unit_cost` is shillings a base unit to four decimals (`11.6667`), `0` for donated stock. A row's value is its quantity at that cost, rounded to the cent once.
  - **A problem refuses the whole file**, listing every such row: a code that is not a stock item here, or retired; a drug with no batch or expiry; a date not written `2027-03-31`, or before 1900; a quantity or cost not as above, or a value above KES 20 million; the same item and batch on two rows; a row with the wrong number of fields. The preview shows each row with its item's name, base unit and value, and the total.
  - **Expired stock is loaded as counted**, flagged `expired`, so the stock alerts list it to write off; within 90 days of expiry it is flagged `expires_soon`.
- **It is one goods-received note of kind `opening`** (`goods_received.kind`, `delivery` otherwise), numbered from the `GRN-` series, received today by the admin, with no supplier and no checker (`goods_received_opening`; `goods_received_checked` allows it). Each row is its own batch at its own cost, on the shelf by an `opening_balance` movement (`stock_movements_shape`; one per batch, with receipts, `stock_movements_one_receipt`). A controlled drug's register page opens with an `opening_balance` line.
- **Once per store, before anything has moved there:** refused `already_opened` (and `goods_received_one_opening`) or `store_has_stock`. The load holds the store row for update, so a first delivery, transfer or dispense still going in commits first and is seen, and the next waits.
- **A row is never reversed** (`opening_stock` on `POST /stock-batches/{id}/reverse`). A wrong quantity is corrected with an adjustment, approved by a second person. An adjustment changes only quantities, and a batch is written once, so a wrong batch number, expiry or cost is written off (`other`, saying why) and received again on a delivery. A batch that has expired cannot be received again (`already_expired`): it is only written off, its value at the cost it was loaded with. The preview is where those are caught.
- Notes gain `kind`, and `supplier` is null on opening stock. Audited `opening_stock.loaded`, with the note's number, lines, value and how many expired.

**As built (P4, slice 1c): the item import.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 1c). `src/lib/item-import.ts`; no table of its own.

- **The file** is this system's CSV: `code,name,category,drug_code,base_unit,pack_size,unit_price`. It holds at most 5,000 rows and is sent as `{ csv }`, read by the drug loader's RFC 4180 parser.
  - `unit_price` is per base unit, in shillings with at most two decimals (`2.50` is 250 cents). Empty means not priced yet.
  - **Every category since PR 3 (gap 50):** the price list is loaded from one spreadsheet, fees, tests and services with the medicines. A row that is not a drug or consumable leaves `drug_code`, `base_unit` and `pack_size` empty, becomes a billable item only, and its price is for one. A lab test or a clinic is then linked to its item by hand, as before.
  - A file it cannot read (the wrong header, no rows, too many, a broken quote) is refused as `unreadable`.
- **`POST /stock-items/import/preview`** writes nothing. It returns each row's action (`create`, `add_stock_item` or `unchanged`), the price it would request, and every problem.
  - A drug row with no `drug_code` lists up to three catalogue drugs found by the first word of its name, in their generic names alone: a name that starts with its form (`Injection Lidocaine 2%`) suggests no drug by the form. Suggestions are given for the first 200 such rows, since each one is a search.
- **`POST /stock-items/import`** imports the whole file or none of it. Any row with a problem refuses the file (`has_problems`), listing every such row.
  - Each row becomes a billable item (unless its code is already one) and, for a drug or consumable, that item's stock item.
  - The prices go into one price change, effective from today or a later `effectiveFrom`, for a second person to approve (rule 24).
  - One `stock_items.imported` audit entry names the codes created, beside the price change's own entry.
- **Running a file again changes nothing:**
  - a code already set up is matched;
  - a price is requested only if it differs from the price in force on the day the file's prices would start. A pending change already asking for it doesn't count unless it can still be approved (starting today or later) and starts by that day. The preview takes the same `effectiveFrom`;
  - imports run one at a time per facility (an advisory lock), so a second waits and then sees the first's items and pending prices;
  - an existing item keeps its name;
  - a row that disagrees with what's set up (another category, drug, base unit or pack size, or a retired item) is a problem, never applied.
- **Who:** the facility admin only, since an import creates billable items as well as stock items.
- **Not yet:** reorder levels (set per store; P6's cutover); matching drugs by anything cleverer than a name's first word.

**As built (P4, slice 2): transfers.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 2). `stock_transfers` (built as `stock_transfers`, with `stock_transfer_items` for what a request asks and `stock_transfer_batches` for what each batch sent and received). Numbered from a yearly `TRF-` series, registered at onboarding and backfilled by migration 0081.

- **Lifecycle:** `requested` → `sent` → `received`, or a request `cancelled` (by its requester) or `declined` (by the sending store), with a reason, before it is sent. A store may also send without a request (`POST /stock-transfers/send`). `stock_transfers_lifecycle` holds which steps each status has reached, each step's who and when together; the app role may update only the lifecycle columns.
- **Sending** takes each line by quantity, earliest expiry first, or by the batches named, through `allocate` (`src/lib/stock-allocation.ts`), which dispensing will share:
  - an expired batch is never taken, nor a batch of another item or not in the store;
  - a line the store cannot fill from stock in date is refused, naming the line;
  - every batch the item has had in the store is locked before its balance is read, so two sends from one batch queue (tested).

  Each batch's `transfer_out` movement leaves the sending store. A request's send carries only items it asked for, and never more of one (`not_requested`, `more_than_requested`). Less may be sent, and the request is then closed as sent.
- **Receiving** happens once, by someone other than the sender (`stock_transfers_received_by_another`).
  - A batch not named arrived whole, and more than was sent is refused.
  - Less needs a `shortfall_reason`. Each batch that arrived gets a `transfer_in` movement into the receiving store.
  - On its way, stock is in neither store: the transfer shows it.
- **A shortfall's loss** is accepted by the in-charge or the finance manager (board 14, decided 2026-12-07), never the receiver (`stock_transfers_shortfall`, rule 24). Until then the transfer is `awaitingAcceptance`, and `GET /stock-transfers?awaitingAcceptance=true` is the approvers' list.
- **Who:**
  - storekeepers, pharmacists and pharmacy technicians request, send and receive for any store;
  - nurses and ward nurses request for and receive into a ward's store only (`ward_store_only`, 403);
  - the stores' staff, nurses, the facility admin, the finance manager and the auditor read transfers;
  - every step is audited (`stock_transfer.*`).
- **A transfer only moves forward**, for every role (`stock_transfers_forward`, migrations 0090 and 0091): a request to sent, cancelled or declined; sent to received; once received, only a shortfall's acceptance, once. Each step changes only its own columns, so the stores, the number and the steps already taken stay as recorded. One carries at most 4,000 batches (`MAX_TRANSFER_BATCHES`), as many as its receipt can name.
- **A store with a transfer still open** from or to it cannot be retired (`open_transfers`). A batch some of which has been sent can no longer have its receipt reversed (`batch_moved`).
- **The stock ledger** gains `transfer_out` and `transfer_in`, each with the transfer as its typed source. One of each per transfer and batch.
- **Not yet:** the controlled-drug register's entries for transfers (slice 4); an approval step for ward transfers, if the pilot wants one (`SPEC.md` §9, question 9).

**As built (P4, slice 3a): dispensing.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 3a; questions 4–7). `dispenses`, `dispense_lines` and `medicines_not_supplied`; `src/lib/dispensing.ts` and `src/lib/dispensing-views.ts`.

- **`GET /pharmacy/worklist`**:
  - lists prescriptions on open visits that still have a medicine to give, oldest first, each medicine with what has been handed over and whether it is prepared;
  - lists dispenses prepared and not yet collected;
  - is audited (`pharmacy.worklist_viewed`), since it names patients.
- **`POST /dispenses`** prepares one prescription from a `pharmacy` store: the facility's only one, unless another is named. With none named, a facility with no open pharmacy is refused (`no_pharmacy`), and one with several (`store_needed`).
  - Each line names the medicine and the stock item filling it, which must be the drug prescribed. Its stock is taken through `allocate`: earliest expiry first, never an expired batch, unless batches are named. It gets one `dispense` movement per batch.
  - Each line gets one charge (`charges.dispense_line_id`, a fourth typed source): the item's cash price per base unit on the day, times the quantity, rounded to whole shillings once. An unpriced item is refused (`not_priced`) before anything is taken.
  - Where the item's base unit is the dose unit, the quantity defaults to what's still owed and can't exceed it. Otherwise it must be given (`quantity_needed`), and the line completes the medicine unless `complete: false`.
  - A medicine is on one prepared dispense at a time. A refused line refuses the whole dispense, naming the line.
- **A controlled drug** is prepared and handed over only by a member holding `pharmacist` with a `pharmacy` licence (`controlled_dispenser`, 403). The request's membership now carries `licenceProfession`.
- **Units:** a medicine some of which was given in a unit other than the prescription's dose unit has its quantity and completion given by the pharmacist from then on. One unit is never subtracted from another.
- **`GET /dispenses/{id}`** is audited (`dispense.viewed`), as it names the patient and medicines.
- **`POST /dispenses/{id}/hand-over`** sets each medicine its lines complete to `done`. A medicine given in part stays on the list with what has been given. The dispense's `unpaid` flag (an outpatient's charges not yet paid) is a warning and never blocks. An emergency's or an admission's is never `unpaid`; while its charges are owed, `payLater` says which it is, so the pharmacy does not take it for paid.
- **`POST /dispenses/{id}/cancel`** (prepared only, with a reason) puts each batch's stock back with a `dispense_cancelled` movement and cancels the charges, while none is on a bill (`billed`, then a return in 3b). A prescription with a prepared dispense cannot be cancelled (`being_dispensed`).
- **`POST /order-items/{id}/not-supplied`** ends a medicine, or its rest, without a charge for what wasn't given. The reason is `out_of_stock`, `patient_declined`, `buying_elsewhere`, or `other` with a note. The medicine becomes `done`; what was given comes from its dispense lines, and why not from `medicines_not_supplied`.
- **Open visits only.** A visit no longer finishes early while a medicine is undispensed, so the P3 journey marks its medicine not supplied. Since gap 44, a visit with a medicine left to give never closes by itself; the patient's next visit on a later day closes it (§5.3).
- **Who:** pharmacists and pharmacy technicians, under a current licence (`requireClinicalRole`), including a nurse who holds the pharmacy technician role.
- **Final in the database:** a dispense handed over or cancelled never changes, for any role (`dispenses_final`, migration 0090). A batch that has expired since a dispense was prepared refuses its hand-over (`batch_expired`): the dispense is cancelled, which puts the stock back, and prepared again.
- **The list's `given`** counts only what was handed over in the prescription's own dose unit; `givenOtherUnits` says some went out in another (a bottle for mL). A line's charge over KES 20 million is refused (`amount_too_large`) before anything is taken.
- **Lock order:** the encounter (M8), the dispense, its medicines, the store's items and batches, then the charges.
- **Not yet:**
  - returns and adjustments (3b);
  - sensitive medicines (3c);
  - the controlled-drug register (4);
  - the pharmacy's outcome on the clinicians' order view;
  - dispensing labels.

**As built (after the staff walkthrough, 2026-11-20): the pharmacy's stock flag and its quote.** Staff asked for a flag on the list, not the products that could fill each medicine, which are read once a prescription is opened. Patients ask the price first, then decide how much to buy.

- **The stock flag:** each medicine on `GET /pharmacy/worklist` carries `stockFlag`, measured against that medicine alone, since the question at the counter is "can I fill this one?". The reorder level plays no part.
  - `out`: the pharmacy holds nothing in date that fills it, from items not retired.
  - `low`: it holds less than is still owed, the prescribed quantity less what was handed over. This is told only when all it holds is in the prescription's dose unit and nothing has gone out in another, since one unit is never counted as another.
  - Null flags nothing: enough on the shelf, a shortfall that cannot be measured, or a medicine already prepared, whose stock is taken.
  - **Known limit:** what is prepared and what is on the shelf are read in two statements under READ COMMITTED, which every tenant request uses. A medicine prepared by someone else between the two can be flagged `out` on that one load while it still shows as not prepared; the next load is right. Nothing acts on the flag: a quote and preparing check the stock again under the batch locks (`not_enough_stock`). Declined on brixa-api #36, since one snapshot would need both reads folded into one hand-written statement.
- **Which pharmacy:** `?storeId=` names it, as preparing does; otherwise the facility's only open one. With several, or none, and none named, nothing is flagged. `stockIn` names the pharmacy measured, or is null. A store that is not an open pharmacy is refused (`not_a_pharmacy`).
- **`GET /pharmacy/prescriptions/{id}`** (2026-12-01, brixa-web's gap 37; `id` is the order's) opens a prescription to fill it, in one read. The list gives what is owed; filling it also needs how each medicine is taken, the allergies, the weight, and what it may be given from, which took six reads, one of them the whole store with its costs.
  - **Each medicine still to give**, as the list has it and in the order the paper prints them (one written before migration 0131 in the order its items were numbered then, by id), with its dose, route, frequency, days, instructions and any reason it was prescribed despite an allergy; and `needsPharmacist` when it is controlled and the reader may not give it.
  - **Its products:** every stock item of the drug not retired, by code, whether or not any is left, with its cash price today (null until priced), what is on this shelf in date, and its batches in the order they are taken. No costs.
  - **The patient:** standing allergies (empty: nobody has asked; `none_known`: none), and the latest weight of this visit not entered in error.
  - **Private prescriptions open to whoever dispenses**, as the printed page does (P3 slice 7; P4 slice 3c, 2): on the record they stay withheld. Only on an open visit with something still to give; otherwise it is not found. Audited once, as `encounter.viewed`.
  - It is measured on the pharmacy named or the only one. With none named, a facility with no open pharmacy is refused (`no_pharmacy`, 2026-12-06), and one with several (`store_needed`): asking to name one was no answer where there is none.
- **`POST /dispenses/quote`** takes the body of `POST /dispenses`. It answers each line's quantity, whether it completes the medicine, its unit price and its charge, and the total.
  - It runs the same checks as preparing (`planDispense`, shared by both), so it is priced and refused exactly as preparing would be, naming the line.
  - Nothing is taken, charged or recorded. It holds the visit, the medicines and the batches only for its own transaction, as preparing does.
  - Not audited: it answers prices and names no patient.

**As built (P4, slice 3b): returns and stock adjustments.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 3b). `dispense_returns`, `stock_adjustments` and `stock_adjustment_lines`; `src/lib/dispense-returns.ts` and `src/lib/stock-adjustments.ts`.

- **`POST /dispense-lines/{id}/returns`** takes back what a patient returns of a medicine handed over: at most what was given, less what has come back or is waiting to.
  - **Fit to sell again**, it goes back on the shelf: into the dispense's pharmacy, latest-expiring batch first, never an expired one (`nowhere_to_return`), and never more into a batch than came out of it for that line. Each batch gets a `dispense_returned` movement against the line. The patient is credited at once.
  - **Unfit**, nothing goes back on the shelf: it is a write-off, `pending` until the in-charge or the finance manager, never the receiver, approves (`/approve`, which credits) or rejects it (`dispense_returns_lifecycle`).
  - **The credit:**
    - While the charge is unbilled, it is cancelled and a replacement charge raised for what was kept, at the price first charged (`replaceDispenseCharge`). A line has one standing charge (`charges_one_standing_per_dispense_line`).
    - Once billed on a finalised invoice, a credit note is asked for through the existing invoice adjustments, for the difference between what was kept and what is kept now, each rounded as a charge is. Its id is on the return.
    - The return is refused when the charge is on a draft bill (`on_draft_bill`), split across bills (`split_billed`), or the bill has had too much taken off already for its credit note (`bill_credited`: an adjustment on it is reversed first). On a paid bill the credit note, once approved, takes the money back from the payment, to be refunded (§7.4).
  - A controlled drug is taken back by a pharmacist with a pharmacy licence. `GET /dispense-returns?status=pending` is the approvers' list. Each return names a visit, so the list is audited (`dispense_return.listed`, with the encounters' ids).
  - A charge billed in part (a payer's share, P7) is refused as `split_billed`, like one across bills.
  - A medicine marked sensitive (3c) is listed outside the pharmacy by the item's neutral printed name (or "Medicine"), with its reason withheld (rule 27); `sensitive` says so. The replaced charge's and the credit note's reason, which billing reads and a credit note prints, name it the same way, without why it came back (brixa-api #60 review). Approving or rejecting an unfit return answers the same way, since its approvers are outside the pharmacy (brixa-api #56 review).
- **`POST /stock-adjustments`** asks for `expired`, `damaged`, `lost`, `found`, `correction` or `other`, naming batches and signed quantities. A reason is needed for `other` alone (board 14, migration 0143: `stock_adjustments_reason_present`).
  - A write-off takes stock off and `found` puts it on (`wrong_sign`); `correction` and `other` move either way. `expired` takes only batches past their date, and a removal can be no more than the store holds.
  - Each line carries its value at the batch's cost. A controlled drug needs a pharmacist with a pharmacy licence.
  - Nothing moves until `/approve`, by the in-charge or the finance manager (board 14), never the asker. Approval locks the batches, checks the stock again, and writes an `adjustment` movement per line. `/reject` (another person) and `/withdraw` (the asker) close it unmoved.
  - `stock_adjustments_decision` holds who decides in the database (rule 24). An adjustment and a return are each decided once, for every role (`stock_adjustments_decided_once`, `dispense_returns_decided_once`, migration 0090). A fit return is written once, already credited. An adjustment's lines are written only while it is pending (`stock_adjustment_lines_while_pending`, migration 0091), and approving one holds its store shared and refuses a store retired since (`store_retired`).
- **The stock ledger** gains `dispense_returned` (against its dispense line) and `adjustment` (against its line), keeping one source per movement.
- **Not yet:** the controlled-drug register's entries for returns and write-offs (4); the stock-take that adjusts by count (5); a loss report built on the adjustments' values (P6's stock reports).

**As built (P4, slice 3c): sensitive medicines.** Decided 2026-11-15 (`ROADMAP.md` P4, slice 3c; question 12). `sensitive_drugs` and `src/lib/sensitive-drugs.ts`.

- **`PUT /sensitive-drugs`** (facility admin, pharmacists) marks a catalogue drug `hiv`, `mental_health`, `gbv` or `reproductive_health`, changes it, or unmarks it (a null category: a mark is changed, never removed). Each change is audited (`drug.sensitivity_set`) with the old and new category. `GET /sensitive-drugs` lists those marked. Nothing is shipped.
- **`orderGuards`** (`src/lib/sensitivity.ts`) now takes a medicine's category from the facility's mark beside a lab test's. A prescription naming a marked drug is restricted as a whole, wherever an order is shown or printed, its past ones included, by the same rules as a sensitive test (rule 27, break-glass). The pharmacy's own work is unaffected: it opens prescriptions as P3 slice 7 allowed, and its list is not filtered.
- **Not yet:** marking every strength of a generic in one call (the screen does it a drug at a time); the pilot clinician's list.

**As built (P4, slice 4): the controlled-drug register.** Decided 2026-11-16 (`ROADMAP.md` P4, slice 4; contents per question 8, until PPB answers). `controlled_drug_register`; written in migration 0093, read in `src/lib/controlled-register.ts`.

- **Written by the ledger:** `controlled_drug_register_write`, an `AFTER INSERT` trigger on `stock_movements`, writes a line for every movement of a batch whose catalogue drug has a schedule, or is on the facility's own list (migration 0144), in the movement's transaction. Receipts, transfers, dispensing and its cancellation, returns and adjustments are all covered, with no code path of their own.
  - `SECURITY DEFINER`: the app role only reads the register, so no request can add, change or leave out a line. The function names the facility in every query.
  - An append-only trigger holds every role. A wrong line is corrected by the movement that corrects the stock.
  - **A page, once open, records every movement of its drug in that store**, whether or not the drug is still scheduled, so clearing and restoring a schedule never leaves the register behind the ledger (migration 0094).
- **One page per catalogue drug and store**, across its items and batches.
  - Lines of one store's pages are written one at a time, under one transaction advisory lock per store (migration 0104). A lock per page was taken in whatever order a request named its drugs, so two movements of the same two drugs could each hold the page the other wanted; a transaction writes movements in one store only, so one lock per store leaves nothing to take out of order. Each balance is the page's last balance plus the movement, never re-summed, because rows written by one statement are all visible to each of its triggers.
  - `entry`, an identity column, orders lines, and `balance` is never below zero.
  - **Stock held before a drug was scheduled** is brought forward by the catalogue load that schedules it (`bringForward`, `src/lib/drug-catalogue-load.ts`). The load holds the ledger still while it counts (`LOCK TABLE stock_movements IN SHARE MODE`, waiting for writes in flight and holding new ones until it commits), so no movement falls between the count and the schedule. Otherwise a page opens with a scheduled drug's first movement, at nought.
  - **At the upgrade that brings the register**, migration 0101 does the same for drugs scheduled before it existed: each store holding one, with no page yet, gets a page opened with what it holds. Run again, it adds nothing.
  - The load and that migration run with `row_security = off`, so an owner left without `BYPASSRLS` fails rather than silently counting no facility's stock.
  - A load that clears a drug's schedule holds the ledger the same way, so a first movement still being written commits its page before the next movement looks for it.
  - **One unit per drug on the register:** every stock item of a drug that is scheduled, or has a page in the facility from when it was, retired items too, is counted in the same base unit, so a page never adds mL to ampoules (`stock_items_one_unit_per_drug`, a trigger serialized per drug, migrations 0100 and 0103; `base_unit_differs` on `POST /stock-items`, a row problem in the import). The catalogue load refuses to schedule a drug a facility stocks in two units. Other drugs may still be stocked in two (bottles, and loose mL), as dispensing allows.
  - A line is dated when it is written, under the page's lock, so a page's dates follow its entries.
- **A line keeps** the movement and batch; for a dispense, its cancellation or a return, the patient and the prescriber; and the licence numbers of the prescriber and of whoever moved the stock, copied as they were then. The patient's name and outpatient number are shown from the record.
- **The daily reconciliation** (`src/lib/reconciliation.ts`) gains `controlled_register`: each page's last balance against the ledger's sum for that drug and store, drift naming the last line's id. A scheduled drug held in a store with no page there is drift too, named by the drug's first stock item in that store. This is P4's exit check.
- **`GET /controlled-register?drugCode=&storeId=&from=&to=&offset=`** is read by pharmacists, the facility admin and the auditor. It shows 500 lines at a time, oldest first, with the balance before the first line shown: that line's balance less its quantity, by entry order. It is audited (`controlled_register.viewed`) with the patients' ids, and a drug or store that isn't there answers 404.
  - **On a medicine marked sensitive** (slice 3c), a line's patient shows to pharmacists, to a member given its category, and through the reader's break-glass grant on that patient (rule 27). Anyone else sees the line with `patient: null` and `patientHidden: true`. The audit entry lists only the patients shown, with how many were hidden and the grants used, and a grant used alerts the dispenser as other reads through it do.
- **Not yet:** the printed register (P6 reports); PPB's answer on what it must hold.

**As built (PR 3, gap 46): witnesses, and the register as the paper one reads.** Decided 2026-12-08 (board 20). Migration 0145; `witnessFor` in `src/lib/controlled.ts`.

- **A witness** sees each controlled hand-over, count and write-off: another active member here, chosen from `GET /staff/names`, named and not asked to sign in (`witnessId`). Refused: `witness_needed`, `witness_is_actor`, `witness_not_found`. A witness given where none is needed is kept.
  - **Hand-over** (`POST /dispenses/{id}/hand-over`, an optional body): needed when a line is of a controlled drug. `dispenses.witness_id`, never the one handing over (`dispenses_witness`).
  - **A count** (`POST /stock-takes/{id}/submit`): needed when a controlled drug is on the sheet. `stock_takes.witness_id`, never the submitter (`stock_takes_witness`). Its correction carries the same witness.
  - **A write-off** (`POST /stock-adjustments`): needed when a controlled drug is taken off the shelf; not for stock found. `stock_adjustments.witness_id`, never the asker, nor the one who approves it (`stock_adjustments_witness`, migration 0146; refused `witnessed_it`, 403, as `counted_it` is). A write-off asked for before its drug was made controlled has no witness, and is not approved (`became_controlled`): it is rejected, and asked again naming one.
  - Each is in the audit entry's detail.
  - **The check and the register agree.** Every write that asks whether a drug is controlled holds the ledger first (`holdControlledList`), in a mode that adding a drug to the list, or the catalogue scheduling one, waits for: prescribing (a nurse may not), preparing, handing over and taking back (a technician may not; a witness is needed), asking for and approving a write-off, and submitting a count. So a drug being added as one of these runs is controlled to the check and to what is written after it, never to one alone. A stock item's unit needs no hold: its trigger reads the list as it writes.
- **A count writes on the register.** Submitting a count with a controlled drug writes a `count` line per drug on the store's page: what was counted against what the ledger held as it was counted (`counted`, `expected`, `stock_take_id`), the quantity nought and the balance unchanged. The correction, once approved, moves the stock and writes its own line. An `AFTER UPDATE` trigger on `stock_takes` (`SECURITY DEFINER`, under the store's lock as every line is), of the drugs the register writes for: scheduled, on the facility's list, or with a page in the store. Once per drug and count (`controlled_drug_register_one_count`).
- **The read** (`GET /controlled-register`) gains, per line: a receipt's `supplier` and `supplierReference` (its delivery note or invoice); an adjustment's kind and the asker's words (`adjustment`); the `witness`'s name (a hand-over's on what it gave, not on a cancellation or a return); and a count's number, counted and expected (`count`). The web prints from it, laid out like the paper register.

**As built (PR 3, gap 46): the disposal form.** Decided 2026-12-08 (board 19). Migration 0147; `printedDisposal` in `src/lib/stock-adjustments.ts`.

- **Approving a write-off of expired or damaged stock prints a disposal form**, of any item, controlled or not: a document (`kind = 'disposal_form'`), numbered from a yearly `DSP-` series registered at onboarding and backfilled by the migration (`DSP-2026-000001`). A loss, a correction or stock found prints none.
  - It is issued with the approval, in the same update (`stock_adjustments.disposal_form_id`), because a decided adjustment never changes (0090). `stock_adjustments_disposal_form` keeps it to approved expired or damaged write-offs.
  - **It shows** the store, what it was written off as, the asker's words, who asked, who approved and the witness if any; a line per batch with the item, batch, expiry, quantity in its base unit and value; and the total value. It leaves blanks to fill by hand: the date destroyed, the method, and the pharmacist's, in-charge's and witness's signatures. The paper is what the destruction is recorded on.
  - Read at `GET /documents/{id}/pdf` by pharmacists, storekeepers, the facility admin, the finance manager and the auditor. The adjustment's answer gives `disposalFormId`, its `witnessId` and `witnessName`, and each line's `baseUnit`; the audit entry names the form's number.

**As built (PR 3, gap 46): the facility's own controlled drugs.** Decided 2026-12-08 (board 20). `facility_controlled_drugs`, migration 0144; `src/lib/controlled.ts`.

- **A pharmacist adds a drug** the national schedule leaves out (`POST /controlled-drugs`, `{ drugCode }`, behind the practising licence), and from then it is **controlled here as a scheduled drug is**: its register, who adjusts, counts, prepares, hands over and prescribes it, and its one base unit. Nobody removes it: the table is append-only, `TRUNCATE` too, so its pages never stop.
  - Refused: a drug not current in the catalogue (`drug_not_found`); one scheduled, or added already (`already_controlled`); one this facility stocks in two base units (`two_units`, raised by the trigger as `stock_items_one_unit_per_drug`). Audited `controlled_drug.added`.
  - **Its stock is brought forward** by an `AFTER INSERT` trigger (`SECURITY DEFINER`): it holds the ledger and the stock items still, refuses two units, and opens a page in each store holding the drug, with what it holds. It and the catalogue load hold them in `SHARE ROW EXCLUSIVE` mode (migration 0150; `SHARE` before), which conflicts with itself, so a load scheduling the drug as it is added waits, then finds the page: one `brought_forward` line, never two. A movement already being written commits first and is counted; one after waits, then writes on the page.
  - The register's trigger and `stock_items_one_unit_per_drug` read the list beside the schedule; the daily reconciliation treats a listed drug held in a store with no page as drift; the item import counts it in one unit.
- **`isControlled(code)`** is the one test in the app, where a scheduled drug was tested before. Row security limits the list to the facility in hand. Answers that show a drug gain `controlled` beside `controlledSchedule`: the drug search, stock items, and the pharmacy's medicines. A prescription prints "(controlled)" for a listed drug, and "(controlled, Schedule II)" for a scheduled one.
- **`GET /controlled-drugs`** (pharmacists, the facility admin, the auditor) lists the drugs controlled here: those added, with who added them and when, and those scheduled that are stocked here or have a page, each with its balance per store.

**As built (P4, slice 5): stock takes.** Decided 2026-11-16 (`ROADMAP.md` P4, slice 5; question 9). `stock_takes` and `stock_take_lines`; `src/lib/stock-takes.ts`. Numbered from a yearly `STK-` series, registered at onboarding and backfilled by migration 0096.

- **`POST /stock-takes`** opens a count of a store, or of chosen items (`stockItemIds`). Its sheet lists every batch the store holds of them. Only one count is open per store (`stock_takes_one_open_per_store`), and none opens while the store's last count waits for its correction (`correction_pending`), which would ask for the same difference twice. That is read after the new count's insert, which waits for a submission still being written, and the sheet is read after it, so a correction approved a moment before has already moved its stock.
- **`PUT /stock-takes/{id}/counts`** records counts, each stamped with when and by whom; a recount overwrites. A batch found on the shelf and not on the sheet is added. Beside each count goes, always (`stock_take_lines_counted`, migration 0102), what the ledger holds of that batch there as committed then (read committed, one grouped read and one upsert per request), so stock moving during the count doesn't skew it, and a movement still open as the shelf is counted counts as not yet happened, whenever its transaction began. The sheet is **blind**: `expected` and `difference` are null until the count is submitted.
- **`GET /stock-items/{id}/batches`** lists every batch of an item received here, by the day it arrived, the latest 100, for a count to add one its sheet does not have, such as one the ledger says is finished. It gives no quantities, so the count stays blind, and leaves out a batch reversed as typed wrong. Read by any member, as the items are.
- **`POST /stock-takes/{id}/submit`** requires every line counted (nought allowed).
  - It asks for one `correction` stock adjustment for the differences (`stock_takes.adjustment_id`), in the submitter's name, for the in-charge or the finance manager to approve: someone other than the submitter (rule 24) and than anyone whose count stands on a line of it (`counted_it`, checked in `approveStockAdjustment`). A recount replaces a line's count and its counter, so every figure approved is someone else's.
  - Each adjustment line moves by its difference, so it stays right though stock moves before approval.
  - A count with a controlled drug is submitted by a pharmacist with a pharmacy licence (`controlled_dispenser`), though nothing differs.
  - Stock gone since a line was counted, more than its correction takes off, refuses the submission (`not_enough_stock`): those lines are counted again.
- **`POST /stock-takes/{id}/cancel`** (with a reason, required by `stock_takes_lifecycle` too, migration 0098) closes an open count unmoved, though its store was retired since; such a count is not submitted.
- **Final in the database:** a count submitted or cancelled never changes, and its lines change only while it is open, for every role (`stock_takes_final`, `stock_take_lines_while_counting`). A line never changes count or batch (migration 0097), and a write to one waits for a submission or cancellation under way, then is refused (the trigger reads the count `FOR SHARE`, migration 0099).
- **Who:** storekeepers, pharmacists and pharmacy technicians count, and nurses a ward's store only. Stock readers read every store's counts; nurses read the counts of ward stores only, as a submitted count shows what its store held and they read no other store's stock (another store's count answers 404). Counts hold no patient data and are not audited when read.

**As built (P4, slice 6): alerts and the exit.** Decided 2026-11-16 (`ROADMAP.md` P4, slice 6; question 10). No table: `src/lib/stock-alerts.ts` works the alerts out from the ledger when read, so there is no nightly scan (`CLAUDE.md` §7) and nothing to dismiss.

- **`GET /stock-alerts`**, for every store or `?storeId=` for one (404 if it isn't there), answers three lists:
  - `expired`: batches past their last good day and still held, to write off;
  - `expiring`: batches within 90 days of it (`EXPIRY_WARNING_DAYS`, the window goods received warns with), earliest first, each with `daysLeft`;
  - `belowReorder`: items strictly below their store's reorder level, so a level of nought flags nothing, an item the store holds none of included. Retired stores and items are left out. Each shows `inTransit`, what has been sent to the store and not received, beside `onHand` rather than in it.
- An alert lasts while its cause does: writing a batch off (once approved), moving it or restocking clears it.
- **Who:** stock readers. The lists name no patient, so reads are not audited.
- **The exit:** `src/routes/opd-journey.test.ts` now takes a prescription through the pharmacy (prepared, paid, handed over), with every charge from its source and the money reconciling. `src/routes/pharmacy-exit.test.ts` scripts deliveries, transfers to the pharmacy and a ward, dispensing with a cancellation and a return, a write-off and a stock take. It then checks every store and batch: on hand is the sum of its movements and never below nought, each controlled-drug page balances, the daily reconciliation finds no drift, and the alerts flag the batch near its expiry and the item below its level.

---

## 9. Payers and claims

| Table | Key columns and rules |
|---|---|
| `payer_registry` | Shared reference: SHA and the private insurers, with their codes |
| `payers` | The facility's relationship with a payer: registry entry, contract reference, credit terms. Owns a payer `account` |
| `payer_schemes` | Per payer: name, SHA fund (`phc` \| `shif` \| `eccif`, verify), co-pay rule (basis points or fixed), limits, `price_list_id`, whether top-ups are allowed |
| `patient_coverages` | Patient, scheme, member number, principal or dependant (with the principal's number), valid from/to |
| `encounter_coverages` | The encounter's **billing plan**: which coverages apply, in `priority` order, each with its preauthorization |
| `eligibility_checks` | Append-only log: coverage, encounter, channel, result (eligible \| not_eligible \| unknown), external reference, `gateway_exchange_id` |
| `preauthorizations` | Encounter coverage, requested and approved amounts, approval reference, `valid_until`, lifecycle status |
| `claims` | `invoice_id` (a payer's final or supplementary invoice), `version`, `supersedes_id`, `claimed_cents` (frozen from the invoice), `approved_cents`, payer reference, channel, `status` |
| `claim_items` | Per invoice line: claimed and approved amounts, rejection reason code |
| `gateway_exchanges` | Append-only record of every external call: channel, operation, outcome, timing, and the request and response held in the database (rule 10) |
| `remittances`, `remittance_lines` | A payer's remittance advice: the `payment` it arrived as, and per claim the paid amount, disallowed amount and reason code |

- **Claim status is lifecycle only:** draft \| submitted \| queried \| adjudicated \| withdrawn \| superseded. Approved, partially approved and rejected are derived from `approved_cents` against `claimed_cents`. Paid is derived from allocations (rule 17).
- **A submitted claim is immutable.** A correction is a new version that supersedes the old one (rule 19).
- **External calls go through the outbox** (rule 18). The intent is written and committed, the call is made, and the result is recorded in a new transaction. A slow SHA endpoint must never hold the number-series or allocation locks.
- **`PayerGateway`** is one interface with two implementations planned for v1:
  - `manual`, for **private insurers**: it produces a claim pack, records the officer's submission, and imports remittances from a file or by hand.
  - `afyaconnect`, for **SHA**: eligibility, preauthorization and claims through DHA's integration platform. It is built against the sandbox in P7 and goes live only after DHA certification (`ROADMAP.md` P8). There is no manual SHA channel; SHA's provider portal is closing (`SPEC.md` §8).

  Insurer e-claims (SMART, Slade360) arrive later as further implementations.
- **The SHA → insurer → patient cascade** follows `encounter_coverages.priority`. How much of an absorbed charge a secondary payer or the patient may be billed depends on SHA's top-up and balance-billing rules: verify before P7 (`SPEC.md` §10).
- **PHC capitation** is money not tied to any invoice. Whether it applies at Level 4 is unknown, so it is not modelled. Do not guess (`SPEC.md` §4).

---

## 10. Append-only and immutable data

**Append-only** (enforced by a trigger; the app role holds `INSERT` and `SELECT` only): `audit_log`, `mpesa_transactions`, `gateway_exchanges`, `eligibility_checks`, `stock_movements`, `controlled_drug_register`, `lab_result_reviews`, `stand_in_acts`, `facility_controlled_drugs`, `bank_payment_checks`. A second trigger refuses `TRUNCATE` on each, the owner included, since row triggers do not fire for it (migration 0115; `eligibility_checks` gets its own with the table, `stand_in_acts` in migration 0141, `facility_controlled_drugs` in 0144, `bank_payment_checks` in 0159). Also `sign_in_events`, the sign-in log, which is global rather than a tenant table: Better Auth's role holds `INSERT` alone, the app role nothing, and Brixa support exports it on the owner connection.

**Immutable once finalised** (a trigger refuses updates to frozen columns; corrections are a credit note, a new version or an addendum):

- issued documents (§6.2): voidable once, never edited or deleted
- finalised invoices and their lines
- submitted claims and their items
- signed clinical notes and discharge summaries
- verified lab results
- dispenses

**Reversal only:** payments, allocations, charges, refunds and invoice adjustments may change only their reversal or cancellation columns. Every other column is frozen from the moment the row is written.

The school SaaS's `mpesa_transactions_immutable()` and `report_cards_snapshot_frozen()` triggers are the pattern.

---

## 11. Open questions

- Confirm the assumptions in §2 (IP number at first admission, padding default, prefix changes, `sex` options, bed-day rule).
- Should a facility be blocked from changing its prefix after patients exist, or is a warning enough?
- Do staff need to look patients up by number without the prefix (e.g. typing `42` for `OP0042`)?
- SHA package structure, top-up rules and fund-level remittances shape §7.2, §7.3 and §9. Verify before P7; the account and charge-assignment structures they depend on are built earlier, in P2.
- Whether any payer requires numbered interim invoices for long admissions.
