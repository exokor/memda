'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const stateSync = require('../lib/ws/state-sync');
const { dispatchWs } = require('../lib/ws-router');

const ROOT = path.resolve(__dirname, '..');
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const stateSyncSource = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'state-sync.js'), 'utf8');
const frameEmitterSource = fs.readFileSync(path.join(ROOT, 'lib', 'state-sync', 'frame-emitter.js'), 'utf8');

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

function configureCurrentDeps(headlessWorker) {
  stateSync.configure({
    recordSessionDiagnostic: () => {},
    FRAME_PROTOCOL_V2: 2,
    _stateSyncClientLedger: ledger(),
    _noteTypingInteraction: () => {},
    headlessWorker,
    _reportWorkerIpc: () => {},
    admitV2ContentRecovery: () => true,
    markV2ContentRecoveryConsumed: () => {},
    _requestKeyframeGrant: () => {},
    _pushSecondarySnapshots: async () => {},
    // Every
    // `_invalidBaseline` mutation now goes through these two server.js-owned wrappers.
    _fenceClient: () => false,
    _unfenceClient: () => false,
    CTM_STATE_SYNC_RECEIPTS_ENABLED: true,
    _ackStallSeqFreezeState: new Map(),
    shouldClearHealStateOnPaintedReceipt: () => false,
    _ackStallHealState: new Map(),
    _attachmentReconcilers: { getAckStallBudget: () => ({ episodeReset: () => {} }) },
    geometry: { dimensions: () => null, recordDimensions: () => {} },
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

function context(session) {
  return {
    getSession: (id) => id === session.id ? session : null,
    ws: {
      readyState: 1, clientId: 'client-a', socketGeneration: 1,
      frameProtocol: 2, _keyframeSeqBySession: new Map(),
    },
  };
}

test('StateSync handlers accept current dependencies after activation retirement', async () => {
  const headlessWorker = worker();
  configureCurrentDeps(headlessWorker);
  const session = { id: 's1', _ptyCols: 80, _ptyRows: 24, clients: [] };
  const ctx = context(session);

  await assert.doesNotReject(() => dispatchWs(ctx, {
    type: 'ack', id: 's1', seq: 1, contentVerified: true, resumeGeneration: 1,
  }));
  await assert.doesNotReject(() => dispatchWs(ctx, {
    type: 'nack', id: 's1', disposition: 'rejected-grid',
    fence: { viewportCols: 80, viewportRows: 24, phase: 'state-sync' }, cols: 80, rows: 24,
  }));
  await assert.doesNotReject(() => dispatchWs(ctx, {
    type: 'frame-receipt', id: 's1', disposition: 'rejected-stale-seed', seq: 1,
  }));
  await assert.doesNotReject(() => dispatchWs(ctx, {
    type: 'snapshot', id: 's1', cols: 80, rows: 24,
  }));
  assert.ok(headlessWorker.posted.some((message) => message.type === 'serialize'));
});

test('server StateSync configuration and handlers have no retired activation dependency', () => {
  const start = serverSource.indexOf('wsStateSyncApi.configure({');
  const end = serverSource.indexOf('\n});\nwsStateSyncApi.register();', start);
  assert.ok(start >= 0 && end > start, 'StateSync server configuration must remain discoverable');
  const config = serverSource.slice(start, end);
  for (const retired of [
    '_terminalActivationRegistry', '_sendTerminalActivationMessage',
    '_promoteTerminalLiveFrameAck', '_fenceActivationEpoch', 'activationOwnsRestoreProjection',
  ]) {
    assert.doesNotMatch(config, new RegExp(`\\b${retired}\\b`), `${retired} leaked into server configuration`);
    assert.doesNotMatch(stateSyncSource, new RegExp(`\\b${retired}\\b`), `${retired} leaked into StateSync handler`);
  }
  assert.doesNotMatch(serverSource, /activation-refusal-payload/,
    'server must not retain an unused activation-refusal compatibility import');
});

test('server snapshot path has no retired activation history-seed delivery path', () => {
  for (const retired of [
    'terminal-seed-delivery-flight',
    'terminal-row-history-projection',
    'terminal-seed-compose',
    'createHistoryProjectionService',
    'historySeedId',
    'composeNativeSeed',
    'composeRowHistoryProjection',
    'authorizeSeedAppend',
    'terminalActivationHistoryLineCap',
  ]) {
    assert.doesNotMatch(serverSource, new RegExp(`\\b${retired}\\b`),
      `${retired} leaked into the authoritative snapshot server path`);
  }
  assert.doesNotMatch(frameEmitterSource, /historySeedId/,
    'restore acknowledgement deduplication must use its per-client sequence, not a retired history seed credential');
});

test('client StateSync admits frames without retired activation payload metadata', () => {
  const clientSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/public/js/state-sync-client.js');
  const dashboardSource = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const nackFenceSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'frame-nack-fence.js'), 'utf8');
  const functionOrder = fs.readFileSync(path.join(ROOT, 'public', 'js', 'dashboard-client-function-order.json'), 'utf8');
  for (const retired of [
    'activationPayloadGate', '_acceptTerminalActivationPayload',
    '_activationPayloadGateState', '_ctmActivationPayloadAdmitted', 'activationPlanMode',
    '_activationEpochCauseForReason', '_recordActivationEpochCoalesced',
    '_shouldCoalesceActivationBegin', '_activationTransactionAgeDecision',
    '_expireAgedActivationTransaction', 'activationFrameDecision',
  ]) {
    assert.doesNotMatch(clientSource, new RegExp(`\\b${retired}\\b`), `${retired} leaked into StateSync client`);
    assert.doesNotMatch(dashboardSource, new RegExp(`\\b${retired}\\b`), `${retired} leaked into dashboard StateSync path`);
    assert.doesNotMatch(functionOrder, new RegExp(`\\b${retired}\\b`), `${retired} leaked into function-order metadata`);
  }
  assert.doesNotMatch(nackFenceSource, /activationEpoch|lastPayloadSerial/,
    'nack fences must contain only viewport dimensions and StateSync phase');
});
