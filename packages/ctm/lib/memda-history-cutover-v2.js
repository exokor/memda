'use strict';

const crypto = require('node:crypto');
const { admitDurableText, contentHash } = require('@memda/shared/conversation-admission');
const { commitConversationBatchV2, partitionReplacedRemovals, providerMessageDigestFor } = require('./conversation-store-v2');

const CUTOVER_STATES = Object.freeze(['legacy', 'migrating', 'verifying', 'active', 'failed']);
const DEFAULT_LEASE_TTL_MS = 30_000;
const MAX_ACTIVATION_ITEMS = 10_000;

class MemdaHistoryCutoverError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemdaHistoryCutoverError';
    this.code = code;
  }
}

function _required(value, name) {
  const clean = String(value || '').trim();
  if (!clean) throw new TypeError(`${name} is required`);
  return clean;
}

function _nonNegative(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return n;
}

function _positive(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError(`${name} must be a positive safe integer`);
  return n;
}

function _removalsForSession(value, sessionId) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError('removals must be an array');
  const byStableKey = new Map();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new TypeError('conversation removal must be an object');
    }
    const extraFields = Object.keys(candidate)
      .filter((field) => field !== 'sessionId' && field !== 'stableKey');
    if (extraFields.length) throw new TypeError(`conversation removal has unknown field ${extraFields[0]}`);
    if (typeof candidate.sessionId !== 'string' || typeof candidate.stableKey !== 'string') {
      throw new TypeError('conversation removal identities must be strings');
    }
    const removalSessionId = _required(candidate.sessionId, 'removal.sessionId');
    const stableKey = _required(candidate.stableKey, 'removal.stableKey');
    if (removalSessionId !== sessionId) throw new TypeError('removal belongs to another session');
    byStableKey.set(stableKey, { sessionId, stableKey });
  }
  return [...byStableKey.values()].sort((a, b) => a.stableKey.localeCompare(b.stableKey));
}

function _checkpointJson(value) {
  if (value == null) return '{}';
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('checkpoint must be an object');
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, 'utf8') > 1024 * 1024) {
    throw new MemdaHistoryCutoverError('checkpoint_too_large', 'migration checkpoint exceeds 1 MiB');
  }
  return json;
}

