'use strict';

// The two cuts
// that shrink a wait answer, both called from the handlers with ONE line each.
//
// Measured from `mcp__memda__memda_worker_wait` / `mcp__memda__memda_worker_status`
// results: a `woke_on:"terminal"` wait carries the worker's whole report text -- the same report
// handed over again and again -- while a non-terminal wake (`timeout`, `advisory`, `watcher`)
// carries the woken worker's FULL status payload (its `event_receipts`, `request_budget`,
// `progress`, report counts) that a lead which must simply wait again never reads.
//
//   1. a NON-TERMINAL wake answers with the wake fact alone (slimNonTerminalPayload);
//   2. a terminal read hands `report_text` over ONCE per worker generation; a later wait or status
//      for that same generation answers with `report_path` + `report_sha256` +
//      `report_already_returned: true` instead of the text (applyTerminalReportDedup).
//
// Both are bypassed by `?verbose=1` (the caller explicitly wants the whole payload).

const crypto = require('node:crypto');

// The whole allowlist of a slim non-terminal answer. `workers` is the pre-existing 4-key summary,
// itself narrowed here to the three facts a lead re-issuing its wait uses.
const SLIM_TOP_KEYS = [
  'status', 'woke_on', 'ctm_session_id', 'generation', 'lead_wake', 'lead_wake_branch', 'lead_next_step',
  // A wake whose whole
  // point is the attention fact must keep it -- it is the newest `runtime_json.attention` entry
  // ({ kind, generation, tool, path, at_ms }), and on an `attention` wake it IS the answer.
  'attention',
];
const SLIM_WORKER_KEYS = ['ctm_session_id', 'status', 'terminal'];

// The three keys lib/api/sessions.js deletes unless ?include_report=1: the report text a repeat
// delivery withholds.
const REPORT_TEXT_KEYS = ['report_text', 'report_text_truncated', 'final_result'];

// "This generation's text was already handed over", keyed `${ctm_session_id}:${generation}`.
// In memory on purpose: a CTM restart forgets it and the text goes out once more, which
// is acceptable -- exactly one extra delivery, never a lost report.
const _returnedGenerations = new Map();
// A long-lived CTM with a very large fleet would otherwise hold one entry per worker generation
// forever; the oldest key (Map preserves insertion order) is dropped once the ceiling is reached.
const MAX_TRACKED_GENERATIONS = 4096;

function verboseRequested(url) {
  const params = url && url.searchParams;
  if (!params || typeof params.get !== 'function') return false;
  const raw = params.get('verbose');
  return raw === '1' || raw === 'true';
}

function returnedKey(workerId, generation) {
  return `${workerId}:${generation}`;
}

function reportAlreadyReturned(workerId, generation) {
  return _returnedGenerations.has(returnedKey(workerId, generation));
}

function _generationOf(payload) {
  const generation = Number(payload && payload.generation);
  return Number.isInteger(generation) && generation > 0 ? generation : 1;
}

// The text a read actually handed over, whichever of the two carriers this payload used.
function _deliveredText(payload) {
  if (payload && typeof payload.report_text === 'string' && payload.report_text) return payload.report_text;
  if (payload && typeof payload.final_result === 'string' && payload.final_result) return payload.final_result;
  return '';
}

function _rememberGeneration(key, digest) {
  _returnedGenerations.set(key, digest);
  while (_returnedGenerations.size > MAX_TRACKED_GENERATIONS) {
    const oldest = _returnedGenerations.keys().next();
    if (oldest.done) break;
    _returnedGenerations.delete(oldest.value);
  }
}

// A non-terminal wake answers with the wake fact and the worker SUMMARY only.
// Every heavy key of a status payload (the nested `worker` payload, `event_receipts`,
// `request_budget`, `progress`, report counts, watcher decisions) is dropped. `?verbose=1` returns
// the payload untouched.
function slimNonTerminalPayload(payload, { url = null, workerId = null } = {}) {
  if (!payload || typeof payload !== 'object' || verboseRequested(url)) return payload;
  const slim = {};
  for (const key of SLIM_TOP_KEYS) if (payload[key] !== undefined) slim[key] = payload[key];
  if (slim.ctm_session_id === undefined && workerId) slim.ctm_session_id = workerId;
  if (payload.workers !== undefined) slim.workers = _slimWorkers(payload.workers);
  return slim;
}

function _slimWorkers(workers) {
  if (!Array.isArray(workers)) return [];
  return workers.map((row) => {
    if (!row || typeof row !== 'object') return null;
    const slim = {};
    for (const key of SLIM_WORKER_KEYS) if (row[key] !== undefined) slim[key] = row[key];
    return slim;
  }).filter(Boolean);
}

