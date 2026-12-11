'use strict';
const S = require('../state');
const pmakeDeps = require('../parts/01-make-deps');
const assert = require('node:assert/strict');
const test = require('node:test');








{ const __split_t = require('../../../server/approvals'); S.createApprovals = __split_t.createApprovals; }
{ const __split_t = require('../../../lib/approval-attention-runtime'); S.createApprovalAttentionRuntime = __split_t.createApprovalAttentionRuntime; }

test('approvals.js is require()-able standalone and createApprovals returns the expected surface', () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  assert.equal(typeof approvals.checkAutoApproval, 'function');
  assert.equal(typeof approvals.cleanAutoApprovalBuffer, 'function');
  assert.equal(typeof approvals.handleApprovalDetection, 'function');
  assert.equal(typeof approvals.handleApprovalRescueMiss, 'function');
  assert.equal(typeof approvals.reconcileOrphanedMemdaPermissions, 'function');
  assert.equal(typeof approvals.reconcileTerminalMemdaRuntimeApprovalMirrors, 'function');
  assert.equal(typeof approvals.aiRescueStuckPermissionWaits, 'function');
  assert.equal(typeof approvals.runApproverWatchdogSweep, 'function');
  assert.equal(typeof approvals.runMemdaPermissionReconcileTick, 'function');
});

test('headless approval replies can append debug snapshots through the extracted module surface', () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  assert.equal(typeof approvals.pushDebugSnapshot, 'function');
  approvals.pushDebugSnapshot('session-1', {
    hasApproval: true,
    providerId: 'claude',
    text: 'Allow once',
    debugLines: ['permission prompt'],
  });
  assert.equal(approvals.approverDebugRings.get('session-1')?.length, 1);

  const server = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /pushDebugSnapshot: _pushDebugSnapshot/,
    'the headless message dispatcher must bind the extracted implementation');
});

test('checkAutoApproval buffers pending output and isBufferReviewing reflects the buffer state', () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  const session = { id: 's1', clients: [] };
  assert.equal(approvals.isBufferReviewing('s1'), false);
  // No approval-shaped hint in the output -> buffered but no worker dispatch.
  approvals.checkAutoApproval('s1', session, 'just some regular output\n');
  const buf = approvals.getAutoApprovalBuffer('s1');
  assert.equal(buf.pending, 'just some regular output\n');
});

test('checkAutoApproval buffers nothing for a delegated worker; an interactive session is unchanged', () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  const prompt = 'Do you want to proceed?\n❯ 1. Yes\n  2. No';
  approvals.checkAutoApproval('w1', { id: 'w1', agentRole: 'worker', clients: [] }, prompt);
  assert.equal(approvals.autoApprovalBuffers.has('w1'), false, 'no auto-approval buffer is created for the worker');
  approvals.checkAutoApproval('i1', { id: 'i1', clients: [] }, 'plain output\n');
  assert.equal(approvals.getAutoApprovalBuffer('i1').pending, 'plain output\n');
});

test('cleanAutoApprovalBuffer removes the session buffer', () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  approvals.getAutoApprovalBuffer('s2');
  approvals.cleanAutoApprovalBuffer('s2');
  assert.equal(approvals.isBufferReviewing('s2'), false);
});

test('recovery path 1: reconcileOrphanedMemdaPermissions is a no-op with zero pending escalations', async () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  const expired = await approvals.reconcileOrphanedMemdaPermissions();
  assert.equal(expired, 0);
});

test('orphan reaper requests Memda-owned rows and never asks liveness about provider rows', async () => {
  let queryInput;
  let livenessChecks = 0;
  const approvals = S.createApprovals(pmakeDeps.makeDeps({
    readRequestControlOffThread: async (action, input) => {
      assert.equal(action, 'pendingEscalations');
      queryInput = input;
      return { rows: [{ session_id: 's1', memda_request_id: '', created_at: '2020-01-01 00:00:00' }] };
    },
    isMemdaPermissionTurnLive: () => { livenessChecks += 1; return false; },
  }));
  assert.equal(await approvals.reconcileOrphanedMemdaPermissions(Date.parse('2026-01-01T00:00:00Z')), 0);
  assert.deepEqual(queryInput, { memdaOnly: true });
  assert.equal(livenessChecks, 0);
});

test('recovery path 5: runApproverWatchdogSweep tolerates an empty buffer set', async () => {
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  await assert.doesNotReject(() => approvals.runApproverWatchdogSweep());
});

