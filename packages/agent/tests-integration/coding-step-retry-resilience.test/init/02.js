'use strict';
const S = require('../state');
const ptempCwd = require('../parts/01-temp-cwd');
const test = require('node:test');
const assert = require('node:assert/strict');



test('a simulated ten-minute run_shell timeout returns feedback to the model and the turn continues', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let providerCalls = 0;
  let executedTimeout = null;
  let sawTimeoutResult = false;
  const toolRegistry = {
    async getDefinitions() {
      return [{
        name: 'run_shell',
        description: 'run shell',
        input_schema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } } },
      }];
    },
    async execute(name, input) {
      assert.equal(name, 'run_shell');
      return S.runShell({
        ...input,
        runtime: {
          execWithForceKill: async (...args) => {
            executedTimeout = args.at(-1).timeoutMs;
            throw Object.assign(new Error('fake ten-minute timeout'), {
              killed: true,
              timedOut: true,
              signal: 'SIGTERM',
              stdout: 'partial build output',
              stderr: '',
            });
          },
        },
      });
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'ten-minute-shell', name: 'run_shell', input: { command: 'sleep 600', timeout_ms: 600_000 } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
        return;
      }
      sawTimeoutResult = JSON.stringify(request.messages).includes('retry with a larger timeout or split the work');
      yield { type: 'text_delta', data: { text: 'The shell timed out; I split the work and kept the turn alive.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('run a long build', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 3, toolRegistry,
  }));

  assert.equal(executedTimeout, 600_000);
  assert.equal(providerCalls, 2);
  assert.equal(sawTimeoutResult, true);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.match(result.output, /kept the turn alive/);
});

test('orchestrator replays a transiently failed retry-settlement projection before re-driving', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const records = [];
  let failRuntimeTurnOnce = true;
  const transcript = {
    ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {},
    appendLaneEvent(data) { records.push({ partType: 'lane_event', data }); },
    appendPart(record) {
      if (failRuntimeTurnOnce
          && record.partType === 'runtime_turn'
          && record.data?.status === 'cancelled') {
        failRuntimeTurnOnce = false;
        throw new Error('transient runtime-turn persistence failure');
      }
      records.push(record);
    },
  };
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('overloaded'), { status: 529 });
      yield { type: 'text_delta', data: { text: 'Recovered after settlement replay.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data?.status === 'cancelled').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data?.status === 'cancelled').length, 1);
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data?.status === 'cancelled').length, 1);
  assert.deepEqual(ptempCwd.unresolvedRuntimeRows(records), []);
});

test('orchestrator replays transient finalization failure without a duplicate generic error', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const records = [];
  let failRuntimeTurnOnce = true;
  const transcript = {
    ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {},
    appendLaneEvent(data) { records.push({ partType: 'lane_event', data }); },
    appendPart(record) {
      if (failRuntimeTurnOnce
          && record.partType === 'runtime_turn'
          && record.data?.status === 'failed') {
        failRuntimeTurnOnce = false;
        throw new Error('transient runtime-turn finalization failure');
      }
      records.push(record);
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream() { throw Object.assign(new Error('terminal overload'), { status: 503 }); },
  };

  const result = await S.orchestrator.runAgentLoop('fail once', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript, stepRetryMax: 0, runRetryMax: 0,
  }));

  assert.equal(result.success, false);
  assert.equal(records.filter((row) => row.partType === 'error').length, 1, 'generic fallback must not duplicate the repaired error projection');
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data?.status === 'failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data?.status === 'failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data?.status === 'error').length, 1);
  assert.equal(records.filter((row) => row.partType === 'lane_event' && row.data?.name === 'session.failed').length, 1);
  assert.deepEqual(ptempCwd.unresolvedRuntimeRows(records), []);
});

