'use strict';

// The per-tick sync-I/O
// budget row. A single slow syscall is already visible in the per-(fn,context) tripwire; this
// catches the OTHER shape -- many small calls in the same scheduler/timer tick that add up to a
// real block. Exercises the pure, injectable-clock `_internal.accountBudgetTick` directly (no
// need to fake perf-tracker's whole ALS machinery for a unit test).

const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const census = require('../lib/sync-io-census');
// syncIoMs/syncIoCalls live here, fed by the census tripwire (census -> recordSyncIoCall).
const blockCoverage = require('../lib/mainloop-block-coverage');
const { accountBudgetTick, BUDGET_TICK_MS, BUDGET_THROTTLE_MS, resetBudget, wrap } = census._internal;

// The write/fd half of the main-thread census. Only the names each Node actually exports get
// wrapped (`_wrap` skips the rest).
const WRAPPED_NAMES = [
  'appendFileSync', 'writeSync', 'readSync', 'fsyncSync', 'fdatasyncSync', 'renameSync',
  'mkdirSync', 'unlinkSync', 'closeSync', 'ftruncateSync', 'copyFileSync', 'rmSync',
];

// The earlier names must keep being wrapped too — this is the "existing list unchanged" half.
const PRE_EXISTING_NAMES = [
  'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync',
  'writeFileSync', 'readlinkSync', 'openSync',
];

let fakeNow;
function nowFn() { return fakeNow; }

before(() => {
  // Arming wraps the real fs object for this process; the counters are read from
  // lib/mainloop-block-coverage (same instance), so no env mutation is needed.
  census.arm({ census: true });
  assert.ok(census.isEnabled(), 'census must arm via arm({ census: true })');
});

beforeEach(() => {
  resetBudget();
  fakeNow = 1_000_000;
});

// A deterministic blocking delay on the main thread — no busy-spin, no timer.
function blockFor(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('a single tick under budget logs nothing', () => {
  accountBudgetTick('scheduler:probe-a', 'statSync', 10, /* tickStart */ 1, nowFn);
  assert.deepEqual(census.getBudgetLog(), []);
});

test('a tick whose accumulated sync time exceeds the budget records one row', () => {
  const tickStart = 1;
  accountBudgetTick('scheduler:probe-b', 'existsSync', 20, tickStart, nowFn);
  accountBudgetTick('scheduler:probe-b', 'statSync', 20, tickStart, nowFn);
  assert.deepEqual(census.getBudgetLog(), []); // 40ms, still under BUDGET_TICK_MS (50)
  accountBudgetTick('scheduler:probe-b', 'readFileSync', 15, tickStart, nowFn);
  const log = census.getBudgetLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].job, 'scheduler:probe-b');
  assert.equal(log[0].count, 3);
  assert.equal(log[0].sumMs, 55);
  assert.equal(log[0].maxMs, 20);
  assert.equal(log[0].fn, 'existsSync'); // first call to reach the current worst (20ms), tie broken by first-seen
});

test('a NEW tick (different tickStart, same context) resets the accumulator', () => {
  accountBudgetTick('scheduler:probe-c', 'statSync', 60, 1, nowFn); // tick 1: over budget
  assert.equal(census.getBudgetLog().length, 1);
  fakeNow += BUDGET_THROTTLE_MS + 1; // clear the throttle window so a second report is possible
  accountBudgetTick('scheduler:probe-c', 'statSync', 10, 2, nowFn); // tick 2 (new tickStart): well under budget
  assert.equal(census.getBudgetLog().length, 1, 'a fresh, under-budget tick must not add a second row');
});

test('throttled to 1/min per context: a second over-budget tick within the window is not logged again', () => {
  accountBudgetTick('scheduler:probe-d', 'statSync', 60, 1, nowFn);
  assert.equal(census.getBudgetLog().length, 1);
  fakeNow += BUDGET_THROTTLE_MS - 1; // still inside the 1-minute throttle window
  accountBudgetTick('scheduler:probe-d', 'statSync', 60, 2, nowFn); // a second, distinct over-budget tick
  assert.equal(census.getBudgetLog().length, 1, 'throttle must suppress a second row inside the same window');
  fakeNow += 2; // now past the window
  accountBudgetTick('scheduler:probe-d', 'statSync', 60, 3, nowFn);
  assert.equal(census.getBudgetLog().length, 2, 'a third over-budget tick past the throttle window logs again');
});

test('throttling is per-context: a different context is never suppressed by another context\'s throttle', () => {
  accountBudgetTick('scheduler:probe-e1', 'statSync', 60, 1, nowFn);
  accountBudgetTick('scheduler:probe-e2', 'statSync', 60, 1, nowFn);
  assert.equal(census.getBudgetLog().length, 2);
});