test('runMemdaPermissionReconcileTick chains forwarding + the two mirror-reconcile recovery paths', async () => {
  const calls = [];
  const approvals = S.createApprovals(pmakeDeps.makeDeps());
  await approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions: async () => { calls.push('forwarding'); },
    track: () => {},
    // The tick now reads off-thread first; fake it here (no live read pool
    // in this unit test) so the rest of the chain (asserted below) still runs.
    readOffThread: async () => ({ forwarding: [], nonTerminalPty: [] }),
  });
  assert.deepEqual(calls, ['forwarding']);
});

// The reconcile tick must build the pty-sweep args from
// the live `sessions` Map on every run, and must wire a `report` callback that
// a per-row sweep failure can safely call without crashing the tick.
test('runMemdaPermissionReconcileTick wires sweepStalePtyEpisodes with a live-session snapshot and a working report callback', async () => {
  const session = { id: 'live-session', _processGeneration: 3, clients: [] };
  const sessions = new Map([[session.id, session]]);
  let sweepArgs = null;
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.runtimeApprovals = {
    ...deps.runtimeApprovals,
    sweepStalePtyEpisodes: async (dbModuleArg, opts) => {
      sweepArgs = opts;
      // Exercise the report callback the tick wires in the way a real per-row
      // failure would — proves it never throws and never crashes the tick.
      opts.report({ sessionPrefix: 'gone-123', reasonCode: 'episode_reconstruction_invalid:episode_key_invalid' });
      opts.report({ sessionPrefix: 'gone-123', reasonCode: 'episode_reconstruction_invalid:episode_key_invalid' });
      return { terminalized: 0, examined: 1, errors: [{ approvalId: 'pty:x', error: 'x' }] };
    },
  };
  const approvals = S.createApprovals(deps);
  await assert.doesNotReject(() => approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions: async () => {},
    track: () => {},
    readOffThread: async () => ({ forwarding: [], nonTerminalPty: [] }),
  }));
  assert.ok(sweepArgs, 'sweepStalePtyEpisodes was called');
  assert.ok(sweepArgs.liveSessionIds instanceof Set);
  assert.ok(sweepArgs.liveSessionIds.has('live-session'));
  assert.ok(sweepArgs.processGeneration instanceof Map);
  assert.equal(sweepArgs.processGeneration.get('live-session'), 3);
  assert.equal(typeof sweepArgs.report, 'function');
});

test('repeated observations of one unresolved native prompt reuse one pending runtime episode', async () => {
  const session = { id: 's-native', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  let idCount = 0;
  let requestCount = 0;
  let resolveCount = 0;
  const checkOptions = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-fingerprint-1', providerId: 'claude' },
    }),
    handleApprovalCheck: async (...args) => { checkOptions.push(args[6]); return false; },
  };
  deps.runtimeApprovals = {
    ...deps.runtimeApprovals,
    nextShadowRuntimeApprovalId: () => `shadow:episode:${++idCount}`,
    recordRuntimeApprovalRequested: async () => {
      requestCount += 1;
      return { record: { status: 'pending' } };
    },
    recordRuntimeApprovalResolved: async () => {
      resolveCount += 1;
      return { record: { status: 'expired' } };
    },
  };
  const approvals = S.createApprovals(deps);

  for (let i = 0; i < 3; i += 1) {
    approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.equal(idCount, 1);
  assert.equal(requestCount, 1);
  assert.equal(resolveCount, 0, 'not_handled means the provider is still waiting in its native prompt');
  assert.equal(approvals.getAutoApprovalBuffer(session.id).runtimeApproval?.approvalId, 'shadow:episode:1');
  assert.equal(checkOptions.length, 3);
  for (const options of checkOptions) {
    assert.deepEqual(options.runtimeEpisodeIdentity, {
      approvalId: 'shadow:episode:1', sessionId: 's-native', fingerprint: 'prompt-fingerprint-1', providerId: 'claude',
    });
    assert.equal(Object.isFrozen(options.runtimeEpisodeIdentity), true);
  }
});

