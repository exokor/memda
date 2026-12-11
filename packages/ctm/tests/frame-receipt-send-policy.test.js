'use strict';

// The frame-receipt send policy.
// The page used to send up to four `frame-receipt`s per frame (received, apply-started, applied,
// painted) through ONE function, _sendStateSyncFrameReceipt (public/js/terminal/runtime-16.js).
// Live that is ~50 receipts/s from one hub into the server's 30/s `receipt` bucket. The policy keeps
// only (a) interaction-correlated frames -- every stage of a key-to-paint trace, (b)
// exceptional dispositions (apply-timeout / rejected-* / reseed), (c) `applied` at or above the
// slow-apply threshold the server persists on, and (d) one per-session liveness beat every
// RECEIPT_BEAT_MS. Everything else is counted on the page's state-sync counter surface and not sent.
//
// The rig below loads the REAL policy block (its own constants, verbatim) plus the real
// _sendStateSyncFrameReceipt out of runtime-16.js into a vm context -- the same extraction
// technique tests/state-sync-client-apply-accounting.test.js uses for the same function. The
// reader thresholds are read from their owner files (imported where exported, parsed where the
// literal is inline), never re-typed here, so the pin is against the real numbers.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const StateSyncClient = require('../public/js/state-sync-client');
const { DEFAULT_TRANSPORT_EVIDENCE_VETO_MS } = require('../lib/attachment-reconciler');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const RUNTIME16_PATH = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-16.js');
const runtime16 = fs.readFileSync(RUNTIME16_PATH, 'utf8');

const POLICY_MARKER = '// The receipt send policy.';
const policyStart = runtime16.indexOf(POLICY_MARKER);
const policyEnd = runtime16.indexOf('\nfunction _sendStateSyncFrameReceipt(');
assert.ok(policyStart >= 0 && policyEnd > policyStart, 'the policy block must sit directly above _sendStateSyncFrameReceipt');
const POLICY_BLOCK = runtime16.slice(policyStart, policyEnd);

function fn16(name) {
  return extractFunctionSource(runtime16, name, { kind: 'function' }).text;
}

// A frame shaped the way the producers hand one to _sendStateSyncFrameReceipt: the session is the
// FIRST argument, the frame second. `interactionIds` absent = an ordinary frame.
function frame(overrides) {
  return { term: {}, ...overrides };
}

// The session argument the producers pass first. Nothing on the receipt path reads it except the
// optional _stateSync* queue counters now, but the argument order is part of the contract, so every
// call below passes it -- passing the frame first silently makes `disposition` the frame.
const SESSION = { term: {} };

function buildRig({ enabled = true, maxPerSecond = 8 } = {}) {
  const sent = [];
  const counters = [];
  const clock = { now: 1_700_000_000_000 }; // a real epoch: the beat ledger stores wall-clock ms
  const context = {
    window: {
      StateSyncClient,
      ClientHealth: { recordStateSync: (event) => counters.push(event) },
    },
    document: { hidden: false, visibilityState: 'visible' },
    state: { activeTab: '', _clientId: 'c1', _socketGeneration: 1 },
    Date: { now: () => clock.now },
    send: (msg) => { sent.push(msg); return true; },
    _activeTerminalHasFocus: () => false,
    _browserEpochNow: () => clock.now,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const src = [
    'let _stateSyncReceiptFlushTimer = null;',
    `const _stateSyncReceiptLimiter = window.StateSyncClient.createReceiptLimiter({ maxPerSecond: ${maxPerSecond} });`,
    `const _stateSyncReceiptsEnabled = () => ${enabled};`,
    'function _deriveNackFence() { return {}; }',
    POLICY_BLOCK,
    fn16('_isStateSyncTerminalDisposition'),
    fn16('_sendStateSyncFrameReceipt'),
    // The real settle path re-enters the same function with _ctmTerminalSettled once the
    // disposition is terminal; the stub keeps that re-entry synchronous so a call can be asserted
    // straight after.
    'function _settleStateSyncTerminalDisposition(s, msg, disposition) {',
    '  _sendStateSyncFrameReceipt(s, { ...msg, _ctmTerminalSettled: true }, disposition);',
    '  return Promise.resolve(true);',
    '}',
    'this.RECEIPT_BEAT_MS = RECEIPT_BEAT_MS;',
    'this.RECEIPT_SLOW_APPLY_MS = RECEIPT_SLOW_APPLY_MS;',
    'this.sendReceipt = _sendStateSyncFrameReceipt;',
  ].join('\n');
  vm.createContext(context);
  vm.runInContext(src, context);
  return {
    context,
    clock,
    counters,
    receipts: () => sent.filter((m) => m.type === 'frame-receipt'),
    suppressions: () => counters.filter((e) => String(e.stage).startsWith('receipt:suppressed:')),
    stageCount: (stage) => counters.filter((e) => e.stage === stage).length,
  };
}

test('a frame with interactionIds still sends every stage it sends today', () => {
  for (const stage of ['received', 'apply-started', 'applied', 'painted']) {
    const rig = buildRig();
    rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 7, interactionIds: ['i1'] }), stage);
    const receipts = rig.receipts();
    assert.strictEqual(receipts.length, 1, `${stage} must still be sent for an interaction-correlated frame`);
    assert.strictEqual(receipts[0].disposition, stage);
    assert.strictEqual(receipts[0].seq, 7);
    assert.deepStrictEqual(receipts[0].interactionIds, ['i1']);
    assert.strictEqual(rig.suppressions().length, 0, `${stage} must not be counted as suppressed`);
    assert.strictEqual(rig.stageCount(`receipt:${stage}`), 1, 'the sent-stage counter still records it');
  }
});

