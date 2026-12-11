'use strict';

const path = require('path');
const { captureWorkerProgress } = require('./worker-progress');
const { classifyFailure } = require('../worker-failure-classify');
const { terminalBudgetFailure, budgetEvidence } = require('../model-proxy/request-budget');
const { enqueueNotice, markWorkerLive } = require('./worker-notices');
// The ONE predicate that says "this stop is a credential release, not a
// verdict on the work" -- shared with worker-budget-setup.js's failure RANKING so the two readers of
// the same field can never disagree again.
const { isCredentialRelease } = require('./worker-budget-setup');
const { startWaitWatcher } = require('./worker-wait-watcher');
const { taskSpend } = require('./worker-task-spend');
const { boolFlag } = require('../env-flags');
// The terminal
// completeness check is its own module; this file only wires it into the terminal path and keeps the
// existing dependency/runtime seams.
const { createWorkerCompleteness, TERMINAL_RUNTIME_WRITE_RETRY } = require('./worker-completeness');
// The terminal runtime_json
// writers are replay-safe read-modify-writes (each attempt re-reads the row), so a transient busy
// write lock is waited out through the repo's ONE bounded busy-retry helper instead of rejecting the
// step. Never a second loop and never a blocking wait: the main-thread write lock is fail-fast, so
// the wait is an awaited setTimeout inside this helper. The retry BUDGET is the one shared constant
// exported by worker-completeness.js (sized for the observed contention), not a copy defined here.
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');

const PROGRESS_CACHE_MS = 5000;
const EVENT_RECEIPT_LIMIT = 32;
const READ_ONLY_ADVISORY_TURN_THRESHOLD = 40;
const NO_WRITE_ADVISORY_TURN_THRESHOLD = 20;
const NO_WRITE_TERMINAL_TURN_THRESHOLD = 40;
const EVENT_PRECEDENCE = { started: 0, progress: 1, advisory: 2, terminal: 3 };
// The terminal snapshot of the worker's touched-file set is bounded exactly like
// worker-progress.js's changedPaths, so the two never disagree on what "the diff" is.
const MAX_TOUCHED_PATHS = 256;
const WORKER_FINAL_RESULT_CAP_BYTES = 64 * 1024;
// The ONE report-text byte cap, shared by the status reader
// (delegate-worker.js counts citations from the bounded text) and the ?include_report=1 reader
// (lib/api/sessions.js). Same 64 KiB as the final-result cap.
const WORKER_REPORT_TEXT_CAP_BYTES = 64 * 1024;
const FILE_PROBE_TTL_MS = 2000;
const THROTTLED_WINDOW_MS = 60000;

function probeCachedFileState(session, now, readPresence) {
  const running = isWorkerProcessRunning(session);
  const nowMs = now();
  const cached = running ? session._workerFileProbe : null;
  if (cached && nowMs >= cached.at && nowMs - cached.at < FILE_PROBE_TTL_MS) return cached;
  const probe = { at: nowMs, ...readPresence() };
  if (running) session._workerFileProbe = probe;
  return probe;
}

// Every exit-sourced failure names its killer. exitSignal/killReason
// come from the PTY exit handlers' session._exitSignal and the kill helper's session._killReason;
// they ride through classifyFailure as the `exit` block + code so the lead never reads a bare
// `code: ''` (exit 129 / SIGHUP previously had no explaining field at all).
// The proxy budget is polled every 15 s (worker-progress-guard BUDGET_TICK_MS); eight ticks of slack before a stale 429 horizon is ignored.
const EXIT_THROTTLE_RECENCY_MS = 120_000;
function computeExitFailure({ terminal, exitCode, exitSignal = null, killReason = null, maxTurns, turns, lastThrottle = null, now = Date.now, stopRecord = null, leadStop = null, hostClosed = false }) {
  if (killReason === 'worker_lead_stop') {
    // The lead's stop: the proxy's journaled record (stopRecord) first, then the proxyless runtime_json.leadStop, else an empty stop -- never a storage error.
    const record = stopRecord || leadStop || {};
    return classifyFailure({ source: 'exit', code: 'worker_lead_stop', message: 'stopped by the lead', exit: { code: exitCode ?? null, signal: exitSignal ?? null, kill_reason: killReason },
      stop: { mode: record.mode ?? null, reason: record.reason ?? null, requested_at_ms: record.at ?? null, requested_by: record.requestedBy ?? null } });
  }
  if (killReason === 'worker_budget_stop') {
    // The proxy's journaled stop is read first (failureForGeneration); reaching here means the kill had no stop record.
    if (!(terminal && terminal.ok === true)) { // checked before the stream terminal: the CLI's own 403 text is never the verdict
      const failure = classifyFailure({ source: 'exit', code: 'worker_budget_storage_error', message: 'budget stop without a journaled stop record', exit: { code: exitCode ?? null, signal: exitSignal ?? null, kill_reason: killReason } });
      return failure.class === 'budget' ? failure : { ...failure, class: 'terminal' };
    }
  }
  if (terminal && terminal.ok === false) {
    const turnStop = terminal.subtype === 'error_max_turns';
    const nowMs = typeof now === 'function' ? now() : Date.now();
    const throttled = terminal.http_status === 429 && lastThrottle && Number.isSafeInteger(lastThrottle.retryAfterMs) && Number.isSafeInteger(lastThrottle.at) && (nowMs - lastThrottle.at) <= EXIT_THROTTLE_RECENCY_MS;
    return classifyFailure({ source: 'stream', ...(throttled ? { retry_after_ms: Math.max(0, lastThrottle.retryAfterMs - (nowMs - lastThrottle.at)) } : {}), http_status: terminal.http_status, code: terminal.code || '', message: terminal.message, subtype: terminal.subtype, ...(turnStop ? { limit: maxTurns, used: turns } : {}) });
  }
  // The session's HOST was shut
  // down under the worker (session-host-manager.js's hostClosed:true), so the exit is a host loss,
  // never a CLI crash: name it worker_host_lost and keep the transcript's resume as the remedy.
  if (hostClosed === true && !killReason && !(terminal && terminal.ok === true)) {
    return classifyFailure({ source: 'exit', code: 'worker_host_lost', message: 'the worker\'s session host was shut down under it', exit: { code: exitCode ?? null, signal: exitSignal ?? null, kill_reason: null, host_closed: true } });
  }
  if ((exitCode != null && exitCode !== 0) || killReason) {
    if (!(terminal && terminal.ok === true)) return classifyFailure({ source: 'exit', message: `worker process exited with code ${exitCode}`, code: killReason || '', exit: { code: exitCode ?? null, signal: exitSignal ?? null, kill_reason: killReason || null } });
  }
  return null;
}

function boundedWorkerText(value) {
  if (typeof value !== 'string' || !value) return null;
  return Buffer.from(value, 'utf8').subarray(0, WORKER_FINAL_RESULT_CAP_BYTES).toString('utf8').replace(/\uFFFD$/, '');
}

function isColdDeferredSession(session) {
  return !!session && session._restoreDeferred === true && session.pid == null && !session.ptyProcess;
}

// ONE process-exit truth. A
// handed-off PTY reports a signal exit as `{exitCode: null, exitSource: 'eof'}`, so `_exitCode`
// alone can never say "a process is still running" -- the observed exit EVENT is the truth.
// `recordSessionExit` is the one writer every exit handler calls; `workerProcessExited` /
// `isWorkerProcessRunning` are the one reader pair every liveness site calls, so nine hand-written
// `_exitCode == null` tests can never diverge again.
/** The one exit writer: stamp the code/signal/source AND the "exited" flag, whatever the code is.
 *  @param {object} session the live session object
 *  @param {{exitCode?:number|null, signal?:string|null, exitEvent?:object|null}} [exit]
 *  @returns {object} the same session (for chaining) */
function recordSessionExit(session, { exitCode, signal, exitEvent } = {}) {
  if (!session || typeof session !== 'object') return session;
  session._exitCode = exitCode;
  session._exitSignal = signal ?? null;
  session._exitHostClosed = exitEvent?.hostClosed === true;
  session._processExited = true;
  session._exitSource = String(exitEvent?.exitSource || '');
  // Resolve every whenProcessExited waiter
  // from the ONE exit writer, so a resume waiting on an exit already under way is woken by the exit
  // event itself -- never by a poll or a guessed timer. The array is drained and deleted first, so a
  // waiter re-registering from its own resolve still gets a fresh array.
  if (Array.isArray(session._processExitWaiters)) {
    const waiters = session._processExitWaiters;
    delete session._processExitWaiters;
    for (const resolve of waiters) resolve();
  }
  // One observable line per worker exit with no code, so the next incident's inference is
  // directly readable (a null code is exactly what a handed-off PTY reports).
  if (session.agentRole === 'worker' && exitCode == null) {
    console.warn(`[worker-exit] session=${String(session.id).slice(0, 8)} code=null source=${session._exitSource || 'none'}`);
  }
  return session;
}

/** Resolve true once this session's process exit has been recorded (recordSessionExit),
 *  false after timeoutMs. Resolves true on the next tick when workerProcessExited(session) already
 *  holds. The timer is unref'd and removed on resolve; the waiter is removed on timeout.
 *  @param {object} session  live session object
 *  @param {number} timeoutMs  >= 0
 *  @returns {Promise<boolean>} */
function whenProcessExited(session, timeoutMs) {
  if (workerProcessExited(session)) return Promise.resolve(true);
  if (!session || typeof session !== 'object') return Promise.resolve(false);
  const ms = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 0;
  return new Promise((resolve) => {
    const waiters = session._processExitWaiters || (session._processExitWaiters = []);
    let settled = false;
    const waiter = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const list = session._processExitWaiters;
      if (Array.isArray(list)) {
        const index = list.indexOf(waiter);
        if (index >= 0) list.splice(index, 1);
        if (!list.length) delete session._processExitWaiters;
      }
      resolve(false);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref(); // never holds the event loop open for a status wait
    waiters.push(waiter);
  });
}

