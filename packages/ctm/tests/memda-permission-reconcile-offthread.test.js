'use strict';

// The Memda permission-reconcile
// tick (server.js:33038 -> server/approvals.js's runMemdaPermissionReconcileTick,
// every 15s) used to run synchronous SQLite on the main thread
// (db.listForwardingMemdaPermissionResolutions / listNonTerminalPtyRuntimeApprovals),
// blocking the main loop (attributed main_sync_wait). After this change the reads go through
// the read pool (lib/memda-permission-reconcile-read.js) and the writes stay on
// the existing db-owner-worker mutation path (claimMemdaPermissionResolution /
// commitMemdaPermissionResolution are already DB_OWNER_MUTATION_ACTIONS).

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createApprovals } = require('../server/approvals');
const { reconcileForwardingMemdaPermissions } = require('../lib/memda-permission-reply');

// --- Source pin -------------------------------------------------------
// Extracts one named function's full source text (brace-balanced) so the
// assertion is exact about WHICH function must never touch SQLite on the main
// thread, not just "somewhere in this file".
function extractFunctionSource(source, startPattern) {
  const match = startPattern.exec(source);
  assert.ok(match, `pattern not found: ${startPattern}`);
  let i = match.index + match[0].length;
  while (source[i] !== '{') i += 1;
  const start = match.index;
  let depth = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return source.slice(start, i);
}

const FORBIDDEN_ON_MAIN = [
  '.prepare(',
  'getDomainDb(',
  'db.transaction(',
  'listForwardingMemdaPermissionResolutions(',
  'listNonTerminalPtyRuntimeApprovals(',
];

