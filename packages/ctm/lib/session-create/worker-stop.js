'use strict';

// The lead-owned stop verb. A lead that created a delegated worker can end it; the transcript,
// any report and the worker row stay (the worker can be resumed). Never touches a transcript
// file, DELETE /api/session, _hideWorker or the trash module.

const { checkCallerAuthority } = require('./worker-launch-sandbox');
// Stop resolves the caller through the SAME
// resolver as the create path -- today's CTM resolver first, then an ext: id -- so a stop by an
// external lead is owned by string equality on the ext id and needs no evidence.
const { resolveDelegateLead } = require('./external-lead');
const { isProxiedRecipe } = require('./worker-budget-setup');
const { killSessionProcess } = require('../session-class');
const { isWorkerProcessRunning } = require('./worker-observability');
const { NEXT_STEPS, nextStepFor } = require('../worker-failure-classify');

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ['after_turn', 'now'];
const MIN_GRACE_MS = 15000;
const MAX_GRACE_MS = 600000;
const TERMINAL_STATUSES = ['report_ready', 'exited', 'failed'];

function refuse(code, httpStatus, id, extra = {}) {
  return { accepted: false, code, ctm_session_id: id, http_status: httpStatus, ...extra };
}

function parseJsonObject(text) {
  if (typeof text !== 'string' || !text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; /* expected: a malformed launch/runtime row reads as empty */ }
}

// Liveness IS the shared predicate, so stop and
// resume agree by construction. The ability to SIGNAL stays separate -- `endSessionProcess` still
// requires a `ptyProcess` before it calls killSessionProcess, so `process_stopped` remains exactly
// "a live process was actually signalled".
function isAlive(session) {
  return isWorkerProcessRunning(session);
}

// Only a session that still HOLDS a pty can be signalled, so a live-but-process-less object
// never reaches killSessionProcess. This is the whole of the "ability to signal" half.
function isSignalable(session) {
  return isAlive(session) && !!session.ptyProcess;
}

// The live session behind a worker row, or null. The stop path and the terminal-row case below read the
// same injected source; a read that throws is "no live session to signal", never a stop that fails.
function lookupLiveSession(deps, id) {
  try { return typeof deps.getSession === 'function' ? deps.getSession(id) : null; } catch { return null; /* expected: no live session to signal */ }
}

// End a live session's process per the requested mode -- the one process-ending body the stop verb and
// its terminal-row branch share. `now` sends one immediate SIGTERM. `after_turn` arms the guard's
// budget poll (the proxy refuses the worker's next request) with one unref'd grace timer as the
// backstop; an un-journaled worker has no refusal to ride, so a stream observer ends it on its first
// new turn instead. Returns true only when a live process was signalled (mode `now`) or armed.
function endSessionProcess(session, { mode, graceMs, journaled }) {
  if (!session) return false;
  if (mode === 'now') {
    if (!isSignalable(session)) return false;
    killSessionProcess(session, 'worker_lead_stop', { signal: 'SIGTERM' });
    return true;
  }
  if (session._leadStopTimer) clearTimeout(session._leadStopTimer);
  if (typeof session._leadStopUnsubscribe === 'function') { session._leadStopUnsubscribe(); session._leadStopUnsubscribe = null; }
  const release = () => {
    if (typeof session._leadStopUnsubscribe === 'function') { session._leadStopUnsubscribe(); session._leadStopUnsubscribe = null; }
  };
  const timer = setTimeout(() => {
    session._leadStopTimer = null;
    release();
    if (isSignalable(session)) killSessionProcess(session, 'worker_lead_stop', { signal: 'SIGTERM' });
  }, graceMs);
  if (typeof timer.unref === 'function') timer.unref();
  const observer = session._workerTurnCounter;
  if (!journaled && observer && typeof observer.onEvent === 'function') {
    const unsubscribe = observer.onEvent((event) => {
      const type = event && event.type;
      if (type !== 'turn' && type !== 'terminal') return;
      release();
      if (type !== 'turn') return;
      if (session._leadStopTimer) clearTimeout(session._leadStopTimer);
      session._leadStopTimer = null;
      if (isSignalable(session)) killSessionProcess(session, 'worker_lead_stop', { signal: 'SIGTERM' });
    });
    session._leadStopUnsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
  }
  session._leadStopTimer = timer;
  return isAlive(session);
}

