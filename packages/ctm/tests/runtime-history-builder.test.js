'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildThreadHistory } = require('../lib/runtime-history-builder');

test('runtime history builder coalesces streaming assistant deltas into the turn', () => {
  const events = [
    { eventId: 'e1', ctmSessionId: 'ctm-1', turnId: 't1', adapter: 'codex', type: 'turn_started', createdAtMs: 1000 },
    { eventId: 'e2', ctmSessionId: 'ctm-1', turnId: 't1', adapter: 'codex', type: 'user_input', payload: { text: 'Fix it' }, createdAtMs: 1010 },
    { eventId: 'e3', ctmSessionId: 'ctm-1', turnId: 't1', adapter: 'codex', type: 'assistant_delta', payload: { text: 'Work' }, createdAtMs: 1020 },
    { eventId: 'e4', ctmSessionId: 'ctm-1', turnId: 't1', adapter: 'codex', type: 'assistant_delta', payload: { text: 'ing' }, createdAtMs: 1030 },
    { eventId: 'e5', ctmSessionId: 'ctm-1', turnId: 't1', adapter: 'codex', type: 'turn_finished', payload: { status: 'closed' }, createdAtMs: 1040 },
  ];

  const history = buildThreadHistory(events);
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].role, 'user');
  assert.equal(history.messages[0].text, 'Fix it');
  assert.equal(history.messages[1].role, 'assistant');
  assert.equal(history.messages[1].text, 'Working');
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0].status, 'closed');
  assert.equal(history.turns[0].messageStart, 0);
  assert.equal(history.turns[0].messageEnd, 2);
  assert.equal(history.changeSet.lastEventId, 'e5');
});

test('runtime history builder replaces streaming text with final assistant message', () => {
  const history = buildThreadHistory([
    { eventId: 'e1', ctmSessionId: 'ctm-2', turnId: 't2', adapter: 'memda', type: 'user_input', payload: { text: 'Question' }, createdAtMs: 1 },
    { eventId: 'e2', ctmSessionId: 'ctm-2', turnId: 't2', adapter: 'memda', type: 'assistant_delta', payload: { text: 'draft' }, createdAtMs: 2 },
    { eventId: 'e3', ctmSessionId: 'ctm-2', turnId: 't2', adapter: 'memda', type: 'assistant_message', payload: { text: 'final answer' }, createdAtMs: 3 },
  ]);

  assert.deepEqual(history.messages.map((m) => `${m.role}:${m.text}`), [
    'user:Question',
    'assistant:final answer',
  ]);
  assert.equal(history.messages[1].metadata.streaming, undefined);
});

test('runtime history builder can include approval/tool system records when requested', () => {
  const history = buildThreadHistory([
    { eventId: 'a', ctmSessionId: 'ctm-3', turnId: 't3', adapter: 'claude', type: 'approval_requested', payload: { toolName: 'Bash', prompt: 'Run test' }, createdAtMs: 1 },
    { eventId: 'b', ctmSessionId: 'ctm-3', turnId: 't3', adapter: 'claude', type: 'tool_call_finished', payload: { toolName: 'Bash' }, createdAtMs: 2 },
  ], { includeSystem: true });

  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].role, 'system');
  assert.match(history.messages[0].text, /Approval requested/);
  assert.equal(history.messages[1].text, 'Bash finished');
});
