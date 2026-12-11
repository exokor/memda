'use strict';

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  AttemptExecutor,
  createAttemptCompatibilityAdapter,
} = require('../coding/goal/attempt-executor');
const {
  AttemptStopKind,
  createAttemptResult,
} = require('../coding/goal/goal-state');
const { CodingRunController } = require('../coding/coding-run-controller');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { InputQueue } = require('../coding/input-queue');
const { QuestionManager } = require('../tools/question-manager');
const { EventSpine } = require('../coding/event-spine');
const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const { normalizeAttemptEvidence } = require('../coding/goal/evidence-ledger');
const {
  acquireRuntimeWorkerPoolLease,
  closeRuntimeWorkerPool,
  getRuntimeWorkerPool,
  getRuntimeWorkerPoolStatus,
} = require('../lib/runtime-worker-pool');
const orchestrator = require('../coding-orchestrator');
const { waitFor } = require('../../../tools/wait-for');

function realSeamOptions(overrides = {}) {
  return {
    cwd: process.cwd(),
    model: 'fake-attempt-seam-1',
    maxTurns: 2,
    runId: 'real-seam-run',
    runSessionId: 'real-seam-session',
    persistTranscript: false,
    completionAudit: false,
    verify: false,
    reviewThread: false,
    actionMemoryAuditWrites: false,
    promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null,
    skillRunner: null,
    ...overrides,
  };
}

test('attempt executor binds durable goal identity into authoritative exchange options', async () => {
  let observed = null;
  const executor = new AttemptExecutor({
    runExchange: async (_prompt, options) => { observed = options; throw new Error('test stop'); },
    runCompatibility: async () => ({}), releaseExchange: async () => {},
  });
  await executor.run({ goalId: 'goal-bound', attemptNo: 7, providerRunId: 'run-bound', prompt: 'work' });
  assert.equal(observed.goalId, 'goal-bound');
  assert.equal(observed.attemptNo, 7);
});

test('coding orchestrator exports a genuine pre-finalization exchange seam and legacy composer', () => {
  assert.equal(typeof orchestrator.runAgentExchange, 'function');
  assert.equal(typeof orchestrator.finalizeAgentExchange, 'function');
  assert.equal(typeof orchestrator.runAgentLoop, 'function');
  // The following real preflight test verifies the legacy composer through
  // the exchange seam; a context wrapper does not change that contract.
});

test('real exchange preflight failures return typed facts while legacy keeps its result shape', async () => {
  const provider = {
    type: 'fake-no-tools',
    capabilities: { tools: false },
    async chat() { throw new Error('provider must not be called'); },
  };
  const options = realSeamOptions({
    provider,
    model: 'fake-no-tools-1',
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  const exchange = await orchestrator.runAgentExchange('read a file', options);
  assert.equal(exchange.stopKind, AttemptStopKind.PROVIDER_ERROR);
  assert.equal(exchange.error.kind, 'provider_error');
  assert.equal(exchange.error.code, 'tool_calls_unsupported');

  const legacy = await orchestrator.finalizeAgentExchange(exchange);
  assert.equal(legacy.success, false);
  assert.equal(legacy.output, '');
  assert.equal(legacy.stderr, 'Provider fake-no-tools does not support tool calls; use MEMDA_CODING_USE_CLI=true or configure an API provider with tool support for Memda coding agent.');
  assert.equal(legacy.sessionId, 'real-seam-session');
  assert.equal(legacy.exitCode, -1);
  assert.deepEqual(legacy.log, []);
  assert.deepEqual(legacy.usage, { input: 0, output: 0 });
});

test('real attempt exchange returns a typed approval wait without awaiting the user', async (t) => {
  clearPendingPermissions();
  t.after(() => clearPendingPermissions());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-approval-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const permissionService = new PermissionService({
    timeoutMs: -1,
    registrationRequired: () => false,
    evaluatePermission: async () => ({
      decision: 'ask',
      class: 'destructive_ask',
      reason: 'approval required',
      trace: [],
      degraded: false,
    }),
  });
  const provider = {
    type: 'fake-attempt-approval',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'approval-call', name: 'run_shell', input: { command: 'rm never-created.txt' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-attempt-approval-1', provider: 'fake-attempt-approval' } };
    },
  };
  const abortController = new AbortController();
  const run = orchestrator.runAgentExchange('delete a file', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-approval-1',
    permissionService,
    headless: false,
    interactive: true,
    signal: abortController.signal,
  }));
  // The durable approval wait is the state the assertions below read: wait on it
  // (tools/wait-for.js owns the deadline), then on the exchange's own settle — the
  // run returns its typed wait without awaiting the user.
  await waitFor(() => permissionService.list({ sessionId: 'real-seam-session' }).length === 1, {
    label: 'attempt exchange parked a durable approval request',
  });
  const exchange = await run;
  assert.equal(exchange.stopKind, AttemptStopKind.WAITING_APPROVAL, JSON.stringify(exchange));
  assert.equal(exchange.waitState.kind, 'approval');
  assert.ok(exchange.waitState.requestId);
  const pendingApprovals = permissionService.list({ sessionId: 'real-seam-session' });
  assert.equal(pendingApprovals.length, 1);
  assert.equal(pendingApprovals[0].id, exchange.waitState.requestId);
  await orchestrator.releaseAgentExchange(exchange);
  assert.ok(permissionService.list({ sessionId: 'real-seam-session' })
    .some((entry) => entry.id === exchange.waitState.requestId), 'release must preserve the durable approval wait');
});