test('runMemdaPermissionReconcileTick, reconcileForwardingMemdaPermissions, and sweepStalePtyEpisodes never touch SQLite directly', () => {
  const approvalsSrc = fs.readFileSync(path.join(__dirname, '../server/approvals.js'), 'utf8');
  const tickSrc = extractFunctionSource(approvalsSrc, /async function runMemdaPermissionReconcileTick\(/);

  const replySrc = fs.readFileSync(path.join(__dirname, '../lib/memda-permission-reply.js'), 'utf8');
  const reconcileSrc = extractFunctionSource(replySrc, /async function reconcileForwardingMemdaPermissions\(/);

  const recorderSrc = fs.readFileSync(path.join(__dirname, '../lib/runtime-approval-recorder.js'), 'utf8');
  const sweepSrc = extractFunctionSource(recorderSrc, /async function sweepStalePtyEpisodes\(/);

  for (const [label, src] of [['runMemdaPermissionReconcileTick', tickSrc], ['reconcileForwardingMemdaPermissions', reconcileSrc], ['sweepStalePtyEpisodes', sweepSrc]]) {
    for (const needle of FORBIDDEN_ON_MAIN) {
      assert.ok(!src.includes(needle), `${label} must not contain "${needle}"`);
    }
  }
});

// --- Fixtures --------------------------------------------------------
function makeForwardingRow(n) {
  return {
    memda_request_id: `request-${n}`,
    resolution_id: `resolution-${n}`,
    resolution_decision: 'allow',
    resolution_mode: 'once',
    intent_hash: 'a'.repeat(64),
    intent_revision: 1,
    permission_context_id: `context-${n}`,
    session_id: 'ctm-1',
    memda_session_id: `memda-${n}`,
    turn_id: `turn-${n}`,
    tool_call_id: `call-${n}`,
    action_hash: 'b'.repeat(64),
    plan_hash: 'c'.repeat(64),
  };
}

function makeApprovalsDeps(overrides = {}) {
  const sessions = overrides.sessions || new Map();
  return {
    crypto,
    approvalAgent: {
      parseApprovalContext: () => null,
      classifyProviderInteraction: () => ({ valid: false, reasonCode: 'no_context' }),
      isPlanApprovalPrompt: () => false,
      isLiveApprovalPrompt: () => false,
      clearSessionDedup: () => {},
      getApprovalBlocklistPolicyRevision: () => 'policy-v1',
      humanInputGeneration: () => 0,
      _requestHeadlessSnapshot: async () => ({ state: 'present', text: 'live approval frame' }),
    },
    dbModule: overrides.dbModule || {
      addApprovalObservation: async () => 1,
      addApprovalDecision: async () => 1,
      supersedeHeldApprovalDecision: async () => ({ ok: true, changed: 1 }),
      expireStaleHeldApprovalDecision: async () => ({ ok: true, changed: 1 }),
      getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }),
    },
    sessions,
    getSession: id => sessions.get(id),
    isStartupMaintenanceQuiet: () => false,
    detachOwnerMutation: async (label, fn) => fn(),
    approvalObsBatcher: { enqueue: () => { throw new Error('no batcher in test'); } },
    recordSessionDiagnostic: () => {},
    runtimeApprovals: {
      nextShadowRuntimeApprovalId: () => 'runtime-approval-1',
      recordRuntimeApprovalRequested: () => {},
      recordRuntimeApprovalResolved: async () => ({}),
      approvalStatusFromDecision: () => 'approved',
      sweepStalePtyEpisodes: async () => ({ terminalized: 0, examined: 0, errors: [] }),
    },
    publishApprovalAttention: () => ({ seq: 0, state: null }),
    clearDeliveryBlockedAttention: () => ({ seq: 0, state: null }),
    approvalAttentionFrame: () => ({ seq: 0, state: null }),
    broadcastToSession: () => 0,
    memdaClient: overrides.memdaClient || { requestJson: async () => ({ status: 200, json: { cleared: 0 } }) },
    readRequestControlOffThread: async () => ({ rows: [] }),
    isMemdaPermissionTurnLive: () => false,
    closeMemdaPermissionsForClosedRun: async () => ({ rows: [] }),
    resolveMemdaApprovalLifecycle: async () => {},
    runtimeWorkRegistry: { retireTurnWithoutHydration: () => ({ persisted: Promise.resolve() }) },
    completeRuntimeTurnRecord: async () => {},
    reconcileTerminalMemdaRuntimeApprovalMirrorsLib: async () => {},
    buildPermissionBridgeDoctor: ({ orphanedPermissions }) => ({ ok: orphanedPermissions === 0, orphanedPermissions }),
    broadcastRuntimeWorkState: () => {},
    wsSend: () => {},
    markMeaningfulActivity: () => {},
    mobileNotifications: { notifyApproval: () => ({}) },
    dispatchMobileNotification: () => {},
    approvalProviders: { getProvider: () => null, detectProvider: () => null },
    approvalAdmission: { validateProviderInteraction: () => ({ valid: false }), getProviderInteractionContext: () => null },
    approvalDrift: { evaluateDrift: () => null },
    approvalRescueDispatch: { dispatchApprovalRescue: async () => ({ handled: false }) },
    promptIntent: { assessAmbiguity: () => ({ ambiguous: false }), frameFingerprint: () => '' },
    getPromptIntentCache: () => ({ get: () => null }),
    startPromptIntentClassification: () => {},
    promptIntentEnabled: () => false,
    recoveredPromptRescueEnabled: false,
    recoveredPromptLiveSources: new Set(),
    recoveredPromptRescueService: { rememberLiveProviderInteraction: () => {} },
    recoveredPromptCurrentTuple: () => ({}),
    isLiveTerminalSession: () => false,
    stripAnsi: (s) => String(s || ''),
    selectionCardFpForSession: () => null,
    evaluateWaitState: () => ({ kind: 'approval' }),
    resolveApprovalSessionProvider: () => ({ ok: true, providerId: 'claude' }),
    providerIdForSession: () => 'claude',
    markServerSessionTurnClosed: () => {},
    markTerminalLifecycleChanged: () => {},
    deriveApprovalBannerLabel: () => 'Approval needed',
    clearServerWaitingForInput: () => {},
    waitStateSet: () => {},
    headlessWorker: { postMessage: () => {} },
    underTransientLoadSurge: () => false,
    buildSlicedPayloads: async (entries, fn) => { for (const e of entries) fn(e); return []; },
    getBroadcastBuildSliceMs: () => 24,
    perfTracker: { runSyncProbed: (name, fn) => fn() },
    standupLiveStatusForSession: () => 'idle',
    loadScrollbackTail: () => '',
    forEachAsyncSliced: async (items, fn) => { for (const item of items) await fn(item); },
    generateSessionSummaryWithMemdaProvider: async () => ({ text: '' }),
    getServerStartedAt: () => Date.now(),
    env: {},
    logger: overrides.logger || { log() {}, warn() {}, error() {} },
  };
}

test('the tick issues exactly one off-thread read and one claim+commit pair per forwarding row, matching pre-change outcomes', async () => {
  const rows = [makeForwardingRow(1), makeForwardingRow(2)];
  let readCalls = 0;
  const claimCalls = [];
  const commitCalls = [];
  const memdaCalls = [];
  const trackCalls = [];
  const dbModule = {
    async claimMemdaPermissionResolution(input) {
      claimCalls.push(input);
      return { ok: true, code: 'permission_claimed', row: { state_revision: 0 } };
    },
    async commitMemdaPermissionResolution(input) {
      commitCalls.push(input);
      return { ok: true, code: 'permission_committed' };
    },
  };
  const memdaClient = {
    async requestJson(_p, opts) {
      memdaCalls.push(opts);
      return { status: 200, json: { ok: true, code: 'permission_resolved' } };
    },
  };
  const approvals = createApprovals(makeApprovalsDeps({ dbModule, memdaClient }));

  await approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions,
    track: (event, props) => trackCalls.push([event, props]),
    readOffThread: async () => { readCalls += 1; return { forwarding: rows, nonTerminalPty: [] }; },
  });

  assert.equal(readCalls, 1, 'exactly one off-thread read per tick');
  assert.equal(claimCalls.length, 2, 'one claim per forwarding row');
  assert.equal(commitCalls.length, 2, 'one commit per forwarding row');
  assert.equal(memdaCalls.length, 2, 'one Memda forward per forwarding row');
  assert.deepEqual(claimCalls.map(c => c.resolutionId), ['resolution-1', 'resolution-2']);
  assert.deepEqual(trackCalls, [], 'no reconcile-failed telemetry on a clean run');
});

