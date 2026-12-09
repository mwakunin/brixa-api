-- An approved write-off of expired or damaged stock prints a disposal form (gap 46, board 19):
-- numbered from a yearly DSP- series, set with the approval, so a decided adjustment never changes (0090).
ALTER TABLE "documents" DROP CONSTRAINT "documents_kind_known";--> statement-breakpoint
ALTER TABLE "number_series" DROP CONSTRAINT "number_series_kind_known";--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD COLUMN "disposal_form_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_disposal_form_fk" FOREIGN KEY ("facility_id","disposal_form_id") REFERENCES "public"."documents"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_kind_known" CHECK ("documents"."kind" IN ('receipt', 'invoice', 'credit_note', 'refund', 'prescription', 'lab_report', 'disposal_form'));--> statement-breakpoint
ALTER TABLE "number_series" ADD CONSTRAINT "number_series_kind_known" CHECK ("number_series"."kind" IN ('outpatient', 'inpatient', 'admission', 'receipt', 'invoice', 'credit_note', 'refund', 'prescription', 'lab_accession', 'lab_report', 'goods_received', 'stock_transfer', 'stock_take', 'disposal_form'));--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_disposal_form" CHECK ("stock_adjustments"."disposal_form_id" IS NULL OR ("stock_adjustments"."status" = 'approved' AND "stock_adjustments"."kind" IN ('expired', 'damaged')));--> statement-breakpoint
GRANT UPDATE ("disposal_form_id") ON "stock_adjustments" TO hospital_app;
--> statement-breakpoint
-- Every facility onboarded before gets the series, as onboarding gives it now (STOCK_SERIES).
INSERT INTO "number_series" ("facility_id", "kind", "prefix", "padding", "reset_period")
SELECT f."id", 'disposal_form', 'DSP-', 6, 'yearly'
FROM "facilities" f
ON CONFLICT ("facility_id", "kind") DO NOTHING;
