'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { isMainThread, threadId } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path'), { dbLabelFor, dbKey } = require('./main-db-census-db-label');
const EXECUTION_CONTEXT = isMainThread ? 'main' : `worker:${threadId}`;

// Main-thread DB census + budget guard.
//
// THE PROBLEM IT SOLVES: CTM's freeze is never really "addApprovalObservation" or
// "backfillRewrite" — those are just WHICH of the dozens of synchronous main-thread DB
// callers happened to hit cold database pages first this boot. The existing
// [perf-lag]/[freeze-probe] diagnostics surface the single worst block, so we fix one
// driver, the next surfaces, forever (whack-a-mole). This module turns the hunt into a
// CENSUS: instrument the main-thread DB handle so a single cold boot yields the COMPLETE
// ranked list of every main-thread DB op (by cumulative + max cost, with a stack for the
// slow ones) — and a definition of done: zero UNBOUNDED main-thread ops on the cold path.
//
// THE INVARIANT IT ENFORCES: "no unbounded synchronous DB op on the main thread." A
// single-row indexed .get() is fine even cold (one page); a full scan, a SELECT * on a
// blob column, or a multi-row write freezes the loop. When an op exceeds the budget we
// log `[db-budget]` with the SQL + stack so a NEW violation shows up the moment it's
// written, not three restarts later.
//
// SAFETY: two modes share the same wrapper. The always-on tripwire keeps only counters and
// a bounded slow-op ring, and can be disabled with CTM_MAIN_DB_TRIPWIRE=0. The heavier census
// (stack capture + ranked full SQL map) still only arms on dev/staging with CTM_DB_CENSUS=1.
//
// REQUEST-GUARD ROLLOUT: new fail-closed request guards run in `budget` mode on a primary for
// at least 48 hours. Promote to `throw` only after the persisted previous-boot ring and the live
// ring are both empty and tests/request-zone-conformance.test.js is green. `budget` records and
// rate-limits warnings but keeps serving requests; `throw` enforces the invariant.


// Capture a stack for an op only when it is at least this slow (ms) — keeps per-call
// overhead negligible for the thousands of fast ops while still attributing every freeze.
const STACK_MS = clampInt(process.env.CTM_DB_CENSUS_STACK_MS, 25, 1, 60000);
// Emit a `[db-budget]` warning when a single main-thread op exceeds this (ms). This is the
// invariant tripwire — an unbounded op (scan / blob / big write) on the loop.
const BUDGET_MS = clampInt(process.env.CTM_DB_CENSUS_BUDGET_MS, 100, 1, 600000);
const SLOW_MS = clampInt(process.env.CTM_MAIN_DB_TRIPWIRE_SLOW_MS, 25, 1, 600000);
const SLOW_RING_MAX = clampInt(process.env.CTM_MAIN_DB_TRIPWIRE_RING, 80, 8, 1000);
const WARN_INTERVAL_MS = clampInt(process.env.CTM_MAIN_DB_TRIPWIRE_WARN_INTERVAL_MS, 60000, 1000, 3600000);
const TRIPWIRE_TOP_MAX = clampInt(process.env.CTM_MAIN_DB_TRIPWIRE_TOP_MAX, 256, 16, 256);
const RECENT_OPS_MAX = clampInt(process.env.CTM_MAIN_DB_TRIPWIRE_RECENT_OPS, 64, 8, 256);
const REQUEST_RING_MAX = clampInt(process.env.CTM_MAIN_DB_REQUEST_RING, 64, 8, 256);
// Distinct violation tuples kept with a stack; identical bursts cannot evict attribution.
const REQUEST_TUPLE_MAX = 256;
const REQUEST_WARN_INTERVAL_MS = clampInt(
  process.env.CTM_MAIN_DB_REQUEST_WARN_INTERVAL_MS, 60 * 60 * 1000, 1000, 24 * 60 * 60 * 1000,
);
const REQUEST_PERSIST_DELAY_MS = clampInt(process.env.CTM_MAIN_DB_REQUEST_PERSIST_DELAY_MS, 100, 1, 5000);
const REQUEST_VIOLATIONS_OVERRIDE = String(process.env.CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE || '').trim();
const REQUEST_DATA_DIR_OVERRIDE = String(process.env.CTM_DATA_DIR || '').trim();
const REQUEST_VIOLATIONS_FILE = path.resolve(REQUEST_VIOLATIONS_OVERRIDE ||
  path.join(REQUEST_DATA_DIR_OVERRIDE || require('./data-dir').getDataDir(), 'db-census-violations.json'));
