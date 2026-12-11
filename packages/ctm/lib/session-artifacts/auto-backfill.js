'use strict';

// The AUTOMATIC backfill of the session artifact ledger.
//
// WHY. The `session_artifacts` ledger only fills for transcript rows ingested after it shipped.
// Sessions ingested earlier have no rows, but their transcripts are still on disk. lib/session-artifacts/
// backfill.js can rebuild one session from its files, and bin/session-artifacts-backfill.js drives it —
// but nothing ran it, and it must never be run by hand on a primary. This module is the automatic path.
//
// SHAPE. One bounded tick, off the main thread:
//   * `session-artifacts-backfill` is a cooperative-scheduler job registered from
//     server/parts/60-run-boot.js (~one line, through `registerSessionArtifactsBackfill`). Its `step`
//     is a thin `_runCtmDbWorkerOp('sessionArtifactsBackfill', ...)` dispatch — the main loop does ZERO
//     transcript parsing and ZERO SQLite for this job.
//   * The op body (`runSessionArtifactsBackfillBatch`, below) runs ON the db-owner worker: it selects a
//     bounded batch of candidate sessions and advances EACH one by at most one byte cap.
//
// RESUMABLE, NOT TRUNCATING. The sessions this exists for are long: tens of megabytes of JSONL whose
// document was created days before the end. A head-only read would never reach it, so a session is read
// as a SEQUENCE OF CHUNKS: the progress row carries a cursor (file index + `next_offset` at a line
// boundary + the parser's `partial_line`), and each step resumes there. `status` is 'in_progress' until
// the last stored file reaches EOF, then 'done'. The only terminal cut-off is a hard TOTAL ceiling
// (`CTM_SESSION_ARTIFACTS_BACKFILL_MAX_TOTAL_BYTES`, 256 MiB), which records 'too_large' and stops —
// that is a bound on the pathological case, not the normal path.
//
// WHY THE DB-OWNER PARSES. The alternative (read-pool `parseTranscriptDelta` → db-owner
// `applyTranscriptDelta`, the live-ingest split) is the right shape when a parse is unbounded and the
// WRITER must not hold the file. Here the read is bounded twice over — `CTM_SESSION_ARTIFACTS_BACKFILL_BATCH`
// sessions per tick and `CTM_SESSION_ARTIFACTS_BACKFILL_BYTE_CAP` bytes per session — so the worst-case
// service time is `batch * byteCap` bytes of JSON, which the op's `expectedMs` covers. Making the write
// a second round trip would add a worker hop per session and a read-pool op declaration for no bounded
// benefit. The op also needs both halves in ONE transaction per session (read the chunk, then insert
// only the missing keys, then advance the cursor), which a cross-worker split cannot give.
//
// ONCE PER DATABASE. Progress is durable (lib/migrations/v108-session-artifacts-backfill.js): the
// resumable cursor per session, plus a terminal `complete` marker once no candidate is left that is
// neither 'done' nor 'too_large'. A restart resumes where it stopped, and a finished database reads one
// row and does nothing.
//
// IDEMPOTENT. The write is FILL mode (see `fillSessionArtifacts`): only keys the session does not
// already have are inserted, so re-applying — including re-reading the same chunk after a crash, with
// the cursor not advanced — is a byte-level no-op, and a row the live ingest lane already wrote is never
// double counted.

const envFlags = require('../env-flags');
const { sessionArtifactsEnabled } = require('../storage/session-artifacts-store');
const { ensureSessionArtifactsBackfillSchema } = require('../migrations/v108-session-artifacts-backfill');
const {
  readSessionTranscriptChunk, fillSessionArtifacts, turnOwnerCarry,
} = require('./backfill');

/** The terminal-marker key in `session_artifacts_backfill_state`. */
const COMPLETE_KEY = 'complete';
const DEFAULT_DAYS = 30;
const DEFAULT_BATCH = 2;
const DEFAULT_BYTE_CAP = 1024 * 1024;
/** The hard per-session TOTAL ceiling: past it a session is 'too_large' and never retried. */
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
/** A ceiling on the batch knob: the tick's cost is batch * byteCap, and this keeps it bounded. */
const MAX_BATCH = 64;
/** The op name the coop step dispatches. Declared in lib/db-owner-op-registry.js. */
const OP_NAME = 'sessionArtifactsBackfill';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The job gate. OFF when the ledger itself is off (`CTM_SESSION_ARTIFACTS=0`) and off when
 * `CTM_SESSION_ARTIFACTS_BACKFILL=0`; ON otherwise.
 */
