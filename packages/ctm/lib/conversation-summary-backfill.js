'use strict';

// Compaction summaries ingested while COMPACT_SUMMARY_CAP was 8,192 sit in the row store cut at
// exactly 8,192 characters. This module re-derives them from their Claude JSONL and rewrites
// them through the store's own correction path (commitConversationBatchV2), so content_hash /
// content_version / the projection outbox / the turn index stay consistent. It never issues a
// raw UPDATE. Two callers share it:
//   - the scheduler job in lib/session-jobs.js (runSummaryBackfillTick): a bounded, resumable
//     sweep that runs once after an upgrade, in the background, with no user action;
//   - bin/conversation-summary-backfill.js (backfillSummaries): the manual dry-run / --apply tool.
//
// A transcript is never parsed whole. Each file is streamed asynchronously and only lines that can
// be a compaction summary (they carry `isCompactSummary` / `isVisibleInTranscriptOnly`) are
// JSON-parsed; the summary text then comes from transcript-store's own messagesFromEntry, the
// function the ingest runs, so it equals what a fresh ingest would store.

const transcriptSource = require('./transcript-source');
const path = require('node:path');
const readline = require('node:readline');
const transcriptStore = require('./transcript-store');
const { messagesToDurableItems } = require('./conversation-provider-adapters');
const { commitConversationBatchV2, providerMessageDigestFor } = require('./conversation-store-v2');
const { COMPACT_SUMMARY_TRUNCATION_MARKER } = require('./structured-capture');


const LEGACY_CAP = 8192;
// Also matches the older marker spelling without the leading space.
const TRUNCATION_MARKER_TAIL = COMPACT_SUMMARY_TRUNCATION_MARKER.trimStart();

const SETTING_PREFIX = 'conversation_summary_backfill.v1.';
const STATUS_KEY = `${SETTING_PREFIX}status`; // 'pending' (or absent) | 'done'
const CURSOR_KEY = `${SETTING_PREFIX}cursor`; // last session id fully processed (session_id order)
const LAST_RUN_KEY = `${SETTING_PREFIX}last_run`; // JSON { at, tick, total }: last working tick and the sweep so far
const ATTEMPT_KEY = `${SETTING_PREFIX}attempt`; // { sessionId, count }: failed attempts on the session being retried
const MAX_ATTEMPTS = 3;

const MAX_SESSIONS_PER_TICK = 2;
const BYTE_BUDGET_PER_TICK = 256 * 1024 * 1024; // a single session above it still runs alone

function findCappedSummaries(db, sessionId = '', afterSessionId = '') {
  const rows = db.prepare(`
    SELECT i.stable_key, i.session_id, i.turn_id, i.kind, i.text, i.provenance, i.provider, i.model,
           i.source_event_digest, i.provider_message_digest, i.created_at_ms, p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.kind='assistant_context_summary'
       AND length(i.text) BETWEEN ? AND ?
       ${sessionId ? 'AND i.session_id=?' : ''}
       ${afterSessionId ? 'AND i.session_id>?' : ''}
     ORDER BY i.session_id, p.position_key
  `).all(...[LEGACY_CAP / 2, LEGACY_CAP, ...(sessionId ? [sessionId] : []), ...(afterSessionId ? [afterSessionId] : [])]);
  // capText cut at 8,192 UTF-16 units; SQL length() counts code points (fewer for astral
  // characters), so the SQL range is only a prefilter and the exact test is on the JS length.
  return rows.filter((row) => row.text.length === LEGACY_CAP && !row.text.endsWith(TRUNCATION_MARKER_TAIL));
}

function groupBySession(rows) {
  const bySession = new Map();
  for (const row of rows) {
    if (!bySession.has(row.session_id)) bySession.set(row.session_id, []);
    bySession.get(row.session_id).push(row);
  }
  return bySession;
}

function sessionFilePaths(db, sessionId) {
  return db.prepare(`
    SELECT jsonl_path FROM transcript_files
     WHERE ctm_session_id=? AND provider='claude' ORDER BY jsonl_path
  `).all(sessionId).map((file) => file.jsonl_path);
}

