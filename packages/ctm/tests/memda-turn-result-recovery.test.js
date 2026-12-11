'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createMemdaTurnObservation,
  observeMemdaTurnEvent,
  beginMemdaTurnObservation,
  observeMemdaSessionTurnEvent,
  resolveMemdaTurnResult,
  clearMemdaTurnObservation,
  MAX_RECOVERY_TEXT_BYTES,
  NO_FINAL_RESPONSE_MESSAGE,
  DEGRADED_RESULT_NOTE,
} = require('../lib/memda-turn-result-recovery');
const {
  TURN_TERMINAL_STATUSES,
  buildMemdaSuccessTerminalData,
  normalizeTurnTerminalData,
} = require('../lib/memda-turn-terminal');

function finishedObservation({ codingOutcome = {
  status: 'read_only_answer',
  success: true,
  reason: 'answer_delivered',
  changedFiles: [],
  verified: false,
} } = {}) {
  let observation = createMemdaTurnObservation();
  observation = observeMemdaTurnEvent(observation, { type: 'text_delta', data: { text: 'Reply ' } });
  observation = observeMemdaTurnEvent(observation, { type: 'text_delta', data: { text: 'from stream.' } });
  observation = observeMemdaTurnEvent(observation, {
    type: 'lane_event',
    data: {
      name: 'session.finished',
      status: 'finished',
      data: {
        messageId: 'message-finished',
        stopReason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    },
  });
  if (codingOutcome) {
    observation = observeMemdaTurnEvent(observation, { type: 'coding_outcome', ...codingOutcome });
  }
  return observation;
}

test('suppressed done plus finished evidence refetches the full result identically', async () => {
  const full = {
    codingRunId: 'run-refetch',
    reply: 'Reply from stream.',
    messageId: 'message-finished',
    completion: { status: 'completed_with_changes' },
    contextSnapshot: { large: true },
  };
  const calls = [];
  const result = await resolveMemdaTurnResult({
    result: null,
    observation: finishedObservation(),
    codingRunId: 'run-refetch',
    requestJson: async (requestPath) => {
      calls.push(requestPath);
      return { status: 200, json: { data: full } };
    },
  });

  assert.strictEqual(result, full);
  assert.deepEqual(calls, ['/api/memda/coding/turn-result/run-refetch']);
});

test('failed result refetch recovers canonical answer and terminal from the turn ledger snapshot', async () => {
  const calls = [];
  const result = await resolveMemdaTurnResult({
    observation: finishedObservation(),
    codingRunId: 'run-ledger-recovery',
    ledgerSessionId: 'ctm-session-1',
    ledgerTurnId: 'user-message-1',
    requestJson: async (requestPath) => {
      calls.push(requestPath);
      if (requestPath.startsWith('/api/memda/coding/turn-result/')) {
        return { status: 404, json: { error: 'unknown run' } };
      }
      return {
        status: 200,
        json: {
          data: {
            sessionId: 'ctm-session-1',
            turnId: 'user-message-1',
            lastSeq: 4,
            state: 'completed',
            messages: {
              'answer-user-message-1': {
                role: 'assistant', author: 'model', text: 'Recovered from the canonical ledger.',
              },
            },
            terminal: {
              status: 'completed',
              outcome: 'delivered_unverified',
              answerMessageId: 'answer-user-message-1',
              changedFiles: ['site/index.html'],
              verified: false,
            },
          },
        },
      };
    },
    completionMetadata: { model: 'model-1', provider: 'provider-1' },
  });

  assert.deepEqual(calls, [
    '/api/memda/coding/turn-result/run-ledger-recovery',
    '/api/memda/coding/turns/user-message-1?session_id=ctm-session-1',
  ]);
  assert.equal(result.reply, 'Recovered from the canonical ledger.');
  assert.equal(result.output, result.reply);
  assert.equal(result.messageId, 'answer-user-message-1');
  assert.equal(result.completion.success, true);
  assert.equal(result.completion.status, 'completed_with_changes');
  assert.equal(result.completion.reason, 'changed_unverified');
  assert.equal(result.completion.hasAnswer, true);
  assert.equal(result.completion.finalAnswerAuthor, 'model');
  assert.equal(result.runOutcome, 'delivered_unverified');
  assert.equal(result.terminalPath, 'ledger_snapshot');
});

test('new ledger-aware caller never falls back to lossy reduced outcome reconstruction', async () => {
  await assert.rejects(
    resolveMemdaTurnResult({
      observation: finishedObservation(),
      codingRunId: 'run-ledger-missing',
      ledgerSessionId: 'ctm-session-1',
      ledgerTurnId: 'user-message-1',
      requestJson: async () => ({ status: 404, json: { error: 'not found' } }),
    }),
    (error) => error.code === 'MEMDA_TURN_LEDGER_UNAVAILABLE'
      && /canonical turn ledger/i.test(error.message),
  );
});

test('canonical failed snapshot preserves a delivered model answer without claiming success', async () => {
  const result = await resolveMemdaTurnResult({
    observation: finishedObservation(),
    codingRunId: 'run-ledger-failed-answer',
    ledgerSessionId: 'session-1',
    ledgerTurnId: 'turn-1',
    requestJson: async (requestPath) => requestPath.includes('/turn-result/')
      ? { status: 404, json: {} }
      : {
        status: 200,
        json: {
          data: {
            sessionId: 'session-1',
            turnId: 'turn-1',
            messages: { a1: { role: 'assistant', author: 'model', text: 'Diagnostics completed before the provider failed.' } },
            terminal: {
              status: 'failed', reason: 'provider_network', hasAnswer: true,
              finalAnswerAuthor: 'model', answerMessageId: 'a1',
            },
          },
        },
      },
  });

  assert.equal(result.completion.success, false);
  assert.equal(result.completion.hasAnswer, true);
  assert.equal(result.completion.finalAnswerAuthor, 'model');
  assert.equal(result.reply, 'Diagnostics completed before the provider failed.');
});

test('finished evidence requires both the session.finished name and finished status', () => {
  const initial = createMemdaTurnObservation();
  const nameOnly = observeMemdaTurnEvent(initial, {
    type: 'lane_event',
    data: { name: 'session.finished', status: 'running', data: { messageId: 'name-only' } },
  });
  const statusOnly = observeMemdaTurnEvent(initial, {
    type: 'lane_event',
    data: { name: 'session.running', status: 'finished', data: { messageId: 'status-only' } },
  });
  assert.equal(nameOnly.finished, null);
  assert.equal(statusOnly.finished, null);
});

test('failed or unavailable refetch completes degraded from streamed text and finished metadata', async () => {
  for (const requestJson of [
    async () => ({ status: 404, json: { error: 'unknown run' } }),
    async () => { throw new Error('Memda unavailable'); },
  ]) {
    const result = await resolveMemdaTurnResult({
      observation: finishedObservation(),
      codingRunId: 'run-degraded',
      requestJson,
      completionMetadata: {
        codingRunId: 'run-degraded',
        sessionId: 'session-1',
        model: 'model-1',
        provider: 'provider-1',
      },
    });

    assert.equal(result.reply, 'Reply from stream.');
    assert.equal(result.output, 'Reply from stream.');
    assert.equal(result.messageId, 'message-finished');
    assert.deepEqual(result.tokens, { input_tokens: 10, output_tokens: 4 });
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.completion.status, 'read_only_answer');
    assert.equal(result.completion.success, true);
    assert.equal(result.codingRunId, 'run-degraded');
    assert.equal(result.sessionId, 'session-1');
    assert.equal(result.model, 'model-1');
    assert.equal(result.provider, 'provider-1');
    assert.equal(result.terminalPath, 'completed_degraded');
    assert.equal(result.terminalNote, DEGRADED_RESULT_NOTE);
  }
});