// A terminal
// never-sent episode is released from the registry
// so the NEXT detection of the same fingerprint gets a fresh identity instead
// of being handed the dead one forever (the livelock this change fixes).
test('normal detection releases a terminal never-sent episode and the next detection gets a fresh ID', async (t) => {
  const session = { id: 'preflight-recover', cmd: 'codex', clients: [] };
  const deps = pmakeDeps.makeDeps({ sessions: new Map([[session.id, session]]), resolveApprovalSessionProvider: () => ({ ok: true, providerId: 'codex' }), providerIdForSession: () => 'codex' });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const rechecks = [];
  deps.headlessWorker = { postMessage: message => rechecks.push(message) };
  const logLines = [];
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  const ids = [];
  let sequence = 0;
  let resolutions = 0;
  deps.runtimeApprovals = { ...deps.runtimeApprovals,
    nextShadowRuntimeApprovalId: () => 'shadow:recover:' + ++sequence,
    recordRuntimeApprovalRequested: async () => ({ record: { status: 'pending' } }),
    recordRuntimeApprovalResolved: async () => { resolutions += 1; return { record: {} }; },
  };
  deps.approvalAgent = { ...deps.approvalAgent,
    classifyProviderInteraction: () => ({ valid: true, context: { toolName: 'Bash', command: 'echo test' }, interaction: { promptId: 'same-prompt', providerId: 'codex' } }),
    handleApprovalCheck: async (_id, _session, _text, _broadcast, _provider, _worker, options) => {
      ids.push(options.runtimeEpisodeIdentity.approvalId);
      if (ids.length === 1) approvals.checkAutoApproval(session.id, session, '\x1b[2J\x1b[HTask running\r\n');
      return { handled: false, reasonCode: 'approval_budget_exhausted', terminalEpisode: ids.length === 1 ? {
        approvalId: ids[0], ctmSessionId: session.id, provider: 'codex', providerRequestIds: ['same-prompt'],
        phase: 'terminal', outcome: 'unavailable', delivery: { state: 'not_sent', reasonCode: 'prompt_not_stable', attemptId: 'approval-attempt-1' },
      } : null };
    },
  };
  const approvals = S.createApprovals(deps);
  for (let i = 0; i < 2; i += 1) {
    approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'recheck');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    if (i === 0) {
      t.mock.timers.tick(1000);
      assert.equal(rechecks.length, 1, 'a redraw received during review must still schedule a live-screen recheck');
      assert.equal(rechecks[0].type, 'recheck');
      assert.equal(rechecks[0].sessionId, session.id);
    }
  }
  assert.notEqual(ids[1], ids[0], 'the second detection must be handed a fresh approvalId, not the released dead one');
  assert.equal(resolutions, 0, 'releasing a terminal episode never resolves/overwrites the ledger row');
  assert.ok(logLines.some(l => l.includes('handleApprovalCheck result:') && l.includes('released=true')),
    `expected a released=true result line, got: ${JSON.stringify(logLines)}`);
});

test('terminal never-sent approval retains a warning without terminal request actions', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  const frame = await harness.detect({ release: true });
  assert.equal(frame.state.kind, 'delivery_blocked');
  assert.equal(frame.state.reasonCode, 'approval_budget_exhausted');
  assert.equal(frame.state.groupKey, 'same-provider-prompt');
  assert.equal(frame.state.requestId, '');
  assert.equal(frame.state.actionable, false);
  assert.deepEqual(frame.state.actions, []);
  assert.equal(harness.resolutions(), 0, 'projection must not overwrite the terminal audit');
});

test('same semantic prompt retains its warning across terminal attempt rotation and a silent check', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  await harness.detect({ release: true });
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'dedup_window' } });
  assert.equal(harness.identities.length, 2);
  assert.notEqual(harness.identities[0].approvalId, harness.identities[1].approvalId);
  assert.equal(frame.state?.kind, 'delivery_blocked');
  assert.equal(frame.state.reasonCode, 'approval_budget_exhausted');
  assert.equal(frame.state.label, 'Approval needed');
  assert.equal(frame.state.groupKey, 'same-provider-prompt');
  assert.equal(frame.state.requestId, '');
  assert.equal(frame.state.interactionId, '');
  assert.equal(frame.state.actionable, false);
  assert.deepEqual(frame.state.actions, []);
  assert.equal(harness.resolutions(), 0);
  assert.equal(harness.frames.some(frame => frame.reason === 'superseded-by-new-prompt'), false);

  const frameCount = harness.frames.length;
  const thirdFrame = await harness.detect({ result: { handled: false, reasonCode: 'dedup_window' } });
  assert.equal(harness.identities.length, 3);
  assert.equal(harness.identities[2].approvalId, harness.identities[1].approvalId,
    'the non-terminal silent check retains the fresh runtime attempt');
  assert.deepEqual(thirdFrame, frame, 'the same unavailable warning projection does not churn');
  assert.equal(harness.frames.length, frameCount, 'the unchanged projection does not broadcast');
  assert.equal(harness.resolutions(), 0);
});

test('a distinct semantic prompt supersedes a prior delivery warning on a silent check', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  await harness.detect({ release: true });
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'dedup_window' } }, 'different-provider-prompt');
  assert.equal(frame.state, null);
  assert.equal(harness.identities[1].fingerprint, 'different-provider-prompt');
  assert.equal(harness.frames.at(-1)?.reason, 'superseded-by-new-prompt');
  assert.equal(harness.resolutions(), 0);
});

