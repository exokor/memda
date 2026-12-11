'use strict';
const S = require('../state');
const crypto = require('crypto');
const path = require('path');
const PARSER_VERSION = 3;
const IMPORT_SLICE_TARGET_MS = 25;
const IMPORT_SLICE_HARD_MAX_MS = 50;
const FTS_MIN_CHUNK_IDS = 25;


function setErrorSink(sink) {
  if (sink && typeof sink.report === 'function') S.errorSink = sink;
}

function _recordInsertChunkHold(holdMs) {
  S._insertChunkHoldSamples.push(Math.max(0, Number(holdMs) || 0));
  if (S._insertChunkHoldSamples.length > 2048) S._insertChunkHoldSamples.shift();
}

function getInsertChunkHoldStats() {
  if (S._insertChunkHoldSamples.length === 0) return { samples: 0, p50: 0, p90: 0, p99: 0, max: 0 };
  const sorted = [...S._insertChunkHoldSamples].sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] || 0;
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p90: percentile(0.9),
    p99: percentile(0.99),
    max: sorted.at(-1) || 0,
  };
}

function boundedImportSliceBudget(value) {
  const parsed = Number(value);
  const requested = Number.isFinite(parsed) && parsed >= 0 ? parsed : IMPORT_SLICE_TARGET_MS;
  return Math.min(IMPORT_SLICE_HARD_MAX_MS, requested);
}
function sha1(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex');
}

function normalizedSemanticText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function timestampMs(value) {
  const n = Date.parse(String(value || ''));
  return Number.isFinite(n) ? n : null;
}

