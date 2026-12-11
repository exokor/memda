'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  applyPhasePatch,
  createPhaseContext,
  changedPhaseState,
} = require('../coding/loop/create-step-context');
const { createAttemptToolLedger, createRunAccounting, createRunKernel } = require('../coding/loop/create-run');
const { classifyAttemptTermination, createLegacyFinalizer } = require('../coding/loop/finalize-run');
const { applySamplingResult } = require('../coding/loop/apply-sampling-result');
const { createCompletionAuditOwner } = require('../coding/loop/completion-audit-owner');
const { createActionMemoryRun } = require('../coding/loop/action-memory-run');
const { createToolCatalogRuntime } = require('../coding/loop/tool-catalog-runtime');
const { createRunEventRuntime } = require('../coding/loop/run-event-runtime');
const { prepareSessionPrompt } = require('../coding/loop/prepare-session-prompt');
const { resolveGithubAccountContext } = require('../github/prompt-context');
const { prepareModelRuntime } = require('../coding/loop/prepare-model-runtime');
const { createRetryRuntime } = require('../coding/loop/retry-runtime');
const { executeRunLoop, normalizeCancelledLoopOutcome } = require('../coding/loop/execute-run-loop');

test('composition phases use plain data properties and explicit changed-state patches', () => {
  const before = { status: 'running', output: '', count: 1 };
  const context = createPhaseContext({ service: { name: 'sampling' } }, before);
  context.output = 'done';
  const patch = changedPhaseState(before, context, Object.keys(before));
  assert.deepEqual(patch, { output: 'done' });
  let output = '';
  applyPhasePatch(patch, { output: (value) => { output = value; } });
  assert.equal(output, 'done');
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(context))) {
    assert.equal(descriptor.get, undefined);
    assert.equal(descriptor.set, undefined);
  }
});

test('composition context rejects accessor and overlapping dependency authority', () => {
  const accessor = Object.defineProperty({}, 'status', { enumerable: true, get: () => 'running' });
  assert.throws(() => createPhaseContext(accessor, {}), /accessor phase aliases are forbidden/);
  assert.throws(() => createPhaseContext({ status: 'service' }, { status: 'state' }), /overlaps mutable phase state/);
});

test('coding composition root contains no live accessor descriptor aliases', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'coding-orchestrator.js'), 'utf8');
  const start = source.indexOf('async function runAgentLoopInternal(');
  const end = source.indexOf('\nasync function runAgentLoop(', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /\bget\s+[A-Za-z_$][\w$]*\s*\(\)\s*\{/);
  assert.doesNotMatch(body, /\bset\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/);
});

test('create-run owns bounded progress and pairs attempt tool facts by durable id', () => {
  class Events { emit() {} }
  const progress = [];
  const kernel = createRunKernel({
    sid: 'run-1', prompt: 'do work', opts: { maxTurns: 2 }, onProgress: (event) => progress.push(event),
    dependencies: {
      CodingEvents: Events,
      activityLog: () => ({ log() {} }),
      bestEffortTelemetry: (_name, operation) => operation(),
      isInteractiveRun: () => false,
      progressEmitter: { emit() {} },
      resolveAgentTurnBudget: ({ maxTurns }) => maxTurns,
      resolveRunTimeoutMs: () => 1000,
    },
  });
  kernel.emitProgress({ type: 'accepted' });
  assert.deepEqual(progress, [{ sessionId: 'run-1', type: 'accepted' }]);
  assert.equal(kernel.turns, 2);
  const ledger = createAttemptToolLedger({ providerRunId: 'provider-1' });
  ledger.append(
    [{ id: 'tool-1', name: 'write_file', input: { file_path: 'a.js' } }],
    [{ toolCallId: 'tool-1', ok: true, result: { written: true } }],
    3,
  );
  assert.equal(ledger.events.length, 1);
  assert.equal(ledger.events[0].type, 'tool_pair');
  assert.equal(ledger.events[0].result.toolCallId, 'tool-1');
});

test('create-run accounting owns cumulative usage, cost, and transcript projection', () => {
  const progress = [];
  const ledger = [];
  const accounting = createRunAccounting({
    sid: 'run-usage', opts: {}, emitProgress: (event) => progress.push(event),
    getModel: () => 'model-a', getProvider: () => ({ type: 'provider-a' }),
    dependencies: {
      appendRuntimeEvent: (event) => ledger.push(['runtime', event]),
      bestEffortTelemetry: (_name, operation) => operation(),
      recordModelUsage: (row) => { ledger.push(['usage', row]); return { id: 7, cost_source: 'test' }; },
      runMetrics: { recordUsage() {} },
      usageUtil: {
        contextOccupancy: () => 3,
        costFor: () => 0.5,
        normalizeUsage: (usage) => ({ normalized: usage.input }),
        resolveContextCapacity: () => ({ tokens: 100, source: 'test', verified: true }),
        usageSnapshot: (input) => input,
      },
    },
  });
  accounting.recordTurn({
    usage: { input: 3, output: 4 },
    raw: { usage: { input: 3, output: 4, stopReason: 'end' } },
    usageProvided: true,
  }, 2);
  assert.deepEqual(accounting.snapshot(), {
    inputTokens: 3, outputTokens: 4, costUsd: 0.5, costKnown: true,
    lastRawUsage: { input: 3, output: 4 },
  });
  assert.deepEqual(accounting.transcriptUsageFields(), {
    tokens: { input: 3, output: 4, cost_usd: 0.5 },
    usage: { normalized: 3 },
    cost: 0.5,
  });
  assert.equal(progress.some((event) => event.type === 'usage'), true);
  assert.equal(ledger.some(([kind]) => kind === 'usage'), true);
});

