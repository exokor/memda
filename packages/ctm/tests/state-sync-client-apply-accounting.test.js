'use strict';
// The chunked/unchunked apply-accounting
// module (public/js/state-sync-apply-accounting.js) and its wiring into applyFrame/receipts were
// deleted with the chunking/atomic-lease machinery -- this file used to pin that module's pure
// functions and applyFrame's chunked accounting record. What's left: the keyframe-req wire shape
// (_requestStateSyncKeyframe, now a single send) and the apply-timeout receipt-limiter
// bypass (unrelated to either deletion).
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert');
const StateSyncClient = require('../public/js/state-sync-client');
const { extractFunctionSource } = require('./helpers/source-slice');

// --- keyframe-req `reason`/`requestToken` on the wire -------------
// _requestStateSyncKeyframe (public/js/terminal/runtime-16.js) is now ONE send: no discipline
// state, no degraded-content veto, no authoritative-recovery coalescing.
const RUNTIME16_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js');
const runtime16Source = fs.readFileSync(RUNTIME16_PATH, 'utf8');

function fn16(name) {
  return extractFunctionSource(runtime16Source, name, { kind: 'function' }).text;
}

function buildKeyframeReqContext() {
  const sent = [];
  const context = {
    window: { StateSyncClient },
    send: (msg) => { sent.push(msg); return true; },
  };
  vm.createContext(context);
  vm.runInContext(`${fn16('_requestStateSyncKeyframe')}\nthis.requestKeyframe = _requestStateSyncKeyframe;`, context);
  return { context, sent };
}

test('_requestStateSyncKeyframe: ordinary send path puts reason on the wire keyframe-req message', () => {
  const { context, sent } = buildKeyframeReqContext();
  context.requestKeyframe('sess-1', { reason: 'nack-recover' });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'keyframe-req');
  assert.strictEqual(sent[0].id, 'sess-1');
  assert.strictEqual(sent[0].reason, 'nack-recover');
});

test('_requestStateSyncKeyframe: a missing reason is an empty string, never undefined on the wire', () => {
  const { context, sent } = buildKeyframeReqContext();
  context.requestKeyframe('sess-1', {});
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].reason, '');
});

test('_requestStateSyncKeyframe: reason is bounded to 48 chars', () => {
  const { context, sent } = buildKeyframeReqContext();
  context.requestKeyframe('sess-1', { reason: 'x'.repeat(200) });
  assert.strictEqual(sent[0].reason.length, 48);
});

// The
// 'projection-generation-recovery' requestToken special case is deleted with the detached-
// candidate rebuild that was its only sender -- passing that reason now behaves like any other
// reason (opts.requestToken, or none, passes straight through).
test('_requestStateSyncKeyframe: projection-generation-recovery is no longer special-cased', () => {
  const { context, sent } = buildKeyframeReqContext();
  context.requestKeyframe('sess-1', {
    reason: 'projection-generation-recovery', priority: true, recoveryGeneration: 3,
  });
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'keyframe-req');
  assert.strictEqual(sent[0].requestToken, '');
  assert.strictEqual(sent[0].reason, 'projection-generation-recovery');
  assert.strictEqual(sent[0].priority, true);
});

test('_requestStateSyncKeyframe: always served, no budget/backoff/give-up state kept', () => {
  const { context, sent } = buildKeyframeReqContext();
  for (let i = 0; i < 20; i += 1) context.requestKeyframe('sess-1', { reason: 'watchdog' });
  assert.strictEqual(sent.length, 20, 'every call sends -- no per-session throttle survives');
});

