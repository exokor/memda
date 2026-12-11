'use strict';

// Before this change, checkAutoApproval() re-tested the hint regex against the WHOLE
// pending buffer (up to 16,384 chars, sliced to 8,192) on every PTY chunk — profile
// attributes 914 ms / 120 s self to that call. Now it tests
// `buf.hintTail + data` only, where buf.hintTail is the last HINT_TAIL_CHARS (64) of
// the previous pending text; a hit latches buf.hinted until the buffer is dispatched.
//
// The regex's longest literal alternative is "run this command" (16 chars), so 64 > 16
// and any match that straddles a chunk boundary cannot start more than 64 chars back.
//
// Call-count evidence only (no timing): the regex input length is
// measured with a RegExp.prototype.test spy, installed in before() and restored in
// after() (test hygiene: no top-level global mutation without restore).

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createApprovals } = require('../server/approvals');

// The tail must exceed the longest literal alternative of the hint regex.
const LONGEST_HINT_ALTERNATIVE = 'run this command';

function isHintRegex(re) {
  return re instanceof RegExp
    && re.source.includes('do you want')
    && re.source.includes(LONGEST_HINT_ALTERNATIVE);
}

// --- regex spy (lengths only; never time) ------------------------------------
let hintInputLengths = [];
let _origTest = null;
function installHintSpy() {
  hintInputLengths = [];
  _origTest = RegExp.prototype.test;
  RegExp.prototype.test = function (s) {
    if (isHintRegex(this)) hintInputLengths.push(String(s).length);
    return _origTest.call(this, s);
  };
}
function removeHintSpy() {
  if (_origTest) { RegExp.prototype.test = _origTest; _origTest = null; }
}

// --- deps: copied from tests/approval-delivery-old-host.test.js (proven to construct
// createApprovals with the real sub-factories); only the fields this test needs matter.
function makeDeps(overrides = {}) {
  const sessions = overrides.sessions || new Map();
  const postMessages = [];
  const deps = {
    crypto,
    approvalAgent: {
      getApprovalBlocklistPolicyRevision: () => 'fixture-policy',
      humanInputGeneration: () => 0,
      isPlanApprovalPrompt: () => false,
    },
    dbModule: {
      addApprovalObservation: async () => 1,
      addApprovalDecision: async () => 1,
      getDomainDb: () => ({ prepare: () => ({ all: () => [] }) }),
    },
    sessions,
    isStartupMaintenanceQuiet: () => false,
    detachOwnerMutation: async (label, fn) => fn(),
    approvalObsBatcher: { enqueue: () => {} },
    recordSessionDiagnostic: () => {},
    runtimeApprovals: {
      nextShadowRuntimeApprovalId: () => 'runtime-approval-hint-tail-1',
      recordRuntimeApprovalRequested: () => {},
      recordRuntimeApprovalResolved: async () => ({}),
      approvalStatusFromDecision: () => 'approved',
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
    headlessWorker: { postMessage: (msg) => { postMessages.push(msg); } },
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
    _postMessages: postMessages,
  };
  return deps;
}

function makeInteractiveSession(id) {
  return { id, clients: [] };
}

function clearAllTimers(approvals) {
  for (const buf of approvals.autoApprovalBuffers.values()) {
    if (buf.deferredTimer) clearTimeout(buf.deferredTimer);
  }
  approvals.autoApprovalBuffers.clear();
}

before(() => installHintSpy());
after(() => removeHintSpy());
beforeEach(() => { hintInputLengths.length = 0; });

test('1,000 hint-free chunks of 64 bytes → regex input ≤ 128 chars per call', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'ac4a-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  const chunk = 'z'.repeat(64); // no alternative in the regex matches this
  for (let i = 0; i < 1000; i += 1) approvals.checkAutoApproval(sessionId, session, chunk);

  assert.ok(hintInputLengths.length > 0, 'the hint regex must have been exercised');
  const max = Math.max(...hintInputLengths);
  assert.ok(max <= 128, `regex input must stay bounded at 64-tail + 64-chunk = 128, saw ${max}`);
  assert.ok(max >= 64, 'a hit-free run still scans the current chunk');

  // No hint ever matched → the buffer is never dispatched.
  assert.equal(deps._postMessages.length, 0, 'a hint-free stream must not dispatch the worker');
  clearAllTimers(approvals);
});

