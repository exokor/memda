'use strict';

// @test-inputs: ../lib/program/delivery-class.js ../lib/program/events.js ../lib/program/events-render.js ../lib/program/lane-wake.js ../lib/program/lane-liveness.js ../lib/program/rulings.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/program/session-asks.js ../lib/storage/program-store.js ../lib/storage/program-event-claim.js ../lib/migrations/v64-program-store.js ../lib/api/ingress.js ../lib/env-flags.js ../lib/program/events/

// RIDE facts
// never wake anyone.
//
// The owner rule allows a cross-session message only when it is required or explicitly instructed.
// The non-urgent producers get the `ride` verdict, and the mechanism is a 24 h retry
// hold: `programEventClaim` only takes rows whose retry clock has passed, so a ride row is invisible to
// the ordinary drain, while `programEventClaimForTarget` (a PUSH delivery for the same target, or the
// target's own `takeInbox`) still carries it. This file is that contract:
//
//   * a target with ONLY ride rows: ten drain ticks, ZERO submits and ZERO wakeSession calls;
//   * ride rows beside one push row: exactly ONE submit, carrying both;
//   * `takeInbox` returns the ride rows (the target's own next program call);
//   * a ride row the drain ever claims on its own (its hold passed) is settled
//          `target_gone` / `ride_expired`, with no submit and no wake — before the wake branch.
//
// The parked-lane cases drive the REAL lane rule and the REAL liveness classifier
// (createLaneOf / laneLiveness), so "a parked session is asleep, and a ride fact does not wake it" is
// measured through the same readers production wires.
//
// The RIDE CARRIER — the half of "info rides, it never
// wakes" that was missing.
//
// Before this section's subject, a RIDE row was written 24 h out and then settled `ride_expired` when
// its hold ran out: it reached its receiver only if a PUSH delivery for the same target happened to
// carry it along, or if the target made its own program MCP call (`takeInbox`). The fact rides
// the receiver's next call — and for a Claude session that call is its next HOOK (PostToolUse /
// UserPromptSubmit / Stop, joined into `additionalContext` by bin/claude-hook.js#formatHookOutput).
// lib/program/events.js#takeRideNotices is that carrier; lib/program/events.js
// #createRideCarrierForDbModule is how lib/api/ingress.js builds it from the dbModule it holds.
//
//   * a ride row for session S is delivered as a notice on S's next hook call and settled
//          `delivered`; it never wakes S and never types into its PTY;
//   * a ride row for a session that never calls again is still settled `ride_expired` at 24 h;
//   * the notice text is bounded (RIDE_NOTICE_MAX rows, RIDE_NOTICE_TEXT_MAX chars) and no row is
//          delivered twice;
//   * CTM_WAKE_BUDGET=0 makes the carrier inert (the flag-off door writes those rows due now, so
//     the ordinary drain owns them exactly as it did before).
//
// Tier: unit. Real program store over an in-memory SQLite handle, the real lane rule/liveness where a
// wake could happen, an injected clock and env, and the REAL ingress hook entry point for the
// end-to-end cases — so this file opens no port, spawns no process, and reads the process env for no
// decision (the one variable it must pin is set in `before()` and restored in `after()`).

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  createEventRouter, createRideCarrierForDbModule, takeRideNotices, isRideEvent,
  RIDE_NOTICE_MAX, RIDE_NOTICE_TEXT_MAX,
} = require('../lib/program/events');
const { createLaneOf, createLocalSubmit, createDraftDeliverable } = require('../lib/program/events-wiring');
const inboxWatch = require('../lib/session-inbox-watch');
const { laneLiveness } = require('../lib/program/lane-liveness');
const ingressApi = require('../lib/api/ingress');
// The chip's own text formatter and the server-side view it renders (same source).
const { landingForSession } = require('../lib/landing/ctm-view');
const { queueText: landingQueueText } = require('../public/js/landing-chip-text');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// The ingress cases go through the PRODUCTION wiring, which reads the process env (the flag); pin it
// in `before()` and restore it in `after()` rather than depending on the box's value.
let savedWakeBudget;
test.before(() => {
  savedWakeBudget = process.env.CTM_WAKE_BUDGET;
  delete process.env.CTM_WAKE_BUDGET;
});
test.after(() => {
  if (savedWakeBudget === undefined) delete process.env.CTM_WAKE_BUDGET;
  else process.env.CTM_WAKE_BUDGET = savedWakeBudget;
});

const EM = 'sess-em';
const LANE = 'sess-tl-1';
const T0 = 1_000_000;
// The hold, pinned here rather than imported: a reworded 24 h must fail a test.
const RIDE_HOLD_MS = 86_400_000;
const RIDE_EXPIRED = 'ride_expired';

// --- fixtures -------------------------------------------------------------------------------------

function world({ waitingOn = undefined } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: LANE, createdAt: '2026-11-05T00:00:00.000Z',
    ...(waitingOn === undefined ? {} : { waitingOnJson: waitingOn }),
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: LANE, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, store, mutate, programId, ticketId, laneSessionId: LANE };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

/** The parker's / restore placeholder's record (lib/session-park.js, server/parts/53-restore-task.js). */
function parkedSession(id) {
  return {
    id, status: 'active', ptyProcess: null, _restoreDeferred: true, _lifecycleState: 'parked',
    _parkedAt: T0 - 60_000, _parkReason: 'rss-budget',
  };
}

/** The live half of the same record: a running lane with a pty. */
function liveSession(id) {
  return { id, status: 'active', ptyProcess: {}, _restoreDeferred: false, _lifecycleState: 'active' };
}

