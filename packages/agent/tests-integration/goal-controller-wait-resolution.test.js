'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('../../../node_modules/better-sqlite3');
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { createRuntimeGoalInputKeyring } = require('@memda/ctm/lib/runtime-goal-input-keyring');
const { GoalController, GoalControllerCheckpointError } = require('../coding/goal/goal-controller');
const { AttemptExecutor } = require('../coding/goal/attempt-executor');
const { CodingRunController } = require('../coding/coding-run-controller');
const { ToolExecutionController } = require('../coding/tool-execution-controller');
const { ContinuationResolverRegistry, typedContinuationReceipt } = require('../coding/goal/continuation-resolver-registry');
const { schema, contract } = require('../tests/helpers/goal-controller-recovery-harness');

test('actual CodingRunController registered auth tool persists the exact durable binding', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-run-auth-tool-'));
  const db = new Database(path.join(dir, 'goal.db')); schema(db);
  const store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring() });
  const registry = new ContinuationResolverRegistry({ operations: [{
    operationName: 'source_read', replayable: true, idempotent: true,
    executeOnce: async (binding) => {
      const result = { text: 'replayed source' };
      return { result, receipt: typedContinuationReceipt(binding, result,
        { idempotencyKey: binding.idempotencyKey, receiptId: 'source-read-receipt' }) };
    },
  }] });
  let propagatedRegistry;
  const runController = new CodingRunController({
    durableGoalsEnabled: true, continuationResolverRegistry: registry,
    workspaceRevisionSupport: async () => ({ supported: true }),
    runAgentLoop: async (_prompt, options) => {
      propagatedRegistry = options.continuationResolverRegistry;
      const tool = new ToolExecutionController({
        cwd: dir, projectRoot: dir, sessionId: 'session-auth-e2e', deferInteractiveWait: true,
        continuationResolverRegistry: options.continuationResolverRegistry,
        toolRegistry: { execute: async () => ({ auth_required: true, code: 'AUTH_REQUIRED',
          source: 'atlassian', origin: 'https://example.atlassian.net', message: 'Sign in.' }) },
      });
      return tool.execute({ id: 'call-auth-e2e', name: 'source_read', input: { ref: 'rubric' } }, {
        providerTurnId: options.runId, runtimeTurnId: 'runtime-auth-e2e', deferInteractiveWait: true,
      });
    },
    goalControllerFactory: ({ attemptExecutor, continuationResolverRegistry }) => new GoalController({
      store, attemptExecutor, continuationResolverRegistry,
      workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
      evidenceRecorder: { normalize: () => [] },
      verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
      verificationRunner: { run: async (plan) => ({ ...plan, status: 'not_run' }) },
      completionEvaluator: { evaluate: () => ({ action: 'continue', reason: 'waiting', contractVersion: 1,
        workspaceRevision: 1, requirementVerdicts: [], needsVerification: false, blocker: null }) },
      finalizationFactsCollector: { collect: async () => ({}) },
      setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {},
    }),
  });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const result = await runController.runTurn({ message: 'Read the rubric', ctmSessionId: 'session-auth-e2e', cwd: dir, createGoal: true });
  assert.equal(result.goal.phase, 'waiting_input');
  assert.equal(propagatedRegistry, registry, 'GoalController-owned registry reaches the actual tool lane');
  const interaction = store.getSnapshot(result.goalId).interactions[0];
  assert.equal(interaction.kind, 'external_auth');
  assert.equal(interaction.completion.operationName, 'source_read');
  assert.match(interaction.completion.retryOperationRef, /^continuation_[a-f0-9]{64}$/);
  assert.equal(interaction.completion.argsDigest,
    '53750303841d3a7fc797820d6140d9ce3d79bbee9c7a2f38f2edf9c7f46fba7b');
});