test('create-run accounting assigns execution identities, preserves attribution, and revises provider replays', () => {
  const rows = [];
  const progress = [];
  const dependencies = {
    appendRuntimeEvent() {},
    bestEffortTelemetry: (_name, operation) => operation(),
    recordModelUsage: (row) => { rows.push(row); return { id: rows.length }; },
    runMetrics: { recordUsage() {} },
    usageUtil: {
      contextOccupancy: () => 0,
      costFor: (usage) => usage.cost,
      normalizeUsage: (usage, attribution) => ({ ...usage, ...attribution }),
      resolveContextCapacity: () => ({ tokens: 100, source: 'test', verified: true }),
      usageSnapshot: (input) => input,
    },
  };
  const first = createRunAccounting({
    sid: 'stable-session',
    opts: {
      runId: 'run-one', currentMessageId: 'message-1', originPromptId: 'origin-1',
      parentAgentRunId: 'parent-1', reasoningEffort: 'high', model: 'requested-model',
      provider: { type: 'requested-provider', apiKey: 'do-not-persist', configure() {} },
    },
    emitProgress: (event) => progress.push(event), getModel: () => 'configured-model',
    getProvider: () => ({ type: 'configured-provider' }), dependencies,
  });
  const second = createRunAccounting({
    sid: 'stable-session', opts: {}, emitProgress() {}, getModel: () => 'configured-model',
    getProvider: () => ({ type: 'configured-provider' }), dependencies,
  });
  first.recordTurn({
    model: 'served-model', provider: { type: 'served-provider' },
    usage: { input: 3, output: 4, cost: 0.5 }, raw: { usage: { input: 3, output: 4, cost: 0.5, responseId: 'response-1' } },
    usageFinal: false, usageProvided: true,
  }, 0);
  second.recordTurn({
    usage: { input: 1, output: 2, cost: 0.25 }, raw: { usage: { input: 1, output: 2, cost: 0.25 } }, usageProvided: true,
  }, 0);
  first.recordTurn({
    model: 'served-model', provider: { type: 'served-provider' },
    usage: { input: 3, output: 4, cost: 0.5 }, raw: { usage: { input: 3, output: 4, cost: 0.5, responseId: 'response-1' } },
    usageProvided: true,
  }, 0);
  first.recordTurn({
    model: 'served-model', provider: { type: 'served-provider' },
    usage: { input: 5, output: 6, cost: 0.75 }, raw: { usage: { input: 5, output: 6, cost: 0.75, responseId: 'response-1' } },
    usageProvided: true,
  }, 0);
  first.recordTurn({ usage: { input: 0, output: 0, cost: null }, raw: { usage: { input: 0, output: 0, cost: null } }, usageProvided: true }, 1);
  first.recordTurn({ usageProvided: false }, 2);

  assert.equal(rows.length, 5);
  assert.notEqual(rows[0].requestId, rows[1].requestId);
  assert.equal(rows[0].requestId, rows[2].requestId);
  assert.equal(rows[0].requestId, rows[3].requestId);
  assert.match(rows[0].requestId, /^run-one:turn:0:sequence:0:provider:served-provider:response-1$/);
  assert.equal(rows[0].modelId, 'served-model');
  assert.equal(rows[0].providerType, 'served-provider');
  assert.equal(rows[0].metadata.originPromptId, 'origin-1');
  assert.equal(rows[0].metadata.agentRunId, 'run-one');
  assert.equal(rows[0].metadata.parentAgentRunId, 'parent-1');
  assert.equal(rows[0].metadata.requestedModel, 'requested-model');
  assert.equal(rows[0].metadata.requestedProvider, 'requested-provider');
  assert.equal(rows[0].metadata.appliedEffort, 'high');
  assert.equal(rows[0].executionId, 'run-one');
  assert.equal(rows[0].originPromptId, 'origin-1');
  assert.equal(rows[0].agentRunId, 'run-one');
  assert.equal(rows[0].parentAgentRunId, 'parent-1');
  assert.equal(rows[0].requestedModelId, 'requested-model');
  assert.equal(rows[0].usageFinal, false);
  assert.doesNotMatch(JSON.stringify(rows[0].metadata), /do-not-persist|configure|apiKey/);
  const usageEvent = progress.find((event) => event.type === 'usage');
  assert.equal(usageEvent.usage.model, 'served-model');
  assert.equal(usageEvent.usage.provider, 'served-provider');
  assert.deepEqual(first.snapshot(), {
    inputTokens: 5, outputTokens: 6, costUsd: 0.75, costKnown: false,
    lastRawUsage: { input: 0, output: 0, cost: null },
  });
  assert.equal(progress.some((event) => event.type === 'model_call_usage_missing'), true);
});

