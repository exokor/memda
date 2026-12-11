'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require(path.join(__dirname, '../../../node_modules/better-sqlite3'));
const { RuntimeGoalStore } = require('@memda/ctm/lib/runtime-goal-store');
const { cloneWorld } = require('../tests/helpers/coding-world');
const { captureWorkspaceRevision, inspectWorkspaceRevisionSupport } = require('../coding/goal/workspace-revision');
const { CodingRunController } = require('../coding/coding-run-controller');
const { GoalController } = require('../coding/goal/goal-controller');
const { AttemptExecutor } = require('../coding/goal/attempt-executor');
const { AttemptStopKind, GoalStatus } = require('../coding/goal/goal-state');
const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const { planVerification, runVerificationPlan } = require('../coding/goal/verification-planner');
const { buildCodingAttemptOptions, resolveCodingCwd } = require('../coding/coding-attempt-options');
const { ContinuationResolverRegistry, typedContinuationReceipt } = require('../coding/goal/continuation-resolver-registry');
const { schema: createRecoverySchema } = require('../tests/helpers/goal-controller-recovery-harness');
const { closeRuntimeWorkerPool } = require('../lib/runtime-worker-pool');

async function withScopedEnvValue(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test('production CodingRunController owns and injects the durable continuation registry', async () => {
  const registry = new ContinuationResolverRegistry({ operations: [{
    operationName: 'browser_read', replayable: true, idempotent: true,
    executeOnce: async (binding) => {
      const result = { text: 'read' };
      return { result, receipt: typedContinuationReceipt(binding, result,
        { idempotencyKey: binding.idempotencyKey, receiptId: 'browser-read-receipt' }) };
    },
  }] });
  let observed;
  const controller = new CodingRunController({
    runAgentLoop: async () => ({}), durableGoalsEnabled: true, continuationResolverRegistry: registry,
    goalControllerFactory: (options) => {
      observed = options.continuationResolverRegistry;
      return { store: { getOpenGoalForSession: async () => null } };
    },
  });
  await controller.steerDurable('session-registry', 'continue');
  assert.equal(observed, registry);
});

test('configured production controller injects an owner-bound CTM remote artifact reader', async () => {
  let readerSession = '';
  let injected = null;
  const controller = new CodingRunController({ runAgentLoop: async () => ({}), durableGoalsEnabled: true,
    env: { CTM_EXTERNAL_CONNECTORS_JSON: '[{"source":"docs"}]' },
    remoteArtifactReaderFactory: ({ sessionId }) => {
      readerSession = sessionId;
      return async ({ ref }) => ({ ref, content: 'read', revision: 'r1', authorizationProvenance: 'host' });
    },
    goalControllerFactory: (options) => {
      injected = options.readRemoteArtifact;
      return { store: { getOpenGoalForSession: async () => null } };
    },
  });
  await controller.steerDurable('session-reader', 'continue');
  assert.equal(readerSession, 'session-reader');
  assert.equal(typeof injected, 'function');
  assert.equal((await injected({ ref: 'gdoc:1' })).revision, 'r1');
});

function nonGitFixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-non-git-run-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('coding workspace resolution keeps request and context cwd aliases in precedence order', () => {
  assert.equal(resolveCodingCwd({
    cwd: '/fixture/request-cwd',
    context: { cwd: '/fixture/context-cwd', projectPath: '/fixture/context-project' },
  }), '/fixture/request-cwd');
  assert.equal(resolveCodingCwd({
    context: { cwd: '/fixture/context-cwd', projectPath: '/fixture/context-project' },
  }), '/fixture/context-cwd');
  assert.equal(resolveCodingCwd({ context: { projectPath: '/fixture/context-project' } }), '/fixture/context-project');
});

test('coding attempt options preserve journal flag legacy semantics and camel/snake request overrides', async () => {
  const request = { message: 'unchanged request body', model: 'fixture-model' };
  const originalRequest = structuredClone(request);
  for (const value of [undefined, '', '1', 'false', 'garbage']) {
    await withScopedEnvValue('MEMDA_CODING_JOURNAL_NARRATIVE', value, () => {
      assert.equal(buildCodingAttemptOptions(request).journalNarrativeEnabled, true, `legacy value ${String(value)}`);
    });
  }
  await withScopedEnvValue('MEMDA_CODING_JOURNAL_NARRATIVE', '0', () => {
    assert.equal(buildCodingAttemptOptions(request).journalNarrativeEnabled, false);
    assert.equal(buildCodingAttemptOptions({ ...request, journalNarrativeEnabled: false }).journalNarrativeEnabled, false);
    assert.equal(buildCodingAttemptOptions({ ...request, journal_narrative_enabled: false }).journalNarrativeEnabled, false);
    assert.equal(buildCodingAttemptOptions({ ...request, journalNarrativeEnabled: true }).journalNarrativeEnabled, true);
  });
  assert.deepEqual(request, originalRequest);
});

for (const phase of ['admission', 'replacement', 'steering']) {
  for (const [label, request, mode, proofPolicy] of [
    ['read', { codingIntent: { readOnly: true } }, 'read_only', 'read_evidence'],
    ['change', { intent: { expects_change: true } }, 'mutation', 'artifact'],
    ['review mode', { mode: 'review' }, 'read_only', 'read_evidence'],
    // A plain prompt with no action verb is a read-only question.
    ['plain', {}, 'read_only', 'read_evidence'],
  ]) {
    test(`durable ${phase} preserves actual ${label} request policy`, async () => {
      let captured;
      // This fixture is about objective-contract policy, not about workspace
      // capture. These turns pass no cwd, so the controller used to run the REAL
      // 30 s-bounded capture (`CAPTURE_DEADLINE_MS`) over this worktree; at the
      // night's load the deadline fired, `supported` came back false, and the
      // degraded path reached for a controller method this fake does not have.
      // Support is pinned deterministically instead, and the degraded branches are
      // recorded so a recurrence fails the assertion below rather than throwing.
      const degradedOps = [];
      const open = { goalId: 'goal-existing', version: 7, contractVersion: 2, status: 'active', attemptCount: 0 };
      const store = {
        getOpenGoalForSession: async () => phase === 'admission' ? null : open,
        createOrResume: async (input) => { captured = input; return { ...open, goalId: input.goalId }; },
        addObjectiveVersion: async (goalId, input) => { captured = input; return { ...open, goalId }; },
      };
      const controller = new CodingRunController({
        runAgentLoop: async () => { throw new Error('ordinary loop must not run'); },
        durableGoalsEnabled: true,
        workspaceRevisionSupport: async () => ({ supported: true }),
        goalControllerFactory: () => ({
          store,
          drive: async () => ({ ...open, phase: 'waiting_input' }),
          cancel: async (goalId, input) => { degradedOps.push(['cancel', goalId, input]); return { ...open, status: 'cancelled' }; },
          pause: async (goalId, input) => { degradedOps.push(['pause', goalId, input]); return { ...open, status: 'paused' }; },
        }),
        idFactory: () => 'policy',
      });
      if (phase === 'steering') {
        await controller.steerDurable('ctm-policy', 'Inspect parser', { ...request, clientMessageId: 'turn-policy' });
      } else {
        await controller.runTurn({ ...request, message: 'Inspect parser', ctmSessionId: 'ctm-policy', codingRunId: 'turn-policy', createGoal: phase === 'admission' });
      }
      const contract = captured.contract;
      assert.equal(contract.mode, mode);
      assert.equal(contract.requirements[0].proofPolicy, proofPolicy);
      if (proofPolicy === 'artifact') {
        assert.equal(contract.requirements[0].proofPolicyOrigin, label === 'change' ? 'explicit_request' : 'legacy_default');
      }
      assert.ok(Object.isFrozen(contract));
      assert.ok(Object.isFrozen(contract.requirements[0]));
      assert.equal(contract.objectiveText, 'Inspect parser');
      assert.equal(contract.createdFrom.sessionId, 'ctm-policy');
      assert.equal(contract.createdFrom.runtimeTurnId, 'turn-policy');
      assert.equal(contract.contractVersion, phase === 'admission' ? 1 : 3);
      assert.equal(captured.idempotencyKey, phase === 'admission' ? 'admit:turn-policy' : 'steer:turn-policy');
      if (phase !== 'admission') assert.equal(captured.expectedVersion, 7);
      // A supported workspace must never take the degraded admission path.
      assert.deepEqual(degradedOps, [], 'workspace support is pinned: no pause/cancel may run');
    });
  }
}

test('durable rollout admits a new goal and drives it through injected GoalController', async () => {
  const calls = [];
  // The degraded-admission branches (`_reconcileUnsupportedDurableAdmission`)
  // record here instead of being undefined methods, so a degraded path fails the
  // assertion below instead of throwing `controller.pause is not a function`.
  const degradedOps = [];
  const store = {
    getOpenGoalForSession: async () => null,
    createOrResume: async (input) => { calls.push(['admit', input]); return { goalId: input.goalId, version: 1 }; },
  };
  const goalController = {
    store,
    drive: async (goalId) => { calls.push(['drive', goalId]); return { goalId, status: 'active', phase: 'waiting_input' }; },
    cancel: async (goalId, input) => { degradedOps.push(['cancel', goalId, input]); return { goalId, status: 'cancelled' }; },
    pause: async (goalId, input) => { degradedOps.push(['pause', goalId, input]); return { goalId, status: 'paused' }; },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({ output: 'legacy must not run', log: [] }),
    durableGoalsEnabled: true,
    // No cwd here, so the default support would be a real 30 s-bounded capture
    // over this worktree. Pin it: this test is about admission, not capture.
    workspaceRevisionSupport: async () => ({ supported: true }),
    goalControllerFactory: () => goalController,
    idFactory: () => 'id-1',
  });
  // An ordinary prompt no longer conjures a goal, so this admission test
  // states the request explicitly — the supported way to start one.
  const result = await controller.runTurn({ message: 'Fix the parser', ctmSessionId: 'ctm-1', codingRunId: 'turn-1', createGoal: true });
  assert.equal(calls[0][0], 'admit');
  assert.equal(calls[0][1].ctmSessionId, 'ctm-1');
  assert.equal(calls[0][1].contract.objectiveText, 'Fix the parser');
  assert.deepEqual(calls[1], ['drive', calls[0][1].goalId]);
  assert.deepEqual(degradedOps, [], 'workspace support is pinned: no pause/cancel may run');
  assert.equal(result.goal.status, 'active');
  assert.equal(result.goalId, calls[0][1].goalId);
});

