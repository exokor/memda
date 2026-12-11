'use strict';

// Per-session lead model pin: the model the user last
// chose EXPLICITLY for this session's Claude lead, replayed as `--model <pin>` on a resume because
// neither CLI keeps a chosen model on a plain resume. It is an explicit choice, never an
// observation: a model merely seen in a transcript, hook payload or session record is not a pin.
// One row per session; absent = the CLI's own default. No backfill, no seeding.
function migrateToV54({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_lead_model (
    ctm_session_id     TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
    agent              TEXT NOT NULL CHECK (agent = 'claude'),
    model              TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
    source             TEXT NOT NULL CHECK (source IN ('native-command','ctm-switch')),
    evidence_id        TEXT,
    process_generation INTEGER NOT NULL CHECK (process_generation >= 0),
    updated_at         TEXT NOT NULL
  ) STRICT`);
  setSchemaVersion(54);
  log.log('[db] Schema migrated to v54 (session lead model pin)');
}

module.exports = { migrateToV54 };