test('permanent terminal observer outage stays bounded and non-blocking', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const provider = {
    type: 'fake',
    async *chatStream() { throw Object.assign(new Error('terminal overload'), { status: 503 }); },
  };
  const transcript = {
    ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {},
    appendLaneEvent(data) {
      if (data?.name === 'session.failed') throw new Error('lane observer unavailable');
    },
    appendPart(record) {
      const isTerminalRuntime = ['runtime_item', 'runtime_turn'].includes(record.partType)
        && record.data?.status === 'failed';
      const isTerminalStep = record.partType === 'step_finish' && record.data?.status === 'error';
      if (record.partType === 'error' || isTerminalRuntime || isTerminalStep) {
        throw new Error(`${record.partType} observer unavailable`);
      }
    },
  };

  const result = await S.orchestrator.runAgentLoop('fail boundedly', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript, stepRetryMax: 0, runRetryMax: 0,
  }));

  assert.equal(result.success, false);
  assert.match(result.errors.join('\n'), /terminal overload/);
});

test('permanent runtime-turn finalization outage does not duplicate successful sibling projections', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const records = [];
  const progress = [];
  const provider = {
    type: 'fake',
    async *chatStream() { throw Object.assign(new Error('terminal overload'), { status: 503 }); },
  };
  const transcript = {
    ensureSession() {}, appendUserMessage() {},
    appendRuntimeEvent(data, payload) { records.push(payload || { partType: 'runtime_event', data }); },
    appendLaneEvent(data) { records.push({ partType: 'lane_event', data }); },
    appendPart(record) {
      if (record.partType === 'runtime_turn' && record.data?.status === 'failed') {
        throw new Error('runtime turn observer permanently unavailable');
      }
      records.push(record);
    },
  };

  const result = await S.orchestrator.runAgentLoop('fail boundedly', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript, stepRetryMax: 0, runRetryMax: 0,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, false);
  assert.equal(records.filter((row) => row.partType === 'error').length, 1, 'successful error projection must not be duplicated by generic fallback');
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data?.status === 'failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data?.status === 'failed').length, 0);
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data?.status === 'error').length, 1);
  assert.equal(records.filter((row) => row.partType === 'lane_event' && row.data?.name === 'session.failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_event' && row.data?.type === 'task_failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'lane_event' && event.data?.name === 'session.failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'error').length, 1);
});

test('throwing progress callbacks do not interrupt provider retry policy', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('overloaded'), { status: 529 });
      yield { type: 'text_delta', data: { text: 'Recovered with broken observers.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [],
    onProgress: () => { throw new Error('broken progress observer'); },
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
  assert.match(result.output, /Recovered with broken observers/);
});

test('local text persistence failure stops without provider re-drive', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'text_delta', data: { text: 'provider output' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const transcript = {
    ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {}, appendLaneEvent() {},
    appendPart(record) {
      if (record.partType === 'text') {
        throw Object.assign(new Error('local transcript write failed'), { status: 503 });
      }
    },
  };

  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(result.providerError, null);
  assert.match(result.errors.join('\n'), /local transcript write failed/);
});

test('local post-side-effect snapshot failure stops without repeating the provider step', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const middleware = new S.CodingMiddleware();
  let executions = 0;
  await middleware.registerTool('durable_effect', {
    description: 'perform one durable side effect', input_schema: { type: 'object', properties: {} },
    execute: async () => { executions += 1; return { completed: executions }; },
  });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'tool_call', data: { id: 'durable-effect-1', name: 'durable_effect', input: {} } };
      yield { type: 'finish', data: { stopReason: 'tool_use' } };
    },
  };
  const snapshotService = {
    async captureStepStart() { return null; },
    async captureStepFinish() {
      throw Object.assign(new Error('local snapshot finalize failed'), { code: 'ECONNRESET' });
    },
  };

  const result = await S.orchestrator.runAgentLoop('do it once', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', middleware, tools: [], snapshotService, headlessPolicy: 'allow',
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(executions, 1);
  assert.equal(result.providerError, null);
  assert.match(result.errors.join('\n'), /local snapshot finalize failed/);
});