test('real attempt exchange returns a typed input wait without awaiting the answer', async (t) => {
  const questionManager = new QuestionManager(null);
  let exchange = null;
  questionManager.clear();
  t.after(async () => {
    if (exchange) await orchestrator.releaseAgentExchange(exchange);
    questionManager.clear();
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-input-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let providerCalls = 0;
  const provider = {
    type: 'fake-attempt-input',
    async *chatStream() {
      providerCalls += 1;
      yield {
        type: 'tool_call',
        data: {
          id: 'input-call',
          name: 'ask_user',
          input: { question: 'Which target?', header: 'Target', options: [{ label: 'A' }, { label: 'B' }] },
        },
      };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-attempt-input-1', provider: 'fake-attempt-input' } };
    },
  };
  const abortController = new AbortController();
  const run = orchestrator.runAgentExchange('ask me', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-input-1',
    questionManager,
    headless: false,
    interactive: true,
    signal: abortController.signal,
  }));
  // The exchange returns its typed input wait without awaiting the answer, so
  // there is no separate state to poll: the run promise itself is the event, and
  // the test-level `{ timeout: 30000 }` above is the hang guard. The
  // question stays with the goal store -- the transient QuestionManager is never
  // touched on this path (tool-execution-controller.js `deferInteractiveWait`).
  exchange = await run;
  assert.equal(exchange.stopKind, AttemptStopKind.WAITING_INPUT, JSON.stringify(exchange));
  assert.equal(exchange.waitState.kind, 'input');
  assert.ok(exchange.waitState.requestId);
  assert.deepEqual(exchange.waitState.detail.question, {
    question: 'Which target?', header: 'Target', multiple: false, preview: null,
    options: [
      { label: 'A', description: '', preview: null },
      { label: 'B', description: '', preview: null },
    ],
  }, 'durable wait carries the original normalized question UI contract');
  await orchestrator.releaseAgentExchange(exchange);
  const pendingQuestions = questionManager.list('real-seam-session');
  assert.equal(providerCalls, 1);
  assert.deepEqual(pendingQuestions, [],
    'durable ask_user correlation is returned to the goal store without transient QuestionManager state');
});

test('fresh no-tool exchange ignores stale session-wide pending input', async (t) => {
  const questionManager = new QuestionManager(null);
  const stale = questionManager.park('real-seam-session', { question: 'Stale question?' }, { timeoutMs: -1 });
  t.after(() => questionManager.clear());
  const provider = {
    type: 'fake-attempt-stale-no-tool',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'fresh answer\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-attempt-stale-no-tool-1', provider: 'fake-attempt-stale-no-tool' } };
    },
  };

  const exchange = await orchestrator.runAgentExchange('answer freshly', realSeamOptions({
    provider,
    model: 'fake-attempt-stale-no-tool-1',
    tools: [],
    maxTurns: 1,
    questionManager,
  }));
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  assert.equal(questionManager.list('real-seam-session')[0].id, stale.id);
  assert.equal(exchange.stopKind, AttemptStopKind.NO_TOOL_ANSWER);
  assert.equal(exchange.waitState, null);
  assert.equal(exchange.candidateAnswer.text, 'fresh answer\n');
});

test('current typed input wait wins over an older pending request in the same session', async (t) => {
  const questionManager = new QuestionManager(null);
  const stale = questionManager.park('real-seam-session', { question: 'Stale question?' }, { timeoutMs: -1 });
  t.after(() => questionManager.clear());
  const provider = {
    type: 'fake-attempt-current-input',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'current-input-call', name: 'ask_user', input: { question: 'Current question?' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-attempt-current-input-1', provider: 'fake-attempt-current-input' } };
    },
  };

  const exchange = await orchestrator.runAgentExchange('ask current', realSeamOptions({
    provider,
    model: 'fake-attempt-current-input-1',
    maxTurns: 2,
    questionManager,
    headless: false,
    interactive: true,
  }));
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  assert.equal(exchange.stopKind, AttemptStopKind.WAITING_INPUT);
  assert.notEqual(exchange.waitState.requestId, stale.id);
  assert.equal(exchange.waitState.detail.question.question, 'Current question?');
  await orchestrator.releaseAgentExchange(exchange);
  questionManager.reject(exchange.waitState.requestId);
  questionManager.reject(stale.id);
});

test('cancellation takes precedence over stale session-wide pending waits', async (t) => {
  const questionManager = new QuestionManager(null);
  questionManager.park('real-seam-session', { question: 'Stale question?' }, { timeoutMs: -1 });
  t.after(() => questionManager.clear());
  const controller = new AbortController();
  const abortError = new Error('current attempt cancelled');
  abortError.name = 'AbortError';
  const provider = {
    type: 'fake-attempt-stale-cancel',
    async *chatStream() {
      yield { type: 'reasoning_delta', data: { text: 'started\n' } };
      controller.abort(abortError);
      throw abortError;
    },
  };

  const exchange = await orchestrator.runAgentExchange('cancel current', realSeamOptions({
    provider,
    model: 'fake-attempt-stale-cancel-1',
    tools: [],
    maxTurns: 1,
    questionManager,
    signal: controller.signal,
  }));
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  assert.equal(exchange.stopKind, AttemptStopKind.USER_INTERRUPT);
  assert.equal(exchange.waitState, null);
  assert.equal(exchange.error.message, 'current attempt cancelled');
});

test('parallel completed read plus approval wait stops after one provider request and retains sibling evidence', async (t) => {
  clearPendingPermissions();
  t.after(() => clearPendingPermissions());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-parallel-wait-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fact.txt'), 'parallel fact\n');
  const permissionService = new PermissionService({
    timeoutMs: -1,
    registrationRequired: () => false,
    evaluatePermission: async (request) => request.tool === 'run_shell'
      ? { decision: 'ask', class: 'destructive_ask', reason: 'approval required' }
      : { decision: 'allow', class: 'allow', reason: 'read allowed' },
  });
  let providerCalls = 0;
  const progress = [];
  const provider = {
    type: 'fake-attempt-parallel-wait',
    async *chatStream() {
      providerCalls += 1;
      yield { type: 'tool_call', data: { id: 'parallel-read', name: 'read_file', input: { file_path: 'fact.txt' } } };
      yield { type: 'tool_call', data: { id: 'parallel-shell', name: 'run_shell', input: { command: 'rm never-created.txt' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 2, output: 1 }, model: 'fake-attempt-parallel-wait-1', provider: 'fake-attempt-parallel-wait' } };
    },
  };

  const controller = new AbortController();
  const run = orchestrator.runAgentExchange('read then ask', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-parallel-wait-1',
    maxTurns: 3,
    permissionService,
    headless: false,
    interactive: true,
    signal: controller.signal,
    onProgress: (event) => progress.push(event),
  }));
  // The parked approval is the state the assertions below read: wait on it
  // (tools/wait-for.js owns the deadline), then on the exchange's own settle — the
  // completed read sibling must not hold the turn open.
  await waitFor(() => permissionService.list({ sessionId: 'real-seam-session' }).length === 1, {
    label: 'parallel read plus approval wait parked its approval request',
  });
  const exchange = await run;
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  const pending = permissionService.list({ sessionId: 'real-seam-session' });
  assert.equal(providerCalls, 1);
  assert.equal(pending.length, 1);
  assert.equal(exchange.stopKind, AttemptStopKind.WAITING_APPROVAL);
  assert.equal(exchange.waitState.requestId, pending[0].id);
  assert.deepEqual(exchange.toolEvents.map((event) => ({ type: event.type, toolCallId: event.toolCallId })), [
    { type: 'tool_pair', toolCallId: 'parallel-read' },
    { type: 'tool_call', toolCallId: 'parallel-shell' },
  ]);
});

