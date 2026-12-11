'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



test('deferred provider attempt stays nonterminal until idempotent finalization emits one failure lifecycle', async () => {
  const records = [];
  const laneEvents = [];
  const liveEvents = [];
  const spineEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('overloaded'), { status: 503 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart: (record) => records.push(record),
      appendLaneEvent: (record) => laneEvents.push(record),
    },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const turn = await processor.runTurn({
    sessionId: 's-deferred-provider', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  assert.equal(turn.status, 'error', 'policy still receives the provider failure');
  assert.equal(records.filter((row) => row.partType === 'provider_attempt_error').length, 1);
  assert.equal(records.filter((row) => row.partType === 'error').length, 0);
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data.status === 'failed').length, 0);
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data.status === 'failed').length, 0);
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data.status === 'error').length, 0);
  assert.ok(records.some((row) => row.partType === 'runtime_item' && row.data.status === 'retrying'));
  assert.ok(records.some((row) => row.partType === 'runtime_turn' && row.data.status === 'retrying'));
  assert.ok(records.some((row) => row.partType === 'step_finish' && row.data.status === 'retrying'));
  assert.equal(laneEvents.some((event) => event.name === 'session.failed'), false);
  assert.equal(liveEvents.some((event) => event.type === 'error'), false);
  assert.equal(spineEvents.some((event) => event.type === 'task_failed'), false);

  await processor.finalizeDeferredProviderFailure(turn);
  await processor.finalizeDeferredProviderFailure(turn);

  assert.equal(records.filter((row) => row.partType === 'error').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data.status === 'failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data.status === 'failed').length, 1);
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data.status === 'error').length, 1);
  assert.equal(laneEvents.filter((event) => event.name === 'session.failed').length, 1);
  assert.equal(liveEvents.filter((event) => event.type === 'error').length, 1);
  assert.equal(spineEvents.filter((event) => event.type === 'task_failed').length, 1);
});

// The attempt-evidence part and the finalize terminal part persist the
// SAME failure. stream-processor.js:797-801 explains why both are written
// (attempt evidence must survive even if the owner reconnects successfully);
// this test locks in that they now carry a shared idempotency key — turn id +
// a hash of the message — so CTM's reader can collapse them into one
// user-facing row without depending on adjacency (see
// packages/ctm/lib/memda-ctm-history.js's `ctx.memdaFailureIndexByKey`).
test('the attempt part and the finalize terminal part share one failureDedupeKey', async () => {
  const records = [];
  const spineEvents = [];
  const liveEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('overloaded'), { status: 503 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: { appendPart: (record) => records.push(record), appendLaneEvent: () => {} },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const turn = await processor.runTurn({
    sessionId: 's-dedupe-key', cwd: '/tmp/repo', turnId: 'turn-dedupe-1',
    messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  const attemptRecord = records.find((row) => row.partType === 'provider_attempt_error');
  assert.ok(attemptRecord, 'attempt-evidence part recorded');
  const attemptKey = attemptRecord.data.dedupeKey;
  assert.ok(attemptKey, 'attempt part carries a dedupeKey');

  const attemptLiveEvent = liveEvents.find((event) => event.type === 'provider_attempt_error');
  assert.equal(attemptLiveEvent.dedupeKey, attemptKey, 'live event carries the same key as the persisted part');
  assert.equal(turn.failureDedupeKey, attemptKey, 'threaded onto the turn/state for finalize to reuse verbatim');

  await processor.finalizeDeferredProviderFailure(turn);

  const errorRecord = records.find((row) => row.partType === 'error');
  assert.ok(errorRecord, 'finalize terminal part recorded');
  assert.equal(errorRecord.data.dedupeKey, attemptKey, 'finalize error part reuses the EXACT SAME key as the attempt part');

  const taskFailedEvent = spineEvents.find((event) => event.type === 'task_failed');
  assert.ok(taskFailedEvent, 'task_failed spine projection recorded');
  assert.equal(taskFailedEvent.payload.dedupeKey, attemptKey, 'task_failed spine payload carries the same key too');
});

// Confirms `_failureDedupeKey` is a pure function of (turnId, message) so a
// caller that constructs `turn` without going through runTurn's catch block
// (e.g. a replayed/reconstructed turn) still derives the identical key
// finalizeDeferredProviderFailure would have used.
test('_failureDedupeKey is deterministic: same (turnId, message) always yields the same key', () => {
  const processor = new S.StreamProcessor({ provider: { type: 'fake' }, model: 'fake-1' });
  const a = processor._failureDedupeKey('turn-1', 'Anthropic: your org must have data retention enabled.');
  const b = processor._failureDedupeKey('turn-1', 'Anthropic: your org must have data retention enabled.');
  const differentTurn = processor._failureDedupeKey('turn-2', 'Anthropic: your org must have data retention enabled.');
  const differentMessage = processor._failureDedupeKey('turn-1', 'a completely different failure');
  assert.equal(a, b);
  assert.notEqual(a, differentTurn);
  assert.notEqual(a, differentMessage);
});

test('deferred provider attempt observer outage remains incomplete without duplicating successful projections', async () => {
  let failAttemptObservers = false;
  const liveEvents = [];
  const spineEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        failAttemptObservers = true;
        throw Object.assign(new Error('overloaded'), { status: 503 });
      },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart(record) {
        if (failAttemptObservers && [
          'provider_attempt_error', 'runtime_item', 'runtime_turn', 'step_finish', 'error',
        ].includes(record.partType)) throw new Error(`observer unavailable: ${record.partType}`);
      },
      appendLaneEvent() {
        if (failAttemptObservers) throw new Error('lane observer unavailable');
      },
    },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const turn = await processor.runTurn({
    sessionId: 's-deferred-best-effort', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });
  assert.equal(turn.status, 'error');
  assert.equal(turn.providerError.status, 503);
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), false);
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), false);
  assert.equal(liveEvents.filter((event) => event.type === 'error').length, 1);
  assert.equal(spineEvents.filter((event) => event.type === 'task_failed').length, 1);
});

