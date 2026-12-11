'use strict';

const SKILL_META_COLUMN_NAMES = Object.freeze([
  'id', 'name', 'description', 'trigger_type', 'trigger_config', 'execution', 'enabled',
  'success_count', 'failure_count', 'last_run', 'last_result', 'config_values',
  'import_source_tool', 'import_source_path', 'import_content_hash', 'import_customized',
  'import_update_available', 'import_updated_at', 'auto_disabled_at', 'auto_disabled_reason',
  'auto_disabled_attempts', 'last_probe_at', 'auth_profile_id', 'archived_at',
  'archive_reason', 'restore_enabled', 'created_at',
]);
const SKILL_META_RESULT_BUDGET_BYTES = 256 * 1024;

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function boundSkillMetaRows(rows, maxBytes = SKILL_META_RESULT_BUDGET_BYTES) {
  if (serializedBytes(rows) <= maxBytes) return rows;

  let low = 0;
  let high = rows.length;
  let best = [];
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = rows.slice(0, count);
    if (candidate.length > 0) {
      candidate[0] = {
        ...candidate[0],
        truncated: true,
        projected_remaining: rows.length - count,
      };
    }
    if (serializedBytes(candidate) <= maxBytes) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  if (best.length === 0 && rows.length > 0) {
    const error = new Error(`listSkillsMeta result exceeds ${maxBytes} bytes`);
    error.code = 'MEMDA_QUERY_RESULT_TOO_LARGE';
    error.op = 'listSkillsMeta';
    error.resultBytes = serializedBytes(rows.slice(0, 1));
    error.maxResultBytes = maxBytes;
    throw error;
  }
  best.truncated = true;
  best.projected_remaining = rows.length - best.length;
  return best;
}

module.exports = {
  SKILL_META_COLUMN_NAMES,
  SKILL_META_RESULT_BUDGET_BYTES,
  boundSkillMetaRows,
};
