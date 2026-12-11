'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const { normalizeAttemptEvidence } = require('../coding/goal/evidence-ledger');
const { evaluateGoalCompletion } = require('../coding/goal/completion-evaluator');
const { planVerification, runVerificationPlan } = require('../coding/goal/verification-planner');
const {
  GoalStatus,
  GoalPhase,
  AttemptStopKind,
  GoalVerdictAction,
  BlockerCode,
} = require('../coding/goal/goal-state');
const {
  buildCanonicalGoalContext,
  progressFingerprint,
  decideContinuation,
} = require('../coding/goal/continuation-policy');
const {
  GoalController, GoalControllerAdapterError, redriveEligible, fullJitterRedriveDelayMs,
  REDRIVE_BASE_MS, REDRIVE_MAX_MS, REDRIVE_MAX_ATTEMPTS,
} = require('../coding/goal/goal-controller');
const { AttemptExecutor } = require('../coding/goal/attempt-executor');
const { closeRuntimeWorkerPool } = require('../lib/runtime-worker-pool');
const { WorkspaceNotGitError } = require('../coding/goal/workspace-revision');
const { collectGoalFinalizationFacts } = require('../coding/goal/goal-finalization-facts');

function contract() {
  return parseObjectiveContract({
    contractVersion: 1,
    objectiveText: 'Update app.js and run npm test.',
    mode: 'mutation',
    requirements: [
      {
        requirementId: 'req_artifact',
        text: 'Update app.js',
        source: 'user',
        sourceSpan: { start: 0, end: 13 },
        kind: 'deliverable',
        proofPolicy: 'artifact',
      },
      {
        requirementId: 'req_test',
        text: 'run npm test',
        source: 'user',
        sourceSpan: { start: 18, end: 30 },
        kind: 'verification',
        proofPolicy: 'runtime_check',
      },
    ],
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
}

function attemptResult(attemptNo, overrides = {}) {
  return {
    goalId: 'goal-1',
    attemptNo,
    providerRunId: `provider-${attemptNo}`,
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: { text: 'I think this is complete.', transcriptRef: `transcript:${attemptNo}` },
    emittedEvents: [],
    providerStopReason: 'end_turn',
    waitState: null,
    error: null,
    toolEvents: [],
    changedFiles: [],
    usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.02 },
    modelTodos: [{ text: 'done', status: 'completed' }],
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
    requirementVerdicts: [
      {
        requirementId: 'req_artifact',
        verdict: action === GoalVerdictAction.COMPLETE ? 'satisfied' : 'unsatisfied',
        reason: action === GoalVerdictAction.COMPLETE ? 'authoritative_evidence' : 'missing_evidence',
        evidenceIds: action === GoalVerdictAction.COMPLETE ? [`evidence-${attemptNo}`] : [],
      },
      {
        requirementId: 'req_test',
        verdict: action === GoalVerdictAction.COMPLETE ? 'satisfied' : 'unsatisfied',
        reason: action === GoalVerdictAction.COMPLETE ? 'bound_verification' : 'missing_evidence',
        evidenceIds: action === GoalVerdictAction.COMPLETE ? [`verification-${attemptNo}`] : [],
      },
    ],
    needsVerification: action !== GoalVerdictAction.COMPLETE,
    blocker: null,
    ...overrides,
  };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

class FakeGoalStore {
  constructor(overrides = {}) {
    this.goal = {
      goalId: 'goal-1',
      ctmSessionId: 'session-1',
      currentActivationTurnId: 'turn-1',
      status: GoalStatus.ACTIVE,
      phase: GoalPhase.IDLE,
      statusReason: '',
      contractVersion: 1,
      contract: contract(),
      version: 1,
      attemptCount: 0,
      noProgressStreak: 0,
      progressFingerprint: '',
      tokensUsed: 0,
      costUsd: 0,
      tokenBudget: null,
      costBudgetUsd: null,
      attemptBudget: null,
      deadlineAtMs: null,
      leaseOwner: '',
      leaseToken: '',
      leaseExpiresAtMs: 0,
      redriveAttempts: 0,
      nextRedriveAtMs: null,
      ...overrides,
    };
    this.attempts = [];
    this.evidence = [];
    this.verificationFacts = [];
    this.events = [];
    this.objectiveVersions = [{ contractVersion: this.goal.contractVersion, contract: clone(this.goal.contract) }];
    this.keys = new Set();
    this.calls = [];
  }

  async getSnapshot() {
    return clone({
      goal: this.goal,
      objectiveVersions: this.objectiveVersions,
      attempts: this.attempts,
      evidence: this.evidence,
      verificationFacts: this.verificationFacts,
      events: this.events,
    });
  }

  mutate(name, input, change) {
    this.calls.push(name);
    if (this.keys.has(input.idempotencyKey)) return clone(this.goal);
    assert.equal(input.expectedVersion, this.goal.version, `${name} must use current version`);
    this.keys.add(input.idempotencyKey);
    change();
    this.goal.version += 1;
    return clone(this.goal);
  }

  async acquireLease(_goalId, input) {
    return this.mutate('acquireLease', input, () => {
      this.goal.leaseOwner = input.owner;
      this.goal.leaseToken = `lease-token-${input.idempotencyKey}`;
      this.goal.leaseExpiresAtMs = 100_000;
    });
  }

  async renewLease(_goalId, input) {
    return this.mutate('renewLease', input, () => {
      assert.equal(input.owner, this.goal.leaseOwner);
      assert.equal(input.leaseToken, this.goal.leaseToken);
      this.goal.leaseExpiresAtMs = 100_000;
    });
  }

  async startAttempt(_goalId, input) {
    return this.mutate('startAttempt', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      const attemptNo = this.goal.attemptCount + 1;
      this.goal.attemptCount = attemptNo;
      this.goal.phase = GoalPhase.RUNNING;
      this.attempts.push({
        goalId: this.goal.goalId,
        attemptNo,
        contractVersion: this.goal.contractVersion,
        status: 'running',
        activationTurnId: input.activationTurnId,
        providerRunId: input.providerRunId,
        startRevision: input.startRevision,
        startRevisionIdentity: clone(input.startRevisionIdentity),
        result: null,
        evaluation: {},
        verificationResult: {},
        progressFingerprint: '',
      });
    });
  }

  async finishAttempt(_goalId, input) {
    return this.mutate('finishAttempt', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      const row = this.attempts.find((item) => item.attemptNo === input.attemptNo);
      row.status = input.status;
      row.result = clone(input.result);
      row.endRevision = input.endRevision;
      row.endRevisionIdentity = clone(input.endRevisionIdentity);
      this.goal.tokensUsed += input.result.usage.inputTokens + input.result.usage.outputTokens;
      this.goal.costUsd += input.result.usage.costUsd;
      this.goal.phase = GoalPhase.EVALUATING;
    });
  }

  async appendEvidence(_goalId, input) {
    return this.mutate('appendEvidence', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      if (!this.evidence.some((item) => item.sourceEventId === input.evidence.sourceEventId)) {
        this.evidence.push(clone(input.evidence));
      }
    });
  }

  async recordVerification(_goalId, input) {
    return this.mutate('recordVerification', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      this.verificationFacts.push(clone(input.verification));
      const row = this.attempts.find((item) => item.attemptNo === input.verification.attemptNo);
      row.verificationResult = clone(input.verification.result);
      this.goal.phase = GoalPhase.VERIFYING;
    });
  }

  async recordEvaluation(_goalId, input) {
    return this.mutate('recordEvaluation', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      const row = this.attempts.find((item) => item.attemptNo === input.attemptNo);
      row.evaluation = clone(input.evaluation);
      this.goal.phase = GoalPhase.EVALUATING;
    });
  }

  async applyControllerDecision(_goalId, input) {
    return this.mutate('applyControllerDecision', input, () => {
      if (this.goal.leaseOwner) assert.equal(input.leaseToken, this.goal.leaseToken);
      this.goal.status = input.status;
      this.goal.phase = input.phase;
      this.goal.statusReason = input.statusReason;
      this.goal.noProgressStreak = input.noProgressStreak;
      this.goal.progressFingerprint = input.progressFingerprint;
      if (input.releaseLease) {
        this.goal.leaseOwner = '';
        this.goal.leaseToken = '';
        this.goal.leaseExpiresAtMs = 0;
      }
      const row = this.attempts.find((item) => item.attemptNo === input.attemptNo);
      if (row) row.progressFingerprint = input.progressFingerprint;
      this.events.push({ eventType: input.eventType, payload: clone(input.payload), eventId: input.idempotencyKey });
    });
  }

  async recoverExpiredAttempt(_goalId, input) {
    return this.mutate('recoverExpiredAttempt', input, () => {
      assert.equal(input.leaseToken, this.goal.leaseToken);
      const row = this.attempts.find((item) => item.attemptNo === input.attemptNo);
      row.status = 'interrupted';
      this.goal.phase = GoalPhase.CONTINUING;
      this.goal.leaseOwner = '';
      this.goal.leaseToken = '';
      this.goal.leaseExpiresAtMs = 0;
      this.events.push({ eventType: 'goal.attempt_recovered', eventId: input.idempotencyKey });
    });
  }

  async resumeGoal(_goalId, input) {
    return this.mutate('resumeGoal', input, () => {
      this.goal.status = GoalStatus.ACTIVE;
      this.goal.phase = GoalPhase.IDLE;
      this.goal.statusReason = '';
      this.goal.noProgressStreak = 0;
      this.goal.progressFingerprint = '';
      this.goal.currentActivationTurnId = input.activationTurnId;
      this.goal.leaseOwner = '';
      this.goal.leaseToken = '';
      this.goal.leaseExpiresAtMs = 0;
      this.events.push({ eventType: 'goal.resumed', eventId: input.idempotencyKey });
    });
  }

  async armGoalRedrive(_goalId, input) {
    return this.mutate('armGoalRedrive', input, () => {
      this.goal.nextRedriveAtMs = input.nextRedriveAtMs;
      this.events.push({ eventType: 'goal.redrive_armed', payload: { nextRedriveAtMs: input.nextRedriveAtMs }, eventId: input.idempotencyKey });
    });
  }

  async redriveGoal(_goalId, input) {
    return this.mutate('redriveGoal', input, () => {
      this.goal.status = GoalStatus.ACTIVE;
      this.goal.phase = GoalPhase.IDLE;
      this.goal.statusReason = '';
      this.goal.noProgressStreak = 0;
      this.goal.progressFingerprint = '';
      this.goal.leaseOwner = '';
      this.goal.leaseToken = '';
      this.goal.leaseExpiresAtMs = 0;
      this.goal.redriveAttempts = (this.goal.redriveAttempts || 0) + 1;
      this.goal.nextRedriveAtMs = null;
      this.events.push({ eventType: 'goal.redriven', payload: {}, eventId: input.idempotencyKey });
    });
  }

  async cancelGoal(_goalId, input) {
    return this.mutate('cancelGoal', input, () => {
      this.goal.status = GoalStatus.CANCELLED;
      this.goal.phase = null;
      this.goal.statusReason = input.reason;
      this.goal.leaseOwner = '';
      this.goal.leaseToken = '';
      this.goal.leaseExpiresAtMs = 0;
      const running = this.attempts.find((item) => item.status === 'running');
      if (running) running.status = 'interrupted';
      this.events.push({ eventType: 'goal.cancelled', eventId: input.idempotencyKey });
    });
  }
}

