'use strict';
// REPORT-ONLY: pins lib/state-sync/frame-apply-receipt.js's persistence gate -- only slow
// (>300ms) or timed-out applies persist, at most once per second per session, with every
// field bounded/numeric-coerced so a malformed client receipt can never throw or write raw
// attacker-controlled types into the diagnostic row.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const {
  frameApplyReceiptFields,
  maybePersistFrameApplyReceipt,
  _frameKind,
  _resetFrameApplyReceiptRateLimitForTests,
  _lastPersistedAtSizeForTests,
} = require('../lib/state-sync/frame-apply-receipt');
const stateSync = require('../lib/ws/state-sync');

beforeEach(() => {
  _resetFrameApplyReceiptRateLimitForTests();
});

function collector() {
  const rows = [];
  return { rows, record: (sessionId, event, details) => rows.push({ sessionId, event, details }) };
}

test('frameApplyReceiptFields: bounds and numeric-coerces every field, never throws on garbage', () => {
  const fields = frameApplyReceiptFields({
    bytes: 'nope', applyDurationMs: -50, batchesDone: '3', batchesTotal: null,
    lane: 12345, supervisorQueueDepth: 'x', supervisorPaused: 'yes', xtermWritePending: 'z',
  });
  assert.deepStrictEqual(fields, {
    bytes: 0, applyDurationMs: 0, batchesDone: 3, batchesTotal: 0,
    lane: '12345', supervisorQueueDepth: 0, supervisorPaused: true, xtermWritePending: -1,
  });
});

// A field the browser did not send is null, never an invented default (the old
// -1 / 'visible' / false fallbacks produced the wrong recorded diagnosis).
test('frameApplyReceiptFields: a missing message yields null for every field (no invented defaults)', () => {
  const fields = frameApplyReceiptFields(undefined);
  assert.deepStrictEqual(fields, {
    bytes: null, applyDurationMs: null, batchesDone: null, batchesTotal: null,
    lane: null, supervisorQueueDepth: null, supervisorPaused: null, xtermWritePending: null,
  });
});

// An empty receipt is null on every field, and a receipt that names neither frameKind
// nor baseSeq is 'unknown' -- an apply-timeout {id, seq} row no longer claims bytes 0 / keyframe.
test('frameApplyReceiptFields({}) is null on all eight fields; _frameKind is unknown without frameKind/baseSeq', () => {
  assert.deepStrictEqual(frameApplyReceiptFields({}), {
    bytes: null, applyDurationMs: null, batchesDone: null, batchesTotal: null,
    lane: null, supervisorQueueDepth: null, supervisorPaused: null, xtermWritePending: null,
  });
  assert.strictEqual(_frameKind({ id: 'x', seq: 3 }), 'unknown');
  assert.strictEqual(_frameKind(undefined), 'unknown');
  assert.strictEqual(_frameKind({ frameKind: 'keyframe' }), 'keyframe');
  assert.strictEqual(_frameKind({ baseSeq: 0 }), 'keyframe');
  assert.strictEqual(_frameKind({ baseSeq: 4 }), 'diff');
});

// A FULL receipt is unchanged from today -- the null contract only changes fields the
// client did not send.
test('a full receipt is byte-identical to today, and an apply-timeout {id, seq} row is all-null + unknown', () => {
  assert.deepStrictEqual(frameApplyReceiptFields({
    bytes: 40000, applyDurationMs: 900, batchesDone: 4, batchesTotal: 4, lane: 'background',
    supervisorQueueDepth: 2, supervisorPaused: false, xtermWritePending: 128,
  }), {
    bytes: 40000, applyDurationMs: 900, batchesDone: 4, batchesTotal: 4, lane: 'background',
    supervisorQueueDepth: 2, supervisorPaused: false, xtermWritePending: 128,
  });
  const { rows, record } = collector();
  const persisted = maybePersistFrameApplyReceipt('sess-timeout', { id: 'x', seq: 3 }, 'apply-timeout', record, 1000);
  assert.strictEqual(persisted, true, 'an apply-timeout always persists');
  assert.strictEqual(rows[0].details.kind, 'unknown');
  assert.strictEqual(rows[0].details.bytes, null);
  assert.strictEqual(rows[0].details.batchesTotal, null);
  assert.strictEqual(rows[0].details.xtermWritePending, null);
  assert.strictEqual(rows[0].details.lane, null);
  assert.strictEqual(rows[0].details.deadline, true);
});