function sessionCursor(db, sessionId) {
  const generation = db.prepare(
    'SELECT source_id FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get(sessionId);
  if (!generation) return null;
  const row = db.prepare(`
    SELECT source_id,provider,source_fingerprint,byte_offset,source_size,parser_version
      FROM conversation_ingest_cursor_v2 WHERE source_id=?
  `).get(generation.source_id);
  return row ? {
    sourceId: row.source_id, provider: row.provider, sourceFingerprint: row.source_fingerprint,
    byteOffset: row.byte_offset, sourceSize: row.source_size, parserVersion: row.parser_version,
  } : null;
}

// Settings are written by db.js setSetting as JSON; read them raw so this also works on a bare handle.
function readSetting(db, key) {
  let row;
  try { row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); }
  catch { /* expected: no settings table yet (fresh or partial database) reads as unset */ return ''; }
  if (!row || row.value == null) return '';
  try { return JSON.parse(row.value); }
  catch { /* expected: a value written without JSON encoding is returned as stored */ return row.value; }
}

// One read for one tick (runs on the db-owner worker): the sweep state and the next few candidate
// sessions after the cursor, each with its rows and transcript paths. The ingest cursor is NOT
// read here: it is re-read at commit time (commitSessionRepair), since the live ingest moves it.
function readBackfillPlan(db, { maxSessions = MAX_SESSIONS_PER_TICK } = {}) {
  if (readSetting(db, STATUS_KEY) === 'done') return { status: 'done', sessions: [], moreSessions: 0 };
  const cursor = String(readSetting(db, CURSOR_KEY) || '');
  const bySession = groupBySession(findCappedSummaries(db, '', cursor));
  const ids = [...bySession.keys()];
  const picked = ids.slice(0, Math.max(1, maxSessions));
  const lastRun = readSetting(db, LAST_RUN_KEY);
  const attempt = readSetting(db, ATTEMPT_KEY);
  return {
    status: 'pending',
    cursor,
    attempt: attempt && typeof attempt === 'object' ? attempt : null,
    total: lastRun && typeof lastRun === 'object' && lastRun.total ? lastRun.total : {},
    sessions: picked.map((sessionId) => ({
      sessionId,
      rows: bySession.get(sessionId),
      files: sessionFilePaths(db, sessionId),
    })),
    moreSessions: ids.length - picked.length,
  };
}

async function statSessionFiles(files) {
  const present = [];
  const missing = [];
  for (const filePath of files) {
    const stat = await transcriptSource.statTranscript(filePath);
    if (!stat.exists) { missing.push(filePath); continue; }
    if (stat.size > 0) present.push({ filePath, size: stat.size });
  }
  return { present, missing, bytes: present.reduce((sum, file) => sum + file.size, 0) };
}

async function pathExists(filePath) {
  return (await transcriptSource.statTranscript(filePath)).exists;
}

