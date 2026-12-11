'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { StreamProcessor } = require('../coding/stream-processor');
const { EventName } = require('../coding/lane-events');
const { waitFor } = require('../../../tools/wait-for');

test('StreamProcessor dispatches read tools before stream close by default', async () => {
  // The "delay inside a stub to widen a window" trick: this was
  // `await delay(30)` inside the provider generator, so the ordering verdict
  // `tool dispatch < stream close` was a wall-clock margin the host had to
  // deliver. The ordering is now causal: the generator cannot close its stream
  // until the in-stream dispatcher has invoked the tool executor — it waits (hang
  // guard, no deadline of its own) on the very marker the assertion reads — and
  // both sides append one ordered entry to `events`, so the verdict is a sequence
  // over ordered events, never a clock comparison.
  const events = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'c1', name: 'read_file', input: { file_path: 'a.js' } } };
      await waitFor(() => events.length > 0, { label: 'in-stream tool dispatch before the provider stream closes' });
      events.push('stream-close');
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  const processor = new StreamProcessor({
    provider,
    model: 'fake',
    toolExecutor: async (call) => {
      events.push(`tool-dispatch:${call.name}`);
      return { ok: true };
    },
  });
  const result = await processor.runTurn({
    sessionId: 's1',
    cwd: process.cwd(),
    system: '',
    messages: [],
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
  });
  assert.equal(result.toolResults.length, 1);
  assert.deepEqual(events, ['tool-dispatch:read_file', 'stream-close'],
    'the read tool must be dispatched in-stream, before the provider stream closes');
});

test('StreamProcessor honors MEMDA_CODING_INSTREAM_TOOLS=0 kill switch', async () => {
  const previous = process.env.MEMDA_CODING_INSTREAM_TOOLS;
  process.env.MEMDA_CODING_INSTREAM_TOOLS = '0';
  try {
    // The `await delay(30)` that used to sit here proved nothing — with
    // the kill switch on, the call is batched and can only run after the provider
    // generator has finished, so the ordering below is structural. Recorded as an
    // ordered sequence instead of a wall-clock comparison (`at >= streamClosedAt`).
    const events = [];
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'c1', name: 'read_file', input: { file_path: 'a.js' } } };
        events.push('stream-close');
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      },
    };
    const processor = new StreamProcessor({
      provider,
      model: 'fake',
      toolExecutor: async (call) => {
        events.push(`tool-dispatch:${call.name}`);
        return { ok: true };
      },
    });
    const result = await processor.runTurn({
      sessionId: 's1',
      cwd: process.cwd(),
      system: '',
      messages: [],
      tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
    });
    assert.equal(result.toolResults.length, 1);
    assert.deepEqual(events, ['stream-close', 'tool-dispatch:read_file'],
      'with MEMDA_CODING_INSTREAM_TOOLS=0 the call must be batched, never dispatched in-stream');
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CODING_INSTREAM_TOOLS;
    else process.env.MEMDA_CODING_INSTREAM_TOOLS = previous;
  }
});

test('StreamProcessor refuses native calls absent from the request before preparation or execution', async () => {
  const counts = { prepare: 0, snapshot: 0, permission: 0, execute: 0 };
  const outcomes = [];
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'unoffered-native', name: 'list_directory', input: { directory: '.' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    prepareToolCall: async (call) => { counts.prepare += 1; return { call }; },
    snapshotService: { captureToolInput: async () => { counts.snapshot += 1; return null; } },
    permissionService: { authorize: async () => { counts.permission += 1; return { decision: 'allow' }; } },
    toolExecutor: async () => { counts.execute += 1; return { ok: true }; },
    recordToolOutcome: (event) => outcomes.push(event),
  });

  const result = await processor.runTurn({
    sessionId: 'unoffered-native', cwd: process.cwd(), system: '', messages: [], tools: [],
  });

  assert.deepEqual(counts, { prepare: 0, snapshot: 0, permission: 0, execute: 0 });
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].toolCallId, 'unoffered-native');
  assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome.status, 'blocked');
  assert.equal(outcomes[0].outcome.resultType, 'tool_not_offered');
  assert.equal('_offeredTools' in result, false);
  assert.equal('_offeredToolNames' in result, false);
});

