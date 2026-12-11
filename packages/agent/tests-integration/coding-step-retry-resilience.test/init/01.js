'use strict';
const S = require('../state');
const ptempCwd = require('../parts/01-temp-cwd');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');




{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; }





S.orchestrator = require('../../../coding-orchestrator');
{ const __split_t = S.orchestrator; S.execute = __split_t.execute; }
{ const __split_t = require('../../../tests/helpers/coding-world'); S.cloneWorld = __split_t.cloneWorld; }
{ const __split_t = require('../../../tools/coding-middleware'); S.CodingMiddleware = __split_t.CodingMiddleware; }
{ const __split_t = require('../../../coding/input-queue'); S.InputQueue = __split_t.InputQueue; }
{ const __split_t = require('../../../llm/message-guard'); S.assertToolPairing = __split_t.assertToolPairing; S.assertWireMessages = __split_t.assertWireMessages; S.withProviderMessageGuard = __split_t.withProviderMessageGuard; }
{ const __split_t = require('../../../tools/local-tools'); S.runShell = __split_t.runShell; }
{ const __split_t = require('../../../llm/client'); S.withStreamFallback = __split_t.withStreamFallback; }
{ const __split_t = require('../../../llm/anthropic'); S.createAnthropicProvider = __split_t.createAnthropicProvider; }
{ const __split_t = require('../../../conversation/turn-context'); S.repairCanonicalToolPairing = __split_t.repairToolPairing; }