/** true once any process exit was observed for this session object, whatever its code. The exit
 *  event (`_processExited`) is the truth; the park/dsh `_exited` flag and a non-null code are the
 *  two historical spellings of the same fact, kept so sessions from before the flag read the same.
 *  @param {object|null|undefined} session
 *  @returns {boolean} */
function workerProcessExited(session) {
  return !!session && (session._processExited === true || session._exited === true || session._exitCode != null);
}

/** The one liveness rule: a session object exists, is not a cold restore placeholder, and has not
 *  exited. Replaces every hand-written `_exitCode == null` test.
 *  @param {object|null|undefined} session
 *  @returns {boolean} */
function isWorkerProcessRunning(session) {
  return !!session && !isColdDeferredSession(session) && !workerProcessExited(session);
}

function parseObjectJson(value) {
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// Lead-side long-poll waiters. A waiter is a promise + one unref'd timer; no polling, no progress capture.
// ONE wake path. Every waiter -- single-worker (waitForWorkerChangeHandle) and
// whole-set (waitForWorkers) -- is the same record shape in the same per-id registry; a whole-set
// waiter simply registers under several ids and additionally holds one humanSubmit listener for its
// lead. finish() is the single resolution gate: it clears the timer, removes every
// registration (all watched sets + the human-input listener) and resolves exactly once.
const _waiters = new Map();
function _removeWaiterRegistration(waiter, ctmSessionId) {
  const set = _waiters.get(ctmSessionId);
  if (!set || !set.has(waiter)) return;
  set.delete(waiter);
  if (!set.size) _waiters.delete(ctmSessionId);
}
const _liveWaiters = new Set(); // every not-yet-resolved waiter, once each (waiterCount counts waiters, not registrations)
function _finishWaiter(waiter, why, workerId, detail) {
  if (waiter.done) return;
  waiter.done = true;
  clearTimeout(waiter.timer);
  // A resolved waiter stops its watcher first, so a late model reply is dropped
  // (stop() marks the watcher dead) and no interval timer outlives the wait.
  if (waiter.watch) {
    try { waiter.watch.stop(); }
    catch { /* expected: a watcher stop failure never blocks the resolve */ }
    waiter.watch = null;
  }
  for (const id of waiter.watchedIds) _removeWaiterRegistration(waiter, id);
  _liveWaiters.delete(waiter);
  if (waiter.onHumanSubmit) {
    const { humanInputEvents } = require('./human-input-events');
    humanInputEvents.removeListener('humanSubmit', waiter.onHumanSubmit);
    waiter.onHumanSubmit = null;
  }
  const result = { why, workerId: workerId != null ? workerId : null };
  // The watcher's own result fields exist only on a waiter that ran one -- a caller with
  // no watcher sees exactly today's `{ why, workerId }` shape.
  if (waiter.decisions) {
    result.detail = detail || null;
    result.decisions = waiter.decisions;
  }
  waiter.resolve(result);
}
function waitForWorkers({ workerIds, rows, watchIds, leadId, waitMs, generationById, watchMode, callModel, getStatus, readTail, workerRoute } = {}) {
  // A whole-set
  // caller hands its worker ROWS. The WAITER keeps every row's id (a resumed generation of a
  // finished worker still wakes the lead with `woke_on: 'generation'`), while the WATCHER's
  // targets shrink to the rows that are not terminal. A caller handing workerIds keeps today's
  // behaviour exactly: watchIds when given, else every id.
  const rowList = Array.isArray(rows) ? rows : null;
  const idOf = (row) => String((row && row.ctm_session_id) || '');
  const ids = rowList
    ? rowList.map(idOf).filter(Boolean)
    : (Array.isArray(workerIds) ? workerIds.map((id) => String(id || '')).filter(Boolean) : []);
  const watch = rowList
    ? rowList.filter((row) => !isTerminalWorkerRow(row)).map(idOf).filter(Boolean)
    : (Array.isArray(watchIds) ? watchIds.map((id) => String(id || '')).filter(Boolean) : ids);
  // A waiter handed the lead's ROW SET is a whole-set wait;
  // one handed ids (the single-id wait) asked for exactly those workers. The distinction is what a
  // re-published terminal receipt for an already-delivered generation must respect below.
  const wholeSet = rowList !== null;
  if (!ids.length) {
    // No watched workers: the wait is still meaningful for a lead (a user_input wake with no
    // workers running), so register the human-input listener alone and resolve it through the
    // same finish gate.
    const empty = { generationById: {}, wholeSet };
    return waitForWorkersWithListener([], leadId, waitMs, empty);
  }
  return waitForWorkersWithListener(ids, leadId, waitMs, { generationById, watchMode, callModel, getStatus, readTail, workerRoute, watchIds: watch, wholeSet });
}
function waitForWorkersWithListener(ids, leadId, waitMs, state) {
  let release = () => {};
  let setGeneration = () => {};
  const promise = new Promise((resolve) => {
    const waiter = {
      generationByCtmId: new Map(Object.entries(state.generationById || {}).map(([k, v]) => [String(k), v])),
      watchedIds: [],
      onHumanSubmit: null,
      // True for a waiter registered over a lead's row set (the whole-set wait).
      wholeSet: state.wholeSet === true,
      done: false,
      resolve,
    };
    const finish = (why, workerId, detail) => _finishWaiter(waiter, why, workerId, detail);
    waiter.finish = finish;
    waiter.timer = setTimeout(() => finish('timeout'), Math.max(0, Number(waitMs) || 0));
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    for (const id of ids) {
      if (!_waiters.has(id)) _waiters.set(id, new Set());
      _waiters.get(id).add(waiter);
      waiter.watchedIds.push(id);
    }
    _liveWaiters.add(waiter);
    if (leadId != null && String(leadId).trim()) {
      const { humanInputEvents } = require('./human-input-events');
      waiter.onHumanSubmit = (submittedId) => {
        if (String(submittedId) === String(leadId)) finish('user_input', null);
      };
      humanInputEvents.on('humanSubmit', waiter.onHumanSubmit);
    }
    release = () => finish('timeout');
    // The watcher parks BESIDE the waiter -- one tick per watched worker, the
    // worker's own pinned model, and a `watcher`/`watcher_unavailable` wake through the same
    // finish gate as every code wake. It is started only when the caller wired one (a caller
    // with no watchMode/callModel keeps today's behaviour untouched).
    // The watcher's targets are watchIds, never the waiter's own ids -- a whole-set
    // wait over rows that are all terminal arms no watcher at all (an empty live set).
    const watchIds = Array.isArray(state.watchIds) ? state.watchIds : ids;
    if (watchIds.length && state.watchMode !== 'off' && typeof state.callModel === 'function') {
      waiter.decisions = [];
      waiter.watch = startWaitWatcher({
        workerIds: watchIds,
        mode: state.watchMode || 'on',
        wake: (why, detail) => finish(why, detail && detail.worker_id, detail),
        onDecision: (d) => waiter.decisions.push(d),
        callModel: state.callModel,
        getStatus: state.getStatus,
        readTail: state.readTail,
        workerRoute: state.workerRoute,
        // The terminal test the tick applies to a status read is this module's own
        // isFinalWorkerStatus -- a provisional report_ready (worker still alive) is NOT final.
        isFinal: isFinalWorkerStatus,
      }) || null;
    }
    // A waiter registered before the caller knows a worker's current generation (undefined
    // wakes on any generation notice) is narrowed per worker once the first status read lands.
    setGeneration = (workerId, value) => { if (!waiter.done) waiter.generationByCtmId.set(String(workerId), value); };
  });
  return { promise, release, setGeneration };
}

// The watcher's PRODUCTION model call. It rides the lane every other CTM
// background completion uses (lib/background-llm.js -> Memda's background-completion
// endpoint), so the resolved provider, the fallback chain and the circuit breakers stay the
// routing authority's and CTM builds no provider client of its own. The pin is the caller's
// `model` (the worker row's own route_alias + ':' + model, never a second route).
// A failure -- transport, an unroutable pin (route_throttled / route_unavailable /
// model_not_found), or a non-2xx decision -- answers `{ ok: false, error }`, which is exactly
// what the watcher's consecutive-failure counter reads.
function createWaitWatcherCallModel() {
  return async function callWaitWatcherModel({ feature, model, system, messages, maxTokens, timeoutMs, sessionId }) {
    let llm;
    try {
      llm = require('../background-llm');
      // The watcher never takes a second route. background-llm's last-ditch Ollama hop
      // fires on a Memda transport error unless the fallback setting is off, so this call
      // carries an env copy with it off -- a transport failure is then `{ ok: false }` and the
      // consecutive-failure counter ends the watcher with `watcher_unavailable`.
      const env = { ...process.env, CTM_BACKGROUND_LLM_FALLBACK_PROVIDER: 'off' };
      // The tick's `sessionId` is the watched worker's ctm_session_id (the
      // per-worker tick). background-llm.js forwards it into the POST body only when it is a
      // non-empty string, and Memda's ledger then keys the row by it -- so the cell's watcher
      // spend is exactly the ledger rows of that cell's own workers.
      const reply = await llm.callBackgroundLlm(messages, {
        task: feature, model, system, maxTokens, timeoutMs, env,
        ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      });
      const text = typeof reply?.text === 'string' ? reply.text : llm.extractBackgroundLlmText(reply);
      return { ok: true, text };
    } catch (error) {
      return { ok: false, error: String((error && (error.code || error.message)) || 'watch_call_failed').slice(0, 200) };
    }
  };
}

// A route waiter is the same record shape in the same `_waiters` registry, under the key
// `route:<alias>`. Timer = min(waitMs, remaining hold) when the snapshot has a horizon, else waitMs.
// The registration/wake checks read snapshot() (never admit()) so a wait is never counted as a refusal.
let _routeSubscribed = new WeakSet(); // one onChange subscription per admission module, created lazily
function _resetRouteSubscriptionsForTest() { _routeSubscribed = new WeakSet(); } // test-only: admission._reset() drops its listeners
function _routeHeld(admission, alias) {
  const row = admission.snapshot()[alias];
  return !!(row && row.reason != null);
}
function _ensureRouteSubscription(admission) {
  if (_routeSubscribed.has(admission)) return;
  _routeSubscribed.add(admission);
  admission.onChange((changedAlias) => {
    if (!_routeHeld(admission, changedAlias)) _wakeWaiters('route:' + changedAlias, 'route_clear');
  });
}
function waitForRouteClear({ alias, leadId, waitMs, admission } = {}) {
  // `ctm-proxy` is not an admission route. It is proxy-hold.js's typed
  // episode, proved clear by the probe below -- the same alias `?route=` already serves, so no
  // new endpoint and no new MCP tool.
  if (alias === require('./proxy-hold').PROXY_HOLD_ROUTE) return _waitForProxyHoldClear({ leadId, waitMs });
  const adm = admission || require('../worker-admission');
  const key = 'route:' + String(alias);
  if (!_routeHeld(adm, alias)) {
    return { promise: Promise.resolve({ why: 'route_clear', workerId: null }), release() {} };
  }
  _ensureRouteSubscription(adm);
  let release = () => {};
  const promise = new Promise((resolve) => {
    const waiter = { generationByCtmId: new Map(), watchedIds: [key], onHumanSubmit: null, done: false, resolve };
    waiter.finish = (why, workerId) => _finishWaiter(waiter, why, workerId);
    const row = adm.snapshot()[alias];
    const horizon = row && typeof row.throttled_until === 'string' ? Date.parse(row.throttled_until) - Date.now() : NaN;
    const base = Math.max(0, Number(waitMs) || 0);
    // +1 ms: a throttle timestamp exactly WINDOW_MS old is still counted (prune uses `<`), so a
    // timer landing on the horizon itself would read `timeout` one tick before the route clears.
    const ms = Number.isFinite(horizon) ? Math.max(0, Math.min(base, horizon + 1)) : base;
    waiter.timer = setTimeout(() => waiter.finish(_routeHeld(adm, alias) ? 'timeout' : 'route_clear', null), ms);
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    if (!_waiters.has(key)) _waiters.set(key, new Set());
    _waiters.get(key).add(waiter);
    _liveWaiters.add(waiter);
    if (leadId != null && String(leadId).trim()) {
      const { humanInputEvents } = require('./human-input-events');
      waiter.onHumanSubmit = (submittedId) => {
        if (String(submittedId) === String(leadId)) waiter.finish('user_input', null);
      };
      humanInputEvents.on('humanSubmit', waiter.onHumanSubmit);
    }
    release = () => waiter.finish('timeout', null);
  });
  return { promise, release: () => release() };
}

// The one probe body for the proxy hold: start(), waitForHealth({timeoutMs:2000}), pushRoutesNow().
// Success proves an authenticated admin channel AND a
// readable Memda route store; anything else throws, and proxy-hold.js schedules the next attempt
// with its own backoff. Required lazily so this module never drags the supervisor in at import.
function _proxyHoldProbe() {
  return async () => {
    const sup = require('../oauth-proxy-supervisor');
    sup.start();
    if (!(await sup.waitForHealth({ timeoutMs: 2000 }))) throw new Error('proxy not healthy');
    await sup.pushRoutesNow();
  };
}

// The `ctm-proxy` waiter: proxy-hold.js owns the episode and the shared probe loop; this wrapper
// only adds the lead's human-input wake, exactly as the throttle branch above does, and keeps the
// `{promise, release}` contract (and the `{why, workerId}` resolution shape) sessions.js reads.
function _waitForProxyHoldClear({ leadId, waitMs } = {}) {
  const proxyHold = require('./proxy-hold');
  const handle = proxyHold.waitForClear({ waitMs, probe: _proxyHoldProbe() });
  let release = () => {};
  const promise = new Promise((resolve) => {
    const waiter = { done: false, onHumanSubmit: null };
    waiter.finish = (why) => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.onHumanSubmit) {
        const { humanInputEvents } = require('./human-input-events');
        humanInputEvents.removeListener('humanSubmit', waiter.onHumanSubmit);
        waiter.onHumanSubmit = null;
      }
      resolve({ why, workerId: null });
    };
    release = () => { waiter.finish('timeout'); handle.release(); };
    handle.promise.then((result) => waiter.finish((result && result.why) || 'timeout'), () => waiter.finish('timeout'));
    if (leadId != null && String(leadId).trim()) {
      const { humanInputEvents } = require('./human-input-events');
      waiter.onHumanSubmit = (submittedId) => {
        if (String(submittedId) === String(leadId)) waiter.finish('user_input');
      };
      humanInputEvents.on('humanSubmit', waiter.onHumanSubmit);
    }
  });
  return { promise, release: () => release() };
}
function waitForWorkerChange(ctmSessionId, { generation, waitMs } = {}) {
  return waitForWorkerChangeHandle(ctmSessionId, { generation, waitMs }).promise;
}
function waitForWorkerChangeHandle(ctmSessionId, { generation, waitMs } = {}) {
  // The single-worker handle IS the whole-set shape over one id. The promise keeps the
  // historical bare-`why` resolution (existing callers assert it); only the registration is shared.
  const handle = waitForWorkers({ workerIds: [ctmSessionId], leadId: null, waitMs, generationById: { [String(ctmSessionId)]: generation } });
  return {
    promise: handle.promise.then((result) => result.why),
    release: handle.release,
    setGeneration: (value) => handle.setGeneration(ctmSessionId, value),
  };
}
// The read
// path's per-generation delivery stamp, written into the row's own runtime_json by
// lib/api/sessions/parts/01-functions.js (REPORT_DELIVERED_RUNTIME_KEY there, the ONE writer). Read
// here -- rather than imported -- so this module keeps no dependency on the API layer; `null`/absent
// means nothing was ever handed to the lead. A falsy CTM_WORKER_WAIT_REAP_ONCE (default ON in
// lib/env-flags.js) restores the earlier wake, so the rollback is whole-rule, not half of it.
const REPORT_DELIVERED_RUNTIME_KEY = 'report_delivered_generation';

