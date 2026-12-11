'use strict';

// The coordinator receiver
// CLIENT, on the main thread. It owns the worker thread that runs the receiver core
// (`workers/box-replica-receiver-worker.js`), forwards each of the four calls to it, and writes the
// one `box_db_replica_state` row a finished pass returns — a single prepared upsert, nothing else.
//
// WHY THE CORE IS ELSEWHERE. Everything heavy (the page-map Workers, the staging copy, `quick_check`)
// runs on the worker, so this file is scanned by `bin/main-thread-lint.js` (all of `lib/`) and does no
// sync fs and nothing heavier than `new Worker(...)` — the same shape `lib/online-backup-worker-client.js`
// uses. It names no function `spawn(` (the lint's process-launch regex).
//
// ONE WORKER PER PROCESS (`createReplicaReceiverClient` is called once, at boot). The receiver's
// `pass_id → staging` map lives on the worker, so a per-request worker would lose every pass between
// `begin` and `commit`; the singleton is the point, not an optimisation. `stop()` terminates it.
//
// NO HTTP HERE. The route module (lib/api/box-replica.js) does the auth/flag/body work and calls
// `begin`/`groups`/`pages`/`commit` on this client. A worker fault is reported to the caller as a
// `{ ok:false, error_code:'receiver_unavailable' }`-shaped result, never a throw out of a route.

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const { ensureBoxReplicaStateTable } = require('./migrations/v103-box-replica-state');

// One LIGHT call's own budget (`begin`/`groups`/`pages`). A pass is driven by the box, one call at a
// time, and the core's own work is bounded by the staging size; this is the "the worker died" ceiling,
// not a rate limit.
const DEFAULT_CALL_TIMEOUT_MS = 5 * 60 * 1000;
// `commit`'s OWN worker budget. The core hashes the WHOLE staging file and runs `PRAGMA quick_check`
// over it — minutes for a multi-GB replica — and must outlast the box's own commit dial budget
// (lib/box-replica-transport.js COMMIT_TIMEOUT_MS = 15 min), so the box never gives up while the
// coordinator is still working. 20 min > 15 min leaves the coordinator the last word.
const DEFAULT_COMMIT_TIMEOUT_MS = 20 * 60 * 1000;

const STATE_COLUMNS = [
  'box_uuid', 'db_name', 'db_uuid', 'generation', 'snapshot_sha', 'page_count', 'page_size',
  'snapshot_at_ms', 'applied_at_ms', 'pages_sent', 'bytes_sent', 'outcome', 'error_code',
];

/** The one prepared upsert per db handle (WeakMap: the statement belongs to its connection). */
const _upsertCache = new WeakMap();

function _upsertSql() {
  const cols = STATE_COLUMNS.join(', ');
  const placeholders = STATE_COLUMNS.map((name) => `@${name}`).join(', ');
  const updates = STATE_COLUMNS.filter((name) => name !== 'box_uuid' && name !== 'db_name')
    .map((name) => `${name} = excluded.${name}`).join(', ');
  return `INSERT INTO box_db_replica_state (${cols}) VALUES (${placeholders})`
    + ` ON CONFLICT(box_uuid, db_name) DO UPDATE SET ${updates}`;
}

/**
 * Write one state row. The caller has already ensured the table (or is on an older boot, where the
 * upsert is best-effort). Returns true when the row was written.
 */
function _writeStateRow(db, row) {
  if (!db || !row) return false;
  try {
    ensureBoxReplicaStateTable(db);
    let statement = _upsertCache.get(db);
    if (!statement) {
      statement = db.prepare(_upsertSql());
      _upsertCache.set(db, statement);
    }
    statement.run({
      box_uuid: String(row.box_uuid || ''),
      db_name: String(row.db_name || ''),
      db_uuid: String(row.db_uuid || ''),
      generation: Number(row.generation) || 1,
      snapshot_sha: String(row.snapshot_sha || ''),
      page_count: Number(row.page_count) || 0,
      page_size: Number(row.page_size) || 0,
      snapshot_at_ms: Number(row.snapshot_at_ms) || 0,
      applied_at_ms: Number(row.applied_at_ms) || 0,
      pages_sent: Number(row.pages_sent) || 0,
      bytes_sent: Number(row.bytes_sent) || 0,
      outcome: String(row.outcome || 'failed'),
      error_code: String(row.error_code || ''),
    });
    return true;
  } catch {
    // expected: an older boot, a closed core handle, or a value SQLite rejects — the ledger row is
    // bookkeeping, and a failure to record it must never fail the pass the box is waiting on.
    return false;
  }
}

/**
 * Build the receiver client. One per process (see the file header).
 *
 * @param {object} options
 * @param {string} options.dataDir the CTM data dir the worker's slot tree lives under
 * @param {() => object|null} [options.getDb] the core db handle for the state row (default: the server's
 *   own `db.getDomainDb('core')`, loaded lazily so a dependency-free require never opens a DB)
 * @param {Function} [options.WorkerClass] the Worker constructor (test seam)
 * @param {string} [options.workerPath] the worker script (test seam)
 * @param {number} [options.callTimeoutMs] per-call worker budget for begin/groups/pages (0 disables)
 * @param {number} [options.commitCallTimeoutMs] commit's own, longer worker budget (0 disables)
 * @param {Function} [options.setTimeoutFn] the timer arm (test seam; default the global)
 * @param {Function} [options.clearTimeoutFn] the timer disarm (test seam; default the global)
 * @param {Function} [options.log] the log sink (default console.warn)
 */