test('local post-side-effect failures cannot spoof reserved time-control codes', async (t) => {
  for (const code of ['MEMDA_TURN_TIMEOUT', 'MEMDA_TURN_DEADLINE', 'MEMDA_DEADLINE_WRAPUP']) {
    const middleware = new S.CodingMiddleware();
    let executions = 0;
    await middleware.registerTool('reserved_code_effect', {
      description: 'perform one durable side effect', input_schema: { type: 'object', properties: {} },
      execute: async () => { executions += 1; return { completed: executions }; },
    });
    let calls = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        calls += 1;
        yield { type: 'tool_call', data: { id: `reserved-${code}`, name: 'reserved_code_effect', input: {} } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    };
    const snapshotService = {
      async captureStepStart() { return null; },
      async captureStepFinish() {
        throw Object.assign(new Error(`local snapshot retained ${code}`), { code });
      },
    };

    const result = await S.orchestrator.runAgentLoop('do it once', ptempCwd.quickRetryOptions({
      // No `timeoutMs` override: the failure is local (`captureStepFinish` throws),
      // so no run timer is consulted; the production default (300 000 ms,
      // coding-orchestrator.js:1368-1371) is the longer value.
      cwd: ptempCwd.tempCwd(t), provider, model: 'fake-1', middleware, tools: [], snapshotService,
      headlessPolicy: 'allow',
    }));

    assert.equal(result.success, false, code);
    assert.equal(calls, 1, `${code} local provenance prevents provider re-drive`);
    assert.equal(executions, 1, `${code} side effect runs once`);
    assert.equal(result.providerError, null, code);
    assert.match(result.errors.join('\n'), new RegExp(`local snapshot retained ${code}`));
  }
});

test('pre-stream local failures cannot spoof reserved time-control codes or loop', async (t) => {
  for (const code of ['MEMDA_TURN_TIMEOUT', 'MEMDA_TURN_DEADLINE', 'MEMDA_DEADLINE_WRAPUP']) {
    let starts = 0;
    let calls = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        calls += 1;
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    };
    const snapshotService = {
      async captureStepStart() {
        starts += 1;
        throw Object.assign(new Error(`pre-stream local retained ${code}`), { code });
      },
      async captureStepFinish() { return null; },
    };

    const result = await S.orchestrator.runAgentLoop('fail locally before streaming', ptempCwd.quickRetryOptions({
      // No `timeoutMs` override: `captureStepStart` throws locally before any
      // provider call, so no run timer is consulted; the production default
      // (300 000 ms, coding-orchestrator.js:1368-1371) is the longer value.
      cwd: ptempCwd.tempCwd(t), provider, model: 'fake-1', maxTurns: 2, tools: [], snapshotService,
    }));

    assert.equal(result.success, false, code);
    assert.equal(starts, 1, `${code} must remain one bounded local attempt`);
    assert.equal(calls, 0, `${code} must not reach or re-drive the provider`);
    assert.equal(result.providerError, null, code);
    assert.match(result.errors.join('\n'), new RegExp(`pre-stream local retained ${code}`));
  }
});

test('escaped 500, connection-reset, and stream-close failures each re-drive the model step', async (t) => {
  const failures = [
    Object.assign(new Error('opaque upstream failure'), { status: 500 }),
    Object.assign(new Error('opaque transport failure'), { code: 'ECONNRESET' }),
    Object.assign(new Error('opaque stream failure'), { code: 'MEMDA_PROVIDER_STREAM_CLOSED' }),
  ];

  for (const [index, failure] of failures.entries()) {
    let calls = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        calls += 1;
        if (calls === 1) throw failure;
        yield { type: 'text_delta', data: { text: `Recovered failure ${index}.` } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    };
    const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
      cwd: ptempCwd.tempCwd(t), provider, model: 'fake-1', tools: [],
    }));
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(calls, 2);
    assert.match(result.output, new RegExp(`Recovered failure ${index}`));
  }
});

