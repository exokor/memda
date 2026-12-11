'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TurnLedgerInvariantError,
  createInitialTurnSnapshot,
  createTurnEvent,
  reduceTurnEvent,
} = require('../coding/turn-ledger/reducer');

function event(turnId, seq, type, payload = {}) {
  return createTurnEvent({
    eventId: `event-${seq}`,
    sessionId: 'session-1',
    turnId,
    seq,
    type,
    occurredAt: `2026-08-30T00:00:${String(seq).padStart(2, '0')}.000Z`,
    payload,
  });
}

function reduceAll(turnId, events) {
  return events.reduce(reduceTurnEvent, createInitialTurnSnapshot({ sessionId: 'session-1', turnId }));
}

test('agentic turn completes only after a durable model answer', () => {
  const turnId = 'turn-agentic';
  const snapshot = reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'message.user.created', { messageId: 'user-1', text: 'Fix it.' }),
    event(turnId, 3, 'message.assistant.completed', {
      messageId: 'answer-1',
      author: 'model',
      text: 'Fixed and verified.',
    }),
    event(turnId, 4, 'turn.completed', {
      status: 'completed',
      outcome: 'verified',
      answerMessageId: 'answer-1',
    }),
  ]);

  assert.equal(snapshot.state, 'completed');
  assert.equal(snapshot.terminal.answerMessageId, 'answer-1');
  assert.equal(snapshot.lastModelAnswerId, 'answer-1');
  assert.equal(snapshot.lastSeq, 4);
});

test('completed without an answer is structurally rejected', () => {
  const turnId = 'turn-missing-answer';
  assert.throws(() => reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'turn.completed', { status: 'completed', outcome: 'delivered_unverified' }),
  ]), (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_ANSWER_REQUIRED');
});

test('harness prose cannot complete an agentic turn', () => {
  const turnId = 'turn-harness-answer';
  assert.throws(() => reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'message.assistant.completed', {
      messageId: 'notice-1',
      author: 'harness',
      text: 'The model did not provide a final answer.',
    }),
    event(turnId, 3, 'turn.completed', {
      status: 'completed',
      outcome: 'delivered_unverified',
      answerMessageId: 'notice-1',
    }),
  ]), (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_ANSWER_AUTHOR_INVALID');
});

test('command turn may complete with a deterministic command-runtime answer', () => {
  const turnId = 'turn-command';
  const snapshot = reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'command' }),
    event(turnId, 2, 'message.assistant.completed', {
      messageId: 'command-answer',
      author: 'command_runtime',
      text: 'Compaction complete.',
    }),
    event(turnId, 3, 'turn.completed', {
      status: 'completed',
      outcome: 'command_completed',
      answerMessageId: 'command-answer',
    }),
  ]);

  assert.equal(snapshot.state, 'completed');
  assert.equal(snapshot.terminal.answerMessageId, 'command-answer');
});

test('terminal event is rejected while a tool call remains open', () => {
  const turnId = 'turn-open-tool';
  assert.throws(() => reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'tool.call.started', { callId: 'tool-1', name: 'read_file' }),
    event(turnId, 3, 'turn.failed', { status: 'failed', reason: 'agent_runtime_failed' }),
  ]), (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_TOOL_STILL_OPEN');
});

test('tool call lifecycle and terminal event are ordered', () => {
  const turnId = 'turn-tools';
  const snapshot = reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'tool.call.started', { callId: 'tool-1', name: 'read_file' }),
    event(turnId, 3, 'tool.call.completed', { callId: 'tool-1', outputRef: 'artifact-1' }),
    event(turnId, 4, 'message.assistant.completed', {
      messageId: 'answer-1', author: 'model', text: 'The file is valid.',
    }),
    event(turnId, 5, 'turn.completed', {
      status: 'completed', outcome: 'delivered_unverified', answerMessageId: 'answer-1',
    }),
  ]);

  assert.equal(snapshot.tools['tool-1'].state, 'completed');
  assert.equal(snapshot.lastSeq, 5);
});

