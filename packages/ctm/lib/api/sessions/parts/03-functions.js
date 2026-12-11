'use strict';
const crypto = require('node:crypto');
const S = require('../state');
const waitPayload = require('../../../session-create/wait-payload');
// The worker-status read payload and its one-report-delivery-per-generation stamps used to live in
// 01-functions.js; they moved here unchanged for file-size headroom (the file-size cap).
// CTM_WORKER_WAIT_REAP_ONCE's own declaration and accessor travelled with them -- every gate that
// reads the switch is in this group -- and 01-functions.js, which reads it for the whole-set wait,
// reaches the accessor through this part's export, the way 02-functions.js reaches its handlers.
const { boolFlag, registerFlag } = require('../../../env-flags');
// The reap-once
// switch for the whole-set wait. ON in source -- unset or empty reads ON and only a falsy token
// (0/false/off) turns it off -- and read at CALL time, so a test can pin it per call and an
// operator's value set before boot is honoured without a restart (never set in a plist/.env).
const WORKER_WAIT_REAP_ONCE = 'CTM_WORKER_WAIT_REAP_ONCE';
registerFlag(WORKER_WAIT_REAP_ONCE, {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A whole-set worker wait reaps each worker generation once: it answers at once only with a '
    + 'terminal worker whose report has NOT been delivered to this lead (runtime_json.report_delivered_generation '
    + '< generation), and a re-published terminal receipt for an already-delivered generation does not wake a '
    + 'waiting worker set',
});
function reapOnceEnabled() { return boolFlag(WORKER_WAIT_REAP_ONCE, true); }


// The whole-set wait's lead_next_step. The woken worker wins when its own payload
// says it is non-terminal; otherwise the first non-terminal row of the summary is named; an
// all-terminal wake (and a set that reads empty) is null. `leadWake` is 'hook' for a
// lead the worker-watch hook wakes -- on a wake that carried no fact a hook-mode lead ends its turn.
function waitLeadNextStep({ wokeWorkerId, workerPayload, summary, leadWake = 'wait' }) {
  const wokenStatus = workerPayload && typeof workerPayload.status === 'string' ? workerPayload.status : '';
  // A provisional woken payload is
  // still live, so it is named with the provisional label rather than read as finished.
  if (wokeWorkerId && wokenStatus && !S.workerObservability.isFinalWorkerStatus(workerPayload) && !workerPayload.error) {
    return S.waitNextStep({ workerId: wokeWorkerId, status: waitStatusLabel(workerPayload), leadWake });
  }
  const live = (Array.isArray(summary) ? summary : []).find((row) => row && row.terminal === false && row.ctm_session_id);
  return live ? S.waitNextStep({ workerId: live.ctm_session_id, status: live.status, leadWake }) : null;
}

// The status words lead_next_step names. A
// bare "report_ready" reads as finished; the provisional case says the process is still running.
function waitStatusLabel(payload) {
  return payload && payload.report_provisional === true
    ? `${payload.status} (provisional: its process is still running)`
    : String(payload && payload.status || '');
}

// (one report delivery per generation): the fact Memda's lead view reads to decide whether the
// report text still has to be handed over. It is per GENERATION (a resume is a new generation and
// delivers again), and it records ONLY what a read handed to the caller: this read
// path, when it returned report_text.
//
// Neither retention stamp can carry that fact. consumed_at / acknowledged_at are shared with the
// worker-watch "stopped" notice path -- lib/session-create/worker-notices.js:190-203 `_stampTold`
// calls markConsumed (report_ready) or markAcknowledged (failed/exited), and that notice carries
// no report text at all -- so a notice would silently swallow the report the lead never saw. The
// stamp therefore lives beside the receipts in the row's own runtime_json, under a key the notice
// path never writes, and is stamped by the read that actually delivered text
// (a terminal, non-provisional worker whose report_text or final_result is non-empty).
const REPORT_DELIVERED_RUNTIME_KEY = 'report_delivered_generation';
// The CONTENT half of the
// same stamp. A generation alone cannot tell a repeat hand-over from a corrected report, and a
// provisional report_ready is a hand-over exactly like a terminal one, so the durable fact
// is {generation, sha256 of the text the read returned -- hashed AFTER the include_report cap}.
const REPORT_DELIVERED_SHA_KEY = 'report_delivered_sha256';
// The READ-TIME half of the same stamp, in the row's runtime_json. Stamped
// only when the delivered generation changes (or the key is absent), so a repeat read of one
// generation does not move the read clock -- and an empty-report read stamps nothing at all (the
// write only runs when text was handed over).
const REPORT_DELIVERED_AT_KEY = 'report_delivered_at_ms';

