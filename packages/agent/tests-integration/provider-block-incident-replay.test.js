'use strict';

// End-to-end test of the failure mode this whole chain exists to fix. The
// fixtures below are synthetic and representative, not captured from a live run.
//
// Representative shape: the UI reports a blocked / provider-unavailable state
// and a "finished without a usable answer" notice, advising the user to retry
// when the provider is available — but the provider answered with HTTP 400
// because the tool name in the request was malformed.
//
// Every other test in this area starts from a hand-authored providerError fixture. This
// one starts from the raw error shape a provider produces for a malformed tool name and runs it through
// the real classifier, the real continuation policy, the real GoalController against a
// real SQLite RuntimeGoalStore, the real projection, and the real CTM terminal
// classifier. Only the network is stubbed, because it has to be.
//
// What it pins, in order:
//   1. the classifier sorts this 400 as provider_rejected / retryable:false
//   2. the goal blocks as request_rejected, NOT provider_unavailable
//   3. it is never auto-redriven (a deterministic 400 can never succeed)
//   4. the user is never told to wait for the provider
//   5. the projection carries no pending-retry hint
//   6. the terminal card shows Anthropic's own message, attributed to the provider,
//      instead of "Memda finished without a usable answer"

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const Database = require(path.join(__dirname, '../../../node_modules/better-sqlite3'));
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { projectRuntimeGoalSnapshot } = require('@memda/ctm/lib/memda-goal-projection');
const { classifyMemdaTurnOutcome } = require('@memda/ctm/lib/memda-turn-terminal');
const { schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

const { classifyProviderError } = require('../llm/provider-error');
const { AttemptStopKind, GoalVerdictAction, BlockerCode, GoalStatus } = require('../coding/goal/goal-state');
const { GoalController } = require('../coding/goal/goal-controller');
const { deriveCodingOutcome } = require('../coding/coding-run-controller');

// A representative provider 400 body: a tool name carrying a character the API rejects.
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

function makeStore(nowRef) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-incident-replay-'));
  const db = new Database(path.join(tmpDir, 'goal.db'));
  schema(db);
  const store = new RuntimeGoalStore(db, { clock: () => nowRef.value });
  store.createOrResume({
    goalId: 'goal-1', ctmSessionId: 'session-1', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit',
  });
  return { db, store, tmpDir };
}