test('a read-pool failure skips the round without a main-thread fallback, and logs once per distinct error', async () => {
  const logCalls = [];
  const trackCalls = [];
  const reconcileCalls = [];
  const approvals = createApprovals(makeApprovalsDeps({
    logger: { log() {}, warn() {}, error: (...args) => logCalls.push(args) },
  }));
  const failingReadOffThread = async () => {
    const error = new Error('memda-permission-reconcile read pool circuit breaker open');
    error.code = 'CTM_READ_POOL_BREAKER_OPEN';
    throw error;
  };

  await approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions: async (input) => { reconcileCalls.push(input); return []; },
    track: (event, props) => trackCalls.push([event, props]),
    readOffThread: failingReadOffThread,
  });
  await approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions: async (input) => { reconcileCalls.push(input); return []; },
    track: (event, props) => trackCalls.push([event, props]),
    readOffThread: failingReadOffThread,
  });

  assert.equal(reconcileCalls.length, 0, 'never falls back to running the forwarding reconcile without rows');
  assert.equal(trackCalls.length, 2, 'telemetry still fires every occurrence');
  assert.equal(trackCalls[0][0], 'memda-permission-reconcile-failed');
  assert.equal(logCalls.length, 1, 'the same error message logs once, not once per tick');
});