test('create-run accounting scopes replays by provider and replaces missing provisional usage', () => {
  const rows = [];
  const accounting = createRunAccounting({
    sid: 'stable-session', opts: { _journalRunId: 'journal-run' }, emitProgress() {},
    getModel: () => 'configured-model', getProvider: () => ({ type: 'configured-provider' }),
    dependencies: {
      appendRuntimeEvent() {}, bestEffortTelemetry: (_name, operation) => operation(),
      recordModelUsage: (row) => { rows.push(row); return { id: rows.length }; }, runMetrics: { recordUsage() {} },
      usageUtil: {
        contextOccupancy: () => 0, costFor: (usage) => usage.cost,
        normalizeUsage: (usage, attribution) => ({ ...usage, ...attribution }),
        resolveContextCapacity: () => ({ tokens: 100, source: 'test', verified: true }), usageSnapshot: (input) => input,
      },
    },
  });
  accounting.recordTurn({ provider: 'provider-a', responseId: 'shared-id', usageProvided: false }, 0);
  accounting.recordTurn({ provider: 'provider-a', responseId: 'shared-id', usageProvided: false }, 0);
  assert.equal(accounting.snapshot().costKnown, false);
  accounting.recordTurn({
    model: 'final-model', provider: 'provider-a', responseId: 'shared-id', usageFinal: true,
    usage: { input: 2, output: 3, cost: 0.25 }, raw: { usage: { input: 2, output: 3, cost: 0.25, responseId: 'shared-id' } }, usageProvided: true,
  }, 0);
  accounting.recordTurn({
    model: 'other-model', provider: 'provider-b', responseId: 'shared-id',
    usage: { input: 1, output: 1, cost: 0.1 }, raw: { usage: { input: 1, output: 1, cost: 0.1, responseId: 'shared-id' } }, usageProvided: true,
  }, 1);
  assert.deepEqual(accounting.snapshot(), {
    inputTokens: 3, outputTokens: 4, costUsd: 0.35, costKnown: true,
    lastRawUsage: { input: 1, output: 1, cost: 0.1 },
  });
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].requestId, rows[1].requestId);
  assert.equal(rows[0].usageFinal, true);
  assert.equal(accounting.transcriptUsageFields().usage.model, 'other-model');
  assert.equal(accounting.transcriptUsageFields().usage.provider, 'provider-b');
});

test('create-run accounting uses served identity for capacity and preserves explicit, inferred, and unknown finality', () => {
  const rows = [];
  const capacityCalls = [];
  const progress = [];
  const accounting = createRunAccounting({
    sid: 'capacity-session', opts: {}, emitProgress: (event) => progress.push(event),
    getModel: () => 'configured-model', getProvider: () => ({ type: 'configured-provider' }),
    dependencies: {
      appendRuntimeEvent() {}, bestEffortTelemetry: (_name, operation) => operation(),
      recordModelUsage: (row) => { rows.push(row); return { id: rows.length }; }, runMetrics: { recordUsage() {} },
      usageUtil: {
        contextOccupancy: (_usage, identity) => identity, costFor: () => 0,
        normalizeUsage: (usage, identity) => ({ ...usage, ...identity }),
        resolveContextCapacity: (identity) => { capacityCalls.push(identity); return { tokens: 200, source: 'served', verified: true }; },
        usageSnapshot: (input) => input,
      },
    },
  });
  const usage = { input: 1, output: 1 };
  accounting.recordTurn({ model: 'model-b', provider: 'provider-b', usage, raw: { usage }, usageFinal: false, usageProvided: true }, 0);
  accounting.recordTurn({ model: 'model-c', provider: 'provider-c', usage, raw: { usage }, status: 'finished', usageProvided: true }, 1);
  accounting.recordTurn({ model: 'model-d', provider: 'provider-d', usage, raw: { usage }, usageProvided: true }, 2);
  assert.equal(rows[0].usageFinal, false);
  assert.equal(rows[1].usageFinal, true);
  assert.equal(rows[2].usageFinal, null);
  assert.equal(capacityCalls[0].model, 'model-b');
  assert.equal(capacityCalls[0].provider, 'provider-b');
  assert.deepEqual(accounting.contextOccupancy(), { model: 'model-d', provider: 'provider-d' });
  const firstUsageEvent = progress.find((event) => event.type === 'usage');
  assert.equal(firstUsageEvent.usage.model, 'model-b');
  assert.equal(firstUsageEvent.usage.provider, 'provider-b');
});

test('finalize-run classifies terminal attempt truth without inventing completion', () => {
  const normal = classifyAttemptTermination({ loopOutcome: {}, streamErrors: [] });
  assert.deepEqual(normal, { stopKind: 'no_tool_answer', waitState: null, attemptError: null });

  const waiting = classifyAttemptTermination({
    loopOutcome: {}, streamErrors: [], streamWaitState: { kind: 'approval', requestId: 'p-1' },
  });
  assert.equal(waiting.stopKind, 'waiting_approval');
  assert.equal(waiting.waitState.requestId, 'p-1');

  const providerFailure = classifyAttemptTermination({
    loopOutcome: {}, streamStatus: 'error', streamErrors: ['provider unavailable'],
    streamProviderError: { channelCode: 'provider_unavailable', retryable: true, userMessage: 'Try later' },
  });
  assert.equal(providerFailure.stopKind, 'provider_error');
  assert.equal(providerFailure.attemptError.code, 'provider_unavailable');
  assert.equal(providerFailure.attemptError.retryable, true);

  const capped = classifyAttemptTermination({
    loopOutcome: { stopReason: 'max_turns', followUpBlocked: { remainingWork: ['verify'] } },
    streamErrors: [],
  });
  assert.equal(capped.stopKind, 'resource_cap');
  assert.match(capped.attemptError.message, /verify/);

  const cancelled = classifyAttemptTermination({
    loopOutcome: { stopReason: 'MEMDA_CANCELLED' }, streamErrors: ['Cancelled'],
  });
  assert.equal(cancelled.stopKind, 'user_interrupt');
  assert.equal(cancelled.attemptError.code, 'MEMDA_CANCELLED');
});

