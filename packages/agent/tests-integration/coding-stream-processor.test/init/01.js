'use strict';
const S = require('../state');
const replyTo = require('../parts/01-reply-to');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');









{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/temp-memda-sessions'); S.useTempMemdaSessionsDir = __split_t.useTempMemdaSessionsDir; }

{ const __split_t = require('../../../coding/stream-processor'); S.StreamProcessor = __split_t.StreamProcessor; S.nextStreamEvent = __split_t.nextStreamEvent; }
{ const __split_t = require('../../../coding/run-artifact-registry'); S.snapshotCreatedFileCandidates = __split_t.snapshotCreatedFileCandidates; }
{ const __split_t = require('../../../coding/action-memory-outcome'); S.classifyActionMemoryOutcome = __split_t.classifyActionMemoryOutcome; }
{ const __split_t = require('../../../coding/artifact-store'); S.ArtifactStore = __split_t.ArtifactStore; }
{ const __split_t = require('../../../coding/transcript-writer'); S.CodingTranscript = __split_t.CodingTranscript; }
{ const __split_t = require('../../../coding/workspace-replay'); S.WorkspaceReplay = __split_t.WorkspaceReplay; }
{ const __split_t = require('../../../llm/client'); S.withStreamFallback = __split_t.withStreamFallback; }
{ const __split_t = require('../../../llm/anthropic'); S.createAnthropicProvider = __split_t.createAnthropicProvider; }
{ const __split_t = require('../../../tools/coding-middleware'); S.CodingMiddleware = __split_t.CodingMiddleware; }
{ const __split_t = require('../../../coding/input-queue'); S.InputQueue = __split_t.InputQueue; }
{ const __split_t = require('../../../coding/tool-execution-controller'); S.ToolExecutionController = __split_t.ToolExecutionController; }
{ const __split_t = require('../../../coding/permission-service'); S.PermissionService = __split_t.PermissionService; S.WAIT_FOR_REPLY = __split_t.WAIT_FOR_REPLY; S.clearPendingPermissions = __split_t.clearPendingPermissions; }
{ const __split_t = require('../../../llm/message-guard'); S.assertToolPairing = __split_t.assertToolPairing; }
{ const __split_t = require('../../../lib/runtime-worker-pool'); S.closeRuntimeWorkerPool = __split_t.closeRuntimeWorkerPool; }
{ const __split_t = require('../../../coding/lane-events'); S.EventName = __split_t.EventName; }
S.orchestrator = require('../../../coding-orchestrator');

S.testStorage = S.useTempMemdaSessionsDir();
test.after(async () => {
  await S.closeRuntimeWorkerPool();
});

test('nextStreamEvent uses distinct typed errors for stream idle and request deadline', async (t) => {
  // FAKE: the provider iterator never settles, so only the idle/deadline timer can
  // end the wait; the fake clock fires it exactly, with no real 5 ms budget to outrun.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = {
    next() { return new Promise(() => {}); },
  };
  const idleRejection = assert.rejects(
    S.nextStreamEvent(idle, { timeoutMs: 5, kind: 'idle' }),
    (error) => error.code === 'MEMDA_STREAM_IDLE' && error.timeoutMs === 5,
  );
  const deadlineRejection = assert.rejects(
    S.nextStreamEvent(idle, { timeoutMs: 5, kind: 'deadline' }),
    (error) => error.code === 'MEMDA_REQUEST_DEADLINE' && error.timeoutMs === 5,
  );
  t.mock.timers.tick(5);
  await idleRejection;
  await deadlineRejection;
});

test('nextStreamEvent does not spend a provider deadline before invoking iterator.next', async (t) => {
  // FAKE: the deadline advances only when this test ticks, and the iterator is
  // invoked before control returns, so no part of the budget can be spent before the request.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let invoked = false;
  const iterator = {
    next() {
      invoked = true;
      return new Promise((resolve) => setTimeout(() => resolve({
        done: false,
        value: { type: 'stream_ping' },
      }), 5));
    },
  };

  const pending = S.nextStreamEvent(iterator, {
    timeoutMs: 25,
    kind: 'deadline',
    warningThresholdsMs: [],
  });
  assert.equal(invoked, true, 'the provider request is invoked before the call returns, so the deadline cannot be charged for scheduler lag');

  t.mock.timers.tick(5);
  const result = await pending;
  assert.equal(result.value.type, 'stream_ping');
});