test('a handled result clears a released warning while settling only its current pending episode', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  await harness.detect({ release: true });
  const frame = await harness.detect({ result: { handled: true, reasonCode: 'clause_allow' } });
  assert.equal(frame.state, null);
  assert.equal(harness.resolutions(), 1, 'the released terminal record is never rewritten');
  assert.deepEqual(harness.resolvedApprovalIds(), [harness.identities[1].approvalId]);
  assert.notEqual(harness.resolvedApprovalIds()[0], harness.identities[0].approvalId);
});

test('a current nonreleased human failure replaces a released warning with its fresh identity and controls', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  await harness.detect({ release: true });
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'lease_or_writer_rejected' } });
  assert.equal(frame.state?.reasonCode, 'lease_or_writer_rejected');
  assert.equal(frame.state?.requestId, harness.identities[1].approvalId);
  assert.equal(frame.state?.actionable, true);
  assert.deepEqual(frame.state?.actions, ['approve_now', 'retry', 'pause_auto']);
});

test('a nonreleased auto-paused failure retains its resume controls', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'auto_paused' } });
  assert.equal(frame.state?.requestId, harness.identities[0].approvalId);
  assert.equal(frame.state?.actionable, true);
  assert.deepEqual(frame.state?.actions, ['approve_now', 'resume_auto']);
});

test('a legacy delivery warning without a group key fails closed instead of inventing supersession', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  harness.attention.publish(harness.session.id, {
    kind: 'delivery_blocked', state: 'waiting', actionSurface: 'pending',
    label: 'Legacy warning', reasonCode: 'approval_budget_exhausted',
    requestId: 'foreign-runtime-id', interactionId: 'foreign-interaction-id',
    groupKey: '', actionable: true, actions: ['approve_now', 'retry', 'pause_auto'],
  }, 'legacy-fixture');
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'dedup_window' } });
  assert.equal(frame.state?.kind, 'delivery_blocked');
  assert.equal(frame.state?.reasonCode, 'approval_budget_exhausted');
  assert.equal(frame.state?.groupKey, '');
  assert.equal(frame.state?.requestId, '');
  assert.equal(frame.state?.interactionId, '');
  assert.equal(frame.state?.actionable, false);
  assert.deepEqual(frame.state?.actions, []);
  assert.equal(harness.frames.some(frame => frame.reason === 'superseded-by-new-prompt'), false);
});

test('a silent check without a prior warning leaves approval attention empty', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  const frame = await harness.detect({ result: { handled: false, reasonCode: 'dedup_window' } });
  assert.equal(frame.state, null);
});

test('a mismatched terminal tuple cannot release or strip a current pending warning', async () => {
  const harness = pmakeDeps.deliveryNoticeHarness();
  const first = await harness.detect({ result: { handled: false, reasonCode: 'approval_budget_exhausted' } });
  const frame = await harness.detect({ release: true, terminalOverrides: { approvalId: 'mismatched-terminal-id' } });
  assert.equal(harness.identities[1].approvalId, harness.identities[0].approvalId,
    'an untrusted terminal tuple does not release the live runtime episode');
  assert.equal(frame.state?.requestId, first.state?.requestId);
  assert.equal(frame.state?.actionable, true);
  assert.deepEqual(frame.state?.actions, ['approve_now', 'retry', 'pause_auto']);
});

test('ready canary proxy owns Codex approvals and suppresses PTY fast/rescue auto-action', async () => {
  const session = {
    id: 's-codex-owner', cmd: 'codex', clients: [],
    _codexApprovalProxyOwnsApprovals: true,
  };
  let fastCalls = 0;
  let rescueCalls = 0;
  const deps = pmakeDeps.makeDeps({ sessions: new Map([[session.id, session]]) });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    handleApprovalCheck: async () => { fastCalls += 1; return { handled: true }; },
    handleApprovalRescueCandidate: async () => { rescueCalls += 1; return { handled: true }; },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'approval', 'codex', 'recheck');
  approvals.handleApprovalRescueMiss(session.id, {
    rawText: 'approval', providerId: 'codex',
  }, 'rescue');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fastCalls, 0);
  assert.equal(rescueCalls, 0);
});