test('CodingRunController production lane uses actual GoalController facts and host artifact checks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-run-real-goal-'));
  const db = new Database(path.join(dir, 'goal.db')); schema(db);
  const store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring() });
  fs.writeFileSync(path.join(dir, 'plan.md'), '# Plan\n\n## Rollback\nUndo.\n\n## Owner\nPlatform.\n');
  t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const executor = new AttemptExecutor({
    runExchange: async () => ({
      stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'Created the requested plan.',
      changedFiles: ['plan.md'], artifacts: [{ path: 'plan.md', class: 'plan', intentional: true, source: 'write_tool' }],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    }),
    runCompatibility: async () => ({}), releaseExchange: async () => {}, idFactory: () => 'provider-real-lane',
  });
  let evaluations = 0;
  const runController = new CodingRunController({
    attemptExecutor: executor, durableGoalsEnabled: true,
    workspaceRevisionSupport: async () => ({ supported: true }),
    goalControllerFactory: ({ attemptExecutor }) => new GoalController({
      store, attemptExecutor,
      evidenceRecorder: { normalize: () => [] },
      workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
      completionEvaluator: { evaluate(input) {
        evaluations += 1;
        assert.deepEqual(input.finalizationFacts, {
          acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
          reviewGate: { required: false, passed: true }, pendingApprovalIds: [], pendingUserInputIds: [],
        });
        assert.equal(input.artifactManifest.artifacts[0].checks.find((check) => check.name === 'task_specific_assertions').status, 'passed');
        return { action: 'complete', reason: 'objective_proven_complete', contractVersion: input.contract.contractVersion,
          workspaceRevision: input.revision, requirementVerdicts: [], needsVerification: false, blocker: null };
      } },
      instanceId: 'real-production-lane',
      // No `leaseTtlMs` override: the production default (60 000 ms,
      // `packages/agent/coding/goal/goal-controller.js:289`) is longer, so this test
      // never shrinks a production timeout.
    }),
  });
  const result = await runController.runTurn({
    message: 'Create plan.md with Rollback and Owner sections.', codingRunId: 'turn-real-lane',
    ctmSessionId: 'session-real-lane', cwd: dir, createGoal: true,
  });
  assert.equal(result.success, true);
  assert.ok(evaluations >= 1);
});

