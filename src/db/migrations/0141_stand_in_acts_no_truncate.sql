-- What a stand-in decided (0139) is append-only, and its row trigger does not
-- fire for TRUNCATE, so it refuses one too, as the other append-only records
-- do (0115). The test harness turns this off around its own TRUNCATE.
CREATE TRIGGER stand_in_acts_no_truncate
  BEFORE TRUNCATE ON "stand_in_acts"
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();
