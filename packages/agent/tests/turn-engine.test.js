'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { TurnEngine, getTurnEngineStats } = require('../runtime/turn-engine');
const { RunBudgetController } = require('../runtime/run-budget-controller');
const {
  PermissionService,
  WAIT_FOR_REPLY,
  clearPendingPermissions,
} = require('../coding/permission-service');
const {
  PermissionRulesStore,
  clearMemoryRules,
} = require('../coding/permission-rules-store');
const {
  runChatTurnWithEngine,
} = require('../chat/turn-engine-adapter');
const { waitFor } = require('../../../tools/wait-for');

// Under mocked timers: arm a simulated step delay, then tick it from a real setImmediate so the engine
// has armed its own watchdog/deadline timers first and the earlier-deadline timer fires before this delay resolves.
function mockedDelay(t, ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
    setImmediate(() => t.mock.timers.tick(ms));
  });
}

test('TurnEngine wraps a processor turn with shared policy hooks', async () => {
  const calls = [];
  const engine = new TurnEngine({
    now: (() => {
      let t = 1000;
      return () => {
        t += 25;
        return t;
      };
    })(),
    processor: {
      async runTurn(request) {
        calls.push(['processor', request.messages.length]);
        return { status: 'finished', usage: { input: 1, output: 1 } };
      },
    },
    policy: {
      mode: 'coding',
      beforeTurn: async () => calls.push(['before']),
      afterTurn: async () => calls.push(['after']),
    },
  });

  const result = await engine.runTurn({ messages: [{ role: 'user', content: 'hi' }] }, { turnIndex: 3 });
  assert.deepEqual(calls, [['before'], ['processor', 1], ['after']]);
  assert.equal(result.engine.mode, 'coding');
  assert.equal(result.engine.turnIndex, 3);
  // Lower bounds are banned: the soft `latencyMs >= 25` budget is
  // replaced by the exact value the injected clock produces — `runTurn` reads
  // `this.now()` exactly twice (`runtime/turn-engine.js:116,121`) and the
  // injected clock advances a fixed +25 per read, so this is a deterministic
  // function of the engine's two clock reads, never a wall-clock verdict.
  // The turn itself is already pinned above: calls order (line 55), mode, turnIndex.
  assert.equal(result.engine.latencyMs, 25);
});

test('TurnEngine owns a policy-driven multi-step loop with continuation and stop directives', async () => {
  const calls = [];
  const engine = new TurnEngine({
    policy: {
      mode: 'chat',
      beforeLoop: ({ context }) => calls.push(['before-loop', context.mode]),
      afterStep: ({ turnIndex }) => calls.push(['after-step', turnIndex]),
      afterLoop: ({ stopReason }) => calls.push(['after-loop', stopReason]),
    },
  });

  const result = await engine.runLoop({
    context: { mode: 'chat' },
    startTurn: 0,
    maxTurns: () => 4,
    runStep: async ({ turnIndex, control }) => {
      calls.push(['step', turnIndex]);
      if (turnIndex < 2) return control.continue({ toolCalls: [{ id: `tool-${turnIndex}` }] });
      return control.stop({ text: 'complete' }, 'final_answer');
    },
  });

  assert.deepEqual(calls, [
    ['before-loop', 'chat'],
    ['step', 0], ['after-step', 0],
    ['step', 1], ['after-step', 1],
    ['step', 2], ['after-step', 2],
    ['after-loop', 'final_answer'],
  ]);
  assert.equal(result.turnsExecuted, 3);
  assert.equal(result.stopReason, 'final_answer');
  assert.deepEqual(result.lastResult, { text: 'complete' });
});

test('TurnEngine records turns in the shared budget and validates explicit follow-up revisions', async () => {
  const budget = new RunBudgetController({ limits: { turns: 3 } });
  const engine = new TurnEngine();
  const result = await engine.runLoop({
    maxTurns: 3,
    budgetController: budget,
    runStep: async ({ turnIndex, control }) => {
      if (turnIndex === 0) {
        return control.continue(
          { step: 1 },
          { reason: 'tool_results', budgetRevision: budget.snapshot().revision },
        );
      }
      return control.stop({ step: 2 }, 'done');
    },
  });
  assert.equal(result.stopReason, 'done');
  assert.equal(result.budgetSnapshot.counters.turns, 2);

  await assert.rejects(
    engine.runLoop({
      maxTurns: 2,
      budgetController: new RunBudgetController({ limits: { turns: 2 } }),
      runStep: async ({ control }) => control.continue({}, { reason: 'retry', budgetRevision: 99 }),
    }),
    (error) => error.code === 'MEMDA_BUDGET_REVISION_STALE',
  );
});

