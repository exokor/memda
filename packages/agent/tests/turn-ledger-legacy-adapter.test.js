'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  legacyRecordToTurnEvent,
  turnEventToLegacyRecord,
} = require('../coding/turn-ledger/legacy-adapter');

const context = {
  sessionId: 'session-1',
  turnId: 'turn-1',
  seq: 3,
  occurredAt: '2026-08-30T00:00:00.000Z',
};

test('contradictory legacy completed terminal is normalized to failed without answer', () => {
  const event = legacyRecordToTurnEvent({
    type: 'memda_part',
    partType: 'turn_terminal',
    data: { status: 'completed', hasAnswer: false, outcome: 'delivered_unverified' },
  }, context);
  assert.equal(event.type, 'turn.failed');
  assert.equal(event.payload.reason, 'legacy_terminal_without_answer');
  assert.equal(event.payload.hasAnswer, false);
  assert.ok(!('outcome' in event.payload));
});

test('legacy completed terminal with answer reference remains completed', () => {
  const event = legacyRecordToTurnEvent({
    type: 'memda_part',
    partType: 'turn_terminal',
    data: {
      status: 'completed', hasAnswer: true, outcome: 'verified', answerMessageId: 'answer-1',
    },
  }, context);
  assert.equal(event.type, 'turn.completed');
  assert.equal(event.payload.answerMessageId, 'answer-1');
  assert.equal(event.payload.outcome, 'verified');
});

test('assistant message round-trips through canonical event', () => {
  const event = legacyRecordToTurnEvent({
    type: 'assistant',
    uuid: 'answer-1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  }, context);
  assert.equal(event.type, 'message.assistant.completed');
  assert.equal(event.payload.author, 'model');
  assert.equal(event.payload.text, 'Done.');

  const legacy = turnEventToLegacyRecord(event);
  assert.equal(legacy.type, 'assistant');
  assert.equal(legacy.uuid, 'answer-1');
  assert.equal(legacy.message.content[0].text, 'Done.');
});

test('canonical terminal mirrors answer truth and sequence into legacy part', () => {
  const legacy = turnEventToLegacyRecord({
    schemaVersion: 2,
    eventId: 'event-4',
    sessionId: 'session-1',
    turnId: 'turn-1',
    seq: 4,
    type: 'turn.completed',
    occurredAt: context.occurredAt,
    payload: { status: 'completed', outcome: 'verified', answerMessageId: 'answer-1' },
  });
  assert.equal(legacy.type, 'memda_part');
  assert.equal(legacy.partType, 'turn_terminal');
  assert.equal(legacy.data.hasAnswer, true);
  assert.equal(legacy.data.answerMessageId, 'answer-1');
  assert.equal(legacy.data.ledgerSeq, 4);
});