function _cutoverRow(row) {
  if (!row) return null;
  let checkpoint = {};
  try { checkpoint = JSON.parse(row.import_checkpoint_json || '{}'); } catch {
    throw new MemdaHistoryCutoverError('cutover_corrupt', 'migration checkpoint is invalid JSON');
  }
  return {
    sessionId: row.session_id,
    sourceId: row.source_id,
    state: row.state,
    importGeneration: Number(row.import_generation),
    importSourceFingerprint: row.import_source_fingerprint,
    importSourceSize: Number(row.import_source_size),
    importByteOffset: Number(row.import_byte_offset),
    importParserVersion: Number(row.import_parser_version),
    importCheckpoint: checkpoint,
    verifiedSourceFingerprint: row.verified_source_fingerprint,
    verifiedSourceSize: Number(row.verified_source_size),
    verifiedParserVersion: Number(row.verified_parser_version),
    verifiedVisibleCount: Number(row.verified_visible_count),
    verifiedVisibleDigest: row.verified_visible_digest,
    attemptCount: Number(row.attempt_count),
    nextRetryAtMs: Number(row.next_retry_at_ms),
    lastErrorCode: row.last_error_code,
    leaseOwner: row.lease_owner,
    leaseExpiresAtMs: Number(row.lease_expires_at_ms),
    activatedAtMs: row.activated_at_ms == null ? null : Number(row.activated_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    tailStartByte: Math.max(0, Number(row.tail_start_byte || 0)),
    tailCommittedAtMs: Math.max(0, Number(row.tail_committed_at_ms || 0)),
    sourcePath: String(row.source_path || ''), // '' on rows predating this column
  };
}

function ensureMemdaHistoryCutoverV2(db) {
  if (!db) throw new TypeError('db is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_session_cutover_v2 (
      session_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'legacy'
        CHECK (state IN ('legacy','migrating','verifying','active','failed')),
      import_generation INTEGER NOT NULL DEFAULT 0 CHECK (import_generation >= 0),
      import_source_fingerprint TEXT NOT NULL DEFAULT '',
      import_source_size INTEGER NOT NULL DEFAULT 0 CHECK (import_source_size >= 0),
      import_byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (import_byte_offset >= 0),
      import_parser_version INTEGER NOT NULL DEFAULT 0 CHECK (import_parser_version >= 0),
      import_checkpoint_json TEXT NOT NULL DEFAULT '{}',
      verified_source_fingerprint TEXT NOT NULL DEFAULT '',
      verified_source_size INTEGER NOT NULL DEFAULT 0 CHECK (verified_source_size >= 0),
      verified_parser_version INTEGER NOT NULL DEFAULT 0 CHECK (verified_parser_version >= 0),
      verified_visible_count INTEGER NOT NULL DEFAULT 0 CHECK (verified_visible_count >= 0),
      verified_visible_digest TEXT NOT NULL DEFAULT '',
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at_ms >= 0),
      last_error_code TEXT NOT NULL DEFAULT '',
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (lease_expires_at_ms >= 0),
      activated_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0), source_path TEXT NOT NULL DEFAULT ''
    ) WITHOUT ROWID, STRICT;

    CREATE INDEX IF NOT EXISTS idx_conversation_cutover_v2_work
      ON conversation_session_cutover_v2(state,next_retry_at_ms,updated_at_ms,session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_cutover_v2_lease
      ON conversation_session_cutover_v2(lease_expires_at_ms,session_id);

    CREATE TABLE IF NOT EXISTS conversation_import_stage_v2 (
      session_id TEXT NOT NULL,
      import_generation INTEGER NOT NULL CHECK (import_generation > 0),
      stable_key TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      -- Conversation-view: the staging table is the durable store's
      -- antechamber -- what it accepts must be exactly what activation can
      -- commit, so it carries the same nine kinds, the same empty-text rule
      -- for reasoning_hidden, and the same provenance domain.
      kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt','context_note','assistant_final','assistant_progress',
        'assistant_reasoning','reasoning_hidden','activity_summary', -- activity_summary RETIRED (v27)
        'assistant_progress_summary','assistant_context_summary'
      )),
      text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden'),
      content_hash BLOB NOT NULL,
      provenance TEXT NOT NULL DEFAULT '' CHECK (provenance IN (
        '', 'human', 'peer', 'task_notification', 'local_command', 'skill_load',
        'compaction', 'interrupted', 'harness_context', 'subagent'
      )),
      provider TEXT NOT NULL,
      model TEXT,
      source_event_digest TEXT NOT NULL DEFAULT '',
      provider_message_digest TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      position_key TEXT NOT NULL,
      PRIMARY KEY (session_id,import_generation,stable_key),
      UNIQUE (session_id,import_generation,position_key),
      FOREIGN KEY (session_id) REFERENCES conversation_session_cutover_v2(session_id)
        ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;

    CREATE INDEX IF NOT EXISTS idx_conversation_import_stage_v2_order
      ON conversation_import_stage_v2(session_id,import_generation,position_key,stable_key);
  `);
  const stageColumns = new Set(db.prepare('PRAGMA table_info(conversation_import_stage_v2)').all().map((row) => row.name));
  if (!stageColumns.has('source_event_digest')) {
    db.exec("ALTER TABLE conversation_import_stage_v2 ADD COLUMN source_event_digest TEXT NOT NULL DEFAULT ''");
  }
  if (!stageColumns.has('provider_message_digest')) {
    db.exec("ALTER TABLE conversation_import_stage_v2 ADD COLUMN provider_message_digest TEXT NOT NULL DEFAULT ''");
  }
  // Additive tail-window bookkeeping, same
  // idiom as conversation_source_debt columns. tail_start_byte is the absolute byte
  // offset (after discarding the first partial JSONL line) where the tail-first import window
  // begins; 0 means no tail window is open. tail_committed_at_ms is when that window was last
  // (re)committed. The head lane clears both once import_byte_offset/byte_cursor reaches
  // tail_start_byte (see commitMemdaHistoryActiveAppend) — the gap disappears when the two
  // cursors meet, with no separate cleanup pass required.
  const cutoverColumns = new Set(db.prepare('PRAGMA table_info(conversation_session_cutover_v2)').all().map((row) => row.name));
  if (!cutoverColumns.has('tail_start_byte')) {
    db.exec('ALTER TABLE conversation_session_cutover_v2 ADD COLUMN tail_start_byte INTEGER NOT NULL DEFAULT 0');
  }
  if (!cutoverColumns.has('tail_committed_at_ms')) {
    db.exec('ALTER TABLE conversation_session_cutover_v2 ADD COLUMN tail_committed_at_ms INTEGER NOT NULL DEFAULT 0');
  }
}

function _ensureRow(db, { sessionId, sourceId, nowMs }) {
  db.prepare(`
    INSERT INTO conversation_session_cutover_v2(session_id,source_id,state,updated_at_ms)
    VALUES (?,?, 'legacy', ?)
    ON CONFLICT(session_id) DO UPDATE SET
      source_id=excluded.source_id,
      updated_at_ms=MAX(updated_at_ms,excluded.updated_at_ms)
    WHERE source_id=excluded.source_id
  `).run(sessionId, sourceId, nowMs);
  const row = db.prepare('SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?').get(sessionId);
  if (!row || row.source_id !== sourceId) {
    throw new MemdaHistoryCutoverError('source_conflict', 'session is owned by another history source');
  }
  return row;
}
function getMemdaHistoryCutoverV2(db, sessionId) {
  ensureMemdaHistoryCutoverV2(db);
  return _cutoverRow(db.prepare(
    'SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?',
  ).get(_required(sessionId, 'sessionId')));
}

function listMemdaHistoryCutoverV2(db, { states = CUTOVER_STATES, limit = 100, nowMs = Date.now() } = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const cleanStates = [...new Set(states.map(String))].filter((state) => CUTOVER_STATES.includes(state));
  if (!cleanStates.length) return [];
  const lim = Math.max(1, Math.min(10_000, Number(limit) || 100));
  const placeholders = cleanStates.map(() => '?').join(',');
  return db.prepare(`
    SELECT * FROM conversation_session_cutover_v2
     WHERE state IN (${placeholders}) AND next_retry_at_ms <= ?
     ORDER BY CASE state WHEN 'migrating' THEN 0 WHEN 'verifying' THEN 1
                         WHEN 'legacy' THEN 2 ELSE 3 END,
              updated_at_ms,session_id
     LIMIT ?
  `).all(...cleanStates, _nonNegative(nowMs, 'nowMs'), lim).map(_cutoverRow);
}

function acquireMemdaHistoryMigrationLease(db, {
  sessionId: rawSessionId,
  sourceId: rawSourceId,
  owner: rawOwner,
  nowMs: rawNowMs = Date.now(),
  ttlMs: rawTtlMs = DEFAULT_LEASE_TTL_MS,
} = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(rawSessionId, 'sessionId');
  const sourceId = _required(rawSourceId, 'sourceId');
  const owner = _required(rawOwner, 'owner');
  const nowMs = _nonNegative(rawNowMs, 'nowMs');
  const ttlMs = _positive(rawTtlMs, 'ttlMs');
  return db.transaction(() => {
    _ensureRow(db, { sessionId, sourceId, nowMs });
    const info = db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET lease_owner=?,lease_expires_at_ms=?,updated_at_ms=?
       WHERE session_id=?
         AND (lease_owner='' OR lease_owner=? OR lease_expires_at_ms <= ?)
    `).run(owner, nowMs + ttlMs, nowMs, sessionId, owner, nowMs);
    if (info.changes !== 1) {
      throw new MemdaHistoryCutoverError('migration_lease_conflict', 'migration lease is held by another worker');
    }
    return getMemdaHistoryCutoverV2(db, sessionId);
  })();
}