test('mid-stream retry preserves partial history and never duplicates completed tool side effects', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const middleware = new S.CodingMiddleware();
  let executions = 0;
  await middleware.registerTool('record_once', {
    description: 'record a side effect once', input_schema: { type: 'object', properties: {} },
    execute: async () => { executions += 1; return { recorded: executions }; },
  });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      if (calls === 1) {
        yield { type: 'text_delta', data: { text: 'Partial before disconnect. ' } };
        yield { type: 'tool_call', data: { id: 'once-1', name: 'record_once', input: {} } };
        await new Promise((resolve) => setImmediate(resolve));
        throw Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' });
      }
      const history = JSON.stringify(request.messages);
      assert.equal((history.match(/Partial before disconnect/g) || []).length, 1);
      assert.equal((history.match(/recorded/g) || []).length, 1);
      assert.doesNotThrow(() => S.assertToolPairing(request.messages, { strict: true }));
      yield { type: 'text_delta', data: { text: 'Finished without repeating the side effect.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 3, output: 2 } } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('do it', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', middleware, tools: [], headlessPolicy: 'allow',
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
  assert.equal(executions, 1);
  assert.equal((result.output.match(/Finished without repeating/g) || []).length, 1);
});

test('remote invalid request does not sanitize or mutate canonical markers', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const poisoned = [
    { role: 'user', content: 'original task' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'continue', _memdaSynthetic: 'queued-input', _memdaSource: 'web' },
  ];
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      assert.match(JSON.stringify(request.messages), /_memdaSynthetic/);
      throw Object.assign(new Error('messages.2._memdaSynthetic: Extra inputs are not permitted'), { status: 400 });
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], _resumeSessionId: 'poisoned', _resumeMessages: poisoned,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(poisoned[2]._memdaSynthetic, 'queued-input');
  assert.equal(poisoned[2]._memdaSource, 'web');
});

test('remote tool-pairing 400 does not rewrite local history', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const resume = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing-result', name: 'read_file', input: {} }] },
  ];
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      throw Object.assign(new Error('tool_use ids were found without tool_result blocks immediately after'), { status: 400 });
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], _resumeSessionId: 'pair-repair', _resumeMessages: resume,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(resume.length, 2, 'caller-owned corrupt snapshot is diagnostic evidence, not mutable loop state');
});

test('remote non-context 400 stops once without request repair or compaction', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const resume = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing-result', name: 'read_file', input: {} }] },
  ];
  let providerCalls = 0;
  let compactionCalls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      providerCalls += 1;
      throw Object.assign(new Error('invalid provider request'), { status: 400 });
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() {
      compactionCalls += 1;
      return { compacted: true, messages: [{ role: 'user', content: 'clean compacted request' }] };
    },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], compactionService,
    _resumeSessionId: 'throwing-pair-repair', _resumeMessages: resume,
    repairToolPairing: () => { throw new Error('pair repair must not run for remote 400'); },
  }));

  assert.equal(result.success, false);
  assert.equal(compactionCalls, 0);
  assert.equal(providerCalls, 1);
  assert.equal(result.providerError?.type, 'provider_rejected');
});

test('exact Anthropic sampling compatibility repair remains one-shot', async (t) => {
  let providerCalls = 0;
  let compactionCalls = 0;
  let initialTemperature;
  const provider = {
    type: 'anthropic',
    async *chatStream(request) {
      providerCalls += 1;
      if (providerCalls === 1) {
        initialTemperature = request.temperature;
        assert.notEqual(initialTemperature, undefined);
        throw Object.assign(new Error('structured unsupported parameter'), {
          status: 400,
          providerError: {
            type: 'provider_rejected',
            status: 400,
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            signatureCode: 'UNSUPPORTED_PARAMETER',
            parameter: 'temperature',
            rawMessage: 'structured unsupported parameter',
          },
        });
      }
      assert.equal(request.temperature, undefined);
      yield { type: 'text_delta', data: { text: 'Recovered with the allowlisted compatibility transform.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() { compactionCalls += 1; return { compacted: false }; },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', tools: [], compactionService,
    temperature: 0.4,
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(providerCalls, 2);
  assert.equal(compactionCalls, 0);
});

test('Anthropic adapter and orchestrator share one sampling compatibility retry budget', async (t) => {
  let rawProviderCalls = 0;
  let compactionCalls = 0;
  let toolExecutions = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          rawProviderCalls += 1;
          throw Object.assign(new Error('structured unsupported parameter'), {
            status: 400,
            providerError: {
              type: 'request_compatibility',
              status: 400,
              signatureCode: 'UNSUPPORTED_PARAMETER',
              parameter: 'temperature',
              rawMessage: 'structured unsupported parameter',
            },
          });
        },
      },
    },
  });
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', temperature: 0.4,
    toolRegistry: {
      async getDefinitions() { return []; },
      async execute() { toolExecutions += 1; return { content: 'must not execute' }; },
    },
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact() { compactionCalls += 1; return { compacted: false }; },
    },
  }));

  assert.equal(result.success, false);
  assert.equal(rawProviderCalls, 2, 'initial request plus exactly one adapter-owned transform');
  assert.equal(result.providerError?.compatibilityRepairAttempted, true);
  assert.equal(toolExecutions, 0);
  assert.equal(compactionCalls, 0);
});