test('maybePersistFrameApplyReceipt: an ordinary fast "applied" receipt persists nothing', () => {
  const { rows, record } = collector();
  const persisted = maybePersistFrameApplyReceipt('s1', { applyDurationMs: 50, seq: 1 }, 'applied', record, 1000);
  assert.strictEqual(persisted, false);
  assert.strictEqual(rows.length, 0);
});

test('maybePersistFrameApplyReceipt: a slow (>300ms) "applied" receipt persists frame-apply-slow only', () => {
  const { rows, record } = collector();
  const persisted = maybePersistFrameApplyReceipt('s1', {
    applyDurationMs: 500, seq: 7, baseSeq: 0, bytes: 1000, batchesDone: 2, batchesTotal: 2, lane: 'visible',
  }, 'applied', record, 1000);
  assert.strictEqual(persisted, true);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].event, 'frame-apply-slow');
  assert.strictEqual(rows[0].sessionId, 's1');
  assert.strictEqual(rows[0].details.seq, 7);
  assert.strictEqual(rows[0].details.kind, 'keyframe');
  assert.strictEqual(rows[0].details.applyDurationMs, 500);
  assert.strictEqual(rows[0].details.deadline, false);
});

test('maybePersistFrameApplyReceipt: an apply-timeout receipt ALWAYS persists both rows regardless of duration', () => {
  const { rows, record } = collector();
  const persisted = maybePersistFrameApplyReceipt('s1', {
    applyDurationMs: 10, seq: 8, baseSeq: 4, batchesDone: 1, batchesTotal: 5,
  }, 'apply-timeout', record, 1000);
  assert.strictEqual(persisted, true);
  assert.deepStrictEqual(rows.map(r => r.event), ['frame-apply-slow', 'frame-apply-pending-deadline']);
  assert.strictEqual(rows[0].details.kind, 'diff');
  assert.strictEqual(rows[1].details.deadline, true);
  assert.strictEqual(rows[0].details.deadline, true);
});

test('maybePersistFrameApplyReceipt: rate-limited to at most one persist per second per session', () => {
  const { rows, record } = collector();
  const slow = { applyDurationMs: 500, seq: 1, baseSeq: 0 };
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', slow, 'applied', record, 1000), true);
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', { ...slow, seq: 2 }, 'applied', record, 1500), false);
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', { ...slow, seq: 3 }, 'applied', record, 2001), true);
  assert.strictEqual(rows.length, 2);
});

test('maybePersistFrameApplyReceipt: the rate limit is PER SESSION, not global', () => {
  const { rows, record } = collector();
  const slow = { applyDurationMs: 500, seq: 1, baseSeq: 0 };
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', slow, 'applied', record, 1000), true);
  assert.strictEqual(maybePersistFrameApplyReceipt('s2', slow, 'applied', record, 1000), true);
  assert.strictEqual(rows.length, 2);
});

test('maybePersistFrameApplyReceipt: ignores dispositions other than applied/apply-timeout', () => {
  const { rows, record } = collector();
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', { applyDurationMs: 5000 }, 'received', record, 1000), false);
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', { applyDurationMs: 5000 }, 'painted', record, 1000), false);
  assert.strictEqual(rows.length, 0);
});

test('maybePersistFrameApplyReceipt: no sessionId or no recorder is a safe no-op', () => {
  const { record } = collector();
  assert.strictEqual(maybePersistFrameApplyReceipt('', { applyDurationMs: 500 }, 'applied', record, 1000), false);
  assert.strictEqual(maybePersistFrameApplyReceipt('s1', { applyDurationMs: 500 }, 'applied', null, 1000), false);
});

