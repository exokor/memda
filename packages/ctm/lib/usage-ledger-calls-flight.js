'use strict';

// Caller-side coalescing for the `readUsageLedgerCalls` read-pool op (declared in
// lib/read-pool-op-registry.js, body in lib/usage-ledger/read/parts/02-read-ledger.js).
//
// WHY. The op itself is cheap and bounded: ONE keyset page off the `usage_calls_session_ts` index.
// Measured on a synthetic ledger (2,000,000 calls / 4,000 sessions, 282 MB): `EXPLAIN QUERY PLAN`
// reports `SEARCH usage_calls USING INDEX usage_calls_session_ts (session_id=?)`, and one page costs
// 0-3 ms for limit 1, 100 and 500 — its work is already proportional to the page. What the pool pays
// for is the NUMBER of requests. The op's callers are periodic — the Stop-hook park read
// (lib/program/park-wiring.js), the 60 s stop-compact sweep over every session
// (server/parts/27-state-sync.js), the program-spend board and the report pager
// (lib/program/program-spend.js, lib/usage-ledger/reporting.js) — and several of them page.
//
// lib/read-pool-client.js#request already single-flights identical requests, but only while the
// leader is live: `_request` drops the flight entry the moment the leader rejects, and a caller's own
// timeout rejects it while the worker is still running the op (the retired orphan occupancy is what
// `[read-pool] worker#N retiring: ghost op ...` names; see `_recordGhostRetire`,
// read-pool-client.js:520, and the dispatch deadline at read-pool-client.js:1031). A caller that
// re-asks after its timeout therefore starts a FRESH pool op while the previous one still occupies a
// worker. That stacking is what this module removes at the caller: identical requests made inside one
// short window share ONE pool op and ONE answer.
//
// WHAT. A process-wide map keyed by the whole request identity holding
//   * an in-flight promise — concurrent identical callers join it (one pool op, one worker slot);
//   * the settled answer for `ttlMs` — a periodic caller re-asking inside the window reuses it and
//     issues no pool op at all;
//   * the failure for `errorTtlMs` — a caller whose read just failed does not immediately stack an
//     identical retry behind the op that is still occupying the worker.
// The map is bounded (MAX_ENTRIES, oldest inserted first) and the key covers the transport AND the
// WHOLE request — cursor, limit, window, model, roles — so one page is never served to a different
// page's request, and no reader is answered by another reader's transport.
//
// WHAT IT IS NOT. Not a cache in front of the ledger: the window is short by design, so an answer is
// at most `ttlMs` stale, and a caller that needs a strictly fresh read passes `deps.ttlMs = 0`
// (single-flight only). It never swallows an error: the failing call and every caller inside the
// error window still reject with the SAME error object the pool produced.

const DEFAULT_TTL_MS = 1000;
const DEFAULT_ERROR_TTL_MS = 250;
const MAX_ENTRIES = 256;

/** @type {Map<string, {promise: Promise<any>, settled: boolean, ok: boolean, value: any, error: any, expiresAt: number}>} */
const _flights = new Map();
const _counters = { misses: 0, joins: 0, reuses: 0, failures: 0, evictions: 0 };

function _num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : String(value);
}

// Coalescing is per TRANSPORT as well as per request: two callers share an answer only when they
// read through the SAME `runReadPoolOp`. That is conservative by design — it can only reduce
// sharing — and it keeps a reader from being answered by a different reader's transport (another
// pool, another handle, or a test double standing in for one).
const _runnerIds = new WeakMap();
let _runnerSeq = 0;
function _runnerId(fn) {
  let id = _runnerIds.get(fn);
  if (id === undefined) {
    _runnerSeq += 1;
    id = _runnerSeq;
    _runnerIds.set(fn, id);
  }
  return id;
}

/**
 * The coalescing key: the transport plus the op plus the whole request identity, sorted so property
 * order in the payload cannot split one request into two keys. Two requests share an answer only when
 * they would answer the same page. Exported for the tests.
 *
 * @param {string} op
 * @param {object} payload
 * @param {Function} [runReadPoolOp] the transport the request is issued through
 * @returns {string}
 */