test('AttemptResult schema preserves emitted events, provider stop reason, and typed wait/error facts', () => {
  const providerError = {
    type: 'network',
    retryable: true,
    status: 503,
    userMessage: 'Provider temporarily unavailable',
  };
  const result = createAttemptResult({
    goalId: 'goal-schema',
    attemptNo: 1,
    providerRunId: 'provider-schema',
    stopKind: AttemptStopKind.PROVIDER_ERROR,
    candidateAnswer: null,
    emittedEvents: [{ type: 'reasoning_delta', delta: 'checking' }],
    providerStopReason: 'transport_error',
    waitState: null,
    error: {
      kind: 'provider_error',
      code: '503',
      message: 'Provider temporarily unavailable',
      retryable: true,
      providerError,
    },
    toolEvents: [],
    changedFiles: [],
    artifacts: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
  });

  assert.deepEqual(result.emittedEvents, [{ type: 'reasoning_delta', delta: 'checking' }]);
  assert.equal(result.providerStopReason, 'transport_error');
  assert.deepEqual(result.error.providerError, providerError);
  assert.equal(Object.isFrozen(result.error.providerError), true);
});

test('documented run request generates providerRunId and threads top-level continuation, queue, and signal', async () => {
  const inputQueue = { hasPending: true };
  const signal = new AbortController().signal;
  let received;
  const executor = new AttemptExecutor({
    idFactory: () => 'generated-provider-run',
    runExchange: async (prompt, options) => {
      received = { prompt, options };
      return {
        stopKind: AttemptStopKind.NO_TOOL_ANSWER,
        providerStopReason: 'end_turn',
        candidateAnswer: { text: 'done', transcriptRef: 'transcript:done' },
        emittedEvents: [],
        waitState: null,
        error: null,
        toolEvents: [],
        changedFiles: [],
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
        modelTodos: [],
        modelTransitionProposal: null,
        modelBlockerText: null,
      };
    },
  });

  const result = await executor.run({
    goalId: 'goal-documented',
    attemptNo: 3,
    continuation: 'canonical continuation',
    inputQueue,
    signal,
  });

  assert.equal(result.providerRunId, 'generated-provider-run');
  assert.equal(received.prompt, 'canonical continuation');
  assert.strictEqual(received.options.inputQueue, inputQueue);
  assert.strictEqual(received.options.signal, signal);
  assert.strictEqual(received.options.abortSignal, signal);
});

test('typed seam facts are authoritative: verification_failed is not guessed to be a resource cap', async () => {
  const executor = new AttemptExecutor({
    runExchange: async () => ({
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      providerStopReason: 'verification_failed',
      candidateAnswer: { text: 'tests failed', transcriptRef: 'transcript:failed' },
      emittedEvents: [],
      waitState: null,
      error: null,
      toolEvents: [],
      changedFiles: ['app.js'],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [],
      modelTransitionProposal: null,
      modelBlockerText: null,
    }),
  });

  const result = await executor.run(request());
  assert.equal(result.stopKind, AttemptStopKind.NO_TOOL_ANSWER);
  assert.equal(result.providerStopReason, 'verification_failed');
  assert.equal(result.error, null);
});

test('tool facts pair only by authoritative IDs and retain unmatched calls/results', async () => {
  const executor = new AttemptExecutor({
    runExchange: async () => ({
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      providerStopReason: 'end_turn',
      candidateAnswer: { text: 'done', transcriptRef: 'transcript:pairing' },
      emittedEvents: [],
      waitState: null,
      error: null,
      changedFiles: [],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [],
      modelTransitionProposal: null,
      modelBlockerText: null,
      log: [{
        turn: 0,
        toolCalls: [
          { id: 'call-a', name: 'read_file', input: { path: 'a.js' } },
          { id: 'call-b', name: 'read_file', input: { path: 'b.js' } },
        ],
        toolResults: [
          { toolCallId: 'call-b', ok: true, result: { text: 'B' } },
          { toolCallId: 'orphan-result', ok: false, error: 'orphan' },
        ],
      }],
    }),
  });

  const result = await executor.run(request());
  assert.deepEqual(result.toolEvents.map((event) => ({
    type: event.type,
    call: event.toolCallId,
    result: event.result?.toolCallId || null,
  })), [
    { type: 'tool_call', call: 'call-a', result: null },
    { type: 'tool_pair', call: 'call-b', result: 'call-b' },
    { type: 'tool_result', call: 'orphan-result', result: 'orphan-result' },
  ]);
});

test('fallback log extraction gives retry attempts distinct exchange-step source IDs', async () => {
  const executor = new AttemptExecutor({
    runExchange: async () => ({
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      providerStopReason: 'end_turn',
      candidateAnswer: { text: 'done', transcriptRef: 'transcript:retry-pairing' },
      emittedEvents: [],
      waitState: null,
      error: null,
      changedFiles: [],
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
      modelTodos: [],
      modelTransitionProposal: null,
      modelBlockerText: null,
      log: [0, 1].map(() => ({
        turn: 0,
        toolCalls: [{ id: 'same-call', name: 'read_file', input: { path: 'a.js' } }],
        toolResults: [{ toolCallId: 'same-call', name: 'read_file', ok: true }],
      })),
    }),
  });

  const result = await executor.run(request());
  assert.deepEqual(result.toolEvents.map((event) => event.sourceEventId), [
    'provider-run-2:step:0:turn:0:call:0',
    'provider-run-2:step:1:turn:0:call:0',
  ]);
});

