-- Prospective, canonical approval observations only. No historical backfill.
CREATE TABLE IF NOT EXISTS procurement_invoice_approval_evidence (
 id bigserial PRIMARY KEY,
 organization_id integer NOT NULL REFERENCES organizations(id),
 invoice_id integer NOT NULL REFERENCES invoices(id),
 approval_history_id integer NOT NULL REFERENCES approval_history(id),
 actor_user_id integer NOT NULL REFERENCES users(id),
 source_revision integer NOT NULL CHECK(source_revision>0),
 command_key text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 source_evidence jsonb NOT NULL,
 coverage_state text NOT NULL CHECK(coverage_state='unverified'),
 exclusions jsonb NOT NULL,
 UNIQUE(organization_id,invoice_id,approval_history_id),
 UNIQUE(organization_id,command_key)
);
CREATE INDEX IF NOT EXISTS savings_invoice_evidence_idx ON procurement_invoice_approval_evidence(organization_id,invoice_id,id DESC);
DROP TRIGGER IF EXISTS savings_invoice_evidence_immutable ON procurement_invoice_approval_evidence;
CREATE TRIGGER savings_invoice_evidence_immutable BEFORE UPDATE OR DELETE ON procurement_invoice_approval_evidence FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
-- Extend the canonical parent-locking protocol, not a second line writer.
CREATE OR REPLACE FUNCTION governed_invoice_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target integer; org integer; state text;
BEGIN
 target:=CASE WHEN TG_OP='DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
 SELECT organization_id,status::text INTO org,state FROM invoices WHERE id=target FOR UPDATE;
 IF NOT (build4_enabled(org,'payment_risk') OR build4_enabled(org,'procurement_savings')) THEN RETURN coalesce(NEW,OLD); END IF;
 IF TG_OP='UPDATE' AND NEW.invoice_id<>OLD.invoice_id THEN RAISE EXCEPTION 'INVOICE_LINE_IDENTITY_IMMUTABLE'; END IF;
 IF state<>'DRAFT' THEN RAISE EXCEPTION 'INVOICE_GOVERNED_CORRECTION_REQUIRED'; END IF;
 RETURN coalesce(NEW,OLD);
END $$;