test('generic Anthropic 400 prose mentioning sampling parameters does not retry', async (t) => {
  let providerCalls = 0;
  const provider = {
    type: 'anthropic',
    async *chatStream() {
      providerCalls += 1;
      throw Object.assign(new Error('temperature and top_p are not supported'), { status: 400 });
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', tools: [], temperature: 0.4,
  }));

  assert.equal(result.success, false);
  assert.equal(providerCalls, 1);
});

test('unknown Anthropic model does not receive structured sampling repair', async (t) => {
  let providerCalls = 0;
  const provider = {
    type: 'anthropic',
    async *chatStream() {
      providerCalls += 1;
      throw Object.assign(new Error('structured unsupported parameter'), {
        status: 400,
        providerError: {
          type: 'provider_rejected', status: 400, signatureCode: 'UNSUPPORTED_PARAMETER',
          parameter: 'temperature', rawMessage: 'structured unsupported parameter',
        },
      });
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'mystery-model', tools: [], temperature: 0.4,
  }));

  assert.equal(result.success, false);
  assert.equal(providerCalls, 1);
});

test('provider cancellation stops without retry or compaction', async (t) => {
  let providerCalls = 0;
  let compactionCalls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      providerCalls += 1;
      const error = new Error('cancelled');
      error.name = 'AbortError';
      error.code = 'MEMDA_CANCELLED';
      throw error;
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() { compactionCalls += 1; return { compacted: false }; },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'fake-1', tools: [], compactionService,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, false);
  assert.equal(providerCalls, 1);
  assert.equal(compactionCalls, 0);
  assert.equal(progress.filter((event) => event.type === 'retry').length, 0);
});

test('poisoned Anthropic replay fails locally before raw provider, tools, or compaction', async (t) => {
  const { records, transcript } = ptempCwd.transcriptRecords();
  let rawProviderCalls = 0;
  let toolExecutions = 0;
  let compactionCalls = 0;
  const provider = S.withProviderMessageGuard({
    type: 'anthropic',
    async *chatStream() {
      rawProviderCalls += 1;
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  });
  const poisoned = [
    { role: 'user', content: 'inspect' },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { file_path: 'README.md' } }],
      _memdaProviderHistory: {
        provider: 'anthropic',
        content: [{ type: 'thinking', thinking: '', signature: 'never-emit-this-signature' }],
      },
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'old result' }] },
  ];
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() {
      compactionCalls += 1;
      return { compacted: false };
    },
  };
  const toolRegistry = {
    async getDefinitions() { return []; },
    async execute() { toolExecutions += 1; return { content: 'must not execute' }; },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-test', transcript, compactionService, toolRegistry,
    _resumeSessionId: 'poisoned-anthropic-replay', _resumeMessages: poisoned,
  }));

  assert.equal(result.success, false);
  assert.equal(rawProviderCalls, 0);
  assert.equal(toolExecutions, 0);
  assert.equal(compactionCalls, 0);
  assert.equal(result.providerError?.type, 'request_invariant');
  assert.equal(result.providerError?.providerCalled, false);
  assert.equal(result.providerError?.toolExecutionAllowed, false);
  assert.equal(result.providerError?.compactionAllowed, false);
  assert.equal(result.providerError?.retryAllowed, false);
  assert.match(result.providerError?.diagnosticId || '', /^diag-/);
  assert.doesNotMatch(JSON.stringify(result.providerError), /never-emit-this-signature/);
  assert.equal(records.filter((row) => row.partType === 'provider_attempt_error').length, 0);
  assert.equal(records.filter((row) => row.partType === 'error'
    && row.data?.providerError?.requestValidation?.channel === 'request_invariant').length, 1);
});

