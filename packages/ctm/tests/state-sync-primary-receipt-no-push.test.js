'use strict';

// A primary's own
// nack or frame-receipt must never trigger a secondary push -- the primary is repaired by a
// keyframe grant, same as every other primary-repair path. Drives the real handlers through
// lib/ws-router's dispatchWs (same pattern as tests/state-sync-activation-retirement.test.js)
// with spies standing in for `_requestKeyframeGrant` / `_pushSecondarySnapshots`.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const stateSync = require('../lib/ws/state-sync');
const { dispatchWs } = require('../lib/ws-router');

let registered = false;

function worker() {
  const events = new EventEmitter();
  return {
    posted: [],
    postMessage(message) { this.posted.push(message); },
    on: events.on.bind(events),
    off: events.off.bind(events),
  };
}

function ledger() {
  const noop = () => {};
  return {
    noteAckReceived: noop, noteSubscription: noop, noteReceipt: noop,
    noteReceived: noop, noteApplyStarted: noop, noteApplied: noop, notePainted: noop,
  };
}

function configureDeps(headlessWorker, spies) {
  stateSync.configure({
    recordSessionDiagnostic: () => {},
    FRAME_PROTOCOL_V2: 2,
    _stateSyncClientLedger: ledger(),
    _noteTypingInteraction: () => {},
    headlessWorker,
    _reportWorkerIpc: () => {},
    admitV2ContentRecovery: () => true,
    markV2ContentRecoveryConsumed: () => {},
    _requestKeyframeGrant: spies.requestKeyframeGrant,
    _pushSecondarySnapshots: spies.pushSecondarySnapshots,
    _fenceClient: () => false,
    _unfenceClient: () => false,
    CTM_STATE_SYNC_RECEIPTS_ENABLED: true,
    _ackStallSeqFreezeState: new Map(),
    shouldClearHealStateOnPaintedReceipt: () => false,
    _ackStallHealState: new Map(),
    _attachmentReconcilers: { getAckStallBudget: () => ({ episodeReset: () => {} }) },
    geometry: { dimensions: () => ({ cols: 100, rows: 30 }), recordDimensions: () => {} },
    frameReceiptResizeDecision: () => ({ action: 'skip' }),
    _observeSessionRuntimePaint: () => {},
    _subscribeStateSyncClient: () => {},
    _noteKeyframeReqDropped: () => {},
    _sendKeyframeNack: () => {},
    isV2ContentRecoveryConsumed: () => false,
    normalizeSnapshotScrollbackRows: () => 0,
    sendTerminalSessionUnavailableSnapshot: () => {},
    isMemdaLikeSession: () => false,
    _sendMemdaSessionHistory: async () => {},
    _sendMemdaHistoryErrorFrame: () => {},
    _wsSend: () => {},
    _maybeAutoStartDeferredRestore: () => false,
    sendDeferredRestoreStatus: () => {},
    CTM_PREWARM_INTERACTIVE_GATE: false,
    _interactiveSerializePending: () => false,
    _resolveRestoredHeadlessRequestGrid: () => ({ cols: 80, rows: 24 }),
    decideServeGrid: () => ({ coerced: false }),
    CTM_STALE_GRID_EMBARGO_ENABLED: false,
    _admitStaleGridServe: () => true,
    _sendRestoredScrollbackSnapshotFile: () => false,
    _ensureScrollbackTailCache: () => {},
    cachedSnapshotMatchesAuthority: () => false,
    _serializedSnapshotIsBlank: () => false,
    sendCachedSnapshot: () => {},
    _snapshotOutputMarker: () => 0,
    _codexRolloutHistoryActive: () => false,
    _liveRolloutSnapshotComposeDecision: () => false,
    _composeCodexRolloutResp: (_session, _id, response) => response,
    _cacheSerializedSnapshot: () => ({ stale: false }),
    _wsClientAsset: () => '',
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    _restoreMirrorToPtyGridAfterSerialize: () => {},
    SNAPSHOT_SOFT_TIMEOUT_MS: 5,
    SNAPSHOT_HARD_TIMEOUT_MS: 10,
  });
  if (!registered) {
    stateSync.register();
    registered = true;
  }
}

function makeSpies() {
  const requestKeyframeGrant = [];
  const pushSecondarySnapshots = [];
  return {
    calls: { requestKeyframeGrant, pushSecondarySnapshots },
    requestKeyframeGrant: (...args) => { requestKeyframeGrant.push(args); },
    pushSecondarySnapshots: (...args) => { pushSecondarySnapshots.push(args); return Promise.resolve(); },
  };
}

function context(session, ws) {
  return {
    getSession: (id) => (id === session.id ? session : null),
    ws,
  };
}

