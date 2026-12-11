'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  loadRuntimeGoalProjectionForSession,
  projectRuntimeGoalSnapshot,
  runtimeTurnProjectionForGoal,
  projectExternalInteraction,
} = require('../lib/memda-goal-projection');
const {
  runtimeTurnDbStatusForCompletion,
  completeRuntimeTurnRecord,
} = require('../lib/runtime-turn-completion');
const { RuntimeWorkRegistry } = require('../lib/runtime-work-registry');
const GoalProjection = require('../public/js/memda-goal-projection');

function durableSnapshot(overrides = {}) {
  const goal = {
    goalId: 'goal-1',
    ctmSessionId: 'session-1',
    sourceRuntimeTurnId: 'turn-source',
    currentActivationTurnId: 'turn-2',
    status: 'active',
    phase: 'evaluating',
    statusReason: 'requirements_unsatisfied',
    objectiveText: 'Fix the history renderer and run the complete test suite.',
    contractVersion: 2,
    version: 8,
    attemptCount: 2,
    updatedAtMs: 800,
    ...overrides.goal,
  };
  return {
    goal,
    requirements: overrides.requirements || [
      { requirementId: 'render', requirement: { text: 'Fix the history renderer' } },
      { requirementId: 'test', requirement: { text: 'Run the complete test suite' } },
    ],
    attempts: overrides.attempts || [
      {
        attemptNo: 1,
        contractVersion: 1,
        status: 'interrupted',
        stopKind: 'provider_error',
        candidateAnswerRef: 'private:old-answer',
        result: { candidateAnswer: { text: 'private old prose' } },
      },
      {
        attemptNo: 2,
        contractVersion: 2,
        status: 'finished',
        stopKind: 'no_tool_answer',
        candidateAnswerRef: 'private:new-answer',
        evaluation: {
          action: 'continue',
          requirementVerdicts: [
            { requirementId: 'render', verdict: 'satisfied', evidenceIds: ['private-evidence'] },
            { requirementId: 'test', verdict: 'unsatisfied', reason: 'verification_failed' },
          ],
          blocker: { code: 'verification_failed', recoveryActions: ['rerun_verification'] },
        },
      },
    ],
    evidence: [{ evidenceId: 'private-evidence', result: { output: 'secret tool output' } }],
    verificationFacts: overrides.verificationFacts || [{
      verificationId: 'verification-2',
      attemptNo: 2,
      status: 'failed',
      reason: 'command_failed',
      result: { checks: [{ checkId: 'tests', status: 'failed', command: 'npm test', exitCode: 1,
        outputDigest: 'a'.repeat(64), output: 'private failing output' }] },
    }],
    interactions: overrides.interactions || [],
    events: [{ eventType: 'goal.evaluation_recorded', payload: { private: true } }],
  };
}

test('server projection exposes durable goal truth without transcript, evidence, or wait secrets', () => {
  const projection = projectRuntimeGoalSnapshot(durableSnapshot());

  assert.deepEqual(projection, {
    contractVersion: 1,
    goalId: 'goal-1',
    sessionId: 'session-1',
    activationTurnId: 'turn-2',
    version: 8,
    objectiveVersion: 2,
    status: 'active',
    phase: 'evaluating',
    statusReason: 'requirements_unsatisfied',
    objective: 'Fix the history renderer and run the complete test suite.',
    requirements: {
      satisfied: 1,
      total: 2,
      failed: [{ requirementId: 'test', text: 'Run the complete test suite', reason: 'verification_failed' }],
    },
    attempts: [
      { number: 2, status: 'finished', stopKind: 'no_tool_answer', objectiveVersion: 2 },
    ],
    attempt: { number: 2, count: 2, status: 'finished', stopKind: 'no_tool_answer' },
    verification: { status: 'failed', reason: 'command_failed', attemptNo: 2 },
    blocker: { code: 'verification_failed', recoveryActions: ['rerun_verification'] },
    // Null here because this fixture has no armed retry — the field only
    // carries data for a goal blocked on a transient provider failure with a
    // backoff pending. It holds two integers and no free text, so it cannot leak.
    redrive: null,
    updatedAtMs: 800,
  });
  const serialized = JSON.stringify(projection);
  assert.doesNotMatch(serialized, /private|secret tool output|npm test/);
});

