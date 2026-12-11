'use strict';

// The REGRESSION WALL (owner rule: a dismissed
// owner-question card STAYS dismissed unless NEW EVIDENCE). One named test per server row of the
// regression wall.
//
// Every "resync" shape is here and each must NOT resurrect the card: a reminder tick, a re-render, a
// reload, a hub resync (new bootId, stale→live, hub restart, derived→framed), another browser/machine
// view, a machine-id change, and the same text re-sent by the asker. Only real evidence — a changed
// question/ask/OPTION/facts, or the deadline — brings it back.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions, questionNormalized } = require('../lib/program/owner-questions');
const { questionEvidenceKey } = require('../lib/program/owner-question-evidence');
const { createDismissalLedger } = require('../lib/owner-ask-dismissal-ledger');
const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { questionAsks } = require('../lib/owner-asks');
const { createDecisionOutbox } = require('../lib/owner-ask-decision-outbox');
const delivery = require('../lib/program/owner-question-delivery');

const MACHINE = 'ctm-a';
const ASK = 'Proceed with the plan?';
const TEXT = 'Should we proceed with the release plan now?';
const SESSION = 'sess-1';

/** A core db + the owner-questions store over it. */
function base() {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const clock = { ms: 1_700_000_000_000 };
  const questions = createOwnerQuestions({
    store: (op, args) => store.mutate(op, args),
    db: () => db,
    nowMs: () => clock.ms,
  });
  return { db, store, clock, questions };
}

/** A ledger persisted to an in-memory file map, so a "hub restart" can reload the SAME dataDir. */
function persistedLedger(clock, files) {
  return createDismissalLedger({
    now: () => clock.ms, dataDir: '/data', fileMode: 0o600,
    writeFileAtomic: async (file, data, opts) => { files.set(file, { data, opts }); },
    readFile: async (file) => (files.get(file) ? files.get(file).data : null),
  });
}

function localAsks(questions) {
  return questionAsks({
    sessions: [{ id: SESSION, name: 'Session 1' }], ownerQuestions: questions, machine: MACHINE, machineName: 'A',
  }).items;
}

/** The hub a browser reads — its local frame comes straight off the store, its filter off `ledger`. */
function hubWith(ledger, questions, overrides = {}) {
  return createOwnerAskHub({
    selfInstanceId: () => MACHINE,
    localSnapshot: () => ({ machine: MACHINE, machineName: 'A', bootId: 'boot-1', seq: 1, asks: localAsks(questions) }),
    isDismissed: (ask) => ledger.isDismissed(ask),
    now: () => 1_700_000_000_000,
    ...overrides,
  });
}

function openOwn(questions, extra = {}) {
  return questions.open({ askerSessionId: SESSION, question: TEXT, ask: ASK, howToAnswer: 'say go', ...extra });
}

function rowCount(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM owner_questions').get().c;
}

/** The browser's Dismiss on the card currently served for `questionId`. */
async function dismissCard(hub, questions, questionId) {
  const item = hub.merged().asks.find((ask) => ask.id === `question:${questionId}`);
  assert.ok(item, 'the card is served before the dismiss');
  return delivery.dismissQuestionCard({ item, ownerQuestions: questions, log: () => {} });
}

// ---------------------------------------------------------------------------------------------
// The identity pair
// ---------------------------------------------------------------------------------------------

test('a local card and a DERIVED card for the same row carry the SAME evidenceKey', async () => {
  const { questions } = base();
  const opened = await openOwn(questions, { options: ['A: yes', 'B: no'] });
  const local = localAsks(questions)[0];
  assert.equal(local.evidenceKey, questions.openSummary(SESSION)[0].evidenceKey);

  // A hub that never heard a frame DERIVES the item from its catalog rows (the skew bridge) — even a
  // A pre-change build that framed no evidenceKey. Same covered inputs ⇒ same key.
  const derivedHub = createOwnerAskHub({
    selfInstanceId: () => 'other',
    catalogRows: () => ([{
      id: SESSION, machine: 'ctm-b', machineName: 'B',
      ownerQuestions: [{ id: opened.question.id, question: TEXT, ask: ASK, options: ['A: yes', 'B: no'], how_to_answer: 'say go', asked_at_ms: 1 }],
    }]),
    now: () => 1,
  });
  const derived = derivedHub.merged().asks.find((ask) => ask.id === `question:${opened.question.id}`);
  assert.equal(derived.evidenceKey, local.evidenceKey);
});