function createReplicaReceiverClient({
  dataDir,
  getDb = null,
  WorkerClass = Worker,
  workerPath = path.join(__dirname, '..', 'workers', 'box-replica-receiver-worker.js'),
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  commitCallTimeoutMs = DEFAULT_COMMIT_TIMEOUT_MS,
  // The timer functions are injectable so a test can observe a call's budget without waiting one out.
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = console.warn,
} = {}) {
  let worker = null;
  let stopping = false;
  let nextRequestId = 0;
  const pending = new Map();
  const timeoutMs = Number.isFinite(Number(callTimeoutMs)) ? Math.max(0, Number(callTimeoutMs)) : DEFAULT_CALL_TIMEOUT_MS;
  const commitTimeoutMs = Number.isFinite(Number(commitCallTimeoutMs)) ? Math.max(0, Number(commitCallTimeoutMs)) : DEFAULT_COMMIT_TIMEOUT_MS;

  function _log(message) {
    try { log(message); } catch { /* expected: a log sink fault costs only the console line */ }
  }

  function _resolveCore() {
    try {
      if (typeof getDb === 'function') return getDb();
      const db = require('../db');
      return db && typeof db.getDomainDb === 'function' ? db.getDomainDb('core') : null;
    } catch {
      return null; // expected: a dependency-free load (the route-golden generator) has no db module
    }
  }

  /** Disarm one pending call's timer through the injected seam (a no-op for a timer-less call). */
  function _clearTimer(timer) {
    if (timer == null) return;
    try { clearTimeoutFn(timer); } catch { /* expected: a timer already fired needs no disarm */ }
  }

  function _rejectAll(error) {
    for (const [, entry] of pending) { _clearTimer(entry.timer); entry.reject(error); }
    pending.clear();
  }

  function _ensureWorker() {
    if (worker) return worker;
    worker = new WorkerClass(workerPath, workerOptions('boxReplicaReceiver', {
      workerData: { dataDir: String(dataDir || '') },
      env: { ...process.env },
    }));
    if (typeof worker.unref === 'function') {
      try { worker.unref(); } catch { /* expected: an unref fault costs nothing — stop() still terminates */ }
    }
    worker.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      _clearTimer(entry.timer);
      if (message.ok) entry.resolve(message.result);
      else {
        const error = new Error(String((message.error && message.error.message) || 'receiver worker failed'));
        if (message.error && message.error.code) error.code = message.error.code;
        entry.reject(error);
      }
    });
    worker.on('error', (error) => {
      _log(`[box-replica-receiver] worker fault: ${(error && error.message) || error}`);
      _rejectAll(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', (code) => {
      if (!stopping && code !== 0) _log(`[box-replica-receiver] worker exited with code ${code}`);
      worker = null;
      _rejectAll(new Error(`receiver worker exited with code ${code}`));
    });
    return worker;
  }

  /** One worker round trip. Rejects only on a worker fault/exit/timeout; the core's own refusals resolve. */
  function _call(op, body) {
    const w = _ensureWorker();
    // `commit` runs the whole-file hash + quick_check on the worker, so it gets its own, longer budget;
    // every other op is light. The box's own commit dial budget is shorter, so this side is the last word.
    const budget = op === 'commit' ? commitTimeoutMs : timeoutMs;
    const requestId = `${process.pid}-${nextRequestId += 1}`;
    return new Promise((resolve, reject) => {
      const timer = budget > 0 ? setTimeoutFn(() => {
        pending.delete(requestId);
        const error = new Error(`receiver ${op} timed out after ${budget}ms`);
        error.code = 'receiver_timeout';
        reject(error);
      }, budget) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(requestId, { resolve, reject, timer });
      w.postMessage({ requestId, op, body: body || {} });
    });
  }

  /** A call plus the state-row write a finished pass returns. */
  async function _callAndRecord(op, body) {
    const result = await _call(op, body);
    if (result && result.state) _writeStateRow(_resolveCore(), result.state);
    return result;
  }

  return {
    begin: (body) => _callAndRecord('begin', body),
    groups: (body) => _callAndRecord('groups', body),
    pages: (body) => _callAndRecord('pages', body),
    commit: (body) => _callAndRecord('commit', body),
    /** `sweepExpired` on demand (the worker's own `begin` also sweeps). */
    sweep: () => _call('sweep', {}),
    stop() {
      stopping = true;
      const w = worker;
      worker = null;
      _rejectAll(new Error('receiver client stopped'));
      if (w) { try { w.terminate(); } catch { /* expected: a worker already gone needs no stop */ } }
    },
    status() { return { started: !!worker, pending: pending.size }; },
    /** Test seam: the state-row writer, so a test can pin the upsert target without a worker. */
    _writeStateRow: (row) => _writeStateRow(_resolveCore(), row),
    _upsertSql,
  };
}

module.exports = { createReplicaReceiverClient, STATE_COLUMNS, DEFAULT_CALL_TIMEOUT_MS, DEFAULT_COMMIT_TIMEOUT_MS };