function flightKey(op, payload, runReadPoolOp) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const roles = Array.isArray(p.scopeRoles) ? p.scopeRoles.map(String).slice().sort() : null;
  return JSON.stringify([
    typeof runReadPoolOp === 'function' ? _runnerId(runReadPoolOp) : -1,
    String(op || ''),
    p.dbPath == null ? '' : String(p.dbPath),
    p.ctmSessionId == null ? '' : String(p.ctmSessionId),
    _num(p.limit),
    p.beforeTs == null ? null : _num(p.beforeTs),
    p.beforeKey == null ? null : String(p.beforeKey),
    p.fromTs == null ? null : _num(p.fromTs),
    p.toTs == null ? null : _num(p.toTs),
    p.model == null ? null : String(p.model),
    p.leadOnly === true,
    p.withFreshness === true,
    p.expectedRevision == null ? null : _num(p.expectedRevision),
    p.expectedScopeFingerprint == null ? null : String(p.expectedScopeFingerprint),
    roles,
  ]);
}

function _evictIfNeeded() {
  while (_flights.size > MAX_ENTRIES) {
    const oldest = _flights.keys().next();
    if (oldest.done) break;
    _flights.delete(oldest.value);
    _counters.evictions += 1;
  }
}

/**
 * Read ONE `readUsageLedgerCalls` page through `runReadPoolOp`, coalescing identical requests.
 *
 * @param {Function} runReadPoolOp `(op, payload, options) => Promise<object>` — the same seam the
 *        callers already hold (the active read pool, or a test's fake).
 * @param {object} payload the op payload.
 * @param {object} [options] the op options (`timeoutMs`, `requestClass`).
 * @param {{ttlMs?: number, errorTtlMs?: number, now?: Function}} [deps] test seams; production
 *        callers pass nothing.
 * @returns {Promise<object>} the page (the same object to every caller inside one window — treat it
 *          as read-only, exactly as a single-flight joiner of lib/read-pool-client.js already must).
 */
async function readUsageLedgerCallsCoalesced(runReadPoolOp, payload, options = {}, deps = {}) {
  if (typeof runReadPoolOp !== 'function') {
    throw Object.assign(new Error('no read pool is configured'), { code: 'CTM_READ_POOL_INACTIVE' });
  }
  const ttlMs = Math.max(0, Number(deps.ttlMs == null ? DEFAULT_TTL_MS : deps.ttlMs) || 0);
  const errorTtlMs = Math.max(0, Number(deps.errorTtlMs == null ? DEFAULT_ERROR_TTL_MS : deps.errorTtlMs) || 0);
  const now = () => (typeof deps.now === 'function' ? Number(deps.now()) : Date.now());
  const key = flightKey('readUsageLedgerCalls', payload, runReadPoolOp);

  const existing = _flights.get(key);
  if (existing) {
    if (!existing.settled) {
      _counters.joins += 1;
      return existing.promise;
    }
    if (existing.expiresAt > now()) {
      _counters.reuses += 1;
      // REUSE: the same read, answered inside the window. A failure re-uses its rejection too, so a
      // caller that just failed does not stack an identical op behind the one still occupying the
      // worker. The error object is the pool's own, unchanged.
      if (existing.ok) return existing.value;
      throw existing.error;
    }
    _flights.delete(key);
  }

  _counters.misses += 1;
  const entry = { promise: null, settled: false, ok: false, value: undefined, error: null, expiresAt: 0 };
  // Deferred, so the entry is registered before the runner can be entered (a joiner in the same
  // microtask sees the pending entry, never a second pool op).
  entry.promise = Promise.resolve().then(() => runReadPoolOp('readUsageLedgerCalls', payload, options));
  _flights.set(key, entry);
  _evictIfNeeded();
  try {
    const value = await entry.promise;
    entry.settled = true;
    entry.ok = true;
    entry.value = value;
    entry.expiresAt = now() + ttlMs;
    return value;
  } catch (error) {
    // HANDLE: the failure is rethrown unchanged to this caller, and its identity is remembered for
    // `errorTtlMs` so a periodic caller cannot stack identical retries. No error is ever swallowed.
    _counters.failures += 1;
    entry.settled = true;
    entry.ok = false;
    entry.error = error;
    entry.expiresAt = now() + errorTtlMs;
    throw error;
  }
}

/** Counters for the tests and diagnostics. */
function stats() {
  return { ..._counters, size: _flights.size };
}

function _resetForTests() {
  _flights.clear();
  for (const name of Object.keys(_counters)) _counters[name] = 0;
}

module.exports = {
  readUsageLedgerCallsCoalesced,
  flightKey,
  stats,
  _resetForTests,
  DEFAULT_TTL_MS,
  DEFAULT_ERROR_TTL_MS,
  MAX_ENTRIES,
};