test('100 ordinary frames in 1 s send exactly the beat; the other 99 are counted', () => {
  const rig = buildRig();
  for (let i = 0; i < 100; i += 1) {
    rig.clock.now += 10; // 10 ms apart: the whole burst spans 1000 ms
    rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: i }), 'applied');
  }
  const bound = Math.ceil(1000 / rig.context.RECEIPT_BEAT_MS);
  const receipts = rig.receipts();
  assert.strictEqual(receipts.length, bound, `at most ceil(1000/RECEIPT_BEAT_MS) = ${bound} applied receipt(s) per second per session`);
  assert.strictEqual(receipts[0].seq, 0, 'the FIRST applied frame of the burst is the beat');
  assert.strictEqual(rig.stageCount('receipt:suppressed:applied'), 100 - bound, 'every other frame is counted, by disposition');
  assert.strictEqual(rig.suppressions()[0].sessionId, 's1', 'the counter is per session, like the sent-receipt counter');
});

test('an ordinary received/apply-started/painted frame is counted, not sent', () => {
  const rig = buildRig();
  for (const stage of ['received', 'apply-started', 'painted']) {
    rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 1 }), stage);
    assert.strictEqual(rig.stageCount(`receipt:suppressed:${stage}`), 1, `${stage} must be counted by disposition`);
  }
  assert.strictEqual(rig.receipts().length, 0, 'no ordinary stage reaches the wire');
});

test('exceptional dispositions are never suppressed', () => {
  for (const disposition of ['apply-timeout', 'rejected-desync', 'rejected-grid', 'reseed']) {
    const rig = buildRig();
    rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 3 }), disposition);
    const receipts = rig.receipts();
    assert.strictEqual(receipts.length, 1, `${disposition} must be sent`);
    // The pre-existing limiter normalizes a disposition it does not know to `buffered`
    // (public/js/state-sync-client/parts/03-alt-screen.js:639, its set at init/01.js:91): `reseed` is
    // not in that set, so it rides out as `buffered` -- unchanged, out of this policy's scope.
    assert.ok([disposition, 'buffered'].includes(receipts[0].disposition), `${disposition} reached the wire`);
    assert.strictEqual(rig.suppressions().length, 0, `${disposition} is never counted as suppressed`);
  }
});

test('`applied` at or above the slow threshold is sent; a fast frame still only beats', () => {
  const rig = buildRig();
  const slow = rig.context.RECEIPT_SLOW_APPLY_MS;
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 1, applyDurationMs: slow }), 'applied');
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 2, applyDurationMs: slow + 200 }), 'applied');
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 3, applyDurationMs: slow - 1 }), 'applied');
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 4, applyDurationMs: slow - 1 }), 'applied');
  assert.deepStrictEqual(rig.receipts().map((r) => r.seq), [1, 2, 3],
    'both slow frames are sent, and the first fast frame is the beat (a slow frame does not spend it)');
  assert.strictEqual(rig.stageCount('receipt:suppressed:applied'), 1);
});