function _ownedRow(db, sessionId, owner, nowMs, allowedStates) {
  const row = db.prepare('SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?').get(sessionId);
  if (!row) throw new MemdaHistoryCutoverError('cutover_missing', 'cutover state does not exist');
  if (row.lease_owner !== owner || Number(row.lease_expires_at_ms) <= nowMs) {
    throw new MemdaHistoryCutoverError('migration_lease_conflict', 'caller does not own a live migration lease');
  }
  if (allowedStates && !allowedStates.includes(row.state)) {
    throw new MemdaHistoryCutoverError('cutover_state_conflict', `cutover state ${row.state} is not mutable here`);
  }
  return row;
}
const { sourceSwitchAllowed } = require('./memda-history-source-switch'); // Split out -- no line-count headroom here
function beginMemdaHistoryImportGeneration(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId, 'sourceId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  const checkpointJson = _checkpointJson(options.checkpoint);
  const sourcePath = String(options.sourcePath || '').trim(); const candidateInfo = sourcePath ? (options.sourceUserRows !== undefined ? { userRows: Number(options.sourceUserRows || 0), truncatedCount: false } : require('./memda-transcript').inspectMemdaTranscriptFile(sourcePath)) : null; // '' leaves path alone; scan BEFORE the transaction opens (was inside it, holding the write lock over a sync file read) -- no caller passes sourceUserRows, so inspect the candidate (migrator/worker context; full scan acceptable, only runs on an actual path switch)
  return db.transaction(() => { const prior = _ownedRow(db, sessionId, owner, nowMs, CUTOVER_STATES);
    if (prior.source_id !== sourceId) throw new MemdaHistoryCutoverError('source_conflict', 'source changed'); if (sourcePath && prior.source_path && sourcePath !== prior.source_path) { const switchCheck = sourceSwitchAllowed(prior, { path: sourcePath, userRows: candidateInfo?.userRows ?? 0, truncatedCount: candidateInfo?.truncatedCount === true, bytes: sourceSize }); if (!switchCheck.ok) return { ...getMemdaHistoryCutoverV2(db, sessionId), sourceSwitchRefused: switchCheck }; } // candidateInfo is computed above, before the transaction opens
    if (options.forceNewGeneration !== true
        && (prior.state === 'migrating' || prior.state === 'verifying' || prior.state === 'failed')
        && prior.import_source_fingerprint === sourceFingerprint
        && Number(prior.import_source_size) <= sourceSize
        && Number(prior.import_byte_offset) <= sourceSize
        && Number(prior.import_parser_version) === parserVersion) {
      db.prepare(`UPDATE conversation_session_cutover_v2
        SET state='migrating',import_source_size=?,last_error_code='',next_retry_at_ms=0,
            attempt_count=CASE WHEN ? THEN 0 ELSE attempt_count END,
            source_path=CASE WHEN source_path='' THEN ? ELSE source_path END,updated_at_ms=? WHERE session_id=?`
      ).run(sourceSize, options.resetAttemptCount === true ? 1 : 0, sourcePath, nowMs, sessionId);
      return getMemdaHistoryCutoverV2(db, sessionId);
    }
    const generation = Number(prior.import_generation) + 1;
    db.prepare('DELETE FROM conversation_import_stage_v2 WHERE session_id=?').run(sessionId);
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET state='migrating',import_generation=?,import_source_fingerprint=?,
             import_source_size=?,import_byte_offset=0,import_parser_version=?,import_checkpoint_json=?,
             attempt_count=CASE WHEN ? THEN 0 ELSE attempt_count+1 END,
             source_path=CASE WHEN ?='' THEN source_path ELSE ? END,next_retry_at_ms=0,last_error_code='',updated_at_ms=?
       WHERE session_id=?
    `).run(
      generation, sourceFingerprint, sourceSize, parserVersion, checkpointJson,
      options.resetAttemptCount === true ? 1 : 0, sourcePath, sourcePath, nowMs, sessionId,
    );
    return getMemdaHistoryCutoverV2(db, sessionId);
  })();
}

function _admitted(item, sessionId) {
  const sourceEventKey = String(item?.sourceEventKey || '');
  const providerMessageId = String(item?.providerMessageId || '');
  const admissionCandidate = { ...item };
  delete admissionCandidate.sourceEventKey;
  delete admissionCandidate.providerMessageId;
  const admitted = admitDurableText(admissionCandidate);
  if (admitted.action !== 'persist_text') {
    throw new TypeError(`conversation item is not admissible: ${admitted.reason}`);
  }
  if (admitted.item.sessionId !== sessionId) throw new TypeError('staged item belongs to another session');
  return {
    ...admitted.item,
    sourceEventDigest: sourceEventKey
      ? crypto.createHash('sha256').update(sourceEventKey).digest('hex') : '',
    providerMessageDigest: providerMessageDigestFor(providerMessageId),
  };
}

function stageMemdaHistoryImportBatch(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const generation = _positive(options.importGeneration, 'importGeneration');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const byteOffset = _nonNegative(options.byteOffset, 'byteOffset');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  if (byteOffset > sourceSize) throw new TypeError('byteOffset cannot exceed sourceSize');
  if (!Array.isArray(options.items)) throw new TypeError('items must be an array');
  const items = options.items.map((item) => _admitted(item, sessionId));
  const admittedIdentities = new Set(items.map((item) => `${sessionId}\0${item.stableKey}`));
  const partition = partitionReplacedRemovals(
    _removalsForSession(options.removals, sessionId), admittedIdentities);
  const removals = partition.removals;
  const checkpointJson = _checkpointJson(options.checkpoint);
  const sourcePath = String(options.sourcePath || '').trim(); // backfill-on-stage
  const commitCompanion = typeof options.commitCompanion === 'function' ? options.commitCompanion : null;
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['migrating']);
    if (Number(row.import_generation) !== generation
        || row.import_source_fingerprint !== sourceFingerprint
        || Number(row.import_source_size) > sourceSize
        || Number(row.import_parser_version) !== parserVersion) {
      throw new MemdaHistoryCutoverError('import_generation_conflict', 'import generation facts changed');
    }
    if (byteOffset < Number(row.import_byte_offset)) {
      throw new MemdaHistoryCutoverError('import_cursor_regression', 'import byte offset cannot move backwards');
    }
    const companion = commitCompanion ? commitCompanion() : null;
    if (companion && typeof companion.then === 'function') {
      throw new TypeError('commitCompanion must be synchronous inside the cutover transaction');
    }
    const upsert = db.prepare(`
      INSERT INTO conversation_import_stage_v2
        (session_id,import_generation,stable_key,turn_id,kind,text,content_hash,provenance,
         provider,model,created_at_ms,position_key,source_event_digest,provider_message_digest)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id,import_generation,stable_key) DO UPDATE SET
        turn_id=excluded.turn_id,kind=excluded.kind,text=excluded.text,
        content_hash=excluded.content_hash,provenance=excluded.provenance,
        provider=excluded.provider,model=excluded.model,
        created_at_ms=excluded.created_at_ms,position_key=excluded.position_key,
        source_event_digest=excluded.source_event_digest,
        provider_message_digest=excluded.provider_message_digest
      WHERE content_hash IS NOT excluded.content_hash
         OR position_key IS NOT excluded.position_key
         OR kind IS NOT excluded.kind
         OR provenance IS NOT excluded.provenance
    `);
    const remove = db.prepare(`DELETE FROM conversation_import_stage_v2
      WHERE session_id=? AND import_generation=? AND stable_key=?`);
    // Conversation-view: a row's stable key carries its KIND, and a
    // streaming assistant row is re-identified when the turn closes
    // (assistant_progress -> assistant_final). The re-identified row arrives at
    // the SAME position as the incumbent it replaces, so the position's unique
    // index would reject it. The durable store already resolves this by letting
    // the newcomer supersede the incumbent at that position
    // (conversation-store-v2's superseded identity); the staging table, which
    // must accept exactly what the store accepts, does the same.
    const supersedeAtPosition = db.prepare(`DELETE FROM conversation_import_stage_v2
      WHERE session_id=? AND import_generation=? AND position_key=? AND stable_key<>?`);
    for (const removal of removals) {
      remove.run(sessionId, generation, removal.stableKey);
    }
    for (const item of items) {
      supersedeAtPosition.run(sessionId, generation, item.positionKey, item.stableKey);
      upsert.run(
        sessionId, generation, item.stableKey, item.turnId, item.kind, item.text,
        Buffer.from(contentHash(item.kind, item.text), 'hex'),
        String(item.provenance || ''), item.provider, item.model,
        item.createdAtMs, item.positionKey, item.sourceEventDigest, item.providerMessageDigest,
      );
    }
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET import_source_size=?,import_byte_offset=?,import_checkpoint_json=?,
             source_path=CASE WHEN source_path='' THEN ? ELSE source_path END,updated_at_ms=?
       WHERE session_id=?
    `).run(sourceSize, byteOffset, checkpointJson, sourcePath, nowMs, sessionId);
    return { ...getMemdaHistoryCutoverV2(db, sessionId), replacedRemovals: partition.replaced.length };
  })();
}

