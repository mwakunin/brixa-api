-- The paper register's patient list, loaded once at go-live (gap 51): an imported patient is marked
-- `imported_at`, and only one may say its ID or phone was `not_recorded`. The app role never updates the mark.
ALTER TABLE "patients" DROP CONSTRAINT "patients_no_phone_reason_known";--> statement-breakpoint
ALTER TABLE "patients" DROP CONSTRAINT "patients_no_id_reason_known";--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_not_recorded_imported" CHECK (("patients"."no_phone_reason" IS DISTINCT FROM 'not_recorded' AND "patients"."no_id_reason" IS DISTINCT FROM 'not_recorded') OR "patients"."imported_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_no_phone_reason_known" CHECK ("patients"."no_phone_reason" IN ('no_phone', 'unidentified', 'not_recorded'));--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_no_id_reason_known" CHECK ("patients"."no_id_reason" IN ('none_held', 'not_carried', 'unidentified', 'not_recorded'));--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES ('patients.imported');