test('durable coding attempts forward the resolved request runtime through GoalController and AttemptExecutor', async () => {
  const chatModule = require('../chat');
  const llmClient = require('../llm/client');
  const originalResolve = chatModule.resolveModelSelection;
  const originalCreateClient = llmClient.createClient;
  const route = {
    input: 'fixture-model',
    model: '@openai/fixture-coder',
    provider: 'openai',
    providerConfig: { baseUrl: 'https://fixture.invalid/v1', customHeaders: { 'x-fixture-route': 'runtime' } },
    registryId: 'runtime-fixture:fixture-coder',
    providerId: 'fixture-provider-row',
  };
  const providerClient = { type: 'openai', capabilities: { tools: true } };
  const resolutionCalls = [];
  const createCalls = [];
  const exchangeOptions = [];
  const driveOptions = [];
  const admittedGoalIds = [];
  const revisionCwds = [];
  const progress = [];
  const providerRunIds = ['durable-run-1', 'durable-run-2'];
  const abortController = new AbortController();
  const inputQueue = { marker: 'same-input-queue' };
  const thinking = { type: 'adaptive', display: 'summarized' };
  const contextMessages = [{ role: 'user', content: 'Earlier project context' }];
  const snapshotService = { marker: 'context-snapshot' };
  const permissionService = { marker: 'permission-service' };
  const workspace = '/fixture/request-cwd';
  const continuationResolverRegistry = new ContinuationResolverRegistry();
  const executor = new AttemptExecutor({
    runExchange: async (_prompt, options) => {
      exchangeOptions.push(options);
      options.onProgress?.({ type: 'assistant_delta', delta: 'attempt response' });
      return {
        stopKind: AttemptStopKind.NO_TOOL_ANSWER,
        output: 'attempt response',
        providerStopReason: 'stop_sequence',
        usage: { inputTokens: 2, outputTokens: 3 },
      };
    },
    runCompatibility: async () => ({}),
    releaseExchange: async () => {},
    idFactory: () => 'unused-attempt-id',
  });
  const store = {
    getOpenGoalForSession: async () => null,
    createOrResume: async (input) => {
      admittedGoalIds.push(input.goalId);
      return {
        goalId: input.goalId,
        version: 1,
        contractVersion: 1,
        status: 'active',
        attemptCount: 0,
      };
    },
  };

  chatModule.resolveModelSelection = async (model, selection) => {
    resolutionCalls.push({ model, selection });
    return route;
  };
  llmClient.createClient = (type, config) => {
    createCalls.push({ type, config });
    return providerClient;
  };
  try {
    const controller = new CodingRunController({
      attemptExecutor: executor,
      durableGoalsEnabled: true,
      continuationResolverRegistry,
      workspaceRevisionSupport: async ({ cwd }) => {
        revisionCwds.push(cwd);
        return { supported: true };
      },
      goalControllerFactory: ({ attemptExecutor: injectedExecutor, continuationResolverRegistry: injectedRegistry }) => ({
        store,
        continuationResolverRegistry: injectedRegistry,
        async drive(goalId, options) {
          driveOptions.push(options);
          for (const attemptNo of [1, 2]) {
            await GoalController.prototype.runAttemptWithHeartbeat.call(
              { attemptExecutor: injectedExecutor, continuationResolverRegistry: injectedRegistry },
              { signal: options.signal, cancelled: false, failure: null },
              {
                goalId,
                attemptNo,
                providerRunId: providerRunIds[attemptNo - 1],
                continuation: 'durable fixture continuation',
                inputQueue: options.inputQueue,
                options: options.attemptOptions,
              },
            );
          }
          return { goalId, status: 'completed', phase: 'completed', attemptCount: 2 };
        },
      }),
    });

    await controller.runTurn({
      message: 'Implement the fixture coding request',
      ctmSessionId: 'ctm-fixture-session',
      codingRunId: 'coding-fixture-turn',
      cwd: workspace,
      context: { cwd: '/fixture/context-cwd', projectPath: '/fixture/context-project' },
      model: 'fixture-model',
      provider: 'openai',
      modelRegistryId: 'runtime-fixture:fixture-coder',
      provider_id: 'fixture-provider-row',
      providerPinned: true,
      allowProviderFallback: true,
      modelPinned: true,
      mode: 'auto',
      thinking,
      reasoningEffort: 'high',
      timeout_ms: 32100,
      max_turns: 9,
      run_session_id: 'stable-coding-session',
      session_id: 'chat-session',
      agent_session_id: 'agent-session',
      chat_session_id: 'chat-session',
      inputQueue,
      contextMessages,
      context_policy: 'recent_turns',
      contextSnapshot: { tokenCount: 42 },
      attachments: [{
        type: 'image', name: 'fixture.png', data: 'data:image/png;base64,iVBORw0KGgo=',
      }],
      snapshotService,
      permissionService,
      headlessPolicy: 'fixture-headless-policy',
      headless: true,
      interactive: false,
      createGoal: true,
    }, {
      signal: abortController.signal,
      onEvent: (event) => progress.push(event),
    });

    assert.deepEqual(revisionCwds, [workspace]);
    assert.equal(driveOptions.length, 1);
    assert.equal(driveOptions[0].cwd, workspace);
    assert.deepEqual(resolutionCalls, [{
      model: 'fixture-model',
      selection: {
        explicitProvider: 'openai',
        registryId: 'runtime-fixture:fixture-coder',
        providerId: 'fixture-provider-row',
      },
    }]);
    assert.equal(createCalls[0].type, 'openai');
    assert.deepEqual(createCalls[0].config.customHeaders, { 'x-fixture-route': 'runtime' });
    assert.equal(exchangeOptions.length, 2);
    for (const [index, options] of exchangeOptions.entries()) {
      assert.equal(options.cwd, workspace);
      assert.equal(options.model, '@openai/fixture-coder');
      assert.equal(options.provider, providerClient);
      assert.equal(options.provider.providerId, 'fixture-provider-row');
      assert.equal(options.provider.providerType, 'openai');
      assert.equal(options.providerPinned, true);
      assert.equal(options.modelPinned, true);
      assert.equal(options.mode, 'auto');
      assert.strictEqual(options.thinking, thinking);
      assert.equal(options.reasoningEffort, 'high');
      assert.equal(options.timeoutMs, 32100);
      assert.equal(options.maxTurns, 9);
      assert.equal(options.runSessionId, 'stable-coding-session');
      assert.equal(options.session_id, 'chat-session');
      assert.equal(options.ctmSessionId, 'ctm-fixture-session');
      assert.equal(options.agentSessionId, 'agent-session');
      assert.equal(options.chatSessionId, 'chat-session');
      assert.equal(options.runId, providerRunIds[index]);
      assert.equal(options.goalId, admittedGoalIds[0]);
      assert.equal(options.attemptNo, index + 1);
      assert.strictEqual(options.inputQueue, inputQueue);
      assert.strictEqual(options.signal, driveOptions[0].signal);
      assert.strictEqual(options.abortSignal, driveOptions[0].signal);
      assert.ok(Array.isArray(options.attachments));
      assert.deepEqual(options.attachments, [{
        type: 'image', name: 'fixture.png', mediaType: 'image/png', base64: 'iVBORw0KGgo=', byteSize: 8,
      }]);
      assert.deepEqual(options.contextMessages, contextMessages);
      assert.equal(options.contextPolicy, 'recent_turns');
      assert.deepEqual(options.contextSnapshot, { tokenCount: 42 });
      assert.strictEqual(options.snapshotService, snapshotService);
      assert.strictEqual(options.permissionService, permissionService);
      assert.equal(options.headlessPolicy, 'fixture-headless-policy');
      assert.equal(options.headless, true);
      assert.equal(options.interactive, false);
      assert.equal(typeof options.onProgress, 'function');
    }
    assert.ok(progress.some((event) => event.type === 'assistant_delta'));
    assert.equal(abortController.signal.aborted, false);
  } finally {
    chatModule.resolveModelSelection = originalResolve;
    llmClient.createClient = originalCreateClient;
  }
});

