'use strict';

const { MAX_DURABLE_TEXT_BYTES } = require('./conversation-admission');

const CONTRACT_VERSION = 2;
const VERIFIED_BOOT_AUTHORITY_ENV = 'CTM_CONVERSATION_STORAGE_V2_VERIFIED_BOOT';
const VERIFIED_BOOT_AUTHORITY_VALUE = 'verified';
const MAX_INSPECTION_VIOLATION_COUNT = 1_000_000;

function conversationStorageV2BootAuthorityIsVerified(env = process.env) {
  return String(env?.[VERIFIED_BOOT_AUTHORITY_ENV] || '') === VERIFIED_BOOT_AUTHORITY_VALUE;
}

const CTM_RETIRED_HISTORY_TABLES = Object.freeze([
  'session_message_rows_fts',
  'session_message_rows',
  'session_message_rows_generations',
  'session_message_row_cursors',
  'session_message_exclusions',
  'session_rows_dedup_state',
  'memda_history_projection_manifests',
  'memda_projection_shrink_audit',
  'conversation_retained_history_guard_v2',
]);

const CTM_RETAINED_HISTORY_TABLES = Object.freeze(new Set());

// These tables contain cursors, hashes, counters, or bounded control state. They
// are intentionally distinct from message/event stores: normal post-migration
// runtime writes may populate them without recreating legacy conversation data.
const CTM_POST_BOOT_CONTROL_TABLES = Object.freeze(new Set([
  'conversation_sources',
  'conversation_source_members',
  'conversation_source_debt',
  'conversation_source_manifest',
  'conversation_reindex_plan',
  'conversation_reindex_debt',
  'conversation_projection_state',
  'conversation_update_outbox',
  'conversation_content_generations',
  'conversation_import_audit_state',
  'conversation_import_source_stats',
  'session_message_exclusions',
  'session_message_row_cursors',
  'session_rows_dedup_state',
  'transcript_byte_backfill_ranges',
  'transcript_fts_backfill_state',
  'transcript_row_backfill_cursors',
  'ctm_runtime_input_envelopes',
  'ctm_runtime_route_snapshots',
  'ctm_runtime_approvals',
  'permission_log',
  'approval_decisions',
  'approval_observations',
]));

// Current runtime-owned v2/cursor schemas are distinct from legacy
// derivatives. Staging enforces the closed durable-text kinds, cutover owns a
// bounded parser continuation, and transcript_files owns live source cursors.
// Normal runtime activity may populate them after the one-time migration, so
// a completed marker must not reinterpret them as restored legacy tables.
const CTM_POST_BOOT_RUNTIME_TABLES = Object.freeze(new Set([
  'conversation_session_cutover_v2',
  'conversation_import_stage_v2',
  'transcript_files',
]));

const CTM_CONTENT_BEARING_TABLES = Object.freeze(new Set([
  ...CTM_RETIRED_HISTORY_TABLES,
  'session_messages_fts',
  'transcript_events_fts',
  'session_messages',
  'transcript_events',
  'session_conversations',
  'conversation_projection_staging',
]));

// This is a discovery boundary, not an admission list. Known tables are still
// classified by the retained/control/content rules above and by the migration
// inspector's explicit checks. A populated conversation-domain table absent
// from this fixed set is fail-closed instead of being silently ignored.
const CONVERSATION_TABLE_NAME_RE = /^(?:conversation_|session_message(?:s|_rows)?(?:_|$)|transcript_)/;

const CTM_KNOWN_CONVERSATION_TABLES = Object.freeze(new Set([
  ...CTM_RETAINED_HISTORY_TABLES,
  ...CTM_POST_BOOT_CONTROL_TABLES,
  ...CTM_POST_BOOT_RUNTIME_TABLES,
  ...CTM_CONTENT_BEARING_TABLES,
  'conversation_retained_history_guard_v2',
  'conversation_text_items_v2',
  'conversation_provider_ranges_v2',
  'conversation_item_placement_v2',
  'conversation_turn_index_v2', // per-session turn index: keys + counters, no text (lib/conversation-turn-index.js)
  'conversation_ingest_cursor_v2',
  'conversation_session_generation_v2',
  'conversation_projection_outbox_v2',
  'conversation_projection_deletes_v2', // v36 change-feed delete log: session_id/stable_key/timestamps, no text
  'conversation_store_epoch_v2', // v36 change-feed store epoch: one row, random token
  // Replica clock (key + origin/seq + timestamps, no text), declared by migration v61; not
  // content-bearing. conversation_vv/conversation_local_seq are the vector and seq allocator.
  'conversation_item_clock',
  'conversation_vv',
  'conversation_local_seq',
  'conversation_storage_metrics_v2',
  'conversation_text_fts_v2',
  'conversation_events',
  'conversation_item_sources',
  'conversation_materializations',
  'conversation_artifact_provenance',
  'conversation_attachment_refs',
  'conversation_context_snapshots',
  'conversation_migration_state',
  'conversation_purge_intents',
  'conversation_purge_jobs',
  'conversation_purge_peer_acks',
  'conversation_purge_metrics',
  'conversation_integrity_audit_state',
  'conversation_integrity_audit_seen',
  'conversation_integrity_audit_reports',
  'conversation_recovery_progress',
  'conversation_usage_turn_changes_v1', // v41 usage turn-change outbox: session_id/turn_id/change_kind/epoch/ms, no text (lib/migrations/v41-conversation-usage-turn-changes.js)
]));