function controllerFor({
  store = new FakeGoalStore(), attempts = [], evaluations = [], revisions = null,
  now = () => 1_000, controllerOptions = {},
} = {}) {
  let invocation = 0;
  const revisionValues = revisions || Array.from({ length: 20 }, (_item, index) => ({ sequence: index + 1 }));
  let revisionIndex = 0;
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
          requirementIds: ['req_artifact'],
          workspaceRevision,
          subject: { file },
          result: 'observed',
          digest: `digest-${attempt.attemptNo}-${index}`,
          transcriptRef: `transcript:${attempt.attemptNo}`,
        }));
      },
    },
    workspaceRevision: {
      async capture() { return revisionValues[Math.min(revisionIndex++, revisionValues.length - 1)]; },
      async recheck() { return revisionValues[Math.min(revisionIndex++, revisionValues.length - 1)]; },
    },
    verificationPlanner: {
      async plan({ workspaceRevision }) {
        return { planId: `plan-${workspaceRevision}`, required: false, reason: 'not_required', workspaceRevision, checks: [] };
      },
    },
    verificationRunner: {
      async run(plan) {
        return { required: false, status: 'not_run', reason: 'not_required', planId: plan.planId, workspaceRevision: plan.workspaceRevision, checks: [] };
      },
    },
    completionEvaluator: {
      evaluate(input) {
        return evaluations[input.attempt.attemptNo - 1]
          || verdict(GoalVerdictAction.COMPLETE, input.attempt.attemptNo);
      },
    },
    finalizationFactsCollector: {
      async collect() {
        return {
          acceptanceValidators: { passed: true },
          ownershipGate: { passed: true },
          reviewGate: { required: false, passed: false },
          pendingApprovalIds: [],
          pendingUserInputIds: [],
        };
      },
    },
    instanceId: 'controller-1',
    leaseTtlMs: 60_000,
    now,
    idFactory: (scope, attemptNo = 0) => `${scope}-${attemptNo}`,
    ...controllerOptions,
  });
  return { controller, store, invocations: () => invocation };
}

test('canonical continuation is derived from stored truth and labels candidate prose non-authoritative', () => {
  const base = {
    goal: new FakeGoalStore().goal,
    contract: contract(),
    requirementVerdicts: verdict(GoalVerdictAction.CONTINUE, 1).requirementVerdicts,
    evidence: [{ evidenceId: 'ev-2' }, { evidenceId: 'ev-1' }],
    verification: { required: true, status: 'failed', reason: 'command_failed', workspaceRevision: 7 },
    workspaceRevision: 7,
    nextAction: 'Run the required test and fix its failures.',
  };
  const first = buildCanonicalGoalContext({ ...base, candidateAnswer: 'claim A' });
  const second = buildCanonicalGoalContext({ ...base, candidateAnswer: 'claim B' });
  assert.equal(first, second);
  assert.match(first, /Update app\.js and run npm test\./);
  assert.match(first, /Prior assistant answers are non-authoritative/);
  assert.match(first, /req_test/);
  assert.doesNotMatch(first, /claim A|claim B/);
});

test('model completion proposals remain telemetry and cannot override missing durable proof', async () => {
  const telemetry = [];
  const { controller, store } = controllerFor({
    attempts: [attemptResult(1, { modelTransitionProposal: 'complete' })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
    controllerOptions: {
      autoContinueEnabled: false,
      onTelemetry: (event) => telemetry.push(event),
    },
  });
  const result = await controller.drive('goal-1');
  assert.notEqual(result.status, GoalStatus.COMPLETED);
  assert.equal(store.attempts[0].result.modelTransitionProposal, 'complete');
  const decision = telemetry.find((event) => event.type === 'goal.authority_decision');
  assert.equal(decision?.modelProposal, 'complete');
  assert.equal(decision?.falseCompletePrevented, true);
});

test('GoalController derives protected proof context from the persisted started attempt', async () => {
  const startedContract = contract();
  const store = new FakeGoalStore({ contract: startedContract });
  const steeredContract = parseObjectiveContract({ ...startedContract, contractVersion: 2 });
  const startAttempt = store.startAttempt.bind(store);
  store.startAttempt = async (...args) => {
    const goal = await startAttempt(...args);
    store.objectiveVersions.push({ contractVersion: 2, contract: steeredContract });
    store.goal.contractVersion = 2;
    store.goal.contract = steeredContract;
    return goal;
  };
  let captured;
  const attemptExecutor = {
    async run(input) {
      captured = input;
      return attemptResult(input.attemptNo, { providerRunId: input.providerRunId });
    },
  };
  const { controller } = controllerFor({
    store,
    controllerOptions: { attemptExecutor, autoContinueEnabled: false },
    evaluations: [verdict(GoalVerdictAction.BLOCK, 1, { blocker: { code: 'test_stop' } })],
  });
  await controller.drive('goal-1', { attemptOptions: { goalProofContext: { goalId: 'model-forged' } } });
  assert.equal(store.attempts[0].contractVersion, 1);
  assert.deepEqual(captured.options.goalProofContext, {
    goalId: 'goal-1', contractVersion: startedContract.contractVersion,
    objectiveHash: startedContract.objectiveHash, attemptNo: 1, providerRunId: 'provider-1',
  });
});

test('runAttemptWithHeartbeat removes nested proof context when no protected request context exists', async () => {
  let captured;
  const { controller } = controllerFor({
    controllerOptions: { attemptExecutor: { async run(input) { captured = input; return attemptResult(1); } } },
  });
  await controller.runAttemptWithHeartbeat({ signal: new AbortController().signal }, {
    goalId: 'goal-1', attemptNo: 1, providerRunId: 'provider-1',
    options: { goalProofContext: { goalId: 'forged', contractVersion: 1, objectiveHash: 'd'.repeat(64), attemptNo: 1, providerRunId: 'bad' } },
  });
  assert.equal(captured.options.goalProofContext, undefined);
});

test('a passing raw shell event cannot replace the current stored verification plan', async () => {
  const revision = 9;
  const cwd = process.cwd();
  const result = {
    required: true, status: 'failed', reason: 'command_failed', planId: 'independent-plan',
    workspaceRevision: revision,
    checks: [{ checkId: 'independent-check', requirementIds: ['req_test'], projectRoot: cwd,
      command: 'npm test', exitCode: 1, resultRef: 'verification:failed', status: 'failed',
      outputDigest: 'e'.repeat(64), timestamp: '2026-08-14T00:00:00.000Z',
      signal: null, timedOut: false, truncated: false }],
  };
  const rawAttempt = attemptResult(1, { toolEvents: [{
    sourceEventId: 'provider-1:shell-test', type: 'tool_pair', toolCallId: 'shell-test', toolName: 'run_shell',
    input: { command: 'npm test', cwd }, result: { toolCallId: 'shell-test', ok: true, exitCode: 0, stdout: 'Tests passed.' },
  }] });
  const { controller, store } = controllerFor({
    attempts: [rawAttempt], evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)], revisions: [revision, revision, revision],
    controllerOptions: {
      autoContinueEnabled: false,
      evidenceRecorder: { normalize: normalizeAttemptEvidence },
      verificationPlanner: { async plan() { return {
        planId: 'independent-plan', required: true, reason: 'explicit_user_command', repositoryRoot: cwd,
        workspaceRevision: revision, checks: [{ checkId: 'independent-check', requirementIds: ['req_test'],
          projectRoot: cwd, command: 'npm test', source: 'user' }],
      }; } },
      verificationRunner: { async run() { return result; } },
    },
  });
  await controller.drive('goal-1', { cwd });
  const rawFact = store.evidence.find((item) => item.sourceEventId === 'provider-1:shell-test');
  assert.equal(rawFact?.kind, 'runtime_check');
  assert.equal(rawFact?.authority, 'informative');
  assert.deepEqual(rawFact?.requirementIds, []);
  assert.equal(store.evidence.some((item) => item.kind === 'runtime_check' && item.authority === 'authoritative'), false);
  assert.equal(store.verificationFacts[0].result.status, 'failed');
});

