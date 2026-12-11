'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const path = require('node:path');
const ARTIFACT_PROVENANCE_PK_MARKER = 'artifact-provenance-pk-v2';



function assertDebtReason(reason) {
  const token = String(reason || 'source-observed').trim();
  if (!S.DEBT_REASONS.has(token) || token.length > 64) {
    throw new Error(`invalid conversation debt reason: ${token.slice(0, 80)}`);
  }
  return token;
}

function normalizeObservedDebtReason(reason, provider = '') {
  const token = String(reason || '').trim();
  if (S.DEBT_REASONS.has(token)) return token;
  if (token.includes('continuation')) return 'continuation';
  if (token.includes('audit')) return 'source-audit-change';
  if (token.includes('target')) return 'targeted-import';
  if (token.includes('memda')) return 'memda-file-change';
  if (token.includes('codex')) return 'codex-file-change';
  if (token.includes('file') || token.includes('watcher') || token.includes('change')) {
    return provider === 'memda' ? 'memda-file-change'
      : provider === 'codex' ? 'codex-file-change' : 'jsonl-file-change';
  }
  return 'source-observed';
}

function classifyPermanentFault(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error || '').toLowerCase();
  if (code === 'ENOENT' || code === 'ENOTDIR' || message.includes('missing file') || message.includes('no such file')) {
    return 'missing-file';
  }
  if (code.includes('IDENTITY') || message.includes('unparseable identity') || message.includes('bad identity')) {
    return 'bad-identity';
  }
  // The two faults the in-memory freshness-debt loop re-dispatched forever. Neither
  // one is fixable by retrying — api-prompts.js reports a session whose agent row has no
  // jsonl_path as `no-jsonl-path`, and db.js refuses a second tab's claim with
  // E_CROSS_TAB_CLAIM ("agent_session_id … is already claimed by ctm_session …").
  if (code === 'E_NO_JSONL_PATH' || message.includes('no-jsonl-path')) {
    return 'missing-source-path';
  }
  if (code === 'E_CROSS_TAB_CLAIM' || message.includes('already claimed by')) {
    return 'cross-tab-claim';
  }
  return null;
}

function _flagEnabled(name) {
  const value = String(process.env[name] ?? '1').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(value);
}

function conversationKernelEnabled() {
  return _flagEnabled('CTM_CONVERSATION_KERNEL');
}

function conversationMigrationEnabled() {
  return _flagEnabled('CTM_CONVERSATION_MIGRATION');
}

function conversationPublisherEnabled() {
  return _flagEnabled('CTM_CONVERSATION_PUBLISHER');
}

function conversationAdapterFlag(provider) {
  const suffix = String(provider || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `CTM_CONVERSATION_ADAPTER_${suffix}`;
}

function conversationAdapterEnabled(provider) {
  return _flagEnabled(conversationAdapterFlag(provider));
}

function historySourceSupport(provider, adapterKind = '') {
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  const adapters = S.PROVIDER_ADAPTERS[normalizedProvider] || [];
  const requestedAdapter = String(adapterKind || '').trim();
  const supported = adapters.length > 0 && (!requestedAdapter || adapters.includes(requestedAdapter));
  const enabled = supported && conversationAdapterEnabled(normalizedProvider);
  return {
    provider: normalizedProvider,
    adapterKind: requestedAdapter,
    supported,
    enabled,
    status: !supported ? 'history_source_unsupported' : (enabled ? 'supported' : 'history_source_paused'),
    flag: conversationAdapterFlag(normalizedProvider),
    adapters: [...adapters],
  };
}

// Single arbiter for
// "what adapterKind does this provider's history ingest use". Replaces the
// two-way `provider === 'claude' ? 'compound-log' : 'append-log'` ternary that
// was duplicated at 5 call sites and only correct for 'claude' and 'codex'
// (the 'append-log' default happened to match codex, but wrongly claimed
// every other provider — memda, claude-desktop, cursor, opencode — was also
// 'append-log', when PROVIDER_ADAPTERS above says otherwise).
function providerAdapterKind(provider) {
  const adapters = S.PROVIDER_ADAPTERS[String(provider || '').trim().toLowerCase()] || [];
  return adapters.length ? adapters[0] : '';
}

// True for providers whose history is ingested via the jsonl catch-up /
// transcript-store lane (compound-log: claude; append-log: codex). Every
// other provider (memda: structured-projection; claude-desktop: snapshot;
// cursor/opencode: database-snapshot) owns a separate ingestion lane and must
// never be handed to the jsonl catch-up path.
function isLogAdapterProvider(provider) {
  const kind = providerAdapterKind(provider);
  return kind === 'compound-log' || kind === 'append-log';
}

function assertConversationIngestionEnabled(db, source = {}) {
  const provider = String(source.provider || '').trim().toLowerCase();
  const sourceId = String(source.sourceId || '').trim();
  if (!conversationKernelEnabled()) {
    const error = new Error('conversation commit kernel is disabled; serving last-good rows');
    error.code = 'CTM_CONVERSATION_KERNEL_DISABLED';
    throw error;
  }
  const support = historySourceSupport(provider, source.adapterKind);
  if (!support.supported) {
    const error = new Error(`conversation history source is unsupported: ${provider}/${source.adapterKind || ''}`);
    error.code = 'CTM_HISTORY_SOURCE_UNSUPPORTED';
    error.status = support.status;
    throw error;
  }
  if (!support.enabled) {
    if (db && sourceId) {
      db.prepare(`
        UPDATE conversation_sources
           SET state='paused', last_error=?, updated_at=datetime('now')
         WHERE source_id=?
      `).run(`${support.flag}=0`, sourceId);
    }
    const error = new Error(`conversation history adapter is paused: ${provider}`);
    error.code = 'CTM_CONVERSATION_ADAPTER_PAUSED';
    error.status = support.status;
    error.flag = support.flag;
    throw error;
  }
  if (db && sourceId) {
    db.prepare(`
      UPDATE conversation_sources
         SET state='active', last_error='', updated_at=datetime('now')
       WHERE source_id=? AND state='paused' AND last_error=?
    `).run(sourceId, `${support.flag}=0`);
  }
  return support;
}

function resumeEnabledConversationSources(db) {
  ensureConversationKernelTables(db);
  const paused = db.prepare(`SELECT source_id, provider, adapter_kind, last_error
    FROM conversation_sources WHERE state='paused'`).all();
  let resumed = 0;
  const update = db.prepare(`UPDATE conversation_sources
    SET state='active', last_error='', updated_at=datetime('now')
    WHERE source_id=? AND state='paused' AND last_error=?`);
  for (const source of paused) {
    const support = historySourceSupport(source.provider, source.adapter_kind);
    const expectedError = `${support.flag}=0`;
    if (support.enabled && source.last_error === expectedError) {
      resumed += Number(update.run(source.source_id, expectedError).changes || 0);
    }
  }
  return resumed;
}

function _columnNames(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)); }
  catch { return new Set(); }
}

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