const FORBIDDEN_META_KEY_PARTS = Object.freeze([
  'tool',
  'reasoning',
  'thinking',
  'function',
  'permission',
  'approval',
  'command',
  'mcp',
  'computer',
  'browser',
]);

const META_DISCRIMINATOR_KEYS = Object.freeze(new Set([
  'kind',
  'type',
  'parttype',
  'sourcekind',
  'role',
]));

const FORBIDDEN_META_DISCRIMINATORS = Object.freeze(new Set([
  'tool',
  'tool_use',
  'tool_result',
  'tool_call',
  'server_tool_use',
  'reasoning',
  'reasoning_summary',
  'thinking',
  'redacted_thinking',
  'function_call',
  'function_result',
  'function_call_output',
  'mcp_call',
  'mcp_call_output',
  'computer_call',
  'computer_call_output',
  'command',
  'command_execution',
  'permission',
  'approval',
]));

const UNKNOWN_TABLE_OBJECT_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;

const INSPECTION_CODES = Object.freeze(new Set([
  'required_table_missing',
  'prohibited_columns',
  'prohibited_rows',
  'unknown_conversation_table_rows',
  'prohibited_schema',
  'prohibited_tables',
  'retained_history_guard_missing',
  'retained_history_dirty',
  'inspection_failed',
]));

// REPORT: an inspection that throws still plans a rerun, but the
// boot log names the error class -- the handful of SQLite driver codes and errno-style
// `E*` names -- instead of an empty violation list. Anything else is 'unknown_error'.
const INSPECTION_ERROR_CLASS_RE = /^(?:SQLITE_[A-Z_]{1,40}|E[A-Z]{2,20})$/;

function inspectionErrorClass(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  return typeof code === 'string' && INSPECTION_ERROR_CLASS_RE.test(code) ? code : 'unknown_error';
}

// The memda prohibited-table and table.column ids below are copied verbatim from
// _prohibitedColumns('memda') in tools/conversation-storage-v2-migration.js so that a
// memda inspection violation is nameable in the boot log instead of collapsing to
// unknown_schema_object.
const MEMDA_PROHIBITED_TABLES = Object.freeze([
  'chat_messages',
  'chat_message_parts',
  'runtime_events',
  'skill_executions',
  'coding_agent_sessions',
  'conversation_turns',
  'conversation_context_snapshots',
  'conversation_attempts',
  'conversation_context_generations',
  'conversation_events',
  'initiative_log',
  'sessions',
  'shadow_results',
  'eval_diagnostics',
  'coding_events',
]);

const MEMDA_PROHIBITED_COLUMN_IDS = Object.freeze([
  'chat_messages.attachments',
  'chat_message_parts.tool_name',
  'chat_message_parts.status',
  'chat_message_parts.title',
  'chat_message_parts.summary',
  'chat_message_parts.data_json',
  'chat_message_parts.model_projection',
  'runtime_events.message_id',
  'runtime_events.tool_name',
  'runtime_events.summary',
  'runtime_events.payload_json',
  'skill_executions.tool_calls',
  'skill_executions.tool_results',
  'skill_executions.error',
  'skill_executions.decision_reason',
  'coding_agent_sessions.tool_calls',
  'coding_agent_sessions.files_modified',
  'coding_agent_sessions.git_diff',
  'conversation_turns.attachments_json',
  'conversation_context_snapshots.messages_json',
  'conversation_context_snapshots.provider_request_ref',
  'conversation_attempts.error',
  'conversation_context_generations.messages_json',
  'conversation_events.payload_json',
  'initiative_log.state_snapshot',
  'initiative_log.reasoning',
  'initiative_log.decision_data',
  'sessions.compacted_messages',
  'sessions.metadata',
  'shadow_results.judge_reasoning',
  'shadow_results.error',
  'eval_diagnostics.tool_sequence',
]);