test('finalize-run commits an explicit finalization patch to plain owned state', async () => {
  const state = {
    streamStatus: 'finished',
    finalOutput: '',
    lastAssistantText: '',
    finalAnswerAuthor: 'none',
    finalAnswerDelivered: false,
    finalAnswerHarnessAppended: false,
    finalAnswerHarnessReason: null,
    finalAnswerSolicited: false,
  };
  const finalize = createLegacyFinalizer({
    state,
    context: { service: 'legacy-projection' },
    phase: async (ctx) => {
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(ctx))) {
        assert.equal(descriptor.get, undefined);
        assert.equal(descriptor.set, undefined);
      }
      ctx.finalOutput = 'verified result';
      ctx.finalAnswerAuthor = 'model';
      ctx.finalAnswerDelivered = true;
      return { success: true };
    },
  });
  assert.deepEqual(await finalize(), { success: true });
  assert.equal(state.finalOutput, 'verified result');
  assert.equal(state.finalAnswerAuthor, 'model');
  assert.equal(state.finalAnswerDelivered, true);
});

test('apply-sampling-result owns provider facts before follow-up policy', () => {
  const attempts = [];
  const evidence = [];
  const usage = [];
  const ctx = {
    appendAttemptToolFacts: (...args) => attempts.push(args),
    completionReportRequested: true,
    contentToText: (value) => String(value || ''),
    finalAnswerSolicited: false,
    finalOutput: 'prior:',
    lastAssistantText: '',
    llm: { type: 'test-provider' },
    log: [],
    modelId: 'test-model',
    normalizeToolCallEvidence: (_call, result) => ({ ok: result?.ok === true }),
    recordCompletionEvidence: (...args) => evidence.push(args),
    runAccounting: { recordTurn: (turn, turnIndex) => usage.push(['turn', turn, turnIndex]) },
    runBudgetController: { reset() {} },
    streamErrors: [],
    streamHadEdit: false,
    streamModel: '',
    streamProviderError: null,
    streamStatus: 'finished',
    streamStopReason: '',
    streamWaitState: null,
    toolCallHistory: [],
  };
  const result = applySamplingResult(ctx, {
    turnIndex: 2,
    turn: {
      status: 'finished', stopReason: 'end_turn', model: 'sampled-model', provider: 'sampled-provider',
      text: 'answer', usage: { input: 3, output: 4 }, usageProvided: true,
      toolCalls: [], toolResults: [{ result: { noProgressGuard: true, ok: false } }],
      errors: ['warning'], providerError: { type: 'warning' }, hadEdit: true,
    },
  });
  assert.equal(result.finalOutputBeforeTurn, 'prior:');
  assert.equal(ctx.finalOutput, 'prior:answer');
  assert.equal(ctx.finalAnswerSolicited, true);
  assert.equal(usage.length, 1);
  assert.equal(usage[0][0], 'turn');
  assert.equal(ctx.streamHadEdit, true);
  assert.equal(result.noProgressBlocks.length, 1);
  assert.equal(attempts.length, 1);
  assert.equal(evidence.length, 1);
  assert.equal(ctx.log.length, 1);
});

test('completion-audit owner is the single writer for todos and handback audits', () => {
  const planWrites = [];
  const resets = [];
  class Ledger { constructor() { this.entries = []; } }
  const owner = createCompletionAuditOwner({
    enabled: true,
    prompt: 'finish the task',
    runBudgetController: { reset: (name) => resets.push(name) },
    sid: 'run-audit',
    onPlanChanged: (todos) => planWrites.push(todos.map((todo) => ({ ...todo }))),
    dependencies: {
      EvidenceLedger: Ledger,
      auditCompletion: (_requirements, _ledger, { todos }) => ({
        ok: !todos.some((todo) => todo.status !== 'completed'),
        met: [], unproven: [], applicable: true,
      }),
      coverageVerdict: () => ({ unknown: false, missing: [] }),
      extractRequirements: () => [{ id: 'r1', kind: 'content' }],
      isAskCoverageEnabled: () => false,
      isTransientRetryEnabled: () => false,
    },
  });
  owner.updateTodos([{ id: 't1', status: 'pending' }]);
  assert.equal(owner.hasUnfinishedTodos(), true);
  assert.equal(owner.auditHandback('working', true).ok, false);
  owner.updateTodos([{ id: 't1', status: 'completed' }]);
  assert.equal(owner.hasUnfinishedTodos(), false);
  assert.equal(owner.auditHandback('done', true).ok, true);
  assert.equal(planWrites.length, 2);
  assert.deepEqual(resets, ['completionAuditRedrives', 'noProgressRedriveStreak']);
  assert.equal(owner.snapshot().todos[0].status, 'completed');
});

test('action-memory run owns call context, mutation policy, and outcome recording', async () => {
  const recorded = [];
  const owner = await createActionMemoryRun({
    codingIntent: { kind: 'edit' },
    emitProgress() {},
    getModel: () => 'model-a',
    getProvider: () => ({ type: 'provider-a' }),
    opts: {
      actionMemoryWriterClient: null,
      _actionMemoryWriterClient: { enqueueToolOutcome: (event) => recorded.push(event) },
    },
    projectInfo: { type: 'node' },
    prompt: 'change the file',
    resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent' },
    sid: 'run-memory',
    toolCallHistory: [{ name: 'read_file' }],
    withExternalAbort: (promise) => promise,
    dependencies: {
      callName: (call) => call.name,
      createActionMemoryPolicy: () => ({
        mode: 'apply',
        evaluateToolCall: async ({ call }) => ({ call: { ...call, input: { fixed: true } }, decision: 'apply', candidates: [1] }),
      }),
      hasFailedVerificationAttempt: () => false,
      hasVerificationEvidence: () => true,
      knownFailures: () => [],
      recentShellCommands: () => [],
      resolveRepoKey: () => 'repo-key',
      stringifyIntent: () => 'edit',
    },
  });
  const prepared = await owner.prepareToolCall({ name: 'write_file', input: {} });
  assert.deepEqual(prepared.call.input, { fixed: true });
  assert.equal(prepared.candidateCount, 1);
  owner.recordToolOutcome({ tool: 'write_file', input: {}, ok: true });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].context.repo, 'repo-key');
  assert.equal(recorded[0].model.modelId, 'model-a');
});

