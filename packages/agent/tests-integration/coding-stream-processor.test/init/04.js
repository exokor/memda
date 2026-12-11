'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



test('StreamProcessor persists post-edit diagnostics as replayable transcript parts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-diagnostic-stream-'));
  try {
    const sessionsDir = path.join(root, 'sessions');
    const replay = new S.WorkspaceReplay({ sessionsDir, now: () => '2026-04-29T10:00:00.000Z' });
    const transcript = new S.CodingTranscript({
      sessionId: 'diag-s1',
      replay,
      cwd: root,
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'edit-1', name: 'edit_file', input: { file_path: 'a.js' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      },
    };
    const processor = new S.StreamProcessor({
      provider,
      model: 'fake-1',
      transcript,
      toolExecutor: async () => ({ edited: true, _lsp: 'a.js:1:1 error TS1000: Missing semicolon' }),
      now: () => '2026-04-29T10:00:00.000Z',
    });

    await processor.runTurn({
      sessionId: 'diag-s1',
      cwd: root,
      messages: [{ role: 'user', content: 'edit' }],
      tools: [{ name: 'edit_file', input_schema: { type: 'object' } }],
    });

    const state = await replay.rebuildState('diag-s1');
    assert.equal(state.diagnostics.length, 1);
    assert.equal(state.diagnostics[0].data.source, 'lsp');
    assert.match(state.diagnostics[0].data.message, /TS1000/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('StreamProcessor flags successful verification after edits', async () => {
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'edit-1', name: 'write_file', input: { file_path: 'a.js', content: 'ok' } } };
      yield { type: 'tool_call', data: { id: 'test-1', name: 'run_shell', input: { command: 'npm test' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 2 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    toolExecutor: async (call) => call.name === 'run_shell' ? { stdout: 'pass' } : { ok: true },
  });

  const result = await processor.runTurn({
    sessionId: 's1',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'edit and test' }],
    tools: [
      { name: 'write_file', input_schema: { type: 'object' } },
      { name: 'run_shell', input_schema: { type: 'object' } },
    ],
  });

  assert.equal(result.hadEdit, true);
  assert.equal(result.verified, true);
  assert.equal(result.next, 'continue');
});

test('withStreamFallback converts non-streaming chat responses into stream events', async () => {
  const provider = S.withStreamFallback({
    type: 'fake-chat',
    async chat() {
      return {
        content: 'done',
        toolCalls: [{ id: 'tc-1', name: 'noop', input: {} }],
        usage: { input: 1, output: 1 },
        model: 'fake-chat-1',
        provider: 'fake-chat',
      };
    },
  });

  const events = [];
  for await (const event of provider.chatStream({ model: 'fake-chat-1', messages: [] })) {
    events.push(event.type);
  }
  assert.deepEqual(events, ['text_delta', 'tool_call', 'finish']);
});

test('runAgentLoop uses the stream processor by default', async () => {
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'streamed answer' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('say hi', {
    cwd: process.cwd(),
    provider,
    model: 'fake-1',
    tools: [],
  });

  assert.equal(result.success, true, JSON.stringify({ exitCode: result.exitCode, next: result.next, stopReason: result.stopReason, stoppedEarly: result.stoppedEarly, output: String(result.output || '').slice(0, 200) }));
  assert.equal(result.output, 'streamed answer');
  assert.equal(result.next, 'stop');
  assert.deepEqual(result.usage, { input: 2, output: 3 });
});

