'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createTurnLedgerRecorder } = require('../coding/turn-ledger/recorder');

function recorder() {
  const events = [];
  return {
    events,
    value: createTurnLedgerRecorder({
      sessionId: 'session-tool-cutover', turnId: 'turn-tool-cutover',
      appendEvent: async (event) => { events.push(event); return event; },
    }),
  };
}

test('typed tool authority refuses perimeter synthesis for a missing terminal lifecycle', async () => {
  const { value } = recorder();
  await value.start({ messageId: 'user-1', prompt: 'read it' });
  await assert.rejects(value.finalize({
    response: { output: 'done', toolCalls: [{ id: 'call-1', name: 'read_file', status: 'done' }] },
    outcome: { success: true, hasAnswer: true, finalAnswerAuthor: 'model' },
  }), (error) => error.code === 'TURN_TOOL_LIFECYCLE_MISSING');
});

test('typed tool authority accepts a persisted terminal and never duplicates it at finalization', async () => {
  const { value, events } = recorder();
  await value.start({ messageId: 'user-1', prompt: 'read it' });
  await value.recordToolTerminal({
    callId: 'call-1', name: 'read_file', verdict: 'succeeded',
    envelope: { ok: true, toolCallId: 'call-1', outputForModel: { content: 'ok' } },
  });
  await value.finalize({
    response: { output: 'done', toolCalls: [{ id: 'call-1', name: 'read_file', status: 'done' }] },
    outcome: { success: true, hasAnswer: true, finalAnswerAuthor: 'model' },
  });
  assert.equal(events.filter((event) => event.type === 'tool.call.completed').length, 1);
});

test('an explicitly owned tool ignores perimeter terminals without weakening authoritative conflicts', async () => {
  const { value, events } = recorder();
  await value.start({ messageId: 'user-owned', prompt: 'read it' });
  await assert.rejects(value.claimToolTerminalOwnership({ callId: '', name: 'read_file' }), /callId/);
  await value.claimToolTerminalOwnership({ callId: 'owned-call', name: 'read_file' });
  await value.observeProgress({ type: 'tool_finished', data: { toolCallId: 'owned-call', name: 'read_file' } });
  await value.observeProgress({ type: 'tool_failed', data: { toolCallId: 'owned-call', name: 'read_file', error: 'perimeter observation' } });
  assert.equal(events.filter(event => /^tool\.call\.(completed|failed|blocked|canceled)$/.test(event.type)).length, 0);
  await value.recordToolTerminal({
    callId: 'owned-call', name: 'read_file', verdict: 'succeeded',
    envelope: { ok: true, toolCallId: 'owned-call', outputForModel: { content: 'read it' } },
  });
  await value.observeProgress({ type: 'tool_failed', data: { toolCallId: 'owned-call', error: 'late perimeter observation' } });
  assert.equal(events.filter(event => event.type === 'tool.call.completed').length, 1);
  await assert.rejects(value.recordToolTerminal({
    callId: 'owned-call', name: 'read_file', verdict: 'failed', error: 'different authoritative verdict',
  }), error => error.code === 'TURN_TOOL_TERMINAL_CONFLICT');
});
