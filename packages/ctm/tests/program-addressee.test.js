'use strict';

// @test-inputs: ../lib/program/events.js ../lib/program/events-render.js ../lib/program/rulings.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/program/session-asks.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/program/events/

// A program-scoped
// event is delivered only to its CURRENT addressee, and every lane walk that produces an event skips
// ended lanes.
//
// Rows were delivered to sessions whose lane had already ended, or which a rebind had moved
// away from. `drainOnce` checked the owner hold, the wake bound,
// `sessionAlive` and `isIdle`; it never checked that the target still HELD the role the row is about.
//
// These tests pin the delivery-time check and the two fan-out filters, and
// they pin the other half too: the session-addressed kinds (`session.ask`, `session.reply`)
// keep their old liveness-only behaviour, because a session is not a role.
//
// Tier: unit. Real program store over an in-memory SQLite handle; every platform fact (clock, liveness,
// idleness, the landing job reader, `submit`) is faked, so this file opens no port, spawns no process,
// and reads no wall clock for a decision.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createEventRouter } = require('../lib/program/events');
const { ASK_PROGRAM_ID } = require('../lib/program/session-asks');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = 1_000_000;
// The reason word, pinned here rather than imported: a reworded constant must fail a test.
const REASON = 'not_current_addressee';

// --- fixtures -------------------------------------------------------------------------------------

/**
 * One program, one lane bound to `laneSessionId` and the membership row the drain's header reads —
 * all written through the REAL store, so these tests exercise the rows production writes.
 */
function world({ laneSessionId = 'sess-tl-1', waitingOn = null, programOverrides = {} } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z', ...programOverrides,
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
    waitingOnJson: waitingOn ? JSON.stringify(waitingOn) : null, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, mutate, programId, ticketId, laneSessionId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

/** A router whose every platform fact is recorded: `submit` collects the calls it is asked to make. */
function makeRouter({ db, mutate, clock, readLandingJob = null, ...extra }) {
  const calls = [];
  const router = createEventRouter({
    store: mutate,
    db,
    now: clock.now,
    sessionAlive: () => true,
    isIdle: () => true,
    readLandingJob,
    submit: async (args) => { calls.push(args); return { ok: true }; },
    // The ruling fan-out is quiet by default; the ended-lane filter sits on
    // the opt-out path, so this file pins the quiet fan-out (EM + every live lane).
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' }, // wake budget off: this file pins delivery of ride kinds
    ...extra,
  });
  return { router, calls };
}

/** One row written through the real store, `pending` and due now (the drain's own claim predicate). */
function enqueue(mutate, { programId, target, kind, payload = {} }) {
  const row = mutate('programEventEnqueue', {
    programId, targetCtmSessionId: target, kind, payloadJson: JSON.stringify(payload), nextRetryAtMs: 0, createdAtMs: 0,
  });
  return Number(row && row.id);
}

function rowOf(db, id) {
  return db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
}

/** The lane stamp lib/program/lane-close.js writes: `ended_json` non-null is what "ended" means. */
function endLane(w, { ticketId = w.ticketId } = {}) {
  return w.mutate('programLaneUpdate', {
    ticketId, endedJson: JSON.stringify({ at: '2026-11-05T02:00:00.000Z', by: 'em', outcome: 'closed' }),
  });
}

/** The same row, with its own backoff timer in the future (so only the whole-queue claim reaches it). */
function enqueueLater(mutate, { programId, target, kind, payload = {}, nextRetryAtMs }) {
  const row = mutate('programEventEnqueue', {
    programId, targetCtmSessionId: target, kind, payloadJson: JSON.stringify(payload), nextRetryAtMs, createdAtMs: 0,
  });
  return Number(row && row.id);
}

// --- A row whose addressee is gone settles, and is never submitted --------------------------

test('a lane.message to a session whose lane has ENDED settles target_gone/not_current_addressee', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  endLane(w);
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 0, 'the submit spy is never called for a session whose lane ended');
  assert.equal(summary.gone, 1);
  assert.equal(summary.delivered, 0);
  const row = rowOf(w.db, id);
  assert.equal(row.state, 'target_gone');
  assert.equal(row.last_error, REASON, 'the terminal state carries its reason');
  assert.equal(row.delivered_at_ms, null);
  // The row is terminal, so the whole-queue claim cannot pick it up again either.
  const again = await router.drainOnce({ owner: 'a' });
  assert.equal(again.claimed, 0);
  assert.equal(calls.length, 0);
});

test('a lane.message to a session the lane was REBOUND away from settles the same way', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  // The real rebind op: the lane's holder moves on, and the previous holder keeps its member row.
  const rebound = w.mutate('programLaneRebind', {
    ticketId: w.ticketId, expectedCtmSessionId: w.laneSessionId, ctmSessionId: 'sess-tl-2', updatedAt: '2026-11-05T02:00:00.000Z',
  });
  assert.equal(rebound.changes, 1, 'the fixture really moved the lane');
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 0, 'the old holder is no longer the addressee');
  assert.equal(summary.gone, 1);
  assert.equal(rowOf(w.db, id).last_error, REASON);
});

