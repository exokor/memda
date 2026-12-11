'use strict';

// A goal blocked by a genuinely transient (recoverable) failure re-admits
// itself the next time anything drives it, instead of requiring an explicit user
// Resume. These tests exercise the real `RuntimeGoalStore` (SQLite), not a hand
// rolled fake, so the redrive/arm version-CAS behavior is proven against the
// same conflict semantics production uses, not a test double's approximation of it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const Database = require(path.join(__dirname, '../../../node_modules/better-sqlite3'));
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

const { AttemptStopKind, GoalVerdictAction, BlockerCode, GoalStatus } = require('../coding/goal/goal-state');
const {
  GoalController, redriveEligible, fullJitterRedriveDelayMs,
  REDRIVE_BASE_MS, REDRIVE_MAX_MS, REDRIVE_MAX_ATTEMPTS,
} = require('../coding/goal/goal-controller');

const NON_RECOVERABLE_CODES = [
  BlockerCode.REQUEST_REJECTED,
  BlockerCode.PROVIDER_CONFIG,
  BlockerCode.PROVIDER_QUOTA,
  BlockerCode.MODEL_UNAVAILABLE,
  BlockerCode.PROVIDER_ERROR_UNCLASSIFIED,
];

function attemptResult(attemptNo, overrides = {}) {
  return {
    goalId: 'goal-1',
    attemptNo,
    providerRunId: `provider-${attemptNo}`,
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: { text: 'done', transcriptRef: `transcript:${attemptNo}` },
    emittedEvents: [],
    providerStopReason: 'end_turn',
    waitState: null,
    error: null,
    toolEvents: [],
    changedFiles: [],
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
    ...overrides,
  };
}

function verdict(action, attemptNo, overrides = {}) {
  return {
    action,
    reason: action === GoalVerdictAction.COMPLETE ? 'objective_proven_complete' : 'requirements_unsatisfied',
    contractVersion: 1,
    workspaceRevision: attemptNo,
    requirementVerdicts: [],
    needsVerification: false,
    blocker: null,
    ...overrides,
  };
}

function makeStore(nowRef) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-redrive-'));
  const db = new Database(path.join(tmpDir, 'goal.db'));
  schema(db);
  const store = new RuntimeGoalStore(db, { clock: () => nowRef.value });
  store.createOrResume({
    goalId: 'goal-1', ctmSessionId: 'session-1', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit',
  });
  return { db, store, tmpDir };
}

// Blocks the goal directly (attemptNo: 0, mirroring the CTM store's own
// applyControllerDecision fixture pattern) instead of driving a real failing
// attempt through the pipeline — this test suite is about redrive eligibility and
// concurrency, not about how a provider error gets classified (goal-blocker-taxonomy
// and goal-controller.test.js already cover that).
function blockGoal(store, statusReason, { version = 1 } = {}) {
  return store.applyControllerDecision('goal-1', {
    expectedVersion: version, idempotencyKey: `block-${statusReason}-v${version}`, attemptNo: 0,
    status: 'blocked', phase: 'idle', statusReason, noProgressStreak: 0,
    progressFingerprint: '', eventType: 'goal.blocked', payload: { blocker: { code: statusReason } },
    releaseLease: true,
  });
}

function buildController({
  store, nowRef, redriveRandom = Math.random, attempts = [], evaluations = [], controllerOptions = {},
}) {
  let invocation = 0;
  let revisionSeq = 0;
  const controller = new GoalController({
    store,
    attemptExecutor: {
      async run(input) {
        const result = attempts[invocation] || attemptResult(input.attemptNo);
        invocation += 1;
        return { ...result, goalId: input.goalId, attemptNo: input.attemptNo };
      },
    },
    evidenceRecorder: {
      normalize({ attempt, workspaceRevision }) {
        return attempt.changedFiles.map((file, index) => ({
          evidenceId: `evidence-${attempt.attemptNo}-${index}`,
          goalId: attempt.goalId,
          attemptNo: attempt.attemptNo,
          sourceEventId: `${attempt.providerRunId}:file:${file}`,
          kind: 'artifact',
          authority: 'authoritative',
          requirementIds: ['req-artifact'],
          workspaceRevision,
          subject: { path: file },
          result: 'observed',
          digest: `digest-${attempt.attemptNo}-${index}`,
          transcriptRef: `transcript:${attempt.attemptNo}`,
        }));
      },
    },
    workspaceRevision: {
      async capture() { revisionSeq += 1; return { sequence: revisionSeq }; },
      async recheck() { revisionSeq += 1; return { sequence: revisionSeq }; },
    },
    verificationPlanner: {
      async plan({ workspaceRevision }) {
        return { planId: `plan-${workspaceRevision}`, required: false, reason: 'not_required', workspaceRevision, checks: [] };
      },
    },
    verificationRunner: {
      async run(plan) {
        return {
          required: false, status: 'not_run', reason: 'not_required',
          planId: plan.planId, workspaceRevision: plan.workspaceRevision, checks: [],
        };
      },
    },
    completionEvaluator: {
      evaluate(input) {
        return evaluations[input.attempt.attemptNo - 1] || verdict(GoalVerdictAction.COMPLETE, input.attempt.attemptNo);
      },
    },
    finalizationFactsCollector: {
      async collect() { return { pendingApprovalIds: [], pendingUserInputIds: [] }; },
    },
    instanceId: controllerOptions.instanceId || `controller-${crypto.randomUUID()}`,
    // leaseTtlMs is left at the production default (60_000, coding/goal/goal-controller.js:289);
    // the lease clock is injected through now(), so no real timer runs.
    now: () => nowRef.value,
    idFactory: (scope, attemptNo = 0) => `${scope}-${attemptNo}-${crypto.randomUUID()}`,
    redriveRandom,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    ...controllerOptions,
  });
  return { controller, invocations: () => invocation };
}

