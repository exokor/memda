// @a4-section conversation-storage-v2-migration/part-01 -- moved verbatim from ../conversation-storage-v2-migration.js (V lines 131-1132) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let CTM_LEGACY_CONVERSATION_TABLES, CTM_RETAINED_HISTORY_GUARD, CTM_RETAINED_HISTORY_TABLES,
  CTM_RETIRED_HISTORY_FTS_TABLE, CTM_RETIRED_HISTORY_TABLES, DEFAULT_MIGRATION_BATCH_BYTES, FORBIDDEN_KIND,
  MAX_DURABLE_TEXT_BYTES, MAX_LEGACY_META_BYTES, MAX_MIGRATION_BATCH_BYTES, MEMDA_PROJECTABLE_KINDS,
  PURGE_ROW_TABLES, TOOL_CHROME, _retainedHistoryRowPredicate, _sanitizeMemdaBaselineEmptyColumns,
  admitDurableText, classifyRetainedConversationRow, classifyUserProvenance, crypto, ctmStore, fs,
  memdaProjection, messagesToDurableItems, normalizeProvider, prepareHistoryLifetimeForOfflineWrite,
  stableKeyFor;
srv.$mirrors({
  CTM_LEGACY_CONVERSATION_TABLES: (v) => { CTM_LEGACY_CONVERSATION_TABLES = v; },
  CTM_RETAINED_HISTORY_GUARD: (v) => { CTM_RETAINED_HISTORY_GUARD = v; },
  CTM_RETAINED_HISTORY_TABLES: (v) => { CTM_RETAINED_HISTORY_TABLES = v; },
  CTM_RETIRED_HISTORY_FTS_TABLE: (v) => { CTM_RETIRED_HISTORY_FTS_TABLE = v; },
  CTM_RETIRED_HISTORY_TABLES: (v) => { CTM_RETIRED_HISTORY_TABLES = v; },
  DEFAULT_MIGRATION_BATCH_BYTES: (v) => { DEFAULT_MIGRATION_BATCH_BYTES = v; },
  FORBIDDEN_KIND: (v) => { FORBIDDEN_KIND = v; },
  MAX_DURABLE_TEXT_BYTES: (v) => { MAX_DURABLE_TEXT_BYTES = v; },
  MAX_LEGACY_META_BYTES: (v) => { MAX_LEGACY_META_BYTES = v; },
  MAX_MIGRATION_BATCH_BYTES: (v) => { MAX_MIGRATION_BATCH_BYTES = v; },
  MEMDA_PROJECTABLE_KINDS: (v) => { MEMDA_PROJECTABLE_KINDS = v; },
  PURGE_ROW_TABLES: (v) => { PURGE_ROW_TABLES = v; }, TOOL_CHROME: (v) => { TOOL_CHROME = v; },
  _retainedHistoryRowPredicate: (v) => { _retainedHistoryRowPredicate = v; },
  _sanitizeMemdaBaselineEmptyColumns: (v) => { _sanitizeMemdaBaselineEmptyColumns = v; },
  admitDurableText: (v) => { admitDurableText = v; },
  classifyRetainedConversationRow: (v) => { classifyRetainedConversationRow = v; },
  classifyUserProvenance: (v) => { classifyUserProvenance = v; }, crypto: (v) => { crypto = v; },
  ctmStore: (v) => { ctmStore = v; }, fs: (v) => { fs = v; }, memdaProjection: (v) => { memdaProjection = v; },
  messagesToDurableItems: (v) => { messagesToDurableItems = v; },
  normalizeProvider: (v) => { normalizeProvider = v; },
  prepareHistoryLifetimeForOfflineWrite: (v) => { prepareHistoryLifetimeForOfflineWrite = v; },
  stableKeyFor: (v) => { stableKeyFor = v; },
});
// @a4-prelude-end

function _ensurePrivateDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function _quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _columns(db, table) {
  if (!_tableExists(db, table)) return [];
  return db.prepare(`PRAGMA table_info(${_quoteIdentifier(table)})`).all().map((row) => row.name);
}

function _retainedHistoryHasModernShape(db) {
  const columns = new Set(_columns(db, 'session_message_rows'));
  return ['id','ctm_session_id','role','text','meta','message_index','kind','content_overflow']
    .every((name) => columns.has(name));
}

function _retainedHistoryRowsAreStructurallySafe(db) {
  if (!_tableExists(db, 'session_message_rows')) return true;
  if (!_retainedHistoryHasModernShape(db)) return false;
  return !db.prepare(`SELECT 1 FROM session_message_rows
    WHERE NOT (${_retainedHistoryRowPredicate()}) LIMIT 1`).get();
}