// `node --test` stamps NODE_TEST_CONTEXT into each process. Unit tests that do
// not opt into an isolated data directory must never read or overwrite the
// live primary's previous-boot evidence under ~/.memda/data.
const REQUEST_PERSIST_ENABLED = isMainThread && (process.env.NODE_TEST_CONTEXT === undefined ||
  !!REQUEST_VIOLATIONS_OVERRIDE || !!REQUEST_DATA_DIR_OVERRIDE);
const REQUEST_MODE = (() => {
  // throw is the default in EVERY process; DEV_CTM_PORT no longer selects a mode.
  const raw = String(process.env.CTM_MAIN_DB_REQUEST_MODE || '').toLowerCase();
  if (raw === '') return 'throw';
  return raw === 'throw' || raw === 'budget' || raw === 'off' || raw === 'observe' ? raw : 'throw';
})();
// True only when an explicit override RELAXES the guard: non-empty AND not throw.
// `nonsense`/blank resolve to throw, so they are not overrides.
const REQUEST_MODE_OVERRIDDEN = String(process.env.CTM_MAIN_DB_REQUEST_MODE || '') !== '' && REQUEST_MODE !== 'throw';
// Cap distinct SQL keys retained, so a pathological dynamic-SQL generator can't grow the
// census map without bound. The hottest keys (by sumMs) are always kept.
const MAX_KEYS = clampInt(process.env.CTM_DB_CENSUS_MAX_KEYS, 2000, 16, 100000);

function clampInt(raw, dflt, lo, hi) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

let _enabled = false;
let _censusMode = false;
let _armedReason = '';
const _census = new Map(); // sqlKey → stats
let _startedAt = 0;
let _budgetWarnings = 0;
let _budgetCalls = 0;
let _budgetSlowCalls = 0;
let _budgetMaxMs = 0;
const _budgetRing = [];
const _lastBudgetWarnBySql = new Map();
const _tripwireTop = new Map();
const _recentOps = [];
const _requestContext = new AsyncLocalStorage();
let _requestCalls = 0;
let _requestViolations = 0;
let _requestThrows = 0;
const _requestRing = [];
const _requestTuples = new Map(); // budget-warn tuple key -> {count, first stack, ...}
const _lastRequestWarnByTuple = new Map();
let _requestPersistTimer = null;
let _requestPersistPromise = Promise.resolve();

async function _loadPreviousRequestRing() {
  // Accepts v1 (no `tuples`) and v2 files; a v1 file still yields its `recent` ring.
  if (!REQUEST_PERSIST_ENABLED) return { recent: [], tuples: [] };
  try {
    const parsed = JSON.parse(await fs.promises.readFile(REQUEST_VIOLATIONS_FILE, 'utf8'));
    return {
      recent: Array.isArray(parsed?.recent) ? parsed.recent.slice(-REQUEST_RING_MAX) : [],
      tuples: Array.isArray(parsed?.tuples) ? parsed.tuples : [],
    };
  } catch {
    return { recent: [], tuples: [] };
  }
}

const _previousRequestRing = [];
const _previousRequestTuples = [];
let _previousRequestRingReady = !REQUEST_PERSIST_ENABLED;
const _previousRequestRingLoad = _loadPreviousRequestRing().then((loaded) => {
  _previousRequestRing.push(...loaded.recent);
  _previousRequestTuples.push(...loaded.tuples);
  _previousRequestRingReady = true;
  if (REQUEST_MODE === 'throw' && loaded.recent.length > 0) {
    console.warn(`[db-request-guard] throw mode enabled while previous boot recorded ${loaded.recent.length} request-zone DB violation(s)`);
  }
  if (REQUEST_MODE_OVERRIDDEN) {
    console.warn(`[db-request-guard] mode=${REQUEST_MODE} (override)`);
  }
});

function whenRequestGuardHistoryReady() {
  return _previousRequestRingLoad;
}

