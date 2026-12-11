'use strict';

// The client half of the per-hop relayed-frame lineage rule. The hub will rewrite the
// hop-by-hop `socketGeneration` on every relayed message to the receiving hub socket's own value
// and carry the box connection's original value as `upstreamSocketGeneration`. On the hub browser
// that means the local socket generation no longer changes when a box re-dials or restarts --
// only the upstream one does -- so the seq watermarks must reset on an upstream change on the
// SAME local socket, and adopt silently on first sight or a new local socket (a fresh bootstrap
// baseline must never be wiped).
//
// The two sliced functions run in ONE vm context: the REAL `_noteStateSyncUpstreamLineage` from
// runtime-16.js and the REAL `_resetStateSyncSequenceWatermarks` from runtime-01.js, with the
// real `public/js/state-sync-client` module as `window.StateSyncClient` so the reset exercises
// `resetFrameApplyState` (the one function allowed to clear the `_stateSyncBaseline` tuple).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const StateSyncClient = require('../public/js/state-sync-client');

const ROOT = path.join(__dirname, '..');
const RUNTIME_16 = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-16.js');
const RUNTIME_01 = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-01.js');
const runtime16 = fs.readFileSync(RUNTIME_16, 'utf8');
const runtime01 = fs.readFileSync(RUNTIME_01, 'utf8');

function slice(source, name, sourcePath) {
  return extractFunctionSource(source, name, { kind: 'function', sourcePath }).text;
}

// One vm context per harness: the real reset function, the real lineage function, and a spy that
// records every reset call (delegating to the real implementation -- the count is real runs, not
// a mock). `state._socketGeneration` is the browser's own connection identity, mutable per test.
function makeHarness(socketGeneration) {
  const resetCalls = [];
  const context = {
    Number,
    Math,
    state: { _socketGeneration: socketGeneration },
    window: { StateSyncClient },
    __resetCalls: resetCalls,
  };
  vm.createContext(context);
  vm.runInContext([
    slice(runtime01, '_resetStateSyncSequenceWatermarks', RUNTIME_01),
    slice(runtime16, '_noteStateSyncUpstreamLineage', RUNTIME_16),
    'const __realReset = _resetStateSyncSequenceWatermarks;',
    '_resetStateSyncSequenceWatermarks = function __spy(s, gen) {',
    '  __resetCalls.push(gen);',
    '  return __realReset(s, gen);',
    '};',
    'this.__lineage = _noteStateSyncUpstreamLineage;',
    'this.__state = state;',
  ].join('\n'), context);
  return { context, lineage: context.__lineage, state: context.__state, resetCalls };
}

// A session holding a committed 240-frame lineage -- exactly what a lineage reset must clear.
function sessionWithBaseline() {
  return {
    _id: 'sess-upstream',
    _stateSyncBaseline: { seq: 240, gridRevision: 238, surfaceEpoch: 3, socketGeneration: 1 },
    _stateSyncFrameContent: {
      protocol: 2, surfaceEpoch: 3, receivedSeq: 240, parsedSeq: 240,
      verifiedSeq: 240, verifiedGridRevision: 238, pendingFrame: null,
      lastMismatch: null, automaticRecoveryCount: 0, degraded: false,
    },
    _contentAppliedSeq: 240,
    _stateSyncLastReceivedSeq: 240,
    _stateSyncLastRenderedSeq: 240,
    _stateSyncSequenceSocketGeneration: 1,
  };
}

test('same local generation, upstream 10 -> 10 -> 11 resets once, on 11', () => {
  const { lineage, resetCalls } = makeHarness(1);
  const s = sessionWithBaseline();
  const before = structuredClone(s);

  assert.equal(lineage(s, { upstreamSocketGeneration: 10 }), false, 'first sight adopts');
  assert.equal(lineage(s, { upstreamSocketGeneration: 10 }), false, 'unchanged upstream does not reset');
  assert.equal(lineage(s, { upstreamSocketGeneration: 11 }), true, 'changed upstream on the same local socket resets');

  assert.equal(resetCalls.length, 1, 'the real _resetStateSyncSequenceWatermarks ran exactly once');
  assert.equal(resetCalls[0], 1, 'it ran with the LOCAL socket generation');
  assert.equal(s._stateSyncBaseline, null, 'the reset clears the baseline tuple');
  assert.equal(s._stateSyncLastReceivedSeq, 0, 'the receive watermark is zeroed');
  assert.notDeepEqual(s, before);
  assert.deepEqual({ ...s._stateSyncUpstreamLineage }, { socketGeneration: 1, upstream: 11 });
});