/** The db module lib/api/ingress.js is configured with (the production surface, reduced to its reads). */
function dbModuleOf({ db, store }) {
  return {
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    listTerminalWorkerSessionsSince: () => [],
    getWorkerSession: () => null,
    updateWorkerSession: () => true,
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

/** The carrier as lib/api/ingress.js builds it; the clock and env are the test's own. */
function carrierFor(w, { now = () => T0, env = {} } = {}) {
  return createRideCarrierForDbModule(dbModuleOf(w), { now, env });
}

/**
 * A router wired the way lib/program/events-wiring.js#startProgramEvents wires one: the REAL lane rule
 * and the REAL liveness classifier over the real store, over a `sessions` map the test mutates to move
 * a lane between parked and live. `calls` records every submit (so "one wake carries the batch" is
 * directly assertable) and `wakeCalls` every wakeSession.
 */
function laneRouter({
  db, mutate, clock, sessions, env = {}, submit = null,
  readLandingJob = null, laneLandingView = null, landedFiles = null,
  draftDeliverable = null, ownerGate = null, // the transport predicate and the owner-hold gate deps
}) {
  const calls = [];
  const wakeCalls = [];
  const router = createEventRouter({
    store: mutate, db, now: clock.now, env,
    laneOf: createLaneOf(() => db),
    laneLiveness: (id) => laneLiveness(sessions[String(id)]),
    sessionStatus: (id) => (sessions[String(id)] ? String(sessions[String(id)].status || '') : null),
    sessionAlive: (id) => Boolean(sessions[String(id)]) && sessions[String(id)].status !== 'exited',
    isIdle: (id) => Boolean(sessions[String(id)] && sessions[String(id)].ptyProcess),
    wakeSession: async (id, opts) => { wakeCalls.push({ id, opts }); return true; },
    submit: async (args) => { calls.push(args); return submit ? submit(args, calls.length) : { ok: true }; },
    readLandingJob, laneLandingView, landedFiles, // the `lane.landing` producer's readers
    draftDeliverable, ...(ownerGate || {}), // the transport predicate + the hold gate
  });
  return { router, calls, wakeCalls };
}

function eventRows(db) {
  return db.prepare('SELECT * FROM program_events ORDER BY id ASC').all();
}

function rowFor(db, id) {
  return eventRows(db).find((row) => row.id === id);
}

/** The non-urgent lane report — the `ride` producer. */
function rideReport(w, reason = 'reply/progress') {
  return {
    programId: w.programId, target: w.laneSessionId, kind: 'lane.stage',
    payload: { ticket_id: w.ticketId, slug: 'lane-one', stage: 'working', reason, reply: true },
  };
}

/** A watchdog fact that RIDEs — the EM should see it, but not as a wake of its own. */
function rideStall(w, target = EM) {
  return {
    programId: w.programId, target, kind: 'watchdog.alert',
    payload: { type: 'stall', lane: { slug: 'lane-one' }, idle_ms: 1_200_000, stall_count: 3 },
  };
}

/** A PUSH fact: an explicit instruction from the lane's manager. */
function pushMessage(w, target = EM) {
  return {
    programId: w.programId, target, kind: 'lane.message',
    payload: { slug: 'lane-one', text: 'run the gate', from_line: '"example-program" (EM of program "Program One")' },
  };
}

/** A watchdog fact that RIDEs, enqueued through the router the carrier tests drive. */
function enqueueRideStall(router, w, target = EM) {
  return router.enqueue(rideStall(w, target));
}

/** A PUSH fact: an explicit instruction the carrier must never steal. */
function enqueuePushMessage(router, w, target = EM) {
  return router.enqueue(pushMessage(w, target));
}

// --- the ingress harness (the same shape tests/program-rulings.test.js drives) ---------------------

function hookResponse() {
  const res = new EventEmitter();
  res.status = 0;
  res.body = '';
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) { this.body = String(body || ''); this.emit('finish'); return this; };
  return res;
}

// A hook request as the real server hands one in (EventEmitter + data/end). collectHook answers a
// sync handler immediately and awaits a promise one, so the caller waits on the response's own finish.
function sendHook(route, payload, res) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  const answered = new Promise((resolve) => { res.once('finish', resolve); });
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return answered.then(() => res);
}

function configureIngress(dbModule) {
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule,
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {}, hookOpencode: () => {}, hookCursor: () => {},
      handleLogs: () => {},
    },
    observeHookCwd: () => {},
  });
}

function noticesOf(res) {
  const parsed = JSON.parse(res.body || '{}');
  return Array.isArray(parsed.notices) ? parsed.notices : [];
}

// --- a ride-only target is never woken --------------------------------------------------------

test('a PARKED lane with only ride rows gets no submit and no wake across 10 drain ticks', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  for (const reason of ['reply/progress', 'reply/waiting', 'reply/progress']) {
    const id = await router.enqueue(rideReport(w, reason));
    assert.equal(typeof id, 'number', 'a ride fact is still written — it reaches its target another way');
  }
  for (let tick = 0; tick < 10; tick += 1) {
    clock.advance(2_000); // the live drain cadence, well inside the 24 h hold
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.claimed, 0, `tick ${tick}: the ordinary claim never takes a ride row alone`);
    assert.equal(summary.delivered, 0);
    assert.equal(summary.gone, 0, 'a ride row is not settled gone either — it waits');
  }
  assert.equal(calls.length, 0, 'zero submits');
  assert.equal(wakeCalls.length, 0, 'zero wakes');

  const rows = eventRows(w.db);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.state, 'pending', 'every ride row is still readable where it was written');
    assert.equal(row.next_retry_at_ms - row.created_at_ms, RIDE_HOLD_MS);
  }
});

test('a PUSH row for the same parked lane still wakes it exactly once', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  // The push fact targets the lane itself, so the wake branch is reached for it (a lane.message to a
  // parked lane is asleep, not gone).
  const id = await router.enqueue(pushMessage(w, w.laneSessionId));
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(wakeCalls.length, 1, 'one wake for the push row');
  assert.equal(summary.pending, 1);
  assert.equal(calls.length, 0, 'nothing is typed into a session that is not running yet');
  assert.equal(eventRows(w.db).find((row) => row.id === id).last_error, 'waking');
});

test('one target\'s push delivery never carries ANOTHER target\'s ride row', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const rideId = await router.enqueue(rideReport(w)); // the lane's fact
  await router.enqueue(pushMessage(w)); // the EM's fact
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 1, 'the push row is delivered; the ride row is not due at all');
  assert.equal(calls[0].sessionId, EM);
  assert.equal(summary.delivered, 1);
  const ride = eventRows(w.db).find((row) => row.id === rideId);
  assert.equal(ride.state, 'pending');
  assert.equal(ride.next_retry_at_ms - ride.created_at_ms, RIDE_HOLD_MS, 'the hold is per row, per target');
});

// --- ride rows ride the push delivery ----------------------------------------------------------

test('ride rows plus one push row for the same target produce ONE submit whose text has both', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const pushId = await router.enqueue(pushMessage(w));
  const rideId = await router.enqueue(rideStall(w));
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 1, 'exactly one wake carries every pending fact for the target');
  assert.equal(calls[0].sessionId, EM);
  assert.equal(calls[0].clientMessageId, `pe-${pushId}`, 'the push row names the coalesced message');
  assert.match(calls[0].text, /run the gate/, 'the push fact');
  assert.match(calls[0].text, /has shown no progress for 20 min/, 'the ride fact, in the same prompt');
  assert.equal(summary.delivered, 2);

  const rows = eventRows(w.db);
  assert.equal(rows.find((row) => row.id === pushId).state, 'delivered');
  assert.equal(rows.find((row) => row.id === rideId).state, 'delivered', 'the ride row travelled with it');
});

// --- takeInbox hands over the ride rows ---------------------------------------------------------

test('takeInbox returns the ride rows the drain would never have claimed', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const rideId = await router.enqueue(rideStall(w));
  // Nothing is due, so the drain does nothing at all...
  assert.equal((await router.drainOnce({ owner: 'a' })).claimed, 0);
  // ...but the target's own program POST is handed the fact (the caller is reading it).
  const inbox = await router.takeInbox({ target: EM });

  assert.equal(inbox.count, 1);
  assert.deepEqual(inbox.event_ids, [rideId]);
  assert.match(inbox.text, /has shown no progress for 20 min/);
  assert.equal(eventRows(w.db)[0].state, 'delivered');
  assert.equal(calls.length, 0, 'an inbox read is not a wake');
});

// --- an expired ride row is settled, never delivered, never a wake ------------------------------

test('a ride row whose 24 h hold passed is settled target_gone/ride_expired, with no submit and no wake', async () => {
  const w = world();
  const clock = fakeClock();
  // The measured case: a parked/stopped lane, so a wake here would resume a session nobody asked for.
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const id = await router.enqueue(rideReport(w));
  clock.advance(RIDE_HOLD_MS + 1); // the hold runs out

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.gone, 1);
  assert.equal(summary.delivered, 0);
  assert.equal(summary.pending, 0, 'a ride row is not re-queued for ever');
  assert.equal(calls.length, 0, 'no submit');
  assert.equal(wakeCalls.length, 0, 'no wake — not even for a PUSH-shaped batch, because there is none');
  const row = eventRows(w.db).find((entry) => entry.id === id);
  assert.equal(row.state, 'target_gone');
  assert.equal(row.last_error, RIDE_EXPIRED, 'the verdict says why');
});

