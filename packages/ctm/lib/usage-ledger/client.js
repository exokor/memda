'use strict';

// Main-thread client of the usage-ledger writer worker. It owns the worker lifecycle
// and NOTHING else: no fs, no SQL, no parsing
// (bin/main-thread-lint.js + bin/mainloop-sync-io-lint.js gate that). The worker is
// the only thread that opens <dataDir>/usage.db.
//
// Protocol (structured clone):
//   main -> worker  {type:'live-set', roots:[{provider, path}]}
//                   {type:'pressure', shedding:boolean}
//                   {type:'prices', rows:[...]}          (pricing rows)
//                   {type:'backfill', reason}
//                   {type:'shutdown'}
//   worker -> main  {type:'ready'} | {type:'status', live, backfill, pricing, errors}
//                   {type:'closed'}
//
// Structure mirrors lib/worktree-worker-client.js where it helps (single worker
// handle, ready/exit bookkeeping, a timer set that stop() clears); the respawn policy
// and the two hint postings are specific to this lane.

const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');
// Run the writer worker behind a process boundary by default, so a V8 fatal OOM
// kills only the host process. CTM_WORKER_PROCESS_HOST=0 restores the plain worker thread.
const { createProcessHostedWorker, workerProcessHostEnabled } = require('../process-hosted-worker');

// The corpus roots the BACKFILL job walks. `os.homedir()` is a pure lookup, not
// fs IO, so the main-thread lint is satisfied; the walk itself lives in the worker.
const DEFAULT_CORPUS_ROOTS = () => ({
  claudeProjectsDir: path.join(os.homedir(), '.claude', 'projects'),
  codexSessionsDir: path.join(os.homedir(), '.codex', 'sessions'),
});

const POST_INTERVAL_MS = 5000;
const CATALOG_PAGE_LIMIT = 200;
const PRIORITY_QUEUE_CAP = 2000;
const PRIORITY_REQUEST_LIMIT = 400;
const TASK_SNAPSHOT_CAP = 20;
const TASK_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const TASK_QUEUE_BYTES = 8 * 1024 * 1024;
const TASK_RPC_CAP = 10;
const TASK_RPC_TIMEOUT_MS = 5000;
const RESPAWN_BASE_MS = 1000;
const RESPAWN_CEIL_MS = 60000;
const RESPAWN_RESET_MS = 5 * 60 * 1000;
const STOP_TIMEOUT_MS = 5000;
// Bounded so a constrained host cannot be starved by the ingest worker.
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256 };

// The instance most recently returned by startUsageLedger. server.js starts exactly one, and
// the HTTP layer (lib/api/usage.js) reaches its status()/requestBackfill() through this accessor
// instead of threading the instance through every module and test fixture. Kept as a plain
// module-level slot (no fs, no SQL) so the main-thread lint stays satisfied.
let _current = null;

function currentUsageLedger() {
  return _current;
}

/**
 * @param {{dataDir: string, liveRoots?: () => Array<{provider: string, path: string}>,
 *          pressure?: () => ({shedding: boolean}),
 *          pricingRows?: () => Array<object>|null, logger?: object, workerPath?: string,
 *          testHooks?: boolean, autoBackfill?: boolean,
 *          corpusRoots?: {claudeProjectsDir?: string, codexSessionsDir?: string}}} options
 */