test('deferred provider retry settlement is idempotent and emits no failure lifecycle', async () => {
  const records = [];
  const laneEvents = [];
  const liveEvents = [];
  const spineEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('overloaded'), { status: 503 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart: (record) => records.push(record),
      appendLaneEvent: (record) => laneEvents.push(record),
    },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));

  const turn = await processor.runTurn({
    sessionId: 's-deferred-settle', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });
  assert.equal(await processor.settleDeferredProviderAttempt(turn, { outcome: 'retried' }), true);
  assert.equal(await processor.settleDeferredProviderAttempt(turn, { outcome: 'retried' }), false);

  const latestItem = records.filter((row) => row.partType === 'runtime_item' && row.data.itemId === turn.messageId).at(-1);
  const latestTurn = records.filter((row) => row.partType === 'runtime_turn' && row.data.turnId === turn.turnId).at(-1);
  const latestStep = records.filter((row) => row.partType === 'step_finish' && row.data.messageId === turn.messageId).at(-1);
  assert.equal(latestItem.data.status, 'cancelled');
  assert.equal(latestItem.data.data.outcome, 'retried');
  assert.equal(latestTurn.data.status, 'cancelled');
  assert.equal(latestTurn.data.data.outcome, 'retried');
  assert.equal(latestStep.data.status, 'cancelled');
  assert.equal(latestStep.data.outcome, 'retried');
  assert.equal(records.some((row) => row.partType === 'error'), false);
  assert.equal(laneEvents.some((event) => event.name === 'session.failed'), false);
  assert.equal(liveEvents.some((event) => event.type === 'error'), false);
  assert.equal(spineEvents.some((event) => event.type === 'task_failed'), false);
});