function controller(store, exchanges, observed) {
  const executor = new AttemptExecutor({
    runExchange: async (_prompt, options) => {
      observed.calls += 1;
      if (observed.calls === 2) observed.resumedInputs = options.inputQueue?.drain?.() || [];
      return exchanges.shift();
    },
    runCompatibility: async () => ({}),
    releaseExchange: async () => {},
    idFactory: () => `provider-${observed.calls + 1}`,
  });
  return new GoalController({
    store,
    attemptExecutor: executor,
    evidenceRecorder: { normalize: () => [] },
    workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async (plan) => ({ planId: plan.planId, required: false, status: 'not_run', reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    completionEvaluator: { evaluate: ({ attempt, contract: objective }) => ({
      action: attempt.stopKind === 'waiting_input' ? 'wait_for_input'
        : attempt.stopKind === 'waiting_approval' ? 'wait_for_approval' : 'complete',
      reason: attempt.stopKind.startsWith('waiting_') ? 'wait_required' : 'objective_proven_complete',
      contractVersion: objective.contractVersion, workspaceRevision: 1,
      requirementVerdicts: [], needsVerification: false, blocker: null,
    }) },
    finalizationFactsCollector: { collect: async () => ({}) },
    instanceId: `controller-${observed.calls}-${Math.random()}`,
  });
}

const inputKeyring = (activeKid = 'wait-v1', keys = { 'wait-v1': Buffer.alloc(32, 7) }) => createRuntimeGoalInputKeyring({
  activeKid, keys,
});

for (const scenario of [
  { kind: 'input', phase: 'waiting_input', stopKind: 'waiting_input', requestId: 'question-1', eventType: 'goal.input_received', source: 'user_input_answer', text: 'release-candidate' },
  { kind: 'approval', phase: 'waiting_approval', stopKind: 'waiting_approval', requestId: 'approval-1', eventType: 'goal.approval_resolved', source: 'approval_answer', text: 'allow_once' },
]) {
  test(`real controller/store/executor durably resolves ${scenario.kind} wait across restart exactly once`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `goal-wait-${scenario.kind}-`));
    const dbPath = path.join(dir, 'goal.db');
    let db = new Database(dbPath); schema(db);
    let store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring() });
    assert.equal(typeof store.resolveWait, 'function');
    store.createOrResume({ goalId: `goal-${scenario.kind}`, ctmSessionId: 'session-wait', sourceRuntimeTurnId: 'turn-1', currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit' });
    const observed = { calls: 0, resumedInputs: [] };
    const exchanges = [
      { stopKind: scenario.stopKind, providerStopReason: 'tool_wait', waitState: { kind: scenario.kind, requestId: scenario.requestId, detail: {} }, output: '' },
      { stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'done', changedFiles: ['app.js'] },
    ];
    t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

    const first = controller(store, exchanges, observed);
    const waiting = await first.drive(`goal-${scenario.kind}`);
    assert.equal(waiting.phase, scenario.phase);
    const identity = { goalId: waiting.goalId, objectiveHash: waiting.objectiveHash, contractVersion: waiting.contractVersion };
    await assert.rejects(
      first.resolveWait(`goal-${scenario.kind}`, { kind: scenario.kind, requestId: 'stale-request', text: scenario.text, source: scenario.source }),
      (error) => error.code === 'GOAL_WAIT_CONFLICT',
    );
    const resolutionInput = { kind: scenario.kind, requestId: scenario.requestId, text: scenario.text, source: scenario.source };
    const [resolved, concurrentReplay] = await Promise.all([
      first.resolveWait(`goal-${scenario.kind}`, resolutionInput),
      first.resolveWait(`goal-${scenario.kind}`, resolutionInput),
    ]);
    assert.equal(resolved.phase, 'continuing');
    assert.equal(concurrentReplay.version, resolved.version);
    assert.deepEqual({ goalId: resolved.goalId, objectiveHash: resolved.objectiveHash, contractVersion: resolved.contractVersion }, identity);
    const duplicate = await first.resolveWait(`goal-${scenario.kind}`, {
      kind: scenario.kind, requestId: scenario.requestId, text: scenario.text, source: scenario.source,
    });
    assert.equal(duplicate.version, resolved.version);
    assert.equal(store.listEvents(`goal-${scenario.kind}`).filter((event) => event.eventType === scenario.eventType).length, 1);
    const rawEvent = db.prepare('SELECT payload_json FROM ctm_runtime_goal_events WHERE event_type = ?').get(scenario.eventType);
    assert.ok(rawEvent);
    assert.equal(rawEvent.payload_json.includes(scenario.text), false, 'answer is protected at rest');
    assert.equal(JSON.parse(rawEvent.payload_json).protectedInput.kid, 'wait-v1');
    const missingOldKey = new RuntimeGoalStore(db, { inputKeyring: inputKeyring('wait-v2', {
      'wait-v2': Buffer.alloc(32, 8),
    }) });
    assert.throws(() => missingOldKey.getSnapshot(`goal-${scenario.kind}`), (error) => {
      assert.equal(error.code, 'GOAL_INPUT_KEY_UNAVAILABLE');
      assert.equal(error.details.recoveryAction, 'restore_runtime_goal_input_keyring');
      assert.doesNotMatch(error.message, new RegExp(scenario.text));
      return true;
    });
    await assert.rejects(first.resolveWait(`goal-${scenario.kind}`, {
      ...resolutionInput, text: `${scenario.text}-changed`,
    }), (error) => error.code === 'GOAL_WAIT_CONFLICT' || error.code === 'GOAL_IDEMPOTENCY_CONFLICT');

    db.close();
    db = new Database(dbPath); db.pragma('foreign_keys = ON');
    store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring('wait-v2', {
      'wait-v1': Buffer.alloc(32, 7), 'wait-v2': Buffer.alloc(32, 8),
    }) });
    assert.equal(store.getSnapshot(`goal-${scenario.kind}`).events.at(-1).payload.text, scenario.text,
      'rotated keyring retains old key for restart decryption');
    const restarted = controller(store, exchanges, observed);
    const completed = await restarted.drive(`goal-${scenario.kind}`);
    assert.equal(completed.status, 'completed');
    assert.equal(observed.calls, 2);
    assert.deepEqual(observed.resumedInputs.map(({ text, source, requestId }) => ({ text, source, requestId })), [
      { text: scenario.text, source: scenario.source, requestId: scenario.requestId },
    ]);
  });
}