function _sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

// The stamp a row carries: {generation, sha256}, or null. An older row carries a generation and
// no sha -- the readers below answer it exactly as they always have.
function _deliveredStampOfRow(row) {
  if (!row || typeof row.runtime_json !== 'string' || !row.runtime_json) return null;
  let runtime;
  try { runtime = JSON.parse(row.runtime_json); } catch { return null; /* expected: a corrupt runtime_json records no delivery -- the report is delivered again rather than never */ }
  const generation = Number(runtime && runtime[REPORT_DELIVERED_RUNTIME_KEY]);
  if (!Number.isInteger(generation) || generation <= 0) return null;
  const sha256 = typeof runtime[REPORT_DELIVERED_SHA_KEY] === 'string' ? runtime[REPORT_DELIVERED_SHA_KEY] : '';
  return { generation, sha256 };
}

// True when this
// lead has NOT yet been handed this worker's CURRENT terminal generation. The one delivery fact is
// report_delivered_generation on the row's own runtime_json -- never consumed_at, which the
// worker-watch notice path shares and which therefore says nothing about the report text.
// `terminalRead` is an already-taken status read for this row (the whole-set first-read gate): it is
// terminality evidence exactly as strong as the row's own stamp, so a worker that terminalized
// between the row read and the status read still answers. An exited/failed ack keeps its meaning.
// `currentSha` is the sha256 of the report the row's file holds NOW.
// A stamp that covers a DIFFERENT text does not make this generation delivered, so a corrected
// report is selected again; a matching text is not. A legacy generation-only stamp, and a text this
// read cannot hash at all, keep today's answer.
function _terminalUndelivered(row, terminalRead = null, currentSha = undefined, leadCtmSessionId = '') {
  if (!row) return false;
  // The worker-watch hook delivers the same fact through
  // its own channel, and the shared `.delivered` marker is that fact's record. A lead whose wake
  // already arrived has the mail: this wait must not select the worker again (and re-send it).
  if (leadCtmSessionId && waitPayload.watchDeliveredFor(leadCtmSessionId, row.ctm_session_id, row.generation)) return false;
  if (!S.isTerminalWorkerRow(row)
    && !(terminalRead && S.workerObservability.isFinalWorkerStatus(terminalRead))) return false;
  const generation = Number(row.generation || 1);
  const stamp = _deliveredStampOfRow(row);
  if (!stamp || stamp.generation < generation) return !row.acknowledged_at;
  if (stamp.generation > generation || !stamp.sha256) return false;
  return !!currentSha && stamp.sha256 !== currentSha && !row.acknowledged_at;
}

function _readDeliveredStamp(sessionId) {
  try {
    const db = S._deps.dbModule;
    const row = db && typeof db.getWorkerSession === 'function' ? db.getWorkerSession(sessionId) : null;
    return _deliveredStampOfRow(row);
  } catch { return null; /* expected: an unreadable row is "not delivered yet"; the next read retries */ }
}