function _addColumn(db, table, name, ddl) {
  if (_columnNames(db, table).has(name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
}

function _hasArtifactProvenancePkMarker(db) {
  if (!_tableExists(db, 'conversation_migration_state')) return false;
  return !!db.prepare('SELECT 1 FROM conversation_migration_state WHERE provider=?')
    .get(ARTIFACT_PROVENANCE_PK_MARKER);
}

function _writeArtifactProvenancePkMarker(db) {
  db.prepare(`
    INSERT INTO conversation_migration_state
      (provider, phase, cursor, compared_count, accepted_count, error_count, last_error, completed_at, updated_at)
    VALUES (?, 'complete', '', 0, 0, 0, '', datetime('now'), datetime('now'))
    ON CONFLICT(provider) DO UPDATE SET
      phase='complete', completed_at=datetime('now'), updated_at=datetime('now')
  `).run(ARTIFACT_PROVENANCE_PK_MARKER);
}

function _ensureMultiEdgeArtifactProvenance(db) {
  const hasMigrationState = _tableExists(db, 'conversation_migration_state');
  if (hasMigrationState && _hasArtifactProvenancePkMarker(db)) return;

  const primaryKey = db.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
  if (primaryKey.length === 7) {
    if (hasMigrationState) _writeArtifactProvenancePkMarker(db);
    return;
  }
  if (primaryKey.length !== 3) return;

  const rebuild = db.transaction(() => {
    db.exec('ALTER TABLE conversation_artifact_provenance RENAME TO conversation_artifact_provenance_v1;');
    db.exec(`
      DROP INDEX IF EXISTS idx_ctm_artifact_provenance_turn;
      DROP INDEX IF EXISTS idx_ctm_artifact_provenance_attempt;
      DROP INDEX IF EXISTS idx_ctm_artifact_provenance_source;
      CREATE TABLE conversation_artifact_provenance (
        artifact_store TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_id TEXT NOT NULL,
        ctm_session_id TEXT NOT NULL, origin_turn_id TEXT NOT NULL DEFAULT '',
        origin_attempt_id TEXT NOT NULL DEFAULT '', source_message_id TEXT NOT NULL DEFAULT '',
        content_generation INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (artifact_store,artifact_type,artifact_id,ctm_session_id,origin_turn_id,origin_attempt_id,source_message_id)
      );
    `);
    db.exec(`
      INSERT OR IGNORE INTO conversation_artifact_provenance
        SELECT * FROM conversation_artifact_provenance_v1;
    `);
    db.exec('DROP TABLE conversation_artifact_provenance_v1;');
    db.exec(`
      CREATE INDEX idx_ctm_artifact_provenance_turn
        ON conversation_artifact_provenance(origin_turn_id,ctm_session_id);
      CREATE INDEX idx_ctm_artifact_provenance_attempt
        ON conversation_artifact_provenance(origin_attempt_id,ctm_session_id);
      CREATE INDEX idx_ctm_artifact_provenance_source
        ON conversation_artifact_provenance(source_message_id,ctm_session_id);
    `);
    if (hasMigrationState) _writeArtifactProvenancePkMarker(db);
  });
  rebuild();
}

function locatorDigest(locator) {
  return crypto.createHash('sha256').update(String(locator || '')).digest('hex');
}

// This module (lib/conversation-source-registry.js) cannot require db.js (circular —
// db.js requires this module for the conversation kernel ensure). Callers that know about
// flip-aware table routing (db.js's dbFor(), see db.js:762) inject it here as `resolveTableDb`;
// callers that don't (tests, other modules) get the identity default, so pre-flip / flag-off
// this is byte-identical to a bare `db` reference everywhere it's used below.
function _identityResolveTableDb(handle, _table) {
  return handle;
}

function ensureConversationKernelTables(db, options = {}) {
  if (!db) throw new Error('db is required');
  const resolveTableDb = typeof options.resolveTableDb === 'function'
    ? options.resolveTableDb
    : _identityResolveTableDb;
  // Route through resolveTableDb (db.js passes dbFor) instead of the raw `db` handle —
  // post-flip, the real ctm_sessions lives in core.db while `db` (base) only holds the renamed
  // `_retired_split__ctm_sessions` shadow, so `_tableExists(db, 'ctm_sessions')` false-negatives
  // and this column silently never lands. Pre-flip / flag-off, resolveTableDb is the identity
  // function, so ctmSessionsDb === db and behavior is unchanged.
  const ctmSessionsDb = resolveTableDb(db, 'ctm_sessions');
  if (_tableExists(ctmSessionsDb, 'ctm_sessions')) {
    _addColumn(ctmSessionsDb, 'ctm_sessions', 'content_generation', 'INTEGER NOT NULL DEFAULT 1');
  }
  if (S.ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_sources (
      source_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      adapter_kind TEXT NOT NULL,
      canonical_session_id TEXT NOT NULL,
      logical_session_key TEXT NOT NULL DEFAULT '',
      lineage_group TEXT NOT NULL DEFAULT '',
      generation INTEGER NOT NULL DEFAULT 1,
      content_generation INTEGER NOT NULL DEFAULT 1,
      source_version INTEGER NOT NULL DEFAULT 0,
      observed_hwm TEXT NOT NULL DEFAULT '{}',
      committed_hwm TEXT NOT NULL DEFAULT '{}',
      continuation_json TEXT NOT NULL DEFAULT '',
      parser_version INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'active',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_sources_session
      ON conversation_sources(canonical_session_id, state);
    CREATE INDEX IF NOT EXISTS idx_conversation_sources_provider
      ON conversation_sources(provider, adapter_kind, state);

    CREATE TABLE IF NOT EXISTS conversation_source_members (
      source_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      locator TEXT NOT NULL DEFAULT '',
      locator_hash TEXT NOT NULL DEFAULT '',
      locator_basename TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL DEFAULT '',
      member_role TEXT NOT NULL DEFAULT 'active',
      generation INTEGER NOT NULL DEFAULT 1,
      byte_cursor INTEGER NOT NULL DEFAULT 0,
      partial_line TEXT NOT NULL DEFAULT '',
      observed_size INTEGER NOT NULL DEFAULT 0,
      observed_mtime_ms REAL NOT NULL DEFAULT 0,
      committed_hwm TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(source_id, member_id),
      FOREIGN KEY(source_id) REFERENCES conversation_sources(source_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS conversation_source_manifest (
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_event_key TEXT NOT NULL,
      semantic_message_key TEXT NOT NULL DEFAULT '',
      row_uuid TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      provider_order_key TEXT NOT NULL DEFAULT '',
      projection_authority INTEGER NOT NULL DEFAULT 1,
      last_seen_generation INTEGER NOT NULL,
      tombstone INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(source_id, generation, source_event_key),
      FOREIGN KEY(source_id) REFERENCES conversation_sources(source_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_manifest_semantic
      ON conversation_source_manifest(source_id, generation, semantic_message_key, tombstone);
    CREATE INDEX IF NOT EXISTS idx_conversation_manifest_lineage_semantic
      ON conversation_source_manifest(semantic_message_key, tombstone, updated_at DESC, source_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_manifest_row
      ON conversation_source_manifest(row_uuid, tombstone);

    CREATE TABLE IF NOT EXISTS conversation_projection_state (
      ctm_session_id TEXT PRIMARY KEY,
      projection_epoch INTEGER NOT NULL DEFAULT 0,
      ordering_epoch INTEGER NOT NULL DEFAULT 0,
      source_set_version INTEGER NOT NULL DEFAULT 0,
      latest_row_hwm INTEGER NOT NULL DEFAULT 0,
      semantic_count INTEGER NOT NULL DEFAULT 0,
      last_user_timestamp TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'ready',
      order_key_state TEXT NOT NULL DEFAULT 'unknown',
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_reindex_debt (
      ctm_session_id TEXT PRIMARY KEY,
      phase TEXT NOT NULL DEFAULT 'prepare',
      dirty INTEGER NOT NULL DEFAULT 1,
      stage_base INTEGER NOT NULL DEFAULT -1,
      total_rows INTEGER NOT NULL DEFAULT 0,
      rows_staged INTEGER NOT NULL DEFAULT 0,
      rows_applied INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT 'dense-order',
      last_error TEXT NOT NULL DEFAULT '',
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_reindex_plan (
      ctm_session_id TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      target_index INTEGER NOT NULL,
      staged INTEGER NOT NULL DEFAULT 0,
      applied INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (ctm_session_id, row_id),
      UNIQUE (ctm_session_id, target_index)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_reindex_plan_drain
      ON conversation_reindex_plan(ctm_session_id, applied, staged, target_index);

    CREATE TABLE IF NOT EXISTS conversation_projection_staging (
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_event_key TEXT NOT NULL,
      ctm_session_id TEXT NOT NULL,
      semantic_message_key TEXT NOT NULL DEFAULT '',
      row_uuid TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL DEFAULT '',
      meta TEXT NOT NULL DEFAULT '{}',
      source_path TEXT NOT NULL DEFAULT '',
      source_provider TEXT NOT NULL DEFAULT '',
      source_seq INTEGER NOT NULL DEFAULT 0,
      byte_start INTEGER NOT NULL DEFAULT 0,
      byte_end INTEGER NOT NULL DEFAULT 0,
      event_hash TEXT NOT NULL DEFAULT '',
      parent_uuid TEXT NOT NULL DEFAULT '',
      parser_version INTEGER NOT NULL DEFAULT 0,
      order_key TEXT NOT NULL DEFAULT '',
      content_overflow INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'conversation',
      content_hash TEXT NOT NULL DEFAULT '',
      projection_authority INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(source_id, generation, source_event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_projection_staging_order
      ON conversation_projection_staging(source_id, generation, order_key, source_seq, source_event_key);

    CREATE TABLE IF NOT EXISTS conversation_migration_state (
      provider TEXT PRIMARY KEY,
      phase TEXT NOT NULL DEFAULT 'schema',
      cursor TEXT NOT NULL DEFAULT '',
      compared_count INTEGER NOT NULL DEFAULT 0,
      accepted_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      completed_at TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_update_outbox (
      ctm_session_id TEXT PRIMARY KEY,
      latest_row_hwm INTEGER NOT NULL DEFAULT 0,
      latest_message_index INTEGER NOT NULL DEFAULT -1,
      latest_timestamp TEXT NOT NULL DEFAULT '',
      projection_epoch INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT 'source-delta',
      committed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      published_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_update_outbox_pending
      ON conversation_update_outbox(published_at, committed_at);

    CREATE TABLE IF NOT EXISTS conversation_content_generations (
      ctm_session_id TEXT PRIMARY KEY,
      content_generation INTEGER NOT NULL DEFAULT 1,
      purge_fenced INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_artifact_provenance (
      artifact_store TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      ctm_session_id TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (
        artifact_store, artifact_type, artifact_id, ctm_session_id,
        origin_turn_id, origin_attempt_id, source_message_id
      )
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_artifact_provenance_turn
      ON conversation_artifact_provenance(origin_turn_id, ctm_session_id);
    CREATE INDEX IF NOT EXISTS idx_ctm_artifact_provenance_attempt
      ON conversation_artifact_provenance(origin_attempt_id, ctm_session_id);
    CREATE INDEX IF NOT EXISTS idx_ctm_artifact_provenance_source
      ON conversation_artifact_provenance(source_message_id, ctm_session_id);

    CREATE TABLE IF NOT EXISTS conversation_attachment_refs (
      ctm_session_id TEXT NOT NULL,
      owner_turn_id TEXT NOT NULL DEFAULT '',
      owner_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      attachment_id TEXT NOT NULL,
      revision_id TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      storage_object_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (ctm_session_id, attachment_id, revision_id, owner_turn_id, owner_attempt_id)
    );

    CREATE TABLE IF NOT EXISTS conversation_purge_intents (
      intent_id TEXT PRIMARY KEY,
      payload_cipher BLOB NOT NULL,
      payload_nonce BLOB NOT NULL,
      payload_tag BLOB NOT NULL,
      impact_json TEXT NOT NULL DEFAULT '{}',
      generation_etag TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_purge_jobs (
      job_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL DEFAULT '',
      idempotency_hash TEXT NOT NULL DEFAULT '',
      phase TEXT NOT NULL,
      closure_cipher BLOB NOT NULL,
      closure_nonce BLOB NOT NULL,
      closure_tag BLOB NOT NULL,
      wrapped_key BLOB NOT NULL,
      wrapped_key_nonce BLOB NOT NULL,
      wrapped_key_tag BLOB NOT NULL,
      impact_json TEXT NOT NULL DEFAULT '{}',
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error_code TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_purge_job_request
      ON conversation_purge_jobs(intent_id, idempotency_hash)
      WHERE intent_id != '' AND idempotency_hash != '';

    CREATE TABLE IF NOT EXISTS conversation_purge_peer_acks (
      job_id TEXT NOT NULL,
      peer_instance_hash TEXT NOT NULL,
      content_generation INTEGER NOT NULL,
      phase TEXT NOT NULL,
      verified_at INTEGER NOT NULL,
      PRIMARY KEY (job_id, peer_instance_hash)
    );

    CREATE TABLE IF NOT EXISTS conversation_purge_metrics (
      metric TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_source_debt (
      source_id TEXT PRIMARY KEY,
      member_id TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT 'source-observed',
      priority INTEGER NOT NULL DEFAULT 5,
      observed_hwm TEXT NOT NULL DEFAULT '{}',
      attempts INTEGER NOT NULL DEFAULT 0,
      remark_count INTEGER NOT NULL DEFAULT 0,
      not_before_ms INTEGER NOT NULL DEFAULT 0,
      first_observed_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      FOREIGN KEY(source_id) REFERENCES conversation_sources(source_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_source_debt_claim
      ON conversation_source_debt(not_before_ms, priority, updated_at_ms, source_id);

    CREATE TABLE IF NOT EXISTS conversation_import_audit_state (
      audit_key TEXT PRIMARY KEY,
      cursor TEXT NOT NULL DEFAULT '',
      cycle_started_at_ms INTEGER NOT NULL DEFAULT 0,
      completed_at_ms INTEGER NOT NULL DEFAULT 0,
      files_statted INTEGER NOT NULL DEFAULT 0,
      last_duration_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_source_members_audit
      ON conversation_source_members(locator_hash, source_id, member_id);

    CREATE TABLE IF NOT EXISTS conversation_integrity_audit_state (
      ctm_session_id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      last_message_index INTEGER NOT NULL DEFAULT -1,
      expected_index INTEGER NOT NULL DEFAULT 0,
      last_timestamp TEXT NOT NULL DEFAULT '',
      rows_checked INTEGER NOT NULL DEFAULT 0,
      index_gaps INTEGER NOT NULL DEFAULT 0,
      invalid_order_keys INTEGER NOT NULL DEFAULT 0,
      timestamp_regressions INTEGER NOT NULL DEFAULT 0,
      timestamp_implausible INTEGER NOT NULL DEFAULT 0,
      duplicate_triples INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_integrity_audit_pending
      ON conversation_integrity_audit_state(status, updated_at, ctm_session_id);

    CREATE TABLE IF NOT EXISTS conversation_integrity_audit_seen (
      ctm_session_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      seen_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (ctm_session_id, run_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS conversation_integrity_audit_reports (
      ctm_session_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      rows_checked INTEGER NOT NULL DEFAULT 0,
      index_gaps INTEGER NOT NULL DEFAULT 0,
      invalid_order_keys INTEGER NOT NULL DEFAULT 0,
      timestamp_regressions INTEGER NOT NULL DEFAULT 0,
      timestamp_implausible INTEGER NOT NULL DEFAULT 0,
      duplicate_triples INTEGER NOT NULL DEFAULT 0,
      details_json TEXT NOT NULL DEFAULT '{}',
      checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  _ensureMultiEdgeArtifactProvenance(db);

  const hasCanonicalRows = _tableExists(db, 'session_message_rows');
  if (hasCanonicalRows) {
    for (const [name, ddl] of [
      ['source_generation', 'INTEGER NOT NULL DEFAULT 0'],
      ['source_event_key', "TEXT NOT NULL DEFAULT ''"],
      ['semantic_message_key', "TEXT NOT NULL DEFAULT ''"],
      ['order_key', "TEXT NOT NULL DEFAULT ''"],
      ['content_overflow', 'INTEGER NOT NULL DEFAULT 0'],
      ['kind', "TEXT NOT NULL DEFAULT 'conversation'"],
    ]) {
      _addColumn(db, 'session_message_rows', name, ddl);
    }
    // Recreate any of the 5 shared session_message_rows indexes that are
    // missing on THIS handle. SQL text comes from SESSION_MESSAGE_ROWS_INDEXES (filtered from
    // lib/schema-indexes.js's REQUIRED_INDEXES — the single source for the DDL content), so this
    // is not a second hand-transcribed copy; it is the same declaration re-run here for callers
    // that invoke ensureConversationKernelTables directly and never reach db.js's
    // _ensureDeclaredIndexes() reconciler (tests, workers, migrations operating on their own
    // handle). db.js's own boot path still re-runs _ensureDeclaredIndexes() afterward too — both
    // are idempotent (probe sqlite_master, skip if already present), so this is belt-and-suspenders
    // there, not a second source of truth.
    for (const idx of S.SESSION_MESSAGE_ROWS_INDEXES) {
      const exists = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='index' AND name=?",
      ).get(idx.name);
      if (!exists) db.exec(idx.sql);
    }
  }
  _addColumn(db, 'conversation_update_outbox', 'projection_epoch', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_update_outbox', 'reason', "TEXT NOT NULL DEFAULT 'source-delta'");
  _addColumn(db, 'conversation_source_manifest', 'projection_authority', 'INTEGER NOT NULL DEFAULT 1');
  _addColumn(db, 'conversation_projection_state', 'ordering_epoch', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_projection_state', 'order_key_state', "TEXT NOT NULL DEFAULT 'unknown'");
  // The largest
  // message_index proven contiguously dense (0..reindex_low_water-1, message_index===position)
  // as of the last successful reindex. _loadReindexRows/_maybeReindexDense in
  // conversation-commit-kernel.js use it to bound the reindex scan to rows at/after the
  // watermark instead of the whole session — 0 (the DEFAULT) always means "no watermark
  // trusted yet, full load". DEFAULT 0 additive-only column: existing rows read as
  // untrusted/full-load until the next successful reindex re-establishes it.
  _addColumn(db, 'conversation_projection_state', 'reindex_low_water', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_reindex_debt', 'last_error', "TEXT NOT NULL DEFAULT ''");
  _addColumn(db, 'conversation_projection_staging', 'projection_authority', 'INTEGER NOT NULL DEFAULT 1');
  _addColumn(db, 'conversation_projection_staging', 'kind', "TEXT NOT NULL DEFAULT 'conversation'");
  _addColumn(db, 'conversation_integrity_audit_state', 'timestamp_implausible', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_integrity_audit_reports', 'timestamp_implausible', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_sources', 'content_generation', 'INTEGER NOT NULL DEFAULT 1');
  _addColumn(db, 'conversation_purge_jobs', 'intent_id', "TEXT NOT NULL DEFAULT ''");
  _addColumn(db, 'conversation_purge_jobs', 'idempotency_hash', "TEXT NOT NULL DEFAULT ''");
  // Additive-only columns for the
  // atomic drain's per-session quarantine bookkeeping. The old phase/stage_base/total_rows/
  // rows_staged/rows_applied columns are intentionally left in place and simply unused by the
  // atomic path (CTM_REINDEX_ATOMIC_DRAIN default ON) — no destructive migration, so the legacy
  // staged-drain fallback path (kill switch '0') keeps working against the same schema.
  _addColumn(db, 'conversation_reindex_debt', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_reindex_debt', 'quarantined', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_reindex_debt', 'last_error', "TEXT NOT NULL DEFAULT ''");
  // Additive-only quarantine flag
  // for conversation_source_debt, mirroring the conversation_reindex_debt quarantine pattern above
  // A quarantined row is excluded from listConversationSourceDebt selection so a
  // structurally-unrecoverable memda checkpoint (upgrade-memda-checkpoint) stops being re-imported
  // every ~8s forever once it has exhausted CTM_MEMDA_CHECKPOINT_MAX_ATTEMPTS. No destructive
  // migration: existing rows default to 0 (not quarantined) and keep draining exactly as before.
  _addColumn(db, 'conversation_source_debt', 'quarantined', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_source_debt', 'remark_count', 'INTEGER NOT NULL DEFAULT 0');
  // Defer telemetry. The verdict that a
  // debt row was DEFERRED (vs. imported/continued) was previously invisible in the DB — only the
  // `reason` field carried it, and `observeConversationSourceMember` overwrites `reason` on the
  // very next observation (see below), erasing the evidence within ~60s of a live source ticking.
  // These two columns are written ONLY by recordConversationSourceDeferral (called from the defer
  // branch in api-prompts.js's _drainConversationSourceDebt) and are never touched by
  // markConversationSourceDebt/observeConversationSourceMember, so they survive normal observation
  // traffic and accumulate a durable count + last reason across the row's lifetime. Additive-only:
  // existing rows default to 0/'' (never deferred, as far as this new telemetry knows).
  _addColumn(db, 'conversation_source_debt', 'defer_count', 'INTEGER NOT NULL DEFAULT 0');
  _addColumn(db, 'conversation_source_debt', 'last_defer_reason', "TEXT NOT NULL DEFAULT ''");
  // Upgrade legacy free-form reasons before the strict bounded-token contract is used.
  // This runs automatically during normal schema ensure; no operator migration is required.
  const debtReasons = [...S.DEBT_REASONS];
  db.prepare(`UPDATE conversation_source_debt
    SET reason='registry-debt'
    WHERE length(reason) > 64
       OR reason NOT IN (${debtReasons.map(() => '?').join(', ')})`).run(...debtReasons);
  db.prepare(`UPDATE conversation_source_manifest SET projection_authority=0
    WHERE source_event_key LIKE 'live-submit:provider:%' AND projection_authority != 0`).run();
  // The 5 session_message_rows indexes' SQL TEXT is single-sourced in
  // lib/schema-indexes.js (SESSION_MESSAGE_ROWS_INDEXES above, filtered from REQUIRED_INDEXES) —
  // The first cut also deleted the CREATE step itself from this file, on the assumption every
  // caller reaches db.js's _ensureDeclaredIndexes() reconciler afterward. That assumption was
  // false for direct callers of ensureConversationKernelTables that never touch db.js's boot path
  // (tests/conversation-chrono-read.test.js's bare fixture, standalone workers/migrations), so the
  // create step is restored above inside `if (hasCanonicalRows)`, reading its SQL from the single
  // source. db.js's own boot path still re-runs _ensureDeclaredIndexes() afterward too — harmless,
  // both probe-and-skip if already present.
  //
  // The `ensured.add(db)` marker used to sit inside `if (hasCanonicalRows)`, so on a DB
  // without session_message_rows (or retired post-flip) the marker was never set and the ENTIRE
  // DDL block above (21 CREATEs + 2 data UPDATEs + the provenance rebuild call) re-executed on
  // every single call — from all four ladder steps that call this function plus boot. The marker
  // now always gets set once the whole body above has run to completion (a thrown error still
  // leaves it unmarked, preserving the retry contract); the hasCanonicalRows-conditional column
  // adds above stay conditional — only the marker moved out.
  S.ensured.add(db);
}

function _sourceRow(row) {
  if (!row) return null;
  return {
    sourceId: row.source_id,
    provider: row.provider,
    adapterKind: row.adapter_kind,
    canonicalSessionId: row.canonical_session_id,
    logicalSessionKey: row.logical_session_key,
    lineageGroup: row.lineage_group,
    generation: Number(row.generation || 0),
    contentGeneration: Math.max(1, Number(row.content_generation || 1)),
    sourceVersion: Number(row.source_version || 0),
    observedHwm: row.observed_hwm,
    committedHwm: row.committed_hwm,
    continuation: row.continuation_json,
    parserVersion: Number(row.parser_version || 0),
    state: row.state,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

function getConversationSource(db, sourceId) {
  ensureConversationKernelTables(db);
  return _sourceRow(db.prepare('SELECT * FROM conversation_sources WHERE source_id = ?').get(String(sourceId || '')));
}

function enrollConversationSource(db, source = {}) {
  ensureConversationKernelTables(db);
  const sourceId = String(source.sourceId || '').trim();
  const provider = String(source.provider || '').trim().toLowerCase();
  const adapterKind = String(source.adapterKind || '').trim();
  const canonicalSessionId = String(source.canonicalSessionId || '').trim();
  if (!sourceId || !provider || !adapterKind || !canonicalSessionId) {
    const error = new Error('sourceId, provider, adapterKind, and canonicalSessionId are required');
    error.code = 'CTM_CONVERSATION_SOURCE_INVALID';
    throw error;
  }
  const support = historySourceSupport(provider, adapterKind);
  if (!support.supported) {
    const error = new Error(`conversation history source is unsupported: ${provider}/${adapterKind}`);
    error.code = 'CTM_HISTORY_SOURCE_UNSUPPORTED';
    error.status = support.status;
    throw error;
  }
  let contentState = db.prepare(`
    SELECT content_generation AS contentGeneration, purge_fenced AS purgeFenced
      FROM conversation_content_generations WHERE ctm_session_id=?
  `).get(canonicalSessionId);
  if (!contentState) {
    let initialGeneration = 1;
    try {
      initialGeneration = Math.max(1, Number(db.prepare(`SELECT content_generation
        FROM ctm_sessions WHERE id=?`).get(canonicalSessionId)?.content_generation || 1));
    } catch (error) {
      if (!/no such (table|column)/.test(String(error?.message || ''))) throw error;
    }
    db.prepare(`INSERT OR IGNORE INTO conversation_content_generations
      (ctm_session_id,content_generation,purge_fenced) VALUES (?, ?, 0)`)
      .run(canonicalSessionId, initialGeneration);
    contentState = db.prepare(`
      SELECT content_generation AS contentGeneration, purge_fenced AS purgeFenced
        FROM conversation_content_generations WHERE ctm_session_id=?
    `).get(canonicalSessionId);
  }
  const contentGeneration = Math.max(1, Number(contentState?.contentGeneration || 1));
  if (Number(contentState?.purgeFenced || 0) === 1) {
    const error = new Error('conversation is fenced for prompt purge');
    error.code = 'CTM_CONVERSATION_PURGE_FENCED';
    throw error;
  }
  db.prepare(`
    INSERT INTO conversation_sources
      (source_id, provider, adapter_kind, canonical_session_id, logical_session_key,
       lineage_group, generation, content_generation, parser_version, state, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'))
    ON CONFLICT(source_id) DO NOTHING
  `).run(
    sourceId,
    provider,
    adapterKind,
    canonicalSessionId,
    String(source.logicalSessionKey || ''),
    String(source.lineageGroup || source.logicalSessionKey || sourceId),
    Math.max(1, Number(source.generation || 1)),
    contentGeneration,
    Math.max(0, Number(source.parserVersion || 0)),
  );
  db.prepare(`UPDATE conversation_sources
    SET content_generation=?,updated_at=datetime('now')
    WHERE source_id=? AND content_generation<?`).run(contentGeneration, sourceId, contentGeneration);
  const existing = getConversationSource(db, sourceId);
  if (existing && existing.canonicalSessionId !== canonicalSessionId
      && existing.canonicalSessionId === existing.logicalSessionKey
      && existing.logicalSessionKey === String(source.logicalSessionKey || '')) {
    db.prepare(`
      UPDATE conversation_sources
         SET canonical_session_id=?, source_version=source_version+1, updated_at=datetime('now')
       WHERE source_id=? AND canonical_session_id=?
    `).run(canonicalSessionId, sourceId, existing.canonicalSessionId);
  }
  return getConversationSource(db, sourceId);
}

function upsertConversationSourceMember(db, sourceId, member = {}) {
  ensureConversationKernelTables(db);
  const id = String(member.memberId || '').trim();
  if (!id) throw new Error('memberId is required');
  const locator = String(member.locator || '');
  db.prepare(`
    INSERT INTO conversation_source_members
      (source_id, member_id, locator, locator_hash, locator_basename, fingerprint,
       member_role, generation, byte_cursor, partial_line, observed_size,
       observed_mtime_ms, committed_hwm, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(source_id, member_id) DO UPDATE SET
      locator=excluded.locator,
      locator_hash=excluded.locator_hash,
      locator_basename=excluded.locator_basename,
      fingerprint=excluded.fingerprint,
      member_role=excluded.member_role,
      generation=excluded.generation,
      byte_cursor=CASE
        WHEN excluded.generation > conversation_source_members.generation
          OR excluded.fingerprint != conversation_source_members.fingerprint
        THEN excluded.byte_cursor
        ELSE MAX(conversation_source_members.byte_cursor, excluded.byte_cursor)
      END,
      partial_line=excluded.partial_line,
      observed_size=excluded.observed_size,
      observed_mtime_ms=excluded.observed_mtime_ms,
      committed_hwm=excluded.committed_hwm,
      updated_at=datetime('now')
  `).run(
    String(sourceId || ''), id, locator, locatorDigest(locator), path.basename(locator),
    String(member.fingerprint || ''), String(member.role || 'active'),
    Math.max(1, Number(member.generation || 1)), Math.max(0, Number(member.byteCursor || 0)),
    String(member.partialLine || ''), Math.max(0, Number(member.observedSize || 0)),
    Math.max(0, Number(member.observedMtimeMs || 0)), JSON.stringify(member.committedHwm || {}),
  );
}

function advanceConversationSourceGeneration(db, sourceId, expectedGeneration) {
  ensureConversationKernelTables(db);
  const id = String(sourceId || '');
  const expected = Number(expectedGeneration || 0);
  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM conversation_projection_staging WHERE source_id=?').run(id);
    return db.prepare(`
      UPDATE conversation_sources
         SET generation=generation+1, source_version=source_version+1,
             continuation_json='', state='active', last_error='', updated_at=datetime('now')
       WHERE source_id=? AND generation=?
    `).run(id, expected);
  });
  const result = typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
  if (result.changes !== 1) {
    const error = new Error('conversation source generation changed');
    error.code = 'CTM_CONVERSATION_GENERATION_STALE';
    throw error;
  }
  return getConversationSource(db, sourceId);
}

function reconcileConversationLogMember(db, sourceId, member = {}) {
  let source = getConversationSource(db, sourceId);
  if (!source || String(member.role || '') !== 'active') return source;
  const memberId = String(member.memberId || '');
  const fingerprint = String(member.fingerprint || '');
  if (!memberId || !fingerprint) return source;
  const members = listConversationSourceMembers(db, sourceId);
  const sameMember = members.find((item) => item.memberId === memberId);
  const currentArchive = members.find((item) => (
    item.role === 'archive' && Number(item.generation || 0) === source.generation
  ));
  const identityChanged = (sameMember && sameMember.fingerprint && sameMember.fingerprint !== fingerprint)
    || (!sameMember && currentArchive && currentArchive.fingerprint !== fingerprint);
  if (identityChanged) {
    source = advanceConversationSourceGeneration(db, sourceId, source.generation);
  }
  return source;
}

function listConversationSourcesForSession(db, ctmSessionId) {
  ensureConversationKernelTables(db);
  return db.prepare('SELECT * FROM conversation_sources WHERE canonical_session_id = ? ORDER BY source_id')
    .all(String(ctmSessionId || '')).map(_sourceRow);
}

function listConversationSourceMembers(db, sourceId) {
  ensureConversationKernelTables(db);
  return db.prepare(`
    SELECT member_id AS memberId, locator, locator_hash AS locatorHash,
           locator_basename AS locatorBasename, fingerprint, member_role AS role,
           generation, byte_cursor AS byteCursor, partial_line AS partialLine,
           observed_size AS observedSize, observed_mtime_ms AS observedMtimeMs,
           committed_hwm AS committedHwm
      FROM conversation_source_members WHERE source_id = ? ORDER BY member_id
  `).all(String(sourceId || ''));
}

function listConversationSourceManifest(db, sourceId, generation) {
  ensureConversationKernelTables(db);
  const source = getConversationSource(db, sourceId);
  const selectedGeneration = Math.max(1, Number(generation || source?.generation || 1));
  return db.prepare(`
    SELECT source_event_key AS sourceEventKey,
           semantic_message_key AS semanticMessageKey,
           row_uuid AS rowUuid,
           content_hash AS contentHash,
           provider_order_key AS providerOrderKey,
           projection_authority AS projectionAuthority,
           tombstone
      FROM conversation_source_manifest
     WHERE source_id=? AND generation=?
     ORDER BY source_event_key
  `).all(String(sourceId || ''), selectedGeneration);
}

function markConversationSourceDebt(db, sourceId, debt = {}) {
  ensureConversationKernelTables(db);
  const id = String(sourceId || '').trim();
  if (!id) throw new Error('sourceId is required');
  const now = Math.max(1, Number(debt.nowMs || Date.now()) || Date.now());
  const priority = Math.max(0, Math.min(9, Number(debt.priority ?? 5) || 0));
  const notBeforeMs = Math.max(0, Number(debt.notBeforeMs || 0) || 0);
  const reason = assertDebtReason(debt.reason);
  db.prepare(`
    INSERT INTO conversation_source_debt
      (source_id, member_id, reason, priority, observed_hwm, attempts, remark_count,
       not_before_ms, first_observed_at_ms, updated_at_ms, last_error)
    VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?, '')
    ON CONFLICT(source_id) DO UPDATE SET
      member_id=CASE WHEN excluded.member_id != '' THEN excluded.member_id ELSE conversation_source_debt.member_id END,
      reason=excluded.reason,
      priority=MIN(conversation_source_debt.priority, excluded.priority),
      observed_hwm=CASE WHEN excluded.observed_hwm != '{}' THEN excluded.observed_hwm ELSE conversation_source_debt.observed_hwm END,
      remark_count=conversation_source_debt.remark_count + 1,
      not_before_ms=CASE
        WHEN conversation_source_debt.attempts > 0
          AND excluded.not_before_ms < conversation_source_debt.not_before_ms
        THEN conversation_source_debt.not_before_ms
        ELSE excluded.not_before_ms
      END,
      updated_at_ms=excluded.updated_at_ms,
      last_error=conversation_source_debt.last_error
  `).run(
    id,
    String(debt.memberId || ''),
    reason,
    priority,
    JSON.stringify(debt.observedHwm || {}),
    notBeforeMs,
    now,
    now,
  );
  return db.prepare('SELECT * FROM conversation_source_debt WHERE source_id=?').get(id);
}

function observeConversationSourceMember(db, sourceId, observation = {}) {
  ensureConversationKernelTables(db);
  const id = String(sourceId || '').trim();
  const memberId = String(observation.memberId || '').trim();
  if (!id || !memberId) throw new Error('sourceId and memberId are required');
  const transaction = db.transaction(() => {
    const source = getConversationSource(db, id);
    if (!source) throw new Error(`conversation source is not enrolled: ${id}`);
    const locator = String(observation.locator || '');
    db.prepare(`
      INSERT INTO conversation_source_members
        (source_id, member_id, locator, locator_hash, locator_basename, fingerprint,
         member_role, generation, byte_cursor, partial_line, observed_size,
         observed_mtime_ms, committed_hwm, updated_at)
      VALUES (?, ?, ?, ?, ?, '', ?, ?, 0, '', ?, ?, '{}', datetime('now'))
      ON CONFLICT(source_id, member_id) DO UPDATE SET
        locator=CASE WHEN excluded.locator != '' THEN excluded.locator ELSE conversation_source_members.locator END,
        locator_hash=CASE WHEN excluded.locator != '' THEN excluded.locator_hash ELSE conversation_source_members.locator_hash END,
        locator_basename=CASE WHEN excluded.locator != '' THEN excluded.locator_basename ELSE conversation_source_members.locator_basename END,
        member_role=excluded.member_role,
        observed_size=excluded.observed_size,
        observed_mtime_ms=excluded.observed_mtime_ms,
        updated_at=datetime('now')
    `).run(
      id,
      memberId,
      locator,
      locatorDigest(locator),
      path.basename(locator),
      String(observation.role || 'active'),
      source.generation,
      Math.max(0, Number(observation.observedSize || 0)),
      Math.max(0, Number(observation.observedMtimeMs || 0)),
    );
    return markConversationSourceDebt(db, id, {
      memberId,
      reason: normalizeObservedDebtReason(observation.reason, source.provider),
      priority: observation.priority,
      observedHwm: observation.observedHwm || {
        bytes: Math.max(0, Number(observation.observedSize || 0)),
        mtimeMs: Math.max(0, Number(observation.observedMtimeMs || 0)),
      },
      nowMs: observation.nowMs,
    });
  });
  return typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
}

function listConversationSourceDebt(db, options = {}) {
  ensureConversationKernelTables(db);
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 50)));
  const now = Math.max(0, Number(options.nowMs || Date.now()) || Date.now());
  return db.prepare(`
    SELECT d.source_id AS sourceId, d.member_id AS memberId, d.reason,
           d.priority, d.observed_hwm AS observedHwm, d.attempts,
           d.remark_count AS remarkCount,
           d.defer_count AS deferCount, d.last_defer_reason AS lastDeferReason,
           d.not_before_ms AS notBeforeMs, d.first_observed_at_ms AS firstObservedAtMs,
           d.updated_at_ms AS updatedAtMs, d.last_error AS lastError,
           s.provider, s.adapter_kind AS adapterKind,
           s.canonical_session_id AS canonicalSessionId,
           COALESCE(m.observed_size, 0) AS observedSize,
           COALESCE(m.byte_cursor, 0) AS committedBytes,
           COALESCE(m.observed_mtime_ms, 0) AS observedMtimeMs
      FROM conversation_source_debt d INDEXED BY idx_conversation_source_debt_claim
      JOIN conversation_sources s ON s.source_id=d.source_id
      LEFT JOIN conversation_source_members m
        ON m.source_id=d.source_id AND m.member_id=d.member_id
     WHERE d.not_before_ms <= ? AND s.state != 'paused' AND d.quarantined = 0
     ORDER BY d.priority ASC, d.updated_at_ms ASC
     LIMIT ?
  `).all(now, limit).map((row) => ({
    ...row,
    debtAgeMs: Math.max(0, now - Number(row.firstObservedAtMs || 0)),
  }));
}
exports.assertDebtReason = assertDebtReason;
exports.normalizeObservedDebtReason = normalizeObservedDebtReason;
exports.classifyPermanentFault = classifyPermanentFault;
exports._flagEnabled = _flagEnabled;
exports.conversationKernelEnabled = conversationKernelEnabled;
exports.conversationMigrationEnabled = conversationMigrationEnabled;
exports.conversationPublisherEnabled = conversationPublisherEnabled;
exports.conversationAdapterFlag = conversationAdapterFlag;
exports.conversationAdapterEnabled = conversationAdapterEnabled;
exports.historySourceSupport = historySourceSupport;
exports.providerAdapterKind = providerAdapterKind;
exports.isLogAdapterProvider = isLogAdapterProvider;
exports.assertConversationIngestionEnabled = assertConversationIngestionEnabled;
exports.resumeEnabledConversationSources = resumeEnabledConversationSources;
exports._columnNames = _columnNames;
exports._tableExists = _tableExists;
exports._addColumn = _addColumn;
exports._hasArtifactProvenancePkMarker = _hasArtifactProvenancePkMarker;
exports._writeArtifactProvenancePkMarker = _writeArtifactProvenancePkMarker;
exports._ensureMultiEdgeArtifactProvenance = _ensureMultiEdgeArtifactProvenance;
exports.locatorDigest = locatorDigest;
exports._identityResolveTableDb = _identityResolveTableDb;
exports.ensureConversationKernelTables = ensureConversationKernelTables;
exports._sourceRow = _sourceRow;
exports.getConversationSource = getConversationSource;
exports.enrollConversationSource = enrollConversationSource;
exports.upsertConversationSourceMember = upsertConversationSourceMember;
exports.advanceConversationSourceGeneration = advanceConversationSourceGeneration;
exports.reconcileConversationLogMember = reconcileConversationLogMember;
exports.listConversationSourcesForSession = listConversationSourcesForSession;
exports.listConversationSourceMembers = listConversationSourceMembers;
exports.listConversationSourceManifest = listConversationSourceManifest;
exports.markConversationSourceDebt = markConversationSourceDebt;
exports.observeConversationSourceMember = observeConversationSourceMember;
exports.listConversationSourceDebt = listConversationSourceDebt;
