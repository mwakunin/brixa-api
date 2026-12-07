ALTER TABLE "order_items" ADD COLUMN "position" integer;--> statement-breakpoint
-- Items written before this kept no place, and their order is not known: they
-- are numbered by id, the order the pharmacy's list already read them in. The
-- lifecycle trigger, which freezes every column but the lifecycle ones, is held
-- off for this one backfill, as in 0060.
ALTER TABLE "order_items" DISABLE TRIGGER "order_items_lifecycle";--> statement-breakpoint
UPDATE "order_items" i SET "position" = n."position"
  FROM (SELECT "id", row_number() OVER (PARTITION BY "order_id" ORDER BY "id") - 1 AS "position" FROM "order_items") n
  WHERE n."id" = i."id";--> statement-breakpoint
ALTER TABLE "order_items" ENABLE TRIGGER "order_items_lifecycle";--> statement-breakpoint
ALTER TABLE "order_items" ALTER COLUMN "position" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_position_key" UNIQUE("order_id","position");--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_position_nonnegative" CHECK ("order_items"."position" >= 0);