test('a neutral-settled provider attempt can upgrade to failure but cannot downgrade afterward', async () => {
  const records = [];
  const laneEvents = [];
  const liveEvents = [];
  const spineEvents = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('invalid request'), { status: 400 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart: (record) => records.push(record),
      appendLaneEvent: (record) => laneEvents.push(record),
    },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));
  const turn = await processor.runTurn({
    sessionId: 's-settle-upgrade', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  assert.equal(await processor.settleDeferredProviderAttempt(turn), true);
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), true);
  assert.equal(await processor.settleDeferredProviderAttempt(turn), false, 'failure finalization is one-way');

  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data.itemId === turn.messageId).at(-1).data.status, 'failed');
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data.turnId === turn.turnId).at(-1).data.status, 'failed');
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data.messageId === turn.messageId).at(-1).data.status, 'error');
  assert.equal(records.filter((row) => row.partType === 'error').length, 1);
  assert.equal(laneEvents.filter((event) => event.name === 'session.failed').length, 1);
  assert.equal(liveEvents.filter((event) => event.type === 'error').length, 1);
  assert.equal(spineEvents.filter((event) => event.type === 'task_failed').length, 1);
});

test('deferred retry settlement replays only a failed terminal projection', async () => {
  const records = [];
  const liveEvents = [];
  let failRuntimeTurnOnce = false;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('overloaded'), { status: 503 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart(record) {
        if (failRuntimeTurnOnce
            && record.partType === 'runtime_turn'
            && record.data.status === 'cancelled') {
          failRuntimeTurnOnce = false;
          throw new Error('runtime turn projection unavailable');
        }
        records.push(record);
      },
    },
  });
  processor.on('event', (event) => liveEvents.push(event));
  const turn = await processor.runTurn({
    sessionId: 's-deferred-settle-replay', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  failRuntimeTurnOnce = true;
  assert.equal(await processor.settleDeferredProviderAttempt(turn, { outcome: 'retried' }), false);
  assert.equal(await processor.settleDeferredProviderAttempt(turn, { outcome: 'retried' }), true);
  assert.equal(await processor.settleDeferredProviderAttempt(turn, { outcome: 'retried' }), false);

  const terminalItems = records.filter((row) => row.partType === 'runtime_item' && row.data.status === 'cancelled');
  const terminalTurns = records.filter((row) => row.partType === 'runtime_turn' && row.data.status === 'cancelled');
  const terminalSteps = records.filter((row) => row.partType === 'step_finish' && row.data.status === 'cancelled');
  assert.equal(terminalItems.length, 1, 'successful item settlement must not replay');
  assert.equal(terminalTurns.length, 1, 'failed turn settlement must be repaired exactly once');
  assert.equal(terminalSteps.length, 1, 'successful step settlement must not replay');
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data.itemId === turn.messageId).at(-1).data.status, 'cancelled');
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data.turnId === turn.turnId).at(-1).data.status, 'cancelled');
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data.messageId === turn.messageId).at(-1).data.status, 'cancelled');
  assert.equal(liveEvents.filter((event) => event.type === 'step_finish' && event.status === 'cancelled').length, 1);
});

test('deferred final failure replays only failed projections and completes one lifecycle', async () => {
  const records = [];
  const laneEvents = [];
  const liveEvents = [];
  const spineEvents = [];
  let failRuntimeTurnOnce = false;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() { throw Object.assign(new Error('overloaded'), { status: 503 }); },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart(record) {
        if (failRuntimeTurnOnce
            && record.partType === 'runtime_turn'
            && record.data.status === 'failed') {
          failRuntimeTurnOnce = false;
          throw new Error('runtime turn projection unavailable');
        }
        records.push(record);
      },
      appendLaneEvent(record) { laneEvents.push(record); },
    },
    eventSpine: { emitEvent: (type, payload) => spineEvents.push({ type, payload }) },
  });
  processor.on('event', (event) => liveEvents.push(event));
  const turn = await processor.runTurn({
    sessionId: 's-deferred-final-replay', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  failRuntimeTurnOnce = true;
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), false);
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), true);
  assert.equal(await processor.finalizeDeferredProviderFailure(turn), false);

  const failedItems = records.filter((row) => row.partType === 'runtime_item' && row.data.status === 'failed');
  const failedTurns = records.filter((row) => row.partType === 'runtime_turn' && row.data.status === 'failed');
  const failedSteps = records.filter((row) => row.partType === 'step_finish' && row.data.status === 'error');
  assert.equal(records.filter((row) => row.partType === 'error').length, 1, 'successful error projection must not replay');
  assert.equal(failedItems.length, 1, 'successful item failure must not replay');
  assert.equal(failedTurns.length, 1, 'failed turn projection must be repaired exactly once');
  assert.equal(failedSteps.length, 1, 'successful step failure must not replay');
  assert.equal(records.filter((row) => row.partType === 'runtime_item' && row.data.itemId === turn.messageId).at(-1).data.status, 'failed');
  assert.equal(records.filter((row) => row.partType === 'runtime_turn' && row.data.turnId === turn.turnId).at(-1).data.status, 'failed');
  assert.equal(records.filter((row) => row.partType === 'step_finish' && row.data.messageId === turn.messageId).at(-1).data.status, 'error');
  assert.equal(laneEvents.filter((event) => event.name === 'session.failed').length, 1);
  assert.equal(liveEvents.filter((event) => event.type === 'error').length, 1);
  assert.equal(spineEvents.filter((event) => event.type === 'task_failed').length, 1);
});

