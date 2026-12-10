-- The lab opens a specimen with its results in full, to correct one once the
-- worklist no longer shows it (gap 55, 2026-12-10): each opening is audited.

INSERT INTO "audit_actions" ("action") VALUES
  ('lab.specimen_viewed');
