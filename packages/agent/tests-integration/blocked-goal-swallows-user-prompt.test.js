'use strict';

// Guard: a new prompt on a latched-BLOCKED goal must reach the provider.
//
// A user prompt arriving in a session whose goal had latched BLOCKED must still
// produce a real provider attempt. Accepting the prompt and then dropping it
// makes the run report no usable answer even though nothing was attempted.
//
// Cause: the goal had latched BLOCKED (statusReason request_rejected) from an
// earlier failure. GoalController.drive() short-circuits a non-ACTIVE goal:
//
//     if (goal.status !== GoalStatus.ACTIVE) {
//       if (await this.advanceBlockedGoal(goalId, goal)) continue;
//       return goal;                     // <- no attempt, no provider call
//     }
//
// advanceBlockedGoal() correctly declines, because REQUEST_REJECTED is
// non-recoverable for UNATTENDED re-drive: re-sending a deterministically
// invalid request can never succeed. But _runDurableGoal() must not record the
// new prompt as a steering objective and then drive that blocked goal, or the
// prompt is accepted and silently discarded.
//
// This drives the REAL GoalController against a REAL SQLite RuntimeGoalStore,
// so the assertion exercises drive()'s actual branch rather than a fake that
// re-implements it. Only the provider call is stubbed. _runDurableGoal is
// invoked directly: it is the exact site under test, and the public entry
// would drag in git-workspace admission that has nothing to do with it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const Database = require(path.join(__dirname, '../../../node_modules/better-sqlite3'));
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

const { classifyProviderError } = require('../llm/provider-error');
const { AttemptStopKind, GoalVerdictAction, BlockerCode, GoalStatus } = require('../coding/goal/goal-state');
const { GoalController } = require('../coding/goal/goal-controller');
const { CodingRunController } = require('../coding/coding-run-controller');

const ANTHROPIC_400_MESSAGE =
  "anthropic error: tools.6.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'";

function rawProviderError() {
  const err = new Error(`400 ${ANTHROPIC_400_MESSAGE}`);
  err.status = 400;
  err.responseBody = JSON.stringify({
    error: { message: ANTHROPIC_400_MESSAGE, type: 'invalid_request_error', param: null, code: null },
    provider: 'anthropic',
  });
  return err;
}