/** True when `generation` of this worker has already been handed to its lead: the terminal receipt
 *  says nothing new to a whole-set waiter. The flag is read at CALL time.
 *  @param {object|null|undefined} runtime the row's parsed runtime_json
 *  @param {number} generation the receipt's own generation
 *  @returns {boolean} */
function terminalDeliveredFor(runtime, generation) {
  if (!boolFlag('CTM_WORKER_WAIT_REAP_ONCE', true)) return false;
  const delivered = Number(runtime && runtime[REPORT_DELIVERED_RUNTIME_KEY]);
  return Number.isInteger(delivered) && delivered > 0 && delivered >= Number(generation);
}

function _wakeWaiters(ctmSessionId, why, generation, { skipDeliveredWholeSet = false } = {}) {
  const set = _waiters.get(ctmSessionId);
  if (!set) return;
  for (const waiter of [...set]) {
    // A 'terminal'
    // receipt for a generation this lead has ALREADY been handed says nothing new to a whole-set
    // waiter -- the reap-once selection would not answer with that worker anyway, so waking it only
    // spends the lead's call and hides the workers that are still live (a duplicate answer).
    // A single-id waiter asked for exactly this worker and keeps today's
    // behaviour: its own read is what re-delivers the status.
    if (why === 'terminal' && skipDeliveredWholeSet && waiter.wholeSet === true) continue;
    // 'advisory' is an event, not a state: only waiters armed before the notify are woken, with no generation comparison.
    if (why === 'generation') {
      const known = waiter.generationByCtmId ? waiter.generationByCtmId.get(String(ctmSessionId)) : waiter.generation;
      if (!(Number(generation) !== Number(known))) continue;
    }
    waiter.finish(why, ctmSessionId);
  }
}
function notifyWorkerGeneration(ctmSessionId, generation) { _wakeWaiters(ctmSessionId, 'generation', generation); }
function notifyWorkerAdvisory(ctmSessionId) { _wakeWaiters(ctmSessionId, 'advisory'); }
// The wait-mode half of an attention fact. 'attention' is an EVENT, exactly like 'advisory': only
// waiters armed BEFORE the notify are woken, and there is NO generation comparison (the fact is
// the first refusal of the CURRENT generation, which is the only generation a waiter can be
// parked on). The wait answer carries it as `woke_on:"attention"`.
function notifyWorkerAttention(ctmSessionId) { _wakeWaiters(ctmSessionId, 'attention'); }
function waiterCount() { return _liveWaiters.size; }

function createWorkerEventPublisher({ recordSessionDiagnostic, getClients, isSubscribed, send } = {}) {
  return function publishWorkerEvent(receipt) {
    const parentId = String(receipt?.parent_ctm_session_id || '');
    const diagnosticSessionId = parentId || String(receipt?.ctm_session_id || receipt?.worker_id || '');
    if (!diagnosticSessionId) return;
    recordSessionDiagnostic(diagnosticSessionId, 'worker-event-receipt', receipt);
    if (!parentId) return;
    const payload = JSON.stringify({ type: 'worker-event', receipt });
    for (const client of getClients() || []) {
      if (client.readyState === 1 && isSubscribed(client, parentId)) send(client, payload);
    }
  };
}

