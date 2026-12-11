'use strict';

// Reporting data is deliberately separate from the append-only usage ledger.  Callers
// own migration timing; reads must not make legacy databases look initialized.
function ensureUsageReportingSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('sqlite db is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_tariff_snapshots (
      owner TEXT NOT NULL, id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(owner,id)
    );
    CREATE TABLE IF NOT EXISTS usage_price_evidence (
      owner TEXT NOT NULL, observation_id TEXT NOT NULL, attempt_id TEXT, view TEXT NOT NULL,
      tariff_snapshot_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(owner,observation_id,view)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_price_evidence_attempt ON usage_price_evidence(owner,attempt_id,view,created_at);
    CREATE TABLE IF NOT EXISTS usage_budget_targets (
      owner TEXT NOT NULL, budget_id TEXT NOT NULL, version INTEGER NOT NULL, session_id TEXT,
      scope_kind TEXT NOT NULL, scope_identity TEXT NOT NULL, effective_from TEXT NOT NULL,
      payload_json TEXT NOT NULL, PRIMARY KEY(owner,budget_id,version)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_budget_targets_session ON usage_budget_targets(owner,session_id,budget_id,version DESC);
    CREATE TABLE IF NOT EXISTS usage_billing_reports (
      owner TEXT NOT NULL, report_id TEXT NOT NULL, revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(owner,report_id,revision)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_billing_reports_created ON usage_billing_reports(owner,created_at DESC,report_id);
    CREATE TABLE IF NOT EXISTS usage_reporting_jobs (
      owner TEXT NOT NULL, job_id TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT, prompt_id TEXT,
      status TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT,
      PRIMARY KEY(owner,job_id)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_reporting_jobs_session ON usage_reporting_jobs(owner,session_id,kind,created_at DESC);
    CREATE TABLE IF NOT EXISTS usage_call_links (
      owner TEXT NOT NULL, link_id TEXT NOT NULL, revision INTEGER NOT NULL,
      local_observation_id TEXT NOT NULL, local_attempt_id TEXT,
      equivalent_owner TEXT NOT NULL, equivalent_attempt_id TEXT NOT NULL, proof_kind TEXT NOT NULL,
      namespace_digest TEXT NOT NULL, proof_digest TEXT NOT NULL,
      session_id TEXT NOT NULL, content_generation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('exact','conflict','revoked')),
      created_at TEXT NOT NULL, PRIMARY KEY(owner,link_id,revision)
    );
  `);
  const addColumns = (table, fields) => {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    for (const [name, type] of fields) if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  };
  addColumns('usage_tariff_snapshots', [['schema_version', 'INTEGER'], ['provider', 'TEXT'], ['served_model', 'TEXT'], ['route', 'TEXT'], ['currency', 'TEXT'], ['captured_at', 'TEXT'], ['validity_kind', 'TEXT'], ['effective_from', 'TEXT'], ['effective_to', 'TEXT'], ['source_version', 'TEXT']]);
  addColumns('usage_price_evidence', [['canonical_call_id', 'TEXT'], ['currency', 'TEXT'], ['complete', 'INTEGER'], ['known_estimate_decimal', 'TEXT'], ['evidence_schema_version', 'INTEGER']]);
  addColumns('usage_call_links', [['equivalent_observation_id', 'TEXT'], ['canonical_call_id', 'TEXT']]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_price_tariff ON usage_price_evidence(owner,tariff_snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_usage_call_link_attempt ON usage_call_links(owner,local_attempt_id,revision DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_call_link_observation ON usage_call_links(owner,local_observation_id,revision DESC);
    CREATE TRIGGER IF NOT EXISTS usage_original_tariff_guard BEFORE INSERT ON usage_price_evidence
    WHEN NEW.view='original_estimate' AND NEW.canonical_call_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM usage_price_evidence p WHERE p.owner=NEW.owner AND p.canonical_call_id=NEW.canonical_call_id
        AND p.view='original_estimate' AND p.tariff_snapshot_id<>NEW.tariff_snapshot_id
    ) BEGIN SELECT RAISE(ABORT,'original_tariff_conflict'); END;`);
}

module.exports = { ensureUsageReportingSchema };
