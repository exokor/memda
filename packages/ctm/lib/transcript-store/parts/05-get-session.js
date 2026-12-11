'use strict';
const S = require('../state');
const ensureTranscript = require('./01-ensure-transcript');
const applyCodex = require('./02-apply-codex');
const sourceRow = require('./03-source-row');
const ingestJsonl = require('./04-ingest-jsonl');
const path = require('path');
const BACKFILL_ELIGIBLE_SQL = "next_offset < end_offset AND (status = 'pending' OR (status = 'error' AND updated_at <= datetime('now','-10 minutes')))";
const BACKFILL_ELIGIBLE_SQL_R = "r.next_offset < r.end_offset AND (r.status = 'pending' OR (r.status = 'error' AND r.updated_at <= datetime('now','-10 minutes')))";
const _ROW_ORDER = `CASE WHEN timestamp IS NULL OR timestamp = '' THEN 1 ELSE 0 END, timestamp, agent_session_id, seq`;
const _ROW_COLS = `ctm_session_id, agent_session_id, provider, role, content AS text, timestamp, seq, jsonl_path, byte_start, byte_end, metadata_json, turn_ordinal`;



function _publishRowCursorSnapshots(db, sourceIds) {
  try {
    const registry = require('../../row-cursor-registry');
    const ids = [...new Set((sourceIds || []).map((value) => String(value || '').trim()).filter(Boolean))];
    if (ids.length > 0) registry.publishMany(registry.loadSnapshots(db, {
      sourceIds: ids,
      skipCoverageProof: true,
    }));
  } catch (error) {
    console.warn(`[transcript-store] cursor snapshot publication failed: ${error.message}`);
  }
}


function _publishTranscriptIngestCursor(db, args) {
  if (sourceRow._conversationV2Enabled(db)) {
    return require('../../transcript-v2-cursor-publication')
      .publishTranscriptIngestCursorV2(db, args);
  }
  return require('../../legacy-transcript-cursor-publication')
    .publishLegacyTranscriptIngestCursor(db, args);
}


// A zero-byte catch-up import (nothing new to ingest) still owes a SEEDED cursor
// (the boot registry seed's `publicationKind: 'seed'`) a correction -- only a real
// ingest via `_publishTranscriptIngestCursor` recomputes byte truth, so an idle
// session's phantom seed lag (e.g. a stale `agent_sessions.file_size` floor recorded
// for a superseded/renamed path) would otherwise persist forever across a restart. Reuses the
// SAME `computeSourceCursorTruth` the seed and a real ingest use, so this can never
// disagree with either.
function reconcileSeededCursor(db, { ctmSessionId, agentSessionId, coreDb } = {}) {
  if (!sourceRow._conversationV2Enabled(db) && !applyCodex.hasSessionMessageRows(db)) return;
  try {
    const registry = require('../../row-cursor-registry');
    const ownerId = String(ctmSessionId || '').trim();
    const sourceId = String(agentSessionId || '').trim();
    if (!ownerId || !sourceId) return;
    const publishedAt = Date.now();
    const truth = registry.computeSourceCursorTruth(db, sourceId, { coreDb, ownerId }); if (truth?.available === false) return;
    const sourcePatch = {
      ctmSessionId: ownerId,
      jsonlSize: truth.jsonlSize,
      jsonlMtimeMs: truth.jsonlMtimeMs,
      cursorOffset: truth.cursorOffset,
      backfillLagBytes: truth.backfillLagBytes,
      parserVersion: truth.parserVersion,
      maxByteEnd: truth.maxByteEnd,
      publishedAt,
      publicationKind: 'ingest',
    };
    if (sourceId === ownerId) registry.publish(ownerId, sourcePatch);
    else {
      registry.publish(ownerId, { ctmSessionId: ownerId, publishedAt, publicationKind: 'ingest' });
      registry.publish(sourceId, sourcePatch);
    }
  } catch (error) {
    console.warn(`[transcript-store] seeded cursor reconciliation failed: ${error.message}`);
  }
}