test('tool catalog runtime constructs one middleware, permission, registry, and compaction boundary', async () => {
  class Middleware { constructor() { this.hooks = []; } use(name) { this.hooks.push(name); } }
  class PermissionService {}
  class AgentCatalog { toolsForAgent(tools) { return tools; } }
  class ToolRegistry { constructor(config) { this.config = config; } }
  class QuestionManager {}
  const runtime = await createToolCatalogRuntime({
    capabilities: {},
    emitProgress() {},
    events: {},
    getTurns: () => 4,
    interactiveRun: false,
    llm: { type: 'fake', chat() {} },
    modelId: 'm1',
    onProgress() {},
    opts: { headless: true, benchmark: true, enableTaskTool: false },
    originalCwd: '/tmp/project',
    prompt: 'do work',
    promptCapabilities: {},
    promptCapabilityHints: {},
    requestedTools: [{ name: 'read_file' }],
    resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent', canDelegate: false },
    screenshotsTaken: [],
    sid: 'run-tools',
    timeout: 1000,
    transcript: {},
    withExternalAbort: (promise) => promise,
    dependencies: {
      AgentCatalog,
      CodingMiddleware: Middleware,
      PermissionService,
      QuestionManager,
      ToolRegistry,
      WAIT_FOR_REPLY: 0,
      boolFlag: () => false,
      buildBlockedToolExecution: (_call, guard) => ({ blocked: true, guard }),
      createCompactionService: () => ({ compact: true }),
      getLocalTools: () => ({}),
      maybePrewarmLocalOllama: async () => {},
      registerBuiltinMiddleware: () => {},
      runAgentLoop: async () => ({ success: true }),
      screenshotTrackerHook: () => () => {},
    },
  });
  assert.equal(runtime.middleware.hooks.includes('tool.after'), true);
  assert.equal(runtime.permissionService instanceof PermissionService, true);
  assert.equal(runtime.toolRegistry instanceof ToolRegistry, true);
  assert.deepEqual(runtime.compactionService, { compact: true });
  assert.deepEqual(await runtime.resolveNoProgressGuard({}, { verdict: 'block' }), {
    blocked: true, guard: { verdict: 'block' },
  });
});

test('run event runtime owns manifest, spine, hooks, controller, and cleanup', async () => {
  const released = [];
  class RuntimeEventWriter { emit() {} }
  class EventSpine {}
  class LifecycleHookBus {}
  class HookRegistry { has() { return false; } }
  class ToolExecutionController { constructor(config) { this.config = config; } }
  const runtime = await createRunEventRuntime({
    agentRunContext: { agentSessionId: 'agent-1', agentKind: 'coding', agentMode: 'coding' },
    emitProgress() {},
    events: {},
    llm: { type: 'fake' },
    messages: [{ role: 'user', content: 'work' }],
    middleware: {},
    modelId: 'm1',
    opts: { hookRegistry: false },
    permissionService: {},
    prompt: 'work',
    promptCapabilities: {},
    releaseRuntimeWorkerPoolLease: async () => released.push('lease'),
    requestedTools: [],
    resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent' },
    sid: 'run-events',
    systemPrompt: 'system',
    toolRegistry: {},
    transcript: { appendPart: async () => {} },
    memdaRuntimeProfile: { profileId: 'coding', persistenceProfile: 'durable', permissionProfile: 'workspace', outputContract: 'answer' },
    withExternalAbort: (promise) => promise,
    dependencies: {
      EventSpine,
      HookRegistry,
      LifecycleHookBus,
      RuntimeEventWriter,
      ToolExecutionController,
      appendPromptManifest: () => {},
      bestEffortTelemetry: (_name, operation) => operation(),
      boolFlag: () => true,
      buildCodingPromptManifest: () => ({ promptManifestId: 'p1' }),
      buildContextSnapshot: () => ({ snapshotId: 's1' }),
      createUserHooks: () => null,
      laneProjection: () => () => released.push('lane'),
      progressProjection: () => () => released.push('progress'),
      registerPostEditMiddleware: () => ({ shutdown: true }),
      shutdownPostEditMiddleware: async () => released.push('middleware'),
    },
  });
  assert.equal(runtime.promptManifest.promptManifestId, 'p1');
  assert.equal(runtime.contextSnapshot.snapshotId, 's1');
  assert.equal(runtime.toolExecutionController instanceof ToolExecutionController, true);
  await runtime.releaseResources();
  assert.deepEqual(released.sort(), ['lane', 'lease', 'middleware', 'progress']);
});