// The one `[worker-retention] hidden ...` line; `told` names who released the worker.
function workerHideLogLine(id, dbModule, reason, hiddenAtIso) {
  let row = null;
  try { row = dbModule.getWorkerSession(id); } catch (err) { console.warn(`[worker-retention] failed to read worker row for ${id}: ${err && err.message}`); }
  const told = reason === 'user' || reason === 'lead-close' ? reason : row && row.consumed_at ? 'consumed' : row && row.acknowledged_at ? 'acknowledged' : 'fallback';
  const latencyMs = row && row.terminal_at ? Date.parse(hiddenAtIso) - Date.parse(row.terminal_at) : -1;
  return `[worker-retention] hidden id=${String(id).slice(0, 8)} lead=${String((row && row.parent_ctm_session_id) || '-').slice(0, 8)} status=${row ? row.terminal_status : '?'} told=${told} latencyMs=${latencyMs}`;
}

// Payload cold read of the durable worker row: classified failure (null unless failure_json parses),
// the terminal marker (only when no live path stamped it first), and the task's display-only spend.
function loadWorkerColdMarkers(session, dbModule) {
  session._workerFailure = null;
  session._workerSpendUsd = null;
  let workerRow = null;
  try {
    workerRow = dbModule.getWorkerSession(session.id);
    if (workerRow && session._workerTerminalAt === undefined) session._workerTerminalAt = String(workerRow.terminal_at || '');
    // Re-derive the sidebar's failed marker from the same row this cold pass reads, so the
    // `_workerTerminalAt` and `_workerFailed` markers are always stamped together (never one
    // without the other), whatever order the row and the markers arrived in.
    if (workerRow) session._workerFailed = isFailedWorkerRow(workerRow);
    if (workerRow && workerRow.failure_json) session._workerFailure = JSON.parse(workerRow.failure_json);
  } catch { session._workerFailure = null; /* expected: no worker_sessions row yet, or a non-JSON legacy value */ }
  // The task's spend for the worker's sidebar
  // row, read from the SAME cold row's runtime_json. A separate try -- a malformed runtime_json
  // must leave the chip off without clearing the failure read above.
  try {
    const runtime = workerRow && workerRow.runtime_json ? JSON.parse(workerRow.runtime_json) : null;
    const proxied = !!(runtime && (runtime.requestBudget || runtime.taskCarry));
    const spend = taskSpend(runtime, proxied);
    session._workerSpendUsd = spend && typeof spend.usd === 'number' && Number.isFinite(spend.usd) ? spend.usd : null;
  } catch { session._workerSpendUsd = null; /* expected: a non-JSON legacy runtime_json leaves the spend chip off */ }
  return workerRow; // the one cold row, so a later stamp in the same pass never re-reads it
}

function stampRestoredWorkerMarkers(session, row) {
  if (!session || typeof session !== 'object') return session;
  const workerRow = row && typeof row === 'object' ? row : {};
  const recipe = parseObjectJson(workerRow.launch_json);
  session.agentRole = 'worker';
  session._parentAgentSessionId = workerRow.parent_ctm_session_id || '';
  session._workerAlias = workerRow.route_alias || '';
  session._workerAgent = workerRow.agent || '';
  session._workerHarness = recipe.harness || (workerRow.agent === 'codex' ? 'codex-cli' : workerRow.agent === 'dsh' ? 'dsh-acp' : 'claude-code');
  session._workerProfile = recipe.workerProfile || 'legacy';
  session._workerTerminalAt = String(workerRow.terminal_at || '');
  // The failed verdict rides the SAME
  // durable row as the terminal marker, so a restored failed worker is chipped failed on every
  // sidebar frame -- the cold-only `worker_failure` object is never read on the lightweight list
  // pass (44-session-payload.js `allowColdRead`), so it can never be the sidebar's failed signal.
  session._workerFailed = isFailedWorkerRow(workerRow);
  if (workerRow.model) session.model_selected = workerRow.model;
  return session;
}

// Markers follow the session id. Any path that puts a session object into the map for an
// id that may be a worker (placeholder wake, deferred placeholder, adoption) re-stamps it from
// the durable row (hidden or not). A read failure leaves the session unmarked, as before.
function stampWorkerMarkersForId(session, { getWorkerSession } = {}) {
  try {
    if (!session || !session.id || typeof getWorkerSession !== 'function') return false;
    const row = getWorkerSession(session.id);
    if (!row) return false;
    stampRestoredWorkerMarkers(session, row);
    return true;
  } catch (error) {
    /* expected: a worker_sessions read failure leaves the session unmarked (as before) */
    return false;
  }
}

// In-memory twin of the stamp for paths that may run inside an HTTP request zone (placeholder
// wake): the placeholder already carries the markers, so no main-DB read is needed.
const WORKER_MARKER_KEYS = ['agentRole', '_parentAgentSessionId', '_workerAlias', '_workerAgent', '_workerHarness', '_workerProfile', 'model_selected'];
function copyWorkerMarkers(from, to) {
  if (!from || !to || from === to || from.agentRole !== 'worker') return false;
  for (const key of WORKER_MARKER_KEYS) if (from[key] !== undefined) to[key] = from[key];
  return true;
}

function safeToolCounts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value)
    .filter(([name, count]) => typeof name === 'string' && name.length <= 80 && Number.isInteger(count) && count >= 0)
    .slice(0, 24));
}

function safeReceiptEvidence(value = {}) {
  const evidence = {};
  const strings = ['scope', 'fingerprint', 'error', 'advisory_kind', 'status', 'failure_class', 'request_budget_code', 'attribution', 'evidence_scope', 'terminal_code', 'budget_reason'];
  const numbers = ['at_ms', 'files_changed', 'lines_added', 'lines_removed', 'untracked_files', 'turns', 'context_tokens', 'peak_context_tokens', 'read_tool_calls', 'bash_calls', 'write_tool_calls', 'exit_code', 'request_duration_p50_ms', 'provider_requests', 'known_output_tokens', 'reserved_output_tokens', 'consecutive_truncations', 'no_write_turns', 'lease', 'lease_ceiling', 'budget_used', 'budget_limit', 'delivered_at_ms'];
  for (const key of strings) if (typeof value[key] === 'string') evidence[key] = value[key].slice(0, 128);
  for (const key of numbers) evidence[key] = Number.isFinite(value[key]) ? value[key] : null;
  evidence.baseline_changed = typeof value.baseline_changed === 'boolean' ? value.baseline_changed : null;
  evidence.partial = typeof value.partial === 'boolean' ? value.partial : null;
  evidence.tool_counts = safeToolCounts(value.tool_counts);
  if (Array.isArray(value.scope_violations)) evidence.scope_violations = value.scope_violations.filter((x) => typeof x === 'string').slice(0, 64).map((x) => x.slice(0, 256));
  return evidence;
}

// A buffered in-memory receipt never erases the persisted delivery mark.
function mergeReceipts(...lists) {
  const byId = new Map();
  for (const item of lists.flat()) {
    if (!item || !item.receipt_id) continue;
    const prior = byId.get(item.receipt_id);
    byId.set(item.receipt_id, prior && prior.delivered_at_ms && !item.delivered_at_ms ? { ...item, delivered_at_ms: prior.delivered_at_ms } : item);
  }
  return [...byId.values()];
}

function boundedText(value, max = 128) {
  return String(value || '').slice(0, max);
}

function progressForGeneration(progress, generation) {
  const entries = progress && Array.isArray(progress.generations) ? progress.generations : [];
  return entries.find((entry) => Number(entry && entry.generation) === Number(generation)) || null;
}

function ownedPathsOf(recipe) {
  return recipe && Array.isArray(recipe.ownedPaths) ? recipe.ownedPaths.filter((p) => typeof p === 'string' && p) : [];
}

// Changed paths minus the owned set, the reports directory and the rendered brief.
function computeScopeViolations(changedPaths, { ownedPaths, cwd, reportPath, briefPaths }) {
  const root = path.resolve(cwd);
  const owned = ownedPaths.map((p) => p.replace(/\/+$/, ''));
  const reportsDir = reportPath ? path.dirname(path.resolve(reportPath)) : null;
  const briefs = new Set((briefPaths || []).filter(Boolean).map((p) => path.resolve(root, p)));
  const under = (abs, dir) => abs === dir || abs.startsWith(`${dir}${path.sep}`);
  return [...new Set(changedPaths)].filter((rel) => {
    if (owned.some((p) => rel === p || rel.startsWith(`${p}/`))) return false;
    const abs = path.resolve(root, rel);
    return !(reportsDir && under(abs, reportsDir)) && !briefs.has(abs);
  }).sort();
}

// The worker's touched-file set as persisted into runtime_json.touched_paths —
// repo-relative to the worker's cwd, sorted, de-duplicated, at most MAX_TOUCHED_PATHS entries,
// with any path outside cwd dropped. `changedPaths` arrives relative to the same cwd
// (worker-progress.js normalizes every entry against path.resolve(cwd)).
function normalizeTouchedPaths(changedPaths, cwd) {
  if (!Array.isArray(changedPaths) || !cwd) return [];
  const root = path.resolve(cwd);
  const seen = new Set();
  for (const rel of changedPaths) {
    if (typeof rel !== 'string' || !rel) continue;
    const normalized = path.relative(root, path.resolve(root, rel));
    if (!normalized || normalized === '..' || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) continue;
    seen.add(normalized);
  }
  return [...seen].sort().slice(0, MAX_TOUCHED_PATHS);
}

function baselineChanged(record) {
  const baseline = record && record.baseline;
  const current = record && record.current;
  if (baseline && current && (baseline.scope || 'workspace') !== (current.scope || 'workspace')) return null; // different pathspecs are not comparable
  if (!baseline || !current || typeof baseline.fingerprint !== 'string' || !baseline.fingerprint
      || typeof current.fingerprint !== 'string' || !current.fingerprint) return null;
  if (Number(current.atMs) <= Number(baseline.atMs)) return null;
  return current.fingerprint !== baseline.fingerprint;
}

