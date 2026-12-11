'use strict';

// Every LoAF burst entry names the WebSocket message types that ran inside its own frame.
//
// The browser's Long Animation Frames API cannot name the message type — every onmessage script
// reports the same handler (`DOMWebSocket.onmessage`) because sourceCharPosition is where the
// callback was DEFINED, not which message ran (93%+ of entries, always the same one). So this
// joins the frame's own window with the ws-dispatch rollup's ring of raw (type, start, end) records:
// `recordWsDispatch` pushes into a 256-entry ring and `typesInWindow(start, end)` reports the types
// whose dispatch overlapped it, count-sorted, ≤ 8 types / ≤ 120 chars. client-health-core.js's
// createLoafBurstTracker takes that string through its new `getWsTypes` option and puts it on each
// entry as `wsTypes`; client-health-main.js passes the option on an existing line (frozen at 1572).
//
// This drives the REAL modules (require, not source text). The rollup's own 60 s interval is
// captured rather than left running, exactly as tests/client-ws-dispatch-rollup.test.js does.

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Rollup = require('../public/js/client-ws-dispatch-rollup');
const { createLoafBurstTracker } = require('../public/js/client-health-core');

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => ({ unref() {} });
test.after(() => { globalThis.setInterval = realSetInterval; });

// One dispatch, bracketed on the real clock: the module stamps `end = performance.now()` and
// `start = end - ms` DURING the call, so the entry is guaranteed to sit inside [before - ms, after].
// A window wider than that contains it; a window that starts after `after` (or ends before
// `before - ms`) cannot — which is what makes the overlap assertions below deterministic.
function dispatch(type, ms) {
  const before = performance.now();
  Rollup.recordWsDispatch(type, ms, 0);
  const after = performance.now();
  return { low: before - Math.max(0, ms), high: after };
}

test.beforeEach(() => { Rollup._resetWsDispatchRollup(); });
test.after(() => { Rollup._resetWsDispatchRollup(); });

test('typesInWindow names the types whose dispatch overlapped the frame, count-sorted', () => {
  let span;
  for (let i = 0; i < 7; i += 1) span = dispatch('sessions-delta', 3);
  for (let i = 0; i < 1; i += 1) span = dispatch('frame-v2', 2);

  assert.equal(Rollup.typesInWindow(span.low - 1000, span.high + 1000), 'sessions-delta:7,frame-v2:1');
  // The frame's own window is what the tracker passes: [startTime, startTime + duration].
  assert.equal(Rollup.typesInWindow(span.low, span.high), 'sessions-delta:7,frame-v2:1');
});

test('a window with no overlapping dispatch is the empty string', () => {
  const span = dispatch('frame', 5);
  assert.equal(Rollup.typesInWindow(span.high + 10, span.high + 20), '', 'entirely after the dispatch');
  assert.equal(Rollup.typesInWindow(span.low - 20, span.low - 1), '', 'entirely before the dispatch');
  assert.equal(Rollup.typesInWindow(0, 0), '', 'an empty window at time 0');
});

test('ties break by type name, never by insertion order', () => {
  let span;
  span = dispatch('zeta', 1);
  span = dispatch('alpha', 1);
  span = dispatch('middle', 1);
  assert.equal(Rollup.typesInWindow(span.low - 100, span.high + 100), 'alpha:1,middle:1,zeta:1');
});

test('at most 8 types are named even when 12 overlapped', () => {
  let span;
  for (let i = 0; i < 12; i += 1) span = dispatch(`type-${i}`, 1);
  const value = Rollup.typesInWindow(span.low - 100, span.high + 100);
  assert.equal(value.split(',').length, 8);
});

test('the string never exceeds 120 characters', () => {
  let span;
  for (let i = 0; i < 8; i += 1) span = dispatch(`a-very-long-wire-type-name-number-${i}`, 1);
  const value = Rollup.typesInWindow(span.low - 100, span.high + 100);
  assert.ok(value.length <= 120, `wsTypes was ${value.length} chars: ${value}`);
  assert.ok(!value.endsWith(','), 'a dropped type never leaves a trailing separator');
  assert.ok(value.length > 0, 'the first types still fit');
});

test('the ring keeps at most 256 dispatches', () => {
  for (let i = 0; i < 300; i += 1) Rollup.recordWsDispatch('frame', 1, 0);
  const now = performance.now();
  assert.equal(Rollup.typesInWindow(0, now + 1), 'frame:256');
});

test('the ring forgets the previous window when the rollup flushes', () => {
  const span = dispatch('frame', 1);
  assert.equal(Rollup.typesInWindow(span.low - 10, span.high + 10), 'frame:1');
  Rollup._flushWsDispatchRollup();
  assert.equal(Rollup.typesInWindow(0, performance.now() + 1), '');
});

test('a burst entry built from the frame window carries wsTypes, and "" without the option', () => {
  let span;
  for (let i = 0; i < 7; i += 1) span = dispatch('sessions-delta', 3);
  span = dispatch('frame-v2', 2);

  // The page's wiring: the core never reads `performance` itself, so the caller hands it the
  // frame's own window ([startTime, startTime + duration]).
  const tracker = createLoafBurstTracker({
    getWsTypes: (startTime, duration) => Rollup.typesInWindow(startTime, startTime + duration),
  });
  const frame = { startTime: span.low - 1000, duration: span.high + 2000 - (span.low - 1000) };
  const burst = tracker.record(frame, 1_000_000);
  assert.ok(burst, 'a frame this long completes a burst on its own');
  assert.equal(burst.entries[0].wsTypes, 'sessions-delta:7,frame-v2:1');

  // Without the option the field is present and empty — the row shape is additive-only.
  const bare = createLoafBurstTracker().record({ duration: 5_000 }, 1_000_000);
  assert.equal(bare.entries[0].wsTypes, '');
});

test('a frame whose own window missed every dispatch reports ""', () => {
  const span = dispatch('sessions-delta', 3);
  const tracker = createLoafBurstTracker({
    getWsTypes: (startTime, duration) => Rollup.typesInWindow(startTime, startTime + duration),
  });
  const frame = { startTime: span.high + 5000, duration: 3000 };
  const burst = tracker.record(frame, 1_000_000);
  assert.ok(burst);
  assert.equal(burst.entries[0].wsTypes, '');
});

test('the rollup exposes typesInWindow alongside recordWsDispatch', () => {
  assert.equal(typeof Rollup.typesInWindow, 'function');
});

test('client-health-main.js stays at 1572 lines and passes getWsTypes through the tracker', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'client-health-main.js'), 'utf8');
  const lines = source.replace(/\n$/, '').split('\n').length;
  assert.equal(lines, 1572, 'the frozen file may not grow');
  assert.match(source, /getWsTypes:/, 'the tracker options carry the new option');
  assert.match(source, /ClientWsDispatchRollup/,
    'the option reads the dispatch ring through the rollup global the page already loads');
  assert.match(source, /typesInWindow/);
});
