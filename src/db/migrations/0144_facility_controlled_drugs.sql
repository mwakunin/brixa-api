CREATE TABLE "facility_controlled_drugs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"drug_code" text NOT NULL,
	"added_by" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facility_controlled_drugs_drug_key" UNIQUE("facility_id","drug_code")
);
--> statement-breakpoint
ALTER TABLE "facility_controlled_drugs" ADD CONSTRAINT "facility_controlled_drugs_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_controlled_drugs" ADD CONSTRAINT "facility_controlled_drugs_drug_fk" FOREIGN KEY ("drug_code") REFERENCES "public"."drug_catalogue"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_controlled_drugs" ADD CONSTRAINT "facility_controlled_drugs_added_by_fk" FOREIGN KEY ("facility_id","added_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;;--> statement-breakpoint
ALTER TABLE "facility_controlled_drugs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "facility_controlled_drugs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "facility_controlled_drugs"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "facility_controlled_drugs" TO hospital_app;
--> statement-breakpoint
-- Added, never removed (gap 46, board 20): for every role, the owner included.
CREATE FUNCTION facility_controlled_drugs_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'a drug added to the controlled list stays on it: it is never changed or removed'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER facility_controlled_drugs_append_only
  BEFORE UPDATE OR DELETE ON "facility_controlled_drugs"
  FOR EACH ROW EXECUTE FUNCTION facility_controlled_drugs_append_only();
--> statement-breakpoint
CREATE TRIGGER facility_controlled_drugs_no_truncate
  BEFORE TRUNCATE ON "facility_controlled_drugs"
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();
--> statement-breakpoint
-- Adding a drug brings what each store holds of it into the register, as the
-- catalogue does for a drug it schedules (lib/drug-catalogue-load.ts). The
-- ledger and the stock items are held still until the addition commits: a
-- movement still being written commits first and is counted, and a later one
-- finds the drug controlled and is written after it. Refused, as the stock
-- items' own trigger would refuse it, for a drug counted here in two units.
-- Definer, since the app role only reads the register.
CREATE FUNCTION facility_controlled_drug_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  LOCK TABLE stock_movements, stock_items IN SHARE MODE;
  IF EXISTS (
    SELECT 1 FROM stock_items s
    WHERE s.facility_id = NEW.facility_id AND s.drug_code = NEW.drug_code
    HAVING count(DISTINCT s.base_unit) > 1
  ) THEN
    RAISE EXCEPTION 'every stock item of a drug on the controlled-drug register is counted in one base unit'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_items_one_unit_per_drug';
  END IF;
  INSERT INTO controlled_drug_register (facility_id, store_id, drug_code, kind, quantity, balance, recorded_at)
  SELECT m.facility_id, m.store_id, si.drug_code, 'brought_forward', sum(m.quantity), sum(m.quantity), clock_timestamp()
  FROM stock_movements m
  JOIN stock_batches b ON b.id = m.batch_id
  JOIN stock_items si ON si.id = b.stock_item_id
  WHERE m.facility_id = NEW.facility_id AND si.drug_code = NEW.drug_code
    AND NOT EXISTS (
      SELECT 1 FROM controlled_drug_register r
      WHERE r.facility_id = m.facility_id AND r.store_id = m.store_id AND r.drug_code = si.drug_code
    )
  GROUP BY m.facility_id, m.store_id, si.drug_code
  HAVING sum(m.quantity) <> 0;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER facility_controlled_drugs_bring_forward
  AFTER INSERT ON "facility_controlled_drugs"
  FOR EACH ROW EXECUTE FUNCTION facility_controlled_drug_added();
--> statement-breakpoint
-- The register writes a movement of a drug the facility added, as of one scheduled (0104 otherwise).
CREATE OR REPLACE FUNCTION controlled_drug_register_write() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  drug text;
  schedule text;
  last_balance integer;
  patient uuid;
  prescriber uuid;
  prescriber_licence text;
  recorder_licence text;