test('throwing event listeners cannot turn a valid provider stream into a failed turn', async () => {
  const observed = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'completed' } };
        yield { type: 'finish', data: { stopReason: 'end_turn' } };
      },
    },
    model: 'fake-1',
  });
  processor.on('event', () => { throw new Error('broken live observer'); });
  processor.on('event', (event) => observed.push(event.type));

  const turn = await processor.runTurn({
    sessionId: 's-listener-isolation', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }], tools: [],
  });

  assert.equal(turn.status, 'finished');
  assert.equal(turn.text, 'completed');
  assert.ok(observed.includes('text_delta'));
  assert.ok(observed.includes('step_finish'));
});

test('StreamProcessor does not invoke or retry a pre-aborted provider call', async () => {
  let calls = 0;
  const provider = {
    type: 'anthropic',
    async chat() {
      calls += 1;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'claude-opus-4-7',
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const controller = new AbortController();
  controller.abort();
  const result = await processor.runTurn({
    sessionId: 's-abort',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'review this' }],
    tools: [],
    signal: controller.signal,
  });

  assert.equal(calls, 0, 'pre-aborted request is fenced before provider invocation');
  assert.equal(result.status, 'error');
});

test('StreamProcessor soft steering interrupt preserves partial output and completed tools', async () => {
  const sampling = new AbortController();
  const fullTurn = new AbortController();
  const records = [];
  const events = [];
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      yield { type: 'tool_call', data: { id: 'tool-before-steer', name: 'read_file', input: { file_path: 'a.js' } } };
      yield { type: 'text_delta', data: { text: 'I started with the original approach. ' } };
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw request.signal.reason;
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async () => ({ content: 'file contents retained' }),
    now: () => '2026-07-15T10:00:00.000Z',
  });
  processor.on('event', (event) => events.push(event));

  const turnPromise = processor.runTurn({
    sessionId: 's-soft-steer',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'start' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    signal: fullTurn.signal,
    samplingSignal: sampling.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const reason = new Error('Sampling interrupted by user steering');
  reason.code = 'MEMDA_STEER_INTERRUPT';
  sampling.abort(reason);
  const result = await turnPromise;

  assert.equal(result.status, 'interrupted');
  assert.equal(result.stopReason, 'steered');
  assert.equal(result.text, 'I started with the original approach. ');
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].result.content, 'file contents retained');
  assert.equal(fullTurn.signal.aborted, false, 'soft steering must not trigger the hard-abort signal');
  assert.ok(records.some((row) => row.partType === 'interrupted_turn'));
  assert.ok(events.some((event) => event.type === 'turn.interrupted'));
});