test.beforeEach((t) => {
  const previousEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const previousSessions = process.env.MEMDA_SESSIONS_DIR;
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-step-retry-sessions-'));
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_SESSIONS_DIR = sessionsDir;
  t.after(() => {
    if (previousEmbedded == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbedded;
    if (previousSessions == null) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previousSessions;
    // The session store flushes asynchronously after a run resolves; a late file
    // makes recursive rm fail ENOTEMPTY once the journal fork no longer delays
    // teardown. Retry briefly instead of failing the test on teardown.
    fs.rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
});

test('deadline wrap-up delay calculation is deterministic and bounded', () => {
  assert.equal(S.orchestrator.resolveDeadlineWrapupDelayMs({
    deadlineMs: 10_000,
    nowMs: 1_000,
    reserveMs: 2_000,
  }), 7_000);
  assert.equal(S.orchestrator.resolveDeadlineWrapupDelayMs({
    deadlineMs: 10_000,
    nowMs: 1_000,
    reserveMs: 2_000,
    injectedDelayMs: 25,
  }), 25);
  assert.equal(S.orchestrator.resolveDeadlineWrapupDelayMs({
    deadlineMs: 500,
    nowMs: 1_000,
    reserveMs: 200,
  }), 0);
});

test('orchestrator survives a provider 529 burst and emits durable live retry status', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const { records, transcript } = ptempCwd.transcriptRecords();
  const progress = [];
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls <= 2) throw Object.assign(new Error('overloaded'), { status: 529 });
      yield { type: 'text_delta', data: { text: 'Recovered after reconnect.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 } } };
    },
  };
  const result = await S.orchestrator.runAgentLoop('recover', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 3);
  assert.match(result.output, /Recovered after reconnect/);
  assert.equal(progress.filter((event) => event.type === 'retry').length, 2);
  assert.equal(progress.some((event) => event.type === 'error'), false, 'recovered attempts are not terminal UI errors');
  assert.ok(progress.some((event) => /Reconnecting… 2\/4 \(provider 529\)/.test(event.message)));
  assert.equal(records.filter((record) => record.partType === 'status' && record.data?.status === 'retrying').length, 2);
  assert.equal(records.filter((record) => record.partType === 'error').length, 0);
  assert.equal(records.filter((record) => record.partType === 'runtime_item' && record.data?.status === 'failed').length, 0);
  assert.equal(records.filter((record) => record.partType === 'runtime_turn' && record.data?.status === 'failed').length, 0);
  assert.deepEqual(ptempCwd.unresolvedRuntimeRows(records), []);
});

test('orchestrator retries a hang-after-first-token through the stream-stall channel', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  const { records, transcript } = ptempCwd.transcriptRecords();
  const progress = [];
  let calls = 0;
  let firstSignal = null;
  const provider = {
    type: 'fake',
    capabilities: { streaming: true },
    async *chatStream(request) {
      calls += 1;
      if (calls === 1) {
        firstSignal = request.signal;
        yield { type: 'text_delta', data: { text: 'partial work' } };
        // The real hang was 250ms. The orchestrator arms its streamStallMs=15
        // idle timer only after this generator's `.next()` call returns (it
        // races the next chunk against that timer), so the tick() below is
        // deferred to a real setImmediate — letting that arm happen first —
        // rather than firing synchronously inside this Promise executor.
        // Ticking 250 then fires the (earlier-deadline) idle timer before our
        // own resolve, aborting firstSignal exactly as the real sleep did.
        await new Promise((resolve) => {
          setTimeout(resolve, 250);
          setImmediate(() => t.mock.timers.tick(250));
        });
        return;
      }
      yield { type: 'text_delta', data: { text: 'Recovered after stream stall.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 } } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('recover stalled stream', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], transcript,
    streamStallMs: 15,
    perTurnTimeoutMs: 500,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
  assert.equal(firstSignal?.aborted, true);
  assert.equal(firstSignal?.reason?.code, 'MEMDA_STREAM_IDLE');
  assert.match(result.output, /Recovered after stream stall/);
  assert.ok(progress.some((event) => event.type === 'retry'
    && event.detail?.channel === 'transient_transport'
    && /MEMDA_STREAM_IDLE/.test(event.message)));
  assert.deepEqual(ptempCwd.unresolvedRuntimeRows(records), []);
});

test('blocking provider deadline retries once only with a strictly larger deadline', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  const progress = [];
  let calls = 0;
  const provider = S.withStreamFallback({
    type: 'fake-blocking',
    async chat() {
      calls += 1;
      if (calls === 1) await ptempCwd.mockedDelay(t, 30);
      return {
        content: 'Recovered under the raised request deadline.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 2, output: 3 },
      };
    },
  });

  const result = await S.orchestrator.runAgentLoop('recover request deadline', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [],
    providerRequestTimeoutMs: 5,
    requestDeadlineMs: 40,
    perTurnTimeoutMs: 500,
    onProgress: (event) => progress.push(event),
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
  const retry = progress.find((event) => event.type === 'retry' && event.detail?.channel === 'transient_transport');
  assert.ok(retry);
  assert.equal(retry.detail.deadlineMs, 10);
  assert.match(retry.message, /larger 10ms deadline/i);
});

test('blocking request deadline overrides never shorten a native stream idle bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = {
    type: 'fake-streaming',
    capabilities: { streaming: true },
    async *chatStream() {
      calls += 1;
      await ptempCwd.mockedDelay(t, 20);
      yield { type: 'text_delta', data: { text: 'Native stream used its idle bound.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('keep bounds separate', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [],
    providerRequestTimeoutMs: 5,
    idleTimeoutMs: 50,
    perTurnTimeoutMs: 500,
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 1);
});

test('blocking provider deadline stops instead of retrying byte-identically at its cap', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = S.withStreamFallback({
    type: 'fake-blocking',
    async chat() {
      calls += 1;
      await ptempCwd.mockedDelay(t, 30);
      return { content: 'too late', toolCalls: [], stopReason: 'end_turn' };
    },
  });

  const result = await S.orchestrator.runAgentLoop('bounded deadline', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [],
    providerRequestTimeoutMs: 5,
    requestDeadlineMs: 5,
    perTurnTimeoutMs: 500,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, 1);
  assert.equal(result.providerError?.channelCode, 'MEMDA_REQUEST_DEADLINE');
  assert.equal(result.log[0].outputState, 'attempted_no_output');
  assert.equal(result.log[0].attempted, true);
});

test('CLI fallback starts only after the one raised-deadline retry is spent', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let providerCalls = 0;
  let cliCalls = 0;
  const provider = S.withStreamFallback({
    type: 'fake-blocking',
    async chat() {
      providerCalls += 1;
      await ptempCwd.mockedDelay(t, 30);
      return { content: 'too late', toolCalls: [], stopReason: 'end_turn' };
    },
  });

  const result = await S.orchestrator.runAgentLoop('fallback after deadline policy', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
    allowCliFallback: true,
    providerRetries: 9,
    providerRequestTimeoutMs: 5,
    requestDeadlineMs: 10,
    perTurnTimeoutMs: 500,
    // CLI auto-fallback only fires for a LISTED CLI route.
    brain: {
      getDb: () => ({}),
      getModelRoutingPolicy: () => ({
        policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
        routes: { effective: [{ provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true }] },
      }),
    },
    _runHeadless: async () => {
      cliCalls += 1;
      return { success: true, output: 'CLI completed', provider: 'claude-code' };
    },
  }));

  assert.equal(providerCalls, 2, 'initial request plus one strictly raised-deadline retry');
  assert.equal(cliCalls, 1, 'fallback starts only after the deadline retry is exhausted');
  assert.equal(result.success, true);
  assert.equal(result.output, 'CLI completed');
  assert.equal(result.fallback.fromProvider, 'fake-blocking');
});

test('run retry reserve remains available after the step reserve is exhausted', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { streaming: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('overloaded'), { status: 529 });
      yield { type: 'text_delta', data: { text: 'Recovered from the run reserve.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('use run reserve', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [],
    stepRetryMax: 0,
    runRetryMax: 1,
  }));

  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls, 2);
});

