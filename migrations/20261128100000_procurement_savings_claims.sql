-- Prospective receipt units; no historical reconstruction.
ALTER TABLE receipt_value_evidence ADD COLUMN IF NOT EXISTS savings_unit_id integer REFERENCES units_of_measure(id);
CREATE OR REPLACE FUNCTION freeze_savings_receipt_unit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT u.id INTO NEW.savings_unit_id
  FROM ap_receipt_items l JOIN ap_receipts r ON r.id=l.receipt_id
  JOIN purchase_order_items p ON p.id=l.purchase_order_item_id AND p.order_id=r.purchase_order_id AND p.item_id=l.item_id
  JOIN units_of_measure u ON u.id=p.unit_of_measure_id AND u.organization_id=r.organization_id AND u.active
  WHERE l.id=NEW.receipt_item_id AND r.organization_id=NEW.organization_id AND NEW.original_evidence_id IS NULL;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS freeze_savings_receipt_unit ON receipt_value_evidence;
CREATE TRIGGER freeze_savings_receipt_unit BEFORE INSERT ON receipt_value_evidence FOR EACH ROW EXECUTE FUNCTION freeze_savings_receipt_unit();
ALTER TABLE procurement_invoice_approval_evidence DROP CONSTRAINT IF EXISTS procurement_invoice_approval_evidence_coverage_state_check;
ALTER TABLE procurement_invoice_approval_evidence ADD CONSTRAINT procurement_invoice_approval_evidence_coverage_state_check
  CHECK (coverage_state IN ('unverified','verified'));

CREATE TABLE IF NOT EXISTS procurement_savings_cases (
 organization_id integer NOT NULL REFERENCES organizations(id),
 policy_id integer NOT NULL REFERENCES mdm_procurement_policies(id),
 baseline_revision_id bigint NOT NULL REFERENCES procurement_savings_baseline_revisions(id),
 owner_id integer NOT NULL REFERENCES users(id),
 title text NOT NULL CHECK(length(title) BETWEEN 2 AND 160),
 currency_code text NOT NULL CHECK(currency_code ~ '^[A-Z]{3}$'),
 target numeric(28,8),
 expected numeric(28,8),
 contracted numeric(28,8),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,policy_id)
);
DROP TRIGGER IF EXISTS savings_case_immutable ON procurement_savings_cases;
CREATE TRIGGER savings_case_immutable BEFORE UPDATE OR DELETE ON procurement_savings_cases FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
CREATE TABLE IF NOT EXISTS procurement_savings_claims (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 organization_id integer NOT NULL REFERENCES organizations(id),
 invoice_id integer NOT NULL REFERENCES invoices(id),
 invoice_line_id integer NOT NULL REFERENCES invoice_items(id),
 approval_id bigint NOT NULL REFERENCES procurement_invoice_approval_evidence(id),
 baseline_id bigint NOT NULL REFERENCES procurement_savings_baseline_revisions(id),
 claimant_id integer NOT NULL REFERENCES users(id),
 invoice_creator_id integer NOT NULL REFERENCES users(id),
 invoice_approver_id integer NOT NULL REFERENCES users(id),
 source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 amount numeric NOT NULL,
 currency_code text NOT NULL CHECK(currency_code ~ '^[A-Z]{3}$'),
 proposal jsonb NOT NULL,
 approved_at timestamptz NOT NULL,
 case_policy_id integer NOT NULL,
 FOREIGN KEY(organization_id,case_policy_id) REFERENCES procurement_savings_cases(organization_id,policy_id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS savings_claim_invoice_latest ON procurement_savings_claims(organization_id, invoice_line_id, id DESC);
CREATE INDEX IF NOT EXISTS savings_claim_org_latest ON procurement_savings_claims(organization_id, id DESC);
CREATE INDEX IF NOT EXISTS savings_claim_case ON procurement_savings_claims(organization_id, case_policy_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS savings_claim_approval_line_unique ON procurement_savings_claims(organization_id,invoice_line_id,approval_id);
CREATE TABLE IF NOT EXISTS procurement_savings_claim_decisions (
 claim_id bigint NOT NULL REFERENCES procurement_savings_claims(id),
 organization_id integer NOT NULL REFERENCES organizations(id),
 kind text NOT NULL CHECK(kind IN ('validated','rejected','reversed')),
 actor_id integer NOT NULL REFERENCES users(id),
 reason text,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (claim_id,kind)
);
CREATE UNIQUE INDEX IF NOT EXISTS savings_finance_one_decision ON procurement_savings_claim_decisions(claim_id) WHERE kind IN ('validated','rejected');
DROP TRIGGER IF EXISTS savings_claim_immutable ON procurement_savings_claims;
CREATE TRIGGER savings_claim_immutable BEFORE UPDATE OR DELETE ON procurement_savings_claims FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
DROP TRIGGER IF EXISTS savings_claim_decision_immutable ON procurement_savings_claim_decisions;
CREATE TRIGGER savings_claim_decision_immutable BEFORE UPDATE OR DELETE ON procurement_savings_claim_decisions FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();

CREATE TABLE IF NOT EXISTS procurement_savings_runs (
 id uuid NOT NULL,
 organization_id integer NOT NULL REFERENCES organizations(id),
 manifest jsonb NOT NULL,
 PRIMARY KEY (organization_id,id)
);
CREATE TABLE IF NOT EXISTS procurement_savings_run_rows (
 organization_id integer NOT NULL,
 run_id uuid NOT NULL,
 ordinal integer NOT NULL CHECK(ordinal>0),
 evidence jsonb NOT NULL,
 PRIMARY KEY(organization_id,run_id,ordinal),
 FOREIGN KEY (organization_id,run_id) REFERENCES procurement_savings_runs(organization_id,id) DEFERRABLE INITIALLY DEFERRED
);
DROP TRIGGER IF EXISTS savings_run_immutable ON procurement_savings_runs;
CREATE TRIGGER savings_run_immutable BEFORE UPDATE OR DELETE ON procurement_savings_runs FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
DROP TRIGGER IF EXISTS savings_run_rows_immutable ON procurement_savings_run_rows;
CREATE TRIGGER savings_run_rows_immutable BEFORE UPDATE OR DELETE ON procurement_savings_run_rows FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