// The caller must already have proved this read is of a FINAL status (a
// provisional `report_ready` is a live worker's interim text, not its report). The first
// read that carries text hands it over and records the generation; every later read of that same
// generation answers with the location, the digest and the fact, never the text. `?verbose=1`
// returns the payload untouched.
//
// `deliveredByWatch` is the caller's answer to "did the worker-watch hook already hand
// THIS lead this terminal fact BEFORE this read?" -- the one delivery channel this module cannot see,
// because the hook is a separate process (it writes the shared `.delivered` marker and prints
// "Worker <id> <status>: report <path>", which no read recorded here). The caller is the only place
// that can answer it: lib/api/sessions/parts/01-functions.js#workerStatusReadPayload writes that
// marker itself, so it must read it BEFORE its own write and pass the answer down. With the fact
// already delivered, this read still names the location and the digest -- it just does not send the
// text a second time (a report already re-sent to a lead the
// hook had already woken). The delivery is recorded like any other, so the next read of the
// generation is answered from the map. As everywhere else here, only a read that CARRIES text
// delivers, so a non-include read is untouched by the flag.
function applyTerminalReportDedup(payload, { url = null, workerId = null, deliveredByWatch = false } = {}) {
  if (!payload || typeof payload !== 'object' || verboseRequested(url)) return payload;
  const id = workerId || payload.ctm_session_id;
  if (!id) return payload;
  const key = returnedKey(id, _generationOf(payload));
  const delivered = _returnedGenerations.get(key);
  if (delivered) {
    for (const textKey of REPORT_TEXT_KEYS) delete payload[textKey];
    payload.report_sha256 = delivered;
    payload.report_already_returned = true;
    return payload;
  }
  const text = _deliveredText(payload);
  // A non-include read carries no text, so it delivers nothing and records nothing (the caller can
  // still ask for it later): the one delivery fact is the text itself.
  if (!text) return payload;
  const digest = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  _rememberGeneration(key, digest);
  payload.report_sha256 = digest;
  // The hook already delivered this fact (the caller read the shared marker before writing it), so
  // the text is withheld exactly as a repeat read withholds it -- with the digest of the withheld
  // text still named.
  if (deliveredByWatch === true) {
    for (const textKey of REPORT_TEXT_KEYS) delete payload[textKey];
    payload.report_already_returned = true;
    return payload;
  }
  payload.report_already_returned = false;
  return payload;
}

// The THIRD
// delivery channel -- the worker-watch hook, a separate process -- is the shared `.delivered` marker
// it writes next to the watcher's own wake (`lib/session-create/worker-watch.js#writeDelivered`).
// A read cannot see the hook's own output, so the marker IS the record, and it is generation-scoped
// (`deliveredCovers`: a HIGHER generation still delivers). Read synchronously, exactly as the
// watcher's collectors read it: a read that never records a marker (a callerless one) is unchanged,
// and an absent or unreadable marker means "not delivered" rather than a failed read.
function watchDeliveredFor(leadCtmSessionId, workerId, generation) {
  try {
    const lead = String(leadCtmSessionId || '');
    const worker = String(workerId || '');
    if (!lead || !worker) return false;
    const gen = Number.isInteger(Number(generation)) && Number(generation) > 0 ? Number(generation) : 1;
    const { isDelivered } = require('./worker-watch');
    return isDelivered(lead, worker, gen, require('../data-dir').getDataDir());
  } catch {
    /* expected: an unreadable marker records no delivery -- the caller answers exactly as it did
       before this fact existed, never with a failed read */
    return false;
  }
}

// The WRITE half of the same fact, moved verbatim out of
// lib/api/sessions/parts/01-functions.js#markWorkerDeliveredByRead: a terminal status a read
// is about to hand to the worker's OWN lead IS the delivery, so the caller (which proved that
// ownership) states it here and every later channel skips it. `leadCtmSessionId` is never invented:
// a callerless read passes '' and records nothing. Best-effort by construction -- a marker that
// cannot be written only means the next channel may repeat the fact, never that the read fails.
//
// A delivery record must follow
// the fact it delivers, so a marker is written only for a generation whose terminal is DURABLE --
// the payload's `retention.terminal_at` (the status reader's pure read of the row's own terminal
// stamp, written only at a real process exit, 02-retire-worker.js#markWorkerTerminal). The payload
// the one call site passes (lib/api/sessions/parts/03-functions.js#workerStatusReadPayload) is the
// reader's own result, so `retention` rides both the status route and the whole-set wait's nested
// `worker` payload. Without this gate a read of a LIVE generation could be classified terminal by
// mistake and record the delivery early, consuming the one wake, so the real terminal that follows
// is suppressed. With this gate that read records nothing and the watcher/notices deliver the
// fact once its terminal is durable -- the worst case is one repeated notice, never a lost wake.
async function recordReadDelivery({ leadCtmSessionId, workerId, payload } = {}) {
  try {
    const lead = String(leadCtmSessionId || '');
    const worker = String(workerId || '');
    if (!lead || !worker) return false;
    // The ONE final-status rule (report_ready | exited | failed, never a provisional report): a
    // provisional status is not terminal for the wait either, so it is not a delivery here.
    if (!require('./worker-observability').isFinalWorkerStatus(payload)) return false;
    // The generation's terminal must also be durable on the row, not merely asserted by a
    // status the reader may have misclassified. Nothing durable, nothing recorded.
    const durable = !!payload && !!payload.retention
      && typeof payload.retention.terminal_at === 'string' && payload.retention.terminal_at !== '';
    if (!durable) return false;
    const generation = Number.isInteger(payload && payload.generation) && payload.generation > 0 ? payload.generation : 1;
    const { markDeliveredByRead } = require('./worker-watch');
    return await markDeliveredByRead(require('../data-dir').getDataDir(), lead, worker, generation, Date.now());
  } catch (error) {
    // REPORT: a marker that cannot be written only means the watcher may report this fact once more;
    // the status read the caller asked for must still succeed.
    console.error('[worker-status] delivered-marker write failed:', (error && error.message) || error);
    return false;
  }
}

// Test-only: the map is process-global by design, so a suite resets it between cases.
function _resetForTest() {
  _returnedGenerations.clear();
}

module.exports = {
  slimNonTerminalPayload,
  applyTerminalReportDedup,
  watchDeliveredFor,
  recordReadDelivery,
  verboseRequested,
  reportAlreadyReturned,
  returnedKey,
  _resetForTest,
};
