'use strict';
const S = require('../state');
const ensureTranscript = require('./01-ensure-transcript');
const applyCodex = require('./02-apply-codex');
const { sessionArtifactsEnabled, recordToolRowRefs } = require('../../storage/session-artifacts-store');
const path = require('path');
const PARSER_VERSION = 3;



function sourceRowHighWaterQuery(sessionIds, { agentSessionId, filePath } = {}) {
  const ids = [];
  for (const value of sessionIds || []) {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  }
  const sourceId = String(agentSessionId || '').trim();
  const sourcePath = path.resolve(String(filePath || ''));
  if (!ids.length || (!sourceId && !sourcePath)) return null;
  const ph = ids.map(() => '?').join(',');
  const branches = [];
  const params = [];
  if (sourcePath) {
    branches.push(`SELECT id, byte_end
                     FROM session_message_rows
                    WHERE ctm_session_id IN (${ph}) AND source_path = ?`);
    params.push(...ids, sourcePath);
  }
  if (sourceId) {
    branches.push(`SELECT id, byte_end
                     FROM session_message_rows
                    WHERE ctm_session_id IN (${ph}) AND source_id = ?`);
    params.push(...ids, sourceId);
  }
  return {
    sql: `SELECT COUNT(*) AS n, COALESCE(MAX(byte_end), 0) AS maxByteEnd
            FROM (${branches.join('\nUNION\n')}) matched_rows`,
    params,
  };
}

function sourceRowHighWaterForFile(db, { ctmSessionId, agentSessionId, filePath } = {}) {
  const query = sourceRowHighWaterQuery(
    [ctmSessionId, agentSessionId],
    { agentSessionId, filePath },
  );
  if (!query) return { count: 0, maxByteEnd: 0 };
  try {
    const row = db.prepare(query.sql).get(...query.params);
    return {
      count: Number(row?.n || 0),
      maxByteEnd: Number(row?.maxByteEnd || 0),
    };
  } catch {
    return { count: 0, maxByteEnd: 0 };
  }
}

// When the SAME physical transcript is reached by a NEW absolute path — e.g. the
// ~/.codex/sessions symlink vs its ~/.codex-local target, a CODEX_HOME /
// CTM_CODEX_SESSIONS_DIR change, or a realpath normalization — the path-keyed
// cursor lookup (transcript_files PRIMARY KEY = jsonl_path) misses. Without this
// we re-read the whole (multi-GB) file from offset 0 and strand the old row as an
// orphan. dev+ino uniquely identify a file on disk, so an exact
// (agent_session_id, dev, ino) match is an unambiguous "same file, new path" —
// and crucially distinct from a .jsonl.bak sibling, which is a different inode.
// Rekey the existing cursor row's PRIMARY KEY to the new path so ingestion
// resumes from the recorded offset. (transcript_events.jsonl_path on rows already
// stored keeps the old path — it is informational only; reads key on
// agent_session_id/seq — so we avoid a heavy rewrite of every event row.)
// Returns the rekeyed cursor row, or null when there is no safe match.
function rekeyTranscriptCursorToNewPath(db, { agentSessionId, stat, newPath }) {
  const dev = String(stat.dev ?? '');
  const ino = String(stat.ino ?? '');
  if (!dev || !ino) return null; // identity unknown → never risk a wrong rekey
  const prior = db.prepare(
    `SELECT * FROM transcript_files
       WHERE agent_session_id = ? AND dev = ? AND ino = ? AND jsonl_path != ?
       ORDER BY mtime_ms DESC LIMIT 1`
  ).get(agentSessionId, dev, ino, newPath);
  if (!prior) return null;
  // The caller only reaches here on a newPath cursor miss, so moving the PRIMARY
  // KEY onto newPath cannot collide with an existing row.
  db.prepare('UPDATE transcript_files SET jsonl_path = ? WHERE jsonl_path = ?')
    .run(newPath, prior.jsonl_path);
  return { ...prior, jsonl_path: newPath };
}

// agent_sessions is the source of truth for which CTM session owns a given rollout/agent
// transcript. Returns the owning ctm_session_id, or '' when no mapping exists yet (the
// first-import race) or the table is absent (a bare test db). Never throws.
// agent_sessions is CORE; ingest runs on the base/firehose handle, so a caller in a
// split-aware context passes `coreDb` (getDomainDb('core')) for this one read — post-flip
// agent_sessions lives in core.db, not the base file. Falls back to `db` when omitted
// (flag-off/pre-flip they're the same handle; bare-db tests pass one arg).
function resolveOwningCtmSessionId(db, agentSessionId, coreDb) {
  const id = String(agentSessionId || '').trim();
  if (!id) return '';
  try {
    const row = (coreDb || db).prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(id);
    return String(row?.ctm_session_id || '').trim();
  } catch { return ''; }
}

