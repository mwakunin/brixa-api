CREATE TABLE "stand_in_acts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"stand_in_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"acted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stand_in_acts_entity_type_known" CHECK ("stand_in_acts"."entity_type" IN ('invoice_adjustment', 'adjustment_reversal', 'refund', 'payment_reversal', 'price_change', 'stock_adjustment', 'break_glass'))
);
--> statement-breakpoint
CREATE TABLE "stand_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"membership_id" uuid NOT NULL,
	"for_role" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"named_by" uuid NOT NULL,
	"named_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" uuid,
	CONSTRAINT "stand_ins_facility_id_id_key" UNIQUE("facility_id","id"),
	CONSTRAINT "stand_ins_for_role_known" CHECK ("stand_ins"."for_role" IN ('finance_manager', 'facility_admin')),
	CONSTRAINT "stand_ins_days" CHECK ("stand_ins"."ends_on" >= "stand_ins"."starts_on" AND "stand_ins"."ends_on" - "stand_ins"."starts_on" <= 30),
	CONSTRAINT "stand_ins_not_own" CHECK ("stand_ins"."membership_id" <> "stand_ins"."named_by"),
	CONSTRAINT "stand_ins_ended" CHECK (("stand_ins"."ended_at" IS NULL) = ("stand_ins"."ended_by" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_stand_in_fk" FOREIGN KEY ("facility_id","stand_in_id") REFERENCES "public"."stand_ins"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_ins" ADD CONSTRAINT "stand_ins_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_ins" ADD CONSTRAINT "stand_ins_membership_fk" FOREIGN KEY ("facility_id","membership_id") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_ins" ADD CONSTRAINT "stand_ins_named_by_fk" FOREIGN KEY ("facility_id","named_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_ins" ADD CONSTRAINT "stand_ins_ended_by_fk" FOREIGN KEY ("facility_id","ended_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_entity_key" ON "stand_in_acts" USING btree ("entity_id");--> statement-breakpoint
CREATE INDEX "stand_ins_membership_idx" ON "stand_ins" USING btree ("facility_id","membership_id","ends_on");--> statement-breakpoint

-- Stand-ins (gap 47): row-level security, privileges, and their lifecycle.
-- A stand-in is named, and may be ended early, once; it is never edited or
-- removed. What a stand-in decided is written with the decision and stands.
ALTER TABLE "stand_ins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stand_ins" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stand_ins"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "stand_ins" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("ended_at", "ended_by") ON "stand_ins" TO hospital_app;
--> statement-breakpoint
CREATE FUNCTION stand_ins_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a stand-in is never removed: it is ended'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'a stand-in is named before it is ended'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'an ended stand-in cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'ended_at' - 'ended_by') IS DISTINCT FROM (to_jsonb(OLD) - 'ended_at' - 'ended_by') THEN
    RAISE EXCEPTION 'a stand-in is ended, never edited'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER stand_ins_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "stand_ins"
  FOR EACH ROW EXECUTE FUNCTION stand_ins_lifecycle();
--> statement-breakpoint
ALTER TABLE "stand_in_acts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stand_in_acts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "stand_in_acts"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "stand_in_acts" TO hospital_app;
--> statement-breakpoint
CREATE FUNCTION stand_in_acts_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'what a stand-in decided stands: it is never changed or removed'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER stand_in_acts_append_only
  BEFORE UPDATE OR DELETE ON "stand_in_acts"
  FOR EACH ROW EXECUTE FUNCTION stand_in_acts_append_only();
--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('stand_in.named'),
  ('stand_in.ended'),
  ('approval.listed');