test('steering aborts active and queued exclusive tools before the next strict provider request', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-steer-tools-'));
  const sampling = new AbortController();
  const hardTurn = new AbortController();
  const executions = [];
  const abortsObserved = [];
  const lateSideEffects = [];
  let resolveActiveStarted;
  const activeStarted = new Promise((resolve) => { resolveActiveStarted = resolve; });
  const controller = new S.ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'steer-exclusive',
    handlePermissions: false,
    toolRegistry: {
      async execute(_name, input, ctx) {
        executions.push(path.basename(input.file_path));
        if (executions.length === 1) resolveActiveStarted();
        if (!ctx.signal) return new Promise(() => {});
        await new Promise((resolve) => {
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort', resolve, { once: true });
        });
        abortsObserved.push(path.basename(input.file_path));
        await new Promise((resolve) => setImmediate(resolve));
        if (!ctx.signal.aborted) lateSideEffects.push(path.basename(input.file_path));
        throw ctx.signal.reason || new Error('tool aborted');
      },
    },
  });

  let providerTurn = 0;
  let registryAtNextRequest = null;
  let strictPairingAtNextRequest = false;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream(request) {
        providerTurn += 1;
        if (providerTurn === 1) {
          yield { type: 'tool_call', data: { id: 'active-write', name: 'write_file', input: { file_path: path.join(tmp, 'active.txt'), content: 'active' } } };
          yield { type: 'tool_call', data: { id: 'queued-write', name: 'write_file', input: { file_path: path.join(tmp, 'queued.txt'), content: 'queued' } } };
          await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          throw request.signal.reason;
        }
        registryAtNextRequest = controller.getInFlightToolCalls();
        strictPairingAtNextRequest = S.assertToolPairing(request.messages, { strict: true }) === request.messages;
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    model: 'fake-1',
    toolExecutor: async (call, ctx) => (await controller.execute(call, {
      ...ctx,
      cwd: tmp,
      projectRoot: tmp,
      confineWrites: true,
    })).result,
  });

  const firstTurnPromise = processor.runTurn({
    sessionId: 'steer-exclusive-1',
    cwd: tmp,
    messages: [{ role: 'user', content: 'write both' }],
    tools: [{ name: 'write_file', input_schema: { type: 'object' } }],
    signal: hardTurn.signal,
    samplingSignal: sampling.signal,
  });
  await activeStarted;
  const steerReason = new Error('Sampling interrupted by user steering');
  steerReason.code = 'MEMDA_STEER_INTERRUPT';
  sampling.abort(steerReason);
  const first = await firstTurnPromise;

  assert.equal(hardTurn.signal.aborted, false, 'steering remains a soft provider-turn abort');
  assert.equal(first.status, 'interrupted');
  assert.deepEqual(executions, ['active.txt'], 'the queued mutating tool never reaches execution');
  assert.deepEqual(abortsObserved, ['active.txt'], 'the active mutating tool observes the composed abort');
  assert.deepEqual(lateSideEffects, []);
  assert.deepEqual(controller.getInFlightToolCalls(), []);

  await processor.runTurn({
    sessionId: 'steer-exclusive-2',
    cwd: tmp,
    messages: [
      { role: 'user', content: 'write both' },
      first.assistantMessage,
      first.toolResultMessage,
    ],
    tools: [],
  });
  assert.deepEqual(registryAtNextRequest, []);
  assert.equal(strictPairingAtNextRequest, true);
  assert.equal(fs.existsSync(path.join(tmp, 'active.txt')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'queued.txt')), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('mid-stream provider failure aborts a cooperative tool before return and retry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-provider-tool-abort-'));
  let resolveToolStarted;
  const toolStarted = new Promise((resolve) => { resolveToolStarted = resolve; });
  let toolObservedAbort = false;
  const controller = new S.ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'provider-tool-abort',
    handlePermissions: false,
    toolRegistry: {
      async execute(_name, _input, ctx) {
        resolveToolStarted();
        if (!ctx.signal) return new Promise(() => {});
        await new Promise((resolve) => {
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort', resolve, { once: true });
        });
        toolObservedAbort = ctx.signal.aborted;
        throw ctx.signal.reason || new Error('tool aborted');
      },
    },
  });

  let providerTurn = 0;
  let registryAtRetry = null;
  let failAttemptObservers = false;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        providerTurn += 1;
        if (providerTurn === 1) {
          yield { type: 'tool_call', data: { id: 'provider-active', name: 'write_file', input: { file_path: path.join(tmp, 'never.txt'), content: 'no' } } };
          await toolStarted;
          failAttemptObservers = true;
          throw Object.assign(new Error('provider stream exploded'), { code: 'MEMDA_PROVIDER_STREAM_CLOSED' });
        }
        registryAtRetry = controller.getInFlightToolCalls();
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    model: 'fake-1',
    providerRetries: 0,
    deferProviderErrors: true,
    transcript: {
      appendPart(record) {
        if (failAttemptObservers && ['tool', 'runtime_item', 'runtime_turn', 'step_finish', 'provider_attempt_error'].includes(record.partType)) {
          throw new Error(`attempt observer unavailable: ${record.partType}`);
        }
      },
      appendLaneEvent() {
        if (failAttemptObservers) throw new Error('attempt lane observer unavailable');
      },
    },
    toolExecutor: async (call, ctx) => (await controller.execute(call, {
      ...ctx,
      cwd: tmp,
      projectRoot: tmp,
      confineWrites: true,
    })).result,
  });

  const first = await processor.runTurn({
    sessionId: 'provider-tool-abort-1',
    cwd: tmp,
    messages: [{ role: 'user', content: 'write' }],
    tools: [{ name: 'write_file', input_schema: { type: 'object' } }],
  });
  assert.equal(first.status, 'error');
  assert.equal(first.providerError.channelCode, 'MEMDA_PROVIDER_STREAM_CLOSED');
  assert.equal(toolObservedAbort, true);
  assert.deepEqual(controller.getInFlightToolCalls(), []);
  assert.equal(first.toolResults[0].result.error, '[interrupted: provider stream exploded]');
  assert.doesNotThrow(() => S.assertToolPairing([
    { role: 'user', content: 'write' }, first.assistantMessage, first.toolResultMessage,
  ], { strict: true }));

  failAttemptObservers = false;
  await processor.runTurn({
    sessionId: 'provider-tool-abort-2',
    cwd: tmp,
    messages: [
      { role: 'user', content: 'write' },
      first.assistantMessage,
      first.toolResultMessage,
    ],
    tools: [],
  });
  assert.deepEqual(registryAtRetry, []);
  assert.equal(fs.existsSync(path.join(tmp, 'never.txt')), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('batch tool mode settles every pending call when cancellation lands after finish', async () => {
  const scenarios = [
    { name: 'hard', expectedStatus: 'error', makeSignals() {
      const hard = new AbortController();
      return { hard, sampling: hard, reason: new Error('batch hard stop') };
    } },
    { name: 'steering', expectedStatus: 'interrupted', makeSignals() {
      const hard = new AbortController();
      const sampling = new AbortController();
      const reason = new Error('batch steering stop');
      reason.code = 'MEMDA_STEER_INTERRUPT';
      return { hard, sampling, reason };
    } },
  ];

  for (const scenario of scenarios) {
    const { hard, sampling, reason } = scenario.makeSignals();
    let executions = 0;
    const processor = new S.StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          yield { type: 'tool_call', data: { id: `batch-${scenario.name}`, name: 'write_file', input: { file_path: `/tmp/${scenario.name}.txt`, content: 'never' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          sampling.abort(reason);
        },
      },
      model: 'fake-1',
      inStreamTools: false,
      toolExecutor: async () => { executions += 1; return { written: true }; },
    });

    const result = await processor.runTurn({
      sessionId: `batch-${scenario.name}`,
      cwd: '/tmp',
      messages: [{ role: 'user', content: 'write' }],
      tools: [{ name: 'write_file', input_schema: { type: 'object' } }],
      signal: hard.signal,
      samplingSignal: sampling.signal,
    });

    assert.equal(result.status, scenario.expectedStatus);
    assert.equal(executions, 0);
    assert.equal(result.toolResults.length, 1);
    assert.equal(result.toolResults[0].result.interrupted, true);
    assert.match(result.toolResults[0].result.error, /^\[interrupted: batch (hard|steering) stop\]$/);
    assert.doesNotThrow(() => S.assertToolPairing([
      result.assistantMessage,
      result.toolResultMessage,
    ], { strict: true }));
  }
});

