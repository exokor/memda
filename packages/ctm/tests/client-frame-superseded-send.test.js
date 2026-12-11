'use strict';

// The bootstrap-gate refusal's release frame.
//
// A gate refusal used to be a `client-diag` only, so the box kept the refused state-sync frame in
// flight for 3 s. runtime-16.js's `_refuseStateSyncFrameForBootstrapGate` now also sends
// `{ type: 'frame-superseded', id, seq }` so the session is released immediately -- but at most once
// per session per socket generation, and only FORWARD: the gate refuses in arrival order, so a seq
// at or below the last one released can only be a duplicate.
//
// runtime-16.js is not a CommonJS module, so the rig extracts the REAL function and EXECUTES it in a
// vm context with the page's bindings stubbed, then reads what its `send` got.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractFunctionSource } = require('./helpers/source-slice');

const runtime16 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
const REFUSE = extractFunctionSource(runtime16, '_refuseStateSyncFrameForBootstrapGate', { kind: 'function' }).text;

function rig() {
  const sent = [];
  const refusals = [];
  const state = { _socketGeneration: 1, sessions: new Map() };
  const sandbox = {
    state,
    send(message) { sent.push(message); return true; },
    _noteBootstrapReservationRefusal(id) { refusals.push(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(REFUSE, sandbox);
  return {
    sent,
    refusals,
    state,
    superseded: () => sent.filter((message) => message.type === 'frame-superseded'),
    diagnose: () => sent.filter((message) => message.type === 'client-diag'),
    refuse: (id, seq, reason) => sandbox._refuseStateSyncFrameForBootstrapGate({ id, seq }, reason),
  };
}

test('a lower seq after a higher one on the same socket generation sends exactly one release', () => {
  const r = rig();
  r.state.sessions.set('sess-a', { _id: 'sess-a' });

  r.refuse('sess-a', 9, 'gate-base');
  r.refuse('sess-a', 7, 'gate-base');

  const superseded = r.superseded();
  assert.equal(superseded.length, 1, 'only the forward frame is released');
  assert.equal(superseded[0].type, 'frame-superseded');
  assert.equal(superseded[0].id, 'sess-a');
  assert.equal(superseded[0].seq, 9);

  // the existing refusal diagnostic is unchanged
  assert.equal(r.diagnose().length, 2);
  assert.equal(r.diagnose()[0].event, 'terminal-bootstrap-delta-refused');
  assert.equal(r.diagnose()[0].details.reason, 'gate-base');
  assert.equal(r.diagnose()[0].details.seq, 9);
  assert.deepEqual(r.refusals, ['sess-a', 'sess-a']);
});

test('a new socket generation releases the same seq again', () => {
  const r = rig();
  r.state.sessions.set('sess-a', { _id: 'sess-a' });

  r.refuse('sess-a', 9, 'gate-base');
  r.refuse('sess-a', 7, 'gate-base');
  assert.deepEqual(r.superseded().map((message) => message.seq), [9]);

  r.state._socketGeneration = 2;
  r.refuse('sess-a', 9, 'gate-ack');
  assert.deepEqual(r.superseded().map((message) => message.seq), [9, 9],
    'the generation-scoped floor does not survive the new socket');

  r.refuse('sess-a', 9, 'gate-ack');
  assert.equal(r.superseded().length, 2, 'but it does bound the new generation');
});

test('only gate refusals release, and only with a usable seq', () => {
  const r = rig();
  r.state.sessions.set('sess-a', { _id: 'sess-a' });

  r.refuse('sess-a', 9, 'unmanaged');
  r.refuse('sess-a', 9, 'surface_mismatch');
  assert.equal(r.superseded().length, 0, 'a non-gate reason is not a bootstrap-gate refusal');
  assert.equal(r.diagnose().length, 2);

  r.refuse('sess-a', 0, 'gate-base');
  r.refuse('sess-a', undefined, 'gate-base');
  r.refuse('sess-a', 'nope', 'gate-base');
  r.refuse('sess-a', -3, 'gate-base');
  assert.equal(r.superseded().length, 0, 'seq must be a finite number above 0');
});

test('a session the page does not have is reported but never released', () => {
  const r = rig();
  r.refuse('sess-missing', 4, 'gate-base');
  assert.equal(r.superseded().length, 0);
  assert.equal(r.diagnose().length, 1);
});

test('each session owns its own release floor', () => {
  const r = rig();
  r.state.sessions.set('sess-a', { _id: 'sess-a' });
  r.state.sessions.set('sess-b', { _id: 'sess-b' });

  r.refuse('sess-a', 9, 'gate-base');
  r.refuse('sess-b', 3, 'gate-base');
  r.refuse('sess-a', 8, 'gate-base');

  assert.deepEqual(r.superseded().map((message) => `${message.id}:${message.seq}`), ['sess-a:9', 'sess-b:3']);
  assert.equal(r.state.sessions.get('sess-a')._frameSupersededSeq, 9);
  assert.equal(r.state.sessions.get('sess-b')._frameSupersededSeq, 3);
  assert.equal(r.state.sessions.get('sess-a')._frameSupersededSocketGeneration, 1);
  assert.equal(r.state.sessions.get('sess-b')._frameSupersededSocketGeneration, 1);
});