test('runAgentLoop routes a real tool outcome to the injected live audit writer', async () => {
  const middleware = new S.CodingMiddleware();
  await middleware.registerTool('audit_echo', {
    description: 'Return a value for audit integration.',
    input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    execute: async ({ value }) => ({ value }),
  });
  const recorded = [];
  let closeCalls = 0;
  const actionMemoryWriter = {
    enqueueToolOutcome(event) { recorded.push(event); return true; },
    async close() { closeCalls += 1; },
  };
  function providerFor(sessionSuffix) {
    let turns = 0;
    return {
      type: 'fake',
      async *chatStream() {
        turns += 1;
        if (turns === 1) {
          yield { type: 'tool_call', data: { id: `tc-live-${sessionSuffix}`, name: 'audit_echo', input: { value: sessionSuffix } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', model: 'fake-1', provider: 'fake' } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'done' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', model: 'fake-1', provider: 'fake' } };
      },
    };
  }
  const [first, second] = await Promise.all(['one', 'two'].map((suffix) => S.orchestrator.runAgentLoop(`echo ${suffix}`, {
    cwd: process.cwd(),
    provider: providerFor(suffix),
    model: 'fake-1',
    middleware,
    tools: [{ name: 'audit_echo', input_schema: { type: 'object' } }],
    actionMemoryAuditWrites: true,
    actionMemoryWriter,
    maxTurns: 3,
    benchmark: true,
  })));

  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded.map((event) => event.toolCallId).sort(), ['tc-live-one', 'tc-live-two']);
  assert.deepEqual(recorded.map((event) => event.context.taskText).sort(), ['echo one', 'echo two']);
  assert.ok(recorded.every((event) => event.model.provider === 'fake'));
  assert.equal(closeCalls, 0, 'individual sessions must not close a caller-owned writer');
});

test('runAgentLoop folds a mid-stream interjection into the next provider step before tools', async () => {
  const middleware = new S.CodingMiddleware();
  const executed = [];
  await middleware.registerTool('capture_instruction', {
    description: 'Capture the corrected instruction.',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (args) => { executed.push(args.value); return { captured: args.value }; },
  });
  const inputQueue = new S.InputQueue();
  const records = [];
  let firstRequestReady;
  const started = new Promise((resolve) => { firstRequestReady = resolve; });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      if (calls === 1) {
        yield { type: 'text_delta', data: { text: 'I am following the old instruction. ' } };
        firstRequestReady();
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
        throw request.signal.reason;
      }
      if (calls === 2) {
        const history = JSON.stringify(request.messages);
        assert.match(history, /preceding assistant turn was interrupted/i);
        assert.match(history, /Use the existing helper instead/);
        assert.match(history, /I am following the old instruction/);
        yield { type: 'tool_call', data: { id: 'corrected-tool', name: 'capture_instruction', input: { value: 'Use the existing helper instead' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 2, output: 1 }, model: 'fake-1', provider: 'fake' } };
        return;
      }
      assert.match(JSON.stringify(request.messages), /Use the existing helper instead/);
      assert.match(JSON.stringify(request.messages), /captured/);
      yield { type: 'text_delta', data: { text: 'Applied the corrected instruction.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 2 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const transcript = {
    appendPart(record) { records.push(record); },
    appendRuntimeEvent(record) { records.push({ partType: 'runtime_event', data: record }); },
    appendLaneEvent() {},
  };

  const run = S.orchestrator.runAgentLoop('begin', {
    cwd: process.cwd(), provider, model: 'fake-1', tools: [], middleware,
    inputQueue, transcript, maxTurns: 4, benchmark: true,
  });
  await started;
  inputQueue.push({
    source: 'interject', text: 'Use the existing helper instead', clientMessageId: 'interject-1',
  });
  const result = await run;

  assert.equal(result.success, true);
  assert.equal(calls, 3);
  assert.deepEqual(executed, ['Use the existing helper instead']);
  assert.match(result.output, /I am following the old instruction/);
  assert.match(result.output, /Applied the corrected instruction/);
  assert.ok(records.some((record) => record.partType === 'interrupted_turn'));
  assert.ok(records.some((record) => record.partType === 'runtime_event' && record.data?.type === 'turn.steered'));
});

test('runAgentLoop continues after steering aborts a hung tool with strict paired history', async () => {
  const { assertToolPairing } = require('../../../llm/message-guard');
  const middleware = new S.CodingMiddleware();
  let toolStarted;
  const didStart = new Promise((resolve) => { toolStarted = resolve; });
  await middleware.registerTool('hang_tool', {
    description: 'A test tool that ignores cancellation.',
    input_schema: { type: 'object', properties: {} },
    execute: async () => {
      toolStarted();
      return new Promise(() => {});
    },
  });
  const inputQueue = new S.InputQueue();
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'hung-steering-tool', name: 'hang_tool', input: {} } };
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
        throw request.signal.reason;
      }
      assert.doesNotThrow(() => assertToolPairing(request.messages, { provider: 'fake', strict: true }));
      assert.match(JSON.stringify(request.messages), /\[interrupted: Sampling interrupted by user steering\]/);
      assert.match(JSON.stringify(request.messages), /Use the fallback path/);
      yield { type: 'text_delta', data: { text: 'Continued safely after the interruption.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 2 } } };
    },
  };

  const run = S.orchestrator.runAgentLoop('begin', {
    cwd: process.cwd(), provider, model: 'fake-1', tools: [], middleware,
    inputQueue, maxTurns: 3, benchmark: true,
  });
  await didStart;
  inputQueue.push({ source: 'interject', text: 'Use the fallback path', clientMessageId: 'hung-interject' });
  const result = await run;

  assert.equal(result.success, true);
  assert.equal(calls, 2);
  assert.match(result.output, /Continued safely/);
});