function backfillEnabled() {
  if (!sessionArtifactsEnabled()) return false;
  return envFlags.boolFlag('CTM_SESSION_ARTIFACTS_BACKFILL', true);
}

/** Sessions whose last transcript write is at least this old are out of scope. Default 30 days. */
function backfillDays() {
  const days = Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_DAYS', DEFAULT_DAYS));
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_DAYS;
}

/** Sessions per tick. Small on purpose: the tick holds the db-owner worker. Default 2. */
function backfillBatchSize() {
  const batch = Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_BATCH', DEFAULT_BATCH));
  if (!Number.isFinite(batch) || batch < 1) return DEFAULT_BATCH;
  return Math.min(MAX_BATCH, Math.floor(batch));
}

/** Transcript bytes read per session PER STEP (a session continues from its cursor next tick). Default 1 MiB. */
function backfillByteCap() {
  const cap = Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_BYTE_CAP', DEFAULT_BYTE_CAP));
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_BYTE_CAP;
}

/**
 * The hard TOTAL ceiling for ONE session, across every step and restart. A session that passes it is
 * recorded 'too_large' and never read again. Default 256 MiB.
 */
function backfillMaxTotalBytes() {
  const cap = Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_MAX_TOTAL_BYTES', DEFAULT_MAX_TOTAL_BYTES));
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_TOTAL_BYTES;
}

// A session's ACTIVITY is its newest stored transcript write: `transcript_files.mtime_ms` when the
// ingest recorded one (the normal case), else the row's own `updated_at` (a text CURRENT_TIMESTAMP in
// UTC) as a fallback. Both live in the same firehose file as the ledger.
const ACTIVITY_MS_SQL = `MAX(CASE WHEN tf.mtime_ms > 0 THEN tf.mtime_ms
                                  ELSE COALESCE(strftime('%s', tf.updated_at), 0) * 1000 END)`;

/**
 * The candidate page: sessions with a stored transcript, active within `days`, that this database has
 * not finished. A session already 'done' or 'too_large' is never a candidate again; a session still
 * 'in_progress' is picked BEFORE a new one, so one long session finishes instead of the batch fanning
 * out over many half-read ones. Newest activity first, then by id, so a restart resumes deterministically.
 *
 * @returns {Array<{sessionId: string, provider: (string|null), activityMs: number, resumeRank: number}>}
 */
function selectBackfillCandidates(db, { days = DEFAULT_DAYS, nowMs = Date.now(), limit = DEFAULT_BATCH } = {}) {
  ensureSessionArtifactsBackfillSchema(db);
  const windowDays = Number(days) > 0 ? Number(days) : DEFAULT_DAYS;
  const sinceMs = (Number(nowMs) || Date.now()) - windowDays * DAY_MS;
  const cap = Math.min(MAX_BATCH, Math.max(1, Number(limit) || DEFAULT_BATCH));
  try {
    return db.prepare(`
      SELECT tf.ctm_session_id AS sessionId,
             MAX(tf.provider) AS provider,
             ${ACTIVITY_MS_SQL} AS activityMs,
             CASE WHEN b.status = 'in_progress' THEN 0 ELSE 1 END AS resumeRank
        FROM transcript_files tf
        LEFT JOIN session_artifacts_backfill b ON b.session_id = tf.ctm_session_id
       WHERE tf.ctm_session_id IS NOT NULL AND tf.ctm_session_id <> ''
         AND (b.session_id IS NULL OR b.status = 'in_progress')
       GROUP BY tf.ctm_session_id
      HAVING ${ACTIVITY_MS_SQL} >= ?
       ORDER BY resumeRank ASC, activityMs DESC, sessionId ASC
       LIMIT ?
    `).all(sinceMs, cap);
  } catch { /* expected: a database with no transcript_files has no stored transcripts to backfill */ return []; }
}

/** True once no candidate is left that is neither 'done' nor 'too_large' — from then on, one row read. */
function isBackfillComplete(db) {
  ensureSessionArtifactsBackfillSchema(db);
  return !!db.prepare('SELECT 1 FROM session_artifacts_backfill_state WHERE state_key=?').get(COMPLETE_KEY);
}

/** Write the terminal marker. Idempotent: the first writer wins, later calls change nothing. */
function markBackfillComplete(db, nowMs = Date.now()) {
  ensureSessionArtifactsBackfillSchema(db);
  db.prepare(`INSERT INTO session_artifacts_backfill_state (state_key, value, updated_ms)
    VALUES (?, '1', ?) ON CONFLICT(state_key) DO NOTHING`).run(COMPLETE_KEY, Number(nowMs) || Date.now());
}