test('durable explicit route failure is returned before goal admission or steering', async () => {
  const chatModule = require('../chat');
  const originalResolve = chatModule.resolveModelSelection;
  const openGoal = {
    goalId: 'existing-goal', version: 4, contractVersion: 2, status: 'active', attemptCount: 0,
  };
  let admissions = 0;
  let objectiveWrites = 0;
  let attempts = 0;
  const missingRoute = Object.assign(new Error('model route no longer exists: deleted-fixture-route'), {
    name: 'ModelRouteGoneError',
  });
  chatModule.resolveModelSelection = async () => { throw missingRoute; };
  try {
    const controller = new CodingRunController({
      durableGoalsEnabled: true,
      workspaceRevisionSupport: async () => ({ supported: true }),
      goalControllerFactory: () => ({
        store: {
          getOpenGoalForSession: async () => openGoal,
          createOrResume: async () => { admissions += 1; },
          addObjectiveVersion: async () => { objectiveWrites += 1; return openGoal; },
        },
        drive: async () => { attempts += 1; return { status: 'completed' }; },
      }),
    });
    await assert.rejects(controller.runTurn({
      message: 'Continue the fixture goal',
      ctmSessionId: 'ctm-fixture-session',
      codingRunId: 'coding-missing-route',
      cwd: '/fixture/request-cwd',
      provider: 'openai',
      model: 'fixture-model',
      model_registry_id: 'deleted-fixture-route',
      createGoal: true,
    }), (error) => error === missingRoute);
    assert.equal(admissions, 0);
    assert.equal(objectiveWrites, 0);
    assert.equal(attempts, 0);
  } finally {
    chatModule.resolveModelSelection = originalResolve;
  }
});