test('runAgentLoop stream processor applies fast Gemma4 middleware params', async () => {
  let capturedRequest = null;
  const provider = {
    type: 'ollama',
    async *chatStream(request) {
      capturedRequest = request;
      yield { type: 'text_delta', data: { text: 'streamed answer' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 }, model: 'gemma4:e4b', provider: 'ollama' } };
    },
  };

  // `tools: []` alone does not produce a zero-tool turn: coding-orchestrator.js
  // unconditionally appends the browser tool set (createBrowserToolDefinitions,
  // gated only by env var MEMDA_BROWSER_USE, not an opts field), and defaults
  // task delegation, MCP, and skill tools all to enabled (enableTaskTool/
  // enableMcpTools/enableSkillTools default true unless explicitly set to
  // false) regardless of the caller-supplied `tools` array, which only
  // controls the CODING_TOOLS baseline. Pre-existing at HEAD, this test
  // asserted thinking:true / reasoningEffort:'max' — the "no tools available"
  // branch of applyOpenWeightCodingReasoningDefaults() in
  // tools/builtin-middleware.js — while every one of those always-on
  // capability tools was still active, so ctx.toolsAvailable was actually
  // true and the middleware correctly took the disableThinking branch
  // instead (thinking:false). The test's own premise (a genuinely tool-less
  // turn) was never met. Disable every always-on tool source so the
  // fixture actually reaches the branch its assertions describe.
  const previousBrowserUse = process.env.MEMDA_BROWSER_USE;
  process.env.MEMDA_BROWSER_USE = '0';
  try {
    await S.orchestrator.runAgentLoop('say hi', {
      cwd: process.cwd(),
      provider,
      model: 'gemma4:e4b',
      tools: [],
      maxTurns: 1,
      enableTaskTool: false,
      enableMcpTools: false,
      enableSkillTools: false,
    });
  } finally {
    if (previousBrowserUse === undefined) delete process.env.MEMDA_BROWSER_USE;
    else process.env.MEMDA_BROWSER_USE = previousBrowserUse;
  }

  assert.equal(capturedRequest.temperature, 0);
  assert.equal(capturedRequest.maxTokens, 16384);
  assert.equal(capturedRequest.thinking, true);
  assert.equal(capturedRequest.reasoningEffort, 'max');
  assert.equal(capturedRequest.options.num_ctx, 16384);
  assert.equal(capturedRequest.keepAlive, '5m');
});

test('runAgentLoop stream processor disables Gemma4 thinking on tool turns', async () => {
  let capturedRequest = null;
  const provider = {
    type: 'ollama',
    async *chatStream(request) {
      capturedRequest = request;
      yield { type: 'text_delta', data: { text: 'inspected with tools' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 }, model: 'gemma4:e4b', provider: 'ollama' } };
    },
  };

  await S.orchestrator.runAgentLoop('inspect package.json', {
    cwd: process.cwd(),
    provider,
    model: 'gemma4:e4b',
    tools: [{
      name: 'read_file',
      description: 'Read file.',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    }],
    maxTurns: 2,
  });

  assert.equal(capturedRequest.thinking, false);
  assert.equal(capturedRequest.maxTokens, 16384);
  assert.equal(capturedRequest.options.num_ctx, 16384);
  assert.equal(capturedRequest.keepAlive, '5m');
  assert.ok(capturedRequest.tools.length > 0);
});