function _persistRequestRing() {
  if (!REQUEST_PERSIST_ENABLED) return Promise.resolve();
  const payload = JSON.stringify({
    version: 2,
    writtenAt: new Date().toISOString(),
    recent: _requestRing,
    tuples: _requestTupleSnapshot(),
  }, null, 2);
  const temp = `${REQUEST_VIOLATIONS_FILE}.${process.pid}.tmp`;
  const write = _requestPersistPromise.catch(() => {}).then(async () => {
    try {
      await fs.promises.mkdir(path.dirname(REQUEST_VIOLATIONS_FILE), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(temp, payload, { mode: 0o600 });
      await fs.promises.rename(temp, REQUEST_VIOLATIONS_FILE);
    } catch (error) {
      await fs.promises.unlink(temp).catch(() => {});
      throw error;
    }
  });
  _requestPersistPromise = write;
  return write;
}

function _scheduleRequestRingPersist() {
  if (_requestPersistTimer || !REQUEST_PERSIST_ENABLED) return;
  _requestPersistTimer = setTimeout(() => {
    _requestPersistTimer = null;
    _persistRequestRing().catch(() => {});
  }, REQUEST_PERSIST_DELAY_MS);
  if (_requestPersistTimer.unref) _requestPersistTimer.unref();
}

async function flushRequestGuardPersistence() {
  if (!REQUEST_PERSIST_ENABLED) return;
  if (_requestPersistTimer) {
    clearTimeout(_requestPersistTimer);
    _requestPersistTimer = null;
  }
  await _persistRequestRing();
}

function _shouldArm() {
  if (process.env.DEV_CTM_PORT && process.env.CTM_DB_CENSUS === '1') return 'census';
  if (process.env.CTM_MAIN_DB_TRIPWIRE !== '0') return 'tripwire';
  return '';
}

function isEnabled() { return _enabled; }
function armedReason() { return _armedReason; }

function _shortSql(sql) {
  const s = String(sql || '').replace(/\s+/g, ' ').trim();
  return s.length > 200 ? s.slice(0, 200) + '…' : s;
}

function _budgetSql(sql) {
  const s = _shortSql(sql);
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
}

function _normalizeSql(sql) {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/\b[xX]'(?:''|[^'])*'/g, '?')
    .replace(/'(?:''|[^'])*'/g, '?')
    .replace(/\b(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b/gi, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

let _blockCoverageForCounter = null;
function _recordTripwire(sqlKey, op, ms, rows, normalizedSql = '', db = '') {
  // Exact cumulative main-thread DB time, differenced across each event-loop block by
  // the evidence builder (`mainDbMsDelta`, now lib/mainloop-reporting.js). better-sqlite3 is
  // a native call, so the sync-I/O wrappers never see it; without this the block residue
  // would silently charge every synchronous query to "off-CPU, cause unknown".
  //
  // The module handle is cached deliberately: this runs on EVERY main-thread query,
  // including the ones in the keystroke path, so a require() cache lookup per call is the
  // wrong shape at that rate. (The first version of this hook did the require inline; the
  // cost was never isolated from host load, so treat this as prudence, not a measurement.)
  if (!_blockCoverageForCounter) {
    try { _blockCoverageForCounter = require('./mainloop-block-coverage'); }
    catch { _blockCoverageForCounter = {}; }
  }
  _blockCoverageForCounter.recordMainDbCall?.(ms);
  const normalized = normalizedSql || _normalizeSql(sqlKey) || '(unknown sql)';
  let stats = _tripwireTop.get(dbKey(normalized, db)); // Identity is (file, SQL)
  if (!stats) {
    if (_tripwireTop.size >= TRIPWIRE_TOP_MAX) {
      const oldest = _tripwireTop.keys().next().value;
      if (oldest !== undefined) _tripwireTop.delete(oldest);
    }
    stats = { sql: normalized, op, count: 0, sumMs: 0, maxMs: 0, lastAt: 0, ...(db ? { db } : {}) };
  } else {
    _tripwireTop.delete(dbKey(normalized, db));
  }
  stats.count += 1;
  stats.sumMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
  stats.lastAt = Date.now();
  _tripwireTop.set(dbKey(normalized, db), stats);

  _recentOps.push({ at: stats.lastAt, op, sql: normalized.slice(0, 120), ms: +ms.toFixed(1), rows, ...(db ? { db } : {}) });
  if (_recentOps.length > RECENT_OPS_MAX) _recentOps.shift();
}

// A trimmed stack: drop this module's frames + the node internals, keep the CTM call site.
function _captureStack() {
  const raw = new Error().stack || '';
  return raw
    .split('\n')
    .slice(1)
    .filter((l) => !l.includes('main-db-census.js') && !l.includes('node:internal'))
    .slice(0, 6)
    .map((l) => l.trim())
    .join(' <- ');
}

// Captured once per new tuple; drops census/DB-handle/node frames so [0] is the CTM call site.
const GUARD_STACK_DROP = ['main-db-census.js', 'db/parts/', 'db-owner-client.js', 'node:internal'];
function _captureGuardStack() {
  const raw = new Error().stack || '';
  return raw
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && !GUARD_STACK_DROP.some((fragment) => line.includes(fragment)))
    .slice(0, 8);
}

function _requestTupleSnapshot() {
  return [..._requestTuples.values()].map((tuple) => ({ ...tuple, stack: tuple.stack.slice() }));
}

// New tuple: stack + one log line, in every mode, before any throw. Repeat: count only.
function _recordRequestTuple(key, event) {
  const existing = _requestTuples.get(key);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = event.at;
    return;
  }
  if (_requestTuples.size >= REQUEST_TUPLE_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [candidateKey, tuple] of _requestTuples) {
      if (tuple.lastSeenAt < oldestAt) {
        oldestAt = tuple.lastSeenAt;
        oldestKey = candidateKey;
      }
    }
    if (oldestKey !== null) _requestTuples.delete(oldestKey);
  }
  const stack = _captureGuardStack();
  _requestTuples.set(key, {
    method: event.method,
    pathname: event.pathname,
    op: event.op,
    sql: event.sql,
    count: 1,
    firstSeenAt: event.at,
    lastSeenAt: event.at,
    stack,
    handleMode: REQUEST_MODE, ...(event.db ? { db: event.db } : {}),
  });
  console.warn(`[db-request-guard] NEW ${event.method} ${event.pathname} op=${event.op} sql="${event.sql}" at ${stack[0] || '?'} mode=${REQUEST_MODE}`);
}

