'use strict';

// Three latent delivery-correctness fixes, each read-verified with 0 observed occurrences.
//
//   * two concurrent `askSettleHandler` calls for ONE ask write exactly one `session.reply`
//     row; the loser answers `duplicate:true` and the winner's ask row carries the reply id.
//   * a `program.notice` whose payload names no machine is re-pended ONCE and is then
//     terminal `target_gone` / `notice_no_machine` — never re-pended forever.
//   * an unreadable program row makes `emSessionIdOf` REPORT (one console.error line naming
//     the escalation) and write NO program_events row at all.
//
// Tier: unit. No port, no child process, no process.env at module scope, one `:memory:` handle per test.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter, EVENT_BACKOFF } = require('../lib/program/events');
const { askSettleHandler } = require('../lib/program/session-ask-peer');
const { OPEN_STATES } = require('../lib/program/session-asks');
const { escalateAtBoundary } = require('../lib/program/escalation');
const { getLane } = require('../lib/program/store-read');

const T0 = Date.parse('2026-11-17T00:00:00.000Z');
const ASK_PROGRAM = 'session-asks';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** A real program store over one `:memory:` handle, ensured (production creates the tables at boot). */
function programStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

function eventRows(db, kind) {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind);
}

// --- a machine-less program.notice terminates -----------------------------------------

test('a program.notice with no machine id older than one backoff window settles target_gone/notice_no_machine', async () => {
  const { db, store } = programStore();
  const now = T0;
  const router = createEventRouter({
    store: store.mutate, db, now: () => now, sessionAlive: () => true, isIdle: () => true,
    submit: async () => ({ ok: true }),
  });
  // The stranded shape lane-brief-ack.js acknowledges at the producer: a notice with no
  // `payload.machineInstanceId`, so no op can ever carry it.
  store.mutate('programEventEnqueue', {
    programId: 'session-notices', targetCtmSessionId: 'sess-lost', kind: 'program.notice',
    payloadJson: JSON.stringify({ text: 'continued elsewhere' }),
    nextRetryAtMs: T0 - EVENT_BACKOFF.maxMs - 1_000, createdAtMs: T0 - EVENT_BACKOFF.maxMs - 1_000,
  });

  const summary = await router.drainOnce({ owner: 'a' });
  const rows = eventRows(db, 'program.notice');
  assert.equal(rows.length, 1, 'the row still exists — it is settled, never deleted');
  assert.equal(rows[0].state, 'target_gone', 'older than one backoff window ⇒ terminal');
  assert.equal(rows[0].last_error, 'notice_no_machine', 'the terminal verdict names its reason');
  assert.equal(summary.gone, 1, 'counted as gone, not pending');
  assert.equal(summary.pending, 0);
});

test('a machine-less program.notice younger than one backoff window stays pending', async () => {
  const { db, store } = programStore();
  const router = createEventRouter({
    store: store.mutate, db, now: () => T0, sessionAlive: () => true, isIdle: () => true,
    submit: async () => ({ ok: true }),
  });
  store.mutate('programEventEnqueue', {
    programId: 'session-notices', targetCtmSessionId: 'sess-lost', kind: 'program.notice',
    payloadJson: JSON.stringify({ text: 'continued elsewhere' }),
    nextRetryAtMs: T0 - 1_000, createdAtMs: T0 - 1_000,
  });

  const summary = await router.drainOnce({ owner: 'a' });
  const rows = eventRows(db, 'program.notice');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'pending', 'the first claim re-queues it with the ordinary backoff');
  assert.equal(rows[0].last_error, 'notice_no_machine');
  assert.equal(summary.pending, 1, 'counted as pending, not gone');
  assert.equal(summary.gone, 0);
});

// --- an unreadable program row is REPORTED, and writes no row -------------------------

const TL_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});

