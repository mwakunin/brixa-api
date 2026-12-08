CREATE TABLE "payment_reversals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"rejection_reason" text,
	"rejection_note" text,
	CONSTRAINT "payment_reversals_status_known" CHECK ("payment_reversals"."status" IN ('pending', 'approved', 'rejected', 'withdrawn')),
	CONSTRAINT "payment_reversals_reason_known" CHECK ("payment_reversals"."reason" IN ('wrong_patient', 'wrong_amount', 'recorded_twice', 'other')),
	CONSTRAINT "payment_reversals_note" CHECK (("payment_reversals"."note" IS NULL OR length(btrim("payment_reversals"."note")) > 0) AND ("payment_reversals"."reason" <> 'other' OR "payment_reversals"."note" IS NOT NULL)),
	CONSTRAINT "payment_reversals_decision" CHECK (("payment_reversals"."status" = 'pending' AND "payment_reversals"."decided_by" IS NULL AND "payment_reversals"."decided_at" IS NULL)
      OR ("payment_reversals"."status" IN ('approved', 'rejected') AND "payment_reversals"."decided_by" IS NOT NULL AND "payment_reversals"."decided_at" IS NOT NULL
          AND "payment_reversals"."decided_by" <> "payment_reversals"."requested_by")
      OR ("payment_reversals"."status" = 'withdrawn' AND "payment_reversals"."decided_by" IS NOT NULL AND "payment_reversals"."decided_by" = "payment_reversals"."requested_by" AND "payment_reversals"."decided_at" IS NOT NULL)),
	CONSTRAINT "payment_reversals_rejection_reason_known" CHECK ("payment_reversals"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other')),
	CONSTRAINT "payment_reversals_rejection" CHECK (("payment_reversals"."status" = 'rejected') = ("payment_reversals"."rejection_reason" IS NOT NULL)
        AND ("payment_reversals"."rejection_note" IS NULL OR ("payment_reversals"."rejection_reason" IS NOT NULL AND length(btrim("payment_reversals"."rejection_note")) > 0))
        AND ("payment_reversals"."rejection_reason" IS DISTINCT FROM 'other' OR "payment_reversals"."rejection_note" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "adjustment_reversals" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "adjustment_reversals" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "invoice_adjustments" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "invoice_adjustments" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "payment_reversals" ADD CONSTRAINT "payment_reversals_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reversals" ADD CONSTRAINT "payment_reversals_payment_fk" FOREIGN KEY ("facility_id","payment_id") REFERENCES "public"."payments"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reversals" ADD CONSTRAINT "payment_reversals_requested_by_fk" FOREIGN KEY ("facility_id","requested_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_reversals" ADD CONSTRAINT "payment_reversals_decided_by_fk" FOREIGN KEY ("facility_id","decided_by") REFERENCES "public"."memberships"("facility_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_reversals_one_pending" ON "payment_reversals" USING btree ("payment_id") WHERE "payment_reversals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "payment_reversals_status_idx" ON "payment_reversals" USING btree ("facility_id","status","requested_at");--> statement-breakpoint
ALTER TABLE "adjustment_reversals" ADD CONSTRAINT "adjustment_reversals_rejection_reason_known" CHECK ("adjustment_reversals"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other'));--> statement-breakpoint
ALTER TABLE "adjustment_reversals" ADD CONSTRAINT "adjustment_reversals_rejection" CHECK (("adjustment_reversals"."status" = 'rejected') = ("adjustment_reversals"."rejection_reason" IS NOT NULL)
        AND ("adjustment_reversals"."rejection_note" IS NULL OR ("adjustment_reversals"."rejection_reason" IS NOT NULL AND length(btrim("adjustment_reversals"."rejection_note")) > 0))
        AND ("adjustment_reversals"."rejection_reason" IS DISTINCT FROM 'other' OR "adjustment_reversals"."rejection_note" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "invoice_adjustments" ADD CONSTRAINT "invoice_adjustments_rejection_reason_known" CHECK ("invoice_adjustments"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other'));--> statement-breakpoint
ALTER TABLE "invoice_adjustments" ADD CONSTRAINT "invoice_adjustments_rejection" CHECK (("invoice_adjustments"."status" = 'rejected') = ("invoice_adjustments"."rejection_reason" IS NOT NULL)
        AND ("invoice_adjustments"."rejection_note" IS NULL OR ("invoice_adjustments"."rejection_reason" IS NOT NULL AND length(btrim("invoice_adjustments"."rejection_note")) > 0))
        AND ("invoice_adjustments"."rejection_reason" IS DISTINCT FROM 'other' OR "invoice_adjustments"."rejection_note" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_rejection_reason_known" CHECK ("price_changes"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other'));--> statement-breakpoint
ALTER TABLE "price_changes" ADD CONSTRAINT "price_changes_rejection" CHECK (("price_changes"."status" = 'rejected') = ("price_changes"."rejection_reason" IS NOT NULL)
        AND ("price_changes"."rejection_note" IS NULL OR ("price_changes"."rejection_reason" IS NOT NULL AND length(btrim("price_changes"."rejection_note")) > 0))
        AND ("price_changes"."rejection_reason" IS DISTINCT FROM 'other' OR "price_changes"."rejection_note" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_rejection_reason_known" CHECK ("refunds"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other'));--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_rejection" CHECK (("refunds"."status" = 'rejected') = ("refunds"."rejection_reason" IS NOT NULL)
        AND ("refunds"."rejection_note" IS NULL OR ("refunds"."rejection_reason" IS NOT NULL AND length(btrim("refunds"."rejection_note")) > 0))
        AND ("refunds"."rejection_reason" IS DISTINCT FROM 'other' OR "refunds"."rejection_note" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_rejection_reason_known" CHECK ("stock_adjustments"."rejection_reason" IN ('not_justified', 'wrong_amount_or_item', 'talk_first', 'other'));--> statement-breakpoint
ALTER TABLE "stock_adjustments" ADD CONSTRAINT "stock_adjustments_rejection" CHECK (("stock_adjustments"."status" = 'rejected') = ("stock_adjustments"."rejection_reason" IS NOT NULL)
        AND ("stock_adjustments"."rejection_note" IS NULL OR ("stock_adjustments"."rejection_reason" IS NOT NULL AND length(btrim("stock_adjustments"."rejection_note")) > 0))
        AND ("stock_adjustments"."rejection_reason" IS DISTINCT FROM 'other' OR "stock_adjustments"."rejection_note" IS NOT NULL)) NOT VALID;--> statement-breakpoint

-- Why a request was rejected (gap 32): the CHECKs above are NOT VALID, so a
-- request rejected before reasons were kept stands without one; every
-- rejection from now on has one. Decided rows never change, so none is
-- rechecked. The runtime role sets the reason as it rejects.
GRANT UPDATE ("rejection_reason", "rejection_note") ON "invoice_adjustments" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("rejection_reason", "rejection_note") ON "adjustment_reversals" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("rejection_reason", "rejection_note") ON "refunds" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("rejection_reason", "rejection_note") ON "price_changes" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("rejection_reason", "rejection_note") ON "stock_adjustments" TO hospital_app;
--> statement-breakpoint

-- As in 0024 and 0031, but a rejection's reason is written with its decision.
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
        - 'reversed_at' - 'reversed_by' - 'reversal_reason' - 'rejection_reason' - 'rejection_note')
    IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'decided_by' - 'decided_at'
        - 'paid_at' - 'paid_by' - 'method' - 'reference' - 'cashier_shift_id' - 'document_id'
        - 'reversed_at' - 'reversed_by' - 'reversal_reason' - 'rejection_reason' - 'rejection_note')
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
    AND (NEW.paid_at, NEW.paid_by, NEW.method, NEW.reference, NEW.cashier_shift_id, NEW.document_id)
      IS DISTINCT FROM (OLD.paid_at, OLD.paid_by, OLD.method, OLD.reference, OLD.cashier_shift_id, OLD.document_id)
  THEN
    RAISE EXCEPTION 'a refund is paid out once'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION adjustment_reversals_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reversal requests are never removed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'a reversal is requested before it is decided'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a decided reversal request cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'decided_by' - 'decided_at' - 'rejection_reason' - 'rejection_note')
    IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'decided_by' - 'decided_at' - 'rejection_reason' - 'rejection_note') THEN
    RAISE EXCEPTION 'a reversal request is decided, never edited'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- Asking for a payment to be reversed (gap 54): row-level security,
-- privileges, and the request's lifecycle, as an adjustment's reversal has.
ALTER TABLE "payment_reversals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_reversals" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payment_reversals"
  FOR ALL
  USING ("facility_id" = app_current_facility())
  WITH CHECK ("facility_id" = app_current_facility());
--> statement-breakpoint
GRANT SELECT, INSERT ON "payment_reversals" TO hospital_app;
--> statement-breakpoint
GRANT UPDATE ("status", "decided_by", "decided_at", "rejection_reason", "rejection_note") ON "payment_reversals" TO hospital_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION payment_reversals_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment reversal requests are never removed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'a payment reversal is requested before it is decided'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a decided payment reversal request cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'decided_by' - 'decided_at' - 'rejection_reason' - 'rejection_note')
    IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'decided_by' - 'decided_at' - 'rejection_reason' - 'rejection_note') THEN
    RAISE EXCEPTION 'a payment reversal request is decided, never edited'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payment_reversals_lifecycle
  BEFORE INSERT OR UPDATE OR DELETE ON "payment_reversals"
  FOR EACH ROW EXECUTE FUNCTION payment_reversals_lifecycle();
--> statement-breakpoint
INSERT INTO "audit_actions" ("action") VALUES
  ('payment.reversal_requested'),
  ('payment.reversal_rejected'),
  ('payment.reversal_withdrawn'),
  ('payment.reversals_listed');