function runInRequestZone(info, fn) {
  if (typeof fn !== 'function') throw new TypeError('request-zone callback must be a function');
  const zone = Object.freeze({
    method: String(info?.method || ''),
    pathname: String(info?.pathname || info?.url || '').split('?')[0].slice(0, 240),
    startedAt: Date.now(),
  });
  return _requestContext.run(zone, fn);
}

// Escape hatch for work that a request STARTS but does not need in order to
// answer — a background repair, a deferred write. Such work is not part of the
// response, so holding it to the request boundary is meaningless; running it
// inside the zone would only make it throw. This must NEVER be used to produce
// data the response depends on: that is exactly the unbounded main-thread DB op
// in the request path the guard exists to forbid. Offload those to the read pool.
function runOutsideRequestZone(fn) {
  if (typeof fn !== 'function') throw new TypeError('runOutsideRequestZone callback must be a function');
  return _requestContext.exit(fn);
}

function _guardRequestDbOp(sqlKey, op, db = '') {
  const zone = _requestContext.getStore();
  if (!zone || REQUEST_MODE === 'off') return;
  _requestCalls += 1;
  _requestViolations += 1;
  const event = {
    at: Date.now(),
    method: zone.method,
    pathname: zone.pathname,
    op,
    sql: _budgetSql(_normalizeSql(sqlKey)), ...(db ? { db } : {}),
  };
  _requestRing.push(event);
  if (_requestRing.length > REQUEST_RING_MAX) _requestRing.shift();
  _scheduleRequestRingPersist();
  const tuple = `${event.method}\0${event.pathname}\0${event.op}\0${event.sql}${db ? `\0${db}` : ''}`;
  _recordRequestTuple(tuple, event);
  if (REQUEST_MODE === 'budget') {
    const prior = Number(_lastRequestWarnByTuple.get(tuple) || 0);
    if (!prior || event.at - prior >= REQUEST_WARN_INTERVAL_MS) {
      _lastRequestWarnByTuple.set(tuple, event.at);
      console.warn(`[db-request-budget] ${event.method} ${event.pathname} op=${event.op} sql="${event.sql}"`);
    }
  }
  if (REQUEST_MODE !== 'throw') return;
  _requestThrows += 1;
  const error = new Error(`Main DB ${op} is forbidden in request zone: ${zone.method} ${zone.pathname}`);
  error.code = 'CTM_MAIN_DB_REQUEST_FORBIDDEN';
  error.request = { method: zone.method, pathname: zone.pathname };
  error.sql = event.sql;
  throw error;
}