// (delivery-path reset): the browser never sends a NACK any more, and the
// primary/secondary distinction this file used to pin for `handleNack` (keyframe grant for the
// primary, secondary push for everyone else) is deleted along with the rest of the handler's
// control flow -- a NACK is now diagnostic-only for BOTH primary and secondary: no keyframe
// grant, no secondary push, no fence.
test('(1) a primary nack triggers neither a keyframe grant nor a secondary push (diagnostic-only)', async () => {
  const headlessWorker = worker();
  const spies = makeSpies();
  configureDeps(headlessWorker, spies);
  const primaryWs = {
    readyState: 1, clientId: 'primary-client', socketGeneration: 1,
    frameProtocol: 2, _keyframeSeqBySession: new Map(),
  };
  const session = { id: 's-nack-primary', _ptyCols: 80, _ptyRows: 24, clients: [], _primaryWs: primaryWs };
  const ctx = context(session, primaryWs);

  await dispatchWs(ctx, {
    type: 'nack', id: session.id, disposition: 'rejected-dims',
    fence: { viewportCols: 100, viewportRows: 30, phase: 'state-sync' },
    cols: 100, rows: 30, recoveryAllowed: true,
  });

  assert.equal(spies.calls.requestKeyframeGrant.length, 0, 'a nack never requests a keyframe grant any more');
  assert.equal(spies.calls.pushSecondarySnapshots.length, 0, 'a nack never triggers a secondary push any more');
});

test('(2) a non-primary nack ALSO triggers neither a keyframe grant nor a secondary push (the old regression pin is now the same for every role)', async () => {
  const headlessWorker = worker();
  const spies = makeSpies();
  configureDeps(headlessWorker, spies);
  const primaryWs = { readyState: 1, clientId: 'primary-client', socketGeneration: 1, frameProtocol: 2 };
  const secondaryWs = {
    readyState: 1, clientId: 'secondary-client', socketGeneration: 1,
    frameProtocol: 2, _keyframeSeqBySession: new Map(),
  };
  const session = { id: 's-nack-secondary', _ptyCols: 80, _ptyRows: 24, clients: [], _primaryWs: primaryWs };
  const ctx = context(session, secondaryWs);

  await dispatchWs(ctx, {
    type: 'nack', id: session.id, disposition: 'rejected-dims',
    fence: { viewportCols: 100, viewportRows: 30, phase: 'state-sync' },
    cols: 100, rows: 30, recoveryAllowed: true,
  });

  assert.equal(spies.calls.pushSecondarySnapshots.length, 0, 'no secondary push -- the mechanism that read this NACK is deleted');
  assert.equal(spies.calls.requestKeyframeGrant.length, 0);
});

test('(3) primary frame-receipt requests a keyframe grant, never a secondary push', async () => {
  const headlessWorker = worker();
  const spies = makeSpies();
  configureDeps(headlessWorker, spies);
  const primaryWs = {
    readyState: 1, clientId: 'primary-client', socketGeneration: 1,
    frameProtocol: 2, _keyframeSeqBySession: new Map(),
  };
  const session = { id: 's-receipt-primary', _ptyCols: 80, _ptyRows: 24, clients: [], _primaryWs: primaryWs };
  const ctx = context(session, primaryWs);

  await dispatchWs(ctx, {
    type: 'frame-receipt', id: session.id, disposition: 'rejected-dims',
    cols: 100, rows: 30, seq: 1,
  });

  assert.equal(spies.calls.requestKeyframeGrant.length, 1, 'expected exactly one keyframe grant for the primary');
  assert.equal(spies.calls.pushSecondarySnapshots.length, 0, 'a primary frame-receipt must never trigger a secondary push');
});

// (delivery-path reset): handleFrameReceipt's rejected-*/reseed dispositions are now
// just the plain keyframe relay through the 250ms floor for EVERY role -- the
// primary-vs-secondary distinction (keyframe grant for the primary, secondary push otherwise)
// is deleted, so a non-primary frame-receipt gets the same keyframe-grant treatment as test (3).
test('(4) a non-primary frame-receipt ALSO requests a keyframe grant, never a secondary push (no more role distinction)', async () => {
  const headlessWorker = worker();
  const spies = makeSpies();
  configureDeps(headlessWorker, spies);
  const primaryWs = { readyState: 1, clientId: 'primary-client', socketGeneration: 1, frameProtocol: 2 };
  const secondaryWs = {
    readyState: 1, clientId: 'secondary-client', socketGeneration: 1,
    frameProtocol: 2, _keyframeSeqBySession: new Map(),
  };
  const session = { id: 's-receipt-secondary', _ptyCols: 80, _ptyRows: 24, clients: [], _primaryWs: primaryWs };
  const ctx = context(session, secondaryWs);

  await dispatchWs(ctx, {
    type: 'frame-receipt', id: session.id, disposition: 'rejected-dims',
    cols: 100, rows: 30, seq: 1,
  });

  assert.equal(spies.calls.pushSecondarySnapshots.length, 0, 'secondary push on a receipt is deleted for every role');
  assert.equal(spies.calls.requestKeyframeGrant.length, 1, 'every rejected-* disposition is the plain keyframe relay now');
});