test('an explicit prompt steers the open goal by setting a new immutable objective version', async () => {
  const calls = [];
  // This is the site the night failed on ("controller.pause is not a function"
  // after 30 039 ms). The turn passes no cwd, so the controller ran the real
  // 30 s-bounded workspace capture (`CAPTURE_DEADLINE_MS`, coding/goal/workspace-revision.js)
  // over this worktree; under load the deadline fired, support came back
  // `{supported: false, reason: 'capture_failed'}`, and
  // `_reconcileUnsupportedDurableAdmission` (coding/coding-run-controller.js:589) reached
  // for `controller.pause` on a fake that only had `store` + `drive` → TypeError.
  // Support is pinned deterministically, and the degraded branches record into
  // `degradedOps` so a recurrence is an assertion failure, never a TypeError.
  const degradedOps = [];
  const open = { goalId: 'g1', version: 7, contractVersion: 2, contract: { objectiveText: 'Fix parser', requirements: [] } };
  const store = {
    getOpenGoalForSession: async () => open,
    addObjectiveVersion: async (goalId, input) => { calls.push([goalId, input]); return { ...open, version: 8, contractVersion: 3 }; },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({ output: 'legacy must not run', log: [] }),
    durableGoalsEnabled: true,
    workspaceRevisionSupport: async () => ({ supported: true }),
    goalControllerFactory: () => ({
      store,
      drive: async () => ({ goalId: 'g1', status: 'paused' }),
      cancel: async (goalId, input) => { degradedOps.push(['cancel', goalId, input]); return { ...open, status: 'cancelled' }; },
      pause: async (goalId, input) => { degradedOps.push(['pause', goalId, input]); return { ...open, status: 'paused' }; },
    }),
  });
  const result = await controller.runTurn({ message: 'Also add a regression test', ctmSessionId: 'ctm-1', codingRunId: 'turn-2' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'g1');
  assert.equal(calls[0][1].expectedVersion, 7);
  assert.equal(calls[0][1].contract.contractVersion, 3);
  // The objective is SET to the new ask, not concatenated onto the old one.
  assert.equal(calls[0][1].contract.objectiveText, 'Also add a regression test');
  assert.doesNotMatch(calls[0][1].contract.objectiveText, /Fix parser/);
  assert.equal(result.goalId, 'g1');
  assert.deepEqual(degradedOps, [], 'workspace support is pinned: no pause/cancel may run');
});

test('legacy behavior remains authoritative behind the explicit disabled rollout seam', async () => {
  let legacyCalls = 0;
  const controller = new CodingRunController({
    runAgentLoop: async () => { legacyCalls += 1; return { output: 'done', log: [] }; },
    durableGoalsEnabled: false,
    goalControllerFactory: () => { throw new Error('must not construct'); },
  });
  await controller.runTurn({ message: 'Explain parser', ctmSessionId: 'ctm-1' });
  assert.equal(legacyCalls, 1);
});

test('non-git external work uses the established agent loop without admitting a fake durable revision', async (t) => {
  const cwd = nonGitFixture(t);
  let legacyCalls = 0;
  let goalControllerConstructions = 0;
  let durableAdmissions = 0;
  const controller = new CodingRunController({
    runAgentLoop: async () => {
      legacyCalls += 1;
      return { output: 'sheet updated', log: [], usage: {} };
    },
    durableGoalsEnabled: true,
    goalControllerFactory: () => {
      goalControllerConstructions += 1;
      return {
        store: {
          getOpenGoalForSession: async () => null,
          createOrResume: async () => { durableAdmissions += 1; },
        },
      };
    },
  });

  const result = await controller.runTurn({
    message: 'Update the destination spreadsheet',
    ctmSessionId: 'ctm-external',
    codingRunId: 'turn-external',
    cwd,
  });

  assert.equal(legacyCalls, 1);
  assert.equal(goalControllerConstructions, 1);
  assert.equal(durableAdmissions, 0);
  assert.equal(result.output, 'sheet updated');
  assert.equal(result.goalId, undefined);
});

test('non-git routing cancels a stale zero-attempt durable admission before legacy execution', async (t) => {
  const cwd = nonGitFixture(t);
  const open = {
    goalId: 'goal-stale', status: 'active', phase: 'idle', attemptCount: 0, version: 2,
  };
  const cancellations = [];
  let legacyCalls = 0;
  const goalController = {
    store: { getOpenGoalForSession: async () => open },
    cancel: async (goalId, input) => {
      cancellations.push({ goalId, ...input });
      return { ...open, status: 'cancelled' };
    },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => {
      legacyCalls += 1;
      return { output: 'sheet updated', log: [], usage: {} };
    },
    durableGoalsEnabled: true,
    goalControllerFactory: () => goalController,
  });

  await controller.runTurn({
    message: 'Retry the spreadsheet update',
    ctmSessionId: 'ctm-external',
    codingRunId: 'turn-external-retry',
    cwd,
  });

  assert.equal(legacyCalls, 1);
  assert.deepEqual(cancellations, [{
    goalId: 'goal-stale',
    reason: 'durable_workspace_unsupported',
    idempotencyKey: 'unsupported-workspace:goal-stale',
  }]);
});

// A coding prompt never infers a durable goal (codex spec.rs: do not infer
// goals from ordinary tasks). A git cwd makes workspace support real, so the
// only thing deciding durable vs plain is _durableGoalWanted.
function f0Controller(t, open, extra = {}) {
  const { cwd } = gateWorld(t);
  const calls = [];
  let legacyCalls = 0;
  const goalController = {
    store: {
      getOpenGoalForSession: async () => open,
      createOrResume: async (input) => { calls.push(['admit', input]); return { goalId: input.goalId, version: 1 }; },
      addObjectiveVersion: async (goalId) => { calls.push(['steer', goalId]); return { ...open, version: (open?.version || 1) + 1, contractVersion: 2 }; },
    },
    cancel: async (goalId, input) => { calls.push(['cancel', goalId, input]); return { ...open, status: 'cancelled' }; },
    resume: async (goalId) => { calls.push(['resume', goalId]); return { ...open, goalId, status: 'active', version: 9, contractVersion: 2 }; },
    drive: async (goalId) => { calls.push(['drive', goalId]); return { goalId, status: 'active', phase: 'waiting_input' }; },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => { legacyCalls += 1; return { output: 'plain answer', log: [], usage: {} }; },
    durableGoalsEnabled: true,
    goalControllerFactory: () => goalController,
    ...extra,
  });
  return { controller, calls, cwd, legacy: () => legacyCalls };
}

