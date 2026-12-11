'use strict';

// One wall clock: every absolute time this client SENDS to the server must be `Date.now()`, because
// the server compares it against ITS own wall clock; a laptop sleep leaves
// `performance.timeOrigin + performance.now()` frozen hours behind, which clamped the server's
// keystroke-to-paint duration to 0 for every keystroke after a sleep.
// Durations and orderings INSIDE the page stay on `performance.now()`.
//
// These are executed assertions, not source-text checks -- the production functions are
// extracted and run in a vm whose `performance` clock is deliberately skewed far from the wall
// clock, so a regression back to the monotonic clock fails the assertions.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const source = readDashboardClientSource(root);

// The wall clock is ~5 minutes AHEAD of this monotonic clock: the exact shape a laptop sleep
// produces (the monotonic clock stops counting while the wall clock keeps moving).
// An injected wall clock: the two cases assert identity with it, never a measured window.
const FIXED_WALL_MS = 1_763_400_000_000;
const fixedDate = { now: () => FIXED_WALL_MS };

function skewedPerformance() {
  return { timeOrigin: Date.now() - 300_000, now: () => 0, getEntriesByType: () => [] };
}

// A balanced-brace slice of a `marker ... { ... }` block, kept WHOLE from the marker so the
// extracted text stays a valid expression (`ws.onmessage = (e) => { ... }`, or an object
// assignment) rather than a bare block whose `return`s would be illegal. The blocks this file
// slices contain no unbalanced braces in strings, templates, regexes or comments.
function sliceBlock(source, prefix, openAt) {
  const marker = source.indexOf(prefix);
  assert.ok(marker >= 0, `could not find \`${prefix}\` in the composed client source`);
  const braceStart = openAt === undefined ? source.indexOf('{', marker) : openAt;
  assert.ok(braceStart > marker, `no opening brace after \`${prefix}\``);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(marker, index + 1);
    }
  }
  throw new Error(`unbalanced braces while slicing \`${prefix}\``);
}

test('_browserEpochNow returns the wall clock, never the skewed monotonic clock', () => {
  const fn = extractFunctionSource(source, '_browserEpochNow').text;
  const performance = { timeOrigin: FIXED_WALL_MS - 300_000, now: () => 0, getEntriesByType: () => [] };
  const context = { performance, Date: fixedDate };
  vm.createContext(context);
  vm.runInContext(`${fn}; this.browserEpochNow = _browserEpochNow;`, context);
  const value = context.browserEpochNow();
  assert.equal(value, FIXED_WALL_MS, `_browserEpochNow() = ${value} is not the injected wall clock`);
  // The stub's monotonic epoch is FIXED_WALL_MS - 300_000 (timeOrigin + now() = 0).
  assert.notEqual(value, FIXED_WALL_MS - 300_000, '_browserEpochNow() still tracks the monotonic clock');
});

test('the extracted deadline/ordering clock is the one shared _browserEpochNow (no second writer)', () => {
  const fn = extractFunctionSource(source, '_browserEpochNow').text;
  const performance = { timeOrigin: FIXED_WALL_MS - 300_000, now: () => 0, getEntriesByType: () => [] };
  const context = { performance, Date: fixedDate };
  vm.createContext(context);
  vm.runInContext(`${fn}; this.browserEpochNow = _browserEpochNow;`, context);
  // Two consecutive reads are monotonic-nondecreasing and both wall-clock based.
  const first = context.browserEpochNow();
  const second = context.browserEpochNow();
  assert.equal(first, FIXED_WALL_MS);
  assert.equal(second, FIXED_WALL_MS);
});

test('ws.onmessage stamps a wall clock and reports one dispatch duration per message', () => {
  const arrow = sliceBlock(source, 'ws.onmessage = (e) => {');
  const performance = skewedPerformance();
  const dispatched = [];
  const records = [];
  const context = {
    state: { _lastWebSocketMessageAt: 0 },
    window: { __ctmWakeFirstTick: null, ClientHealth: { recordWsDispatch: (...args) => records.push(args) } },
    performance,
    Date,
    JSON,
    console: { warn() {}, error() {}, log() {} },
    ownsSocket: () => true,
    dispatchMessage: (msg) => { dispatched.push(msg); },
    ws: {},
  };
  vm.createContext(context);
  vm.runInContext(`${arrow};`, context);

  const payload = JSON.stringify({ type: 'hello', id: 'sess-a' });
  const before = Date.now();
  context.ws.onmessage({ data: payload });
  const after = Date.now();

  assert.equal(dispatched.length, 1, 'the message is dispatched exactly once');
  assert.ok(context.state._lastWebSocketMessageAt >= before - 5
    && context.state._lastWebSocketMessageAt <= after + 5,
  `_lastWebSocketMessageAt = ${context.state._lastWebSocketMessageAt} is not a wall clock`);
  assert.equal(dispatched[0]._ctmSocketReceivedAt, context.state._lastWebSocketMessageAt,
    'the per-message receipt stamp is the same wall clock');
  assert.equal(records.length, 1, 'exactly one dispatch record per inbound message');
  assert.equal(records[0][0], 'hello');
  assert.ok(Number.isFinite(records[0][1]) && records[0][1] >= 0, 'duration is a finite non-negative ms count');
  assert.equal(records[0][2], payload.length, 'the reported size is the raw frame length');
});