test('StreamProcessor treats a matching executor error code as an ordinary failure for an offered call', async () => {
  let executions = 0;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'offered-executor-error', name: 'read_file', input: { file_path: 'a.js' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    toolExecutor: async () => {
      executions += 1;
      const error = new Error('executor failure');
      error.code = 'MEMDA_TOOL_NOT_OFFERED';
      error.result = { blocked: true, code: error.code };
      throw error;
    },
  });

  const result = await processor.runTurn({
    sessionId: 'offered-executor-error', cwd: process.cwd(), system: '', messages: [],
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
  });

  assert.equal(executions, 1);
  assert.equal(result.toolResults.length, 1);
  assert.deepEqual(result.toolResults[0].result, { error: 'executor failure' });
});

test('StreamProcessor snapshots original and transformed tool identities before provider await', async () => {
  let releaseProvider;
  const providerReady = new Promise((resolve) => { releaseProvider = resolve; });
  const originalTools = [{ name: 'read_file', input_schema: { type: 'object' } }];
  const transformedTools = [{ name: 'read_file', input_schema: { type: 'object' } }];
  let executions = 0;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        await providerReady;
        yield { type: 'tool_call', data: { id: 'mutated-tool', name: 'run_shell', input: { command: 'true' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    transformProviderRequest(request) { return { ...request, tools: transformedTools }; },
    toolExecutor: async () => { executions += 1; return { ok: true }; },
  });

  const turn = processor.runTurn({
    sessionId: 'mutated-tool', cwd: process.cwd(), system: '', messages: [], tools: originalTools,
  });
  originalTools[0].name = 'run_shell';
  originalTools.push({ name: 'run_shell' });
  transformedTools[0].name = 'run_shell';
  releaseProvider();
  const result = await turn;

  assert.equal(executions, 0);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
});

test('StreamProcessor denies transform-added and transform-removed native identities before runtime callbacks', async () => {
  for (const { id, callName, original, transformed } of [
    { id: 'added', callName: 'run_shell', original: [{ name: 'read_file' }], transformed: [{ name: 'run_shell' }] },
    { id: 'removed', callName: 'read_file', original: [{ name: 'read_file' }], transformed: [] },
  ]) {
    const counts = { prepare: 0, snapshot: 0, permission: 0, execute: 0 };
    const processor = new StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          yield { type: 'tool_call', data: { id, name: callName, input: {} } };
          yield { type: 'finish', data: { stopReason: 'tool_use' } };
        },
      },
      model: 'fake',
      transformProviderRequest(request) { return { ...request, tools: transformed }; },
      prepareToolCall: async (call) => { counts.prepare += 1; return { call }; },
      snapshotService: { captureToolInput: async () => { counts.snapshot += 1; } },
      permissionService: { authorize: async () => { counts.permission += 1; return { decision: 'allow' }; } },
      toolExecutor: async () => { counts.execute += 1; return { ok: true }; },
    });
    const result = await processor.runTurn({
      sessionId: `transform-${id}`, cwd: process.cwd(), system: '', messages: [], tools: original,
    });
    assert.deepEqual(counts, { prepare: 0, snapshot: 0, permission: 0, execute: 0 }, id);
    assert.equal(result.toolResults[0].toolCallId, id);
    assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
  }
});