test('actual GoalController native edit plus stored passing npm test binds and completes the local target', { timeout: 60000 }, async (t) => {
  t.after(async () => closeRuntimeWorkerPool());
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-proof-controller-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'goal-proof-fixture', scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(cwd, 'test.js'), "if (require('./sum')(4, 5) !== 9) process.exit(1);\n");
  const objectiveText = 'Fix sum.js to add numbers and run npm test.';
  const objectiveContract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [
      { requirementId: 'req_sum', text: 'Fix sum.js to add numbers', source: 'user', sourceSpan: { start: 0, end: 'Fix sum.js to add numbers'.length }, kind: 'deliverable', proofPolicy: 'artifact' },
      { requirementId: 'req_test', text: 'run npm test', source: 'user', sourceSpan: { start: objectiveText.indexOf('run npm test'), end: objectiveText.indexOf('run npm test') + 'run npm test'.length }, kind: 'verification', proofPolicy: 'runtime_check' },
    ],
    residualText: [], explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
  const store = new FakeGoalStore({ contract: objectiveContract, attemptBudget: 1 });
  let providerCalls = 0;
  const provider = {
    type: 'fake-goal-proof',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'write-sum', name: 'write_file', input: {
          file_path: 'sum.js', content: 'module.exports = (left, right) => left + right;\n',
          goalProofContext: { goalId: 'forged-by-model', contractVersion: 999, objectiveHash: 'f'.repeat(64), attemptNo: 999, providerRunId: 'forged-run' },
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof' } };
      } else {
        yield { type: 'text_delta', data: { text: 'Implemented and tested.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof' } };
      }
    },
  };
  const { controller } = controllerFor({
    store,
    revisions: [{ sequence: 7 }, { sequence: 7 }, { sequence: 7 }],
    controllerOptions: {
      attemptExecutor: new AttemptExecutor(),
      evidenceRecorder: { normalize: async () => [] },
      completionEvaluator: { evaluate: evaluateGoalCompletion },
      verificationPlanner: { plan: planVerification },
      verificationRunner: { run: (plan, revision) => runVerificationPlan({ plan, workspaceRevision: revision }) },
      finalizationFactsCollector: { async collect() { return {
        acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
        reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
      }; } },
    },
  });
  const result = await controller.drive('goal-1', { cwd, attemptOptions: {
    cwd, provider, model: 'fixture', maxTurns: 2,
    persistTranscript: false, completionAudit: false, reviewThread: false,
    actionMemoryAuditWrites: false, promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null, skillRunner: null,
  } });
  assert.equal(result.status, GoalStatus.COMPLETED);
  assert.ok(store.evidence.some((fact) => fact.kind === 'artifact' && fact.authority === 'authoritative'
    && fact.requirementIds.includes('req_sum') && fact.subject?.hostLocalProof?.targets?.some((target) => target.path === 'sum.js')));
  assert.ok(store.evidence.some((fact) => fact.kind === 'runtime_check' && fact.authority === 'authoritative'
    && fact.requirementIds.includes('req_test') && fact.subject?.hostVerificationProof?.checks?.length));
});

test('reused bound source target still gets current verification when the latest attempt only reads it', { timeout: 60000 }, async (t) => {
  t.after(async () => closeRuntimeWorkerPool());
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-proof-reuse-read-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'goal-proof-reuse', scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(cwd, 'test.js'), "if (require('./sum')(4, 5) !== 9) process.exit(1);\n");
  const objectiveText = 'Fix sum.js to add numbers and run npm test.';
  const objectiveContract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [
      { requirementId: 'req_sum', text: 'Fix sum.js to add numbers', source: 'user', sourceSpan: { start: 0, end: 'Fix sum.js to add numbers'.length }, kind: 'deliverable', proofPolicy: 'artifact' },
      { requirementId: 'req_test', text: 'run npm test', source: 'user', sourceSpan: { start: objectiveText.indexOf('run npm test'), end: objectiveText.indexOf('run npm test') + 'run npm test'.length }, kind: 'verification', proofPolicy: 'runtime_check' },
    ],
    residualText: [], explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'turn-1' },
  });
  const store = new FakeGoalStore({ contract: objectiveContract, attemptBudget: 2 });
  let providerCalls = 0;
  const provider = {
    type: 'fake-goal-proof-reuse',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'write-wrong-sum', name: 'write_file', input: { file_path: 'sum.js', content: 'module.exports = (left, right) => left - right;\n' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof-reuse' } };
      } else if (providerCalls === 2) {
        yield { type: 'text_delta', data: { text: 'The implementation is in place.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof-reuse' } };
      } else if (providerCalls === 3) {
        yield { type: 'tool_call', data: { id: 'read-sum-only', name: 'read_file', input: { file_path: 'sum.js' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof-reuse' } };
      } else {
        yield { type: 'text_delta', data: { text: 'The existing implementation is correct.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-goal-proof-reuse' } };
      }
    },
  };
  const plannerInputs = [];
  const revisions = [{ sequence: 21 }, { sequence: 21 }, { sequence: 21 }, { sequence: 22 }, { sequence: 22 }, { sequence: 22 }];
  const { controller } = controllerFor({
    store, revisions,
    controllerOptions: {
      attemptExecutor: new AttemptExecutor(),
      evidenceRecorder: { normalize: async () => [] },
      completionEvaluator: { evaluate: evaluateGoalCompletion },
      verificationPlanner: { plan(input) { plannerInputs.push(input); return planVerification(input); } },
      verificationRunner: { run: (plan, revision) => runVerificationPlan({ plan, workspaceRevision: revision }) },
      finalizationFactsCollector: { async collect() { return {
        acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
        reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
      }; } },
    },
  });
  const result = await controller.drive('goal-1', { cwd, attemptOptions: {
    cwd, provider, model: 'fixture', maxTurns: 2,
    persistTranscript: false, completionAudit: false, reviewThread: false,
    actionMemoryAuditWrites: false, promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null, skillRunner: null,
  } });
  assert.notEqual(result.status, GoalStatus.COMPLETED);
  assert.equal(store.attempts.length, 2);
  assert.equal(store.attempts[1].result.changedFiles.length, 0);
  assert.equal(store.verificationFacts.length, 2);
  assert.equal(store.verificationFacts[1].result.status, 'failed');
  assert.ok(plannerInputs[1].artifactManifest.artifacts.some((item) => item.path === 'sum.js' && item.class === 'source_code'));
  assert.ok(store.evidence.some((fact) => fact.attemptNo === 2 && fact.kind === 'artifact'
    && fact.authority === 'authoritative' && fact.requirementIds.includes('req_sum')
    && fact.subject?.hostLocalProof?.targets?.some((target) => target.path === 'sum.js')));
});

