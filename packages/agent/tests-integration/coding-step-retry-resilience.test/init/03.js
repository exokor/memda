'use strict';
const S = require('../state');
const ptempCwd = require('../parts/01-temp-cwd');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



test('actual context overflow receives one bounded compaction path', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let compactOptions = null;
  let providerCalls = 0;
  let compactionCalls = 0;
  const providerError = {
    code: 'AI_PROVIDER_ERROR', type: 'context_window', status: 400,
    rawMessage: 'typed overflow', userMessage: 'context overflow',
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      providerCalls += 1;
      if (providerCalls === 1) {
        const error = Object.assign(new Error('typed overflow'), { status: 400, providerError });
        throw error;
      }
      yield { type: 'text_delta', data: { text: 'Recovered after bounded overflow compaction.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [],
    compactionService: {
      shouldPrune: () => false,
      shouldCompact: () => false,
      async compact(_messages, options) {
        compactionCalls += 1;
        compactOptions = options;
        return { compacted: true, messages: [{ role: 'user', content: 'compacted context' }] };
      },
    },
  }));
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(providerCalls, 2);
  assert.equal(compactionCalls, 1);
  assert.equal(compactOptions.enforceShrinkGuard, true);
  assert.equal(compactOptions.tailMode, 'continue');
});

test('retry status transcript persistence is best-effort', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('overloaded'), { status: 529 });
      yield { type: 'text_delta', data: { text: 'Recovered despite status write failure.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const transcript = {
    ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {}, appendLaneEvent() {},
    appendPart(record) {
      if (record.partType === 'status') throw new Error('status storage unavailable');
    },
  };
  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
  }));
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
});

test('outer retry budget stops after the larger configured reserve is exhausted', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const { records, transcript } = ptempCwd.transcriptRecords();
  let calls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      throw Object.assign(new Error('overloaded'), { status: 529 });
    },
  };
  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
    stepRetryMax: 2, runRetryMax: 2,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 3, 'initial request plus exactly two step retries');
  assert.equal(records.filter((record) => record.partType === 'status' && record.data?.status === 'retrying').length, 2);
  assert.equal(records.filter((record) => record.partType === 'error').length, 1, 'one terminal stop after exhaustion');
  assert.equal(records.filter((record) => record.partType === 'runtime_item' && record.data?.status === 'failed').length, 1);
  assert.equal(records.filter((record) => record.partType === 'runtime_turn' && record.data?.status === 'failed').length, 1);
  assert.equal(records.filter((record) => record.partType === 'lane_event' && record.data?.name === 'session.failed').length, 1);
  assert.equal(records.filter((record) => record.partType === 'runtime_event' && record.data?.type === 'task_failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'lane_event' && event.data?.name === 'session.failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'error').length, 1);
  assert.deepEqual(ptempCwd.unresolvedRuntimeRows(records), []);
  const finalTurns = new Map();
  for (const row of records.filter((record) => record.partType === 'runtime_turn')) finalTurns.set(row.data.turnId, row.data.status);
  assert.equal([...finalTurns.values()].filter((status) => status === 'failed').length, 1);
});

test('per-step reserve remains available after the shared run reserve is exhausted', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const { records, transcript } = ptempCwd.transcriptRecords();
  const middleware = new S.CodingMiddleware();
  let executions = 0;
  await middleware.registerTool('advance_step', {
    description: 'advance to another model step', input_schema: { type: 'object', properties: {} },
    execute: async () => { executions += 1; return { advanced: executions }; },
  });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      if ([1, 3, 5].includes(calls)) throw Object.assign(new Error('overloaded'), { status: 529 });
      if (!request.tools.length) {
        yield { type: 'text_delta', data: { text: 'All steps complete.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'tool_call', data: { id: `advance-${calls}`, name: 'advance_step', input: {} } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('advance twice', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', middleware, tools: [], transcript,
    maxTurns: 4, stepRetryMax: 4, runRetryMax: 2, headlessPolicy: 'allow',
  }));

  assert.equal(result.success, true);
  // Update: maxTurns: 4 now reserves a SEPARATE tool-less wrap-up
  // round after 4 full usable tool turns (coding-orchestrator.js
  // resolveTurnAccounting), instead of stealing the 4th usable turn for it —
  // that off-by-one is exactly the defect this update fixes. So turn 3 (the 4th
  // tool turn, previously stripped) now also gets tools and a 4th successful
  // advance_step call, before the reserved round (still tool-less) delivers
  // the final answer: 4 recovered tool steps (8 calls, since calls 1/3/5 are
  // injected retryable failures that don't consume a turn) plus the reserved
  // completion turn, not 3 tool steps + 7 calls.
  assert.equal(calls, 8, 'four recovered tool steps plus the reserved tool-less completion turn');
  assert.equal(executions, 4);
  const statuses = records.filter((record) => record.partType === 'status' && record.data?.status === 'retrying');
  assert.deepEqual(statuses.map((record) => record.data.step), [0, 1, 2]);
  assert.equal(statuses.length, 3);
  assert.equal(records.filter((record) => record.partType === 'error').length, 0);
});