test('TurnEngine exposes an honest blocked follow-up when no turn budget remains', async () => {
  const budget = new RunBudgetController({ limits: { turns: 1 } });
  const engine = new TurnEngine();
  const result = await engine.runLoop({
    maxTurns: 1,
    budgetController: budget,
    runStep: async ({ control }) => control.continue(
      { text: 'partial' },
      { reason: 'completion_review', remainingWork: ['run verification'] },
    ),
  });
  assert.equal(result.stopReason, 'followup_budget_exhausted');
  assert.equal(result.followUpBlocked.code, 'RUN_BUDGET_EXHAUSTED');
  assert.deepEqual(result.followUpBlocked.remainingWork, ['run verification']);
});

test('TurnEngine reports aborts and step errors through shared loop policy', async () => {
  const controller = new AbortController();
  const events = [];
  const engine = new TurnEngine({
    policy: {
      mode: 'coding',
      onAbort: () => events.push('abort'),
      onError: ({ error }) => {
        events.push(error.message);
        return { action: 'stop', reason: 'step_error' };
      },
    },
  });

  const errorResult = await engine.runLoop({
    maxTurns: 2,
    runStep: async () => { throw new Error('provider failed'); },
  });
  assert.equal(errorResult.stopReason, 'step_error');
  assert.equal(errorResult.turnsExecuted, 0, 'an error-stop with no result is not a completed turn');

  controller.abort();
  await assert.rejects(
    engine.runLoop({
      signal: controller.signal,
      maxTurns: 1,
      runStep: async () => ({ ok: true }),
    }),
    (err) => err?.code === 'MEMDA_TURN_ABORTED',
  );
  assert.deepEqual(events, ['provider failed', 'abort']);
});

test('TurnEngine retry_step waits then re-drives the same step without burning maxTurns', async () => {
  const retriesBefore = getTurnEngineStats().memda_step_retries;
  const calls = [];
  const sleeps = [];
  let attempts = 0;
  const engine = new TurnEngine({
    sleep: async (ms) => sleeps.push(ms),
    policy: {
      onError: ({ turnIndex, stepAttempt }) => {
        calls.push(['recover', turnIndex, stepAttempt]);
        return { action: 'retry_step', delayMs: 25, reason: 'retryable_infra' };
      },
    },
  });

  const result = await engine.runLoop({
    maxTurns: 1,
    runStep: async ({ turnIndex, retryAttempt }) => {
      calls.push(['step', turnIndex, retryAttempt]);
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('transient'), { status: 529 });
      return { ok: true };
    },
  });

  assert.deepEqual(calls, [
    ['step', 0, 0], ['recover', 0, 0],
    ['step', 0, 1], ['recover', 0, 1],
    ['step', 0, 2],
  ]);
  assert.deepEqual(sleeps, [25, 25]);
  assert.equal(result.turnsExecuted, 1);
  assert.deepEqual(result.results, [{ ok: true }]);
  assert.equal(getTurnEngineStats().memda_step_retries, retriesBefore + 2, 'counts actual step re-drives');
});

test('TurnEngine ignores accidental recovery result payloads on retry_step', async () => {
  let attempts = 0;
  const engine = new TurnEngine({
    sleep: async () => {},
    policy: {
      onError: () => ({ action: 'retry_step', delayMs: 0, result: { duplicate: true } }),
    },
  });
  const result = await engine.runLoop({
    maxTurns: 1,
    runStep: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('retry');
      return { final: true };
    },
  });
  assert.deepEqual(result.results, [{ final: true }]);
  assert.equal(result.turnsExecuted, 1);
});