test('scratch provenance snapshots structured writes and static shell outputs before execution', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-artifact-snapshot-'));
  try {
    fs.writeFileSync(path.join(root, 'existing.txt'), 'old');
    assert.deepEqual(await S.snapshotCreatedFileCandidates({
      name: 'write_file', input: { file_path: 'new.txt' },
    }, root), [{ path: path.join(root, 'new.txt'), existedBefore: false }]);
    assert.deepEqual(await S.snapshotCreatedFileCandidates({
      name: 'run_shell', input: { command: 'printf ok > new.txt && printf old > existing.txt' },
    }, root), [
      { path: path.join(root, 'new.txt'), existedBefore: false },
      { path: path.join(root, 'existing.txt'), existedBefore: true },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stream liveness events arrive without becoming assistant transcript content', async () => {
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      capabilities: { streaming: true },
      async *chatStream() {
        yield { type: 'stream_open', data: {} };
        yield { type: 'stream_ping', data: {} };
        yield { type: 'text_delta', data: { text: 'done' } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    },
  });
  const result = await processor.runTurn({
    sessionId: 'liveness-only',
    cwd: '/tmp',
    messages: [{ role: 'user', content: 'work' }],
    tools: [],
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'done');
  assert.equal(result.reasoning, '');
});

test('max_tokens preserves incomplete tool input as evidence without executing it', async () => {
  let executions = 0;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_input_delta', toolCallId: 'truncated-1', name: 'write_file', data: { delta: '{"file_path":"large.txt"' } };
        yield { type: 'finish', data: { stopReason: 'max_tokens' } };
      },
    },
    inStreamTools: false,
    toolExecutor: async () => { executions += 1; return { ok: true }; },
  });

  const result = await processor.runTurn({
    sessionId: 'truncated-input',
    cwd: '/tmp',
    messages: [{ role: 'user', content: 'write it' }],
    tools: [{ name: 'write_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.stopReason, 'max_tokens');
  assert.equal(result.toolCalls[0].status, 'input_incomplete');
  assert.equal(result.toolCalls[0].inputTruncated, true);
  assert.equal(executions, 0);
  assert.equal(result.toolResults.length, 0);
});

test('StreamProcessor stamps the conversation turn anchor on ordinary and runtime parts', async () => {
  const records = [];
  const processor = new S.StreamProcessor({
    provider: { type: 'fake', async *chatStream() {} },
    transcript: {
      appendPart(record) { records.push(record); return record; },
      appendRuntimeEvent(_event, record) { records.push(record); return record; },
    },
    conversationHeadMessageId: 'prompt-anchor',
    now: () => '2026-07-23T10:00:00.000Z',
  });

  await processor._record('session-1', '/tmp/project', 'diagnostic', { message: 'test' });
  await processor._runtimeEvent('session-1', '/tmp/project', {
    type: 'task_failed',
    data: { reason: 'test' },
  });

  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.parentUuid), ['prompt-anchor', 'prompt-anchor']);
});

test('StreamProcessor persists stream deltas, tool calls, results, and finish parts', async () => {
  const records = [];
  const budgetEvents = [];
  const timeoutBudget = {
    pause(key) { budgetEvents.push(['pause', key]); return true; },
    resume(key) { budgetEvents.push(['resume', key]); return true; },
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'reasoning_delta', data: { text: 'checking ' } };
      yield { type: 'text_delta', data: { text: 'I will inspect.' } };
      yield { type: 'tool_call', data: { id: 'tool-1', name: 'read_file', input: { file_path: 'README.md' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 10, output: 4 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async (call, ctx) => {
      assert.strictEqual(ctx.timeoutBudget, timeoutBudget);
      assert.equal(budgetEvents[0]?.[0], 'pause', 'generation ceiling is paused before an in-stream tool starts');
      return { content: `read ${call.input.file_path}` };
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's1',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect readme' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    timeoutBudget,
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'I will inspect.');
  assert.equal(result.reasoning, 'checking ');
  assert.equal(result.toolCalls[0].name, 'read_file');
  assert.equal(result.toolResults[0].result.content, 'read README.md');
  assert.equal(result.next, 'continue');
  assert.ok(budgetEvents.some(([event]) => event === 'resume'), 'generation budget enters provider iteration');
  assert.ok(records.some((row) => row.partType === 'runtime_thread' && row.data.status === 'created'));
  assert.ok(records.some((row) => row.partType === 'runtime_turn' && row.data.status === 'completed'));
  assert.ok(records.some((row) => row.partType === 'runtime_item' && row.data.name === 'assistant_message' && row.data.status === 'completed'));
  assert.ok(records.some((row) => row.partType === 'runtime_item' && row.data.name === 'read_file' && row.data.status === 'completed'));
  assert.deepEqual(records.filter((row) => ['step_start', 'reasoning', 'text', 'tool', 'step_finish'].includes(row.partType)).map((row) => row.partType), [
    'step_start',
    'reasoning',
    'text',
    'tool',
    'tool',
    'tool',
    'step_finish',
  ]);
});

test('StreamProcessor never executes a malformed Anthropic streaming tool block', async () => {
  let toolExecutions = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-malformed', model: 'claude-opus-4-6' } };
              yield {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'bad-tool', name: 'read_file', input: [] },
              };
              yield { type: 'content_block_stop', index: 0 };
              yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
              yield { type: 'message_stop' };
            },
          };
        },
      },
    },
  });
  const processor = new S.StreamProcessor({
    provider,
    model: 'claude-opus-4-6',
    inStreamTools: true,
    toolExecutor: async () => { toolExecutions += 1; return { content: 'must not execute' }; },
  });

  const result = await processor.runTurn({
    sessionId: 'malformed-anthropic-tool',
    cwd: '/tmp',
    messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.status, 'error');
  assert.equal(result.providerError?.type, 'request_invariant');
  assert.equal(toolExecutions, 0);
  assert.equal(result.toolResults.length, 0);
});