test('unrepairable remote invalid request stops without history rewriting', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const messages = [
    { role: 'user', content: 'original task', _memdaSynthetic: 'poison' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'lost-tool', name: 'read_file', input: {} }] },
  ];
  const originalPoisonedMessage = messages[0];
  const requests = [];
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      requests.push(request.messages);
      throw Object.assign(new Error('schema rejected at messages.1'), { status: 400 });
    },
  };
  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], _resumeSessionId: 'unrepairable', _resumeMessages: messages,
  }));

  assert.equal(result.success, false);
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0]), /_memdaSynthetic|lost-tool/);
  assert.equal(originalPoisonedMessage._memdaSynthetic, 'poison', 'repair clones never mutate source message objects');
  assert.equal(messages[0]._memdaSynthetic, 'poison', 'caller-owned resume array is not replaced by compaction');
});

test('remote invalid request does not re-drive after queued input arrives', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const inputQueue = new S.InputQueue({ now: () => 123 });
  const progress = [];
  let calls = 0;
  let compactionChecks = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      if (calls === 1) {
        inputQueue.push({ source: 'queue', text: 'fresh queued steering' });
        throw Object.assign(new Error('schema rejected'), { status: 400 });
      }
      throw new Error('remote invalid request must not retry');
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact() { compactionChecks += 1; return compactionChecks === 1; },
    async compact(messages) {
      return {
        compacted: true,
        messages: [...messages, { role: 'user', content: 'fresh auto-compaction state', _memdaSynthetic: 'post-compaction-grounding' }],
        summary: 'fresh summary',
      };
    },
  };

  const result = await S.orchestrator.runAgentLoop('start', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], inputQueue, compactionService,
    onProgress: (event) => progress.push(event),
    _resumeSessionId: 'fresh-repair',
    _resumeMessages: [{ role: 'user', content: 'old canonical input', _memdaSynthetic: 'old-marker' }],
  }));

  assert.equal(result.success, false, JSON.stringify({ result, progress }));
  assert.equal(calls, 1);
});

test('remote tool-pairing failure does not invoke compaction', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  let compactCalls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      const providerError = {
        code: 'AI_PROVIDER_ERROR', type: 'tool_pairing', status: 400,
        rawMessage: 'tool_use missing tool_result', userMessage: 'tool pairing rejected',
      };
      throw Object.assign(new Error(providerError.rawMessage), { status: 400, providerError });
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact(messages) {
      compactCalls += 1;
      return { compacted: true, messages: structuredClone(messages), summary: 'repair summary' };
    },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], compactionService,
    _resumeSessionId: 'pair-transition',
    _resumeMessages: [{ role: 'user', content: 'continue' }],
    stepRetryMax: 1,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(compactCalls, 0);
});

test('remote invalid request retains provider evidence without entering compactor', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const rawMessage = 'messages.4.bad_field was rejected';
  const provider = {
    type: 'fake',
    async *chatStream() { throw Object.assign(new Error(rawMessage), { status: 400 }); },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() { throw new Error('compactor storage unavailable'); },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], compactionService,
  }));

  assert.equal(result.success, false);
  assert.match(result.providerError.rawMessage, /messages\.4\.bad_field/);
  assert.match(result.errors.join('\n'), /messages\.4\.bad_field/);
  assert.doesNotMatch(result.errors.join('\n'), /compactor storage unavailable/);
  assert.equal(result.exitCode, -1);
});

