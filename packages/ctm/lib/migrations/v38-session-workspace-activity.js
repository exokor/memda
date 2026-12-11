'use strict';

function migrateToV38({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_workspace_activity (
    session_id TEXT PRIMARY KEY,
    session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  setSchemaVersion(38);
  log.log('[db] Schema migrated to v38 (session workspace activity)');
}

module.exports = { migrateToV38 };
