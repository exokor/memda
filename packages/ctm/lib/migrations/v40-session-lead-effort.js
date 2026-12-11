'use strict';

// Per-session lead reasoning-effort the user chose in the picker (R2-D3): neither CLI keeps a chosen
// effort on a plain resume, so CTM stores it here and re-applies it on every launch/resume of that
// session. One row per session; absent = model default.
function migrateToV40({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_lead_effort (
    ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    effort TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  setSchemaVersion(40);
  log.log('[db] Schema migrated to v40 (session lead effort)');
}

module.exports = { migrateToV40 };