// Re-key transcript rows written under the self-link (ctm_session_id == the rollout's own
// agent_session_id) to the real owning ctm_session_id. Scoped to THIS agent_session_id and to
// rows that are STILL self-linked, so correctly-keyed rows and other sessions are never touched.
function healSelfLinkedTranscriptRows(db, agentSessionId, ownerCtmSessionId) {
  const agentId = String(agentSessionId || '').trim();
  const owner = String(ownerCtmSessionId || '').trim();
  if (!agentId || !owner || owner === agentId) return { files: 0, events: 0 };
  try {
    const f = db.prepare('UPDATE transcript_files SET ctm_session_id=? WHERE agent_session_id=? AND ctm_session_id=?').run(owner, agentId, agentId);
    const e = db.prepare('UPDATE transcript_events SET ctm_session_id=? WHERE agent_session_id=? AND ctm_session_id=?').run(owner, agentId, agentId);
    // Rows whose owner changed used to change silently. Ids only, truncated; never a path, never content.
    if (f.changes || e.changes) console.log(`[transcript-owner] re-keyed self-link agent=${agentId.slice(0, 8)} -> owner=${owner.slice(0, 8)} files=${f.changes || 0} events=${e.changes || 0}`);
    return { files: f.changes || 0, events: e.changes || 0 };
  } catch { return { files: 0, events: 0 }; }
}

// One-shot repair: re-key every self-linked transcript file/events row whose owning
// ctm_session_id is now known via agent_sessions but differs from the rollout's own id.
// Bounded single pass over the (small) transcript_files table; idempotent — after the first
// run there are no self-linked rows left, so repeat calls are cheap no-ops. Safe at startup.
function healSelfLinkedTranscriptKeys(db, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const limit = Math.max(1, Number(options.limit || 1000));
  let sessions = 0, files = 0, events = 0;
  try {
    // CROSS-DOMAIN: transcript_files is FIREHOSE, agent_sessions is CORE — post-flip they are
    // in different files, so this JOIN cannot run as one statement (and ATTACH is unsafe on a
    // write connection: WAL has no atomic cross-file commit). Split it — self-linked
    // transcript ids from the firehose handle, their owners from the core handle (options.coreDb,
    // falling back to `db`, which is the same handle flag-off / pre-flip) — then join in JS.
    const coreDb = options.coreDb || db;
    const selfLinked = db.prepare(`
      SELECT DISTINCT tf.agent_session_id AS agentId
        FROM transcript_files tf
       WHERE tf.ctm_session_id = tf.agent_session_id
       LIMIT ?
    `).all(limit);
    const ownerOf = coreDb.prepare(
      'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?',
    );
    const rows = [];
    for (const { agentId } of selfLinked) {
      const owner = String(ownerOf.get(agentId)?.ctm_session_id || '');
      // Same predicates the JOIN's WHERE enforced: a real owner that isn't the self-link.
      if (!owner || owner === agentId) continue;
      rows.push({ agentId, owner });
    }
    for (const r of rows) {
      const res = healSelfLinkedTranscriptRows(db, r.agentId, r.owner);
      files += res.files; events += res.events;
      if (res.files || res.events) sessions++;
    }
  } catch (e) {
    if (typeof options.onError === 'function') options.onError(e);
  }
  return { sessions, files, events };
}

// --- Off-writer parse seam (near-realtime import Phase 3) -------------------------------
// The event-driven hot path splits ingest into parse (read-pool worker, no write lock, no
// db-owner queue time) + apply (db-owner, pure bounded writes). The durable byte cursor is
// the compare-and-swap token: a delta parsed from cursor C applies only while the durable
// cursor is still C — any concurrent ingest (poll reconciler, another event) moves the
// cursor and the stale delta is refused without writes; the caller falls back to the
// reconciler path. INSERT OR IGNORE keeps even a lost race idempotent.

// Keep recovery defaults shared by readonly parsing and both ingest paths.
function tailFirstRecoveryOptions(cursor, fileSize, options) {
  return {
    cursor,
    fileSize,
    thresholdBytes: options.tailFirstThresholdBytes
      ?? process.env.CTM_TRANSCRIPT_TAIL_FIRST_THRESHOLD
      ?? 8 * 1024 * 1024,
    tailBytes: options.resetTailBytes
      ?? process.env.CTM_TRANSCRIPT_RESET_TAIL_BYTES
      ?? 8 * 1024 * 1024,
  };
}