test('an expired ride row beside a push row still delivers — the target is being woken anyway', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  await router.enqueue(rideStall(w));
  await router.enqueue(pushMessage(w));
  clock.advance(RIDE_HOLD_MS + 1);

  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(calls.length, 1);
  assert.equal(summary.delivered, 2, 'the push fact is owed to this target, and the ride fact travels with it');
  assert.equal(summary.gone, 0);
  assert.equal(eventRows(w.db).every((row) => row.state === 'delivered'), true);
});

// --- the flag off restores today's drain --------------------------------------------------------

test('CTM_WAKE_BUDGET=0 writes the ride row due now, and the drain delivers and wakes as before', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: parkedSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions, env: { CTM_WAKE_BUDGET: '0' },
  });

  const id = await router.enqueue(rideReport(w));
  const row = eventRows(w.db).find((entry) => entry.id === id);
  assert.equal(row.next_retry_at_ms, row.created_at_ms, 'no hold with the flag off');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1);
  assert.equal(summary.gone, 0, 'the flag off never settles a ride row terminal');
  assert.equal(wakeCalls.length, 1, 'the wake happens for the row the drain claimed');
  assert.equal(calls.length, 0, 'and nothing is typed into the parked session yet');
});

// --- a ride row rides the target's next hook call -------------------------------------------

test('a ride row is handed to its target as a notice and settled delivered — no submit, no wake', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [LANE]: liveSession(LANE), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const rideId = await enqueueRideStall(router, w);
  assert.equal(rowFor(w.db, rideId).state, 'pending', 'written 24 h out, invisible to the ordinary drain');

  const result = await carrierFor(w, { now: clock.now }).rideNoticesFor(EM);

  assert.equal(result.count, 1);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0].text, /^Program info: /, 'one compact line, marked as information');
  assert.match(result.notices[0].text, /has shown no progress for 20 min/, 'the row\'s own fact, rendered');
  assert.equal(result.notices[0].receipt_id, null, 'a notice is not receipt-backed');
  const row = rowFor(w.db, rideId);
  assert.equal(row.state, 'delivered');
  assert.equal(row.delivered_at_ms, T0, 'stamped at the carrier\'s own clock');
  assert.equal(calls.length, 0, 'the carrier NEVER submits (it never starts a turn)');
  assert.equal(wakeCalls.length, 0, 'and it never wakes a session');
});

test('the carrier is inert for a target with nothing pending, and for an empty target', async () => {
  const w = world();
  const carrier = carrierFor(w);
  const empty = { count: 0, notices: [], overflow: 0 };

  assert.deepEqual(await carrier.rideNoticesFor(EM), empty);
  assert.deepEqual(await carrier.rideNoticesFor(''), empty);
  assert.deepEqual(await carrier.rideNoticesFor(), empty);
  assert.deepEqual(await carrier.rideNoticesFor(null), empty);
});

test('a PostToolUse hook answers the ride notice, and the NEXT call is empty', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  const rideId = await enqueueRideStall(router, w);
  configureIngress(dbModuleOf(w));

  const first = await sendHook('PostToolUse', { ctm_id: EM, hook_event_name: 'PostToolUse' }, hookResponse());

  const notices = noticesOf(first);
  assert.equal(notices.length, 1, 'one notice on the response the wrapper renders');
  assert.match(notices[0].text, /^Program info: watchdog: /);
  assert.equal(rowFor(w.db, rideId).state, 'delivered', 'handed over on the session\'s own call');

  const second = await sendHook('PostToolUse', { ctm_id: EM, hook_event_name: 'PostToolUse' }, hookResponse());
  assert.equal(second.body, '{}', 'nothing pending: the body is the pre-carrier empty object');
});

test('only the three events the hook wrapper renders are claimed', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  const rideId = await enqueueRideStall(router, w);
  configureIngress(dbModuleOf(w));

  // bin/claude-hook.js#formatHookOutput prints NOTHING for any other hook_event_name, so a row settled
  // here would be a silent loss: the carrier must not claim on this route.
  const res = await sendHook('start', { ctm_id: EM, hook_event_name: 'SessionStart' }, hookResponse());

  assert.equal(res.body, '{}');
  assert.equal(rowFor(w.db, rideId).state, 'pending', 'the row is still there for the call that renders');
  assert.equal(rowFor(w.db, rideId).lease_owner, null, 'and it was never even leased');
});

test('a UserPromptSubmit and a Stop are carriers too', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  const firstId = await enqueueRideStall(router, w);
  configureIngress(dbModuleOf(w));

  const prompted = await sendHook('start', { ctm_id: EM, hook_event_name: 'UserPromptSubmit' }, hookResponse());
  assert.match(noticesOf(prompted)[0].text, /^Program info: /);
  assert.equal(rowFor(w.db, firstId).state, 'delivered');

  const secondId = await enqueueRideStall(router, w);
  const stopped = await sendHook('stop', { ctm_id: EM, hook_event_name: 'Stop' }, hookResponse());
  assert.match(noticesOf(stopped)[0].text, /^Program info: /);
  assert.equal(rowFor(w.db, secondId).state, 'delivered');
});

// --- the carrier never steals a PUSH row ------------------------------------------------------------

test('a PUSH row for the same target is left exactly where it was', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  const pushId = await enqueuePushMessage(router, w);
  const rideId = await enqueueRideStall(router, w);
  const before = rowFor(w.db, pushId);

  const result = await carrierFor(w, { now: clock.now }).rideNoticesFor(EM);

  assert.equal(result.count, 1, 'only the ride row is the carrier\'s business');
  const push = rowFor(w.db, pushId);
  assert.equal(push.state, 'pending', 'the push row is untouched — the drain still owns it');
  assert.equal(push.next_retry_at_ms, before.next_retry_at_ms, 'its own retry clock is restored, not reset');
  assert.equal(push.last_error, before.last_error);
  assert.equal(push.lease_owner, null, 'and its lease is released');
  assert.equal(rowFor(w.db, rideId).state, 'delivered');
});

// --- the carrier CLAIMS only ride rows --------------------------------------------

test('a PUSH row keeps attempt_count, lease and next_retry_at_ms byte-identical across 5 hook calls', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  // A PUSH row of a kind the RIDE class ALSO uses — `lane.stage` rides as `reply/*` and pushes as
  // `person/*` — so a `kind`-only claim would lease it (and bump `attempt_count`) on every call. This
  // is the defect: PostToolUse fires per tool call, and the drain owns this row.
  const pushId = await router.enqueue({
    programId: w.programId, target: EM, kind: 'lane.stage',
    payload: { reason: 'person/review', lane: { slug: 'lane-one' } },
  });
  const before = rowFor(w.db, pushId);
  const fingerprint = (row) => ({
    state: row.state,
    attempt_count: row.attempt_count,
    lease_owner: row.lease_owner,
    lease_expires_at_ms: row.lease_expires_at_ms,
    next_retry_at_ms: row.next_retry_at_ms,
    last_error: row.last_error,
  });
  const pushBefore = fingerprint(before);
  assert.equal(pushBefore.state, 'pending');

  configureIngress(dbModuleOf(w));
  for (let call = 1; call <= 5; call += 1) {
    const rideId = await enqueueRideStall(router, w);
    const res = await sendHook('PostToolUse', { ctm_id: EM, hook_event_name: 'PostToolUse' }, hookResponse());

    assert.equal(noticesOf(res).length, 1, `call ${call}: the ride row still rides`);
    assert.equal(rowFor(w.db, rideId).state, 'delivered', `call ${call}: handed over`);
    assert.deepEqual(fingerprint(rowFor(w.db, pushId)), pushBefore, `call ${call}: the PUSH row was never touched`);
  }
});