test('runAgentLoop honors explicit coding reasoning overrides', async () => {
  let capturedRequest = null;
  const provider = {
    type: 'ollama',
    async *chatStream(request) {
      capturedRequest = request;
      yield { type: 'text_delta', data: { text: 'direct answer' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'gemma4:e4b', provider: 'ollama' } };
    },
  };

  await S.orchestrator.runAgentLoop('say hi', {
    cwd: process.cwd(),
    provider,
    model: 'gemma4:e4b',
    tools: [],
    maxTurns: 1,
    thinking: false,
    reasoningEffort: 'low',
  });

  assert.equal(capturedRequest.thinking, false);
  assert.equal(capturedRequest.reasoningEffort, 'low');
});

test('runAgentLoop stream processor continues after tool results', async () => {
  const middleware = new S.CodingMiddleware();
  middleware.use('tool.before', async (ctx, toolName, input) => {
    if (toolName === 'middleware_echo') return { ...input, value: `${input.value}-before` };
    return input;
  });
  middleware.use('tool.after', async (ctx, toolName, input, result) => {
    if (toolName === 'middleware_echo') return { echoed: `${result.echoed}-after` };
    return result;
  });
  await middleware.registerTool('middleware_echo', {
    description: 'Echo a value',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (args) => ({ echoed: args.value }),
  });

  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls++;
      if (calls === 1) {
        yield { type: 'text_delta', data: { text: 'I will call a tool.' } };
        yield { type: 'tool_call', data: { id: 'echo-1', name: 'middleware_echo', input: { value: 'from-turn-1' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 4 }, model: 'fake-1', provider: 'fake' } };
        return;
      }
      assert.match(JSON.stringify(request.messages), /from-turn-1-before-after/);
      yield { type: 'text_delta', data: { text: 'Tool result integrated.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 5, output: 6 }, model: 'fake-1', provider: 'fake' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('call tool then finish', {
    cwd: process.cwd(),
    provider,
    model: 'fake-1',
    tools: [],
    middleware,
    maxTurns: 4,
  });

  assert.equal(result.success, true);
  assert.equal(calls, 2);
  assert.doesNotMatch(result.output, /I will call a tool/);
  assert.match(result.output, /Tool result integrated/);
  assert.deepEqual(result.usage, { input: 8, output: 10 });
  assert.equal(result.log.length, 2);
});