test('an armed retry is projected as two integers and nothing else', () => {
  const projection = projectRuntimeGoalSnapshot({
    goal: {
      goalId: 'goal-redrive', ctmSessionId: 'session-1', status: 'blocked', phase: 'idle',
      statusReason: 'provider_unavailable', contractVersion: 1, version: 4, attemptCount: 1,
      objectiveText: 'Do the thing', updatedAtMs: 900,
      nextRedriveAtMs: 1_700_000_300_000, redriveAttempts: 2,
    },
    attempts: [], evidence: [], verificationFacts: [], events: [], objectiveVersions: [],
  });
  assert.deepEqual(projection.redrive, { nextAtMs: 1_700_000_300_000, attempts: 2 });

  // A goal that is blocked but has no armed retry must not grow the field, so the
  // strip cannot imply a recovery that is not coming.
  const noRetry = projectRuntimeGoalSnapshot({
    goal: {
      goalId: 'goal-stuck', ctmSessionId: 'session-1', status: 'blocked', phase: 'idle',
      statusReason: 'request_rejected', contractVersion: 1, version: 4, attemptCount: 1,
      objectiveText: 'Do the thing', updatedAtMs: 900,
    },
    attempts: [], evidence: [], verificationFacts: [], events: [], objectiveVersions: [],
  });
  assert.equal(noRetry.redrive, null);
});

test('interaction projection fails closed on corrupt identifiers and redacts credential-shaped display text', () => {
  assert.equal(projectExternalInteraction({ interactionId: '/private/profile', goalId: 'g1' }), null);
  const projected = projectExternalInteraction({ interactionId: 'i1', goalId: 'g1', version: 1,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'docs',
    origin: 'https://user:password@docs.example.test', message: 'Use token=secret to continue',
    allowedActions: ['cancel'], browser: { mode: 'managed', controlOwner: 'none' },
    lifecycle: { actionState: 'waiting_user_auth', pendingReason: 'token=secret' } });
  assert.equal(projected.origin, '');
  assert.equal(projected.message, 'External access needs your attention.');
  assert.equal(projected.pendingReason, '');
  assert.doesNotMatch(JSON.stringify(projected), /password|token=secret/);
});

test('server projection includes only the current owner-safe external interaction', () => {
  const projection = projectRuntimeGoalSnapshot(durableSnapshot({ interactions: [
    { interactionId: 'old', goalId: 'goal-1', kind: 'external_auth', status: 'resolved', version: 3,
      message: 'old', updatedAtMs: 20 },
    { interactionId: 'int-safe', goalId: 'goal-1', ctmSessionId: 'session-1', kind: 'external_auth',
      status: 'waiting_user_auth', version: 8, source: 'docs', origin: 'https://docs.example.test',
      displayUrl: 'https://docs.example.test/private?token=secret', message: 'Sign in to continue.',
      allowedActions: ['take_control', 'hand_back', 'paste', 'upload', 'cancel', 'steal_cookie'],
      browser: { contextId: 'ctx-secret', pageId: 'page-secret', profilePath: '/private/profile',
        mode: 'managed', controlOwner: 'user', attachedTabId: 'tab-secret' },
      completion: { retryOperationRef: 'op-secret', predicate: 'secret' },
      lifecycle: { actionState: 'user_operating_sensitive', pendingReason: 'identity_not_changed',
        lastAction: { digest: 'secret-digest' } },
      providerTurnId: 'turn-secret', toolCallId: 'call-secret', requestId: 'request-secret',
      resolution: { text: 'protected rubric', continuation: { args: { secret: true } } },
      updatedAtMs: 30 },
  ] }));

  assert.deepEqual(projection.interaction, {
    contractVersion: 1,
    interactionId: 'int-safe',
    goalId: 'goal-1',
    kind: 'external_auth',
    source: 'docs',
    origin: 'https://docs.example.test',
    message: 'Sign in to continue.',
    status: 'waiting_user_auth',
    state: 'user_operating_sensitive',
    pendingReason: 'identity_not_changed',
    version: 8,
    deadlineAtMs: 0,
    updatedAtMs: 30,
    allowedActions: ['take_control', 'hand_back', 'paste', 'upload', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'user', sensitive: true },
  });
  assert.doesNotMatch(JSON.stringify(projection.interaction),
    /ctx-secret|page-secret|profile|tab-secret|op-secret|turn-secret|call-secret|request-secret|protected rubric|token=secret|steal_cookie/);
});