test('each non-recoverable blocker code is never redriven', async () => {
  for (const code of NON_RECOVERABLE_CODES) {
    const nowRef = { value: 1_000 };
    const { store } = makeStore(nowRef);
    blockGoal(store, code);
    const { controller, invocations } = buildController({ store, nowRef });
    const result = await controller.drive('goal-1');
    assert.equal(result.status, GoalStatus.BLOCKED, `${code} must stay blocked`);
    assert.equal(result.statusReason, code);
    assert.equal(invocations(), 0, `${code} must never run a provider attempt`);
    const persisted = store.getGoal('goal-1');
    assert.equal(persisted.redriveAttempts, 0, `${code} must not increment redriveAttempts`);
    assert.equal(persisted.nextRedriveAtMs, null, `${code} must never be armed`);
    // Confirm the ledger recorded no arm/redrive event for this code.
    assert.ok(!store.listEvents('goal-1').some((event) => event.eventType === 'goal.redrive_armed'
      || event.eventType === 'goal.redriven'));
  }
});

test('a PROVIDER_UNAVAILABLE-blocked goal arms, waits out the jittered interval, redrives, and completes', async () => {
  const nowRef = { value: 1_000 };
  const { store } = makeStore(nowRef);
  blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  const { controller, invocations } = buildController({
    store, nowRef, redriveRandom: () => 0.4,
    attempts: [attemptResult(1, { changedFiles: ['app.js'] })],
    evaluations: [verdict(GoalVerdictAction.COMPLETE, 1)],
  });

  // First drive after the block: not yet armed -> arms the backoff timer and stays
  // BLOCKED. No attempt is run.
  const armed = await controller.drive('goal-1');
  assert.equal(armed.status, GoalStatus.BLOCKED);
  assert.equal(invocations(), 0);
  const expectedDelayMs = fullJitterRedriveDelayMs(() => 0.4, 0);
  assert.equal(expectedDelayMs, Math.floor(0.4 * REDRIVE_BASE_MS));
  assert.equal(armed.nextRedriveAtMs, nowRef.value + expectedDelayMs);
  assert.equal(redriveEligible(armed, nowRef.value), false, 'must not be eligible before the interval elapses');

  // Before the interval elapses: still not eligible, still no attempt.
  nowRef.value = armed.nextRedriveAtMs - 1;
  const stillWaiting = await controller.drive('goal-1');
  assert.equal(stillWaiting.status, GoalStatus.BLOCKED);
  assert.equal(stillWaiting.nextRedriveAtMs, armed.nextRedriveAtMs, 'must not re-arm while already armed');
  assert.equal(invocations(), 0);

  // Once the interval has elapsed: eligible, redrives, and (per the injected
  // attempt/evaluation) reaches a normal completed outcome.
  nowRef.value = armed.nextRedriveAtMs;
  assert.equal(redriveEligible(stillWaiting, nowRef.value), true);
  const completed = await controller.drive('goal-1');
  assert.equal(completed.status, GoalStatus.COMPLETED);
  assert.equal(invocations(), 1, 'exactly one attempt is spent on the redrive');
  const persisted = store.getGoal('goal-1');
  assert.equal(persisted.redriveAttempts, 1);
  assert.equal(store.listEvents('goal-1').some((event) => event.eventType === 'goal.redriven'), true);
});

