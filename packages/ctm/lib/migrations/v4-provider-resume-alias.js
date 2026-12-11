'use strict';

// Schema v4: preserve provider resume aliases separately from canonical
// agent_session_id. Codex can resume by a thread id whose rollout filename
// contains the actual JSONL agent id; agent_session_id must stay tied to the
// JSONL filename while provider_resume_id stores the resumable alias.
//
// Extracted verbatim from db.js's inline migrateToV4 (per-version extraction).

function migrateToV4(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();
  const cols = d.prepare('PRAGMA table_info(agent_sessions)').all();
  if (!cols.find(c => c.name === 'provider_resume_id')) {
    d.prepare("ALTER TABLE agent_sessions ADD COLUMN provider_resume_id TEXT DEFAULT ''").run();
  }
  setSchemaVersion(4);
  console.log('[db] Schema migrated to v4 (provider resume aliases)');
}

module.exports = { migrateToV4 };
