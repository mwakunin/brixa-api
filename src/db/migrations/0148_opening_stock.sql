-- Opening stock (gap 33): what each store held when the system began, loaded once from a counted
-- sheet, as an `opening` goods-received note whose lines go on the shelf by `opening_balance` movements.
ALTER TABLE "controlled_drug_register" DROP CONSTRAINT "controlled_drug_register_kind_known";--> statement-breakpoint
ALTER TABLE "goods_received" DROP CONSTRAINT "goods_received_checked";--> statement-breakpoint
ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_kind_known";--> statement-breakpoint
ALTER TABLE "stock_movements" DROP CONSTRAINT "stock_movements_shape";--> statement-breakpoint
DROP INDEX "stock_movements_one_receipt";--> statement-breakpoint
ALTER TABLE "goods_received" ALTER COLUMN "supplier" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "goods_received" ADD COLUMN "kind" text DEFAULT 'delivery' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "goods_received_one_opening" ON "goods_received" USING btree ("facility_id","store_id") WHERE "goods_received"."kind" = 'opening';--> statement-breakpoint
CREATE UNIQUE INDEX "stock_movements_one_receipt" ON "stock_movements" USING btree ("batch_id") WHERE "stock_movements"."kind" IN ('receipt', 'opening_balance');--> statement-breakpoint
ALTER TABLE "controlled_drug_register" ADD CONSTRAINT "controlled_drug_register_kind_known" CHECK ("controlled_drug_register"."kind" IN ('brought_forward', 'receipt', 'receipt_reversed', 'opening_balance', 'transfer_out', 'transfer_in', 'dispense', 'dispense_cancelled', 'dispense_returned', 'adjustment', 'count'));--> statement-breakpoint
ALTER TABLE "goods_received" ADD CONSTRAINT "goods_received_kind_known" CHECK ("goods_received"."kind" IN ('delivery', 'opening'));--> statement-breakpoint
ALTER TABLE "goods_received" ADD CONSTRAINT "goods_received_opening" CHECK (CASE WHEN "goods_received"."kind" = 'opening' THEN "goods_received"."supplier" IS NULL AND "goods_received"."supplier_reference" IS NULL AND "goods_received"."checked_by" IS NULL ELSE "goods_received"."supplier" IS NOT NULL END);--> statement-breakpoint
-- NOT VALID, by hand, as in 0142: notes received before a checker was asked name none.
ALTER TABLE "goods_received" ADD CONSTRAINT "goods_received_checked" CHECK ("goods_received"."kind" = 'opening' OR ("goods_received"."checked_by" IS NOT NULL AND "goods_received"."checked_by" <> "goods_received"."received_by")) NOT VALID;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_kind_known" CHECK ("stock_movements"."kind" IN ('receipt', 'receipt_reversed', 'opening_balance', 'transfer_out', 'transfer_in', 'dispense', 'dispense_cancelled', 'dispense_returned', 'adjustment'));--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shape" CHECK (num_nonnulls("stock_movements"."goods_received_id", "stock_movements"."transfer_id", "stock_movements"."dispense_line_id", "stock_movements"."stock_adjustment_line_id") = 1
      AND (("stock_movements"."kind" = 'receipt' AND "stock_movements"."quantity" > 0 AND "stock_movements"."goods_received_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'receipt_reversed' AND "stock_movements"."quantity" < 0 AND "stock_movements"."goods_received_id" IS NOT NULL
            AND "stock_movements"."reason" IS NOT NULL AND length(btrim("stock_movements"."reason")) > 0)
        OR ("stock_movements"."kind" = 'opening_balance' AND "stock_movements"."quantity" > 0 AND "stock_movements"."goods_received_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'transfer_out' AND "stock_movements"."quantity" < 0 AND "stock_movements"."transfer_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'transfer_in' AND "stock_movements"."quantity" > 0 AND "stock_movements"."transfer_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'dispense' AND "stock_movements"."quantity" < 0 AND "stock_movements"."dispense_line_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'dispense_cancelled' AND "stock_movements"."quantity" > 0 AND "stock_movements"."dispense_line_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'dispense_returned' AND "stock_movements"."quantity" > 0 AND "stock_movements"."dispense_line_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)
        OR ("stock_movements"."kind" = 'adjustment' AND "stock_movements"."quantity" <> 0 AND "stock_movements"."stock_adjustment_line_id" IS NOT NULL AND "stock_movements"."reason" IS NULL)));--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES ('opening_stock.loaded');