function statusProgress(record, leaseRenewals = null) {
  const snapshot = record && record.current;
  if (!snapshot) return null;
  const renewals = Array.isArray(leaseRenewals) ? leaseRenewals : [];
  const lastRenewal = renewals.length ? renewals[renewals.length - 1] : null;
  const attribution = lastRenewal && lastRenewal.evidence === 'writer_actions' ? 'worker_tool_calls'
    : snapshot.editAttribution || 'unattributed_workspace';
  return {
    scope: snapshot.scope || 'workspace',
    at_ms: Number.isFinite(snapshot.atMs) ? snapshot.atMs : null,
    files_changed: Number.isInteger(snapshot.filesChanged) ? snapshot.filesChanged : null,
    lines_added: Number.isInteger(snapshot.linesAdded) ? snapshot.linesAdded : null,
    lines_removed: Number.isInteger(snapshot.linesRemoved) ? snapshot.linesRemoved : null,
    untracked_files: Number.isInteger(snapshot.untrackedFiles) ? snapshot.untrackedFiles : null,
    fingerprint: typeof snapshot.fingerprint === 'string' ? snapshot.fingerprint : null,
    baseline_changed: baselineChanged(record),
    partial: typeof snapshot.partial === 'boolean' ? snapshot.partial : null,
    error: typeof snapshot.error === 'string' ? snapshot.error : null,
    attribution,
    owned_files_changed: Number.isInteger(snapshot.ownedFilesChanged) ? snapshot.ownedFilesChanged : null,
  };
}

function currentGenerationReceipts(receipts, generation) {
  return (Array.isArray(receipts) ? receipts : [])
    .filter((item) => Number(item && item.generation) === Number(generation))
    .slice(-EVENT_RECEIPT_LIMIT);
}

function currentReceiptState(receipts, generation, fallback = null) {
  const current = currentGenerationReceipts(receipts, generation);
  // Once this generation is terminal, a delayed status sample must not make it appear live.
  if (current.some((item) => item.kind === 'terminal')) return 'terminal';
  return current.at(-1)?.kind || fallback;
}

function safeSnapshot(atMs) {
  return {
    scope: 'workspace', atMs,
    filesChanged: null, linesAdded: null, linesRemoved: null,
    untrackedFiles: null, fingerprint: null, error: 'git_measurement_failed',
  };
}