test('server projection exposes strict consequential approval without protected continuation fields', () => {
  const projection = projectRuntimeGoalSnapshot(durableSnapshot({ interactions: [{
    interactionId: 'approval-1', goalId: 'goal-1', ctmSessionId: 'session-1', kind: 'approval',
    status: 'waiting_approval', version: 2, source: 'browser', origin: 'https://docs.example.test',
    message: 'Approve the exact browser action.', allowedActions: ['approve', 'deny', 'cancel', 'retry'],
    browser: { mode: 'managed', controlOwner: 'agent', contextId: 'ctx-secret',
      pendingRequestDigest: 'a'.repeat(64) },
    completion: { retryOperationRef: 'secret-operation', argsDigest: 'b'.repeat(64) },
    lifecycle: { actionState: 'waiting_approval' }, updatedAtMs: 40,
  }] }));
  assert.deepEqual(projection.interaction, {
    contractVersion: 1, interactionId: 'approval-1', goalId: 'goal-1', kind: 'approval', source: 'browser',
    origin: 'https://docs.example.test', message: 'Approve the exact browser action.',
    status: 'waiting_approval', state: 'waiting_approval', pendingReason: '', version: 2,
    deadlineAtMs: 0, updatedAtMs: 40, allowedActions: ['approve', 'deny', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'agent', sensitive: false },
  });
  assert.doesNotMatch(JSON.stringify(projection.interaction), /ctx-secret|secret-operation|argsDigest|pendingRequestDigest/);
});

test('session projection loads the latest terminal or open goal across sync and async stores', async () => {
  const snapshot = durableSnapshot({ goal: { status: 'completed', phase: 'idle', version: 12 } });
  const calls = [];
  const store = {
    async getLatestGoalForSession(sessionId) {
      calls.push(['latest', sessionId]);
      return snapshot.goal;
    },
    async getSnapshot(goalId) {
      calls.push(['snapshot', goalId]);
      return snapshot;
    },
  };

  const projection = await loadRuntimeGoalProjectionForSession(store, 'session-1');
  assert.equal(projection.goalId, 'goal-1');
  assert.equal(projection.status, 'completed');
  assert.equal(projection.version, 12);
  assert.deepEqual(calls, [['latest', 'session-1'], ['snapshot', 'goal-1']]);
});

test('active goal keeps its activation turn open even when a provider attempt returns', () => {
  const goal = projectRuntimeGoalSnapshot(durableSnapshot());
  assert.deepEqual(runtimeTurnProjectionForGoal(goal), {
    status: 'open',
    terminal: false,
    completionStatus: 'attempt_finished',
  });
  assert.equal(runtimeTurnDbStatusForCompletion('completed', { goalProjection: goal }), 'open');

  const writes = [];
  const result = completeRuntimeTurnRecord({
    getRuntimeTurn() { return { metadata: { routeSource: 'durable-goal' } }; },
    upsertRuntimeTurn(row) { writes.push(row); return row; },
  }, {
    ctmSessionId: 'session-1',
    turnId: 'turn-2',
    status: 'completed',
    summary: 'Provider returned a no-tool answer',
    closedAtMs: 999,
    goalProjection: goal,
  });

  assert.equal(result.status, 'open');
  assert.equal(result.closedAtMs, 0);
  assert.equal(writes[0].metadata.goalId, 'goal-1');
  assert.equal(writes[0].metadata.goalVersion, 8);
  assert.equal(writes[0].metadata.completionStatus, 'attempt_finished');
});

test('runtime registry accepts only monotonic goal snapshots and includes them in every work snapshot', () => {
  const registry = new RuntimeWorkRegistry();
  const live = projectRuntimeGoalSnapshot(durableSnapshot());
  const staleHistory = { ...live, version: 7, status: 'paused', phase: 'idle' };
  const blocked = { ...live, version: 9, status: 'blocked', phase: 'idle', statusReason: 'no_progress' };

  assert.equal(registry.setGoalProjection('session-1', live), true);
  assert.equal(registry.setGoalProjection('session-1', staleHistory), false);
  assert.equal(registry.snapshot('session-1').goal.version, 8);
  assert.equal(registry.snapshot('session-1').goal.status, 'active');
  assert.equal(registry.setGoalProjection('session-1', blocked), true);
  assert.equal(registry.snapshot('session-1').goal.version, 9);
  assert.equal(registry.snapshot('session-1').goal.status, 'blocked');
});

test('browser projection merge never lets late history regress newer live truth', () => {
  const live = projectRuntimeGoalSnapshot(durableSnapshot());
  const staleHistory = { ...live, version: 7, status: 'paused', phase: 'idle', objective: 'stale' };
  const equalHistoryDetail = {
    ...live,
    requirements: { ...live.requirements, failed: live.requirements.failed.slice() },
    attempt: { ...live.attempt },
  };
  const blocked = { ...live, version: 9, status: 'blocked', phase: 'idle', statusReason: 'no_progress' };

  assert.strictEqual(GoalProjection.merge(live, staleHistory), live);
  assert.deepEqual(GoalProjection.merge(live, equalHistoryDetail), live);
  assert.equal(GoalProjection.merge(live, blocked).status, 'blocked');
});