test('exemption: the release notice (payload.notice "release") still reaches the session that lost the lane', async () => {
  const w = world();
  const clock = fakeClock();
  const notice = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'released from program', notice: 'release' } });
  const stale = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  endLane(w);
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.delivered, 1, 'exactly the release notice is delivered');
  assert.equal(summary.gone, 1, 'the ordinary lane mail is still dropped');
  assert.equal(rowOf(w.db, notice).state, 'delivered');
  assert.equal(rowOf(w.db, stale).last_error, REASON);
  assert.equal(calls.length, 1);
});

test('a program-scoped row for an ENDED program is not delivered either', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.stage', payload: { stage: 'person' } });
  // No `programEventsCancelPending` here: this pins the DRAIN's own delivery-time rule.
  w.mutate('programUpdate', { id: w.programId, state: 'ended', endedAt: '2026-11-05T03:00:00.000Z', endedJson: JSON.stringify({ at: '2026-11-05T03:00:00.000Z', by: 'em', outcome: 'done', reason: 'shipped' }) });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 0);
  assert.equal(summary.gone, 1);
  assert.equal(rowOf(w.db, id).state, 'target_gone');
  assert.equal(rowOf(w.db, id).last_error, REASON);
});

// --- The check is a DELIVERY-time one, so the whole-queue claim cannot smuggle a stale row ---

test('a stale row whose backoff timer has not expired is settled by the whole-queue claim too', async () => {
  const w = world();
  const clock = fakeClock();
  endLane(w);
  // The DUE row is what makes the drain reach this target at all; the ask is deliberately a
  // session-addressed kind, so it is the one row that legitimately keeps the target in play.
  const ask = enqueue(w.mutate, {
    programId: ASK_PROGRAM_ID, target: w.laneSessionId, kind: 'session.ask',
    payload: { ask_id: 'ask-1', from: 'sess-asker', from_title: 'Lead', question: 'are you still on it?' },
  });
  const stale = enqueueLater(w.mutate, {
    programId: w.programId, target: w.laneSessionId, kind: 'lane.message',
    payload: { text: 'run the gate' }, nextRetryAtMs: T0 + 60_000,
  });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 1, 'one prompt: the ask');
  assert.equal(rowOf(w.db, ask).state, 'delivered');
  assert.equal(rowOf(w.db, stale).state, 'target_gone', 'the whole-queue claim ran the same check');
  assert.equal(rowOf(w.db, stale).last_error, REASON);
  assert.equal(calls[0].text.includes('run the gate'), false, 'the stale lane message never reached the prompt');
  assert.equal(summary.gone, 1);
});

// --- The INBOX door runs the same delivery-time check --------------------------------------

// `takeInbox` hands a target its pending rows
// in the response to its OWN program POST — a second delivery path that used to skip the addressee
// check entirely, because it never consulted liveness at all. The rule is a delivery-time one, so the door
// that hands rows over must apply it too: a stale row settles here rather than being rendered into the
// caller's inbox text and counted delivered.
test('takeInbox settles a stale lane.message for a rebound session instead of handing it over', async () => {
  const w = world();
  const clock = fakeClock();
  const stale = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  // The real rebind op: the lane's holder moves on and the previous holder keeps its member row, so
  // only the LANE list — never the membership row — can answer "who is the addressee now".
  const rebound = w.mutate('programLaneRebind', {
    ticketId: w.ticketId, expectedCtmSessionId: w.laneSessionId, ctmSessionId: 'sess-tl-2', updatedAt: '2026-11-05T02:00:00.000Z',
  });
  assert.equal(rebound.changes, 1, 'the fixture really moved the lane');
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const inbox = await router.takeInbox({ target: w.laneSessionId });

  assert.equal(inbox.count, 0, 'the old holder is handed nothing');
  assert.equal(inbox.text, undefined, 'and no prompt is rendered for it');
  assert.deepEqual(inbox.event_ids, undefined);
  assert.equal(rowOf(w.db, stale).state, 'target_gone');
  assert.equal(rowOf(w.db, stale).last_error, REASON, 'the terminal state carries its reason');
  assert.equal(rowOf(w.db, stale).delivered_at_ms, null);
  assert.equal(calls.length, 0);

  // The NEW holder is the addressee, so its own inbox door still answers with the row it is owed.
  const live = enqueue(w.mutate, { programId: w.programId, target: 'sess-tl-2', kind: 'lane.message', payload: { text: 'run the gate' } });
  const second = await router.takeInbox({ target: 'sess-tl-2' });
  assert.equal(second.count, 1);
  assert.deepEqual(second.event_ids, [live]);
  assert.equal(rowOf(w.db, live).state, 'delivered');
});

// --- The current addressees deliver exactly as before ---------------------------------------

test('a row to the program EM still delivers', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, { programId: w.programId, target: EM, kind: 'ruling.changed', payload: { ruling_id: 'rul_1', version: 1 } });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, EM);
  assert.equal(rowOf(w.db, id).state, 'delivered');
});