// A nonzero base avoids colliding with the module's own "no prior entry" fallback (lastAt=0),
// which would otherwise make the very first call at nowMs=0 look like it happened 0ms after an
// (imaginary) previous persist and get spuriously rate-limited -- real callers always pass
// Date.now(), so this only matters for hand-picked test timestamps.
const T0 = 1_000_000;

test('maybePersistFrameApplyReceipt: the per-session rate-limit map is bounded, not unbounded growth', () => {
  const { record } = collector();
  const slow = { applyDurationMs: 500, seq: 1, baseSeq: 0 };
  // 600 distinct sessions, all recorded at T0 (a millisecond apart is irrelevant -- each has
  // its own key, so none of these calls rate-limit each other). This crosses the 512 cap with
  // every entry still fresh, proving the cap alone never prunes a non-stale entry.
  for (let i = 0; i < 600; i += 1) {
    maybePersistFrameApplyReceipt(`sess-${i}`, slow, 'applied', record, T0);
  }
  assert.strictEqual(_lastPersistedAtSizeForTests(), 600,
    'crossing the cap with nothing stale yet must not prune anything');
  // Long after every one of those 600 entries has aged past the 60s staleness window, a single
  // new persist (which itself keeps the map over the cap) must trigger a prune pass that drops
  // them all -- proving the map is bounded, not accumulating forever.
  maybePersistFrameApplyReceipt('trigger', slow, 'applied', record, T0 + 61600);
  assert.strictEqual(_lastPersistedAtSizeForTests(), 1,
    `every stale entry must be pruned once the cap is crossed again, was ${_lastPersistedAtSizeForTests()}`);
  // The pruned-away early session is admitted again immediately -- proof it was actually
  // evicted (stale), not merely coincidentally outside some other window.
  const readmitted = maybePersistFrameApplyReceipt('sess-0', slow, 'applied', record, T0 + 61601);
  assert.strictEqual(readmitted, true);
});

test('maybePersistFrameApplyReceipt: a RECENT (non-stale) entry survives the prune pass that runs when the cap is crossed', () => {
  const { record } = collector();
  const slow = { applyDurationMs: 500, seq: 1, baseSeq: 0 };
  // 520 old sessions, all at T0 (over the 512 cap already).
  for (let i = 0; i < 520; i += 1) {
    maybePersistFrameApplyReceipt(`old-${i}`, slow, 'applied', record, T0);
  }
  // One RECENT session, close to the eventual "now" below -- must survive the prune pass.
  maybePersistFrameApplyReceipt('recent', slow, 'applied', record, T0 + 61500);
  // A brand new session, long after the 520 old ones are stale (>60s past T0) but only 100ms
  // after 'recent' -- this call crosses/holds the map over the cap and triggers the prune pass.
  maybePersistFrameApplyReceipt('trigger', slow, 'applied', record, T0 + 61600);
  assert.strictEqual(_lastPersistedAtSizeForTests(), 2, 'only "recent" and "trigger" should remain');
  // 'recent' was persisted 600ms before this call (well inside the 1s rate-limit window) -- if
  // the prune pass had wrongly evicted it, this would return true (fresh entry) instead of
  // false (still rate-limited).
  const recentStillLimited = maybePersistFrameApplyReceipt('recent', slow, 'applied', record, T0 + 62100);
  assert.strictEqual(recentStillLimited, false,
    'a genuinely recent entry must never be pruned just because the map crossed its cap');
});

// -------------------------------------------------------------------------------------------
// Wiring: drives the REAL lib/ws/state-sync.js handleFrameReceipt/handleKeyframeReq directly
// (see tests/state-sync-nack-telemetry.test.js for why server.js/live sockets are never
// required here) to prove the module above is actually reached from the WS handlers, and that
// a keyframe-req's client-stated `reason` reaches _requestKeyframeGrant's opts.
// -------------------------------------------------------------------------------------------