function createWorkerObservability({ getDeps, readWorkerRuntime, getBaseStatus, terminalWriteRetry = TERMINAL_RUNTIME_WRITE_RETRY } = {}) {
  if (typeof getDeps !== 'function' || typeof readWorkerRuntime !== 'function' || typeof getBaseStatus !== 'function') {
    throw new TypeError('worker observability requires dependency, runtime, and base-status readers');
  }

  // The terminal completeness assessor, built on this module's own seams. It shares this
  // module's retry budget so both terminal writers use exactly one constant.
  const { assessCompletenessAtTerminal } = createWorkerCompleteness({ getDeps, readWorkerRuntime, terminalWriteRetry });

  async function captureProgressSafely(cwd, { now = Date.now, paths = null } = {}) {
    const deps = getDeps();
    const atMs = typeof now === 'function' ? now() : Date.now();
    try {
      const capture = typeof deps.captureWorkerProgress === 'function' ? deps.captureWorkerProgress : captureWorkerProgress;
      return await capture(cwd, { now, runGit: deps.runGit, paths });
    } catch {
      return safeSnapshot(atMs);
    }
  }

  const scheduledObservations = new Map();
  const statusReads = new Map();

  function scheduleWorkerObservation(ctmSessionId, workerSession = null) {
    const id = String(ctmSessionId || '');
    if (!id) return false;
    const suppliedSession = workerSession && workerSession._workerTurnCounter ? workerSession : null;
    const observer = suppliedSession?._workerTurnCounter || workerSession || null;
    const turns = Number.isInteger(observer?.count) ? observer.count : null;
    if (turns == null) return false;
    if (observer?.terminal) {
      scheduledObservations.delete(id);
      return false;
    }
    let entry = scheduledObservations.get(id);
    const suppliedGeneration = Number(suppliedSession?._workerGeneration || 0);
    if (entry && suppliedGeneration && entry.generation !== suppliedGeneration) entry = null;
    const pendingShellCalls = Number.isInteger(observer?.pendingShellCalls) && observer.pendingShellCalls >= 0
      ? observer.pendingShellCalls : null;
    const deferredCheckpointReady = !!entry && entry.pendingTurn != null && pendingShellCalls === 0;
    if (!deferredCheckpointReady && turns < (entry?.nextTurn || NO_WRITE_ADVISORY_TURN_THRESHOLD)) return false;

    const deps = getDeps();
    let row = null;
    let session = suppliedSession;
    if (!session) {
      try { session = deps.getSession?.(id) || null; } catch { return false; }
    }
    try { row = deps.dbModule.getWorkerSession(id); } catch { return false; }
    if (!row || !session) return false;
    const recipe = parseObjectJson(row.launch_json);
    const generation = Number(row.generation || recipe.generation || session._workerGeneration || 1);
    entry = scheduledObservations.get(id);
    if (!entry || entry.generation !== generation) {
      if (!entry && scheduledObservations.size >= EVENT_RECEIPT_LIMIT) {
        for (const [staleId, staleEntry] of scheduledObservations) {
          if (!staleEntry.running) scheduledObservations.delete(staleId);
          if (scheduledObservations.size < EVENT_RECEIPT_LIMIT) break;
        }
      }
      if (!entry && scheduledObservations.size >= EVENT_RECEIPT_LIMIT) return false;
      entry = { generation, nextTurn: NO_WRITE_ADVISORY_TURN_THRESHOLD, pendingTurn: null, running: false };
      scheduledObservations.set(id, entry);
    }
    if (!deferredCheckpointReady) {
      if (turns < entry.nextTurn) return false;
      entry.pendingTurn = Math.floor(turns / NO_WRITE_ADVISORY_TURN_THRESHOLD) * NO_WRITE_ADVISORY_TURN_THRESHOLD;
      entry.nextTurn = entry.pendingTurn + NO_WRITE_ADVISORY_TURN_THRESHOLD;
    }
    if (pendingShellCalls !== 0) return true;
    if (entry.running) return true;
    entry.running = true;
    const run = async () => {
      try {
        while (entry.pendingTurn != null && scheduledObservations.get(id) === entry) {
          entry.lastMeasuredTurn = entry.pendingTurn;
          entry.pendingTurn = null;
          try {
            const status = await getWorkerStatusWithProgress(id, { forceProgressCapture: true });
            if (status?.status === 'failed' || status?.status === 'exited' || status?.status === 'completed') {
              if (scheduledObservations.get(id) === entry) scheduledObservations.delete(id);
              return;
            }
          } catch (error) {
            reportObservationFailure(deps, id, error);
          }
          if (scheduledObservations.get(id) !== entry) return;
          // The status reader samples the latest state; a newer checkpoint arriving while
          // it was busy is retained in pendingTurn and measured once on the next pass.
        }
      } finally {
        if (scheduledObservations.get(id) === entry) {
          entry.running = false;
        }
      }
    };
    run().catch((error) => {
      reportObservationFailure(deps, id, error);
      if (scheduledObservations.get(id) === entry) scheduledObservations.delete(id);
    });
    return true;
  }

  // At a generation's terminal, audit the workspace diff against the owned list and persist
  // the denied tool calls. A violation is an advisory, never a failure: the diff cannot say who made the edit.
  async function auditScopeAtTerminal(ctmSessionId, { now = Date.now } = {}) {
    const deps = getDeps();
    const row = deps.dbModule.getWorkerSession(ctmSessionId);
    if (!row) return null;
    const recipe = parseObjectJson(row.launch_json);
    const generation = Number(row.generation || 1);
    const owned = ownedPathsOf(recipe);
    let session = null;
    try { session = deps.getSession?.(ctmSessionId) || null; } catch { session = null; }
    const denied = session?._workerTurnCounter?.deniedToolCalls || [];
    let violations = []; let truncated = false; let touchedPaths = null;
    if (recipe.cwd) {
      const snapshot = await captureProgressSafely(recipe.cwd, { now, paths: null });
      const changedPaths = Array.isArray(snapshot?.changedPaths) ? snapshot.changedPaths : [];
      truncated = snapshot?.changedPathsTruncated === true;
      // Persist the touch set for EVERY terminal worker with a cwd, not only one with
      // an owned list — it is needed for review workers (no owned paths) and measures Codex
      // workers whose filtered diff would otherwise be invisible. An empty list is still written
      // (a real answer); a missing cwd leaves the key absent (unmeasurable, `unmeasured`).
      touchedPaths = normalizeTouchedPaths(changedPaths, recipe.cwd);
      if (owned.length) {
        violations = computeScopeViolations(changedPaths, {
          ownedPaths: owned, cwd: recipe.cwd, reportPath: row.report_path, briefPaths: [recipe.renderedBriefPath, recipe.briefPath],
        });
      }
    }
    const atMs = (() => { const v = now(); return Number.isFinite(v) ? v : Date.now(); })();
    // The runtime_json write is a read-modify-write, so it is REBUILT from a fresh row on every
    // attempt and its failure is retried through the bounded busy-retry helper -- a busy lock can no
    // longer reject the audit and (via the caller's chain) suppress the chained completeness step.
    // A generation that moved on matches zero rows (no write at all), exactly as before.
    let next = null;
    await retryOnWriteLockBusy(async () => {
      const latest = deps.dbModule.getWorkerSession(ctmSessionId) || row;
      if (Number(latest.generation || 1) !== generation) { next = null; return; }
      const runtime = readWorkerRuntime(latest) || {};
      const merged = {
        ...runtime,
        ...(touchedPaths ? { touched_paths: touchedPaths } : {}),
        scopeViolations: { generation, paths: violations, ...(truncated ? { truncated: true } : {}) },
        ...(denied.length ? { deniedToolCalls: { generation, calls: denied } } : {}),
      };
      if (Array.isArray(merged.event_receipts)) {
        merged.event_receipts = merged.event_receipts.map((item) => (item && item.kind === 'terminal' && Number(item.generation) === generation
          ? { ...item, evidence: { ...item.evidence, scope_violations: violations } } : item));
      }
      if (violations.length) {
        const record = progressForGeneration(runtime.progress, generation) || { generation, baseline: null, current: null, advisories: [] };
        const advisories = (Array.isArray(record.advisories) ? record.advisories : []).filter((item) => !(item && item.kind === 'scope_violation' && Number(item.generation) === generation));
        advisories.push({ kind: 'scope_violation', generation, paths: violations, at_ms: atMs });
        merged.progress = mergeProgressGeneration(runtime.progress, generation, { ...record, advisories });
      }
      deps.dbModule.updateWorkerSession(ctmSessionId, { runtime_json: JSON.stringify(merged) });
      next = merged;
    }, terminalWriteRetry);
    if (!next) return null;
    if (session && Array.isArray(next.event_receipts)) session._workerEventReceipts = mergeReceipts(next.event_receipts);
    if (violations.length) publishWorkerEvent(ctmSessionId, 'advisory', { at_ms: atMs, advisory_kind: 'scope_violation', scope_violations: violations });
    return { scope_violations: violations, denied_tool_calls: denied };
  }

  function reportObservationFailure(deps, id, error) {
    const code = String(error && error.code || 'observation_failed').slice(0, 48);
    try {
      if (typeof deps.reportWorkerObservationError === 'function') deps.reportWorkerObservationError(id, error);
      else console.warn(`[delegate-worker] progress observation failed (${code})`);
    } catch {
      console.warn(`[delegate-worker] observation diagnostic failed (${code})`);
    }
  }

  function publishWorkerEvent(ctmSessionId, kind, evidence = {}) {
    if (!['started', 'progress', 'advisory', 'terminal'].includes(kind)) return null;
    const deps = getDeps();
    let workerRow = null;
    try { workerRow = deps.dbModule.getWorkerSession(ctmSessionId); } catch { workerRow = null; }
    let session = null;
    try { session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null; } catch { session = null; }
    if (kind === 'terminal' && session && session._progressGuard) session._progressGuard.stop();
    const recipe = parseObjectJson(workerRow?.launch_json);
    const generation = Number(workerRow?.generation || recipe.generation || session?._workerGeneration || 1);
    const safeEvidence = safeReceiptEvidence(kind === 'progress' || kind === 'advisory'
      ? { ...statusProgress({ current: evidence, baseline: evidence.baseline }), ...evidence }
      : evidence);
    const dedupeTail = kind === 'progress' ? `${safeEvidence.fingerprint}:${safeEvidence.at_ms || Date.now()}`
      : kind === 'advisory' ? safeEvidence.advisory_kind
        : kind === 'started' ? 'started' : 'terminal';
    const receiptId = `${ctmSessionId}:${generation}:${kind}:${dedupeTail}`;
    const priorRuntime = readWorkerRuntime(workerRow) || {};
    const persistedReceipts = Array.isArray(priorRuntime.event_receipts) ? priorRuntime.event_receipts : [];
    const memoryReceipts = Array.isArray(session?._workerEventReceipts) ? session._workerEventReceipts : [];
    const priorReceipts = mergeReceipts(persistedReceipts, memoryReceipts);
    if (kind === 'started' && (workerRow?.terminal_at || priorReceipts.some((item) => item?.generation === generation && item.kind === 'terminal'))) {
      return priorReceipts.find((item) => item?.generation === generation && item.kind === 'terminal') || null;
    }
    const existing = priorReceipts.find((item) => item && item.receipt_id === receiptId);
    if (existing) {
      if (kind === 'terminal') {
        _wakeWaiters(ctmSessionId, 'terminal', undefined, { skipDeliveredWholeSet: terminalDeliveredFor(priorRuntime, generation) });
      }
      return existing;
    }

    const receipt = {
      receipt_id: receiptId,
      kind,
      at_ms: Number.isFinite(evidence.at_ms) ? evidence.at_ms : Date.now(),
      worker_id: ctmSessionId,
      ctm_session_id: ctmSessionId,
      parent_ctm_session_id: boundedText(workerRow?.parent_ctm_session_id || session?._parentAgentSessionId || '', 64),
      parent_resolution: boundedText(recipe.parentResolution || session?._workerParentResolution || (workerRow?.parent_ctm_session_id || session?._parentAgentSessionId ? 'resolved' : 'unresolved'), 32),
      generation,
      model: boundedText(workerRow?.model || recipe.model || session?.model_selected || ''),
      route: boundedText(workerRow?.route_alias || recipe.route || session?._workerAlias || ''),
      harness: boundedText(recipe.harness || session?._workerHarness || (workerRow?.agent === 'codex' ? 'codex-cli' : workerRow?.agent === 'dsh' ? 'dsh-acp' : 'claude-code'), 32),
      worker_profile: boundedText(recipe.workerProfile || session?._workerProfile || 'legacy', 32),
      evidence: safeEvidence,
    };
    const allReceipts = [...priorReceipts, receipt]
      .sort((a, b) => (Number(a.at_ms) || 0) - (Number(b.at_ms) || 0)
        || (EVENT_PRECEDENCE[a.kind] || 0) - (EVENT_PRECEDENCE[b.kind] || 0))
      .slice(-EVENT_RECEIPT_LIMIT);
    if (workerRow && typeof deps.dbModule.updateWorkerSession === 'function') {
      try {
        deps.dbModule.updateWorkerSession(ctmSessionId, {
          runtime_json: JSON.stringify({ ...priorRuntime, event_receipts: allReceipts }),
        });
      } catch { /* expected: event receipt persistence is best-effort */ }
    }
    if (session) session._workerEventReceipts = allReceipts;
    if (typeof deps.publishWorkerEvent === 'function') {
      try {
        const result = deps.publishWorkerEvent(receipt);
        if (result && typeof result.then === 'function') {
          result.catch((error) => {
            const code = String(error && error.code || 'delivery_failed').slice(0, 48);
            console.warn(`[delegate-worker] parent event delivery failed (${code})`);
          });
        }
      } catch (error) {
        const code = String(error && error.code || 'delivery_failed').slice(0, 48);
        console.warn(`[delegate-worker] parent event delivery failed (${code})`);
      }
    }
    if (kind === 'terminal') {
      try { enqueueNotice(receipt); } catch { /* expected: the lead's hook notice is best-effort; memda_worker_wait and the sentinel still report */ }
      _wakeWaiters(ctmSessionId, 'terminal', undefined, { skipDeliveredWholeSet: terminalDeliveredFor(priorRuntime, generation) });
      // The completeness check is CHAINED after the scope audit, never run beside it: both
      // read-modify-write runtime_json, so running them concurrently would let the later write drop
      // the other's field. Each leg is best-effort and reports its OWN failure -- an audit
      // failure must not skip the completeness step, so the audit catch comes before the chained
      // completeness call rather than swallowing both. `catch` is the existing REPORT pattern.
      auditScopeAtTerminal(ctmSessionId)
        .catch((error) => reportObservationFailure(deps, ctmSessionId, error))
        .then(() => assessCompletenessAtTerminal(ctmSessionId))
        .catch((error) => reportObservationFailure(deps, ctmSessionId, error));
    } else if (kind === 'started') {
      // The live-worker index is maintained beside the notice queue from the same
      // receipts. Memory only, so a failure here can never affect the receipt's persistence.
      try { markWorkerLive(receipt); } catch { /* expected: the live index is best-effort; the notice queue and memda_worker_wait still report */ }
    }
    return receipt;
  }

  function reconcileWorkerEventReceipts(ctmSessionId) {
    const deps = getDeps();
    let row = null;
    try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { return false; }
    if (!row || typeof deps.dbModule.updateWorkerSession !== 'function') return false;
    let session = null;
    try { session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null; } catch { session = null; }
    const runtime = readWorkerRuntime(row) || {};
    const persisted = Array.isArray(runtime.event_receipts) ? runtime.event_receipts : [];
    const buffered = Array.isArray(session?._workerEventReceipts) ? session._workerEventReceipts : [];
    const merged = mergeReceipts(persisted, buffered)
      .sort((a, b) => (Number(a.at_ms) || 0) - (Number(b.at_ms) || 0)
        || (EVENT_PRECEDENCE[a.kind] || 0) - (EVENT_PRECEDENCE[b.kind] || 0))
      .slice(-EVENT_RECEIPT_LIMIT);
    if (merged.length === persisted.length && merged.every((item, index) => item.receipt_id === persisted[index]?.receipt_id)) return true;
    try {
      deps.dbModule.updateWorkerSession(ctmSessionId, { runtime_json: JSON.stringify({ ...runtime, event_receipts: merged }) });
      if (session) session._workerEventReceipts = merged;
      return true;
    } catch { return false; }
  }

  async function captureForSession(session, cwd, generation, deps, now, force = false, paths = null) {
    const nowValue = now();
    const nowMs = Number.isFinite(nowValue) ? nowValue : Date.now();
    const inflight = session && session._workerProgressCapture;
    if (inflight && inflight.generation === generation) return inflight.promise;
    const cached = session && session._workerProgressCache;
    if (!force && cached && cached.generation === generation && nowMs >= cached.atMs && nowMs - cached.atMs < PROGRESS_CACHE_MS) {
      return cached.snapshot;
    }
    const capture = typeof deps.captureWorkerProgress === 'function' ? deps.captureWorkerProgress : captureWorkerProgress;
    let captured;
    try { captured = capture(cwd, { now, runGit: deps.runGit, paths }); }
    catch { captured = Promise.reject(new Error('worker_progress_capture_failed')); }
    const promise = Promise.resolve(captured).catch(() => safeSnapshot(nowMs));
    const record = { generation, promise };
    if (session) session._workerProgressCapture = record;
    try {
      const snapshot = await promise;
      if (session && Number(session._workerGeneration || generation) === generation) {
        session._workerProgressCache = { generation, atMs: nowMs, snapshot };
      }
      return snapshot;
    } finally {
      if (session && session._workerProgressCapture === record) delete session._workerProgressCapture;
    }
  }

  function mergeProgressGeneration(progress, generation, record) {
    const prior = progress && Array.isArray(progress.generations) ? progress.generations : [];
    const generations = prior.filter((item) => Number(item && item.generation) !== Number(generation));
    generations.push(record);
    generations.sort((a, b) => Number(a.generation) - Number(b.generation));
    return { ...(progress || {}), generations: generations.slice(-EVENT_RECEIPT_LIMIT) };
  }

  async function getWorkerStatusWithProgress(ctmSessionId, { now = Date.now, forceProgressCapture = false } = {}) {
    const id = String(ctmSessionId || '');
    const deps = getDeps();
    let session = null;
    try { session = deps.getSession?.(id) || null; } catch { session = null; }
    const generation = Number(session?._workerGeneration || 1);
    const key = `${id}:${generation}`;
    const current = statusReads.get(key);
    if (current) return current;
    const promise = getWorkerStatusWithProgressOnce(id, { now, forceProgressCapture });
    statusReads.set(key, promise);
    try { return await promise; }
    finally { if (statusReads.get(key) === promise) statusReads.delete(key); }
  }

  async function getWorkerStatusWithProgressOnce(ctmSessionId, { now = Date.now, forceProgressCapture = false } = {}) {
    const status = getBaseStatus(ctmSessionId, { now });
    const deps = getDeps();
    let workerRow = null;
    try { workerRow = deps.dbModule.getWorkerSession(ctmSessionId); } catch { workerRow = null; }
    const runtime = readWorkerRuntime(workerRow) || {};
    const recipe = parseObjectJson(workerRow?.launch_json);
    const generation = Number(status.generation || workerRow?.generation || 1);
    const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
    let requestBudget = runtime.requestBudget || null;
    let requestBudgetDiagnostic = '';
    let budgetResult = null;
    if (typeof deps.oauthProxySupervisor?.getWorkerBudget === 'function') {
      try { budgetResult = await deps.oauthProxySupervisor.getWorkerBudget(ctmSessionId, generation); }
      catch { requestBudgetDiagnostic = 'worker_budget_proxy_unavailable'; }
      if (budgetResult && (budgetResult.http_status >= 400 || budgetResult.error)) requestBudgetDiagnostic = 'worker_budget_proxy_unavailable';
      const snapshot = budgetResult && budgetResult.budget;
      if (snapshot && Number(snapshot.generation) === generation) {
        requestBudget = snapshot;
        try {
          const latest = deps.dbModule.getWorkerSession(ctmSessionId);
          if (latest && Number(latest.generation || 1) === generation && typeof deps.dbModule.updateWorkerSession === 'function') {
            const latestRuntime = readWorkerRuntime(latest) || {};
            const updated = deps.dbModule.updateWorkerSession(ctmSessionId, {
              runtime_json: JSON.stringify({ ...latestRuntime, requestBudget }),
            });
            if (updated === false) requestBudgetDiagnostic = 'worker_budget_persist_failed';
          }
        } catch { requestBudgetDiagnostic = 'worker_budget_persist_failed'; }
      }
    } else requestBudgetDiagnostic = 'worker_budget_proxy_unavailable';
    status.request_budget = withIncompleteStreams(runtime, requestBudget);
    status.owned_paths = Array.isArray(recipe.ownedPaths) ? recipe.ownedPaths.filter((x) => typeof x === 'string') : [];
    if (requestBudgetDiagnostic) status.request_budget_diagnostic = requestBudgetDiagnostic;
    status.denied_tool_calls = session?._workerTurnCounter?.deniedToolCalls
      || (runtime.deniedToolCalls && Number(runtime.deniedToolCalls.generation) === generation && Array.isArray(runtime.deniedToolCalls.calls) ? runtime.deniedToolCalls.calls : []);
    status.scope_violations = runtime.scopeViolations && Number(runtime.scopeViolations.generation) === generation && Array.isArray(runtime.scopeViolations.paths) ? runtime.scopeViolations.paths : [];
    if (runtime.scopeViolations && Number(runtime.scopeViolations.generation) === generation && runtime.scopeViolations.truncated === true) status.scope_violations_truncated = true;
    // A credential release (`kind:'worker_exited'`, written into this very
    // field by worker-budget-setup.js#persistStopRecord) is NOT a failure, so it must not turn a
    // clean finisher into `failed worker_exited` here either. The base status keeps its own verdict.
    if (requestBudget?.terminalCode && !isCredentialRelease(requestBudget.terminalCode)) {
      status.status = 'failed';
      const stop = requestBudget.stop || null;
      status.failure = terminalBudgetFailure(requestBudget.terminalCode, {
        ...budgetEvidence(requestBudget.terminalCode, requestBudget, { nowMs: now() }),
        ...(stop ? { unit: stop.unit, lease: stop.lease, leaseCeiling: stop.leaseCeiling } : {}),
      });
      status.request_budget = withIncompleteStreams(runtime, requestBudget);
    }
    let record = progressForGeneration(runtime.progress, generation);
    if (!record) record = { generation, baseline: null, current: null, advisories: [] };
    const priorFingerprint = record.current && record.current.fingerprint;

    if (session && recipe.cwd) {
      const observer = session._workerTurnCounter || null;
      const snapshot = await captureForSession(session, recipe.cwd, generation, deps, now, forceProgressCapture, ownedPathsOf(recipe).length ? ownedPathsOf(recipe) : null);
      let latestRow = null;
      try { latestRow = deps.dbModule.getWorkerSession(ctmSessionId); } catch { latestRow = null; }
      // A failed reread cannot prove the generation stayed current. Never write a stale
      // pre-await runtime snapshot over a continuation's new generation or receipts.
      if (!latestRow || Number(latestRow.generation || 1) !== generation) {
        return getBaseStatus(ctmSessionId, { now });
      }
      record = { ...record, generation, current: snapshot };
      const baselineValue = baselineChanged(record);
      const turns = Number.isInteger(status.turns) ? status.turns : null;
      const advisories = Array.isArray(record.advisories) ? record.advisories.slice() : [];
      let advisory = null;
      const profile = recipe.workerProfile || session?._workerProfile;
      const implementation = profile === 'implementation';
      const writeToolCalls = observer && Number.isInteger(observer.writerActions) ? observer.writerActions : 0;
      status.write_tool_calls = writeToolCalls;
      let noWriteTurns = Number.isInteger(record.noWriteTurns) ? record.noWriteTurns : 0;
      const priorObservedTurns = Number.isInteger(record.noWriteObservedTurns) ? record.noWriteObservedTurns : 0;
      const priorWriteCalls = Number.isInteger(record.noWriteObservedWriteCalls) ? record.noWriteObservedWriteCalls : 0;
      if (implementation && turns != null) {
        if (writeToolCalls > priorWriteCalls) noWriteTurns = 0;
        else noWriteTurns += Math.max(0, turns - priorObservedTurns);
        record = { ...record, noWriteTurns, noWriteObservedTurns: turns, noWriteObservedWriteCalls: writeToolCalls };
      }
      if (implementation && noWriteTurns >= NO_WRITE_ADVISORY_TURN_THRESHOLD
        && !advisories.some((item) => item && item.kind === 'no_verified_write_action' && Number(item.generation) === generation)) {
        advisory = {
          kind: 'no_verified_write_action', generation,
          at_ms: Number.isFinite(now()) ? now() : Date.now(), turns,
          write_tool_calls: writeToolCalls, no_write_turns: noWriteTurns,
          evidence_scope: 'structured_tool_calls',
        };
        advisories.push(advisory);
      // A review worker is
      // EXPECTED to make no workspace change -- the advisory that flags an unchanged workspace
      // is for a legacy worker whose profile says nothing about read-only work, never for a
      // review worker doing exactly its job.
      } else if (!implementation && profile !== 'review' && turns >= READ_ONLY_ADVISORY_TURN_THRESHOLD && baselineValue === false
        && !advisories.some((item) => item && item.kind === 'review_read_only_work' && Number(item.generation) === generation)) {
        advisory = {
          kind: 'review_read_only_work', generation,
          at_ms: Number.isFinite(now()) ? now() : Date.now(),
          turns,
          context_tokens: observer ? observer.contextTokens : null,
          tool_counts: observer ? safeToolCounts(observer.toolCounts) : null,
          read_tool_calls: observer ? (Number.isInteger(observer.readToolCalls) ? observer.readToolCalls : 0) : null,
          bash_calls: observer ? (Number.isInteger(observer.bashCalls) ? observer.bashCalls : 0) : null,
        };
        advisories.push(advisory);
      }
      for (const item of (session._progressGuard ? session._progressGuard.record().advisories : [])) {
        if (!advisories.some((existing) => existing && existing.kind === item.kind && Number(existing.generation) === generation)) {
          advisories.push({ ...item, generation, turns, write_tool_calls: writeToolCalls, evidence_scope: 'structured_tool_calls' });
        }
      }
      record = { ...record, advisories };
      if (session._progressGuard) {
        const guardRecord = session._progressGuard.record();
        status.observation_repeats = guardRecord.repeated ? guardRecord.repeated.observationRepeats : 0;
        status.repeated_error = guardRecord.repeatedError ? { ...guardRecord.repeatedError } : null;
      }
      const latestRuntime = readWorkerRuntime(latestRow || workerRow) || runtime;
      const nextRuntime = {
        ...latestRuntime,
        progress: mergeProgressGeneration(latestRuntime.progress, generation, record),
      };
      // The stop DECISION and the kill live in worker-progress-guard.js (off the poll path);
      // this read only reports what the guard (live) or its persisted record says.
      const guardStop = (session._progressGuard && session._progressGuard.record().stopped && session._progressStop)
        || (latestRuntime.progressStop && Number(latestRuntime.progressStop.generation) === generation ? latestRuntime.progressStop : null);
      // The same rule on the progress-guard stop record -- a credential release
      // says nothing about the work, so it is never the generation's failure here either.
      if (guardStop && Number(guardStop.generation) === generation && guardStop.terminalCode
        && !isCredentialRelease(guardStop.terminalCode)) {
        status.status = 'failed';
        status.failure = terminalBudgetFailure(guardStop.terminalCode, { limit: guardStop.limit, used: guardStop.used });
        status.write_tool_calls = writeToolCalls;
      }
      if (deps.dbModule && typeof deps.dbModule.updateWorkerSession === 'function') {
        try {
          // Skip an IDENTICAL write: `nextRuntime` is derived from `latestRow` (re-read above, after
          // the await), so when the progress record did not move, the serialized runtime is byte-for-
          // byte the row's own already-stored `runtime_json` -- and the UPDATE was a full main-thread
          // write of an unchanged ≈19 KB blob on every status poll. The re-read at ~1139 (generation
          // guard across the await) and at ~1249 (receipts written meanwhile) stay: this only skips
          // persisting a value the row already holds.
          const nextRuntimeJson = JSON.stringify(nextRuntime);
          if (nextRuntimeJson !== latestRow.runtime_json) {
            deps.dbModule.updateWorkerSession(ctmSessionId, { runtime_json: nextRuntimeJson });
          }
        } catch { /* expected: progress persistence must not fail a status read */ }
      }
      if (snapshot && snapshot.fingerprint && priorFingerprint && snapshot.fingerprint !== priorFingerprint) {
        publishWorkerEvent(ctmSessionId, 'progress', {
          ...snapshot,
          baseline_changed: baselineValue,
          turns,
          context_tokens: observer ? observer.contextTokens : null,
          peak_context_tokens: observer ? observer.peakContextTokens : null,
          tool_counts: observer ? observer.toolCounts : null,
          read_tool_calls: observer ? observer.readToolCalls : null,
          bash_calls: observer ? observer.bashCalls : null,
          write_tool_calls: writeToolCalls,
          attribution: snapshot.editAttribution || 'unattributed_workspace',
        });
      }
      if (advisory) {
        publishWorkerEvent(ctmSessionId, 'advisory', {
          ...snapshot,
          baseline_changed: baselineValue,
          advisory_kind: advisory.kind,
          turns,
          context_tokens: advisory.context_tokens,
          tool_counts: advisory.tool_counts,
          read_tool_calls: advisory.read_tool_calls,
          bash_calls: advisory.bash_calls,
          write_tool_calls: advisory.write_tool_calls,
          evidence_scope: advisory.evidence_scope,
          attribution: snapshot.editAttribution || 'unattributed_workspace',
        });
      }
      const afterEvents = readWorkerRuntime(deps.dbModule.getWorkerSession(ctmSessionId)) || nextRuntime;
      status.progress = statusProgress(record, runtime.lease && Number(runtime.lease.generation) === generation ? runtime.lease.renewals : null);
      status.advisories = advisories;
      status.event_receipts = currentGenerationReceipts(afterEvents.event_receipts, generation);
      status.receipt_state = currentReceiptState(afterEvents.event_receipts, generation, status.receipt_state);
      status.poll_after_ms = pollAfterMs({ status, requestBudget });
      return status;
    }

    status.progress = statusProgress(record, runtime.lease && Number(runtime.lease.generation) === generation ? runtime.lease.renewals : null);
    status.advisories = Array.isArray(record.advisories) ? record.advisories.slice() : [];
    const receipts = Array.isArray(runtime.event_receipts) ? runtime.event_receipts : session?._workerEventReceipts;
    status.event_receipts = currentGenerationReceipts(receipts, generation);
    status.receipt_state = currentReceiptState(receipts, generation, status.receipt_state);
    status.poll_after_ms = pollAfterMs({ status, requestBudget });
    return status;
  }

  return { captureProgressSafely, auditScopeAtTerminal, assessCompletenessAtTerminal, publishWorkerEvent, reconcileWorkerEventReceipts, getWorkerStatusWithProgress, scheduleWorkerObservation };
}