function _proofRows(db, sessionId, generation) {
  return db.prepare(`
    SELECT stable_key,content_hash,position_key
      FROM conversation_import_stage_v2
     WHERE session_id=? AND import_generation=?
     ORDER BY position_key,stable_key
  `).all(sessionId, generation);
}

function _visibleDigest(rows) {
  const hash = crypto.createHash('sha256').update('memda-history-cutover-v2\0');
  for (const row of rows) {
    const stable = Buffer.from(String(row.stable_key), 'utf8');
    const position = Buffer.from(String(row.position_key), 'utf8');
    const content = Buffer.from(row.content_hash);
    for (const value of [position, stable, content]) {
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(value.length);
      hash.update(length).update(value);
    }
  }
  return hash.digest('hex');
}

function verifyMemdaHistoryImportGeneration(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const generation = _positive(options.importGeneration, 'importGeneration');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['migrating', 'verifying']);
    if (Number(row.import_generation) !== generation
        || row.import_source_fingerprint !== sourceFingerprint
        || Number(row.import_source_size) !== sourceSize
        || Number(row.import_byte_offset) !== sourceSize
        || Number(row.import_parser_version) !== parserVersion) {
      throw new MemdaHistoryCutoverError('verification_source_changed', 'import is not at the verified source EOF');
    }
    const rows = _proofRows(db, sessionId, generation);
    const digest = _visibleDigest(rows);
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET state='verifying',verified_source_fingerprint=?,verified_source_size=?,
             verified_parser_version=?,verified_visible_count=?,verified_visible_digest=?,
             updated_at_ms=?
       WHERE session_id=?
    `).run(sourceFingerprint, sourceSize, parserVersion, rows.length, digest, nowMs, sessionId);
    return { visibleCount: rows.length, visibleDigest: digest };
  })();
}

function _stagedItems(db, sessionId, generation) {
  return db.prepare(`
    SELECT stable_key,turn_id,kind,text,provenance,provider,model,created_at_ms,position_key,
           source_event_digest,provider_message_digest
      FROM conversation_import_stage_v2
     WHERE session_id=? AND import_generation=?
     ORDER BY position_key,stable_key
  `).all(sessionId, generation).map((row) => ({
    stableKey: row.stable_key,
    sessionId,
    turnId: row.turn_id,
    kind: row.kind,
    text: row.text,
    provenance: String(row.provenance || ''),
    provider: row.provider,
    model: row.model,
    createdAtMs: Number(row.created_at_ms),
    positionKey: row.position_key,
    sourceEventDigest: row.source_event_digest,
    providerMessageDigest: row.provider_message_digest,
  }));
}

function activateMemdaHistoryImportGeneration(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const generation = _positive(options.importGeneration, 'importGeneration');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  const maxActivationItems = options.maxActivationItems == null
    ? MAX_ACTIVATION_ITEMS
    : Math.min(MAX_ACTIVATION_ITEMS, _positive(options.maxActivationItems, 'maxActivationItems'));
  const crash = typeof options.crashCheckpoint === 'function' ? options.crashCheckpoint : () => {};
  const commitCompanion = typeof options.commitCompanion === 'function'
    ? options.commitCompanion : null;
  crash('preflight');
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['verifying']);
    if (Number(row.import_generation) !== generation
        || row.verified_source_fingerprint !== sourceFingerprint
        || Number(row.verified_source_size) !== sourceSize
        || Number(row.verified_parser_version) !== parserVersion) {
      throw new MemdaHistoryCutoverError('activation_proof_conflict', 'verified source facts changed');
    }
    const items = _stagedItems(db, sessionId, generation);
    if (items.length > maxActivationItems) {
      throw new MemdaHistoryCutoverError('activation_set_too_large', 'admitted activation set exceeds the safe limit');
    }
    const proofRows = _proofRows(db, sessionId, generation);
    const digest = _visibleDigest(proofRows);
    if (proofRows.length !== Number(row.verified_visible_count)
        || digest !== row.verified_visible_digest) {
      throw new MemdaHistoryCutoverError('activation_proof_conflict', 'staged history no longer matches its proof');
    }
    const companion = commitCompanion ? commitCompanion() : null;
    if (companion && typeof companion.then === 'function') {
      throw new TypeError('commitCompanion must be synchronous inside the cutover transaction');
    }
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: row.source_id,
        provider: 'memda',
        sourceFingerprint,
        byteOffset: sourceSize,
        sourceSize,
        parserVersion,
      },
      nowMs,
      snapshotComplete: true,
      snapshotSessionId: sessionId,
    });
    crash('canonical_reconcile');
    crash('cursor_write');
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET state='active',import_source_fingerprint='',import_source_size=0,
             import_byte_offset=0,import_parser_version=0,
             lease_owner='',lease_expires_at_ms=0,last_error_code='',next_retry_at_ms=0,
             activated_at_ms=?,updated_at_ms=?
       WHERE session_id=?
    `).run(nowMs, nowMs, sessionId);
    crash('cutover_write');
    db.prepare(`
      DELETE FROM conversation_import_stage_v2
       WHERE session_id=? AND import_generation=?
    `).run(sessionId, generation);
    crash('stage_cleanup');
    return getMemdaHistoryCutoverV2(db, sessionId);
  })();
}

