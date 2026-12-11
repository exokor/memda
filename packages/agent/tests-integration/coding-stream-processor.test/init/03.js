'use strict';
const S = require('../state');
const replyTo = require('../parts/01-reply-to');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



test('StreamProcessor aborts a provider request when no event arrives before the stream-stall budget', async () => {
  let requestSignal = null;
  let released = false;
  // One-sided: the hung stream can only be released by a signal this test never sends, so
  // the production streamStallMs=15 watchdog is the only possible end of the read.
  const providerGate = new Promise(() => {});
  const provider = {
    type: 'native-stream',
    capabilities: { streaming: true },
    async *chatStream(request) {
      requestSignal = request.signal;
      yield { type: 'text_delta', data: { text: 'partial token' } };
      await providerGate;
      released = true;
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'native-1',
    streamStallMs: 15,
    providerRetries: 0,
    now: () => '2026-07-17T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-native-stall',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'keep going' }],
    tools: [],
  });

  assert.equal(result.status, 'error');
  assert.equal(result.text, 'partial token');
  assert.equal(result.providerError?.channelCode, 'MEMDA_STREAM_IDLE');
  assert.equal(result.providerError?.type, 'timeout');
  assert.equal(requestSignal?.aborted, true, 'the stalled provider request is actively aborted');
  assert.equal(requestSignal?.reason?.code, 'MEMDA_STREAM_IDLE');
  assert.equal(released, false, 'the turn returns before the provider releases its hung stream');
});

test('StreamProcessor resets the stream-stall watchdog after every provider event', async (t) => {
  // FAKE: six events 20 ms apart span 120 ms of fake time — past the 100 ms watchdog —
  // while no single gap reaches it, so the turn can only finish if the watchdog is re-armed per
  // event rather than shared across the stream.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const provider = {
    type: 'native-stream',
    async *chatStream() {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield { type: 'text_delta', data: { text: `${i} ` } };
      }
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const processor = new S.StreamProcessor({ provider, model: 'native-1', streamStallMs: 100, providerRetries: 0 });
  const turn = processor.runTurn({
    sessionId: 's-native-watchdog-reset', cwd: '/tmp/repo', messages: [], tools: [],
  });
  await replyTo.advanceFakeClock(t, 20, 8);
  const result = await turn;
  assert.equal(result.status, 'finished');
  assert.equal(result.text, '0 1 2 3 4 5 ');
});

test('stream heartbeat events reset the idle timer without becoming output', async (t) => {
  // FAKE: six pings 20 ms apart span 120 ms of fake time — past the 100 ms idle bound —
  // while no single gap reaches it, so the turn can only finish if each ping resets the idle timer.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const provider = {
    type: 'native-stream',
    capabilities: { streaming: true },
    async *chatStream() {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield { type: 'stream_ping', data: {} };
      }
      yield { type: 'text_delta', data: { text: 'alive' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const processor = new S.StreamProcessor({ provider, model: 'native-1', idleTimeoutMs: 100 });
  const turn = processor.runTurn({
    sessionId: 's-native-heartbeat', cwd: '/tmp/repo', messages: [], tools: [],
  });
  await replyTo.advanceFakeClock(t, 20, 8);
  const result = await turn;
  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'alive');
});

test('blocking provider may run past the former scaled deadline and still succeed', async (t) => {
  // FAKE: the 60 ms blocking call and the 100 ms request deadline both live on the
  // mocked clock, so the success is a fact about the deadline's value, not about scheduling luck.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const provider = {
    type: 'blocking',
    capabilities: { streaming: false },
    async chat() {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { content: 'completed slowly', toolCalls: [], stopReason: 'end_turn' };
    },
  };
  const processor = new S.StreamProcessor({ provider, model: 'blocking-1', requestDeadlineMs: 100 });
  const turn = processor.runTurn({
    sessionId: 's-blocking-slow-success', cwd: '/tmp/repo', messages: [], tools: [],
  });
  await replyTo.advanceFakeClock(t, 60, 2);
  const result = await turn;
  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'completed slowly');
});