test('production goal finalization facts come from trusted finalization gates and fail closed if absent', async () => {
  assert.deepEqual(await collectGoalFinalizationFacts({
    contract: contract(),
    attempt: attemptResult(1, { changedFiles: ['app.js'] }),
    cwd: process.cwd(),
  }), {
    acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
    reviewGate: { required: false, passed: true }, pendingApprovalIds: [], pendingUserInputIds: [],
  });
  assert.deepEqual((await collectGoalFinalizationFacts({
    contract: contract(),
    attempt: attemptResult(1, { changedFiles: [], waitState: { kind: 'approval', requestId: 'approval-1' } }),
    cwd: process.cwd(),
  })).pendingApprovalIds, ['approval-1']);
  assert.deepEqual(await collectGoalFinalizationFacts({ contract: contract(), attempt: attemptResult(1) }, {
    collectFinalizationFactsImpl: async () => ({ gates: [] }),
  }), {
    acceptanceValidators: { passed: false }, ownershipGate: { passed: false },
    reviewGate: { required: true, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
  });
});

test('progress fingerprint is exact, stable, and ignores candidate prose', () => {
  const base = {
    contractVersion: 1,
    workspaceRevision: 9,
    evidence: [{ evidenceId: 'b', digest: '2' }, { evidenceId: 'a', digest: '1' }],
    requirementVerdicts: verdict(GoalVerdictAction.CONTINUE, 1).requirementVerdicts,
    verification: { required: true, status: 'failed', reason: 'command_failed', planId: 'plan-1' },
    blocker: { code: 'verification_failed' },
    pendingApprovalIds: [],
    pendingUserInputIds: [],
  };
  assert.equal(
    progressFingerprint({ ...base, candidateAnswer: 'done' }),
    progressFingerprint({ ...base, evidence: [...base.evidence].reverse(), candidateAnswer: 'not done' }),
  );
  assert.notEqual(progressFingerprint(base), progressFingerprint({ ...base, workspaceRevision: 10 }));
});

test('authoritative controller passes revision-bound attempt artifact manifests for plan source and mixed runs', async () => {
  const cases = [
    {
      name: 'incident plan', changedFiles: ['plan.md', '.tmp-run/x', '.ruff_cache/y'],
      artifacts: [
        { path: 'plan.md', class: 'plan', intentional: true, checks: [{ name: 'content', status: 'passed' }] },
        { path: '.tmp-run/x', class: 'scratch', intentional: false },
        { path: '.ruff_cache/y', class: 'cache', intentional: false },
      ], expected: ['plan', 'scratch', 'cache'],
    },
    { name: 'source', changedFiles: ['app.js'], artifacts: [{ path: 'app.js', class: 'source_code', intentional: true }], expected: ['source_code'] },
    {
      name: 'mixed', changedFiles: ['app.js', 'plan.md'], artifacts: [
        { path: 'app.js', class: 'source_code', intentional: true },
        { path: 'plan.md', class: 'plan', intentional: true, checks: [{ name: 'content', status: 'passed' }] },
      ], expected: ['source_code', 'plan'],
    },
  ];
  for (const item of cases) {
    let plannerInput = null;
    const run = controllerFor({
      attempts: [attemptResult(1, { changedFiles: item.changedFiles, artifacts: item.artifacts })],
      evaluations: [verdict(GoalVerdictAction.CONTINUE, 1, { needsVerification: true })],
      controllerOptions: {
        verificationPlanner: { async plan(input) { plannerInput = input; return { planId: 'p', required: false, reason: 'not_required', workspaceRevision: input.workspaceRevision, checks: [] }; } },
      },
    });
    await run.controller.drive('goal-1');
    assert.ok(plannerInput, item.name);
    assert.equal(plannerInput.artifactManifest.workspaceRevision, plannerInput.workspaceRevision, item.name);
    assert.deepEqual(plannerInput.artifactManifest.artifacts.map((artifact) => artifact.class).sort(), [...item.expected].sort(), item.name);
  }
});

test('source changes without a safe verifier emit the production no-verifier metric', async () => {
  const metrics = [];
  const { controller } = controllerFor({
    attempts: [attemptResult(1, { changedFiles: ['app.js'],
      artifacts: [{ path: 'app.js', class: 'source_code', intentional: true }] })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1, { needsVerification: true })],
    controllerOptions: {
      autoContinueEnabled: false,
      lifecycleTelemetry: { emit() {}, increment: (name, value, labels) => metrics.push({ name, value, labels }) },
      verificationPlanner: { async plan({ workspaceRevision }) { return {
        planId: 'no-verifier', required: true, reason: 'no_safe_verifier', workspaceRevision, checks: [],
      }; } },
      verificationRunner: { async run(plan, workspaceRevision) { return {
        required: true, status: 'not_run', reason: 'no_safe_verifier', planId: plan.planId,
        workspaceRevision, checks: [],
      }; } },
    },
  });
  await controller.drive('goal-1');
  assert.deepEqual(metrics, [{ name: 'code_changes_no_verifier', value: 1,
    labels: { artifactClass: 'source_code' } }]);
});

test('failed verification for a non-code artifact emits the anomaly metric', async () => {
  const metrics = [];
  const { controller } = controllerFor({
    attempts: [attemptResult(1, { changedFiles: ['plan.md'],
      artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1, { needsVerification: true })],
    controllerOptions: {
      autoContinueEnabled: false,
      lifecycleTelemetry: { emit() {}, increment: (name, value, labels) => metrics.push({ name, value, labels }) },
      verificationPlanner: { async plan({ workspaceRevision }) { return {
        planId: 'plan-check', required: true, reason: 'safe_default', workspaceRevision,
        checks: [{ checkId: 'content-check', requirementIds: ['req_artifact'], projectRoot: '/repo',
          command: 'verify plan', resultRef: 'planned' }],
      }; } },
      verificationRunner: { async run(plan, workspaceRevision) { return {
        required: true, status: 'failed', reason: 'command_failed', planId: plan.planId, workspaceRevision,
        checks: [{ ...plan.checks[0], status: 'failed', exitCode: 1, signal: null, timedOut: false,
          truncated: false, outputDigest: '0'.repeat(64), timestamp: '2026-08-13T20:00:00.000Z' }],
      }; } },
    },
  });
  await controller.drive('goal-1');
  assert.deepEqual(metrics, [{ name: 'non_code_verification_failure', value: 1,
    labels: { artifactClass: 'plan' } }]);
});

test('GoalController rejects a nameless executed verification fact before persistence', async () => {
  const { controller, store } = controllerFor({
    attempts: [attemptResult(1, { changedFiles: ['app.js'], artifacts: [{ path: 'app.js', class: 'source_code', intentional: true }] })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1, { needsVerification: true })],
    controllerOptions: {
      verificationPlanner: { async plan({ workspaceRevision }) {
        return { planId: 'plan-1', required: true, reason: 'safe_default', workspaceRevision, checks: [{ checkId: 'check_1', requirementIds: ['req_test'], projectRoot: '/repo', command: 'npm test', resultRef: 'planned' }] };
      } },
      verificationRunner: { async run(_plan, workspaceRevision) {
        return { required: true, status: 'failed', reason: 'command_failed', planId: 'plan-1', workspaceRevision, checks: [{
          requirementIds: ['req_test'], projectRoot: '/repo', command: 'npm test', exitCode: 1,
          resultRef: 'result-1', status: 'failed', outputDigest: '0'.repeat(64), timestamp: '2026-08-13T20:00:00.000Z',
          signal: null, timedOut: false, truncated: false,
        }] };
      } },
    },
  });
  await assert.rejects(() => controller.drive('goal-1'), /checkId|named/i);
  assert.equal(store.verificationFacts.length, 0);
});

test('real exchange through AttemptExecutor reaches GoalController with incident source and mixed artifacts', { timeout: 60000 }, async (t) => {
  t.after(async () => closeRuntimeWorkerPool());
  const cases = [
    { name: 'incident', writes: [['promotion-plan.md', '# Plan\n\nReady.']], expected: ['plan'] },
    { name: 'scratch-looking source', writes: [['.memda-tmp/requested.js', 'module.exports = {};\n']], expected: ['source_code'] },
    { name: 'mixed', writes: [['app.js', 'module.exports = {};\n'], ['plan.md', '# Plan\n\nReady.']], expected: ['source_code', 'plan'] },
  ];
  for (const item of cases) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `goal-artifact-${item.name.replace(/\W/g, '-')}-`));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    let providerCalls = 0;
    const provider = {
      type: `fake-${item.name}`,
      async *chatStream() {
        providerCalls += 1;
        if (providerCalls === 1) {
          for (const [filePath, content] of item.writes) {
            yield { type: 'tool_call', data: { id: `write-${filePath}`, name: 'write_file', input: { file_path: filePath, content } } };
          }
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: `fake-${item.name}` } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'done\n' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: `fake-${item.name}` } };
      },
    };
    let plannerInput = null;
    const { controller } = controllerFor({
      evaluations: [verdict(GoalVerdictAction.CONTINUE, 1, { needsVerification: true })],
      controllerOptions: {
        attemptExecutor: new AttemptExecutor(),
        verificationPlanner: { async plan(input) {
          plannerInput = input;
          return { planId: 'p', required: false, reason: 'not_required', workspaceRevision: input.workspaceRevision, checks: [] };
        } },
      },
    });
    await controller.drive('goal-1', { cwd, attemptOptions: {
      cwd, provider, model: 'fake-1', maxTurns: 2, tools: undefined,
      persistTranscript: false, completionAudit: false, verify: false, reviewThread: false,
      actionMemoryAuditWrites: false, promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
      mcpClient: null, skillRunner: null,
    } });
    assert.ok(plannerInput, item.name);
    assert.deepEqual(plannerInput.artifactManifest.artifacts
      .filter((artifact) => artifact.intentional === true)
      .map((artifact) => artifact.class).sort(), [...item.expected].sort(), item.name);
  }
});