test('a plain prompt with no open goal runs the legacy loop and admits no goal', async (t) => {
  const { controller, calls, cwd, legacy } = f0Controller(t, null);
  const result = await controller.runTurn({ message: 'Explain the repo', ctmSessionId: 'ctm-f0a', codingRunId: 'turn-f0a', cwd });
  assert.equal(legacy(), 1);
  assert.deepEqual(calls, []);
  assert.equal(result.goalId, undefined);
  assert.equal(result.output, 'plain answer');
});

test('a plain prompt cancels an undriven stale admission and runs the legacy loop', async (t) => {
  const open = { goalId: 'goal-f0b', status: 'active', phase: 'idle', attemptCount: 0, version: 2 };
  const { controller, calls, cwd, legacy } = f0Controller(t, open);
  const result = await controller.runTurn({ message: 'Explain the repo', ctmSessionId: 'ctm-f0b', codingRunId: 'turn-f0b', cwd });
  assert.equal(legacy(), 1);
  assert.deepEqual(calls, [['cancel', 'goal-f0b', { reason: 'undriven_admission_superseded', idempotencyKey: 'undriven-admission:goal-f0b' }]]);
  assert.equal(result.goalId, undefined);
});

for (const [label, open] of [
  ['an open goal with attempts', { goalId: 'goal-f0c', status: 'active', phase: 'idle', attemptCount: 2, version: 4, contractVersion: 1 }],
  ['a blocked goal', { goalId: 'goal-f0c', status: 'blocked', phase: 'idle', attemptCount: 0, version: 4, contractVersion: 1 }],
]) {
  test(`a plain prompt keeps ${label} on the durable path`, async (t) => {
    const { controller, calls, cwd, legacy } = f0Controller(t, open);
    const result = await controller.runTurn({ message: 'Also add a test', ctmSessionId: 'ctm-f0c', codingRunId: 'turn-f0c', cwd });
    assert.equal(legacy(), 0);
    assert.ok(!calls.some((call) => call[0] === 'cancel'));
    assert.ok(!calls.some((call) => call[0] === 'admit'));
    assert.ok(calls.some((call) => call[0] === 'steer' && call[1] === 'goal-f0c'));
    assert.ok(calls.some((call) => call[0] === 'drive' && call[1] === 'goal-f0c'));
    assert.equal(result.goalId, 'goal-f0c');
  });
}

const CAPTURE_FAILED = {
  supported: false, authority: 'git', reason: 'capture_failed',
  detail: 'relevant untracked path must be a regular file: .baseline-main/', code: 'WORKSPACE_REVISION_ERROR',
};

async function runDegradedAdmission(open) {
  const ops = [];
  const ledger = [];
  const events = [];
  const goalController = {
    store: { getOpenGoalForSession: async () => open },
    cancel: async (goalId, input) => { ops.push(['cancel', goalId, input]); return { ...open, status: 'cancelled' }; },
    pause: async (goalId, input) => { ops.push(['pause', goalId, input]); return { ...open, status: 'paused' }; },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({ output: 'plain answer', log: [], usage: {} }),
    durableGoalsEnabled: true,
    goalControllerFactory: () => goalController,
    workspaceRevisionSupport: async () => CAPTURE_FAILED,
    brainOwnerClient: { appendTurnLedgerEvent: async (event) => { ledger.push(event); return { event, snapshot: null }; } },
  });
  const result = await controller.runTurn({
    message: 'Explain the repo', ctmSessionId: 'ctm-degraded', codingRunId: 'turn-degraded', cwd: os.tmpdir(),
  }, { onEvent: (event) => events.push(event) });
  return { result, ops, ledger, events };
}

test('capture failure at admission cancels a zero-attempt goal, answers the plain turn, and records the notice', async () => {
  const { result, ops, ledger, events } = await runDegradedAdmission({
    goalId: 'goal-a', status: 'active', phase: 'idle', attemptCount: 0, version: 2,
  });
  assert.equal(result.output, 'plain answer');
  assert.deepEqual(ops, [['cancel', 'goal-a', { reason: 'durable_workspace_unsupported', idempotencyKey: 'unsupported-workspace:goal-a' }]]);
  const degraded = events.filter((event) => event.type === 'workspace_revision_degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].reason, 'capture_failed');
  assert.equal(degraded[0].detail, CAPTURE_FAILED.detail);
  assert.equal(degraded[0].code, 'WORKSPACE_REVISION_ERROR');
  const notices = ledger.filter((event) => event.type === 'system.notice' && event.payload.kind === 'workspace_revision_degraded');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].payload.kind, 'workspace_revision_degraded');
  assert.match(notices[0].payload.text, /Workspace snapshot unavailable/);
});

test('capture failure at admission pauses a goal that already has attempts instead of throwing', async () => {
  const { result, ops } = await runDegradedAdmission({
    goalId: 'goal-b', status: 'active', phase: 'idle', attemptCount: 2, version: 5,
  });
  assert.equal(result.output, 'plain answer');
  assert.deepEqual(ops, [['pause', 'goal-b', { reason: 'workspace_revision_unavailable', idempotencyKey: 'unsupported-workspace:goal-b:5' }]]);
});

test('supported workspace passes its start snapshot to GoalController.drive by identity', async () => {
  const snapshot = { revision: 'rev-1' };
  let driveOptions = null;
  const store = {
    getOpenGoalForSession: async () => null,
    createOrResume: async (input) => ({ goalId: input.goalId, version: 1 }),
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({ output: 'legacy must not run', log: [] }),
    durableGoalsEnabled: true,
    goalControllerFactory: () => ({ store, drive: async (goalId, options) => { driveOptions = options; return { goalId, status: 'active', phase: 'waiting_input' }; } }),
    workspaceRevisionSupport: async () => ({ supported: true, authority: 'git', reason: '', snapshot }),
  });
  await controller.runTurn({ message: 'Fix it', ctmSessionId: 'ctm-s', codingRunId: 'turn-s', createGoal: true });
  assert.equal(driveOptions.startSnapshot, snapshot);
});