test('first sight adopts without a reset and an existing baseline survives', () => {
  const { lineage, resetCalls } = makeHarness(7);
  const s = sessionWithBaseline();

  assert.equal(lineage(s, { upstreamSocketGeneration: 42 }), false);
  assert.equal(resetCalls.length, 0, 'no reset on first sight');
  assert.deepEqual(s._stateSyncBaseline, { seq: 240, gridRevision: 238, surfaceEpoch: 3, socketGeneration: 1 },
    'the pre-existing baseline is untouched');
  assert.equal(s._stateSyncLastReceivedSeq, 240);
  assert.deepEqual({ ...s._stateSyncUpstreamLineage }, { socketGeneration: 7, upstream: 42 });
});

test('a new local socket generation with a different upstream adopts without a reset', () => {
  const { lineage, resetCalls, state } = makeHarness(1);
  const s = sessionWithBaseline();

  assert.equal(lineage(s, { upstreamSocketGeneration: 10 }), false, 'first sight on local gen 1 adopts');
  state._socketGeneration = 2; // the browser re-dialled: new local socket, fresh bootstrap baseline
  assert.equal(lineage(s, { upstreamSocketGeneration: 11 }), false, 'a new local socket adopts, never resets');
  assert.equal(resetCalls.length, 0);
  assert.deepEqual(s._stateSyncBaseline, { seq: 240, gridRevision: 238, surfaceEpoch: 3, socketGeneration: 1 },
    'a fresh bootstrap baseline is never wiped by a local-generation change');
  assert.deepEqual({ ...s._stateSyncUpstreamLineage }, { socketGeneration: 2, upstream: 11 });
});

test('a msg without upstreamSocketGeneration (or 0) returns false and leaves the session deep-equal', () => {
  const { lineage, resetCalls } = makeHarness(1);
  for (const msg of [{}, { upstreamSocketGeneration: 0 }, { upstreamSocketGeneration: null }, { seq: 12, socketGeneration: 1 }]) {
    const s = sessionWithBaseline();
    const before = structuredClone(s);
    assert.equal(lineage(s, msg), false, `no upstream on ${JSON.stringify(msg)}`);
    assert.deepEqual(s, before, 'the session object is untouched');
  }
  assert.equal(resetCalls.length, 0);
});

test('a missing session is refused without throwing', () => {
  const { lineage, resetCalls } = makeHarness(1);
  assert.equal(lineage(null, { upstreamSocketGeneration: 3 }), false);
  assert.equal(lineage(undefined, { upstreamSocketGeneration: 3 }), false);
  assert.equal(resetCalls.length, 0);
});

test('meta: one local generation, 200 calls, 5 upstream values in runs of 40 -> 4 resets, final upstream 5', () => {
  const { lineage, resetCalls } = makeHarness(9);
  const s = sessionWithBaseline();
  let resets = 0;
  for (let upstream = 1; upstream <= 5; upstream += 1) {
    for (let i = 0; i < 40; i += 1) {
      if (lineage(s, { upstreamSocketGeneration: upstream })) resets += 1;
    }
  }
  assert.equal(resets, 4, 'the first run is first-sight adoption; the other four are lineage changes');
  assert.equal(resetCalls.length, 4);
  assert.deepEqual({ ...s._stateSyncUpstreamLineage }, { socketGeneration: 9, upstream: 5 });
});

test('wiring: _noteStateSyncSocketReceipt calls the lineage rule before the recovery-minimum watermark read', () => {
  const receipt = slice(runtime16, '_noteStateSyncSocketReceipt', RUNTIME_16);
  const callAt = receipt.indexOf('_noteStateSyncUpstreamLineage(s, msg)');
  const minimumAt = receipt.indexOf('_stateSyncRecoveryMinimumFrameSeq(');
  assert.ok(callAt >= 0, 'the receipt handler must call _noteStateSyncUpstreamLineage(s, msg)');
  assert.ok(minimumAt >= 0, 'the receipt handler still reads the recovery minimum');
  assert.ok(callAt < minimumAt, 'the lineage reset runs BEFORE _stateSyncRecoveryMinimumFrameSeq');
  // And the rule itself is declared immediately before the receipt handler that consumes it.
  const defAt = runtime16.indexOf('function _noteStateSyncUpstreamLineage(s, msg)');
  const receiptAt = runtime16.indexOf('function _noteStateSyncSocketReceipt(msg)');
  assert.ok(defAt >= 0 && receiptAt >= 0 && defAt < receiptAt);
});
