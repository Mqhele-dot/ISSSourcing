-- Prospective transcription only. No backfill or eligibility promotion.
CREATE TABLE IF NOT EXISTS procurement_invoice_document_facts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES organizations(id),
  invoice_id integer NOT NULL REFERENCES invoices(id),
  invoice_revision integer NOT NULL CHECK (invoice_revision > 0),
  document_id integer NOT NULL REFERENCES documents(id),
  document_version integer NOT NULL CHECK (document_version > 0),
  document_hash text NOT NULL CHECK (document_hash ~ '^[a-f0-9]{64}$'),
  invoice_hash text NOT NULL CHECK (invoice_hash ~ '^[a-f0-9]{64}$'),
  facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  actor_user_id integer NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS procurement_invoice_document_facts_lookup
  ON procurement_invoice_document_facts(organization_id, invoice_id, id DESC);
DROP TRIGGER IF EXISTS savings_invoice_document_facts_immutable ON procurement_invoice_document_facts;
CREATE TRIGGER savings_invoice_document_facts_immutable
  BEFORE UPDATE OR DELETE ON procurement_invoice_document_facts
  FOR EACH ROW EXECUTE FUNCTION preserve_financial_reporting_evidence();