test('retry-layer request count is bounded by the larger configured outer budget, not their product', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  const stepRetryMax = 2;
  const runRetryMax = 3;
  const provider = {
    type: 'fake',
    capabilities: { streaming: true },
    async *chatStream() {
      calls += 1;
      throw Object.assign(new Error('overloaded'), { status: 529 });
    },
  };

  const result = await S.orchestrator.runAgentLoop('bounded retry product', ptempCwd.quickRetryOptions({
    cwd,
    provider,
    model: 'fake-1',
    tools: [],
    stepRetryMax,
    runRetryMax,
  }));

  assert.equal(result.success, false);
  assert.equal(calls, Math.max(stepRetryMax, runRetryMax) + 1);
  assert.notEqual(calls, (stepRetryMax + 1) * (runRetryMax + 1));
});

test('a first step ceiling retries with a smaller-step nudge and a second consecutive ceiling stops cleanly', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  const requests = [];
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      requests.push(request);
      yield { type: 'text_delta', data: { text: `partial attempt ${calls}` } };
      t.mock.timers.tick(14);
      assert.equal(request.signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(request.signal.aborted, true);
    },
  };

  const result = await S.orchestrator.runAgentLoop('work in bounded steps', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [],
    streamStallMs: 500,
    perTurnTimeoutMs: 15,
    timeoutMs: 1000,
  }));

  assert.equal(calls, 2, 'only the first consecutive ceiling receives an automatic retry');
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.next, 'needs_user');
  assert.equal(result.stoppedEarly?.reason, 'step_ceiling');
  assert.equal(requests[1].messages.some((message) => /previous step exceeded its time budget.+proceed in smaller steps/i.test(
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  )), true);
  const visible = [result.output, result.stderr, ...(result.errors || [])].join('\n');
  assert.doesNotMatch(visible, /Turn step timed out/i);
});