test('after REDRIVE_MAX_ATTEMPTS the goal stays blocked and stops redriving', async () => {
  const nowRef = { value: 1_000 };
  const { store, db } = makeStore(nowRef);
  const blocked = blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  // Fast-forward straight to the max attempt count via direct SQL — this test is
  // about the ceiling, not about repeating the arm/elapse/redrive cycle five times.
  db.prepare('UPDATE ctm_runtime_goals SET redrive_attempts = ? WHERE goal_id = ?')
    .run(REDRIVE_MAX_ATTEMPTS, 'goal-1');
  const atCeiling = store.getGoal('goal-1');
  assert.equal(atCeiling.redriveAttempts, REDRIVE_MAX_ATTEMPTS);
  assert.equal(redriveEligible({ ...atCeiling, nextRedriveAtMs: nowRef.value }, nowRef.value), false);

  const { controller, invocations } = buildController({ store, nowRef });
  const result = await controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.BLOCKED);
  assert.equal(result.nextRedriveAtMs, null, 'must not even arm once the ceiling is reached');
  assert.equal(invocations(), 0);
  assert.equal(result.version, blocked.version, 'ceiling check must not write anything at all');
});

test('a redrive that fails with a different non-recoverable class re-blocks and becomes ineligible', async () => {
  const nowRef = { value: 1_000 };
  const { store } = makeStore(nowRef);
  blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  const { controller, invocations } = buildController({
    store, nowRef, redriveRandom: () => 0,
    attempts: [attemptResult(1, {
      stopKind: AttemptStopKind.PROVIDER_ERROR,
      error: {
        kind: 'provider_error', code: 'provider_rejected', message: 'malformed request',
        retryable: false, providerError: { type: 'provider_rejected', retryable: false },
      },
    })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
  });

  // With a zero jitter delay, arming and eligibility both resolve within the same
  // drive() call's internal retry loop, so one call arms, redrives, runs the failing
  // attempt, and re-blocks.
  const rebocked = await controller.drive('goal-1');
  assert.equal(rebocked.status, GoalStatus.BLOCKED);
  assert.equal(rebocked.statusReason, BlockerCode.REQUEST_REJECTED);
  assert.equal(invocations(), 1);
  assert.equal(store.getGoal('goal-1').redriveAttempts, 1, 'the redrive attempt was consumed even though it failed again');

  // The new blocker code is not recoverable, so a further drive must not redrive again.
  const after = await controller.drive('goal-1');
  assert.equal(after.status, GoalStatus.BLOCKED);
  assert.equal(after.statusReason, BlockerCode.REQUEST_REJECTED);
  assert.equal(after.nextRedriveAtMs, null);
  assert.equal(invocations(), 1, 'no second attempt is spent on a non-recoverable re-block');
});

test('two controllers racing the same BLOCKED goal produce exactly one attempt', async () => {
  const nowRef = { value: 1_000 };
  const { store } = makeStore(nowRef);
  const blocked = blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  // Pre-arm and let the interval already be elapsed so both controllers observe an
  // eligible goal on their very first drive() call (isolates the race to the
  // BLOCKED -> ACTIVE transition + lease acquisition, which is exactly what this test is
  // about).
  const armedGoal = await store.armGoalRedrive('goal-1', {
    expectedVersion: blocked.version, nextRedriveAtMs: nowRef.value, idempotencyKey: 'pre-arm',
  });
  assert.equal(redriveEligible(armedGoal, nowRef.value), true);

  const a = buildController({
    store, nowRef,
    attempts: [attemptResult(1, { changedFiles: ['app.js'] })],
    evaluations: [verdict(GoalVerdictAction.COMPLETE, 1)],
    controllerOptions: { instanceId: 'controller-a' },
  });
  const b = buildController({
    store, nowRef,
    attempts: [attemptResult(1, { changedFiles: ['app.js'] })],
    evaluations: [verdict(GoalVerdictAction.COMPLETE, 1)],
    controllerOptions: { instanceId: 'controller-b' },
  });

  // The loser of the CAS race is expected to surface a version conflict rather than
  // silently retrying into a second provider attempt — the same behavior a normal
  // (non-redrive) concurrent drive() already has today via the pre-existing lease
  // CAS. "Exactly one attempt" is the property under test, not that both calls
  // resolve gracefully.
  const [settledA, settledB] = await Promise.allSettled([
    a.controller.drive('goal-1'),
    b.controller.drive('goal-1'),
  ]);

  assert.equal(a.invocations() + b.invocations(), 1, 'exactly one controller ran the provider attempt');
  for (const settled of [settledA, settledB]) {
    if (settled.status === 'rejected') {
      assert.equal(settled.reason?.code, 'GOAL_VERSION_CONFLICT',
        `the losing side must fail closed on the version CAS, not some other error: ${settled.reason?.stack}`);
    }
  }
  const winners = [settledA, settledB].filter((settled) => settled.status === 'fulfilled');
  assert.equal(winners.length, 1, 'exactly one side observes a durable outcome from this race');
  assert.equal(winners[0].value.status, GoalStatus.COMPLETED);
  assert.equal(store.getGoal('goal-1').redriveAttempts, 1, 'the redrive transition itself also happened exactly once');
  assert.equal(store.listEvents('goal-1').filter((event) => event.eventType === 'goal.redriven').length, 1);
});

test('MEMDA_GOAL_AUTO_REDRIVE=0 preserves exactly today\'s early-return behavior', async () => {
  const nowRef = { value: 1_000 };
  const { store } = makeStore(nowRef);
  blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  const { controller, invocations } = buildController({
    store, nowRef, controllerOptions: { autoRedriveEnabled: false },
  });
  const result = await controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.BLOCKED);
  assert.equal(result.nextRedriveAtMs, null);
  assert.equal(invocations(), 0);
  assert.equal(store.listEvents('goal-1').some((event) => event.eventType === 'goal.redrive_armed'
    || event.eventType === 'goal.redriven'), false);
});