test('a row to the CURRENT holder of a live lane still delivers', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, w.laneSessionId);
  assert.equal(rowOf(w.db, id).state, 'delivered');
});

test('after a rebind the NEW holder is the addressee — its rows deliver', async () => {
  const w = world();
  const clock = fakeClock();
  w.mutate('programLaneRebind', {
    ticketId: w.ticketId, expectedCtmSessionId: w.laneSessionId, ctmSessionId: 'sess-tl-2', updatedAt: '2026-11-05T02:00:00.000Z',
  });
  const id = enqueue(w.mutate, { programId: w.programId, target: 'sess-tl-2', kind: 'lane.message', payload: { text: 'run the gate' } });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'sess-tl-2');
  assert.equal(rowOf(w.db, id).state, 'delivered');
});

// --- Session-addressed kinds are not role mail ----------------------------------------------

test('a session.ask to a session in NO program still delivers', async () => {
  const w = world();
  const clock = fakeClock();
  const id = enqueue(w.mutate, {
    programId: ASK_PROGRAM_ID, target: 'sess-peer', kind: 'session.ask',
    payload: { ask_id: 'ask-1', from: 'sess-asker', from_title: 'Lead', question: 'what is the repo root?' },
  });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 'sess-peer');
  assert.equal(rowOf(w.db, id).state, 'delivered');
});

test('session.addressed rows to a session whose lane ENDED keep today\'s behaviour', async () => {
  const w = world();
  const clock = fakeClock();
  endLane(w);
  const ask = enqueue(w.mutate, {
    programId: ASK_PROGRAM_ID, target: w.laneSessionId, kind: 'session.ask',
    payload: { ask_id: 'ask-1', from: 'sess-asker', from_title: 'Lead', question: 'are you still on it?' },
  });
  const reply = enqueue(w.mutate, {
    programId: ASK_PROGRAM_ID, target: w.laneSessionId, kind: 'session.reply',
    payload: { ask_id: 'ask-2', from: 'sess-peer', from_title: 'Peer', state: 'answered', answer: 'done' },
  });
  // A program-scoped row for the SAME target in the same tick: it settles, the two session rows go out.
  const scoped = enqueue(w.mutate, { programId: w.programId, target: w.laneSessionId, kind: 'lane.message', payload: { text: 'run the gate' } });
  const { router, calls } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 1, 'one coalesced delivery for the two session-addressed rows');
  assert.equal(calls[0].sessionId, w.laneSessionId);
  assert.equal(rowOf(w.db, ask).state, 'delivered');
  assert.equal(rowOf(w.db, reply).state, 'delivered');
  assert.equal(rowOf(w.db, scoped).state, 'target_gone');
  assert.equal(rowOf(w.db, scoped).last_error, REASON);
  assert.equal(summary.gone, 1);
});

// --- The landing sweep walks live lanes only ------------------------------------------------

test('sweepLandingSettled enqueues nothing for an ENDED lane, terminal landing job or not', async () => {
  const w = world({ waitingOn: { kind: 'landing_job', id: 'job-1' } });
  const clock = fakeClock();
  endLane(w);
  const readLandingJob = (jobId) => ({ id: jobId, state: 'landed', verdict: 'ok' });
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock, readLandingJob });

  const ids = await router.sweepLandingSettled({ programId: w.programId });

  assert.deepEqual(ids, [], 'an ended lane is not a walk target');
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'landing.settled'").get().n, 0);
});

test('the same lane while LIVE still produces its one landing.settled row', async () => {
  const w = world({ waitingOn: { kind: 'landing_job', id: 'job-1' } });
  const clock = fakeClock();
  const readLandingJob = (jobId) => ({ id: jobId, state: 'landed', verdict: 'ok' });
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock, readLandingJob });

  const ids = await router.sweepLandingSettled({ programId: w.programId });

  assert.equal(ids.length, 1);
  const row = rowOf(w.db, ids[0]);
  assert.equal(row.kind, 'landing.settled');
  assert.equal(row.target_ctm_session_id, w.laneSessionId);
});

// --- The ruling fan-out walks live lanes only -------------------------------------------------

test('onRulingChanged (opt-out fan-out) skips an ended lane and still reaches the live one', async () => {
  const w = world();
  const clock = fakeClock();
  // A second lane, live: the filter must skip the ended lane and keep this one.
  const liveTicket = w.mutate('programLaneCreate', {
    programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: 'sess-tl-2', createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  w.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl-2', programId: w.programId, role: 'tl', ticketId: liveTicket, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  endLane(w);
  const { router } = makeRouter({ db: w.db, mutate: w.mutate, clock });

  const ids = await router.onRulingChanged({ programId: w.programId, rulingId: 'rul_1', version: 1 });

  const targets = ids.map((id) => rowOf(w.db, id).target_ctm_session_id).sort();
  assert.deepEqual(targets, ['sess-tl-2', EM].sort(), 'the EM and the live lane only');
});