function getRequestGuard({ reset = false } = {}) {
  const payload = {
    mode: REQUEST_MODE,
    modeOverride: REQUEST_MODE_OVERRIDDEN,
    calls: _requestCalls,
    violations: _requestViolations,
    throws: _requestThrows,
    recent: _requestRing.slice().reverse(),
    tuples: _requestTupleSnapshot().sort((a, b) => b.count - a.count),
    tupleCount: _requestTuples.size,
    previous: _previousRequestRing.slice().reverse(),
    previousTuples: _previousRequestTuples.slice(),
    previousReady: _previousRequestRingReady,
    persistenceFile: REQUEST_VIOLATIONS_FILE,
  };
  if (reset) {
    _requestCalls = 0;
    _requestViolations = 0;
    _requestThrows = 0;
    _requestRing.length = 0;
    _requestTuples.clear();
    _scheduleRequestRingPersist();
  }
  return payload;
}

function _record(sqlKey, op, ms, rows, normalizedSql = '', db = '') {
  if (isMainThread && ms >= 20) {
    try {
      require('./perf-tracker').recordCompletedSpan(`main-db:${op}`, ms, {
        owner: 'main-db-census',
        sqlFingerprint: _budgetSql(sqlKey), ...(db ? { db } : {}),
      });
    } catch {}
  }
  _budgetCalls += 1;
  _recordTripwire(sqlKey, op, ms, rows, normalizedSql, db);
  if (ms > _budgetMaxMs) _budgetMaxMs = ms;
  if (ms >= SLOW_MS) {
    _budgetSlowCalls += 1;
    _budgetRing.push({ at: Date.now(), op, sql: _budgetSql(sqlKey), ms: +ms.toFixed(1), rows, ...(db ? { db } : {}) });
    if (_budgetRing.length > SLOW_RING_MAX) _budgetRing.shift();
  }
  if (ms >= BUDGET_MS) {
    const now = Date.now();
    const last = Number(_lastBudgetWarnBySql.get(sqlKey) || 0);
    if (!last || now - last >= WARN_INTERVAL_MS) {
      _lastBudgetWarnBySql.set(sqlKey, now);
      _budgetWarnings += 1;
      console.warn(`[db-budget] ${EXECUTION_CONTEXT} ${op} took ${Math.round(ms)}ms rows=${rows} sql="${_budgetSql(sqlKey)}"`);
    }
  }
  if (!_censusMode) return;

  let st = _census.get(dbKey(sqlKey, db)); // Identity is (file, SQL)
  if (!st) {
    if (_census.size >= MAX_KEYS) return; // bounded; hottest keys already retained
    st = { sql: _shortSql(sqlKey), op, count: 0, sumMs: 0, maxMs: 0, maxRows: 0, slowStack: '', slowMs: 0, ...(db ? { db } : {}) };
    _census.set(dbKey(sqlKey, db), st);
  }
  st.count += 1;
  st.sumMs += ms;
  if (ms > st.maxMs) st.maxMs = ms;
  if (rows > st.maxRows) st.maxRows = rows;
  if (ms >= STACK_MS && ms > st.slowMs) {
    st.slowMs = ms;
    st.slowStack = _captureStack();
  }
}

