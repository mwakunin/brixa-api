ALTER TABLE "clinical_notes" DROP CONSTRAINT "clinical_notes_sensitive_category_known";--> statement-breakpoint
ALTER TABLE "lab_tests" DROP CONSTRAINT "lab_tests_sensitive_category_known";--> statement-breakpoint
ALTER TABLE "memberships" DROP CONSTRAINT "memberships_sensitive_categories_known";--> statement-breakpoint
ALTER TABLE "sensitive_drugs" DROP CONSTRAINT "sensitive_drugs_category_known";--> statement-breakpoint
ALTER TABLE "service_points" DROP CONSTRAINT "service_points_sensitive_category_known";--> statement-breakpoint
ALTER TABLE "break_glass_grants" ADD COLUMN "encounter_id" uuid;--> statement-breakpoint
ALTER TABLE "break_glass_grants" ADD COLUMN "patient_locked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "record_lock" text;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "record_lock_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "record_lock_set_by" uuid;--> statement-breakpoint
ALTER TABLE "break_glass_grants" ADD CONSTRAINT "break_glass_grants_encounter_fk" FOREIGN KEY ("facility_id","encounter_id") REFERENCES "public"."encounters"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_record_lock_set_by_fk" FOREIGN KEY ("facility_id","record_lock_set_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_notes" ADD CONSTRAINT "clinical_notes_sensitive_category_known" CHECK ("clinical_notes"."sensitive_category" IN ('hiv', 'mental_health', 'gbv', 'reproductive_health'));--> statement-breakpoint
ALTER TABLE "lab_tests" ADD CONSTRAINT "lab_tests_sensitive_category_known" CHECK ("lab_tests"."sensitive_category" IN ('hiv', 'mental_health', 'gbv', 'reproductive_health'));--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_sensitive_categories_known" CHECK ("memberships"."sensitive_categories" <@ ARRAY['hiv', 'mental_health', 'gbv', 'reproductive_health']::text[]);--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_record_lock_recorded" CHECK (num_nonnulls("patients"."record_lock", "patients"."record_lock_set_at", "patients"."record_lock_set_by") IN (0, 3));--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_record_lock_known" CHECK ("patients"."record_lock" IN ('staff', 'relative', 'known_person'));--> statement-breakpoint
ALTER TABLE "sensitive_drugs" ADD CONSTRAINT "sensitive_drugs_category_known" CHECK ("sensitive_drugs"."category" IN ('hiv', 'mental_health', 'gbv', 'reproductive_health'));--> statement-breakpoint
ALTER TABLE "service_points" ADD CONSTRAINT "service_points_sensitive_category_known" CHECK ("service_points"."sensitive_category" IN ('hiv', 'mental_health', 'gbv', 'reproductive_health'));--> statement-breakpoint
-- The facility admin locks and unlocks a whole record (gap 41 of the second
-- staff walkthrough, 2026-12-04), audited with the reason.
GRANT UPDATE ("record_lock", "record_lock_set_at", "record_lock_set_by") ON "patients" TO hospital_app;--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('patient.record_locked'),
  ('patient.record_unlocked');
