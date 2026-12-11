'use strict';

// Schema v6: Persist session-scoped model preferences.
//
// startup_tasks.model_id is a restore hint and intentionally has no provider
// identity. Memda session model changes need a CTM-owned durable preference so
// one tab's model switch cannot mutate Memda global defaults or another tab.
//
// Extracted verbatim from db.js's inline migrateToV6 (per-version extraction).

function migrateToV6(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();
  d.exec(`
    CREATE TABLE IF NOT EXISTS session_model_preferences (
      ctm_session_id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL DEFAULT 'memda',
      provider_type TEXT NOT NULL DEFAULT '',
      provider_id TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      registry_id TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'session',
      source TEXT NOT NULL DEFAULT 'user',
      pinned INTEGER NOT NULL DEFAULT 1,
      reasoning_effort TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (ctm_session_id) REFERENCES ctm_sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_session_model_preferences_agent
      ON session_model_preferences(agent_type, updated_at DESC);
  `);
  setSchemaVersion(6);
  console.log('[db] Schema migrated to v6 (session model preferences)');
}

module.exports = { migrateToV6 };
