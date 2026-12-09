ALTER TABLE "goods_received" ADD COLUMN "checked_by" uuid;--> statement-breakpoint
ALTER TABLE "goods_received" ADD CONSTRAINT "goods_received_checked_by_fk" FOREIGN KEY ("facility_id","checked_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- NOT VALID, by hand: notes received before a checker was asked (gap 46) name none.
ALTER TABLE "goods_received" ADD CONSTRAINT "goods_received_checked" CHECK ("goods_received"."checked_by" IS NOT NULL AND "goods_received"."checked_by" <> "goods_received"."received_by") NOT VALID;