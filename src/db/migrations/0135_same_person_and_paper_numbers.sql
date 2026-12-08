ALTER TABLE "facilities" ADD COLUMN "paper_number_prefix" text DEFAULT 'PO' NOT NULL;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "residence" text;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "same_as_patient_id" uuid;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "same_as_marked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "same_as_marked_by" uuid;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_same_as_fk" FOREIGN KEY ("facility_id","same_as_patient_id") REFERENCES "public"."patients"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_same_as_marked_by_fk" FOREIGN KEY ("facility_id","same_as_marked_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "patients_same_as_index" ON "patients" USING btree ("same_as_patient_id") WHERE "patients"."same_as_patient_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD CONSTRAINT "facilities_paper_number_prefix_shape" CHECK ("facilities"."paper_number_prefix" ~ '^[A-Za-z0-9/-]{1,12}$');--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_residence_length" CHECK ("patients"."residence" IS NULL OR char_length("patients"."residence") BETWEEN 1 AND 100);--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_same_as_recorded" CHECK (num_nonnulls("patients"."same_as_patient_id", "patients"."same_as_marked_at", "patients"."same_as_marked_by") IN (0, 3));--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_same_as_another" CHECK ("patients"."same_as_patient_id" IS DISTINCT FROM "patients"."id");--> statement-breakpoint
-- Where a patient lives is corrected like the rest of their details (gap 53);
-- a record registered twice is marked as the same person as the one kept, and
-- the mark undone, by front-desk staff (gap 42). Both audited.
GRANT UPDATE ("residence", "same_as_patient_id", "same_as_marked_at", "same_as_marked_by") ON "patients" TO hospital_app;--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('patient.marked_same_person'),
  ('patient.same_person_undone'),
  ('patient.same_person_listed');--> statement-breakpoint
-- A paper number is read by its prefix's letters and digits alone, so an OP
-- or IP prefix that begins PO, or that PO begins, could give one number to
-- two patients (onboarding refuses such a pair from now on). If a facility
-- has one already, stop here and name it: which prefix changes is a
-- person's decision, so nothing is changed by itself.
DO $$
DECLARE
  overlapping text;
BEGIN
  SELECT string_agg(DISTINCT format('%s (%s prefix %s)', f.name, s.kind, s.prefix), ', ') INTO overlapping
  FROM "facilities" f
  JOIN "number_series" s ON s.facility_id = f.id AND s.kind IN ('outpatient', 'inpatient')
  CROSS JOIN LATERAL (SELECT upper(regexp_replace(s.prefix, '[^A-Za-z0-9]', '', 'g')) AS core) c
  WHERE starts_with(c.core, f.paper_number_prefix) OR starts_with(f.paper_number_prefix, c.core);
  IF overlapping IS NOT NULL THEN
    RAISE EXCEPTION 'OP or IP prefixes that overlap the paper numbers'' prefix PO: %', overlapping
      USING HINT = 'Give each such series a prefix PO neither begins nor is begun by, then run this migration again.';
  END IF;
END;
$$;
