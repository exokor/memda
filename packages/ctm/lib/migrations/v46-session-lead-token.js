'use strict';

// Per-session lead gateway token: the live ctml_ token a
// Claude/Codex lead runs against CTM's model proxy. The supervisor keeps that registry in CTM
// memory only, so a CTM restart that ADOPTS a surviving PTY host would otherwise lose it and
// the adopted lead's next prompt would never get a reply. One row per session, written when the
// token is registered, deleted when it is revoked; a boot adoption re-registers the same token (it
// rejoins the replay registry) and rebuilds session.lead_route from the route row.
function migrateToV46({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_lead_token (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    agent TEXT NOT NULL CHECK (agent IN ('claude','codex')),
    route_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    model TEXT NOT NULL,
    token TEXT NOT NULL CHECK (token GLOB 'ctml_*'),
    created_at TEXT NOT NULL
  )`);
  setSchemaVersion(46);
  log.log('[db] Schema migrated to v46 (session lead token)');
}

module.exports = { migrateToV46 };