// The 8 inherited Memda baseline columns (packages/agent/brain/schema.js createTables(), additive-only
// ruling packages/agent/brain/migrations.js:1741-1745). Allowed while every value is empty; any other
// value is a prohibited_rows violation.
const MEMDA_BASELINE_EMPTY_COLUMNS = Object.freeze({
  'chat_messages.attachments':                        Object.freeze({ empty: null }),
  'skill_executions.decision_reason':                 Object.freeze({ empty: null }),
  'conversation_turns.attachments_json':              Object.freeze({ empty: '[]' }),
  'conversation_context_snapshots.messages_json':     Object.freeze({ empty: '[]' }),
  'conversation_context_snapshots.provider_request_ref': Object.freeze({ empty: null }),
  'conversation_attempts.error':                      Object.freeze({ empty: null }),
  'conversation_events.payload_json':                 Object.freeze({ empty: '{}' }),
  'conversation_context_generations.messages_json':   Object.freeze({ empty: '[]' }),
});
// exported next to MEMDA_PROHIBITED_COLUMN_IDS; every key MUST also be in that list.

const FIXED_INSPECTION_OBJECT_IDS = Object.freeze(new Set([
  ...CTM_KNOWN_CONVERSATION_TABLES,
  ...CTM_RETAINED_HISTORY_TABLES,
  ...CTM_POST_BOOT_CONTROL_TABLES,
  ...CTM_POST_BOOT_RUNTIME_TABLES,
  ...CTM_CONTENT_BEARING_TABLES,
  'conversation_retained_history_guard_v2',
  'conversation_text_items_v2',
  'conversation_provider_ranges_v2',
  'ctm_runtime_events.payload_json',
  'ctm_runtime_events.payload_blob',
  'session_message_rows.tool_payload',
  'session_message_rows.reasoning_payload',
  ...MEMDA_PROHIBITED_TABLES,
  ...MEMDA_PROHIBITED_COLUMN_IDS,
]));

function _unsafe(reasonCode) {
  return { safe: false, durableKind: '', reasonCode };
}

function _hasMaterialStructuredValue(value) {
  if (value == null || value === false || value === '' || value === 0) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function _metaHasForbiddenStructure(value) {
  if (Array.isArray(value)) {
    return value.some((entry) => _metaHasForbiddenStructure(entry));
  }
  if (!value || typeof value !== 'object') return false;
  for (const [rawKey, child] of Object.entries(value)) {
    const key = rawKey.trim().toLowerCase();
    if (FORBIDDEN_META_KEY_PARTS.some((part) => key.includes(part))
      && _hasMaterialStructuredValue(child)) return true;
    if (META_DISCRIMINATOR_KEYS.has(key)
      && typeof child === 'string'
      && FORBIDDEN_META_DISCRIMINATORS.has(child.trim().toLowerCase())) return true;
    if (_metaHasForbiddenStructure(child)) return true;
  }
  return false;
}

function classifyRetainedConversationRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return _unsafe('invalid_row');
  const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  if (role !== 'user' && role !== 'assistant') return _unsafe('unsupported_role');
  if (typeof row.kind !== 'string' || row.kind.trim().toLowerCase() !== 'conversation') {
    return _unsafe('unsupported_compatibility_kind');
  }
  if (Number(row.content_overflow || 0) !== 0) return _unsafe('content_overflow');
  if (typeof row.text !== 'string' || !row.text.trim()) return _unsafe('empty_text');
  if (Buffer.byteLength(row.text, 'utf8') > MAX_DURABLE_TEXT_BYTES) return _unsafe('text_too_large');

  const rawMeta = row.meta == null || String(row.meta).trim() === '' ? '{}' : row.meta;
  if (typeof rawMeta !== 'string') return _unsafe('invalid_metadata');
  let meta;
  try {
    meta = JSON.parse(rawMeta);
  } catch (_error) {
    return _unsafe('invalid_metadata');
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return _unsafe('invalid_metadata');
  if (_metaHasForbiddenStructure(meta)) return _unsafe('structured_metadata');
  return {
    safe: true,
    durableKind: role === 'user' ? 'user_prompt' : 'assistant_final',
    reasonCode: '',
  };
}

function _qualifiedColumn(prefix, column) {
  if (!prefix) return column;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) throw new TypeError('Invalid SQL row prefix');
  return `${prefix}.${column}`;
}