test('unchanged manual review stays held while a policy revision change rechecks once on the same episode', async () => {
  const session = { id: 's-review-revision', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  let policyRevision = 'policy-v1';
  let checks = 0;
  let ids = 0;
  const rechecks = [];
  const supersessions = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    getApprovalBlocklistPolicyRevision: () => policyRevision,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-review-1', approval: { actionDigest: 'digest-1' } },
    }),
    handleApprovalCheck: async (sid, sess, text, broadcast) => {
      checks += 1;
      broadcast(sid, sess, {
        type: 'approval-decision', decision: 'escalated', decidedBy: 'blocklist',
        label: 'Blocked text match', reasoning: 'Legacy raw-text match; review required.',
        reasonCode: 'policy_ask', actionHash: 'digest-1', decisionId: 100 + checks,
        blocklistPolicyRevision: policyRevision,
      });
      return { handled: true, reasonCode: 'policy_ask' };
    },
  };
  deps.runtimeApprovals = {
    ...deps.runtimeApprovals,
    nextShadowRuntimeApprovalId: () => `shadow:review:${++ids}`,
  };
  deps.headlessWorker = { postMessage: message => rechecks.push(message) };
  deps.dbModule = {
    ...deps.dbModule,
    supersedeHeldApprovalDecision: async input => {
      supersessions.push(input);
      return { ok: true, changed: 1 };
    },
  };
  const approvals = S.createApprovals(deps);
  const detect = async () => {
    approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  };

  await detect();
  await detect();
  assert.equal(checks, 1, 'unchanged hold must not be evaluated every tick');
  assert.equal(ids, 1);
  policyRevision = 'policy-v2';
  await approvals.runApproverWatchdogSweep();
  await approvals.runApproverWatchdogSweep();
  assert.equal(rechecks.filter(message => String(message.requestId).startsWith('approval-policy-')).length, 1,
    'an idle hold schedules one fresh snapshot per changed policy revision');
  await detect();
  await detect();
  assert.equal(checks, 2, 'changed policy is evaluated once');
  assert.equal(ids, 1, 're-evaluation preserves the runtime approval id');
  assert.deepEqual(supersessions, [{
    decisionId: 101, replacementDecisionId: 102,
    sessionId: session.id, permissionContextId: 'prompt-review-1',
  }]);

  policyRevision = 'policy-v3';
  await detect();
  assert.equal(checks, 3);
  assert.equal(ids, 1);
  assert.deepEqual(supersessions[1], {
    decisionId: 102, replacementDecisionId: 103,
    sessionId: session.id, permissionContextId: 'prompt-review-1',
  });
});

test('watchdog preserves a changed-policy recheck while review is in flight and dispatches it once after completion', async () => {
  const session = { id: 's-review-inflight', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  let policyRevision = 'policy-v1';
  let releaseEvaluation;
  let checks = 0;
  const rechecks = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    getApprovalBlocklistPolicyRevision: () => policyRevision,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-review-inflight', approval: { actionDigest: 'digest-inflight' } },
    }),
    handleApprovalCheck: async (sid, sess, text, broadcast) => {
      checks += 1;
      if (checks === 2) await new Promise(resolve => { releaseEvaluation = resolve; });
      broadcast(sid, sess, {
        type: 'approval-decision', decision: 'escalated', decidedBy: 'blocklist',
        label: 'Review', reasoning: 'Review required.', reasonCode: 'policy_ask',
        actionHash: 'digest-inflight', decisionId: 200 + checks,
        blocklistPolicyRevision: policyRevision,
      });
      return {
        handled: true, reasonCode: 'policy_ask', decisionId: 200 + checks,
        auditDecision: 'escalated',
      };
    },
  };
  deps.headlessWorker = { postMessage: message => rechecks.push(message) };
  const approvals = S.createApprovals(deps);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'initial');
  await settle(); await settle();
  policyRevision = 'policy-v2';
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'policy-v2');
  await settle();
  assert.equal(approvals.isBufferReviewing(session.id), true);
  policyRevision = 'policy-v3';
  await approvals.runApproverWatchdogSweep();
  assert.equal(rechecks.length, 0, 'watchdog must not consume an in-flight policy revision');
  releaseEvaluation();
  await settle(); await settle();
  await approvals.runApproverWatchdogSweep();
  await approvals.runApproverWatchdogSweep();
  assert.deepEqual(rechecks.map(message => message.requestId), ['approval-policy-policy-v3']);
});