function _canonicalProofRows(db, sessionId) {
  return db.prepare(`
    SELECT i.stable_key,i.content_hash,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key,i.stable_key
  `).all(sessionId);
}

// Active appends update canonical rows, the exact source cursor, parser continuation, and the
// active proof in one transaction. Legacy source state is neither read nor written here.
function commitMemdaHistoryActiveAppend(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId, 'sourceId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const byteOffset = _nonNegative(options.byteOffset, 'byteOffset');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  if (byteOffset > sourceSize) throw new TypeError('byteOffset cannot exceed sourceSize');
  if (!Array.isArray(options.items)) throw new TypeError('items must be an array');
  const removals = _removalsForSession(options.removals, sessionId);
  const checkpointJson = _checkpointJson(options.checkpoint);
  const commitCompanion = typeof options.commitCompanion === 'function'
    ? options.commitCompanion : null;
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['active']);
    if (row.source_id !== sourceId
        || row.verified_source_fingerprint !== sourceFingerprint
        || Number(row.verified_parser_version) !== parserVersion) {
      throw new MemdaHistoryCutoverError('active_source_conflict', 'active source lineage changed');
    }
    const priorCursor = db.prepare(`SELECT byte_offset,source_size,source_fingerprint,parser_version
      FROM conversation_ingest_cursor_v2 WHERE source_id=? AND provider='memda'`).get(sourceId);
    if (!priorCursor
        || priorCursor.source_fingerprint !== sourceFingerprint
        || Number(priorCursor.parser_version) !== parserVersion
        || byteOffset < Number(priorCursor.byte_offset)
        || sourceSize < Number(priorCursor.source_size)) {
      throw new MemdaHistoryCutoverError('active_cursor_conflict', 'active cursor cannot append this source');
    }
    const companion = commitCompanion ? commitCompanion() : null;
    if (companion && typeof companion.then === 'function') {
      throw new TypeError('commitCompanion must be synchronous inside the cutover transaction');
    }
    const result = commitConversationBatchV2(db, {
      items: options.items,
      removals,
      cursor: {
        sourceId,
        provider: 'memda',
        sourceFingerprint,
        byteOffset,
        sourceSize,
        parserVersion,
      },
      nowMs,
      snapshotComplete: false,
    });
    const proofRows = _canonicalProofRows(db, sessionId);
    const digest = _visibleDigest(proofRows);
    // The head lane owns byte_cursor advancement — this is the one place it
    // moves for an active source — so this is also the one place a still-open tail-window gap
    // ([byteOffset, tail_start_byte)) can legitimately close. Once byteOffset reaches or passes
    // tail_start_byte the two cursors have met: the gap marker disappears, and clearing
    // tail_start_byte back to 0 also re-arms admission for a future tail window if the source
    // grows again later.
    const closesGap = byteOffset >= Number(row.tail_start_byte || 0) && Number(row.tail_start_byte || 0) > 0;
    db.prepare(`UPDATE conversation_session_cutover_v2
      SET import_checkpoint_json=?,verified_source_size=?,verified_visible_count=?,
          verified_visible_digest=?,updated_at_ms=?,
          tail_start_byte=CASE WHEN ? THEN 0 ELSE tail_start_byte END,
          tail_committed_at_ms=CASE WHEN ? THEN 0 ELSE tail_committed_at_ms END
      WHERE session_id=?`
    ).run(
      checkpointJson, sourceSize, proofRows.length, digest, nowMs,
      closesGap ? 1 : 0, closesGap ? 1 : 0, sessionId,
    );
    return { ...result, cutover: getMemdaHistoryCutoverV2(db, sessionId) };
  })();
}