function startUsageLedger({
  dataDir,
  liveRoots = () => [],
  sourceCatalog = null,
  decisionsRequestJson = null,
  pressure = () => ({ shedding: false }),
  pricingRows = () => null,
  logger = console,
  workerPath,
  testHooks = false,
  autoBackfill = false,
  corpusRoots = null,
} = {}) {
  const resolvedWorkerPath = workerPath
    || path.join(__dirname, '..', '..', 'workers', 'usage-ledger-worker.js');
  const dbPath = path.join(dataDir, 'usage.db');

  const taskSnapshots = new Map();
  const taskOperations = new Map();
  let taskSnapshotFlight = null;
  let taskSnapshotError = null;
  let taskSequence = 0;
  let generation = 0;
  let catalogCursor = null;
  let catalogLookup = false;
  let catalogPage = null;
  let batchId = 0;
  let batch = null;
  const priority = new Map();
  const catalogStatus = { lastSweep: null, lastPageAt: null, failure: null };
  let worker = null;
  let stopping = false;
  let startedAt = 0;
  let respawnDelay = RESPAWN_BASE_MS;
  let ready = false;
  let restartTimer = null;
  // The identity of the last pricing-row array posted to the worker. `pricingRows()`
  // returns a STABLE array identity until the rows change, so a reference comparison is the
  // change signal. Reset on every (re)start: a respawned worker has no rows at all.
  let postedPricingRows = null;
  // The in-flight stop attempt, if any. At most ONE exists per instance: a concurrent caller
  // shares it instead of arming a second grace timer, which would cancel the first caller's
  // timer and leave both attempts waiting on a worker that only the cancelled timer would kill.
  let stopAttempt = null;
  const timers = new Set();
  const state = {
    running: false,
    restarts: 0,
    ticks: 0,
    lastStatus: null,
    lastExit: null,
  };

  function warn(message, detail) {
    if (logger && typeof logger.warn === 'function') logger.warn(message, detail);
  }

  function post(message) {
    const w = worker;
    if (!w) return;
    try {
      w.postMessage(message);
    } catch (err) {
      warn('[usage-ledger] post failed', { type: message.type, message: String((err && err.message) || err) });
    }
  }

  // REPORT: a throwing hint provider (a caller bug) must never take the lane down.
  // Returns the message that was posted, or null when there was nothing to post.
  function hint(type, makeMessage) {
    let message = null;
    try {
      message = makeMessage();
    } catch (err) {
      warn(`[usage-ledger] ${type} hint failed`, String((err && err.message) || err));
      return null;
    }
    if (message == null) return null;
    post(message);
    return message;
  }

  function rejectTaskOperations(code) {
    for (const entry of taskOperations.values()) {
      clearTimeout(entry.timer); timers.delete(entry.timer);
      entry.reject(Object.assign(new Error(code), { code, status: 503 }));
    }
    taskOperations.clear();
  }

  function deliverTaskSnapshot() {
    if (!ready || stopping) return;
    if (!taskSnapshotFlight && taskSnapshots.size) {
      const [session, entry] = taskSnapshots.entries().next().value;
      taskSnapshotFlight = { session, entry, id: ++taskSequence, generation };
    }
    if (taskSnapshotFlight) post({ type: 'task-snapshot', id: taskSnapshotFlight.id, generation,
      snapshot: taskSnapshotFlight.entry.snapshot });
  }

  function requestTaskSnapshot(snapshot) {
    if (stopping || !snapshot || typeof snapshot.ctm_session_id !== 'string' || !snapshot.ctm_session_id) return { accepted: false, backlog: taskSnapshots.size };
    let size;
    try { size = Buffer.byteLength(JSON.stringify(snapshot)); } catch { return { accepted: false, backlog: taskSnapshots.size }; /* HANDLE: nonserializable input is rejected */ }
    if (size > TASK_SNAPSHOT_BYTES || (!taskSnapshots.has(snapshot.ctm_session_id) && taskSnapshots.size >= TASK_SNAPSHOT_CAP)) return { accepted: false, backlog: taskSnapshots.size };
    const previous = taskSnapshots.get(snapshot.ctm_session_id);
    let bytes = [...taskSnapshots.values()].reduce((sum, entry) => sum + entry.size, 0) - (previous?.size || 0) + size;
    if (taskSnapshotFlight && (taskSnapshotFlight.session === snapshot.ctm_session_id || taskSnapshots.get(taskSnapshotFlight.session) !== taskSnapshotFlight.entry)) bytes += taskSnapshotFlight.entry.size;
    if (bytes > TASK_QUEUE_BYTES) return { accepted: false, backlog: taskSnapshots.size };
    taskSnapshots.set(snapshot.ctm_session_id, { snapshot, size });
    deliverTaskSnapshot();
    return { accepted: true, backlog: taskSnapshots.size };
  }

  function taskOperation(op, payload) {
    if (stopping || !ready) return Promise.reject(Object.assign(new Error('writer_unavailable'), { code: 'writer_unavailable', status: 503 }));
    if (taskOperations.size >= TASK_RPC_CAP) return Promise.reject(Object.assign(new Error('task_backpressure'), { code: 'task_backpressure', status: 503 }));
    let size;
    try { size = Buffer.byteLength(JSON.stringify(payload)); } catch { size = Infinity; /* HANDLE: nonserializable RPC payload is rejected */ }
    if (size > TASK_SNAPSHOT_BYTES) return Promise.reject(Object.assign(new Error('invalid_task_payload'), { code: 'invalid_task_payload', status: 400 }));
    const id = ++taskSequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        taskOperations.delete(id); timers.delete(timer);
        reject(Object.assign(new Error('task_timeout'), { code: 'task_timeout', status: 504 }));
      }, TASK_RPC_TIMEOUT_MS);
      timer.unref?.(); timers.add(timer);
      taskOperations.set(id, { resolve, reject, timer, generation });
      post({ type: 'task-operation', id, generation, op, payload });
    });
  }

  function deliverSources() {
    if (!ready || stopping) return;
    if (batch) { post({ type: 'sources', ...batch }); return; }
    const sources = priority.size ? [...priority.values()].slice(0, CATALOG_PAGE_LIMIT) : catalogPage?.sources;
    if (!sources) return;
    batch = { id: ++batchId, generation, sources, catalog: priority.size === 0 };
    post({ type: 'sources', ...batch });
  }

  function sweepCatalog() {
    deliverSources();
    if (!ready || stopping || catalogLookup || catalogPage || typeof sourceCatalog !== 'function') return;
    const lookupGeneration = generation;
    catalogLookup = true;
    Promise.resolve().then(() => sourceCatalog({ after: catalogCursor, limit: CATALOG_PAGE_LIMIT })).then((page) => {
      if (stopping || lookupGeneration !== generation) return;
      if (!page || !Array.isArray(page.sources) || page.sources.length > CATALOG_PAGE_LIMIT) throw new Error('invalid source catalog page');
      catalogPage = { sources: page.sources, next: page.next ?? null };
      catalogStatus.failure = null;
      deliverSources();
    }).catch((err) => {
      if (!stopping && lookupGeneration === generation) catalogStatus.failure = String(err.message || err).slice(0, 300);
    }).finally(() => { if (lookupGeneration === generation) catalogLookup = false; });
  }

  function requestSources(sources) {
    if (stopping || !Array.isArray(sources) || sources.length > PRIORITY_REQUEST_LIMIT) return { accepted: false, backlog: priority.size };
    // The main thread is the FIRST gate on a source batch; the live lane re-checks the same set
    // (lib/usage-ledger/live.js `LIVE_PROVIDERS`). dsh roots are the
    // `<dataDir>/dsh-usage/<ctmSessionId>.jsonl` files the model proxy writes.
    const valid = sources.filter((s) => s && typeof s.path === 'string' && path.isAbsolute(s.path) && ['claude', 'codex', 'dsh'].includes(s.provider));
    if (valid.length !== sources.length || priority.size + valid.filter((s) => !priority.has(s.path)).length > PRIORITY_QUEUE_CAP) return { accepted: false, backlog: priority.size };
    for (const source of valid) priority.set(source.path, { provider: source.provider, path: source.path });
    deliverSources();
    return { accepted: true, backlog: priority.size };
  }

  function postHints() {
    hint('live-set', () => ({ type: 'live-set', roots: liveRoots() }));
    // `pressure()` is a caller-supplied probe: call it ONCE per hint, not once per
    // truthiness test, so a stateful/expensive probe is not run twice.
    hint('pressure', () => {
      const p = pressure();
      return { type: 'pressure', shedding: !!(p && p.shedding) };
    });
    // Only a NON-EMPTY array is worth posting, and only when its identity changed: the
    // getter returns a stable array until the rows change, so a steady catalog posts once.
    const posted = hint('prices', () => {
      const rows = pricingRows();
      if (!Array.isArray(rows) || rows.length === 0 || rows === postedPricingRows) return null;
      return { type: 'prices', rows };
    });
    if (posted) postedPricingRows = posted.rows;
    sweepCatalog();
    deliverTaskSnapshot();
    coordinator.tick().catch((error) => { warn('[usage-ledger] task coordinator failed', { code: error.code || 'task_coordinator_failed' }); });
  }

  function armHintTimer() {
    const timer = setInterval(postHints, POST_INTERVAL_MS);
    timer.unref?.();
    timers.add(timer);
    return timer;
  }

  function armRespawnTimer() {
    if (stopping || restartTimer) return;
    const delay = respawnDelay;
    respawnDelay = Math.min(RESPAWN_CEIL_MS, respawnDelay * 2);
    const timer = setTimeout(() => {
      restartTimer = null;
      timers.delete(timer);
      if (!stopping) startWorker();
    }, delay);
    timer.unref?.();
    restartTimer = timer;
    timers.add(timer);
  }

  // Named `startWorker`, not `spawn`: the main-thread-lint's process-launch regex
  // matches a bare `spawn(`, and this is a worker_threads handle, not a child process.
  function startWorker() {
    rejectTaskOperations('writer_generation_changed');
    taskSnapshotFlight = null;
    generation += 1;
    catalogCursor = null;
    catalogLookup = false;
    catalogPage = null;
    batch = null;
    const roots = corpusRoots || DEFAULT_CORPUS_ROOTS();
    const workerOpts = workerOptions('usageLedger', {
      workerData: {
        dbPath,
        testHooks,
        autoBackfill: autoBackfill === true,
        claudeProjectsDir: roots.claudeProjectsDir,
        codexSessionsDir: roots.codexSessionsDir,
      },
      resourceLimits: RESOURCE_LIMITS,
    });
    // Behind the process boundary by default; the adapter is Worker-shaped, so every handler
    // below is unchanged. The logger is forwarded so the once-per-spawn line names the host.
    const w = workerProcessHostEnabled()
      ? createProcessHostedWorker(resolvedWorkerPath, { ...workerOpts, logger })
      : new Worker(resolvedWorkerPath, workerOpts);
    worker = w;
    startedAt = Date.now();
    ready = false;
    // A fresh worker knows nothing: forget the last posted row identity so the ready hint
    // re-posts the current rows (a respawned worker must be re-armed for pricing).
    postedPricingRows = null;

    w.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (worker !== w) return;
      if (message.type === 'closed') { ready = false; return; }
      if (stopping) return;
      if (message.type === 'task-snapshot-ack') {
        const flight = taskSnapshotFlight;
        if (!flight || message.generation !== generation || message.id !== flight.id) return;
        if (message.accepted || message.error) {
          taskSnapshotError = message.error || null;
          if (taskSnapshots.get(flight.session) === flight.entry) taskSnapshots.delete(flight.session);
          taskSnapshotFlight = null;
        }
        return;
      }
      if (message.type === 'task-reply') {
        const entry = taskOperations.get(message.id);
        if (!entry || message.generation !== generation || entry.generation !== generation) return;
        taskOperations.delete(message.id); clearTimeout(entry.timer); timers.delete(entry.timer);
        if (message.error) entry.reject(Object.assign(new Error(message.error.code || 'task_failed'), message.error));
        else entry.resolve(message.result);
        return;
      }
      if (message.type === 'sources-ack') {
        if (!batch || message.id !== batch.id || message.generation !== generation || !message.accepted) return;
        if (batch.catalog) {
          catalogCursor = catalogPage.next;
          catalogStatus.lastPageAt = Date.now();
          if (catalogPage.next === null) catalogStatus.lastSweep = catalogStatus.lastPageAt;
          catalogPage = null;
        }
        else for (const source of batch.sources) priority.delete(source.path);
        batch = null;
        return;
      }
      if (message.type === 'ready') {
        ready = true;
        state.running = true;
        // Both hints go out immediately so the first tick sees a file set.
        postHints();
        return;
      }
      if (message.type === 'status') {
        // `ticks` counts every LIVE tick the worker has posted, so a caller can assert
        // the lane runs at the scheduled rate (one per period) and is not double-ticked
        // by the redundant 5 s `live-set` re-post.
        state.ticks += 1;
        state.lastStatus = {
          live: message.live || null,
          backfill: message.backfill || null,
          pricing: message.pricing || null,
          paused: message.paused === true,
          errors: Array.isArray(message.errors) ? message.errors : [],
          at: Date.now(),
        };
        return;
      }
      if (message.type === 'closed') ready = false;
    });

    w.on('error', (err) => {
      warn('[usage-ledger] worker error', String((err && err.message) || err));
      state.running = false;
    });

    w.on('exit', (code) => {
      if (worker !== w) return;
      rejectTaskOperations('writer_exited');
      taskSnapshotFlight = null;
      worker = null;
      ready = false;
      state.running = false;
      state.lastExit = { code, at: Date.now() };
      // A LIVE worker's retirement is recorded here and nowhere else: the physical lastExit, and
      // -- when a stop was in flight -- this instance's own current-pointer, so a logical stop that
      // failed still cannot leave a dead instance owning the slot the API reads, and a superseded
      // instance never blanks its successor's pointer. stop() only clears that slot in its
      // absent-worker branch, where there is no exit left to observe.
      if (stopping && _current === instance) _current = null;
      if (stopping || code === 0) return;
      // A long-lived worker earns a fresh backoff after 5 minutes of uptime.
      if (Date.now() - startedAt >= RESPAWN_RESET_MS) respawnDelay = RESPAWN_BASE_MS;
      state.restarts += 1;
      warn(`[usage-ledger] worker exited (code ${code}); restarting in ${respawnDelay}ms`);
      armRespawnTimer();
    });

    return w;
  }

  const coordinator = require('./task-coordinator').createTaskCoordinator({
    requestJson: decisionsRequestJson || require('../memda-client').requestJson, taskOperation,
  });
  startWorker();
  armHintTimer();

  /**
   * Ask the worker to start a backfill run. Explicit requests work on every
   * instance; the worker forces a run regardless of a prior `done` row.
   */
  function requestBackfill(reason) {
    post({ type: 'backfill', reason: String(reason == null ? 'manual' : reason).slice(0, 100) });
  }

  function status() {
    return {
      running: state.running,
      restarts: state.restarts,
      ticks: state.ticks,
      lastStatus: state.lastStatus,
      lastExit: state.lastExit,
      catalog: { ...catalogStatus, backlog: priority.size, pending: !!catalogPage, lookup: catalogLookup },
      taskSnapshots: { backlog: taskSnapshots.size, inFlight: !!taskSnapshotFlight, lastError: taskSnapshotError },
    };
  }

  // Test-only: kill the worker the way an uncaught failure does, so the respawn path
  // can be exercised end to end. Guarded by `testHooks` so production cannot
  // reach it; returns whether the crash was actually sent.
  function crash() {
    if (!testHooks) return false;
    post({ type: '__crash' });
    return true;
  }

  // The body of ONE physical shutdown attempt, run synchronously by stop() once the attempt promise
  // is already staged on the instance: install the exit listener, post 'shutdown', wait out the
  // grace, then terminate ONCE. Success is the REAL exit event (the permanent listener above
  // records the physical truth) -- never a settled termination promise, a closed protocol, or a
  // finally() chain that reports a still-live worker as released and discards the rejection
  // proving it. `resolve`/`reject` belong to that staged promise, which this function never builds
  // or hears about: it only settles it.
  function runStopAttempt(w, resolve, reject) {
    let settled = false;
    let terminated = false;
    let exited = false;
    let timer = null;
    // Attempt-local bookkeeping ONLY: a failed attempt must leave the worker, `_current` and
    // `state.running` exactly as they were, so the same still-owned worker can be retried.
    function release() {
      if (timer) {
        clearTimeout(timer);
        timers.delete(timer);
        timer = null;
      }
      w.off('exit', onExit);
    }
    function succeed() {
      if (settled) return;
      settled = true;
      release();
      resolve({ ok: true });
    }
    // The ORIGINAL error object is the attempt's outcome -- never a copy or a wrapper.
    function fail(error) {
      if (settled) return;
      settled = true;
      release();
      reject(error);
    }
    function onExit() {
      // A REAL exit wins: a termination rejection that lands afterwards is ignored, not turned
      // into a failure the worker's own exit has already disproved.
      exited = true;
      succeed();
    }
    function terminateOnce() {
      if (terminated || settled) return;
      terminated = true;
      let termination = null;
      try {
        termination = w.terminate();
      } catch (error) {
        fail(error);
        return;
      }
      // Always handled: a discarded rejected chain is exactly the leak this guards.
      if (termination && typeof termination.then === 'function') {
        termination.then(() => {}, (error) => { if (!exited) fail(error); });
      }
    }
    // Registered BEFORE the post: an exit that lands while the post is in flight must still be
    // observed, or the caller waits out a grace for a worker that is already gone.
    w.on('exit', onExit);
    timer = setTimeout(terminateOnce, STOP_TIMEOUT_MS);
    timer.unref?.();
    timers.add(timer);
    try {
      w.postMessage({ type: 'shutdown' });
    } catch {
      // The protocol is already unreachable: terminate ONCE now instead of waiting out a grace
      // this worker can no longer honour.
      terminateOnce();
    }
  }

  /**
   * Post shutdown, await the REAL worker exit for up to 5 s, then terminate. Clears every timer.
   * Concurrent callers share ONE attempt (one post, one grace, one termination, one outcome); a
   * failed attempt releases only its own bookkeeping and keeps owning the still-live worker.
   */
  async function stop() {
    // Answered BEFORE the timer sweep: a second caller re-clearing the timers would cancel the
    // first caller's grace timer and hang both.
    if (stopAttempt) return stopAttempt;
    stopping = true;
    coordinator.stop();
    rejectTaskOperations('writer_stopped');
    for (const timer of timers) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    timers.clear();
    restartTimer = null;
    const w = worker;
    if (!w) {
      // Nothing physical to retire: clear the slot only while THIS instance still holds it.
      if (_current === instance) _current = null;
      return { ok: true };
    }
    let resolveAttempt = null;
    let rejectAttempt = null;
    const attempt = new Promise((resolve, reject) => { resolveAttempt = resolve; rejectAttempt = reject; });
    // Staged BEFORE the body runs: the synchronous shutdown post / termination fault paths below
    // may settle this promise, and a concurrent caller must already share it rather than start a
    // second attempt. BOTH branches are handled, so a caller-owned rejection is never also an
    // unhandled rejection, and the identity check keeps a stale release from clearing a newer
    // attempt.
    stopAttempt = attempt;
    const releaseAttempt = () => { if (stopAttempt === attempt) stopAttempt = null; };
    attempt.then(releaseAttempt, releaseAttempt);
    runStopAttempt(w, resolveAttempt, rejectAttempt);
    return attempt;
  }

  const instance = { status, requestBackfill, requestSources, requestTaskSnapshot, taskOperation, taskGroupingStatus: (options) => coordinator.status(options), stop, crash };
  _current = instance;
  return instance;
}

module.exports = { startUsageLedger, currentUsageLedger, CATALOG_PAGE_LIMIT, PRIORITY_QUEUE_CAP, PRIORITY_REQUEST_LIMIT, TASK_SNAPSHOT_CAP, TASK_SNAPSHOT_BYTES, TASK_QUEUE_BYTES, TASK_RPC_CAP, TASK_RPC_TIMEOUT_MS };