test('steering interruption wins over a fast direct-permission denial', async () => {
  const hardTurn = new AbortController();
  const sampling = new AbortController();
  let resolvePermissionStarted;
  const permissionStarted = new Promise((resolve) => { resolvePermissionStarted = resolve; });
  let resolvePermission;
  const permission = new Promise((resolve) => { resolvePermission = resolve; });
  let executions = 0;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream(request) {
        yield { type: 'tool_call', data: { id: 'steer-fast-deny', name: 'write_file', input: { file_path: '/tmp/never.txt', content: 'never' } } };
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
        throw request.signal.reason;
      },
    },
    model: 'fake-1',
    permissionService: {
      async authorize() {
        resolvePermissionStarted();
        return permission;
      },
    },
    toolExecutor: async () => { executions += 1; return { written: true }; },
  });

  const turnPromise = processor.runTurn({
    sessionId: 'steer-fast-deny',
    cwd: '/tmp',
    messages: [{ role: 'user', content: 'write' }],
    tools: [{ name: 'write_file', input_schema: { type: 'object' } }],
    signal: hardTurn.signal,
    samplingSignal: sampling.signal,
  });
  await permissionStarted;
  const reason = new Error('Sampling interrupted during permission');
  reason.code = 'MEMDA_STEER_INTERRUPT';
  sampling.abort(reason);
  resolvePermission({ decision: 'deny', reason: 'denied after steering' });
  const result = await turnPromise;

  assert.equal(result.status, 'interrupted');
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].result.interrupted, true);
  assert.equal(result.toolResults[0].result.error, '[interrupted: Sampling interrupted during permission]');
  assert.equal(executions, 0);
  assert.doesNotThrow(() => S.assertToolPairing([
    result.assistantMessage,
    result.toolResultMessage,
  ], { strict: true }));
});