/** The session's own progress row (its resumable cursor), or null when it was never started. */
function readBackfillProgress(db, sessionId) {
  ensureSessionArtifactsBackfillSchema(db);
  return db.prepare('SELECT * FROM session_artifacts_backfill WHERE session_id=?')
    .get(String(sessionId || '')) || null;
}

/** The carried turn owner, decoded. A malformed value reads as no carry rather than throwing. */
function _parseCarry(json) {
  const text = String(json || '');
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && parsed.turnId ? parsed : null;
  } catch { /* expected: a malformed carry reads as no carry, never as a throw inside the tick */ return null; }
}

/**
 * Write (or advance) one session's progress row. `status` 'done'/'too_large' also stamps `completed_ms`.
 */
function writeBackfillProgress(db, {
  sessionId, status, cursor = {}, carry = null, refsWritten = 0, bytesRead = 0, filesRead = 0, nowMs = Date.now(),
} = {}) {
  ensureSessionArtifactsBackfillSchema(db);
  const at = Number(nowMs) || Date.now();
  const finished = status === 'done' || status === 'too_large';
  db.prepare(`INSERT INTO session_artifacts_backfill
      (session_id, status, file_index, next_offset, partial_line, ordinal_base, carry_json,
       refs_written, bytes_read, files_read, updated_ms, completed_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET
        status=excluded.status, file_index=excluded.file_index, next_offset=excluded.next_offset,
        partial_line=excluded.partial_line, ordinal_base=excluded.ordinal_base,
        carry_json=excluded.carry_json, refs_written=excluded.refs_written,
        bytes_read=excluded.bytes_read, files_read=excluded.files_read,
        updated_ms=excluded.updated_ms, completed_ms=excluded.completed_ms`)
    .run(
      String(sessionId || ''), String(status),
      Math.max(0, Math.floor(Number(cursor.fileIndex) || 0)),
      Math.max(0, Number(cursor.nextOffset) || 0),
      String(cursor.partialLine || ''),
      Math.max(0, Number(cursor.ordinalBase) || 0),
      carry && carry.turnId ? JSON.stringify(carry) : '',
      Math.max(0, Number(refsWritten) || 0), Math.max(0, Number(bytesRead) || 0),
      Math.max(0, Number(filesRead) || 0), at, finished ? at : 0,
    );
}

/** The durable progress rows, for a status/report read. */
function listBackfillProgress(db, { limit = 100 } = {}) {
  ensureSessionArtifactsBackfillSchema(db);
  return db.prepare(`SELECT session_id, status, file_index, next_offset, ordinal_base, refs_written,
        bytes_read, files_read, updated_ms, completed_ms
      FROM session_artifacts_backfill ORDER BY updated_ms DESC, session_id ASC LIMIT ?`)
    .all(Math.max(1, Math.min(1000, Number(limit) || 100)));
}

/**
 * Advance ONE session by at most one byte cap, and persist the result.
 *
 * The ledger write and the cursor advance share ONE transaction, so a crash between them cannot leave
 * the cursor past rows that were never written — and re-reading the same chunk after such a crash is a
 * no-op anyway (FILL mode).
 *
 * @returns {{status: 'in_progress'|'done'|'too_large', written: number, bytesRead: number}}
 */