test('a hint split across two chunks ("Do you w" + "ant") is detected', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'ac4b-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, 'Do you w');
  const buf = approvals.getAutoApprovalBuffer(sessionId);
  assert.equal(buf.hinted, false, 'neither chunk alone completes an alternative');
  assert.equal(buf.hintTail, 'Do you w', 'the tail keeps the split prefix');

  buf._workerPending = true; // hold dispatch so the latch is observable before it resets
  approvals.checkAutoApproval(sessionId, session, 'ant');
  assert.equal(buf.hinted, true, 'the tail + chunk pairing completes "do you want"');
  assert.equal(deps._postMessages.length, 0, 'held by the worker-pending gate');

  buf._workerPending = false;
  approvals.dispatchToVtermWorker(sessionId);
  assert.equal(deps._postMessages.length, 1, 'the latched hit dispatches exactly one recheck');
  clearAllTimers(approvals);
});

test('(second split): "appr" + "oval" completes the "approval" alternative', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'ac4b2-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, 'appr');
  const buf = approvals.getAutoApprovalBuffer(sessionId);
  assert.equal(buf.hinted, false);

  buf._workerPending = true;
  approvals.checkAutoApproval(sessionId, session, 'oval');
  assert.equal(buf.hinted, true, 'the two halves join into "approval" across the boundary');
  clearAllTimers(approvals);
});

test('control: the same two chunks WITHOUT the retained tail are missed (the tail is load-bearing)', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'control-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, 'Do you w');
  const buf = approvals.getAutoApprovalBuffer(sessionId);
  buf.hintTail = ''; // simulate a per-chunk scan that only ever looked at the new bytes
  buf.hinted = false;
  buf._workerPending = true; // keep the buffer alive so the miss is observable

  approvals.checkAutoApproval(sessionId, session, 'ant');
  assert.equal(buf.hinted, false, 'without the tail the split hint is not seen');
  clearAllTimers(approvals);
});

test('dispatch resets hinted and hintTail (and pending)', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'ac4c-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, 'proceed?');
  const buf = approvals.getAutoApprovalBuffer(sessionId);

  assert.equal(deps._postMessages.length, 1, 'the hint dispatches');
  assert.equal(buf.hinted, false, 'a dispatched buffer starts unhinted');
  assert.equal(buf.hintTail, '', 'a dispatched buffer starts with an empty tail');
  assert.equal(buf.pending, '', 'a dispatched buffer starts empty');

  // A hint-free chunk after the dispatch must not re-dispatch.
  approvals.checkAutoApproval(sessionId, session, 'z'.repeat(64));
  assert.equal(deps._postMessages.length, 1, 'the reset prevented a stale-tail re-dispatch');
  clearAllTimers(approvals);
});

test('an out-of-band pending clear drops a latched hint (no stale dispatch)', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'oob-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  const buf = approvals.getAutoApprovalBuffer(sessionId);
  buf._workerPending = true; // hold dispatch so the latch persists
  approvals.checkAutoApproval(sessionId, session, 'proceed');
  assert.equal(buf.hinted, true);

  // server/parts/13-remote-terminal.js's _finishRemoteApprovalResponse shape: the
  // buffer is cleared outside this module, without touching the latch fields.
  buf.pending = '';
  buf._workerPending = false;
  buf.lastCheck = 0;
  buf.cooldown = 0;

  approvals.checkAutoApproval(sessionId, session, 'z'.repeat(64));
  assert.equal(buf.hinted, false, 'the cleared buffer must not keep a stale latch');
  assert.equal(buf.hintTail, 'z'.repeat(64), 'the tail restarts from the post-clear chunk');
  assert.equal(deps._postMessages.length, 0, 'a stale latch must not dispatch for text the buffer dropped');
  clearAllTimers(approvals);
});

