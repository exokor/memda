'use strict';

// Per-session lead gateway route: one row per Claude/Codex
// lead session holding the gateway route (route_id + model) its lead runs on. Neither CLI keeps a
// routed gateway target on a plain resume, so CTM stores it here and re-applies it — with a fresh
// token — on every launch/restore/auto-restart of that session. One row per session; absent = the
// session runs on its native model.
function migrateToV45({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_lead_route (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    agent TEXT NOT NULL CHECK (agent IN ('claude','codex')),
    route_id TEXT NOT NULL,
    model TEXT NOT NULL,
    display TEXT NOT NULL DEFAULT '',
    context_window INTEGER,
    updated_at TEXT NOT NULL
  )`);
  setSchemaVersion(45);
  log.log('[db] Schema migrated to v45 (session lead route)');
}

module.exports = { migrateToV45 };