test('external auth wait persists before evaluation and resumes the exact provider operation once after restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-external-auth-'));
  const dbPath = path.join(dir, 'goal.db');
  let now = 10_000;
  let db = new Database(dbPath); schema(db);
  db.exec(`CREATE TABLE continuation_receipts (
    idempotency_key TEXT PRIMARY KEY, receipt_id TEXT NOT NULL, result_json TEXT NOT NULL
  ); CREATE TABLE continuation_effects (id INTEGER PRIMARY KEY, effect_count INTEGER NOT NULL);`);
  let store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring(), clock: () => now });
  store.createOrResume({
    goalId: 'goal-external-auth', ctmSessionId: 'session-auth', sourceRuntimeTurnId: 'runtime-turn-1',
    currentActivationTurnId: 'runtime-turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit-auth',
  });
  let evaluations = 0;
  let providerCalls = 0;
  let resolverCalls = 0;
  const resumedInputs = [];
  const lifecycleTelemetry = [];
  const exchanges = [
    {
      stopKind: 'waiting_input', providerStopReason: 'tool_wait', output: '',
      waitState: {
        kind: 'input', requestId: 'auth-request-1',
        detail: {
          interactionKind: 'external_auth', providerTurnId: 'provider-turn-1', toolCallId: 'tool-call-1',
          source: 'atlassian', origin: 'https://example.atlassian.net',
          displayUrl: 'https://example.atlassian.net/wiki/page', message: 'Sign in to continue.',
          completion: {
            mode: 'manual_retry', retryOperationRef: 'continuation_14ae5fc508e140b76284d078b26a16aa984f8390b631e6d6f2a66a93f450f3b1', operationName: 'read-rubric',
            argsDigest: '2610f635c6db18e18780a6ed6056e1e00937b3f1ee4d3d229e19fe9cbee0e158',
          },
          continuation: { operationName: 'read-rubric', args: { ref: 'rubric', credential: 'super-secret' },
            argsDigest: '2610f635c6db18e18780a6ed6056e1e00937b3f1ee4d3d229e19fe9cbee0e158',
            retryOperationRef: 'continuation_14ae5fc508e140b76284d078b26a16aa984f8390b631e6d6f2a66a93f450f3b1',
            callIdentity: { providerTurnId: 'provider-turn-1', toolCallId: 'tool-call-1' } },
          allowedActions: ['retry', 'paste', 'upload', 'cancel'],
        },
      },
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    },
    { stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'rubric read', changedFiles: [] },
  ];
  const makeRegistry = () => new ContinuationResolverRegistry({ operations: [{
    operationName: 'read-rubric', replayable: true, idempotent: true, executeOnce: async (binding) => {
      resolverCalls += 1;
      assert.equal(binding.operationName, 'read-rubric');
      assert.equal(binding.argsDigest, '2610f635c6db18e18780a6ed6056e1e00937b3f1ee4d3d229e19fe9cbee0e158');
      assert.deepEqual(binding.args, { credential: 'super-secret', ref: 'rubric' });
      return db.transaction(() => {
        const prior = db.prepare('SELECT * FROM continuation_receipts WHERE idempotency_key=?').get(binding.idempotencyKey);
        if (prior) {
          const priorResult = JSON.parse(prior.result_json);
          return { result: priorResult, receipt: typedContinuationReceipt(binding, priorResult,
            { idempotencyKey: binding.idempotencyKey, receiptId: prior.receipt_id }) };
        }
        const result = { text: 'rubric contents from exact registered operation', source: 'registered_continuation' };
        db.prepare(`INSERT INTO continuation_effects(id,effect_count) VALUES(1,1)
          ON CONFLICT(id) DO UPDATE SET effect_count=effect_count+1`).run();
        db.prepare('INSERT INTO continuation_receipts VALUES(?,?,?)').run(
          binding.idempotencyKey, 'receipt-read-rubric', JSON.stringify(result));
        return { result, receipt: typedContinuationReceipt(binding, result,
          { idempotencyKey: binding.idempotencyKey, receiptId: 'receipt-read-rubric' }) };
      })();
    },
  }] });
  const makeController = (instanceId, onCheckpoint = null, registry = makeRegistry()) => new GoalController({
    store,
    attemptExecutor: new AttemptExecutor({
      runExchange: async (_prompt, options) => {
        providerCalls += 1;
        if (providerCalls === 2) resumedInputs.push(...(options.inputQueue?.drain?.() || []));
        return exchanges.shift();
      },
      runCompatibility: async () => ({}), releaseExchange: async () => {}, idFactory: () => `provider-${providerCalls + 1}`,
    }),
    evidenceRecorder: { normalize: () => [] },
    workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async (plan) => ({ ...plan, status: 'not_run' }) },
    completionEvaluator: { evaluate: ({ contract: objective }) => {
      evaluations += 1;
      return { action: 'complete', reason: 'objective_proven_complete', contractVersion: objective.contractVersion,
        workspaceRevision: 1, requirementVerdicts: [], needsVerification: false, blocker: null };
    } },
    finalizationFactsCollector: { collect: async () => {
      if (providerCalls < 2) throw new Error('pending auth must bypass finalization facts');
      return {};
    } },
    continuationResolverRegistry: registry,
    // Injected clock, no real timer: `now` is the store's and the controller's
    // only clock and `setIntervalFn` is stubbed, so the production lease budget
    // stays at its 60 000 ms default and the test steers expiry by advancing
    // `now` past it (`now += 60_001`) — never by waiting on the wall clock.
    instanceId, now: () => now,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, onCheckpoint,
    onTelemetry: (event) => lifecycleTelemetry.push(event),
  });
  t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  const first = makeController('controller-auth-first');
  const waiting = await first.drive('goal-external-auth');
  assert.equal(waiting.phase, 'waiting_input');
  assert.equal(waiting.statusReason, 'external_auth_required');
  assert.equal(evaluations, 0, 'provider finalization/evaluation is not invoked while interaction is pending');
  let snapshot = store.getSnapshot('goal-external-auth');
  assert.equal(snapshot.interactions.length, 1);
  assert.equal(snapshot.interactions[0].providerTurnId, 'provider-turn-1');
  assert.equal(snapshot.interactions[0].toolCallId, 'tool-call-1');
  assert.equal(snapshot.interactions[0].status, 'waiting_user_auth');
  assert.equal(lifecycleTelemetry.filter((event) => event.type === 'interaction.requested').length, 1);
  const interactionId = snapshot.interactions[0].interactionId;
  assert.doesNotMatch(JSON.stringify(db.prepare(
    'SELECT * FROM ctm_runtime_external_interactions WHERE interaction_id=?',
  ).get(interactionId)), /super-secret|"ref":"rubric"/);

  db.close();
  db = new Database(dbPath); db.pragma('foreign_keys = ON');
  store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring(), clock: () => now });
  const restarted = makeController('controller-auth-restarted');
  const resolved = await restarted.resolveExternalInteraction(interactionId, {
    ctmSessionId: 'session-auth', action: 'paste', text: 'rubric contents', source: 'user_paste',
  });
  assert.equal(resolved.status, 'resolved');
  assert.equal(lifecycleTelemetry.filter((event) => event.type === 'interaction.resolved').length, 1);
  assert.doesNotMatch(JSON.stringify(lifecycleTelemetry), /super-secret|rubric contents|example\.atlassian\.net\/wiki/);
  await assert.rejects(makeController('controller-auth-missing', null, null).drive('goal-external-auth'),
    (error) => error.code === 'GOAL_CONTINUATION_RESOLVER_UNAVAILABLE');
  assert.equal(store.getGoal('goal-external-auth').status, 'active', 'missing resolver fails closed without terminalizing the parked goal');
  // The failed drive above left its lease held; advance the injected clock past
  // the production lease budget (60 000 ms, `goal-controller.js:289`) so the next
  // controller may take over — a fake-clock tick, not a wall-clock wait.
  now += 60_001;
  const crashAfterReceipt = makeController('controller-auth-crashing', (checkpoint) => {
    if (checkpoint === 'after_interaction_continuation_receipted') throw new GoalControllerCheckpointError(checkpoint);
  });
  await assert.rejects(crashAfterReceipt.drive('goal-external-auth'),
    (error) => error instanceof GoalControllerCheckpointError
      && error.checkpoint === 'after_interaction_continuation_receipted');
  assert.equal(providerCalls, 1, 'provider continuation is not invoked before the receipt is consumed');
  assert.equal(resolverCalls, 1);
  assert.equal(db.prepare('SELECT effect_count FROM continuation_effects WHERE id=1').get().effect_count, 1);
  snapshot = store.getSnapshot('goal-external-auth');
  assert.equal(snapshot.interactions[0].deliveryStatus, 'claimed',
    'delivery remains claimed until successful attempt reconciliation acknowledges it');
  // Same fake-clock tick: the crashed drive's lease must be past its expiry
  // before the restart drives the goal to completion.
  now += 60_001;
  const completed = await restarted.drive('goal-external-auth');
  assert.equal(completed.status, 'completed');
  assert.equal(providerCalls, 2);
  assert.equal(resolverCalls, 2, 'restart re-enters executeOnce to recover its durable receipt');
  assert.equal(db.prepare('SELECT effect_count FROM continuation_effects WHERE id=1').get().effect_count, 1,
    'durable resolver ledger prevents duplicate downstream effects');
  assert.equal(evaluations, 2, 'recovered attempt follows the normal durable evaluation recheck');
  assert.deepEqual(resumedInputs.map(({ text, source, requestId, deliveryId }) => ({ text, source, requestId, deliveryId })), [{
    text: 'rubric contents from exact registered operation', source: 'registered_continuation',
    requestId: 'auth-request-1', deliveryId: `interaction:${interactionId}:1`,
  }]);
  assert.equal(store.listEvents('goal-external-auth').filter((event) => event.eventType === 'interaction.resolved').length, 1);
  assert.equal(store.getSnapshot('goal-external-auth').interactions[0].deliveryStatus, 'acked');
});