test('real GoalController completes a checked plan plus scratch/cache with neutral not-required verification', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-checked-plan-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.tmp-run'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.ruff_cache'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'promotion-plan.md'), '# Promotion plan\n\n## Rollback\nUndo.\n\n## Monitoring\nWatch.\n\n## Owner\nPlatform.\n');
  fs.writeFileSync(path.join(cwd, '.tmp-run/notes'), 'scratch');
  fs.writeFileSync(path.join(cwd, '.ruff_cache/state'), 'cache');
  const objectiveText = 'Create promotion-plan.md with Rollback, Monitoring, and Owner sections.';
  const planContract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
  const store = new FakeGoalStore({ contract: planContract });
  const rawAttempt = attemptResult(1, {
    changedFiles: ['promotion-plan.md', '.tmp-run/notes', '.ruff_cache/state'],
    artifacts: [
      { path: 'promotion-plan.md', class: 'plan', intentional: true, source: 'write_tool', operation: 'create' },
      { path: '.tmp-run/notes', class: 'scratch', intentional: false },
      { path: '.ruff_cache/state', class: 'cache', intentional: false },
    ],
  });
  const { controller } = controllerFor({
    store, attempts: [rawAttempt], revisions: [{ sequence: 1 }, { sequence: 1 }, { sequence: 1 }],
    controllerOptions: {
      evidenceRecorder: { normalize({ attempt, workspaceRevision }) {
        const sourceEventId = `${attempt.providerRunId}:artifact:promotion-plan.md`;
        return [{
          evidenceId: 'e-plan', goalId: attempt.goalId, attemptNo: attempt.attemptNo,
          sourceEventId, kind: 'artifact', authority: 'authoritative',
          requirementIds: ['req_plan'], workspaceRevision, subject: {
            file: 'promotion-plan.md', intentional: true, class: 'plan',
            provenance: {
              source: 'attempt_runtime_event', goalId: attempt.goalId, attemptNo: attempt.attemptNo,
              providerRunId: attempt.providerRunId, sourceEventId, sourceDigest: 'e'.repeat(64),
              contractVersion: planContract.contractVersion, objectiveHash: planContract.objectiveHash,
            },
          },
          result: 'observed', digest: 'd'.repeat(64), transcriptRef: attempt.candidateAnswer.transcriptRef,
        }];
      } },
      completionEvaluator: { evaluate: evaluateGoalCompletion },
      verificationPlanner: { plan: planVerification },
      verificationRunner: { run: (plan, revision) => runVerificationPlan({ plan, workspaceRevision: revision }) },
    },
  });
  const result = await controller.drive('goal-1', { cwd });
  assert.equal(result.status, GoalStatus.COMPLETED);
  assert.equal(store.verificationFacts[0].result.status, 'not_run');
  assert.equal(store.verificationFacts[0].result.reason, 'not_required');
});

test('GoalController refuses checked-plan completion when the workspace revision drifts before decision', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-checked-plan-drift-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'plan.md'), '# Plan\n\n## Rollback\nUndo.\n\n## Monitoring\nWatch.\n\n## Owner\nPlatform.\n');
  const objectiveText = 'Create plan.md with Rollback, Monitoring, and Owner sections.';
  const planContract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_plan', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
  const store = new FakeGoalStore({ contract: planContract, attemptBudget: 1 });
  const rawAttempt = attemptResult(1, {
    changedFiles: ['plan.md'],
    artifacts: [{ path: 'plan.md', class: 'plan', intentional: true, source: 'write_tool', operation: 'create' }],
  });
  const { controller } = controllerFor({
    store, attempts: [rawAttempt], revisions: [{ sequence: 1 }, { sequence: 1 }, { sequence: 2 }],
    controllerOptions: {
      evidenceRecorder: { normalize({ attempt, workspaceRevision }) {
        const sourceEventId = `${attempt.providerRunId}:artifact:plan.md`;
        return [{
          evidenceId: 'e-plan-drift', goalId: attempt.goalId, attemptNo: attempt.attemptNo,
          sourceEventId, kind: 'artifact', authority: 'authoritative', requirementIds: ['req_plan'], workspaceRevision,
          subject: { file: 'plan.md', intentional: true, class: 'plan', provenance: {
            source: 'attempt_runtime_event', goalId: attempt.goalId, attemptNo: attempt.attemptNo,
            providerRunId: attempt.providerRunId, sourceEventId, sourceDigest: 'e'.repeat(64),
            contractVersion: planContract.contractVersion, objectiveHash: planContract.objectiveHash,
          } },
          result: 'observed', digest: 'd'.repeat(64), transcriptRef: attempt.candidateAnswer.transcriptRef,
        }];
      } },
      completionEvaluator: { evaluate: evaluateGoalCompletion },
      verificationPlanner: { plan: planVerification },
      verificationRunner: { run: (plan, revision) => runVerificationPlan({ plan, workspaceRevision: revision }) },
    },
  });
  const result = await controller.drive('goal-1', { cwd });
  assert.equal(result.status, GoalStatus.BLOCKED);
  assert.equal(store.attempts[0].evaluation.action, GoalVerdictAction.CONTINUE);
  assert.equal(store.attempts[0].evaluation.workspaceRevision, 2);
});

test('progress fingerprint ignores verification output noise but tracks semantic verification transitions', () => {
  const outputDigest = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const semantic = {
    contractVersion: 1,
    workspaceRevision: {
      revisionId: 'revision_same', snapshotDigest: 'a'.repeat(64), sequence: 8,
    },
    evidence: [{
      evidenceId: 'generated-evidence-1', sourceEventId: 'provider-run-1:tool-1',
      authority: 'authoritative', kind: 'artifact', result: 'observed', digest: 'artifact-digest',
      subject: { path: 'app.js' }, transcriptRef: 'transcript:provider-1#tool-1',
      requirementIds: ['req_artifact'], workspaceRevision: 8, createdAtMs: 100,
    }],
    requirementVerdicts: [{
      requirementId: 'req_test', verdict: 'unsatisfied', reason: 'verification_failed',
      evidenceIds: ['generated-evidence-1'],
    }],
    verification: {
      required: true, status: 'failed', reason: 'command_failed', planId: 'generated-plan-1',
      workspaceRevision: 8, createdAtMs: 101,
      checks: [{
      checkId: 'generated-check-1', command: 'npm test', projectRoot: '/repo',
        status: 'failed', exitCode: 1,
        outputDigest: outputDigest('✔ 1 test failed · duration_ms 14.231'), resultRef: 'result:1',
      }],
    },
    blocker: { code: 'verification_failed' },
  };
  const equivalentReplay = {
    ...semantic,
    evidence: [{
      ...semantic.evidence[0], evidenceId: 'generated-evidence-2',
      sourceEventId: 'provider-run-2:tool-9', transcriptRef: 'transcript:provider-2#tool-9',
      createdAtMs: 999,
    }],
    requirementVerdicts: [{
      ...semantic.requirementVerdicts[0], evidenceIds: ['generated-evidence-2'],
    }],
    verification: {
      ...semantic.verification, planId: 'generated-plan-2', createdAtMs: 999,
      checks: [{
        ...semantic.verification.checks[0], checkId: 'generated-check-2', resultRef: 'result:2',
      }],
    },
  };
  assert.equal(progressFingerprint(semantic), progressFingerprint(equivalentReplay),
    'attempt-generated IDs and timestamps are not semantic progress');
  const timingOnlyReplay = {
    ...equivalentReplay,
    verification: {
      ...equivalentReplay.verification,
      checks: [{
        ...equivalentReplay.verification.checks[0],
        outputDigest: outputDigest('✔ 1 test failed · duration_ms 31.784'),
      }],
    },
  };
  const initialFingerprint = progressFingerprint(semantic);
  const timingFingerprint = progressFingerprint(timingOnlyReplay);
  assert.equal(initialFingerprint, timingFingerprint,
    'different test timing output does not reset the no-progress streak');

  const secondTurn = decideContinuation({
    goal: { progressFingerprint: initialFingerprint, noProgressStreak: 1 },
    attempt: attemptResult(2),
    verdict: verdict(GoalVerdictAction.CONTINUE, 2),
    fingerprint: timingFingerprint,
  });
  assert.equal(secondTurn.action, 'continue');
  assert.equal(secondTurn.noProgressStreak, 2);
  const thirdTurn = decideContinuation({
    goal: { progressFingerprint: timingFingerprint, noProgressStreak: secondTurn.noProgressStreak },
    attempt: attemptResult(3),
    verdict: verdict(GoalVerdictAction.CONTINUE, 3),
    fingerprint: timingFingerprint,
  });
  assert.equal(thirdTurn.action, 'block');
  assert.equal(thirdTurn.noProgressStreak, 3);
  assert.equal(thirdTurn.blocker.code, BlockerCode.NO_PROGRESS);

  assert.notEqual(progressFingerprint(semantic), progressFingerprint({
    ...equivalentReplay,
    evidence: [{ ...equivalentReplay.evidence[0], digest: 'new-artifact-digest' }],
  }), 'new authoritative evidence content resets the no-progress audit');
  const baseCheck = semantic.verification.checks[0];
  for (const [label, change] of [
    ['command', { command: 'npm run test' }],
    ['cwd', { projectRoot: '/other-repo' }],
    ['check status', { status: 'passed' }],
    ['exit code', { exitCode: 0 }],
  ]) {
    assert.notEqual(progressFingerprint(semantic), progressFingerprint({
      ...semantic,
      verification: { ...semantic.verification, checks: [{ ...baseCheck, ...change }] },
    }), `a changed verification ${label} remains substantive`);
  }
  for (const [label, change] of [
    ['required flag', { required: false }],
    ['verification status', { status: 'passed' }],
    ['verification reason', { reason: 'all_checks_passed' }],
  ]) {
    assert.notEqual(progressFingerprint(semantic), progressFingerprint({
      ...semantic,
      verification: { ...semantic.verification, ...change },
    }), `a changed ${label} remains substantive`);
  }
});