test('migration adds both columns with additive defaults, and both reset on user resume', async () => {
  const nowRef = { value: 1_000 };
  const { store, db } = makeStore(nowRef);
  const columns = new Set(db.prepare('PRAGMA table_info(ctm_runtime_goals)').all().map((row) => row.name));
  assert.ok(columns.has('redrive_attempts'));
  assert.ok(columns.has('next_redrive_at_ms'));
  const fresh = store.getGoal('goal-1');
  assert.equal(fresh.redriveAttempts, 0);
  assert.equal(fresh.nextRedriveAtMs, null);

  const blocked = blockGoal(store, BlockerCode.PROVIDER_UNAVAILABLE);
  const armed = await store.armGoalRedrive('goal-1', {
    expectedVersion: blocked.version, nextRedriveAtMs: nowRef.value + 60_000, idempotencyKey: 'arm-before-resume',
  });
  const redriven = await store.redriveGoal('goal-1', { expectedVersion: armed.version, idempotencyKey: 'redrive-before-resume' });
  assert.equal(redriven.redriveAttempts, 1);

  const blockedAgain = await store.applyControllerDecision('goal-1', {
    expectedVersion: redriven.version, idempotencyKey: 'block-again', attemptNo: 0,
    status: 'blocked', phase: 'idle', statusReason: BlockerCode.PROVIDER_UNAVAILABLE,
    noProgressStreak: 0, progressFingerprint: '', eventType: 'goal.blocked', payload: {}, releaseLease: true,
  });
  const armedAgain = await store.armGoalRedrive('goal-1', {
    expectedVersion: blockedAgain.version, nextRedriveAtMs: nowRef.value + 60_000, idempotencyKey: 'arm-again',
  });
  assert.equal(armedAgain.redriveAttempts, 1);
  assert.notEqual(armedAgain.nextRedriveAtMs, null);

  const resumed = await store.resumeGoal('goal-1', {
    expectedVersion: armedAgain.version, activationTurnId: 'turn-user-resume', idempotencyKey: 'user-resume',
  });
  assert.equal(resumed.redriveAttempts, 0, 'user resume must reset redriveAttempts');
  assert.equal(resumed.nextRedriveAtMs, null, 'user resume must reset nextRedriveAtMs');
});

// Every method the controller requires, EXCEPT armGoalRedrive/redriveGoal — the
// shape runtime-goal-store-postgres.js actually has today.
function postgresShapedStore(goal) {
  const { REQUIRED_STORE_METHODS } = require('../coding/goal/goal-controller');
  const store = {};
  for (const name of REQUIRED_STORE_METHODS) {
    store[name] = async () => { throw new Error(`${name} must not be called`); };
  }
  store.getSnapshot = async () => ({ goal: { ...goal } });
  return store;
}

test('a store without the redrive methods degrades to the old behavior instead of throwing', async () => {
  // runtime-goal-store-postgres.js does not implement armGoalRedrive/redriveGoal.
  // Auto-redrive is an enhancement, so a store that cannot do it must return the
  // blocked goal exactly as before. Using requiredFunction() here would turn a
  // harmless blocked goal into a GoalControllerAdapterError on EVERY drive() for
  // Postgres-backed deployments — trading the bug being fixed for a worse one.
  const { GoalController } = require('../coding/goal/goal-controller');
  const blockedGoal = {
    goalId: 'goal-1',
    status: 'blocked',
    phase: 'idle',
    statusReason: BlockerCode.PROVIDER_UNAVAILABLE, // the recoverable code
    version: 3,
    attemptCount: 1,
    redriveAttempts: 0,
    nextRedriveAtMs: null,
  };
  const controller = new GoalController({
    store: postgresShapedStore(blockedGoal),
    attemptExecutor: { run: async () => { throw new Error('must not run'); } },
    completionEvaluator: { evaluate: async () => { throw new Error('must not run'); } },
    now: () => 1_700_000_000_000,
  });

  const result = await controller.drive('goal-1');
  assert.equal(result.status, 'blocked');
  assert.equal(result.statusReason, BlockerCode.PROVIDER_UNAVAILABLE);
});
