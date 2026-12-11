'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');



// (TDZ hazard) server/approvals.js must be require()-able
// standalone with stubbed deps — nothing in it may reach back into server.js's
// module scope. This also exercises the buffer bookkeeping and one of the five
// approval-recovery paths against fully stubbed deps.

function makeDeps(overrides = {}) {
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
    dbModule: {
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
    recordSessionDiagnosticUncoalesced: () => {},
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
    memdaClient: { requestJson: async () => ({ status: 200, json: { cleared: 0 } }) },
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
    // The REAL drift module: `driftIfUnrecognized` is the alarm entry point the
    // rescue path calls, so the harness must exercise the production logic, not a stub.
    approvalDrift: require('../../../lib/approval-drift'),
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
    logger: { log() {}, warn() {}, error() {} },
    ...overrides,
  };
}

function deliveryNoticeHarness() {
  const session = { id: 'delivery-notice', cmd: 'codex', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const frames = [];
  const attention = S.createApprovalAttentionRuntime({
    getSession: id => sessions.get(id), sequenceBase: () => 1000,
    markServerSessionTurnClosed: () => {}, recordSessionDiagnostic: () => {},
    broadcastAttention: frame => frames.push(frame),
    recordRuntimeApprovalRequested: () => ({ record: {} }),
    markTerminalLifecycleChanged: () => {}, broadcastToSession: () => {},
  });
  const deps = makeDeps({ sessions,
    resolveApprovalSessionProvider: () => ({ ok: true, providerId: 'codex' }),
    providerIdForSession: () => 'codex',
    publishApprovalAttention: attention.publish,
    clearDeliveryBlockedAttention: attention.clearDeliveryBlocked,
    approvalAttentionFrame: attention.frame,
  });
  let sequence = 0;
  let fingerprint = 'same-provider-prompt';
  let resolutions = 0;
  const resolvedApprovalIds = [];
  const identities = [];
  const outcomes = [];
  deps.runtimeApprovals = { ...deps.runtimeApprovals,
    nextShadowRuntimeApprovalId: () => `shadow:notice:${++sequence}`,
    recordRuntimeApprovalRequested: async () => ({ record: { status: 'pending' } }),
    recordRuntimeApprovalResolved: async (_dbModule, approvalId) => {
      resolutions += 1;
      resolvedApprovalIds.push(approvalId);
      return { record: {} };
    },
  };
  deps.approvalAgent = { ...deps.approvalAgent,
    classifyProviderInteraction: () => ({ valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: fingerprint, providerId: 'codex' },
    }),
    handleApprovalCheck: async (_id, _session, _text, _broadcast, _provider, _worker, options) => {
      identities.push(options.runtimeEpisodeIdentity);
      const outcome = outcomes.shift();
      assert.ok(outcome, 'every check must have a scripted outcome');
      if (!outcome.release) return outcome.result;
      return { handled: false, reasonCode: 'approval_budget_exhausted', terminalEpisode: {
        approvalId: options.runtimeEpisodeIdentity.approvalId,
        ctmSessionId: session.id, provider: 'codex', providerRequestIds: [fingerprint],
        phase: 'terminal', outcome: 'unavailable',
        delivery: { state: 'not_sent', reasonCode: 'prompt_not_stable', attemptId: 'notice-attempt' },
        ...outcome.terminalOverrides,
      } };
    },
  };
  const approvals = S.createApprovals(deps);
  async function detect(outcome, nextFingerprint = fingerprint) {
    fingerprint = nextFingerprint;
    outcomes.push(outcome);
    approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'recheck');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(approvals.isBufferReviewing(session.id), false);
    return attention.frame(session.id);
  }
  return {
    session, attention, frames, identities, detect,
    resolutions: () => resolutions,
    resolvedApprovalIds: () => resolvedApprovalIds,
  };
}

function driftHarness(reasonCode) {
  const session = { id: 's-drift-unknown', cmd: 'codex', clients: [] };
  const diagnostics = [];
  const deps = makeDeps({
    sessions: new Map([[session.id, session]]),
    recordSessionDiagnostic: (sessionId, kind, details) => diagnostics.push({ sessionId, kind, details }),
    resolveApprovalSessionProvider: () => ({ ok: true, providerId: 'codex' }),
    providerIdForSession: () => 'codex',
    approvalProviders: { getProvider: () => null, detectProvider: () => null },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({ valid: false, reasonCode, interaction: null, context: null }),
  };
  return { session, diagnostics, approvals: S.createApprovals(deps) };
}

function driftDiagnostics(diagnostics) {
  return diagnostics.filter(d => d.kind === 'unrecognized-approval-prompt');
}
exports.makeDeps = makeDeps;
exports.deliveryNoticeHarness = deliveryNoticeHarness;
exports.driftHarness = driftHarness;
exports.driftDiagnostics = driftDiagnostics;
