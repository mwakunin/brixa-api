-- One page per drug and store, whoever opens it (brixa-api #56 review).
-- A drug's stock is brought into the register by two writers: the catalogue
-- load scheduling it (lib/drug-catalogue-load.ts) and a pharmacist adding it
-- to the facility's list (0144). Both held the ledger and the stock items in
-- SHARE mode, which does not conflict with itself, so each could miss the
-- other's page, not yet committed, and both bring it forward. SHARE ROW
-- EXCLUSIVE holds movements still as SHARE did, and conflicts with itself: the
-- second writer waits for the first, then finds its page.
CREATE OR REPLACE FUNCTION facility_controlled_drug_added() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  LOCK TABLE stock_movements, stock_items IN SHARE ROW EXCLUSIVE MODE;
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