test('malformed Anthropic streaming tool response stops without tool execution or outer retry', async (t) => {
  let rawProviderCalls = 0;
  let toolExecutions = 0;
  let compactionCalls = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          rawProviderCalls += 1;
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-malformed', model: 'claude-opus-4-6' } };
              yield {
                type: 'content_block_start', index: 0,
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
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6',
    toolRegistry: {
      async getDefinitions() {
        return [{ name: 'read_file', input_schema: { type: 'object' } }];
      },
      async execute() { toolExecutions += 1; return { content: 'must not execute' }; },
    },
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact() { compactionCalls += 1; return { compacted: false }; },
    },
  }));

  assert.equal(result.success, false);
  assert.equal(result.providerError?.type, 'request_invariant');
  assert.equal(rawProviderCalls, 1);
  assert.equal(toolExecutions, 0);
  assert.equal(compactionCalls, 0);
});

test('malformed blocking Anthropic response stops after one raw provider call', async (t) => {
  const priorStreaming = process.env.MEMDA_PROVIDER_STREAMING;
  process.env.MEMDA_PROVIDER_STREAMING = '0';
  t.after(() => {
    if (priorStreaming == null) delete process.env.MEMDA_PROVIDER_STREAMING;
    else process.env.MEMDA_PROVIDER_STREAMING = priorStreaming;
  });
  let rawProviderCalls = 0;
  let toolExecutions = 0;
  let compactionCalls = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        async create() {
          rawProviderCalls += 1;
          return {
            content: [{ type: 'tool_use', id: 'bad-tool', name: 'read_file', input: [] }],
            stop_reason: 'tool_use', model: 'claude-opus-4-6', usage: {},
          };
        },
      },
    },
  });
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6',
    toolRegistry: {
      async getDefinitions() { return [{ name: 'read_file', input_schema: { type: 'object' } }]; },
      async execute() { toolExecutions += 1; return { content: 'must not execute' }; },
    },
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact() { compactionCalls += 1; return { compacted: false }; },
    },
  }));

  assert.equal(result.success, false);
  assert.equal(result.providerError?.responseInvariant, true);
  assert.equal(result.providerError?.providerCalled, true);
  assert.equal(result.providerError?.toolExecutionAllowed, false);
  assert.equal(result.providerError?.compactionAllowed, false);
  assert.equal(result.providerError?.retryAllowed, false);
  assert.equal(rawProviderCalls, 1);
  assert.equal(toolExecutions, 0);
  assert.equal(compactionCalls, 0);
});

test('unknown block in complete Anthropic stream stops after one raw provider call', async (t) => {
  let rawProviderCalls = 0;
  let compactionCalls = 0;
  const provider = S.createAnthropicProvider({
    apiKey: 'test-key',
    _client: {
      messages: {
        stream() {
          rawProviderCalls += 1;
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start', message: { id: 'msg-unknown', model: 'claude-opus-4-6' } };
              yield { type: 'content_block_start', index: 0, content_block: { type: 'future_provider_block', value: 'x' } };
              yield { type: 'content_block_stop', index: 0 };
              yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
              yield { type: 'message_stop' };
            },
          };
        },
      },
    },
  });
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', tools: [],
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact() { compactionCalls += 1; return { compacted: false }; },
    },
  }));

  assert.equal(result.success, false);
  assert.equal(result.providerError?.responseInvariant, true);
  assert.equal(result.providerError?.providerCalled, true);
  assert.equal(result.providerError?.toolExecutionAllowed, false);
  assert.equal(result.providerError?.compactionAllowed, false);
  assert.equal(result.providerError?.retryAllowed, false);
  assert.equal(rawProviderCalls, 1);
  assert.equal(compactionCalls, 0);
});