test('the beat is per session, and re-arms once RECEIPT_BEAT_MS has elapsed', () => {
  const rig = buildRig();
  for (let i = 0; i < 10; i += 1) {
    rig.context.sendReceipt(SESSION, frame({ id: 'a', seq: i }), 'applied');
    rig.context.sendReceipt(SESSION, frame({ id: 'b', seq: i }), 'applied');
  }
  assert.deepStrictEqual(rig.receipts().map((r) => r.id), ['a', 'b'], 'each session gets its own beat');

  const beat = rig.context.RECEIPT_BEAT_MS;
  rig.clock.now += beat - 1;
  rig.context.sendReceipt(SESSION, frame({ id: 'a', seq: 100 }), 'applied');
  assert.strictEqual(rig.receipts().length, 2, 'one ms short of the interval is still inside it');
  rig.clock.now += 1;
  rig.context.sendReceipt(SESSION, frame({ id: 'a', seq: 101 }), 'applied');
  assert.deepStrictEqual(rig.receipts().map((r) => r.seq).slice(-1), [101], 'the next beat goes out exactly at the interval');
});

test('the interaction and received/apply-timeout bypasses still deliver past a saturated limiter', () => {
  const rig = buildRig({ maxPerSecond: 1 });
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 1, applyDurationMs: 900 }), 'applied'); // slow: admits and spends the limiter's second
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 2, interactionIds: ['i2'] }), 'received'); // (a) bypass
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 3 }), 'apply-timeout'); // (b) bypass
  assert.deepStrictEqual(rig.receipts().map((r) => r.seq), [1, 2, 3]);
});

test('receipts disabled: nothing is sent and nothing is counted', () => {
  const rig = buildRig({ enabled: false });
  rig.context.sendReceipt(SESSION, frame({ id: 's1', seq: 1, interactionIds: ['i1'] }), 'received');
  assert.strictEqual(rig.receipts().length, 0);
  assert.strictEqual(rig.counters.length, 0, 'the enable/limiter kill switch stays ahead of the policy');
});

test('RECEIPT_BEAT_MS is at most a quarter of every reader threshold, cited in the policy block', () => {
  const rig = buildRig();
  const beatMs = rig.context.RECEIPT_BEAT_MS;
  const slowMs = rig.context.RECEIPT_SLOW_APPLY_MS;

  // Reader 1: lib/attachment-reconciler.js:277 compares the beat-derived age against
  // transportEvidenceVetoMs, whose default is exported by that module (:114; the wiring leaves it
  // at the default, lib/attachment-reconciler-wiring.js:103, and feeds the age from
  // server/parts/38-handle-client.js:400).
  const reconcilerVetoMs = DEFAULT_TRANSPORT_EVIDENCE_VETO_MS;
  assert.strictEqual(reconcilerVetoMs, 10_000, 'the transport-evidence veto window moved; re-derive RECEIPT_BEAT_MS from the new value');

  // Reader 2: public/js/stream-resize-policy.js:97 compares the paint-stale age (fed by
  // server/parts/38-handle-client.js:655) against an inline literal, so parse it.
  const policySource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'stream-resize-policy.js'), 'utf8');
  const paintStaleLine = policySource.split('\n').find((line) => /Number\(o\.paintStaleMs\)\s*>=/.test(line));
  assert.ok(paintStaleLine, 'the paintStaleMs threshold read must still exist in stream-resize-policy.js');
  const paintStaleMs = Number(/Number\(o\.paintStaleMs\)\s*>=\s*(\d+)/.exec(paintStaleLine)[1]);
  assert.strictEqual(paintStaleMs, 15_000, 'the paint-stale release threshold moved; re-derive RECEIPT_BEAT_MS from the new value');

  // The slow-apply branch mirrors a server constant that is not exported; pin the mirror to it.
  const serverSlowMs = Number(/const SLOW_APPLY_THRESHOLD_MS = (\d+);/
    .exec(fs.readFileSync(path.join(ROOT, 'lib', 'state-sync', 'frame-apply-receipt.js'), 'utf8'))[1]);
  assert.strictEqual(slowMs, serverSlowMs, 'RECEIPT_SLOW_APPLY_MS must mirror lib/state-sync/frame-apply-receipt.js:14');

  const smallestReaderMs = Math.min(reconcilerVetoMs, paintStaleMs);
  assert.ok(beatMs > 0 && beatMs <= smallestReaderMs / 4,
    `RECEIPT_BEAT_MS ${beatMs} must be <= ${smallestReaderMs} / 4 -- a reader must never see a stale liveness stamp`);

  for (const citation of [
    'lib/state-sync/frame-apply-receipt.js:14',
    'lib/attachment-reconciler.js:114',
    'lib/attachment-reconciler.js:277',
    'server/parts/38-handle-client.js:400',
    'public/js/stream-resize-policy.js:97',
    'server/parts/38-handle-client.js:655',
  ]) {
    assert.ok(POLICY_BLOCK.includes(citation), `the policy block must cite ${citation}`);
  }
});