function getTripwireTop({ limit = 100 } = {}) {
  const top = [..._tripwireTop.values()]
    .map((stats) => ({
      ...stats,
      sumMs: +stats.sumMs.toFixed(1),
      maxMs: +stats.maxMs.toFixed(1),
      avgMs: stats.count ? +(stats.sumMs / stats.count).toFixed(2) : 0,
    }))
    .sort((a, b) => b.sumMs - a.sumMs)
    .slice(0, Math.max(1, Math.min(TRIPWIRE_TOP_MAX, Number(limit) || 100)));
  return {
    enabled: _enabled,
    sinceMs: _startedAt ? Date.now() - _startedAt : 0,
    maxEntries: TRIPWIRE_TOP_MAX,
    distinctSql: _tripwireTop.size,
    top,
  };
}

function getRecentOps({ limit = 16 } = {}) {
  return _recentOps.slice(-Math.max(1, Math.min(RECENT_OPS_MAX, Number(limit) || 16))).reverse();
}

// Wrap a better-sqlite3 Statement with timed get/all/run/iterate. Toggle/chaining methods
// (pluck/expand/raw/bind/safeIntegers) return `this` in better-sqlite3, so our versions
// return the WRAPPER to keep the proxy across chains (e.g. `.pluck().get()` stays timed).
function _wrapStatement(stmt, db = '', requestGuard = true) {
  const sqlKey = stmt.source || '(unknown sql)';
  // Prepared statements execute repeatedly; normalize the immutable SQL once so
  // production LRU accounting adds only bounded map/counter work per execution.
  const normalizedSql = _normalizeSql(sqlKey) || '(unknown sql)';
  const timed = (op) => function (...args) {
    if (requestGuard) _guardRequestDbOp(sqlKey, op, db);
    const t0 = process.hrtime.bigint();
    const out = stmt[op](...args);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    let rows = 0;
    if (op === 'all' && Array.isArray(out)) rows = out.length;
    else if (op === 'get') rows = out ? 1 : 0;
    else if (op === 'run' && out && typeof out.changes === 'number') rows = out.changes;
    _record(sqlKey, op, ms, rows, normalizedSql, db);
    return out;
  };
  const wrapper = {
    get: timed('get'),
    all: timed('all'),
    run: timed('run'),
    iterate: timed('iterate'),
  };
  // Chaining toggles → delegate, but return the wrapper so timing survives the chain.
  for (const m of ['pluck', 'expand', 'raw', 'bind', 'safeIntegers']) {
    if (typeof stmt[m] === 'function') {
      wrapper[m] = function (...args) { stmt[m](...args); return wrapper; };
    }
  }
  // Pass-through for metadata methods/props that callers read.
  wrapper.columns = function (...args) { return stmt.columns(...args); };
  Object.defineProperties(wrapper, {
    source: { get: () => stmt.source },
    reader: { get: () => stmt.reader },
    readonly: { get: () => stmt.readonly },
    busy: { get: () => stmt.busy },
    database: { get: () => stmt.database },
    _rawStatement: { value: stmt },
  });
  return wrapper;
}

// Wrap the connection so .prepare() returns wrapped statements and .exec/.pragma are timed.
// Everything else delegates to the raw handle unchanged (transaction, backup, pragma config,
// close, etc.), so behavior is identical — only the timed paths are observed.
function _wrapConnection(rawDb, { requestGuard = true } = {}) {
  const dbLabel = dbLabelFor(rawDb), overrides = new Map();
  return new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (overrides.has(prop)) {
        return overrides.get(prop);
      }
      if (prop === 'prepare') {
        return function (sql) {
          const stmt = target.prepare(sql);
          try { return _wrapStatement(stmt, dbLabel, requestGuard); } catch { return stmt; }
        };
      }
      if (prop === 'exec') {
        return function (sql) {
          if (requestGuard) _guardRequestDbOp(`exec: ${_shortSql(sql)}`, 'exec', dbLabel);
          const t0 = process.hrtime.bigint();
          const out = target.exec(sql);
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          _record(`exec: ${_shortSql(sql)}`, 'exec', ms, 0, '', dbLabel);
          return out;
        };
      }
      if (prop === 'pragma') {
        return function (source, options) {
          if (requestGuard) _guardRequestDbOp(`pragma: ${_shortSql(source)}`, 'pragma', dbLabel);
          const t0 = process.hrtime.bigint();
          const out = target.pragma(source, options);
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          _record(`pragma: ${_shortSql(source)}`, 'pragma', ms, 0, '', dbLabel);
          return out;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
    // Assignment AND Object.defineProperty (node:test mock.method install/restore) land here, never on the RAW handle (else target.exec -> mock -> wrapper recurses); restoring the prototype method drops the override.
    defineProperty(target, prop, descriptor) {
      if (!['prepare', 'exec', 'pragma'].includes(prop) || !('value' in descriptor)) return Reflect.defineProperty(target, prop, descriptor);
      if (descriptor.value === Object.getPrototypeOf(target)?.[prop]) overrides.delete(prop);
      else overrides.set(prop, descriptor.value);
      return true;
    },
    deleteProperty(target, prop) {
      if (overrides.delete(prop)) return true;
      return Reflect.deleteProperty(target, prop);
    },
  });
}

