'use strict';

// Replay-safe schema ensure shared by the deployed v48 migration and source v49.
// Main has shipped v48 for the preference mirror; transition storage is now v49
// and may call this ensure without stamping an intermediate schema version.
const MIRROR_BASE_COLUMNS = Object.freeze([
  'scope_key', 'agent', 'lane', 'model', 'route_id', 'identity_id', 'display', 'effort', 'updated_at', 'mirrored_at',
]);
const LAUNCH_BASE_COLUMNS = Object.freeze([
  'ctm_session_id', 'agent', 'kind', 'model', 'source', 'origin', 'reason', 'route_id', 'launched_at',
]);
const LAUNCH_OWNER_COLUMNS = Object.freeze(['process_generation', 'harness', 'provider_thread_id']);

function ensureDelegatePrefMirrorSchema({ getDb, includeLaunchOwnerColumns = false } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  const requireColumns = (table, expected) => {
    const actual = columns(table);
    if (expected.some((column) => !actual.has(column))) {
      throw new Error(`existing delegate preference schema is incomplete: ${table}`);
    }
    return actual;
  };

  if (!hasTable('delegate_pref_mirror')) {
    db.exec(`CREATE TABLE delegate_pref_mirror (
      scope_key   TEXT PRIMARY KEY,
      agent       TEXT NOT NULL CHECK (agent IN ('claude','codex')),
      lane        TEXT NOT NULL CHECK (lane IN ('native','routed','inherit')),
      model       TEXT NOT NULL DEFAULT '',
      route_id    TEXT NOT NULL DEFAULT '',
      identity_id TEXT NOT NULL DEFAULT '',
      display     TEXT NOT NULL DEFAULT '',
      effort      TEXT NOT NULL DEFAULT '',
      updated_at  TEXT,
      mirrored_at TEXT NOT NULL
    )`);
  }
  requireColumns('delegate_pref_mirror', MIRROR_BASE_COLUMNS);

  // No FOREIGN KEY to ctm_sessions(id): launch truth can be written before the
  // link upsert creates ctm_sessions, and it deliberately survives ordinary
  // process handoff until exact lifetime deletion.
  if (!hasTable('session_subagent_pick_launch')) {
    db.exec(`CREATE TABLE session_subagent_pick_launch (
      ctm_session_id TEXT PRIMARY KEY,
      agent       TEXT NOT NULL CHECK (agent IN ('claude','codex')),
      kind        TEXT NOT NULL CHECK (kind IN ('none','native','inherit','routed','unservable')),
      model       TEXT NOT NULL DEFAULT '',
      source      TEXT NOT NULL DEFAULT '',
      origin      TEXT NOT NULL DEFAULT '',
      reason      TEXT NOT NULL DEFAULT '',
      route_id    TEXT NOT NULL DEFAULT '',
      launched_at TEXT NOT NULL
    )`);
  }
  let launchColumns = requireColumns('session_subagent_pick_launch', LAUNCH_BASE_COLUMNS);
  if (includeLaunchOwnerColumns) {
    for (const [column, declaration] of [['process_generation', 'process_generation INTEGER'],
      ['harness', 'harness TEXT'], ['provider_thread_id', 'provider_thread_id TEXT']]) {
      if (!launchColumns.has(column)) db.exec(`ALTER TABLE session_subagent_pick_launch ADD COLUMN ${declaration}`);
      launchColumns = columns('session_subagent_pick_launch');
    }
    requireColumns('session_subagent_pick_launch', [...LAUNCH_BASE_COLUMNS, ...LAUNCH_OWNER_COLUMNS]);
    const ownerInfo = db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all()
      .filter((row) => LAUNCH_OWNER_COLUMNS.includes(row.name));
    if (ownerInfo.length !== LAUNCH_OWNER_COLUMNS.length || ownerInfo.some((row) => row.notnull !== 0)) {
      throw new Error('existing delegate preference launch owner columns must be nullable');
    }
  }
}

// Keep the published v48 schema and marker unchanged.
function migrateToV48({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  ensureDelegatePrefMirrorSchema({ getDb });
  setSchemaVersion(48);
  log.log('[db] Schema migrated to v48 (delegate pref mirror)');
}

module.exports = { migrateToV48, ensureDelegatePrefMirrorSchema };