test('a legacy row (evidence_key = \'\') computes its key on read', () => {
  const { db, questions } = base();
  db.prepare(
    `INSERT INTO owner_questions (id, asker_session_id, question_text, question_norm, ask_text, how_to_answer, state, asked_at_ms, schedule_base_ms)
     VALUES ('q-legacy', ?, ?, ?, ?, 'say go', 'open', 1000, 1000)`,
  ).run(SESSION, TEXT, questionNormalized(TEXT), ASK);
  const row = questions.openSummary(SESSION)[0];
  assert.equal(row.evidenceKey, questionEvidenceKey({ question: TEXT, ask: ASK, options: [], facts: '' }));
});

// ---------------------------------------------------------------------------------------------
// The store's dismissal suppression
// ---------------------------------------------------------------------------------------------

test('"same text re-sent by the asker": a dismiss then the SAME re-ask adds no row and no card', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const first = await openOwn(questions);
  assert.equal(rowCount(db), 1);
  assert.equal(hub.merged().asks.length, 1);
  await dismissCard(hub, questions, first.question.id);
  assert.equal(hub.merged().asks.length, 0, 'the card is gone the moment the owner dismisses it');

  const again = await openOwn(questions);
  assert.equal(again.reused, true, 'the re-ask reuses the dismissed row');
  assert.equal(again.suppressed, 'owner_dismissed');
  assert.equal(rowCount(db), 1, 'no new row');
  assert.equal(questions.openSummary(SESSION).length, 0, 'no summary row');
  assert.equal(hub.merged().asks.length, 0, 'still no card');
});

test('changed OPTIONS or changed FACTS is new evidence — the card comes back', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const first = await openOwn(questions, { options: ['A: yes', 'B: no'] });
  await dismissCard(hub, questions, first.question.id);
  assert.equal(hub.merged().asks.length, 0);

  // A different option label is a different question — a NEW row is listed.
  const changed = await openOwn(questions, { options: ['A: yes', 'B: later'] });
  assert.equal(changed.reused, false);
  assert.equal(rowCount(db), 2);
  assert.equal(hub.merged().asks.length, 1, 'the changed card shows');

  // A facts string only the new ask carries is new evidence.
  const world2 = base();
  const ledger2 = persistedLedger(world2.clock, new Map());
  delivery.setActiveDismissalLedger(ledger2);
  const hub2 = hubWith(ledger2, world2.questions);
  const a = await openOwn(world2.questions);
  await dismissCard(hub2, world2.questions, a.question.id);
  assert.equal(hub2.merged().asks.length, 0);
  const b = await openOwn(world2.questions, { facts: 'staging is green now' });
  assert.equal(b.reused, false);
  assert.equal(rowCount(world2.db), 2);
  assert.equal(hub2.merged().asks.length, 1, 'the newly-evidenced card shows');
});

test('toggling back to evidence the owner ALREADY dismissed stays suppressed', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const a = await openOwn(questions, { options: ['A: yes'] });
  await dismissCard(hub, questions, a.question.id);
  const b = await openOwn(questions, { options: ['B: no'] });
  assert.equal(b.reused, false, 'a different evidence key is new evidence');
  await dismissCard(hub, questions, b.question.id);
  assert.equal(hub.merged().asks.length, 0);

  const backToA = await openOwn(questions, { options: ['A: yes'] });
  assert.equal(backToA.suppressed, 'owner_dismissed', 'evidence A was dismissed, so it is not new evidence');
  assert.equal(rowCount(db), 2, 'no third row');
  assert.equal(hub.merged().asks.length, 0);
});