test('slow-provider warnings are observations and never abort a successful event', async (t) => {
  // FAKE: the warning rungs, the 50 ms idle bound and the 30 ms producer are all on the
  // mocked clock, and the producer resolves at fake t=30 — before the bound — deterministically.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  const iterator = {
    async next() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { done: false, value: { type: 'stream_ping' } };
    },
  };
  const next = S.nextStreamEvent(iterator, {
    timeoutMs: 50,
    kind: 'idle',
    warningThresholdsMs: [10, 20],
    onSlow: (detail) => warnings.push(detail),
  });
  t.mock.timers.tick(30);
  const result = await next;
  assert.equal(result.value.type, 'stream_ping');
  assert.deepEqual(warnings.map((warning) => warning.elapsedMs), [10, 20]);
});

test('StreamProcessor normalizes unsafe stream-stall budgets instead of overflowing timers to 1ms', () => {
  const base = {
    provider: {
      type: 'fake',
      capabilities: { streaming: true },
      async *chatStream() {},
    },
    model: 'fake-1',
  };
  const infinite = new S.StreamProcessor({ ...base, streamStallMs: Infinity });
  const huge = new S.StreamProcessor({ ...base, streamStallMs: Number.MAX_SAFE_INTEGER });
  const invalidEnv = process.env.MEMDA_STREAM_STALL_MS;
  process.env.MEMDA_STREAM_STALL_MS = 'not-a-number';
  const invalid = new S.StreamProcessor(base);
  if (invalidEnv === undefined) delete process.env.MEMDA_STREAM_STALL_MS;
  else process.env.MEMDA_STREAM_STALL_MS = invalidEnv;

  assert.equal(infinite.streamStallMs, 300_000);
  assert.equal(invalid.streamStallMs, 300_000);
  assert.equal(huge.streamStallMs, 2_147_483_647);
});

test('legacy processor retry configuration cannot create a second provider attempt', async (t) => {
  // FAKE: the retry window and the 20 ms user-stop abort live on the mocked clock, so
  // "no second provider attempt" is decided by the processor's single-owner wiring rather than by how
  // long the real event loop happened to sit idle.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function exercise(kind) {
    let calls = 0;
    const controller = new AbortController();
    const processor = new S.StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('temporary outage'), { status: 503 });
          yield { type: 'finish', data: { stopReason: 'end_turn' } };
        },
      },
      model: 'fake-1',
      providerRetries: 1,
      streamStallMs: kind === 'stall' ? 20 : 5_000,
      deferProviderErrors: true,
    });
    if (kind === 'stop') setTimeout(() => controller.abort(new Error('user stop')), 20);
    await processor.runTurn({
      sessionId: `retry-backoff-${kind}`,
      cwd: '/tmp/repo',
      messages: [{ role: 'user', content: 'continue' }],
      signal: kind === 'stop' ? controller.signal : undefined,
    });
    return () => calls;
  }

  const exercises = Promise.all([exercise('stall'), exercise('stop')]);
  // Drive 100 ms of fake time (past the 20 ms stop and the 50 ms retry window) without spending it:
  // each step lets the processor arm its next timer on the mock clock before advancing it.
  await replyTo.advanceFakeClock(t, 25, 4);
  const [stallCalls, stopCalls] = await exercises;
  assert.equal(stallCalls(), 1, 'the orchestrator remains the only retry owner after a timeout');
  assert.equal(stopCalls(), 1, 'the orchestrator remains the only retry owner after user stop');
});

