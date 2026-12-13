-- An ID number typed wrong is corrected in place, as a patient's details and
-- contacts are (web board 12, 2026-12-14): its type and number change, each
-- correction audited with the old and new values. Whose it is, who added it
-- and when never change, and an ID number is never deleted.
GRANT UPDATE ("type", "value") ON "patient_identifiers" TO hospital_app;
--> statement-breakpoint

INSERT INTO "audit_actions" ("action") VALUES
  ('patient.identifier_corrected');
