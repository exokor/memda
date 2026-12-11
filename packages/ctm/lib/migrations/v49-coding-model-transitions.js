'use strict';

const { ensureDelegatePrefMirrorSchema } = require('./v48-delegate-pref-mirror');

function migrateToV49({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  ensureDelegatePrefMirrorSchema({ getDb, includeLaunchOwnerColumns: true });
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  const ownedColumns = {
    coding_model_profiles: ['fingerprint', 'harness', 'cli_version', 'adapter_version', 'deployment_json', 'artifact_path', 'evidence_receipt', 'created_at'],
    coding_model_transitions: ['transition_id', 'ctm_session_id', 'revision', 'source_generation', 'target_generation', 'source_recipe_id', 'source_recipe_json', 'target_recipe_id', 'target_recipe_json', 'request_json', 'profile_fingerprint', 'state', 'checkpoint', 'completed_turn_id', 'reason', 'created_at', 'updated_at'],
    session_lead_token_staging: ['ctm_session_id', 'agent', 'route_id', 'alias', 'model', 'token', 'bindings_json', 'provider_thread_id', 'process_generation', 'transition_id', 'profile_fingerprint', 'facts_revision', 'created_at'],
  };
  for (const [table, columns] of Object.entries(ownedColumns)) {
    if (hasTable(table) && columns.some((column) => !hasColumn(table, column))) {
      throw new Error(`existing v49 table is incomplete: ${table}`);
    }
  }
  const addColumn = (table, column, declaration) => {
    if (!hasColumn(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${declaration}`);
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_model_profiles (
      fingerprint TEXT PRIMARY KEY,
      harness TEXT NOT NULL CHECK(harness IN ('codex-cli','claude-code')),
      cli_version TEXT NOT NULL,
      adapter_version TEXT NOT NULL,
      deployment_json TEXT NOT NULL CHECK(json_valid(deployment_json)),
      artifact_path TEXT,
      evidence_receipt TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coding_model_transitions (
      transition_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK(revision >= 0),
      source_generation INTEGER NOT NULL CHECK(source_generation >= 0),
      target_generation INTEGER NOT NULL CHECK(target_generation > source_generation),
      source_recipe_id TEXT NOT NULL,
      source_recipe_json TEXT NOT NULL CHECK(json_valid(source_recipe_json)),
      target_recipe_id TEXT NOT NULL,
      target_recipe_json TEXT NOT NULL CHECK(json_valid(target_recipe_json)),
      request_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(request_json)),
      profile_fingerprint TEXT REFERENCES coding_model_profiles(fingerprint),
      state TEXT NOT NULL CHECK(state IN ('queued','preparing','compacting','verified','handing_off','awaiting_turn','committed','failed','cancelled')),
      checkpoint TEXT,
      completed_turn_id TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS coding_model_transition_one_active
      ON coding_model_transitions(ctm_session_id)
      WHERE state IN ('queued','preparing','compacting','verified','handing_off','awaiting_turn');
    `);
  // Test templates and restored snapshots may already contain the target v49 schema while
  // their compatibility marker is intentionally lowered to exercise an earlier ladder step.
  // Keep the numbered migration safe to replay against that verified superset.
  addColumn('session_lead_route', 'profile_fingerprint', 'profile_fingerprint TEXT');
  addColumn('session_lead_route', 'facts_revision', 'facts_revision TEXT');
  addColumn('session_lead_route', 'process_generation', 'process_generation INTEGER');
  addColumn('session_lead_route', 'transition_id', 'transition_id TEXT');
  addColumn('session_lead_token', 'profile_fingerprint', 'profile_fingerprint TEXT');
  addColumn('session_lead_token', 'facts_revision', 'facts_revision TEXT');
  addColumn('session_lead_token', 'process_generation', 'process_generation INTEGER');
  addColumn('session_lead_token', 'transition_id', 'transition_id TEXT');
  addColumn('session_lead_token', 'bindings_json', "bindings_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(bindings_json))");
  addColumn('session_lead_token', 'provider_thread_id', 'provider_thread_id TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_lead_token_staging (
      ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      agent TEXT NOT NULL CHECK(agent IN ('claude','codex')),
      route_id TEXT NOT NULL, alias TEXT NOT NULL, model TEXT NOT NULL,
      token TEXT NOT NULL CHECK(token GLOB 'ctml_*'),
      bindings_json TEXT NOT NULL CHECK(json_valid(bindings_json)),
      provider_thread_id TEXT NOT NULL,
      process_generation INTEGER NOT NULL CHECK(process_generation > 0),
      transition_id TEXT NOT NULL, profile_fingerprint TEXT, facts_revision TEXT,
      created_at TEXT NOT NULL
    ) STRICT;
  `);
  // Existing tables must contain the full target column set. IF NOT EXISTS is used only to
  // make a replay against the exact current template idempotent; a partial/foreign table is
  // rejected instead of being stamped as v49.
  for (const [table, columns] of Object.entries(ownedColumns)) {
    const strict = db.prepare("SELECT strict FROM pragma_table_list WHERE name=? AND type='table'").get(table)?.strict;
    if (!hasTable(table) || strict !== 1 || columns.some((column) => !hasColumn(table, column))) {
      throw new Error(`existing v49 table is incomplete: ${table}`);
    }
  }
  const activeIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='coding_model_transition_one_active'").get()?.sql || '';
  const normalizedIndex = activeIndex.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalizedIndex.includes('create unique index coding_model_transition_one_active')
      || !normalizedIndex.includes('on coding_model_transitions(ctm_session_id)')
      || !normalizedIndex.includes("where state in ('queued','preparing','compacting','verified','handing_off','awaiting_turn')")) {
    throw new Error('existing v49 active transition index is incomplete');
  }
  setSchemaVersion(49);
  log.log('[db] Schema migrated to v49 (coding model transitions and launch ownership)');
}

module.exports = { migrateToV49 };
