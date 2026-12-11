'use strict';
// @test-inputs: ../lib/owner-asks.js

// A persisted "Go to session" dismissal goes away ONLY on POSITIVE EVIDENCE: the kind answered this
// round AND the session the row names was actually read this round AND the ask is absent there. The
// incident this fixes is the opposite: a restart's first collects listed no sessions yet, the question
// source answered an empty array, "the session was not looked at" read as "the ask is gone", and the
// dismissal was dropped and PERSISTED as `[]` — so the item came back.
//
// This is the meta-test: the exact production sequence, and it FAILS on the build before this change.
//

const test = require('node:test');
const assert = require('node:assert/strict');

const ownerAsks = require('../lib/owner-asks');

// ---------------------------------------------------------------------------------------------
// Harness: no real timers (these tests never wait), an injected clock, and a log sink.
// ---------------------------------------------------------------------------------------------

function makeOutbox({ sources = {}, store = null, log = () => {}, clock = { at: 1000 } } = {}) {
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => 'inst-A',
    selfName: () => 'Machine A',
    sources,
    controlSockets: () => [],
    send: () => {},
    now: () => clock.at,
    // A no-op timer pair: `markDirty` never flushes here, so every assertion drives the outbox through
    // `snapshot()` and the test cannot depend on a wall clock or a real interval.
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    randomUUID: () => 'boot-1',
    log,
    ...(store ? { dismissStore: store } : {}),
  });
  return { outbox, clock };
}

/** A store that records every list it is asked to persist, exactly as the JSON file store is handed it. */
function recordingStore(rows) {
  const saves = [];
  return { saves, store: { load: () => rows, save: (list) => saves.push(list) } };
}

/** The question source exactly as lib/api/owner-asks.js wires it — driven by mutable state. */
function questionSource(state) {
  return () => ownerAsks.questionAsks({
    machine: 'inst-A',
    machineName: 'Machine A',
    sessions: state.sessions,
    ownerQuestions: {
      openSummary: (sessionId) => {
        if (state.throwFor === sessionId) throw new Error('owner-questions read fault');
        return state.questions[sessionId] || [];
      },
    },
  });
}

const Q1_ROW = { id: 'question:q1', fingerprint: '', sessionId: 's1', at: 1 };

// ---------------------------------------------------------------------------------------------
// The meta-test: an unlisted session is not evidence that its ask is gone
// ---------------------------------------------------------------------------------------------

test('a round whose sessions list omits the session never prunes the persisted dismissal', () => {
  const state = {
    sessions: [], // boot / parked / not yet restored — the session is simply not there
    questions: { s1: [{ id: 'q1', question: 'calibration', asked_at_ms: 5 }] },
    throwFor: null,
  };
  const { saves, store } = recordingStore([{ ...Q1_ROW }]);
  const { outbox } = makeOutbox({ sources: { question: questionSource(state) }, store });

  assert.deepEqual(outbox.snapshot().asks, [], 'the dismissed item stays hidden');
  assert.equal(saves.length, 0, 'save() was never called: nothing claimed the ask was gone');

  // ...and it is still not pruned once the session IS listed and the ask is open.
  state.sessions = [{ id: 's1', label: 'calibration' }];
  assert.deepEqual(outbox.snapshot().asks, [], 'still hidden with the session listed');
  assert.equal(saves.length, 0, 'save() was never called with a list missing q1');
});

// ---------------------------------------------------------------------------------------------
// Positive evidence prunes, and a later ask shows
// ---------------------------------------------------------------------------------------------

test('the session is read and the ask is gone → the dismissal is pruned and persisted', () => {
  const state = { sessions: [{ id: 's1', label: 'calibration' }], questions: {}, throwFor: null };
  const { saves, store } = recordingStore([{ ...Q1_ROW }]);
  const { outbox } = makeOutbox({ sources: { question: questionSource(state) }, store });

  assert.deepEqual(outbox.snapshot().asks, []);
  assert.deepEqual(saves.at(-1), [], 's1 was read and q1 was absent — the dismissal was dropped and persisted');

  state.questions = { s1: [{ id: 'q2', question: 'a later question', asked_at_ms: 9 }] };
  assert.deepEqual(outbox.snapshot().asks.map((row) => row.id), ['question:q2'],
    'a later ask is never hidden by the old dismissal');
});

// ---------------------------------------------------------------------------------------------
// A per-session read fault is not evidence of absence
// ---------------------------------------------------------------------------------------------

test('a throwing per-session read leaves the dismissal alone', () => {
  const state = {
    sessions: [{ id: 's1', label: 'calibration' }],
    questions: {},
    throwFor: 's1', // `catch { continue; }` — the session contributes nothing
  };
  const { saves, store } = recordingStore([{ ...Q1_ROW }]);
  const { outbox } = makeOutbox({ sources: { question: questionSource(state) }, store });

  assert.deepEqual(outbox.snapshot().asks, []);
  assert.equal(saves.length, 0, 'a read fault is not positive evidence — nothing was pruned or persisted');
});