test('TurnEngine retry backoff remains abort-aware', async () => {
  const retriesBefore = getTurnEngineStats().memda_step_retries;
  const controller = new AbortController();
  const engine = new TurnEngine({
    policy: { onError: () => ({ action: 'retry_step', delayMs: 60_000 }) },
  });
  const run = engine.runLoop({
    signal: controller.signal,
    maxTurns: 1,
    runStep: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); },
  });
  setImmediate(() => controller.abort());
  await assert.rejects(run, (error) => error?.code === 'MEMDA_TURN_ABORTED');
  assert.equal(getTurnEngineStats().memda_step_retries, retriesBefore, 'aborted backoff is not a re-drive');
});

test('TurnEngine keeps retry backoff abort-aware when an injected sleeper ignores its signal', async () => {
  const controller = new AbortController();
  const engine = new TurnEngine({
    sleep: async () => new Promise(() => {}),
    policy: { onError: () => ({ action: 'retry_step', delayMs: 60_000 }) },
  });
  const run = engine.runLoop({
    signal: controller.signal,
    maxTurns: 1,
    runStep: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); },
  });
  setImmediate(() => controller.abort());
  await assert.rejects(run, (error) => error?.code === 'MEMDA_TURN_ABORTED');
});

test('TurnEngine does not begin a retry after the run deadline', async () => {
  const retriesBefore = getTurnEngineStats().memda_step_retries;
  let now = 100;
  let steps = 0;
  const engine = new TurnEngine({
    now: () => now,
    sleep: async () => { now = 200; },
    policy: {
      onError: ({ error }) => error.code === 'MEMDA_TURN_DEADLINE'
        ? { action: 'stop', reason: 'deadline' }
        : { action: 'retry_step', delayMs: 100 },
    },
  });
  const result = await engine.runLoop({
    deadlineMs: 150,
    maxTurns: 1,
    runStep: async () => { steps += 1; throw Object.assign(new Error('unavailable'), { status: 503 }); },
  });
  assert.equal(steps, 1);
  assert.equal(result.stopReason, 'deadline');
  assert.equal(getTurnEngineStats().memda_step_retries, retriesBefore, 'deadline-rejected retry is not counted');
});

test('TurnEngine classifies an SDK AbortError as its internal timeout when the watchdog fired', async () => {
  const recovered = [];
  const interruptedTurn = { status: 'error', providerError: { type: 'timeout' } };
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        recovered.push(error);
        return { action: 'stop', reason: 'internal_timeout' };
      },
    },
  });

  const result = await engine.runLoop({
    maxTurns: 1,
    perTurnTimeoutMs: 10,
    runStep: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new DOMException('The operation was aborted', 'AbortError');
        error.turn = interruptedTurn;
        reject(error);
      }, { once: true });
    }),
  });

  assert.equal(result.stopReason, 'internal_timeout');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].code, 'MEMDA_TURN_TIMEOUT');
  assert.equal(recovered[0].timeLimitPhase, 'in_flight');
  assert.strictEqual(recovered[0].turn, interruptedTurn);
});

test('TurnEngine preserves an arbitrary local error that arrives after its watchdog fires', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const recovered = [];
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        recovered.push(error);
        return { action: 'stop', reason: 'local_failure' };
      },
    },
  });

  const result = await engine.runLoop({
    maxTurns: 1,
    perTurnTimeoutMs: 5,
    runStep: async () => {
      await mockedDelay(t, 12);
      throw new Error('local database write failed');
    },
  });

  assert.equal(result.stopReason, 'local_failure');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].message, 'local database write failed');
  assert.equal(recovered[0].code, undefined);
});

test('TurnEngine external abort wins over a generic SDK AbortError and bypasses recovery', async () => {
  const controller = new AbortController();
  let recoverCalls = 0;
  const engine = new TurnEngine({
    policy: {
      onError: () => {
        recoverCalls += 1;
        return { action: 'retry_step', delayMs: 0 };
      },
    },
  });
  const run = engine.runLoop({
    signal: controller.signal,
    maxTurns: 1,
    perTurnTimeoutMs: 5_000,
    runStep: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')), { once: true });
    }),
  });
  setImmediate(() => controller.abort(new Error('hard user stop')));

  await assert.rejects(run, (error) => error?.code === 'MEMDA_TURN_ABORTED');
  assert.equal(recoverCalls, 0);
});