function makeDeps(overrides = {}) {
  return {
    recordSessionDiagnostic: () => {},
    FRAME_PROTOCOL_V2: 'v2',
    _stateSyncClientLedger: {
      noteSubscription: () => {}, noteReceipt: () => {}, noteReceived: () => {},
      noteApplyStarted: () => {}, noteApplied: () => {}, notePainted: () => {}, noteAckReceived: () => {},
    },
    _noteTypingInteraction: () => {},
    headlessWorker: { postMessage: () => {} },
    _reportWorkerIpc: () => {},
    admitV2ContentRecovery: () => true,
    markV2ContentRecoveryConsumed: () => {},
    _requestKeyframeGrant: () => {},
    _pushSecondarySnapshots: () => Promise.resolve(),
    _ackStallSeqFreezeState: new Map(),
    shouldClearHealStateOnPaintedReceipt: () => false,
    _ackStallHealState: new Map(),
    _attachmentReconcilers: {},
    geometry: { dimensions: () => ({ cols: 80, rows: 24 }), recordDimensions: () => {} },
    frameReceiptResizeDecision: () => ({}),
    CTM_VISIBILITY_TRANSPORT_ENABLED: false,
    _resolveClientVisibility: () => 'visible',
    _subscribeStateSyncClient: () => {},
    _noteKeyframeReqDropped: () => {},
    _impliedView: () => {},
    _sendKeyframeNack: () => {},
    isV2ContentRecoveryConsumed: () => false,
    normalizeSnapshotScrollbackRows: (n) => n,
    sendTerminalSessionUnavailableSnapshot: () => {},
    isMemdaLikeSession: () => false,
    _wsSend: () => {},
    _fenceClient: () => {},
    _observeSessionRuntimePaint: () => {},
    ...overrides,
  };
}

function makeCtx({ getSession = () => null } = {}) {
  return { ws: { clientId: 'client-a', socketGeneration: 1 }, getSession };
}

test('handleFrameReceipt: a slow "applied" receipt persists frame-apply-slow with the apply-accounting fields', () => {
  const diagnostics = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ctx = makeCtx();
  stateSync.handleFrameReceipt(ctx, {
    id: 'sess-1', seq: 5, baseSeq: 0, disposition: 'applied',
    applyDurationMs: 900, batchesDone: 4, batchesTotal: 4, bytes: 40000,
    lane: 'background', supervisorQueueDepth: 2, supervisorPaused: false, xtermWritePending: 128,
  });
  const row = diagnostics.find((d) => d.event === 'frame-apply-slow');
  assert.ok(row, 'a slow applied receipt must persist frame-apply-slow');
  assert.strictEqual(row.sessionId, 'sess-1');
  assert.strictEqual(row.details.seq, 5);
  assert.strictEqual(row.details.applyDurationMs, 900);
  assert.strictEqual(row.details.lane, 'background');
  assert.strictEqual(diagnostics.some((d) => d.event === 'frame-apply-pending-deadline'), false);
});

test('handleFrameReceipt: an apply-timeout receipt persists BOTH frame-apply-slow and frame-apply-pending-deadline', () => {
  const diagnostics = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ctx = makeCtx();
  stateSync.handleFrameReceipt(ctx, {
    id: 'sess-2', seq: 9, baseSeq: 3, disposition: 'apply-timeout',
    applyDurationMs: 10000, batchesDone: 1, batchesTotal: 6,
  });
  const events = diagnostics.map((d) => d.event);
  assert.ok(events.includes('frame-apply-slow'));
  assert.ok(events.includes('frame-apply-pending-deadline'));
});

test('handleFrameReceipt: an ordinary fast "applied" receipt persists nothing (wired through the real handler)', () => {
  const diagnostics = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  }));
  const ctx = makeCtx();
  stateSync.handleFrameReceipt(ctx, { id: 'sess-3', seq: 1, disposition: 'applied', applyDurationMs: 20 });
  assert.strictEqual(diagnostics.filter((d) => d.event.startsWith('frame-apply-')).length, 0);
});

test('handleKeyframeReq: the client-stated reason reaches _requestKeyframeGrant opts', () => {
  const grants = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
  }));
  const ctx = makeCtx({ getSession: () => ({ id: 'sess-1' }) });
  ctx.ws._lastFrameSurfaceEpochBySession = new Map();
  stateSync.handleKeyframeReq(ctx, { id: 'sess-1', requestToken: 'tok-1', reason: 'nack-recover' });
  assert.strictEqual(grants.length, 1);
  assert.strictEqual(grants[0].opts.reason, 'nack-recover');
});