BEGIN
  SELECT si.drug_code, dc.controlled_schedule INTO drug, schedule
  FROM stock_batches b
  JOIN stock_items si ON si.id = b.stock_item_id
  JOIN drug_catalogue dc ON dc.code = si.drug_code
  WHERE b.id = NEW.batch_id AND b.facility_id = NEW.facility_id;
  IF drug IS NULL THEN
    RETURN NULL;
  END IF;
  IF schedule IS NULL AND NOT EXISTS (
    SELECT 1 FROM facility_controlled_drugs f
    WHERE f.facility_id = NEW.facility_id AND f.drug_code = drug
  ) AND NOT EXISTS (
    SELECT 1 FROM controlled_drug_register r
    WHERE r.facility_id = NEW.facility_id AND r.store_id = NEW.store_id AND r.drug_code = drug
  ) THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('controlled_register:' || NEW.facility_id || ':' || NEW.store_id, 0));

  SELECT r.balance INTO last_balance
  FROM controlled_drug_register r
  WHERE r.facility_id = NEW.facility_id AND r.store_id = NEW.store_id AND r.drug_code = drug
  ORDER BY r.entry DESC
  LIMIT 1;

  IF NEW.dispense_line_id IS NOT NULL THEN
    SELECT e.patient_id, o.ordered_by, pm.licence_number INTO patient, prescriber, prescriber_licence
    FROM dispense_lines l
    JOIN dispenses d ON d.id = l.dispense_id
    JOIN encounters e ON e.id = d.encounter_id
    JOIN orders o ON o.id = d.order_id
    LEFT JOIN memberships pm ON pm.id = o.ordered_by
    WHERE l.id = NEW.dispense_line_id AND l.facility_id = NEW.facility_id;
  END IF;
  SELECT m.licence_number INTO recorder_licence FROM memberships m WHERE m.id = NEW.recorded_by AND m.facility_id = NEW.facility_id;

  INSERT INTO controlled_drug_register (
    facility_id, store_id, drug_code, movement_id, batch_id, kind, quantity, balance,
    patient_id, prescribed_by, prescriber_licence, recorded_by, recorder_licence, recorded_at
  ) VALUES (
    NEW.facility_id, NEW.store_id, drug, NEW.id, NEW.batch_id, NEW.kind, NEW.quantity, coalesce(last_balance, 0) + NEW.quantity,
    patient, prescriber, prescriber_licence, NEW.recorded_by, recorder_licence, clock_timestamp()
  );
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- And holds it to one unit, as a scheduled drug (0103 otherwise).
CREATE OR REPLACE FUNCTION stock_items_one_unit_per_drug() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW."drug_code" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drug_catalogue" d WHERE d."code" = NEW."drug_code" AND d."controlled_schedule" IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM "facility_controlled_drugs" f WHERE f."facility_id" = NEW."facility_id" AND f."drug_code" = NEW."drug_code")
     AND NOT EXISTS (SELECT 1 FROM "controlled_drug_register" r WHERE r."facility_id" = NEW."facility_id" AND r."drug_code" = NEW."drug_code") THEN
    RETURN NEW;
  END IF;
  -- Two items of one drug set up at once would each miss the other: one at a time, per drug.
  PERFORM pg_advisory_xact_lock(hashtextextended('stock_items_drug:' || NEW."facility_id"::text || ':' || NEW."drug_code", 0));
  IF EXISTS (
    SELECT 1 FROM "stock_items" s
    WHERE s."facility_id" = NEW."facility_id" AND s."drug_code" = NEW."drug_code" AND s."base_unit" <> NEW."base_unit" AND s."id" <> NEW."id"
  ) THEN
    RAISE EXCEPTION 'every stock item of a drug on the controlled-drug register is counted in one base unit'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_items_one_unit_per_drug';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES ('controlled_drug.added');