test('StreamProcessor executes one valid Anthropic tool after omitting signature-only thinking', async () => {
  let toolExecutions = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-valid-tool', model: 'claude-opus-4-6' } };
              yield {
                type: 'content_block_start', index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              };
              yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque-signature' } };
              yield { type: 'content_block_stop', index: 0 };
              yield {
                type: 'content_block_start', index: 1,
                content_block: { type: 'tool_use', id: 'valid-tool', name: 'read_file', input: {} },
              };
              yield { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"README.md"}' } };
              yield { type: 'content_block_stop', index: 1 };
              yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
              yield { type: 'message_stop' };
            },
          };
        },
      },
    },
  });
  const processor = new S.StreamProcessor({
    provider,
    model: 'claude-opus-4-6',
    inStreamTools: true,
    toolExecutor: async (call) => {
      toolExecutions += 1;
      return { content: `read ${call.input.file_path}` };
    },
  });

  const result = await processor.runTurn({
    sessionId: 'valid-anthropic-tool', cwd: '/tmp', messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.status, 'finished');
  assert.equal(toolExecutions, 1);
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.providerHistory.content, [
    { type: 'tool_use', id: 'valid-tool', name: 'read_file', input: { file_path: 'README.md' } },
  ]);
});

test('StreamProcessor persists raw reasoning provenance and zero-content redaction', async () => {
  const records = [];
  const liveEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'anthropic',
      async *chatStream() {
        yield {
          type: 'reasoning_delta',
          messageId: 'provider-message',
          sectionId: 'raw-section',
          visibility: 'raw',
          data: { text: 'private chain', visibility: 'raw', messageId: 'provider-message', sectionId: 'raw-section' },
        };
        yield {
          type: 'reasoning_state',
          messageId: 'provider-message',
          sectionId: 'redacted-section',
          availability: 'enabled',
          visibility: 'redacted',
          source: 'provider',
          evidence: 'provider_block',
          data: {
            text: '', redacted: true, availability: 'enabled', visibility: 'redacted', source: 'provider',
            evidence: 'provider_block', messageId: 'provider-message', sectionId: 'redacted-section',
          },
        };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    },
    transcript: { appendPart: (record) => records.push(record) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const result = await processor.runTurn({ sessionId: 'reasoning-provenance', cwd: '/tmp', messages: [], reasoningEffort: 'high' });

  const rawRow = records.find((row) => row.partType === 'reasoning' && row.data.visibility === 'raw');
  const redactedRow = records.find((row) => row.partType === 'reasoning_state' && row.data.visibility === 'redacted');
  assert.equal(rawRow.data.sectionId, 'raw-section');
  assert.equal(redactedRow.data.sectionId, 'redacted-section');
  assert.equal(redactedRow.data.text, '');
  assert.equal(redactedRow.data.redacted, true);
  assert.ok(liveEvents.some((event) => event.type === 'reasoning_state' && event.visibility === 'redacted'));
  assert.ok(!records.some((row) => JSON.stringify(row).includes('must-not-leak')));
  assert.deepEqual(result.reasoningVisibilityCounts, { unknown: 1, raw: 1, redacted: 1 });
});

test('StreamProcessor carries provider-native replay state into assistant history', async () => {
  const providerHistory = {
    provider: 'anthropic',
    content: [
      { type: 'thinking', thinking: 'private chain', signature: 'signed-chain' },
      { type: 'text', text: 'answer' },
    ],
  };
  const processor = new S.StreamProcessor({
    provider: {
      type: 'anthropic',
      async *chatStream() {
        yield {
          type: 'reasoning_delta',
          visibility: 'raw',
          data: { text: 'private chain', visibility: 'raw' },
        };
        yield { type: 'text_delta', data: { text: 'answer' } };
        yield {
          type: 'finish',
          data: {
            stopReason: 'end_turn',
            provider: 'anthropic',
            response: { providerHistory, raw: { content: providerHistory.content } },
          },
        };
      },
    },
  });
  const liveEvents = [];
  processor.on('event', (event) => liveEvents.push(event));

  const result = await processor.runTurn({
    sessionId: 'native-provider-history',
    cwd: '/tmp',
    messages: [{ role: 'user', content: 'work' }],
    tools: [],
  });

  assert.equal(result.assistantMessage.content, 'answer');
  assert.deepEqual(result.assistantMessage._memdaProviderHistory, providerHistory);
  assert.doesNotMatch(JSON.stringify(result.events), /signed-chain/);
  assert.doesNotMatch(JSON.stringify(liveEvents), /signed-chain/);
});

test('StreamProcessor emits omitted only at a completed model-step boundary', async () => {
  const records = [];
  const liveEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'answer' } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    },
    transcript: { appendPart: (record) => records.push(record) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const result = await processor.runTurn({ sessionId: 'reasoning-omitted', cwd: '/tmp', messages: [], reasoningEffort: 'medium' });

  const omittedRecord = records.find((row) => row.partType === 'reasoning_state' && row.data.visibility === 'omitted');
  const finishRecord = records.find((row) => row.partType === 'step_finish');
  assert.ok(omittedRecord);
  assert.ok(records.indexOf(omittedRecord) < records.indexOf(finishRecord));
  assert.equal(omittedRecord.data.evidence, 'model_step_finished');
  const omittedLive = liveEvents.find((event) => event.type === 'reasoning_state' && event.visibility === 'omitted');
  const finishLive = liveEvents.find((event) => event.type === 'step_finish');
  assert.ok(omittedLive);
  assert.ok(liveEvents.indexOf(omittedLive) < liveEvents.indexOf(finishLive));
  assert.deepEqual(result.reasoningVisibilityCounts, { unknown: 1, omitted: 1 });
});