// The sha256 of the text a whole-set read WOULD hand over for each
// terminal row whose CURRENT generation already carries a content stamp -- read the same way
// workerStatusReadPayload reads it (the row's report_path, capped at WORKER_REPORT_TEXT_CAP_BYTES),
// so the digest compared against the stamp is the digest of the text that was delivered. Every
// other row needs no read and is absent from the map (the stamp alone answers it).
async function _currentReportShas(rows) {
  const out = {};
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row || !row.ctm_session_id || !S.isTerminalWorkerRow(row)) continue;
    const stamp = _deliveredStampOfRow(row);
    if (!stamp || !stamp.sha256 || stamp.generation !== Number(row.generation || 1)) continue;
    out[row.ctm_session_id] = await _reportFileSha(row.report_path);
  }
  return out;
}

async function _reportFileSha(reportPath) {
  if (typeof reportPath !== 'string' || !reportPath) return '';
  try {
    const buf = await (S._deps.fs.promises || S._deps.fs).readFile(reportPath);
    return _sha256(buf.slice(0, S.WORKER_REPORT_TEXT_CAP_BYTES).toString('utf8'));
  } catch { return ''; /* expected: a report that vanished before this read has no text to hand over, so its generation is not re-selected */ }
}

function _stampReportDelivered(sessionId, generation, sha256) {
  try {
    const db = S._deps.dbModule;
    if (!db || typeof db.getWorkerSession !== 'function' || typeof db.updateWorkerSession !== 'function') return;
    const row = db.getWorkerSession(sessionId);
    if (!row) return;
    // An EMPTY runtime_json (the column's own v35 default '') is seeded rather than
    // skipped, so the stamp is durable on a legacy row instead of the report being handed over on
    // every read. Every reader of this column already treats '' as "no runtime yet" and parses it to
    // an empty object (worker-observability#readWorkerRuntime, parseObjectJson, loadWorkerColdMarkers,
    // worker-continuation#parseJson), so seeding {} changes no reader's answer; a malformed NON-empty
    // value still fails the parse and is reported below rather than replaced.
    let runtime = {};
    if (typeof row.runtime_json === 'string' && row.runtime_json) runtime = JSON.parse(row.runtime_json);
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) return;
    // The READ-TIME half of
    // the read signal. A repeat read of the SAME generation hands over the same text and must not move
    // the clock, so the timestamp is written only when the generation actually changes or no timestamp
    // is stored yet; the sha stays the content stamp it always was.
    const previousGeneration = Number(runtime[REPORT_DELIVERED_RUNTIME_KEY]);
    runtime[REPORT_DELIVERED_RUNTIME_KEY] = generation;
    if (sha256) runtime[REPORT_DELIVERED_SHA_KEY] = sha256;
    if (previousGeneration !== generation || !Number.isFinite(Number(runtime[REPORT_DELIVERED_AT_KEY]))) {
      runtime[REPORT_DELIVERED_AT_KEY] = Date.now();
    }
    db.updateWorkerSession(sessionId, { runtime_json: JSON.stringify(runtime) });
    // The delivery is a hide-rule input, so the one re-arm entry runs straight after the write
    // (a non-read terminal row is un-scheduled until its read actually lands).
    try { if (S._deps.delegateWorker && typeof S._deps.delegateWorker.rearmRetention === 'function') S._deps.delegateWorker.rearmRetention(sessionId); }
    catch { /* expected: retention bookkeeping only; the delivery stamp above is the durable fact */ }
  } catch (error) {
    // A FAILED stamp degrades to at-least-once delivery, so it is
    // REPORTED (warn + session diagnostic) instead of swallowed -- nothing else records that this
    // lead will be handed the same report again.
    console.warn(`[worker-wait] delivered-stamp failed for ${String(sessionId).slice(0, 8)} gen=${generation}: ${(error && (error.code || error.message)) || error}`);
    try {
      if (typeof S._deps.recordSessionDiagnostic === 'function') {
        S._deps.recordSessionDiagnostic(sessionId, 'worker-report-delivered-stamp-failed', {
          generation,
          error: String((error && (error.code || error.message)) || error).slice(0, 200),
        });
      }
    } catch { /* expected: the diagnostic is best-effort; the warn above is the report of record */ }
  }
}