test('local invariant retry rebuilds from current history after queued user input', async (t) => {
  const priorPairRepair = process.env.MEMDA_PAIR_REPAIR;
  process.env.MEMDA_PAIR_REPAIR = 'off';
  t.after(() => {
    if (priorPairRepair == null) delete process.env.MEMDA_PAIR_REPAIR;
    else process.env.MEMDA_PAIR_REPAIR = priorPairRepair;
  });
  const inputQueue = new S.InputQueue({ now: () => 123 });
  const rawRequests = [];
  const provider = S.withProviderMessageGuard({
    type: 'anthropic',
    async *chatStream(request) {
      rawRequests.push(structuredClone(request.messages));
      yield { type: 'text_delta', data: { text: 'Used the current repaired request.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  });
  const resume = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing-result', name: 'read_file', input: {} }] },
  ];
  let queued = false;
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', tools: [], inputQueue,
    _resumeSessionId: 'current-invariant-repair', _resumeMessages: resume,
    onProgress(event) {
      if (!queued && event.type === 'retry' && event.detail?.channel === 'request_invariant') {
        queued = true;
        inputQueue.push({ source: 'queue', text: 'fresh queued correction' });
      }
    },
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(rawRequests.length, 1);
  assert.match(JSON.stringify(rawRequests[0]), /fresh queued correction/,
    'the provider must receive a fresh repaired clone, not the pre-queue snapshot');
  assert.equal(resume.length, 2, 'the caller-owned canonical history remains immutable');
  assert.doesNotMatch(JSON.stringify(resume), /fresh queued correction/);
});

test('authorized normalization rebuild failure persists enriched breaker diagnostics', async (t) => {
  const priorPairRepair = process.env.MEMDA_PAIR_REPAIR;
  process.env.MEMDA_PAIR_REPAIR = 'off';
  t.after(() => {
    if (priorPairRepair == null) delete process.env.MEMDA_PAIR_REPAIR;
    else process.env.MEMDA_PAIR_REPAIR = priorPairRepair;
  });
  const { records, transcript } = ptempCwd.transcriptRecords();
  const progress = [];
  let rawProviderCalls = 0;
  let repairCalls = 0;
  let toolExecutions = 0;
  let compactionCalls = 0;
  const provider = S.withProviderMessageGuard({
    type: 'anthropic',
    async *chatStream() {
      rawProviderCalls += 1;
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  });
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd: ptempCwd.tempCwd(t), provider, model: 'claude-opus-4-6', transcript,
    _resumeSessionId: 'rebuild-breaker-diagnostics',
    _resumeMessages: [
      { role: 'user', content: 'inspect' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'missing-result', name: 'read_file', input: {} }] },
    ],
    repairToolPairing(messages) {
      repairCalls += 1;
      if (repairCalls === 1) return S.repairCanonicalToolPairing(messages);
      throw new Error('rebuild failed VERY_SECRET_REBUILD_VALUE');
    },
    toolRegistry: {
      async getDefinitions() { return []; },
      async execute() { toolExecutions += 1; return { content: 'must not execute' }; },
    },
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact() { compactionCalls += 1; return { compacted: false }; },
    },
    onProgress: (event) => progress.push(event),
  }));

  const terminalRecord = records.find((row) => row.partType === 'error');
  const terminalEvent = progress.find((event) => event.type === 'error');
  for (const [source, failure] of [
    ['result', result.providerError],
    ['durable', terminalRecord?.data?.providerError],
    ['live', terminalEvent?.providerError],
  ]) {
    assert.match(failure?.diagnosticId || '', /^diag-/, source);
    assert.match(failure?.fingerprint || '', /^reqinv:/, source);
    assert.equal(failure?.providerCalled, false, source);
    assert.equal(failure?.toolExecutionAllowed, false, source);
    assert.equal(failure?.compactionAllowed, false, source);
    assert.equal(failure?.retryAllowed, false, source);
  }
  assert.equal(rawProviderCalls, 0);
  assert.equal(toolExecutions, 0);
  assert.equal(compactionCalls, 0);
  assert.equal(repairCalls, 2);
  assert.doesNotMatch(JSON.stringify({ result: result.providerError, terminalRecord, terminalEvent }), /VERY_SECRET_REBUILD_VALUE/);
});