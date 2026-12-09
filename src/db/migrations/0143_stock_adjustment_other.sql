ALTER TABLE "stock_adjustments" DROP CONSTRAINT "stock_adjustments_kind_known";--> statement-breakpoint
ALTER TABLE "stock_adjustments" DROP CONSTRAINT "stock_adjustments_reason_present";--> statement-breakpoint
ALTER TABLE "stock_adjustments" ALTER COLUMN "reason" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_kind_known" CHECK ("stock_adjustments"."kind" IN ('expired', 'damaged', 'lost', 'found', 'correction', 'other'));--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_reason_present" CHECK (("stock_adjustments"."reason" IS NULL OR length(btrim("stock_adjustments"."reason")) > 0) AND ("stock_adjustments"."kind" <> 'other' OR "stock_adjustments"."reason" IS NOT NULL));