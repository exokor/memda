'use strict';

// Regression: _tokenSummaryFromRuntimeTruth's BROADCAST (lightweight) path served the primed
// runtime-context truth only while it was <1s old, and otherwise fell through to a synchronous
// main-thread read. That read is FOUR queries — latestContextTruth() calls latestRuntimeEventOfTypes
// twice, and each loops over its event types, one indexed SELECT per type.
//
// With many sessions on a busy hub that is ~150 synchronous DB reads on the event loop PER
// SECOND, the moment the off-thread priming batch is late. And it is late exactly when it hurts:
// `latestContextTruthBatch` timed out 28 times in a single boot. Slow pool -> stale cache -> 150
// on-main reads -> busier loop -> slower pool. The same timeout->on-main-fallback doom loop as the
// bounded transcript read.
//
// Fix: a PRIMED value (including a primed `null` — a legitimate "no runtime truth") is served
// regardless of age; the batch bounds its staleness. An UNPRIMED session still reads once, so first
// paint is unchanged for every session type, including any the batch does not cover.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Pull the real function out of server.js and run it against stubs — the same source-extraction
// approach tests/r4-1-token-seed-offload.test.js uses, so this pins the shipped code, not a copy.
function loadTokenSummaryFromRuntimeTruth(latestContextTruthImpl, calls) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('function _tokenSummaryFromRuntimeTruth');
  assert.ok(start > 0, 'found _tokenSummaryFromRuntimeTruth in server.js');
  const end = source.indexOf('\n}', source.indexOf('return shaped || null;', start));
  const block = source.slice(start, end + 2);

  const sandbox = {
    Date,
    String,
    dbModule: {},
    runtimeContextTruth: {
      latestContextTruth: (...args) => { calls.reads += 1; return latestContextTruthImpl(...args); },
    },
    _shapeRuntimeContextTruth: (t) => (t ? { ...t, shaped: true } : null),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}\nglobalThis.__fn = _tokenSummaryFromRuntimeTruth;`, sandbox);
  return sandbox.__fn;
}

test('the broadcast path never re-reads on main once a session is primed — however stale', () => {
  const calls = { reads: 0 };
  const fn = loadTokenSummaryFromRuntimeTruth(() => ({ tokens: 1 }), calls);
  const s = { id: 'sess-1' };

  // First broadcast: unprimed, so ONE bootstrap read. First paint is preserved.
  const first = fn(s, { lightweight: true });
  assert.equal(calls.reads, 1, 'an unprimed session bootstraps with exactly one read');
  assert.ok(first && first.shaped, 'and it returns a real summary');

  // Now age it far past the old 1000ms TTL — the window in which it used to fall through to the
  // 4-query main-thread read on EVERY broadcast.
  s._lastRuntimeContextTruthFetchedAt = Date.now() - 60_000;

  for (let i = 0; i < 50; i++) fn(s, { lightweight: true });
  assert.equal(calls.reads, 1, 'stale is served from the primed value — the batch refreshes it, not the event loop');
});

test('a session with NO runtime truth is primed as null, not re-read forever', () => {
  // The trap: the old code returned early on a falsy result WITHOUT storing anything, so a
  // truth-less session stayed unprimed and went back through the 4-query read on the very next
  // broadcast — for the life of the process.
  const calls = { reads: 0 };
  const fn = loadTokenSummaryFromRuntimeTruth(() => null, calls);
  const s = { id: 'sess-none' };

  assert.equal(fn(s, { lightweight: true }), null);
  assert.equal(calls.reads, 1);

  for (let i = 0; i < 20; i++) assert.equal(fn(s, { lightweight: true }), null);
  assert.equal(calls.reads, 1, 'the negative result is cached — no re-read storm');
});

test('the off-thread batch re-priming is what the broadcast then serves', () => {
  const calls = { reads: 0 };
  const fn = loadTokenSummaryFromRuntimeTruth(() => ({ tokens: 1 }), calls);
  const s = { id: 'sess-2' };

  fn(s, { lightweight: true });
  assert.equal(calls.reads, 1);

  // _refreshHeartbeatRuntimeTruthBatch assigns s._lastRuntimeContextTruth off-thread.
  s._lastRuntimeContextTruth = { tokens: 999, shaped: true };

  assert.deepEqual(
    fn(s, { lightweight: true }),
    { tokens: 999, shaped: true },
    'the broadcast serves whatever the batch primed',
  );
  assert.equal(calls.reads, 1, 'and still does not read on main');
});

test('heartbeatBatch callers still never read on main at all', () => {
  const calls = { reads: 0 };
  const fn = loadTokenSummaryFromRuntimeTruth(() => ({ tokens: 1 }), calls);
  const s = { id: 'sess-3' };

  assert.equal(fn(s, { heartbeatBatch: true }), null, 'unprimed heartbeatBatch serves null');
  assert.equal(calls.reads, 0, 'heartbeatBatch NEVER computes on main — not even to bootstrap');
});

test('a non-lightweight caller (an explicit request) still gets a fresh read', () => {
  // /api/runtime/context and friends are explicit user requests, not a 200ms broadcast loop. They
  // must keep reading through, or the endpoint would go stale.
  const calls = { reads: 0 };
  const fn = loadTokenSummaryFromRuntimeTruth(() => ({ tokens: 1 }), calls);
  const s = { id: 'sess-4', _lastRuntimeContextTruth: { tokens: 5, shaped: true } };

  fn(s, {});
  assert.equal(calls.reads, 1, 'a non-lightweight caller bypasses the primed value and reads');
});