test('StreamProcessor force-settles a direct in-flight tool before returning an aborted turn', async () => {
  const abortController = new AbortController();
  let toolStarted;
  const didStart = new Promise((resolve) => { toolStarted = resolve; });
  const records = [];
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      yield { type: 'tool_call', data: { id: 'hung-direct', name: 'read_file', input: { file_path: 'a.js' } } };
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw request.signal.reason;
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    toolExecutor: async () => {
      toolStarted();
      return new Promise(() => {});
    },
  });

  const turn = processor.runTurn({
    sessionId: 'settle-abort',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    signal: abortController.signal,
  });
  await didStart;
  abortController.abort(new Error('deadline'));
  const result = await turn;

  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].toolCallId, 'hung-direct');
  assert.equal(result.toolResults[0].result.error, '[interrupted: deadline]');
  assert.equal(result.toolResults[0].result.interrupted, true);
  assert.ok(records.some((row) => row.partType === 'tool'
    && row.data?.toolCallId === 'hung-direct'
    && row.data?.state === 'error'
    && row.data?.interrupted === true));
});

test('StreamProcessor normalizes a promptly rejected abort into an interrupted tool result', async () => {
  const abortController = new AbortController();
  let toolStarted;
  const didStart = new Promise((resolve) => { toolStarted = resolve; });
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      yield { type: 'tool_call', data: { id: 'rejecting-direct', name: 'read_file', input: { file_path: 'a.js' } } };
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw request.signal.reason;
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'fake-1',
    toolExecutor: async (_call, ctx) => {
      toolStarted();
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('AbortError from implementation');
    },
  });

  const turn = processor.runTurn({
    sessionId: 'settle-rejection', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'inspect' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }], signal: abortController.signal,
  });
  await didStart;
  abortController.abort(new Error('step timeout'));
  const result = await turn;

  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].result.error, '[interrupted: step timeout]');
  assert.equal(result.toolResults[0].result.interrupted, true);
});