// --- One desync keyframe request per (session, baseline seq) ------------------------------------
// Documents the half of the same wire: _requestStateSyncKeyframe adds haveSeq only when it is
// a valid non-negative safe integer, so "absent" (an old client, served as today) stays
// distinguishable from 0 (a client that genuinely holds no baseline yet).
test('_requestStateSyncKeyframe: a valid haveSeq rides the wire; an absent/invalid one is omitted', () => {
  const { context, sent } = buildKeyframeReqContext();
  context.requestKeyframe('sess-1', { reason: 'desync:base=39,have=40', haveSeq: 40 });
  context.requestKeyframe('sess-1', { reason: 'desync', haveSeq: 0 });
  context.requestKeyframe('sess-1', { reason: 'dims-skip:seq=7' });
  context.requestKeyframe('sess-1', { reason: 'desync', haveSeq: -1 });
  context.requestKeyframe('sess-1', { reason: 'desync', haveSeq: 1.5 });
  assert.strictEqual(sent[0].haveSeq, 40, 'the client baseline seq is forwarded');
  assert.strictEqual(sent[0].reason, 'desync:base=39,have=40');
  assert.strictEqual(sent[1].haveSeq, 0, '0 is a real baseline (no baseline yet), not "absent"');
  assert.strictEqual('haveSeq' in sent[2], false, 'a dims-skip request carries no haveSeq');
  assert.strictEqual('haveSeq' in sent[3], false, 'a negative haveSeq is omitted, never sent');
  assert.strictEqual('haveSeq' in sent[4], false, 'a non-integer haveSeq is omitted, never sent');
});

// --- One desync keyframe request per (session, baseline seq) ------------------------------------
// applyFrame's desync branch used to send one keyframe-req per base-mismatched frame. With up to 8
// deltas in flight a single desync would then multiply into up to 8 keyframes; the branch
// now remembers the baseline seq it asked at, so repeats at the SAME baseline stay silent. No
// timer, no reset hook: the keyframe that answers the request moves baseline.seq, re-arming it.
function desyncRig({ baselineSeq = 40, gridRevision = 12, surfaceEpoch = 3 } = {}) {
  const requests = [];
  const skipped = [];
  const session = {
    _stateSyncBaseline: { seq: baselineSeq, gridRevision, surfaceEpoch, socketGeneration: 1 },
  };
  const deps = {
    requestKeyframe: (...args) => { requests.push(args); },
    onSkipped: (gate, frame) => { skipped.push({ gate, seq: frame.seq }); },
  };
  return { session, deps, requests, skipped };
}

// A delta whose base is NOT the committed baseline tuple (seq 40 / gridRevision 12 / epoch 3):
// stateSyncFrameAction says 'request-keyframe' -- the desync case this deduplicates.
function mismatchedDelta(seq) {
  return { seq, baseSeq: 39, baseGridRevision: 11, surface: { epoch: 2, cols: 80, rows: 24 } };
}

test('8 base-mismatched deltas produce exactly ONE desync request, carrying the baseline seq', () => {
  const r = desyncRig();
  for (let i = 0; i < 8; i += 1) {
    assert.strictEqual(
      StateSyncClient.applyFrame(r.session, null, mismatchedDelta(100 + i), r.deps),
      'request-keyframe',
    );
  }
  assert.strictEqual(r.requests.length, 1, 'one request for a whole desync burst, not one per frame');
  assert.strictEqual(r.requests[0][0], 'desync:base=39,have=40');
  assert.deepStrictEqual(r.requests[0][1], { haveSeq: 40 }, 'the second argument is the client baseline seq');
  assert.strictEqual(r.skipped.length, 8, 'onSkipped still fires for every skipped frame');
});

test('a keyframe that applies moves the baseline and re-arms the next desync request', () => {
  const r = desyncRig();
  StateSyncClient.applyFrame(r.session, null, mismatchedDelta(101), r.deps);
  assert.strictEqual(r.requests.length, 1, 'the first mismatch asks');
  StateSyncClient.applyFrame(r.session, null, mismatchedDelta(102), r.deps);
  assert.strictEqual(r.requests.length, 1, 'a repeat at the same baseline stays silent (no timer involved)');

  // The answering keyframe (baseSeq 0) applies and commits the new baseline tuple.
  const term = { cols: 80, rows: 24 };
  assert.strictEqual(StateSyncClient.applyFrame(r.session, term, {
    seq: 200, baseSeq: 0, baseGridRevision: 0, kind: 'keyframe', rows: 24, cols: 80,
  }, r.deps), 'apply');
  assert.strictEqual(r.session._stateSyncBaseline.seq, 200, 'the keyframe moved the committed baseline');

  // A mismatch against the NEW baseline asks again, with the new haveSeq...
  assert.strictEqual(
    StateSyncClient.applyFrame(r.session, null, mismatchedDelta(201), r.deps),
    'request-keyframe',
  );
  assert.strictEqual(r.requests.length, 2);
  assert.deepStrictEqual(r.requests[1][1], { haveSeq: 200 });
  // ...and the dedupe has re-armed there, with no reset hook: repeats are silent again.
  StateSyncClient.applyFrame(r.session, null, mismatchedDelta(202), r.deps);
  assert.strictEqual(r.requests.length, 2);
});

