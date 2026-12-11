'use strict';

const { ensureCtmSessionWorkspaceActivitySchema } = require('./session-workspace-activity-schema');

async function ensureCtmPermissionResolutionIndexes(pool, schema) {
  if (schema !== 'ctm') return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'approval_decisions'`,
    [schema],
  );
  if (!rows?.length) return false;
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_decisions_memda_intent
      ON ctm.approval_decisions(intent_hash) WHERE intent_hash != ''
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_decisions_memda_resolution
      ON ctm.approval_decisions(resolution_id) WHERE resolution_id != ''
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_approval_decisions_memda_forward
      ON ctm.approval_decisions(forward_state, forward_updated_at) WHERE forward_state != ''
  `);
  return true;
}

module.exports = { ensureCtmPermissionResolutionIndexes, ensureCtmSessionWorkspaceActivitySchema };