test('StreamProcessor pauses the generation ceiling around deferred batch tool execution', async () => {
  const budgetEvents = [];
  const timeoutBudget = {
    pause(key) { budgetEvents.push(['pause', key]); return true; },
    resume(key) { budgetEvents.push(['resume', key]); return true; },
  };
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'batch-tool', name: 'read_file', input: { file_path: 'README.md' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake-1',
    inStreamTools: false,
    toolExecutor: async () => ({ content: 'ok' }),
  });

  const result = await processor.runTurn({
    sessionId: 'batch-time-budget', cwd: '/tmp/repo', messages: [],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }], timeoutBudget,
  });

  assert.equal(result.status, 'finished');
  assert.ok(budgetEvents.some(([event, key]) => event === 'pause' && /^tool-execution:/.test(key)));
  assert.ok(budgetEvents.some(([event, key]) => event === 'resume' && /^tool-execution:/.test(key)));
});

test('permission park releases the execution lock and fences later tool admission', async () => {
  const processor = new S.StreamProcessor({
    provider: { type: 'fake', async *chatStream() {} },
  });
  const state = {
    signal: new AbortController().signal,
    provider: 'fake',
    model: 'fake',
    messageId: 'turn-admission',
    timeoutBudget: { snapshot: () => ({ activeElapsedMs: 10, approvalWaitMs: 0, remainingMs: 90, pauseReasons: ['permission:blocked'], revision: 1 }) },
  };
  const order = [];
  let enterBlocked;
  let beginAsk;
  let resolvePermission;
  const blockedEntered = new Promise((resolve) => { enterBlocked = resolve; });
  const askAllowed = new Promise((resolve) => { beginAsk = resolve; });
  const permissionResolved = new Promise((resolve) => { resolvePermission = resolve; });

  processor._runTool = async function runAdmissionTest(call, currentState, ctx) {
    if (call.id === 'blocked') {
      enterBlocked();
      await askAllowed;
      const callbacks = this._permissionCallbacks(call, currentState, ctx);
      await callbacks.onPermissionAsked({ id: 'perm-blocked', metadata: { toolCallId: call.id } });
      order.push('parked');
      await permissionResolved;
      await callbacks.onPermissionResolved(null, { decision: 'allow', source: 'user' });
      order.push('blocked-executed');
      return;
    }
    order.push('later-executed');
  };

  const ctx = { sessionId: 's-admission', cwd: '/tmp' };
  const blocked = processor._dispatchWithLock({ id: 'blocked', name: 'run_shell', input: {} }, state, ctx);
  await blockedEntered;
  const later = processor._dispatchWithLock({ id: 'later', name: 'run_shell', input: {} }, state, ctx);
  beginAsk();
  while (!order.includes('parked')) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['parked'], 'later tool stays fenced even if it queued for the lock before the ask');

  resolvePermission();
  await Promise.all([blocked, later]);
  assert.deepEqual(order, ['parked', 'blocked-executed', 'later-executed']);
});