test('host proof progress uses final target and verification semantics, not witness or before-state entropy', () => {
  const base = {
    contractVersion: 1, workspaceRevision: 12,
    requirementVerdicts: [{ requirementId: 'req_sum', verdict: 'unsatisfied', reason: 'missing_current_authoritative_evidence' }],
    evidence: [{
      authority: 'authoritative', kind: 'artifact', result: 'observed', requirementIds: ['req_sum'],
      digest: 'record-a', subject: {
        hostLocalProof: { schemaVersion: 1, targets: [{
          path: 'sum.js', operation: 'modify', before: { exists: true, digest: 'before-a' },
          after: { exists: true, digest: 'after-a' },
        }] },
        provenance: { attemptNo: 1, sourceEventId: 'source-a', sourceDigest: 'source-a', signature: 'sig-a' },
      },
    }],
    verification: {
      required: true, status: 'failed', reason: 'command_failed',
      checks: [{ command: 'npm test', projectRoot: '/repo', status: 'failed', exitCode: 1,
        outputDigest: 'output-a', timestamp: '2026-01-01T00:00:00.000Z', resultRef: 'result-a' }],
    },
  };
  const original = progressFingerprint(base);
  const replay = structuredClone(base);
  replay.evidence[0].digest = 'record-b';
  replay.evidence[0].subject.hostLocalProof.targets[0].before.digest = 'before-random-intermediate';
  replay.evidence[0].subject.provenance = { attemptNo: 4, sourceEventId: 'source-b', sourceDigest: 'source-b', signature: 'sig-b' };
  replay.verification.checks[0].outputDigest = 'output-b';
  replay.verification.checks[0].timestamp = '2026-01-02T00:00:00.000Z';
  replay.verification.checks[0].resultRef = 'result-b';
  assert.equal(progressFingerprint(replay), original);
  const changedTarget = structuredClone(replay);
  changedTarget.evidence[0].subject.hostLocalProof.targets[0].after.digest = 'after-b';
  assert.notEqual(progressFingerprint(changedTarget), original);
  const changedCheck = structuredClone(replay);
  changedCheck.verification.checks[0].exitCode = 0;
  changedCheck.verification.checks[0].status = 'passed';
  assert.notEqual(progressFingerprint(changedCheck), original);
  const changedCoverage = structuredClone(replay);
  changedCoverage.verification.checks[0].requirementIds = ['req_other'];
  assert.notEqual(progressFingerprint(changedCoverage), original);
  const ordinary = structuredClone(base);
  delete ordinary.evidence[0].subject.hostLocalProof;
  ordinary.evidence[0].digest = 'ordinary-changed';
  assert.notEqual(progressFingerprint(ordinary), progressFingerprint({ ...ordinary, evidence: [{ ...ordinary.evidence[0], digest: 'ordinary-original' }] }));
});

test('canonical continuation carries bounded evidence provenance and failed verification facts without raw output', () => {
  const hugeSecretOutput = `token=secret-${'x'.repeat(10_000)}`;
  const context = buildCanonicalGoalContext({
    goal: { goalId: 'goal-1', attemptCount: 1 },
    contract: contract(),
    workspaceRevision: 7,
    evidence: [{
      evidenceId: 'evidence-1', digest: 'digest-1', authority: 'authoritative',
      result: 'failed', transcriptRef: 'transcript:provider-1#tool-9', sourceEventId: 'tool-9',
    }],
    verification: {
      required: true, status: 'failed', reason: 'command_failed', planId: 'plan-1',
      workspaceRevision: 7,
      checks: [{ command: 'npm test', projectRoot: '/repo', status: 'failed', exitCode: 1,
        resultRef: 'verify:1', outputDigest: 'a'.repeat(64), rawOutput: hugeSecretOutput }],
    },
  });
  assert.match(context, /source-event="tool-9"/);
  assert.match(context, /transcript-ref="transcript:provider-1#tool-9"/);
  assert.match(context, /result="failed"/);
  assert.match(context, /command="npm test"/);
  assert.match(context, /cwd="\/repo"/);
  assert.match(context, /result-ref="verify:1"/);
  assert.match(context, new RegExp(`output-digest="${'a'.repeat(64)}"`));
  assert.doesNotMatch(context, /token=secret/);
  assert.ok(Buffer.byteLength(context, 'utf8') < 16_384);
});

test('controller fails closed when durable adapter mutations are missing', () => {
  assert.throws(
    () => new GoalController({ store: { getSnapshot() {} }, attemptExecutor: { run() {} } }),
    (error) => error instanceof GoalControllerAdapterError && /applyControllerDecision/.test(error.message),
  );
});

test('one incomplete attempt automatically continues and only evaluating current work can complete', async () => {
  const store = new FakeGoalStore();
  const { controller, invocations } = controllerFor({
    store,
    attempts: [
      attemptResult(1, { changedFiles: [] }),
      attemptResult(2, { changedFiles: ['app.js'] }),
    ],
    evaluations: [
      verdict(GoalVerdictAction.CONTINUE, 1),
      verdict(GoalVerdictAction.COMPLETE, 2),
    ],
  });
  const result = await controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.COMPLETED);
  assert.equal(invocations(), 2);
  assert.deepEqual(store.events.map((event) => event.eventType), [
    'goal.continuation_scheduled',
    'goal.completed',
  ]);
  assert.equal(store.goal.leaseOwner, '');
  assert.equal(store.goal.tokensUsed, 30);
});

