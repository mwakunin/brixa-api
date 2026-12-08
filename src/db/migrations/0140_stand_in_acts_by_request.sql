-- The facility-and-id keys first: the typed references below need them.
ALTER TABLE "adjustment_reversals" ADD CONSTRAINT "adjustment_reversals_facility_id_id_key" UNIQUE("facility_id","id");--> statement-breakpoint
ALTER TABLE "payment_reversals" ADD CONSTRAINT "payment_reversals_facility_id_id_key" UNIQUE("facility_id","id");--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_facility_id_id_key" UNIQUE("facility_id","id");--> statement-breakpoint
ALTER TABLE "stand_in_acts" DROP CONSTRAINT "stand_in_acts_entity_type_known";--> statement-breakpoint
DROP INDEX "stand_in_acts_entity_key";--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "invoice_adjustment_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "adjustment_reversal_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "refund_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "payment_reversal_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "price_change_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "stock_adjustment_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD COLUMN "break_glass_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_invoice_adjustment_fk" FOREIGN KEY ("facility_id","invoice_adjustment_id") REFERENCES "public"."invoice_adjustments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_adjustment_reversal_fk" FOREIGN KEY ("facility_id","adjustment_reversal_id") REFERENCES "public"."adjustment_reversals"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_refund_fk" FOREIGN KEY ("facility_id","refund_id") REFERENCES "public"."refunds"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_payment_reversal_fk" FOREIGN KEY ("facility_id","payment_reversal_id") REFERENCES "public"."payment_reversals"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_price_change_fk" FOREIGN KEY ("facility_id","price_change_id") REFERENCES "public"."price_changes"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_stock_adjustment_fk" FOREIGN KEY ("facility_id","stock_adjustment_id") REFERENCES "public"."stock_adjustments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_break_glass_grant_fk" FOREIGN KEY ("facility_id","break_glass_grant_id") REFERENCES "public"."break_glass_grants"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_invoice_adjustment_key" ON "stand_in_acts" USING btree ("invoice_adjustment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_adjustment_reversal_key" ON "stand_in_acts" USING btree ("adjustment_reversal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_refund_key" ON "stand_in_acts" USING btree ("refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_payment_reversal_key" ON "stand_in_acts" USING btree ("payment_reversal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_price_change_key" ON "stand_in_acts" USING btree ("price_change_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_stock_adjustment_key" ON "stand_in_acts" USING btree ("stock_adjustment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stand_in_acts_break_glass_grant_key" ON "stand_in_acts" USING btree ("break_glass_grant_id");--> statement-breakpoint
ALTER TABLE "stand_in_acts" DROP COLUMN "entity_type";--> statement-breakpoint
ALTER TABLE "stand_in_acts" DROP COLUMN "entity_id";--> statement-breakpoint
ALTER TABLE "stand_in_acts" ADD CONSTRAINT "stand_in_acts_one_request" CHECK (num_nonnulls("stand_in_acts"."invoice_adjustment_id", "stand_in_acts"."adjustment_reversal_id", "stand_in_acts"."refund_id", "stand_in_acts"."payment_reversal_id", "stand_in_acts"."price_change_id", "stand_in_acts"."stock_adjustment_id", "stand_in_acts"."break_glass_grant_id") = 1);