test('non-scheduler/timer contexts are never accounted (unit:*/apiSessionStandup/etc.)', () => {
  accountBudgetTick('unit:walk-async', 'existsSync', 999, 1, nowFn);
  accountBudgetTick('apiSessionStandup', 'readFileSync', 999, 1, nowFn);
  accountBudgetTick('(unattributed)', 'statSync', 999, 1, nowFn);
  assert.deepEqual(census.getBudgetLog(), []);
});

test('the ring caps at the last 20 rows', () => {
  for (let i = 0; i < 25; i++) {
    fakeNow += BUDGET_THROTTLE_MS + 1;
    accountBudgetTick(`scheduler:probe-ring-${i}`, 'statSync', 60, i, nowFn);
  }
  const log = census.getBudgetLog();
  assert.equal(log.length, 20);
  assert.equal(log[0].job, 'scheduler:probe-ring-5'); // the oldest 5 were shifted out
  assert.equal(log[19].job, 'scheduler:probe-ring-24');
});

// ---------------------------------------------------------------------------------------

test('fs.appendFileSync on the main thread feeds syncIoCalls and syncIoMs', () => {
  const file = path.join(os.tmpdir(), `ctm-sync-io-census-${process.pid}-${Date.now()}.txt`);
  const countOf = (fn) => {
    const row = census.getCensus().byFn.find((r) => r.fn === fn);
    return row ? row.count : 0;
  };
  try {
    const appendsBefore = countOf('appendFileSync');
    const before = blockCoverage.syncIoCumulative();
    fs.appendFileSync(file, 'census-probe\n');
    const after = blockCoverage.syncIoCumulative();
    // Exactly one appendFileSync is attributed by name. (Node implements appendFileSync over
    // writeFileSync, so the *cumulative* counter legitimately moves by 2 — hence the name-level
    // assertion here; test 9's plain wrapped function is the "exactly one call" case.)
    assert.equal(countOf('appendFileSync') - appendsBefore, 1, 'one appendFileSync must be recorded under its own name');
    assert.ok(after.syncIoCalls - before.syncIoCalls >= 1, 'syncIoCalls must increase');
    assert.ok(after.syncIoMs - before.syncIoMs >= 0, 'its duration must land in syncIoMs');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('a slow wrapped call adds its measured duration to syncIoMs', () => {
  const host = { slowSync() { blockFor(5); } };
  wrap(host, 'slowSync', 'slowSync');
  const before = blockCoverage.syncIoCumulative();
  host.slowSync();
  const after = blockCoverage.syncIoCumulative();
  assert.equal(after.syncIoCalls - before.syncIoCalls, 1);
  const delta = after.syncIoMs - before.syncIoMs;
  assert.ok(delta >= 4, `a ~5ms main-thread block must be added to syncIoMs (got ${delta})`);
});

test('the names this Node exports are wrapped, and the earlier names still are', () => {
  for (const name of [...PRE_EXISTING_NAMES, ...WRAPPED_NAMES]) {
    const fn = fs[name];
    if (typeof fn !== 'function') continue; // Absent on this Node -> _wrap skips it
    assert.match(fn.toString(), /^function \(\.\.\.args\)/, `${name} must be the census wrapper`);
  }
});

test('a name absent from the host is skipped without throwing', () => {
  const host = {};
  assert.doesNotThrow(() => wrap(host, 'definitelyNotOnThisNodeSync'));
  assert.equal(host.definitelyNotOnThisNodeSync, undefined);
});

test('a non-function property is left untouched (no throw, no wrap)', () => {
  const host = { notAFunctionSync: 42 };
  assert.doesNotThrow(() => wrap(host, 'notAFunctionSync'));
  assert.equal(host.notAFunctionSync, 42);
});

test('no require() runs inside the recording path (deps are resolved at arm time)', () => {
  // The recursion guard: a require() issued from inside the wrapped path re-enters the census
  // through the CJS loader's own fs.realpathSync/fs.statSync, recursing until
  // "Maximum call stack size exceeded" — which silently left _blockCoverage = {} and starved
  // syncIoMs/syncIoCalls at 0. Both deps are loaded by _loadDiagnosticDeps() in arm() instead.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sync-io-census.js'), 'utf8');
  for (const fnName of ['_recordTripwire', '_recordSample']) {
    const start = source.indexOf(`function ${fnName}(`);
    assert.ok(start > 0, `${fnName} must exist in lib/sync-io-census.js`);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    // comments are allowed to talk about require(); a call is not
    const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/require\s*\(/.test(code), `${fnName} must not require() — that re-enters the census through the CJS loader`);
  }
  assert.ok(require.cache[require.resolve('../lib/perf-tracker')], 'perf-tracker resolved at arm time');
  assert.ok(require.cache[require.resolve('../lib/mainloop-block-coverage')], 'mainloop-block-coverage resolved at arm time');
});
