-- A member's access ends when they leave (decided 2026-12-01): audited.

INSERT INTO "audit_actions" ("action") VALUES
  ('membership.ended');