test('blocked and failed coding outcomes reconstruct their actual completion and never claim completed', async () => {
  for (const codingOutcome of [
    { status: 'blocked', success: false, reason: 'permission_denied', changedFiles: [], verified: false },
    { status: 'failed', success: false, reason: 'agent_runtime_failed', changedFiles: ['partial.js'], verified: false },
    { status: 'completed_with_changes', success: false, reason: 'contradictory_failure', changedFiles: ['partial.js'], verified: false },
    { status: 'blocked', success: true, reason: 'contradictory_block', changedFiles: [], verified: false },
  ]) {
    const result = await resolveMemdaTurnResult({
      observation: finishedObservation({ codingOutcome }),
      codingRunId: `run-${codingOutcome.status}`,
      requestJson: async () => ({ status: 404, json: { error: 'unknown run' } }),
    });
    assert.deepEqual(result.completion, codingOutcome);
    assert.equal(result.terminalPath, 'result_payload_degraded');
    const terminal = normalizeTurnTerminalData(buildMemdaSuccessTerminalData(result));
    assert.notEqual(terminal.status, 'completed');
    assert.notEqual(terminal.reason, 'internal_error');
  }
});

test('production incident: empty recovered text can never preserve a successful reduced outcome', async () => {
  let observation = createMemdaTurnObservation();
  observation = observeMemdaTurnEvent(observation, {
    type: 'lane_event',
    data: {
      name: 'session.finished',
      status: 'finished',
      data: { stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 0 } },
    },
  });
  observation = observeMemdaTurnEvent(observation, {
    type: 'coding_outcome',
    status: 'completed_with_changes',
    success: true,
    reason: 'changed_unverified',
    changedFiles: ['site/index.html'],
    verified: false,
    hasAnswer: false,
    finalAnswerAuthor: null,
  });

  const result = await resolveMemdaTurnResult({
    observation,
    codingRunId: 'incident-empty-answer',
    requestJson: async () => ({ status: 404, json: { error: 'unknown run' } }),
  });

  assert.equal(result.reply, '');
  assert.equal(result.completion.status, 'failed');
  assert.equal(result.completion.success, false);
  assert.equal(result.completion.reason, 'agent_finished_without_answer');
  assert.equal(result.completion.hasAnswer, false);
  assert.equal(result.completion.finalAnswerAuthor, null);
  assert.equal(result.terminalPath, 'result_payload_degraded');

  const terminal = normalizeTurnTerminalData(buildMemdaSuccessTerminalData(result));
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.reason, 'agent_finished_without_answer');
  assert.equal(terminal.hasAnswer, false);
});

