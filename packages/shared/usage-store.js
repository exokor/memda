'use strict';

// Durable, usage-only evidence store. This deliberately accepts a narrow
// observation shape and serializes only normalized accounting/cache evidence.
const crypto = require('node:crypto');
const { normalizeTokenUsage, normalizeCacheObservation } = require('./usage-contract');
const { reduceUsageObservations, computeUsageMetrics } = require('./usage-accounting');
const { normalizeUsageMetadata } = require('./usage-evidence-metadata');
const { normalizeStructuredUsageFacts } = require('./usage-structured-facts');

const MAX_BATCH = 500;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_SUMMARY = 10000;
const MAX_CHECKPOINT_READ = 5000;
const ID_LIMIT = 160;
const REASON_LIMIT = 240;
const FIELDS = ['source_record_id', 'source', 'observation_type', 'source_stream_id', 'epoch', 'attempt_id', 'logical_call_id', 'response_id', 'session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'provider', 'requested_model', 'served_model', 'feature', 'status', 'outcome', 'pricing_basis', 'content_generation', 'scope', 'retry_of'];
const OPAQUE_TOKEN = /^[A-Za-z0-9._:@/+\-]+$/;
const PRICING_BASIS = new Set(['provider', 'estimate', 'manual', 'none', 'unknown']);

function text(value, field, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new TypeError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new TypeError(`${field} must be a scalar token`);
  const result = String(value).trim();
  if (!result || !OPAQUE_TOKEN.test(result)) throw new TypeError(`${field} must be an opaque token`);
  if (result.length > ID_LIMIT) throw new RangeError(`${field} exceeds ${ID_LIMIT} characters`);
  return result;
}
function label(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' && typeof value !== 'number') throw new TypeError(`${field} must be a scalar label`);
  const result = String(value).trim();
  if (result.length > ID_LIMIT || /[\x00-\x1f]/.test(result)) throw new RangeError(`${field} is not a bounded label`);
  return result || null;
}
function timestamp(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError(`${field} must be an ISO-8601 timestamp with zone`);
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) throw new TypeError(`${field} must be an ISO-8601 timestamp with zone`);
  return new Date(milliseconds).toISOString();
}
function integer(value, field, { min = 0, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min) throw new TypeError(`${field} must be a safe integer >= ${min}`);
  return result;
}
function bool(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') throw new TypeError(`${field} must be boolean`);
  return value;
}
function number(value, field) {
  if (value === undefined || value === null) return null;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw new TypeError(`${field} must be a non-negative number`);
  return result;
}
function stableId(owner, source, recordId, revision) {
  return crypto.createHash('sha256').update(`${owner}\u0000${source}\u0000${recordId}\u0000${revision}`).digest('hex');
}
function encodeCursor(row) {
  return Buffer.from(JSON.stringify([row.occurred_at, row.owner, row.observation_id])).toString('base64url');
}
function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed.some((item) => typeof item !== 'string')) throw new Error('invalid');
    return parsed;
  } catch { throw new TypeError('invalid usage cursor'); }
}
function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function upgradeUsageSourceRecordPurgeFenceRowid(db) {
  const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_source_record_purge_fences'").get()?.sql || '';
  if (!/\bWITHOUT\s+ROWID\b/i.test(definition)) return;
  const legacyTable = 'usage_source_record_purge_fences__rowid_upgrade';
  db.transaction(() => {
    db.exec(`ALTER TABLE usage_source_record_purge_fences RENAME TO ${legacyTable}`);
    db.exec(`CREATE TABLE usage_source_record_purge_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,source,source_record_id)
    )`);
    db.exec(`INSERT INTO usage_source_record_purge_fences
      (owner,session_id,source,source_record_id,content_generation,fenced_at)
      SELECT owner,session_id,source,source_record_id,content_generation,fenced_at
      FROM ${legacyTable}`);
    db.exec(`DROP TABLE ${legacyTable}`);
  })();
}

function migrateUsageTurnAttributions(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_turn_attributions'").get();
  if (!exists) return false;
  const columns = new Set(db.prepare('PRAGMA table_info(usage_turn_attributions)').all().map((row) => row.name));
  if (columns.has('target_session_id') && columns.has('invocation_id') && columns.has('invocation_generation')) return false;
  const migrate = () => {
    db.exec(`DROP TABLE IF EXISTS usage_turn_attributions_target_migration;
      CREATE TABLE usage_turn_attributions_target_migration (
        owner TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
        attribution_revision INTEGER NOT NULL, source_revision INTEGER NOT NULL CHECK(source_revision>=1), session_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL, invocation_id TEXT,
        invocation_generation INTEGER CHECK(invocation_generation IS NULL OR invocation_generation>=1),
        content_generation INTEGER,
        state TEXT NOT NULL CHECK(state IN ('resolved','pending','unresolved','revoked')),
        turn_id TEXT, prompt_stable_key TEXT,
        proof_kind TEXT NOT NULL CHECK(proof_kind IN ('prompt_digest','provider_turn','spawn_chain','source_position','none')),
        proof_digest TEXT, decision_digest TEXT NOT NULL, reason TEXT,
        source_stream_id TEXT, source_fence TEXT, root_agent_session_id TEXT,
        member_source_id TEXT, first_byte_start INTEGER, first_record_at TEXT,
        source_position_key TEXT, conversation_epoch TEXT, algorithm_version INTEGER NOT NULL,
        decided_at_ms INTEGER NOT NULL,
        PRIMARY KEY(owner, source, source_record_id, target_session_id, attribution_revision),
        CHECK((state='resolved' AND proof_kind!='none' AND content_generation IS NOT NULL AND turn_id IS NOT NULL
            AND proof_digest IS NOT NULL AND (proof_kind='source_position' OR prompt_stable_key IS NOT NULL))
          OR (state!='resolved' AND turn_id IS NULL AND prompt_stable_key IS NULL AND proof_kind='none')),
        CHECK(proof_kind!='source_position' OR (source_stream_id IS NOT NULL AND source_fence IS NOT NULL
          AND root_agent_session_id IS NOT NULL AND member_source_id IS NOT NULL AND first_byte_start>=0
          AND first_record_at IS NOT NULL AND source_position_key IS NOT NULL))
      ) STRICT;`);
    const oldColumns = [...columns];
    const fields = ['owner','source','source_record_id','attribution_revision','source_revision','session_id','content_generation','state','turn_id','prompt_stable_key',
      'proof_kind','proof_digest','decision_digest','reason','source_stream_id','source_fence','root_agent_session_id','member_source_id','first_byte_start','first_record_at',
      'source_position_key','conversation_epoch','algorithm_version','decided_at_ms'];
    const values = fields.map((field) => oldColumns.includes(field) ? field : 'NULL');
    db.exec(`INSERT INTO usage_turn_attributions_target_migration
      (${fields.join(',')},target_session_id,invocation_id,invocation_generation)
      SELECT ${values.join(',')},session_id,NULL,NULL FROM usage_turn_attributions`);
    db.exec('DROP TABLE usage_turn_attributions; ALTER TABLE usage_turn_attributions_target_migration RENAME TO usage_turn_attributions;');
  };
  if (db.inTransaction) migrate(); else db.transaction(migrate)();
  return true;
}

function ensureUsageSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('sqlite db is required');
  migrateUsageTurnAttributions(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_observations (
      owner TEXT NOT NULL, observation_id TEXT NOT NULL,
      source_record_id TEXT NOT NULL, source TEXT NOT NULL, observation_type TEXT NOT NULL,
      source_stream_id TEXT, epoch TEXT, sequence INTEGER, revision INTEGER NOT NULL,
      attempt_id TEXT, logical_call_id TEXT, response_id TEXT, session_id TEXT,
      origin_prompt_id TEXT, execution_id TEXT, agent_run_id TEXT, parent_agent_run_id TEXT,
      provider TEXT, requested_model TEXT, served_model TEXT, feature TEXT, status TEXT, outcome TEXT,
      scope TEXT, retry_of TEXT, reset INTEGER, baseline INTEGER,
      usage_final INTEGER, correction INTEGER NOT NULL DEFAULT 0, correction_reason TEXT,
      active INTEGER, occurred_at TEXT NOT NULL, observed_at TEXT NOT NULL,
      cost_usd REAL, pricing_basis TEXT, content_generation INTEGER,
      usage_json TEXT NOT NULL, cache_json TEXT, accounting_metadata_json TEXT,
      PRIMARY KEY(owner, observation_id),
      UNIQUE(owner, source, source_record_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_observations_session_consumption ON usage_observations(session_id, occurred_at, owner, observation_id);
    CREATE INDEX IF NOT EXISTS idx_usage_observations_prompt_consumption ON usage_observations(origin_prompt_id, occurred_at, owner, observation_id);
    CREATE INDEX IF NOT EXISTS idx_usage_observations_source_consumption ON usage_observations(source, occurred_at, owner, observation_id);
    CREATE TABLE IF NOT EXISTS usage_purge_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner, session_id, prompt_id)
    );
    CREATE TABLE IF NOT EXISTS usage_source_record_purge_fences (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
      content_generation INTEGER, fenced_at TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,source,source_record_id)
    );
    CREATE TABLE IF NOT EXISTS usage_source_checkpoints (
      owner TEXT NOT NULL, source_stream_id TEXT NOT NULL, process_incarnation TEXT NOT NULL,
      consumed_byte_offset INTEGER, observed_at TEXT NOT NULL,
      PRIMARY KEY(owner, source_stream_id)
    );
    CREATE TABLE IF NOT EXISTS usage_owner_revisions (
      owner TEXT PRIMARY KEY, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_source_first_anchors (
      owner TEXT NOT NULL, source TEXT NOT NULL CHECK(source='claude_transcript'), source_record_id TEXT NOT NULL,
      session_id TEXT NOT NULL, content_generation INTEGER, source_revision INTEGER NOT NULL,
      source_stream_id TEXT NOT NULL, file_identity TEXT NOT NULL, first_byte_start INTEGER NOT NULL CHECK(first_byte_start>=0),
      first_record_at TEXT NOT NULL,
      source_line_digest TEXT NOT NULL CHECK(length(source_line_digest)=64 AND source_line_digest NOT GLOB '*[^0-9a-f]*'),
      recorded_at_ms INTEGER NOT NULL CHECK(recorded_at_ms>=0),
      PRIMARY KEY(owner,source,source_record_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_anchor_replay_cursors (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, source_stream_id TEXT NOT NULL,
      file_identity TEXT NOT NULL, file_size INTEGER NOT NULL CHECK(file_size>=0), file_mtime_ms REAL NOT NULL CHECK(file_mtime_ms>=0),
      scanned_byte_offset INTEGER NOT NULL CHECK(scanned_byte_offset>=0 AND scanned_byte_offset<=file_size),
      completed INTEGER NOT NULL CHECK(completed IN (0,1)), updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
      PRIMARY KEY(owner,session_id,source_stream_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_prompt_tasks (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, prompt_seq INTEGER NOT NULL,
      rule_task_id TEXT NOT NULL, rule_source TEXT NOT NULL CHECK (rule_source IN ('first','divider','nudge','own')),
      judge_task_id TEXT, judge_label TEXT CHECK (judge_label IN ('continues_current_task','starts_new_task','fallback')), judge_probability REAL, judge_model TEXT,
      user_task_id TEXT, rule_version INTEGER NOT NULL, decided_at TEXT NOT NULL,
      PRIMARY KEY (owner, session_id, prompt_id));
    CREATE INDEX IF NOT EXISTS idx_usage_prompt_tasks_rule  ON usage_prompt_tasks(owner, session_id, rule_task_id);
    CREATE INDEX IF NOT EXISTS idx_usage_prompt_tasks_judge ON usage_prompt_tasks(owner, session_id, judge_task_id);
    CREATE TABLE IF NOT EXISTS usage_task_mapping_coverage (
      owner TEXT PRIMARY KEY CHECK(owner='ctm'),
      source_revision INTEGER NOT NULL DEFAULT 0 CHECK(source_revision>=0),
      source_row_count_current INTEGER NOT NULL DEFAULT 0 CHECK(source_row_count_current>=0),
      receipt_source_revision INTEGER,
      conversation_epoch TEXT,
      source_row_count INTEGER NOT NULL DEFAULT 0 CHECK(source_row_count>=0),
      mapped_row_count INTEGER NOT NULL DEFAULT 0 CHECK(mapped_row_count>=0),
      unresolved_row_count INTEGER NOT NULL DEFAULT 0 CHECK(unresolved_row_count>=0),
      source_digest TEXT,
      mapping_digest TEXT,
      exception_counts_json TEXT NOT NULL DEFAULT '{}',
      complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN (0,1)),
      completed_at_ms INTEGER,
      scan_status TEXT NOT NULL DEFAULT 'idle' CHECK(scan_status IN ('idle','scanning','complete')),
      scan_source_revision INTEGER,
      scan_after_session_id TEXT,
      scan_in_progress_session_id TEXT,
      scan_after_prompt_id TEXT,
      scan_source_row_count INTEGER NOT NULL DEFAULT 0 CHECK(scan_source_row_count>=0),
      scan_mapped_row_count INTEGER NOT NULL DEFAULT 0 CHECK(scan_mapped_row_count>=0),
      scan_unresolved_row_count INTEGER NOT NULL DEFAULT 0 CHECK(scan_unresolved_row_count>=0),
      scan_source_digest TEXT NOT NULL DEFAULT '',
      scan_mapping_digest TEXT NOT NULL DEFAULT '',
      scan_exception_counts_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL DEFAULT 0 CHECK(updated_at_ms>=0),
      CHECK(complete=0 OR (receipt_source_revision=source_revision AND conversation_epoch IS NOT NULL
        AND source_row_count=mapped_row_count+unresolved_row_count AND source_digest IS NOT NULL AND mapping_digest IS NOT NULL
        AND completed_at_ms IS NOT NULL))
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS usage_prompt_tasks_mapping_coverage_insert AFTER INSERT ON usage_prompt_tasks WHEN NEW.owner='ctm' BEGIN
      UPDATE usage_task_mapping_coverage SET source_revision=source_revision+1,source_row_count_current=source_row_count_current+1,complete=0,
        receipt_source_revision=NULL,completed_at_ms=NULL WHERE owner='ctm';
    END;
    CREATE TRIGGER IF NOT EXISTS usage_prompt_tasks_mapping_coverage_update AFTER UPDATE ON usage_prompt_tasks WHEN OLD.owner='ctm' OR NEW.owner='ctm' BEGIN
      UPDATE usage_task_mapping_coverage SET source_revision=source_revision+1,complete=0,
        source_row_count_current=source_row_count_current+CASE WHEN OLD.owner='ctm' AND NEW.owner!='ctm' THEN -1 WHEN OLD.owner!='ctm' AND NEW.owner='ctm' THEN 1 ELSE 0 END,
        receipt_source_revision=NULL,completed_at_ms=NULL WHERE owner='ctm';
    END;
    CREATE TRIGGER IF NOT EXISTS usage_prompt_tasks_mapping_coverage_delete AFTER DELETE ON usage_prompt_tasks WHEN OLD.owner='ctm' BEGIN
      UPDATE usage_task_mapping_coverage SET source_revision=source_revision+1,source_row_count_current=source_row_count_current-1,complete=0,
        receipt_source_revision=NULL,completed_at_ms=NULL WHERE owner='ctm';
    END;
  `);
  upgradeUsageSourceRecordPurgeFenceRowid(db);
  const columns = new Set(db.prepare('PRAGMA table_info(usage_observations)').all().map((row) => row.name));
  for (const [name, definition] of [['scope', 'TEXT'], ['retry_of', 'TEXT'], ['reset', 'INTEGER'], ['baseline', 'INTEGER'], ['accounting_metadata_json', 'TEXT']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE usage_observations ADD COLUMN ${name} ${definition}`);
  }
  for (const [name, definition] of [
    ['canonical_call_id', 'TEXT'], ['provider_request_id', 'TEXT'], ['client_request_id', 'TEXT'], ['invocation_id', 'TEXT'], ['parent_invocation_id', 'TEXT'],
    ['source_revision', 'INTEGER'], ['event_kind', 'TEXT'], ['usage_source_observation_id', 'TEXT'], ['price_view', 'TEXT'], ['agent_role', 'TEXT'], ['role_source', 'TEXT'],
    ['requested_model_source', 'TEXT'], ['served_model_source', 'TEXT'], ['billing_dimensions_json', 'TEXT'], ['currency', 'TEXT'], ['known_cost_decimal', 'TEXT'], ['pricing_complete', 'INTEGER'], ['evidence_schema_version', 'INTEGER'],
    ['canonical_input_digest', 'TEXT'], ['canonical_link_digest', 'TEXT'], ['canonical_field_sources_json', 'TEXT'], ['canonical_member_observation_ids_json', 'TEXT'],
  ]) if (!columns.has(name)) db.exec(`ALTER TABLE usage_observations ADD COLUMN ${name} ${definition}`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_source_revision_v3 ON usage_observations(owner,source,source_record_id,source_revision) WHERE event_kind='source_usage' AND source_revision IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_usage_attempt_revision_v3 ON usage_observations(owner,attempt_id,source_revision DESC,revision DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_scoped_page_v3 ON usage_observations(owner,session_id,observation_type,occurred_at,attempt_id);`);
  // Same idempotent add-column precedent as above: usage_source_checkpoints is store-created, not migration-enrolled.
  const checkpointColumns = new Set(db.prepare('PRAGMA table_info(usage_source_checkpoints)').all().map((row) => row.name));
  if (!checkpointColumns.has('adapter_state_json')) db.exec('ALTER TABLE usage_source_checkpoints ADD COLUMN adapter_state_json TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_turn_attributions (
      owner TEXT NOT NULL, source TEXT NOT NULL, source_record_id TEXT NOT NULL,
      attribution_revision INTEGER NOT NULL, source_revision INTEGER NOT NULL CHECK(source_revision>=1), session_id TEXT NOT NULL,
      target_session_id TEXT NOT NULL, invocation_id TEXT,
      invocation_generation INTEGER CHECK(invocation_generation IS NULL OR invocation_generation>=1),
      content_generation INTEGER,
      state TEXT NOT NULL CHECK(state IN ('resolved','pending','unresolved','revoked')),
      turn_id TEXT, prompt_stable_key TEXT,
      proof_kind TEXT NOT NULL CHECK(proof_kind IN ('prompt_digest','provider_turn','spawn_chain','source_position','none')),
      proof_digest TEXT, decision_digest TEXT NOT NULL, reason TEXT,
      source_stream_id TEXT, source_fence TEXT, root_agent_session_id TEXT,
      member_source_id TEXT, first_byte_start INTEGER, first_record_at TEXT,
      source_position_key TEXT, conversation_epoch TEXT, algorithm_version INTEGER NOT NULL,
      decided_at_ms INTEGER NOT NULL,
      PRIMARY KEY(owner, source, source_record_id, target_session_id, attribution_revision),
      CHECK((state='resolved' AND proof_kind!='none' AND content_generation IS NOT NULL AND turn_id IS NOT NULL
          AND proof_digest IS NOT NULL AND (proof_kind='source_position' OR prompt_stable_key IS NOT NULL))
        OR (state!='resolved' AND turn_id IS NULL AND prompt_stable_key IS NULL AND proof_kind='none')),
      CHECK(proof_kind!='source_position' OR (source_stream_id IS NOT NULL AND source_fence IS NOT NULL
        AND root_agent_session_id IS NOT NULL AND member_source_id IS NOT NULL AND first_byte_start>=0
        AND first_record_at IS NOT NULL AND source_position_key IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_usage_turn_attributions_latest
      ON usage_turn_attributions(owner, source, source_record_id, target_session_id, attribution_revision DESC);
    CREATE INDEX IF NOT EXISTS usage_turn_attributions_by_turn
      ON usage_turn_attributions(owner, target_session_id, conversation_epoch, turn_id, attribution_revision);
    CREATE TABLE IF NOT EXISTS usage_turn_tasks (
      owner TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      prompt_stable_key TEXT, position_key TEXT NOT NULL,
      turn_kind TEXT NOT NULL CHECK(turn_kind IN ('human','compaction','clear')),
      rule_task_turn_id TEXT, judge_task_turn_id TEXT, user_task_turn_id TEXT, predecessor_turn_id TEXT,
      rule_source TEXT, rule_version INTEGER, judge_label TEXT, judge_probability REAL, judge_model TEXT,
      input_digest TEXT NOT NULL, conversation_epoch TEXT NOT NULL, membership_revision INTEGER NOT NULL,
      decided_at_ms INTEGER, scan_id TEXT CHECK(scan_id IS NULL OR length(scan_id) BETWEEN 1 AND 128),
      PRIMARY KEY(owner, session_id, turn_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_usage_turn_tasks_rule_head
      ON usage_turn_tasks(owner, session_id, rule_task_turn_id);
    CREATE INDEX IF NOT EXISTS idx_usage_turn_tasks_judge_head
      ON usage_turn_tasks(owner, session_id, judge_task_turn_id);
    CREATE INDEX IF NOT EXISTS idx_usage_turn_tasks_user_head
      ON usage_turn_tasks(owner, session_id, user_task_turn_id);
    CREATE TABLE IF NOT EXISTS usage_attribution_consumer_state (
      consumer TEXT PRIMARY KEY, conversation_epoch TEXT NOT NULL, last_event_id INTEGER NOT NULL,
      in_progress_session_id TEXT, after_source_key TEXT, updated_at_ms INTEGER NOT NULL,
      sweep_mode TEXT NOT NULL DEFAULT 'none' CHECK(sweep_mode IN ('none','all')),
      sweep_after_session_id TEXT CHECK(sweep_after_session_id IS NULL OR length(sweep_after_session_id) BETWEEN 1 AND 512),
      sweep_target_event_id INTEGER,
      invocation_revision INTEGER NOT NULL DEFAULT 0 CHECK(invocation_revision>=0),
      sweep_target_invocation_revision INTEGER CHECK(sweep_target_invocation_revision IS NULL OR sweep_target_invocation_revision>=0),
      invocation_source_revision INTEGER NOT NULL DEFAULT 0 CHECK(invocation_source_revision>=0),
      in_progress_source_session_id TEXT CHECK(in_progress_source_session_id IS NULL OR length(in_progress_source_session_id) BETWEEN 1 AND 512),
      CHECK((sweep_mode='none' AND sweep_after_session_id IS NULL AND sweep_target_event_id IS NULL)
        OR (sweep_mode='all' AND sweep_target_event_id IS NOT NULL AND sweep_target_event_id>=0))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_task_consumer_state (
      consumer TEXT PRIMARY KEY CHECK(length(consumer) BETWEEN 1 AND 64),
      conversation_epoch TEXT NOT NULL CHECK(length(conversation_epoch) BETWEEN 1 AND 512),
      last_event_id INTEGER NOT NULL CHECK(last_event_id>=0),
      in_progress_session_id TEXT CHECK(in_progress_session_id IS NULL OR length(in_progress_session_id) BETWEEN 1 AND 512),
      after_position_key TEXT CHECK(after_position_key IS NULL OR length(after_position_key) BETWEEN 1 AND 512),
      after_turn_id TEXT CHECK(after_turn_id IS NULL OR length(after_turn_id) BETWEEN 1 AND 512),
      open_task_turn_id TEXT CHECK(open_task_turn_id IS NULL OR length(open_task_turn_id) BETWEEN 1 AND 512),
      previous_turn_id TEXT CHECK(previous_turn_id IS NULL OR length(previous_turn_id) BETWEEN 1 AND 512),
      sweep_mode TEXT NOT NULL DEFAULT 'none' CHECK(sweep_mode IN ('none','all')),
      sweep_after_session_id TEXT CHECK(sweep_after_session_id IS NULL OR length(sweep_after_session_id) BETWEEN 1 AND 512),
      sweep_target_event_id INTEGER CHECK(sweep_target_event_id IS NULL OR sweep_target_event_id>=0),
      priority_session_id TEXT CHECK(priority_session_id IS NULL OR length(priority_session_id) BETWEEN 1 AND 512),
      session_scan_id TEXT CHECK(session_scan_id IS NULL OR length(session_scan_id) BETWEEN 1 AND 128),
      updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
      CHECK((after_position_key IS NULL AND after_turn_id IS NULL) OR (after_position_key IS NOT NULL AND after_turn_id IS NOT NULL)),
      CHECK((sweep_mode='none' AND sweep_after_session_id IS NULL AND sweep_target_event_id IS NULL)
        OR (sweep_mode='all' AND sweep_target_event_id IS NOT NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_legacy_override_consumer_state (
      consumer TEXT PRIMARY KEY CHECK(consumer='ctm'),
      conversation_epoch TEXT NOT NULL CHECK(length(conversation_epoch) BETWEEN 1 AND 512),
      sweep_after_session_id TEXT CHECK(sweep_after_session_id IS NULL OR length(sweep_after_session_id) BETWEEN 1 AND 512),
      in_progress_session_id TEXT CHECK(in_progress_session_id IS NULL OR length(in_progress_session_id) BETWEEN 1 AND 512),
      after_prompt_id TEXT CHECK(after_prompt_id IS NULL OR length(after_prompt_id) BETWEEN 1 AND 512),
      sweep_completed INTEGER NOT NULL DEFAULT 0 CHECK(sweep_completed IN (0,1)),
      updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
      CHECK((in_progress_session_id IS NULL AND after_prompt_id IS NULL) OR in_progress_session_id IS NOT NULL),
      CHECK(sweep_completed=0 OR (sweep_after_session_id IS NULL AND in_progress_session_id IS NULL AND after_prompt_id IS NULL))
    ) STRICT;
  `);
  const attributionCursorColumns = new Set(db.prepare('PRAGMA table_info(usage_attribution_consumer_state)').all().map((row) => row.name));
  if (!attributionCursorColumns.has('in_progress_source_session_id')) db.exec(`ALTER TABLE usage_attribution_consumer_state ADD COLUMN in_progress_source_session_id TEXT
    CHECK(in_progress_source_session_id IS NULL OR length(in_progress_source_session_id) BETWEEN 1 AND 512)`);
  if (!attributionCursorColumns.has('invocation_revision')) db.exec('ALTER TABLE usage_attribution_consumer_state ADD COLUMN invocation_revision INTEGER NOT NULL DEFAULT 0 CHECK(invocation_revision>=0)');
  if (!attributionCursorColumns.has('sweep_target_invocation_revision')) db.exec('ALTER TABLE usage_attribution_consumer_state ADD COLUMN sweep_target_invocation_revision INTEGER CHECK(sweep_target_invocation_revision IS NULL OR sweep_target_invocation_revision>=0)');
  if (!attributionCursorColumns.has('invocation_source_revision')) db.exec('ALTER TABLE usage_attribution_consumer_state ADD COLUMN invocation_source_revision INTEGER NOT NULL DEFAULT 0 CHECK(invocation_source_revision>=0)');
  db.exec(`UPDATE usage_attribution_consumer_state SET invocation_source_revision=(SELECT COUNT(*) FROM usage_observations
      WHERE owner='ctm' AND observation_type='agent_invocation' AND COALESCE(correction,0)=0 AND COALESCE(event_kind,'source_usage')='source_usage')
    WHERE consumer='ctm' AND invocation_source_revision=0;
    CREATE TRIGGER IF NOT EXISTS usage_attribution_invocation_revision_insert AFTER INSERT ON usage_observations
    WHEN NEW.owner='ctm' AND NEW.observation_type='agent_invocation' AND COALESCE(NEW.correction,0)=0 AND COALESCE(NEW.event_kind,'source_usage')='source_usage'
    BEGIN UPDATE usage_attribution_consumer_state SET invocation_source_revision=invocation_source_revision+1 WHERE consumer='ctm'; END;
    CREATE TRIGGER IF NOT EXISTS usage_attribution_invocation_revision_update AFTER UPDATE OF source_revision,revision,event_kind,correction ON usage_observations
    WHEN NEW.owner='ctm' AND NEW.observation_type='agent_invocation' AND COALESCE(NEW.correction,0)=0 AND COALESCE(NEW.event_kind,'source_usage')='source_usage'
    BEGIN UPDATE usage_attribution_consumer_state SET invocation_source_revision=invocation_source_revision+1 WHERE consumer='ctm'; END;
    CREATE TRIGGER IF NOT EXISTS usage_attribution_invocation_revision_delete AFTER DELETE ON usage_observations
    WHEN OLD.owner='ctm' AND OLD.observation_type='agent_invocation' AND COALESCE(OLD.correction,0)=0 AND COALESCE(OLD.event_kind,'source_usage')='source_usage'
    BEGIN UPDATE usage_attribution_consumer_state SET invocation_source_revision=invocation_source_revision+1 WHERE consumer='ctm'; END;`);
  const legacyCursorColumns = new Set(db.prepare('PRAGMA table_info(usage_legacy_override_consumer_state)').all().map((row) => row.name));
  if (!legacyCursorColumns.has('sweep_completed')) {
    db.exec(`ALTER TABLE usage_legacy_override_consumer_state ADD COLUMN sweep_completed INTEGER NOT NULL DEFAULT 0 CHECK(sweep_completed IN (0,1))`);
  }
  const taskCursorColumns = new Set(db.prepare('PRAGMA table_info(usage_task_consumer_state)').all().map((row) => row.name));
  if (!taskCursorColumns.has('priority_session_id')) {
    db.exec(`ALTER TABLE usage_task_consumer_state ADD COLUMN priority_session_id TEXT
      CHECK(priority_session_id IS NULL OR length(priority_session_id) BETWEEN 1 AND 512)`);
  }
}

function normalized(owner, raw, { allowCanonicalMaterialization = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('observation must be an object');
  const source = text(raw.source, 'source', true);
  const sourceRecordId = text(raw.source_record_id, 'source_record_id', true);
  const revision = integer(raw.revision, 'revision', { min: 1, fallback: 1 });
  const observationId = text(raw.id, 'id') || stableId(owner, source, sourceRecordId, revision);
  const observationType = text(raw.observation_type, 'observation_type', true);
  if (!['attempt', 'cache', 'agent_run', 'agent_invocation', 'counter', 'outcome'].includes(observationType)) throw new TypeError('unsupported observation_type');
  const hasUsage = observationType === 'attempt' || observationType === 'counter';
  const candidateUsage = raw.usage || raw.raw_usage || {};
  const canonicalShape = raw.usage_shape || (Object.keys(candidateUsage).some((key) => key.includes('_total') || key === 'normalization_version') ? 'canonical' : undefined);
  const usage = hasUsage ? normalizeTokenUsage(candidateUsage, { provider: raw.provider, shape: canonicalShape }) : null;
  const cache = raw.cache && typeof raw.cache === 'object' ? normalizeCacheObservation(raw.cache) : null;
  const facts = normalizeStructuredUsageFacts(owner, { ...raw, source, source_record_id: sourceRecordId }, { allowCanonicalMaterialization });
  const row = { owner, observation_id: observationId, source_record_id: sourceRecordId, source, observation_type: observationType, revision,
    sequence: integer(raw.sequence, 'sequence'), usage_final: bool(raw.usage_final, 'usage_final'), correction: raw.correction === true ? 1 : 0,
    active: bool(raw.active, 'active'), occurred_at: timestamp(raw.occurred_at, 'occurred_at'), observed_at: timestamp(raw.observed_at, 'observed_at'),
    cost_usd: number(raw.cost_usd, 'cost_usd'), correction_reason: raw.correction_reason || raw.reason ? text(raw.correction_reason || raw.reason, 'correction_reason').slice(0, REASON_LIMIT) : null,
    usage_json: JSON.stringify(usage), cache_json: cache ? JSON.stringify(cache) : null,
    accounting_metadata_json: normalizeUsageMetadata(raw.accounting_metadata || raw.metadata) ? JSON.stringify(normalizeUsageMetadata(raw.accounting_metadata || raw.metadata)) : null };
  for (const field of FIELDS) if (!(field in row)) {
    row[field] = ['feature', 'served_model', 'requested_model', 'provider'].includes(field) ? label(raw[field], field) : text(raw[field], field);
  }
  row.content_generation = integer(raw.content_generation, 'content_generation');
  const { billing_dimensions: billingDimensions, ...scalarFacts } = facts;
  const structuredV3 = raw.event_kind != null || raw.source_revision != null || raw.evidence_schema_version != null || raw.canonical_call_id != null;
  Object.assign(row, scalarFacts, { canonical_call_id: observationType === 'attempt' && structuredV3 ? facts.canonical_call_id : null, billing_dimensions_json: billingDimensions ? JSON.stringify(billingDimensions) : null, pricing_complete: facts.pricing_complete === null ? null : facts.pricing_complete ? 1 : 0 });
  if (allowCanonicalMaterialization && source === 'usage_canonical') {
    if (typeof raw.canonical_input_digest !== 'string' || !/^[a-f0-9]{64}$/.test(raw.canonical_input_digest)) throw new TypeError('canonical materialization requires a bounded input digest');
    if (!raw.canonical_field_sources || typeof raw.canonical_field_sources !== 'object' || Array.isArray(raw.canonical_field_sources)) throw new TypeError('canonical materialization requires field provenance');
    const sources = Object.fromEntries(Object.entries(raw.canonical_field_sources).map(([field, id]) => {
      if (typeof field !== 'string' || field.length > 80 || typeof id !== 'string' || !/^[A-Za-z0-9._:@/+\-]{1,160}$/.test(id)) throw new TypeError('invalid canonical field provenance');
      return [field, id];
    }));
    if (!Array.isArray(raw.canonical_member_observation_ids) || raw.canonical_member_observation_ids.length < 2 || raw.canonical_member_observation_ids.length > 32) throw new TypeError('invalid canonical member observations');
    const members = [...new Set(raw.canonical_member_observation_ids)];
    if (members.length !== raw.canonical_member_observation_ids.length || members.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9._:@/+\-]{1,160}$/.test(id))) throw new TypeError('invalid canonical member observations');
    row.canonical_input_digest = raw.canonical_input_digest;
    if (typeof raw.canonical_link_digest !== 'string' || !/^[a-f0-9]{64}$/.test(raw.canonical_link_digest)) throw new TypeError('canonical materialization requires a current link digest');
    row.canonical_link_digest = raw.canonical_link_digest;
    row.canonical_field_sources_json = JSON.stringify(sources);
    row.canonical_member_observation_ids_json = JSON.stringify(members);
  }
  row.reset = bool(raw.reset, 'reset');
  row.baseline = bool(raw.baseline, 'baseline');
  if (row.pricing_basis && !PRICING_BASIS.has(row.pricing_basis)) throw new TypeError('pricing_basis is not allowed');
  if (row.usage_final !== null) row.usage_final = row.usage_final ? 1 : 0;
  if (row.active !== null) row.active = row.active ? 1 : 0;
  if (row.reset !== null) row.reset = row.reset ? 1 : 0;
  if (row.baseline !== null) row.baseline = row.baseline ? 1 : 0;
  if (observationType === 'attempt' && !row.attempt_id) throw new TypeError('attempt_id is required for attempts');
  if (observationType === 'agent_invocation' && (!row.invocation_id || !row.agent_run_id)) throw new TypeError('invocation_id and agent_run_id are required for agent_invocation');
  if (row.origin_prompt_id && !row.session_id) throw new TypeError('attributed observations require session_id');
  const checkpoint = raw.checkpoint && typeof raw.checkpoint === 'object' ? {
    source_stream_id: text(raw.checkpoint.source_stream_id || raw.source_stream_id, 'checkpoint.source_stream_id', true),
    process_incarnation: text(raw.checkpoint.process_incarnation || raw.epoch, 'checkpoint.process_incarnation', true),
    consumed_byte_offset: integer(raw.checkpoint.consumed_byte_offset, 'checkpoint.consumed_byte_offset'), observed_at: row.observed_at,
    ...adapterStateFields(raw.checkpoint.adapter_state),
  } : null;
  return { row, checkpoint };
}

// The resumable per-file carry of a transcript adapter, stored beside the cursor it belongs to. Bounded: an oversize
// state is dropped (NULL, counted) and never rejects the checkpoint.
const MAX_ADAPTER_STATE_BYTES = 256 * 1024;
function adapterStateFields(raw) {
  if (raw === undefined || raw === null) return { adapter_state_json: null, state_dropped: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('checkpoint.adapter_state must be an object');
  const json = JSON.stringify(raw);
  if (Buffer.byteLength(json) > MAX_ADAPTER_STATE_BYTES) return { adapter_state_json: null, state_dropped: true };
  return { adapter_state_json: json, state_dropped: false };
}

// A checkpoint-only batch entry (no observation carries it). The offset is
// mandatory here: a cursor without a position cannot advance anything.
function normalizedCheckpoint(raw, observedAt) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('checkpoint must be an object');
  const offset = integer(raw.consumed_byte_offset, 'checkpoint.consumed_byte_offset');
  if (offset === null) throw new TypeError('checkpoint.consumed_byte_offset is required');
  return { source_stream_id: text(raw.source_stream_id, 'checkpoint.source_stream_id', true), process_incarnation: text(raw.process_incarnation, 'checkpoint.process_incarnation', true), consumed_byte_offset: offset, observed_at: observedAt, ...adapterStateFields(raw.adapter_state) };
}

function parseRow(row) {
  const usage = row.usage_json === 'null' ? null : JSON.parse(row.usage_json);
  const cache = row.cache_json ? JSON.parse(row.cache_json) : null;
  const result = { ...row, id: row.observation_id, usage, cache, accounting_metadata: row.accounting_metadata_json ? JSON.parse(row.accounting_metadata_json) : null, usage_final: row.usage_final === null ? null : !!row.usage_final,
    correction: !!row.correction, active: row.active === null ? null : !!row.active,
    reset: row.reset === null ? null : !!row.reset, baseline: row.baseline === null ? null : !!row.baseline,
    reason: row.correction_reason };
  result.pricing_complete = row.pricing_complete === null ? null : !!row.pricing_complete;
  result.billing_dimensions = row.billing_dimensions_json ? JSON.parse(row.billing_dimensions_json) : null;
  delete result.usage_json; delete result.cache_json; delete result.accounting_metadata_json;
  delete result.billing_dimensions_json;
  return result;
}

// A prompt's effective task: the user override wins, then (jev mode) the judge, then the rule layer.
function effectiveTaskId(row, grouping) {
  if (row.user_task_id != null) return row.user_task_id;
  if (grouping === 'jev' && row.judge_task_id != null) return row.judge_task_id;
  return row.rule_task_id;
}

function createUsageStore(db, { owner = 'ctm' } = {}) {
  const cleanOwner = text(owner, 'owner', true);
  function available() { return tableExists(db, 'usage_observations'); }
  function checkReady() { if (!available()) throw new Error('usage accounting unavailable: schema missing'); }
  function legacyTaskMappingRetired() {
    if (cleanOwner !== 'ctm' || !tableExists(db, 'usage_task_mapping_coverage')
        || !tableExists(db, 'usage_legacy_override_consumer_state')) return false;
    const coverage = db.prepare(`SELECT source_revision,receipt_source_revision,conversation_epoch,complete
      FROM usage_task_mapping_coverage WHERE owner='ctm'`).get();
    const overrides = db.prepare(`SELECT conversation_epoch,sweep_completed FROM usage_legacy_override_consumer_state
      WHERE consumer='ctm'`).get();
    return coverage?.complete === 1 && coverage.source_revision === coverage.receipt_source_revision
      && typeof coverage.conversation_epoch === 'string' && overrides?.conversation_epoch === coverage.conversation_epoch
      && overrides.sweep_completed === 1;
  }
  function assertLegacyTaskPathOpen() {
    if (legacyTaskMappingRetired()) throw Object.assign(new Error('prompt-only usage task path has retired after verified turn mapping coverage'),
      { code: 'USAGE_TASK_MAPPING_RETIRED' });
  }
  function currentRevision() {
    return db.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get(cleanOwner)?.revision || 0;
  }
  function advanceRevision(changed) {
    if (!changed) return currentRevision();
    db.prepare('INSERT INTO usage_owner_revisions (owner,revision) VALUES (?,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1').run(cleanOwner);
    return currentRevision();
  }
  function advanceCheckpoint(checkpoint) {
    if (!checkpoint) return false;
    const existing = db.prepare('SELECT * FROM usage_source_checkpoints WHERE owner=? AND source_stream_id=?').get(cleanOwner, checkpoint.source_stream_id);
    if (existing && existing.process_incarnation === checkpoint.process_incarnation
      && existing.consumed_byte_offset !== null && checkpoint.consumed_byte_offset !== null
      && checkpoint.consumed_byte_offset < existing.consumed_byte_offset) return false;
    if (existing && existing.process_incarnation === checkpoint.process_incarnation
      && existing.consumed_byte_offset === checkpoint.consumed_byte_offset) {
      // Same cursor, different carry (a state-less cursor that was just rescanned, a refreshed prompt index): the carry is the
      // only thing that moves, so a rescan that ends where it began still leaves a usable state behind.
      if (checkpoint.adapter_state_json != null && checkpoint.adapter_state_json !== existing.adapter_state_json) {
        db.prepare('UPDATE usage_source_checkpoints SET adapter_state_json=?, observed_at=? WHERE owner=? AND source_stream_id=?').run(checkpoint.adapter_state_json, checkpoint.observed_at, cleanOwner, checkpoint.source_stream_id);
        return 'state_refreshed';
      }
      return false;
    }
    // The adapter state moves with the offset it was produced at; a checkpoint without state clears a stale one.
    db.prepare('INSERT INTO usage_source_checkpoints (owner,source_stream_id,process_incarnation,consumed_byte_offset,observed_at,adapter_state_json) VALUES (?,?,?,?,?,?) ON CONFLICT(owner,source_stream_id) DO UPDATE SET process_incarnation=excluded.process_incarnation,consumed_byte_offset=excluded.consumed_byte_offset,observed_at=excluded.observed_at,adapter_state_json=excluded.adapter_state_json').run(cleanOwner, checkpoint.source_stream_id, checkpoint.process_incarnation, checkpoint.consumed_byte_offset, checkpoint.observed_at, checkpoint.adapter_state_json ?? null);
    return true;
  }
  // Accepts a plain array (the OTLP collector, Memda, the backfill API) or the
  // options object the transcript ingester uses. `checkpoints` lets a span with
  // no usage lines still advance its cursor; `onFenced:'skip'` counts a fenced
  // row instead of rolling the whole batch back.
  function prepareObservationInput(input) {
    checkReady();
    const options = Array.isArray(input) ? { observations: input }
      : input && typeof input === 'object' ? input : { observations: [] };
    const list = options.observations === undefined ? [] : options.observations;
    const standaloneCheckpoints = options.checkpoints === undefined ? [] : options.checkpoints;
    const onFenced = options.onFenced === undefined ? 'throw' : options.onFenced;
    if (onFenced !== 'throw' && onFenced !== 'skip') throw new TypeError("onFenced must be 'throw' or 'skip'");
    const batchGeneration = integer(options.contentGeneration, 'contentGeneration');
    if (!Array.isArray(list) || !Array.isArray(standaloneCheckpoints)) throw new TypeError('observations and checkpoints must be arrays');
    if (list.length === 0 && standaloneCheckpoints.length === 0) return { empty: true };
    if (list.length > MAX_BATCH || standaloneCheckpoints.length > MAX_BATCH) throw new RangeError(`observations exceed ${MAX_BATCH}`);
    if (Buffer.byteLength(JSON.stringify(list)) > MAX_BATCH_BYTES) throw new RangeError('observations exceed serialized 2MiB limit');
    const items = list.map((item) => normalized(cleanOwner, batchGeneration !== null && item && typeof item === 'object' && (item.content_generation === undefined || item.content_generation === null)
      ? { ...item, content_generation: batchGeneration } : item));
    const observedAt = new Date().toISOString();
    const checkpointOnly = standaloneCheckpoints.map((raw) => normalizedCheckpoint(raw, observedAt));
    return { items, checkpointOnly, onFenced };
  }
  // Transaction-neutral primitive used by the v3 composer.  The public method below
  // owns the legacy transaction/revision lifecycle; callers already inside a
  // transaction can defer that single revision advance until their dependent proof
  // writes have succeeded.
  function recordObservationsInTransaction(input, { advanceRevision: shouldAdvanceRevision = false } = {}) {
    const prepared = input && input.items ? input : prepareObservationInput(input);
    if (prepared.empty) return { ...emptyReceipt(), changed: false, dispositions: [] };
    const { items, checkpointOnly, onFenced } = prepared;
      let inserted = 0; let duplicates = 0; let changed = false; let fencedSkipped = 0; let checkpointsAdvanced = 0; let stateRefreshed = 0; const conflicts = []; const droppedStates = new Set();
      const dispositions = [];
      const advance = (checkpoint) => { if (checkpoint && checkpoint.state_dropped) droppedStates.add(checkpoint.source_stream_id); const moved = advanceCheckpoint(checkpoint); if (moved === 'state_refreshed') { stateRefreshed += 1; changed = true; } else if (moved) { checkpointsAdvanced += 1; changed = true; } };
      for (const { row, checkpoint } of items) {
        const fences = row.session_id ? db.prepare('SELECT content_generation FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id IN (?,?)').all(cleanOwner, row.session_id, row.origin_prompt_id || '', '*') : [];
        const sourceFence = row.session_id ? db.prepare(`SELECT content_generation FROM usage_source_record_purge_fences
          WHERE owner=? AND session_id=? AND source=? AND source_record_id=?`).get(cleanOwner, row.session_id, row.source, row.source_record_id) : null;
        const matchedFence = fences.find((fence) => row.content_generation === null || fence.content_generation === null || row.content_generation <= fence.content_generation)
          || (sourceFence && (row.content_generation === null || sourceFence.content_generation === null || row.content_generation <= sourceFence.content_generation) ? sourceFence : null);
        if (matchedFence) {
          if (onFenced === 'skip') { fencedSkipped += 1; dispositions.push({ observationId: row.observation_id, disposition: 'fenced_skipped', fenceGeneration: matchedFence.content_generation }); continue; }
          throw Object.assign(new Error('usage observation rejected by purge fence'), { code: 'USAGE_PURGED' });
        }
        const existing = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND revision=?').get(cleanOwner, row.source, row.source_record_id, row.revision);
        if (existing) {
          const same = Object.keys(row).filter((field) => field !== 'observed_at').every((field) => String(existing[field] ?? '') === String(row[field] ?? ''));
          if (same) { duplicates += 1; dispositions.push({ observationId: existing.observation_id, disposition: 'duplicate', fenceGeneration: null }); advance(checkpoint); continue; }
          conflicts.push({ source: row.source, source_record_id: row.source_record_id, revision: row.revision }); dispositions.push({ observationId: existing.observation_id, disposition: 'conflict', fenceGeneration: null }); continue;
        }
        const cols = Object.keys(row); const sql = `INSERT INTO usage_observations (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
        db.prepare(sql).run(...cols.map((field) => row[field])); inserted += 1; changed = true; dispositions.push({ observationId: row.observation_id, disposition: 'inserted', fenceGeneration: null });
        advance(checkpoint);
      }
      for (const checkpoint of checkpointOnly) advance(checkpoint);
      return { inserted, accepted: inserted, duplicates, conflicts, fenced_skipped: fencedSkipped, checkpoints_advanced: checkpointsAdvanced, checkpoints_state_refreshed: stateRefreshed, checkpoints_state_dropped: droppedStates.size, changed, dispositions, revision: shouldAdvanceRevision ? advanceRevision(changed) : currentRevision() };
  }
  // Reserved source materializations are created only by the owner-local atomic
  // writer after it has verified every physical source link. Public ingestion uses
  // `recordObservations*`, whose normalizer rejects the reserved source.
  function materializeCanonicalUsageInTransaction(raw) {
    checkReady();
    if (!db.inTransaction) throw new Error('canonical materialization requires an active transaction');
    const { row } = normalized(cleanOwner, raw, { allowCanonicalMaterialization: true });
    if (row.source !== 'usage_canonical' || row.event_kind !== 'source_usage') throw new TypeError('invalid canonical materialization');
    const existing = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND revision=?').get(cleanOwner, row.source, row.source_record_id, row.revision);
    if (existing) {
      const same = Object.keys(row).filter((field) => field !== 'observed_at').every((field) => String(existing[field] ?? '') === String(row[field] ?? ''));
      if (!same) throw Object.assign(new Error('canonical materialization conflict'), { code: 'USAGE_ATOMIC_CONFLICT' });
      return { changed: false, observationId: existing.observation_id, row: existing };
    }
    const cols = Object.keys(row); db.prepare(`INSERT INTO usage_observations (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((field) => row[field]));
    return { changed: true, observationId: row.observation_id, row };
  }
  function materializeCanonicalPriceCorrectionInTransaction(raw) {
    checkReady();
    if (!db.inTransaction) throw new Error('canonical price correction requires an active transaction');
    const flags = Object.fromEntries(['usage_final', 'active', 'reset', 'baseline', 'pricing_complete'].map(key => [key, raw[key] == null ? null : raw[key] === true || raw[key] === 1]));
    const { row } = normalized(cleanOwner, { ...raw, ...flags, correction: true }, { allowCanonicalMaterialization: true });
    if (row.source !== 'usage_canonical' || row.event_kind !== 'price_correction' || !row.usage_source_observation_id || row.price_view !== 'explicit_reprice') throw new TypeError('invalid canonical price correction');
    const existing = db.prepare('SELECT * FROM usage_observations WHERE owner=? AND source=? AND source_record_id=? AND revision=?').get(cleanOwner, row.source, row.source_record_id, row.revision);
    if (existing) {
      const same = Object.keys(row).filter((field) => field !== 'observed_at').every((field) => String(existing[field] ?? '') === String(row[field] ?? ''));
      if (!same) throw Object.assign(new Error('canonical price correction conflict'), { code: 'USAGE_ATOMIC_CONFLICT' });
      return { changed: false, observationId: existing.observation_id, row: existing };
    }
    const cols = Object.keys(row); db.prepare(`INSERT INTO usage_observations (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((field) => row[field]));
    return { changed: true, observationId: row.observation_id, row };
  }
  function recordObservations(input) {
    const prepared = prepareObservationInput(input);
    if (prepared.empty) return { ...emptyReceipt(), usage_schema_version: 2 };
    const receipt = db.transaction(() => recordObservationsInTransaction(prepared, { advanceRevision: true }))();
    return { ...receipt, usage_schema_version: 2 };
  }
  function emptyReceipt() {
    return { inserted: 0, accepted: 0, duplicates: 0, conflicts: [], fenced_skipped: 0, checkpoints_advanced: 0, checkpoints_state_refreshed: 0, checkpoints_state_dropped: 0, revision: currentRevision() };
  }
  // Every cursor under a stream prefix, so an ingester can resume without
  // re-reading files it has already consumed. Keyset-bounded: has_more tells the
  // caller to narrow the prefix or raise the limit rather than silently losing rows.
  // `streamIds` reads exactly those cursors by primary key instead of scanning a prefix, so a job that
  // tracks thousands of files looks up only the ones it is about to touch; `withState:false` skips the (up to 256 KiB)
  // adapter_state column for planning reads that only compare offsets.
  function readCheckpoints({ sourceStreamPrefix, limit = 500, streamIds, withState = true } = {}) {
    if (!tableExists(db, 'usage_source_checkpoints')) return { available: false, diagnostic: 'legacy_usage_schema_unavailable', checkpoints: [], has_more: false };
    const stateColumn = withState ? 'adapter_state_json' : 'NULL AS adapter_state_json';
    let rows; let bounded;
    if (streamIds !== undefined) {
      if (!Array.isArray(streamIds) || streamIds.length > MAX_CHECKPOINT_READ) throw new RangeError(`streamIds must be an array of at most ${MAX_CHECKPOINT_READ}`);
      const ids = [...new Set(streamIds.map((id) => text(id, 'streamIds[]', true)))];
      bounded = ids.length;
      rows = ids.length ? db.prepare(`SELECT source_stream_id,process_incarnation,consumed_byte_offset,observed_at,${stateColumn} FROM usage_source_checkpoints WHERE owner=? AND source_stream_id IN (${ids.map(() => '?').join(',')}) ORDER BY source_stream_id`)
        .all(cleanOwner, ...ids) : [];
    } else {
      const prefix = text(sourceStreamPrefix, 'sourceStreamPrefix', true);
      bounded = Math.min(Math.max(1, integer(limit, 'limit', { min: 1, fallback: 500 })), MAX_CHECKPOINT_READ);
      rows = db.prepare(`SELECT source_stream_id,process_incarnation,consumed_byte_offset,observed_at,${stateColumn} FROM usage_source_checkpoints WHERE owner=? AND substr(source_stream_id,1,?)=? ORDER BY source_stream_id LIMIT ?`)
        .all(cleanOwner, prefix.length, prefix, bounded + 1);
    }
    let adapterStateInvalid = 0;
    const checkpoints = rows.slice(0, bounded).map(({ adapter_state_json: stateJson, ...checkpoint }) => {
      let adapterState = null;
      if (stateJson) {
        try {
          const parsed = JSON.parse(stateJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) adapterState = parsed; else adapterStateInvalid += 1;
        } catch {
          // expected: a damaged state column reads as no state (the adapter falls back to its crash-recovery path) and is counted.
          adapterStateInvalid += 1;
        }
      }
      return { ...checkpoint, adapter_state: adapterState };
    });
    return { available: true, checkpoints, has_more: rows.length > bounded, adapter_state_invalid: adapterStateInvalid };
  }
  function listObservations(filters = {}) {
    if (!available()) return { available: false, diagnostic: 'legacy_usage_schema_unavailable', observations: [], next_cursor: null, has_more: false, revision: 0 };
    const sessionId = filters.sessionId === undefined ? null : text(filters.sessionId, 'sessionId', true);
    const from = filters.from === undefined ? null : timestamp(filters.from, 'from');
    const to = filters.to === undefined ? null : timestamp(filters.to, 'to');
    const observedFrom = filters.observedFrom === undefined ? null : timestamp(filters.observedFrom, 'observedFrom');
    const observedTo = filters.observedTo === undefined ? null : timestamp(filters.observedTo, 'observedTo');
    if (from && to && Date.parse(from) > Date.parse(to)) throw new RangeError('from must precede to');
    if (!sessionId && !(from && to)) throw new TypeError('exact sessionId or analytics from/to window is required');
    const max = filters.internalSummary === true ? MAX_SUMMARY : MAX_BATCH;
    const limit = Math.min(Math.max(1, integer(filters.limit, 'limit', { min: 1, fallback: 100 })), max);
    const cursor = decodeCursor(filters.after || filters.cursor);
    const clauses = ['owner=?']; const values = [cleanOwner];
    for (const [key, column] of [['sessionId', 'session_id'], ['promptId', 'origin_prompt_id'], ['agentRunId', 'agent_run_id'], ['source', 'source']]) {
      if (filters[key] !== undefined) { clauses.push(`${column}=?`); values.push(text(filters[key], key, true)); }
    }
    if (from) { clauses.push('occurred_at>=?'); values.push(from); }
    if (to) { clauses.push('occurred_at<?'); values.push(to); }
    if (observedFrom) { clauses.push('observed_at>=?'); values.push(observedFrom); }
    if (observedTo) { clauses.push('observed_at<?'); values.push(observedTo); }
    if (cursor) { clauses.push('(occurred_at > ? OR (occurred_at = ? AND (owner > ? OR (owner = ? AND observation_id > ?))))'); values.push(cursor[0], cursor[0], cursor[1], cursor[1], cursor[2]); }
    const rows = db.prepare(`SELECT * FROM usage_observations WHERE ${clauses.join(' AND ')} ORDER BY occurred_at,owner,observation_id LIMIT ?`).all(...values, limit + 1);
    const sourceHasMore = rows.length > limit; const candidates = rows.slice(0, limit).map((row) => ({ row, observation: parseRow(row) }));
    const metadataAvailable = new Set(db.prepare('PRAGMA table_info(usage_observations)').all().map((row) => row.name)).has('accounting_metadata_json');
    const revision = currentRevision(); const page = []; let pageBytes = 0;
    const envelopeBytes = candidates.length ? Buffer.byteLength(JSON.stringify({ available: true, metadata_available: metadataAvailable, observations: [], next_cursor: encodeCursor(candidates[0].row), has_more: true, revision,
      truncated: true, coverage_complete: false }), 'utf8') : 0;
    for (let index = 0; index < candidates.length; index += 1) {
      const rowBytes = Buffer.byteLength(JSON.stringify(candidates[index].observation), 'utf8') + (page.length ? 1 : 0);
      if (page.length && envelopeBytes + pageBytes + rowBytes > MAX_PAGE_BYTES) break;
      page.push(candidates[index].observation); pageBytes += rowBytes;
    }
    const hasMore = sourceHasMore || page.length < candidates.length;
    const last = page.length ? candidates[page.length - 1].row : null;
    return { available: true, metadata_available: metadataAvailable, observations: page, next_cursor: hasMore && last ? encodeCursor(last) : null, has_more: hasMore, revision,
      truncated: filters.internalSummary === true && hasMore, coverage_complete: !(filters.internalSummary === true && hasMore) };
  }
  function readSummary(filters = {}) {
    if (!available()) return { available: false, diagnostic: 'legacy_usage_schema_unavailable', owner: cleanOwner, revision: 0 };
    const { agentRunId, promptId, ...populationFilters } = filters;
    const page = listObservations({ ...populationFilters, internalSummary: true, limit: MAX_SUMMARY });
    const reduced = reduceUsageObservations(page.observations, filters);
    const attempts = reduced.attempts;
    const caches = reduced.cache_observations;
    const outcomes = reduced.outcome_observations;
    const agentRuns = reduced.agent_runs;
    const metrics = computeUsageMetrics(attempts, { cacheObservations: caches, outcomes, agentRuns });
    const pricingComplete = reduced.pricing.complete && metrics.cost.complete;
    const settlementComplete = reduced.settlement.settled && !reduced.settlement.incomplete;
    const coverageComplete = page.coverage_complete && !page.truncated;
    return { available: true, owner: cleanOwner, revision: page.revision,
      completeness: { complete: coverageComplete && settlementComplete && pricingComplete, coverage_complete: coverageComplete, settlement_complete: settlementComplete, pricing_complete: pricingComplete, truncated: page.truncated },
      reduced, metrics };
  }
  function purge({ sessionId, promptIds = [], turnIds = [], contentGeneration = null } = {}) {
    checkReady(); const session = text(sessionId, 'sessionId', true);
    const prompts = [...new Set((Array.isArray(promptIds) ? promptIds : [promptIds]).map((id) => text(id, 'promptId', true)))];
    const generation = contentGeneration === null || contentGeneration === undefined ? null : integer(contentGeneration, 'contentGeneration');
    const hasTurnTargets = Array.isArray(turnIds) && turnIds.length > 0;
    const wholeSession = prompts.length === 0 && !hasTurnTargets;
    const tx = db.transaction(() => {
      const turnPurge = require('./usage-turn-purge');
      const sourceFenceCount = turnPurge.createUsageTurnPurgeTargets(db, { owner: cleanOwner, sessionId: session, promptIds: prompts, turnIds, generation });
      db.exec('DROP TABLE IF EXISTS temp.usage_purge_prompt_ids; CREATE TEMP TABLE usage_purge_prompt_ids(prompt_id TEXT PRIMARY KEY) WITHOUT ROWID;');
      const addPrompt = db.prepare('INSERT OR IGNORE INTO temp.usage_purge_prompt_ids(prompt_id) VALUES(?)');
      for (const prompt of prompts) addPrompt.run(prompt);
      let deleted = 0;
      const scoped = prompts.length ? prompts : (wholeSession ? ['*'] : []);
      const sourceRows = wholeSession
        ? Number(db.prepare(`DELETE FROM usage_source_checkpoints WHERE owner=? AND source_stream_id IN
          (SELECT DISTINCT source_stream_id FROM usage_observations WHERE owner=? AND session_id=? AND source_stream_id IS NOT NULL)`).run(cleanOwner, cleanOwner, session).changes || 0)
        : Number(db.prepare(`DELETE FROM usage_source_checkpoints WHERE owner=? AND source_stream_id IN (
          SELECT DISTINCT o.source_stream_id FROM usage_observations o WHERE o.owner=? AND o.session_id=? AND o.source_stream_id IS NOT NULL
          AND (EXISTS (SELECT 1 FROM temp.usage_turn_purge_targets t WHERE t.source=o.source AND t.source_record_id=o.source_record_id)
            OR EXISTS (SELECT 1 FROM temp.usage_purge_prompt_ids p WHERE p.prompt_id=o.origin_prompt_id)))`).run(cleanOwner, cleanOwner, session).changes || 0);
      if (wholeSession) deleted += db.prepare('DELETE FROM usage_observations WHERE owner=? AND session_id=?').run(cleanOwner, session).changes;
      const purgeTargets = turnPurge.deleteUsageTurnPurgeTargets(db, { owner: cleanOwner, sessionId: session, turnIds });
      deleted += purgeTargets.deleted;
      for (const prompt of scoped) {
        const existing = db.prepare('SELECT content_generation FROM usage_purge_fences WHERE owner=? AND session_id=? AND prompt_id=?').get(cleanOwner, session, prompt);
        const stronger = !existing ? generation : existing.content_generation === null || generation === null ? null : Math.max(existing.content_generation, generation);
        db.prepare('INSERT INTO usage_purge_fences (owner,session_id,prompt_id,content_generation,fenced_at) VALUES (?,?,?,?,?) ON CONFLICT(owner,session_id,prompt_id) DO UPDATE SET content_generation=excluded.content_generation,fenced_at=excluded.fenced_at').run(cleanOwner, session, prompt, stronger, new Date().toISOString());
      }
      if (prompts.length || wholeSession) purgePromptTasks(db, cleanOwner, session, prompts);
      return { deleted, fenced: scoped.length + sourceFenceCount, revision: advanceRevision(deleted > 0 || purgeTargets.ancillaryChanged > 0 || scoped.length > 0 || sourceFenceCount > 0 || sourceRows > 0) };
    }); return tx();
  }
  // Prompt->task rows: rule_* , judge_* and user_task_id are written by three disjoint paths.
  function upsertPromptTasks(sessionId, rows = []) {
    assertLegacyTaskPathOpen();
    checkReady(); const session = text(sessionId, 'sessionId', true); const now = new Date().toISOString();
    const stmt = db.prepare(`INSERT INTO usage_prompt_tasks (owner,session_id,prompt_id,prompt_seq,rule_task_id,rule_source,rule_version,decided_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,session_id,prompt_id) DO UPDATE SET prompt_seq=excluded.prompt_seq,rule_task_id=excluded.rule_task_id,rule_source=excluded.rule_source,rule_version=excluded.rule_version,decided_at=excluded.decided_at`);
    return db.transaction(() => {
      let n = 0; let changed = false;
      for (const r of rows || []) {
        const prompt = text(r.prompt_id, 'prompt_id', true); const sequence = integer(r.prompt_seq, 'prompt_seq');
        const task = text(r.rule_task_id, 'rule_task_id', true); const version = integer(r.rule_version, 'rule_version');
        const old = db.prepare('SELECT prompt_seq,rule_task_id,rule_source,rule_version FROM usage_prompt_tasks WHERE owner=? AND session_id=? AND prompt_id=?').get(cleanOwner, session, prompt);
        if (!old || old.prompt_seq !== sequence || old.rule_task_id !== task || old.rule_source !== r.rule_source || old.rule_version !== version) {
          stmt.run(cleanOwner, session, prompt, sequence, task, r.rule_source, version, now); changed = true;
        }
        n += 1;
      }
      advanceRevision(changed); return n;
    })();
  }
  function writeJudgeDecisions(sessionId, decisions = []) {
    assertLegacyTaskPathOpen();
    checkReady(); const session = text(sessionId, 'sessionId', true);
    const stmt = db.prepare('UPDATE usage_prompt_tasks SET judge_task_id=?,judge_label=?,judge_probability=?,judge_model=? WHERE owner=? AND session_id=? AND prompt_id=?');
    return db.transaction(() => {
      let n = 0;
      for (const d of decisions || []) {
        const prompt = text(d.prompt_id, 'prompt_id', true);
        const old = db.prepare('SELECT judge_task_id,judge_label,judge_probability,judge_model FROM usage_prompt_tasks WHERE owner=? AND session_id=? AND prompt_id=?').get(cleanOwner, session, prompt);
        if (old && ['judge_task_id','judge_label','judge_probability','judge_model'].some((field) => old[field] !== (d[field] ?? null))) n += stmt.run(d.judge_task_id ?? null, d.judge_label ?? null, d.judge_probability ?? null, d.judge_model ?? null, cleanOwner, session, prompt).changes;
      }
      advanceRevision(n > 0); return n;
    })();
  }
  function readPromptTasks(sessionId) {
    assertLegacyTaskPathOpen();
    checkReady();
    return db.prepare('SELECT * FROM usage_prompt_tasks WHERE owner=? AND session_id=? ORDER BY prompt_seq, prompt_id').all(cleanOwner, text(sessionId, 'sessionId', true));
  }
  function setPromptTaskByUser(sessionId, { prompt_id: promptId, action, grouping } = {}) {
    assertLegacyTaskPathOpen();
    checkReady(); const session = text(sessionId, 'sessionId', true);
    if (action !== 'split' && action !== 'merge_prev') throw new TypeError('invalid action');
    const mode = grouping === 'jev' ? 'jev' : 'heuristics';
    return db.transaction(() => {
      const rows = readPromptTasks(session); const target = rows.find((r) => r.prompt_id === promptId);
      if (!target) return { ok: false, reason: 'unknown_prompt' };
      const taskId = effectiveTaskId(target, mode); const members = rows.filter((r) => effectiveTaskId(r, mode) === taskId);
      let newId; let changed;
      if (action === 'split') { newId = promptId; changed = members.filter((r) => r.prompt_seq >= target.prompt_seq); }
      else {
        const headSeq = members[0].prompt_seq; const before = rows.filter((r) => r.prompt_seq < headSeq);
        if (!before.length) return { ok: false, reason: 'no_previous_task' };
        newId = effectiveTaskId(before[before.length - 1], mode); changed = members;
      }
      const stmt = db.prepare('UPDATE usage_prompt_tasks SET user_task_id=? WHERE owner=? AND session_id=? AND prompt_id=?');
      let material = false;
      for (const r of changed) if (r.user_task_id !== newId) { stmt.run(newId, cleanOwner, session, r.prompt_id); material = true; }
      advanceRevision(material);
      return { ok: true, task_id: newId, rows_changed: changed.length };
    })();
  }
  return { recordObservations, recordObservationsInTransaction, materializeCanonicalUsageInTransaction, materializeCanonicalPriceCorrectionInTransaction, advanceRevision, currentRevision, readCheckpoints, listObservations, readSummary, purge, upsertPromptTasks, writeJudgeDecisions, readPromptTasks, setPromptTaskByUser };
}

// Delete task rows of purged prompts (all of the session when none named); re-head any id column that pointed at a purged head.
function purgePromptTasks(db, owner, session, prompts) {
  if (!tableExists(db, 'usage_prompt_tasks')) return;
  if (!prompts.length) { db.prepare('DELETE FROM usage_prompt_tasks WHERE owner=? AND session_id=?').run(owner, session); return; }
  db.prepare(`DELETE FROM usage_prompt_tasks WHERE owner=? AND session_id=? AND EXISTS (
    SELECT 1 FROM temp.usage_purge_prompt_ids p WHERE p.prompt_id=usage_prompt_tasks.prompt_id)`).run(owner, session);
  for (const col of ['rule_task_id', 'judge_task_id', 'user_task_id']) {
    for (const head of prompts) {
      const next = db.prepare(`SELECT prompt_id FROM usage_prompt_tasks WHERE owner=? AND session_id=? AND ${col}=? ORDER BY prompt_seq LIMIT 1`).get(owner, session, head);
      if (next) db.prepare(`UPDATE usage_prompt_tasks SET ${col}=? WHERE owner=? AND session_id=? AND ${col}=?`).run(next.prompt_id, owner, session, head);
    }
  }
}

function sanitizeUsageObservation(raw, { owner = 'memda' } = {}) {
  const { row, checkpoint } = normalized(owner, raw);
  const publicRow = parseRow(row);
  if (checkpoint) publicRow.checkpoint = checkpoint;
  return publicRow;
}
function validateUsageObservation(raw, { owner = 'memda' } = {}) { sanitizeUsageObservation(raw, { owner }); }

module.exports = { effectiveTaskId, ensureUsageSchema, createUsageStore, validateUsageObservation, sanitizeUsageObservation, encodeUsageCursor: encodeCursor };