test('session prompt preparation owns project, memory, plan, envelope, and initial messages', async () => {
  const prepared = await prepareSessionPrompt({
    artifactCapabilities: [], capabilities: {}, emitProgress() {}, llm: { type: 'fake' },
    modelId: 'm1', opts: {}, prompt: 'continue', promptCapabilityHints: {}, resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent' }, sid: 'run-prompt', taskFileHints: [], transcript: {},
    withExternalAbort: (promise) => promise,
    dependencies: {
      InstructionService: class { resolveProjectInstructions() { return ['instruction']; } },
      buildAgentSystemPrompt: () => ({
        sections: [{ id: 'stable-policy', content: 'stable' }],
        metadata: { knowledgeSnapshots: { projectMemory: { id: 'k1' } } },
      }),
      detectProject: () => ({ type: 'node' }),
      detectRepeatAsk: () => ({ repeatCount: 1 }),
      getBrainOwnerClient: () => null,
      gitRootFor: async () => '/tmp/project',
      hasCapability: () => false,
      hydrateWorkingSet: async () => null,
      isFrontendTask: () => false,
      loadProjectMemory: async () => 'memory',
      loadProjectSkills: () => [],
      loadRequestedSkillInstructions: async (value) => value,
      onOptionalError() {},
      readGoogleAccountRoutingMap: async () => null,
      readKnowledgeSnapshot: () => null,
      readSessionChangedFiles: () => ['a.js'],
      readSessionPlan: () => [{ id: 't1', status: 'pending' }],
      readSessionUserTurns: () => ['continue'],
      recordKnowledgeSnapshot() {},
      recordSessionAnchor: () => '/tmp/project',
      recordSessionUserTurn() {},
      recordSessionWorkspace: () => ['/tmp/project'],
      renderRuntimePromptEnvelope: () => 'rendered system',
      resolvePromptCapabilities: async () => ({ skills: [] }),
    },
  });
  assert.equal(prepared.projectInfo.type, 'node');
  assert.equal(prepared.systemPrompt, 'rendered system');
  assert.equal(prepared.cacheStableSystem, 'stable');
  assert.equal(prepared.sessionPlan[0].id, 't1');
  assert.equal(prepared.repeatAskCount, 1);
  assert.deepEqual(prepared.messages, [{ role: 'user', content: 'continue' }]);
});

// The composition root injects the GitHub selected-account reader as ONE optional
// dependency and the prompt loop hands it the TRUSTED per-turn identity — `opts.ctmSessionId` /
// `opts.parentAgentSessionId`, never the Memda conversation id (`sid`) and never a caller-supplied
// `sessionId`. The snapshot then rides the per-turn runtime context.
test('session prompt preparation passes the trusted identity to the github reader and threads its snapshot', async () => {
  const calls = [];
  let seenRuntimeContext = null;
  const prepared = await prepareSessionPrompt({
    artifactCapabilities: [], capabilities: {}, emitProgress() {}, llm: { type: 'fake' },
    modelId: 'm1',
    opts: { ctmSessionId: 'CTM0TRUSTED', parentAgentSessionId: 'PARENT0TRUSTED', sessionId: 'conversation-id-must-not-be-used' },
    prompt: 'continue', promptCapabilityHints: {}, resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent' }, sid: 'memda-conversation-sid', taskFileHints: [], transcript: {},
    withExternalAbort: (promise) => promise,
    dependencies: {
      InstructionService: class { resolveProjectInstructions() { return []; } },
      buildAgentSystemPrompt: (input) => {
        seenRuntimeContext = input.runtimeContext;
        return {
          sections: [{ id: 'stable-policy', content: 'stable' }],
          metadata: { knowledgeSnapshots: { projectMemory: null } },
        };
      },
      detectProject: () => ({ type: 'node' }),
      detectRepeatAsk: () => ({ repeatCount: 0 }),
      getBrainOwnerClient: () => null,
      gitRootFor: async () => '/tmp/project',
      hasCapability: () => false,
      hydrateWorkingSet: async () => null,
      isFrontendTask: () => false,
      loadProjectMemory: async () => '',
      loadProjectSkills: () => [],
      loadRequestedSkillInstructions: async (value) => value,
      onOptionalError() {},
      resolveGithubAccountContext,
      readGithubPromptContext: async (identity) => {
        calls.push(identity);
        return { state: 'selected', selected: { accountId: 'A0', login: 'octocat' }, mcp: { state: 'available', available: true } };
      },
      readGoogleAccountRoutingMap: async () => null,
      readKnowledgeSnapshot: () => null,
      readSessionChangedFiles: () => [],
      readSessionPlan: () => [],
      readSessionUserTurns: () => ['continue'],
      recordKnowledgeSnapshot() {},
      recordSessionAnchor: () => '/tmp/project',
      recordSessionUserTurn() {},
      recordSessionWorkspace: () => ['/tmp/project'],
      renderRuntimePromptEnvelope: () => 'rendered system',
      resolvePromptCapabilities: async () => ({ skills: [] }),
    },
  });

  assert.equal(prepared.systemPrompt, 'rendered system');
  assert.equal(calls.length, 1, 'the reader runs once per turn');
  assert.deepEqual(calls[0], { parentAgentSessionId: 'PARENT0TRUSTED', ctmSessionId: 'CTM0TRUSTED' });
  assert.equal(calls[0].sid, undefined, 'the conversation id is never handed over as caller identity');
  assert.equal(seenRuntimeContext.githubAccountContext.state, 'selected');
  assert.equal(seenRuntimeContext.githubAccountContext.selected.login, 'octocat');
});