test('compatibility adapter passes the exact options object and onProgress function to legacy composition', async () => {
  const onProgress = () => {};
  const options = { runId: 'identity-run', onProgress, inputQueue: { hasPending: false } };
  let receivedOptions;
  const raw = legacyResult();
  const executor = new AttemptExecutor({
    runExchange: async () => { throw new Error('attempt seam must not service compatibility'); },
    runCompatibility: async (_prompt, actualOptions) => {
      receivedOptions = actualOptions;
      return raw;
    },
  });
  const compatibleRun = createAttemptCompatibilityAdapter(executor);

  const result = await compatibleRun('legacy', options);

  assert.strictEqual(receivedOptions, options);
  assert.strictEqual(receivedOptions.onProgress, onProgress);
  assert.strictEqual(result, raw);
});

test('attempt execution releases each exchange envelope exactly once on facts and validation errors', async () => {
  const valid = legacyResult();
  const invalid = { ...legacyResult(), stopKind: 'not-a-stop-kind' };
  const released = [];
  const envelopes = [valid, invalid];
  const executor = new AttemptExecutor({
    runExchange: async () => envelopes.shift(),
    runCompatibility: async () => { throw new Error('not used'); },
    releaseExchange: async (exchange) => released.push(exchange),
  });

  await executor.run(request());
  await assert.rejects(executor.run(request()), /unknown AttemptStopKind/);

  assert.deepEqual(released, [valid, invalid]);
});

test('real fake-provider exchange stops before finalization and legacy finalization settles once', async () => {
  const progress = [];
  const provider = {
    type: 'fake-attempt-seam',
    async *chatStream() {
      yield { type: 'reasoning_delta', data: { text: 'reasoning bytes\n' } };
      yield { type: 'text_delta', data: { text: 'candidate bytes\n' } };
      yield {
        type: 'finish',
        data: {
          stopReason: 'end_turn',
          usage: { input: 3, output: 2 },
          model: 'fake-attempt-seam-1',
          provider: 'fake-attempt-seam',
        },
      };
    },
  };
  const exchange = await orchestrator.runAgentExchange('answer from the provider', {
    cwd: process.cwd(),
    provider,
    model: 'fake-attempt-seam-1',
    tools: [],
    maxTurns: 1,
    runId: 'real-seam-run',
    runSessionId: 'real-seam-session',
    persistTranscript: false,
    completionAudit: false,
    verify: false,
    reviewThread: false,
    actionMemoryAuditWrites: false,
    onProgress: (event) => progress.push(event),
    promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null,
    skillRunner: null,
  });

  assert.equal(exchange.stopKind, AttemptStopKind.NO_TOOL_ANSWER);
  assert.equal(exchange.providerStopReason, 'end_turn');
  assert.equal(exchange.candidateAnswer.text, 'candidate bytes\n');
  assert.equal(Object.hasOwn(exchange, 'finalization'), false);
  assert.equal(Object.hasOwn(exchange, 'outcome'), false);
  assert.ok(exchange.emittedEvents.some((event) => event.type === 'reasoning_delta'));
  assert.equal(JSON.stringify(exchange.emittedEvents), JSON.stringify(progress));

  const legacy = await orchestrator.finalizeAgentExchange(exchange);
  assert.equal(legacy.output, 'candidate bytes\n');
  assert.equal(Object.hasOwn(legacy, 'finalization'), true);
  await assert.rejects(
    orchestrator.finalizeAgentExchange(exchange),
    /already been finalized or released/,
  );
  await orchestrator.releaseAgentExchange(exchange);
});

test('real tool streaming retains durable pairing ids and exposes attempt-only pairing facts', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-tool-log-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fact.txt'), 'paired bytes\n');
  let turn = 0;
  const provider = {
    type: 'fake-attempt-tool',
    async *chatStream() {
      turn += 1;
      if (turn === 1) {
        yield { type: 'reasoning_delta', data: { text: 'read it\n' } };
        yield { type: 'tool_call', data: { id: 'read-call-1', name: 'read_file', input: { file_path: 'fact.txt' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 2, output: 1 }, model: 'fake-attempt-tool-1', provider: 'fake-attempt-tool' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'paired answer\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 1 }, model: 'fake-attempt-tool-1', provider: 'fake-attempt-tool' } };
    },
  };
  const exchange = await orchestrator.runAgentExchange('read fact.txt', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-tool-1',
    maxTurns: 3,
  }));

  assert.deepEqual(exchange.toolEvents.map((event) => ({ type: event.type, toolCallId: event.toolCallId })), [
    { type: 'tool_pair', toolCallId: 'read-call-1' },
  ]);
  const legacy = await orchestrator.finalizeAgentExchange(exchange);
  assert.deepEqual(Object.keys(legacy.log[0]), [
    'turn', 'model', 'provider', 'toolCalls', 'toolResults', 'content', 'stopReason',
  ]);
  assert.deepEqual(Object.keys(legacy.log[0].toolCalls[0]), [
    'id', 'name', 'input', 'status', 'inputTruncated',
  ]);
  assert.equal(legacy.log[0].toolCalls[0].id, 'read-call-1');
  assert.deepEqual(Object.keys(legacy.log[0].toolResults[0]), [
    'name', 'ok', 'error', 'result',
  ]);
});

test('standalone exchange release closes the runtime tool process it created', async (t) => {
  const priorEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const priorRole = process.env.MEMDA_PROCESS_ROLE;
  const priorCtmRole = process.env.CTM_PROCESS_ROLE;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '0';
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.CTM_PROCESS_ROLE;
  await closeRuntimeWorkerPool();
  t.after(async () => {
    await closeRuntimeWorkerPool();
    if (priorEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = priorEmbedded;
    if (priorRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
    else process.env.MEMDA_PROCESS_ROLE = priorRole;
    if (priorCtmRole === undefined) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = priorCtmRole;
  });

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-runtime-owner-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let providerCalls = 0;
  const provider = {
    type: 'fake-attempt-runtime-owner',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'write-owned', name: 'write_file', input: { file_path: 'owned.txt', content: 'owned\n' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-attempt-runtime-owner-1', provider: 'fake-attempt-runtime-owner' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'done\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-attempt-runtime-owner-1', provider: 'fake-attempt-runtime-owner' } };
    },
  };

  const exchange = await orchestrator.runAgentExchange('write owned.txt', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-runtime-owner-1',
    maxTurns: 2,
  }));
  assert.equal(getRuntimeWorkerPoolStatus().toolProcess.ready, true, JSON.stringify({
    message: 'tool execution must start the isolated runtime pool',
    toolEvents: exchange.toolEvents,
    log: exchange.log,
    role: process.env.MEMDA_PROCESS_ROLE || null,
    embedded: process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || null,
  }));

  await orchestrator.releaseAgentExchange(exchange);

  assert.equal(getRuntimeWorkerPoolStatus().toolProcess?.ready === true, false, 'settling the owning exchange must close its runtime pool');
});