test('boundary: a hit latched before the 16 KB slice survives it, and the full buffer is never re-scanned', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'slice-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  const buf = approvals.getAutoApprovalBuffer(sessionId);
  buf.reviewing = true; // hold dispatch so the pending buffer can grow past 16384

  approvals.checkAutoApproval(sessionId, session, 'proceed'); // 7 chars: latches hinted
  assert.equal(buf.hinted, true);

  const chunk = 'z'.repeat(64);
  for (let i = 0; i < 300; i += 1) approvals.checkAutoApproval(sessionId, session, chunk); // 19,200 chars → slices
  assert.ok(buf.pending.length <= 16384, 'pending is bounded by the slice');
  assert.equal(buf.hinted, true, 'the latched hit survives the slice even though its text was dropped');
  const max = Math.max(...hintInputLengths);
  assert.ok(max <= 128, `every scan stays ≤ 128 chars even with an 8 KB+ pending buffer, saw ${max}`);

  // Releasing the hold dispatches on the latched hit without re-reading the buffer.
  buf.reviewing = false;
  approvals.checkAutoApproval(sessionId, session, chunk);
  assert.equal(deps._postMessages.length, 1, 'the latched hint still dispatches');
  assert.equal(buf.hinted, false);
  assert.equal(buf.hintTail, '');
  clearAllTimers(approvals);
});

test('needsProviderReconcile term is preserved: an unresolved shadow approval dispatches with no hint', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'reconcile-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  const buf = approvals.getAutoApprovalBuffer(sessionId);
  buf.runtimeApproval = { approvalId: 'ep-1' };
  buf.manualReview = null; // → needsProviderReconcile === true

  approvals.checkAutoApproval(sessionId, session, 'z'.repeat(64));
  assert.equal(buf.hinted, false, 'no hint in this chunk');
  assert.equal(deps._postMessages.length, 1, 'needsProviderReconcile still dispatches without a hint');
  clearAllTimers(approvals);
});

test('dispatchToVtermWorker clears pending/hinted/hintTail when it drops a hint-free buffer', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'drop-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  const buf = approvals.getAutoApprovalBuffer(sessionId);
  buf.pending = 'ordinary streaming output';
  buf.hinted = false;
  buf.hintTail = 'g output';

  approvals.dispatchToVtermWorker(sessionId);

  assert.equal(deps._postMessages.length, 0, 'no hint and nothing to reconcile → no dispatch');
  assert.equal(buf.pending, '', 'the drop path clears pending');
  assert.equal(buf.hinted, false);
  assert.equal(buf.hintTail, '', 'the drop path clears the boundary tail');
  clearAllTimers(approvals);
});

test('a worker session (humanAttention=false) is never scanned', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'worker-session';
  const session = { id: sessionId, clients: [], agentRole: 'worker' };
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, 'Do you want to proceed?');

  assert.equal(hintInputLengths.length, 0, 'the regex must not run for a delegated worker');
  assert.equal(approvals.autoApprovalBuffers.has(sessionId), false, 'no buffer is created');
  assert.equal(deps._postMessages.length, 0);
  clearAllTimers(approvals);
});

test('falsy data never reaches the regex and leaves an empty tail', () => {
  const deps = makeDeps();
  const approvals = createApprovals(deps);
  const sessionId = 'empty-session';
  const session = makeInteractiveSession(sessionId);
  deps.sessions.set(sessionId, session);

  approvals.checkAutoApproval(sessionId, session, '');
  const buf = approvals.getAutoApprovalBuffer(sessionId);

  assert.equal(hintInputLengths.length, 0, 'an empty input short-circuits before .test()');
  assert.equal(buf.hinted, false);
  assert.equal(buf.hintTail, '');
  assert.equal(buf.pending, '');
  assert.equal(deps._postMessages.length, 0);
  clearAllTimers(approvals);
});
