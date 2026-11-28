// Canonical schema only; no fixtures, workers or business values.
export const mdmGovernanceDdl=`
      CREATE TABLE IF NOT EXISTS mdm_change_requests (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL DEFAULT 1,
        domain TEXT NOT NULL,
        entity_id INTEGER,
        action TEXT NOT NULL,
        proposed_patch JSONB DEFAULT '{}'::jsonb,
        before_state JSONB,
        risk_level TEXT DEFAULT 'medium' NOT NULL,
        status TEXT DEFAULT 'draft' NOT NULL,
        submitted_by INTEGER,
        approved_by INTEGER,
        rejected_by INTEGER,
        reason TEXT,
        target_version INTEGER DEFAULT 1,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        decided_at TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS mdm_change_request_steps (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL DEFAULT 1,
        change_request_id INTEGER NOT NULL,
        step TEXT NOT NULL,
        status TEXT NOT NULL,
        actor_id INTEGER,
        reason TEXT,
        before_state JSONB,
        after_state JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mdm_change_request_comments (
        id SERIAL PRIMARY KEY,
        organization_id INTEGER NOT NULL DEFAULT 1,
        change_request_id INTEGER NOT NULL,
        comment TEXT NOT NULL,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
`;