test('handleKeyframeReq: a missing reason forwards an empty string, never undefined', () => {
  const grants = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
  }));
  const ctx = makeCtx({ getSession: () => ({ id: 'sess-1' }) });
  ctx.ws._lastFrameSurfaceEpochBySession = new Map();
  stateSync.handleKeyframeReq(ctx, { id: 'sess-1', requestToken: 'tok-2' });
  assert.strictEqual(grants.length, 1);
  assert.strictEqual(grants[0].opts.reason, '');
});

// The apply-timeout heal-input shaping this test used to
// pin (withholding liveness stamps + ledger noteReceipt so the heal ladder wouldn't read a
// stuck client as live) is deleted -- liveness stamps and noteReceipt are unconditional for
// every allowed disposition now. The apply-timeout persistence (frame-apply-slow /
// frame-apply-pending-deadline diagnostics) stays; the worker 'frame-receipt' post it used to
// also trigger is gone (the emitter takes no 'frame-receipt' input).
test('an apply-timeout receipt DOES stamp liveness and IS fed to the ledger (unconditional now)', () => {
  const noteReceiptCalls = [];
  stateSync.configure(makeDeps({
    _stateSyncClientLedger: {
      noteSubscription: () => {}, noteReceipt: (e) => noteReceiptCalls.push(e), noteReceived: () => {},
      noteApplyStarted: () => {}, noteApplied: () => {}, notePainted: () => {}, noteAckReceived: () => {},
    },
  }));
  const ctx = makeCtx();
  ctx.ws.lastClientHealthBeatAt = 111;
  ctx.ws.lastStateSyncReceiptAt = 222;
  stateSync.handleFrameReceipt(ctx, {
    id: 'sess-i5', seq: 9, baseSeq: 3, disposition: 'apply-timeout', applyDurationMs: 10000,
  });
  assert.notStrictEqual(ctx.ws.lastClientHealthBeatAt, 111, 'liveness stamps are unconditional now');
  assert.notStrictEqual(ctx.ws.lastStateSyncReceiptAt, 222, 'receipt-at stamp is unconditional now');
  assert.strictEqual(noteReceiptCalls.length, 1, 'ledger noteReceipt is unconditional now');
  // Still reported: the disposition is recorded.
  assert.strictEqual(ctx.ws._lastReceiptDisposition, 'apply-timeout');
});

test('an apply-timeout receipt still persists its two rows; the worker frame-receipt post stays dead', () => {
  const diagnostics = [];
  const posts = [];
  stateSync.configure(makeDeps({
    recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    headlessWorker: { postMessage: (m) => posts.push(m) },
  }));
  stateSync.handleFrameReceipt(makeCtx(), {
    id: 'sess-i5b', seq: 9, baseSeq: 3, disposition: 'apply-timeout', applyDurationMs: 10000,
  });
  const events = diagnostics.map((d) => d.event);
  assert.ok(events.includes('frame-apply-slow'));
  assert.ok(events.includes('frame-apply-pending-deadline'));
  assert.strictEqual(posts.length, 0, 'handleFrameReceipt never posts to the worker (dead input, dead sender)');
});

test('an "applied" receipt still stamps liveness and still feeds the ledger (unchanged)', () => {
  const noteReceiptCalls = [];
  stateSync.configure(makeDeps({
    _stateSyncClientLedger: {
      noteSubscription: () => {}, noteReceipt: (e) => noteReceiptCalls.push(e), noteReceived: () => {},
      noteApplyStarted: () => {}, noteApplied: () => {}, notePainted: () => {}, noteAckReceived: () => {},
    },
  }));
  const ctx = makeCtx();
  ctx.ws.lastClientHealthBeatAt = 111;
  stateSync.handleFrameReceipt(ctx, { id: 'sess-i5c', seq: 4, disposition: 'applied', applyDurationMs: 10 });
  assert.notStrictEqual(ctx.ws.lastClientHealthBeatAt, 111, 'a successful apply IS liveness');
  assert.strictEqual(noteReceiptCalls.length, 1);
});
