'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { TurnLedgerInvariantError } = require('../coding/turn-ledger/reducer');
const { createTurnLedgerStore } = require('../coding/turn-ledger/store');
const { createTurnLedgerRecorder } = require('../coding/turn-ledger/recorder');
const { runWithRequestContext } = require('@memda/shared/request-context');

function makeStore(options = {}) {
  const db = options.db || new Database(':memory:');
  const ids = options.ids || Array.from({ length: 100 }, (_, i) => `event-${i + 1}`);
  let index = 0;
  const store = createTurnLedgerStore({
    db,
    now: () => '2026-08-30T00:00:00.000Z',
    idFactory: () => ids[index++],
    publish: options.publish,
  });
  return { db, store };
}

async function append(store, turnId, type, payload = {}, extra = {}) {
  return store.appendEvent({ sessionId: 'session-1', turnId, type, payload, ...extra });
}

test('event, snapshot, and outbox commit atomically before publication', async (t) => {
  let db;
  const published = [];
  const setup = makeStore({
    publish: async (event) => {
      const persisted = db.prepare('SELECT event_id FROM turn_events WHERE event_id = ?').get(event.eventId);
      assert.equal(persisted.event_id, event.eventId, 'publisher must observe the committed event');
      published.push(event.eventId);
    },
  });
  db = setup.db;
  t.after(() => db.close());

  const accepted = await append(setup.store, 'turn-1', 'turn.accepted', { mode: 'agentic' });
  assert.equal(accepted.event.seq, 1);
  assert.equal(accepted.snapshot.state, 'accepted');
  assert.deepEqual(published, ['event-1']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_snapshots').get().n, 1);
  assert.equal(db.prepare('SELECT delivered_at FROM turn_event_outbox').get().delivered_at, '2026-08-30T00:00:00.000Z');
});

test('publisher failure leaves a retryable outbox row without rolling back truth', async (t) => {
  const { db, store } = makeStore({ publish: async () => { throw new Error('socket closed'); } });
  t.after(() => db.close());

  const result = await append(store, 'turn-publish-fail', 'turn.accepted', { mode: 'agentic' });
  assert.equal(result.delivery.ok, false);
  assert.equal(result.snapshot.state, 'accepted');
  const outbox = store.listPendingOutbox();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].attempts, 1);
  assert.match(outbox[0].last_error, /socket closed/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, 1);
});

test('same event id and payload is idempotent while conflicting reuse is rejected', async (t) => {
  let publishes = 0;
  const { db, store } = makeStore({ publish: async () => { publishes += 1; } });
  t.after(() => db.close());

  const input = {
    eventId: 'fixed-event',
    sessionId: 'session-1',
    turnId: 'turn-idempotent',
    type: 'turn.accepted',
    payload: { mode: 'agentic' },
  };
  const first = await store.appendEvent(input);
  const duplicate = await store.appendEvent(input);
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(publishes, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, 1);

  await assert.rejects(
    store.appendEvent({ ...input, payload: { mode: 'command' } }),
    (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_EVENT_ID_CONFLICT',
  );
});

test('a recorder-wrapped write replayed under a different causal trace is idempotent, not a conflict', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createTurnLedgerStore({
    db,
    now: () => '2026-08-30T00:00:00.000Z',
    idFactory: () => 'fixed-record-event',
  });
  const appendEvent = (input) => store.appendEvent({ sessionId: 'session-1', turnId: 'turn-trace', ...input });
  const traceA = 'a'.repeat(32);
  const traceB = 'b'.repeat(32);

  const first = await runWithRequestContext({ traceId: traceA }, () => {
    const recorder = createTurnLedgerRecorder({
      appendEvent, sessionId: 'session-1', turnId: 'turn-trace', idFactory: () => 'fixed-record-event',
    });
    return recorder.record('turn.accepted', { mode: 'agentic' });
  });
  const second = await runWithRequestContext({ traceId: traceB }, () => {
    const recorder = createTurnLedgerRecorder({
      appendEvent, sessionId: 'session-1', turnId: 'turn-trace', idFactory: () => 'fixed-record-event',
    });
    return recorder.record('turn.accepted', { mode: 'agentic' });
  });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true, 'a different trace on the same eventId must replay idempotently, not conflict');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, 1);
  const row = db.prepare('SELECT payload_json, correlation_id FROM turn_events').get();
  assert.doesNotMatch(row.payload_json, /trace/, 'the causal trace must never be merged into the hashed payload');
  assert.equal(row.correlation_id, traceA, 'the trace id rides in correlation_id, set from the first write');
});

