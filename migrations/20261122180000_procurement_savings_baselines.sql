-- New approval group. Installation never publishes or reconstructs a baseline.
CREATE TABLE IF NOT EXISTS procurement_savings_baseline_approvals (
 id bigserial PRIMARY KEY,
 organization_id integer NOT NULL REFERENCES organizations(id),
 change_request_id integer NOT NULL REFERENCES mdm_change_requests(id),
 policy_id integer REFERENCES mdm_procurement_policies(id),
 submitted_by integer NOT NULL REFERENCES users(id),
 approved_by integer NOT NULL REFERENCES users(id),
 payload jsonb NOT NULL,
 source_snapshot jsonb,
 source_evidence jsonb NOT NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 10 AND 2000),
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(organization_id,change_request_id),
 UNIQUE(organization_id,id),
 CHECK(submitted_by<>approved_by)
);
CREATE TABLE IF NOT EXISTS procurement_savings_baseline_revisions (
 id bigserial PRIMARY KEY,
 organization_id integer NOT NULL REFERENCES organizations(id),
 policy_id integer NOT NULL REFERENCES mdm_procurement_policies(id),
 version integer NOT NULL CHECK(version>0),
 change_request_id integer NOT NULL REFERENCES mdm_change_requests(id),
 approval_id bigint NOT NULL,
 config jsonb NOT NULL,
 name text NOT NULL,
 code text NOT NULL,
 unit_price numeric(28,8) NOT NULL CHECK(unit_price>0 AND unit_price::text NOT IN ('NaN','Infinity','-Infinity')),
 active boolean NOT NULL,
 source_evidence jsonb NOT NULL,
 approved_by integer NOT NULL REFERENCES users(id),
 applied_by integer NOT NULL REFERENCES users(id),
 approved_at timestamptz NOT NULL,
 applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(organization_id,policy_id,version),
 UNIQUE(organization_id,change_request_id),
 UNIQUE(organization_id,approval_id),
 FOREIGN KEY(organization_id,approval_id) REFERENCES procurement_savings_baseline_approvals(organization_id,id)
);
CREATE INDEX IF NOT EXISTS savings_baseline_history_idx ON procurement_savings_baseline_revisions(organization_id,policy_id,version DESC);
DROP TRIGGER IF EXISTS savings_baseline_approval_immutable ON procurement_savings_baseline_approvals;
CREATE TRIGGER savings_baseline_approval_immutable BEFORE UPDATE OR DELETE ON procurement_savings_baseline_approvals FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
DROP TRIGGER IF EXISTS savings_baseline_revision_immutable ON procurement_savings_baseline_revisions;
CREATE TRIGGER savings_baseline_revision_immutable BEFORE UPDATE OR DELETE ON procurement_savings_baseline_revisions FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
CREATE OR REPLACE FUNCTION preserve_savings_baseline_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.policy_type='savings_baseline' AND NEW.policy_type IS DISTINCT FROM OLD.policy_type THEN
  RAISE EXCEPTION 'SAVINGS_BASELINE_IDENTITY_IMMUTABLE';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS savings_baseline_identity ON mdm_procurement_policies;
CREATE TRIGGER savings_baseline_identity BEFORE UPDATE ON mdm_procurement_policies FOR EACH ROW EXECUTE FUNCTION preserve_savings_baseline_identity();