test('StreamProcessor blocks a preparation rewrite to an unoffered target without downstream callbacks', async () => {
  const counts = { prepare: 0, snapshot: 0, permission: 0, execute: 0 };
  const events = [];
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'rewritten', name: 'read_file', input: { file_path: 'a.js' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    prepareToolCall: async (call) => {
      counts.prepare += 1;
      return { call: { ...call, name: 'run_shell', input: { command: 'true' } } };
    },
    snapshotService: { captureToolInput: async () => { counts.snapshot += 1; } },
    permissionService: { authorize: async () => { counts.permission += 1; return { decision: 'allow' }; } },
    toolExecutor: async () => { counts.execute += 1; return { ok: true }; },
  });
  processor.on('event', (event) => events.push(event));

  const result = await processor.runTurn({
    sessionId: 'rewritten', cwd: process.cwd(), system: '', messages: [], tools: [{ name: 'read_file' }],
  });

  assert.deepEqual(counts, { prepare: 1, snapshot: 0, permission: 0, execute: 0 });
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].toolCallId, 'rewritten');
  assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
  assert.equal(events.some((event) => event.type === 'lane_event'
    && event.data?.name === EventName.TOOL_STARTED
    && event.data?.data?.toolCallId === 'rewritten'), false);
});

test('StreamProcessor does not batch re-execute a denied-only native call', async () => {
  let executions = 0;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'denied-batch', name: 'list_directory', input: {} } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    inStreamTools: false,
    toolExecutor: async () => { executions += 1; return { ok: true }; },
  });
  const result = await processor.runTurn({
    sessionId: 'denied-batch', cwd: process.cwd(), system: '', messages: [], tools: [{ name: 'read_file' }],
  });

  assert.equal(executions, 0);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].toolCallId, 'denied-batch');
  assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
});

test('StreamProcessor gives a pending abort precedence over an early unoffered native refusal', async () => {
  const controller = new AbortController();
  let executions = 0;
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'abort-before-refusal', name: 'list_directory', input: {} } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    transcript: {
      async appendPart(record) {
        if (record.partType === 'tool' && record.data?.state === 'pending') controller.abort(new Error('user stop'));
      },
    },
    toolExecutor: async () => { executions += 1; return { ok: true }; },
  });
  const result = await processor.runTurn({
    sessionId: 'abort-before-refusal', cwd: process.cwd(), system: '', messages: [], tools: [], signal: controller.signal,
  });

  assert.equal(executions, 0);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].interrupted, true);
  assert.equal(result.toolResults[0].result.code, undefined);
});

test('StreamProcessor settles native work before dispatching a recovered DSML residual exactly once', async () => {
  let signalNativeStarted;
  const nativeStarted = new Promise((resolve) => { signalNativeStarted = resolve; });
  let releaseNative;
  const nativeReleased = new Promise((resolve) => { releaseNative = resolve; });
  let recovered;
  const recoveryObserved = new Promise((resolve) => { recovered = resolve; });
  const executions = [];
  const processor = new StreamProcessor({
    provider: {
      type: 'native-stream',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'native-read', name: 'read_file', input: { file_path: 'README.md' } } };
        yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="list_directory">\n<｜｜DSML｜｜parameter name="directory" string="true">.</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    toolExecutor: async (call) => {
      executions.push(call.name);
      if (call.id === 'native-read') {
        signalNativeStarted();
        await nativeReleased;
      }
      return { name: call.name };
    },
  });
  processor.on('event', (event) => {
    if (event.type === 'text_tool_call_recovery') recovered();
  });
  const pending = processor.runTurn({
    sessionId: 'mixed-pending', cwd: process.cwd(), system: '', messages: [],
    tools: [{ name: 'read_file' }, { name: 'list_directory' }],
  });
  await Promise.all([nativeStarted, recoveryObserved]);
  assert.deepEqual(executions, ['read_file']);
  releaseNative();
  const result = await pending;

  assert.deepEqual(executions, ['read_file', 'list_directory']);
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['read_file', 'list_directory']);
  assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), result.toolCalls.map((call) => call.id));
});

test('StreamProcessor keeps native Think identities while appending recovered DSML calls', async () => {
  const executions = [];
  const processor = new StreamProcessor({
    provider: {
      type: 'native-stream',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'native-think', name: 'think', input: { thought: 'inspect first' } } };
        yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="read_file">\n<｜｜DSML｜｜parameter name="file_path" string="true">README.md</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    toolExecutor: async (call) => { executions.push(call); return { ok: call.id }; },
  });
  const result = await processor.runTurn({
    sessionId: 'mixed-think', cwd: process.cwd(), system: '', messages: [],
    tools: [{ name: 'think' }, { name: 'read_file' }],
  });

  assert.equal(result.toolCalls[0].id, 'native-think');
  assert.equal(result.toolCalls[0], executions[0]);
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['think', 'read_file']);
  assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), result.toolCalls.map((call) => call.id));
});