test('the claim predicate IS the registry — every PRODUCERS key agrees with the SQL, row for row', () => {
  const { PRODUCERS, REASON_FIELDS, rideClaim } = require('../lib/program/delivery-class');
  const w = world();
  const expected = [];
  for (const [key, row] of Object.entries(PRODUCERS)) {
    const at = key.indexOf(':');
    const kind = at === -1 ? key : key.slice(0, at);
    const reason = at === -1 ? '' : key.slice(at + 1);
    // Rebuild the payload this key names, from the SAME field table `reasonOf` reads — a bare key has
    // none, a `kind:reason*` key a concrete value under the prefix.
    const payload = {};
    if (reason) payload[REASON_FIELDS[kind][0]] = reason.endsWith('*') ? `${reason.slice(0, -1)}example` : reason;
    const id = w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: EM, kind, payloadJson: JSON.stringify(payload),
      nextRetryAtMs: 0, createdAtMs: 0,
    }).id;
    // The carrier's own JS test is the expectation: the registry verdict, landing attentions carved out
    // (`isRideEvent`). The claim must lease exactly this set — no row more, none fewer.
    if (isRideEvent({ kind, payload })) expected.push(id);
    else if (row.verdict === 'ride') assert.equal(payload.source, 'landing', `${key} rides and is not the carve-out`);
  }

  const claimed = w.mutate('programEventClaimForTarget', {
    targetCtmSessionId: EM, leaseOwner: 'program-ride', leaseMs: 60_000, nowMs: T0, rideClaim: rideClaim(), limit: 1_000,
  });

  assert.deepEqual(claimed.map((event) => event.id), expected, 'the SQL claim and isRideEvent pick the same rows');
});

// --- a session that never calls again still expires at 24 h ----------------------------------

test('a ride row the session never collected is still settled ride_expired at 24 h', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [LANE]: parkedSession(LANE), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const rideId = await enqueueRideStall(router, w);
  // The session never calls: nothing collects the row, and the hold runs out.
  clock.advance(RIDE_HOLD_MS + 1);
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.gone, 1);
  assert.equal(summary.delivered, 0);
  const row = rowFor(w.db, rideId);
  assert.equal(row.state, 'target_gone');
  assert.equal(row.last_error, RIDE_EXPIRED, 'the verdict says why');
  assert.equal(calls.length, 0);
  assert.equal(wakeCalls.length, 0);
});

test('a collected ride row never expires — the 24 h hold only decides an UNCOLLECTED row', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [LANE]: parkedSession(LANE), [EM]: liveSession(EM) };
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  const rideId = await enqueueRideStall(router, w);
  await carrierFor(w, { now: clock.now }).rideNoticesFor(EM); // the target's own call, long before the hold
  clock.advance(RIDE_HOLD_MS + 1);
  const summary = await router.drainOnce({ owner: 'a' });

  assert.equal(summary.gone, 0, 'a delivered row is not re-settled');
  assert.equal(rowFor(w.db, rideId).state, 'delivered');
});

// --- bounded, oldest-first, and never twice ---------------------------------------------------

test(`the notice block is bounded at ${RIDE_NOTICE_MAX} rows, and the overflow is NAMED`, async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });

  const ids = [];
  for (let index = 0; index < RIDE_NOTICE_MAX + 2; index += 1) ids.push(await enqueueRideStall(router, w));
  const carrier = carrierFor(w, { now: clock.now });
  const result = await carrier.rideNoticesFor(EM);

  assert.equal(result.count, RIDE_NOTICE_MAX, 'at most RIDE_NOTICE_MAX rows ride one response');
  assert.equal(result.overflow, 2);
  assert.equal(result.notices.length, RIDE_NOTICE_MAX + 1, 'the rows, then ONE line naming the overflow');
  assert.match(result.notices[result.notices.length - 1].text, /^Program info: 2 more ride notice\(s\) wait for your next call\.$/);
  const total = result.notices.reduce((sum, notice) => sum + notice.text.length + 1, 0);
  assert.ok(total <= RIDE_NOTICE_TEXT_MAX, `the block stays inside the cap (${total} <= ${RIDE_NOTICE_TEXT_MAX})`);

  // Oldest-first, and every row crosses exactly once.
  assert.equal(ids.slice(0, RIDE_NOTICE_MAX).every((id) => rowFor(w.db, id).state === 'delivered'), true);
  assert.deepEqual(ids.slice(RIDE_NOTICE_MAX).map((id) => rowFor(w.db, id).state), ['pending', 'pending']);
  assert.equal(ids.slice(RIDE_NOTICE_MAX).every((id) => rowFor(w.db, id).last_error === 'ride_overflow'), true);

  // The overflow rides the target's NEXT call — and nothing is delivered twice.
  const second = await carrier.rideNoticesFor(EM);
  assert.equal(second.notices.length, 2);
  assert.equal(second.overflow, 0);
  assert.deepEqual(ids.slice(RIDE_NOTICE_MAX).map((id) => rowFor(w.db, id).state), ['delivered', 'delivered']);
  assert.deepEqual(await carrier.rideNoticesFor(EM), { count: 0, notices: [], overflow: 0 }, 'no row is delivered twice');
});

test('ONE oversized row is delivered whole (clipped to its own line cap), never dropped', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });

  const id = await router.enqueue({
    programId: w.programId, target: EM, kind: 'watchdog.alert',
    // A payload 40 kB wide: the row must still arrive, as one bounded line.
    payload: { type: 'stall', lane: { slug: 'lane-one' }, detail: 'x'.repeat(40_000) },
  });
  const result = await carrierFor(w, { now: clock.now }).rideNoticesFor(EM);

  assert.equal(result.count, 1);
  assert.equal(result.overflow, 0);
  assert.ok(result.notices[0].text.length <= 420, `one bounded line (${result.notices[0].text.length} chars)`);
  assert.equal(rowFor(w.db, id).state, 'delivered');
});

// --- the flag off makes the carrier inert ------------------------------------------------------

test('CTM_WAKE_BUDGET=0 leaves the carrier inert — the row is not even claimed', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) }, env: { CTM_WAKE_BUDGET: '0' },
  });
  // With the flag off the door writes the row due now, so the ordinary drain owns it.
  const id = await router.enqueue({
    programId: w.programId, target: EM, kind: 'watchdog.alert', payload: { type: 'stall', lane: { slug: 'lane-one' } },
  });
  const before = rowFor(w.db, id);

  const result = await carrierFor(w, { now: clock.now, env: { CTM_WAKE_BUDGET: '0' } }).rideNoticesFor(EM);

  assert.deepEqual(result, { count: 0, notices: [], overflow: 0 });
  const after = rowFor(w.db, id);
  assert.equal(after.state, 'pending');
  assert.equal(after.lease_owner, null, 'not even claimed');
  assert.equal(after.attempt_count, before.attempt_count, 'and not touched at all');
});

// --- the ledger's KNOWN fact is a RIDE --------------------------

const LEDGER_KNOWN = Object.freeze({
  reason: 'needs_em_known',
  lanes: [{ ticket_id: 'lane_1', slug: 'lane-one', needs_em: true, reason: 'unverified_ready', since: '2026-11-16T11:00:00.000Z' }],
});