// Stream one file line by line and hand back only the lines that can be a compaction summary.
// A line without either marker field is never JSON-parsed.
async function summaryCandidateLines(filePath) {
  const stream = transcriptSource.createTranscriptReadStream(filePath);
  stream.setEncoding('utf8');
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const candidates = [];
  let offset = 0;
  try {
    for await (const line of lines) {
      const byteStart = offset;
      offset += Buffer.byteLength(line, 'utf8') + 1;
      if (line.includes('isCompactSummary') || line.includes('isVisibleInTranscriptOnly')) {
        candidates.push({ line, byteStart, byteEnd: offset - 1 });
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return candidates;
}

// Re-derive the summary items of one session from its present Claude JSONL files. The message
// comes from transcript-store's messagesFromEntry + boundParsedMessage (what parseTranscriptTail
// runs per line) and the item from the adapter the ingest uses, so text and stable key are the
// ingest's own. The one sync probe inside messagesFromEntry (does a foreign session's own file
// exist) is answered ahead of time, asynchronously, through state.ownerOnDisk.
async function derivedSummaries(sessionId, presentFiles) {
  const byStableKey = new Map();
  for (const { filePath } of presentFiles) {
    const resolved = path.resolve(filePath);
    const state = { sourceFile: resolved, omitToolRows: true, ownerOnDisk: new Map() };
    const messages = [];
    for (const lineInfo of await summaryCandidateLines(resolved)) {
      let entry;
      try { entry = JSON.parse(lineInfo.line); }
      catch { /* expected: a truncated or foreign line that merely mentions the marker field is not an entry, exactly as the ingest skips it */ continue; }
      const entrySessionId = String(entry && entry.sessionId || '');
      if (entrySessionId && !state.ownerOnDisk.has(entrySessionId)) {
        state.ownerOnDisk.set(entrySessionId, await pathExists(path.join(path.dirname(resolved), `${entrySessionId}.jsonl`)));
      }
      for (const message of transcriptStore.messagesFromEntry(entry, 'claude', state)) {
        if (message && message.text) messages.push(transcriptStore.boundParsedMessage(message, resolved, lineInfo));
      }
    }
    const items = messagesToDurableItems(messages, {
      provider: 'claude',
      canonicalSessionId: sessionId,
      memberId: path.basename(resolved),
      memberOrder: resolved.endsWith('.bak') ? 0 : 1,
    });
    for (const item of items) {
      if (item.kind === 'assistant_context_summary') byStableKey.set(item.stableKey, item);
    }
  }
  return byStableKey;
}

// Which re-derived summary is this stored row? Order of trust: same stable key; same provider
// message digest (sha256 of the JSONL entry uuid, the store's own formula); same timestamp; the
// only re-derived summary sharing the stored text's first 512 characters. Rows minted under an
// older identity recipe (empty digest, different stable key) still match on the text. Every
// match must extend the stored text (never shrink or rewrite different content).
function matchDerived(row, byStableKey) {
  const extendsRow = (item) => item.text.startsWith(row.text) && item.text.length > row.text.length;
  const candidates = [...byStableKey.values()].filter(extendsRow);
  const byKey = byStableKey.get(row.stable_key);
  if (byKey && extendsRow(byKey)) return byKey;
  if (row.provider_message_digest) {
    const hit = candidates.find((item) => providerMessageDigestFor(item.providerMessageId) === row.provider_message_digest);
    if (hit) return hit;
  }
  const sameTime = candidates.filter((item) => Number(item.createdAtMs) === Number(row.created_at_ms));
  if (sameTime.length === 1) return sameTime[0];
  return candidates.length === 1 ? candidates[0] : null;
}

function correctionItem(row, text) {
  return {
    stableKey: row.stable_key,
    sessionId: row.session_id,
    turnId: row.turn_id,
    kind: row.kind,
    text,
    provenance: row.provenance || '',
    provider: row.provider,
    model: row.model,
    sourceEventDigest: row.source_event_digest || '',
    providerMessageDigest: row.provider_message_digest || '',
    createdAtMs: Number(row.created_at_ms),
    positionKey: row.position_key,
  };
}

// Decide every capped row of one session: rewrite (a re-derived summary extends it), leave (a
// re-derived summary is byte-identical: the original really was 8,192 characters), or mark (nothing
// extends it -- the transcript is gone or holds nothing longer -- so the row says it is cut).
function planSessionRepair(rows, byStableKey) {
  const repairs = [];
  const plan = { rewrite: 0, mark: 0, identical: 0 };
  for (const row of rows) {
    const derived = matchDerived(row, byStableKey);
    if (derived) {
      repairs.push({ item: correctionItem(row, derived.text), expectedText: row.text, mark: false });
      plan.rewrite += 1;
    } else if ([...byStableKey.values()].some((item) => item.text === row.text)) {
      plan.identical += 1;
    } else {
      repairs.push({ item: correctionItem(row, row.text + COMPACT_SUMMARY_TRUNCATION_MARKER), expectedText: row.text, mark: true });
      plan.mark += 1;
    }
  }
  return { repairs, plan };
}

// The one commit routine (db-owner worker op for the tick, direct handle for the CLI). It runs
// synchronously on the writer, so nothing can interleave between its checks and its write:
//   1. re-read the session's ingest cursor NOW -- the live ingest advances it while a plan streams
//      transcript for seconds, and commitConversationBatchV2 upserts the cursor it is handed;
//   2. drop every repair whose stored row is no longer exactly the capped text the plan was
//      computed against (re-ingested or already repaired since);
//   3. commit the rest as one batch with the fresh cursor.
function commitSessionRepair(db, { sessionId, repairs = [] } = {}) {
  const cursor = sessionCursor(db, sessionId);
  if (!cursor) return { committed: 0, dropped: 0, rewritten: 0, marked: 0, reason: 'no_cursor' };
  const stored = db.prepare('SELECT text FROM conversation_text_items_v2 WHERE session_id=? AND stable_key=?');
  const live = repairs.filter((repair) => {
    const row = stored.get(sessionId, repair.item.stableKey);
    return row && row.text === repair.expectedText;
  });
  if (live.length) commitConversationBatchV2(db, { items: live.map((repair) => repair.item), cursor });
  const marked = live.filter((repair) => repair.mark).length;
  return { committed: live.length, dropped: repairs.length - live.length, rewritten: live.length - marked, marked, reason: '' };
}

// Stream + match one session. Returns the repairs to commit and counts.
async function repairSession(session, { statFiles } = {}) {
  const stats = statFiles || await statSessionFiles(session.files);
  const byStableKey = await derivedSummaries(session.sessionId, stats.present);
  const { repairs, plan } = planSessionRepair(session.rows, byStableKey);
  return { repairs, plan, missing: stats.missing, bytesRead: stats.bytes };
}

// One scheduler tick: a bounded slice of the sweep. `io` is the routing seam --
//   readPlan({maxSessions}) -> readBackfillPlan result (db-owner worker read)
//   commit({sessionId, repairs}) -> commitSessionRepair (db-owner worker write, one short commit/session)
//   setSetting(key, value)  -> the settings table (db-owner worker write)
// Sessions run in session_id order; `cursor` is the last one fully visited, so a restart resumes
// there. A session that throws is NOT passed: its attempt count is stored, the tick stops, and the
// next tick retries it. After MAX_ATTEMPTS it is logged, counted failed and skipped, so the sweep
// always terminates. A readPlan/setSetting failure throws out of the tick (the scheduler retries).
async function runSummaryBackfillTick(io, {
  maxSessions = MAX_SESSIONS_PER_TICK, byteBudget = BYTE_BUDGET_PER_TICK, log = () => {}, now = Date.now,
} = {}) {
  const startedAt = now();
  const plan = await io.readPlan({ maxSessions });
  if (plan.status === 'done') return { _done: true, skipped: 'done' };
  const totals = { sessions: 0, rewritten: 0, marked: 0, identical: 0, unrepairable: 0, dropped: 0, failed: 0, bytesRead: 0 };
  let cursor = plan.cursor || '';
  let stopped = false;
  let attempt = plan.attempt;
  for (const session of plan.sessions) {
    try {
      const stats = await statSessionFiles(session.files);
      if (totals.sessions > 0 && totals.bytesRead + stats.bytes > byteBudget) { stopped = true; break; }
      const repaired = await repairSession(session, { statFiles: stats });
      const committed = repaired.repairs.length
        ? await io.commit({ sessionId: session.sessionId, repairs: repaired.repairs })
        : { rewritten: 0, marked: 0, dropped: 0 };
      totals.rewritten += committed.rewritten;
      totals.marked += committed.marked;
      totals.dropped += committed.dropped;
      if (committed.reason === 'no_cursor') totals.unrepairable += repaired.repairs.length;
      totals.identical += repaired.plan.identical;
      totals.bytesRead += repaired.bytesRead;
      if (attempt && attempt.sessionId === session.sessionId) { await io.setSetting(ATTEMPT_KEY, ''); attempt = null; }
    } catch (error) {
      const count = (attempt && attempt.sessionId === session.sessionId ? Number(attempt.count) || 0 : 0) + 1;
      log(`[summary-backfill] session=${session.sessionId} attempt ${count}/${MAX_ATTEMPTS} failed: ${error && error.message ? error.message : error}`);
      if (count < MAX_ATTEMPTS) {
        await io.setSetting(ATTEMPT_KEY, { sessionId: session.sessionId, count });
        stopped = true;
        break;
      }
      log(`[summary-backfill] session=${session.sessionId} skipped after ${MAX_ATTEMPTS} failed attempts`);
      totals.failed += 1;
      await io.setSetting(ATTEMPT_KEY, '');
      attempt = null;
    }
    totals.sessions += 1;
    cursor = session.sessionId;
  }
  const finished = !stopped && plan.moreSessions === 0;
  const tick = { ...totals, ms: now() - startedAt };
  const total = {};
  for (const key of Object.keys(totals)) total[key] = Number(plan.total && plan.total[key] || 0) + totals[key];
  if (totals.sessions > 0) {
    await io.setSetting(CURSOR_KEY, cursor);
    await io.setSetting(LAST_RUN_KEY, { at: new Date(now()).toISOString(), tick, total });
  }
  if (finished) await io.setSetting(STATUS_KEY, 'done');
  if (totals.sessions > 0) {
    log(`[summary-backfill] tick sessions=${totals.sessions} rewritten=${totals.rewritten} marked=${totals.marked}`
      + ` identical=${totals.identical} unrepairable=${totals.unrepairable} dropped=${totals.dropped} failed=${totals.failed}`
      + ` left=${stopped ? plan.sessions.length - totals.sessions + plan.moreSessions : plan.moreSessions}`
      + ` bytesRead=${totals.bytesRead} ms=${tick.ms}`);
  }
  if (finished) log(`[summary-backfill] complete: no capped compaction summaries left (cursor=${cursor || 'none'}) total=${JSON.stringify(total)}`);
  return finished ? { ...tick, _done: true } : tick;
}

// The routing seam the server uses: `op(name, payload)` dispatches one db-owner op (server.js passes
// _runCtmDbWorkerOp with its background options; a test passes a real worker client's request).
// The top-level sessionId on the mutation payload is what the row-cursor registry publishes on.
function createWorkerIo(op) {
  return {
    readPlan: (options) => op('readConversationSummaryBackfillPlan', options),
    commit: (repair) => op('runDbMutation', { action: 'commitConversationSummaryRepair', args: [repair], sessionId: repair.sessionId }),
    setSetting: (key, value) => op('runDbMutation', { action: 'setSetting', args: [key, value] }),
  };
}

// Scheduler registration, called from lib/session-jobs.js with its heavy-job guard. Sessions
// ingested before COMPACT_SUMMARY_CAP rose to 65,536 hold summaries cut at 8,192 characters; each
// tick re-derives at most MAX_SESSIONS_PER_TICK sessions / BYTE_BUDGET_PER_TICK of transcript
// (streamed async, worker-side commits), resuming from the durable cursor. The job self-stops
// (`_done`) once status is 'done'; a fresh install finds nothing and stops on its first tick.
// It starts after the boot/restore storm and runs at the lowest priority.
function registerJob(scheduler, run, shouldRun) {
  scheduler.register({
    name: 'conversation-summary-backfill',
    heavy: true,
    intervalMs: 30 * 1000,
    startDelayMs: 2 * 60 * 1000,
    priority: 9,
    pool: 'io',
    shouldRun,
    run: async () => run(),
  });
}

// The manual tool (bin/conversation-summary-backfill.js): same repair, one direct handle.
// Returns per-session results: [{ sessionId, capped, rewritten, marked, identical, unmatched, note }].
async function backfillSummaries(db, { apply = false, sessionId = '', log = () => {} } = {}) {
  const results = [];
  for (const [id, rows] of groupBySession(findCappedSummaries(db, sessionId))) {
    const result = { sessionId: id, capped: rows.length, rewritten: 0, marked: 0, identical: 0, unmatched: 0, note: '' };
    results.push(result);
    const repaired = await repairSession({ sessionId: id, rows, files: sessionFilePaths(db, id) });
    if (repaired.missing.length) result.note = `missing on disk: ${repaired.missing.join(', ')}`;
    result.identical = repaired.plan.identical;
    result.unmatched = repaired.plan.mark;
    result.wouldRewrite = repaired.plan.rewrite;
    result.wouldMark = repaired.plan.mark;
    if (apply && repaired.repairs.length) {
      const committed = commitSessionRepair(db, { sessionId: id, repairs: repaired.repairs });
      result.rewritten = committed.rewritten;
      result.marked = committed.marked;
      if (committed.reason === 'no_cursor') result.note = `${result.note} no ingest cursor for the session's generation source; not rewritten`.trim();
    }
    log(`[summary-backfill] session=${id} capped=${result.capped} ${apply ? `rewritten=${result.rewritten} marked=${result.marked}` : `would-rewrite=${result.wouldRewrite} would-mark=${result.wouldMark}`} identical=${result.identical}${result.note ? ` (${result.note})` : ''}`);
  }
  return results;
}

module.exports = {
  LEGACY_CAP,
  STATUS_KEY,
  CURSOR_KEY,
  LAST_RUN_KEY,
  MAX_SESSIONS_PER_TICK,
  BYTE_BUDGET_PER_TICK,
  findCappedSummaries,
  matchDerived,
  readBackfillPlan,
  runSummaryBackfillTick,
  commitSessionRepair,
  ATTEMPT_KEY,
  registerJob,
  createWorkerIo,
  backfillSummaries,
};
