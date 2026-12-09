-- The cashier's takings (gap 34): each record found by its Kenyan day, and reading them audited.
CREATE INDEX "cashier_shifts_opened_index" ON "cashier_shifts" USING btree ("facility_id","opened_at");--> statement-breakpoint
CREATE INDEX "invoice_adjustments_approved_index" ON "invoice_adjustments" USING btree ("facility_id","decided_at") WHERE "invoice_adjustments"."status" = 'approved';--> statement-breakpoint
CREATE INDEX "payments_received_index" ON "payments" USING btree ("facility_id","received_at");--> statement-breakpoint
CREATE INDEX "refunds_paid_index" ON "refunds" USING btree ("facility_id","paid_at") WHERE "refunds"."paid_at" IS NOT NULL;--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES ('report.takings_viewed');