test('deadline wrap-up is requested while hard budget remains and finishes as needs-user without a timeout sentinel', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  const requests = [];
  const hardDeadline = Date.now() + 10_000;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      requests.push({ request, at: Date.now() });
      yield { type: 'text_delta', data: { text: 'Completed: inspection. Remaining: implementation and tests.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 2, output: 3 } } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('finish before deadline', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [],
    // No `timeoutMs` override: `resolveRunTimeoutMs`
    // (coding-orchestrator.js:1368-1371) returns 300 000 for this headless,
    // non-interactive run — longer than the 10 000 ms it used to pass — and
    // `absoluteDeadlineMs` takes precedence over it anyway
    // (coding/loop/create-run.js:395-397), so the wrap-up window is unchanged.
    deadlineWrapupReserveMs: 10_000,
    absoluteDeadlineMs: hardDeadline,
  }));

  assert.equal(requests.length, 1);
  assert.ok(requests[0].at < hardDeadline, 'wrap-up provider call starts before the hard deadline');
  assert.equal(requests[0].request.tools.length, 0);
  assert.equal(requests[0].request.messages.some((message) => /summar|remaining|todo|wrap/i.test(
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  )), true);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.next, 'needs_user');
  assert.equal(result.stoppedEarly?.reason, 'deadline_wrapup');
  assert.match(result.output, /Remaining: implementation and tests/);
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn (?:step timed out|loop deadline reached)/i);
});

test('deadline reserve interrupts ordinary generation and spends the remaining hard budget on one wrap-up turn', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const cwd = ptempCwd.tempCwd(t);
  const requests = [];
  let firstSignal = null;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      requests.push(request);
      if (requests.length === 1) {
        firstSignal = request.signal;
        yield { type: 'text_delta', data: { text: 'ordinary partial work' } };
        t.mock.timers.tick(49);
        assert.equal(request.signal.aborted, false);
        t.mock.timers.tick(1);
        assert.equal(request.signal.aborted, true);
        return;
      }
      yield { type: 'text_delta', data: { text: 'Wrap-up: completed inspection; remaining implementation.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('use a final wrap-up reserve', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1',
    timeoutMs: 10_000,
    absoluteDeadlineMs: Date.now() + 10_000,
    deadlineWrapupReserveMs: 1_000,
    _deadlineWrapupDelayMs: 50,
    streamStallMs: 2_000,
    perTurnTimeoutMs: 2_000,
  }));

  assert.equal(requests.length, 2);
  assert.equal(firstSignal?.aborted, true);
  assert.equal(firstSignal?.reason?.code, 'MEMDA_DEADLINE_WRAPUP');
  assert.equal(requests[1].tools.length, 0);
  assert.equal(requests[1].messages.some((message) => /hard run deadline is approaching/i.test(
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  )), true);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly?.reason, 'deadline_wrapup');
  assert.match(result.output, /Wrap-up: completed inspection/);
});

test('actual hard deadline aborts in-flight generation without another provider call and preserves pending todos', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  let deadlineSignal = null;
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      calls += 1;
      deadlineSignal = request.signal;
      yield {
        type: 'tool_call',
        data: {
          id: 'deadline-todo',
          name: 'update_todos',
          input: { todos: [{ content: 'finish implementation', status: 'pending' }] },
        },
      };
      yield { type: 'text_delta', data: { text: 'partial progress' } };
      t.mock.timers.tick(119);
      assert.equal(request.signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(request.signal.aborted, true);
    },
  };

  const result = await S.orchestrator.runAgentLoop('work until hard deadline', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1',
    timeoutMs: 10_000,
    absoluteDeadlineMs: Date.now() + 30_000,
    _loopDeadlineDelayMs: 120,
    deadlineWrapupReserveMs: 0,
    streamStallMs: 500,
    perTurnTimeoutMs: 500,
  }));

  assert.equal(calls, 1);
  assert.equal(deadlineSignal?.aborted, true);
  assert.equal(deadlineSignal?.reason?.code, 'MEMDA_TURN_DEADLINE');
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.next, 'needs_user');
  assert.equal(result.stoppedEarly?.reason, 'deadline');
  assert.deepEqual(result.stoppedEarly?.unfinishedTodos.map((todo) => todo.content), ['finish implementation']);
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn (?:step timed out|loop deadline reached)/i);
});

