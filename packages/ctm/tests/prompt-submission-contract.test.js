'use strict';
// The terminal write-sequence contract: one text payload, then a single Enter.
//
// A prompt that mixes plain text runs with in-place image path pastes must be typed as an ORDERED
// list of discrete writes with a settle gap after each, so the agent's composer keeps every run in
// order. This file pins both halves of that contract: the new `steps` shape, and the untouched
// single-`payload` shape whose bytes must stay exactly what they were.

const test = require('node:test');
const assert = require('node:assert/strict');

const { executeTerminalWriteSequence } = require('../lib/prompt-submission-contract');

// A writer that records every payload and answers `{ ok: true }` — the shape the caller wraps an
// accepted admission into.
function recordingWriter() {
  const writes = [];
  return {
    writes,
    write: async (data) => { writes.push(data); return { ok: true }; },
  };
}

// A hold that never waits but records the requested delays, so the ordering assertions run instantly.
function recordingHold() {
  const held = [];
  return { held, hold: async (ms) => { held.push(ms); } };
}

test('a single payload is written once, then one Enter — nothing else', async () => {
  const { writes, write } = recordingWriter();
  const result = await executeTerminalWriteSequence({ payload: 'hello [Image #1] world', write });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(writes, ['hello [Image #1] world', '\r']);
});

test('an empty payload is still written as an empty string, then one Enter', async () => {
  const { writes, write } = recordingWriter();
  await executeTerminalWriteSequence({ payload: '', write });
  assert.deepEqual(writes, ['', '\r']);
});

test('a missing payload collapses to the same single empty write as before', async () => {
  const { writes, write } = recordingWriter();
  await executeTerminalWriteSequence({ write });
  assert.deepEqual(writes, ['', '\r']);
});

test('explicit steps are written in order, each followed by its own hold', async () => {
  const { writes, write } = recordingWriter();
  const { held, hold } = recordingHold();
  const steps = [
    { data: 'compare ', holdMs: 250 },
    { data: '\x1b[200~"/img/example-a.png"\x1b[201~', holdMs: 1200 },
    { data: ' with this', holdMs: 250 },
  ];
  const result = await executeTerminalWriteSequence({ steps, write, hold });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(writes, [
    'compare ',
    '\x1b[200~"/img/example-a.png"\x1b[201~',
    ' with this',
    '\r',
  ]);
  // The hold sits between steps, in step order; the trailing Enter carries no hold of its own.
  assert.deepEqual(held, [250, 1200, 250]);
});

test('a step with a missing or non-numeric hold writes its data and holds for nothing', async () => {
  const { writes, write } = recordingWriter();
  const { held, hold } = recordingHold();
  await executeTerminalWriteSequence({
    steps: [{ data: 'a' }, { data: 'b', holdMs: 0 }, { data: 'c', holdMs: -5 }],
    write,
    hold,
  });
  assert.deepEqual(writes, ['a', 'b', 'c', '\r']);
  assert.deepEqual(held, []);
});

test('an empty steps array is the one-step payload case, not zero writes', async () => {
  const { writes, write } = recordingWriter();
  await executeTerminalWriteSequence({ payload: 'fallback', steps: [], write });
  assert.deepEqual(writes, ['fallback', '\r']);
});

test('a refused text write short-circuits before Enter and reports stage "text"', async () => {
  const writes = [];
  const write = async (data) => {
    writes.push(data);
    return data === 'boom' ? { ok: false, reason: 'pty_unavailable' } : { ok: true };
  };
  const result = await executeTerminalWriteSequence({
    steps: [{ data: 'ok so far', holdMs: 0 }, { data: 'boom', holdMs: 0 }, { data: 'never' }],
    write,
  });
  assert.deepEqual(result, { ok: false, error: 'terminal_input_refused', stage: 'text', reason: 'pty_unavailable' });
  assert.deepEqual(writes, ['ok so far', 'boom'], 'the remaining steps and the Enter are never written');
});

test('a refused Enter reports stage "enter" after every text step landed', async () => {
  const writes = [];
  const write = async (data) => {
    writes.push(data);
    return data === '\r' ? { ok: false, reason: 'read_only' } : { ok: true };
  };
  const result = await executeTerminalWriteSequence({
    steps: [{ data: 'one' }, { data: 'two' }],
    write,
    hold: async () => {},
  });
  assert.deepEqual(result, { ok: false, error: 'terminal_input_refused', stage: 'enter', reason: 'read_only' });
  assert.deepEqual(writes, ['one', 'two', '\r']);
});

test('a session that stopped before Enter writes no Enter and reports session_not_live_before_enter', async () => {
  const { writes, write } = recordingWriter();
  const result = await executeTerminalWriteSequence({
    steps: [{ data: 'typed' }],
    write,
    hold: async () => {},
    isLive: () => false,
  });
  assert.deepEqual(result, { ok: false, error: 'session_not_live_before_enter' });
  assert.deepEqual(writes, ['typed'], 'the text landed, the Enter did not');
});

test('onTextWritten, settle and onBeforeEnter run in that order, between text and Enter', async () => {
  const order = [];
  const write = async (data) => { order.push(data === '\r' ? 'enter' : `text:${data}`); return { ok: true }; };
  await executeTerminalWriteSequence({
    steps: [{ data: 'a' }],
    write,
    hold: async () => {},
    onTextWritten: async () => { order.push('onTextWritten'); },
    settle: async () => { order.push('settle'); },
    onBeforeEnter: async () => { order.push('onBeforeEnter'); },
    isLive: () => true,
  });
  assert.deepEqual(order, ['text:a', 'onTextWritten', 'settle', 'onBeforeEnter', 'enter']);
});

test('a single payload and the equivalent one-step list write identical bytes', async () => {
  const payload = 'line one\n[Image #2] line two';
  const first = recordingWriter();
  const second = recordingWriter();
  await executeTerminalWriteSequence({ payload, write: first.write });
  await executeTerminalWriteSequence({ steps: [{ data: payload, holdMs: 0 }], write: second.write, hold: async () => {} });
  assert.deepEqual(first.writes, second.writes);
  assert.deepEqual(first.writes, [payload, '\r']);
});

test('a non-function write is refused up front', async () => {
  await assert.rejects(() => executeTerminalWriteSequence({ payload: 'x' }), TypeError);
});