test('stale async approval result expires only its own inserted audit row and cannot mutate a newer prompt', async () => {
  const session = { id: 's-stale-evaluation', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  let releaseOld;
  let prompt = 'prompt-old';
  const broadcasts = [];
  const attentions = [];
  const expirations = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true, context: { toolName: 'Bash', command: prompt },
      interaction: { promptId: prompt, approval: { actionDigest: `digest-${prompt}` } },
    }),
    handleApprovalCheck: async (sid, sess, text, broadcast) => {
      const ownPrompt = prompt;
      if (ownPrompt === 'prompt-old') await new Promise(resolve => { releaseOld = resolve; });
      broadcast(sid, sess, {
        type: 'approval-decision', decision: 'escalated', decidedBy: 'blocklist',
        label: ownPrompt, reasoning: 'Review required.', reasonCode: 'policy_ask',
        actionHash: `kernel-${ownPrompt}`, decisionId: ownPrompt === 'prompt-old' ? 301 : 302,
        blocklistPolicyRevision: 'policy-v1',
      });
      return {
        handled: true, reasonCode: 'policy_ask', decisionId: ownPrompt === 'prompt-old' ? 301 : 302,
        auditDecision: 'escalated',
      };
    },
  };
  deps.broadcastToSession = (sid, sess, payload) => { broadcasts.push(payload); return 1; };
  deps.publishApprovalAttention = (sid, payload) => { attentions.push(payload); return { seq: 1, state: payload }; };
  deps.dbModule = {
    ...deps.dbModule,
    expireStaleHeldApprovalDecision: async input => { expirations.push(input); return { ok: true, changed: 1 }; },
  };
  const approvals = S.createApprovals(deps);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  approvals.handleApprovalDetection(session.id, 'old frame', 'claude', 'old');
  await settle();
  const oldEpisode = approvals.getAutoApprovalBuffer(session.id).runtimeApproval;
  approvals.getAutoApprovalBuffer(session.id).reviewing = false;
  prompt = 'prompt-new';
  approvals.handleApprovalDetection(session.id, 'new frame', 'claude', 'new');
  await settle(); await settle();
  const newEpisode = approvals.getAutoApprovalBuffer(session.id).runtimeApproval;
  assert.notEqual(newEpisode, oldEpisode);
  const projectionsBefore = { broadcasts: broadcasts.length, attentions: attentions.length, episode: newEpisode };
  releaseOld();
  await settle(); await settle();

  assert.equal(broadcasts.length, projectionsBefore.broadcasts);
  assert.equal(attentions.length, projectionsBefore.attentions);
  assert.equal(approvals.getAutoApprovalBuffer(session.id).runtimeApproval, projectionsBefore.episode);
  assert.deepEqual(expirations, [{
    decisionId: 301, sessionId: session.id, permissionContextId: 'prompt-old',
    actionHash: 'digest-prompt-old',
  }]);
});

// The :788 log line becomes `handled=<bool> reason=<code> (via <source>)` —
// no more bare `handled=false` with nothing to diagnose.
test('the shadow-approver result log carries the reasonCode from handleApprovalCheck', async () => {
  const session = { id: 's-ac1e', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-fingerprint-ac1e' },
    }),
    // The reasoned return shape — not a bare boolean.
    handleApprovalCheck: async () => ({ handled: false, reasonCode: 'prompt_not_stable' }),
  };
  const approvals = S.createApprovals(deps);

  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const resultLine = logLines.find(l => l.includes('handleApprovalCheck result:'));
  assert.ok(resultLine, `expected a handleApprovalCheck result log line, got: ${JSON.stringify(logLines)}`);
  assert.match(resultLine, /session=s-ac1e handled=false reason=prompt_not_stable evidence= released=false consulted=(true|false) \(via recheck\)/);
});

test('a legacy boolean handleApprovalCheck result is wrapped as reason=legacy_boolean (back-compat shim)', async () => {
  const session = { id: 's-ac1e-legacy', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-fingerprint-ac1e-legacy' },
    }),
    // Not-yet-migrated caller shape: a bare boolean.
    handleApprovalCheck: async () => false,
  };
  const approvals = S.createApprovals(deps);

  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const resultLine = logLines.find(l => l.includes('handleApprovalCheck result:'));
  assert.ok(resultLine);
  assert.match(resultLine, /session=s-ac1e-l handled=false reason=legacy_boolean evidence= released=false consulted=(true|false) \(via recheck\)/);
});

// No
// silent early return in the fast-path promise chain,
// per-attempt diagnostics are durable, and a never-settling check hits a hard
// deadline instead of wedging the session's approver forever.

