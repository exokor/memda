'use strict';

// "Old-host replay": replaying the fixture's shape end-to-end through the
// SERVER-SIDE publish path (server/approvals.js's not-handled branch)
// must produce exactly one approval-attention frame with
// kind:'delivery_blocked', reasonCode:'host_contract_mismatch' — zero
// keystrokes, zero further samples. The evidence-contract half (why
// handleApprovalCheck returns this reasonCode from the old-host snapshot
// shape) is covered elsewhere (tests/approval-snapshot-contract.test.js
// covers it); this test proves the publish half wired on top of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createApprovals } = require('../server/approvals');
const { APPROVAL_REASON, isApprovalReason } = require('../lib/approval-reason-codes');

const FIXTURE = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'approval-liveness', 'old-host-writes-pending.json'), 'utf8',
));

function makeDeps(overrides = {}) {
  const sessions = overrides.sessions || new Map();
  const publishedFrames = [];
  const deps = {
    crypto,
    approvalAgent: {
      getApprovalBlocklistPolicyRevision: () => 'fixture-policy',
      humanInputGeneration: () => 0,
      isPlanApprovalPrompt: () => false,
      classifyProviderInteraction: () => ({
        valid: true,
        context: { toolName: 'Bash command', command: 'git status' },
        interaction: { promptId: FIXTURE.samples[0].fp, approval: { options: [] } },
      }),
      // The evidence-contract outcome for the old-host fixture: every
      // sample answers writesPending:true with no contractVersion, so the
      // snapshot layer fails closed as host_contract_mismatch — terminal,
      // one sample, zero keystrokes. Stubbed here per this test's own header
      // note: that mapping is covered elsewhere, not this test's.
      handleApprovalCheck: async () => ({ handled: false, reasonCode: 'host_contract_mismatch' }),
    },
    dbModule: {
      addApprovalObservation: async () => 1,
      addApprovalDecision: async () => 1,
      getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }),
    },
    sessions,
    isStartupMaintenanceQuiet: () => false,
    detachOwnerMutation: async (label, fn) => fn(),
    approvalObsBatcher: { enqueue: () => { throw new Error('no batcher in test'); } },
    recordSessionDiagnostic: () => {},
    runtimeApprovals: {
      nextShadowRuntimeApprovalId: () => 'runtime-approval-old-host-1',
      recordRuntimeApprovalRequested: () => {},
      recordRuntimeApprovalResolved: async () => ({}),
      approvalStatusFromDecision: () => 'approved',
    },
    publishApprovalAttention: (sessionId, state, reason) => {
      publishedFrames.push({ sessionId, state, reason });
      return { seq: publishedFrames.length, state };
    },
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
    resolveApprovalSessionProvider: () => ({ ok: true, providerId: 'codex' }),
    providerIdForSession: () => 'codex',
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
    _publishedFrames: publishedFrames,
  };
  deps.approvalAgent = {
    getApprovalBlocklistPolicyRevision: () => 'fixture-policy',
    humanInputGeneration: () => 0,
    ...deps.approvalAgent,
  };
  return deps;
}

test('old-host-writes-pending replay produces exactly one delivery_blocked/host_contract_mismatch frame', async () => {
  const sessionId = FIXTURE.sessionId;
  const session = { id: sessionId, clients: [] };
  const sessions = new Map([[sessionId, session]]);
  const deps = makeDeps({ sessions });
  const approvals = createApprovals(deps);

  approvals.handleApprovalDetection(sessionId, 'Would you like to run the following command?\n$ git status', FIXTURE.provider, 'recheck');
  // handleApprovalCheck resolves asynchronously (a Promise); flush microtasks.
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const deliveryBlockedFrames = deps._publishedFrames.filter(f => f.state?.kind === 'delivery_blocked');
  assert.equal(deliveryBlockedFrames.length, FIXTURE.expectedAfterFix.deliveryBlockedFrames);
  assert.equal(deliveryBlockedFrames[0].state.reasonCode, FIXTURE.expectedAfterFix.reasonCode);
  assert.equal(deliveryBlockedFrames[0].state.actionSurface, 'pending');
  assert.equal(deliveryBlockedFrames[0].state.actionable, true);
  assert.deepEqual([...deliveryBlockedFrames[0].state.actions].sort(),
    ['approve_now', 'pause_auto', 'retry']);
  assert.equal(deliveryBlockedFrames[0].sessionId, sessionId);
});