// The one delivery decision, as the payload reports it: was this generation's report already
// handed over BEFORE this read, and does THIS read hand it over (in which case the stamp is set)?
// The answer is "yes" only for the SAME generation AND the SAME text -- a
// corrected report is delivered again. `text` is hashed after the include_report cap above, so the
// digest is the digest of the text this read actually returned. A provisional report_ready is a
// hand-over too, so it stamps exactly like a terminal one; only the retention receipt
// (markConsumed) stays final-only, as before. The WHOLE rule sits under
// CTM_WORKER_WAIT_REAP_ONCE, so OFF restores HEAD's generation-only, final-only-stamp answer.
function _deliveredTextOf(result) {
  if (result && typeof result.report_text === 'string' && result.report_text) return result.report_text;
  if (result && typeof result.final_result === 'string' && result.final_result) return result.final_result;
  return '';
}

function _reportPreviouslyDelivered(sessionId, result) {
  const generation = Number.isInteger(result && result.generation) && result.generation > 0 ? result.generation : 1;
  // CTM_WORKER_WAIT_REAP_ONCE rolls the WHOLE rule back, so OFF is HEAD's answer --
  // generation only, final-only stamp, no sha -- read once, here.
  const reapOnce = reapOnceEnabled();
  const text = _deliveredTextOf(result);
  const sha = text ? _sha256(text) : '';
  const finalRead = S.workerObservability.isFinalWorkerStatus(result);
  const stamp = _readDeliveredStamp(sessionId);
  // ON: "yes" only for the SAME generation AND the SAME text -- a corrected report arrives
  // again. A read that hands over NO text reports the fact on the generation stamp alone, exactly as
  // it always did, and a legacy row with no sha keeps the answer it always gave.
  if (stamp && reapOnce) {
    if (!sha || stamp.generation > generation) return stamp.generation >= generation;
    if (stamp.generation === generation && (!stamp.sha256 || stamp.sha256 === sha)) return true;
  }
  if (stamp && !reapOnce && stamp.generation >= generation) return true;
  // A read with no text at all (no include_report) delivers nothing, so it stamps nothing; OFF
  // stamps a final read only, exactly as at HEAD.
  if (sha && (reapOnce || finalRead)) {
    _stampReportDelivered(sessionId, generation, reapOnce ? sha : undefined);
    // The retention stamp is kept in step with the other stamps, so the readers that still
    // ask "was this worker's outcome told?" (retention/hide, the notice path's own dedup) see the
    // same delivery this read just made. markConsumed is a no-op when consumed_at is already set
    // (lib/session-create/delegate-worker/parts/02-retire-worker.js:145), which is what makes this
    // safe to call on the parked path too. failure here is retention bookkeeping only.
    if (finalRead && result && result.status === 'report_ready') {
      try { S._deps.delegateWorker.markConsumed(sessionId); } catch { /* expected: best-effort retention stamp; the delivery stamp is the durable fact */ }
    }
  }
  return false;
}