test('provider prompt clearing during a verified approval preserves its approved decision and runtime row', async () => {
  const session = { id: 's-clear-race', cmd: 'codex', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const broadcasts = [];
  const settlements = [];
  let captureDecision;
  let finishCheck;
  const deps = pmakeDeps.makeDeps({
    sessions,
    broadcastToSession: (_sessionId, _session, payload) => broadcasts.push(payload),
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => 'shadow:clear-race',
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Network', command: 'lh7-us.googleusercontent.com' },
      interaction: { promptId: 'google-content-prompt', providerId: 'codex' },
    }),
    handleApprovalCheck: (_sessionId, _session, _text, broadcast) => {
      captureDecision = broadcast;
      return new Promise(resolve => { finishCheck = resolve; });
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'realtime');
  assert.equal(typeof finishCheck, 'function');

  // Reconcile sees the prompt disappear after provider-owned bytes are sent,
  // before the scheduler's transition verification has completed.
  approvals.settleShadowRuntimeApproval(session.id, {
    status: 'resolved', decision: 'provider_prompt_cleared',
    decidedBy: 'provider-reconcile', source: 'shadow-approver:recheck',
  });
  await new Promise(resolve => setImmediate(resolve));
  captureDecision(session.id, session, {
    type: 'approval-decision', sessionId: session.id,
    decision: 'approved', decidedBy: 'auto', policyProfile: 'google-workspace-content',
  });
  finishCheck({ handled: true, reasonCode: 'same_prompt' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(broadcasts.filter(payload => payload.type === 'approval-decision' && payload.decision === 'approved').length, 1);
  assert.deepEqual(settlements.map(({ approvalId, patch }) => [approvalId, patch.status, patch.decision]), [
    ['shadow:clear-race', 'approved', 'approved'],
  ]);
});

test('a session exit while a delivered approval verifies keeps its approved decision, then closes the buffer', async () => {
  // approval-e2e: the mock CLI answers the keystroke and exits 1 s later; on a slow
  // host the exit's buffer cleanup ran before verification finished, settled the
  // episode session_closed and dropped the approval-decision as stale.
  const session = { id: 's-exit-race', cmd: 'claude', clients: [] };
  const broadcasts = [];
  const settlements = [];
  let captureDecision;
  let finishCheck;
  const deps = pmakeDeps.makeDeps({
    sessions: new Map([[session.id, session]]),
    broadcastToSession: (_sessionId, _session, payload) => broadcasts.push(payload),
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => 'shadow:exit-race',
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'ls /tmp' },
      interaction: { promptId: 'exit-race-prompt', providerId: 'claude' },
    }),
    handleApprovalCheck: (_sessionId, _session, _text, broadcast) => {
      captureDecision = broadcast;
      return new Promise(resolve => { finishCheck = resolve; });
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'realtime');
  assert.equal(typeof finishCheck, 'function');

  approvals.cleanAutoApprovalBuffer(session.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settlements.length, 0);
  captureDecision(session.id, session, { type: 'approval-decision', sessionId: session.id, decision: 'approved', decidedBy: 'read-only' });
  finishCheck({ handled: true, reasonCode: 'same_prompt' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(broadcasts.filter(payload => payload.type === 'approval-decision' && payload.decision === 'approved').length, 1);
  assert.deepEqual(settlements.map(({ approvalId, patch }) => [approvalId, patch.status]), [
    ['shadow:exit-race', 'approved'],
  ]);
  assert.equal(approvals.autoApprovalBuffers.has(session.id), false, 'the deferred close runs once the review ends');
});

test('provider actively generating while verification runs defers wait-card expiry until approved', async () => {
  const session = { id: 's-wait-clear-race', cmd: 'codex', clients: [] };
  const broadcasts = [];
  const settlements = [];
  let captureDecision;
  let finishCheck;
  const deps = pmakeDeps.makeDeps({
    sessions: new Map([[session.id, session]]),
    broadcastToSession: (_sessionId, _session, payload) => broadcasts.push(payload),
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => 'shadow:wait-clear-race',
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Network', command: 'slides.googleapis.com' },
      interaction: { promptId: 'wait-clear-prompt', providerId: 'codex' },
    }),
    handleApprovalCheck: (_sessionId, _session, _text, broadcast) => {
      captureDecision = broadcast;
      return new Promise(resolve => { finishCheck = resolve; });
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'realtime');
  approvals.settleShadowRuntimeApproval(session.id, {
    status: 'expired', decision: 'actively-generating',
    decidedBy: 'wait-clear', source: 'wait-clear:actively-generating',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settlements.length, 0);
  captureDecision(session.id, session, { type: 'approval-decision', decision: 'approved', decidedBy: 'auto' });
  finishCheck({ handled: true, reasonCode: 'same_prompt' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broadcasts.filter(payload => payload.type === 'approval-decision' && payload.decision === 'approved').length, 1);
  assert.deepEqual(settlements.map(({ approvalId, patch }) => [approvalId, patch.status]), [
    ['shadow:wait-clear-race', 'approved'],
  ]);
});

test('human-driven or superseding wait-card clears settle immediately during an approval check', async () => {
  for (const { reason, humanChanged } of [
    { reason: 'moved-on:input', humanChanged: true },
    { reason: 'superseded-by-choice', humanChanged: false },
    { reason: 'hook-approval-deny', humanChanged: false },
  ]) {
    const session = { id: `s-immediate-${reason}`, cmd: 'codex', clients: [] };
    const settlements = [];
    const broadcasts = [];
    let humanGeneration = 0;
    let captureDecision;
    let finishCheck;
    const deps = pmakeDeps.makeDeps({
      sessions: new Map([[session.id, session]]),
      broadcastToSession: (_sessionId, _session, payload) => broadcasts.push(payload),
      runtimeApprovals: {
        ...pmakeDeps.makeDeps().runtimeApprovals,
        nextShadowRuntimeApprovalId: () => `shadow:immediate:${reason}`,
        recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
        recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
          settlements.push({ approvalId, patch });
          return { record: { approvalId, status: patch.status } };
        },
      },
    });
    deps.approvalAgent = {
      ...deps.approvalAgent,
      humanInputGeneration: () => humanGeneration,
      classifyProviderInteraction: () => ({
        valid: true,
        context: { toolName: 'Network', command: 'example.invalid' },
        interaction: { promptId: `prompt:${reason}`, providerId: 'codex' },
      }),
      handleApprovalCheck: (_sessionId, _session, _text, broadcast) => {
        captureDecision = broadcast;
        return new Promise(resolve => { finishCheck = resolve; });
      },
    };
    const approvals = S.createApprovals(deps);
    approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'realtime');
    if (humanChanged) humanGeneration += 1;
    approvals.settleShadowRuntimeApproval(session.id, {
      status: 'expired', decision: reason, decidedBy: 'wait-clear', source: `wait-clear:${reason}`,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(settlements.map(({ patch }) => patch.decision), [reason], reason);
    captureDecision(session.id, session, { type: 'approval-decision', decision: 'approved' });
    finishCheck({ handled: true, reasonCode: 'same_prompt' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(broadcasts.some(payload => payload.type === 'approval-decision'), false, reason);
  }
});

test('a superseded review discards its deferred clear without touching the replacement episode', async () => {
  const session = { id: 's-clear-stale', cmd: 'codex', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const settlements = [];
  const checks = [];
  let fingerprint = 'old-prompt';
  let humanGeneration = 0;
  let nextId = 0;
  const deps = pmakeDeps.makeDeps({
    sessions,
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => `shadow:clear-stale:${++nextId}`,
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    humanInputGeneration: () => humanGeneration,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Network', command: fingerprint },
      interaction: { promptId: fingerprint, providerId: 'codex' },
    }),
    handleApprovalCheck: () => new Promise(resolve => { checks.push(resolve); }),
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'old frame', 'codex', 'realtime');
  const oldEpisode = approvals.getAutoApprovalBuffer(session.id).runtimeApproval;
  approvals.settleShadowRuntimeApproval(session.id, {
    status: 'resolved', decision: 'provider_prompt_cleared',
    decidedBy: 'provider-reconcile', source: 'shadow-approver:recheck',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settlements.length, 0, 'the clear must wait for the in-flight review');

  // A genuine new prompt supersedes the old one; its runtime row must remain pending.
  approvals.getAutoApprovalBuffer(session.id).reviewing = false;
  fingerprint = 'new-prompt';
  approvals.handleApprovalDetection(session.id, 'new frame', 'codex', 'realtime');
  const newEpisode = approvals.getAutoApprovalBuffer(session.id).runtimeApproval;
  assert.notEqual(newEpisode, oldEpisode);
  humanGeneration = 1;
  checks[0]({ handled: false, reasonCode: 'revalidation_mismatch' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(approvals.getAutoApprovalBuffer(session.id).runtimeApproval, newEpisode);
  assert.equal(settlements.some(({ approvalId }) => approvalId === newEpisode.approvalId), false);
  assert.equal(settlements.filter(({ approvalId }) => approvalId === oldEpisode.approvalId).length, 1);
  assert.equal(settlements.find(({ approvalId }) => approvalId === oldEpisode.approvalId)?.patch.status, 'superseded');
  assert.equal(approvals.getAutoApprovalBuffer(session.id).deferredRuntimeClear, null);
  checks[1]({ handled: false, reasonCode: 'provider_not_approved' });
});

test('a deferred prompt clear settles when the in-flight check does not approve', async () => {
  const session = { id: 's-clear-unhandled', cmd: 'codex', clients: [] };
  const settlements = [];
  let finishCheck;
  const deps = pmakeDeps.makeDeps({
    sessions: new Map([[session.id, session]]),
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => 'shadow:clear-unhandled',
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Network', command: 'example.invalid' },
      interaction: { promptId: 'unhandled-prompt', providerId: 'codex' },
    }),
    handleApprovalCheck: () => new Promise(resolve => { finishCheck = resolve; }),
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'realtime');
  approvals.settleShadowRuntimeApproval(session.id, {
    status: 'resolved', decision: 'provider_prompt_cleared',
    decidedBy: 'provider-reconcile', source: 'shadow-approver:recheck',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settlements.length, 0);
  finishCheck({ handled: false, reasonCode: 'provider_not_approved' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(settlements.map(({ approvalId, patch }) => [approvalId, patch.status, patch.decision]), [
    ['shadow:clear-unhandled', 'resolved', 'provider_prompt_cleared'],
  ]);
});