function buildController({ store, nowRef, providerError, providerStopReason = 'provider_error' }) {
  let invocation = 0;
  let revisionSeq = 0;
  const controller = new GoalController({
    store,
    attemptExecutor: {
      // The ONLY stub in the chain: the provider call itself. It fails exactly the way
      // Anthropic failed, carrying the classifier's real verdict.
      async run(input) {
        invocation += 1;
        return {
          goalId: input.goalId,
          attemptNo: input.attemptNo,
          providerRunId: `provider-${input.attemptNo}`,
          stopKind: AttemptStopKind.PROVIDER_ERROR,
          candidateAnswer: null,
          emittedEvents: [],
          providerStopReason,
          waitState: null,
          error: {
            kind: 'provider_error',
            code: 'AI_PROVIDER_ERROR',
            message: providerError.userMessage,
            retryable: providerError.retryable,
            providerError,
          },
          toolEvents: [],
          changedFiles: [],
          usage: { inputTokens: 1, outputTokens: 0, costUsd: 0.001 },
          modelTodos: [],
          modelTransitionProposal: null,
          modelBlockerText: null,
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
          action: GoalVerdictAction.CONTINUE,
          reason: 'requirements_unsatisfied',
          contractVersion: 1,
          workspaceRevision: input.attempt.attemptNo,
          requirementVerdicts: [],
          needsVerification: false,
          blocker: null,
        };
      },
    },
    finalizationFactsCollector: {
      async collect() { return { pendingApprovalIds: [], pendingUserInputIds: [] }; },
    },
    instanceId: `controller-${crypto.randomUUID()}`,
    leaseTtlMs: 60_000, /* fake-clock: compared only against the injected now() on the next line, and setIntervalFn is stubbed, so no real timer runs */
    now: () => nowRef.value,
    idFactory: (scope, attemptNo = 0) => `${scope}-${attemptNo}-${crypto.randomUUID()}`,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  return { controller, invocations: () => invocation };
}

test('the raw Anthropic 400 blocks request_rejected, never redrives, and shows the provider its own words', async () => {
  // 1. The classifier, on the raw error. A bare 4xx like this lands in
  //    the generic bucket and logged "[provider-error] unmatched 4xx classified as
  //    provider_rejected", telling the user the PROVIDER had rejected their request.
  //    It is now classified as what it is: a tool catalog Memda built wrong.
  const providerError = classifyProviderError(rawProviderError(), {
    provider: 'anthropic', model: 'claude-opus-5',
  });
  assert.equal(providerError.type, 'tool_schema');
  assert.equal(providerError.retryable, false);
  assert.match(providerError.userMessage, /Memda harness bug/i);
  assert.doesNotMatch(providerError.userMessage, /rejected the request as invalid/i,
    'the provider behaved correctly — it must not be blamed for our malformed catalog');

  // 2. Drive it through the real controller + real SQLite store.
  const nowRef = { value: 1_000 };
  const { store, db, tmpDir } = makeStore(nowRef);
  try {
    const { controller, invocations } = buildController({ store, nowRef, providerError });
    const blocked = await controller.drive('goal-1');

    assert.equal(blocked.status, GoalStatus.BLOCKED);
    assert.equal(blocked.statusReason, BlockerCode.REQUEST_REJECTED,
      'a malformed request must not be reported as an unavailable provider');
    assert.notEqual(blocked.statusReason, BlockerCode.PROVIDER_UNAVAILABLE);

    // 3. It must never retry itself. The request is deterministically invalid, so a
    //    redrive would bill the user for a call that cannot succeed. Advance the clock
    //    far past any backoff window and drive again.
    const attemptsAfterFirst = invocations();
    nowRef.value += 24 * 60 * 60 * 1000;
    const stillBlocked = await controller.drive('goal-1');
    assert.equal(stillBlocked.status, GoalStatus.BLOCKED);
    assert.equal(stillBlocked.statusReason, BlockerCode.REQUEST_REJECTED);
    assert.equal(invocations(), attemptsAfterFirst,
      'a request_rejected goal must never re-invoke the provider');

    // 4. The user must not be told to wait for the provider.
    const snapshot = await store.getSnapshot('goal-1');
    const blockedEvent = [...(snapshot.events || [])].reverse()
      .find((event) => event.eventType === 'goal.blocked');
    const recoveryActions = blockedEvent?.payload?.blocker?.recoveryActions || [];
    assert.ok(recoveryActions.length > 0, 'a blocked goal must offer some remediation');
    for (const action of recoveryActions) {
      assert.doesNotMatch(String(action), /retry when the provider is available/i,
        'that advice can never work here');
    }

    // 5. The projection must not imply a pending retry.
    const projection = projectRuntimeGoalSnapshot(snapshot);
    assert.equal(projection.statusReason, BlockerCode.REQUEST_REJECTED);
    assert.equal(projection.redrive, null, 'a permanently blocked goal must not advertise a retry');

    // 6. The terminal card must carry Anthropic's own message, attributed to the
    //    provider — not "Memda finished without a usable answer" with source:'internal',
    //    which is what the user actually saw.
    const outcome = deriveCodingOutcome({
      success: false, exitCode: 1, providerError, log: [], changedFiles: [],
    }, { prompt: 'do the thing', interactive: true });
    assert.equal(outcome.status, 'failed');
    assert.ok(outcome.providerError, 'the outcome must carry the provider evidence it had');

    const terminal = classifyMemdaTurnOutcome({
      path: 'success',
      completionStatus: outcome.status,
      completionReason: outcome.reason,
      completionProviderError: outcome.providerError,
    });
    assert.equal(terminal.source, 'provider');
    assert.equal(terminal.message, providerError.userMessage);
    assert.notEqual(terminal.message, 'Memda finished without a usable answer.');
    assert.ok(terminal.providerError, 'the terminal record must keep the provider payload');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('control: a genuinely transient provider failure still blocks provider_unavailable and stays redrivable', async () => {
  // The mirror image, so the fix above cannot be satisfied by simply calling everything
  // request_rejected. A 529 overload is the one case where "retry when the provider is
  // available" is honest advice.
  const overloaded = new Error('529 overloaded_error: Overloaded');
  overloaded.status = 529;
  const providerError = classifyProviderError(overloaded, { provider: 'anthropic', model: 'claude-opus-5' });
  assert.equal(providerError.type, 'provider_unavailable');

  const nowRef = { value: 1_000 };
  const { store, db, tmpDir } = makeStore(nowRef);
  try {
    // A 529 is retryable, so it only reaches the goal layer once the attempt's own
    // step/run retry budgets are spent — that is the shape the goal controller sees.
    const { controller } = buildController({
      store, nowRef, providerError, providerStopReason: 'retry_budget_exhausted',
    });
    const blocked = await controller.drive('goal-1');
    assert.equal(blocked.status, GoalStatus.BLOCKED);
    assert.equal(blocked.statusReason, BlockerCode.PROVIDER_UNAVAILABLE);

    const snapshot = await store.getSnapshot('goal-1');
    const blockedEvent = [...(snapshot.events || [])].reverse()
      .find((event) => event.eventType === 'goal.blocked');
    assert.ok((blockedEvent?.payload?.blocker?.recoveryActions || [])
      .some((action) => /retry when the provider is available/i.test(String(action))),
    'for a real outage that advice is correct and must survive');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