test('legacy no-safe-verifier history projects not-run/unavailable and cannot say verification failed', () => {
  const snapshot = durableSnapshot({
    goal: { status: 'blocked', phase: 'idle', statusReason: 'verification_failed' },
    verificationFacts: [{ verificationId: 'legacy-no-hook', attemptNo: 2,
      status: 'not_run', reason: 'no_safe_verifier', result: {} }],
  });
  snapshot.attempts[1].evaluation.blocker = { code: 'verification_failed', recoveryActions: ['rerun_verification'] };
  snapshot.attempts[1].evaluation.requirementVerdicts[1].reason = 'verification_failed';

  const projection = projectRuntimeGoalSnapshot(snapshot);

  assert.equal(projection.verification.status, 'not_run');
  assert.equal(projection.verification.reason, 'no_safe_verifier');
  assert.equal(projection.statusReason, 'verification_unavailable');
  assert.equal(projection.blocker.code, 'verification_unavailable');
  assert.equal(projection.requirements.failed[0].reason, 'verification_unavailable');
  assert.doesNotMatch(JSON.stringify(projection), /verification_failed|verification failed/i);
});

test('session projection reports a verification authority downgrade as UI/API divergence', async () => {
  const snapshot = durableSnapshot({
    goal: { status: 'blocked', phase: 'idle', statusReason: 'verification_failed' },
    verificationFacts: [{ verificationId: 'unexecuted', attemptNo: 2,
      status: 'failed', reason: 'command_failed', result: { checks: [] } }],
  });
  const divergences = [];
  const projection = await loadRuntimeGoalProjectionForSession({
    getLatestGoalForSession: async () => snapshot.goal,
    getSnapshot: async () => snapshot,
  }, 'session-1', { onDivergence: (value) => divergences.push(value) });
  assert.equal(projection.statusReason, 'verification_unavailable');
  assert.deepEqual(divergences, [{ surface: 'api', reason: 'verification_failure_without_executed_check' }]);
});

test('generic legacy waiting-input goals remain visible and resolvable without interaction metadata', () => {
  const projection = projectRuntimeGoalSnapshot(durableSnapshot({
    goal: { status: 'active', phase: 'waiting_input', statusReason: 'user_input_required' },
    interactions: [],
  }));
  assert.equal(projection.interaction, undefined);
  assert.equal(GoalProjection.presentation(projection).label, 'Waiting for input');
  assert.equal(runtimeTurnProjectionForGoal(projection).terminal, false);
});

test('interaction versions advance independently without regressing the owning goal', () => {
  const base = projectRuntimeGoalSnapshot(durableSnapshot({ interactions: [{ interactionId: 'i1', goalId: 'goal-1',
    kind: 'external_auth', status: 'waiting_user_auth', version: 1, allowedActions: ['take_control'],
    browser: { mode: 'managed', controlOwner: 'none' }, lifecycle: { actionState: 'waiting_user_auth' }, updatedAtMs: 10 }] }));
  const takeover = { ...base, interaction: { ...base.interaction, version: 2,
    state: 'user_operating_sensitive', browser: { mode: 'managed', controlOwner: 'user', sensitive: true }, updatedAtMs: 11 } };
  const registry = new RuntimeWorkRegistry();
  assert.equal(registry.setGoalProjection('session-1', base), true);
  assert.equal(registry.setGoalProjection('session-1', takeover), true);
  assert.equal(registry.setGoalProjection('session-1', base), false);
  assert.equal(registry.snapshot('session-1').goal.interaction.version, 2);
  assert.equal(GoalProjection.merge(base, takeover).interaction.version, 2);
  assert.equal(GoalProjection.merge(takeover, base).interaction.version, 2);
});

test('live, paged history, Review, and Conversation render the same authoritative presentation', () => {
  const projection = projectRuntimeGoalSnapshot(durableSnapshot({
    goal: { status: 'blocked', phase: 'idle', statusReason: 'verification_failed', version: 9 },
  }));
  const expected = GoalProjection.presentation(projection);

  for (const surface of ['live', 'history', 'review', 'conversation']) {
    assert.deepEqual(GoalProjection.presentation(projection, { surface }), expected);
  }
  assert.equal(expected.label, 'Blocked');
  assert.equal(expected.primaryAction, 'resume');
  assert.notEqual(expected.tone, 'success');
});