// Resolve the parse window for a file from a (readonly) connection: where the next parse
// should start. Mirrors ingestJsonlFile's cursor resolution MINUS the write-side repairs
// (rekeyTranscriptCursorToNewPath) — a renamed file simply yields a cold window here and the
// apply-side CAS routes it back to the full ingest path.
function resolveTranscriptParseWindow(db, options = {}) {
  const filePath = path.resolve(String(options.filePath || ''));
  const stat = S.transcriptSource.statTranscriptSync(filePath, { db });
  if (!stat.exists) return null;
  let row = null;
  try { row = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path = ?').get(filePath); } catch {}
  const resolved = S.resolveStartCursor(row, stat, PARSER_VERSION, { filePath, metrics: options.metrics, deadline: options.deadline });
  if (resolved.deferred) return { filePath, deferred: true, deferredReason: resolved.deferredReason, resetReason: resolved.resetReason };
  const cursor = S.planTailFirstRecovery(tailFirstRecoveryOptions(resolved, stat.size, options));
  if (cursor.backfillRange) {
    const alignedOffset = S.alignToNextRecordBoundary(filePath, cursor.offset, stat.size);
    cursor.offset = alignedOffset;
    cursor.trimLeadingPartial = false;
    cursor.backfillRange.endOffset = alignedOffset;
  }
  return {
    filePath,
    fromOffset: cursor.offset,
    fromPartialLine: cursor.partialLine || '',
    trimLeadingPartial: !!cursor.trimLeadingPartial,
    fileSize: Number(stat.size || 0),
    noNewBytes: stat.size <= cursor.offset && !cursor.partialLine,
    resetReason: cursor.resetReason || '',
  };
}

// Row-backfill cursor persistence shared by ingestion and recovery workers.
function transcriptRowBackfillCursorFor(db, ctmSessionId) {
  const scope = String(ctmSessionId || '').trim();
  if (!scope) return { maxEventId: 0 };
  let row = null;
  try {
    row = db.prepare('SELECT max_event_id FROM transcript_row_backfill_cursors WHERE ctm_session_id = ?').get(scope);
  } catch (error) {
    S.errorSink.report('backfill-cursor:read', error, { sessionId: scope });
  }
  if (row) return { maxEventId: Number(row.max_event_id || 0) };

  try {
    db.prepare(`
      INSERT OR IGNORE INTO transcript_row_backfill_cursors
        (ctm_session_id, max_event_id, last_scanned, last_inserted, last_error, updated_at)
      VALUES (?, ?, 0, 0, '', datetime('now'))
    `).run(scope, 0);
  } catch (cursorError) {
    S.errorSink.report('backfill-cursor:seed', cursorError, { sessionId: scope });
  }
  return { maxEventId: 0 };
}

function updateTranscriptRowBackfillCursor(db, ctmSessionId, maxEventId, scanned, inserted, error = '') {
  const scope = String(ctmSessionId || '').trim();
  if (!scope) return;
  try {
    db.prepare(`
      INSERT INTO transcript_row_backfill_cursors
        (ctm_session_id, max_event_id, last_scanned, last_inserted, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        max_event_id=max(transcript_row_backfill_cursors.max_event_id, excluded.max_event_id),
        last_scanned=excluded.last_scanned,
        last_inserted=excluded.last_inserted,
        last_error=excluded.last_error,
        updated_at=datetime('now')
    `).run(scope, Math.max(0, Number(maxEventId || 0)), Math.max(0, Number(scanned || 0)), Math.max(0, Number(inserted || 0)), String(error || '').slice(0, 500));
  } catch (cursorError) {
    S.errorSink.report('backfill-cursor:upsert', cursorError, { sessionId: scope });
  }
}

function _recordCursorReset(db, info) {
  const reason = String(info.reason || '');
  if (!reason || reason === 'cold-full') return;
  db.prepare(`
    INSERT INTO conversation_import_source_stats
      (source_id, ctm_session_id, jsonl_path, cursor_offset, file_size,
       cursor_resets, last_reset_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, datetime('now'))
    ON CONFLICT(source_id) DO UPDATE SET
      ctm_session_id=excluded.ctm_session_id,
      jsonl_path=excluded.jsonl_path,
      cursor_offset=excluded.cursor_offset,
      file_size=excluded.file_size,
      cursor_resets=conversation_import_source_stats.cursor_resets+1,
      last_reset_reason=excluded.last_reset_reason,
      updated_at=excluded.updated_at
  `).run(
    info.sourceId, info.ctmSessionId, info.filePath,
    Number(info.oldOffset || 0), Number(info.fileSize || 0), reason,
  );
  const now = Date.now();
  const key = `${info.sourceId}:${reason}`;
  if (now - Number(S._cursorResetWarnedAt.get(key) || 0) >= 60_000) {
    S._cursorResetWarnedAt.set(key, now);
    // An oversized-line skip is a forward advance of the committed byte cursor, NOT a
    // cursor reset — name it accurately so the log doesn't read as a lost prefix. The stats row
    // above is unchanged (it still counts the skip in cursor_resets / last_reset_reason).
    if (reason.startsWith(S.OVERSIZED_LINE_DIAGNOSTIC)) {
      const offset = /(?:^|\s)offset=(\d+)/.exec(reason)?.[1] ?? Number(info.oldOffset || 0);
      const bytes = /(?:^|\s)bytes=(\d+)/.exec(reason)?.[1] ?? Number(info.fileSize || 0);
      console.warn(`[conversation-import] SKIPPED oversized line source=${info.sourceId} offset=${offset} bytes=${bytes}`);
    } else {
      console.warn(`[conversation-import] CURSOR RESET source=${info.sourceId} reason=${reason} oldOffset=${Number(info.oldOffset || 0)} fileSize=${Number(info.fileSize || 0)}`);
    }
  }
}

function _recordByteBackfillRange(db, info) {
  const startOffset = Math.max(0, Number(info.startOffset || 0));
  const endOffset = Math.max(startOffset, Number(info.endOffset || 0));
  if (endOffset <= startOffset) return false;
  db.prepare(`
    INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
       start_offset, end_offset, next_offset, partial_line, reset_reason, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET
      source_id=excluded.source_id,
      ctm_session_id=excluded.ctm_session_id,
      agent_session_id=excluded.agent_session_id,
      provider=excluded.provider,
      start_offset=MIN(transcript_byte_backfill_ranges.start_offset, excluded.start_offset),
      end_offset=MAX(transcript_byte_backfill_ranges.end_offset, excluded.end_offset),
      next_offset=MIN(transcript_byte_backfill_ranges.next_offset, excluded.next_offset),
      partial_line=CASE
        WHEN excluded.start_offset <= transcript_byte_backfill_ranges.start_offset
          THEN excluded.partial_line
        ELSE transcript_byte_backfill_ranges.partial_line
      END,
      reset_reason=excluded.reset_reason,
      status='pending', last_error='', updated_at=datetime('now')
  `).run(
    info.filePath, info.sourceId, info.ctmSessionId, info.agentSessionId, info.provider,
    startOffset, endOffset, startOffset, String(info.partialLine || ''), String(info.resetReason || ''),
  );
  if (applyCodex.hasSessionMessageRows(db)) {
    db.prepare(`
      INSERT INTO conversation_reindex_debt
        (ctm_session_id, phase, dirty, reason, recorded_at, updated_at)
      VALUES (?, 'waiting_backfill', 1, 'byte-backfill-gap', datetime('now'), datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        phase='waiting_backfill', dirty=1, reason='byte-backfill-gap', updated_at=datetime('now')
    `).run(info.ctmSessionId);
  }
  return true;
}

// Parse a file tail into ingest-shaped messages WITHOUT touching the database. Byte-for-byte
// the same read + line handling + messagesFromEntry projection as ingestJsonlFile's inline
// parse (same createCodexUserDeduper state seeding), so applying the result via
// ingestJsonlFile({ preParsed }) is write-identical to a direct ingest from the same cursor.
// The pipeline itself lives in lib/conversation-import/transcript-tail-parser.js. This
// entry binds the ACTUAL dependencies once (lazily: the state bindings are filled after the parts
// load), so the call shape, metric accounting and deadline/seed/cancel + strict-proof semantics
// are exactly what they were.
let _tailParser = null;
function parseTranscriptTail(options = {}) {
  if (!_tailParser) {
    _tailParser = require('../../conversation-import/transcript-tail-parser').createTailParser({
      path, transcriptSource: S.transcriptSource, createImportMetrics: S.createImportMetrics,
      normalizeProvider: ensureTranscript.normalizeProvider, readCompleteLines: S.readCompleteLines,
      createCodexUserDeduper: S.createCodexUserDeduper, isSubagentTranscriptPath: ensureTranscript.isSubagentTranscriptPath,
      messagesFromEntry: applyCodex.messagesFromEntry, boundParsedMessage: S.boundParsedMessage,
      projectProviderLines: S.projectProviderLines,
    });
  }
  return _tailParser(options);
}

function _conversationV2Enabled(db) {
  // Legacy parser suites opt out only inside Node's test harness. A running CTM
  // always uses v2 when its schema is present; CTM_CONVERSATION_V2_TRANSCRIPT_INGEST=0
  // is no longer a production rollback switch after the legacy row store retired.
  if (process.env.NODE_TEST_CONTEXT
      && process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST !== '1') return false;
  try {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2'",
    ).get();
  } catch {
    return false;
  }
}

