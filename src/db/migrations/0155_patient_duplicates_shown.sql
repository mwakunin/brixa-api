-- A duplicate warning names patients already on file (at registration, and
-- when an ID number is added or corrected): who was shown them is recorded,
-- as a search is (rule 9), in a transaction of its own, since the request's
-- rolls back with its 409.
INSERT INTO "audit_actions" ("action") VALUES
  ('patient.duplicates_shown');