test('steering after resolution supersedes old-contract delivery before provider resume', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-external-auth-steer-'));
  const db = new Database(path.join(dir, 'goal.db')); schema(db);
  const store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring() });
  store.createOrResume({
    goalId: 'goal-auth-steer', ctmSessionId: 'session-auth-steer', sourceRuntimeTurnId: 'turn-1',
    currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit-steer',
  });
  const observed = { calls: 0, resumedInputs: [] };
  const exchanges = [{
    stopKind: 'waiting_input', providerStopReason: 'tool_wait', output: '',
    waitState: { kind: 'input', requestId: 'auth-steer-request', detail: {
      interactionKind: 'external_auth', providerTurnId: 'provider-steer-turn', toolCallId: 'provider-steer-call',
      source: 'atlassian', origin: 'https://example.atlassian.net', message: 'Sign in.',
      completion: { mode: 'manual_retry', retryOperationRef: 'continuation_c47a44d807a789943b5a9ffbf5b03364f19fff659ea4d317ebb2628dd0ede15d', operationName: 'steer-read',
        argsDigest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a' },
      continuation: { operationName: 'steer-read', args: {},
        argsDigest: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
        retryOperationRef: 'continuation_c47a44d807a789943b5a9ffbf5b03364f19fff659ea4d317ebb2628dd0ede15d',
        callIdentity: { providerTurnId: 'provider-steer-turn', toolCallId: 'provider-steer-call' } },
      allowedActions: ['retry', 'paste', 'cancel'],
    } },
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
  }, {
    stopKind: 'no_tool_answer', providerStopReason: 'end_turn', output: 'new objective handled', changedFiles: [],
  }];
  t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  const first = controller(store, exchanges, observed);
  await first.drive('goal-auth-steer');
  const interaction = store.getSnapshot('goal-auth-steer').interactions[0];
  await first.resolveExternalInteraction(interaction.interactionId, {
    ctmSessionId: 'session-auth-steer', action: 'paste', text: 'old contract text', source: 'user_paste',
  });
  const beforeSteer = store.getGoal('goal-auth-steer');
  store.addObjectiveVersion('goal-auth-steer', {
    expectedVersion: beforeSteer.version, contract: contract(2), idempotencyKey: 'steer-contract-v2',
  });
  assert.equal(store.getSnapshot('goal-auth-steer').interactions[0].status, 'cancelled');

  const completed = await controller(store, exchanges, observed).drive('goal-auth-steer');
  assert.equal(completed.status, 'completed');
  assert.deepEqual(observed.resumedInputs, [], 'superseded old-contract input is never injected');
});