test('the registry has one new key — program.ledger:needs_em_known rides — and no second rule', () => {
  const { verdictFor, keyFor, PRODUCERS, REASON_FIELDS } = require('../lib/program/delivery-class');

  assert.equal(verdictFor('program.ledger', { reason: 'needs_em_known' }), 'ride');
  assert.equal(keyFor('program.ledger', { reason: 'needs_em_known' }), 'program.ledger:needs_em_known');
  assert.equal(PRODUCERS['program.ledger:needs_em_known'].verdict, 'ride');
  assert.match(PRODUCERS['program.ledger:needs_em_known'].why, /already pushed/);
  // The reason field table is UNCHANGED: the delivery key is still `payload.reason`.
  assert.deepEqual(REASON_FIELDS['program.ledger'], ['reason']);
  // The two neighbours are untouched: a fresh fact pushes, a quiet tick rides.
  assert.equal(verdictFor('program.ledger', { reason: 'needs_em' }), 'push');
  assert.equal(verdictFor('program.ledger', { reason: 'quiet' }), 'ride');
  // …and the carrier agrees (it is the same registry): a known-fact row is a ride row.
  assert.equal(isRideEvent({ kind: 'program.ledger', payload: LEDGER_KNOWN }), true);
  assert.equal(isRideEvent({ kind: 'program.ledger', payload: { ...LEDGER_KNOWN, reason: 'needs_em' } }), false);
});

test('the door writes a needs_em_known row 24 h out; CTM_WAKE_BUDGET=0 writes it due now', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [w.laneSessionId]: liveSession(w.laneSessionId), [EM]: liveSession(EM) };
  const { router, calls, wakeCalls } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions });

  // The ledger tick targets the EM (its program's reader), with the known form of the fact.
  const id = await router.enqueue({ programId: w.programId, target: EM, kind: 'program.ledger', payload: LEDGER_KNOWN });
  const row = rowFor(w.db, id);
  assert.equal(row.next_retry_at_ms - row.created_at_ms, RIDE_HOLD_MS, 'a known fact is a ride: the 24 h hold');
  const summary = await router.drainOnce({ owner: 'a' });
  assert.deepEqual({ claimed: summary.claimed, delivered: summary.delivered }, { claimed: 0, delivered: 0 },
    'the ordinary drain never wakes the EM for a fact it already has');
  assert.equal(calls.length + wakeCalls.length, 0, 'no submit, no wake');
  // The EM still gets it on its own next program call (the carrier half of "info rides").
  const notices = await takeRideNotices({ store: w.store.mutate, nowMs: clock.now, env: {} }, { target: EM });
  assert.equal(notices.count, 1, 'the ride reaches its reader on the reader\'s own call');
  assert.match(notices.notices[0].text, /program ledger/);

  // The rollback: with the wake budget OFF the same fact is an ordinary push, due now — today's path.
  const off = world();
  const offClock = fakeClock();
  const offRouter = createEventRouter({
    store: off.mutate, db: off.db, now: offClock.now, env: { CTM_WAKE_BUDGET: '0' },
    sessionAlive: () => true, isIdle: () => true, submit: async () => ({ ok: true }),
  });
  const offId = await offRouter.enqueue({ programId: off.programId, target: EM, kind: 'program.ledger', payload: LEDGER_KNOWN });
  const offRow = rowFor(off.db, offId);
  assert.equal(offRow.next_retry_at_ms, offRow.created_at_ms, 'flag off: due now, exactly as the ordinary path');
  assert.equal(await takeRideNotices({ store: off.store.mutate, nowMs: offClock.now, env: { CTM_WAKE_BUDGET: '0' } }, { target: EM }).then((r) => r.count), 0,
    'and the carrier is inert — the drain owns the row');
});

// --- the classifier and the exported mechanism -------------------------------------------------------

test('isRideEvent is the registry\'s verdict, with the landing attention carved out', () => {
  assert.equal(isRideEvent({ kind: 'watchdog.alert', payload: { type: 'stall' } }), true);
  assert.equal(isRideEvent({ kind: 'ruling.changed', payload: {} }), true);
  assert.equal(isRideEvent({ kind: 'lane.message', payload: { text: 'x' } }), false);
  assert.equal(isRideEvent({ kind: 'lane.stage', payload: { reason: 'working' } }), false, 'a DROP is not a ride');
  // A LANDING attention is delivered by the landing gate to a LIVE target, so the ride
  // rule must not settle it here.
  assert.equal(isRideEvent({ kind: 'attention', payload: { source: 'landing', reason: 'outcome:landed' } }), false);
  assert.equal(isRideEvent(null), false);
  assert.equal(isRideEvent(undefined), false);
});

test('the dbModule factory is the production door, and a module with no store is refused', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({ db: w.db, mutate: w.mutate, clock, sessions: { [EM]: liveSession(EM) } });
  const rideId = await enqueueRideStall(router, w);

  const carrier = createRideCarrierForDbModule(dbModuleOf(w), { now: clock.now, env: {} });
  assert.equal(typeof carrier.rideNoticesFor, 'function');
  const result = await carrier.rideNoticesFor(EM);
  assert.equal(result.count, 1);
  assert.equal(rowFor(w.db, rideId).state, 'delivered');
  assert.deepEqual(await carrier.rideNoticesFor(EM), { count: 0, notices: [], overflow: 0 }, 'nothing left');

  // The module-scope mechanism is the same one the factory calls (a caller with its own store io).
  const io = { store: (op, args) => w.mutate(op, args), nowMs: () => T0 };
  assert.deepEqual(await takeRideNotices(io, { target: EM }), { count: 0, notices: [], overflow: 0 });
  assert.equal(createRideCarrierForDbModule(null), null);
});

// =====================================================================================================
// The lane-completion producer:
// the `lane.landing` producer. One EM-addressed row per (lane, job, terminal state) the lane's session
// landing view shows — the SAME view the sidebar chip renders — whether or not the TL reported.
// =====================================================================================================

/** A `workspaceTracking.landing` view as `landingForSession` (lib/landing/ctm-view.js) builds one. */
function landingView(jobId, state, extra = {}) {
  return {
    jobId, state, position: null, total: 0, eta_s: null, eta_p90_s: null, trainsAhead: null,
    conflictPreview: null, batch: null, gateExecution: null, radar: { max: null, with: [] }, ...extra,
  };
}

/** The `lane.landing` rows addressed to `target`, oldest first, with their payloads parsed. */
function laneLandingRows(db, target = EM) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'lane.landing' AND target_ctm_session_id = ? ORDER BY id ASC")
    .all(String(target))
    .map((row) => ({ row, payload: JSON.parse(row.payload_json) }));
}

