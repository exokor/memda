'use strict';

async function ensureCtmSessionWorkspaceActivitySchema(pool, schema) {
  if (schema !== 'ctm') return false;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ctm.session_workspace_activity (
      session_id TEXT PRIMARY KEY,
      session_epoch BIGINT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
    )
  `);
  return true;
}

module.exports = { ensureCtmSessionWorkspaceActivitySchema };