test('StreamProcessor recovers allowed DSML tool calls from chat responses', async () => {
  const records = [];
  const executed = [];
  const provider = {
    type: 'deepseek',
    async chat() {
      return {
        content: `Let me inspect.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="run_shell">
<｜｜DSML｜｜parameter name="command" string="true">echo ok</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="cwd" string="true">/tmp/repo</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 12, output: 8 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'deepseek-v4-pro',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async (call) => {
      executed.push(call);
      return { stdout: 'ok\n', stderr: '', exitCode: 0 };
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-dsml',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'Let me inspect.');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'run_shell');
  assert.equal(result.toolCalls[0].input.command, 'echo ok');
  assert.equal(executed.length, 1);
  assert.equal(result.next, 'continue');
  assert.equal(records.some((row) => row.partType === 'text' && /DSML/.test(row.data?.text || '')), false);
});

test('StreamProcessor blocks shell-dispatched external side effects before permission/execution', async () => {
  const executed = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield {
        type: 'tool_call',
        data: {
          id: 'tool-calendar-bypass',
          name: 'run_shell',
          input: { command: 'osascript -l JavaScript -e \'Application("Calendar").calendars.byName("Personal").events.push(evt)\'' },
        },
      };
      yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    toolExecutor: async (call) => {
      executed.push(call);
      return { stdout: 'should not run' };
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-gateway-block',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'create an event' }],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });

  assert.equal(executed.length, 0);
  assert.equal(result.toolResults[0].result.external_action_gateway, true);
  assert.equal(result.toolResults[0].result.executed, false);
});

test('StreamProcessor prepares tool calls before permission and execution', async () => {
  const permissionInputs = [];
  const executed = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tc-prepare', name: 'run_shell', input: { command: 'npm run broken' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    permissionService: {
      async authorize(request) {
        permissionInputs.push(request.input);
        return { decision: 'allow', source: 'unit-test' };
      },
    },
    prepareToolCall: async (call) => ({
      call: { ...call, input: { command: 'npm test' } },
      decision: { mode: 'apply', action: 'apply', accepted: true, selectedEntryId: 'am_stream' },
      candidateCount: 1,
    }),
    toolExecutor: async (call) => {
      executed.push(call);
      return { stdout: 'ok' };
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-prepare',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'run checks' }],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });

  assert.equal(permissionInputs[0].command, 'npm test');
  assert.equal(executed[0].input.command, 'npm test');
  assert.equal(result.toolCalls[0].input.command, 'npm test');
});

test('StreamProcessor reports honest successful and failed post-execution outcomes without awaiting the recorder', async () => {
  const outcomes = [];
  let callIndex = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tc-live-ok', name: 'read_file', input: { file_path: 'a.js' } } };
      yield { type: 'tool_call', data: { id: 'tc-live-fail', name: 'run_shell', input: { command: 'false' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    toolExecutor: async () => {
      callIndex += 1;
      if (callIndex === 2) throw new Error('command failed');
      return { content: 'ok' };
    },
    recordToolOutcome: (event) => {
      outcomes.push(event);
      return new Promise(() => {}); // a recorder promise must never delay the tool turn
    },
    now: () => '2026-07-16T10:00:00.000Z',
  });

  const turn = await processor.runTurn({
    sessionId: 's-live-audit',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'run tools' }],
    tools: [
      { name: 'read_file', input_schema: { type: 'object' } },
      { name: 'run_shell', input_schema: { type: 'object' } },
    ],
  });

  assert.equal(turn.toolResults.length, 2);
  assert.equal(outcomes.length, 2);
  // Structural proof that the turn never awaited the recorder: every recorder promise handed out
  // above never settles, so a processor that awaited one would not have reached this line at all
  // (the file's hang guard, not a stopwatch, is the only bound on that).
  assert.equal(outcomes[0].sessionId, 's-live-audit');
  assert.equal(outcomes[0].outcome.success, true);
  assert.equal(outcomes[0].outcome.status, 'succeeded');
  assert.equal(outcomes[1].outcome.success, false);
  assert.equal(outcomes[1].outcome.status, 'failed');
  assert.match(outcomes[1].outcome.error, /command failed/);
  assert.ok(Number.isFinite(outcomes[0].outcome.durationMs));
});

test('action-memory outcome classification rejects returned failure and controller-envelope shapes', () => {
  const cases = [
    [{ result: { error: 'bad' } }, 'failed'],
    [{ result: { ok: false } }, 'failed'],
    [{ result: { success: false } }, 'failed'],
    [{ result: { blocked: true } }, 'blocked'],
    [{ result: { denied: true } }, 'blocked'],
    [{ result: { cancelled: true } }, 'failed'],
    [{ result: { exitCode: 2 } }, 'failed'],
    [{ result: { code: 7 } }, 'failed'],
    [{ result: { message: 'looks fine' }, controller: { ok: false, error: 'controller failed' } }, 'failed'],
    [{ result: { ok: true, exitCode: 0 } }, 'succeeded'],
  ];
  for (const [input, expected] of cases) {
    const classified = S.classifyActionMemoryOutcome(input);
    assert.equal(classified.status, expected, JSON.stringify(input));
    assert.equal(classified.success, expected === 'succeeded');
  }
});

test('StreamProcessor records returned failure shapes as non-success outcomes and unwraps controller metadata', async () => {
  const outcomes = [];
  const returned = {
    'tc-error': { error: 'returned error' },
    'tc-ok-false': { ok: false },
    'tc-success-false': { success: false },
    'tc-denied': { denied: true },
    'tc-exit': { exitCode: 2 },
    'tc-controller': {
      __memdaActionMemoryExecutionV1: true,
      result: { content: 'raw result stays visible' },
      controller: { ok: false, error: 'controller rejected execution' },
    },
    'tc-success': { content: 'ok' },
  };
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        for (const id of Object.keys(returned)) {
          yield { type: 'tool_call', data: { id, name: 'read_file', input: { file_path: `${id}.js` } } };
        }
        yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
      },
    },
    model: 'fake-1',
    toolExecutor: async (call) => returned[call.id],
    recordToolOutcome: (event) => outcomes.push(event),
    now: () => '2026-07-16T10:00:00.000Z',
  });

  const turn = await processor.runTurn({
    sessionId: 's-return-shapes',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect files' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });
  const byId = new Map(outcomes.map((event) => [event.toolCallId, event.outcome]));
  for (const id of ['tc-error', 'tc-ok-false', 'tc-success-false', 'tc-exit', 'tc-controller']) {
    assert.equal(byId.get(id).status, 'failed', id);
    assert.equal(byId.get(id).success, false, id);
  }
  assert.equal(byId.get('tc-denied').status, 'blocked');
  assert.equal(byId.get('tc-denied').success, false);
  assert.equal(byId.get('tc-success').status, 'succeeded');
  assert.equal(byId.get('tc-success').success, true);
  assert.deepEqual(
    turn.toolResults.find((item) => item.toolCallId === 'tc-controller').result,
    { content: 'raw result stays visible' },
  );
});

test('StreamProcessor strips recovered DSML calls for tools that are not exposed', async () => {
  const provider = {
    type: 'deepseek',
    async chat() {
      return {
        content: `Unsupported call.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="run_shell">
<｜｜DSML｜｜parameter name="command" string="true">echo blocked</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
        toolCalls: [],
        stopReason: 'end_turn',
      };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'deepseek-v4-pro',
    toolExecutor: async () => {
      throw new Error('should not execute');
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-dsml-blocked',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.text, 'Unsupported call.');
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.next, 'stop');
});

test('StreamProcessor persists a native offered-tool refusal as one blocked JSONL tool result', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offered-tool-refusal-'));
  try {
    const replay = new S.WorkspaceReplay({ sessionsDir: path.join(root, 'sessions') });
    const transcript = new S.CodingTranscript({ sessionId: 'native-refusal', replay, cwd: root });
    let executions = 0;
    const processor = new S.StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          yield { type: 'tool_call', data: { id: 'native-refusal-call', name: 'list_directory', input: {} } };
          yield { type: 'finish', data: { stopReason: 'tool_use' } };
        },
      },
      model: 'fake',
      transcript,
      toolExecutor: async () => { executions += 1; return { ok: true }; },
    });
    const turn = await processor.runTurn({
      sessionId: 'native-refusal', cwd: root, messages: [], tools: [{ name: 'read_file' }],
    });
    const state = await replay.rebuildState('native-refusal', { cwd: root });
    const blocked = state.tools.filter((part) => part.data?.state === 'blocked');

    assert.equal(executions, 0);
    assert.equal(turn.toolResults.length, 1);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].data.toolCallId, 'native-refusal-call');
    assert.equal(blocked[0].data.code, 'MEMDA_TOOL_NOT_OFFERED');
    assert.equal(state.parts.some((part) => part.partType === 'lane_event'
      && part.data?.name === S.EventName.TOOL_STARTED
      && part.data?.data?.toolCallId === 'native-refusal-call'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor writes the real TOOL_STARTED lane schema only for an offered execution', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offered-tool-lane-start-'));
  try {
    const replay = new S.WorkspaceReplay({ sessionsDir: path.join(root, 'sessions') });
    const transcript = new S.CodingTranscript({ sessionId: 'offered-lane-start', replay, cwd: root });
    const processor = new S.StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          yield { type: 'tool_call', data: { id: 'offered-lane-call', name: 'read_file', input: { file_path: 'a.js' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use' } };
        },
      },
      model: 'fake', transcript,
      toolExecutor: async () => ({ content: 'ok' }),
    });
    await processor.runTurn({
      sessionId: 'offered-lane-start', cwd: root, messages: [], tools: [{ name: 'read_file' }],
    });
    const state = await replay.rebuildState('offered-lane-start', { cwd: root });
    const starts = state.parts.filter((part) => part.partType === 'lane_event'
      && part.data?.name === S.EventName.TOOL_STARTED
      && part.data?.data?.toolCallId === 'offered-lane-call');
    const running = state.tools.filter((part) => part.data?.state === 'running'
      && part.data?.toolCallId === 'offered-lane-call');

    assert.equal(starts.length, 1);
    assert.equal(running.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor durably records synthetic dropped recovery metadata from its pre-await offered snapshot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offered-tool-synthetic-'));
  try {
    let release;
    const providerWait = new Promise((resolve) => { release = resolve; });
    let signalEntered;
    const entered = new Promise((resolve) => { signalEntered = resolve; });
    let actualRequest;
    let executions = 0;
    const tools = [{ name: 'read_file', input_schema: { type: 'object' } }];
    const replay = new S.WorkspaceReplay({ sessionsDir: path.join(root, 'sessions') });
    const transcript = new S.CodingTranscript({ sessionId: 'synthetic-dropped', replay, cwd: root });
    const processor = new S.StreamProcessor({
      provider: {
        type: 'deepseek',
        async chat(request) {
          actualRequest = request;
          signalEntered();
          await providerWait;
          return {
            content: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="run_shell">\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>',
            toolCalls: [], stopReason: 'end_turn',
          };
        },
      },
      model: 'deepseek',
      transcript,
      toolExecutor: async () => { executions += 1; return { ok: true }; },
    });
    const pending = processor.runTurn({ sessionId: 'synthetic-dropped', cwd: root, messages: [], tools });
    await entered;
    actualRequest.tools[0].name = 'run_shell';
    actualRequest.tools.push({ name: 'run_shell' });
    release();
    const turn = await pending;
    const state = await replay.rebuildState('synthetic-dropped', { cwd: root });
    const recovery = state.parts.find((part) => part.partType === 'text_tool_call_recovery');

    assert.deepEqual(turn.toolCalls, []);
    assert.equal(executions, 0);
    assert.ok(recovery);
    assert.deepEqual(recovery.data.recovered, []);
    assert.equal(recovery.data.dropped.length, 1);
    assert.equal(recovery.data.dropped[0].name, 'run_shell');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor drops explicit-empty streamed and synthetic DSML requests without execution', async () => {
  for (const [kind, provider] of [
    ['streamed', {
      type: 'deepseek',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="run_shell">\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    }],
    ['synthetic', {
      type: 'deepseek',
      async chat() {
        return { content: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="run_shell">\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>', toolCalls: [], stopReason: 'end_turn' };
      },
    }],
  ]) {
    const records = [];
    let executions = 0;
    const processor = new S.StreamProcessor({
      provider, model: 'deepseek',
      transcript: { appendPart: (record) => records.push(record) },
      toolExecutor: async () => { executions += 1; return { ok: true }; },
    });
    const result = await processor.runTurn({ sessionId: `empty-${kind}`, cwd: '/tmp', messages: [], tools: [] });
    const recovery = records.find((record) => record.partType === 'text_tool_call_recovery');
    assert.equal(executions, 0, kind);
    assert.deepEqual(result.toolCalls, [], kind);
    assert.equal(recovery.data.dropped[0].name, 'run_shell', kind);
  }
});

test('StreamProcessor admits canonical search_files recovery only when the resulting glob is offered', async () => {
  for (const { label, tools, expected } of [
    { label: 'glob', tools: [{ name: 'glob' }], expected: ['glob'] },
    { label: 'search-files', tools: [{ name: 'search_files' }], expected: [] },
  ]) {
    const records = [];
    const executed = [];
    const processor = new S.StreamProcessor({
      provider: {
        type: 'deepseek',
        async *chatStream() {
          yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="search_files">\n<｜｜DSML｜｜parameter name="pattern" string="true">src/**/*.js</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
          yield { type: 'finish', data: { stopReason: 'end_turn' } };
        },
      },
      model: 'deepseek',
      transcript: { appendPart: (record) => records.push(record) },
      toolExecutor: async (call) => { executed.push(call.name); return { ok: true }; },
    });
    const result = await processor.runTurn({ sessionId: `canonical-${label}`, cwd: '/tmp', messages: [], tools });
    assert.deepEqual(executed, expected, label);
    if (label === 'glob') assert.equal(result.toolCalls[0].name, 'glob');
    else {
      assert.deepEqual(result.toolCalls, []);
      const recovery = records.find((record) => record.partType === 'text_tool_call_recovery');
      assert.equal(recovery.data.dropped[0].name, 'glob');
    }
  }
});

test('StreamProcessor recovers DSML tool calls from native text streams at finish', async () => {
  const records = [];
  const executed = [];
  const provider = {
    type: 'native-stream',
    async *chatStream() {
      yield {
        type: 'text_delta',
        data: {
          text: `Streaming prefix.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="read_file">
<｜｜DSML｜｜parameter name="file_path" string="true">README.md</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
        },
      };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 3, output: 4 }, model: 'native-1', provider: 'native-stream' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'native-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async (call) => {
      executed.push(call);
      return { content: 'readme' };
    },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-native-dsml',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.text, 'Streaming prefix.');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'read_file');
  assert.equal(executed.length, 1);
  assert.equal(records.some((row) => row.partType === 'text_tool_call_recovery'), true);
});

test('StreamProcessor persists mixed native and recovered call pairs in the isolated transcript', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-mixed-settlement-'));
  try {
    let signalNativeStarted;
    const nativeStarted = new Promise((resolve) => { signalNativeStarted = resolve; });
    let releaseNative;
    const nativeReleased = new Promise((resolve) => { releaseNative = resolve; });
    let recovered;
    const recoveryObserved = new Promise((resolve) => { recovered = resolve; });
    const replay = new S.WorkspaceReplay({ sessionsDir: path.join(root, 'sessions') });
    const transcript = new S.CodingTranscript({ sessionId: 'mixed-settlement', replay, cwd: root });
    const executed = [];
    const processor = new S.StreamProcessor({
      provider: {
        type: 'native-stream',
        async *chatStream() {
          yield { type: 'tool_call', data: { id: 'native-read', name: 'read_file', input: { file_path: 'README.md' } } };
          yield { type: 'text_delta', data: { text: '<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="list_directory">\n<｜｜DSML｜｜parameter name="directory" string="true">.</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>' } };
          yield { type: 'finish', data: { stopReason: 'tool_use' } };
        },
      },
      model: 'native-1',
      transcript,
      toolExecutor: async (call) => {
        executed.push(call.id);
        if (call.id === 'native-read') {
          signalNativeStarted();
          await nativeReleased;
        }
        return { settled: call.id };
      },
    });
    processor.on('event', (event) => {
      if (event.type === 'text_tool_call_recovery') recovered();
    });
    const pending = processor.runTurn({
      sessionId: 'mixed-settlement', cwd: root, messages: [],
      tools: [{ name: 'read_file' }, { name: 'list_directory' }],
    });
    await Promise.all([nativeStarted, recoveryObserved]);
    assert.deepEqual(executed, ['native-read']);
    releaseNative();
    const turn = await pending;
    const state = await replay.rebuildState('mixed-settlement', { cwd: root });
    const calls = state.parts.filter((part) => part.partType === 'tool' && part.data?.state === 'pending');
    const results = state.parts.filter((part) => part.partType === 'tool' && part.data?.state === 'completed');

    assert.equal(executed.length, 2);
    assert.deepEqual(calls.map((part) => part.data.toolCallId), turn.toolCalls.map((call) => call.id));
    assert.deepEqual(results.map((part) => part.data.toolCallId), turn.toolResults.map((entry) => entry.toolCallId));
    assert.deepEqual(turn.toolResults.map((entry) => entry.toolCallId), turn.toolCalls.map((call) => call.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor returns tool errors to the model instead of stopping', async () => {
  const records = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tool-1', name: 'edit_file', input: { file_path: 'a.js' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 2 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async () => { throw new Error('no match'); },
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's1',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'edit' }],
    tools: [{ name: 'edit_file', input_schema: { type: 'object' } }],
  });

  assert.equal(result.status, 'finished');
  assert.equal(result.next, 'continue');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.toolErrors, ['no match']);
  assert.equal(result.toolResultMessage.content[0].is_error, true);
  assert.match(result.toolResultMessage.content[0].content, /no match/);
  assert.equal(records.some((row) => row.partType === 'tool' && row.data.state === 'error'), true);
});

test('an auth-shaped 401 tool error becomes an instructive is_error result and an AUTH_INTERACTIVE lane event, turn not aborted', async () => {
  const records = [];
  const laneEvents = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tool-auth-1', name: 'mcp__atlassian__search', input: { query: 'x' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 2 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const authError = new Error('unauthorized');
  authError.status = 401;
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async () => { throw authError; },
    now: () => '2026-04-29T10:00:00.000Z',
  });
  processor.on('event', (event) => {
    if (event.type === 'lane_event') laneEvents.push(event.data);
  });

  const result = await processor.runTurn({
    sessionId: 's-auth',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'search' }],
    tools: [{ name: 'mcp__atlassian__search', input_schema: { type: 'object' } }],
  });

  // The seam's return, not a full turn: the turn is reported finished/continue,
  // never aborted by the auth-interactive classification.
  assert.equal(result.status, 'finished');
  assert.equal(result.next, 'continue');
  const expectedInstructiveMessage = "mcp__atlassian__search (server 'atlassian') requires interactive authentication "
    + 'that this headless run cannot complete. A human must authorize it (browser consent). Do not retry this tool '
    + 'in this run; report the missing access in your answer and continue without it.';
  // Assert via the seam's return (the record pushed to state.toolResults,
  // surfaced here as toolErrors) -- exact equality to instructiveMessage.
  assert.deepEqual(result.toolErrors, [expectedInstructiveMessage]);
  assert.equal(result.toolResultMessage.content[0].is_error, true);
  // toolResultMessage() stringifies the {error} envelope for the model, so the
  // rendered tool_result content CONTAINS the instructive message verbatim.
  assert.equal(
    result.toolResultMessage.content[0].content,
    JSON.stringify({ error: expectedInstructiveMessage }),
  );

  const failedEvent = laneEvents.find((event) => event.name === 'tool.failed');
  assert.ok(failedEvent, 'expected a TOOL_FAILED lane event');
  assert.equal(failedEvent.failureClass, 'auth_interactive');
  assert.equal(failedEvent.data.authServer, 'atlassian');
});

test('StreamProcessor stores large tool outputs as durable transcript artifacts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-artifact-stream-'));
  try {
    const sessionsDir = path.join(root, 'sessions');
    const replay = new S.WorkspaceReplay({ sessionsDir, now: () => '2026-04-29T10:00:00.000Z' });
    const transcript = new S.CodingTranscript({
      sessionId: 'artifact-s1',
      replay,
      cwd: root,
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const artifactStore = new S.ArtifactStore({
      artifactsDir: path.join(root, 'artifacts'),
      maxInlineBytes: 100,
      previewBytes: 40,
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'tool-big', name: 'run_shell', input: { command: 'npm test' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      },
    };
    const processor = new S.StreamProcessor({
      provider,
      model: 'fake-1',
      transcript,
      artifactStore,
      toolExecutor: async () => ({ stdout: 'x'.repeat(1000), exitCode: 0 }),
      now: () => '2026-04-29T10:00:00.000Z',
    });

    const result = await processor.runTurn({
      sessionId: 'artifact-s1',
      cwd: root,
      messages: [{ role: 'user', content: 'run tests' }],
      tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
    });

    const toolResult = result.toolResults[0].result;
    assert.equal(toolResult.truncated, true);
    assert.equal(toolResult.artifact.kind, 'tool_output');
    assert.equal(fs.existsSync(toolResult.artifact.path), true);
    assert.match(fs.readFileSync(toolResult.artifact.path, 'utf8'), /"stdout"/);

    const state = await replay.rebuildState('artifact-s1');
    assert.equal(state.artifacts.length, 1);
    assert.equal(state.artifacts[0].data.artifact.artifactId, toolResult.artifact.artifactId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor stores typed visual/document artifacts from tool results', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-typed-artifact-stream-'));
  try {
    const previewPath = path.join(root, 'preview.jpg');
    fs.writeFileSync(previewPath, Buffer.from([1, 2, 3, 4]));
    const sessionsDir = path.join(root, 'sessions');
    const replay = new S.WorkspaceReplay({ sessionsDir, now: () => '2026-04-29T10:00:00.000Z' });
    const transcript = new S.CodingTranscript({
      sessionId: 'typed-artifact-s1',
      replay,
      cwd: root,
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const artifactStore = new S.ArtifactStore({
      artifactsDir: path.join(root, 'artifacts'),
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'tool-preview', name: 'pdf_render_pages', input: { file_path: 'doc.pdf' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      },
    };
    const processor = new S.StreamProcessor({
      provider,
      model: 'fake-1',
      transcript,
      artifactStore,
      toolExecutor: async () => ({
        ok: true,
        path: path.join(root, 'doc.pdf'),
        preview_paths: [previewPath],
      }),
      now: () => '2026-04-29T10:00:00.000Z',
    });

    await processor.runTurn({
      sessionId: 'typed-artifact-s1',
      cwd: root,
      messages: [{ role: 'user', content: 'render pdf' }],
      tools: [{ name: 'pdf_render_pages', input_schema: { type: 'object' } }],
    });

    const state = await replay.rebuildState('typed-artifact-s1');
    assert.equal(state.artifacts.length, 1);
    assert.equal(state.artifacts[0].data.artifact.kind, 'pdf_page_preview');
    assert.equal(fs.existsSync(state.artifacts[0].data.artifact.path), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});