test('an ASKER-side withdraw is not a dismissal — the same text opens a fresh row', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const first = await openOwn(questions);
  const closed = await questions.close({ callerSessionId: SESSION, id: first.question.id, state: 'withdrawn', reason: 'no longer needed' });
  assert.equal(closed.ok, true);
  assert.equal(hub.merged().asks.length, 0);

  const again = await openOwn(questions);
  assert.equal(again.reused, false, 'only suppresses an OWNER dismissal');
  assert.equal(again.suppressed, undefined);
  assert.equal(rowCount(db), 2);
  assert.equal(hub.merged().asks.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The hub dismissal ledger
// ---------------------------------------------------------------------------------------------

function frameFor(machine, id, evidenceKey, extra = {}) {
  return {
    machine, machineName: machine.toUpperCase(), bootId: 'b1', seq: 1,
    asks: [{ id, kind: 'question', machine, machineName: machine.toUpperCase(), title: 'Ship it?', createdAt: 5, evidenceKey }],
    ...extra,
  };
}

test('a remote dismiss with the machine unreachable hides at once and survives a hub restart', async () => {
  const { clock, questions } = base();
  const files = new Map();
  const ledger = persistedLedger(clock, files);
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  hub.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1'));
  assert.equal(hub.merged().asks.length, 1);
  hub.noteLinkDown('ctm-b'); // the machine goes unreachable — its set is KEPT, marked stale
  // The ledger is written BEFORE the forward/queue, so the dismissal is in force here now.
  const { recorded } = delivery.recordRemoteQuestionDismissal({ machine: 'ctm-b', id: 'question:r1', decision: 'dismiss', evidenceKey: 'k1' });
  assert.equal(recorded, true);
  assert.equal(hub.merged().asks.length, 0);

  // A hub RESTART over the SAME dataDir reloads the ledger; the stale frame is re-framed and still hidden.
  await ledger.flush();
  const reloaded = persistedLedger(clock, files);
  await reloaded.ready();
  assert.equal(reloaded.isDismissed({ id: 'question:r1', evidenceKey: 'k1' }), true);
  const hub2 = hubWith(reloaded, questions);
  hub2.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1'));
  assert.equal(hub2.merged().asks.length, 0, 'a hub restart never resurrects a dismissed card');
});

test('"hub resync": new bootId, stale→live and derived→framed never resurrect the card', async () => {
  const { clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  hub.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1'));
  delivery.recordRemoteQuestionDismissal({ machine: 'ctm-b', id: 'question:r1', decision: 'dismiss', evidenceKey: 'k1' });
  assert.equal(hub.merged().asks.length, 0);

  // A NEW boot (the box restarted) re-frames the same ask.
  hub.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1', { bootId: 'b2' }));
  assert.equal(hub.merged().asks.length, 0, 'a new bootId is not evidence');
  // stale → live.
  hub.noteLinkDown('ctm-b');
  hub.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1', { bootId: 'b2' }));
  assert.equal(hub.merged().asks.length, 0, 'becoming live again is not evidence');

  // derived → framed: a machine known only from its catalog, then a frame arrives.
  const derivedHub = hubWith(ledger, questions, {
    catalogRows: () => ([{ id: SESSION, machine: 'ctm-c', machineName: 'C', ownerQuestions: [{ id: 'q1', question: TEXT, ask: ASK, how_to_answer: 'say go', asked_at_ms: 1 }] }]),
  });
  const derived = derivedHub.merged().asks.find((a) => a.id === 'question:q1');
  assert.ok(derived);
  delivery.recordRemoteQuestionDismissal({ machine: 'ctm-c', id: 'question:q1', decision: 'dismiss', evidenceKey: derived.evidenceKey });
  assert.equal(derivedHub.merged().asks.length, 0);
  derivedHub.noteFrame('ctm-c', frameFor('ctm-c', 'question:q1', derived.evidenceKey));
  assert.equal(derivedHub.merged().asks.length, 0, 'derived→framed is not evidence');
});

test('"another browser / machine-id change": a second view and a re-registered machine id stay hidden', async () => {
  const { clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);
  hub.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1'));
  delivery.recordRemoteQuestionDismissal({ machine: 'ctm-b', id: 'question:r1', decision: 'dismiss', evidenceKey: 'k1' });

  // Another browser is the same hub object read again — and a peer hub sharing the ledger.
  assert.equal(hub.merged().asks.length, 0);
  const otherBrowser = hubWith(ledger, questions);
  otherBrowser.noteFrame('ctm-b', frameFor('ctm-b', 'question:r1', 'k1'));
  assert.equal(otherBrowser.merged().asks.length, 0);

  // A machine id CHANGE (same underlying question id + key) is still the same card (the key names
  // no machine).
  hub.noteFrame('ctm-d', frameFor('ctm-d', 'question:r1', 'k1'));
  assert.equal(hub.merged().asks.length, 0);
});

test('a question DISMISS is durable — it outlives the 24 h TTL and a NEW bootId', () => {
  const clock = { ms: 1_700_000_000_000 };
  const outbox = createDecisionOutbox({ now: () => clock.ms });
  outbox.enqueue({ machine: 'ctm-b', id: 'question:r1', bootId: 'b1', body: { decision: 'dismiss' }, ownerAssert: 'assert', by: 'owner' });
  clock.ms += 48 * 3600e3; // well past the 24 h TTL
  // The owner's later frame names a NEW bootId but still lists the id — DELIVERED, never moot.
  const delivered = outbox.takeDeliverable('ctm-b', { bootId: 'b2', askIds: new Set(['question:r1']) });
  assert.equal(delivered.length, 1, 'a durable question dismiss survives TTL and a new boot');

  // The durability is question-only: an approval dismiss with the same shape expires as before.
  const outbox2 = createDecisionOutbox({ now: () => clock.ms });
  outbox2.enqueue({ machine: 'ctm-c', id: 'approval:x', bootId: 'b1', body: { decision: 'dismiss' }, ownerAssert: 'assert', by: 'owner' });
  clock.ms += 48 * 3600e3;
  assert.equal(outbox2.takeDeliverable('ctm-c', { bootId: 'b2', askIds: new Set(['approval:x']) }).length, 0);
});

test('the same id framed with a DIFFERENT key shows; an omission before delivery never retires', () => {
  const clock = { ms: 1_700_000_000_000 };
  const files = new Map();
  const ledger = persistedLedger(clock, files);
  delivery.setActiveDismissalLedger(ledger);
  ledger.record({ machine: 'ctm-b', id: 'question:r1', evidenceKey: 'k1', at: clock.ms });

  // At the hub — the SAME id, a new key: the card shows, and the live-frame reconcile
  // (the wiring `ownerAskSink.noteFrame` performs) retires the stale tombstone.
  const hub = createOwnerAskHub({ selfInstanceId: () => 'x', isDismissed: (ask) => ledger.isDismissed(ask), now: () => clock.ms });
  const frame2 = frameFor('ctm-b', 'question:r1', 'k2');
  hub.noteFrame('ctm-b', frame2);
  delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: frame2 });
  assert.equal(hub.merged().asks.length, 1);
  assert.equal(ledger.isDismissed({ id: 'question:r1', evidenceKey: 'k1' }), false, 'the new key retired the tombstone');

  // An undelivered dismissal is not retired by any number of frames that omit it.
  ledger.record({ machine: 'ctm-b', id: 'question:r2', evidenceKey: 'k1', at: clock.ms });
  for (let i = 0; i < 3; i += 1) delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: { asks: [] } });
  assert.equal(ledger.isDismissed({ id: 'question:r2', evidenceKey: 'k1' }), true, 'undelivered ⇒ kept');
});

