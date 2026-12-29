CREATE TABLE "facility_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facility_images_facility_id_id_key" UNIQUE("facility_id","id"),
	CONSTRAINT "facility_images_kind_known" CHECK ("facility_images"."kind" IN ('logo', 'letterhead')),
	CONSTRAINT "facility_images_size" CHECK (octet_length("facility_images"."bytes") BETWEEN 1 AND 5242880 AND "facility_images"."width" > 0 AND "facility_images"."height" > 0)
);
--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "logo_id" uuid;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "letterhead_id" uuid;--> statement-breakpoint
ALTER TABLE "facility_images" ADD CONSTRAINT "facility_images_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_images" ADD CONSTRAINT "facility_images_uploaded_by_fk" FOREIGN KEY ("facility_id","uploaded_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities" ADD CONSTRAINT "facilities_logo_fk" FOREIGN KEY ("id","logo_id") REFERENCES "public"."facility_images"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities" ADD CONSTRAINT "facilities_letterhead_fk" FOREIGN KEY ("id","letterhead_id") REFERENCES "public"."facility_images"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

-- A facility's logos and letterheads: row-level security, privileges, and
-- never changed or removed, since a document is printed again with the one it
-- was issued with. The facility admin sets the ones in use through the
-- runtime role; each change is audited as `facility.updated`, which exists.
ALTER TABLE "facility_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "facility_images" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "facility_images"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "facility_images" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("logo_id", "letterhead_id") ON "facilities" TO hospital_app;
--> statement-breakpoint
CREATE FUNCTION facility_images_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'a logo or letterhead is replaced by another, never changed or removed'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER facility_images_append_only
  BEFORE UPDATE OR DELETE ON "facility_images"
  FOR EACH ROW EXECUTE FUNCTION facility_images_append_only();
--> statement-breakpoint
CREATE TRIGGER facility_images_no_truncate
  BEFORE TRUNCATE ON "facility_images"
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_truncate();
