'use strict';

// GREEN unit test for the PASSIVE inversion-counting
// helper and its beacon wiring. Behavior of ordering itself is NOT touched; this test
// only exercises:
//   - countTranscriptOrderInversions(messages): pure adjacent-pair comparator (order_key/
//     orderKey string compare when both sides have one, else historyIndex when both sides have
//     one, otherwise the pair is skipped — no timestamp fallback).
//   - the existing repair-metrics beacon mechanism (recordMemdaHistoryRepairMetric's allowlist +
//     250ms debounce flush, the same one memda_history_audit_flip_total already uses), now also
//     accepting memda_conv_order_inversion_total, fired via reportTranscriptOrderInversionsIfAny.
//
// Same vm-load technique as tests/memda-session-latch-deadlines.test.js: a controllable fake
// setTimeout so the debounced flush can be fired deterministically and every timer accounted
// for (none left dangling) instead of relying on --test-force-exit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function loadClient() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const timers = new Map();
  let nextTimerId = 1;
  const sandbox = {
    window: { confirm: () => true, CTM_MEMDA_HISTORY_HTTP_FALLBACK: false },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send(message) { sent.push(message); return true; },
    state,
    escHtml: (s) => s,
    DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  return {
    WS: sandbox.window.MemdaSession,
    sent,
    pendingTimerCount() { return timers.size; },
    flushAll() {
      // Fire every pending timer (there should only ever be the single debounce flush this
      // helper schedules) and drain any it may re-schedule, so the harness leaves nothing
      // dangling for the test to leak.
      let guard = 0;
      while (timers.size && guard < 10) {
        const entries = Array.from(timers.entries());
        for (const [id, timer] of entries) {
          timers.delete(id);
          timer.callback();
        }
        guard++;
      }
    },
  };
}

test('countTranscriptOrderInversions: pure adjacent-pair comparator', () => {
  const { WS } = loadClient();
  const count = WS.countTranscriptOrderInversions;

  assert.equal(count([]), 0, 'empty list has no inversions');
  assert.equal(count([{ role: 'user', content: 'a' }]), 0, 'single message has no inversions');

  // orderKey wins when both sides have one, even if historyIndex would disagree.
  assert.equal(count([
    { orderKey: '0:00000000', historyIndex: 5 },
    { orderKey: '0:00000001', historyIndex: 0 },
  ]), 0, 'ascending orderKey pair is not an inversion, regardless of historyIndex');
  assert.equal(count([
    { orderKey: '0:00000001', historyIndex: 0 },
    { orderKey: '0:00000000', historyIndex: 5 },
  ]), 1, 'descending orderKey pair IS an inversion, regardless of historyIndex');

  // historyIndex is the fallback only when at least one side lacks an orderKey.
  assert.equal(count([
    { historyIndex: 0 },
    { historyIndex: 1 },
  ]), 0, 'ascending historyIndex pair is not an inversion');
  assert.equal(count([
    { historyIndex: 4 },
    { historyIndex: 1 },
  ]), 1, 'descending historyIndex pair IS an inversion');

  // A pair lacking a comparable key on either side is skipped — no timestamp fallback.
  assert.equal(count([
    { timestamp: 999 },
    { timestamp: 1 },
  ]), 0, 'timestamp-only pair must be skipped, not treated as an inversion signal');
  assert.equal(count([
    { orderKey: '0:00000005' },
    { timestamp: 1 },
  ]), 0, 'a pair where only one side has ANY comparable key must be skipped');

  // The exact seeded/live/gap-repair shape from the RED repro: three durable rows in
  // order, then a live row with no historyIndex, then a durable row that is chronologically
  // later (historyIndex 6) but sorted after the live row — one inversion (the live/gap-repair
  // adjacent pair has no comparable key so is skipped; the true inversion is the ordering
  // itself, which this helper reports via the historyIndex-bearing pair once both are present).
  assert.equal(count([
    { orderKey: '0:00000000', historyIndex: 0 },
    { orderKey: '0:00000001', historyIndex: 1 },
    { role: 'assistant', content: 'live, no durable key at all' },
    { orderKey: '0:00000002', historyIndex: 2 },
  ]), 0, 'a live row with no comparable key at all never contributes an inversion by itself');

  assert.equal(count([
    { orderKey: '0:00000006', historyIndex: 6 },
    { orderKey: '0:00000004', historyIndex: 4 },
  ]), 1, 'a durable row sorted before an earlier durable row IS an inversion');
});

test('reportTranscriptOrderInversionsIfAny: emits exactly one beacon when inversions are found', () => {
  const { WS, sent, pendingTimerCount, flushAll } = loadClient();

  const inverted = [
    { orderKey: '0:00000000', historyIndex: 0 },
    { orderKey: '0:00000005', historyIndex: 5 },
    { orderKey: '0:00000002', historyIndex: 2 },
  ];
  const found = WS._reportTranscriptOrderInversionsIfAnyForTest(inverted);
  assert.equal(found, 1, 'exactly one adjacent inversion in this fixture (5 -> 2)');

  // Debounced: nothing sent yet, exactly one flush timer pending.
  assert.equal(sent.length, 0, 'the beacon must be debounced, not sent synchronously');
  assert.equal(pendingTimerCount(), 1, 'exactly one debounce timer must be pending after one apply');

  flushAll();
  assert.equal(sent.length, 1, 'exactly one beacon must be emitted for this apply');
  assert.equal(sent[0].type, 'memda-history-repair-metrics');
  assert.deepEqual(Object.assign({}, sent[0].counters), { memda_conv_order_inversion_total: 1 });
  assert.equal(pendingTimerCount(), 0, 'no dangling timers after the flush');
});

test('reportTranscriptOrderInversionsIfAny: sorted list -> zero count, no emit', () => {
  const { WS, sent, pendingTimerCount, flushAll } = loadClient();

  const sorted = [
    { orderKey: '0:00000000', historyIndex: 0 },
    { orderKey: '0:00000001', historyIndex: 1 },
    { orderKey: '0:00000002', historyIndex: 2 },
  ];
  const found = WS._reportTranscriptOrderInversionsIfAnyForTest(sorted);
  assert.equal(found, 0, 'a monotonic list has zero inversions');
  assert.equal(sent.length, 0, 'no beacon must be emitted when there is nothing to report');
  assert.equal(pendingTimerCount(), 0, 'no debounce timer must be scheduled for a zero-inversion apply');

  flushAll();
  assert.equal(sent.length, 0, 'still nothing sent after flushing (there was nothing scheduled)');
});

test('reportTranscriptOrderInversionsIfAny: kill switch (window.CTM_CONV_ORDER_TELEMETRY) suppresses reporting', () => {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const timers = new Map();
  let nextTimerId = 1;
  const sandbox = {
    window: {
      confirm: () => true,
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: false,
      CTM_CONV_ORDER_TELEMETRY: false, // kill switch OFF
    },
    document: { getElementById: () => null },
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    send(message) { sent.push(message); return true; },
    state,
    escHtml: (s) => s,
    DOMPurify: { sanitize: (s) => s },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(code, sandbox);
  const WS = sandbox.window.MemdaSession;

  const inverted = [
    { orderKey: '0:00000005', historyIndex: 5 },
    { orderKey: '0:00000002', historyIndex: 2 },
  ];
  const found = WS._reportTranscriptOrderInversionsIfAnyForTest(inverted);
  assert.equal(found, 0, 'with the kill switch off, the helper must report 0 (it must not even count)');
  assert.equal(sent.length, 0, 'no beacon while the kill switch is off');
  assert.equal(timers.size, 0, 'no debounce timer scheduled while the kill switch is off');
});
