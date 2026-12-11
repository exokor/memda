'use strict';

// session_resume_lineage writer. The table
// lives in the BASE database (migration v33); callers pass the base handle. Until the migration has
// run the insert fails with code `lineage_table_missing` instead of a bare SQLite error.

function insertResumeLineage(db, row = {}) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_resume_lineage'").get()) {
    const error = new Error('session_resume_lineage table is missing (migration v33 not applied)');
    error.code = 'lineage_table_missing';
    throw error;
  }
  db.prepare(`
    INSERT INTO session_resume_lineage
      (agent_session_id, provider, source_ctm_session_id, source_agent_session_id,
       seed_path, seed_bytes, seed_sha256, coverage_json, created_at_ms)
    VALUES (@agentSessionId, @provider, @sourceCtmSessionId, @sourceAgentSessionId,
       @seedPath, @seedBytes, @seedSha256, @coverageJson, @createdAtMs)
  `).run({
    agentSessionId: String(row.agentSessionId || ''),
    provider: String(row.provider || ''),
    sourceCtmSessionId: String(row.sourceCtmSessionId || ''),
    sourceAgentSessionId: String(row.sourceAgentSessionId || ''),
    seedPath: String(row.seedPath || ''),
    seedBytes: Number(row.seedBytes),
    seedSha256: String(row.seedSha256 || ''),
    coverageJson: String(row.coverageJson || '{}'),
    createdAtMs: Number(row.createdAtMs) || Date.now(),
  });
  return { agentSessionId: String(row.agentSessionId || '') };
}

module.exports = { insertResumeLineage };