function _safeCompleteLineOffset(read, startOffset) {
  const nextOffset = Math.max(startOffset, Number(read?.nextOffset || startOffset));
  const partialBytes = Buffer.byteLength(String(read?.partialLine || ''), 'utf8');
  return Math.max(startOffset, nextOffset - partialBytes);
}

// Ownership is by POSITION. The ingest lane hands the adapter every
// human prompt already stored for the session, sorted by position_key, so a
// slice that opens mid-turn -- or a subagent transcript ingested after a later
// prompt landed -- files each item under the prompt that precedes it, not the
// session's newest prompt. Absent the list, items open a visible setup group.
function _storedHumanTurns(db, ctmSessionId) {
  try {
    return db.prepare(`
      SELECT i.turn_id AS turnId, p.position_key AS positionKey
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND i.kind='user_prompt' AND i.provenance='human'
       ORDER BY p.position_key
    `).all(String(ctmSessionId || ''));
  } catch (error) {
    // NARROW. The only expected failure here is a store that
    // has not reached v25 on this handle yet: no provenance column, or no table
    // at all. Then no owners is the honest answer and items open a setup group,
    // exactly as before. Anything else -- SQLITE_BUSY, a corrupt page -- would
    // otherwise be swallowed into a silent 'setup' group that looks like a
    // legitimate read, so it is reported and rethrown.
    if (!_hasProvenanceColumn(db)) {
      /* expected: store not yet migrated on this handle */
      return [];
    }
    console.error('[transcript-store] stored-human-turns lookup failed for session '
      + `${String(ctmSessionId || '')}: ${error && error.message}`);
    throw error;
  }
}

// `PRAGMA table_info` on a missing table returns an empty list rather than
// throwing, so this answers both "no column" and "no table" without a second
// failure mode of its own.
function _hasProvenanceColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(conversation_text_items_v2)').all()
      .some((column) => column && column.name === 'provenance');
  } catch {
    /* expected: the probe itself cannot be trusted on a broken handle */
    return false;
  }
}