test('a DERIVED question dismiss answers 202 (queued); every other derived kind keeps 409', () => {
  assert.deepEqual(delivery.derivedDecideAnswer({ decision: 'dismiss', id: 'question:d1' }), { status: 202, payload: { ok: true, queued: true, derived: true } });
  assert.equal(delivery.derivedDecideAnswer({ decision: 'dismiss', id: 'approval:d1' }).status, 409);
  assert.equal(delivery.derivedDecideAnswer({ decision: 'allow', id: 'question:d1' }).status, 409);
});

test('a derived question dismiss is hidden at once, then DELIVERED on the machine\'s first frame', () => {
  const clock = { ms: 1_700_000_000_000 };
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const outbox = createDecisionOutbox({ now: () => clock.ms });
  const hub = createOwnerAskHub({ selfInstanceId: () => 'x', isDismissed: (ask) => ledger.isDismissed(ask), now: () => clock.ms });

  // The owner dismisses a card the hub only DERIVED (the machine runs a build that never framed).
  // The ledger records it before any forward and the hub answers 202 — there is nothing queued yet.
  const frame = frameFor('ctm-b', 'question:r7', 'k7');
  hub.noteFrame('ctm-b', frame);
  assert.equal(delivery.recordRemoteQuestionDismissal({ machine: 'ctm-b', id: 'question:r7', decision: 'dismiss', evidenceKey: 'k7', now: clock.ms, ownerAssert: 'assert-7', by: 'browser:cors' }).recorded, true);
  assert.equal(hub.merged().asks.length, 0, 'hidden at once, with nothing delivered');
  assert.equal(outbox.pendingFor('ctm-b').length, 0, 'a derived dismiss queues nothing by itself');

  // The machine's first LIVE frame lists the id with the SAME key -> exactly one outbox entry.
  const live = frameFor('ctm-b', 'question:r7', 'k7');
  hub.noteFrame('ctm-b', live);
  assert.equal(delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: live, outbox }).enqueued, 1);
  const pending = outbox.pendingFor('ctm-b');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, 'question:r7');
  assert.equal(pending[0].decision, 'dismiss');
  // …and a second frame adds no second entry (the "when none is pending" guard).
  assert.equal(delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: live, outbox }).enqueued, 0);
  assert.equal(outbox.pendingFor('ctm-b').length, 1);

  // The frame does NOT list a still-undelivered dismissal -> nothing is enqueued and nothing is retired.
  ledger.record({ machine: 'ctm-b', id: 'question:r8', evidenceKey: 'k8', at: clock.ms });
  const omitting = frameFor('ctm-b', 'question:r7', 'k7');
  assert.deepEqual(delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: omitting, outbox }), { retired: 0, enqueued: 0 });
  assert.equal(ledger.isDismissed({ id: 'question:r8', evidenceKey: 'k8' }), true, 'absence is not delivery');

  // takeDeliverable hands it over — carrying the click's own owner-assert, so the forward authenticates
  // exactly like the transport-failure queue path — and the 2xx sets deliveredAt; the next frame that
  // OMITS it retires it.
  const taken = outbox.takeDeliverable('ctm-b', { bootId: 'b1', askIds: new Set(['question:r7']) });
  assert.equal(taken.length, 1);
  assert.equal(taken[0].ownerAssert, 'assert-7');
  assert.equal(taken[0].by, 'browser:cors');
  delivery.markQuestionDismissDelivered({ id: 'question:r7', status: 200, evidenceKey: 'k7', at: clock.ms });
  clock.ms += 1000;
  assert.equal(delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: { machine: 'ctm-b', bootId: 'b1', asks: [] }, outbox }).retired, 1);
  assert.equal(ledger.isDismissed({ id: 'question:r7', evidenceKey: 'k7' }), false, 'delivered + omitted ⇒ retired');
});