test('terminal remote 400 produces one failed lifecycle without repair work', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const records = [];
  const progress = [];
  const corruptPair = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'missing-result', name: 'read_file', input: {} }] },
  ];
  let providerCalls = 0;
  let pairRepairCalls = 0;
  let compactionCalls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      providerCalls += 1;
      throw Object.assign(new Error('provider rejected corrupt pair'), { status: 400 });
    },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact: () => false,
    async compact() {
      compactionCalls += 1;
      throw new Error('whole-history compactor unavailable');
    },
  };
  const transcript = {
    ensureSession() {}, appendUserMessage() {},
    appendRuntimeEvent(data, payload) { records.push(payload || { partType: 'runtime_event', data }); },
    appendLaneEvent(data) { records.push({ partType: 'lane_event', data }); },
    appendPart(record) { records.push(record); },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
    _resumeSessionId: 'terminal-repair-upgrade', _resumeMessages: corruptPair,
    repairToolPairing: () => {
      pairRepairCalls += 1;
      throw new Error('pair repair implementation unavailable');
    },
    compactionService,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, false);
  assert.equal(providerCalls, 1);
  assert.equal(pairRepairCalls, 0);
  assert.equal(compactionCalls, 0);
  assert.match(result.providerError.rawMessage, /provider rejected corrupt pair/);
  assert.match(result.errors.join('\n'), /provider rejected corrupt pair/);
  assert.doesNotMatch(result.errors.join('\n'), /pair repair implementation unavailable|whole-history compactor unavailable/);

  const itemRows = records.filter((row) => row.partType === 'runtime_item');
  const turnRows = records.filter((row) => row.partType === 'runtime_turn');
  const stepRows = records.filter((row) => row.partType === 'step_finish');
  assert.equal(records.filter((row) => row.partType === 'error').length, 1, 'deferred lifecycle owns the only error projection');
  assert.equal(itemRows.at(-1).data.status, 'failed');
  assert.equal(turnRows.at(-1).data.status, 'failed');
  assert.equal(stepRows.at(-1).data.status, 'error');
  assert.equal(records.filter((row) => row.partType === 'lane_event' && row.data?.name === 'session.failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_event' && row.data?.type === 'task_failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'lane_event' && event.data?.name === 'session.failed').length, 1);
  assert.equal(progress.filter((event) => event.type === 'error').length, 1);
});

test('remote rejections for malformed histories stop without invoking compaction', async (t) => {
  const cases = [
    {
      name: 'empty content',
      messages: [{ role: 'user', content: 'old request' }, { role: 'assistant', content: '' }],
    },
    {
      name: 'unknown block',
      messages: [{ role: 'user', content: 'old request' }, { role: 'assistant', content: [{ type: 'future_vendor_block', value: 'x' }] }],
    },
    {
      name: 'residual invalid pair payload',
      messages: [{ role: 'user', content: 'inspect' }, { role: 'assistant', content: [{ type: 'tool_use', id: '', name: 'read_file', input: {} }] }],
    },
  ];

  for (const [caseIndex, fixture] of cases.entries()) {
    let providerCalls = 0;
    let compactCalls = 0;
    const providerRequests = [];
    const provider = {
      type: 'fake',
      async *chatStream(request) {
        providerCalls += 1;
        providerRequests.push(request.messages);
        throw Object.assign(new Error(`schema rejected: ${fixture.name}`), { status: 400 });
      },
    };
    const compactionService = {
      shouldPrune: () => false,
      shouldCompact: () => providerCalls === 1 && compactCalls === 0,
      async compact() {
        compactCalls += 1;
        return compactCalls === 1
          ? { compacted: true, messages: fixture.messages }
          : { compacted: true, messages: [{ role: 'user', content: `repaired ${fixture.name}` }] };
      },
    };
    const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
      cwd: ptempCwd.tempCwd(t), provider, model: 'fake-1', tools: [], compactionService,
      _resumeSessionId: `malformed-${caseIndex}`,
      _resumeMessages: [{ role: 'user', content: 'valid old request' }, { role: 'assistant', content: 'valid old response' }],
    }));
    assert.equal(result.success, false, fixture.name);
    assert.equal(providerCalls, 1, fixture.name);
    assert.equal(compactCalls, 0, `${fixture.name}: requests=${JSON.stringify(providerRequests)}`);
  }
});