test('TurnEngine enforces deadline limits through a per-step abort signal', async () => {
  const errors = [];
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        errors.push(error.code);
        return { action: 'stop', reason: 'timed_out' };
      },
    },
  });

  const result = await engine.runLoop({
    maxTurns: 2,
    deadlineMs: Date.now() + 1_000,
    perTurnTimeoutMs: 10,
    runStep: async ({ signal }) => {
      assert.ok(signal, 'the active step receives an abort signal');
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      });
    },
  });

  assert.deepEqual(errors, ['MEMDA_TURN_TIMEOUT']);
  assert.equal(result.stopReason, 'timed_out');
  assert.equal(result.turnsExecuted, 0);
});

test('TurnEngine preserves an in-flight provider rejection after a deadline abort', async () => {
  const providerError = Object.assign(new Error('provider request aborted'), { code: 'AI_PROVIDER_ERROR' });
  let recoveredError = null;
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        recoveredError = error;
        return { action: 'stop', reason: 'provider_error' };
      },
    },
  });

  const result = await engine.runLoop({
    maxTurns: 1,
    deadlineMs: Date.now() + 10,
    perTurnTimeoutMs: 1_000,
    runStep: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(providerError), { once: true });
    }),
  });

  assert.equal(result.stopReason, 'provider_error');
  assert.strictEqual(recoveredError, providerError);
});

test('TurnEngine marks a deadline that fires before a step as pre-step', async () => {
  let recoveredError = null;
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        recoveredError = error;
        return { action: 'stop', reason: 'deadline' };
      },
    },
  });

  await engine.runLoop({
    maxTurns: 1,
    deadlineMs: Date.now() - 1,
    runStep: async () => { throw new Error('step must not run'); },
  });

  assert.equal(recoveredError?.code, 'MEMDA_TURN_DEADLINE');
  assert.equal(recoveredError?.timeLimitPhase, 'pre_step');
});

test('TurnEngine can keep deadlines pre-step only while preserving per-turn aborts', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const engine = new TurnEngine();
  const completed = await engine.runLoop({
    maxTurns: 1,
    deadlineMs: Date.now() + 5,
    deadlineInFlight: false,
    perTurnTimeoutMs: 1_000,
    runStep: async ({ signal }) => {
      await mockedDelay(t, 20);
      assert.equal(signal.aborted, false);
      return { ok: true };
    },
  });
  assert.equal(completed.turnsExecuted, 1);
  assert.deepEqual(completed.lastResult, { ok: true });

  const errors = [];
  const timeoutEngine = new TurnEngine({
    policy: {
      onError: ({ error }) => {
        errors.push(error.code);
        return { action: 'stop', reason: 'timed_out' };
      },
    },
  });
  let stepStarted;
  const stepStartedPromise = new Promise((resolve) => { stepStarted = resolve; });
  const timedOutPromise = timeoutEngine.runLoop({
    maxTurns: 1,
    deadlineMs: Date.now() + 1_000,
    deadlineInFlight: false,
    perTurnTimeoutMs: 10,
    runStep: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      stepStarted();
    }),
  });
  await stepStartedPromise;
  t.mock.timers.tick(10);
  const timedOut = await timedOutPromise;
  assert.deepEqual(errors, ['MEMDA_TURN_TIMEOUT']);
  assert.equal(timedOut.stopReason, 'timed_out');
});

test('TurnEngine excludes a generic suspension from the provider budget but not the run deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const engine = new TurnEngine();
  const startedAt = Date.now();
  await assert.rejects(engine.runLoop({
      maxTurns: 1,
      deadlineMs: startedAt + 25,
      perTurnTimeoutMs: 25,
      runStep: async ({ timeoutBudget }) => {
        timeoutBudget.pause('local:test');
        await mockedDelay(t, 60);
        timeoutBudget.resume('local:test');
        return { ok: true };
      },
    }), (error) => error?.code === 'MEMDA_TURN_DEADLINE');
});

test('TurnEngine keeps an explicit administrative wall deadline running across timeout-budget suspension', async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const startedAt = Date.now();
  let abortedAt = null;
  let deadlineSignal = null;
  let signalReady;
  const signalStarted = new Promise((resolve) => { signalReady = resolve; });
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => ({ action: 'stop', reason: error.code }),
    },
  });

  const resultPromise = engine.runLoop({
    maxTurns: 1,
    deadlineMs: startedAt + 90,
    deadlinePolicy: 'wall',
    perTurnTimeoutMs: 1_000,
    runStep: async ({ signal, timeoutBudget }) => {
      deadlineSignal = signal;
      signalReady();
      timeoutBudget.pause('approval');
      setTimeout(() => timeoutBudget.resume('approval'), 180);
      await new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      abortedAt = Date.now();
      throw signal.reason;
    },
  });
  await signalStarted;
  t.mock.timers.tick(89);
  assert.equal(deadlineSignal.aborted, false);
  t.mock.timers.tick(1);
  const result = await resultPromise;

  assert.equal(result.stopReason, "MEMDA_TURN_DEADLINE");
  assert.equal(abortedAt - startedAt, 90);
});

