'use strict';

const { readCodexRolloutMetadata } = require('../session-history');

// Schema v7: Persist provider-native thread lineage on agent_sessions.
//
// Codex stores subagent threads as normal rollout JSONL files, with parentage in
// session_meta. If CTM drops that metadata, recent-session indexing treats every
// subagent rollout as a standalone CTM tab. Keep the provider-native lineage on
// agent_sessions so catalog/search code can distinguish top-level sessions from
// child threads without title/path heuristics.
//
// Extracted verbatim from db.js's inline migrateToV7 (per-version extraction).
// `normalizeAgentThreadLineage` is db.js's own `_normalizeAgentThreadLineage`, passed
// in via deps because it is shared with non-migration call sites.

function migrateToV7(deps) {
  const { getDb, setSchemaVersion, normalizeAgentThreadLineage } = deps;
  const d = getDb();
  const addColIfMissing = (table, col, type) => {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.find(c => c.name === col)) {
      d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
    }
  };
  addColIfMissing('agent_sessions', 'thread_source', "TEXT DEFAULT ''");
  addColIfMissing('agent_sessions', 'parent_agent_session_id', "TEXT DEFAULT ''");
  addColIfMissing('agent_sessions', 'agent_nickname', "TEXT DEFAULT ''");
  addColIfMissing('agent_sessions', 'agent_role', "TEXT DEFAULT ''");
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_parent_session ON agent_sessions(parent_agent_session_id)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_thread_source ON agent_sessions(thread_source)');

  let backfilled = 0;
  try {
    const rows = d.prepare(`
      SELECT agent_session_id, jsonl_path
      FROM agent_sessions
      WHERE jsonl_path IS NOT NULL AND jsonl_path != ''
        AND (
          COALESCE(thread_source, '') = ''
          OR COALESCE(parent_agent_session_id, '') = ''
          OR COALESCE(agent_nickname, '') = ''
          OR COALESCE(agent_role, '') = ''
        )
    `).all();
    const upd = d.prepare(`
      UPDATE agent_sessions
      SET
        thread_source = COALESCE(NULLIF(@thread_source, ''), thread_source),
        parent_agent_session_id = COALESCE(NULLIF(@parent_agent_session_id, ''), parent_agent_session_id),
        agent_nickname = COALESCE(NULLIF(@agent_nickname, ''), agent_nickname),
        agent_role = COALESCE(NULLIF(@agent_role, ''), agent_role),
        updated_at = datetime('now')
      WHERE agent_session_id = @agent_session_id
    `);
    const txn = d.transaction(() => {
      for (const row of rows) {
        let meta = null;
        try { meta = readCodexRolloutMetadata(row.jsonl_path); } catch {}
        if (!meta) continue;
        const lineage = normalizeAgentThreadLineage({ jsonlPath: row.jsonl_path, provider: 'codex' }, { provider: 'codex' });
        if (!lineage.thread_source && !lineage.parent_agent_session_id && !lineage.agent_nickname && !lineage.agent_role) continue;
        upd.run({ agent_session_id: row.agent_session_id, ...lineage });
        backfilled++;
      }
    });
    txn();
  } catch (e) {
    console.error('[db] v7 provider lineage backfill error:', e.message);
  }
  setSchemaVersion(7);
  console.log(`[db] Schema migrated to v7 (provider thread lineage, backfilled=${backfilled})`);
}

module.exports = { migrateToV7 };
