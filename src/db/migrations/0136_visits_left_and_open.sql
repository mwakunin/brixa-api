ALTER TABLE "queue_entries" DROP CONSTRAINT "queue_entries_lifecycle";--> statement-breakpoint
ALTER TABLE "encounters" ADD COLUMN "closed_how" text;--> statement-breakpoint
-- Visits closed before this: by a person when one is named, by itself once
-- nothing was pending when its audit says so, and otherwise by the nightly run.
UPDATE "encounters" e SET "closed_how" = CASE
    WHEN e."closed_by" IS NOT NULL THEN 'by_staff'
    WHEN EXISTS (
      SELECT 1 FROM "audit_log" a
      WHERE a."entity_id" = e."id" AND a."action" = 'encounter.closed' AND a."detail"->>'by' = 'visit_finish'
    ) THEN 'finished'
    ELSE 'auto_closed'
  END
WHERE e."status" = 'closed';--> statement-breakpoint
ALTER TABLE "encounters" ADD CONSTRAINT "encounters_closed_how_known" CHECK ("encounters"."closed_how" IN ('by_staff', 'finished', 'left_unseen', 'auto_closed'));--> statement-breakpoint
ALTER TABLE "encounters" ADD CONSTRAINT "encounters_closed_how" CHECK (("encounters"."status" = 'closed') = ("encounters"."closed_how" IS NOT NULL)
      AND ("encounters"."closed_how" IS NULL OR ("encounters"."closed_how" IN ('by_staff', 'left_unseen')) = ("encounters"."closed_by" IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "queue_entries" ADD CONSTRAINT "queue_entries_lifecycle" CHECK (("queue_entries"."status" = 'waiting' AND "queue_entries"."serving_at" IS NULL AND "queue_entries"."served_by" IS NULL AND "queue_entries"."ended_at" IS NULL AND "queue_entries"."ended_by" IS NULL)
      OR ("queue_entries"."status" = 'serving' AND "queue_entries"."serving_at" IS NOT NULL AND "queue_entries"."served_by" IS NOT NULL AND "queue_entries"."ended_at" IS NULL AND "queue_entries"."ended_by" IS NULL)
      OR ("queue_entries"."status" = 'done' AND "queue_entries"."serving_at" IS NOT NULL AND "queue_entries"."served_by" IS NOT NULL AND "queue_entries"."ended_at" IS NOT NULL)
      OR ("queue_entries"."status" = 'left' AND ("queue_entries"."serving_at" IS NULL) = ("queue_entries"."served_by" IS NULL) AND "queue_entries"."ended_at" IS NOT NULL)
      OR ("queue_entries"."status" = 'cancelled' AND "queue_entries"."serving_at" IS NULL AND "queue_entries"."served_by" IS NULL AND "queue_entries"."ended_at" IS NOT NULL AND "queue_entries"."ended_by" IS NOT NULL));--> statement-breakpoint
GRANT UPDATE ("closed_how") ON "encounters" TO hospital_app;--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES ('encounter.open_listed');--> statement-breakpoint
-- As in 0106, but a patient called in may be found to have gone: serving -> left
-- (gap 43, decided 2026-12-08), keeping who called them in and when.
CREATE OR REPLACE FUNCTION queue_entries_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  visit record;
  point record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a queue entry is ended, never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'waiting' OR NEW.priority IS NOT NULL OR NEW.come_back_with_results THEN
      RAISE EXCEPTION 'a queue entry starts waiting, with no priority, not yet told to come back'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT status, kind INTO visit FROM encounters
      WHERE facility_id = NEW.facility_id AND id = NEW.encounter_id;
    IF visit.status IS DISTINCT FROM 'open' OR visit.kind NOT IN ('opd', 'emergency') THEN
      RAISE EXCEPTION 'only an open outpatient visit or emergency attendance joins a queue'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT is_active, kind INTO point FROM service_points
      WHERE facility_id = NEW.facility_id AND id = NEW.service_point_id;
    IF point.is_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'that service point is out of use'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.returned_with_results AND point.kind IS DISTINCT FROM 'consultation' THEN
      RAISE EXCEPTION 'only a clinic takes a patient back with results'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('done', 'left', 'cancelled') THEN
    RAISE EXCEPTION 'an ended queue entry cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.facility_id <> OLD.facility_id OR NEW.encounter_id <> OLD.encounter_id
    OR NEW.service_point_id <> OLD.service_point_id
    OR NEW.joined_at <> OLD.joined_at OR NEW.joined_by <> OLD.joined_by
    OR NEW.returned_with_results <> OLD.returned_with_results THEN
    RAISE EXCEPTION 'what a queue entry was never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT ((OLD.status = 'waiting' AND NEW.status IN ('serving', 'left', 'cancelled'))
    OR (OLD.status = 'serving' AND NEW.status IN ('done', 'left'))) THEN
    RAISE EXCEPTION 'a queue entry cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'serving'
    AND (NEW.serving_at IS DISTINCT FROM OLD.serving_at OR NEW.served_by IS DISTINCT FROM OLD.served_by) THEN
    RAISE EXCEPTION 'who served the patient, and when, never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.priority IS NOT NULL OR NEW.come_back_with_results THEN
    SELECT kind INTO point FROM service_points
      WHERE facility_id = NEW.facility_id AND id = NEW.service_point_id;
    IF NEW.priority IS NOT NULL AND point.kind IS DISTINCT FROM 'triage' THEN
      RAISE EXCEPTION 'only triage sets a priority'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.come_back_with_results AND point.kind IS DISTINCT FROM 'consultation' THEN
      RAISE EXCEPTION 'only a clinic asks a patient to come back with results'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