test('a dims-skip is NOT deduplicated and passes no haveSeq', () => {
  const r = desyncRig();
  const deps = { ...r.deps, setDims: () => true }; // the KEPT system judged this frame unsafe to paint
  const term = { cols: 80, rows: 24 };
  for (let i = 0; i < 3; i += 1) {
    // Base MATCHES the committed baseline (so the frame is not a desync), but the frame's grid
    // disagrees with the live terminal -> deps.setDims(true) -> skip this frame and ask again.
    const frame = {
      seq: 300 + i, baseSeq: 40, baseGridRevision: 12,
      surface: { epoch: 3, cols: 100, rows: 24 },
    };
    assert.strictEqual(StateSyncClient.applyFrame(r.session, term, frame, deps), 'request-keyframe');
  }
  assert.strictEqual(r.requests.length, 3, 'every dims-skip frame requests -- never deduplicated');
  assert.strictEqual(r.requests[0].length, 1, 'a dims-skip request passes no options object');
  assert.strictEqual(r.requests[0][0], 'dims-skip:seq=300');
  assert.strictEqual(r.skipped.length, 3);
});

// --- The relay forwards haveSeq only when it is valid ------------------------------------------
// The browser's keyframe-req is relayed by lib/ws/state-sync.js's handleKeyframeReq, whose only
// outbound hop is the opts it hands to the server's _requestKeyframeGrant (server.js:
// _postKeyframeReq -> the headless worker). "Absent" (served exactly as today) must stay
// distinguishable from 0, so an invalid haveSeq is omitted rather than coerced.
const stateSyncWs = require('../lib/ws/state-sync');

function keyframeReqDeps() {
  const grants = [];
  return {
    grants,
    deps: {
      CTM_VISIBILITY_TRANSPORT_ENABLED: false,
      _resolveClientVisibility: () => 'visible',
      _subscribeStateSyncClient: () => {},
      _ackStallHealState: new Map(),
      _noteKeyframeReqDropped: () => {},
      _impliedView: () => {},
      _sendKeyframeNack: () => {},
      FRAME_PROTOCOL_V2: 'v2',
      isV2ContentRecoveryConsumed: () => false,
      _requestKeyframeGrant: (ws, sessionId, opts) => { grants.push(opts); },
      recordSessionDiagnostic: () => {},
    },
  };
}

function keyframeReqCtx() {
  return {
    ws: {
      clientId: 'client-a',
      socketGeneration: 1,
      frameProtocol: 'v1',
      _lastFrameSurfaceEpochBySession: new Map([['s1', 0]]),
    },
    getSession: () => ({ id: 's1' }),
  };
}

test('the relay forwards haveSeq only when it is a non-negative safe integer', () => {
  const { grants, deps } = keyframeReqDeps();
  stateSyncWs.configure(deps);
  const ctx = keyframeReqCtx();
  stateSyncWs.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-1', haveSeq: 40 });
  stateSyncWs.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-2', haveSeq: 0 });
  stateSyncWs.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-3' });
  stateSyncWs.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-4', haveSeq: -1 });
  stateSyncWs.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-5', haveSeq: 1.5 });
  assert.strictEqual(grants.length, 5, 'every request still relays (never refused)');
  assert.strictEqual(grants[0].haveSeq, 40);
  assert.strictEqual(grants[1].haveSeq, 0, '0 is forwarded (a client with no baseline yet)');
  assert.strictEqual('haveSeq' in grants[2], false, 'absent stays absent');
  assert.strictEqual('haveSeq' in grants[3], false, 'a negative haveSeq is omitted');
  assert.strictEqual('haveSeq' in grants[4], false, 'a non-integer haveSeq is omitted');
  assert.strictEqual(grants[0].requestToken, 'tok-1', 'the existing fields still relay');
});