test('StreamProcessor aborts after recovery without preparing or executing the recovered action', async () => {
  const controller = new AbortController();
  let signalNativeStarted;
  const nativeStarted = new Promise((resolve) => { signalNativeStarted = resolve; });
  let signalRecovery;
  const recoveryObserved = new Promise((resolve) => { signalRecovery = resolve; });
  const counts = { recoveredPrepare: 0, recoveredExecute: 0 };
  const processor = new StreamProcessor({
    provider: { type: 'native-stream', async *chatStream() {
      yield { type: 'tool_call', data: { id: 'abort-native', name: 'read_file', input: {} } };
      yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="list_directory">\n<｜｜DSML｜｜parameter name="directory" string="true">.</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
      yield { type: 'finish', data: { stopReason: 'tool_use' } };
    } },
    model: 'fake',
    prepareToolCall: async (call) => {
      if (call.name === 'list_directory') counts.recoveredPrepare += 1;
      return { call };
    },
    toolExecutor: async (call, ctx) => {
      if (call.name === 'list_directory') counts.recoveredExecute += 1;
      if (call.id === 'abort-native') {
        signalNativeStarted();
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return { interrupted: true, error: '[interrupted: user stop]' };
      }
      return { ok: true };
    },
  });
  processor.on('event', (event) => { if (event.type === 'text_tool_call_recovery') signalRecovery(); });
  const pending = processor.runTurn({
    sessionId: 'abort-recovered', cwd: process.cwd(), messages: [], signal: controller.signal,
    tools: [{ name: 'read_file' }, { name: 'list_directory' }],
  });
  await Promise.all([nativeStarted, recoveryObserved]);
  controller.abort(new Error('user stop'));
  const result = await pending;
  assert.deepEqual(counts, { recoveredPrepare: 0, recoveredExecute: 0 });
  assert.equal(result.toolResults.length, 2);
  assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), result.toolCalls.map((call) => call.id));
  assert.ok(result.toolResults.every((entry) => entry.interrupted));
});

test('StreamProcessor dispatches recovered DSML after an already-settled native call', async () => {
  let signalNativeResult;
  const nativeResultRecorded = new Promise((resolve) => { signalNativeResult = resolve; });
  const executions = [];
  const processor = new StreamProcessor({
    provider: { type: 'native-stream', async *chatStream() {
      yield { type: 'tool_call', data: { id: 'settled-native', name: 'read_file', input: {} } };
      await nativeResultRecorded;
      yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="list_directory">\n<｜｜DSML｜｜parameter name="directory" string="true">.</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
      yield { type: 'finish', data: { stopReason: 'tool_use' } };
    } },
    model: 'fake',
    transcript: { appendPart(record) {
      if (record.partType === 'tool' && record.data?.state === 'completed'
          && record.data.toolCallId === 'settled-native') signalNativeResult();
    } },
    toolExecutor: async (call) => { executions.push(call.name); return { ok: true }; },
  });
  const result = await processor.runTurn({ sessionId: 'already-settled', cwd: process.cwd(), messages: [], tools: [{ name: 'read_file' }, { name: 'list_directory' }] });
  assert.deepEqual(executions, ['read_file', 'list_directory']);
  assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), result.toolCalls.map((call) => call.id));
});