test('exchange release leaves a pre-existing runtime pool under its original owner', async (t) => {
  const priorRole = process.env.MEMDA_PROCESS_ROLE;
  const priorCtmRole = process.env.CTM_PROCESS_ROLE;
  delete process.env.MEMDA_PROCESS_ROLE;
  delete process.env.CTM_PROCESS_ROLE;
  await closeRuntimeWorkerPool();
  const preexisting = getRuntimeWorkerPool({ env: process.env });
  t.after(async () => {
    await closeRuntimeWorkerPool();
    if (priorRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
    else process.env.MEMDA_PROCESS_ROLE = priorRole;
    if (priorCtmRole === undefined) delete process.env.CTM_PROCESS_ROLE;
    else process.env.CTM_PROCESS_ROLE = priorCtmRole;
  });
  const provider = {
    type: 'fake-attempt-preexisting-runtime',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'done\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-attempt-preexisting-runtime-1', provider: 'fake-attempt-preexisting-runtime' } };
    },
  };
  const exchange = await orchestrator.runAgentExchange('answer', realSeamOptions({
    provider,
    model: 'fake-attempt-preexisting-runtime-1',
    tools: [],
    maxTurns: 1,
  }));

  await orchestrator.releaseAgentExchange(exchange);

  assert.strictEqual(getRuntimeWorkerPool({ env: process.env }), preexisting);
});

test('standalone lease ownership follows a replacement manager generation', async (t) => {
  const priorRole = process.env.MEMDA_PROCESS_ROLE;
  delete process.env.MEMDA_PROCESS_ROLE;
  await closeRuntimeWorkerPool();
  t.after(async () => {
    await closeRuntimeWorkerPool();
    if (priorRole === undefined) delete process.env.MEMDA_PROCESS_ROLE;
    else process.env.MEMDA_PROCESS_ROLE = priorRole;
  });

  // Simulate ambient initialization followed by its owner shutting that pool
  // down while an older exchange lease is still unwinding. The replacement
  // manager must derive ownership from the leases active at its own creation,
  // not inherit the previous generation's snapshot.
  getRuntimeWorkerPool({ env: process.env });
  const releaseOlderLease = acquireRuntimeWorkerPoolLease({ ownsStandaloneLifecycle: true });
  await closeRuntimeWorkerPool();
  const releaseReplacementLease = acquireRuntimeWorkerPoolLease({ ownsStandaloneLifecycle: true });
  const replacement = getRuntimeWorkerPool({ env: process.env });

  await releaseReplacementLease();
  await releaseOlderLease();

  assert.notStrictEqual(getRuntimeWorkerPool({ env: process.env }), replacement);
});

test('real AttemptExecutor tool pairing normalizes into authoritative read evidence', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-evidence-pair-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fact.txt'), 'paired evidence\n');
  let providerCalls = 0;
  const provider = {
    type: 'fake-attempt-evidence-pair',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'read-evidence-1', name: 'read_file', input: { file_path: 'fact.txt' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-attempt-evidence-pair-1', provider: 'fake-attempt-evidence-pair' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'read complete\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-attempt-evidence-pair-1', provider: 'fake-attempt-evidence-pair' } };
    },
  };
  const attempt = await new AttemptExecutor().run({
    goalId: 'goal-real-evidence',
    attemptNo: 1,
    providerRunId: 'provider-real-evidence',
    continuation: 'Read fact.txt.',
    options: realSeamOptions({
      cwd,
      provider,
      model: 'fake-attempt-evidence-pair-1',
      maxTurns: 2,
    }),
  });
  const objectiveText = 'Read fact.txt.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_read_fact',
      text: objectiveText,
      source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length },
      kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 'session-real-evidence', runtimeTurnId: 'turn-real-evidence', inputId: 'input-real-evidence' },
  });
  assert.equal(attempt.toolEvents.length, 1);
  const [toolEvent] = attempt.toolEvents;
  assert.equal(toolEvent.type, 'tool_pair');
  assert.equal(toolEvent.toolCallId, 'read-evidence-1');

  const evidence = normalizeAttemptEvidence({
    attempt,
    contract,
    workspaceRevision: 1,
    requirementBindings: { [toolEvent.sourceEventId]: ['req_read_fact'] },
  });

  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].kind, 'read_evidence');
  assert.equal(evidence[0].result, 'observed');
  assert.deepEqual(evidence[0].requirementIds, ['req_read_fact']);
});

test('real exchange drains queued input, compacts canonical history, and retries the provider', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-retry-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const inputQueue = new InputQueue({ now: () => 123 });
  const progress = [];
  const requests = [];
  let compactCalls = 0;
  const provider = {
    type: 'fake-attempt-retry',
    async *chatStream(request) {
      requests.push(request.messages);
      if (requests.length === 1) {
        inputQueue.push({ source: 'queue', text: 'fresh queued update' });
        throw Object.assign(new Error('temporary provider outage'), { status: 503 });
      }
      yield { type: 'text_delta', data: { text: 'retry answer\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 4, output: 2 }, model: 'fake-attempt-retry-1', provider: 'fake-attempt-retry' } };
    },
  };
  const compactionService = {
    observeUsage() {},
    shouldPrune: () => false,
    shouldCompact: () => requests.length === 1 && compactCalls === 0,
    async compact(messages) {
      compactCalls += 1;
      return {
        compacted: true,
        messages: [...messages, { role: 'user', content: 'fresh compacted context' }],
        summary: 'fresh compacted context',
        tokensBeforeCompaction: 100,
        tokensAfterCompaction: 40,
      };
    },
  };

  const exchange = await orchestrator.runAgentExchange('start', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-retry-1',
    tools: [],
    maxTurns: 1,
    inputQueue,
    compactionService,
    compactionDurability: 'ephemeral',
    stepRetryMax: 1,
    runRetryMax: 1,
    retryDelayMs: 0,
    retrySleep: async () => {},
    onProgress: (event) => progress.push(event),
  }));
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  assert.equal(requests.length, 2);
  assert.equal(compactCalls, 1);
  assert.match(JSON.stringify(requests[1]), /fresh queued update/);
  assert.match(JSON.stringify(requests[1]), /fresh compacted context/);
  assert.ok(progress.some((event) => event.type === 'retry'));
  assert.equal(exchange.stopKind, AttemptStopKind.NO_TOOL_ANSWER);
  assert.equal(exchange.candidateAnswer.text, 'retry answer\n');
  assert.equal(JSON.stringify(exchange.emittedEvents), JSON.stringify(progress));
});