function makeStore(t, nowRef) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-blocked-prompt-'));
  const db = new Database(path.join(tmpDir, 'goal.db'));
  schema(db);
  const store = new RuntimeGoalStore(db, { clock: () => nowRef.value });
  store.createOrResume({
    goalId: 'goal-1', ctmSessionId: 'session-1', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit',
  });
  t.after(() => {
    try { db.close(); } catch { /* expected: the test is over and the file is about to be removed; a close failure cannot affect any assertion above */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return store;
}

// Attempt executor that fails the first attempt with a provider error, then
// succeeds. The second outcome is what proves the goal actually ran again
// instead of being returned untouched.
function makeController(store, nowRef, providerError) {
  const state = { invocations: 0 };
  let revisionSeq = 0;
  const controller = new GoalController({
    store,
    attemptExecutor: {
      async run(input) {
        state.invocations += 1;
        if (state.invocations > 1) {
          // USER_INTERRUPT pauses the goal, which ends drive() deterministically.
          // What this test asserts is that a provider attempt HAPPENS at all —
          // driving to completion would need requirement verdicts this fake has
          // no business simulating, and an unsatisfiable contract just spins.
          return {
            goalId: input.goalId, attemptNo: input.attemptNo,
            providerRunId: `provider-${input.attemptNo}`,
            stopKind: AttemptStopKind.USER_INTERRUPT,
            candidateAnswer: 'listed the files',
            emittedEvents: [], providerStopReason: 'end_turn', waitState: null, error: null,
            toolEvents: [], changedFiles: [],
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001 },
            modelTodos: [], modelTransitionProposal: null, modelBlockerText: null,
          };
        }
        return {
          goalId: input.goalId, attemptNo: input.attemptNo,
          providerRunId: `provider-${input.attemptNo}`,
          stopKind: AttemptStopKind.PROVIDER_ERROR,
          candidateAnswer: null, emittedEvents: [],
          providerStopReason: 'provider_error', waitState: null,
          error: {
            kind: 'provider_error', code: 'AI_PROVIDER_ERROR',
            message: providerError.userMessage, retryable: providerError.retryable, providerError,
          },
          toolEvents: [], changedFiles: [],
          usage: { inputTokens: 1, outputTokens: 0, costUsd: 0.001 },
          modelTodos: [], modelTransitionProposal: null, modelBlockerText: null,
        };
      },
    },
    evidenceRecorder: { normalize() { return []; } },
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
        return {
          action: GoalVerdictAction.CONTINUE, reason: 'requirements_unsatisfied',
          contractVersion: 1, workspaceRevision: input.attempt.attemptNo,
          requirementVerdicts: [], needsVerification: false, blocker: null,
        };
      },
    },
    finalizationFactsCollector: {
      async collect() { return { pendingApprovalIds: [], pendingUserInputIds: [] }; },
    },
    instanceId: `controller-${crypto.randomUUID()}`,
    // The lease TTL is the controller's own production default — read at
    // `coding/goal/goal-controller.js:289` (`leaseTtlMs = 60_000`), the same
    // value the literal carried. Dropped rather than re-stated, and the
    // heartbeat interval it feeds is already stubbed out above
    // (`setIntervalFn`/`clearIntervalFn`), so this file arms no timer at all.
    now: () => nowRef.value,
    idFactory: (scope, attemptNo = 0) => `${scope}-${attemptNo}-${crypto.randomUUID()}`,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  return { controller, state };
}

function makeRunController(goalController) {
  return new CodingRunController({
    runAgentLoop: async () => ({ output: 'legacy path must not run', log: [] }),
    durableGoalsEnabled: true,
    goalControllerFactory: () => goalController,
    idFactory: () => `id-${crypto.randomUUID()}`,
  });
}

async function blockTheGoal(controller, state) {
  const blocked = await controller.drive('goal-1');
  assert.equal(blocked.status, GoalStatus.BLOCKED, 'setup: the goal must be blocked');
  assert.equal(blocked.statusReason, BlockerCode.REQUEST_REJECTED);
  assert.equal(state.invocations, 1, 'setup: exactly one provider attempt so far');
  return blocked;
}

test('a new user prompt on a blocked goal reaches the provider instead of being swallowed', async (t) => {
  const nowRef = { value: 1_000 };
  const store = makeStore(t, nowRef);
  const providerError = classifyProviderError(rawProviderError(), { provider: 'anthropic', model: 'claude-opus-5' });
  const { controller, state } = makeController(store, nowRef, providerError);
  const runController = makeRunController(controller);

  await blockTheGoal(controller, state);

  // The user types a new prompt into the same session.
  const result = await runController._runDurableGoal(
    'Rename the sample widget, then stop. Make no other changes.',
    { ctmSessionId: 'session-1', cwd: process.cwd() },
    { codingRunId: 'coding-run-2', startedAt: nowRef.value, onEvent: () => {}, signal: null },
  );

  // The contract: invocations must reach 2 — the new user prompt produces a
  // real provider attempt rather than being accepted and dropped with none.
  assert.equal(state.invocations, 2,
    'the new user prompt must produce a real provider attempt, not be silently discarded');
  assert.notEqual(result.goal.status, GoalStatus.BLOCKED,
    'the goal must not still be blocked after the user supplied new intent');
});

// What "recorded" means: the objective is SET to the new prompt rather than
// having "User steering:\n<prompt>" appended to an accreting blob. This test
// previously asserted the old accretion, so it is updated to the current
// contract rather than the behaviour being reverted to satisfy it.
test('the user prompt becomes the goal objective when it unblocks it', async (t) => {
  const nowRef = { value: 1_000 };
  const store = makeStore(t, nowRef);
  const providerError = classifyProviderError(rawProviderError(), { provider: 'anthropic', model: 'claude-opus-5' });
  const { controller, state } = makeController(store, nowRef, providerError);
  const runController = makeRunController(controller);

  await blockTheGoal(controller, state);
  await runController._runDurableGoal(
    'now do the other thing',
    { ctmSessionId: 'session-1', cwd: process.cwd() },
    { codingRunId: 'coding-run-2', startedAt: nowRef.value, onEvent: () => {}, signal: null },
  );

  // Unblocking must not lose the intent that caused it.
  const snapshot = await controller.getSnapshot('goal-1');
  const objective = snapshot.goal.contract?.objectiveText || snapshot.goal.objectiveText || '';
  assert.equal(objective, 'now do the other thing',
    'the objective tracks what is being pursued now, not a concatenation of every past ask');
  assert.doesNotMatch(objective, /User steering/);
});

test('unblocking is driven by the user prompt, not by auto-redrive', async (t) => {
  const nowRef = { value: 1_000 };
  const store = makeStore(t, nowRef);
  const providerError = classifyProviderError(rawProviderError(), { provider: 'anthropic', model: 'claude-opus-5' });
  const { controller, state } = makeController(store, nowRef, providerError);

  await blockTheGoal(controller, state);

  // Without a user prompt, a request_rejected goal must stay blocked forever, no
  // matter how much time passes. Auto-redrive re-sending a deterministically
  // invalid request would bill the user for a call that cannot succeed.
  nowRef.value += 30 * 24 * 60 * 60 * 1000;
  const stillBlocked = await controller.drive('goal-1');
  assert.equal(stillBlocked.status, GoalStatus.BLOCKED);
  assert.equal(state.invocations, 1, 'auto-redrive must not resurrect a non-recoverable blocker');
});

test('an unrelated open goal is untouched by the blocked-goal path', async (t) => {
  const nowRef = { value: 1_000 };
  const store = makeStore(t, nowRef);
  const providerError = classifyProviderError(rawProviderError(), { provider: 'anthropic', model: 'claude-opus-5' });
  const { controller, state } = makeController(store, nowRef, providerError);
  const runController = makeRunController(controller);

  // Goal is ACTIVE (never blocked). The new code must not resume anything.
  let resumeCalls = 0;
  const originalResume = controller.resume.bind(controller);
  controller.resume = async (...args) => { resumeCalls += 1; return originalResume(...args); };

  await runController._runDurableGoal(
    'first prompt',
    { ctmSessionId: 'session-1', cwd: process.cwd() },
    { codingRunId: 'coding-run-1', startedAt: nowRef.value, onEvent: () => {}, signal: null },
  );

  assert.equal(resumeCalls, 0, 'a goal that is not blocked must not be resumed');
  assert.ok(state.invocations >= 1, 'the active goal still runs normally');
});