test('an absent github reader dependency leaves the prompt exactly as before, and a throwing one is fixed', async () => {
  const deps = (overrides) => ({
    InstructionService: class { resolveProjectInstructions() { return []; } },
    buildAgentSystemPrompt: (input) => ({
      runtimeContextKeys: Object.keys(input.runtimeContext),
      sections: [{ id: 'stable-policy', content: 'stable' }],
      metadata: { knowledgeSnapshots: { projectMemory: null } },
    }),
    detectProject: () => ({ type: 'node' }),
    detectRepeatAsk: () => ({ repeatCount: 0 }),
    getBrainOwnerClient: () => null,
    gitRootFor: async () => '/tmp/project',
    hasCapability: () => false,
    hydrateWorkingSet: async () => null,
    isFrontendTask: () => false,
    loadProjectMemory: async () => '',
    loadProjectSkills: () => [],
    loadRequestedSkillInstructions: async (value) => value,
    onOptionalError() {},
    resolveGithubAccountContext,
    readGoogleAccountRoutingMap: async () => null,
    readKnowledgeSnapshot: () => null,
    readSessionChangedFiles: () => [],
    readSessionPlan: () => [],
    readSessionUserTurns: () => [],
    recordKnowledgeSnapshot() {},
    recordSessionAnchor: () => '/tmp/project',
    recordSessionUserTurn() {},
    recordSessionWorkspace: () => ['/tmp/project'],
    renderRuntimePromptEnvelope: () => 'rendered system',
    resolvePromptCapabilities: async () => ({ skills: [] }),
    ...overrides,
  });
  const base = {
    artifactCapabilities: [], capabilities: {}, emitProgress() {}, llm: { type: 'fake' },
    modelId: 'm1', opts: {}, prompt: 'continue', promptCapabilityHints: {}, resolvedCwd: '/tmp/project',
    runtimeMode: { id: 'agent' }, sid: 'sid', taskFileHints: [], transcript: {},
    withExternalAbort: (promise) => promise,
  };

  const withoutReader = await prepareSessionPrompt({ ...base, dependencies: deps({}) });
  assert.equal(withoutReader.systemPrompt, 'rendered system');

  const throwing = await prepareSessionPrompt({
    ...base,
    dependencies: deps({
      readGithubPromptContext: async () => { throw new Error('raw /private/SENTINEL path'); },
    }),
  });
  assert.equal(throwing.systemPrompt, 'rendered system', 'a snapshot failure must not break prompt assembly');
});

test('model runtime preparation owns provider, tools, transcript, metrics, and attachments', async () => {
  class RunMetrics { flush() { return { ok: true }; } }
  const prepared = await prepareModelRuntime({
    emitProgress() {}, emittedEvents: [], events: {}, explicitProvider: true, explicitProviderPin: true,
    log: [], model: 'm1', opts: { attachments: [] }, prompt: 'work', provider: { type: 'fake' },
    releaseRuntimeWorkerPoolLease: async () => {}, sid: 'run-model', tools: [{ name: 'read_file' }],
    dependencies: {
      RunMetrics,
      captureChangedFilesBaseline: async () => new Set(),
      createCodingTranscript: () => ({ ensureSession() {}, appendUserMessage() {} }),
      emitAgentRunContextWarnings() {},
      extractConcreteRequestedArtifactPaths: () => [],
      extractTaskFileHints: () => [],
      filterToolsForRuntimeMode: (items) => items,
      getToolsForMode: () => [],
      isPathSafeRelative: () => true,
      parsePromptCapabilityHints: () => ({}),
      providerSupportsToolCalls: () => true,
      realpathBestEffort: async (value) => value,
      resolveCodingCapabilities: () => ({}),
      resolveModelId: (value) => value,
      resolveRuntimeMode: () => ({ id: 'agent' }),
      resolveMemdaRuntimeProfile: () => ({ context: { agentKind: 'coding', agentMode: 'coding' }, warnings: [] }),
      routeArtifactCapabilities: () => [],
      safeTelemetry: () => null,
    },
  });
  assert.equal(prepared.modelId, 'm1');
  assert.equal(prepared.llm.type, 'fake');
  assert.equal(prepared.requestedTools[0].name, 'read_file');
  assert.equal(prepared.runtimeMode.id, 'agent');
  assert.equal(typeof prepared.flushRunMetrics, 'function');
});

test('retry runtime owns budgets, failed-turn evidence, terminal state, and deadline wrap-up', async () => {
  const progress = [];
  const transcriptParts = [];
  const attemptFacts = [];
  const completionEvidence = [];
  const settled = [];
  class RequestInvariantCircuitBreaker {}
  const runtime = createRetryRuntime({
    deadlineWrapupReserveMs: 250,
    emitProgress: (event) => progress.push(event),
    interactiveRun: false,
    log: [],
    opts: { mode: 'executing' },
    processor: {
      settleDeferredProviderAttempt: async (turn, receipt) => {
        settled.push([turn, receipt]);
        return true;
      },
    },
    resolvedCwd: '/tmp/project',
    sid: 'run-retry',
    transcript: { appendPart: async (part) => transcriptParts.push(part) },
    dependencies: {
      RequestInvariantCircuitBreaker,
      appendAttemptToolFacts: (...args) => attemptFacts.push(args),
      assertToolPairing() {},
      bestEffortTelemetry: (_name, operation) => operation(),
      contentToText: (value) => String(value || ''),
      normalizeToolCallEvidence: (_call, result) => ({ ok: result?.ok === true }),
      recordCompletionEvidence: (...args) => completionEvidence.push(args),
      resolveOuterRetryBudgets: () => ({ stepMax: 2, runMax: 4 }),
      summarizeFailedTurnForRetry: () => 'failed attempt summary',
    },
  });
  const ctx = {
    deadlineWrapupRequested: false,
    llm: { type: 'fake' },
    messages: [{ role: 'user', content: 'work' }],
    modelId: 'm1',
    streamErrors: [],
    streamHadEdit: false,
    streamProviderError: null,
    streamStatus: 'finished',
    toolCallHistory: [],
  };
  const turn = {
    sessionId: 'run-retry', turnId: 'turn-1', messageId: 'message-1',
    assistantMessage: { role: 'assistant', content: 'partial answer' },
    toolCalls: [{ name: 'write_file', input: { file_path: 'a.js' } }],
    toolResults: [{ name: 'write_file', result: { ok: true } }],
    text: 'partial answer', hadEdit: true, provider: 'fake', model: 'm1',
  };
  runtime.recordFailedTurnEvidence(ctx, turn, 1);
  runtime.recordFailedTurnEvidence(ctx, turn, 1);
  assert.equal(ctx.streamHadEdit, true);
  assert.equal(attemptFacts.length, 1);
  assert.equal(completionEvidence.length, 1);
  assert.equal(runtime.retryState.recordedFailedTurnIds.size, 1);

  const providerError = runtime.providerTurnError({
    ...turn,
    errors: ['provider unavailable'],
    providerError: { code: 'AI_PROVIDER_ERROR', status: 503, channelName: 'ProviderError' },
  });
  runtime.stopForTurnError(ctx, providerError, 'retry_budget_exhausted');
  assert.equal(ctx.streamStatus, 'error');
  assert.equal(ctx.streamErrors[0], 'provider unavailable');
  assert.equal(runtime.snapshot().streamFailureKind, 'retry_budget_exhausted');

  assert.equal(runtime.requestDeadlineWrapup(ctx, 2, 100), true);
  assert.equal(runtime.requestDeadlineWrapup(ctx, 2, 50), false);
  assert.equal(ctx.deadlineWrapupRequested, false, 'the active step keeps its timer-eligible snapshot');
  assert.equal(runtime.snapshot().deadlineWrapupRequested, true, 'the next phase sees the durable one-shot flag');
  assert.match(ctx.messages.at(-1).content, /hard run deadline/i);
  await runtime.scheduleStepRetry(providerError, {
    turnIndex: 2, message: 'retrying', channel: 'connection', attempt: 1,
  });
  assert.equal(settled.length, 1);
  assert.equal(transcriptParts.length, 1);
  assert.equal(progress.some((event) => event.type === 'retry'), true);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(runtime.snapshot()))) {
    assert.equal(descriptor.get, undefined);
    assert.equal(descriptor.set, undefined);
  }
});