test('permission publication carries the canonical intent decision set', async () => {
  const processor = new S.StreamProcessor({
    provider: { type: 'fake', async *chatStream() {} },
  });
  const state = {
    signal: new AbortController().signal,
    provider: 'fake',
    model: 'fake',
    messageId: 'turn-canonical-decisions',
  };
  const events = [];
  processor.on('event', (event) => {
    if (event.type === 'permission_request') events.push(event);
  });

  const callbacks = processor._permissionCallbacks({
    id: 'tool-canonical-decisions',
    name: 'run_shell',
    input: { command: 'custom-command' },
  }, state, { sessionId: 'session-canonical-decisions', cwd: '/tmp' });

  await callbacks.onPermissionAsked({
    id: 'perm-canonical-decisions',
    schemaVersion: 2,
    intent: {
      requestId: 'perm-canonical-decisions',
      approvalOptions: ['allow_once', 'deny'],
    },
    metadata: {
      toolCallId: 'tool-canonical-decisions',
      approvalOptions: [],
    },
  });

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].approvalOptions, ['allow_once', 'deny']);
});

test('permission park transitions from draining to quiescent after an already-started sibling settles', async () => {
  const processor = new S.StreamProcessor({ provider: { type: 'fake', async *chatStream() {} } });
  const state = {
    signal: new AbortController().signal,
    provider: 'fake', model: 'fake', messageId: 'turn-drain',
    timeoutBudget: { snapshot: () => ({ activeElapsedMs: 20, approvalWaitMs: 5, remainingMs: 80, pauseReasons: ['permission:blocked'], revision: 2 }) },
  };
  const phases = [];
  processor.on('event', (event) => {
    if (event.type === 'permission_request') phases.push(event.executionPhase);
  });
  let releaseSibling;
  let siblingStarted;
  let blockedStarted;
  let resolvePermission;
  const siblingRelease = new Promise((resolve) => { releaseSibling = resolve; });
  const siblingReady = new Promise((resolve) => { siblingStarted = resolve; });
  const blockedReady = new Promise((resolve) => { blockedStarted = resolve; });
  const permissionResolved = new Promise((resolve) => { resolvePermission = resolve; });

  processor._runTool = async function runDrainTest(call, currentState, ctx) {
    if (call.id === 'sibling') {
      siblingStarted();
      await siblingRelease;
      return;
    }
    blockedStarted();
    await siblingReady;
    const callbacks = this._permissionCallbacks(call, currentState, ctx);
    await callbacks.onPermissionAsked({ id: 'perm-drain', metadata: { toolCallId: call.id } });
    await permissionResolved;
    await callbacks.onPermissionResolved(null, { decision: 'deny', source: 'user' });
  };

  const ctx = { sessionId: 's-drain', cwd: '/tmp' };
  const sibling = processor._dispatchWithLock({ id: 'sibling', name: 'read_file', input: {} }, state, ctx);
  const blocked = processor._dispatchWithLock({ id: 'blocked', name: 'read_file', input: {} }, state, ctx);
  await blockedReady;
  while (!phases.length) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(phases, ['draining_to_park']);

  releaseSibling();
  await sibling;
  while (phases.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(phases, ['draining_to_park', 'awaiting_permission']);

  resolvePermission();
  await blocked;
});

test('permission park registered before awaited publication cannot miss final sibling quiescence', async () => {
  const processor = new S.StreamProcessor({ provider: { type: 'fake', async *chatStream() {} } });
  const state = { signal: new AbortController().signal, provider: 'fake', model: 'fake', messageId: 'turn-race' };
  const phases = [];
  processor.on('event', (event) => {
    if (event.type === 'permission_request') phases.push(event.executionPhase);
  });
  let releaseLane;
  let laneEntered;
  const laneBlocked = new Promise((resolve) => { releaseLane = resolve; });
  const laneReady = new Promise((resolve) => { laneEntered = resolve; });
  processor._laneEvent = async () => { laneEntered(); await laneBlocked; };
  let releaseSibling;
  let siblingStarted;
  const siblingBlocked = new Promise((resolve) => { releaseSibling = resolve; });
  const siblingReady = new Promise((resolve) => { siblingStarted = resolve; });
  let finishPermission;
  const permissionBlocked = new Promise((resolve) => { finishPermission = resolve; });

  processor._runTool = async function runRace(call, currentState, ctx) {
    if (call.id === 'sibling') { siblingStarted(); await siblingBlocked; return; }
    await siblingReady;
    const callbacks = this._permissionCallbacks(call, currentState, ctx);
    await callbacks.onPermissionAsked({ id: 'perm-race', schemaVersion: 2, intent: {}, metadata: { toolCallId: call.id } });
    await permissionBlocked;
    await callbacks.onPermissionResolved(null, { decision: 'deny', source: 'user' });
  };

  const ctx = { sessionId: 's-race', cwd: '/tmp' };
  const sibling = processor._dispatchWithLock({ id: 'sibling', name: 'read_file', input: {} }, state, ctx);
  const blocked = processor._dispatchWithLock({ id: 'blocked', name: 'read_file', input: {} }, state, ctx);
  await laneReady;
  const park = processor._toolAdmissionGate(state).parks.get('blocked');
  assert.equal(park.phase, 'draining');
  assert.equal(park.readyToPublish, false);
  releaseSibling();
  await sibling;
  assert.deepEqual(phases, []);
  releaseLane();
  while (phases.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(phases, ['draining_to_park', 'awaiting_permission']);
  assert.equal(park.phase, 'parked');
  finishPermission();
  await blocked;
  assert.equal(processor._toolAdmissionGate(state).parks.size, 0);
});

test('permission park publication retries after a transient failure without another tool transition', async () => {
  const processor = new S.StreamProcessor({ provider: { type: 'fake', async *chatStream() {} } });
  const state = {};
  const gate = processor._toolAdmissionGate(state);
  let attempts = 0;
  gate.parks.set('retry-park', {
    parkId: 'retry-park', generation: 1, phase: 'draining', readyToPublish: true,
    publishPromise: null, retryTimer: null, retryAttempt: 0,
    async publish() {
      attempts += 1;
      if (attempts === 1) throw new Error('transient publication failure');
    },
  });

  assert.equal(await processor._advancePermissionParkIfQuiescent(state, 'retry-park'), false);
  await S.waitFor(() => gate.parks.get('retry-park').phase === 'parked', {
    label: 'the transient publication failure retries the park',
  });
  assert.equal(attempts, 2);
  assert.equal(gate.parks.get('retry-park').published, true);
});

test('tool execution duration excludes human permission wait', async () => {
  S.clearPendingPermissions();
  const budgetEvents = [];
  const timeoutBudget = {
    pause(key, metadata) { budgetEvents.push({ type: 'pause', key, metadata }); return true; },
    resume(key) { budgetEvents.push({ type: 'resume', key }); return true; },
    snapshot() {
      return { activeElapsedMs: 5, approvalWaitMs: 80, remainingMs: 995, pauseReasons: [], revision: budgetEvents.length };
    },
  };
  const permissionService = new S.PermissionService({
    timeoutMs: S.WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'needs approval', matchedRule: { id: 'test-explicit-ask' },
    }),
  });
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'duration-call', name: 'run_shell', input: { command: 'custom-safe-command' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    permissionService,
    toolExecutor: async () => ({ stdout: 'ok' }),
  });
  const run = processor.runTurn({ sessionId: 'duration-session', cwd: '/tmp', messages: [], tools: [{ name: 'run_shell' }], timeoutBudget });
  const pending = await S.waitFor(() => permissionService.list({ sessionId: 'duration-session' })[0], {
    label: 'the duration-session permission request is published',
  });
  assert.ok(pending, `permission request was not published: ${JSON.stringify({ budgetEvents })}`);
  assert.equal(pending.metadata.toolCallId, 'duration-call');
  await new Promise((resolve) => setImmediate(resolve)); // next macrotask, not a real 300ms wait — exclusion is proven by the pause/resume budgetEvents asserts below
  await replyTo.replyToPending(permissionService, pending);

  // The verdict below is the paused/resumed turn budget, not a wall or CPU budget: the reply
  // resuming the tool is proven by the tool result and by the pause/resume events, and a reply
  // that never resumes is caught by the file's hang guard.
  const result = await run;
  assert.equal(result.toolResults.length, 1);
  const approvalPause = budgetEvents.find((event) => event.type === 'pause' && event.metadata?.kind === 'approval');
  assert.ok(approvalPause, `the direct permission wait pauses the shared turn budget: ${JSON.stringify(budgetEvents)}`);
  assert.ok(budgetEvents.some((event) => event.type === 'resume' && event.key === approvalPause.key));
  S.clearPendingPermissions();
});