function advanceSessionBackfill(db, sessionId, { byteCap, maxTotalBytes, nowMs } = {}) {
  const prior = readBackfillProgress(db, sessionId);
  const cursor = prior ? {
    fileIndex: prior.file_index, nextOffset: prior.next_offset,
    partialLine: prior.partial_line, ordinalBase: prior.ordinal_base,
  } : { fileIndex: 0, nextOffset: 0, partialLine: '', ordinalBase: 0 };
  const priorCarry = _parseCarry(prior && prior.carry_json);
  const read = readSessionTranscriptChunk(db, sessionId, cursor, { byteCap });
  const totalBytes = Number((prior && prior.bytes_read) || 0) + Number(read.bytesRead || 0);
  const status = read.atEof ? 'done' : (totalBytes > maxTotalBytes ? 'too_large' : 'in_progress');
  const carry = turnOwnerCarry(sessionId, read.provider, read.messages) || priorCarry;
  // A chunk that opens mid-turn inherits the previous chunk's owner: as the newest prompt at or before
  // every position (turn ids on kept rows) and as an extra owner row (a ref that precedes them all).
  const storedHumanTurns = priorCarry ? [{ turnId: priorCarry.turnId, positionKey: '' }] : [];
  const carryItems = priorCarry ? [priorCarry] : [];
  const run = db.transaction(() => {
    const filled = fillSessionArtifacts(db, {
      sessionId,
      provider: read.provider,
      messages: read.messages,
      artifactRefs: read.artifactRefs,
      carryItems,
      storedHumanTurns,
    });
    writeBackfillProgress(db, {
      sessionId,
      status,
      cursor: {
        fileIndex: read.fileIndex, nextOffset: read.nextOffset,
        partialLine: read.partialLine, ordinalBase: read.ordinalBase,
      },
      carry,
      refsWritten: Number((prior && prior.refs_written) || 0) + Number(filled.written || 0),
      bytesRead: totalBytes,
      filesRead: Number((prior && prior.files_read) || 0) + Number(read.filesRead || 0),
      nowMs,
    });
    return Number(filled.written) || 0;
  });
  return { status, written: run(), bytesRead: Number(read.bytesRead) || 0 };
}

/**
 * ONE bounded tick of the backfill — the db-owner op body.
 *
 * Advances each candidate session by at most `byteCap` bytes from its own cursor. A session that
 * reaches EOF becomes 'done'; one that passes the total ceiling becomes 'too_large'; the rest stay
 * 'in_progress' and are picked first next tick.
 *
 * @returns {{ok: boolean, skipped?: string, scanned: number, processed: number, rows: number,
 *            bytesRead: number, inProgress: number, tooLarge: number, done: number,
 *            hasMore: boolean, complete: boolean, sessions: Array<object>}}
 */
function runSessionArtifactsBackfillBatch(db, options = {}) {
  if (!db) throw new TypeError('db is required');
  const empty = {
    ok: true, scanned: 0, processed: 0, rows: 0, bytesRead: 0, inProgress: 0, tooLarge: 0, done: 0,
    hasMore: false, complete: false, sessions: [],
  };
  // The op is a no-op with the ledger off, so a stray dispatch (or a test) can never write.
  if (!backfillEnabled()) return { ...empty, skipped: 'disabled' };
  const days = Number(options.days) > 0 ? Number(options.days) : backfillDays();
  const batch = Math.min(MAX_BATCH, Math.max(1, Number(options.batch) || backfillBatchSize()));
  const byteCap = Number(options.byteCap) > 0 ? Number(options.byteCap) : backfillByteCap();
  const maxTotalBytes = Number(options.maxTotalBytes) > 0 ? Number(options.maxTotalBytes) : backfillMaxTotalBytes();
  const nowMs = Number(options.nowMs) || Date.now();

  if (isBackfillComplete(db)) return { ...empty, complete: true };
  const candidates = selectBackfillCandidates(db, { days, nowMs, limit: batch });
  if (!candidates.length) {
    // No candidate is left that is neither 'done' nor 'too_large': record the terminal marker so no
    // later boot rescans.
    markBackfillComplete(db, nowMs);
    return { ...empty, complete: true };
  }

  let rows = 0;
  let bytesRead = 0;
  let inProgress = 0;
  let tooLarge = 0;
  let done = 0;
  const sessions = [];
  for (const candidate of candidates) {
    const sessionId = String(candidate.sessionId);
    let step;
    try {
      step = advanceSessionBackfill(db, sessionId, { byteCap, maxTotalBytes, nowMs });
    } catch (error) {
      // A session this process cannot read is never retried forever: it is recorded as 'done' with an
      // empty result and the tick moves on. The reader already logged the file path.
      console.warn(`[session-artifacts-backfill] session ${sessionId} could not be read: ${error && error.message}`);
      recordSessionFailure(db, sessionId, nowMs);
      sessions.push({ sessionId, status: 'done', refs: 0, bytes: 0, failed: true });
      done += 1;
      continue;
    }
    rows += step.written;
    bytesRead += step.bytesRead;
    if (step.status === 'in_progress') inProgress += 1;
    else if (step.status === 'too_large') tooLarge += 1;
    else done += 1;
    sessions.push({ sessionId, status: step.status, refs: step.written, bytes: step.bytesRead });
  }
  // The page was not filled AND no candidate is still 'in_progress': the ordered query (which already
  // excludes 'done'/'too_large') is drained, so nothing is left to resume. Both halves matter — a page
  // shorter than the batch on its own only means the remaining candidates all finished this tick, and a
  // session that is mid-file must keep the job alive, or its late document would never be read.
  const exhausted = candidates.length < batch && inProgress === 0;
  if (exhausted) markBackfillComplete(db, nowMs);
  return {
    ok: true,
    scanned: candidates.length,
    processed: candidates.length,
    rows,
    bytesRead,
    inProgress,
    tooLarge,
    done,
    hasMore: !exhausted,
    complete: exhausted,
    sessions,
  };
}