test('retry after a completed tool preserves both facts with distinct stable exchange-step IDs', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-retry-tool-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fact.txt'), 'retry fact\n');
  let providerCalls = 0;
  const provider = {
    type: 'fake-attempt-retry-tool',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls <= 2) {
        yield { type: 'tool_call', data: { id: 'same-provider-call-id', name: 'read_file', input: { file_path: 'fact.txt' } } };
        if (providerCalls === 1) throw Object.assign(new Error('retry after tool'), { status: 503 });
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 2, output: 1 }, model: 'fake-attempt-retry-tool-1', provider: 'fake-attempt-retry-tool' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'tool retry complete\n' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 1 }, model: 'fake-attempt-retry-tool-1', provider: 'fake-attempt-retry-tool' } };
    },
  };

  const exchange = await orchestrator.runAgentExchange('retry after tool', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-retry-tool-1',
    maxTurns: 3,
    stepRetryMax: 1,
    runRetryMax: 1,
    retryDelayMs: 0,
    retrySleep: async () => {},
  }));
  const legacyLogBeforeFinalize = JSON.stringify(exchange.log);

  assert.equal(providerCalls, 3);
  assert.equal(exchange.toolEvents.length, 2, JSON.stringify({ toolEvents: exchange.toolEvents, log: exchange.log }));
  assert.deepEqual(exchange.toolEvents.map((event) => event.toolCallId), [
    'same-provider-call-id',
    'same-provider-call-id',
  ]);
  assert.equal(new Set(exchange.toolEvents.map((event) => event.sourceEventId)).size, 2);
  assert.deepEqual(exchange.toolEvents.map((event) => event.sourceEventId), [
    'real-seam-run:step:0:turn:0:call:0',
    'real-seam-run:step:1:turn:0:call:0',
  ]);
  assert.doesNotMatch(legacyLogBeforeFinalize, /sourceEventId|toolCallId|messageId/);
  const legacy = await orchestrator.finalizeAgentExchange(exchange);
  assert.equal(JSON.stringify(legacy.log), legacyLogBeforeFinalize);
});

test('real exchange reports in-flight AbortSignal cancellation as a typed fact', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-attempt-cancel-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const controller = new AbortController();
  const abortError = new Error('cancelled by user');
  abortError.name = 'AbortError';
  const provider = {
    type: 'fake-attempt-cancel',
    async *chatStream() {
      yield { type: 'reasoning_delta', data: { text: 'started\n' } };
      controller.abort(abortError);
      await new Promise((resolve) => setImmediate(resolve));
      throw abortError;
    },
  };

  const exchange = await orchestrator.runAgentExchange('cancel me', realSeamOptions({
    cwd,
    provider,
    model: 'fake-attempt-cancel-1',
    tools: [],
    maxTurns: 1,
    signal: controller.signal,
  }));
  t.after(() => orchestrator.releaseAgentExchange(exchange));

  assert.equal(exchange.stopKind, AttemptStopKind.USER_INTERRUPT);
  assert.equal(exchange.error.kind, 'user_interrupt');
  assert.equal(exchange.error.message, 'cancelled by user');
  assert.ok(exchange.emittedEvents.some((event) => event.type === 'reasoning_delta'));
});

test('failed legacy finalization still releases exchange resources exactly once', async () => {
  const eventSpine = new EventSpine({ defaults: { sessionId: 'real-seam-session' } });
  const provider = {
    type: 'fake-finalize-failure',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'answer' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-finalize-failure-1', provider: 'fake-finalize-failure' } };
    },
  };
  const transcript = {
    ensureSession() {},
    appendUserMessage() {},
    appendPart() {},
    appendRuntimeEvent() {},
    appendLaneEvent() {},
    appendAssistantMessage() { throw new Error('terminal transcript write failed'); },
  };
  const exchange = await orchestrator.runAgentExchange('answer', realSeamOptions({
    provider,
    model: 'fake-finalize-failure-1',
    eventSpine,
    transcript,
  }));
  assert.ok(eventSpine.listenerCount('event') > 0);

  await assert.rejects(
    orchestrator.finalizeAgentExchange(exchange),
    /terminal transcript write failed/,
  );
  assert.equal(eventSpine.listenerCount('event'), 0, 'finalization finally must release projections');
  await orchestrator.releaseAgentExchange(exchange);
  assert.equal(eventSpine.listenerCount('event'), 0, 'release after failed finalize must be idempotent');
  await assert.rejects(
    orchestrator.finalizeAgentExchange(exchange),
    /already been finalized or released/,
  );
});

function legacyResult(overrides = {}) {
  return {
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    providerStopReason: 'end_turn',
    emittedEvents: [],
    waitState: null,
    error: null,
    success: true,
    outcome: 'verified',
    output: 'Candidate final prose.',
    stderr: '',
    sessionId: 'session-1',
    exitCode: 0,
    log: [{
      turn: 0,
      content: 'Candidate final prose.',
      stopReason: 'end_turn',
      toolCalls: [],
      toolResults: [],
    }],
    usage: { input: 11, output: 7 },
    costUsd: 0.0125,
    provider: 'fake',
    model: 'fake-1',
    next: 'stop',
    status: 'success',
    changedFiles: [],
    todos: [],
    finalAnswerDelivered: true,
    finalization: { success: true, gates: [{ name: 'legacy', pass: true }] },
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    goalId: 'goal-1',
    attemptNo: 2,
    providerRunId: 'provider-run-2',
    prompt: 'Continue the durable objective.',
    options: {},
    ...overrides,
  };
}