test('controllers created for separate HTTP requests share active drive cancellation ownership', async () => {
  const aborted = [];
  const store = {
    applyControllerDecision() {}, recoverExpiredAttempt() {}, resumeGoal() {}, acquireLease() {}, renewLease() {},
    startAttempt() {}, finishAttempt() {}, appendEvidence() {}, recordVerification() {}, recordEvaluation() {},
    getSnapshot: async () => ({ goal: { goalId: 'goal-live', status: 'active', version: 3, attemptCount: 1 } }),
    cancelGoal: async () => ({ goalId: 'goal-live', status: 'cancelled', leaseOwner: '' }),
  };
  const first = controller(store, [], { calls: 0 });
  const second = controller(store, [], { calls: 0 });
  assert.strictEqual(first.activeDrives, second.activeDrives);
  first.activeDrives.set('goal-live', { abort: (reason) => aborted.push(reason) });
  const cancelled = await second.cancel('goal-live', { reason: 'http_cancel' });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(aborted, ['http_cancel']);
});

function callApi(method, apiPath, body) {
  const priorRole = process.env.CTM_PROCESS_ROLE;
  delete process.env.CTM_PROCESS_ROLE;
  let api;
  try { api = require('../api-memda'); }
  finally {
    if (priorRole == null) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = priorRole;
  }
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body || {});
    const req = Readable.from([Buffer.from(payload)]);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200, setHeader() {},
      writeHead(status) { this.statusCode = status; },
      write(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        try { resolve({ status: this.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }); }
        catch (error) { reject(error); }
      },
    };
    try { api.handleMemdaApi(req, res, new URL(apiPath, 'http://127.0.0.1')); } catch (error) { reject(error); }
  });
}