// The recorder mints one eventId per event and retries a timeout once.
function ownerTimeout(outcome) {
  return Object.assign(new Error('Brain owner worker request timed out: appendTurnLedgerEvent'), {
    code: 'MEMDA_BRAIN_OWNER_TIMEOUT', outcome,
  });
}

function realStoreRecorder(t, { failures = {} } = {}) {
  let storeIds = 1;
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createTurnLedgerStore({
    db, now: () => '2026-08-30T00:00:00.000Z', idFactory: () => `store-${storeIds++}`,
  });
  const calls = [];
  const appendEvent = async (input) => {
    calls.push(input);
    const call = calls.length;
    const failure = failures[call];
    if (failure?.commitFirst) await store.appendEvent(input);
    if (failure) throw failure.error;
    return store.appendEvent(input);
  };
  const recorder = createTurnLedgerRecorder({ appendEvent, sessionId: 'session-recorder-fixture', turnId: 'turn-recorder-fixture' });
  const rows = (type) => db.prepare(
    'SELECT event_id FROM turn_events WHERE session_id = ? AND turn_id = ? AND event_type = ?',
  ).all('session-recorder-fixture', 'turn-recorder-fixture', type);
  return { db, recorder, calls, rows };
}

test('a commit_unknown timeout retries with the same eventId and leaves exactly one row', async (t) => {
  const { recorder, calls, rows } = realStoreRecorder(t, {
    failures: { 1: { commitFirst: true, error: ownerTimeout('commit_unknown') } },
  });
  await recorder.start({ messageId: 'user-1', prompt: 'hello' });
  assert.equal(rows('turn.accepted').length, 1);
  assert.equal(rows('message.user.created').length, 1);
  assert.equal(calls.length, 3, 'one retry for the timed-out append, then the next event');
  assert.equal(calls[0], calls[1], 'the retry reuses the identical input object');
  assert.ok(calls[0].eventId, 'record() supplies the eventId');
  assert.notEqual(calls[0].eventId, calls[2].eventId);
});

test('a cancelled_before_start timeout with no commit retries to one row', async (t) => {
  const { recorder, calls, rows } = realStoreRecorder(t, {
    failures: { 1: { error: ownerTimeout('cancelled_before_start') } },
  });
  await recorder.start({ messageId: 'user-1', prompt: 'hello' });
  assert.equal(rows('turn.accepted').length, 1);
  assert.equal(calls[0].eventId, calls[1].eventId);
});

test('an error without an outcome, or a second retryable failure, still fails the turn', async (t) => {
  const plain = realStoreRecorder(t, { failures: { 1: { error: new Error('disk full') } } });
  await assert.rejects(plain.recorder.start({ messageId: 'user-1', prompt: 'hello' }), /disk full/);
  assert.equal(plain.calls.length, 1, 'a non-retryable error is not retried');

  const twice = realStoreRecorder(t, {
    failures: {
      1: { error: ownerTimeout('commit_unknown') },
      2: { error: ownerTimeout('commit_unknown') },
    },
  });
  await assert.rejects(twice.recorder.start({ messageId: 'user-1', prompt: 'hello' }), /timed out/);
  assert.equal(twice.calls.length, 2, 'exactly one retry');
});

test('finalizeFailed writes turn.failed after an append failed non-retryably', async (t) => {
  const { recorder, rows } = realStoreRecorder(t, { failures: { 2: { error: new Error('writer busy') } } });
  await assert.rejects(recorder.start({ messageId: 'user-1', prompt: 'hello' }), /writer busy/);
  await recorder.finalizeFailed({ reason: 'agent_runtime_failed', message: 'append failed' });
  assert.equal(rows('turn.failed').length, 1);
});

