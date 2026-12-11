'use strict';

// Kept outside schema.js's frozen createTables baseline because this ledger
// evolves independently of the broad brain bootstrap schema.
function ensureModelUsageLedgerSchema(db) {
  if (!db?.exec) throw new TypeError('model usage ledger requires a SQLite database handle');
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_usage_ledger (
      id TEXT PRIMARY KEY,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
      source TEXT NOT NULL DEFAULT 'memda.chat',
      feature TEXT,
      session_id TEXT,
      branch_id TEXT,
      message_id TEXT,
      request_id TEXT,
      provider_type TEXT,
      provider_id TEXT,
      model_id TEXT,
      model_registry_id TEXT,
      gateway_type TEXT,
      route_label TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      cached_input_tokens INTEGER DEFAULT 0,
      cache_write_input_tokens INTEGER,
      cache_write_5m_input_tokens INTEGER,
      cache_write_1h_input_tokens INTEGER,
      reasoning_output_tokens INTEGER DEFAULT 0,
      latency_ms INTEGER,
      stop_reason TEXT,
      status TEXT DEFAULT 'success',
      error_type TEXT,
      cost_usd REAL,
      cost_source TEXT,
      metadata TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      workflow_id TEXT,
      workflow_run_id TEXT,
      workflow_node_id TEXT,
      reasoning_effort TEXT,
      origin_prompt_id TEXT,
      agent_run_id TEXT,
      parent_agent_run_id TEXT,
      execution_id TEXT,
      requested_model_id TEXT,
      usage_final INTEGER,
      normalization_version TEXT,
      raw_usage_json TEXT
    );
  `);
}

function ensureModelUsageLedgerMigration17Schema(db) {
  ensureModelUsageLedgerSchema(db);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_model_usage_ledger_request ON model_usage_ledger(source, request_id) WHERE request_id IS NOT NULL AND request_id != ''; CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_occurred ON model_usage_ledger(occurred_at); CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_session ON model_usage_ledger(session_id, occurred_at); CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_provider_model ON model_usage_ledger(provider_type, model_id, occurred_at); CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_registry ON model_usage_ledger(model_registry_id, occurred_at);`);
}

function ensureModelUsageLedgerMigration70Columns(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(model_usage_ledger)').all().map((row) => row.name));
  for (const [column, type] of [['cache_write_input_tokens', 'INTEGER'], ['cache_write_5m_input_tokens', 'INTEGER'], ['cache_write_1h_input_tokens', 'INTEGER'], ['origin_prompt_id', 'TEXT'], ['agent_run_id', 'TEXT'], ['parent_agent_run_id', 'TEXT'], ['execution_id', 'TEXT'], ['requested_model_id', 'TEXT'], ['usage_final', 'INTEGER'], ['normalization_version', 'TEXT'], ['raw_usage_json', 'TEXT']]) if (!columns.has(column)) db.prepare(`ALTER TABLE model_usage_ledger ADD COLUMN ${column} ${type}`).run();
}

module.exports = { ensureModelUsageLedgerSchema, ensureModelUsageLedgerMigration17Schema, ensureModelUsageLedgerMigration70Columns };