/** One extra lane in program `programId`, live, with its own session id. */
function addLane(w, slug, sessionId, repoRoot = '/repo') {
  const ticketId = w.mutate('programLaneCreate', {
    programId: w.programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot, ctmSessionId: sessionId, createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  w.mutate('programMemberUpsert', {
    ctmSessionId: sessionId, programId: w.programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return ticketId;
}

test('a no-report lane whose view shows landed gets ONE EM row, pushed; re-sweep and restart add none', async () => {
  const w = world();
  const clock = fakeClock();
  const view = landingView('job-1', 'landed');
  const deps = {
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: (id) => (id === LANE ? view : null),
    readLandingJob: (jobId) => ({
      id: jobId, state: 'landed', verdict: 'ok', landedCommit: 'abc1234567',
      timestamps: { queued: '2026-11-05T00:00:00.000Z', landed: '2026-11-05T00:05:00.000Z' },
    }),
    landedFiles: async () => ({ docs: ['pkg/docs/x.html'], codeCount: 2 }),
  };
  const { router } = laneRouter(deps);

  const first = await router.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(first.length, 1, 'exactly one row for the one terminal job');
  const row = rowFor(w.db, first[0]);
  assert.equal(row.kind, 'lane.landing');
  assert.equal(row.target_ctm_session_id, EM, 'the program EM, never the lane');
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.ticket_id, w.ticketId);
  assert.equal(payload.slug, 'lane-one');
  assert.equal(payload.job_id, 'job-1');
  assert.equal(payload.state, 'landed');
  assert.equal(payload.commit, 'abc1234567');
  assert.equal(payload.reason, null);
  assert.deepEqual(payload.what, { docs: ['pkg/docs/x.html'], code_count: 2 });
  assert.equal(payload.last_report, null, 'no report was ever filed');
  assert.equal(payload.reported_since_submit, false);
  assert.equal(payload.source, 'landing_view', 'the payload names its one reader');

  assert.deepEqual(await router.sweepLaneLandingToEm({ programId: w.programId }), [], 'a re-sweep adds nothing');
  // A restart (a NEW router over the SAME db) re-sweeps and adds nothing.
  const restarted = laneRouter(deps).router;
  assert.deepEqual(await restarted.sweepLaneLandingToEm({ programId: w.programId }), [], 'the dedupe survives a restart');
  assert.equal(laneLandingRows(w.db).length, 1);
});

test('a lane whose waiting_on is NOT a landing job still reaches its EM from the view alone', async () => {
  const w = world();
  const clock = fakeClock();
  // waiting_on deliberately left NULL-ish: the row must come from the VIEW, never from waiting_on.
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-9', 'landed'),
  });
  const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(ids.length, 1);
  assert.equal(JSON.parse(rowFor(w.db, ids[0]).payload_json).job_id, 'job-9');
});

test('failed / blocked / canceled each produce a row; parked_conflict produces none', async () => {
  for (const [state, reason] of [['failed', 'gate-red'], ['blocked', 'conflict'], ['canceled', 'superseded']]) {
    const w = world();
    const clock = fakeClock();
    const { router } = laneRouter({
      db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
      laneLandingView: () => landingView(`job-${state}`, state),
      readLandingJob: () => ({ id: `job-${state}`, state, reason, landedCommit: null, timestamps: { queued: null } }),
    });
    const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
    assert.equal(ids.length, 1, `${state} is terminal and reaches the EM`);
    const payload = JSON.parse(rowFor(w.db, ids[0]).payload_json);
    assert.equal(payload.state, state);
    assert.equal(payload.reason, reason);
  }

  // parked_conflict is RESUMABLE, not an answer: no row.
  const w = world();
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-parked', 'parked_conflict'),
  });
  assert.deepEqual(await router.sweepLaneLandingToEm({ programId: w.programId }), []);
  assert.equal(laneLandingRows(w.db).length, 0);
});

test('reported_since_submit is true only for a report at/after the job queued, and last_report carries state/at/summary', async () => {
  const w = world();
  const clock = fakeClock();
  w.mutate('programReportAppend', {
    ticketId: w.ticketId, ctmSessionId: LANE, state: 'ready', summary: 'design doc committed, gate green',
    at: '2026-11-05T00:06:00.000Z',
  });
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
    readLandingJob: () => ({ id: 'job-1', state: 'landed', landedCommit: 'abc1234567', timestamps: { queued: '2026-11-05T00:00:00.000Z' } }),
  });
  const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
  const payload = JSON.parse(rowFor(w.db, ids[0]).payload_json);
  assert.equal(payload.reported_since_submit, true, 'the report is after the queue time');
  assert.equal(payload.last_report.state, 'ready');
  assert.equal(payload.last_report.at, '2026-11-05T00:06:00.000Z');
  assert.equal(payload.last_report.summary, 'design doc committed, gate green');

  // A report written BEFORE the queue time does not count as "since it submitted".
  const w2 = world();
  w2.mutate('programReportAppend', {
    ticketId: w2.ticketId, ctmSessionId: LANE, state: 'progress', summary: 'still going', at: '2026-11-04T23:00:00.000Z',
  });
  const { router: router2 } = laneRouter({
    db: w2.db, mutate: w2.mutate, clock: fakeClock(), sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
    readLandingJob: () => ({ id: 'job-1', state: 'landed', landedCommit: null, timestamps: { queued: '2026-11-05T00:00:00.000Z' } }),
  });
  const ids2 = await router2.sweepLaneLandingToEm({ programId: w2.programId });
  const payload2 = JSON.parse(rowFor(w2.db, ids2[0]).payload_json);
  assert.equal(payload2.reported_since_submit, false);
  assert.equal(payload2.last_report.state, 'progress');
});

test('the chip text and the row come from ONE fixture view; waiting_on/reports never move the job', async () => {
  // ONE `land status --json`-shaped fixture. A terminal job not in `queue.order` has no position.
  const status = {
    target: 'main', runner: null, queue: { order: [] },
    jobs: [{
      id: '01AAAAAAAAAAAAAAAAAAAAAAAA', branch: 'lane-one-branch', state: 'landed', landedCommit: 'abc1234567',
      timestamps: { queued: '2026-11-30T00:00:00.000Z', landed: '2026-11-30T00:05:00.000Z' },
    }],
    radar: { pairs: [] },
  };
  const view = landingForSession(status, {
    sessionId: LANE, branch: 'lane-one-branch', sessionsByBranch: { 'lane-one-branch': [LANE] },
    now: Date.parse('2026-11-30T00:10:00.000Z'),
  });
  assert.equal(landingQueueText(view), '⇡landed', 'the chip the owner sees');

  const w = world();
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: (id) => (id === LANE ? view : null),
    readLandingJob: (jobId) => ({ id: jobId, state: 'landed', landedCommit: view ? 'abc1234567' : null, timestamps: { queued: '2026-11-30T00:00:00.000Z' } }),
  });
  const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
  const payload = JSON.parse(rowFor(w.db, ids[0]).payload_json);
  assert.equal(payload.job_id, view.jobId, 'the row names the view\'s job');
  assert.equal(payload.state, view.state, 'and the view\'s state');
  assert.equal(payload.source, 'landing_view');

  // Second case: a DIFFERENT lane record — an explicit waiting_on and a report — differs only in what it
  // is allowed to differ in. If the job were re-derived from waiting_on/reports, the identity would move.
  const w2 = world({ waitingOn: { kind: 'worker', id: 'w-1' } });
  w2.mutate('programReportAppend', {
    ticketId: w2.ticketId, ctmSessionId: LANE, state: 'progress', summary: 'a report the view must ignore', at: '2026-11-30T00:02:00.000Z',
  });
  const { router: router2 } = laneRouter({
    db: w2.db, mutate: w2.mutate, clock: fakeClock(), sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: (id) => (id === LANE ? view : null),
    readLandingJob: (jobId) => ({ id: jobId, state: 'landed', landedCommit: 'abc1234567', timestamps: { queued: '2026-11-30T00:00:00.000Z' } }),
  });
  const ids2 = await router2.sweepLaneLandingToEm({ programId: w2.programId });
  const payload2 = JSON.parse(rowFor(w2.db, ids2[0]).payload_json);
  assert.equal(payload2.job_id, payload.job_id, 'waiting_on/reports do not move the job id');
  assert.equal(payload2.state, payload.state);
  assert.equal(payload2.source, payload.source);
  assert.equal(payload2.last_report.state, 'progress', 'the report is enrichment only — it never re-derives the job');
});

test('CTM_LANE_LANDING_EM=0 sweeps nothing, and the drain is byte-for-byte the flag-on drain', async () => {
  const w = world();
  const clock = fakeClock();
  const common = {
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
  };
  const { router: off } = laneRouter({ ...common, env: { CTM_LANE_LANDING_EM: '0' } });
  assert.deepEqual(await off.sweepLaneLandingToEm({ programId: w.programId }), []);
  assert.equal(laneLandingRows(w.db).length, 0, 'the flag off means no row at all');

  // Nothing else changes: the same ride/push rows behave exactly as before with the flag off.
  const { router: on } = laneRouter({ ...common, env: {} });
  const sweepIds = await on.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(sweepIds.length, 1, 'the source default is ON');
  const summary = await on.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1, 'the one row is delivered by the ordinary drain');
  assert.equal(laneLandingRows(w.db)[0].row.state, 'delivered');
});