test('ordinary finite timeoutMs stays hard while the generation budget is paused for a tool', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  let toolStarted = false;
  let toolStartedResolve;
  const toolStartedPromise = new Promise((resolve) => { toolStartedResolve = resolve; });
  const toolRegistry = {
    async getDefinitions() {
      return [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {} } }];
    },
    async execute() {
      toolStarted = true;
      toolStartedResolve();
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return { content: 'late output' };
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'tool_call', data: { id: 'hard-relative-tool', name: 'read_file', input: { file_path: 'README.md' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use' } };
    },
  };
  const snapshotService = {
    async captureStepStart() { return null; },
    async captureStepFinish() { return null; },
  };

  const resultPromise = S.orchestrator.runAgentLoop('hard ordinary timeout', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 3, toolRegistry, snapshotService,
    timeoutMs: 2_000, deadlineWrapupReserveMs: 0,
    perTurnTimeoutMs: 5_000, streamStallMs: 5_000,
  }));
  await toolStartedPromise;
  t.mock.timers.tick(1_999);
  assert.equal(toolStarted, true);
  t.mock.timers.tick(1);
  const result = await resultPromise;

  assert.equal(calls, 1);
  assert.equal(toolStarted, true);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly?.reason, 'deadline');
});

test('a slow run_shell tool is not charged to the provider generation ceiling', { timeout: 30_000 }, async (t) => {
  // setTimeout-only: unlike the deadline test below, nothing here derives an
  // absolute deadline from Date.now(), and faking Date tripped an unrelated
  // completion-audit heuristic — so leave the real clock running.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let providerCalls = 0;
  let sawTimeoutFeedback = false;
  const toolRegistry = {
    async getDefinitions() {
      return [{ name: 'run_shell', description: 'shell', input_schema: { type: 'object', properties: {} } }];
    },
    async execute() {
      // No provider-ceiling timer is armed during local tool execution — that
      // is the property this test proves — so ticking here synchronously
      // is safe (nothing else is racing this await).
      await new Promise((resolve) => {
        setTimeout(resolve, 140);
        t.mock.timers.tick(140);
      });
      return {
        timed_out: true,
        timeout_ms: 600_000,
        error: 'command timed out after 600s; partial output: build still running; retry with a larger timeout or split the work',
      };
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      providerCalls += 1;
      if (providerCalls === 1) {
        yield { type: 'tool_call', data: { id: 'slow-shell', name: 'run_shell', input: { command: 'sleep 600', timeout_ms: 600_000 } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
        return;
      }
      sawTimeoutFeedback = JSON.stringify(request.messages).includes('command timed out after 600s');
      yield { type: 'text_delta', data: { text: 'The long shell timeout was returned as tool feedback.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('run long shell', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 3, toolRegistry,
    timeoutMs: 10_000, perTurnTimeoutMs: 60, streamStallMs: 2_000,
  }));

  assert.equal(providerCalls, 2);
  assert.equal(sawTimeoutFeedback, true);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out/i);
});

test('slow captureStepStart local work is outside the provider generation ceiling', { timeout: 30_000 }, async (t) => {
  // setTimeout-only — see the tool-discovery test below for why Date stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  let starts = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'text_delta', data: { text: 'Provider generation completed after slow preamble.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const snapshotService = {
    async captureStepStart() {
      starts += 1;
      // No provider-ceiling timer is armed during captureStepStart —
      // that is the property this test proves — so ticking here
      // synchronously is safe (nothing else is racing this await).
      await new Promise((resolve) => {
        setTimeout(resolve, 80);
        t.mock.timers.tick(80);
      });
      return null;
    },
    async captureStepFinish() { return null; },
  };

  const result = await S.orchestrator.runAgentLoop('slow preamble', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], snapshotService,
    timeoutMs: 10_000, perTurnTimeoutMs: 20, streamStallMs: 2_000,
  }));

  assert.equal(calls, 1);
  assert.equal(starts, 1);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out/i);
});