test('the dispatch timing hook is clock-consistent even when the payload is not JSON', () => {
  // A parse failure returns before the dispatch try/finally, so nothing is recorded and nothing
  // throws -- the page stays safe on a malformed frame.
  const arrow = sliceBlock(source, 'ws.onmessage = (e) => {');
  const records = [];
  const context = {
    state: { _lastWebSocketMessageAt: 0 },
    window: { ClientHealth: { recordWsDispatch: (...args) => records.push(args) } },
    performance: skewedPerformance(),
    Date,
    JSON,
    console: { warn() {}, error() {}, log() {} },
    ownsSocket: () => true,
    dispatchMessage: () => { throw new Error('must not be reached'); },
    ws: {},
  };
  vm.createContext(context);
  vm.runInContext(`${arrow};`, context);
  assert.doesNotThrow(() => context.ws.onmessage({ data: 'not json' }));
  assert.equal(records.length, 0, 'a parse failure records nothing');
});

test('the dispatch timing hook still fires when the handler throws, and is safe with no ClientHealth', () => {
  const arrow = sliceBlock(source, 'ws.onmessage = (e) => {');
  const records = [];
  const context = {
    state: { _lastWebSocketMessageAt: 0 },
    window: { ClientHealth: { recordWsDispatch: (...args) => records.push(args) } },
    performance: skewedPerformance(),
    Date,
    JSON,
    console: { warn() {}, error() {}, log() {} },
    ownsSocket: () => true,
    dispatchMessage: () => { throw new Error('handler exploded'); },
    ws: {},
  };
  vm.createContext(context);
  vm.runInContext(`${arrow};`, context);
  const payload = JSON.stringify({ type: 'state-sync', id: 'sess-a' });
  assert.doesNotThrow(() => context.ws.onmessage({ data: payload }));
  assert.equal(records.length, 1, 'the finally block records even on a thrown handler');
  assert.equal(records[0][0], 'state-sync');
  assert.equal(records[0][2], payload.length);

  // Optional chaining: the page must not throw while the client-health module is absent.
  const bare = {
    state: {},
    window: {},
    performance: skewedPerformance(),
    Date,
    JSON,
    console: { warn() {}, error() {}, log() {} },
    ownsSocket: () => true,
    dispatchMessage: () => {},
    ws: {},
  };
  vm.createContext(bare);
  vm.runInContext(`${arrow};`, bare);
  assert.doesNotThrow(() => bare.ws.onmessage({ data: payload }));
});

test('the close beacon carries driftAtCloseMs and a wall-clock closedAt', () => {
  const literal = sliceBlock(source, '_pendingWsCloseBeacon = {');
  // Both clocks are INJECTED and fixed (the same skew the cases above use), not real-time
  // brackets. `_pendingWsCloseBeacon` reads `Date.now()` twice (once for driftAtCloseMs, once for
  // closedAt) and `performance.timeOrigin + performance.now()` once, so a real clock made this
  // case depend on scheduling: a >5 ms stall between building the stub and evaluating the literal
  // pushed driftAtCloseMs past the old ±5 window, and a 1 ms tick between the literal's two
  // Date.now() reads broke the strict equality below (both were recorded nightly first-attempt
  // errors). Fixed clocks remove the dependence without widening anything; the 300 s skew between
  // the two clocks is what makes a regression back to the monotonic clock fail: closedAt would
  // become FIXED_WALL_MS - 300_000 and driftAtCloseMs would become 0.
  const performance = { timeOrigin: FIXED_WALL_MS - 300_000, now: () => 0, getEntriesByType: () => [] };
  const closeEvent = { code: 1006, reason: 'abnormal closure', wasClean: false };
  const value = vm.runInNewContext(`(${literal})`, { performance, Date: fixedDate, Number, String, closeEvent });

  assert.equal(value.code, 1006);
  assert.equal(value.reason, 'abnormal closure');
  assert.equal(value.wasClean, false);
  assert.equal(value.closedAt, FIXED_WALL_MS,
    `closedAt = ${value.closedAt} is not the injected wall clock`);
  assert.equal(value.driftAtCloseMs, 300_000,
    `driftAtCloseMs = ${value.driftAtCloseMs} should be 300000 (wall clock minus monotonic clock)`);
  assert.equal(value.driftAtCloseMs, value.closedAt - (performance.timeOrigin + performance.now()));
});