test('20 lanes of one train land → exactly 20 EM rows, delivered in ONE drain batch with ONE submit', async () => {
  const w = world();
  const clock = fakeClock();
  const sessions = { [LANE]: liveSession(LANE), [EM]: liveSession(EM) };
  const views = {};
  for (let i = 2; i <= 20; i += 1) {
    const sessionId = `sess-tl-${i}`;
    addLane(w, `lane-${i}`, sessionId);
    sessions[sessionId] = liveSession(sessionId);
    views[sessionId] = landingView(`job-${i}`, 'landed');
  }
  views[LANE] = landingView('job-1', 'landed');
  const { router, calls, wakeCalls } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions,
    laneLandingView: (id) => views[String(id)] || null,
    readLandingJob: (jobId) => ({ id: jobId, state: 'landed', landedCommit: null, timestamps: { queued: null } }),
  });

  const swept = await router.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(swept.length, 20, 'one row per landed lane');
  assert.equal(new Set(laneLandingRows(w.db).map((r) => r.payload.job_id)).size, 20, 'each row names its own job');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(calls.length, 1, 'ONE submit carries the whole train (the whole-queue claim)');
  assert.equal(calls[0].sessionId, EM);
  // A live idle EM is typed into, not woken — the one submit IS the one wake. A burst must not add a
  // second path (and must not exceed the wake budget): exactly one delivery, exactly zero park-wakes.
  assert.equal(wakeCalls.length, 0, 'no second wake path for a live idle EM');
  assert.equal(summary.delivered, 20, 'every row travelled in that one batch');
  for (let i = 1; i <= 20; i += 1) {
    assert.match(calls[0].text, new RegExp(`landed job job-${i}\\b`), `line for job-${i}`);
  }
});

test('an ENDED lane, and a lane with no session, produce no row even with a landed view', async () => {
  const w = world();
  const clock = fakeClock();
  // End the lane the way the store does; the same session id keeps a landed view available below.
  w.mutate('programLaneUpdate', { ticketId: w.ticketId, endedJson: JSON.stringify({ reason: 'done' }), updatedAt: '2026-11-05T01:00:00.000Z' });
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
  });
  assert.deepEqual(await router.sweepLaneLandingToEm({ programId: w.programId }), [], 'an ended lane is not a walk target');

  // A lane with no session has no view to read at all.
  const w2 = world();
  w2.mutate('programLaneRebind', { ticketId: w2.ticketId, expectedCtmSessionId: LANE, ctmSessionId: null });
  const { router: router2 } = laneRouter({
    db: w2.db, mutate: w2.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
  });
  assert.deepEqual(await router2.sweepLaneLandingToEm({ programId: w2.programId }), [], 'no session, no view, no row');
});

test('a landed-files failure still enqueues the row, with what:null, and never throws', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
    readLandingJob: () => ({ id: 'job-1', state: 'landed', landedCommit: 'deadbeef123', timestamps: { queued: null } }),
    landedFiles: async () => { throw new Error('git exploded'); },
  });
  const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(ids.length, 1, 'the row goes out regardless');
  const payload = JSON.parse(rowFor(w.db, ids[0]).payload_json);
  assert.equal(payload.what, null, 'the absence is REPORTED as null, never a dropped row');
  assert.equal(payload.commit, 'deadbeef123', 'the commit still renders');
});

test('an unreadable landing job file only drops the enrichment — the view still decides', async () => {
  const w = world();
  const clock = fakeClock();
  const { router } = laneRouter({
    db: w.db, mutate: w.mutate, clock, sessions: { [LANE]: liveSession(LANE), [EM]: liveSession(EM) },
    laneLandingView: () => landingView('job-1', 'landed'),
    readLandingJob: () => { throw new Error('torn job file'); },
    landedFiles: async () => ({ docs: [], codeCount: 0 }),
  });
  const ids = await router.sweepLaneLandingToEm({ programId: w.programId });
  assert.equal(ids.length, 1);
  const payload = JSON.parse(rowFor(w.db, ids[0]).payload_json);
  assert.equal(payload.job_id, 'job-1', 'the view\'s job id survives a job-file fault');
  assert.equal(payload.state, 'landed');
  assert.equal(payload.commit, null);
});

// =====================================================================================================
// The
// `user_driving` hold is a TYPING rule. A row to a Claude session with a LIVE inbox watcher is
// delivered through the inbox (which shows a system notice and splices no draft) even while the owner
// has a draft open; only a delivery that would TYPE is held. `owner_hold` still holds EVERY transport.
// =====================================================================================================

// A temp state dir per test (never ~/.memda); the lock body is written as lib/session-inbox-watch.js
// writes it, so the REAL transport predicate (inboxWatchLive) is exercised, not a mock of it.
const TEMP_DIRS = [];
function tempStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-state-'));
  TEMP_DIRS.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});
function writeLiveLock(stateDir, sessionId, deadlineAtMs = Date.now() + 60_000) {
  const file = inboxWatch.lockPathFor(stateDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, pid: process.pid, started_at_ms: 0, deadline_at_ms: deadlineAtMs }), { mode: 0o600 });
}
// A `S` double for createLocalSubmit/createDraftDeliverable: a sessions map and the PTY spy the
// transport would type through (`_sendRemoteTerminalSubmission`).
function submitServer(sessions, pty) {
  return {
    getSession: (id) => sessions[String(id)] || null,
    detectAgentType: (cmd) => (/codex/.test(String(cmd || '')) ? 'codex' : (/claude/.test(String(cmd || '')) ? 'claude' : '')),
    normalizeAgentType: (v) => v,
    remoteSessionsApi: {
      _sendRemoteTerminalSubmission(_auth, sessionId, text, opts) { pty.push({ sessionId, text, opts }); return { ok: true }; },
    },
  };
}
const CLAUDE_SESSION = { ctmSessionId: EM, agentType: 'claude', cmd: 'claude --resume' };

test('draft open + a LIVE inbox → delivered via the inbox, 0 PTY submits', async () => {
  const w = world();
  const stateDir = tempStateDir();
  writeLiveLock(stateDir, EM);
  const pty = [];
  // Capture the transport's own answer (`deliveredVia:'inbox-watch'`) as well as the call.
  let answer = null;
  const transport = createLocalSubmit(submitServer({ [EM]: CLAUDE_SESSION }, pty), { stateDir });
  const submit = async (args) => { answer = await transport(args); return answer; };
  const { router, calls } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
    draftDeliverable: async () => true,   // the drain's own check says the inbox is live
    ownerGate: { draftOpen: () => true }, // ...and the owner has an unsent draft open
    submit,
  });
  const id = await router.enqueue(pushMessage(w, EM));
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1, 'the row was delivered');
  assert.equal(rowFor(w.db, id).state, 'delivered');
  assert.equal(calls.length, 1, 'exactly one transport call');
  assert.equal(calls[0].noTyping, true, 'the drain forbade typing over the draft');
  assert.equal(answer.deliveredVia, 'inbox-watch', 'delivered via the inbox watcher');
  assert.equal(pty.length, 0, 'the PTY was NEVER typed into');
  const raw = fs.readFileSync(inboxWatch.inboxPathFor(stateDir, EM), 'utf8');
  assert.match(raw, /run the gate/, 'the fact reached the inbox instead');
});