test('sequence gaps and duplicate terminals are rejected', () => {
  const turnId = 'turn-sequence';
  const initial = createInitialTurnSnapshot({ sessionId: 'session-1', turnId });
  const accepted = reduceTurnEvent(initial, event(turnId, 1, 'turn.accepted', { mode: 'agentic' }));
  assert.throws(
    () => reduceTurnEvent(accepted, event(turnId, 3, 'turn.failed', { status: 'failed', reason: 'gap' })),
    (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_SEQUENCE_GAP',
  );

  const failed = reduceTurnEvent(accepted, event(turnId, 2, 'turn.failed', { status: 'failed', reason: 'x' }));
  assert.throws(
    () => reduceTurnEvent(failed, event(turnId, 3, 'turn.failed', { status: 'failed', reason: 'y' })),
    (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_ALREADY_TERMINAL',
  );
});

test('failed or interrupted terminal cannot carry a successful outcome', () => {
  const turnId = 'turn-failed-success';
  assert.throws(() => reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'turn.failed', { status: 'failed', outcome: 'verified', reason: 'x' }),
  ]), (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_FAILURE_SUCCESS_OUTCOME');
});

test('failed terminal cannot claim a delivered answer without a durable model message', () => {
  const turnId = 'turn-failed-answer-missing';
  assert.throws(() => reduceAll(turnId, [
    event(turnId, 1, 'turn.accepted', { mode: 'agentic' }),
    event(turnId, 2, 'turn.failed', {
      status: 'failed', reason: 'provider_network', hasAnswer: true,
      finalAnswerAuthor: 'model', answerMessageId: 'missing-answer',
    }),
  ]), (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_ANSWER_REQUIRED');
});

test('followup.decided is a durable fact and requires explicit boolean truth', () => {
  const turnId = 'turn-followup';
  const initial = createInitialTurnSnapshot({ sessionId: 'session-1', turnId });
  const accepted = reduceTurnEvent(initial, event(turnId, 1, 'turn.accepted', { mode: 'agentic' }));
  const decided = reduceTurnEvent(accepted, event(turnId, 2, 'followup.decided', {
    stepId: 'step-1',
    value: true,
    reason: 'tool_results',
    budgetRevision: 2,
  }));
  assert.equal(decided.facts.at(-1).type, 'followup.decided');
  assert.equal(decided.facts.at(-1).payload.value, true);
  assert.throws(
    () => reduceTurnEvent(accepted, event(turnId, 2, 'followup.decided', {
      stepId: 'step-2',
      reason: 'terminal',
    })),
    (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_FOLLOWUP_VALUE_REQUIRED',
  );
});

test('blocked and canceled tools are distinct terminal states', () => {
  for (const [type, expected] of [
    ['tool.call.blocked', 'blocked'],
    ['tool.call.canceled', 'canceled'],
  ]) {
    const turnId = `turn-${expected}`;
    let snapshot = createInitialTurnSnapshot({ sessionId: 'session-1', turnId });
    snapshot = reduceTurnEvent(snapshot, event(turnId, 1, 'turn.accepted', { mode: 'agentic' }));
    snapshot = reduceTurnEvent(snapshot, event(turnId, 2, 'tool.call.started', { callId: 'call-1', name: 'read_file' }));
    snapshot = reduceTurnEvent(snapshot, event(turnId, 3, type, { callId: 'call-1', error: expected }));
    assert.equal(snapshot.tools['call-1'].state, expected);
    assert.doesNotThrow(() => reduceTurnEvent(snapshot, event(turnId, 4, 'turn.failed', {
      status: 'failed',
      reason: expected,
    })));
  }
});

test('blocked and canceled turns remain distinct canonical terminal states', () => {
  for (const [type, expected] of [['turn.blocked', 'blocked'], ['turn.canceled', 'canceled']]) {
    const turnId = `turn-${expected}`;
    let snapshot = createInitialTurnSnapshot({ sessionId: 'session-1', turnId });
    snapshot = reduceTurnEvent(snapshot, event(turnId, 1, 'turn.accepted', { mode: 'agentic' }));
    snapshot = reduceTurnEvent(snapshot, event(turnId, 2, type, {
      status: expected, reason: expected, hasAnswer: false,
    }));
    assert.equal(snapshot.state, expected);
    assert.equal(snapshot.terminal.status, expected);
  }
});
