'use strict';

// Schema v11: link a converted Claude Desktop conversation to its resumable Claude Code
// fork. A read-only Desktop conversation can be snapshot-and-forked into a real Code session
// (see lib/claude-desktop-sessions.js materializeForkTranscript); we record the originating
// Desktop uuid on the fork's agent_sessions row so the same conversation is never offered for
// conversion twice — the sidebar shows "Resume fork" instead. Idempotent via PRAGMA pre-check.
//
// Extracted verbatim from db.js's inline migrateToV11 (per-version extraction).

function migrateToV11(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();
  const cols = d.prepare('PRAGMA table_info(agent_sessions)').all();
  if (!cols.find((c) => c.name === 'forked_from_desktop_uuid')) {
    d.prepare("ALTER TABLE agent_sessions ADD COLUMN forked_from_desktop_uuid TEXT DEFAULT ''").run();
  }
  d.exec("CREATE INDEX IF NOT EXISTS idx_agent_forked_desktop ON agent_sessions(forked_from_desktop_uuid) WHERE forked_from_desktop_uuid != ''");
  setSchemaVersion(11);
  console.log('[db] Schema migrated to v11 (Claude Desktop fork linkage)');
}

module.exports = { migrateToV11 };