test('draft open + the inbox NOT live → held pending/user_driving, 0 submits', async () => {
  const w = world();
  const pty = [];
  const submit = createLocalSubmit(submitServer({ [EM]: CLAUDE_SESSION }, pty), { stateDir: tempStateDir() });
  const { router, calls } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
    draftDeliverable: async () => false,  // no live watcher → the hold cannot be bypassed
    ownerGate: { draftOpen: () => true },
    submit,
  });
  const id = await router.enqueue(pushMessage(w, EM));
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1);
  const row = rowFor(w.db, id);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'user_driving');
  assert.equal(calls.length, 0, 'the gate held BEFORE any transport was chosen');
  assert.equal(pty.length, 0, 'nothing was typed');
});

test('the watcher dies between the draft check and the submit → pending/user_driving, never typed', async () => {
  const w = world();
  const pty = [];
  // NO lock written: the transport finds the watcher gone at submit time.
  const submit = createLocalSubmit(submitServer({ [EM]: CLAUDE_SESSION }, pty), { stateDir: tempStateDir() });
  const { router, calls } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
    draftDeliverable: async () => true,   // the drain's check said live...
    ownerGate: { draftOpen: () => true },
    submit,                               // ...but the inbox is not live when the submit runs
  });
  const id = await router.enqueue(pushMessage(w, EM));
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1, 'the row went back to pending');
  const row = rowFor(w.db, id);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'user_driving', 'the code is user_driving, never a typing fallback');
  assert.equal(calls.length, 1, 'the transport was asked exactly once');
  assert.equal(calls[0].noTyping, true);
  assert.equal(pty.length, 0, 'the PTY was NEVER typed into');
});

test('owner_hold holds EVERY transport, even a live inbox', async () => {
  const w = world();
  const stateDir = tempStateDir();
  writeLiveLock(stateDir, EM);
  const pty = [];
  const submit = createLocalSubmit(submitServer({ [EM]: CLAUDE_SESSION }, pty), { stateDir });
  const { router, calls } = laneRouter({
    db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
    draftDeliverable: async () => true,
    ownerGate: { ownerHoldOf: () => ({ at: T0, client: 'browser', kind: 'interrupt', heldCount: 0 }), draftOpen: () => true },
    submit,
  });
  const id = await router.enqueue(pushMessage(w, EM));
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1);
  assert.equal(rowFor(w.db, id).last_error, 'owner_hold', 'owner_hold still wins over the inbox');
  assert.equal(calls.length, 0, 'no transport of any kind was called');
  assert.equal(pty.length, 0);
  assert.equal(fs.existsSync(inboxWatch.inboxPathFor(stateDir, EM)), false, 'not even the inbox was written');
});

test('createDraftDeliverable is true ONLY for a Claude target with a live inbox, flag on', async () => {
  const stateDir = tempStateDir();
  const prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = stateDir; // getDataDir() reads this at call time (the same root the transport uses)
  try {
    writeLiveLock(stateDir, EM);
    const S = submitServer({ [EM]: CLAUDE_SESSION, 'sess-codex': { ctmSessionId: 'sess-codex', agentType: 'codex', cmd: 'codex' } }, []);
    const probe = createDraftDeliverable(S);
    assert.equal(await probe(EM), true, 'claude + live lock + flag on');
    assert.equal(await probe('sess-codex'), false, 'Codex has no inbox transport (residual 2)');
    assert.equal(await probe('nobody'), false, 'no session → no inbox');
    fs.rmSync(inboxWatch.lockPathFor(stateDir, EM));
    assert.equal(await probe(EM), false, 'no live lock → the hold stands');
    writeLiveLock(stateDir, EM);
    process.env.CTM_LANE_LANDING_EM = '0';
    assert.equal(await probe(EM), false, 'flag off → today\'s behaviour');
    delete process.env.CTM_LANE_LANDING_EM;
    process.env.CTM_WAKE_BUDGET = '0';
    assert.equal(await probe(EM), false, 'wake budget off → no inbox transport');
    delete process.env.CTM_WAKE_BUDGET;
  } finally {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDataDir;
    if (process.env.CTM_LANE_LANDING_EM !== undefined) delete process.env.CTM_LANE_LANDING_EM;
    if (process.env.CTM_WAKE_BUDGET !== undefined) delete process.env.CTM_WAKE_BUDGET;
  }
});

test('CTM_LANE_LANDING_EM=0 restores the user_driving hold even with a live inbox', async () => {
  const w = world();
  const stateDir = tempStateDir();
  writeLiveLock(stateDir, EM);
  const pty = [];
  const S = submitServer({ [EM]: CLAUDE_SESSION }, pty);
  const prevDataDir = process.env.CTM_DATA_DIR;
  const prevFlag = process.env.CTM_LANE_LANDING_EM;
  process.env.CTM_DATA_DIR = stateDir;
  process.env.CTM_LANE_LANDING_EM = '0';
  try {
    const { router, calls } = laneRouter({
      db: w.db, mutate: w.mutate, clock: fakeClock(), sessions: { [EM]: liveSession(EM) },
      draftDeliverable: createDraftDeliverable(S), // the REAL reader, with the flag off
      ownerGate: { draftOpen: () => true },
      submit: createLocalSubmit(S, { stateDir }),
    });
    const id = await router.enqueue(pushMessage(w, EM));
    const summary = await router.drainOnce({ owner: 'a' });
    assert.equal(summary.pending, 1);
    assert.equal(rowFor(w.db, id).last_error, 'user_driving', 'flag off → the hold is unchanged');
    assert.equal(calls.length, 0, 'no transport was chosen');
    assert.equal(pty.length, 0);
  } finally {
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
    if (prevFlag === undefined) delete process.env.CTM_LANE_LANDING_EM; else process.env.CTM_LANE_LANDING_EM = prevFlag;
  }
});

test('with noTyping, an inbox append that THROWS is a user_driving refusal, never a PTY fallback', async () => {
  const stateDir = tempStateDir();
  writeLiveLock(stateDir, EM);
  // A directory at the inbox path makes appendInbox throw (EISDIR) → the refusal path.
  fs.mkdirSync(inboxWatch.inboxPathFor(stateDir, EM), { recursive: true });
  const pty = [];
  const S = submitServer({ [EM]: CLAUDE_SESSION }, pty);
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: EM, text: 'x', clientMessageId: 'events-wake-2', noTyping: true });
  assert.deepEqual(answer, { ok: false, code: 'user_driving' }, 'a failed append is a refusal, never a typed prompt');
  assert.equal(pty.length, 0, '_sendRemoteTerminalSubmission was NEVER called');

  // Control: the SAME fault with noTyping:false keeps today's PTY fallback.
  const pty2 = [];
  const S2 = submitServer({ [EM]: CLAUDE_SESSION }, pty2);
  const answer2 = await createLocalSubmit(S2, { stateDir })({ sessionId: EM, text: 'x', clientMessageId: 'events-wake-1' });
  assert.deepEqual(answer2, { ok: true }, 'without noTyping the append fault still falls back to the PTY');
  assert.equal(pty2.length, 1);
});

test('with noTyping and no live watcher, the transport refuses without typing', async () => {
  const stateDir = tempStateDir(); // no lock at all
  const pty = [];
  const S = submitServer({ [EM]: CLAUDE_SESSION }, pty);
  const answer = await createLocalSubmit(S, { stateDir })({ sessionId: EM, text: 'x', clientMessageId: 'events-wake-2c', noTyping: true });
  assert.deepEqual(answer, { ok: false, code: 'user_driving' });
  assert.equal(pty.length, 0);
});