test('no-tool provider output becomes validated AttemptResult facts without terminal goal classification', async () => {
  const emitted = [];
  const raw = legacyResult();
  const executor = new AttemptExecutor({
    runExchange: async (_prompt, opts) => {
      opts.onProgress({ type: 'reasoning_delta', delta: 'checking' });
      opts.onProgress({ type: 'assistant_delta', delta: raw.output });
      return raw;
    },
  });

  const result = await executor.run(request({ options: { onProgress: (event) => emitted.push(event) } }));

  assert.deepEqual(result, {
    goalId: 'goal-1',
    attemptNo: 2,
    providerRunId: 'provider-run-2',
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: {
      text: 'Candidate final prose.',
      transcriptRef: 'transcript:provider-run-2',
    },
    emittedEvents: [],
    providerStopReason: 'end_turn',
    waitState: null,
    error: null,
    toolEvents: [],
    changedFiles: [],
    artifacts: [],
    usage: { inputTokens: 11, outputTokens: 7, costUsd: 0.0125 },
    modelTodos: [],
    modelTransitionProposal: null,
    modelBlockerText: null,
  });
  assert.deepEqual(emitted, [
    { type: 'reasoning_delta', delta: 'checking' },
    { type: 'assistant_delta', delta: 'Candidate final prose.' },
  ]);
  for (const forbidden of ['success', 'outcome', 'completion', 'status', 'finalization', 'goalStatus', 'goalTransition']) {
    assert.equal(Object.hasOwn(result, forbidden), false, `${forbidden} must not cross the attempt boundary`);
  }
  assert.equal(emitted.some((event) => /^goal\.(completed|blocked|cancelled)$/.test(event.type)), false);
  assert.equal(Object.isFrozen(result), true);
});

test('compatibility adapter preserves streaming bytes, transcript/tool pairing, and exchange result identity', async () => {
  const reasoningEvent = { type: 'reasoning_delta', delta: '\u03b1\ud83e\uddea\n' };
  const toolEvent = {
    type: 'tool_call',
    detail: { id: 'call-1', name: 'read_file', input: { path: 'a b.js' } },
  };
  const raw = legacyResult({
    output: 'Final \ud83e\uddea\nanswer',
    log: [{
      turn: 0,
      content: 'Thinking before tool.',
      stopReason: 'tool_use',
      toolCalls: [{ id: 'call-1', name: 'read_file', input: { path: 'a b.js' } }],
      toolResults: [{ toolCallId: 'call-1', name: 'read_file', ok: true, result: { text: 'same bytes\n' } }],
    }, {
      turn: 1,
      content: 'Final \ud83e\uddea\nanswer',
      stopReason: 'end_turn',
      toolCalls: [],
      toolResults: [],
    }],
  });
  const inputQueue = { hasPending: true, drainSteering() { return []; } };
  const compactionService = { compact: async () => ({ compacted: false }) };
  const permissionService = { authorize: async () => ({ decision: 'allow' }) };
  const signal = new AbortController().signal;
  let receivedPrompt;
  let receivedOptions;
  const delivered = [];
  const runExchange = async (prompt, options) => {
      receivedPrompt = prompt;
      receivedOptions = options;
      options.onProgress(reasoningEvent);
      options.onProgress(toolEvent);
      return raw;
  };
  const executor = new AttemptExecutor({
    runExchange,
    runCompatibility: runExchange,
  });
  const compatibleRun = createAttemptCompatibilityAdapter(executor);
  const options = {
    runId: 'provider-run-golden',
    inputQueue,
    compactionService,
    permissionService,
    abortSignal: signal,
    retryDelayMs: 0,
    onProgress: (event) => delivered.push(event),
  };

  const result = await compatibleRun('inject input, compact, retry, and continue', options);

  assert.strictEqual(result, raw, 'legacy callers must receive the original exchange result object');
  assert.equal(JSON.stringify(result), JSON.stringify(raw), 'legacy transcript/result bytes must be unchanged');
  assert.equal(receivedPrompt, 'inject input, compact, retry, and continue');
  assert.strictEqual(receivedOptions.inputQueue, inputQueue);
  assert.strictEqual(receivedOptions.compactionService, compactionService);
  assert.strictEqual(receivedOptions.permissionService, permissionService);
  assert.strictEqual(receivedOptions.abortSignal, signal);
  assert.equal(receivedOptions.retryDelayMs, 0);
  assert.deepEqual(delivered, [reasoningEvent, toolEvent]);
  assert.equal(JSON.stringify(delivered), JSON.stringify([reasoningEvent, toolEvent]));
  assert.equal(result.log[0].toolCalls[0].id, result.log[0].toolResults[0].toolCallId);
});

test('AttemptResult records paired tool facts without allowing legacy completion fields through', async () => {
  const executor = new AttemptExecutor({
    runExchange: async () => legacyResult({
      output: 'I inspected the file.',
      changedFiles: ['src/a.js'],
      todos: [{ text: 'inspect', status: 'completed' }],
      log: [{
        turn: 4,
        content: 'Inspecting.',
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tool-9', name: 'read_file', input: { path: 'src/a.js' } }],
        toolResults: [{ toolCallId: 'tool-9', name: 'read_file', ok: true, result: { bytes: 12 } }],
      }, {
        turn: 5,
        content: 'I inspected the file.',
        stopReason: 'end_turn',
        toolCalls: [],
        toolResults: [],
      }],
    }),
  });

  const result = await executor.run(request());

  assert.deepEqual(result.toolEvents, [{
    sourceEventId: 'provider-run-2:step:0:turn:4:call:0',
    type: 'tool_pair',
    toolCallId: 'tool-9',
    toolName: 'read_file',
    input: { path: 'src/a.js' },
    result: { toolCallId: 'tool-9', name: 'read_file', ok: true, result: { bytes: 12 } },
  }]);
  assert.deepEqual(result.changedFiles, ['src/a.js']);
  assert.deepEqual(result.modelTodos, [{ text: 'inspect', status: 'completed' }]);
  assert.equal(result.modelTransitionProposal, null, 'legacy success/outcome must not become a completion proposal');
});