test('StreamProcessor can execute the next turn after force-settling an active tool lock', async () => {
  const abortController = new AbortController();
  let toolStarted;
  const didStart = new Promise((resolve) => { toolStarted = resolve; });
  let providerTurn = 0;
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream(request) {
        providerTurn += 1;
        if (providerTurn === 1) {
          yield { type: 'tool_call', data: { id: 'stuck-reader', name: 'read_file', input: { file_path: 'a.js' } } };
          await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          throw request.signal.reason;
        }
        yield { type: 'tool_call', data: { id: 'next-writer', name: 'write_file', input: { file_path: 'b.js', content: 'ok' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      },
    },
    model: 'fake-1',
    toolExecutor: async (call) => {
      if (call.id === 'stuck-reader') {
        toolStarted();
        return new Promise(() => {});
      }
      return { written: true };
    },
  });

  const first = processor.runTurn({
    sessionId: 'settle-lock-1', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'first' }],
    tools: [{ name: 'read_file' }], signal: abortController.signal,
  });
  await didStart;
  abortController.abort(new Error('user interrupt'));
  const firstResult = await first;
  assert.equal(firstResult.toolResults[0].result.interrupted, true);

  const secondResult = await processor.runTurn({
    sessionId: 'settle-lock-2', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'continue' }],
    tools: [{ name: 'write_file' }],
  });
  assert.equal(secondResult.toolResults[0].toolCallId, 'next-writer');
  assert.equal(secondResult.toolResults[0].result.written, true);
});

test('StreamProcessor persists a controller-synthesized interruption as a failed tool', async () => {
  const records = [];
  const processor = new S.StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'controller-settled', name: 'run_shell', input: { command: 'sleep' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      },
    },
    model: 'fake-1',
    transcript: { appendPart: (record) => records.push(record) },
    // Match ToolExecutionController._result(): the public interruption marker
    // is top-level, while the provider-facing error lives in the nested tool
    // result envelope.
    toolExecutor: async () => ({
      ok: false,
      error: null,
      interrupted: true,
      result: { error: '[interrupted: deadline]', interrupted: true },
    }),
  });

  const result = await processor.runTurn({
    sessionId: 'controller-settled', cwd: '/tmp/repo', messages: [{ role: 'user', content: 'run' }],
    tools: [{ name: 'run_shell' }],
  });

  assert.equal(result.toolResults[0].result.interrupted, true);
  assert.equal(result.toolResults[0].result.error, '[interrupted: deadline]');
  assert.ok(records.some((row) => row.partType === 'tool'
    && row.data?.toolCallId === 'controller-settled'
    && row.data?.state === 'error'));
  assert.ok(records.some((row) => row.partType === 'runtime_item'
    && row.data?.itemId === 'controller-settled'
    && row.data?.status === 'failed'));
});

test('StreamProcessor leaves establishment retry ownership to the coding orchestrator', async () => {
  let calls = 0;
  const provider = {
    type: 'native-stream',
    async *chatStream() {
      calls += 1;
      throw new Error('fetch failed');
      yield { type: 'text_delta', data: { text: 'streamed ok' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'native-1', provider: 'native-stream' } };
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'native-1',
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-native-retry',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'review this' }],
    tools: [],
  });

  assert.equal(calls, 1, 'the processor never creates a hidden second provider request');
  assert.equal(result.status, 'error');
  assert.equal(result.text, '');
});

test('StreamProcessor does not retry a native chatStream that fails mid-stream', async () => {
  let calls = 0;
  const provider = {
    type: 'native-stream',
    async *chatStream() {
      calls += 1;
      yield { type: 'text_delta', data: { text: 'partial ' } };
      throw new Error('fetch failed');
    },
  };
  const processor = new S.StreamProcessor({
    provider,
    model: 'native-1',
    now: () => '2026-04-29T10:00:00.000Z',
  });

  const result = await processor.runTurn({
    sessionId: 's-native-midstream',
    cwd: '/tmp/repo',
    messages: [{ role: 'user', content: 'review this' }],
    tools: [],
  });

  // Output already began — retrying would duplicate the emitted delta, so the
  // turn fails cleanly instead. The partial text is preserved.
  assert.equal(calls, 1, 'mid-stream failure must not be retried');
  assert.equal(result.status, 'error');
  assert.equal(result.text, 'partial ');
  assert.ok(result.providerError, 'mid-stream failure should still be classified');
});