// The two THIN seams into lib/prompt-origin-ingest.js (which owns the algorithm, the item
// recipe and the fixed reason vocabulary — see its header). Kept deliberately small so this
// size-frozen file carries integration only.
//
/**
 * The thin exported entry the db-owner worker's `recordPromptOrigin` op calls
 * AFTER its core transaction commits, to reconcile a journal row that landed after its transcript was
 * already ingested (a physical ACK that preceded the journal write). It writes only through the
 * canonical store API, in ONE existing firehose transaction, never re-ingests text and never advances
 * the cursor. Its answer is a bounded diagnostic and is never a reason to fail prompt delivery.
 */
function reconcileRecordedPromptOrigin({ firehoseDb, coreDb, origin } = {}) {
  return S._reconcileForRecordedOrigin({
    firehoseDb,
    coreDb,
    origin,
    parseTail: parseTranscriptTail,
    maxProofBytes: S.DEFAULT_INITIAL_TAIL_BYTES,
    getCursor: S.getConversationCursorV2,
    commitBatch: S.commitConversationBatchV2,
    loadStoredHumanTurns: () => _storedHumanTurns(firehoseDb, origin && origin.ctm_session_id),
  });
}

// The context ONE combined preparation call needs — the actual handles, the
// canonical root/provider lifetime, the source identity and its derived id/fingerprint, the actual
// committed boundary, the proof bound, and the stored-human-turn list (loaded once). The binding it
// produces rides the SAME conversationBatch; canonical item errors propagate, only the proof half
// degrades to no new authority.
function _sourceOriginContext(args) {
  return {
    ...args,
    parseTail: parseTranscriptTail,
    maxProofBytes: S.DEFAULT_INITIAL_TAIL_BYTES,
    loadStoredHumanTurns: () => _storedHumanTurns(args.db, args.ctmSessionId),
  };
}

/**
 * The v2 lane's parse request. The lane stores no tool row, so the parse harvests the artifact
 * references the dropped rows named; gated on the same flag as the write, so an off ledger costs nothing.
 */
function _parseTailWithArtifactRefs({ filePath, provider, fromOffset, maxBytes, seedBytes, deadline, shouldCancel }) {
  return parseTranscriptTail({
    filePath,
    provider,
    fromOffset,
    fromPartialLine: '',
    maxBytes,
    deadline, seedBytes,
    shouldCancel,
    collectArtifactRefs: sessionArtifactsEnabled(),
  });
}

/**
 * `rowOrdinal` is ingest-only bookkeeping — the durable item schema refuses unknown fields
 * (`admitDurableText` answers `unknown_durable_field`) — so it is read off here and dropped before the
 * batch is built, and kept as the artifact ledger's row-position key. The batch therefore carries
 * byte-identical items to the shape before `rowOrdinal` was added.
 */
function _splitArtifactItems(items) {
  const artifactItems = [];
  const batchItems = items.map((item) => {
    if (item && Number.isFinite(Number(item.rowOrdinal))) {
      artifactItems.push({ rowOrdinal: Number(item.rowOrdinal), turnId: item.turnId, text: item.text, kind: item.kind, provenance: item.provenance });
      const { rowOrdinal, ...rest } = item;
      return rest;
    }
    return item;
  });
  return { batchItems, artifactItems };
}

/**
 * The batch commit, with the refs its DROPPED tool rows named filed INSIDE the same cursor-guard
 * transaction — a batch that lands its items and its artifacts commits them together, and a batch that
 * never happened cannot leave a ledger entry behind. Each ref is attributed to the turn of the nearest
 * kept row.
 */
function _artifactAwareCommit({ sessionId, items, refs, atMs }) {
  return (conn, batch) => {
    const result = S.commitConversationBatchV2(conn, batch);
    recordToolRowRefs(conn, { sessionId, items, refs, atMs });
    return result;
  };
}

/**
 * Clean-room transcript ingress used by initialized production databases.
 *
 * Raw JSONL is an upstream provider concern. This path parses it in memory,
 * admits only durable text, and persists no event body, partial line, tool data,
 * reasoning block, provider envelope, or arbitrary metadata. transcript_files
 * remains a narrow control-plane cursor so existing schedulers can discover and
 * resume sources while migration retires the legacy content tables.
 */