test('finalizeInterrupted writes turn.canceled after an append failed non-retryably', async (t) => {
  const { recorder, rows } = realStoreRecorder(t, { failures: { 2: { error: new Error('writer busy') } } });
  await assert.rejects(recorder.start({ messageId: 'user-1', prompt: 'hello' }), /writer busy/);
  await recorder.finalizeInterrupted({ reason: 'user_stop', message: 'Cancelled' });
  assert.equal(rows('turn.canceled').length, 1);
});

test('a terminal append that also fails rejects once and is not recorded twice', async (t) => {
  const { recorder, calls } = realStoreRecorder(t, {
    failures: { 2: { error: new Error('writer busy') }, 3: { error: new Error('still busy') } },
  });
  await assert.rejects(recorder.start({ messageId: 'user-1', prompt: 'hello' }), /writer busy/);
  await assert.rejects(recorder.finalizeFailed({ reason: 'agent_runtime_failed' }), /still busy/);
  assert.equal(calls.length, 3);
});

test('restart continuity derives the next sequence from the persisted snapshot', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const first = makeStore({ db }).store;
  await append(first, 'turn-restart', 'turn.accepted', { mode: 'agentic' });
  await append(first, 'turn-restart', 'message.user.created', { messageId: 'user-1', text: 'hello' });

  const second = makeStore({ db, ids: ['restart-event'] }).store;
  const result = await append(second, 'turn-restart', 'message.assistant.completed', {
    messageId: 'answer-1', author: 'model', text: 'hello back',
  });

  assert.equal(result.event.seq, 3);
  assert.equal(second.getSnapshot('session-1', 'turn-restart').lastSeq, 3);
});

test('cursor replay is ordered, bounded, and scoped to one turn', async (t) => {
  const { db, store } = makeStore();
  t.after(() => db.close());
  await append(store, 'turn-cursor', 'turn.accepted', { mode: 'agentic' });
  await append(store, 'turn-cursor', 'message.user.created', { messageId: 'user-1', text: 'hello' });
  await append(store, 'turn-cursor', 'message.assistant.completed', {
    messageId: 'answer-1', author: 'model', text: 'done',
  });
  await append(store, 'other-turn', 'turn.accepted', { mode: 'agentic' });

  const page = store.listEvents('session-1', 'turn-cursor', { afterSeq: 1, limit: 1 });
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].seq, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextSeq, 2);
});

test('terminal invariant rejection leaves no partial event, snapshot, or outbox write', async (t) => {
  const { db, store } = makeStore();
  t.after(() => db.close());
  await append(store, 'turn-atomic-reject', 'turn.accepted', { mode: 'agentic' });
  const before = {
    events: db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n,
    outbox: db.prepare('SELECT COUNT(*) AS n FROM turn_event_outbox').get().n,
    snapshot: store.getSnapshot('session-1', 'turn-atomic-reject'),
  };

  await assert.rejects(
    append(store, 'turn-atomic-reject', 'turn.completed', { status: 'completed', outcome: 'verified' }),
    (error) => error instanceof TurnLedgerInvariantError && error.code === 'TURN_ANSWER_REQUIRED',
  );

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, before.events);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_event_outbox').get().n, before.outbox);
  assert.deepEqual(store.getSnapshot('session-1', 'turn-atomic-reject'), before.snapshot);
});

test('cursor or snapshot replay acknowledges every outbox row through the served sequence', async (t) => {
  const { db, store } = makeStore();
  t.after(() => db.close());
  await append(store, 'turn-ack', 'turn.accepted', { mode: 'agentic' });
  await append(store, 'turn-ack', 'message.user.created', { messageId: 'user-1', text: 'hello' });
  await append(store, 'turn-ack', 'message.assistant.completed', {
    messageId: 'answer-1', author: 'model', text: 'done',
  });

  assert.equal(store.acknowledgeOutboxThrough('session-1', 'turn-ack', 2, 'transport'), 2);
  const pending = store.listPendingOutbox();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].event_id, 'event-3');
});