test('durable interject steers persisted objective instead of an in-memory queue', async () => {
  let appended;
  const store = {
    getOpenGoalForSession: async () => ({ goalId: 'g1', version: 2, contractVersion: 1, objectiveText: 'Fix parser' }),
    addObjectiveVersion: async (goalId, input) => { appended = { goalId, ...input }; return { goalId, version: 3, contractVersion: 2 }; },
  };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({ output: '', log: [] }), durableGoalsEnabled: true,
    goalControllerFactory: () => ({ store }),
  });
  const result = await controller.steerDurable('ctm-1', 'Also run npm test', { clientMessageId: 'm1' });
  assert.equal(result.ok, true);
  assert.equal(appended.goalId, 'g1');
  assert.equal(appended.expectedVersion, 2);
  assert.equal(appended.idempotencyKey, 'steer:m1');
  assert.match(appended.contract.objectiveText, /Also run npm test/);
});

test('durable controls preserve goal identity for pause resume and cancel', async () => {
  const calls = [];
  const store = {
    getSnapshot: async () => ({ goal: { goalId: 'g1', version: 4 } }),
    transitionGoal: async (id, input) => { calls.push(['pause', id, input]); return { goalId: id, status: 'paused' }; },
  };
  const goalController = {
    store,
    pause: async (id, input) => { calls.push(['pause', id, input]); return { goalId: id, status: 'paused' }; },
    resume: async (id, input) => { calls.push(['resume', id, input]); return { goalId: id, status: 'active' }; },
    cancel: async (id, input) => { calls.push(['cancel', id, input]); return { goalId: id, status: 'cancelled' }; },
  };
  const controller = new CodingRunController({ runAgentLoop: async () => ({}), durableGoalsEnabled: true, goalControllerFactory: () => goalController });
  assert.equal((await controller.controlDurableGoal('ctm-1', 'g1', 'pause')).goalId, 'g1');
  assert.equal((await controller.controlDurableGoal('ctm-1', 'g1', 'resume', { activationTurnId: 'turn-2', expectedVersion: 4 })).goalId, 'g1');
  assert.equal((await controller.controlDurableGoal('ctm-1', 'g1', 'cancel')).goalId, 'g1');
  assert.deepEqual(calls.map((call) => call[0]), ['pause', 'resume', 'cancel']);
  assert.equal(calls[1][2].expectedVersion, 4);
});

function recoveryFixture() {
  const calls = { drive: [], mutations: 0, snapshots: 0 };
  const controller = new CodingRunController({
    runAgentLoop: async () => ({}),
    durableGoalsEnabled: true,
    goalControllerFactory: () => ({
      store: {
        getSnapshot: async () => {
          calls.snapshots += 1;
          return { goal: { goalId: 'goal-1', contract: { createdFrom: { sessionId: 'original-protected-session' } } } };
        },
        createOrResume: async () => { calls.mutations += 1; },
        addObjectiveVersion: async () => { calls.mutations += 1; },
      },
      drive: async (goalId, options) => { calls.drive.push({ goalId, options }); return { goalId }; },
    }),
  });
  return { controller, calls };
}

const RECOVERY_REJECTION = (error) => error.code === 'MEMDA_CODING_RECOVERY_CONTEXT_REQUIRED'
  && error.status === 409
  && error.message === 'Recovery requires an explicit workspace and model route; send a new prompt or specify both.';

test('durable recovery without an explicit workspace and model route fails closed before drive', async () => {
  for (const extra of [
    {},
    { cwd: '/workspace/external' },
    { cwd: '/workspace/external', model: 'fixture-model' },
    { cwd: '/workspace/external', provider: 'openai' },
    { model: 'fixture-model', provider: 'openai' },
    { registryId: 'fixture:route' },
    { cwd: 'relative/path', registryId: 'fixture:route' },
  ]) {
    const { controller, calls } = recoveryFixture();
    await assert.rejects(controller.controlDurableGoal('ctm-1', 'goal-1', 'recover', extra), RECOVERY_REJECTION);
    assert.equal(calls.drive.length, 0);
    assert.equal(calls.mutations, 0);
  }
});

test('durable recovery with an unknown registry id fails with the missing-route error before drive', async () => {
  const chatModule = require('../chat');
  const originalResolve = chatModule.resolveModelSelection;
  const missingRoute = Object.assign(new Error('model route no longer exists: gone'), { name: 'ModelRouteGoneError' });
  chatModule.resolveModelSelection = async () => { throw missingRoute; };
  try {
    const { controller, calls } = recoveryFixture();
    await assert.rejects(
      controller.controlDurableGoal('ctm-1', 'goal-1', 'recover', { cwd: '/workspace/external', registryId: 'gone' }),
      (error) => error === missingRoute,
    );
    assert.equal(calls.drive.length, 0);
    assert.equal(calls.mutations, 0);
  } finally {
    chatModule.resolveModelSelection = originalResolve;
  }
});

test('durable recovery with explicit workspace and route drives with the whitelisted attempt options', async () => {
  const chatModule = require('../chat');
  const llmClient = require('../llm/client');
  const originalResolve = chatModule.resolveModelSelection;
  const originalCreateClient = llmClient.createClient;
  const providerClient = { type: 'openai' };
  chatModule.resolveModelSelection = async () => ({
    model: '@openai/fixture-coder', provider: 'openai', providerConfig: {}, registryId: 'fixture:route', providerId: 'row-1',
  });
  llmClient.createClient = () => providerClient;
  try {
    for (const extra of [
      { cwd: '/workspace/external', registryId: 'fixture:route' },
      { context: { cwd: '/workspace/external' }, registryId: 'fixture:route' },
    ]) {
      const { controller, calls } = recoveryFixture();
      await controller.controlDurableGoal('ctm-1', 'goal-1', 'recover', extra);
      assert.equal(calls.drive.length, 1);
      const { goalId, options } = calls.drive[0];
      assert.equal(goalId, 'goal-1');
      assert.equal(options.recovery, true);
      assert.equal(options.cwd, '/workspace/external');
      assert.equal(options.attemptOptions.cwd, '/workspace/external');
      assert.equal(options.attemptOptions.model, '@openai/fixture-coder');
      assert.equal(options.attemptOptions.provider, providerClient);
      assert.equal(options.attemptOptions.runSessionId, 'original-protected-session');
      assert.match(options.attemptOptions.runId, /^coding-/);
      assert.notEqual(options.attemptOptions.runId, options.attemptOptions.runSessionId);
    }
  } finally {
    chatModule.resolveModelSelection = originalResolve;
    llmClient.createClient = originalCreateClient;
  }
});

test('GoalController resume preserves the caller version fence instead of silently refreshing stale UI state', async () => {
  let mutation;
  const context = {
    store: {
      getSnapshot: async () => ({ goal: { goalId: 'g1', version: 6, attemptCount: 2 } }),
      resumeGoal: async (_id, input) => { mutation = input; return { goalId: 'g1', version: 7 }; },
    },
    key: () => 'resume-key',
  };
  await GoalController.prototype.resume.call(context, 'g1', {
    activationTurnId: 'turn-3', expectedVersion: 4, idempotencyKey: 'ui-resume:g1:v4',
  });
  assert.equal(mutation.expectedVersion, 4);
});