test('TurnEngine freezes an active-time deadline while permission is parked', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const startedAt = Date.now();
  const engine = new TurnEngine();
  const result = await engine.runLoop({
    maxTurns: 1,
    deadlineMs: startedAt + 45,
    deadlinePolicy: 'active',
    perTurnTimeoutMs: 45,
    runStep: async ({ signal, timeoutBudget }) => {
      timeoutBudget.pause('permission:perm_test', { kind: 'approval' });
      t.mock.timers.tick(80);
      assert.equal(signal.aborted, false);
      const parked = timeoutBudget.snapshot();
      assert.equal(parked.paused, true);
      assert.equal(parked.approvalWaitMs, 80);
      timeoutBudget.resume('permission:perm_test');
      t.mock.timers.tick(5);
      assert.equal(signal.aborted, false);
      return { ok: true };
    },
  });

  assert.deepEqual(result.lastResult, { ok: true });
  assert.notEqual(result.stopReason, 'MEMDA_TURN_DEADLINE');
});

test('TurnEngine keeps the run deadline active while local work pauses the provider budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const startedAt = Date.now();
  const engine = new TurnEngine({
    policy: {
      onError: ({ error }) => ({ action: 'stop', reason: error.code }),
    },
  });

  // Proves the property causally instead of via a wall-clock upper bound: the local work's
  // own 500ms timer never gets to fire — the run deadline aborts it first, so runStep never
  // resolves to `{ tooLate: true }`. If the run deadline had been extended by the local
  // pause (the bug this test protects against), localWorkCompleted would flip to true.
  let localWorkCompleted = false;
  let localWorkStarted;
  const localWorkStartedPromise = new Promise((resolve) => { localWorkStarted = resolve; });
  const resultPromise = engine.runLoop({
    maxTurns: 1,
    deadlineMs: startedAt + 80,
    deadlinePolicy: 'active',
    perTurnTimeoutMs: 1_000,
    runStep: async ({ signal, timeoutBudget }) => {
      timeoutBudget.pause('local-pre-provider', { kind: 'local' });
      localWorkStarted();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      localWorkCompleted = true;
      return { tooLate: true };
    },
  });
  await localWorkStartedPromise;
  t.mock.timers.tick(80);
  const result = await resultPromise;

  assert.equal(result.stopReason, 'MEMDA_TURN_DEADLINE');
  assert.equal(localWorkCompleted, false, 'the run deadline must abort local work before its own 500ms timer fires');
});

test('TurnEngine accounts approval wait per keyed pause when another blocker remains', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const engine = new TurnEngine();
  const result = await engine.runLoop({
    maxTurns: 1,
    perTurnTimeoutMs: 500,
    runStep: async ({ timeoutBudget }) => {
      timeoutBudget.pause('permission:perm_nested', { kind: 'approval' });
      await mockedDelay(t, 35);
      timeoutBudget.pause('provider-auth');
      await mockedDelay(t, 25);
      timeoutBudget.resume('permission:perm_nested');
      const stillBlocked = timeoutBudget.snapshot();
      assert.equal(stillBlocked.paused, true);
      assert.deepEqual(stillBlocked.pauseReasons, ['provider-auth']);
      assert.ok(stillBlocked.approvalWaitMs >= 50, `approval wait was lost: ${stillBlocked.approvalWaitMs}`);
      const approvalWaitAtResolution = stillBlocked.approvalWaitMs;
      await mockedDelay(t, 25);
      assert.ok(
        timeoutBudget.snapshot().approvalWaitMs - approvalWaitAtResolution < 15,
        'approval wait must stop when that approval lease resolves',
      );
      timeoutBudget.resume('provider-auth');
      return { ok: true };
    },
  });

  assert.deepEqual(result.lastResult, { ok: true });
  assert.ok(result.blockedMs >= 75, `overall blocked union was not retained: ${result.blockedMs}`);
});