test('untyped local compaction exception is not retried as a provider outage', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let localCalls = 0;
  let providerCalls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() { providerCalls += 1; yield { type: 'finish', data: { stopReason: 'end_turn' } }; },
  };
  const compactionService = {
    shouldPrune: () => false,
    shouldCompact() {
      localCalls += 1;
      throw new Error('local compaction invariant failed');
    },
  };

  const result = await S.orchestrator.runAgentLoop('continue', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', compactionService, tools: [], stepRetryMax: 4,
    _resumeSessionId: 'local-failure',
    _resumeMessages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'prior' }],
  }));

  assert.equal(result.success, false);
  assert.equal(localCalls, 1);
  assert.equal(providerCalls, 0);
  assert.match(result.stderr, /local compaction invariant failed/);
});

test('exhausted retry result retains completed failed-attempt tools exactly once in the work ledger', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const middleware = new S.CodingMiddleware();
  let executions = 0;
  let toolExecutedResolve;
  const toolExecuted = new Promise((resolve) => { toolExecutedResolve = resolve; });
  await middleware.registerTool('complete_once', {
    description: 'complete one durable side effect', input_schema: { type: 'object', properties: {} },
    execute: async () => { executions += 1; toolExecutedResolve(); return { completed: executions }; },
  });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'text_delta', data: { text: 'Partial durable work.' } };
        yield { type: 'tool_call', data: { id: 'durable-once', name: 'complete_once', input: {} } };
        await toolExecuted;
      }
      throw Object.assign(new Error('stream closed'), { code: 'MEMDA_PROVIDER_STREAM_CLOSED' });
    },
  };

  const result = await S.orchestrator.runAgentLoop('do durable work', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', middleware, tools: [], headlessPolicy: 'allow',
    stepRetryMax: 1, runRetryMax: 1,
  }));

  assert.equal(result.success, false);
  assert.equal(executions, 1);
  assert.equal(calls, 2);
  const callsInLedger = result.log.flatMap((row) => row.toolCalls || []).filter((call) => call.name === 'complete_once');
  assert.equal(callsInLedger.length, 1);
  const resultsInLedger = result.log.flatMap((row) => row.toolResults || []).filter((row) => row.name === 'complete_once');
  assert.equal(resultsInLedger.length, 1);
  assert.match(JSON.stringify(result.log), /Partial durable work/);
});

// Exit-hang instrumentation: every test in this file could pass and the process
// then sit until the 300 s kill. The SIGUSR2 reports each showed one live child
// `process` handle (+ its pipe) that no test owned by name, and the
// flaky-recurrence rule turned each hang into a hard gate FAIL costing a full
// gate run. Name the leak at the moment it exists instead of hanging: after every
// test, list what still holds the loop open; a live child process is a failure
// with its command line, never a silent 300 s wait.


