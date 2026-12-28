CREATE TABLE "bank_payment_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"checked_by" uuid NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_payment_checks_outcome_known" CHECK ("bank_payment_checks"."outcome" IN ('found', 'not_found'))
);
--> statement-breakpoint
CREATE TABLE "payment_reference_allowances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"allowed_by" uuid NOT NULL,
	"allowed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_by_payment_id" uuid,
	CONSTRAINT "payment_reference_allowances_reason" CHECK (length(btrim("payment_reference_allowances"."reason")) > 0),
	CONSTRAINT "payment_reference_allowances_another" CHECK ("payment_reference_allowances"."used_by_payment_id" IS NULL OR "payment_reference_allowances"."used_by_payment_id" <> "payment_reference_allowances"."payment_id")
);
--> statement-breakpoint
ALTER TABLE "bank_payment_checks" ADD CONSTRAINT "bank_payment_checks_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_payment_checks" ADD CONSTRAINT "bank_payment_checks_payment_fk" FOREIGN KEY ("facility_id","payment_id") REFERENCES "public"."payments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_payment_checks" ADD CONSTRAINT "bank_payment_checks_checked_by_fk" FOREIGN KEY ("facility_id","checked_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reference_allowances" ADD CONSTRAINT "payment_reference_allowances_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reference_allowances" ADD CONSTRAINT "payment_reference_allowances_payment_fk" FOREIGN KEY ("facility_id","payment_id") REFERENCES "public"."payments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reference_allowances" ADD CONSTRAINT "payment_reference_allowances_used_by_fk" FOREIGN KEY ("facility_id","used_by_payment_id") REFERENCES "public"."payments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reference_allowances" ADD CONSTRAINT "payment_reference_allowances_allowed_by_fk" FOREIGN KEY ("facility_id","allowed_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_payment_checks_payment_index" ON "bank_payment_checks" USING btree ("payment_id","checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_reference_allowances_used_by_key" ON "payment_reference_allowances" USING btree ("used_by_payment_id");--> statement-breakpoint
CREATE INDEX "payment_reference_allowances_payment_index" ON "payment_reference_allowances" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "payments_reference_index" ON "payments" USING btree ("facility_id",upper(replace("reference", ' ', '')));--> statement-breakpoint

-- Bank transfers' codes and the bank's statement: row-level security,
-- privileges, and what may change.
ALTER TABLE "payment_reference_allowances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_reference_allowances" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payment_reference_allowances"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "payment_reference_allowances" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("used_by_payment_id") ON "payment_reference_allowances" TO hospital_app;
--> statement-breakpoint
CREATE FUNCTION payment_reference_allowances_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a code allowed once more is never removed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_by_payment_id IS NOT NULL THEN
      RAISE EXCEPTION 'a code is allowed once more before it is used'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.used_by_payment_id IS NOT NULL
    OR (to_jsonb(NEW) - 'used_by_payment_id') IS DISTINCT FROM (to_jsonb(OLD) - 'used_by_payment_id') THEN
    RAISE EXCEPTION 'a code allowed once more is used once, never edited'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- Never by whoever allowed it (rule 24).
  IF EXISTS (
    SELECT 1 FROM "payments"
    WHERE "facility_id" = NEW.facility_id AND "id" = NEW.used_by_payment_id AND "received_by" = NEW.allowed_by
  ) THEN
    RAISE EXCEPTION 'whoever allowed a code once more does not take the payment'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payment_reference_allowances_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "payment_reference_allowances"
  FOR EACH ROW EXECUTE FUNCTION payment_reference_allowances_lifecycle();
--> statement-breakpoint
ALTER TABLE "bank_payment_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_payment_checks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_payment_checks"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "bank_payment_checks" TO hospital_app;
--> statement-breakpoint
CREATE FUNCTION bank_payment_checks_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'what was found on the bank''s statement is marked again, never changed or removed'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER bank_payment_checks_append_only
  BEFORE UPDATE OR DELETE ON "bank_payment_checks"
  FOR EACH ROW EXECUTE FUNCTION bank_payment_checks_append_only();
--> statement-breakpoint
CREATE TRIGGER bank_payment_checks_no_truncate
  BEFORE TRUNCATE ON "bank_payment_checks"
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();
--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('payment.reference_allowed'),
  ('payment.bank_checked'),
  ('payment.bank_payments_listed');