test('slow captureStepFinish local work is outside the provider generation ceiling', { timeout: 30_000 }, async (t) => {
  // setTimeout-only — see the tool-discovery test below for why Date stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let calls = 0;
  let finishes = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'text_delta', data: { text: 'Provider generation completed before slow finalization.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };
  const snapshotService = {
    async captureStepStart() { return null; },
    async captureStepFinish() {
      finishes += 1;
      // No provider-ceiling timer is armed during captureStepFinish —
      // that is the property this test proves — so ticking here
      // synchronously is safe (nothing else is racing this await).
      await new Promise((resolve) => {
        setTimeout(resolve, 80);
        t.mock.timers.tick(80);
      });
      return null;
    },
  };

  const result = await S.orchestrator.runAgentLoop('slow finalizer', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', tools: [], snapshotService,
    timeoutMs: 10_000, perTurnTimeoutMs: 20, streamStallMs: 2_000,
  }));

  assert.equal(calls, 1);
  assert.equal(finishes, 1);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out/i);
});

test('slow tool-definition discovery is outside the provider generation ceiling', { timeout: 30_000 }, async (t) => {
  // setTimeout-only — see the run_shell test above for why Date stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cwd = ptempCwd.tempCwd(t);
  let definitions = 0;
  let calls = 0;
  const toolRegistry = {
    async getDefinitions() {
      definitions += 1;
      // No provider-ceiling timer is armed during local tool discovery —
      // that is the property this test proves — so ticking here
      // synchronously is safe (nothing else is racing this await).
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
        t.mock.timers.tick(100);
      });
      return [];
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'text_delta', data: { text: 'Generation completed after local tool discovery.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('discover tools first', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 2, toolRegistry,
    timeoutMs: 10_000, perTurnTimeoutMs: 20, streamStallMs: 2_000,
  }));

  assert.equal(definitions, 1);
  assert.equal(calls, 1);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out/i);
});

test('hard deadline interrupts slow pre-provider tool discovery without a late provider call', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  let definitions = 0;
  let calls = 0;
  let definitionsStarted;
  let definitionsFinished;
  const definitionsStartedPromise = new Promise((resolve) => { definitionsStarted = resolve; });
  const definitionsFinishedPromise = new Promise((resolve) => { definitionsFinished = resolve; });
  const toolRegistry = {
    async getDefinitions() {
      definitions += 1;
      definitionsStarted();
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      definitionsFinished();
      return [];
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const resultPromise = S.orchestrator.runAgentLoop('respect the hard limit', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 2, toolRegistry,
    timeoutMs: 500, deadlineWrapupReserveMs: 0, perTurnTimeoutMs: 5_000,
  }));

  await definitionsStartedPromise;
  t.mock.timers.tick(500);
  const result = await resultPromise;

  assert.equal(definitions, 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(4_000);
  await definitionsFinishedPromise;
  await new Promise(setImmediate);
  assert.equal(calls, 0, 'settling tool discovery cannot start a late provider call');
  assert.equal(result.status, 'stopped_early');
});