async function stopWorkerSession(ctmSessionId, { mode = 'after_turn', reason = '', graceMs = 120000, parentAgentSessionId, remoteIsLoopback } = {}, deps, helpers = {}) {
  const id = String(ctmSessionId || '');
  // 1. input validation
  if (!SESSION_ID_RE.test(id)) return refuse('session_invalid', 400, id);
  if (!MODES.includes(mode)) return refuse('mode_invalid', 400, id, { message: "mode must be 'after_turn' or 'now'" });
  if (!Number.isInteger(graceMs) || graceMs < MIN_GRACE_MS || graceMs > MAX_GRACE_MS) {
    return refuse('grace_ms_invalid', 400, id, { message: `grace_ms must be an integer in ${MIN_GRACE_MS}..${MAX_GRACE_MS}` });
  }
  const reasonText = typeof reason === 'string' ? reason.slice(0, 512) : '';

  // 2. caller authority (same 403 bodies as resume)
  let callerParentId = '';
  try {
    // The resolver the create path uses, with the stop path's own CTM resolver as its
    // base; `remoteIsLoopback` is the gate the external branch reads (no evidence on a stop).
    const authority = await checkCallerAuthority(
      deps,
      { parentAgentSessionId: String(parentAgentSessionId == null ? '' : parentAgentSessionId), checkCwd: false, remoteIsLoopback },
      { resolveParent: (d, input) => resolveDelegateLead(d, input, helpers.resolveParent) },
    );
    callerParentId = String(authority.parent_ctm_session_id || '');
  } catch (error) {
    if (error.code === 'worker_nesting_refused' || error.code === 'worker_exceeds_lead_sandbox') {
      return refuse(error.code, 403, id, { message: error.message });
    }
    if (error.code === 'caller_unresolved') {
      return refuse('caller_unresolved', 403, id, { message: error.message, reason: error.reason, next_step: error.next_step });
    }
    return refuse(error.code || 'worker_stop_failed', Number(error.status) || 400, id, { message: error.message || 'Worker stop was blocked.' });
  }

  // 3. ownership: only the recorded parent lead may stop its worker
  let row = null;
  try { row = deps.dbModule.getWorkerSession(id); } catch { row = null; /* expected: an unreadable row is reported as not found */ }
  if (!row) return refuse('worker_not_found', 404, id, { message: 'No delegated worker exists for this CTM session.' });
  if (String(row.parent_ctm_session_id || '') !== callerParentId) {
    return refuse('worker_not_owned', 403, id, { message: 'Only the lead that created this worker can stop it.', next_step: nextStepFor({ code: 'worker_not_owned' }) });
  }

  // A dead process with an unstamped row is repaired first
  // so the verb below answers the truth (already_terminal), never 'stopping' on a process that no longer exists.
  let repaired = null;
  if (typeof helpers.repairExitedWorkerRow === 'function') {
    try { repaired = helpers.repairExitedWorkerRow(id) || null; } catch { repaired = null; /* expected: a repair that throws leaves the row as read; the stop proceeds on the row's own truth */ }
    if (repaired) { try { row = deps.dbModule.getWorkerSession(id) || row; } catch { /* expected: keep the row already read */ } }
  }

  // 4. idempotent on a terminal worker -- or on a repaired one whose stamp is still riding the retry
  if (repaired || row.terminal_at || TERMINAL_STATUSES.includes(String(row.terminal_status || ''))) {
    // The row can already read terminal while its
    // process is still alive -- the worker wrote its report and the CLI has not exited. End that
    // process here, per the requested mode, exactly as an explicit stop would (`process_stopped` reports it), so
    // the lead's stop verb is never a no-op that leaves resume answering worker_busy. The terminal
    // stamp is untouched and no stop record is written: this is not a new stop, only the exit of one.
    const lingering = lookupLiveSession(deps, id);
    // `process_stopped` is the SIGNAL outcome -- a live process that actually holds a pty --
    // never the bare liveness predicate (isAlive no longer implies a ptyProcess).
    const processStopped = !!lingering && isSignalable(lingering);
    if (processStopped) endSessionProcess(lingering, { mode, graceMs, journaled: false });
    return refuse('already_terminal', 200, id, {
      terminal_status: row.terminal_status || '', generation: Number(row.generation || 1), status: 'terminal', repaired, process_stopped: processStopped,
    });
  }

  // 5. the stop record: journaled by the proxy for a proxied worker, on the row for a proxyless one
  const generation = Number(row.generation || 1);
  const at = Date.now();
  const record = { type: 'stop', kind: 'worker_lead_stop', generation, mode, reason: reasonText, requestedBy: callerParentId, at };
  let journaled = false;
  if (isProxiedRecipe(parseJsonObject(row.launch_json)) && deps.oauthProxySupervisor && typeof deps.oauthProxySupervisor.stopWorkerBudget === 'function') {
    try {
      const result = await deps.oauthProxySupervisor.stopWorkerBudget(id, record);
      journaled = !!(result && result.accepted === true);
    } catch (error) {
      console.warn(`[worker-stop] proxy stop not journaled (${String(error && error.code || 'admin_request_failed').slice(0, 48)})`);
      /* REPORT: falls through to the row record + the process kill below */
    }
  }
  if (!journaled) {
    try {
      const runtime = parseJsonObject(row.runtime_json);
      deps.dbModule.updateWorkerSession(id, { runtime_json: JSON.stringify({ ...runtime, leadStop: record }) });
    } catch (error) {
      console.warn(`[worker-stop] stop record not persisted (${String(error && error.code || 'persist_failed').slice(0, 48)})`);
    }
  }

  // 6. end the process: now = immediate SIGTERM; after_turn = the guard's budget poll kills when the
  // proxy refuses the next request, with one unref'd grace timer as the backstop. A proxyless worker has
  // no proxy refusal, so the first new turn after the stop (stream observer) ends it; the timer still backstops.
  endSessionProcess(lookupLiveSession(deps, id), { mode, graceMs, journaled });

  // 7.
  return { accepted: true, ctm_session_id: id, generation, mode, status: 'stopping', stop_record_at_ms: at, next_step: NEXT_STEPS.worker_lead_stop };
}

module.exports = { stopWorkerSession };