// --- apply-timeout bypasses the general receipt limiter ---------------------------------------
// _sendStateSyncFrameReceipt (runtime-16.js) must deliver an 'apply-timeout' receipt even when
// the general per-second receipt limiter is already saturated by other traffic -- it fires at
// most once per 10s per session (the writer-health sweep's own deadline), so losing it to a
// burst of ordinary receipts would defeat the whole point of the bypass.
function buildReceiptLimiterContext() {
  const sent = [];
  const context = {
    window: { StateSyncClient, ClientHealth: { recordStateSync: () => {} } },
    document: { hidden: false, visibilityState: 'visible' },
    state: { activeTab: '', _clientId: 'c1', _socketGeneration: 1 },
    send: (msg) => { sent.push(msg); return true; },
    _activeTerminalHasFocus: () => false,
    _browserEpochNow: () => Date.now(),
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const src = [
    'let _stateSyncReceiptFlushTimer = null;',
    'const _stateSyncReceiptLimiter = window.StateSyncClient.createReceiptLimiter({ maxPerSecond: 1 });',
    'const _stateSyncReceiptsEnabled = () => true;',
    fn16('_isStateSyncTerminalDisposition'),
    // The send policy declared just above _sendStateSyncFrameReceipt.
    runtime16Source.slice(runtime16Source.indexOf('// The receipt send policy.'), runtime16Source.indexOf('\nfunction _sendStateSyncFrameReceipt(')),
    fn16('_sendStateSyncFrameReceipt'),
    // `applied` is terminal: settle synchronously the way the real path re-enters the sender.
    'function _settleStateSyncTerminalDisposition(s, msg, disposition) {',
    '  _sendStateSyncFrameReceipt(s, { ...msg, _ctmTerminalSettled: true }, disposition);',
    '  return Promise.resolve(true);',
    '}',
    'this.sendReceipt = _sendStateSyncFrameReceipt;',
  ].join('\n');
  vm.createContext(context);
  vm.runInContext(src, context);
  return { context, sent };
}

test('apply-timeout receipt is delivered even when the general receipt limiter is already saturated', () => {
  const { context, sent } = buildReceiptLimiterContext();
  // Saturate the (maxPerSecond: 1) limiter with an ordinary non-terminal 'apply-started' receipt
  // first (real 'applied'/'rejected-*'/'reseed' receipts are terminal dispositions that route
  // through _settleStateSyncTerminalDisposition first -- 'apply-started' reaches the general
  // limiter directly, same as the real per-apply-attempt receipt does).
  // An ordinary apply-started is no longer sent at all; a SLOW applied receipt is
  // (policy branch (c)) and still routes through the general limiter, so it saturates it.
  context.sendReceipt({ term: {} }, { id: 'sess-1', seq: 1, applyDurationMs: 900 }, 'applied');
  assert.strictEqual(sent.filter((m) => m.type === 'frame-receipt').length, 1, 'the saturating receipt itself is delivered');
  // A second ordinary receipt in the SAME window is dropped by the limiter (proves saturation).
  context.sendReceipt({ term: {} }, { id: 'sess-1', seq: 2, applyDurationMs: 900 }, 'applied');
  assert.strictEqual(sent.filter((m) => m.type === 'frame-receipt').length, 1, 'limiter is saturated: the second ordinary receipt is dropped');
  // The apply-timeout receipt, in the SAME saturated window, must still get through.
  context.sendReceipt({ term: {} }, { id: 'sess-1', seq: 3, applyDurationMs: 12000 }, 'apply-timeout');
  const receipts = sent.filter((m) => m.type === 'frame-receipt');
  assert.strictEqual(receipts.length, 2, 'apply-timeout bypasses the saturated limiter');
  assert.strictEqual(receipts[1].disposition, 'apply-timeout');
  assert.strictEqual(receipts[1].seq, 3);
});