// Commit a tail-first admission window — the newest `tailStartByte..sourceSize`
// slice of an active, over-ceiling source — WITHOUT moving the head lane's byte cursor. The
// head lane (commitMemdaHistoryActiveAppend above) is the only writer of import_byte_offset /
// conversation_ingest_cursor_v2.byte_offset; this function intentionally re-commits the cursor
// row with byteOffset/sourceSize UNCHANGED from what the head lane last wrote; only the items
// (durable text keyed by the same content-derived stableKey the head lane uses) and
// the tail_start_byte marker change. When the head lane later walks forward into
// [tailStartByte, sourceSize), its commits reuse the identical stableKey for the same raw JSONL
// record, so conversation_text_items_v2's PRIMARY KEY collapses the two lanes' writes into one
// row — no duplicate content, only a (harmless) placement/no-op update.
function commitMemdaHistoryTailWindowV2(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId, 'sourceId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const tailStartByte = _nonNegative(options.tailStartByte, 'tailStartByte');
  if (!Array.isArray(options.items)) throw new TypeError('items must be an array');
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['active']);
    if (row.source_id !== sourceId) {
      throw new MemdaHistoryCutoverError('active_source_conflict', 'active source lineage changed');
    }
    const priorCursor = db.prepare(`SELECT byte_offset,source_size,source_fingerprint,parser_version
      FROM conversation_ingest_cursor_v2 WHERE source_id=? AND provider='memda'`).get(sourceId);
    if (!priorCursor) {
      throw new MemdaHistoryCutoverError('active_cursor_conflict', 'no active cursor for tail window');
    }
    // Idempotent admission: a second session-open while a tail window is
    // already open (tail_start_byte set, and the head cursor has not yet reached it) for a tail
    // that starts at or after this one is a pure re-observation — never re-import.
    const existingTailStart = Number(row.tail_start_byte || 0);
    if (existingTailStart > 0
        && Number(priorCursor.byte_offset) < existingTailStart
        && existingTailStart <= tailStartByte) {
      return { admitted: false, reason: 'tail_window_already_open', cutover: _cutoverRow(row) };
    }
    if (tailStartByte <= Number(priorCursor.byte_offset)) {
      // The head lane has already reached (or passed) this window on its own — nothing to admit.
      return { admitted: false, reason: 'no_gap', cutover: _cutoverRow(row) };
    }
    const result = commitConversationBatchV2(db, {
      items: options.items,
      removals: [],
      cursor: {
        sourceId,
        provider: 'memda',
        sourceFingerprint: priorCursor.source_fingerprint,
        byteOffset: priorCursor.byte_offset,
        sourceSize: priorCursor.source_size,
        parserVersion: priorCursor.parser_version,
      },
      nowMs,
      snapshotComplete: false,
    });
    db.prepare(`UPDATE conversation_session_cutover_v2
       SET tail_start_byte=?,tail_committed_at_ms=?,updated_at_ms=?
     WHERE session_id=?`).run(tailStartByte, nowMs, nowMs, sessionId);
    return { admitted: true, ...result, cutover: getMemdaHistoryCutoverV2(db, sessionId) };
  })();
}

