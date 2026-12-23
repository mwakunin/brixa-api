ALTER TABLE "cashier_shifts" DROP CONSTRAINT "cashier_shifts_closing";--> statement-breakpoint
ALTER TABLE "cashier_shifts" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
ALTER TABLE "cashier_shifts" ADD CONSTRAINT "cashier_shifts_closed_by_fk" FOREIGN KEY ("facility_id","closed_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Until now only its cashier closed a shift. A closed shift never changes, so
-- its trigger is held off for this one backfill, as in 0131.
ALTER TABLE "cashier_shifts" DISABLE TRIGGER "cashier_shifts_close_once";--> statement-breakpoint
UPDATE "cashier_shifts" SET "closed_by" = "cashier_id" WHERE "closed_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "cashier_shifts" ENABLE TRIGGER "cashier_shifts_close_once";--> statement-breakpoint
ALTER TABLE "cashier_shifts" ADD CONSTRAINT "cashier_shifts_closing" CHECK (("cashier_shifts"."closed_at" IS NULL AND "cashier_shifts"."declared_cash_cents" IS NULL AND "cashier_shifts"."closed_by" IS NULL)
      OR ("cashier_shifts"."closed_at" IS NOT NULL AND "cashier_shifts"."declared_cash_cents" IS NOT NULL AND "cashier_shifts"."declared_cash_cents" >= 0 AND "cashier_shifts"."declared_cash_cents" % 100 = 0
        AND "cashier_shifts"."closed_by" IS NOT NULL));--> statement-breakpoint
GRANT UPDATE ("closed_by") ON "cashier_shifts" TO hospital_app;