// Wrap the handle IF armed; otherwise return it untouched. Called once per initDb/connectDb
// right after the connection is opened, BEFORE the restore storm runs.
function maybeInstrument(rawDb, { requestGuard = true } = {}) { // requestGuard:false = census only; the request-zone guard stays on the base handle
  if (!rawDb) return rawDb;
  if (!_enabled) {
    const reason = _shouldArm();
    if (!reason) return rawDb; // default path: raw handle, zero overhead
    _enabled = true;
    _armedReason = reason;
    _censusMode = reason === 'census';
    _startedAt = Date.now();
    if (_censusMode) {
      console.warn(`[db-census] ARMED (${reason}) — instrumenting main-thread DB handle; `
        + `budget=${BUDGET_MS}ms stackThreshold=${STACK_MS}ms. GET /api/diagnostics/db-census to read.`);
    }
  }
  try { return _wrapConnection(rawDb, { requestGuard }); } catch { return rawDb; }
}

// Ranked snapshot (by cumulative main-thread ms — the cold-boot cost of each query).
function getCensus({ limit = 100 } = {}) {
  const rows = [..._census.values()]
    .map((s) => ({ ...s, avgMs: s.count ? +(s.sumMs / s.count).toFixed(2) : 0,
      sumMs: +s.sumMs.toFixed(1), maxMs: +s.maxMs.toFixed(1) }))
    .sort((a, b) => b.sumMs - a.sumMs);
  return {
    enabled: _enabled,
    censusMode: _censusMode,
    armedReason: _armedReason,
    sinceMs: _startedAt ? Date.now() - _startedAt : 0,
    budgetMs: BUDGET_MS,
    stackThresholdMs: STACK_MS,
    budgetWarnings: _budgetWarnings,
    distinctSql: _census.size,
    top: rows.slice(0, Math.max(1, limit)),
  };
}

function getBudget({ reset = false } = {}) {
  const payload = {
    enabled: _enabled,
    executionContext: EXECUTION_CONTEXT,
    armedReason: _armedReason,
    sinceMs: _startedAt ? Date.now() - _startedAt : 0,
    slowThresholdMs: SLOW_MS,
    hardBudgetMs: BUDGET_MS,
    calls: _budgetCalls,
    slowCalls: _budgetSlowCalls,
    maxMs: +_budgetMaxMs.toFixed(1),
    budgetWarnings: _budgetWarnings,
    recentSlow: _budgetRing.slice().reverse(),
  };
  if (reset) resetBudget();
  return payload;
}

function resetBudget() {
  _budgetCalls = 0;
  _budgetSlowCalls = 0;
  _budgetMaxMs = 0;
  _budgetWarnings = 0;
  _budgetRing.length = 0;
  _lastBudgetWarnBySql.clear();
  _tripwireTop.clear();
  _recentOps.length = 0;
  _requestCalls = 0;
  _requestViolations = 0;
  _requestThrows = 0;
  _requestRing.length = 0;
  _requestTuples.clear();
  _lastRequestWarnByTuple.clear();
  _scheduleRequestRingPersist();
}

function reset() {
  _census.clear();
  resetBudget();
  _startedAt = Date.now();
}

module.exports = {
  maybeInstrument,
  getCensus,
  getBudget,
  getTripwireTop,
  getRecentOps,
  runInRequestZone,
  runOutsideRequestZone,
  getRequestGuard,
  reset,
  isEnabled,
  armedReason,
  flushRequestGuardPersistence,
  whenRequestGuardHistoryReady,
  _recordTripwireForTests: _recordTripwire,
};