test('scratch provenance is sampled after permission wait immediately before execution', async () => {
  S.clearPendingPermissions();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-artifact-permission-race-'));
  const target = path.join(root, 'result.txt');
  const registrations = [];
  const permissionService = new S.PermissionService({
    timeoutMs: S.WAIT_FOR_REPLY,
    evaluatePermission: async () => ({ decision: 'ask', reason: 'needs approval' }),
  });
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'write-after-wait', name: 'write_file', input: { file_path: target, content: 'agent' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    permissionService,
    runArtifactRegistry: {
      registerCreatedFile(candidate) {
        registrations.push(candidate);
        return candidate.existedBefore ? null : { capabilityId: 'unexpected' };
      },
    },
    toolExecutor: async () => {
      fs.writeFileSync(target, 'agent');
      return { ok: true };
    },
  });
  try {
    const run = processor.runTurn({ sessionId: 'artifact-race', cwd: root, messages: [], tools: [{ name: 'write_file' }] });
    const pending = await S.waitFor(() => permissionService.list({ sessionId: 'artifact-race' })[0], {
      label: 'scratch permission is available before the competing writer',
    });
    fs.writeFileSync(target, 'other-writer');
    await replyTo.replyToPending(permissionService, pending);
    await run;

    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].existedBefore, true, 'a file created during approval wait is pre-existing at execution time');
  } finally {
    S.clearPendingPermissions();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('direct-lane standing allows receive an exact execution grant without a permission card', async () => {
  const processor = new S.StreamProcessor({
    provider: { type: 'fake', async *chatStream() {} },
    permissionService: {
      authorize: async () => ({ decision: 'allow', source: 'rules', decisionId: 'apd-auto' }),
    },
  });
  const call = { id: 'auto-allow', name: 'run_shell', input: { command: 'custom-safe-command' } };
  const result = await processor._authorizeDirectTool(call, {
    provider: 'fake', model: 'fake', messageId: 'turn-auto', signal: new AbortController().signal,
  }, { sessionId: 's-auto', cwd: '/tmp' });
  assert.equal(result.allowed, true);
  assert.ok(result.executionGrant);
  assert.equal(result.executionGrant.decisionId, 'apd-auto');
});

test('direct-lane slow policy verification is visible without creating a permission card', async () => {
  const parts = [];
  const events = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'slow-policy', name: 'run_shell', input: { command: 'echo ok' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    permissionService: {
      async authorize(request) {
        await request.onPermissionDegraded({ degraded: true, reason: 'CTM verifier delayed', elapsedMs: 500 });
        return { decision: 'allow', source: 'ctm', decisionId: 'decision-slow' };
      },
    },
    transcript: { appendPart: async (part) => parts.push(part) },
    toolExecutor: async () => ({ stdout: 'ok' }),
  });
  processor.on('event', (event) => events.push(event));

  await processor.runTurn({ sessionId: 'slow-policy', cwd: '/tmp', messages: [], tools: [{ name: 'run_shell' }] });

  assert.ok(events.some((event) => event.type === 'permission_degraded' && event.toolCallId === 'slow-policy'));
  assert.ok(parts.some((part) => part.partType === 'tool' && part.data.state === 'permission_degraded'));
  assert.equal(parts.some((part) => part.partType === 'permission_request'), false);
});