test('a throwing program read logs ONE escalation line and enqueues NO program_events row', async () => {
  const { db, store } = programStore();
  const program = store.mutate('programCreate', {
    id: 'prg_unreadable', slug: 'prog-unreadable', title: 'prog-unreadable', emCtmSessionId: 'sess-em', charter: {}, createdAt: '2026-11-17T00:00:00.000Z',
  });
  const lane = store.mutate('programLaneCreate', {
    programId: program.id, slug: 'lane-unreadable', title: 'prog-unreadable/lane-unreadable', laneClass: 'mechanical',
    whySession: 'multi_wp', ctmSessionId: 'sess-tl', harness: 'claude-code',
    // An economy lane: `isOnTlDefault` is false, so the escalation proceeds.
    modelChoiceJson: JSON.stringify({ tier: 'economy', model: 'example-model-flash', route: 'routed-example', reason: 'x', source: 'rule' }),
    createdAt: '2026-11-17T00:00:00.000Z',
  });
  const router = createEventRouter({
    store: store.mutate, db, now: () => T0, sessionAlive: () => true, isIdle: () => true,
    submit: async () => ({ ok: true }),
  });

  // The unreadable handle. `store-read#getProgram` swallows its OWN SQL faults (it is written for a
  // handle with no `programs` table), so the only way this catch fires is a fault on the deps read
  // itself — exactly the "program row unreadable" case the comment names. The store keeps its OWN
  // handle (the `getCoreDb` closure above), so the escalation's writes still land.
  const deps = {
    mutate: store.mutate,
    now: () => new Date(T0),
    staffingDeps: { getSetting: (key, def) => (key === 'staffing_defaults' ? TL_STAFFING : def), listModelOptions: async () => [] },
    router,
  };
  Object.defineProperty(deps, 'db', {
    get() { throw new Error('no such table: programs'); },
    configurable: true,
  });
  const logged = [];
  const saved = console.error;
  console.error = (...args) => { logged.push(args.map((value) => String(value)).join(' ')); };
  let result;
  try {
    result = await escalateAtBoundary(
      { lane: { ...getLane(db, lane.ticket_id), stallCount: 3 }, reports: [], landingJobs: [], stallCount: 3 },
      deps,
    );
  } finally {
    console.error = saved;
  }

  assert.equal(result.escalated, true, 'the escalation itself still happened');
  assert.equal(result.trigger, 'T3');
  const lines = logged.filter((line) => line.includes('[program-escalation]'));
  assert.equal(lines.length, 1, `exactly one escalation report line, got ${JSON.stringify(logged)}`);
  assert.match(lines[0], /\[program-escalation\] program row unreadable; escalation event not enqueued:/);
  assert.match(lines[0], /no such table: programs/);
  // `router.enqueue` writes NO row for an empty target (lib/program/events.js#enqueue), so the EM is
  // never told — which is exactly why the loss is REPORTed instead of passing silently.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'lane.stage'").get().n, 0, 'no escalation row is written');
});

// --- the ask-settle race ---------------------------------------------------------------

/**
 * The deps `createSessionAskPeerHandlers` builds, over a real store: the peer `ask.settle` handler.
 */
function settleDeps(store, now = T0) {
  return { mutate: store.mutate, now: () => now, askProgramId: ASK_PROGRAM };
}

/** One ask row bound to `machineInstanceId` (the ORIGIN shadow's `to_machine_instance_id`), open. */
function openAsk(store, id, machineInstanceId) {
  store.mutate('sessionAskCreate', {
    id, fromCtmSessionId: 'sess-asker', toCtmSessionId: 'sess-target', question: 'gate?',
    createdAtMs: T0 - 10_000, expiresAtMs: T0 + 60_000,
    fromMachineInstanceId: 'inst-origin', toMachineInstanceId: machineInstanceId,
  });
  store.mutate('sessionAskMarkDelivered', { id, deliveredAtMs: T0 - 9_000 });
  return store.mutate('sessionAskGet', { id }).ask;
}

