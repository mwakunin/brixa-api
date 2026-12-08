-- Finding a payment (gap 35): each search is audited with its query, as a
-- patient search is.
INSERT INTO "audit_actions" ("action") VALUES ('payment.searched');