// Read-only audit used by the offline CLI. It deliberately does not call schema bootstrap:
// --verify must be safe against a live database and must never create tables or indexes.
function verifyActiveMemdaHistoryV2(db, options = {}) {
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceFingerprint = _required(options.sourceFingerprint, 'sourceFingerprint');
  const sourceSize = _nonNegative(options.sourceSize, 'sourceSize');
  const parserVersion = _nonNegative(options.parserVersion, 'parserVersion');
  const row = db.prepare('SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?').get(sessionId);
  if (!row || row.state !== 'active') {
    return { verified: false, errorCode: 'cutover_not_active' };
  }
  const cursor = db.prepare(`SELECT source_fingerprint,byte_offset,source_size,parser_version
    FROM conversation_ingest_cursor_v2 WHERE source_id=? AND provider='memda'`).get(row.source_id);
  if (!cursor
      || row.verified_source_fingerprint !== sourceFingerprint
      || Number(row.verified_source_size) !== sourceSize
      || Number(row.verified_parser_version) !== parserVersion
      || cursor.source_fingerprint !== sourceFingerprint
      || Number(cursor.byte_offset) !== sourceSize
      || Number(cursor.source_size) !== sourceSize
      || Number(cursor.parser_version) !== parserVersion) {
    return { verified: false, errorCode: 'source_not_current' };
  }
  const proofRows = _canonicalProofRows(db, sessionId);
  const digest = _visibleDigest(proofRows);
  if (proofRows.length !== Number(row.verified_visible_count)
      || digest !== row.verified_visible_digest) {
    return { verified: false, errorCode: 'active_proof_mismatch' };
  }
  return { verified: true, errorCode: '', visibleCount: proofRows.length };
}

function refreshActiveMemdaHistoryProofAfterDeletion(db, options = {}) {
  const sessionId = _required(options.sessionId, 'sessionId');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const row = db.prepare(`SELECT state FROM conversation_session_cutover_v2
    WHERE session_id=?`).get(sessionId);
  if (!row || row.state !== 'active') return null;
  const proofRows = _canonicalProofRows(db, sessionId);
  const digest = _visibleDigest(proofRows);
  db.prepare(`UPDATE conversation_session_cutover_v2
    SET verified_visible_count=?,verified_visible_digest=?,updated_at_ms=?
    WHERE session_id=? AND state='active'`).run(proofRows.length, digest, nowMs, sessionId);
  return { visibleCount: proofRows.length, visibleDigest: digest };
}