test('real HTTP cancel handler aborts the provider owned by an earlier controller and releases its lease', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-http-cancel-'));
  const db = new Database(path.join(dir, 'goal.db')); schema(db);
  const store = new RuntimeGoalStore(db, { inputKeyring: inputKeyring() });
  store.createOrResume({ goalId: 'goal-http-live', ctmSessionId: 'session-http', sourceRuntimeTurnId: 'turn-1', currentActivationTurnId: 'turn-1', contract: contract(), expectedVersion: 0, idempotencyKey: 'admit' });
  let providerStarted;
  const started = new Promise((resolve) => { providerStarted = resolve; });
  const executor = new AttemptExecutor({
    runExchange: async (_prompt, options) => {
      providerStarted();
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
      const error = new Error('aborted by HTTP control'); error.name = 'AbortError'; throw error;
    },
    runCompatibility: async () => ({}), releaseExchange: async () => {},
  });
  const makeController = (instanceId) => new GoalController({
    store, attemptExecutor: executor, evidenceRecorder: { normalize: () => [] },
    workspaceRevision: { capture: async () => ({ sequence: 1 }), recheck: async () => ({ sequence: 1 }) },
    verificationPlanner: { plan: async () => ({ planId: 'none', required: false, reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    verificationRunner: { run: async () => ({ required: false, status: 'not_run', reason: 'not_required', workspaceRevision: 1, checks: [] }) },
    completionEvaluator: { evaluate: () => { throw new Error('cancelled attempt must not evaluate'); } },
    finalizationFactsCollector: { collect: async () => ({}) }, instanceId,
  });
  const owner = makeController('owner-controller');
  const running = owner.drive('goal-http-live');
  await started;
  assert.equal(store.getGoal('goal-http-live').leaseOwner, 'owner-controller');

  const original = CodingRunController.prototype._goalController;
  CodingRunController.prototype._goalController = () => makeController('http-controller');
  t.after(() => {
    CodingRunController.prototype._goalController = original;
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const response = await callApi('POST', '/api/memda/coding/goals/goal-http-live/cancel', {
    ctmSessionId: 'session-http', reason: 'http_cancel',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.status, 'cancelled');
  assert.equal((await running).status, 'cancelled');
  const snapshot = store.getSnapshot('goal-http-live');
  assert.equal(snapshot.goal.leaseOwner, '');
  assert.equal(snapshot.attempts[0].status, 'interrupted');
});
