ALTER TABLE "controlled_drug_register" DROP CONSTRAINT "controlled_drug_register_kind_known";--> statement-breakpoint
ALTER TABLE "controlled_drug_register" DROP CONSTRAINT "controlled_drug_register_source";--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD COLUMN "stock_take_id" uuid;--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD COLUMN "counted" integer;--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD COLUMN "expected" integer;--> statement-breakpoint
ALTER TABLE "dispenses" ADD COLUMN "witness_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD COLUMN "witness_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_takes" ADD COLUMN "witness_id" uuid;--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD CONSTRAINT "controlled_drug_register_stock_take_fk" FOREIGN KEY ("facility_id","stock_take_id") REFERENCES "public"."stock_takes"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispenses" ADD CONSTRAINT "dispenses_witness_fk" FOREIGN KEY ("facility_id","witness_id") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_witness_fk" FOREIGN KEY ("facility_id","witness_id") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_takes" ADD CONSTRAINT "stock_takes_witness_fk" FOREIGN KEY ("facility_id","witness_id") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "controlled_drug_register_one_count" ON "controlled_drug_register" USING btree ("stock_take_id","drug_code") WHERE "controlled_drug_register"."kind" = 'count';--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD CONSTRAINT "controlled_drug_register_count" CHECK (num_nonnulls("controlled_drug_register"."stock_take_id", "controlled_drug_register"."counted", "controlled_drug_register"."expected") = CASE WHEN "controlled_drug_register"."kind" = 'count' THEN 3 ELSE 0 END
      AND ("controlled_drug_register"."kind" <> 'count' OR ("controlled_drug_register"."quantity" = 0 AND "controlled_drug_register"."counted" >= 0 AND "controlled_drug_register"."expected" >= 0)));--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD CONSTRAINT "controlled_drug_register_kind_known" CHECK ("controlled_drug_register"."kind" IN ('brought_forward', 'receipt', 'receipt_reversed', 'transfer_out', 'transfer_in', 'dispense', 'dispense_cancelled', 'dispense_returned', 'adjustment', 'count'));--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD CONSTRAINT "controlled_drug_register_source" CHECK (("controlled_drug_register"."kind" IN ('brought_forward', 'count')) = ("controlled_drug_register"."movement_id" IS NULL));--> statement-breakpoint
ALTER TABLE "dispenses" ADD CONSTRAINT "dispenses_witness" CHECK ("dispenses"."witness_id" IS NULL OR ("dispenses"."status" = 'handed_over' AND "dispenses"."witness_id" <> "dispenses"."handed_over_by"));--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_witness" CHECK ("stock_adjustments"."witness_id" IS NULL OR "stock_adjustments"."witness_id" <> "stock_adjustments"."requested_by");--> statement-breakpoint
ALTER TABLE "stock_takes" ADD CONSTRAINT "stock_takes_witness" CHECK ("stock_takes"."witness_id" IS NULL OR ("stock_takes"."status" = 'submitted' AND "stock_takes"."witness_id" <> "stock_takes"."submitted_by"));--> statement-breakpoint
-- The witness is named as the hand-over and the count are recorded (gap 46); a write-off's comes with its insert.
GRANT UPDATE ("witness_id") ON "dispenses", "stock_takes" TO hospital_app;
--> statement-breakpoint
-- A count with a controlled drug writes, as it is submitted, a line per drug on the store's register:
-- what was counted against what the ledger held as it was counted, the balance unchanged (board 20).
-- The correction, once approved, moves the stock and writes its own lines. Under the store's lock, as
-- every line is (0104), and of the drugs the register writes for a movement: scheduled, on the
-- facility's list, or with a page in the store.
CREATE FUNCTION controlled_drug_register_count() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  page record;
  last_balance integer;
  recorder_licence text;
BEGIN
  SELECT m.licence_number INTO recorder_licence FROM memberships m WHERE m.id = NEW.submitted_by AND m.facility_id = NEW.facility_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('controlled_register:' || NEW.facility_id || ':' || NEW.store_id, 0));
  FOR page IN
    SELECT si.drug_code, sum(l.counted_quantity)::integer AS counted, sum(l.expected_quantity)::integer AS expected
    FROM stock_take_lines l
    JOIN stock_batches b ON b.id = l.batch_id
    JOIN stock_items si ON si.id = b.stock_item_id
    JOIN drug_catalogue dc ON dc.code = si.drug_code
    WHERE l.stock_take_id = NEW.id AND l.facility_id = NEW.facility_id
      AND (dc.controlled_schedule IS NOT NULL
        OR EXISTS (SELECT 1 FROM facility_controlled_drugs f WHERE f.facility_id = NEW.facility_id AND f.drug_code = si.drug_code)
        OR EXISTS (SELECT 1 FROM controlled_drug_register r WHERE r.facility_id = NEW.facility_id AND r.store_id = NEW.store_id AND r.drug_code = si.drug_code))
    GROUP BY si.drug_code
    ORDER BY si.drug_code
  LOOP
    SELECT r.balance INTO last_balance
    FROM controlled_drug_register r
    WHERE r.facility_id = NEW.facility_id AND r.store_id = NEW.store_id AND r.drug_code = page.drug_code
    ORDER BY r.entry DESC
    LIMIT 1;
    INSERT INTO controlled_drug_register (
      facility_id, store_id, drug_code, stock_take_id, kind, quantity, balance, counted, expected,
      recorded_by, recorder_licence, recorded_at
    ) VALUES (
      NEW.facility_id, NEW.store_id, page.drug_code, NEW.id, 'count', 0, coalesce(last_balance, 0), page.counted, page.expected,
      NEW.submitted_by, recorder_licence, clock_timestamp()
    );
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER stock_takes_register_count
  AFTER UPDATE OF "status" ON "stock_takes"
  FOR EACH ROW WHEN (OLD."status" = 'counting' AND NEW."status" = 'submitted')
  EXECUTE FUNCTION controlled_drug_register_count();
