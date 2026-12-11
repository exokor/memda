'use strict';

// Schema v3: Add multi-tier title-fallback columns to agent_sessions.
//
// Columns added (all nullable TEXT):
//   - last_user_content     — text of the most recent user message
//   - first_assistant_text  — first non-empty assistant text reply
//   - rename_name           — value captured from a `/rename X` user command
//
// agent_sessions is the live-ingest source of truth populated by provider
// detection/import and consumed by pickDisplayTitle.
//
// Idempotent: pre-checks each column against PRAGMA table_info.
//
// Ported from upstream claude-code-history-viewer v1.11.0 (items I + J).
//
// Extracted verbatim from db.js's inline migrateToV3 (per-version extraction).

function migrateToV3(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();
  const addColIfMissing = (table, col, type) => {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.find(c => c.name === col)) {
      d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
    }
  };
  addColIfMissing('agent_sessions', 'last_user_content', 'TEXT');
  addColIfMissing('agent_sessions', 'first_assistant_text', 'TEXT');
  addColIfMissing('agent_sessions', 'rename_name', 'TEXT');
  setSchemaVersion(3);
  console.log('[db] Schema migrated to v3 (title-fallback columns)');
}

module.exports = { migrateToV3 };