test('(end-to-end evidence): the fixture samples, replayed through the REAL _currentProviderInteraction, produce evidenceCode host_contract_mismatch in exactly one sample call, which then drives the publish half', async () => {
  // Part 1: the evidence-contract half, for real (not stubbed) — drive the
  // fixture's contractVersion-less writesPending:true samples through
  // approval-agent.js's own `_currentProviderInteraction` via a
  // snapshotProvider (same direct-injection pattern
  // tests/approval-snapshot-contract.test.js uses), and assert the
  // resulting evidenceCode is host_contract_mismatch — zero retries, exactly
  // one sample call (matching the fixture's own
  // expectedAfterFix.sampleCalls:1).
  const approvalAgent = require('../approval-agent');
  const CODEX_APPROVAL = [
    'Would you like to run the following command?',
    'Reason: Inspect the local repository.',
    '$ git status',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
  const classified = approvalAgent.classifyProviderInteraction(CODEX_APPROVAL, FIXTURE.provider);
  assert.equal(classified.valid, true, 'fixture text must classify as a valid codex approval');

  let sampleCalls = 0;
  const snapshotProvider = async () => {
    sampleCalls += 1;
    const sample = FIXTURE.samples[0];
    // The fixture's own recorded shape (tests/fixtures/approval-liveness/
    // old-host-writes-pending.json): present text, writesPending:true, and
    // NO contractVersion field at all — the old-host contract-skew shape.
    return {
      state: sample.missing ? 'missing' : 'present',
      missing: sample.missing,
      text: CODEX_APPROVAL,
      fp: sample.fp,
      writesPending: sample.writesPending,
    };
  };

  const result = await approvalAgent._currentProviderInteraction(
    FIXTURE.sessionId, classified.interaction, null, snapshotProvider,
  );
  assert.equal(result.unavailable, true);
  assert.equal(result.terminal, true);
  assert.equal(result.evidenceCode, FIXTURE.expectedAfterFix.reasonCode);
  assert.equal(result.evidenceCode, 'host_contract_mismatch');
  assert.equal(sampleCalls, FIXTURE.expectedAfterFix.sampleCalls, 'zero retries — the function itself never re-samples');
  assert.equal(isApprovalReason(result.evidenceCode), true, 'the evidence code must itself be a closed-enum reasonCode (this is exactly what handleApprovalCheck forwards outward)');

  // Part 2: the publish half, driven by that SAME real evidenceCode (not a
  // hand-picked literal) — proves the mapping end-to-end within this file, not
  // split across two independently-trusted halves.
  const sessionId = FIXTURE.sessionId;
  const session = { id: sessionId, clients: [] };
  const sessions = new Map([[sessionId, session]]);
  const deps = makeDeps({
    sessions,
    approvalAgent: {
      isPlanApprovalPrompt: () => false,
      getApprovalBlocklistPolicyRevision: () => 'fixture-policy',
      humanInputGeneration: () => 0,
      classifyProviderInteraction: () => ({
        valid: true,
        context: { toolName: 'Bash command', command: 'git status' },
        interaction: { promptId: FIXTURE.samples[0].fp, approval: { options: [] } },
      }),
      // The real evidenceCode from Part 1 above, not a re-typed literal.
      handleApprovalCheck: async () => ({ handled: false, reasonCode: result.evidenceCode }),
    },
  });
  const approvals = createApprovals(deps);
  approvals.handleApprovalDetection(sessionId, CODEX_APPROVAL, FIXTURE.provider, 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const deliveryBlockedFrames = deps._publishedFrames.filter(f => f.state?.kind === 'delivery_blocked');
  assert.equal(deliveryBlockedFrames.length, FIXTURE.expectedAfterFix.deliveryBlockedFrames);
  assert.equal(deliveryBlockedFrames[0].state.reasonCode, 'host_contract_mismatch');
});

test('a not-handled reasonCode with surface "none" publishes nothing', async () => {
  const sessionId = 'session-none-surface';
  const session = { id: sessionId, clients: [] };
  const sessions = new Map([[sessionId, session]]);
  const deps = makeDeps({
    sessions,
    approvalAgent: {
      classifyProviderInteraction: () => ({
        valid: true,
        context: { toolName: 'Bash command', command: 'ls' },
        interaction: { promptId: 'fp-none-surface', approval: { options: [] } },
      }),
      isPlanApprovalPrompt: () => false,
      // Dedup remains internal; exhausted preflight instability is now explicit.
      handleApprovalCheck: async () => ({ handled: false, reasonCode: 'dedup_window' }),
    },
  });
  const approvals = createApprovals(deps);
  approvals.handleApprovalDetection(sessionId, 'Allow once?', 'codex', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deps._publishedFrames.filter(f => f.state?.kind === 'delivery_blocked').length, 0);
});

test('the full enum — only human surfaces (chip/pending) publish; none/log never do', async () => {
  let n = 0;
  for (const [code, entry] of Object.entries(APPROVAL_REASON)) {
    n += 1;
    const sessionId = `session-enum-${n}`;
    const session = { id: sessionId, clients: [] };
    const sessions = new Map([[sessionId, session]]);
    const deps = makeDeps({
      sessions,
      approvalAgent: {
        classifyProviderInteraction: () => ({
          valid: true,
          context: { toolName: 'Bash command', command: 'echo hi' },
          interaction: { promptId: `fp-enum-${n}`, approval: { options: [] } },
        }),
        isPlanApprovalPrompt: () => false,
        handleApprovalCheck: async () => ({ handled: false, reasonCode: code }),
      },
    });
    const approvals = createApprovals(deps);
    approvals.handleApprovalDetection(sessionId, 'Allow once?', 'codex', 'recheck');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    const frames = deps._publishedFrames.filter(f => f.state?.kind === 'delivery_blocked');
    if (entry.surface === 'chip' || entry.surface === 'pending') {
      assert.equal(frames.length, 1, `${code} (surface:${entry.surface}) must publish exactly one delivery_blocked frame`);
      assert.equal(frames[0].state.reasonCode, code);
    } else {
      // 'none' (auto-retryable/sub-second) and 'log' (never a
      // human-facing surface by lib/approval-reason-codes.js's own doc
      // comment) both stay silent.
      assert.equal(frames.length, 0, `${code} (surface:${entry.surface}) must publish nothing`);
    }
  }
  assert.ok(n > 0);
});

test('(log surface): legacy_boolean is documented as never human-facing and must publish nothing', async () => {
  const sessionId = 'session-legacy-boolean';
  const session = { id: sessionId, clients: [] };
  const sessions = new Map([[sessionId, session]]);
  const deps = makeDeps({
    sessions,
    approvalAgent: {
      classifyProviderInteraction: () => ({
        valid: true,
        context: { toolName: 'Bash command', command: 'ls' },
        interaction: { promptId: 'fp-legacy-boolean', approval: { options: [] } },
      }),
      isPlanApprovalPrompt: () => false,
      // A bare boolean `false` (an old caller / not-yet-migrated provider
      // lane) is wrapped by server/approvals.js's own reasonCode fallback —
      // simulate that wrapped shape directly.
      handleApprovalCheck: async () => ({ handled: false, reasonCode: 'legacy_boolean' }),
    },
  });
  const approvals = createApprovals(deps);
  approvals.handleApprovalDetection(sessionId, 'Allow once?', 'codex', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deps._publishedFrames.filter(f => f.state?.kind === 'delivery_blocked').length, 0);
});

// ---------------------------------------------------------------------------
// The FAST PATH's own terminal reason.
// approval-agent.js's fast path used to hard-code
// `execution.sent === true ? 'transition_unverified' : 'approval_budget_exhausted'`,
// discarding the episode's real terminal evidence code. On the live incident
// the chip/Needs-You/log/observation therefore all read
// "approval_budget_exhausted" for what was actually a host contract skew, and
// headless_snapshot_timeout / headless_mirror_missing were unreachable from the
// fast path entirely. This test drives the REAL handleApprovalCheck (nothing
// about the agent stubbed) with the fixture's old-host snapshot shape.
// ---------------------------------------------------------------------------

const dbPath = require.resolve('../db');
let savedDbCache;

test('the REAL fast path forwards the episode\'s terminal evidence code (host_contract_mismatch), never the budget fallback', async (t) => {
  // Both the agent and owner facade capture dependencies at module load.
  // Earlier evidence-only tests loaded them before this isolated DB mock.
  const capturedPaths = [require.resolve('../approval-agent'), require.resolve('../db-owner-client')];
  const capturedModules = capturedPaths.map(modulePath => require.cache[modulePath]);
  for (const modulePath of capturedPaths) delete require.cache[modulePath];
  t.after(() => {
    capturedPaths.forEach((modulePath, index) => {
      if (capturedModules[index]) require.cache[modulePath] = capturedModules[index];
      else delete require.cache[modulePath];
    });
  });
  savedDbCache = require.cache[dbPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      findApprovalRuleBySignature: () => null,
      listApprovalRules: () => [],
      addApprovalDecision: () => 1,
      incrementApprovalRuleMatch: () => {},
      upsertApprovalRule: () => {},
      getSetting: (_key, fallback) => fallback,
      listPermRules: () => [],
      isRuntimeApprovalTerminal: () => false,
    },
  };
  t.after(() => {
    if (savedDbCache) require.cache[dbPath] = savedDbCache;
    else delete require.cache[dbPath];
  });

  const approvalAgent = require('../approval-agent');
  const CODEX_APPROVAL = [
    'Would you like to run the following command?',
    '',
    'Reason: Inspect the local repository.',
    '',
    '  $ git status',
    '',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    '',
    'Press enter to confirm or esc to cancel',
  ].join('\n');

  const sessionId = `c1-old-host-${Date.now()}`;
  const writes = [];
  const session = { id: sessionId, writes, ptyProcess: { write: data => writes.push(data) } };

  let samples = 0;
  const snapshotProvider = async () => {
    samples += 1;
    // The old-host shape: present viewport text, writesPending:true, and NO
    // contractVersion field at all.
    return {
      state: 'present',
      missing: false,
      text: CODEX_APPROVAL,
      fp: FIXTURE.samples[0].fp,
      writesPending: true,
      frameGeneration: samples,
      queueWaitMs: 5,
    };
  };

  const logLines = [];
  const realLog = console.log;
  const realWarn = console.warn;
  console.log = (...args) => { logLines.push(args.join(' ')); };
  console.warn = (...args) => { logLines.push(args.join(' ')); };
  let result;
  try {
    result = await approvalAgent.handleApprovalCheck(
      sessionId, session, CODEX_APPROVAL, () => {}, 'codex', null,
      { snapshotProvider, verifySnapshotProvider: async () => '', verifyDelayMs: 1 },
    );
  } finally {
    console.log = realLog;
    console.warn = realWarn;
  }

  assert.equal(result.handled, false);
  assert.equal(result.reasonCode, 'host_contract_mismatch',
    'the fast path must forward the episode\'s real terminal evidence code, not approval_budget_exhausted');
  assert.equal(isApprovalReason(result.reasonCode), true);
  assert.equal(samples, 1, 'a terminal contract mismatch is not retryable — exactly one sample');
  assert.deepEqual(writes, [], 'zero keystrokes');
  const hostLines = logLines.filter(line => line.includes('[approval-host]'));
  assert.equal(hostLines.length, 1, `exactly one [approval-host] line, got ${hostLines.length}`);
  assert.match(hostLines[0], /evidenceCode=host_contract_mismatch/);
  assert.equal(logLines.filter(line => line.includes('[approval-breaker]')).length, 0,
    'a never-sent delivery must never open the breaker');
});