test('session.finished without coding outcome does not infer completion', async () => {
  const withoutOutcome = finishedObservation({ codingOutcome: null });
  await assert.rejects(
    resolveMemdaTurnResult({
      observation: withoutOutcome,
      codingRunId: 'run-no-outcome',
      requestJson: async () => ({ status: 404, json: { error: 'unknown run' } }),
    }),
    (error) => error.message === NO_FINAL_RESPONSE_MESSAGE && error.code === undefined,
  );
  await assert.rejects(
    resolveMemdaTurnResult({
      observation: observeMemdaTurnEvent(withoutOutcome, { type: 'frame_dropped' }),
      codingRunId: 'run-no-outcome-drop',
      requestJson: async () => ({ status: 404, json: { error: 'unknown run' } }),
    }),
    (error) => error.message === NO_FINAL_RESPONSE_MESSAGE && error.code === 'MEMDA_SSE_FRAME_TOO_LARGE',
  );
});

test('recovery uses only the final model iteration and caps it at one MiB', async () => {
  let observation = createMemdaTurnObservation();
  observation = observeMemdaTurnEvent(observation, { type: 'text_delta', data: { text: 'intermediate answer' } });
  observation = observeMemdaTurnEvent(observation, {
    type: 'lane_event', data: { name: 'session.finished', status: 'finished', data: { messageId: 'first' } },
  });
  observation = observeMemdaTurnEvent(observation, {
    type: 'text_delta', data: { text: `final:${'x'.repeat(MAX_RECOVERY_TEXT_BYTES + 100)}` },
  });
  observation = observeMemdaTurnEvent(observation, {
    type: 'lane_event', data: { name: 'session.finished', status: 'finished', data: { messageId: 'final' } },
  });
  observation = observeMemdaTurnEvent(observation, {
    type: 'coding_outcome', status: 'read_only_answer', success: true,
    reason: 'answer_delivered', changedFiles: [], verified: false,
  });
  const result = await resolveMemdaTurnResult({
    observation,
    codingRunId: 'run-multi-model',
    requestJson: async () => ({ status: 503 }),
  });
  assert.equal(result.reply.includes('intermediate answer'), false);
  assert.equal(result.reply.startsWith('final:'), true);
  assert.ok(Buffer.byteLength(result.reply) <= MAX_RECOVERY_TEXT_BYTES);
});

test('refetch timeout is bounded and combines the caller abort signal', async () => {
  const caller = new AbortController();
  let requestSignal = null;
  let scheduledMs = null;
  const result = await resolveMemdaTurnResult({
    observation: finishedObservation(),
    codingRunId: 'run-timeout',
    signal: caller.signal,
    refetchTimeoutMs: 25,
    setTimeoutFn(fn, ms) {
      scheduledMs = ms;
      queueMicrotask(fn);
      return { unref() {} };
    },
    clearTimeoutFn() {},
    requestJson: async (_path, options) => {
      requestSignal = options.signal;
      return new Promise(() => {});
    },
  });
  assert.equal(scheduledMs, 25);
  assert.equal(requestSignal.aborted, true);
  assert.equal(result.terminalPath, 'completed_degraded');
});