test('TurnEngine still honors external cancellation while its timeout budget is suspended', async () => {
  const controller = new AbortController();
  const engine = new TurnEngine();
  const run = engine.runLoop({
    signal: controller.signal,
    maxTurns: 1,
    perTurnTimeoutMs: 5_000,
    runStep: async ({ signal, timeoutBudget }) => {
      timeoutBudget.pause('permission:test');
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      });
    },
  });

  setTimeout(() => controller.abort(), 20);
  // `err.code === 'MEMDA_TURN_ABORTED'` (not a timeout-derived code) already proves the
  // rejection was caused by the external abort, not by waiting out the paused 5s per-turn
  // timeout; a real hang is caught by the runner's per-file/test timeout.
  await assert.rejects(run, (err) => err?.code === 'MEMDA_TURN_ABORTED');
});

test('chat turn engine uses StreamProcessor for blocking provider turns and tool results', async () => {
  const progress = [];
  let executed = 0;
  const provider = {
    type: 'fake-chat',
    async chat(request) {
      assert.equal(request.model, 'fake-model');
      assert.equal(request.promptCache, true);
      assert.equal(request.messages[0].content, 'use a tool');
      return {
        content: 'checking',
        model: request.model,
        provider: 'fake-chat',
        stopReason: 'tool_use',
        usage: { input: 5, output: 2 },
        toolCalls: [{ id: 'toolu_1', name: 'lookup', input: { query: 'x' } }],
      };
    },
  };

  const response = await runChatTurnWithEngine({
    provider,
    model: 'fake-model',
    request: {
      model: 'fake-model',
      maxTokens: 128,
      system: 'system',
      messages: [{ role: 'user', content: 'use a tool' }],
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
      promptCache: true,
    },
    sessionId: 'chat-session',
    cwd: process.cwd(),
    turnIndex: 0,
    retries: 0,
    compactToolResult: (_name, result) => `compact:${result}`,
    normalizeToolCallEvidence: () => ({ ok: true }),
    onProgress: (event) => progress.push(event),
    executeTool: async (call) => {
      executed += 1;
      assert.equal(call.name, 'lookup');
      assert.deepEqual(call.input, { query: 'x' });
      return { answer: 42 };
    },
  });

  assert.equal(executed, 1);
  assert.equal(response.content, 'checking');
  assert.equal(response.toolCalls.length, 1);
  assert.equal(response._engineToolOutputs.length, 1);
  assert.equal(response._engineToolOutputs[0].message.content, 'compact:{"answer":42}');
  assert.equal(progress.filter((event) => event.type === 'tool_call').length, 1);
  assert.equal(progress.filter((event) => event.type === 'tool_result').length, 1);
});

// Wait on the progress EVENT, not on a clock. The shared helper owns
// the hang guard (this file is in the 54 s unit tier), so there is no local
// deadline to shorten and no sleep-poll.
async function waitForProgress(progress, type) {
  return waitFor(() => progress.find((entry) => entry.type === type), {
    label: `${type} progress event`,
  });
}

function permissionProvider(toolCallId) {
  return {
    type: 'fake-chat',
    async chat(request) {
      return {
        content: 'checking',
        model: request.model,
        provider: 'fake-chat',
        stopReason: 'tool_use',
        usage: { input: 5, output: 2 },
        toolCalls: [{
          id: toolCallId,
          name: 'run_shell',
          input: { command: 'printf approved' },
        }],
      };
    },
  };
}

function permissionTurnOptions({
  service,
  progress,
  executed,
  toolCallId,
  sessionId,
}) {
  return {
    provider: permissionProvider(toolCallId),
    model: 'fake-model',
    request: {
      model: 'fake-model',
      maxTokens: 128,
      system: 'system',
      messages: [{ role: 'user', content: 'run the command' }],
      tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
    },
    sessionId,
    cwd: '/repo',
    turnIndex: 0,
    retries: 0,
    permissionService: service,
    runtimeProfile: {
      profileId: 'chat',
      permissionProfile: 'assistant-safe',
      persistenceProfile: 'chat-ledger',
      outputContract: 'assistant-reply',
      toolsets: ['chat', 'local'],
    },
    headless: false,
    onProgress: (event) => progress.push(event),
    executeTool: async () => {
      executed.count += 1;
      return { output: 'approved' };
    },
  };
}