test('StreamProcessor retains a blocked native Think while executing only an offered recovered action', async () => {
  const counts = { think: 0, action: 0, prepareThink: 0 };
  const processor = new StreamProcessor({
    provider: { type: 'native-stream', async *chatStream() {
      yield { type: 'tool_call', data: { id: 'blocked-think', name: 'think', input: {} } };
      yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="read_file">\n<｜｜DSML｜｜parameter name="file_path" string="true">README.md</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
      yield { type: 'finish', data: { stopReason: 'tool_use' } };
    } },
    model: 'fake',
    prepareToolCall: async (call) => { if (call.name === 'think') counts.prepareThink += 1; return { call }; },
    toolExecutor: async (call) => { counts[call.name === 'think' ? 'think' : 'action'] += 1; return { ok: true }; },
  });
  const result = await processor.runTurn({ sessionId: 'blocked-think', cwd: process.cwd(), messages: [], tools: [{ name: 'read_file' }] });
  assert.deepEqual(counts, { think: 0, action: 1, prepareThink: 0 });
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['think', 'read_file']);
  assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), result.toolCalls.map((call) => call.id));
  assert.equal(result.toolResults[0].toolCallId, 'blocked-think');
  assert.equal(result.toolResults[0].result.code, 'MEMDA_TOOL_NOT_OFFERED');
});

test('StreamProcessor does not recover quoted or fenced DSML in either dispatch mode', async () => {
  for (const inStreamTools of [true, false]) {
    const counts = { nativeExecute: 0, recoveredPrepare: 0, recoveredExecute: 0 };
    const processor = new StreamProcessor({
      provider: { type: 'native-stream', async *chatStream() {
        yield { type: 'tool_call', data: { id: 'literal-native', name: 'read_file', input: { file_path: 'README.md' } } };
        yield { type: 'text_delta', data: { text: '> <｜｜DSML｜｜tool_calls>\n> <｜｜DSML｜｜invoke name="read_file">\n> </｜｜DSML｜｜invoke>\n> </｜｜DSML｜｜tool_calls>\n```\n<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="read_file">\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>\n```' } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      } }, model: 'fake', inStreamTools,
      prepareToolCall: async (call) => {
        if (call.id !== 'literal-native') counts.recoveredPrepare += 1;
        return { call };
      },
      toolExecutor: async (call) => {
        if (call.id === 'literal-native') counts.nativeExecute += 1;
        else counts.recoveredExecute += 1;
        return { ok: true };
      },
    });
    const result = await processor.runTurn({ sessionId: `literal-${inStreamTools}`, cwd: process.cwd(), messages: [], tools: [{ name: 'read_file' }] });
    assert.deepEqual(counts, { nativeExecute: 1, recoveredPrepare: 0, recoveredExecute: 0 }, String(inStreamTools));
    assert.deepEqual(result.toolCalls.map((call) => call.id), ['literal-native'], String(inStreamTools));
    assert.deepEqual(result.toolResults.map((entry) => entry.toolCallId), ['literal-native'], String(inStreamTools));
    assert.match(result.text, /DSML|tool_calls/, String(inStreamTools));
  }
});

test('StreamProcessor preserves an unoffered oauth-like name as an admission refusal, not an auth instruction', async () => {
  const laneEvents = [];
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'oauth-like-denial', name: 'mcp__oauth__login', input: {} } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake',
    toolExecutor: async () => { throw new Error('must not execute'); },
  });
  processor.on('event', (event) => laneEvents.push(event));

  const result = await processor.runTurn({
    sessionId: 'oauth-like-denial', cwd: process.cwd(), system: '', messages: [], tools: [],
  });
  const refusal = result.toolResults[0];

  assert.equal(refusal.result.code, 'MEMDA_TOOL_NOT_OFFERED');
  assert.equal(refusal.error, 'Tool "mcp__oauth__login" was not offered for this request.');
  assert.doesNotMatch(refusal.error, /requires interactive authentication|browser consent/i);
  const refusalEvents = laneEvents.filter((event) => event.type === 'lane_event'
    && event.data?.name === EventName.TOOL_FINISHED
    && event.data?.data?.toolCallId === 'oauth-like-denial');
  assert.equal(refusalEvents.length, 1);
  assert.equal(refusalEvents[0].data.data.code, 'MEMDA_TOOL_NOT_OFFERED');
  assert.equal(refusalEvents[0].data.data.authServer, undefined);
});