test('auto-continuation kill switch blocks incomplete truth and never converts it to completion', async () => {
  const telemetry = [];
  const { controller, store, invocations } = controllerFor({
    attempts: [attemptResult(1, { modelTransitionProposal: 'complete' })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
    controllerOptions: { autoContinueEnabled: false, onTelemetry: (event) => telemetry.push(event) },
  });

  const result = await controller.drive('goal-1');

  assert.equal(result.status, GoalStatus.BLOCKED);
  assert.equal(result.statusReason, 'auto_continuation_disabled');
  assert.equal(invocations(), 1);
  assert.equal(store.events.at(-1).eventType, 'goal.blocked');
  assert.equal(store.events.some((event) => event.eventType === 'goal.completed'), false);
  assert.deepEqual(telemetry, [{
    type: 'verification.applicability',
    artifactClasses: [],
    policy: 'artifact_manifest_v1',
    requiredChecks: [],
    excludedScratchCount: 0,
  }, {
    type: 'goal.authority_decision',
    goalId: 'goal-1',
    contractVersion: 1,
    attemptNo: 1,
    action: 'block',
    reason: 'auto_continuation_disabled',
    modelProposal: 'complete',
    verdictMismatch: true,
    falseCompletePrevented: true,
    extraAttemptScheduled: false,
    noProgressStreak: 1,
    verificationStatus: 'not_run',
    blockerCode: 'auto_continuation_disabled',
  }, {
    type: 'outcome.projected',
    goalStatus: 'blocked',
    goalPhase: 'idle',
    verificationStatus: 'not_run',
    verificationReason: 'not_required',
    interactionStatus: '',
    uiLabel: 'Blocked',
  }]);
  assert.doesNotMatch(JSON.stringify(telemetry), /Update app|npm test|I think this is complete/);
});

test('third identical autonomous fingerprint blocks no_progress and resume starts a fresh audit', async () => {
  const sameRevision = Array.from({ length: 20 }, () => ({ sequence: 4 }));
  const { controller, store, invocations } = controllerFor({
    attempts: [attemptResult(1), attemptResult(2), attemptResult(3)],
    evaluations: [
      verdict(GoalVerdictAction.CONTINUE, 1, { workspaceRevision: 4 }),
      verdict(GoalVerdictAction.CONTINUE, 2, { workspaceRevision: 4 }),
      verdict(GoalVerdictAction.CONTINUE, 3, { workspaceRevision: 4 }),
    ],
    revisions: sameRevision,
  });
  const blocked = await controller.drive('goal-1');
  assert.equal(blocked.status, GoalStatus.BLOCKED);
  assert.equal(blocked.statusReason, 'no_progress');
  assert.equal(blocked.noProgressStreak, 3);
  assert.equal(invocations(), 3);
  assert.equal(store.events.at(-1).eventType, 'goal.blocked');

  const resumedController = controllerFor({
    store,
    attempts: [attemptResult(4, { changedFiles: ['app.js'] })],
    evaluations: [undefined, undefined, undefined, verdict(GoalVerdictAction.COMPLETE, 4)],
    revisions: Array.from({ length: 10 }, () => ({ sequence: 5 })),
  }).controller;
  const freshAudit = await resumedController.resume('goal-1', { activationTurnId: 'turn-resume' });
  assert.equal(freshAudit.noProgressStreak, 0);
  assert.equal(freshAudit.progressFingerprint, '');
  assert.equal(store.events.at(-1).eventType, 'goal.resumed');
  const resumed = await resumedController.drive('goal-1');
  assert.equal(resumed.status, GoalStatus.COMPLETED);
  assert.equal(store.goal.attemptCount, 4);
});

for (const scenario of [
  { name: 'approval', stopKind: AttemptStopKind.WAITING_APPROVAL, phase: GoalPhase.WAITING_APPROVAL, eventType: 'goal.waiting_approval' },
  { name: 'input', stopKind: AttemptStopKind.WAITING_INPUT, phase: GoalPhase.WAITING_INPUT, eventType: 'goal.waiting_input' },
]) {
  test(`typed ${scenario.name} stop waits without increasing no-progress`, async () => {
    const { controller, store } = controllerFor({
      attempts: [attemptResult(1, { stopKind: scenario.stopKind })],
      evaluations: [verdict(
        scenario.stopKind === AttemptStopKind.WAITING_APPROVAL
          ? GoalVerdictAction.WAIT_FOR_APPROVAL
          : GoalVerdictAction.WAIT_FOR_INPUT,
        1,
      )],
    });
    const result = await controller.drive('goal-1');
    assert.equal(result.status, GoalStatus.ACTIVE);
    assert.equal(result.phase, scenario.phase);
    assert.equal(result.noProgressStreak, 0);
    assert.equal(store.events.at(-1).eventType, scenario.eventType);
  });
}

test('typed user interrupt pauses and typed non-retryable provider error blocks', async () => {
  const pausedRun = controllerFor({
    attempts: [attemptResult(1, { stopKind: AttemptStopKind.USER_INTERRUPT })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
  });
  assert.equal((await pausedRun.controller.drive('goal-1')).status, GoalStatus.PAUSED);
  assert.equal(pausedRun.store.goal.statusReason, 'user_interrupt');

  // A non-retryable provider error whose code/type is not one of the classifier's known
  // types must fail closed to PROVIDER_ERROR_UNCLASSIFIED — not collapsed into
  // provider_unavailable (which would make it eligible for automatic re-drive), and not
  // into request_rejected (which would accuse Memda of a malformed request we never
  // observed). 'unavailable' here is a generic/legacy code, not the real provider-error
  // type string 'provider_unavailable'.
  const failedRun = controllerFor({
    attempts: [attemptResult(1, {
      stopKind: AttemptStopKind.PROVIDER_ERROR,
      error: { kind: 'provider_error', code: 'unavailable', message: 'down', retryable: false, providerError: null },
    })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
  });
  assert.equal((await failedRun.controller.drive('goal-1')).status, GoalStatus.BLOCKED);
  assert.equal(failedRun.store.goal.statusReason, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
});

test('provider retry exhaustion blocks provider_unavailable (transient path) even when the underlying error is retryable', async () => {
  const run = controllerFor({
    attempts: [attemptResult(1, {
      stopKind: AttemptStopKind.PROVIDER_ERROR,
      providerStopReason: 'retry_budget_exhausted',
      error: {
        kind: 'provider_error', code: 'retry_budget_exhausted', message: 'retry budget exhausted',
        retryable: true, providerError: { retryable: true, type: 'provider_rejected' },
      },
    })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
  });
  const result = await run.controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.BLOCKED);
  // Exhausting the retry budget means the failure was transient-classified all the
  // way down, regardless of the underlying provider-error type (here deliberately set
  // to a non-transient type, 'provider_rejected', to prove the override wins).
  assert.equal(result.statusReason, BlockerCode.PROVIDER_UNAVAILABLE);
});

test('a 400 provider_rejected payload blocks request_rejected end-to-end', async () => {
  // A permanent request-construction defect — the provider returns HTTP 400 for an
  // invalid request — previously mislabeled provider_unavailable.
  const run = controllerFor({
    attempts: [attemptResult(1, {
      stopKind: AttemptStopKind.PROVIDER_ERROR,
      error: {
        kind: 'provider_error',
        status: 400,
        code: 'provider_rejected',
        message: "400 provider error: invalid request: tool name does not match the required pattern",
        retryable: false,
        providerError: {
          type: 'provider_rejected',
          status: 400,
          retryable: false,
          rawError: "400 provider error: invalid request: tool name does not match the required pattern",
        },
      },
    })],
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
  });
  const result = await run.controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.BLOCKED);
  assert.equal(result.statusReason, BlockerCode.REQUEST_REJECTED);
  assert.equal(result.statusReason, 'request_rejected');
  const recoveryActions = run.store.events.at(-1).payload?.blocker?.recoveryActions || [];
  assert.ok(!/provider is available|provider available/i.test(recoveryActions.join(' ')));
});

for (const budget of [
  { name: 'tokens', goal: { tokenBudget: 10 }, attempts: [] },
  { name: 'cost', goal: { costBudgetUsd: 0.01 }, attempts: [] },
  { name: 'attempts', goal: { attemptBudget: 1, attemptCount: 1 }, attempts: [] },
  { name: 'time', goal: { deadlineAtMs: 999 }, attempts: [] },
]) {
  test(`${budget.name} budget exhaustion blocks and never succeeds`, async () => {
    const store = new FakeGoalStore({
      tokensUsed: budget.name === 'tokens' ? 10 : 0,
      costUsd: budget.name === 'cost' ? 0.01 : 0,
      ...budget.goal,
    });
    const run = controllerFor({ store, attempts: budget.attempts, now: () => 1_000 });
    const result = await run.controller.drive('goal-1');
    assert.equal(result.status, GoalStatus.BLOCKED);
    assert.equal(result.statusReason, 'budget_exhausted');
    assert.equal(run.invocations(), 0);
  });
}

test('cancelled goal is terminal and does not invoke the provider', async () => {
  const store = new FakeGoalStore({ status: GoalStatus.CANCELLED, phase: null });
  const run = controllerFor({ store });
  assert.equal((await run.controller.drive('goal-1')).status, GoalStatus.CANCELLED);
  assert.equal(run.invocations(), 0);
});

test('stale drive cleanup cannot remove a newer shared active-drive generation', () => {
  const activeDrives = new Map();
  const { controller } = controllerFor({
    store: new FakeGoalStore(),
    controllerOptions: { activeDrives },
  });
  const staleGuard = { abort() {} };
  const currentGuard = { abort() {} };
  activeDrives.set('goal-1', currentGuard);

  assert.equal(controller._releaseActiveDrive('goal-1', staleGuard), false);
  assert.strictEqual(activeDrives.get('goal-1'), currentGuard);
  assert.equal(controller._releaseActiveDrive('goal-1', currentGuard), true);
  assert.equal(activeDrives.has('goal-1'), false);
});

test('all pre-drive failures stop heartbeat ownership, while a provider throw becomes a durable provider failure', async (t) => {
  async function runFailure({ stage, configure }) {
    const store = new FakeGoalStore();
    let activeTimers = 0;
    const run = controllerFor({
      store,
      attempts: [attemptResult(1)],
      evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
      controllerOptions: {
        setIntervalFn() { activeTimers += 1; return { unref() {} }; },
        clearIntervalFn() { activeTimers -= 1; },
      },
    });
    configure({ store, controller: run.controller });
    await assert.rejects(run.controller.drive('goal-1'), new RegExp(stage));
    assert.equal(run.controller.activeDrives.size, 0, `${stage} clears active drive ownership`);
    assert.equal(activeTimers, 0, `${stage} clears every heartbeat timer`);
  }

  await t.test('initial revision capture', () => runFailure({
    stage: 'initial capture failed',
    configure({ controller }) {
      controller.workspaceRevision.capture = async () => { throw new Error('initial capture failed'); };
    },
  }));
  await t.test('start mutation', () => runFailure({
    stage: 'start failed',
    configure({ store }) { store.startAttempt = async () => { throw new Error('start failed'); }; },
  }));
  await t.test('final revision capture', () => runFailure({
    stage: 'final capture failed',
    configure({ controller }) {
      let captures = 0;
      const original = controller.workspaceRevision.capture;
      controller.workspaceRevision.capture = async (...args) => {
        captures += 1;
        if (captures === 2) throw new Error('final capture failed');
        return original(...args);
      };
    },
  }));
  await t.test('finish mutation', () => runFailure({
    stage: 'finish failed',
    configure({ store }) { store.finishAttempt = async () => { throw new Error('finish failed'); }; },
  }));

  const store = new FakeGoalStore();
  let activeTimers = 0;
  const run = controllerFor({
    store,
    evaluations: [verdict(GoalVerdictAction.CONTINUE, 1)],
    controllerOptions: {
      attemptExecutor: { async run() { throw new Error('provider exploded'); } },
      setIntervalFn() { activeTimers += 1; return { unref() {} }; },
      clearIntervalFn() { activeTimers -= 1; },
    },
  });
  const result = await run.controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.BLOCKED);
  // A raw thrown JS exception from the executor is wrapped with code:'provider_exception'
  // and providerError:null (see goal-controller.js's attemptExecutor.run catch) — that
  // code is not one of the classifier's registered provider-error types, so it fails
  // closed to PROVIDER_ERROR_UNCLASSIFIED rather than being assumed transient, and
  // without claiming the request was malformed.
  assert.equal(result.statusReason, BlockerCode.PROVIDER_ERROR_UNCLASSIFIED);
  assert.equal(store.attempts[0].status, 'failed');
  assert.equal(store.attempts[0].result.stopKind, AttemptStopKind.PROVIDER_ERROR);
  assert.match(store.attempts[0].result.error.message, /provider exploded/);
  assert.equal(run.controller.activeDrives.size, 0);
  assert.equal(activeTimers, 0);
});

test('a non-git pre-attempt failure durably cancels the admission instead of leaving a Working zombie', async () => {
  const store = new FakeGoalStore();
  const run = controllerFor({ store });
  run.controller.workspaceRevision.capture = async () => {
    throw new WorkspaceNotGitError('workspace revision requires a git worktree');
  };

  await assert.rejects(
    run.controller.drive('goal-1'),
    (error) => error instanceof WorkspaceNotGitError && error.code === 'WORKSPACE_NOT_GIT',
  );

  assert.equal(store.goal.status, GoalStatus.CANCELLED);
  assert.equal(store.goal.statusReason, 'durable_workspace_unsupported');
  assert.equal(store.goal.attemptCount, 0);
  assert.equal(store.goal.leaseOwner, '');
  assert.equal(store.goal.leaseToken, '');
  assert.equal(run.controller.activeDrives.size, 0);
});

test('a failed non-git cancellation still releases heartbeat ownership', async () => {
  const store = new FakeGoalStore();
  store.cancelGoal = async () => { throw new Error('cancel persistence failed'); };
  let activeTimers = 0;
  const run = controllerFor({
    store,
    controllerOptions: {
      setIntervalFn() { activeTimers += 1; return { unref() {} }; },
      clearIntervalFn() { activeTimers -= 1; },
    },
  });
  run.controller.workspaceRevision.capture = async () => {
    throw new WorkspaceNotGitError('workspace revision requires a git worktree');
  };

  await assert.rejects(run.controller.drive('goal-1'), /cancel persistence failed/);

  assert.equal(run.controller.activeDrives.size, 0);
  assert.equal(activeTimers, 0);
});

test('manual abort composition always propagates the internal fence and forwards external abort once', async () => {
  const savedAny = AbortSignal.any;
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
  try {
    const { controller, store } = controllerFor({
      store: new FakeGoalStore({ leaseOwner: 'controller-1', leaseToken: 'lease-token-live' }),
      controllerOptions: {
        setIntervalFn() { return { unref() {} }; },
        clearIntervalFn() {},
      },
    });
    const external = new AbortController();
    const guard = controller.beginHeartbeat(store.goal, 1, external.signal);
    assert.notEqual(guard.signal, external.signal,
      'the internal lease/cancel controller must remain part of the propagated signal');
    let abortEvents = 0;
    guard.signal.addEventListener('abort', () => { abortEvents += 1; });
    external.abort('external-stop');
    assert.equal(guard.signal.aborted, true);
    assert.equal(guard.signal.reason, 'external-stop');
    guard.abort('lease-lost-after-external');
    assert.equal(abortEvents, 1);
    await guard.stop();
  } finally {
    Object.defineProperty(AbortSignal, 'any', { value: savedAny, configurable: true, writable: true });
  }
});

function revisionError(code = 'WORKSPACE_REVISION_ERROR') {
  return Object.assign(new Error('boom'), { code, name: 'WorkspaceRevisionError' });
}

test('start capture failure happens before the lease: no lease taken, no attempt, goal stays active/idle', async () => {
  const store = new FakeGoalStore();
  const { controller } = controllerFor({
    store,
    controllerOptions: {
      workspaceRevision: { async capture() { throw revisionError(); }, async recheck() { throw revisionError(); } },
    },
  });
  await assert.rejects(controller.drive('goal-1'), (error) => error.code === 'WORKSPACE_REVISION_ERROR');
  assert.ok(!store.calls.includes('acquireLease'));
  assert.equal(store.goal.leaseOwner, '');
  assert.equal(store.goal.leaseExpiresAtMs, 0);
  assert.equal(store.goal.attemptCount, 0);
  assert.equal(store.goal.status, GoalStatus.ACTIVE);
  assert.equal(store.goal.phase, GoalPhase.IDLE);
});

test('a provided startSnapshot is used as-is and skips the start capture', async () => {
  const store = new FakeGoalStore();
  const startSnapshot = Object.freeze({
    sequence: 1, revisionId: 'revision_1', snapshotDigest: 'a'.repeat(64), baseCommit: 'abc', treeOid: 'def',
  });
  const calls = [];
  const { controller } = controllerFor({
    store,
    controllerOptions: {
      workspaceRevision: {
        async capture(input) { calls.push({ ...input }); return { ...startSnapshot, sequence: 2 }; },
        async recheck(input) { calls.push({ ...input }); return { ...startSnapshot, sequence: 2 }; },
      },
    },
  });
  await controller.drive('goal-1', { startSnapshot });
  assert.equal(store.attempts[0].startRevision, 1);
  assert.ok(calls.length >= 1);
  assert.ok(calls.every((call) => call.previous === startSnapshot || call.previous?.sequence === 2));
  assert.equal(calls[0].previous, startSnapshot, 'first capture is the end capture, not a start capture');
});

test('startAttempt failure releases the lease with goal.drive_aborted and rethrows the original error', async () => {
  const store = new FakeGoalStore();
  const original = store.startAttempt.bind(store);
  let failed = false;
  store.startAttempt = async (...args) => {
    if (!failed) { failed = true; throw new Error('db down'); }
    return original(...args);
  };
  const { controller } = controllerFor({ store });
  await assert.rejects(controller.drive('goal-1'), /db down/);
  const aborted = store.events.find((event) => event.eventType === 'goal.drive_aborted');
  assert.equal(aborted.payload.message, 'db down');
  assert.equal(store.goal.leaseOwner, '');
  assert.equal(store.goal.leaseExpiresAtMs, 0);
  assert.equal(store.goal.status, GoalStatus.ACTIVE);
  assert.equal(store.goal.phase, GoalPhase.IDLE);
});

test('attempt-end capture failure degrades: attempt finishes, identity carries degraded, telemetry emitted', async () => {
  const store = new FakeGoalStore();
  const telemetry = [];
  let calls = 0;
  const { controller } = controllerFor({
    store,
    controllerOptions: {
      onTelemetry: (event) => telemetry.push(event),
      workspaceRevision: {
        async capture() {
          calls += 1;
          if (calls === 1) return { sequence: 5, revisionId: 'revision_5', snapshotDigest: 'b'.repeat(64) };
          throw revisionError();
        },
        async recheck() { throw revisionError(); },
      },
    },
  });
  const result = await controller.drive('goal-1');
  assert.equal(result.status, GoalStatus.COMPLETED);
  const row = store.attempts[0];
  assert.equal(row.status, 'finished');
  assert.equal(row.endRevision, row.startRevision);
  assert.equal(row.endRevisionIdentity.degraded.code, 'WORKSPACE_REVISION_ERROR');
  assert.equal(row.startRevisionIdentity.degraded, undefined);
  assert.notDeepEqual(row.startRevisionIdentity, row.endRevisionIdentity);
  assert.ok(telemetry.some((event) => event.type === 'workspace_revision.degraded' && event.attemptNo === 1));
});

test('WORKSPACE_NOT_GIT at start cancels the goal as durable_workspace_unsupported', async () => {
  const store = new FakeGoalStore();
  const { controller } = controllerFor({
    store,
    controllerOptions: {
      workspaceRevision: {
        async capture() { throw revisionError('WORKSPACE_NOT_GIT'); },
        async recheck() { throw revisionError('WORKSPACE_NOT_GIT'); },
      },
    },
  });
  await assert.rejects(controller.drive('goal-1'), (error) => error.code === 'WORKSPACE_NOT_GIT');
  assert.equal(store.goal.status, GoalStatus.CANCELLED);
  assert.equal(store.goal.statusReason, 'durable_workspace_unsupported');
  assert.equal(store.goal.leaseOwner, '');
});

test('workspace-revision-guard captureOrDegrade degrades with a base, rethrows without one or for foreign errors', async () => {
  const guard = require('../coding/goal/workspace-revision-guard');
  const failing = (error) => ({ async capture() { throw error; } });
  const base = { sequence: 3, revisionId: 'revision_3' };
  const seen = [];
  const out = await guard.captureOrDegrade({
    workspaceRevision: failing(revisionError()), cwd: '/x', previous: base, onDegraded: (d) => seen.push(d),
  });
  assert.equal(out.sequence, 3);
  assert.equal(out.degraded.code, 'WORKSPACE_REVISION_ERROR');
  assert.ok(Object.isFrozen(out) && Object.isFrozen(out.degraded));
  assert.equal(seen.length, 1);
  assert.equal(guard.degradedSnapshot(base, revisionError()).snapshot.degraded.message, 'boom');
  await assert.rejects(guard.captureOrDegrade({ workspaceRevision: failing(revisionError()), cwd: '/x' }), /boom/);
  await assert.rejects(
    guard.captureOrDegrade({ workspaceRevision: failing(new Error('other')), cwd: '/x', previous: base }), /other/,
  );
  assert.equal(guard.isWorkspaceRevisionError(new Error('x')), false);
});
