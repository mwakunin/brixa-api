ALTER TABLE "refunds" ADD COLUMN "payout_started_by" uuid;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "payout_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payout_started_by_fk" FOREIGN KEY ("facility_id","payout_started_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "refunds_payout_held_index" ON "refunds" USING btree ("payout_started_by") WHERE "refunds"."payout_started_by" IS NOT NULL AND "refunds"."paid_at" IS NULL AND "refunds"."reversed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payout_started" CHECK (("refunds"."payout_started_by" IS NULL AND "refunds"."payout_started_at" IS NULL)
      OR ("refunds"."status" = 'approved' AND "refunds"."payout_started_by" IS NOT NULL AND "refunds"."payout_started_at" IS NOT NULL
        AND ("refunds"."paid_by" IS NULL OR "refunds"."paid_by" = "refunds"."payout_started_by")
        AND ("refunds"."reversed_at" IS NULL OR "refunds"."paid_at" IS NOT NULL)));--> statement-breakpoint
-- A payout started is held by its cashier until paid out or released; once
-- paid out, who started it never changes. Pending is guarded by the CHECK.
CREATE OR REPLACE FUNCTION refunds_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  payment_amount integer;
  payment_reversed timestamptz;
  used bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'refunds are never removed'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'a refund is requested before it is decided'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - 'status' - 'decided_by' - 'decided_at'
        - 'paid_at' - 'paid_by' - 'method' - 'reference' - 'cashier_shift_id' - 'document_id'
        - 'reversed_at' - 'reversed_by' - 'reversal_reason' - 'rejection_reason' - 'rejection_note'
        - 'payout_started_by' - 'payout_started_at')
    IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'decided_by' - 'decided_at'
        - 'paid_at' - 'paid_by' - 'method' - 'reference' - 'cashier_shift_id' - 'document_id'
        - 'reversed_at' - 'reversed_by' - 'reversal_reason' - 'rejection_reason' - 'rejection_note'
        - 'payout_started_by' - 'payout_started_at')
  THEN
    RAISE EXCEPTION 'what a refund asks for never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.status IN ('rejected', 'withdrawn') OR OLD.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'a closed refund cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD.status = 'pending' THEN
    IF NEW.paid_at IS NOT NULL OR NEW.reversed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a refund is approved before it is paid out or reversed'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status = 'approved' THEN
      SELECT "amount_cents", "reversed_at" INTO payment_amount, payment_reversed
        FROM "payments"
        WHERE "facility_id" = NEW.facility_id AND "id" = NEW.payment_id
        FOR UPDATE;
      IF payment_reversed IS NOT NULL THEN
        RAISE EXCEPTION 'a reversed payment refunds nothing'
          USING ERRCODE = 'restrict_violation';
      END IF;
      SELECT
        (SELECT coalesce(sum("amount_cents"), 0)
           FROM "allocations"
           WHERE "facility_id" = NEW.facility_id AND "payment_id" = NEW.payment_id AND "reversed_at" IS NULL)
        + (SELECT coalesce(sum("amount_cents"), 0)
           FROM "refunds"
           WHERE "facility_id" = NEW.facility_id AND "payment_id" = NEW.payment_id
             AND "status" = 'approved' AND "reversed_at" IS NULL AND "id" <> NEW.id)
        INTO used;
      IF used + NEW.amount_cents > payment_amount THEN
        RAISE EXCEPTION 'allocations and refunds cannot exceed their payment'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Approved: the decision stands, and a payout once recorded never changes.
  IF (NEW.status, NEW.decided_by, NEW.decided_at) IS DISTINCT FROM (OLD.status, OLD.decided_by, OLD.decided_at) THEN
    RAISE EXCEPTION 'an approved refund stays approved'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.paid_at IS NOT NULL
    AND (NEW.paid_at, NEW.paid_by, NEW.method, NEW.reference, NEW.cashier_shift_id, NEW.document_id,
         NEW.payout_started_by, NEW.payout_started_at)
      IS DISTINCT FROM (OLD.paid_at, OLD.paid_by, OLD.method, OLD.reference, OLD.cashier_shift_id, OLD.document_id,
         OLD.payout_started_by, OLD.payout_started_at)
  THEN
    RAISE EXCEPTION 'a refund is paid out once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
GRANT UPDATE ("payout_started_by", "payout_started_at") ON "refunds" TO hospital_app;--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('refund.payout_started'),
  ('refund.payout_released');