function parseMetadataJson(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeProvider(provider, filePath = '') {
  const raw = String(provider || '').trim().toLowerCase();
  if (raw) return raw;
  if (String(filePath || '').includes(`${path.sep}.codex${path.sep}sessions${path.sep}`)) return 'codex';
  return 'claude';
}

function validatedTruncatedJsonRecord(input) {
  const prefix = String(input || '').slice(0, S.OVERSIZED_RECORD_PREFIX_CHARS);
  const expectedClosers = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = 0; index < prefix.length; index += 1) {
    const char = prefix[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      stringStart = index;
    } else if (char === '{') expectedClosers.push('}');
    else if (char === '[') expectedClosers.push(']');
    else if (char === '}' || char === ']') {
      if (expectedClosers.pop() !== char) return null;
    }
  }
  if (!inString || stringStart < 0 || expectedClosers.length === 0) return null;

  // Replace only the unfinished string value and close its already-validated
  // containers. JSON.parse remains the authority for the reconstructed prefix;
  // malformed or structurally incomplete input fails closed.
  const candidate = `${prefix.slice(0, stringStart)}""${expectedClosers.reverse().join('')}`;
  try {
    const record = JSON.parse(candidate);
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

function isProvenNonRetainedOversizedRecord(provider, partialLine) {
  if (provider !== 'codex' && provider !== 'openai') return false;
  const record = validatedTruncatedJsonRecord(partialLine);
  return record?.type === 'event_msg'
    && record?.payload?.type === 'item_completed'
    && record?.payload?.item?.type === 'CommandExecution';
}

function sourceIdFromPath(filePath) {
  return S.codexRolloutIdFromPath(filePath || '')
    || path.basename(filePath || '').replace(/\.jsonl(\.bak)?$/, '');
}

function isHardTranscriptIngestError(error) {
  const code = String(error?.code || '');
  const msg = String(error?.message || error || '');
  return code === 'ERR_STRING_TOO_LONG'
    || /Cannot create a string longer than 0x1fffffe8 characters/i.test(msg)
    || /Invalid string length/i.test(msg);
}

// Default ON in source per repo flag convention (`!== '0'`).
// Gates ONLY the behavioral changes (staleness exclusion, error-classification
// writes, discovery filter) — providerAdapterKind() itself is unconditional.
function ingestDeadletterEnabled() {
  return String(process.env.CTM_INGEST_DEADLETTER ?? '1').trim() !== '0';
}

// Classify a thrown ingest error as 'permanent' (retrying/growing the
// file will never help — e.g. the provider has no registered adapter at all)
// vs 'transient' (may succeed on a later attempt: disk hiccup, partial write,
// lock contention, ...). Permanent classification is what lets the
// staleness check stop re-triggering catch-up for a row that can never ingest.
function classifyTranscriptIngestError(error) {
  const code = String(error?.code || '');
  if (code === 'CTM_HISTORY_SOURCE_UNSUPPORTED' || code === S.OVERSIZED_LINE_ERROR_CODE) return { class: 'permanent', code };
  if (isHardTranscriptIngestError(error)) return { class: 'permanent', code: code || 'ERR_STRING_TOO_LONG' };
  return { class: 'transient', code };
}

function sameFileShape(row, stat) {
  if (!row || !stat) return false;
  if (!S.sameFileIdentity(row, stat)) return false;
  const rowSize = Number(row.size || 0);
  const rowMtime = Number(row.mtime_ms || 0);
  return rowSize === Number(stat.size || 0)
    && Math.abs(rowMtime - Number(stat.mtimeMs || 0)) < 1;
}

function shouldSkipHardTranscriptFailure(row, stat) {
  if (!row || String(row.status || '') !== 'error') return false;
  if (Number(row.parser_version || 0) !== PARSER_VERSION) return false;
  // Permanent-class failures are unsupported regardless of file growth —
  // "conversation history source is unsupported: memda/structured-projection"
  // will still be unsupported however many more bytes land, so the file-shape
  // (size/mtime unchanged) requirement below doesn't apply: same-shape is a
  // proxy for "nothing changed that could fix a transient failure", which is
  // meaningless once the failure is provably not shape-dependent.
  if (ingestDeadletterEnabled() && String(row.error_class || '') === 'permanent') return true;
  if (!isHardTranscriptIngestError(row.last_error || '')) return false;
  return sameFileShape(row, stat);
}

function isSubagentTranscriptPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').includes('/subagents/');
}

function loadedTranscriptMessageFromRow(row) {
  const metadata = parseMetadataJson(row.metadata_json);
  const text = String(row.text || '');
  let role = row.role;
  let agentLabel = metadata.agentLabel || metadata.roleLabel || '';
  let roleLabel = metadata.roleLabel || metadata.agentLabel || '';
  const sourceKind = metadata.sourceKind || (isSubagentTranscriptPath(row.jsonl_path) ? 'subagent' : '');

  // A user row is never dropped for "looking provider-generated" —
  // it is TYPED. Only the two echo shapes that carry no reader value go.
  if (role === 'user') {
    const prov = S.classifyUserProvenance({ provider: 'claude', text, metadata: { sourceKind } });
    if (prov.reason === 'image_echo' || prov.reason === 'system_reminder_only') return null;
    metadata.provenance = prov.provenance;
    metadata.provenanceReason = prov.reason;
    metadata.provenanceFrom = prov.from;
  }

  if (sourceKind === 'subagent') {
    metadata.sourceKind = 'subagent';
    if (role === 'user') {
      metadata.originalRole = metadata.originalRole || 'user';
      metadata.promptKind = metadata.promptKind || 'subagent';
      agentLabel = agentLabel || 'Subagent prompt';
      roleLabel = roleLabel || 'Subagent prompt';
    } else if (!agentLabel && role === 'assistant') {
      agentLabel = 'Subagent';
      roleLabel = roleLabel || 'Subagent';
    }
  }

  return {
    role,
    text,
    // The verdict lives on the message, not only
    // inside its metadata bag -- every reader (turn-start predicate, adapters,
    // admission) reads the top-level field.
    ...(metadata.provenance ? { provenance: metadata.provenance } : {}),
    timestamp: row.timestamp || '',
    metadata,
    source: 'transcript-events',
    provider: row.provider || '',
    agentSessionId: row.agent_session_id,
    ctmSessionId: row.ctm_session_id || '',
    agentLabel: agentLabel || undefined,
    roleLabel: roleLabel || undefined,
  };
}

function _ensureTranscriptEventsFts(db, backfill) {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_events_fts USING fts5(
        content,
        content='', contentless_delete=1, tokenize='porter unicode61'
      );
    `);
    if (backfill) {
      db.prepare(`
        INSERT INTO transcript_events_fts(rowid, content)
        SELECT e.id, e.content
        FROM transcript_events e
        LEFT JOIN transcript_events_fts fts ON fts.rowid = e.id
        WHERE fts.rowid IS NULL
          AND COALESCE(e.content, '') != ''
      `).run();
    }
    return true;
  } catch {
    // Some SQLite builds omit FTS5. Transcript rows remain queryable through the
    // row store; search simply skips the transcript-events source.
    return false;
  }
}

function ensureTranscriptTables(db, options = {}) {
  if (S._transcriptTablesEnsured.has(db)) {
    if (!options.skipFtsBackfill) _ensureTranscriptEventsFts(db, true);
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_files (
      jsonl_path TEXT PRIMARY KEY,
      agent_session_id TEXT NOT NULL,
      ctm_session_id TEXT,
      provider TEXT,
      dev TEXT,
      ino TEXT,
      size INTEGER DEFAULT 0,
      mtime_ms REAL DEFAULT 0,
      offset INTEGER DEFAULT 0,
      partial_line TEXT DEFAULT '',
      parser_version INTEGER DEFAULT ${PARSER_VERSION},
      ingest_chunk_size INTEGER DEFAULT 0,
      status TEXT DEFAULT 'ok',
      last_error TEXT DEFAULT '',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_transcript_files_agent
      ON transcript_files(agent_session_id);
    CREATE INDEX IF NOT EXISTS idx_transcript_files_ctm
      ON transcript_files(ctm_session_id);

    CREATE TABLE IF NOT EXISTS transcript_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT,
      agent_session_id TEXT NOT NULL,
      provider TEXT,
      jsonl_path TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      timestamp TEXT,
      content TEXT NOT NULL,
      byte_start INTEGER DEFAULT 0,
      byte_end INTEGER DEFAULT 0,
      event_hash TEXT NOT NULL,
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(agent_session_id, event_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_transcript_events_agent_seq
      ON transcript_events(agent_session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_transcript_events_ctm_seq
      ON transcript_events(ctm_session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_transcript_events_ctm_id
      ON transcript_events(ctm_session_id, id);
    CREATE INDEX IF NOT EXISTS idx_transcript_events_time
      ON transcript_events(timestamp);

    CREATE TABLE IF NOT EXISTS transcript_row_backfill_cursors (
      ctm_session_id TEXT PRIMARY KEY,
      max_event_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_scanned INTEGER DEFAULT 0,
      last_inserted INTEGER DEFAULT 0,
      last_error TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      next_offset INTEGER NOT NULL,
      partial_line TEXT NOT NULL DEFAULT '',
      reset_reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_transcript_byte_backfill_pending
      ON transcript_byte_backfill_ranges(status, updated_at, ctm_session_id);

    CREATE TABLE IF NOT EXISTS conversation_import_source_stats (
      source_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL DEFAULT '',
      jsonl_path TEXT NOT NULL DEFAULT '',
      cursor_offset INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0,
      bytes_read INTEGER NOT NULL DEFAULT 0,
      rows_committed INTEGER NOT NULL DEFAULT 0,
      cycle_ms INTEGER NOT NULL DEFAULT 0,
      cursor_resets INTEGER NOT NULL DEFAULT 0,
      last_reset_reason TEXT NOT NULL DEFAULT '',
      low_progress INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_recovery_progress (
      job_name TEXT PRIMARY KEY,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      ewma_bps REAL NOT NULL DEFAULT 0,
      last_progress_at_ms INTEGER NOT NULL DEFAULT 0,
      last_observed_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fts_index_debt (
      ctm_session_id TEXT PRIMARY KEY,
      min_event_id INTEGER NOT NULL,
      max_event_id INTEGER NOT NULL,
      remaining_rows INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversation_update_outbox (
      ctm_session_id TEXT PRIMARY KEY,
      latest_row_hwm INTEGER NOT NULL DEFAULT 0,
      latest_message_index INTEGER NOT NULL DEFAULT -1,
      latest_timestamp TEXT NOT NULL DEFAULT '',
      committed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      published_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_update_outbox_pending
      ON conversation_update_outbox(published_at, committed_at);
  `);

  // The blob→rows migration: enrich transcript_events so it can be the
  // PRIMARY conversation store (not just a search overlay). Additive, idempotent —
  // SQLite has no ADD COLUMN IF NOT EXISTS, so each ALTER is guarded individually.
  //   turn_ordinal  – turn group (a user prompt + its answer/tool calls); assigned at
  //                   ingest, drives turn-mode pagination + render grouping.
  //   token_count   – cheap per-row token estimate; summed for the session total.
  //   uuid/parent_uuid – Claude message identity (promoted from metadata_json) for
  //                   streamed-partial dedup and parentUuid collapse parity.
  //   model/usage_json – per-message model + provider usage when present.
  //   content_json  – optional inline rich content for recent rows; empty rows
  //                   hydrate on demand from (jsonl_path, byte_start, byte_end).
  for (const ddl of [
    'ALTER TABLE transcript_files ADD COLUMN ingest_chunk_size INTEGER DEFAULT 0',
    "ALTER TABLE transcript_files ADD COLUMN cursor_guard TEXT DEFAULT ''",
    // Classifies why a jsonl catch-up failed ('permanent'|'transient'|'').
    // Permanent (e.g. CTM_HISTORY_SOURCE_UNSUPPORTED) means growth/retry will never
    // help — staleness (db.js getSessionRowSourceCursorStateSlow) stops re-triggering
    // catch-up for these rows once this column and status='error' agree.
    "ALTER TABLE transcript_files ADD COLUMN error_class TEXT DEFAULT ''",
    'ALTER TABLE fts_index_debt ADD COLUMN remaining_rows INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE transcript_events ADD COLUMN turn_ordinal INTEGER DEFAULT 0',
    'ALTER TABLE transcript_events ADD COLUMN token_count INTEGER DEFAULT 0',
    "ALTER TABLE transcript_events ADD COLUMN uuid TEXT DEFAULT ''",
    "ALTER TABLE transcript_events ADD COLUMN parent_uuid TEXT DEFAULT ''",
    "ALTER TABLE transcript_events ADD COLUMN model TEXT DEFAULT ''",
    "ALTER TABLE transcript_events ADD COLUMN usage_json TEXT DEFAULT ''",
    "ALTER TABLE transcript_events ADD COLUMN content_json TEXT DEFAULT ''",
    'ALTER TABLE transcript_byte_backfill_ranges ADD COLUMN last_logged_offset INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE transcript_byte_backfill_ranges ADD COLUMN last_logged_status TEXT NOT NULL DEFAULT ''",
  ]) {
    try { db.exec(ddl); } catch { /* column already exists */ }
  }
  try {
    db.prepare(`UPDATE fts_index_debt
      SET remaining_rows=(
        SELECT COUNT(*) FROM transcript_events e
         WHERE e.ctm_session_id=fts_index_debt.ctm_session_id
           AND e.id BETWEEN fts_index_debt.min_event_id AND fts_index_debt.max_event_id
      ) WHERE remaining_rows=0`).run();
  } catch {}
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_transcript_events_ctm_turn
      ON transcript_events(ctm_session_id, turn_ordinal, seq);`);
  } catch { /* index already exists / column missing on an old build */ }

  _ensureTranscriptEventsFts(db, !options.skipFtsBackfill);
  S.ensureConversationKernelTables(db);
  S._transcriptTablesEnsured.add(db);
}

function setConversationImportLowProgress(db, sourceId, lowProgress) {
  if (!db) throw new Error('db is required');
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  const result = db.prepare(`
    UPDATE conversation_import_source_stats
       SET low_progress=?, updated_at=datetime('now')
     WHERE source_id=?
  `).run(lowProgress ? 1 : 0, String(sourceId || '').trim());
  return { changed: Number(result.changes || 0), lowProgress: !!lowProgress };
}

function getFtsIndexDebt(db) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  const row = db.prepare(`
    SELECT COUNT(*) AS sessions,
           COALESCE(SUM(remaining_rows), 0) AS lagRows
      FROM fts_index_debt
  `).get() || {};
  return { sessions: Number(row.sessions || 0), lagRows: Number(row.lagRows || 0) };
}

function drainFtsIndexDebt(db, options = {}) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (!hasTranscriptEventsFts(db)) return { indexed: 0, remainingRows: 0, unavailable: true };
  const maxRows = Math.max(1, Math.min(5000, Number(options.maxRows || process.env.CTM_FTS_DRAIN_SLICE_ROWS) || 500));
  const maxMs = Math.max(1, Number(options.maxMs) || 50);
  const startedAt = Date.now();
  let indexed = 0;
  const selectDebt = db.prepare(`
    SELECT ctm_session_id, min_event_id, max_event_id, remaining_rows
      FROM fts_index_debt ORDER BY updated_at, ctm_session_id LIMIT 1
  `);
  const selectNextRow = db.prepare(`
    SELECT e.id, e.content
      FROM transcript_events e
     WHERE e.ctm_session_id = ?
       AND e.id BETWEEN ? AND ?
     ORDER BY e.id
     LIMIT 1
  `);
  const exists = db.prepare('SELECT 1 FROM transcript_events_fts WHERE rowid = ?');
  const insert = db.prepare('INSERT INTO transcript_events_fts(rowid, content) VALUES (?, ?)');
  const deleteDebt = db.prepare('DELETE FROM fts_index_debt WHERE ctm_session_id = ?');
  const updateDebt = db.prepare(`
    UPDATE fts_index_debt
       SET min_event_id = ?, remaining_rows = MAX(0, remaining_rows - ?),
           updated_at = CURRENT_TIMESTAMP
     WHERE ctm_session_id = ?
  `);
  const drainTx = db.transaction(() => {
    try {
      db.prepare("INSERT INTO transcript_events_fts(transcript_events_fts, rank) VALUES('automerge', 0)").run();
    } catch {}
    while (indexed < maxRows && Date.now() - startedAt < maxMs) {
      const debt = selectDebt.get();
      if (!debt) break;
      let nextId = Number(debt.min_event_id);
      let processedDebtRows = 0;
      while (indexed < maxRows && Date.now() - startedAt < maxMs) {
        const row = selectNextRow.get(debt.ctm_session_id, nextId, debt.max_event_id);
        if (!row) {
          nextId = Number(debt.max_event_id) + 1;
          break;
        }
        if (!exists.get(row.id)) insert.run(row.id, row.content || '');
        indexed += 1;
        processedDebtRows += 1;
        nextId = Number(row.id) + 1;
      }
      if (nextId > Number(debt.max_event_id)) {
        deleteDebt.run(debt.ctm_session_id);
      } else {
        updateDebt.run(nextId, processedDebtRows, debt.ctm_session_id);
      }
    }
    try {
      db.prepare("INSERT INTO transcript_events_fts(transcript_events_fts, rank) VALUES('automerge', 4)").run();
    } catch {}
  });
  if (typeof drainTx.immediate === 'function') drainTx.immediate();
  else drainTx();
  if (indexed >= 500) {
    try { db.prepare("INSERT INTO transcript_events_fts(transcript_events_fts, rank) VALUES('merge', 500)").run(); } catch {}
  }
  return { indexed, remainingRows: getFtsIndexDebt(db).lagRows, elapsedMs: Date.now() - startedAt };
}

function listPendingConversationUpdates(db, options = {}) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 100)));
  return db.prepare(`
    SELECT ctm_session_id AS ctmSessionId,
           latest_row_hwm AS latestRowHwm,
           latest_message_index AS latestMessageIndex,
           latest_timestamp AS latestTimestamp,
           projection_epoch AS projectionEpoch,
           reason,
           committed_at AS committedAt,
           attempts
      FROM conversation_update_outbox
     WHERE published_at IS NULL
     ORDER BY committed_at, ctm_session_id
     LIMIT ?
  `).all(limit);
}

function markConversationUpdatePublished(db, ctmSessionId, acknowledgedRowHwm) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  const id = String(ctmSessionId || '').trim();
  const hwm = Math.max(0, Number(acknowledgedRowHwm || 0));
  if (!id || !hwm) return false;
  const result = db.prepare(`
    UPDATE conversation_update_outbox
       SET published_at = datetime('now'), attempts = attempts + 1
     WHERE ctm_session_id = ?
       AND published_at IS NULL
       AND latest_row_hwm <= ?
  `).run(id, hwm);
  return Number(result.changes || 0) > 0;
}

function markConversationUpdateUnresolvable(db, ctmSessionId, acknowledgedRowHwm, maxAttempts = 3) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  const id = String(ctmSessionId || '').trim();
  const hwm = Math.max(0, Number(acknowledgedRowHwm || 0));
  const limit = Math.max(1, Number(maxAttempts || 3));
  if (!id || !hwm) return { updated: false, deadLettered: false, attempts: 0 };
  const transaction = db.transaction(() => {
    const current = db.prepare(`
      SELECT attempts
        FROM conversation_update_outbox
       WHERE ctm_session_id = ?
         AND published_at IS NULL
         AND latest_row_hwm <= ?
    `).get(id, hwm);
    if (!current) return { updated: false, deadLettered: false, attempts: 0 };
    const attempts = Math.max(0, Number(current.attempts || 0)) + 1;
    const deadLettered = attempts >= limit;
    db.prepare(`
      UPDATE conversation_update_outbox
         SET attempts = ?,
             published_at = CASE WHEN ? THEN datetime('now') ELSE published_at END
       WHERE ctm_session_id = ?
         AND published_at IS NULL
         AND latest_row_hwm <= ?
    `).run(attempts, deadLettered ? 1 : 0, id, hwm);
    return { updated: true, deadLettered, attempts };
  });
  return typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
}

function _adaptFtsChunkIds(dynChunk, holdMs, maxHoldMs, ceiling) {
  if (!(maxHoldMs > 0)) return dynChunk; // adaptation disabled
  if (holdMs > maxHoldMs && dynChunk > FTS_MIN_CHUNK_IDS) {
    return Math.max(FTS_MIN_CHUNK_IDS, Math.floor(dynChunk / 2));
  }
  // Only grow when the hold is comfortably under target (2x headroom), so we don't oscillate
  // around the limit.
  if (holdMs * 2 < maxHoldMs && dynChunk < ceiling) {
    return Math.min(ceiling, dynChunk * 2);
  }
  return dynChunk;
}

// Sweep a bounded primary-key range and commit its durable cursor in the same
// transaction. The persisted cursor prevents frequent process restarts from
// replaying the leading ranges without requiring an unbounded anti-join scan.
//
// The sweep is CHUNKED, for exactly the reason ingestJsonlFile is (see its comment). One
// transaction over the whole idSpan held the cross-process write lock for a long time (seconds at
// the tail), and a restart's replay could hold it for minutes of cumulative lock time. While it is
// held, read-pool requests time out, and on timeout their callers FALL BACK TO READING ON THE MAIN
// THREAD: the multi-second post-restart freezes. Each sub-chunk is its own transaction = its own
// lock acquire/release, so checkpoints, readers and the worker's other ops interleave instead of
// queueing behind the backfill, and the WAL stays bounded (no checkpoint can run mid-transaction).
//
// The chunk is an ID WIDTH, and its cost is NOT proportional to that width: it depends on how many
// rows actually fall in the range, how big their content is (fts5 tokenizes every one), and a
// correlated NOT EXISTS probe per candidate row. A fixed width therefore cannot bound the hold —
// so the width ADAPTS to the measured hold: halve it after a transaction overruns MAX_HOLD_MS,
// grow it back when holds are cheap. Same control loop, same constants as the ingest path.
//
// Each chunk commits the cursor with its own inserts, so a call that stops on the time budget (or
// crashes) simply resumes from the last committed chunk — no rescan, no duplicates (the NOT EXISTS
// makes a re-run idempotent anyway).
function backfillTranscriptEventsFtsBatch(db, options = {}) {
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (!hasTranscriptEventsFts(db)) {
    return { nextId: 0, targetMaxId: 0, inserted: 0, done: true, unavailable: true };
  }
  const afterId = Math.max(0, Number(options.afterId) || 0);
  // Total id span this CALL may advance (unchanged contract — callers pass this).
  const idSpan = Math.max(1, Math.min(100_000, Number(options.idSpan) || 5_000));
  // Starting id width per sub-transaction; adapts downward on slow holds.
  const CHUNK = Math.max(
    FTS_MIN_CHUNK_IDS,
    Math.min(idSpan, Number(options.ftsChunkIds ?? process.env.CTM_TRANSCRIPT_FTS_CHUNK_IDS ?? 500)),
  );
  // Bound how long any single chunk transaction may HOLD the write lock. 0 disables adaptation.
  const MAX_HOLD_MS = Math.max(0, Number(options.ftsMaxHoldMs ?? process.env.CTM_TRANSCRIPT_FTS_MAX_HOLD_MS ?? 50));
  // Time budget for the whole call. The backfill is a LOW-PRIORITY background citizen: it must not
  // occupy the serial db-owner worker for seconds while interactive writes queue behind it. On
  // elapse, stop at a chunk boundary and report done:false — the next tick resumes from the
  // committed cursor. 0 = stop after the first chunk (deterministic for tests).
  const _rawBudget = Number(options.ftsBudgetMs ?? process.env.CTM_TRANSCRIPT_FTS_BUDGET_MS);
  const budgetMs = boundedImportSliceBudget(_rawBudget);
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_fts_backfill_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      next_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT OR IGNORE INTO transcript_fts_backfill_state(singleton, next_id)
    VALUES (1, 0);
  `);
  const durableCursor = Math.max(0, Number(db.prepare(`
    SELECT next_id FROM transcript_fts_backfill_state WHERE singleton = 1
  `).get()?.next_id) || 0);
  const cursor = Math.max(afterId, durableCursor);
  const targetMaxId = Math.max(0, Number(
    db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM transcript_events').get()?.id,
  ) || 0);
  if (cursor >= targetMaxId) {
    return { nextId: cursor, targetMaxId, inserted: 0, done: true };
  }
  const endId = Math.min(targetMaxId, cursor + idSpan);
  const insertMissing = db.prepare(`
    INSERT INTO transcript_events_fts(rowid, content)
    SELECT e.id, e.content
      FROM transcript_events e
     WHERE e.id > ?
       AND e.id <= ?
       AND COALESCE(e.content, '') != ''
       AND NOT EXISTS (
         SELECT 1 FROM transcript_events_fts fts WHERE fts.rowid = e.id
       )
     ORDER BY e.id ASC
  `);
  const updateCursor = db.prepare(`
    UPDATE transcript_fts_backfill_state
       SET next_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE singleton = 1
  `);
  // One transaction per chunk — prepared once, invoked per chunk, so each invocation takes and
  // releases the write lock on its own (installSqliteWriteLock wraps db.transaction per call).
  const applyChunk = db.transaction((from, to) => {
    const n = Math.max(0, Number(insertMissing.run(from, to)?.changes) || 0);
    updateCursor.run(to);
    return n;
  });

  const startedAt = Date.now();
  let at = cursor;
  let inserted = 0;
  let chunks = 0;
  let maxHoldMs = 0;
  let dynChunk = CHUNK;
  while (at < endId) {
    const chunkEnd = Math.min(endId, at + dynChunk);
    const holdStart = Date.now();
    inserted += applyChunk(at, chunkEnd);
    const holdMs = Date.now() - holdStart;
    if (holdMs > maxHoldMs) maxHoldMs = holdMs;
    at = chunkEnd;
    chunks += 1;
    // Adaptive lock-hold control: shrink the next chunk when this transaction held the lock too
    // long, grow it back when holds are cheap. Keeps every write-lock claim short regardless of how
    // dense or how large the rows in the range turn out to be.
    dynChunk = _adaptFtsChunkIds(dynChunk, holdMs, MAX_HOLD_MS, CHUNK);
    // Out of budget: stop on a chunk boundary. The cursor is already committed through `at`.
    if (at < endId && Date.now() - startedAt >= budgetMs) break;
  }
  const elapsedMs = Date.now() - startedAt;
  return {
    nextId: at,
    targetMaxId,
    inserted,
    done: at >= targetMaxId,
    chunks,
    maxHoldMs,
    budgetMs,
    elapsedMs,
    overBudget: elapsedMs > IMPORT_SLICE_HARD_MAX_MS,
    partial: at < endId,
  };
}