function _sqlStringList(values) {
  return values.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(',');
}

function retainedHistorySqlPredicate(prefix = '') {
  const col = (name) => _qualifiedColumn(prefix, name);
  const metaJson = `CASE WHEN trim(COALESCE(${col('meta')},''))='' THEN '{}' ELSE ${col('meta')} END`;
  const forbiddenKeyClauses = FORBIDDEN_META_KEY_PARTS
    .map((part) => `lower(CAST(j.key AS TEXT)) LIKE '%${part}%'`)
    .join(' OR ');
  const materialValue = `(j.type='true'
        OR (j.type IN ('integer','real') AND CAST(j.value AS REAL) != 0)
        OR (j.type='text' AND length(trim(CAST(j.value AS TEXT))) > 0)
        OR (j.type IN ('array','object') AND EXISTS (
          SELECT 1 FROM json_tree(${metaJson}) AS child WHERE child.path=j.fullkey
        )))`;
  return `lower(trim(COALESCE(${col('role')},''))) IN ('user','assistant')
    AND length(trim(COALESCE(${col('text')},''))) > 0
    AND length(CAST(COALESCE(${col('text')},'') AS BLOB)) <= ${MAX_DURABLE_TEXT_BYTES}
    AND lower(trim(COALESCE(${col('kind')},''))) = 'conversation'
    AND COALESCE(${col('content_overflow')},0) = 0
    AND json_valid(${metaJson}) = 1
    AND json_type(${metaJson}) = 'object'
    AND NOT EXISTS (
      SELECT 1 FROM json_tree(${metaJson}) AS j
       WHERE ((${forbiddenKeyClauses}) AND ${materialValue})
          OR (lower(CAST(j.key AS TEXT)) IN (${_sqlStringList([...META_DISCRIMINATOR_KEYS])})
              AND lower(trim(CAST(j.value AS TEXT))) IN (${_sqlStringList([...FORBIDDEN_META_DISCRIMINATORS])}))
    )`;
}

function sanitizeInspectionViolations(violations) {
  if (!Array.isArray(violations)) return [];
  const merged = new Map();
  for (const violation of violations) {
    if (!violation || typeof violation !== 'object' || Array.isArray(violation)) continue;
    if (typeof violation.code !== 'string' || !INSPECTION_CODES.has(violation.code)) continue;
    const objectId = violation.code === 'inspection_failed'
      ? (typeof violation.objectId === 'string'
        && (violation.objectId === 'unknown_error'
          || INSPECTION_ERROR_CLASS_RE.test(violation.objectId))
        ? violation.objectId
        : 'unknown_error')
      : (typeof violation.objectId === 'string'
        && (FIXED_INSPECTION_OBJECT_IDS.has(violation.objectId)
          || (violation.code === 'unknown_conversation_table_rows'
            && UNKNOWN_TABLE_OBJECT_ID_RE.test(violation.objectId)))
        ? violation.objectId
        : 'unknown_schema_object');
    const count = Number(violation.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const key = `${violation.code}\0${objectId}`;
    const prior = merged.get(key) || 0;
    merged.set(key, Math.min(MAX_INSPECTION_VIOLATION_COUNT,
      prior + Math.min(MAX_INSPECTION_VIOLATION_COUNT, Math.floor(count))));
  }
  return [...merged.entries()]
    .map(([key, count]) => {
      const [code, objectId] = key.split('\0');
      return { code, objectId, count };
    })
    .sort((left, right) => left.code.localeCompare(right.code)
      || left.objectId.localeCompare(right.objectId));
}

module.exports = {
  CONTRACT_VERSION,
  VERIFIED_BOOT_AUTHORITY_ENV,
  VERIFIED_BOOT_AUTHORITY_VALUE,
  conversationStorageV2BootAuthorityIsVerified,
  CTM_RETIRED_HISTORY_TABLES,
  CTM_RETAINED_HISTORY_TABLES,
  CTM_POST_BOOT_CONTROL_TABLES,
  CTM_POST_BOOT_RUNTIME_TABLES,
  CTM_CONTENT_BEARING_TABLES,
  CTM_KNOWN_CONVERSATION_TABLES,
  CONVERSATION_TABLE_NAME_RE,
  MEMDA_PROHIBITED_TABLES,
  MEMDA_PROHIBITED_COLUMN_IDS,
  MEMDA_BASELINE_EMPTY_COLUMNS,
  classifyRetainedConversationRow,
  retainedHistorySqlPredicate,
  sanitizeInspectionViolations,
  inspectionErrorClass,
};