test('caller abort propagates cancellation instead of degrading', async () => {
  const caller = new AbortController();
  const pending = resolveMemdaTurnResult({
    observation: finishedObservation(),
    codingRunId: 'run-caller-abort',
    signal: caller.signal,
    requestJson: async (_path, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
      }, { once: true });
    }),
  });
  caller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError' && error.message === 'Cancelled');
});

test('frame drop without finished evidence uses the existing transport path', async () => {
  const observation = observeMemdaTurnEvent(createMemdaTurnObservation(), {
    type: 'frame_dropped',
    code: 'MEMDA_SSE_FRAME_TOO_LARGE',
  });

  await assert.rejects(
    resolveMemdaTurnResult({ observation, codingRunId: 'run-frame', requestJson: async () => assert.fail() }),
    (error) => {
      assert.equal(error.message, NO_FINAL_RESPONSE_MESSAGE);
      assert.equal(error.code, 'MEMDA_SSE_FRAME_TOO_LARGE');
      return true;
    },
  );
});

test('truly dead stream preserves the old error byte-for-byte', async () => {
  await assert.rejects(
    resolveMemdaTurnResult({
      observation: createMemdaTurnObservation(),
      codingRunId: 'run-dead',
      requestJson: async () => assert.fail(),
    }),
    (error) => {
      assert.equal(error.message, 'Memda turn ended without a final response');
      assert.equal(error.message, NO_FINAL_RESPONSE_MESSAGE);
      assert.equal(error.code, undefined);
      return true;
    },
  );
});

test('degraded result follows the server terminal pipeline as completed with additive path and note', async () => {
  const result = await resolveMemdaTurnResult({
    observation: finishedObservation(),
    codingRunId: 'run-terminal',
    requestJson: async () => ({ status: 503, json: { error: 'unavailable' } }),
  });
  const terminal = normalizeTurnTerminalData(buildMemdaSuccessTerminalData(result));

  assert.equal(terminal.status, 'completed');
  assert.ok(TURN_TERMINAL_STATUSES.has(terminal.status));
  assert.equal(TURN_TERMINAL_STATUSES.has('completed_degraded'), false);
  assert.equal(terminal.path, 'completed_degraded');
  assert.equal(terminal.note, DEGRADED_RESULT_NOTE);
  assert.notEqual(terminal.status, 'failed');
  assert.notEqual(terminal.reason, 'internal_error');
});

test('clearMemdaTurnObservation resets every terminal decision state', () => {
  const exitStates = [
    ['ordinary done', observeMemdaTurnEvent(createMemdaTurnObservation(), { type: 'text_delta', data: { text: 'done' } })],
    ['refetched completion', finishedObservation()],
    ['completed degraded', finishedObservation()],
    ['frame-drop transport', observeMemdaTurnEvent(createMemdaTurnObservation(), { type: 'frame_dropped' })],
    ['truly dead stream', createMemdaTurnObservation()],
  ];
  for (const [exitStyle, observation] of exitStates) {
    const session = { _memdaTurnObservation: observation };
    clearMemdaTurnObservation(session);
    assert.equal(session._memdaTurnObservation, null, exitStyle);
  }
  assert.doesNotThrow(() => clearMemdaTurnObservation(null));
});

test('live session event seam resolves a suppressed done into the truthful terminal shape', async () => {
  const session = {};
  beginMemdaTurnObservation(session);
  for (const event of [
    { type: 'text_delta', data: { text: 'Recovered ' } },
    { type: 'text_delta', data: { text: 'answer.' } },
    {
      type: 'lane_event',
      data: {
        name: 'session.finished',
        status: 'finished',
        data: { messageId: 'live-message', stopReason: 'end_turn', usage: { input_tokens: 8, output_tokens: 2 } },
      },
    },
    {
      type: 'coding_outcome',
      status: 'read_only_answer',
      success: true,
      reason: 'answer_delivered',
      changedFiles: [],
      verified: false,
    },
  ]) {
    observeMemdaSessionTurnEvent(session, event);
  }

  const result = await resolveMemdaTurnResult({
    observation: session._memdaTurnObservation,
    codingRunId: 'live-run',
    requestJson: async () => ({ status: 503, json: { error: 'unavailable' } }),
  });
  const terminal = normalizeTurnTerminalData(buildMemdaSuccessTerminalData(result));

  assert.equal(result.reply, 'Recovered answer.');
  assert.equal(result.messageId, 'live-message');
  assert.equal(result.terminalPath, 'completed_degraded');
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.path, 'completed_degraded');
  assert.equal(terminal.note, DEGRADED_RESULT_NOTE);

  clearMemdaTurnObservation(session);
  assert.equal(session._memdaTurnObservation, null);
});