test('approval and requested-input answers resume the same goal without steering its objective', async () => {
  let steers = 0;
  const store = {
    getOpenGoalForSession: async () => ({ goalId: 'g1', version: 2, contractVersion: 1, phase: 'waiting_input' }),
    addObjectiveVersion: async () => { steers += 1; },
  };
  let drives = 0;
  let resolution;
  const controller = new CodingRunController({
    runAgentLoop: async () => ({}), durableGoalsEnabled: true,
    goalControllerFactory: () => ({
      store,
      resolveWait: async (id, input) => { resolution = { id, ...input }; return { goalId: id, phase: 'continuing' }; },
      drive: async (id) => { drives += 1; return { goalId: id, status: 'active' }; },
    }),
  });
  const result = await controller.steerDurable('ctm-1', 'Yes, proceed', {
    source: 'user_input_answer', requestId: 'question-1', clientMessageId: 'a1',
  });
  assert.equal(result.goal.goalId, 'g1');
  assert.equal(steers, 0);
  assert.equal(drives, 1);
  assert.deepEqual(resolution, {
    id: 'g1', kind: 'input', requestId: 'question-1', text: 'Yes, proceed', source: 'user_input_answer',
    idempotencyKey: 'wait:input:question-1',
  });
});

test('live pause presents current lease generation and aborts the active attempt after atomic pause', async () => {
  let mutation;
  let aborted = '';
  const context = {
    store: {
      getSnapshot: async () => ({ goal: { goalId: 'g1', version: 8, status: 'active', attemptCount: 2, leaseOwner: 'worker-a', leaseToken: 'opaque-generation' } }),
      transitionGoal: async (_id, input) => { mutation = input; return { goalId: 'g1', status: 'paused' }; },
    },
    activeDrives: new Map([['g1', { abort: (reason) => { aborted = reason; } }]]),
    key: () => 'pause-key',
  };
  const result = await GoalController.prototype.pause.call(context, 'g1', { reason: 'user_stop' });
  assert.equal(result.status, 'paused');
  assert.equal(mutation.leaseOwner, 'worker-a');
  assert.equal(mutation.leaseToken, 'opaque-generation');
  assert.equal(mutation.releaseLease, true);
  assert.equal(aborted, 'user_stop');
});