// The server says when to poll. 0 at a terminal state; 30 s until the worker has
// completed a provider request (no p50 yet); otherwise 3x the p50 request duration,
// clamped to [10 s, 60 s].
// Provider requests that ended 'incomplete'/'aborted' (stalls), counted from the
// budget snapshots the journal already feeds; task scope = prior generations + the current one.
// Display-only: no stop, cap or timer reads these.
function withIncompleteStreams(runtime, requestBudget) {
  if (!requestBudget || typeof requestBudget !== 'object') return requestBudget || null;
  let count = 0; let ms = 0;
  const add = (b) => {
    if (Number.isSafeInteger(b?.incompleteStreams)) count += b.incompleteStreams;
    if (Number.isSafeInteger(b?.incompleteStreamMs)) ms += b.incompleteStreamMs;
  };
  for (const g of Array.isArray(runtime?.generations) ? runtime.generations : []) add(g?.requestBudget);
  add(requestBudget);
  return { ...requestBudget, incomplete_streams: count, incomplete_stream_ms: ms };
}

// The terminal statuses a LIVE payload can carry.
// The DB-row readers in lib/api/sessions.js keep their own copy (_WORKER_TERMINAL_STATUSES):
// a row's terminal_status is written only at a real exit, so it can never be provisional.
const WORKER_TERMINAL_STATUSES = new Set(['report_ready', 'failed', 'exited']);