// ---------------------------------------------------------------------------------------------
// The deadline re-raise
// ---------------------------------------------------------------------------------------------

test('the deadline re-raises exactly once, as a successor row; before it, nothing does', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const opened = await openOwn(questions, { deadlineMs: clock.ms + 3600e3 });
  await dismissCard(hub, questions, opened.question.id);
  assert.equal(hub.merged().asks.length, 0);

  // Before the deadline, reminder ticks re-raise nothing.
  assert.equal(await questions.reraiseDue(clock.ms), 0);
  assert.equal(hub.merged().asks.length, 0);

  // At the deadline a successor row appears, salted so the rule never eats it.
  clock.ms += 3600e3;
  assert.equal(await questions.reraiseDue(clock.ms), 1);
  const raised = hub.merged().asks;
  assert.equal(raised.length, 1);
  const successor = db.prepare('SELECT id, reraised_from, evidence_key FROM owner_questions WHERE reraised_from IS NOT NULL').get();
  assert.equal(successor.reraised_from, opened.question.id);
  assert.equal(successor.evidence_key, questionEvidenceKey({ question: TEXT, ask: ASK, options: [], facts: '' }, `deadline:${clock.ms}`));
  // Idempotent: a second tick creates nothing.
  assert.equal(await questions.reraiseDue(clock.ms + 1000), 0);
  assert.equal(hub.merged().asks.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The reminder/reload rows and the interleaving meta-test
// ---------------------------------------------------------------------------------------------

test('"reminder tick ×3 / re-render / reload": none of them bring a dismissed card back', async () => {
  const { clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const opened = await openOwn(questions);
  const qid = `question:${opened.question.id}`;
  const key = localAsks(questions)[0].evidenceKey;
  await dismissCard(hub, questions, opened.question.id);

  for (let tick = 0; tick < 3; tick += 1) {
    clock.ms += 60_000;
    await questions.reraiseDue(clock.ms);      // the reminder tick's re-raise pass
    hub.onLocalChange();                        // re-render / republish
    hub.noteFrame('ctm-b', frameFor('ctm-b', qid, key)); // a hub resync frame carrying the same card
    assert.equal(hub.merged().asks.length, 0, `tick ${tick}: the card stays gone`);
    assert.equal(questions.openSummary(SESSION).length, 0);
  }
});

test('meta: 200 seeded interleavings of resync/reload/re-send never resurrect; only evidence does', async () => {
  const { db, clock, questions } = base();
  const ledger = persistedLedger(clock, new Map());
  delivery.setActiveDismissalLedger(ledger);
  const hub = hubWith(ledger, questions);

  const opened = await openOwn(questions);
  const qid = `question:${opened.question.id}`;
  const key = localAsks(questions)[0].evidenceKey;
  await dismissCard(hub, questions, opened.question.id);

  // A tiny deterministic PRNG (xorshift32) — a failure is reproducible from the seed.
  let seed = 0x5eed1234;
  const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 0x1_0000_0000; };
  const RESYNC = [
    () => hub.onLocalChange(),
    () => hub.noteFrame('ctm-b', frameFor('ctm-b', qid, key)),
    () => hub.noteFrame('ctm-b', frameFor('ctm-b', qid, key, { bootId: `b${Math.floor(rand() * 1000)}` })),
    () => hub.noteLinkDown('ctm-b'),
    () => delivery.noteLiveFrameReconcile({ hub, machine: 'ctm-b', frame: { asks: [] } }),
    () => questions.reraiseDue(clock.ms),
  ];
  for (let i = 0; i < 200; i += 1) {
    const op = RESYNC[Math.floor(rand() * RESYNC.length)];
    if (op === RESYNC[5]) { await op(); } else { op(); }
    if (rand() < 0.25) await openOwn(questions); // the asker re-sends the SAME text
    assert.equal(hub.merged().asks.length, 0, `iteration ${i}: resync is not evidence`);
  }
  // Only real evidence — a changed option — brings it back, and then exactly one card.
  const changed = await openOwn(questions, { options: ['A: yes'] });
  assert.equal(changed.reused, false);
  assert.equal(rowCount(db), 2);
  assert.equal(hub.merged().asks.length, 1);
});