test('pre-provider local error cannot forge TurnEngine time-control ownership', async (t) => {
  const cwd = ptempCwd.tempCwd(t);
  let definitions = 0;
  let calls = 0;
  const toolRegistry = {
    async getDefinitions() {
      definitions += 1;
      throw Object.assign(new Error('local definitions failed with a forged timeout marker'), {
        code: 'MEMDA_TURN_TIMEOUT',
        turnEngineTimeControl: true,
      });
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('do not trust public error fields', ptempCwd.quickRetryOptions({
    // No `timeoutMs` override: `getDefinitions()` throws before any provider call,
    // so no run timer is ever consulted; the production default for this run
    // (300 000 ms, coding-orchestrator.js:1368-1371) is the longer value.
    cwd, provider, model: 'fake-1', maxTurns: 2, toolRegistry,
  }));

  assert.equal(definitions, 1);
  assert.equal(calls, 0);
  assert.equal(result.success, false);
  assert.match(result.errors.join('\n'), /local definitions failed with a forged timeout marker/);
});

test('hard deadline interrupts slow captureStepStart and fences late provider work', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  let starts = 0;
  let calls = 0;
  let captureStarted;
  let captureFinished;
  const captureStartedPromise = new Promise((resolve) => { captureStarted = resolve; });
  const captureFinishedPromise = new Promise((resolve) => { captureFinished = resolve; });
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
      captureStarted();
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      captureFinished();
      return null;
    },
    async captureStepFinish() { return null; },
  };

  const resultPromise = S.orchestrator.runAgentLoop('stop local prework', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 2, tools: [], snapshotService,
    timeoutMs: 500, deadlineWrapupReserveMs: 0, perTurnTimeoutMs: 5_000,
  }));

  await captureStartedPromise;
  t.mock.timers.tick(500);
  const result = await resultPromise;

  assert.equal(starts, 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(3_500);
  await captureFinishedPromise;
  await new Promise(setImmediate);
  assert.equal(calls, 0, 'settling local snapshot work cannot start a late provider call');
  assert.equal(result.status, 'stopped_early');
});

test('short finite timeout reserves a default tool-less graceful wrap-up turn', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const cwd = ptempCwd.tempCwd(t);
  const requests = [];
  const toolRegistry = {
    async getDefinitions() {
      return [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {} } }];
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      requests.push(request);
      if (requests.length === 1) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(request.signal.reason);
          if (request.signal.aborted) onAbort();
          else request.signal.addEventListener('abort', onAbort, { once: true });
          t.mock.timers.tick(899);
          assert.equal(request.signal.aborted, false);
          t.mock.timers.tick(1);
        });
        return;
      }
      yield { type: 'text_delta', data: { text: 'Short run wrapped up with remaining work preserved.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('use the short run well', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 3, toolRegistry,
    timeoutMs: 1_000, perTurnTimeoutMs: 5_000, streamStallMs: 2_000,
  }));

  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.length > 0);
  assert.equal(requests[1].tools.length, 0);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly?.reason, 'deadline_wrapup');
  assert.match(result.output, /Short run wrapped up/);
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out|Deadline wrap-up reserve reached/i);
});

test('deadline reserve during a slow tool preserves pairing and reaches the wrap-up turn', { timeout: 30_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const cwd = ptempCwd.tempCwd(t);
  const requests = [];
  const toolRegistry = {
    async getDefinitions() {
      return [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {} } }];
    },
    async execute() {
      // _deadlineWrapupDelayMs below (50ms) is well under this 500ms tool
      // delay, so ticking through it fires the wrap-up check mid-flight —
      // same ordering the real 500ms sleep gave the real 50ms timer.
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
        t.mock.timers.tick(500);
      });
      return { content: 'late tool output' };
    },
  };
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'tool_call', data: { id: 'deadline-tool', name: 'read_file', input: { file_path: 'README.md' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
        return;
      }
      S.assertWireMessages(request.messages);
      S.assertToolPairing(request.messages, { strict: true });
      yield { type: 'text_delta', data: { text: 'Wrap-up preserved the interrupted tool pair and remaining work.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn' } };
    },
  };

  const result = await S.orchestrator.runAgentLoop('read then wrap up', ptempCwd.quickRetryOptions({
    cwd, provider, model: 'fake-1', maxTurns: 3, toolRegistry,
    timeoutMs: 10_000,
    absoluteDeadlineMs: Date.now() + 10_000,
    deadlineWrapupReserveMs: 1_000,
    _deadlineWrapupDelayMs: 50,
    perTurnTimeoutMs: 2_000,
    streamStallMs: 2_000,
  }));

  assert.equal(requests.length, 2);
  assert.equal(requests[1].tools.length, 0);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly?.reason, 'deadline_wrapup');
  assert.match(result.output, /Wrap-up preserved/);
  assert.doesNotMatch([result.output, result.stderr, ...(result.errors || [])].join('\n'), /Turn step timed out|Deadline wrap-up reserve reached/i);
});