/** A status payload is final when it is terminal AND not a report written while the process
 *  is still alive (delegate-worker.js report_provisional). An absent field is final, so DB rows
 *  and fixtures keep today's meaning.
 *  @param {{status?: string, report_provisional?: boolean}|null|undefined} status
 *  @returns {boolean} */
function isFinalWorkerStatus(status) {
  return !!status && WORKER_TERMINAL_STATUSES.has(status.status) && status.report_provisional !== true;
}

/** The ONE row-terminal test, shared by lib/api/sessions.js's whole-set summary, its
 *  pending-mail pick and this module's watcher-target filter, so they can never disagree.
 *  @param {{terminal_status?: string, terminal_at?: string}|null|undefined} row
 *  @returns {boolean} */
function isTerminalWorkerRow(row) {
  return !!row && (WORKER_TERMINAL_STATUSES.has(row.terminal_status || '') || !!row.terminal_at);
}

/** The ONE row-failed
 *  predicate, shared by the retention hide rule (delegate-worker/parts/02-retire-worker.js#
 *  isFailedRow) and the sidebar's per-frame failed marker (`_workerFailed`, stamped beside
 *  `_workerTerminalAt` by markWorkerTerminal and stampRestoredWorkerMarkers), so the row the
 *  server hides and the row the sidebar chips as failed can never disagree. A row is failed iff
 *  its terminal status says so or it carries a non-empty failure object.
 *  @param {{terminal_status?: string, failure_json?: string}|null|undefined} row
 *  @returns {boolean} */
function isFailedWorkerRow(row) {
  if (!row) return false;
  if (row.terminal_status === 'failed') return true;
  return typeof row.failure_json === 'string' && row.failure_json !== '' && row.failure_json !== '{}';
}

function pollAfterMs({ status, requestBudget } = {}) {
  if (isFinalWorkerStatus(status)
    || (status?.exitCode !== null && status?.exitCode !== undefined)) return 0;
  const p50 = requestBudget?.requestDurationP50Ms;
  if (!Number.isInteger(p50) || p50 <= 0) return 30000;
  return Math.min(60000, Math.max(10000, 3 * p50));
}

module.exports = {
  waitForWorkerChange, waitForWorkerChangeHandle, waitForWorkers, notifyWorkerGeneration, notifyWorkerAdvisory, notifyWorkerAttention, waiterCount, waitForRouteClear, _resetRouteSubscriptionsForTest,
  createWaitWatcherCallModel,
  isFinalWorkerStatus,
  isTerminalWorkerRow,
  isFailedWorkerRow,
  pollAfterMs,
  withIncompleteStreams,
  createWorkerObservability,
  TERMINAL_RUNTIME_WRITE_RETRY,
  createWorkerEventPublisher,
  stampRestoredWorkerMarkers,
  workerHideLogLine,
  loadWorkerColdMarkers,
  stampWorkerMarkersForId,
  copyWorkerMarkers,
  safeToolCounts,
  progressForGeneration,
  baselineChanged,
  statusProgress,
  currentGenerationReceipts,
  currentReceiptState,
  probeCachedFileState,
  computeExitFailure,
  boundedWorkerText,
  isColdDeferredSession,
  workerProcessExited,
  isWorkerProcessRunning,
  recordSessionExit,
  whenProcessExited,
  WORKER_REPORT_TEXT_CAP_BYTES,
  THROTTLED_WINDOW_MS,
  EVENT_RECEIPT_LIMIT,
  NO_WRITE_ADVISORY_TURN_THRESHOLD,
  NO_WRITE_TERMINAL_TURN_THRESHOLD,
};
