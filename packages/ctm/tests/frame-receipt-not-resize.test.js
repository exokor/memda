'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// Group (a): 'frame-receipt'/'keyframe-req' moved verbatim
// out of server.js's switch into lib/ws/state-sync.js (function-per-type,
// no more adjacent case labels) — re-pinned to that module.
const stateSync = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'state-sync.js'), 'utf8');

test('frame receipts never fabricate measured terminal dimensions', () => {
  const start = stateSync.indexOf('function handleFrameReceipt');
  const end = stateSync.indexOf('function handleKeyframeReq', start);
  assert.ok(start >= 0 && end > start, 'frame-receipt handler exists');
  const handler = stateSync.slice(start, end);
  assert.doesNotMatch(handler, /terminalDimsMeasured:\s*Number\(msg\.cols\)/);
  // Every rejected-*/reseed disposition is now just the
  // plain keyframe relay through the 250ms floor -- the converge/secondary-push distinction
  // (frameReceiptResizeDecision, _pushSecondarySnapshots on a receipt) is deleted.
  assert.match(handler, /geometry\.recordDimensions\(ctx\.ws,\s*msg\.id/);
  assert.match(handler, /_requestKeyframeGrant\(ctx\.ws,\s*msg\.id/);
  assert.doesNotMatch(handler, /frameReceiptResizeDecision/);
  assert.doesNotMatch(handler, /_pushSecondarySnapshots\(/);
});

test('a registered receipt at the mirror grid converges; foreign grids require a named snapshot delivery', () => {
  const { frameReceiptResizeDecision } = require('../lib/frame-receipt-resize-authority');
  assert.deepEqual(frameReceiptResizeDecision({
    viewerRegistered: true,
    receiptCols: 120,
    receiptRows: 36,
    mirrorCols: 120,
    mirrorRows: 36,
  }), { action: 'converge', cols: 120, rows: 36 });
  assert.deepEqual(frameReceiptResizeDecision({
    viewerRegistered: true,
    receiptCols: 121,
    receiptRows: 36,
    mirrorCols: 120,
    mirrorRows: 36,
  }), { action: 'snapshot', delivery: 'receipt-grid' });
  assert.deepEqual(frameReceiptResizeDecision({ receiptCols: 0, receiptRows: 36 }), {
    action: 'snapshot', delivery: 'receipt-grid',
  });
});

test('receipt dimensions join the shared viewer registry and the side map is gone', () => {
  const handlerStart = stateSync.indexOf('function handleFrameReceipt');
  const handlerEnd = stateSync.indexOf('function handleKeyframeReq', handlerStart);
  const handler = stateSync.slice(handlerStart, handlerEnd);
  assert.match(handler, /geometry\.recordDimensions\(ctx\.ws,\s*msg\.id/);
  assert.doesNotMatch(server, /_sessionReceiptDims/);
  assert.doesNotMatch(stateSync, /_sessionReceiptDims/);
});

// ---------------------------------------------------------------------------------------------
// The process-lifetime frame-receipt exit counters. The tests above read the module as
// SOURCE; these drive the REAL exported handleFrameReceipt (same seam
// tests/state-sync-frame-apply-receipt.test.js uses) so the counts prove where a hub-typed
// keystroke's `painted` receipt actually dies on the box. Instrumentation only -- no receipt is
// admitted, refused, or shaped differently by the counters.
// ---------------------------------------------------------------------------------------------

const stateSyncModule = require('../lib/ws/state-sync');

function makeReceiptDeps(noteTypingInteraction) {
  return {
    recordSessionDiagnostic: () => {},
    _stateSyncClientLedger: {
      noteReceipt: () => {}, noteReceived: () => {}, noteApplyStarted: () => {},
      noteApplied: () => {}, notePainted: () => {},
    },
    _noteTypingInteraction: noteTypingInteraction,
    geometry: { recordDimensions: () => {} },
    _requestKeyframeGrant: () => {},
    _observeSessionRuntimePaint: () => {},
  };
}

const receiptCtx = (socketGeneration) => ({
  ws: { clientId: 'client-a', socketGeneration },
  getSession: () => null,
});

const ZERO_EXITS = {
  received: 0,
  staleGeneration: 0,
  noTraceStage: 0,
  noInteractionIds: 0,
  stamped: 0,
  paintedStamped: 0,
  paintedNoInteractionIds: 0,
};

test('a painted receipt carrying interactionIds counts received/stamped/paintedStamped', () => {
  const notes = [];
  stateSyncModule.configure(makeReceiptDeps((event) => notes.push(event)));
  stateSyncModule.resetFrameReceiptExitCountsForTest();
  stateSyncModule.handleFrameReceipt(receiptCtx(1), {
    id: 'sess-1', seq: 3, disposition: 'painted', interactionIds: ['a'],
  });
  assert.deepStrictEqual(stateSyncModule.getFrameReceiptExitCounts(), {
    ...ZERO_EXITS, received: 1, stamped: 1, paintedStamped: 1,
  });
  assert.strictEqual(notes.length, 1, 'exactly one _noteTypingInteraction call');
  assert.strictEqual(notes[0].stage, 'painted');
  assert.strictEqual(notes[0].interactionId, 'a');
});

test('a stale-socketGeneration receipt exits at staleGeneration and stamps nothing', () => {
  const notes = [];
  stateSyncModule.configure(makeReceiptDeps((event) => notes.push(event)));
  stateSyncModule.resetFrameReceiptExitCountsForTest();
  // ctx.ws.socketGeneration is 2; the receipt names 1 -> the existing early return.
  stateSyncModule.handleFrameReceipt(receiptCtx(2), {
    id: 'sess-2', seq: 4, socketGeneration: 1, disposition: 'painted', interactionIds: ['a'],
  });
  assert.deepStrictEqual(stateSyncModule.getFrameReceiptExitCounts(), {
    ...ZERO_EXITS, received: 1, staleGeneration: 1,
  });
  assert.strictEqual(notes.length, 0, 'a stale receipt never stamps a typing-interaction stage');
});

test('a painted receipt with no interactionIds exits at noInteractionIds/paintedNoInteractionIds', () => {
  const notes = [];
  stateSyncModule.configure(makeReceiptDeps((event) => notes.push(event)));
  stateSyncModule.resetFrameReceiptExitCountsForTest();
  stateSyncModule.handleFrameReceipt(receiptCtx(1), { id: 'sess-3', seq: 5, disposition: 'painted' });
  assert.deepStrictEqual(stateSyncModule.getFrameReceiptExitCounts(), {
    ...ZERO_EXITS, received: 1, noInteractionIds: 1, paintedNoInteractionIds: 1,
  });
  assert.strictEqual(notes.length, 0);
});

test('the counters separate empty-interactionIds from no-trace-stage and from a missing id', () => {
  const notes = [];
  stateSyncModule.configure(makeReceiptDeps((event) => notes.push(event)));
  stateSyncModule.resetFrameReceiptExitCountsForTest();
  // An empty list on a non-painted stage: noInteractionIds, but NOT paintedNoInteractionIds.
  stateSyncModule.handleFrameReceipt(receiptCtx(1), {
    id: 'sess-4', seq: 6, disposition: 'applied', interactionIds: [],
  });
  // A disposition outside the allowed set: it maps to no trace stage, so it exits at noTraceStage.
  stateSyncModule.handleFrameReceipt(receiptCtx(1), { id: 'sess-4', seq: 7, disposition: 'not-a-disposition' });
  // A receipt with no session id is not a receipt at all -- no counter moves.
  stateSyncModule.handleFrameReceipt(receiptCtx(1), { seq: 8, disposition: 'painted', interactionIds: ['a'] });
  assert.deepStrictEqual(stateSyncModule.getFrameReceiptExitCounts(), {
    ...ZERO_EXITS, received: 2, noTraceStage: 1, noInteractionIds: 1,
  });
  assert.strictEqual(notes.length, 0);
  assert.notStrictEqual(
    stateSyncModule.getFrameReceiptExitCounts(),
    stateSyncModule.getFrameReceiptExitCounts(),
    'the getter hands back a fresh shallow copy, never the live counter object',
  );
});

// ---------------------------------------------------------------------------------------------
// REPORT-ONLY: the lifetime fence now NAMES the clause that dropped a completion
// and counts it per session, and the deadline beacon carries xterm's write-buffer state. No
// completion's run/skip decision changes -- every named reason still yields isCurrent() === false.
// ---------------------------------------------------------------------------------------------
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');
const FenceDiag = require('../public/js/terminal/frame-completion-fence-diag');
const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');

const clientRoot = path.join(__dirname, '..');
const clientSource = readDashboardClientSource(clientRoot);
const clientSpans = functionSpans(clientSource);
const indexHtmlSource = fs.readFileSync(path.join(clientRoot, 'public', 'index.html'), 'utf8');

function loadClientFn(name, context) {
  const span = clientSpans.find((s) => s.name === name);
  assert.ok(span, `${name} must exist in the composed client source`);
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) { return (${span.text}); }`)(context);
}

const SOCKET_GENERATION = 7;
const PROCESS_GENERATION = 3;
const FRAME_ID = 'sess-1';

function lifetimeFixture() {
  const session = {
    _id: FRAME_ID,
    term: { cols: 80, rows: 24 },
    writer: { _writeGeneration: 5 },
    _stateSyncSequenceSocketGeneration: SOCKET_GENERATION,
    _terminalProcessGeneration: PROCESS_GENERATION,
  };
  const state = { sessions: new Map([[FRAME_ID, session]]), _socketGeneration: SOCKET_GENERATION };
  const msg = { id: FRAME_ID, type: 'frame-v2', seq: 3, processGeneration: PROCESS_GENERATION };
  const context = { Math, Number, String, Object, Map, Set, state, window: { TerminalWriteOutcome } };
  return {
    session,
    state,
    msg,
    capture: loadClientFn('_captureStateSyncFrameLifetime', context),
  };
}

// Each row: `before` mutates the fixture BEFORE capture, `after` AFTER capture, `msg` overrides
// the frame. Every non-empty reason must be reachable without touching the other clauses' inputs.
const FENCE_ROWS = [
  { reason: '' },
  { reason: 'session-replaced', before: (f) => { f.session = null; } },
  { reason: 'term-replaced', before: (f) => { f.session.term = null; } },
  { reason: 'writer-replaced', before: (f) => { f.session.writer = null; } },
  { reason: 'session-replaced', after: (f) => { f.state.sessions.set(FRAME_ID, { ...f.session }); } },
  { reason: 'term-replaced', after: (f) => { f.session.term = { cols: 10, rows: 5 }; } },
  { reason: 'writer-replaced', after: (f) => { f.session.writer = { _writeGeneration: 5 }; } },
  { reason: 'socket-generation-unset', before: (f) => { f.state._socketGeneration = 0; } },
  { reason: 'sequence-generation-unset', before: (f) => { f.session._stateSyncSequenceSocketGeneration = 0; } },
  { reason: 'socket-generation-moved', after: (f) => { f.state._socketGeneration = 8; } },
  { reason: 'sequence-generation-moved', after: (f) => { f.session._stateSyncSequenceSocketGeneration = 9; } },
  { reason: 'sequence-not-this-socket', before: (f) => { f.session._stateSyncSequenceSocketGeneration = 8; } },
  { reason: 'process-generation-unset', before: (f) => { f.session._terminalProcessGeneration = 0; } },
  { reason: 'process-generation-moved', after: (f) => { f.session._terminalProcessGeneration = 4; } },
  { reason: 'frame-process-generation-unset', msg: (f) => ({ ...f.msg, processGeneration: 0 }) },
  { reason: 'frame-process-generation-mismatch', msg: (f) => ({ ...f.msg, processGeneration: 9 }) },
  { reason: 'write-generation-moved', after: (f) => { f.session.writer._writeGeneration = 6; } },
];

test('the lifetime fence names the SAME 13 clauses it already rejects, and isCurrent() agrees on every row', () => {
  const seen = new Set();
  for (const row of FENCE_ROWS) {
    const f = lifetimeFixture();
    if (row.before) row.before(f);
    const lifetime = f.capture(f.session, row.msg ? row.msg(f) : f.msg);
    if (row.after) row.after(f);
    const reason = lifetime.notCurrentReason();
    assert.strictEqual(reason, row.reason, `row ${row.reason || '(current)'}: the fence must name the clause it rejected`);
    assert.strictEqual(lifetime.isCurrent(), reason === '', `row ${row.reason || '(current)'}: isCurrent() must agree with notCurrentReason()`);
    if (row.reason) {
      seen.add(row.reason);
      assert.notStrictEqual(lifetime.compared(row.reason), undefined, 'every named clause exposes the two values it compared');
    }
  }
  assert.deepStrictEqual([...seen].sort(), [
    'frame-process-generation-mismatch', 'frame-process-generation-unset',
    'process-generation-moved', 'process-generation-unset',
    'sequence-generation-moved', 'sequence-generation-unset', 'sequence-not-this-socket',
    'session-replaced', 'socket-generation-moved', 'socket-generation-unset',
    'term-replaced', 'write-generation-moved', 'writer-replaced',
  ], 'all 13 clause names are reachable');
});

test('meta-test: msg.processGeneration = 0 names frame-process-generation-unset and compared() reports { a: session gen, b: 0 }', () => {
  const f = lifetimeFixture();
  const lifetime = f.capture(f.session, { ...f.msg, processGeneration: 0 });
  assert.strictEqual(lifetime.notCurrentReason(), 'frame-process-generation-unset');
  assert.strictEqual(lifetime.isCurrent(), false);
  assert.deepStrictEqual(lifetime.compared('frame-process-generation-unset'), {
    a: PROCESS_GENERATION, b: 0,
  });
  // An identity clause compared no two values.
  assert.deepStrictEqual(lifetime.compared('session-replaced'), { a: null, b: null });
});

function fencedLifetime(reason) {
  return { notCurrentReason: () => reason, compared: () => ({ a: 5, b: 6 }) };
}

test('two fenced completions for one (session, reason, socket generation) send exactly ONE beacon, and count 2', () => {
  const sent = [];
  const prevState = globalThis.state;
  const prevSend = globalThis.send;
  globalThis.state = { _socketGeneration: SOCKET_GENERATION };
  globalThis.send = (message) => sent.push(message);
  try {
    const s = { _id: FRAME_ID };
    const lifetime = fencedLifetime('writer-replaced');
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID, type: 'frame-v2', seq: 3 }, 'writeFrame', lifetime);
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID, type: 'frame-v2', seq: 4 }, 'onRendered', lifetime);
    assert.strictEqual(sent.length, 1, 'exactly one frame-completion-fenced beacon per (session, reason, socket generation)');
    assert.strictEqual(FenceDiag._stateSyncPeekFencedCounts(s)['writer-replaced'], 2, 'both drops are counted');
    const beacon = sent[0];
    assert.strictEqual(beacon.type, 'client-diag');
    assert.strictEqual(beacon.event, 'frame-completion-fenced');
    assert.strictEqual(beacon.id, FRAME_ID);
    assert.deepStrictEqual(beacon.details, {
      site: 'writeFrame', reason: 'writer-replaced', a: 5, b: 6, seq: 3, frameType: 'frame-v2', relayed: false,
    });
    // A DIFFERENT socket generation is a new projection: it sends a second beacon.
    globalThis.state = { _socketGeneration: SOCKET_GENERATION + 1 };
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID, seq: 5 }, 'writeFrame', lifetime);
    assert.strictEqual(sent.length, 2, 'a new socket generation sends a second beacon');
    assert.strictEqual(FenceDiag._stateSyncPeekFencedCounts(s)['writer-replaced'], 3);
    assert.deepStrictEqual(Object.keys(s), ['_id'], 'fence state is never stored as a session field');
    // relayed = the session is a hub mirror of a box session.
    const boxSession = { _id: FRAME_ID, meta: { machine: 'box-instance-1' } };
    FenceDiag._noteStateSyncFrameCompletionFenced(boxSession, { id: FRAME_ID, seq: 6 }, 'writeFrame', lifetime);
    assert.strictEqual(sent[2].details.relayed, true, 'a session with a machine tag is a hub mirror of a box session');
    assert.strictEqual(sent[1].details.relayed, false, 'a hub-local session is not relayed');
  } finally {
    if (prevState === undefined) delete globalThis.state; else globalThis.state = prevState;
    if (prevSend === undefined) delete globalThis.send; else globalThis.send = prevSend;
  }
});

const NULL_XTERM = {
  pendingData: null, bufferLength: null, bufferOffset: null, callbacks: null, writeScheduled: null,
};

test('the deadline probe reads s.term._core._writeBuffer through guarded access, null when absent, never writes', () => {
  const f = () => {};
  const g = () => {};
  const writeBuffer = { _pendingData: 7, _writeBuffer: [1, 2], _bufferOffset: 0, _callbacks: [f, g] };
  const term = { _core: { _writeBuffer: writeBuffer } };
  const before = JSON.stringify(writeBuffer);
  assert.deepStrictEqual(FenceDiag._stateSyncXtermWriteBufferProbe(term), {
    pendingData: 7, bufferLength: 2, bufferOffset: 0, callbacks: 2, writeScheduled: null,
  });
  assert.strictEqual(JSON.stringify(writeBuffer), before, 'nothing is ever written back to the xterm object');
  assert.deepStrictEqual(FenceDiag._stateSyncXtermWriteBufferProbe({}), NULL_XTERM, 'no _core -> every field null');
  assert.deepStrictEqual(FenceDiag._stateSyncXtermWriteBufferProbe(null), NULL_XTERM);
  assert.deepStrictEqual(FenceDiag._stateSyncXtermWriteBufferProbe({ _core: {} }), NULL_XTERM, 'no writeBuffer -> every field null');
  // A non-numeric / wrong-shaped field is null, never 0.
  assert.deepStrictEqual(FenceDiag._stateSyncXtermWriteBufferProbe({ _core: { _writeBuffer: { _pendingData: 'x', _writeBuffer: null, _bufferOffset: NaN, _callbacks: 3 } } }), NULL_XTERM);
});

test('fencedSinceLast carries the counts and resets them; the deadline beacon is wired to the details builder', () => {
  const prevState = globalThis.state;
  const prevSend = globalThis.send;
  globalThis.state = { _socketGeneration: SOCKET_GENERATION };
  globalThis.send = () => {};
  try {
    const s = { _id: FRAME_ID };
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID }, 'writeFrame', fencedLifetime('writer-replaced'));
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID }, 'writeFrame', fencedLifetime('writer-replaced'));
    FenceDiag._noteStateSyncFrameCompletionFenced(s, { id: FRAME_ID }, 'writeFrame', fencedLifetime('socket-generation-moved'));
    const details = FenceDiag._stateSyncApplyDeadlineDetails(s, 0, 'ladder');
    assert.deepStrictEqual(details, {
      applyPendingAgeMs: 0, decision: 'ladder',
      fencedSinceLast: { 'writer-replaced': 2, 'socket-generation-moved': 1 },
      xterm: { pendingData: null, bufferLength: null, bufferOffset: null, callbacks: null, writeScheduled: null },
    });
    assert.deepStrictEqual(FenceDiag._stateSyncPeekFencedCounts(s), {}, 'the counts are reset after being copied');
    assert.deepStrictEqual(FenceDiag._stateSyncTakeFencedCounts(s), {}, 'a session with no counts copies {}');
    assert.deepStrictEqual(FenceDiag._stateSyncTakeFencedCounts(null), {});
  } finally {
    if (prevState === undefined) delete globalThis.state; else globalThis.state = prevState;
    if (prevSend === undefined) delete globalThis.send; else globalThis.send = prevSend;
  }
  // The sweep itself is not unit-driven here (it needs the live state.sessions map); the extracted
  // builder above is, and the deadline beacon's wiring is pinned against the served source.
  assert.match(indexHtmlSource, /event: 'frame-apply-pending-deadline'/);
  assert.match(indexHtmlSource, /details: _stateSyncApplyDeadlineDetails\(s, applyStartedAt, applyTimeoutDecision\)/);
  assert.match(indexHtmlSource, /js\/terminal\/frame-completion-fence-diag\.js\?v=__CTM_ASSET_EPOCH__/);
  // The diag script loads immediately before runtime-18.js, so the identifiers are globals there.
  assert.ok(
    indexHtmlSource.indexOf('js/terminal/frame-completion-fence-diag.js')
      < indexHtmlSource.indexOf('js/terminal/runtime-18.js'),
    'the fence-diag script tag must precede runtime-18.js',
  );
});