// Settle + reply run in ONE transaction, so a
// concurrent loser writes NO reply row and a throwing reply insert rolls the settle back. Before the
// fix, the reply was enqueued before the settle, so two concurrent settles each wrote a reply row.
test('two concurrent ask.settle calls for one ask write exactly one session.reply row', async () => {
  const { db, store } = programStore();
  const askId = 'ask_race_1';
  openAsk(store, askId, 'inst-target');
  const deps = settleDeps(store);

  const [first, second] = await Promise.all([
    askSettleHandler({ ask_id: askId, state: 'answered', answer: 'green' }, { callerSessionId: 'sess-target', machineInstanceId: 'inst-target' }, deps),
    askSettleHandler({ ask_id: askId, state: 'answered', answer: 'green' }, { callerSessionId: 'sess-target', machineInstanceId: 'inst-target' }, deps),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const replies = eventRows(db, 'session.reply');
  assert.equal(replies.length, 1, 'exactly ONE reply row reaches the asker');
  const dupes = [first, second].filter((result) => result.duplicate === true);
  assert.equal(dupes.length, 1, 'the losing settle answers duplicate:true');
  const row = store.mutate('sessionAskGet', { id: askId }).ask;
  assert.equal(row.state, 'answered');
  assert.equal(row.replyEventId, replies[0].id, "the winner's ask row carries the reply event id");
});

// The same one-transaction store op, read directly — the rollback and the no-`reply`
// contract that make the atomicity above observable.

/** The full `reply` payload `askSettleHandler` passes: every column `programEventEnqueue` writes. */
function replyArg(overrides = {}) {
  return {
    programId: ASK_PROGRAM,
    targetCtmSessionId: 'sess-asker',
    kind: 'session.reply',
    payloadJson: JSON.stringify({ ask_id: 'ask_rollback', from: 'sess-target', state: 'answered', answer: null }),
    nextRetryAtMs: T0,
    createdAtMs: T0,
    ...overrides,
  };
}

test('a reply insert that throws (empty targetCtmSessionId) rolls the settle back — the ask stays open, zero reply rows', () => {
  const { db, store } = programStore();
  const askId = 'ask_rollback';
  openAsk(store, askId, 'inst-target');

  assert.throws(
    // `requireString` refuses the empty target INSIDE the transaction, so the guarded UPDATE above it
    // must roll back with the insert — no half-settled ask, no reply row.
    () => store.mutate('sessionAskSettle', {
      id: askId, state: 'answered', answer: 'green', settledAtMs: T0, reply: replyArg({ targetCtmSessionId: '' }),
    }),
    /targetCtmSessionId is required/,
  );

  const row = store.mutate('sessionAskGet', { id: askId }).ask;
  assert.ok(OPEN_STATES.includes(row.state), `the ask is still open (${row.state})`);
  assert.equal(row.replyEventId, null, 'no reply event id was bound');
  assert.equal(eventRows(db, 'session.reply').length, 0, 'zero reply rows');
});

test('a settle without `reply` returns replyEventId:null and writes the same columns as before', () => {
  const { db, store } = programStore();
  const askId = 'ask_plain';
  openAsk(store, askId, 'inst-target');

  const settled = store.mutate('sessionAskSettle', { id: askId, state: 'declined', answer: 'no', settledAtMs: T0 });

  assert.equal(settled.changes, 1);
  assert.equal(settled.eventsCancelled, 0, 'this ask never enqueued a pending session.ask row');
  assert.equal(settled.replyEventId, null, 'no `reply` ⇒ replyEventId is null');
  assert.equal(eventRows(db, 'session.reply').length, 0);
  const row = store.mutate('sessionAskGet', { id: askId }).ask;
  assert.equal(row.state, 'declined');
  assert.equal(row.answer, 'no');
  assert.equal(row.replyEventId, null, 'the existing columns are written exactly as before');
  assert.equal(row.settledAtMs, T0);
});