// ---------------------------------------------------------------------------------------------
// An old row with no sessionId is backfilled, then pruned normally
// ---------------------------------------------------------------------------------------------

test('a row with no sessionId is backfilled from the collected item, then pruned normally', () => {
  const state = {
    sessions: [{ id: 's1', label: 'calibration' }],
    questions: { s1: [{ id: 'q1', question: 'calibration', asked_at_ms: 5 }] },
    throwFor: null,
  };
  const { saves, store } = recordingStore([{ id: 'question:q1', fingerprint: '', at: 1 }]);
  const { outbox } = makeOutbox({ sources: { question: questionSource(state) }, store });

  assert.deepEqual(outbox.snapshot().asks, [], 'the old row still hides its item');
  assert.deepEqual(saves.at(-1), [{ id: 'question:q1', fingerprint: '', sessionId: 's1', at: 1 }],
    'the missing sessionId was filled in from the collected item, and the richer row was persisted');

  state.questions = {};
  assert.deepEqual(outbox.snapshot().asks, []);
  assert.deepEqual(saves.at(-1), [], 'now pruned normally: its session was read and the ask is gone');
});

// ---------------------------------------------------------------------------------------------
// The set is bounded, oldest first
// ---------------------------------------------------------------------------------------------

test('the 501st dismiss drops the OLDEST row by at (DISMISS_MAX = 500)', () => {
  assert.equal(ownerAsks.DISMISS_MAX, 500);
  const clock = { at: 1000 };
  const { saves, store } = recordingStore([]);
  const { outbox } = makeOutbox({ store, clock });

  for (let index = 0; index < 501; index += 1) {
    clock.at = 1000 + index;
    outbox.dismiss(`question:q${index}`, '', `s${index}`);
  }
  const persisted = saves.at(-1);
  assert.equal(persisted.length, 500, 'at most DISMISS_MAX rows are kept');
  assert.equal(persisted.some((row) => row.id === 'question:q0'), false, 'the oldest row (smallest at) went first');
  assert.equal(persisted.some((row) => row.id === 'question:q500'), true, 'the newest row is kept');
});

// ---------------------------------------------------------------------------------------------
// The access kind, and any legacy array-returning source, are unchanged
// ---------------------------------------------------------------------------------------------

test('access still answers a plain array, and an array answer keeps today\'s kind-wide rule', () => {
  assert.ok(Array.isArray(ownerAsks.accessAsks({ machine: 'inst-A', machineName: 'A', listPending: () => [] })),
    'access is not session-scoped — its source still answers an array');

  // A LEGACY (array) answer for a session-scoped kind is kind-wide evidence: the kind answered and the
  // id is absent, so the dismissal is pruned, exactly as before this change.
  let items = [{ id: 'question:q1', kind: 'question', machine: 'inst-A', createdAt: 1, actions: ['open'], ref: {} }];
  const { saves, store } = recordingStore([{ ...Q1_ROW }]);
  const { outbox } = makeOutbox({ sources: { question: () => items }, store });

  assert.deepEqual(outbox.snapshot().asks, []);
  items = [];
  assert.deepEqual(outbox.snapshot().asks, []);
  assert.deepEqual(saves.at(-1), [], 'an array answer is kind-wide evidence, exactly as before');
});

// ---------------------------------------------------------------------------------------------
// One line per dismiss, one line per prune
// ---------------------------------------------------------------------------------------------

test('exactly one log line per dismiss and per prune', () => {
  const logs = [];
  let items = [{ id: 'question:q1', kind: 'question', machine: 'inst-A', createdAt: 1, actions: ['open'], ref: {} }];
  const { store } = recordingStore([]);
  const { outbox } = makeOutbox({ log: (message) => logs.push(String(message)), sources: { question: () => items }, store });

  outbox.dismiss('question:q1', '', 's1');
  assert.equal(logs.filter((line) => line === '[owner-asks] dismissed question:q1 session=s1').length, 1,
    'one dismiss line, carrying the session');

  items = [];
  outbox.snapshot();
  outbox.snapshot(); // idempotent: the row is already gone, so there is nothing left to prune
  const pruned = logs.filter((line) => line.startsWith('[owner-asks] dismissal pruned question:q1:'));
  assert.equal(pruned.length, 1, `exactly one prune line, got ${JSON.stringify(pruned)}`);
  assert.ok(pruned[0].length > '[owner-asks] dismissal pruned question:q1:'.length, 'the line names a reason');

  // An empty sessionId still logs, so a caller that forgets it is visible in the log.
  outbox.dismiss('question:q9', '', '');
  assert.equal(logs.filter((line) => line === '[owner-asks] dismissed question:q9 session=').length, 1);
});