function ingestJsonlFile(db, options = {}) {
  const result = ingestJsonl._ingestJsonlFile(db, options);
  const filePath = path.resolve(String(options.filePath || ''));
  const agentSessionId = String(
    options.agentSessionId || path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '')
  ).trim();
  const ownerCtmSessionId = sourceRow.resolveOwningCtmSessionId(db, agentSessionId, options.coreDb)
    || String(options.ctmSessionId || agentSessionId).trim();
  _publishTranscriptIngestCursor(db, {
    ctmSessionId: ownerCtmSessionId,
    agentSessionId,
    result,
    coreDb: options.coreDb,
  });
  // The single choke point for every ingest (event delta, targeted
  // import, v13 migration) — apply the agent's own name to its CTM row. Gated on the provider
  // declaring it reads ai-titles; a refused delta applied nothing, so it has no signal to apply.
  // The caller publishes the outcome (titleApply) on the main thread.
  if (result && !result.refused && result.agentTitleSignals && ownerCtmSessionId
      && S.getAgentCapabilities(ensureTranscript.normalizeProvider(options.provider, filePath)).titleSpec?.readsAiTitle) {
    result.titleApply = S.applyAgentTitleSignals(options.coreDb || db, {
      ctmSessionId: ownerCtmSessionId,
      provider: ensureTranscript.normalizeProvider(options.provider, filePath),
      ...result.agentTitleSignals,
    });
  }
  return result;
}
function dryRunTranscriptByteBackfill(db, options = {}) {
  if (!db) throw new Error('db is required');
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const requested = String(options.ctmSessionId || '').trim();
  const range = requested
    ? db.prepare(`SELECT * FROM transcript_byte_backfill_ranges
        WHERE ctm_session_id=? AND status IN ('pending','error') AND next_offset < end_offset
        ORDER BY updated_at, jsonl_path LIMIT 1`).get(requested)
    : db.prepare(`SELECT * FROM transcript_byte_backfill_ranges
        WHERE status IN ('pending','error') AND next_offset < end_offset
        ORDER BY updated_at, jsonl_path LIMIT 1`).get();
  if (!range) return { found: false, wouldInsert: 0, wouldIgnore: 0, wouldReconcile: 0 };
  const rollback = Object.assign(new Error('conversation backfill dry-run rollback'), {
    code: 'CTM_BACKFILL_DRY_RUN_ROLLBACK',
  });
  let result = null;
  const run = db.transaction(() => {
    result = ingestJsonl._ingestJsonlFile(db, {
      filePath: range.jsonl_path,
      agentSessionId: range.agent_session_id,
      ctmSessionId: range.ctm_session_id,
      provider: range.provider,
      byteRange: range,
      maxBytes: Math.max(64 * 1024, Number(options.maxBytes || 2 * 1024 * 1024)),
      ingestBudgetMs: Math.max(10, Number(options.budgetMs || 200)),
      ingestChunkSize: Math.max(5, Number(options.ingestChunkSize || 500)),
      // Forward the caller's deadline/shouldCancel into the single
      // _ingestJsonlFile call so a large range can't wedge past its worker-task deadline.
      deadline: options.deadline,
      shouldCancel: options.shouldCancel,
    });
    throw rollback;
  });
  try {
    if (typeof run.immediate === 'function') run.immediate();
    else run();
  } catch (error) {
    if (error !== rollback) throw error;
  }
  const parsed = Math.max(0, Number(result?.parsed || 0));
  const wouldInsert = Math.max(0, Number(result?.sessionRowsNetInserted || 0));
  const wouldReconcile = Math.max(0, Number(result?.sessionRowsReconciled || 0));
  return {
    found: true,
    ctmSessionId: range.ctm_session_id,
    jsonlPath: range.jsonl_path,
    parsed,
    wouldInsert,
    wouldReconcile,
    wouldIgnore: Math.max(0, parsed - wouldInsert - wouldReconcile),
    bytesRead: Math.max(0, Number(result?.bytesRead || 0)),
  };
}

