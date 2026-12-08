-- The lab finds a specimen from any day, to correct its result (gap 30 of
-- the second staff walkthrough, 2026-12-03): each search is audited.

INSERT INTO "audit_actions" ("action") VALUES
  ('lab.specimens_searched');