test('StreamProcessor emits and persists a turn.files_changed event from the bounded snapshot diff', async () => {
  const records = [];
  const events = [];
  const spine = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'Edited two files.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 } } };
      },
    },
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    snapshotService: {
      async captureStepStart() { return { boundaryId: 'boundary-1' }; },
      async captureStepFinish() {
        return {
          boundaryId: 'boundary-1',
          turnDiff: {
            files: [{ path: 'a.js', op: 'update', hunks: [] }, { path: 'b.js', op: 'add', hunks: [] }],
            filePaths: ['a.js', 'b.js'], totalAdditions: 4, totalDeletions: 1,
            patch: 'diff --git a/a.js b/a.js', coarse: false, elapsedMs: 7,
          },
        };
      },
    },
    eventSpine: { emitEvent: (type, payload) => spine.push({ type, payload }) },
    conversationHeadMessageId: 'user-before-turn',
    now: () => '2026-07-15T10:00:00.000Z',
  });
  processor.on('event', (event) => events.push(event));

  const result = await processor.runTurn({ sessionId: 's-diff', cwd: '/tmp/repo', messages: [], tools: [] });

  assert.equal(result.status, 'finished');
  const persisted = records.find((record) => record.partType === 'turn_files_changed');
  assert.ok(persisted);
  assert.deepEqual(persisted.data.filePaths, ['a.js', 'b.js']);
  assert.equal(persisted.data.conversationHeadMessageId, 'user-before-turn');
  assert.equal(events.find((event) => event.type === 'turn.files_changed').boundaryId, 'boundary-1');
  assert.ok(spine.some((entry) => entry.type === 'turn.files_changed'));
});