function drainTranscriptByteBackfill(db, options = {}) {
  if (!db) throw new Error('db is required');
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (options.shouldYieldToUrgent?.() || options.shouldYieldToPending?.()) {
    const remaining = Number(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ${BACKFILL_ELIGIBLE_SQL}`).get()?.n || 0);
    return { hasMore: remaining > 0, remaining, rowsCommitted: 0, yielded: true };
  }
  const jsonlPathFilter = options.jsonlPath ? path.resolve(String(options.jsonlPath)) : null;
  const focus = String(options.prioritizeCtmSessionId || '').trim();
  let range = null;
  if (jsonlPathFilter) {
    // Targeted (session-open) drain: the user has this session open right now, so the full
    // backlog ingests at full priority (see module comment).
    range = db.prepare(`
      SELECT * FROM transcript_byte_backfill_ranges
       WHERE ${BACKFILL_ELIGIBLE_SQL} AND jsonl_path = ?
       ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, updated_at
       LIMIT 1
    `).get(jsonlPathFilter);
  } else {
    // Claim order: focused session, pending before error, hottest file, then smaller and older.
    range = db.prepare(`
      SELECT r.* FROM transcript_byte_backfill_ranges r
      LEFT JOIN transcript_files tf ON tf.jsonl_path = r.jsonl_path
       WHERE ${BACKFILL_ELIGIBLE_SQL_R}
       ORDER BY CASE WHEN ? != '' AND r.ctm_session_id = ? THEN 0 ELSE 1 END,
                CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,
                COALESCE(tf.mtime_ms, 0) DESC,
                CAST((r.end_offset - r.next_offset) / ${64 * 1024 * 1024} AS INTEGER),
                r.updated_at,
                (r.end_offset - r.next_offset),
                r.jsonl_path
       LIMIT 1
    `).get(focus, focus) || null;
  }
  if (!range) {
    const remaining = Number(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ${BACKFILL_ELIGIBLE_SQL}`).get()?.n || 0);
    // hasMore MUST be false here when nothing is eligible: the coop scheduler re-wakes immediately
    // on hasMore (scheduler.wake sets nextEligibleAt=now, no debounce), so "remaining>0 but nothing
    // eligible THIS tick" would hot-loop the sweep. A targeted `jsonlPath` caller has the same
    // shape: it breaks on !hasMore, and a global remaining count would keep it spinning after its
    // own path's range is done. Ineligible work is picked back up by the job's normal interval,
    // not by redrive.
    return { hasMore: false, remaining, rowsCommitted: 0 };
  }
  let result;
  // A source the resolver cannot find (not plain, not archived) can never drain; park it terminally.
  if (!S.transcriptSource.statTranscriptSync(range.jsonl_path, { db }).exists) {
    db.prepare(`UPDATE transcript_byte_backfill_ranges
       SET status='missing', last_error='source-missing', updated_at=datetime('now') WHERE jsonl_path=?`)
      .run(range.jsonl_path);
    console.warn(`[byte-backfill] source missing; range parked path=${range.jsonl_path} remaining=${Math.max(0, Number(range.end_offset || 0) - Number(range.next_offset || 0))}`);
    result = { missing: range.jsonl_path, sessionRowsInserted: 0 };
  } else {
    try {
      result = ingestJsonlFile(db, {
        filePath: range.jsonl_path,
        agentSessionId: range.agent_session_id,
        ctmSessionId: range.ctm_session_id,
        provider: range.provider,
        coreDb: options.coreDb, // owner-session (agent_sessions) read routes to the core handle post-flip
        byteRange: range,
        maxBytes: Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(options.maxBytes || 2 * 1024 * 1024))),
        ingestBudgetMs: Math.max(10, Number(options.budgetMs || 200)),
        ingestChunkSize: Math.max(5, Number(options.ingestChunkSize || 500)),
        // Forward the caller's deadline/shouldCancel into the single
        // ingestJsonlFile call so a large range can't wedge past its worker-task deadline.
        deadline: options.deadline,
        shouldCancel: options.shouldCancel,
        shouldYieldToUrgent: options.shouldYieldToUrgent,
        shouldYieldToPending: options.shouldYieldToPending,
      });
    } catch (error) {
      db.prepare(`UPDATE transcript_byte_backfill_ranges
        SET status='error', last_error=?, updated_at=datetime('now') WHERE jsonl_path=?`)
        .run(String(error.message || error).slice(0, 500), range.jsonl_path);
      result = { error: String(error.message || error), sessionRowsInserted: 0 };
    }
  }
  const drainedBytes = Math.max(0, Number(result.offset || range.next_offset) - Number(range.next_offset || 0));
  if (options.recordRecoveryProgress === true) {
    const nowMs = typeof options.now === 'function' ? Number(options.now()) : Date.now();
    if (drainedBytes > 0) {
      const previous = db.prepare(`SELECT * FROM conversation_recovery_progress
        WHERE job_name='conversation-byte-backfill'`).get();
      const elapsedMs = Math.max(1, previous
        ? nowMs - Number(previous.last_observed_at_ms || previous.last_progress_at_ms || nowMs)
        : Number(result.elapsedMs || result.metrics?.totalMs || 1));
      const sampleBps = (drainedBytes * 1000) / elapsedMs;
      const previousRate = Math.max(0, Number(previous?.ewma_bps || 0));
      const ewmaBps = previousRate > 0 ? (previousRate * 0.75) + (sampleBps * 0.25) : sampleBps;
      db.prepare(`INSERT INTO conversation_recovery_progress
        (job_name, total_bytes, ewma_bps, last_progress_at_ms, last_observed_at_ms, updated_at)
        VALUES ('conversation-byte-backfill', ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(job_name) DO UPDATE SET
          total_bytes=conversation_recovery_progress.total_bytes+excluded.total_bytes,
          ewma_bps=excluded.ewma_bps,
          last_progress_at_ms=excluded.last_progress_at_ms,
          last_observed_at_ms=excluded.last_observed_at_ms,
          updated_at=datetime('now')`).run(drainedBytes, ewmaBps, nowMs, nowMs);
    } else {
      db.prepare(`UPDATE conversation_recovery_progress SET last_observed_at_ms=?, updated_at=datetime('now')
        WHERE job_name='conversation-byte-backfill'`).run(nowMs);
    }
  }
  const current = db.prepare('SELECT * FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(range.jsonl_path);
  const currentOffset = Number(current?.next_offset ?? result.offset ?? range.next_offset);
  const currentStatus = current?.status || (result.backfillComplete ? 'done' : (result.error ? 'error' : range.status));
  const logEveryBytes = Math.max(1, Number(options.logEveryBytes || 64 * 1024 * 1024));
  const lastLoggedOffset = Number(range.last_logged_offset || range.start_offset || 0);
  const lastLoggedStatus = String(range.last_logged_status || '');
  if (currentOffset - lastLoggedOffset >= logEveryBytes || currentStatus !== lastLoggedStatus) {
    const progress = db.prepare(`SELECT ewma_bps FROM conversation_recovery_progress
      WHERE job_name='conversation-byte-backfill'`).get();
    const rate = Math.max(0, Number(progress?.ewma_bps || 0));
    const lag = Math.max(0, Number(range.end_offset || 0) - currentOffset);
    const logger = typeof options.logger === 'function' ? options.logger : console.log;
    logger(`[byte-backfill] ${range.jsonl_path} ${Math.round(currentOffset / 1048576)}/${Math.round(Number(range.end_offset || 0) / 1048576)}MB (${Math.round(rate)} B/s, eta=${rate > 0 ? Math.ceil(lag / rate) : 'unknown'})`);
    if (current) {
      db.prepare(`UPDATE transcript_byte_backfill_ranges
        SET last_logged_offset=?, last_logged_status=? WHERE jsonl_path=?`)
        .run(currentOffset, currentStatus, range.jsonl_path);
    }
  }
  const remaining = Number(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
    WHERE ${BACKFILL_ELIGIBLE_SQL}`).get()?.n || 0);
  return {
    ...result,
    hasMore: remaining > 0,
    remaining,
    items: drainedBytes,
    rowsCommitted: Number(result.sessionRowsInserted || 0),
  };
}

function ftsSearchTranscriptEvents(db, query, limit = 50, options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  if (!ensureTranscript.hasTranscriptEventsFts(db)) return [];
  try {
    const { expandQueryFuzzy } = require('../../../fuzzy-utils');
    const { ftsQuery, expansions } = expandQueryFuzzy(query, options);
    if (!ftsQuery) return [];
    return db.prepare(`
      SELECT
        e.id,
        e.ctm_session_id,
        e.agent_session_id,
        e.provider,
        e.role,
        e.timestamp,
        e.created_at,
        e.content,
        e.jsonl_path,
        f.size AS file_size,
        highlight(transcript_events_fts, 0, '<mark>', '</mark>') AS h_content
      FROM transcript_events_fts fts
      JOIN transcript_events e ON e.id = fts.rowid
      LEFT JOIN transcript_files f ON f.jsonl_path = e.jsonl_path
      WHERE transcript_events_fts MATCH ?
      ORDER BY fts.rank
      LIMIT ?
    `).all(ftsQuery, Math.max(1, Number(limit || 50))).map(row => ({
      ...row,
      h_content: row.h_content || row.content,
      session_id: row.ctm_session_id || row.agent_session_id,
      _fuzzyExpansions: expansions.length > 0 ? expansions : undefined,
    }));
  } catch (e) {
    if (!String(e.message || '').includes('no such table')) {
      console.error('[transcript-store] Transcript FTS search error:', e.message);
    }
    return [];
  }
}

function transcriptSourceIds(db, sessionId, extraIds = []) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const ids = new Set();
  const add = value => {
    const clean = String(value || '').trim();
    if (clean) ids.add(clean);
  };
  add(sessionId);
  for (const id of extraIds || []) add(id);
  try {
    const rows = db.prepare(
      'SELECT agent_session_id, ctm_session_id FROM transcript_files WHERE ctm_session_id = ? OR agent_session_id = ?'
    ).all(sessionId, sessionId);
    for (const row of rows) {
      add(row.agent_session_id);
      add(row.ctm_session_id);
    }
  } catch (error) {
    S.errorSink.report('transcript-owner-ids:read', error, { sessionId });
  }
  return [...ids];
}

// Local evidence CTM ingested this transcript on THIS host -- never throws
// (errorSink.report + null). jsonl_path first, else agent_session_id. Feeds resume-preflight's
// options.localTranscriptLedger.
function getLocalTranscriptLedger(db, { jsonlPath = '', resumeId = '' } = {}) {
  try {
    // A read path must never run DDL -- no ensureTranscriptTables here
    // (schema/migration ownership belongs to the writer). Plain sqlite_master existence check
    // instead, safe on a readonly handle; absent table -> null, same as before.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_files'").get()) return null;
    const byPath = String(jsonlPath || '').trim();
    const byId = String(resumeId || '').trim();
    let row = byPath && db.prepare('SELECT jsonl_path, size, mtime_ms FROM transcript_files WHERE jsonl_path = ?').get(byPath) || null;
    if ((!row || !(Number(row.size) > 0)) && byId) {
      row = db.prepare('SELECT jsonl_path, size, mtime_ms FROM transcript_files WHERE agent_session_id = ? ORDER BY updated_at DESC LIMIT 1').get(byId) || null;
    }
    if (!row || !(Number(row.size) > 0)) return null;
    return { size: Number(row.size) || 0, mtimeMs: Number(row.mtime_ms) || 0, jsonlPath: row.jsonl_path || '' };
  } catch (error) {
    S.errorSink.report('local-transcript-ledger:read', error, { jsonlPath, resumeId });
    return null;
  }
}

function loadTranscriptMessages(db, ids = [], options = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const cleanIds = [...new Set((ids || []).map(id => String(id || '').trim()).filter(Boolean))];
  if (!cleanIds.length) return [];
  const placeholders = cleanIds.map(() => '?').join(',');
  const maxRows = Number.isFinite(Number(options.maxRows))
    ? Math.max(1, Math.floor(Number(options.maxRows)))
    : null;
  const COLUMNS = 'ctm_session_id, agent_session_id, provider, role, content AS text, timestamp, seq, jsonl_path, metadata_json';
  const WHERE = `ctm_session_id IN (${placeholders}) OR agent_session_id IN (${placeholders})`;
  // No index can satisfy this ordering (the CASE expression, and the OR spans two columns), so
  // SQLite always sorts the matched set in a temp B-tree. Keep the exact ordering — it defines
  // the result — but see below for what we let it carry through that sort.
  const NEWEST_FIRST = `CASE WHEN timestamp IS NULL OR timestamp = '' THEN 1 ELSE 0 END,
       timestamp DESC, agent_session_id DESC, seq DESC`;
  const CHRONOLOGICAL = `CASE WHEN timestamp IS NULL OR timestamp = '' THEN 1 ELSE 0 END,
       timestamp, agent_session_id, seq`;

  if (!maxRows) {
    const sql = `SELECT ${COLUMNS} FROM transcript_events WHERE ${WHERE} ORDER BY ${CHRONOLOGICAL}`;
    return db.prepare(sql).all(...cleanIds, ...cleanIds)
      .map(ensureTranscript.loadedTranscriptMessageFromRow)
      .filter(Boolean);
  }

  // LATE ROW LOOKUP. The obvious form of this query — SELECT <columns> ... ORDER BY ... LIMIT ? —
  // makes the LIMIT a lie: SQLite sorts EVERY matching row, each dragging its full `content` blob,
  // through the temp B-tree and only then discards all but `maxRows`. This is the "bounded"
  // main-thread fallback (server.js `_loadTranscriptStoreMessagesForSession`), and on a large
  // session it is not bounded at all: a big session can hold tens of thousands of events and many
  // MB of content, so cold it faults in and sorts all of it — blocking the main loop for many
  // seconds, which can wedge the server and make the browser tab go "Page Unresponsive".
  // Sorting only the sort keys + rowid, then fetching content for just the `maxRows` winners,
  // returns a byte-identical result while touching O(maxRows) content instead of O(all rows).
  const sql = `SELECT ${COLUMNS}
      FROM transcript_events
     WHERE id IN (
       SELECT id FROM transcript_events
        WHERE ${WHERE}
        ORDER BY ${NEWEST_FIRST}
        LIMIT ?
     )
     ORDER BY ${CHRONOLOGICAL}`;
  return db.prepare(sql).all(...cleanIds, ...cleanIds, maxRows)
    .map(ensureTranscript.loadedTranscriptMessageFromRow)
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Phase 3: keyset/offset-paginated reads over transcript_events, so a session's
// conversation is served from per-message ROWS (≤ limit materialized) instead of
// JSON.parse-ing a multi-GB blob. Reproduces lib/message-pagination.js semantics
// (newest-first offset; chronological within a page) so the API/response shape and
// the renderer are unchanged. Page reads are O(limit) on the (ctm_session_id, seq)
// / (ctm_session_id, turn_ordinal) indexes — the blob-parse freeze is gone.
// ---------------------------------------------------------------------------

function _resolveSessionRowIds(db, ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  const seed = list.find(Boolean) || '';
  return transcriptSourceIds(db, seed, list);
}

// True only when the row store can serve this session: the migrated columns exist
// AND at least one row is present for the id set. Callers fall back to the legacy
// blob/JSONL ladder otherwise, so a half-migrated session never breaks.
function sessionMessagesRowsAvailable(db, ids) {
  try {
    ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
    const cols = db.prepare("PRAGMA table_info(transcript_events)").all().map(c => c.name);
    if (!cols.includes('turn_ordinal')) return false;
    const sids = _resolveSessionRowIds(db, ids);
    if (!sids.length) return false;
    const ph = sids.map(() => '?').join(',');
    const row = db.prepare(`SELECT 1 FROM transcript_events WHERE ctm_session_id IN (${ph}) OR agent_session_id IN (${ph}) LIMIT 1`).get(...sids, ...sids);
    if (!row) return false;
    // FRESHNESS GATE: the rows must be CAUGHT UP to every source file. Stat the LIVE file
    // (not transcript_files.size, which is itself only as fresh as the last ingest): if the
    // file has grown past the durable ingest cursor (offset), the rows are missing its recent
    // tail — serving them would show a stale conversation (caught on a giant Codex session whose
    // rows lagged the file by hours). When stale, return false so the caller uses
    // the legacy blob/JSONL path, which reads the live file and is always complete. 64KB
    // tolerates the trailing partial line; anything more is real lag.
    const files = db.prepare(
      `SELECT jsonl_path, offset FROM transcript_files WHERE ctm_session_id IN (${ph}) OR agent_session_id IN (${ph})`
    ).all(...sids, ...sids);
    if (!files.length) return false;
    for (const f of files) {
      const view = S.transcriptSource.statTranscriptSync(f.jsonl_path, { db });
      if (!view.exists) return false; // file gone (and not archived) → use legacy path
      if (view.size - Number(f.offset || 0) > 65536) return false;
    }
    return true;
  } catch { return false; }
}

function _whereIds(sids) {
  const ph = sids.map(() => '?').join(',');
  return { clause: `(ctm_session_id IN (${ph}) OR agent_session_id IN (${ph}))`, args: [...sids, ...sids] };
}

function countSessionMessages(db, ids) {
  const sids = _resolveSessionRowIds(db, ids);
  if (!sids.length) return 0;
  const w = _whereIds(sids);
  return Number(db.prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE ${w.clause}`).get(...w.args)?.c || 0);
}