test('SQLite GoalController persists only bound native target and stored passing verification facts', async (t) => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'durable-goal-proof-sqlite-')));
  const cwd = path.join(directory, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'goal-proof-sqlite', scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(cwd, 'test.js'), "if (require('./sum')(2, 3) !== 5) process.exit(1);\n");
  const objectiveText = 'Fix sum.js to add numbers and run npm test.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [
      { requirementId: 'req_sum', text: 'Fix sum.js to add numbers', source: 'user', sourceSpan: { start: 0, end: 'Fix sum.js to add numbers'.length }, kind: 'deliverable', proofPolicy: 'artifact' },
      { requirementId: 'req_test', text: 'run npm test', source: 'user', sourceSpan: { start: objectiveText.indexOf('run npm test'), end: objectiveText.indexOf('run npm test') + 'run npm test'.length }, kind: 'verification', proofPolicy: 'runtime_check' },
    ],
    residualText: [], explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 'sqlite-session', runtimeTurnId: 'sqlite-turn', inputId: 'sqlite-turn' },
  });
  const db = new Database(path.join(directory, 'goals.db'));
  t.after(async () => {
    await closeRuntimeWorkerPool();
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  createRecoverySchema(db);
  const store = new RuntimeGoalStore(db);
  await store.createOrResume({
    goalId: 'goal-proof-sqlite', ctmSessionId: 'sqlite-session', sourceRuntimeTurnId: 'sqlite-turn',
    currentActivationTurnId: 'sqlite-turn', contract, expectedVersion: 0, idempotencyKey: 'admit-proof',
  });
  const provider = {
    type: 'fake-sqlite-goal-proof',
    async *chatStream() {
      if (!fs.existsSync(path.join(cwd, 'sum.js'))) {
        yield { type: 'tool_call', data: { id: 'sqlite-write-sum', name: 'write_file', input: {
          file_path: 'sum.js', content: 'module.exports = (left, right) => left + right;\n',
          goalProofContext: { goalId: 'forged-by-model', contractVersion: 999, objectiveHash: 'f'.repeat(64), attemptNo: 999, providerRunId: 'forged-run' },
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-sqlite-goal-proof' } };
      } else {
        yield { type: 'text_delta', data: { text: 'Implemented and tested.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fixture', provider: 'fake-sqlite-goal-proof' } };
      }
    },
  };
  const revision = { sequence: 17, contentDigest: 'a'.repeat(64) };
  const controller = new GoalController({
    store,
    attemptExecutor: new AttemptExecutor(),
    workspaceRevision: { async capture() { return revision; }, async recheck() { return revision; } },
    verificationPlanner: { plan: planVerification },
    verificationRunner: { run: (plan, workspaceRevision) => runVerificationPlan({ plan, workspaceRevision }) },
    finalizationFactsCollector: { async collect() { return {
      acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
    }; } },
    instanceId: 'sqlite-proof-controller',
    autoContinueEnabled: false,
  });
  const result = await withScopedEnvValue('MEMDA_PROCESS_ROLE', 'memda-proof-controller-test', () =>
    withScopedEnvValue('MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM', '1', () => controller.drive('goal-proof-sqlite', { cwd, attemptOptions: {
      cwd, provider, model: 'fixture', maxTurns: 2,
      persistTranscript: false, completionAudit: false, reviewThread: false,
      actionMemoryAuditWrites: false, promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
      mcpClient: null, skillRunner: null,
    } })));
  const snapshot = store.getSnapshot('goal-proof-sqlite');
  assert.equal(result.status, GoalStatus.COMPLETED);
  assert.equal(snapshot.attempts.length, 1);
  assert.ok(snapshot.evidence.some((fact) => fact.kind === 'artifact' && fact.authority === 'authoritative'
    && fact.requirementIds.includes('req_sum') && fact.subject?.hostLocalProof?.targets?.some((target) => target.path === 'sum.js')));
  assert.ok(snapshot.evidence.some((fact) => fact.kind === 'runtime_check' && fact.authority === 'authoritative'
    && fact.requirementIds.includes('req_test') && fact.subject?.hostVerificationProof?.checks?.length));
});

// end-to-end gate: a real git cwd holding a nested repository, a symlink
// and a FIFO runs through the real CodingRunController, the real
// inspectWorkspaceRevisionSupport and a GoalController built on the real
// captureWorkspaceRevision, over a real RuntimeGoalStore.
function gateWorld(t) {
  const world = cloneWorld({ nested: ['vendor/inner'] });
  t.after(() => world.cleanup());
  fs.symlinkSync('README.md', path.join(world.dir, 'link'));
  let fifo = true;
  try { require('node:child_process').execFileSync('mkfifo', [path.join(world.dir, 'pipe')], { stdio: 'ignore' }); } catch { fifo = false; }
  return { cwd: fs.realpathSync(world.dir), fifo };
}

function gateStore(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-store-')));
  const db = new Database(path.join(directory, 'goals.db'));
  t.after(async () => {
    await closeRuntimeWorkerPool();
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  createRecoverySchema(db);
  return new RuntimeGoalStore(db);
}

function gateExecutor(calls) {
  return new AttemptExecutor({
    runExchange: async () => {
      calls.push(1);
      return { stopKind: AttemptStopKind.NO_TOOL_ANSWER, output: 'gate answer', providerStopReason: 'stop_sequence',
        usage: { inputTokens: 1, outputTokens: 1 } };
    },
    runCompatibility: async () => ({}),
    releaseExchange: async () => {},
  });
}

function gateController({ store, executor, workspaceRevisionSupport }) {
  return new CodingRunController({
    durableGoalsEnabled: true,
    attemptExecutor: executor,
    ...(workspaceRevisionSupport ? { workspaceRevisionSupport } : {}),
    goalControllerFactory: ({ attemptExecutor }) => new GoalController({
      store, attemptExecutor, instanceId: 'gate-controller', autoContinueEnabled: false,
      workspaceRevision: { capture: captureWorkspaceRevision, recheck: captureWorkspaceRevision },
      finalizationFactsCollector: { async collect() { return {
        acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
        reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
      }; } },
    }),
  });
}

function withGateEnv(fn) {
  return withScopedEnvValue('MEMDA_PROCESS_ROLE', 'memda-proof-controller-test', () =>
    withScopedEnvValue('MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM', '1', fn));
}

test('a git cwd with a nested repo, symlink and FIFO runs the durable turn through to the provider', async (t) => {
  const { cwd } = gateWorld(t);
  const store = gateStore(t);
  const calls = [];
  const controller = gateController({ store, executor: gateExecutor(calls) });
  const result = await withGateEnv(() => controller.runTurn({
    message: 'Explain the repo', ctmSessionId: 'ctm-gate-a', codingRunId: 'turn-gate-a', cwd, createGoal: true,
  }));
  assert.equal(result.output, 'gate answer');
  assert.equal(calls.length, 1);
  const snapshot = store.getSnapshot(result.goalId);
  const attempt = snapshot.attempts[snapshot.attempts.length - 1];
  assert.notEqual(attempt.status, 'running');
  assert.ok(attempt.finishedAtMs > 0);
  assert.ok(!snapshot.goal.leaseOwner);
  assert.equal(snapshot.goal.leaseExpiresAtMs, 0);
  assert.match(attempt.startRevisionIdentity.treeOid, /^[0-9a-f]{40}$/);
  assert.equal(attempt.startRevisionIdentity.partial, false);
  const types = snapshot.events.map((event) => event.type || event.eventType);
  assert.ok(types.includes('goal.lease_acquired'));
  assert.ok(!types.includes('goal.drive_aborted'));
});

test('a really failing git degrades the durable admission to the plain turn', async (t) => {
  const { cwd } = gateWorld(t);
  const store = gateStore(t);
  const stub = path.join(path.dirname(cwd), `${path.basename(cwd)}-broken-git.sh`);
  fs.writeFileSync(stub, '#!/bin/sh\necho "fatal: broken" >&2\nexit 128\n', { mode: 0o755 });
  t.after(() => fs.rmSync(stub, { force: true }));
  const idle = await store.createOrResume({
    goalId: 'goal-gate-b', ctmSessionId: 'ctm-gate-b', sourceRuntimeTurnId: 'turn-gate-b0',
    currentActivationTurnId: 'turn-gate-b0', expectedVersion: 0, idempotencyKey: 'admit-gate-b',
    contract: parseObjectiveContract({
      contractVersion: 1, objectiveText: 'Explain the repo', mode: 'read_only',
      requirements: [{ requirementId: 'req_a', text: 'Explain the repo', source: 'user', sourceSpan: { start: 0, end: 16 }, kind: 'deliverable', proofPolicy: 'read_evidence' }],
      residualText: [], explicitVerificationCommands: [],
      createdFrom: { sessionId: 'ctm-gate-b', runtimeTurnId: 'turn-gate-b0', inputId: 'turn-gate-b0' },
    }),
  });
  assert.equal(idle.attemptCount, 0);
  const calls = [];
  const events = [];
  const controller = new CodingRunController({
    durableGoalsEnabled: true,
    runAgentLoop: async () => { calls.push(1); return { output: 'plain answer', log: [], usage: {} }; },
    workspaceRevisionSupport: (args) => inspectWorkspaceRevisionSupport({ ...args, gitBinary: stub }),
    goalControllerFactory: ({ attemptExecutor }) => new GoalController({ store, attemptExecutor, autoContinueEnabled: false }),
  });
  const result = await withGateEnv(() => controller.runTurn({
    message: 'Explain the repo', ctmSessionId: 'ctm-gate-b', codingRunId: 'turn-gate-b', cwd,
  }, { onEvent: (event) => events.push(event) }));
  assert.equal(result.output, 'plain answer');
  assert.equal(calls.length, 1);
  const goal = store.getGoal('goal-gate-b');
  assert.equal(goal.status, 'cancelled');
  assert.equal(goal.statusReason, 'durable_workspace_unsupported');
  const degraded = events.filter((event) => event.type === 'workspace_revision_degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].reason, 'capture_failed');
  assert.equal(degraded[0].code, 'WORKSPACE_REVISION_ERROR');
});

test('concurrent captures of the nested-repo clone agree and leak no temp index directories', async (t) => {
  const { cwd } = gateWorld(t);
  const revisionTemps = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('memda-revision-')).length;
  const before = revisionTemps();
  const snapshots = await Promise.all(Array.from({ length: 10 }, () => captureWorkspaceRevision({ cwd })));
  assert.equal(new Set(snapshots.map((snapshot) => snapshot.treeOid)).size, 1);
  assert.match(snapshots[0].treeOid, /^[0-9a-f]{40}$/);
  assert.equal(revisionTemps(), before);
});