test('StreamProcessor defers transient provider retries to the coding orchestrator', async () => {
  let calls = 0;
  const provider = {
    type: 'anthropic',
    async chat() {
      calls += 1;
      throw new Error('fetch failed');
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'claude-opus-4-7',
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-retry',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'review this' }],
    tools: [],
  });

  assert.equal(calls, 1);
  assert.equal(result.status, 'error');
  assert.ok(result.providerError);
});

test('StreamProcessor classifies a terminal provider failure instead of leaking "fetch failed"', async () => {
  const records = [];
  const events = [];
  const provider = {
    type: 'anthropic',
    async chat() { throw new Error('fetch failed'); },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'claude-opus-4-7',
    transcript: { appendPart: (record) => records.push(record) },
    now: () => '2026-04-29T10:00:00.000Z',
  });
  processor.on('event', (event) => events.push(event));

  const result = await processor.runTurn({
    sessionId: 's-terminal',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'review this' }],
    tools: [],
  });

  assert.equal(result.status, 'error');
  // Raw message is retained for internal CLI-fallback matching...
  assert.equal(result.errors[0], 'fetch failed');
  // ...but the classified providerError carries the friendly, actionable text.
  assert.equal(result.providerError.type, 'network');
  assert.match(result.providerError.userMessage, /could not reach the provider endpoint/i);

  const errorPart = records.find((row) => row.partType === 'error');
  assert.ok(errorPart, 'expected an error part to be persisted');
  assert.match(errorPart.data.message, /could not reach the provider endpoint/i);
  assert.equal(errorPart.data.rawError, 'fetch failed');
  assert.equal(errorPart.data.providerError.type, 'network');
  assert.equal(errorPart.data.providerError.model, 'claude-opus-4-7');

  const errorEvent = events.find((event) => event.type === 'error');
  assert.ok(errorEvent, 'expected an error event to be emitted');
  assert.match(errorEvent.error, /could not reach the provider endpoint/i);
  assert.ok(errorEvent.providerError, 'error event should carry the classified providerError');
});