test('run-loop owner contains engine execution and normalizes typed cancellation', () => {
  const errors = [];
  const outcome = normalizeCancelledLoopOutcome({
    error: new Error('aborted by test'),
    execution: { applyLegacyCompletionPolicy: false },
    externalSignal: { aborted: true, reason: Object.assign(new Error('user stopped'), { code: 'MEMDA_CANCELLED' }) },
    streamErrors: errors,
  });
  assert.deepEqual(outcome, {
    handled: true,
    patch: { streamStatus: 'error', streamStopReason: 'MEMDA_CANCELLED' },
    outcome: { turnsExecuted: 0, stopReason: 'MEMDA_CANCELLED', lastResult: null },
  });
  assert.deepEqual(errors, ['user stopped']);
  assert.equal(typeof executeRunLoop, 'function');

  const rootSource = fs.readFileSync(path.resolve(__dirname, '..', 'coding-orchestrator.js'), 'utf8');
  const start = rootSource.indexOf('async function runAgentLoopInternal(');
  const end = rootSource.indexOf('\nasync function runAgentLoop(', start);
  const rootBody = rootSource.slice(start, end);
  assert.match(rootBody, /executeRunLoop\s*\(/);
  assert.doesNotMatch(rootBody, /new StreamProcessor\s*\(/);
  assert.doesNotMatch(rootBody, /turnEngine\.runLoop\s*\(/);
  assert.doesNotMatch(rootBody, /finalizeRunExchange\s*\(/);

  const ownerSource = fs.readFileSync(path.resolve(__dirname, '..', 'coding', 'loop', 'execute-run-loop.js'), 'utf8');
  assert.match(ownerSource, /new StreamProcessor\s*\(/);
  assert.match(ownerSource, /turnEngine\.runLoop\s*\(/);
  assert.match(ownerSource, /finalizeRunExchange\s*\(/);
});

test('a type-routed difficulty-router rebuild stamps llm.providerId from the row getProviderRuntimeConfig used, never null', async () => {
  class RunMetrics { flush() { return { ok: true }; } }
  const prepared = await prepareModelRuntime({
    emitProgress() {}, emittedEvents: [], events: {}, explicitProvider: false, explicitProviderPin: false,
    log: [], model: 'm1', opts: { attachments: [], routerModels: { fast: {}, hard: {} } },
    prompt: 'work', provider: { type: 'fake' },
    releaseRuntimeWorkerPoolLease: async () => {}, sid: 'run-model-routed', tools: [{ name: 'read_file' }],
    dependencies: {
      RunMetrics,
      captureChangedFilesBaseline: async () => new Set(),
      codingProviderModelCircuit: () => null,
      createCodingTranscript: () => ({ ensureSession() {}, appendUserMessage() {} }),
      createLlmClient: (type) => ({ type }),
      decideRoute: () => ({
        model: { provider: 'openai', model: 'gpt-5.5' }, difficulty: 'hard', routedTo: 'openai', reasons: [],
      }),
      emitAgentRunContextWarnings() {},
      extractConcreteRequestedArtifactPaths: () => [],
      extractTaskFileHints: () => [],
      filterToolsForRuntimeMode: (items) => items,
      getProviderRuntimeConfig: () => ({}),
      getProviderRuntimeRow: () => ({ id: 'openai-portkey-x', type: 'openai' }),
      getToolsForMode: () => [],
      isPathSafeRelative: () => true,
      parsePromptCapabilityHints: () => ({}),
      providerSupportsToolCalls: () => true,
      realpathBestEffort: async (value) => value,
      resolveCodingCapabilities: () => ({}),
      resolveModelId: (value) => value,
      resolveRuntimeMode: () => ({ id: 'agent' }),
      resolveMemdaRuntimeProfile: () => ({ context: { agentKind: 'coding', agentMode: 'coding' }, warnings: [] }),
      routeArtifactCapabilities: () => [],
      safeTelemetry: () => null,
    },
  });
  assert.equal(prepared.llm.providerId, 'openai-portkey-x');
  assert.equal(prepared.llm.providerType, 'openai');
});