// Newest-first offset (offset 0 = the most recent `limit`), chronological within the
// page — matches lib/message-pagination.js paginateMessages().
function getSessionMessagesPage(db, ids, { offset = 0, limit = 200 } = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const sids = _resolveSessionRowIds(db, ids);
  if (!sids.length) return { messages: [], total: 0, has_more: false, next_offset: Number(offset) || 0 };
  const w = _whereIds(sids);
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE ${w.clause}`).get(...w.args)?.c || 0);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  const off = Math.max(0, Number(offset) || 0);
  const start = Math.max(0, total - off - lim);
  const take = Math.max(0, Math.min(lim, total - off - start));
  const raw = take === 0 ? [] : db.prepare(
    `SELECT ${_ROW_COLS} FROM transcript_events WHERE ${w.clause} ORDER BY ${_ROW_ORDER} LIMIT ? OFFSET ?`
  ).all(...w.args, take, start);
  const messages = raw.map(ensureTranscript.loadedTranscriptMessageFromRow).filter(Boolean);
  return { messages, total, has_more: start > 0, next_offset: off + take, _rows: raw };
}

// Newest-first by turn (offset 0 = the most recent `limit` turns). Returns all rows
// belonging to the page's turns in chronological order — matches paginateMessageTurns().
function getSessionTurnsPage(db, ids, { offset = 0, limit = 50 } = {}) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const sids = _resolveSessionRowIds(db, ids);
  const empty = { messages: [], total: 0, has_more: false, next_offset: Number(offset) || 0, page_kind: 'turns', turn_count: 0 };
  if (!sids.length) return empty;
  const w = _whereIds(sids);
  const turns = db.prepare(`SELECT DISTINCT turn_ordinal FROM transcript_events WHERE ${w.clause} ORDER BY turn_ordinal`).all(...w.args).map(r => Number(r.turn_ordinal));
  const totalTurns = turns.length;
  const lim = Math.max(1, Math.min(1000, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const startIdx = Math.max(0, totalTurns - off - lim);
  const endIdx = Math.max(startIdx, totalTurns - off);
  const pageTurns = turns.slice(startIdx, endIdx);
  if (!pageTurns.length) return { ...empty, total: totalTurns, has_more: startIdx > 0 };
  const minT = pageTurns[0], maxT = pageTurns[pageTurns.length - 1];
  const raw = db.prepare(
    `SELECT ${_ROW_COLS} FROM transcript_events WHERE ${w.clause} AND turn_ordinal BETWEEN ? AND ? ORDER BY ${_ROW_ORDER}`
  ).all(...w.args, minT, maxT);
  const messages = raw.map(ensureTranscript.loadedTranscriptMessageFromRow).filter(Boolean);
  return {
    messages, total: totalTurns, has_more: startIdx > 0, next_offset: off + pageTurns.length,
    page_kind: 'turns', turn_count: pageTurns.length, first_turn_index: minT, last_turn_index: maxT, _rows: raw,
  };
}

// Phase 4 (existing-user backfill): enrich rows that were ingested BEFORE Phase 2 and
// therefore have turn_ordinal=0 / token_count=0. Walks one agent session's rows in order
// and assigns turn_ordinal (++ on each real user prompt) + a token estimate, in bounded
// UPDATE transactions. Idempotent: only runs for a session that has user rows but no turns
// yet (after it runs, MAX(turn_ordinal) > 0, so it never repeats). Returns rows updated.
function enrichTranscriptRowsForSession(db, agentSessionId) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  const aid = String(agentSessionId || '').trim();
  if (!aid) return 0;
  const stat = db.prepare(`SELECT MAX(turn_ordinal) AS maxTurn,
    SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS users
    FROM transcript_events WHERE agent_session_id = ?`).get(aid);
  if (!stat || Number(stat.maxTurn || 0) > 0 || Number(stat.users || 0) === 0) return 0;
  const rows = db.prepare('SELECT id, role, content FROM transcript_events WHERE agent_session_id = ? ORDER BY seq').all(aid);
  const upd = db.prepare('UPDATE transcript_events SET turn_ordinal = ?, token_count = ? WHERE id = ?');
  let turn = 0, n = 0;
  const tx = db.transaction((batch) => {
    for (const r of batch) {
      if (r.role === 'user') turn++;
      upd.run(turn, applyCodex.estimateRowTokens(r.content), r.id);
      n++;
    }
  });
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) tx(rows.slice(i, i + CHUNK));
  return n;
}

// Find agent sessions whose rows still need enrichment (have user rows, no turns yet),
// bounded — for a background sweep that migrates existing users without a big-bang.
function findUnenrichedSessions(db, limit = 25) {
  ensureTranscript.ensureTranscriptTables(db, { skipFtsBackfill: true });
  try {
    return db.prepare(`SELECT agent_session_id FROM transcript_events
      GROUP BY agent_session_id
      HAVING MAX(turn_ordinal) = 0 AND SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) > 0
      LIMIT ?`).all(Math.max(1, Math.min(500, Number(limit) || 25))).map(r => r.agent_session_id);
  } catch { return []; }
}

// Session token total from per-row estimates (no full-array rebuild).
function getSessionTokenSum(db, ids) {
  const sids = _resolveSessionRowIds(db, ids);
  if (!sids.length) return 0;
  const w = _whereIds(sids);
  return Number(db.prepare(`SELECT COALESCE(SUM(token_count), 0) AS t FROM transcript_events WHERE ${w.clause}`).get(...w.args)?.t || 0);
}
exports._publishRowCursorSnapshots = _publishRowCursorSnapshots;
exports._publishTranscriptIngestCursor = _publishTranscriptIngestCursor;
exports.reconcileSeededCursor = reconcileSeededCursor;
exports.ingestJsonlFile = ingestJsonlFile;
exports.dryRunTranscriptByteBackfill = dryRunTranscriptByteBackfill;
exports.drainTranscriptByteBackfill = drainTranscriptByteBackfill;
exports.ftsSearchTranscriptEvents = ftsSearchTranscriptEvents;
exports.transcriptSourceIds = transcriptSourceIds;
exports.getLocalTranscriptLedger = getLocalTranscriptLedger;
exports.loadTranscriptMessages = loadTranscriptMessages;
exports._resolveSessionRowIds = _resolveSessionRowIds;
exports.sessionMessagesRowsAvailable = sessionMessagesRowsAvailable;
exports._whereIds = _whereIds;
exports.countSessionMessages = countSessionMessages;
exports.getSessionMessagesPage = getSessionMessagesPage;
exports.getSessionTurnsPage = getSessionTurnsPage;
exports.enrichTranscriptRowsForSession = enrichTranscriptRowsForSession;
exports.findUnenrichedSessions = findUnenrichedSessions;
exports.getSessionTokenSum = getSessionTokenSum;