test('runAgentLoop writes exactly one lane event per tool when event spine is enabled', async () => {
  const middleware = new S.CodingMiddleware();
  await middleware.registerTool('middleware_echo', {
    description: 'Echo a value',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (args) => ({ echoed: args.value }),
  });

  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'echo-1', name: 'middleware_echo', input: { value: 'one' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'done' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const laneEvents = [];
  const transcript = {
    appendPart() {},
    appendRuntimeEvent() {},
    appendLaneEvent(event) { laneEvents.push(event); },
  };

  await S.orchestrator.runAgentLoop('call tool then finish', {
    cwd: process.cwd(),
    provider,
    model: 'fake-1',
    tools: [],
    middleware,
    transcript,
    maxTurns: 3,
  });

  assert.equal(laneEvents.filter((event) => event.name === 'tool.started').length, 1);
  assert.equal(laneEvents.filter((event) => event.name === 'tool.finished').length, 1);
});

// `no_progress_guard` self-tags streamStatus='error' (a run
// that repeats the same read-only inspection call in a loop), which used to
// silently disqualify it from `buildStoppedEarlyNotice` (coding-orchestrator.js
// gated notice generation on `streamStatus !== 'error'`). The user got a raw
// error blob with no next action instead of the "stopped early, here's why"
// card the notice exists to produce. This drives the guard to actually trip
// (repeat the identical `list_directory` call past the 3-call threshold, twice,
// to also cross the default max-blocks=2 cap) and asserts the notice fires
// while the exitCode=-1 (`success:false`) contract is preserved.
test('no_progress_guard reaches buildStoppedEarlyNotice instead of a bare error', async () => {
  // Use the process temp root rather than the user's home. Hermetic runners
  // intentionally deny writes outside their isolated writable roots, and the
  // run's cwd is the local-tool project boundary for this test.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-progress-guard-test-'));
  // no-progress-guard.js's OWN block-result hash differs from the real tool's
  // result hash, so after ONE block the accumulated trailing-signature window
  // contains two different result hashes and `outputsDiffer` permanently
  // stops re-blocking that exact signature (a separate, pre-existing quirk
  // outside scope). Set noProgressGuardMaxBlocks:1 so this test's
  // assertion — that reaching `no_progress_guard` produces the notice —
  // doesn't depend on that second-block accumulation working.
  try {
    const repeatedCall = { id: 'ls', name: 'list_directory', input: { directory: '.' } };
    let calls = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        calls += 1;
        // Same tool, same input, every turn — this is exactly the doom-loop
        // shape no-progress-guard.js exists to catch.
        yield { type: 'tool_call', data: { id: `${repeatedCall.id}-${calls}`, name: repeatedCall.name, input: repeatedCall.input } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      },
    };
    const spineEvents = [];
    const transcript = {
      appendPart(record) { if (record?.data?.type) spineEvents.push(record.data); },
      // RuntimeEventWriter._appendTranscript prefers appendRuntimeEvent over
      // appendPart when both exist — must capture here too or run.stopped_early
      // (routed through the orchestrator's internal event spine) never reaches
      // this stub's spineEvents.
      appendRuntimeEvent(data) { if (data?.type) spineEvents.push(data); },
      appendLaneEvent() {},
    };

    const result = await S.orchestrator.runAgentLoop('list the directory repeatedly', {
      cwd,
      provider,
      model: 'fake-1',
      tools: [{ name: 'list_directory' }],
      transcript,
      maxTurns: 10,
      headless: true, // askEnabled=false: repeats block immediately instead of asking permission
      noProgressGuardMaxBlocks: 1,
    });

    // The exitCode=-1 contract for a genuine stop-condition is untouched —
    // this is what makes it safe to widen the notice gate without breaking
    // callers keying off `success`.
    assert.equal(result.success, false);
    // Names the cause, not raw JSON — and does NOT read like the old
    // silent disqualification (a bare stack/JSON blob with no next action).
    assert.match(result.output, /I stopped before finishing/i, 'the stopped-early notice fired for an error-classified turn');
    assert.doesNotMatch(result.output, /^\s*\{"/, 'not a raw JSON blob');
    // no_progress_guard specifically reached the notice (not some
    // other stop reason it happened to share a code path with).
    assert.match(result.output, /no.progress|repeated.*loop|inspection loop/i);
    const stoppedEvent = spineEvents.find((data) => data.type === 'run.stopped_early');
    assert.ok(stoppedEvent, 'run.stopped_early fired for no_progress_guard');
    assert.equal(stoppedEvent.data.reason, 'no_progress_guard');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('runAgentLoop stream fallback recovers DeepSeek DSML text tool calls', async () => {
  const middleware = new S.CodingMiddleware();
  await middleware.registerTool('middleware_echo', {
    description: 'Echo a value',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (args) => ({ echoed: args.value }),
  });

  let calls = 0;
  const provider = {
    type: 'deepseek',
    async chat(request) {
      calls++;
      if (calls === 1) {
        return {
          content: 'I will inspect first.\n\n'
            + '<｜｜DSML｜｜tool_calls>\n'
            + '<｜｜DSML｜｜invoke name="middleware_echo">\n'
            + '<｜｜DSML｜｜parameter name="value" string="true">from-dsml</｜｜DSML｜｜parameter>\n'
            + '</｜｜DSML｜｜invoke>\n'
            + '</｜｜DSML｜｜tool_calls>',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 3, output: 4 },
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      }
      assert.match(JSON.stringify(request.messages), /from-dsml/);
      return {
        content: 'Final answer after recovered tool.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 5, output: 6 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  };

  const result = await S.orchestrator.runAgentLoop('recover DSML', {
    cwd: process.cwd(),
    provider,
    model: 'deepseek-v4-pro',
    tools: [],
    middleware,
    maxTurns: 4,
  });

  assert.equal(result.success, true, JSON.stringify({ exitCode: result.exitCode, next: result.next, stopReason: result.stopReason, stoppedEarly: result.stoppedEarly, output: String(result.output || '').slice(0, 200) }));
  assert.equal(calls, 2);
  assert.doesNotMatch(result.output, /DSML|tool_calls|invoke name/);
  assert.doesNotMatch(result.output, /I will inspect first/);
  assert.match(result.output, /Final answer after recovered tool/);
  assert.deepEqual(result.log[0].toolCalls.map((call) => call.name), ['middleware_echo']);
});

test('runAgentLoop rolls a pair-atomic oversized tail into a bounded fresh window', async () => {
  const middleware = new S.CodingMiddleware();
  await middleware.registerTool('large_context_tool', {
    description: 'Return a large output',
    input_schema: { type: 'object', properties: {} },
    execute: async () => ({ output: 'important finding in src/app.js\n'.repeat(500) }),
  });

  const transcriptParts = [];
  const progressEvents = [];
  let regularCalls = 0;
  let secondTurnMessages = '';
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: [
          '<compaction-summary>',
          '  <session-intent>Inspect the large tool result and continue.</session-intent>',
          '  <action-sequence>Ran large_context_tool once.</action-sequence>',
          '  <artifact-trail>Important finding remains in src/app.js.</artifact-trail>',
          '  <breadcrumbs>Re-read src/app.js if exact detail is needed.</breadcrumbs>',
          '  <open-questions>Finish the inspection.</open-questions>',
          '</compaction-summary>',
        ].join('\n'),
      };
    },
    async *chatStream(request) {
      regularCalls++;
      if (regularCalls === 1) {
        yield { type: 'tool_call', data: { id: 'large-1', name: 'large_context_tool', input: {} } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 4 }, model: 'fake-1', provider: 'fake' } };
        return;
      }
      secondTurnMessages = JSON.stringify(request.messages);
      yield { type: 'text_delta', data: { text: 'continued after compaction' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 5, output: 6 }, model: 'fake-1', provider: 'fake' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('inspect a large result', {
    cwd: process.cwd(),
    provider,
    model: 'fake-1',
    tools: [],
    middleware,
    maxTurns: 4,
    compactionContextWindow: 1000,
    compactionThreshold: 0.25,
    compactionTailTokenBudget: 1,
    compactionKeepRecentUserTurns: 0,
    compactionDurability: 'ephemeral',
    transcript: {
      ensureSession() {},
      appendUserMessage() {},
      appendAssistantMessage() {},
      appendPart(record) { transcriptParts.push(record); },
    },
    artifactStore: new S.ArtifactStore({
      artifactsDir: path.join(S.testStorage.dir, 'artifacts'),
    }),
    onProgress: (event) => progressEvents.push(event),
  });

  assert.equal(result.success, true, result.stderr || result.output || JSON.stringify(result));
  assert.equal(result.status, 'finished');
  assert.equal(regularCalls, 2, 'the provider continues only after the oversized pair-atomic tail is replaced');
  assert.match(secondTurnMessages, /Compaction summary|Context was compacted/i);
  assert.match(result.output, /continued after compaction/i);
  assert.equal(transcriptParts.some((part) => part.partType === 'compaction'), false,
    'an explicitly ephemeral compaction must not claim a durable transcript checkpoint');
  assert.equal(progressEvents.some((event) => /Context compacted/i.test(event.message)), true);
});

test('runAgentLoop stream processor stops after edit plus passing tests', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-verify-'));
  try {
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name: 'stream-verify',
      scripts: { test: 'node test.js' },
    }));
    fs.writeFileSync(path.join(cwd, 'test.js'), 'process.exit(0);\n');

    let calls = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        calls++;
        if (calls > 1) {
          yield { type: 'text_delta', data: { text: 'Wrote done.txt and tests passed.' } };
          yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
          return;
        }
        yield { type: 'tool_call', data: { id: 'write-1', name: 'write_file', input: { file_path: path.join(cwd, 'done.txt'), content: 'ok\n' } } };
        yield { type: 'tool_call', data: { id: 'test-1', name: 'run_shell', input: { command: 'npm test' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 3, output: 4 }, model: 'fake-1', provider: 'fake' } };
      },
    };

    const progressEvents = [];
    const result = await S.orchestrator.runAgentLoop('write file and test', {
      cwd,
      provider,
      model: 'fake-1',
      maxTurns: 4,
      benchmark: true,
      interactive: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      onProgress: (event) => progressEvents.push(event),
    });

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(calls, 2, `verified tool work receives one tool-free final wrap-up\n${JSON.stringify({ status: result.status, stopReason: result.stopReason, completionAudit: result.completionAudit, finalization: { gates: result.finalization?.gates, blockers: result.finalization?.blockers }, log: result.log, progress: progressEvents.filter((event) => event.message).map(({ message, detail }) => ({ message, detail })) })}`);
    assert.equal(fs.existsSync(path.join(cwd, 'done.txt')), true, JSON.stringify(result.log));
    assert.equal(fs.readFileSync(path.join(cwd, 'done.txt'), 'utf8'), 'ok\n');
    assert.equal(progressEvents.some((event) => event.type === 'tool_call' && event.tool === 'write_file'), true);
    assert.equal(progressEvents.some((event) => event.type === 'tool_result' && event.tool === 'write_file'), true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('runAgentLoop stream processor continues after first-turn UX audit with no tools', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-no-tool-audit-'));
  try {
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name: 'stream-no-tool-audit',
      scripts: {
        test: 'node -e "const html=require(\'fs\').readFileSync(\'index.html\',\'utf8\'); if (!html.includes(\'Featured work\')) process.exit(1)"',
      },
    }, null, 2));
    fs.writeFileSync(path.join(cwd, 'index.html'), '<main><h1>Portfolio</h1><p>Contact me</p></main>\n');

    let calls = 0;
    let secondTurnMessages = '';
    const provider = {
      type: 'deepseek',
      async *chatStream(request) {
        calls++;
        if (calls === 1) {
          yield {
            type: 'text_delta',
            data: {
              text: `Critical Issues (Must Fix)

1. Lightbox missing aria and semantic role
What's wrong: No role="dialog". Fix: Add dialog ARIA.

Major Issues (Should Fix)
8. Contact section feels thin vs rest of site
What's wrong: The contact section is under-designed. Fix: Add simple contact card styling.

Implementing Fixes Now
Let me apply all critical and major fixes to the source files:`,
            },
          };
          yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 100, output: 50 }, model: 'deepseek-v4-pro', provider: 'deepseek' } };
          return;
        }

        if (calls === 3) {
          yield { type: 'text_delta', data: { text: 'Improved the Featured work UX and verified it.' } };
          yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 20, output: 10 }, model: 'deepseek-v4-pro', provider: 'deepseek' } };
          return;
        }

        secondTurnMessages = JSON.stringify(request.messages);
        yield { type: 'text_delta', data: { text: 'Applying the UX improvement and verifying it.\n' } };
        yield {
          type: 'tool_call',
          data: {
            id: 'edit-index',
            name: 'edit_file',
            input: {
              file_path: 'index.html',
              old_string: '<main><h1>Portfolio</h1><p>Contact me</p></main>',
              new_string: '<main><h1>Portfolio</h1><section aria-label="Featured work"><p>Improved UX</p></section><p>Contact me</p></main>',
            },
          },
        };
        yield { type: 'tool_call', data: { id: 'verify', name: 'run_shell', input: { command: 'npm test' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 160, output: 40 }, model: 'deepseek-v4-pro', provider: 'deepseek' } };
      },
    };

    const result = await S.orchestrator.runAgentLoop(
      '$focus-mode $ux-designer $web-dev-ux the example page could be clearer. Review the page and tidy its headings and spacing',
      {
        cwd,
        provider,
        model: 'deepseek-v4-pro',
        maxTurns: 4,
        benchmark: true,
        interactive: true,
        headless: true,
        headlessPolicy: 'allow',
        permissionTimeoutMs: 0,
        persistTranscript: false,
        completionAudit: false,
      },
    );

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(calls, 3, 'the tool turn is followed by one tool-free final wrap-up');
    assert.match(secondTurnMessages, /not complete/i);
    assert.match(secondTurnMessages, /Use the available tools now/i);
    assert.deepEqual(result.log[0].toolCalls, []);
    assert.deepEqual(result.log[1].toolCalls.map((call) => call.name), ['edit_file', 'run_shell']);
    assert.match(fs.readFileSync(path.join(cwd, 'index.html'), 'utf8'), /Featured work/, JSON.stringify(result.log));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});