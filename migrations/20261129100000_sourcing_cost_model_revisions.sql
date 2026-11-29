-- Append-only RFQ evaluation estimates. No quote, scoring or award writes.
CREATE TABLE IF NOT EXISTS sourcing_cost_model_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id),
  event_id integer NOT NULL REFERENCES sourcing_events(id),
  quote_line_id integer NOT NULL REFERENCES supplier_quote_lines(id),
  actor_id integer NOT NULL REFERENCES users(id),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS sourcing_cost_model_event_pages
  ON sourcing_cost_model_revisions(organization_id,event_id,id DESC);
DROP TRIGGER IF EXISTS sourcing_cost_model_revision_immutable ON sourcing_cost_model_revisions;
CREATE TRIGGER sourcing_cost_model_revision_immutable BEFORE UPDATE OR DELETE ON sourcing_cost_model_revisions
  FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