S.describe('execute rollback', () => {
  S.it('treats timeout-only agent output as a failed subtask', async () => {
    const world = S.cloneWorld({ files: { 'app.js': 'module.exports = {};\n' } });
    const cwd = world.dir;
    try {
      const provider = {
        type: 'fake-provider',
        async chat() {
          return {
            content: '[Timeout reached]',
            toolCalls: [],
            stopReason: 'end_turn',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        },
      };

      const result = await S.execute({
        plan: {
          branch_name: 'feat/timeout-fail',
          subtasks: [{ title: 'Build site', prompt: 'Create the files' }],
        },
        context: { claudeMd: '' },
        config: {
          max_retries: 0,
          total_budget_usd: 10,
          subtask_budget_usd: 0,
          subtask_timeout_ms: 10000,
          subtask_max_turns: 1,
          test_command: null,
          review: false,
          provider,
          model: 'fake-model',
        },
      }, { cwd });

      assert.equal(result.success, false);
      assert.equal(result.completed, 0);
      assert.match(result.error, /timed out/i);
    } finally {
      world.cleanup();
    }
  });

  S.it('does not retry when the retry would exceed total budget', async () => {
    const world = S.cloneWorld({ files: { 'app.js': 'module.exports = {};\n' } });
    const cwd = world.dir;
    try {
      let calls = 0;
      const provider = {
        type: 'fake-provider',
        async chat() {
          calls++;
          return {
            content: '[Timeout reached]',
            toolCalls: [],
            stopReason: 'end_turn',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        },
      };

      const result = await S.execute({
        plan: {
          branch_name: 'feat/budget-stop',
          subtasks: [{ title: 'Build site', prompt: 'Create the files' }],
        },
        context: { claudeMd: '' },
        config: {
          max_retries: 3,
          total_budget_usd: 1,
          subtask_budget_usd: 1,
          subtask_timeout_ms: 10000,
          subtask_max_turns: 1,
          test_command: null,
          review: false,
          provider,
          model: 'fake-model',
        },
      }, { cwd });

      assert.equal(result.success, false);
      assert.equal(calls, 1);
      assert.match(result.error, /budget exceeded/i);
    } finally {
      world.cleanup();
    }
  });

  S.it('restores clean tracked files before retrying a failed subtask', async () => {
    const world = S.cloneWorld({ files: {
      'app.js': "module.exports = () => 'original';\n",
      'test.js': [
        "const value = require('./app')();",
        "if (value !== 'good') throw new Error(`expected good, got ${value}`);",
      ].join('\n'),
    } });
    const cwd = world.dir;
    try {
      let calls = 0;
      const provider = {
        type: 'fake-provider',
        async chat({ messages }) {
          const hasToolResult = messages.some((msg) =>
            Array.isArray(msg.content) && msg.content.some((part) => part.type === 'tool_result')
          );
          if (hasToolResult) {
            return { content: 'done', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: 'fake-model' };
          }
          calls++;
          return {
            content: calls === 1 ? 'making a bad edit' : 'making the correct edit',
            toolCalls: [{
              id: `edit-${calls}`,
              name: 'edit_file',
              input: {
                file_path: path.join(cwd, 'app.js'),
                old_string: "module.exports = () => 'original';",
                new_string: calls === 1
                  ? "module.exports = () => 'bad';"
                  : "module.exports = () => 'good';",
              },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        },
      };

      const result = await S.execute({
        plan: {
          branch_name: 'feat/retry-rollback',
          subtasks: [{ title: 'Fix app', prompt: 'Make app return good' }],
        },
        context: { claudeMd: '' },
        config: {
          max_retries: 1,
          total_budget_usd: 10,
          subtask_budget_usd: 0,
          subtask_timeout_ms: 180000,
          test_command: 'node test.js',
          review: false,
          provider,
          model: 'fake-model',
        },
      }, { cwd });

      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.files_changed, ['app.js']);
      assert.match(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), /'good'/);
      assert.doesNotMatch(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), /'bad'/);
    } finally {
      world.cleanup();
    }
  });

  // The unpinned default reviewer comes from the stored
  // fallback list, so execute() must thread the run's brain to the per-subtask
  // review — otherwise every unpinned subtask review would be skipped.
  S.it('threads config._brain to the per-subtask reviewer selection', async () => {
    const world = S.cloneWorld({ files: { 'app.js': "module.exports = () => 'original';\n" } });
    const cwd = world.dir;
    const codingReview = require('../../../coding-review');
    const originalReviewSubtask = codingReview.reviewSubtask;
    const brain = { marker: 'run-brain' };
    let seen = null;
    try {
      codingReview.reviewSubtask = async (_subtask, _diff, opts) => {
        seen = opts;
        return { pass: true, issues: [], severity: 'none', summary: 'ok' };
      };
      let calls = 0;
      const provider = {
        type: 'fake-provider',
        async chat(params) {
          if (calls > 0) {
            return { content: 'done', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: params.model };
          }
          calls++;
          return {
            content: 'editing',
            toolCalls: [{ id: 'edit-1', name: 'edit_file', input: { file_path: path.join(cwd, 'app.js'), old_string: "'original'", new_string: "'edited'" } }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: params.model,
          };
        },
      };
      await S.execute({
        plan: { branch_name: 'feat/review-brain', subtasks: [{ title: 'Edit app', prompt: 'Edit app.js' }] },
        context: { claudeMd: '' },
        config: {
          max_retries: 0, total_budget_usd: 10, subtask_budget_usd: 0, subtask_timeout_ms: 180000,
          test_command: null, review: true, provider, model: 'fake-model', _brain: brain,
        },
      }, { cwd });
      assert.ok(seen, 'per-subtask review ran');
      assert.equal(seen.brain, brain, 'the run brain reaches reviewer selection');
    } finally {
      codingReview.reviewSubtask = originalReviewSubtask;
      world.cleanup();
    }
  });

  // Production seam: chat's start_coding hands execute() a brain that has
  // ONLY three insert* writers (no getModelRoutingPolicy). The reviewer list must still
  // be read — from the process's brain capabilities — so the review is NOT skipped.
  S.it('chat-launched execute with the three-writer codingBrain still selects a listed reviewer', async () => {
    const world = S.cloneWorld({ files: { 'app.js': "module.exports = () => 'original';\n" } });
    const cwd = world.dir;
    const brainEvents = require('../../../lib/brain-events');
    const agentRunners = require('../../../agent-runners');
    const originalRunAgentTask = agentRunners.runAgentTask;
    let previous = null;
    try { previous = brainEvents.getBrainCapabilities(); } catch { /* expected: no capabilities set in this test process */ }
    brainEvents.setBrainCapabilities({
      getDb: () => ({}),
      getModelRoutingPolicy: () => ({
        policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
        routes: { effective: [{ provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true }] },
      }),
    });
    const codingBrain = {
      insertAgentRunnerEvaluation: () => {},
      insertModelEvaluation: () => {},
      insertShadowResult: () => {},
    };
    const runnerCalls = [];
    try {
      agentRunners.runAgentTask = async (runnerId, task) => {
        runnerCalls.push({ runnerId, mode: task.mode });
        return { success: true, output: '{"pass":true,"issues":[],"severity":"none","summary":"fine"}', stderr: '', exitCode: 0 };
      };
      let calls = 0;
      const provider = {
        type: 'fake-provider',
        async chat(params) {
          if (calls > 0) return { content: 'done', toolCalls: [], stopReason: 'end_turn', provider: 'fake-provider', model: params.model };
          calls++;
          return {
            content: 'editing',
            toolCalls: [{ id: 'edit-1', name: 'edit_file', input: { file_path: path.join(cwd, 'app.js'), old_string: "'original'", new_string: "'edited'" } }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: params.model,
          };
        },
      };
      await S.execute({
        plan: { branch_name: 'feat/chat-review', subtasks: [{ title: 'Edit app', prompt: 'Edit app.js' }] },
        context: { claudeMd: '' },
        config: {
          max_retries: 0, total_budget_usd: 10, subtask_budget_usd: 0, subtask_timeout_ms: 180000,
          test_command: null, review: true, provider, model: 'fake-model', _brain: codingBrain,
        },
      }, { cwd });
      assert.deepEqual(runnerCalls.filter((call) => call.mode === 'review').map((call) => call.runnerId), ['claude-code'],
        'a listed claude-cli reviewer is selected (registered runner id), not skipped');
    } finally {
      agentRunners.runAgentTask = originalRunAgentTask;
      brainEvents.setBrainCapabilities(previous);
      world.cleanup();
    }
  });
});

test.after(() => {
  const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [];
  const children = handles.filter((h) => h && h.constructor && h.constructor.name === 'ChildProcess');
  const others = handles.filter((h) => h && !(h.constructor && h.constructor.name === 'ChildProcess'))
    .map((h) => (h.constructor && h.constructor.name) || typeof h);
  if (others.length) process.stderr.write(`# [handle-census] non-child handles still open: ${others.join(', ')}\n`);
  for (const child of children) {
    process.stderr.write(`# [handle-census] LEAKED child pid=${child.pid} exitCode=${child.exitCode} killed=${child.killed} cmd=${JSON.stringify([child.spawnfile, ...(child.spawnargs || []).filter((a) => !String(a).startsWith("--")).slice(1)]).slice(0, 400)} flags=${(child.spawnargs || []).filter((a) => String(a).startsWith("--")).length}\n`);
  }
});