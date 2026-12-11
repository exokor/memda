'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TurnProjectionError,
  adoptTurnEvent,
  projectTurnSnapshot,
} = require('../public/js/memda-turn-event-reducer');

function terminalFrame() {
  return {
    event: {
      sessionId: 'session-1', turnId: 'turn-1', seq: 4, eventId: 'event-4', type: 'turn.completed',
    },
    snapshot: {
      sessionId: 'session-1', turnId: 'turn-1', lastSeq: 4, state: 'completed',
      messages: {
        'answer-1': { role: 'assistant', author: 'model', text: 'Done.' },
      },
      terminal: { status: 'completed', answerMessageId: 'answer-1', outcome: 'verified' },
    },
  };
}

test('terminal snapshot projects one answer and a non-generating state', () => {
  const adopted = adoptTurnEvent(null, terminalFrame());
  assert.equal(adopted.lastSeq, 4);
  assert.equal(adopted.generating, false);
  assert.equal(adopted.terminal.status, 'completed');
  assert.deepEqual(adopted.answer, {
    messageId: 'answer-1', role: 'assistant', author: 'model', text: 'Done.',
  });
});

test('non-terminal snapshot remains generating and answerless', () => {
  const projected = projectTurnSnapshot({
    sessionId: 'session-1', turnId: 'turn-1', lastSeq: 2, state: 'running', messages: {}, terminal: null,
  });
  assert.equal(projected.generating, true);
  assert.equal(projected.answer, null);
  assert.equal(projected.terminal, null);
});

test('mismatched identity and stale snapshot sequence are rejected', () => {
  const frame = terminalFrame();
  assert.throws(
    () => adoptTurnEvent(null, { ...frame, snapshot: { ...frame.snapshot, turnId: 'other' } }),
    (error) => error instanceof TurnProjectionError && error.code === 'TURN_PROJECTION_ID_MISMATCH',
  );
  assert.throws(
    () => adoptTurnEvent(null, { ...frame, snapshot: { ...frame.snapshot, lastSeq: 3 } }),
    (error) => error instanceof TurnProjectionError && error.code === 'TURN_PROJECTION_SEQUENCE_BEHIND',
  );
});

test('missing terminal answer reference projects syncing instead of completed', () => {
  const frame = terminalFrame();
  frame.snapshot.messages = {};
  const adopted = adoptTurnEvent(null, frame);
  assert.equal(adopted.generating, false);
  assert.equal(adopted.syncing, true);
  assert.equal(adopted.answer, null);
});

test('mobile loads and adopts the same shared turn-event reducer before app boot', () => {
  const index = fs.readFileSync(path.join(__dirname, '../public/m/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../public/m/app.js'), 'utf8');
  const reducerScript = index.indexOf('/js/memda-turn-event-reducer.js');
  const appScript = index.indexOf('/m/app.js');
  assert.ok(reducerScript >= 0, 'mobile must load the shared reducer');
  assert.ok(appScript > reducerScript, 'shared reducer must load before mobile app boot');
  assert.match(app, /MemdaTurnEventReducer\.adoptTurnEvent/);
  assert.match(app, /state\.detail\.turnLedgerProjection/);
});