// The body of the former handleWorkerStatusRead inline path, factored verbatim (
// reused rather than duplicated) so the single-id read and the whole-set
// wait's `worker` payload run the SAME reader call, the same markAgentConsumed /
// markAcknowledged / markConsumed stamping and the same include_report rules. A reader
// throw propagates to the caller to map.
// `callerLeadCtmSessionId` is the owning lead that asked ('' for a callerless
// read), so BOTH routes record the delivery of a terminal status through one call site.
async function workerStatusReadPayload(sessionId, url, callerLeadCtmSessionId = '') {
  try {
    // A status read of a dead-but-unstamped worker repairs the row first.
    if (typeof S._deps.delegateWorker.repairExitedWorkerRow === 'function') { try { S._deps.delegateWorker.repairExitedWorkerRow(sessionId); } catch { /* expected: a repair that throws must not fail the read; the next read retries */ } }
    const statusReader = S._deps.delegateWorker.getWorkerStatusWithProgress || S._deps.delegateWorker.getWorkerStatus;
    const result = await statusReader.call(S._deps.delegateWorker, sessionId);
    // A TERMINAL status handed to the worker's own lead IS the delivery,
    // so the shared marker is written BEFORE the response goes out — the worker-watch hook and the
    // notice queue read it and skip the fact. Best-effort by construction (the helper never throws)
    // and skipped entirely for a callerless read, which proves no ownership.
    // The marker is read BEFORE this read writes it — the
    // hook's own delivery is the one this module cannot see, and asking afterwards would answer "yes"
    // for every read. `deliveredByWatch` is passed to the dedup below, which withholds the text.
    const deliveredByWatch = waitPayload.watchDeliveredFor(callerLeadCtmSessionId, sessionId, result && result.generation);
    await waitPayload.recordReadDelivery({ leadCtmSessionId: callerLeadCtmSessionId, workerId: sessionId, payload: result });
    if (result && typeof result.terminal_path === 'string') {
      // A resume keeps the previous generation's sentinel until the new process exists, so
      // the file alone is not proof -- only a terminal status can have a present sentinel.
      result.terminal_present = S._WORKER_TERMINAL_STATUSES.has(result.status)
        && await require('node:fs').promises.access(result.terminal_path).then(() => true, () => false);
    }
    if (result && result.agent_consumed === true && typeof S._deps.delegateWorker.markAgentConsumed === 'function') {
      try { S._deps.delegateWorker.markAgentConsumed(sessionId); } catch { /* expected: consumption receipt persistence is best-effort */ }
    }
    // Any status read of an already-terminal failed/exited worker acknowledges it --
    // stamps acknowledged_at exactly once (delegate-worker.js's markAcknowledged is
    // idempotent) and re-arms the retirement timer to the tighter of the two grace
    // windows. Best-effort: a read must never fail because retention bookkeeping hiccuped.
    if (result && S._WORKER_ACK_STATUSES.has(result.status)) {
      try { S._deps.delegateWorker.markAcknowledged(sessionId); } catch { /* expected: best-effort retention stamp; the status response itself must still succeed */ }
    }
    const includeReport = url && url.searchParams && url.searchParams.get('include_report') === '1';
    if (!includeReport) {
      delete result.report_text;
      delete result.report_text_truncated;
      // Kept as-is on purpose: the Memda lead view never reads this
      // non-include body -- packages/agent/memory/ctm-context-client/parts/02-program-lane.js:232 always
      // asks with `include_report=1`, so `final_result` reaches the lead view from the include body
      // and the advisory 'final_answer' text is carried there (see worker-mcp-routing.js#leadView).
      // Carrying final_result on the NON-include read would also make wait-payload.js's dedup count
      // it as the delivered report text (_deliveredText falls back to final_result), suppressing the
      // report FILE from every later include read.
      delete result.final_result;
    }
    // report_source tells us which file actually has the text -- 'report' (unchanged path)
    // or 'last_message' (the --output-last-message fallback read when the report itself
    // never landed; report_present stays false, status stays 'exited', but the lead
    // still gets readable text through the SAME include_report param and the SAME 64 KB cap).
    // The ONLY source that
    // must not read the file is 'final_result' -- it already carries the superseded final answer
    // in report_text (set by the reader), so the older interim file must never overwrite it.
    // 'last_message' reads the Codex fallback file exactly as before; every other payload keeps
    // reading report_path when report_present (the reader always pairs report_present with a
    // report_source, so this is the same set -- and a hand-built payload that omits report_source
    // keeps today's behaviour instead of silently losing its text).
    const readPath = result && result.report_source === 'last_message'
      ? result.last_message_path
      : (result && result.report_source !== 'final_result' && result.report_present ? result.report_path : null);
    if (includeReport && result && result.report_source === 'final_result' && typeof result.report_text === 'string') {
      const bytes = Buffer.from(result.report_text, 'utf8');
      result.report_text_truncated = bytes.length > S.WORKER_REPORT_TEXT_CAP_BYTES;
      result.report_text = bytes.subarray(0, S.WORKER_REPORT_TEXT_CAP_BYTES).toString('utf8').replace(/\uFFFD$/, '');
    }
    if (includeReport && readPath) {
      try {
        // main-thread-lint: readFile, never readFileSync -- this handler runs on the
        // server's single event loop and a worker's report can be arbitrarily large.
        const buf = await (S._deps.fs.promises || S._deps.fs).readFile(readPath);
        const truncated = buf.length > S.WORKER_REPORT_TEXT_CAP_BYTES;
        result.report_text = buf.slice(0, S.WORKER_REPORT_TEXT_CAP_BYTES).toString('utf8');
        result.report_text_truncated = truncated;
        // An
        // include_report=1 read of a report_ready worker that actually landed a read consumes it
        // -- stamps consumed_at exactly once, moving the retirement clock to the tighter
        // 60s-after-consumed grace. A FINALIZED final answer counts as the report too:
        // report_superseded:'finalization' with a last_message source lands here, and the
        // final_result source (no file to read) is stamped by the block just below. 'final_answer'
        // is advisory -- the read served the report FILE, so its consume stamp is this one.
        if (result.status === 'report_ready' && (result.report_source === 'report' || result.report_superseded === 'finalization')) {
          try { S._deps.delegateWorker.markConsumed(sessionId); } catch { /* expected: best-effort retention stamp */ }
        }
      } catch (err) {
        // expected: the report/last-message file can disappear between the presence check
        // and the read (worker cleanup, race with a fresh delegate) -- omit report_text
        // rather than fail the whole status response.
        result.report_text = '';
        result.report_text_truncated = false;
        result.report_text_error = err.code || 'report_read_failed';
      }
    }
    // A report_ready read whose
    // text is the SUPERSEDED final answer is a delivery of the report just like a file read. The
    // final_result branch above has no file to read (readPath is null when report_source is
    // 'final_result'), so its stamp needs its own site -- markConsumed is idempotent, so a worker
    // the report_source:'report' path (or an earlier read) already stamped is unaffected. Only
    // 'finalization' has no file to read; an advisory 'final_answer' served the report FILE and is
    // stamped by the block above instead.
    if (includeReport && result && result.status === 'report_ready' && result.report_superseded === 'finalization' && !readPath) {
      try { S._deps.delegateWorker.markConsumed(sessionId); } catch { /* expected: best-effort retention stamp */ }
    }
    // What an EARLIER read already handed to the lead, as this payload reports it, and
    // -- when this read is the one handing the text over -- the stamp that makes the next read say
    // so. Memda's lead view emits report_text iff this is false.
    result.report_previously_delivered = _reportPreviouslyDelivered(sessionId, result);
    // The text goes over once per generation -- a later read answers with
    // report_path + report_sha256 + report_already_returned instead (?verbose=1 keeps the text).
    if (S.workerObservability.isFinalWorkerStatus(result)) waitPayload.applyTerminalReportDedup(result, { url, workerId: sessionId, deliveredByWatch });
    return result;
  } catch (error) {
    throw error; // RETHROW: the single-id HTTP wrapper maps DelegateError status/code to the historical error shape; the whole-set wait names the worker with the error instead of failing its answer.
  }
}

exports.reapOnceEnabled = reapOnceEnabled;
exports.waitLeadNextStep = waitLeadNextStep;
exports.waitStatusLabel = waitStatusLabel;
exports.workerStatusReadPayload = workerStatusReadPayload;
exports._currentReportShas = _currentReportShas;
exports._terminalUndelivered = _terminalUndelivered;