function failMemdaHistoryImportGeneration(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const owner = _required(options.owner, 'owner');
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  const generation = _positive(options.importGeneration, 'importGeneration');
  const errorCode = _required(options.errorCode, 'errorCode').slice(0, 128);
  const retryAtMs = _nonNegative(options.retryAtMs ?? 0, 'retryAtMs');
  return db.transaction(() => {
    const row = _ownedRow(db, sessionId, owner, nowMs, ['migrating', 'verifying']);
    if (Number(row.import_generation) !== generation) {
      throw new MemdaHistoryCutoverError('import_generation_conflict', 'import generation changed');
    }
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET state='failed',last_error_code=?,next_retry_at_ms=?,
             attempt_count=attempt_count+1,
             lease_owner='',lease_expires_at_ms=0,updated_at_ms=?
       WHERE session_id=?
    `).run(errorCode, retryAtMs, nowMs, sessionId);
    return getMemdaHistoryCutoverV2(db, sessionId);
  })();
}

function inventoryMemdaHistoryCutoverV2(db, { sessions = [], nowMs = Date.now() } = {}) {
  ensureMemdaHistoryCutoverV2(db);
  if (!Array.isArray(sessions)) throw new TypeError('sessions must be an array');
  const at = _nonNegative(nowMs, 'nowMs');
  return db.transaction(() => sessions.map((session) => {
    const sessionId = _required(session.sessionId, 'sessionId');
    const sourceId = _required(session.sourceId || `memda:${sessionId}`, 'sourceId');
    _ensureRow(db, { sessionId, sourceId, nowMs: at });
    return getMemdaHistoryCutoverV2(db, sessionId);
  }))();
}

function summarizeMemdaHistoryCutoverV2(db) {
  const states = Object.fromEntries(CUTOVER_STATES.map((state) => [state, 0]));
  const empty = {
    totalSessions: 0,
    states,
    sourceBytes: 0,
    importedBytes: 0,
    verifiedVisibleItems: 0,
    attempts: 0,
    retryableSessions: 0,
    errorCodes: {},
  };
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_session_cutover_v2'",
  ).get();
  if (!exists) return empty;
  let totalSessions = 0;
  let sourceBytes = 0;
  let importedBytes = 0;
  let verifiedVisibleItems = 0;
  let attempts = 0;
  let retryableSessions = 0;
  for (const row of db.prepare(`
    SELECT state,COUNT(*) AS count,
           SUM(import_source_size) AS source_bytes,
           SUM(import_byte_offset) AS imported_bytes,
           SUM(verified_visible_count) AS verified_visible_items,
           SUM(attempt_count) AS attempts,
           SUM(CASE WHEN next_retry_at_ms > 0 THEN 1 ELSE 0 END) AS retryable_sessions
      FROM conversation_session_cutover_v2
     GROUP BY state
  `).all()) {
    const count = Number(row.count || 0);
    states[row.state] = count;
    totalSessions += count;
    sourceBytes += Number(row.source_bytes || 0);
    importedBytes += Number(row.imported_bytes || 0);
    verifiedVisibleItems += Number(row.verified_visible_items || 0);
    attempts += Number(row.attempts || 0);
    retryableSessions += Number(row.retryable_sessions || 0);
  }
  const errorCodes = {};
  const rows = db.prepare(`
    SELECT last_error_code AS code,COUNT(*) AS count
      FROM conversation_session_cutover_v2
     WHERE last_error_code != ''
     GROUP BY last_error_code
     ORDER BY count DESC,last_error_code
     LIMIT 20
  `).all();
  for (const row of rows) {
    const raw = String(row.code || '');
    const code = /^[a-zA-Z0-9_.-]{1,64}$/.test(raw) ? raw : 'unknown';
    errorCodes[code] = (errorCodes[code] || 0) + Number(row.count || 0);
  }
  return {
    totalSessions,
    states,
    sourceBytes,
    importedBytes,
    verifiedVisibleItems,
    attempts,
    retryableSessions,
    errorCodes,
  };
}

module.exports = {
  CUTOVER_STATES,
  MAX_ACTIVATION_ITEMS,
  MemdaHistoryCutoverError,
  acquireMemdaHistoryMigrationLease,
  activateMemdaHistoryImportGeneration,
  beginMemdaHistoryImportGeneration,
  commitMemdaHistoryActiveAppend,
  commitMemdaHistoryTailWindowV2,
  ensureMemdaHistoryCutoverV2,
  failMemdaHistoryImportGeneration,
  getMemdaHistoryCutoverV2,
  inventoryMemdaHistoryCutoverV2,
  listMemdaHistoryCutoverV2,
  summarizeMemdaHistoryCutoverV2,
  stageMemdaHistoryImportBatch,
  verifyActiveMemdaHistoryV2,
  refreshActiveMemdaHistoryProofAfterDeletion,
  verifyMemdaHistoryImportGeneration,
  sourceSwitchAllowed,
};