/** Record a session whose read threw: 'done' with no output, so it is never attempted again. */
function recordSessionFailure(db, sessionId, nowMs) {
  const prior = readBackfillProgress(db, sessionId);
  writeBackfillProgress(db, {
    sessionId,
    status: 'done',
    cursor: prior ? {
      fileIndex: prior.file_index, nextOffset: prior.next_offset,
      partialLine: prior.partial_line, ordinalBase: prior.ordinal_base,
    } : {},
    carry: _parseCarry(prior && prior.carry_json),
    refsWritten: Number((prior && prior.refs_written) || 0),
    bytesRead: Number((prior && prior.bytes_read) || 0),
    filesRead: Number((prior && prior.files_read) || 0),
    nowMs,
  });
}

/**
 * Register the cooperative-scheduler job. Kept here (not inline in 60-run-boot.js) so the boot part
 * grows by one call and no function in it crosses the size ratchet.
 *
 * @param {object} scheduler `S._coopScheduler`
 * @param {{runCtm: object, isDegraded?: Function}} deps `runCtm._runCtmDbWorkerOp` + the boot's
 *        db-worker-degraded probe
 * @returns {object} the coop status object
 */
function registerSessionArtifactsBackfill(scheduler, { runCtm, isDegraded } = {}) {
  if (!scheduler || typeof scheduler.register !== 'function') {
    throw new TypeError('registerSessionArtifactsBackfill: a scheduler with register() is required');
  }
  if (!runCtm || typeof runCtm._runCtmDbWorkerOp !== 'function') {
    throw new TypeError('registerSessionArtifactsBackfill: runCtm._runCtmDbWorkerOp is required');
  }
  return scheduler.register({
    name: 'session-artifacts-backfill',
    intervalMs: Math.max(1000, Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_INTERVAL_MS', 15_000)) || 15_000),
    startDelayMs: Math.max(0, Number(envFlags.intFlag('CTM_SESSION_ARTIFACTS_BACKFILL_START_DELAY_MS', 120_000)) || 0),
    sliceBudgetMs: 250,
    // The tick's worst case is batch * byteCap bytes of JSON on the worker; 5 s is the same ceiling the
    // other low-lane sweeps carry, and a breach only costs a cooldown, never a wrong write.
    hardCeilingMs: 5000,
    startGate: () => backfillEnabled() && !(typeof isDegraded === 'function' && isDegraded()),
    step: async () => {
      // The main loop does ZERO transcript parsing and ZERO SQLite for this job: ONE bounded,
      // low-priority background op on the db-owner worker does the whole tick.
      const result = await runCtm._runCtmDbWorkerOp(OP_NAME, {
        days: backfillDays(), batch: backfillBatchSize(), byteCap: backfillByteCap(),
        maxTotalBytes: backfillMaxTotalBytes(),
      }, { timeoutMs: 60_000, bestEffort: true, priority: 'low', requestClass: 'background' })
        .catch(() => { /* expected: a degraded or timed-out db-owner worker skips this tick; the job must never throw into the scheduler */ });
      if (!result) return { hasMore: false, items: 0, scanned: 0 };
      return {
        hasMore: !!result.hasMore,
        items: Number(result.rows || 0),
        scanned: Number(result.scanned || 0),
        // A session that named no NEW artifact still read bytes — report them so a slow-but-progressing
        // tick is never treated as a breach-without-progress.
        progressBytes: Number(result.bytesRead || 0),
        ownerTiming: result.__ctmOwnerTiming || null, // charge worker service time, not queue wait
      };
    },
  });
}

module.exports = {
  COMPLETE_KEY,
  OP_NAME,
  registerSessionArtifactsBackfill,
  runSessionArtifactsBackfillBatch,
  advanceSessionBackfill,
  selectBackfillCandidates,
  isBackfillComplete,
  markBackfillComplete,
  readBackfillProgress,
  writeBackfillProgress,
  listBackfillProgress,
  backfillEnabled,
  backfillDays,
  backfillBatchSize,
  backfillByteCap,
  backfillMaxTotalBytes,
};
