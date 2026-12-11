'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { readRuntimeThreadHistory, _runtimeHistoryUsable } = require('../lib/runtime-session-history');

test('runtime session history never reconstructs conversation text from telemetry', () => {
  const events = [
    {
      eventId: 'evt-user',
      idempotencyKey: 'idem-user',
      ctmSessionId: 'ctm-runtime',
      turnId: 'turn-1',
      adapter: 'codex',
      type: 'user_input',
      payload: { text: 'Fix the bug', source: 'queue' },
      createdAtMs: 100,
    },
    {
      eventId: 'evt-assistant',
      idempotencyKey: 'idem-assistant',
      ctmSessionId: 'ctm-runtime',
      turnId: 'turn-1',
      adapter: 'codex',
      type: 'assistant_message',
      payload: { text: 'Fixed.' },
      createdAtMs: 200,
    },
  ];
  const db = {
    listRuntimeEvents(sessionId, opts) {
      assert.equal(sessionId, 'ctm-runtime');
      assert.equal(opts.limit, 5000);
      return events;
    },
  };

  const history = readRuntimeThreadHistory(db, 'ctm-runtime');
  assert.equal(history.usable, false);
  assert.equal(history.eventCount, 2);
  assert.deepEqual(history.messages, []);
  assert.equal(history.turns.length, 0);
  assert.equal(history.changeSet.lastEventId, 'evt-assistant');
});

test('runtime session history does not replace existing history with user-only queue events', () => {
  const history = {
    messages: [{ role: 'user', text: 'queued only' }],
  };
  const events = [{ type: 'user_input' }];
  assert.equal(_runtimeHistoryUsable(events, history), false);
  assert.equal(_runtimeHistoryUsable(events, history, { allowUserOnly: true }), true);

  const db = {
    listRuntimeEvents() {
      return [{
        eventId: 'evt-user-only',
        idempotencyKey: 'idem-user-only',
        ctmSessionId: 'ctm-user-only',
        turnId: 'turn-user-only',
        adapter: 'memda',
        type: 'user_input',
        payload: { text: 'queued only' },
        createdAtMs: 1,
      }];
    },
  };
  const projected = readRuntimeThreadHistory(db, 'ctm-user-only');
  assert.equal(projected.usable, false);
});