function _ingestJsonlFileV2(db, options = {}) {
  const startedAt = Date.now();
  const filePath = path.resolve(String(options.filePath || ''));
  const stat = S.transcriptSource.statTranscriptOrThrowSync(filePath, { db });
  const provider = ensureTranscript.normalizeProvider(options.provider, filePath);
  const requestedAdapterKindV2 = S.providerAdapterKind(provider);
  // This function IS the jsonl compound-log/append-log ingest lane. Previously,
  // the two-way ternary accidentally rejected every non-claude/codex provider
  // (wrong reason, right outcome for memda/claude-desktop/cursor/opencode). Now
  // that providerAdapterKind() derives each provider's REAL adapter,
  // historySourceSupport(provider, providerAdapterKind(provider)) is trivially
  // true for ANY provider with ANY registered adapter — it would happily accept
  // a memda file here and try to parse memda's structured-projection JSON as a
  // compound-log/append-log record. isLogAdapterProvider() re-establishes the
  // lane boundary explicitly: only claude/codex belong in this function at all;
  // the belt/primary filters are the normal way a file never reaches this
  // point, but this gate is what makes that filtering NOT load-bearing for
  // correctness (belt AND suspenders).
  const support = S.isLogAdapterProvider(provider)
    ? S.historySourceSupport(provider, requestedAdapterKindV2)
    : { supported: false, status: 'history_source_unsupported' };
  if (!support.supported) {
    // Include the requested adapterKind so the message pinpoints which
    // adapter was rejected, not just which provider.
    const error = new Error(`conversation history source is unsupported: ${provider}/${requestedAdapterKindV2}`);
    error.code = 'CTM_HISTORY_SOURCE_UNSUPPORTED';
    error.status = support.status;
    throw error;
  }
  const agentSessionId = String(
    options.agentSessionId || path.basename(filePath).replace(/\.jsonl(\.bak)?$/, ''),
  ).trim();
  if (!agentSessionId) throw new Error('agentSessionId is required');
  const ownerCtmSessionId = resolveOwningCtmSessionId(db, agentSessionId, options.coreDb);
  const ctmSessionId = ownerCtmSessionId || String(options.ctmSessionId || agentSessionId).trim();
  const sourceId = S.transcriptCursorSourceId(provider, agentSessionId, filePath);
  // Adopt a first-import-race partition BEFORE the cursor read, so the lookup below finds no
  // row and the replay starts at byte 0 under the owner key (owner rows: kernel replay is a no-op).
  const adoption = (ownerCtmSessionId && ownerCtmSessionId !== agentSessionId)
    ? S.adoptSelfLinkedConversationPartition(db, { agentSessionId, ownerCtmSessionId, provider, reason: 'ingest' })
    : null;
  const durableProvider = provider === 'codex' ? 'openai' : provider;
  const sourceFingerprint = S._v2SourceFingerprint(durableProvider, sourceId, stat); S.seedBakTranscriptFileCursor(db, { filePath, stat });
  const guardStart = S.prepareCursorGuardStart(db, { filePath, stat, agentSessionId, ctmSessionId, provider,
    parserVersion: PARSER_VERSION, metrics: options.metrics, deadline: options.deadline });
  const { row: sourceCursorRow, resetReason: forceResetReason } = guardStart;
  const legacyResolution = S.resolveStartCursor(sourceCursorRow, stat, PARSER_VERSION, {
    filePath, metrics: options.metrics, deadline: options.deadline,
  });
  if (forceResetReason) Object.assign(legacyResolution, { offset: 0, partialLine: '', resetReason: forceResetReason });
  if (legacyResolution.deferred) return { status: 'deferred', deferredReason: legacyResolution.deferredReason, metrics: { deferredPrefixGuard: 1 } };
  const byteRange = options.byteRange && typeof options.byteRange === 'object'
    ? options.byteRange : null;

  if (!byteRange) S.seedBakCursorFromBase(db, { provider: durableProvider, sourceId, filePath, stat, getCursor: S.getConversationCursorV2, commit: S.commitConversationBatchV2, fingerprintFor: (id, st) => S._v2SourceFingerprint(durableProvider, id, st) });
  const priorCursor = S.getConversationCursorV2(db, { sourceId, provider: durableProvider });
  // An anchor verified at exactly the stored offset proves the prefix is continuous, so a
  // fingerprint-recipe change (dropping dev) is not a reset; the next commit stores the new one.
  const sameGeneration = !forceResetReason && !legacyResolution.resetReason
    && (priorCursor?.sourceFingerprint === sourceFingerprint
      || (legacyResolution.anchorVerified === true
        && Number(legacyResolution.offset) === Number(priorCursor?.byteOffset)))
    && Number(priorCursor.parserVersion) === PARSER_VERSION
    && Number(priorCursor.byteOffset) <= Number(stat.size || 0);
  // Name the real reason. resolveStartCursor's identity resets (anchor mismatch, shrink,
  // parser) are the truthful label; a cold scan keeps the historical 'v2-source-generation'.
  const resolvedResetReason = legacyResolution.resetReason && legacyResolution.resetReason !== 'cold-full'
    ? legacyResolution.resetReason : '';
  let cursor = {
    offset: sameGeneration ? Number(priorCursor.byteOffset) : 0,
    partialLine: '',
    trimLeadingPartial: false,
    resetReason: forceResetReason || resolvedResetReason
      || (adoption?.adopted ? 'self-link-adopt' : (sameGeneration ? '' : 'v2-source-generation')),
  };
  // A reset implies a prior cursor — a first import is not a reset — so
  // only that case is recorded once, becoming a stats row + rate-limited warn instead of an
  // invisible stall. (A cold start therefore writes nothing.)
  if (!byteRange && priorCursor && cursor.offset === 0 && cursor.resetReason) {
    _recordCursorReset(db, { sourceId, ctmSessionId, filePath, oldOffset: Number(priorCursor?.byteOffset || 0), fileSize: stat.size, reason: cursor.resetReason });
  }
  let readCeiling = Number(stat.size || 0);
  if (byteRange) {
    cursor = {
      offset: Math.max(0, Number(
        byteRange.next_offset ?? byteRange.nextOffset ?? byteRange.start_offset ?? 0,
      )),
      partialLine: '',
      trimLeadingPartial: false,
      resetReason: '',
    };
    readCeiling = Math.min(readCeiling, Math.max(cursor.offset, Number(
      byteRange.end_offset ?? byteRange.endOffset ?? readCeiling,
    )));
  } else {
    cursor = S.planTailFirstRecovery(tailFirstRecoveryOptions(cursor, stat.size, options));
    if (cursor.backfillRange) {
      const alignedOffset = S.alignToNextRecordBoundary(filePath, cursor.offset, stat.size);
      cursor.offset = alignedOffset;
      cursor.trimLeadingPartial = false;
      cursor.backfillRange.endOffset = alignedOffset;
      _recordByteBackfillRange(db, {
        filePath,
        sourceId,
        ctmSessionId,
        agentSessionId,
        provider,
        ...cursor.backfillRange,
        resetReason: cursor.resetReason,
      });
    }
  }
  const startOffset = cursor.offset;

  const preParsed = options.preParsed || null;
  const refuse = (why) => ({
    inserted: 0, sessionRowsInserted: 0, parsed: 0, bytesRead: 0, offset: startOffset,
    partialLine: '', refused: why, ctmSessionId, agentSessionId, fileSize: stat.size,
  });
  if (preParsed && (Number(preParsed.fromOffset || 0) !== startOffset
      || String(preParsed.fromPartialLine || '') !== '')) return refuse('cursor-moved');
  if (preParsed && Number(stat.size || 0) < Number(preParsed.fileSize || 0)) return refuse('file-shrank');

  const configuredMax = Math.max(1, Number(options.maxBytes || S.DEFAULT_INITIAL_TAIL_BYTES));
  const maxBytes = Math.min(Math.max(0, readCeiling - startOffset), configuredMax);
  // A CTM-seeded prefix is already stored (lib/resume-lineage.js): looked up once per file.
  const seedBytes = preParsed ? 0 : (S.seedSkipFor(db, filePath)?.seedBytes || 0);
  let parsed = preParsed || _parseTailWithArtifactRefs({
    filePath, provider, fromOffset: startOffset, maxBytes, seedBytes,
    deadline: options.deadline, shouldCancel: options.shouldCancel,
  });
  let completeOffset = Math.min(
    readCeiling,
    _safeCompleteLineOffset(parsed.read, startOffset),
  );
  let oversizedNonRetainedRecordsSkipped = 0;
  let oversizedBoundaryBytesRead = 0;
  if (completeOffset === startOffset && completeOffset < readCeiling) {
    // A pre-parsed delta was cut by ITS producer's window, not ours: refuse so the reconciler
    // retries with this ingest's own window (a skip decided on the wrong window loses the line).
    if (preParsed) return refuse('window-too-small');
    const proven = ensureTranscript.isProvenNonRetainedOversizedRecord(provider, parsed.read?.partialLine);
    const oversized = S.resolveOversizedLine({
      filePath, startOffset, readCeiling, scanStart: Number(parsed.read?.nextOffset || startOffset),
      windowSaturated: proven || startOffset + maxBytes < readCeiling, skipOnly: proven,
      metrics: parsed.metrics, deadline: options.deadline, shouldCancel: options.shouldCancel,
      parseTail: (window) => parseTranscriptTail({
        filePath, provider, ...window, seedBytes, deadline: options.deadline, shouldCancel: options.shouldCancel,
      }),
      recordDiagnostic: (reason, offset) => _recordCursorReset(db, {
        sourceId, ctmSessionId, filePath, oldOffset: offset, fileSize: stat.size, reason,
      }),
    });
    if (oversized.parsed) parsed = oversized.parsed;
    completeOffset = oversized.nextOffset;
    oversizedNonRetainedRecordsSkipped = oversized.skipped ? 1 : 0;
    oversizedBoundaryBytesRead = oversized.bytesRead;
  }
  const messages = (Array.isArray(parsed.messages) ? parsed.messages : []).map((message, index) => ({
    ...message,
    sourceSeq: Number(message.byteStart ?? (startOffset + index)),
  }));
  const { items, originBindings } = S._prepareSourceItemsAndOrigins(messages, _sourceOriginContext({
    db, coreDb: options.coreDb, ctmSessionId, providerSessionId: agentSessionId, provider,
    filePath, sourceId, sourceFingerprint, completeOffset,
  }));
  // The batch items, plus the ledger's row positions, read off the same items (see the helper).
  const { batchItems, artifactItems } = _splitArtifactItems(items);
  const primaryCursorOffset = byteRange && priorCursor
    ? Number(priorCursor.byteOffset)
    : completeOffset;
  const cursorGuardResult = S.prepareCursorGuardCommit(db, {
    filePath, offset: primaryCursorOffset, metrics: options.metrics,
  });
  const commitCursorGuard = cursorGuardResult.guard;
  const conversationBatch = {
    items: batchItems,
    cursor: {
      sourceId,
      provider: durableProvider,
      sourceFingerprint,
      byteOffset: primaryCursorOffset,
      sourceSize: Number(stat.size || 0),
      parserVersion: PARSER_VERSION,
    },
    ...(originBindings ? { originBindings } : {}),
  };
  const committed = S.commitConversationBatchAndTranscriptCursor(db, {
    // The refs the parse harvested from the tool rows it dropped (a preParsed window carries them
    // too — the read-pool worker parsed with the same collector), filed by the artifact-aware commit.
    commitBatch: _artifactAwareCommit({ sessionId: ctmSessionId, items: artifactItems, refs: (preParsed || parsed).artifactRefs || [], atMs: Number(stat.mtimeMs) || 0 }),
    batch: conversationBatch, guard: commitCursorGuard,
    filePath, sourceId, sourceFingerprint, stat, offset: primaryCursorOffset,
    agentSessionId, ctmSessionId, provider, parserVersion: PARSER_VERSION,
  });
  if (byteRange) {
    if (completeOffset >= readCeiling) {
      db.prepare('DELETE FROM transcript_byte_backfill_ranges WHERE jsonl_path=?')
        .run(filePath);
    } else {
      db.prepare(`
        UPDATE transcript_byte_backfill_ranges
           SET next_offset=?, partial_line='', status='pending', last_error='', updated_at=datetime('now')
         WHERE jsonl_path=? AND next_offset IS NOT ?
      `).run(completeOffset, filePath, completeOffset);
    }
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt);
  const allItemsInserted = committed.inserted === items.length;
  const lastInsertedUserOrdinal = allItemsInserted
    ? items.findLastIndex((item) => item.kind === 'user_prompt')
    : -1;
  return {
    // `inserted` is the yield signal the ingest cooldowns (lib/ingest-cooldown.js,
    // api-prompts.js _ingestCooldown) read: a slice that lands new or corrected v2
    // items is productive. Reporting 0 here (the retired legacy row count) made every
    // byte-bounded v2 slice look like a zero-yield read, armed the exponential
    // backoff, and left a partially imported transcript stalled until the file
    // changed (targeted-conversation-import.test.js, redrive convergence).
    inserted: Number(committed.inserted || 0) + Number(committed.corrected || 0),
    sessionRowsInserted: committed.contentChanges,
    sessionRowsNetInserted: committed.contentChanges,
    sessionRowsReconciled: committed.placementChanges,
    parsed: messages.length,
    bytesRead: Number(parsed.read?.bytesRead || 0) + oversizedBoundaryBytesRead,
    offset: completeOffset,
    partialLine: '',
    resetReason: cursor.resetReason,
    adoption: adoption?.adopted ? { adopted: true, reason: adoption.reason, cursorsDeleted: adoption.cursorsDeleted,
      rowsDeleted: Object.values(adoption.deleted || {}).reduce((a, b) => a + b, 0) } : null,
    byteBackfill: !!byteRange,
    backfillComplete: !!byteRange && completeOffset >= readCeiling,
    partial: completeOffset < readCeiling,
    cursorMoved: false,
    elapsedMs,
    messages,
    rowCursorDelta: {
      ctmSessionId,
      agentSessionId,
      insertedRows: committed.inserted,
      insertedSemanticRows: committed.inserted,
      insertedUserRows: committed.insertedUserPrompts,
      insertedAssistantRows: committed.insertedAssistantItems,
      maxInsertedRowId: committed.maxInsertedItemId,
      allItemsInserted,
      lastInsertedUserOrdinal,
      byteBackfill: !!byteRange,
      coldSource: !priorCursor,
    },
    ctmSessionId,
    agentSessionId,
    generation: 1,
    fileSize: stat.size,
    // The parsed window's agent-name signal (title records produce no rows).
    agentTitleSignals: (preParsed || parsed).agentTitleSignals || null,
    oversizedNonRetainedRecordsSkipped,
    metrics: {
      ...(parsed.metrics || {}),
      fullScanReason: cursor.resetReason || '',
      rowsCommitted: committed.contentChanges,
      totalMs: elapsedMs,
    },
    conversationV2: committed,
  };
}
exports.sourceRowHighWaterQuery = sourceRowHighWaterQuery;
exports.sourceRowHighWaterForFile = sourceRowHighWaterForFile;
exports.rekeyTranscriptCursorToNewPath = rekeyTranscriptCursorToNewPath;
exports.resolveOwningCtmSessionId = resolveOwningCtmSessionId;
exports.healSelfLinkedTranscriptRows = healSelfLinkedTranscriptRows;
exports.healSelfLinkedTranscriptKeys = healSelfLinkedTranscriptKeys;
exports.tailFirstRecoveryOptions = tailFirstRecoveryOptions;
exports.resolveTranscriptParseWindow = resolveTranscriptParseWindow;
exports.transcriptRowBackfillCursorFor = transcriptRowBackfillCursorFor;
exports.updateTranscriptRowBackfillCursor = updateTranscriptRowBackfillCursor;
exports._recordCursorReset = _recordCursorReset;
exports._recordByteBackfillRange = _recordByteBackfillRange;
exports.parseTranscriptTail = parseTranscriptTail;
exports.reconcileRecordedPromptOrigin = reconcileRecordedPromptOrigin;
exports._conversationV2Enabled = _conversationV2Enabled;
exports._safeCompleteLineOffset = _safeCompleteLineOffset;
exports._storedHumanTurns = _storedHumanTurns;
exports._hasProvenanceColumn = _hasProvenanceColumn;
exports._ingestJsonlFileV2 = _ingestJsonlFileV2;