function hasTranscriptEventsFts(db) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_events_fts'").get();
  } catch {
    return false;
  }
}
exports.setErrorSink = setErrorSink;
exports._recordInsertChunkHold = _recordInsertChunkHold;
exports.getInsertChunkHoldStats = getInsertChunkHoldStats;
exports.boundedImportSliceBudget = boundedImportSliceBudget;
exports.sha1 = sha1;
exports.normalizedSemanticText = normalizedSemanticText;
exports.timestampMs = timestampMs;
exports.parseMetadataJson = parseMetadataJson;
exports.normalizeProvider = normalizeProvider;
exports.validatedTruncatedJsonRecord = validatedTruncatedJsonRecord;
exports.isProvenNonRetainedOversizedRecord = isProvenNonRetainedOversizedRecord;
exports.sourceIdFromPath = sourceIdFromPath;
exports.isHardTranscriptIngestError = isHardTranscriptIngestError;
exports.ingestDeadletterEnabled = ingestDeadletterEnabled;
exports.classifyTranscriptIngestError = classifyTranscriptIngestError;
exports.sameFileShape = sameFileShape;
exports.shouldSkipHardTranscriptFailure = shouldSkipHardTranscriptFailure;
exports.isSubagentTranscriptPath = isSubagentTranscriptPath;
exports.loadedTranscriptMessageFromRow = loadedTranscriptMessageFromRow;
exports._ensureTranscriptEventsFts = _ensureTranscriptEventsFts;
exports.ensureTranscriptTables = ensureTranscriptTables;
exports.setConversationImportLowProgress = setConversationImportLowProgress;
exports.getFtsIndexDebt = getFtsIndexDebt;
exports.drainFtsIndexDebt = drainFtsIndexDebt;
exports.listPendingConversationUpdates = listPendingConversationUpdates;
exports.markConversationUpdatePublished = markConversationUpdatePublished;
exports.markConversationUpdateUnresolvable = markConversationUpdateUnresolvable;
exports._adaptFtsChunkIds = _adaptFtsChunkIds;
exports.backfillTranscriptEventsFtsBatch = backfillTranscriptEventsFtsBatch;
exports.hasTranscriptEventsFts = hasTranscriptEventsFts;