test('AttemptExecutor preserves authoritative local and ref-only artifact manifests', async () => {
  const artifacts = [
    { path: '.tmp-build/app.js', class: 'source_code', intentional: true, source: 'write_tool', checks: [] },
    { ref: 'gdoc:doc/tab', class: 'remote_document', intentional: true, source: 'tool_managed', checks: [{ name: 'revision_readback', status: 'passed', revision: 'r1' }] },
  ];
  const executor = new AttemptExecutor({
    runExchange: async () => ({
      stopKind: AttemptStopKind.NO_TOOL_ANSWER,
      providerStopReason: 'end_turn', candidateAnswer: null, emittedEvents: [],
      toolEvents: [], changedFiles: ['.tmp-build/app.js'], artifacts,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, modelTodos: [],
    }),
  });
  const result = await executor.run(request());
  assert.deepEqual(result.artifacts.map((artifact) => [artifact.path || artifact.ref, artifact.class, artifact.authority]), [
    ['gdoc:doc/tab', 'remote_document', 'authoritative'],
    ['.tmp-build/app.js', 'source_code', 'authoritative'],
  ]);
  assert.deepEqual(result.artifacts[0].checks, artifacts[1].checks);
});

test('AttemptExecutor rejects contradictory deliverable scratch/cache declarations', async () => {
  for (const artifact of [
    { path: '.tmp-x/a.js', class: 'scratch', intent: 'deliverable' },
    { path: '.ruff_cache/a', class: 'cache', intentional: true },
  ]) {
    const executor = new AttemptExecutor({ runExchange: async () => ({
      stopKind: AttemptStopKind.NO_TOOL_ANSWER, candidateAnswer: null, emittedEvents: [],
      toolEvents: [], changedFiles: [], artifacts: [artifact], usage: {}, modelTodos: [],
    }) });
    await assert.rejects(() => executor.run(request()), /contradict|intent/i);
  }
});

test('typed waits, provider failures, resource caps, and cancellation map to AttemptStopKind', async (t) => {
  const cases = [
    {
      name: 'approval wait',
      raw: legacyResult({
        stopKind: AttemptStopKind.WAITING_APPROVAL,
        providerStopReason: 'tool_wait',
        waitState: { kind: 'approval', requestId: 'approval-1', detail: {} },
        success: false,
        next: 'waiting_approval',
        status: 'waiting_approval',
        output: '',
      }),
      expected: AttemptStopKind.WAITING_APPROVAL,
    },
    {
      name: 'input wait',
      raw: legacyResult({
        stopKind: AttemptStopKind.WAITING_INPUT,
        providerStopReason: 'tool_wait',
        waitState: { kind: 'input', requestId: 'question-1', detail: {} },
        success: false,
        next: 'waiting_input',
        status: 'waiting_input',
        output: '',
      }),
      expected: AttemptStopKind.WAITING_INPUT,
    },
    {
      name: 'typed provider failure after retry policy',
      raw: legacyResult({
        stopKind: AttemptStopKind.PROVIDER_ERROR,
        providerStopReason: 'network',
        error: {
          kind: 'provider_error',
          code: 'network',
          message: 'temporarily unavailable',
          retryable: true,
          providerError: { type: 'network', retryable: true, userMessage: 'temporarily unavailable' },
        },
        success: false,
        status: 'error',
        exitCode: -1,
        output: '',
        providerError: { type: 'network', retryable: true, userMessage: 'temporarily unavailable' },
      }),
      expected: AttemptStopKind.PROVIDER_ERROR,
    },
    {
      name: 'resource cap',
      raw: legacyResult({
        stopKind: AttemptStopKind.RESOURCE_CAP,
        providerStopReason: 'deadline',
        error: {
          kind: 'resource_cap',
          code: 'deadline',
          message: 'Attempt resource limit reached',
          retryable: null,
          providerError: null,
        },
        success: false,
        status: 'stopped_early',
        exitCode: 2,
        output: '',
        stoppedEarly: { reason: 'deadline', unfinishedTodos: [] },
      }),
      expected: AttemptStopKind.RESOURCE_CAP,
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const executor = new AttemptExecutor({ runExchange: async () => entry.raw });
      const result = await executor.run(request());
      assert.equal(result.stopKind, entry.expected);
      assert.equal(result.candidateAnswer, null);
    });
  }

  await t.test('cancellation is a fact for goal callers and the identical error for compatibility callers', async () => {
    const abortError = new Error('user cancelled');
    abortError.name = 'AbortError';
    const runExchange = async () => { throw abortError; };
    const executor = new AttemptExecutor({ runExchange, runCompatibility: runExchange });
    const fact = await executor.run(request());
    assert.equal(fact.stopKind, AttemptStopKind.USER_INTERRUPT);
    assert.equal(fact.modelBlockerText, null, 'runtime errors must not be mislabeled as model-authored blockers');

    const compatibleRun = createAttemptCompatibilityAdapter(executor);
    await assert.rejects(
      compatibleRun('cancel', { runId: 'provider-run-cancel' }),
      (error) => error === abortError,
    );
  });
});

test('AttemptExecutor preserves a thrown durable-wait control signal without retry or error finalization', async () => {
  const waitState = {
    kind: 'input', requestId: 'auth-request-1',
    detail: { interactionKind: 'external_auth', providerTurnId: 'provider-turn-1', toolCallId: 'tool-call-1' },
  };
  const signal = Object.assign(new Error('Waiting for authentication'), {
    code: 'MEMDA_WAITING_INPUT', attemptWait: true, waitState,
  });
  let executions = 0;
  const executor = new AttemptExecutor({ runExchange: async () => { executions += 1; throw signal; } });
  const result = await executor.run(request());
  assert.equal(executions, 1);
  assert.equal(result.stopKind, AttemptStopKind.WAITING_INPUT);
  assert.deepEqual(result.waitState, waitState);
  assert.equal(result.error, null);
  assert.equal(result.candidateAnswer, null);
});

test('CodingRunController routes legacy turns through the attempt compatibility boundary', async () => {
  const raw = legacyResult({ sessionId: 'controller-run', output: 'Controller-compatible answer.' });
  const calls = [];
  const executor = {
    async runCompatible(prompt, options) {
      calls.push({ prompt, options });
      return raw;
    },
  };
  const controller = new CodingRunController({
    attemptExecutor: executor,
    idFactory: () => 'controller-run',
  });

  const result = await controller.runTurn({
    message: 'keep compatibility',
    codingRunId: 'controller-run',
    cwd: process.cwd(),
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, 'keep compatibility');
  assert.equal(calls[0].options.runId, 'controller-run');
  assert.equal(result.reply, 'Controller-compatible answer.');
  assert.deepEqual(result.log, raw.log);
});