function ensureCtmRetainedHistoryGuard(db, { trustExistingRows = false } = {}) {
  if (!_tableExists(db, 'session_message_rows')) return { clean: true, installed: false };
  const columns = new Set(_columns(db, 'session_message_rows'));
  if (!columns.has('kind')) db.exec(
    "ALTER TABLE session_message_rows ADD COLUMN kind TEXT NOT NULL DEFAULT 'conversation'",
  );
  if (!columns.has('content_overflow')) db.exec(
    'ALTER TABLE session_message_rows ADD COLUMN content_overflow INTEGER NOT NULL DEFAULT 0',
  );
  const safe = trustExistingRows === true || _retainedHistoryRowsAreStructurallySafe(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_retained_history_guard_v2 (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      schema_version INTEGER NOT NULL DEFAULT 1 CHECK(schema_version=1),
      state TEXT NOT NULL CHECK(state IN ('clean','dirty')),
      max_row_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO ${CTM_RETAINED_HISTORY_GUARD}
      (singleton,schema_version,state,max_row_id,updated_at)
    VALUES (1,1,'${safe ? 'clean' : 'dirty'}',
      COALESCE((SELECT MAX(id) FROM session_message_rows),0),CURRENT_TIMESTAMP)
    ON CONFLICT(singleton) DO UPDATE SET
      state=CASE WHEN excluded.state='dirty' THEN 'dirty'
                 ELSE ${CTM_RETAINED_HISTORY_GUARD}.state END,
      max_row_id=MAX(${CTM_RETAINED_HISTORY_GUARD}.max_row_id,excluded.max_row_id),
      updated_at=CURRENT_TIMESTAMP;
    CREATE TRIGGER IF NOT EXISTS trg_retained_history_guard_insert_v2
      AFTER INSERT ON session_message_rows BEGIN
        UPDATE ${CTM_RETAINED_HISTORY_GUARD}
           SET state=CASE WHEN (${_retainedHistoryRowPredicate('NEW')}) THEN state ELSE 'dirty' END,
               max_row_id=MAX(max_row_id,NEW.id),updated_at=CURRENT_TIMESTAMP
         WHERE singleton=1;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_retained_history_guard_update_v2
      AFTER UPDATE ON session_message_rows BEGIN
        UPDATE ${CTM_RETAINED_HISTORY_GUARD}
           SET state=CASE WHEN (${_retainedHistoryRowPredicate('NEW')}) THEN state ELSE 'dirty' END,
               max_row_id=MAX(max_row_id,NEW.id),updated_at=CURRENT_TIMESTAMP
         WHERE singleton=1;
      END;
  `);
  return { clean: safe, installed: true };
}

function ctmRetainedHistoryGuardClean(db) {
  if (!_tableExists(db, 'session_message_rows')) return true;
  if (!_tableExists(db, CTM_RETAINED_HISTORY_GUARD)) return false;
  return db.prepare(`SELECT state FROM ${CTM_RETAINED_HISTORY_GUARD} WHERE singleton=1`)
    .get()?.state === 'clean';
}

function _safeJson(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function _providerForLegacy(meta, sourcePath) {
  const explicit = String(meta.provider || meta.adapter || '').toLowerCase();
  const canonical = normalizeProvider(explicit);
  if (canonical) return canonical;
  if (/claude/.test(explicit)) return 'claude';
  if (/codex|openai/.test(explicit)) return 'openai';
  if (/gemini/.test(explicit)) return 'gemini';
  if (/opencode/.test(explicit)) return 'opencode';
  if (/cursor/.test(explicit)) return 'cursor';
  if (/aider/.test(explicit)) return 'aider';
  if (/memda/.test(explicit)) return 'memda';
  const source = String(sourcePath || '').toLowerCase();
  if (source.includes('claude')) return 'claude';
  if (source.includes('codex') || source.includes('openai')) return 'openai';
  if (source.includes('gemini')) return 'gemini';
  if (source.includes('opencode')) return 'opencode';
  if (source.includes('cursor')) return 'cursor';
  if (source.includes('aider')) return 'aider';
  if (source.includes('memda') || source.includes('memda')) return 'memda';
  return '';
}

function _legacyDurableKind(role, metaKind) {
  const normalized = String(metaKind || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (FORBIDDEN_KIND.test(normalized)) return { action: 'reject', reason: 'forbidden_legacy_content' };
  if (role === 'user') {
    if (!normalized || /^(?:user_prompt|input_text|text|message|human)$/.test(normalized)) {
      return { action: 'admit', kind: 'user_prompt' };
    }
    return { action: 'ambiguous', reason: 'ambiguous_user_provenance' };
  }
  if (role === 'assistant') {
    if (/^(?:assistant_final|final|final_response|output_text|text|message|conversation|assistant|model_response)$/.test(normalized)) {
      return { action: 'admit', kind: 'assistant_final' };
    }
    if (normalized === 'assistant_progress_summary') {
      return { action: 'admit', kind: 'assistant_progress_summary' };
    }
    if (normalized === 'assistant_context_summary') {
      return { action: 'admit', kind: 'assistant_context_summary' };
    }
    return { action: 'ambiguous', reason: 'ambiguous_assistant_provenance' };
  }
  return { action: 'reject', reason: 'non_conversation_role' };
}

function _legacyTextItem({ provider, sessionId, sourceEventKey, kind, text, timestamp, positionKey, turnSeed, model }) {
  const turnId = crypto.createHash('sha256')
    .update('conversation-migration-turn-v2\0').update(provider).update('\0')
    .update(sessionId).update('\0').update(String(turnSeed || sourceEventKey)).digest('hex');
  // Conversation view: the durable store decides provenance once,
  // at ingest. A legacy S2 row carries no provenance field, so the only evidence
  // is its text — the same evidence migration v25 uses when it backfills rows
  // already in the store. A user row whose text is a harness envelope is a
  // `context_note`, never a prompt; every non-user kind carries the empty
  // provenance.
  let durableKind = kind;
  let provenance = '';
  if (kind === 'user_prompt') {
    const verdict = classifyUserProvenance({ provider, text: String(text || '') });
    provenance = verdict.provenance;
    if (provenance !== 'human') durableKind = 'context_note';
  }
  const candidate = {
    // Keyed by the ROW's kind, not the reclassified one, so a row keeps the same
    // identity whether it reached the store through this script or through
    // migration v25's in-place backfill (which never rewrites item ids).
    stableKey: stableKeyFor({ provider, sessionId, turnId, sourceEventKey, kind }),
    sessionId,
    turnId,
    kind: durableKind,
    provenance,
    text,
    provider,
    model: model || null,
    createdAtMs: Math.max(0, Date.parse(String(timestamp || '')) || 0),
    positionKey,
  };
  const admitted = admitDurableText(candidate);
  if (admitted.action !== 'persist_text') throw new Error(`legacy text admission failed: ${admitted.reason}`);
  return admitted.item;
}

function _migrationByteLimit(value) {
  return Math.max(64 * 1024, Math.min(MAX_MIGRATION_BATCH_BYTES,
    Number(value) || DEFAULT_MIGRATION_BATCH_BYTES));
}

function _selectCtmLegacyBatch(db, { afterId, limit, byteLimit }) {
  if (!_tableExists(db, 'session_message_rows')) return { rows: [], scannedBytes: 0, done: true };
  const rowColumns = new Set(_columns(db, 'session_message_rows'));
  const optional = (name, fallback = "''") => rowColumns.has(name)
    ? _quoteIdentifier(name) : `${fallback} AS ${_quoteIdentifier(name)}`;
  const sessionShape = _sessionConversationShape(db);
  const fallbackProvider = sessionShape?.providerColumn
    ? `(SELECT CAST(COALESCE(sc.${_quoteIdentifier(sessionShape.providerColumn)},'') AS TEXT)
        FROM session_conversations sc
        WHERE CAST(sc.${_quoteIdentifier(sessionShape.idColumn)} AS TEXT)=CAST(session_message_rows.ctm_session_id AS TEXT)
        LIMIT 1)`
    : "''";
  const fallbackModel = sessionShape?.modelColumn
    ? `(SELECT CAST(COALESCE(sc.${_quoteIdentifier(sessionShape.modelColumn)},'') AS TEXT)
        FROM session_conversations sc
        WHERE CAST(sc.${_quoteIdentifier(sessionShape.idColumn)} AS TEXT)=CAST(session_message_rows.ctm_session_id AS TEXT)
        LIMIT 1)`
    : "''";
  const probes = db.prepare(`
    SELECT id,
      length(CAST(COALESCE(text,'') AS BLOB)) AS text_bytes,
      length(CAST(COALESCE(meta,'') AS BLOB)) AS meta_bytes
      FROM session_message_rows WHERE id>? ORDER BY id LIMIT ?
  `).all(afterId, limit);
  let selectedCount = 0;
  let scannedBytes = 0;
  for (const probe of probes) {
    const rowBytes = Number(probe.text_bytes || 0) + Number(probe.meta_bytes || 0) + 256;
    if (selectedCount > 0 && scannedBytes + rowBytes > byteLimit) break;
    selectedCount += 1;
    scannedBytes += rowBytes;
    if (scannedBytes >= byteLimit) break;
  }
  if (!selectedCount) {
    return { rows: [], scannedBytes: 0, done: probes.length === 0 };
  }
  const rows = db.prepare(`
    SELECT id,ctm_session_id,role,
      CASE WHEN length(CAST(COALESCE(text,'') AS BLOB))<=? THEN text ELSE NULL END AS text,
      ${optional('timestamp')},
      CASE WHEN length(CAST(COALESCE(meta,'') AS BLOB))<=? THEN meta ELSE NULL END AS meta,
      ${optional('source_path')},${optional('source_provider')},${optional('message_index', 'id')},
      ${optional('message_uuid', 'CAST(id AS TEXT)')},${optional('order_key')},
      ${optional('kind')},${optional('content_overflow', '0')},
      ${fallbackProvider} AS fallback_provider,
      ${fallbackModel} AS fallback_model,
      length(CAST(COALESCE(text,'') AS BLOB)) AS text_bytes,
      length(CAST(COALESCE(meta,'') AS BLOB)) AS meta_bytes
      FROM session_message_rows WHERE id>? ORDER BY id LIMIT ?
  `).all(MAX_DURABLE_TEXT_BYTES, MAX_LEGACY_META_BYTES, afterId, selectedCount);
  return {
    rows,
    scannedBytes,
    done: selectedCount === probes.length && probes.length < limit,
  };
}

function _ctmLegacyRowsAtPosition(db, sessionId, messageIndex) {
  if (!_tableExists(db, 'session_message_rows')) return [];
  const rowColumns = new Set(_columns(db, 'session_message_rows'));
  const optional = (name, fallback = "''") => rowColumns.has(name)
    ? _quoteIdentifier(name) : `${fallback} AS ${_quoteIdentifier(name)}`;
  const positionColumn = rowColumns.has('message_index') ? 'message_index' : 'id';
  const sessionShape = _sessionConversationShape(db);
  const fallbackProvider = sessionShape?.providerColumn
    ? `(SELECT CAST(COALESCE(sc.${_quoteIdentifier(sessionShape.providerColumn)},'') AS TEXT)
        FROM session_conversations sc
        WHERE CAST(sc.${_quoteIdentifier(sessionShape.idColumn)} AS TEXT)=CAST(session_message_rows.ctm_session_id AS TEXT)
        LIMIT 1)`
    : "''";
  const fallbackModel = sessionShape?.modelColumn
    ? `(SELECT CAST(COALESCE(sc.${_quoteIdentifier(sessionShape.modelColumn)},'') AS TEXT)
        FROM session_conversations sc
        WHERE CAST(sc.${_quoteIdentifier(sessionShape.idColumn)} AS TEXT)=CAST(session_message_rows.ctm_session_id AS TEXT)
        LIMIT 1)`
    : "''";
  return db.prepare(`
    SELECT id,ctm_session_id,role,text,
      ${optional('timestamp')},${optional('meta', "'{}'")},
      ${optional('source_path')},${optional('source_provider')},
      ${optional('message_index','id')},${optional('message_uuid','CAST(id AS TEXT)')},
      ${optional('order_key')},${optional('kind')},${optional('content_overflow','0')},
      ${fallbackProvider} AS fallback_provider,${fallbackModel} AS fallback_model,
      length(CAST(COALESCE(text,'') AS BLOB)) AS text_bytes,
      length(CAST(COALESCE(meta,'') AS BLOB)) AS meta_bytes
      FROM session_message_rows
     WHERE CAST(ctm_session_id AS TEXT)=? AND ${positionColumn}=?
     ORDER BY id
  `).all(String(sessionId || ''), Math.max(0, Number(messageIndex) || 0));
}

function _blobItemsNotCoveredByAdmissibleS2(db, row, items) {
  if (!items.length) return items;
  const admitted = _ctmLegacyRowsAtPosition(db, row.session_id, row.message_index)
    .map((candidate) => _ctmLegacyRowOutcome(candidate, null))
    .filter((outcome) => outcome.disposition.action === 'admit')
    .map((outcome) => outcome.item);
  if (!admitted.length) return items;
  return items.filter((item) => !admitted.some((candidate) => (
    candidate.sessionId === item.sessionId
      && candidate.kind === item.kind
      && candidate.text === item.text
  )));
}

function _ctmLegacyRowOutcome(row, onRecoveryArtifact) {
  const metaTruncated = Number(row.meta_bytes || 0) > MAX_LEGACY_META_BYTES;
  const textTruncated = Number(row.text_bytes || 0) > MAX_DURABLE_TEXT_BYTES;
  const meta = metaTruncated ? {} : _safeJson(row.meta);
  const role = String(row.role || '').toLowerCase();
  const text = textTruncated ? '' : String(row.text || '').normalize('NFKC').trim();
  const metaKind = String(meta.kind || meta.type || meta.partType || meta.sourceKind
    || row.kind || '');
  const provider = _providerForLegacy({
    ...meta,
    provider: row.source_provider || meta.provider || meta.adapter || row.fallback_provider,
  }, row.source_path);
  const authoritativeRetainedRow = String(row.kind || '').trim().toLowerCase() === 'conversation'
    && typeof row.source_provider === 'string' && row.source_provider.trim().length > 0;
  const retained = authoritativeRetainedRow && !metaTruncated && !textTruncated
    ? classifyRetainedConversationRow({ ...row, role, text })
    : null;
  let disposition = retained?.safe
    ? { action: 'admit', kind: retained.durableKind }
    : authoritativeRetainedRow
      ? { action: 'reject', reason: retained?.reasonCode || 'forbidden_legacy_content' }
      : _legacyDurableKind(role, metaKind);
  if (textTruncated) disposition = { action: 'reject', reason: 'oversized_legacy_text' };
  else if (metaTruncated) disposition = { action: 'ambiguous', reason: 'oversized_legacy_metadata' };
  else if (!text || TOOL_CHROME.test(text) || Number(row.content_overflow || 0) !== 0) {
    disposition = { action: 'reject', reason: 'forbidden_legacy_content' };
  }
  if (!provider && disposition.action === 'admit') {
    disposition = { action: 'ambiguous', reason: 'unknown_legacy_provider' };
  }
  if (disposition.action !== 'admit') {
    if (typeof onRecoveryArtifact === 'function' && (text || textTruncated)) {
      onRecoveryArtifact({
        type: 'legacy_conversation_recovery',
        reason: disposition.reason,
        legacyId: Number(row.id),
        sessionId: String(row.ctm_session_id || ''),
        role,
        text: textTruncated ? '[oversized legacy text omitted]' : text,
        timestamp: String(row.timestamp || ''),
        providerHint: String(meta.provider || meta.adapter || ''),
        metadata: metaTruncated ? { omitted: true, bytes: Number(row.meta_bytes || 0) } : meta,
        originalTextBytes: Number(row.text_bytes || 0),
      });
    }
    return { disposition };
  }
  const sourceEventKey = String(row.message_uuid || row.id);
  const positionKey = String(row.order_key || '').trim()
    || `${String(Math.max(0, Number(row.message_index) || 0)).padStart(20, '0')}:${sourceEventKey}`;
  return {
    disposition,
    item: _legacyTextItem({
      provider,
      sessionId: String(row.ctm_session_id),
      sourceEventKey,
      kind: disposition.kind,
      text,
      timestamp: row.timestamp,
      positionKey,
      turnSeed: meta.parentUuid || meta.parent_uuid || sourceEventKey,
      model: meta.model || meta.model_id || row.fallback_model,
    }),
  };
}

// This explicit offline translator runs before the global ladder on service boot.
// Existing-present IDs, including transitional empties, remain the backfill ladder's concern.
function _ensureCtmBackfillStoreSchema(db) {
  ctmStore.ensureConversationStoreV2(db);
  prepareHistoryLifetimeForOfflineWrite(db);
}

function backfillCtmLegacy(db, {
  afterId = 0,
  limit = 500,
  byteLimit = DEFAULT_MIGRATION_BATCH_BYTES,
  nowMs = Date.now(),
  onRecoveryArtifact = null,
} = {}) {
  _ensureCtmBackfillStoreSchema(db);
  if (!_tableExists(db, 'session_message_rows')) {
    return {
      scanned: 0, accepted: 0, rejected: 0, ambiguous: 0, scannedBytes: 0,
      nextId: afterId, done: true,
    };
  }
  const effectiveLimit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const selected = _selectCtmLegacyBatch(db, {
    afterId: Math.max(0, Number(afterId) || 0),
    limit: effectiveLimit,
    byteLimit: _migrationByteLimit(byteLimit),
  });
  const rows = selected.rows;
  const items = [];
  let rejected = 0;
  let ambiguous = 0;
  for (const row of rows) {
    const outcome = _ctmLegacyRowOutcome(row, onRecoveryArtifact);
    const { disposition } = outcome;
    if (disposition.action !== 'admit') {
      if (disposition.action === 'ambiguous') ambiguous += 1;
      else rejected += 1;
      continue;
    }
    items.push(outcome.item);
  }
  const nextId = rows.length ? Number(rows[rows.length - 1].id) : Math.max(0, Number(afterId) || 0);
  if (rows.length) {
    const maxId = Number(db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM session_message_rows').get().n);
    ctmStore.commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'migration:session_message_rows:v2', provider: 'host',
        sourceFingerprint: 'session_message_rows-schema-v2', byteOffset: nextId,
        sourceSize: Math.max(nextId, maxId), parserVersion: 2,
      },
      nowMs,
    });
  }
  return {
    scanned: rows.length,
    accepted: items.length,
    rejected,
    ambiguous,
    scannedBytes: selected.scannedBytes,
    nextId,
    done: selected.done,
  };
}

function _sessionConversationShape(db) {
  if (!_tableExists(db, 'session_conversations')) return null;
  const columns = new Set(_columns(db, 'session_conversations'));
  const idColumn = ['ctm_session_id', 'session_id', 'id'].find((name) => columns.has(name));
  if (!idColumn || !columns.has('messages')) return null;
  return {
    idColumn,
    providerColumn: ['model_provider', 'provider'].find((name) => columns.has(name)) || '',
    modelColumn: ['model_id', 'model'].find((name) => columns.has(name)) || '',
  };
}

function _sessionConversationFrom(shape) {
  const provider = shape.providerColumn
    ? `CAST(COALESCE(sc.${_quoteIdentifier(shape.providerColumn)},'') AS TEXT)`
    : "''";
  const model = shape.modelColumn
    ? `CAST(COALESCE(sc.${_quoteIdentifier(shape.modelColumn)},'') AS TEXT)`
    : "''";
  return {
    id: `CAST(sc.${_quoteIdentifier(shape.idColumn)} AS TEXT)`,
    provider,
    model,
  };
}

function _selectCtmConversationBlobBatch(db, {
  afterSessionId,
  afterMessageIndex,
  limit,
  byteLimit,
}) {
  const shape = _sessionConversationShape(db);
  if (!shape) return { rows: [], scannedBytes: 0, done: true };
  const expressions = _sessionConversationFrom(shape);
  const from = `FROM session_conversations sc
    JOIN json_each(CASE WHEN json_valid(sc.messages) THEN sc.messages ELSE '[]' END) j`;
  const rowExclusion = '';
  const where = `WHERE (${expressions.id}>? OR (${expressions.id}=? AND CAST(j.key AS INTEGER)>?))
    ${rowExclusion}`;
  const probes = db.prepare(`SELECT ${expressions.id} AS session_id,
      CAST(j.key AS INTEGER) AS message_index,
      length(CAST(j.value AS BLOB)) AS message_bytes
      ${from} ${where}
      ORDER BY ${expressions.id},CAST(j.key AS INTEGER) LIMIT ?
  `).all(afterSessionId, afterSessionId, afterMessageIndex, limit);
  let selectedCount = 0;
  let scannedBytes = 0;
  for (const probe of probes) {
    const rowBytes = Number(probe.message_bytes || 0) + 256;
    if (selectedCount > 0 && scannedBytes + rowBytes > byteLimit) break;
    selectedCount += 1;
    scannedBytes += rowBytes;
    if (scannedBytes >= byteLimit) break;
  }
  if (!selectedCount) return { rows: [], scannedBytes: 0, done: probes.length === 0 };
  const rows = db.prepare(`SELECT ${expressions.id} AS session_id,
      CAST(j.key AS INTEGER) AS message_index,
      CASE WHEN length(CAST(j.value AS BLOB))<=? THEN j.value ELSE NULL END AS message_json,
      length(CAST(j.value AS BLOB)) AS message_bytes,
      ${expressions.provider} AS provider,${expressions.model} AS model
      ${from} ${where}
      ORDER BY ${expressions.id},CAST(j.key AS INTEGER) LIMIT ?
  `).all(MAX_DURABLE_TEXT_BYTES, afterSessionId, afterSessionId, afterMessageIndex, selectedCount);
  return {
    rows,
    scannedBytes,
    done: selectedCount === probes.length && probes.length < limit,
  };
}

function _legacyBlobRecoveryText(message) {
  if (message?.text != null) return String(message.text);
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((part) => String(part?.text || part?.content || '')).filter(Boolean).join('\n');
  }
  return '';
}

function _ctmConversationBlobOutcome(db, row, onRecoveryArtifact) {
  const oversized = Number(row.message_bytes || 0) > MAX_DURABLE_TEXT_BYTES;
  let message = null;
  if (!oversized) {
    try { message = JSON.parse(String(row.message_json || '')); }
    catch {}
  }
  const provider = normalizeProvider(row.provider || message?.provider || message?.metadata?.provider);
  let items = [];
  let coveredByS2 = false;
  if (message && typeof message === 'object' && !Array.isArray(message) && provider) {
    const sourceSeq = Math.max(0, Number(row.message_index) || 0);
    // Conversation view: the adapter reads the provenance its
    // parser stamped. A legacy session_conversations blob has none, so this
    // migration classifies the user message once, here, with the same
    // classifier v25 uses — otherwise every legacy prompt would arrive
    // unstamped and be refused by admission.
    const blobText = typeof message.text === 'string' ? message.text
      : (typeof message.content === 'string' ? message.content : '');
    const blobProvenance = message.provenance
      || (String(message.role || '') === 'user'
        ? classifyUserProvenance({ provider, text: blobText }).provenance : '');
    items = messagesToDurableItems([{ ...message, sourceSeq, provenance: blobProvenance }], {
      provider,
      canonicalSessionId: String(row.session_id || ''),
      sourceId: 'migration:session_conversations:v2',
      memberId: 'legacy-session-conversations',
      memberOrder: 0,
      model: row.model || null,
    }).filter((item) => !TOOL_CHROME.test(item.text));
    const unsuppressed = _blobItemsNotCoveredByAdmissibleS2(db, row, items);
    coveredByS2 = items.length > 0 && unsuppressed.length === 0;
    items = unsuppressed;
  }
  if (!items.length && !coveredByS2 && typeof onRecoveryArtifact === 'function') {
    const text = oversized ? '[oversized legacy conversation message omitted]' : _legacyBlobRecoveryText(message);
    if (text || oversized) {
      onRecoveryArtifact({
        type: 'legacy_conversation_blob_recovery',
        reason: oversized ? 'oversized_legacy_message' : (provider ? 'unadmitted_legacy_message' : 'unknown_legacy_provider'),
        sessionId: String(row.session_id || ''),
        messageIndex: Math.max(0, Number(row.message_index) || 0),
        role: String(message?.role || ''),
        text,
        providerHint: String(row.provider || message?.provider || ''),
        originalMessageBytes: Number(row.message_bytes || 0),
      });
    }
  }
  return { items, rejected: items.length || coveredByS2 ? 0 : 1 };
}

function backfillCtmLegacyConversationBlobs(db, {
  afterSessionId = '',
  afterMessageIndex = -1,
  afterOffset = 0,
  limit = 500,
  byteLimit = DEFAULT_MIGRATION_BATCH_BYTES,
  nowMs = Date.now(),
  onRecoveryArtifact = null,
} = {}) {
  _ensureCtmBackfillStoreSchema(db);
  const effectiveLimit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const selected = _selectCtmConversationBlobBatch(db, {
    afterSessionId: String(afterSessionId || ''),
    afterMessageIndex: Math.max(-1, Number(afterMessageIndex) || 0),
    limit: effectiveLimit,
    byteLimit: _migrationByteLimit(byteLimit),
  });
  const items = [];
  let rejected = 0;
  for (const row of selected.rows) {
    const outcome = _ctmConversationBlobOutcome(db, row, onRecoveryArtifact);
    items.push(...outcome.items);
    rejected += outcome.rejected;
  }
  const last = selected.rows[selected.rows.length - 1];
  const nextSessionId = last ? String(last.session_id) : String(afterSessionId || '');
  const nextMessageIndex = last
    ? Math.max(0, Number(last.message_index) || 0)
    : Math.max(-1, Number(afterMessageIndex) || 0);
  const nextOffset = Math.max(0, Number(afterOffset) || 0) + selected.rows.length;
  if (selected.rows.length) {
    ctmStore.commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'migration:session_conversations:v2',
        provider: 'host',
        sourceFingerprint: 'session_conversations-json-v2',
        byteOffset: nextOffset,
        sourceSize: nextOffset,
        parserVersion: 2,
      },
      nowMs,
    });
  }
  return {
    scanned: selected.rows.length,
    accepted: items.length,
    rejected,
    ambiguous: rejected,
    scannedBytes: selected.scannedBytes,
    nextSessionId,
    nextMessageIndex,
    nextOffset,
    done: selected.done,
  };
}

function _selectMemdaLegacyBatch(db, { afterRowid, limit, byteLimit }) {
  if (!_tableExists(db, 'chat_messages')) return { rows: [], scannedBytes: 0, done: true };
  const probes = db.prepare(`
    SELECT rowid AS legacy_rowid,
      length(CAST(COALESCE(content,'') AS BLOB)) AS content_bytes
      FROM chat_messages WHERE rowid>? ORDER BY rowid LIMIT ?
  `).all(afterRowid, limit);
  let selectedCount = 0;
  let scannedBytes = 0;
  for (const probe of probes) {
    const rowBytes = Number(probe.content_bytes || 0) + 256;
    if (selectedCount > 0 && scannedBytes + rowBytes > byteLimit) break;
    selectedCount += 1;
    scannedBytes += rowBytes;
    if (scannedBytes >= byteLimit) break;
  }
  if (!selectedCount) return { rows: [], scannedBytes: 0, done: probes.length === 0 };
  const rows = db.prepare(`
    SELECT rowid AS legacy_rowid,id,role,
      CASE WHEN length(CAST(COALESCE(content,'') AS BLOB))<=? THEN content ELSE NULL END AS content,
      session_id,model_id,created_at,
      length(CAST(COALESCE(content,'') AS BLOB)) AS content_bytes
      FROM chat_messages WHERE rowid>? ORDER BY rowid LIMIT ?
  `).all(MAX_DURABLE_TEXT_BYTES, afterRowid, selectedCount);
  return {
    rows,
    scannedBytes,
    done: selectedCount === probes.length && probes.length < limit,
  };
}

function _memdaLegacyRowOutcome(row) {
  const oversized = Number(row.content_bytes || 0) > MAX_DURABLE_TEXT_BYTES;
  const role = String(row.role || '').toLowerCase();
  const text = oversized ? '' : String(row.content || '').normalize('NFKC').trim();
  const sessionId = String(row.session_id || '').trim();
  if (oversized || !['user','assistant'].includes(role) || !text || !sessionId || TOOL_CHROME.test(text)) {
    return { action: 'reject' };
  }
  const sourceEventKey = String(row.id || row.legacy_rowid);
  const item = _legacyTextItem({
    provider: 'memda', sessionId, sourceEventKey,
    kind: role === 'user' ? 'user_prompt' : 'assistant_final', text,
    timestamp: row.created_at,
    positionKey: `${String(row.legacy_rowid).padStart(20, '0')}:${sourceEventKey}`,
    turnSeed: sourceEventKey,
    model: row.model_id,
  });
  // Conversation view: _legacyTextItem retypes a non-human user row to
  // `context_note`, and Memda's projection has no such kind -- its CHECK
  // accepts only MEMDA_PROJECTABLE_KINDS, so committing one throws
  // `not admissible: invalid_kind` and takes the whole backfill batch down. Same
  // guard rebuildMemdaFromCtm applies on the CTM side: a harness envelope in a
  // Memda chat row has nowhere to live over here, so it is rejected, not dropped
  // silently into a failing commit.
  if (!MEMDA_PROJECTABLE_KINDS.includes(item.kind)) {
    return { action: 'reject', reason: 'not_memda_projectable' };
  }
  return { action: 'admit', item };
}

function backfillMemdaChat(db, {
  afterRowid = 0,
  limit = 500,
  byteLimit = DEFAULT_MIGRATION_BATCH_BYTES,
  nowMs = Date.now(),
} = {}) {
  memdaProjection.ensureConversationProjectionV2(db);
  if (!_tableExists(db, 'chat_messages')) {
    return { scanned: 0, accepted: 0, rejected: 0, adopted: 0, scannedBytes: 0, nextRowid: afterRowid, done: true };
  }
  const effectiveLimit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const selected = _selectMemdaLegacyBatch(db, {
    afterRowid: Math.max(0, Number(afterRowid) || 0),
    limit: effectiveLimit,
    byteLimit: _migrationByteLimit(byteLimit),
  });
  const rows = selected.rows;
  const items = [];
  let rejected = 0;
  for (const row of rows) {
    const outcome = _memdaLegacyRowOutcome(row);
    if (outcome.action !== 'admit') rejected += 1;
    else items.push(outcome.item);
  }
  // Re-key + native-origin stamp share one transaction inside this helper.
  const outcome = items.length
    ? memdaProjection.commitConversationProjectionBatchV2(db, items, { nowMs, origin: 'memda' })
    : { adopted: 0 };
  const nextRowid = rows.length ? Number(rows[rows.length - 1].legacy_rowid) : Math.max(0, Number(afterRowid) || 0);
  return {
    scanned: rows.length,
    accepted: items.length,
    rejected,
    adopted: Number(outcome.adopted || 0),
    scannedBytes: selected.scannedBytes,
    nextRowid,
    done: selected.done,
  };
}

function _deleteAll(db, table) {
  if (!_tableExists(db, table)) return 0;
  return db.prepare(`DELETE FROM ${_quoteIdentifier(table)}`).run().changes;
}

function _dropTables(db, tables) {
  const dropped = [];
  for (const table of tables) {
    if (!_tableExists(db, table)) continue;
    db.prepare(`DROP TABLE ${_quoteIdentifier(table)}`).run();
    dropped.push(table);
  }
  return dropped;
}

function _ctmHistoryFtsSyncTriggers(db) {
  if (!_tableExists(db, 'session_message_rows')) return [];
  return db.prepare(`SELECT name FROM sqlite_master
    WHERE type='trigger' AND tbl_name='session_message_rows'
      AND instr(lower(COALESCE(sql,'')),?)>0
    ORDER BY name`).all(CTM_RETIRED_HISTORY_FTS_TABLE).map((row) => String(row.name));
}

function _dropCtmHistoryFtsSyncTriggers(db) {
  const triggers = _ctmHistoryFtsSyncTriggers(db);
  for (const trigger of triggers) {
    db.prepare(`DROP TRIGGER ${_quoteIdentifier(trigger)}`).run();
  }
  return { target: CTM_RETIRED_HISTORY_FTS_TABLE, dropped: triggers.length };
}

function _dropColumns(db, table, columns) {
  if (!_tableExists(db, table)) return [];
  const dropped = [];
  const present = new Set(_columns(db, table));
  const targets = new Set(columns.filter((column) => present.has(column)));
  if (targets.size) {
    const indexes = db.prepare('SELECT name,origin FROM pragma_index_list(?)').all(table);
    for (const index of indexes) {
      if (index.origin !== 'c') continue;
      const indexedColumns = db.prepare('SELECT name FROM pragma_index_info(?)').all(index.name)
        .map((row) => row.name).filter(Boolean);
      if (indexedColumns.some((column) => targets.has(column))) {
        db.prepare(`DROP INDEX ${_quoteIdentifier(index.name)}`).run();
      }
    }
  }
  for (const column of columns) {
    if (!present.has(column)) continue;
    db.prepare(`ALTER TABLE ${_quoteIdentifier(table)} DROP COLUMN ${_quoteIdentifier(column)}`).run();
    present.delete(column);
    dropped.push(column);
  }
  return dropped;
}

function _addColumn(db, table, definition) {
  const name = String(definition).trim().split(/\s+/, 1)[0];
  if (!_tableExists(db, table) || _columns(db, table).includes(name)) return false;
  db.prepare(`ALTER TABLE ${_quoteIdentifier(table)} ADD COLUMN ${definition}`).run();
  return true;
}

function _convertCtmRuntimeEventPayload(db) {
  if (!_tableExists(db, 'ctm_runtime_events') || !_columns(db, 'ctm_runtime_events').includes('payload_json')) return [];
  const definitions = [
    'total_tokens INTEGER','context_tokens INTEGER','context_window INTEGER','context_pct REAL',
    'pct_left_native REAL','post_tokens INTEGER','cost_usd REAL','auto_compact INTEGER',
    'exact INTEGER','suppress_pct INTEGER','compacted INTEGER',"provider TEXT DEFAULT ''",
    "model TEXT DEFAULT ''","fidelity TEXT DEFAULT ''","source TEXT DEFAULT ''",
    "compact_boundary_id TEXT DEFAULT ''",
  ];
  for (const definition of definitions) _addColumn(db, 'ctm_runtime_events', definition);
  db.exec(`
    UPDATE ctm_runtime_events SET
      total_tokens = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.cumulativeTotal'),json_extract(payload_json,'$.totalTokens'),
        json_extract(payload_json,'$.total_tokens'),json_extract(payload_json,'$.total')) AS INTEGER) END,
      context_tokens = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.contextTokens'),json_extract(payload_json,'$.context_tokens'),
        json_extract(payload_json,'$.ctx')) AS INTEGER) END,
      context_window = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.contextWindow'),json_extract(payload_json,'$.context_window'),
        json_extract(payload_json,'$.ctxWindow'),json_extract(payload_json,'$.window')) AS INTEGER) END,
      context_pct = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.ctxPct'),json_extract(payload_json,'$.ctx_pct')) AS REAL) END,
      pct_left_native = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.pctLeftNative'),json_extract(payload_json,'$.pct_left_native')) AS REAL) END,
      post_tokens = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.postTokens'),json_extract(payload_json,'$.post_tokens')) AS INTEGER) END,
      cost_usd = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.costUsd'),json_extract(payload_json,'$.cost_usd')) AS REAL) END,
      auto_compact = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.autoCompact'),json_extract(payload_json,'$.auto_compact')) AS INTEGER) END,
      exact = CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json,'$.exact') AS INTEGER) END,
      suppress_pct = CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
        json_extract(payload_json,'$.suppressPct'),json_extract(payload_json,'$.suppress_pct')) AS INTEGER) END,
      compacted = CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json,'$.compacted') AS INTEGER) END,
      provider = CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.provider'),''),1,160) ELSE '' END,
      model = CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.model'),json_extract(payload_json,'$.model_id'),''),1,160) ELSE '' END,
      fidelity = CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.fidelity'),''),1,160) ELSE '' END,
      source = CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.source'),''),1,160) ELSE '' END,
      compact_boundary_id = CASE WHEN json_valid(payload_json) THEN substr(COALESCE(
        json_extract(payload_json,'$.compact_boundary_id'),json_extract(payload_json,'$.compactBoundaryId'),''),1,200) ELSE '' END;
  `);
  const columns = _columns(db, 'ctm_runtime_events');
  if (columns.includes('event_id')) db.prepare("UPDATE ctm_runtime_events SET event_id='migration-event-v2:' || id").run();
  if (columns.includes('idempotency_key')) db.prepare("UPDATE ctm_runtime_events SET idempotency_key='migration-idem-v2:' || id").run();
  return _dropColumns(db, 'ctm_runtime_events', ['payload_json']);
}

function _convertMemdaConversationEventPayload(db) {
  if (!_tableExists(db, 'conversation_events')
    || !_columns(db, 'conversation_events').includes('payload_json')) return [];
  for (const definition of [
    'generation INTEGER','reason TEXT','token_count INTEGER','through_turn_seq INTEGER',
    'materialized_turn_count INTEGER','materialized_attempt_count INTEGER',
    'materialized_event_count INTEGER','event_status TEXT','turn_seq_ref INTEGER',
    'parent_turn_id TEXT','edit_of_turn_id TEXT','retry_of_turn_id TEXT',
    'source_message_id TEXT','origin_turn_id TEXT','turn_id_ref TEXT','attempt_no INTEGER',
    'revert_event_id TEXT',"affected_turn_ids_json TEXT NOT NULL DEFAULT '[]'",
    "source_message_ids_json TEXT NOT NULL DEFAULT '[]'","replicas_json TEXT NOT NULL DEFAULT '[]'",
    'parent_session_id TEXT','forked_from_turn_id TEXT','permanent INTEGER',
  ]) _addColumn(db, 'conversation_events', definition);
  db.exec(`UPDATE conversation_events SET
    generation=json_extract(payload_json,'$.generation'), reason=substr(json_extract(payload_json,'$.reason'),1,240),
    token_count=json_extract(payload_json,'$.token_count'), through_turn_seq=json_extract(payload_json,'$.through_turn_seq'),
    materialized_turn_count=json_extract(payload_json,'$.materialized_turn_count'),
    materialized_attempt_count=json_extract(payload_json,'$.materialized_attempt_count'),
    materialized_event_count=json_extract(payload_json,'$.materialized_event_count'),
    event_status=substr(json_extract(payload_json,'$.status'),1,240), turn_seq_ref=json_extract(payload_json,'$.turn_seq'),
    parent_turn_id=substr(json_extract(payload_json,'$.parent_turn_id'),1,240),
    edit_of_turn_id=substr(json_extract(payload_json,'$.edit_of_turn_id'),1,240),
    retry_of_turn_id=substr(json_extract(payload_json,'$.retry_of_turn_id'),1,240),
    source_message_id=substr(json_extract(payload_json,'$.source_message_id'),1,240),
    origin_turn_id=substr(json_extract(payload_json,'$.origin_turn_id'),1,240),
    turn_id_ref=substr(json_extract(payload_json,'$.turn_id'),1,240), attempt_no=json_extract(payload_json,'$.attempt_no'),
    revert_event_id=substr(json_extract(payload_json,'$.revert_event_id'),1,240),
    affected_turn_ids_json=CASE WHEN json_type(payload_json,'$.affected_turn_ids')='array' THEN json_extract(payload_json,'$.affected_turn_ids') ELSE '[]' END,
    source_message_ids_json=CASE WHEN json_type(payload_json,'$.source_message_ids')='array' THEN json_extract(payload_json,'$.source_message_ids') ELSE '[]' END,
    replicas_json=CASE WHEN json_type(payload_json,'$.replicas')='array' THEN json_extract(payload_json,'$.replicas') ELSE '[]' END,
    parent_session_id=substr(json_extract(payload_json,'$.parent_session_id'),1,240),
    forked_from_turn_id=substr(json_extract(payload_json,'$.forked_from_turn_id'),1,240),
    permanent=CAST(json_extract(payload_json,'$.permanent') AS INTEGER)
    WHERE json_valid(payload_json)`);
  // Clock-free baseline: payload_json is one of the 8 allowed Memda baseline
  // columns, so the typed-column conversion above is followed by an in-place
  // sanitize instead of a DROP. The returned change count replaces the old
  // _dropColumns result in the purge report.
  return db.prepare("UPDATE conversation_events SET payload_json='{}' WHERE payload_json <> '{}'").run().changes;
}

function _retainSafeCtmHistoryRows(db) {
  if (!_tableExists(db, 'session_message_rows')) {
    return { retained: 0, removed: 0, guard: { clean: true, installed: false } };
  }
  let cursor = 0;
  let retained = 0;
  let removed = 0;
  const remove = db.prepare('DELETE FROM session_message_rows WHERE id=?');
  while (true) {
    const selected = _selectCtmLegacyBatch(db, {
      afterId: cursor,
      limit: 1000,
      byteLimit: MAX_MIGRATION_BATCH_BYTES,
    });
    for (const row of selected.rows) {
      cursor = Math.max(cursor, Number(row.id) || 0);
      const outcome = _ctmLegacyRowOutcome(row, null);
      if (outcome.disposition.action === 'admit') retained += 1;
      else {
        remove.run(row.id);
        removed += 1;
      }
    }
    if (selected.done || selected.rows.length === 0) break;
  }
  const guard = ensureCtmRetainedHistoryGuard(db, { trustExistingRows: true });
  db.prepare(`UPDATE ${CTM_RETAINED_HISTORY_GUARD}
    SET state='clean',max_row_id=COALESCE((SELECT MAX(id) FROM session_message_rows),0),
        updated_at=CURRENT_TIMESTAMP WHERE singleton=1`).run();
  return { retained, removed, guard };
}

function purgeCtmLegacy(db, { retainSafeHistoryRows = false } = {}) {
  const report = {};
  const run = db.transaction(() => {
    // The compatibility history table is retained, but its legacy external-FTS
    // table is retired below. Retire the sync triggers first so row filtering
    // remains valid both on the initial purge and after an interrupted purge
    // where the FTS table is already gone.
    report.retired_history_fts_triggers = _dropCtmHistoryFtsSyncTriggers(db);
    // Control tables (permission_log, approval_decisions, approval_observations,
    // ctm_runtime_input_envelopes, ctm_runtime_route_snapshots, ctm_runtime_approvals) no
    // longer appear in the row-delete list or this report -- their rows are never purged.
    for (const table of PURGE_ROW_TABLES) report[table] = _deleteAll(db, table);
    if (retainSafeHistoryRows) {
      report.retained_history = _retainSafeCtmHistoryRows(db);
    } else {
      report.session_message_rows = _deleteAll(db, 'session_message_rows');
    }
    if (_tableExists(db, 'ctm_runtime_events')) {
      report.ctm_runtime_events_deleted = db.prepare(`
        DELETE FROM ctm_runtime_events
         WHERE event_type NOT IN ('context_token_usage','token_usage','context_compacted','compact_boundary')
      `).run().changes;
      report.ctm_runtime_events_payload_columns = _convertCtmRuntimeEventPayload(db);
    }
    report.runtime_turn_columns = _dropColumns(db, 'ctm_runtime_turns', ['model_route_json','compact_boundary_json','metadata_json']);
    report.runtime_input_columns = _dropColumns(db, 'ctm_runtime_input_envelopes', ['text','attachments_json','metadata_json','payload']);
    report.runtime_route_columns = _dropColumns(db, 'ctm_runtime_route_snapshots', ['metadata_json']);
    report.runtime_approval_columns = _dropColumns(db, 'ctm_runtime_approvals', [
      'source_event_id','prompt','tool_name','decision','decided_by','metadata_json',
    ]);
    report.runtime_task_columns = _dropColumns(db, 'runtime_tasks', [
      'label','tool_name','summary','input_preview','output_ref','control_caps','metadata_json',
    ]);
    report.prompt_execution_columns = _dropColumns(db, 'prompt_executions', ['tool_uses','image_refs']);
    report.approval_observation_columns = _dropColumns(db, 'approval_observations', [
      'approval_tool','network_host','command_summary','session_command','redacted_screen_tail','debug_lines',
    ]);
    report.permission_log_columns = _dropColumns(db, 'permission_log', ['tool_name','details']);
    report.approval_decision_columns = _dropColumns(db, 'approval_decisions', [
      'tool_name','command_summary','full_context','warning_text','reasoning',
      'command_signature','tool_call_id','approval_options_json','resolution_result_json',
    ]);
    // Retire the old content stores, their FTS segments, and per-event source
    // manifests after v2 shadow verification. Emptying only the content tables
    // leaves contentless/external FTS segments and event hashes recoverable in
    // the database file, even after VACUUM.
    const retiredTables = [...new Set([
      ...CTM_LEGACY_CONVERSATION_TABLES,
      ...CTM_RETIRED_HISTORY_TABLES,
    ])].filter((table) => (
      !retainSafeHistoryRows || !CTM_RETAINED_HISTORY_TABLES.has(table)
    ));
    report.legacy_conversation_tables = _dropTables(db, retiredTables);
    return report;
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}

function purgeMemdaLegacy(db) {
  const report = {};
  const run = db.transaction(() => {
    if (_tableExists(db, 'memory_index') && _tableExists(db, 'memories')) {
      report.memory_index = db.prepare(`
        DELETE FROM memory_index WHERE memory_id IN (
          SELECT id FROM memories
           WHERE source IN ('claude-code-jsonl','codex-jsonl','gemini-jsonl','opencode-jsonl','memda-jsonl')
              OR memory_type LIKE 'coding_session_%'
        )
      `).run().changes;
    }
    if (_tableExists(db, 'memories')) {
      report.memories = db.prepare(`
        DELETE FROM memories
         WHERE source IN ('claude-code-jsonl','codex-jsonl','gemini-jsonl','opencode-jsonl','memda-jsonl')
            OR memory_type LIKE 'coding_session_%'
      `).run().changes;
    }
    if (_tableExists(db, 'chat_message_parts')) {
      report.chat_message_parts_deleted = db.prepare(`DELETE FROM chat_message_parts
        WHERE part_type NOT IN ('assistant_progress_summary','assistant_context_summary')`).run().changes;
    }
    if (_tableExists(db, 'chat_messages')) {
      report.chat_messages_deleted = db.prepare("DELETE FROM chat_messages WHERE role NOT IN ('user','assistant') OR length(trim(content))=0").run().changes;
    }
    if (_tableExists(db, 'runtime_events')) {
      report.runtime_events_deleted = _deleteAll(db, 'runtime_events');
    }
    try { db.exec('DROP INDEX IF EXISTS idx_chat_message_parts_type; DROP INDEX IF EXISTS idx_runtime_events_tool;'); } catch {}
    report.chat_part_columns = _dropColumns(db, 'chat_message_parts', ['tool_name','status','title','summary','data_json','model_projection']);
    report.runtime_event_columns = _dropColumns(db, 'runtime_events', ['message_id','tool_name','summary','payload_json']);
    report.skill_execution_columns = _dropColumns(db, 'skill_executions', ['tool_calls','tool_results','error']);
    report.coding_session_columns = _dropColumns(db, 'coding_agent_sessions', ['tool_calls','files_modified','git_diff']);
    report.conversation_event_columns = _convertMemdaConversationEventPayload(db);
    // Clock-free baseline: the 8 Memda baseline columns are sanitized in place, never
    // dropped -- Memda still writes conversation_context_snapshots.messages_json, so a
    // DROP here breaks every later appendRunAttempt. The generic step replaces the former
    // inline `UPDATE chat_messages SET attachments=NULL` and the 8 _dropColumns entries;
    // the other prohibited columns keep their drops above. It runs AFTER
    // _convertMemdaConversationEventPayload so conversation_events.payload_json is still
    // readable when the typed-column extraction reads it (that call owns emptying it).
    report.baseline_empty_sanitized = _sanitizeMemdaBaselineEmptyColumns(db);
    report.initiative_columns = _dropColumns(db, 'initiative_log', ['state_snapshot','reasoning','decision_data']);
    report.session_columns = _dropColumns(db, 'sessions', ['compacted_messages','metadata']);
    report.shadow_result_columns = _dropColumns(db, 'shadow_results', ['judge_reasoning','error']);
    report.eval_diagnostic_columns = _dropColumns(db, 'eval_diagnostics', ['tool_sequence']);
    if (_tableExists(db, 'coding_events')) {
      report.coding_events = _deleteAll(db, 'coding_events');
      db.exec('DROP TABLE coding_events');
    }
    return report;
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}
// @a4-epilogue-begin
srv.$provide({
  get _ensurePrivateDir() { return _ensurePrivateDir; }, get _quoteIdentifier() { return _quoteIdentifier; },
  get _tableExists() { return _tableExists; }, get _columns() { return _columns; },
  get ensureCtmRetainedHistoryGuard() { return ensureCtmRetainedHistoryGuard; },
  get ctmRetainedHistoryGuardClean() { return ctmRetainedHistoryGuardClean; },
  get _selectCtmLegacyBatch() { return _selectCtmLegacyBatch; },
  get _ctmLegacyRowOutcome() { return _ctmLegacyRowOutcome; },
  get backfillCtmLegacy() { return backfillCtmLegacy; },
  get _selectCtmConversationBlobBatch() { return _selectCtmConversationBlobBatch; },
  get _ctmConversationBlobOutcome() { return _ctmConversationBlobOutcome; },
  get backfillCtmLegacyConversationBlobs() { return backfillCtmLegacyConversationBlobs; },
  get _selectMemdaLegacyBatch() { return _selectMemdaLegacyBatch; },
  get _memdaLegacyRowOutcome() { return _memdaLegacyRowOutcome; },
  get backfillMemdaChat() { return backfillMemdaChat; },
  get _ctmHistoryFtsSyncTriggers() { return _ctmHistoryFtsSyncTriggers; },
  get purgeCtmLegacy() { return purgeCtmLegacy; }, get purgeMemdaLegacy() { return purgeMemdaLegacy; },
}, 'ffffffffffffffffff');
}; // @a4-epilogue-end