test('chat turn engine waits indefinitely for unified permission and approve/always resolve it', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const events = new EventEmitter();
  const rulesStore = new PermissionRulesStore();
  const service = new PermissionService({
    events,
    rulesStore,
    timeoutMs: WAIT_FOR_REPLY,
    permissionProfile: 'assistant-safe',
    evaluatePermission: async () => ({ decision: 'ask', reason: 'test approval', matchedRule: { id: 'explicit-test-ask' } }),
  });
  const progress = [];
  const executed = { count: 0 };
  const firstRun = runChatTurnWithEngine(permissionTurnOptions({
    service,
    progress,
    executed,
    toolCallId: 'tool-permission-once',
    sessionId: 'chat-permission-once',
  }));
  const request = await waitForProgress(progress, 'permission_request');

  // A causal barrier, never a real delay: `timeoutMs: WAIT_FOR_REPLY`
  // (< 0) means the service arms NO expiry timer — `permission-service.js:667`
  // only arms one when `effectiveTimeout > 0` — so `intent.expiresAtMs` is null
  // and nothing in the service can auto-deny this ask. The parked entry is read
  // through its own state; it can only be settled by the reply below.
  const pendingOnce = service.list({ sessionId: 'chat-permission-once' });
  assert.equal(pendingOnce.length, 1, 'interactive ask must not auto-deny');
  assert.equal(pendingOnce[0].intent.expiresAtMs, null, 'no expiry is armed, so no auto-deny is possible');
  const onceEntry = pendingOnce[0];
  service.reply({ requestId: request.permId, schemaVersion: 2, resolutionId: `test:${request.permId}`, expected: onceEntry.intent, reply: 'once' });
  await firstRun;
  assert.equal(executed.count, 1);
  assert.equal(progress.find((event) => event.type === 'permission_resolved')?.decision, 'allow');

  progress.length = 0;
  const alwaysRun = runChatTurnWithEngine(permissionTurnOptions({
    service,
    progress,
    executed,
    toolCallId: 'tool-permission-always',
    sessionId: 'chat-permission-always',
  }));
  const alwaysRequest = await waitForProgress(progress, 'permission_request');
  const alwaysEntry = service.list({ sessionId: 'chat-permission-always' })[0];
  service.reply({ requestId: alwaysRequest.permId, schemaVersion: 2, resolutionId: `test:${alwaysRequest.permId}`, expected: alwaysEntry.intent, reply: 'always' });
  await alwaysRun;
  assert.equal(executed.count, 2);

  progress.length = 0;
  await runChatTurnWithEngine(permissionTurnOptions({
    service,
    progress,
    executed,
    toolCallId: 'tool-permission-reused',
    sessionId: 'chat-permission-reused',
  }));
  assert.equal(executed.count, 3);
  assert.equal(progress.some((event) => event.type === 'permission_request'), false, 'always rule should be reused');
});

test('chat turn engine returns typed permission feedback when the unified request is denied', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const service = new PermissionService({
    events: new EventEmitter(),
    timeoutMs: WAIT_FOR_REPLY,
    permissionProfile: 'assistant-safe',
    evaluatePermission: async () => ({ decision: 'ask', reason: 'test denial', matchedRule: { id: 'explicit-test-deny' } }),
  });
  const progress = [];
  const executed = { count: 0 };
  const run = runChatTurnWithEngine(permissionTurnOptions({
    service,
    progress,
    executed,
    toolCallId: 'tool-permission-deny',
    sessionId: 'chat-permission-deny',
  }));
  const request = await waitForProgress(progress, 'permission_request');
  const deniedEntry = service.list({ sessionId: 'chat-permission-deny' })[0];
  service.reply({ requestId: request.permId, schemaVersion: 2, resolutionId: `test:${request.permId}`, expected: deniedEntry.intent, reply: 'reject', message: 'Not for this task' });
  const response = await run;

  assert.equal(executed.count, 0);
  assert.equal(progress.find((event) => event.type === 'permission_resolved')?.decision, 'deny');
  assert.match(response._engineToolOutputs[0].message.content, /Permission denied: Not for this task/);
});
