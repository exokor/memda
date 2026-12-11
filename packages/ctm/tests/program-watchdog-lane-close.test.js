'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/lane-close.js ../lib/program/stage.js ../lib/program/events-render.js ../lib/program/store-read.js ../lib/program/delivery-class.js ../lib/program/program-ops.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// The idle-close rule:
//
//   * an ended LOCAL lane, live, ended 11 min ago, no `keep_session` → exactly one
//     `closeLaneSession(lane, {closeLaneRuntime}, {mode:'auto'})`
//   * ended 5 min ago / `keep_session:true` / a remote lane → no call
//   * the per-tick budget and the anti-flap retry, driven on a fake clock: 5 eligible lanes →
//     2, 2, 1 closes over three ticks; a lane whose close came back `deferred` waits
//     LANE_CLOSE_RETRY_MS
//   * one `idle_done` alert per idle episode for a live, local, stage-`idle` lane with nothing
//     pending — and a second one only after the activity stamp moves forward again
//   * the same lane with a wait, an open question or an in-flight landing job → no alert
//   * the rendered `idle_done` sentence names memda_program_lane_end and memda_program_lane_resume
//
// A later change moved the close rule on, and the second half of this file pins the moved rule:
//
//   * one tick with 5 ended parked PLACEHOLDERS + 3 ended LIVE lanes past grace closes 5 + 2; the
//     third live lane closes on the next tick; a placeholder never draws on the per-tick budget
//   * a `keep_session:true` lane is left alone at +59 min and closed at +61 min
//   * a lane that is parked/deferred is closed NOW (it holds no process); one that is `absent` is
//     not touched (nothing is left to close)
//   * `ended_json.close` is rewritten only when the outcome changed
//   * the load meta-test: 72 ended placeholders + 7 ended live lanes → every placeholder closes
//     on tick 1, the live ones drain at ≤ LANE_CLOSE_MAX_PER_TICK a tick, done in 4 ticks
//
// A further change adds the READY-OPEN nudge, and the third block below pins it:
//
//   * `readyOpenStep`: a lane whose newest report is `ready` 16 min old with no delivered
//     lane.message since → exactly one alert; a second tick → none; a new `ready` report → one
//     more; `waiting_on` set, a landing job in flight, an ended lane or a remote lane → none; a
//     lane.message delivered AFTER the report → none (one delivered BEFORE it is not "since")
//   * the rendered `lane_ready_open` line names the lane, the report time and both choices
//
// A later change (an owner decision) amends that nudge into an AUTO-CLOSE, and the fourth block
// below pins it:
//
//   * a lane ready 31 min with no question / message / wait / in-flight job is ENDED
//     `completed` / `ready_auto_close` / `by:'ctm'`, and the ordinary follow-through `closeStep`
//     closes its session on a later tick
//   * an open ledger question, a `lane.message` delivered after the report, a `waiting_on`, an
//     in-flight landing job, `keep_session:true`, a remote lane and an UNKNOWN message answer each
//     prevent the end — and write nothing
//   * the auto-close produces no alert and no program event (no EM wake); a lane still
//     inside the window is nudged exactly as before
//   * `program_lane_resume` of the auto-closed lane relaunches the SAME session id with history
//
// Tier: unit. The watchdog is driven through its real entry point (`createWatchdog#tickOnce`) over an
// in-memory better-sqlite3 handle and the real program store, with a fake clock, fake activity reader,
// fake liveness/status readers and a fake alert sink. No port, no child process, no process.env write,
// no require('../db'), and no real `parkSession` anywhere — the close primitive is a recording stub.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { createWatchdog, createLaneCloseSteps, laneReadyCloseEnabled } = require('../lib/program/watchdog');
const { laneResume } = require('../lib/program/program-ops');
const { eventLine, LINE_BODY_MAX } = require('../lib/program/events-render');
const { verdictFor } = require('../lib/program/delivery-class');
const { getLane, latestReports } = require('../lib/program/store-read');
const {
  LANE_CLOSE_GRACE_MS, LANE_CLOSE_RETRY_MS, LANE_CLOSE_MAX_PER_TICK, LANE_IDLE_NUDGE_MS, LANE_KEEP_MAX_MS,
  LANE_READY_NUDGE_MS, LANE_READY_CLOSE_MS,
} = require('../lib/program/lane-close');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-14T12:00:00.000Z');
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

/** The in-memory handle and the real program store: one `db` can hold several programs. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  return { db, store, mutate };
}

/** One active program on that handle — `activeProgramIds()` (the tick's own reader) finds them all. */
function addProgram(w, programSlug) {
  return w.mutate('programCreate', {
    slug: programSlug, title: programSlug, emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
}

/**
 * One lane row, written with the REAL store — so the watchdog reads exactly what production writes,
 * `ended_json` included (`programLaneUpdate {endedJson}` is the same writer `laneEnd` uses).
 */
function addLane(w, programId, { slug, ctmSessionId = `sess-${slug}`, machineId, ended = null, waitingOn = null }) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId,
    machineId: machineId === undefined ? undefined : machineId,
    waitingOnJson: waitingOn === undefined ? undefined : waitingOn,
    createdAt: iso(T0),
  }).ticket_id;
  w.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0) });
  // `programLaneUpdate` stores the value it is GIVEN (`String(...)`), and every producer in the tree
  // passes JSON text (`program-ops.js#laneEnd`), so the fixture does the same.
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

/** An ended lane's record, exactly as `laneEnd` writes it (`program-ops.js`). */
function endedRecord({ at = T0, keepSession = false } = {}) {
  const ended = { at: iso(at), by: 'em', outcome: 'delivered' };
  if (keepSession) ended.keep_session = true;
  return ended;
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  clock.advance = (ms) => { clock.t += ms; return clock.t; };
  return clock;
}

function makeRouter() {
  const alerts = [];
  return {
    alerts,
    onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; },
  };
}

/** A watchdog over the given parts; every platform fact is a fake, and nothing is wired by default. */
function makeWatchdog(parts = {}) {
  const router = parts.router || makeRouter();
  const watchdog = createWatchdog({
    db: parts.db,
    store: (op, args) => parts.store.mutate(op, args),
    router,
    now: parts.clock ? parts.clock.now : undefined,
    lastActivityAt: parts.lastActivityAt,
    readLandingJob: parts.readLandingJob || null,
    // The second half of "in flight"; absent (the default here) keeps the earlier
    // state-only answer, which is what every test above pins.
    readRunnerAlive: parts.readRunnerAlive || null,
    closeLaneSession: parts.closeLaneSession || null,
    closeLaneRuntime: parts.closeLaneRuntime || null,
    laneLiveness: parts.laneLiveness || null,
    sessionStatusFor: parts.sessionStatusFor || null,
    lifecycleConfig: parts.lifecycleConfig || null,
  });
  return { watchdog, router, alerts: router.alerts };
}

/** Capture console.info for one call (the one line per close attempt), without leaking the patch. */
async function captureInfo(fn) {
  const lines = [];
  const original = console.info;
  console.info = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), lines };
  } finally {
    console.info = original;
  }
}

const LIVE = () => ({ state: 'live' });

// --- who the follow-through closes ---------------------------------------------------

test('an ended local lane, still live and 11 min old, is closed once through the automatic gate', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-one', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const closeLaneRuntime = async (id, opts) => { calls.push({ id, opts }); return { state: 'closed' }; };
  const closeLaneSession = async (lane, deps, opts) => { calls.push({ lane, deps, opts }); return { state: 'closed' }; };
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, closeLaneSession, closeLaneRuntime, laneLiveness: LIVE, sessionStatusFor: () => null,
  });

  await watchdog.tickOnce();

  const attempts = calls.filter((call) => call.lane);
  assert.equal(attempts.length, 1, 'exactly one close attempt');
  assert.equal(attempts[0].lane.ticketId, ticketId);
  assert.equal(attempts[0].opts.mode, 'auto', 'the follow-through is an AUTOMATIC close');
  assert.equal(attempts[0].deps.closeLaneRuntime, closeLaneRuntime, 'the ONE runtime closer rides the call');
  assert.equal(typeof attempts[0].opts.now, 'number', 'and the tick clock is handed to the gate');
  // The grace still gates eligibility: a lane ended 5 min ago is not a target.
  assert.equal(LANE_CLOSE_GRACE_MS, 600_000);
});

test('the attempt is logged once, naming the ticket and the resulting state', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-one', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'deferred', blockers: ['running'] }),
    closeLaneSession: async () => ({ state: 'deferred', blockers: ['running'] }),
  });

  const { lines } = await captureInfo(() => watchdog.tickOnce());

  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(ticketId));
  assert.match(lines[0], /deferred/);
});

test('an end inside the grace, a kept session and a remote lane are all left alone', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const insideGrace = addLane(w, programId, { slug: 'too-new', ctmSessionId: 'sess-new', ended: endedRecord({ at: T0 + 6 * MIN }) });
  const kept = addLane(w, programId, { slug: 'kept', ctmSessionId: 'sess-kept', ended: endedRecord({ at: T0, keepSession: true }) });
  const remote = addLane(w, programId, { slug: 'remote', ctmSessionId: 'sess-remote', machineId: 'box-1', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'closed' }; },
  });

  await watchdog.tickOnce();

  assert.deepEqual(calls, [], 'nothing eligible');
  // …and the three lanes are still exactly where they were (the tick only ever reads them).
  const rows = w.db.prepare('SELECT ticket_id, ended_json FROM program_lanes').all();
  assert.equal(rows.length, 3);
  for (const id of [insideGrace, kept, remote]) {
    assert.ok(rows.some((row) => row.ticket_id === id && row.ended_json), 'the ended record is untouched');
  }
});

test('a parked or deferred lane is closed NOW — a placeholder holds no process', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const parked = addLane(w, programId, { slug: 'parked', ctmSessionId: 'sess-parked', ended: endedRecord({ at: T0 }) });
  const deferred = addLane(w, programId, { slug: 'deferred', ctmSessionId: 'sess-deferred', ended: endedRecord({ at: T0 }) });
  // Ended one millisecond ago — the grace is for LIVE sessions only, so this is eligible too.
  const justEnded = addLane(w, programId, { slug: 'just-ended', ctmSessionId: 'sess-just', ended: endedRecord({ at: T0 + 11 * MIN - 1 }) });
  const states = { 'sess-parked': 'parked', 'sess-deferred': 'deferred', 'sess-just': 'parked' };
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock,
    laneLiveness: (id) => ({ state: states[id] || 'absent' }),
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => {
      calls.push(lane.ticketId);
      states[lane.ctmSessionId] = 'absent'; // the real close takes the session out of the map
      return { state: 'closed' };
    },
  });

  await watchdog.tickOnce();

  assert.deepEqual(calls.sort(), [deferred, justEnded, parked].sort(),
    'a parked/deferred session is closed at once, the grace included');
});

test('an ABSENT lane is left alone — there is nothing left to close', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'gone', ctmSessionId: 'sess-gone', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: () => ({ state: 'absent' }),
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'already_closed' }; },
  });

  await watchdog.tickOnce();

  assert.deepEqual(calls, [], 'a session that is already gone is not a close target');
});

// --- the moved follow-through rules ------------------------------------------------

test('5 ended placeholders and 3 ended live lanes close 5 + 2 in one tick; the third waits a tick', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // `states` is the fake runtime session map: the liveness reader classifies it, and a real close takes
  // the session out of it (so the next tick reads `absent`, exactly as production does).
  const states = {};
  const placeholders = [];
  for (let i = 0; i < 5; i += 1) {
    const ctmSessionId = `sess-ph-${i}`;
    placeholders.push(addLane(w, programId, { slug: `ph-${i}`, ctmSessionId, ended: endedRecord({ at: T0 }) }));
    states[ctmSessionId] = 'parked';
  }
  const live = [];
  for (let i = 0; i < 3; i += 1) {
    const ctmSessionId = `sess-live-${i}`;
    live.push(addLane(w, programId, { slug: `live-${i}`, ctmSessionId, ended: endedRecord({ at: T0 }) }));
    states[ctmSessionId] = 'live';
  }
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock,
    laneLiveness: (id) => ({ state: states[id] || 'absent' }),
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => {
      calls.push(lane.ticketId);
      states[lane.ctmSessionId] = 'absent';
      return { state: 'closed' };
    },
  });

  await watchdog.tickOnce();
  assert.equal(calls.length, 7, '5 placeholders + the 2-lane budget');
  for (const ticketId of placeholders) assert.ok(calls.includes(ticketId), `placeholder ${ticketId} closed on tick 1`);
  assert.equal(calls.filter((id) => live.includes(id)).length, 2, 'at most LANE_CLOSE_MAX_PER_TICK live closes');

  // …and the third live lane is closed on the NEXT tick, with no 10 min anti-flap wait: it was never
  // attempted, so nothing stamped it (only an ATTEMPT waits out LANE_CLOSE_RETRY_MS).
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(calls.length, 8, 'the third live lane closes on the next tick');
  assert.equal(calls.filter((id) => live.includes(id)).length, 3);
});

test('a kept lane is not closed at +59 min and is closed at +61 min', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'kept', ctmSessionId: 'sess-kept', ended: endedRecord({ at: T0, keepSession: true }) });
  const clock = fakeClock(T0 + 59 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'closed' }; },
  });

  await watchdog.tickOnce();
  assert.deepEqual(calls, [], 'the promised hour is not over');
  assert.equal(LANE_KEEP_MAX_MS, 60 * MIN);

  // +61 min: the hour is up, and the lane is an ordinary ended lane again (an ordinary ended lane).
  clock.set(T0 + 61 * MIN);
  await watchdog.tickOnce();
  assert.deepEqual(calls, [ticketId], 'after the hour the follow-through owns it');
});

test('ended_json.close is written once, and not again while the outcome is unchanged', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'busy', ctmSessionId: 'sess-busy', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'deferred', blockers: ['running'] }),
    closeLaneSession: async () => ({ state: 'deferred', blockers: ['running'] }),
  });
  const closeOf = () => JSON.parse(w.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json).close;

  await watchdog.tickOnce();
  const first = closeOf();
  assert.equal(first.state, 'deferred');
  assert.deepEqual(first.blockers, ['running']);

  // Nine more ticks inside the anti-flap window: the lane is not even attempted, so nothing is written.
  for (let i = 0; i < 9; i += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce();
  }
  assert.deepEqual(closeOf(), first, 'the verdict is byte-for-byte the one already recorded');

  // At the retry the attempt happens again and the gate still says the same thing: still no rewrite.
  clock.set(T0 + 11 * MIN + LANE_CLOSE_RETRY_MS);
  await watchdog.tickOnce();
  assert.deepEqual(closeOf(), first, 'a lane that stays deferred with the same blockers writes nothing');

  // A SECOND blocker is a changed outcome, and that write happens.
  const w2 = world();
  const programId2 = addProgram(w2, 'prog-two');
  const ticket2 = addLane(w2, programId2, { slug: 'busy', ctmSessionId: 'sess-busy', ended: endedRecord({ at: T0 }) });
  let verdict = { state: 'deferred', blockers: ['running'] };
  const { watchdog: watchdog2 } = makeWatchdog({
    db: w2.db, store: w2.store, clock: fakeClock(T0 + 11 * MIN), laneLiveness: LIVE,
    closeLaneRuntime: async () => verdict,
    closeLaneSession: async () => verdict,
  });
  const closeOf2 = () => JSON.parse(w2.db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticket2).ended_json).close;
  await watchdog2.tickOnce();
  assert.deepEqual(closeOf2().blockers, ['running']);
  verdict = { state: 'deferred', blockers: ['running', 'background-shell'] };
  const clock2 = fakeClock(T0 + 11 * MIN + LANE_CLOSE_RETRY_MS);
  const { watchdog: watchdog3 } = makeWatchdog({
    db: w2.db, store: w2.store, clock: clock2, laneLiveness: LIVE,
    closeLaneRuntime: async () => verdict,
    closeLaneSession: async () => verdict,
  });
  await watchdog3.tickOnce();
  assert.deepEqual(closeOf2().blockers, ['running', 'background-shell'], 'a new blocker is a new outcome');
});

// --- the load meta-test -----------------------------------------------------------------------

test('load meta-test: 72 ended placeholders drain on tick 1 and 7 ended live lanes in 4 ticks, ≤2 a tick', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-load');
  const states = {};
  const placeholders = [];
  for (let i = 0; i < 72; i += 1) {
    const ctmSessionId = `sess-ph-${i}`;
    placeholders.push(addLane(w, programId, { slug: `ph-${i}`, ctmSessionId, ended: endedRecord({ at: T0 }) }));
    states[ctmSessionId] = 'parked';
  }
  const live = [];
  for (let i = 0; i < 7; i += 1) {
    const ctmSessionId = `sess-live-${i}`;
    live.push(addLane(w, programId, { slug: `live-${i}`, ctmSessionId, ended: endedRecord({ at: T0 }) }));
    states[ctmSessionId] = 'live';
  }
  const clock = fakeClock(T0 + 11 * MIN);
  const closed = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock,
    laneLiveness: (id) => ({ state: states[id] || 'absent' }),
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => {
      closed.push(lane.ticketId);
      states[lane.ctmSessionId] = 'absent';
      return { state: 'closed' };
    },
  });

  const ticks = [];
  for (let i = 0; i < 4; i += 1) {
    const before = closed.length;
    await watchdog.tickOnce();
    ticks.push(closed.slice(before));
    clock.advance(MIN);
  }

  // Tick 1: every one of the 72 placeholders AND the 2-lane live budget — 74 closes in one tick, with
  // no storm and no rate-limit behind the backlog (a placeholder holds no process).
  assert.equal(ticks[0].length, 72 + LANE_CLOSE_MAX_PER_TICK, 'the backlog drains on the first tick');
  for (const ticketId of placeholders) assert.ok(ticks[0].includes(ticketId), `placeholder ${ticketId} closed on tick 1`);
  const livePerTick = ticks.map((tick) => tick.filter((id) => live.includes(id)).length);
  for (const count of livePerTick) assert.ok(count <= LANE_CLOSE_MAX_PER_TICK, 'at most 2 live closes a tick');
  assert.deepEqual(livePerTick, [2, 2, 2, 1], 'the 7 live lanes drain 2 + 2 + 2 + 1 over four ticks');
  assert.equal(ticks.slice(1).every((tick) => tick.every((id) => live.includes(id))), true,
    'nothing but a live lane is closed after tick 1');
  assert.equal(closed.length, 72 + 7, 'every lane exactly once — and the run is done after four ticks');
});

test('a watchdog with no closeLaneSession wired never touches an ended lane (absent dep = no-op)', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-one', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  const summary = await watchdog.tickOnce();

  assert.equal(summary.lanes, 0, 'an ended lane is still not a watched lane');
});

test('a watchdog with no closeLaneRuntime wired never closes either (no second way to close)', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-one', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'closed' }; },
  });

  await watchdog.tickOnce();

  assert.deepEqual(calls, [], 'the primitive is never reached without the ONE runtime closer');
});

// --- the meta-test — budget, and the anti-flap retry ---------------------------------------

test('5 eligible ended lanes close 2 / 2 / 1 over three ticks (per-tick budget, shared)', async () => {
  const w = world();
  // Two programs, ONE handle and ONE watchdog: the budget is a property of the TICK, so lanes from
  // both programs draw on the same two closes — which is what "across all programs" means.
  const programA = addProgram(w, 'prog-a');
  const programB = addProgram(w, 'prog-b');
  const tickets = [];
  for (const slug of ['a1', 'a2', 'a3']) tickets.push(addLane(w, programA, { slug, ended: endedRecord({ at: T0 }) }));
  for (const slug of ['b1', 'b2']) tickets.push(addLane(w, programB, { slug, ended: endedRecord({ at: T0 }) }));
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'closed' }; },
  });

  const perTick = [];
  for (let i = 0; i < 3; i += 1) {
    const before = calls.length;
    await watchdog.tickOnce();
    perTick.push(calls.length - before);
    clock.advance(MIN);
  }

  assert.deepEqual(perTick, [2, 2, 1], 'two automatic closes per tick, and no more');
  assert.equal(LANE_CLOSE_MAX_PER_TICK, 2);
  assert.equal(calls.length, 5, 'every lane exactly once');
  for (const ticketId of tickets) assert.ok(calls.includes(ticketId), `lane ${ticketId} was closed`);
});

test('a lane whose close came back `deferred` is not retried until LANE_CLOSE_RETRY_MS later', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-one', ctmSessionId: 'sess-one', ended: endedRecord({ at: T0 }) });
  const clock = fakeClock(T0 + 11 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'deferred', blockers: ['running'] }),
    closeLaneSession: async (lane) => { calls.push(lane.ticketId); return { state: 'deferred', blockers: ['running'] }; },
  });

  await watchdog.tickOnce();
  assert.deepEqual(calls, [ticketId], 'the first attempt happens');

  // Every tick inside the anti-flap window is silent, even though the same lane is still eligible.
  for (let i = 0; i < 9; i += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce();
  }
  assert.equal(calls.length, 1, 'no retry inside the retry interval');

  clock.set(T0 + 11 * MIN + LANE_CLOSE_RETRY_MS);
  await watchdog.tickOnce();
  assert.equal(calls.length, 2, 'the retry happens exactly at the interval');
});

// --- the idle_done nudge -------------------------------------------------------------

test('a live, local, idle lane with nothing pending is nudged once per idle episode', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });
  const clock = fakeClock(T0 + 46 * MIN);
  let activity = T0;
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: () => activity,
    laneLiveness: LIVE,
    sessionStatusFor: () => 'idle',
  });

  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'exactly one nudge');
  assert.deepEqual(alerts[0].alert, {
    type: 'idle_done', lane: 'lane-idle', ticket_id: ticketId, idle_ms: 46 * MIN,
  });
  assert.equal(alerts[0].programId, programId);

  // Still idle, but this episode has already spoken.
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'one nudge per idle episode');

  // Activity moves forward: the episode ends…
  activity = T0 + 47 * MIN;
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'progress alone does not nudge');

  // …and a fresh 46 min of silence nudges again.
  clock.advance(46 * MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'a new idle episode gets its own nudge');
  assert.equal(alerts[1].alert.idle_ms, 46 * MIN + MIN);
});

test('a lane idle for less than LANE_IDLE_NUDGE_MS is not nudged', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });
  const clock = fakeClock(T0 + 44 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: () => T0, laneLiveness: LIVE, sessionStatusFor: () => 'idle',
  });

  await watchdog.tickOnce();

  assert.equal(LANE_IDLE_NUDGE_MS, 45 * MIN);
  assert.deepEqual(alerts, []);
});

test('a declared wait, an open question and an in-flight landing job each silence the nudge', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // (i) the LANE row names a dependency — the stage table cannot see this one, so it is the step's own
  //     `lane.waitingOn` guard that must hold.
  addLane(w, programId, { slug: 'waiting-lane', ctmSessionId: 'sess-wait', waitingOn: { kind: 'owner', question: 'which box?' } });
  // (ii) the latest report is an open question (the SA has something to answer).
  const asked = addLane(w, programId, { slug: 'asked', ctmSessionId: 'sess-asked' });
  // A report question carries its `default`, or recordReport refuses it
  // (question_default_required) — awaited so a refusal fails here instead of vanishing.
  await recordReport(
    { ctmSessionId: 'sess-asked', state: 'blocked', summary: 'need a call', question: 'ship it?', default: 'hold until the EM answers' },
    { db: w.db, mutate: w.store.mutate, now: () => new Date(T0) },
  );
  // (iii) a landing job the lane is waiting on is still queued: waiting, not idle.
  addLane(w, programId, { slug: 'landing', ctmSessionId: 'sess-landing' });
  await recordReport(
    { ctmSessionId: 'sess-landing', state: 'progress', summary: 'submitted', landing_job_id: 'job-1' },
    { db: w.db, mutate: w.store.mutate, now: () => new Date(T0) },
  );
  const clock = fakeClock(T0 + 46 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: () => T0,
    laneLiveness: LIVE,
    sessionStatusFor: () => 'idle',
    readLandingJob: (jobId) => (jobId === 'job-1' ? { id: 'job-1', state: 'running', timestamps: {} } : null),
  });

  await watchdog.tickOnce();

  assert.ok(asked, 'the report was recorded');
  assert.deepEqual(alerts, [], 'nothing is nudged while something is pending');
});

test('the stage (not merely the liveness reader) gates the nudge — a working lane is never nudged', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-busy', ctmSessionId: 'sess-busy' });
  const clock = fakeClock(T0 + 46 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: () => T0, laneLiveness: LIVE, sessionStatusFor: () => 'running',
  });

  await watchdog.tickOnce();

  assert.deepEqual(alerts, []);
});

test('a parked lane is not idle either (the liveness reader wins)', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-asleep', ctmSessionId: 'sess-asleep' });
  const clock = fakeClock(T0 + 46 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    lastActivityAt: () => T0, laneLiveness: () => ({ state: 'parked' }), sessionStatusFor: () => 'idle',
  });

  await watchdog.tickOnce();

  assert.deepEqual(alerts, []);
});

test('an unwired watchdog (no status reader) never nudges — stage `idle` is unreachable', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addLane(w, programId, { slug: 'lane-idle', ctmSessionId: 'sess-idle' });
  const clock = fakeClock(T0 + 46 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock, lastActivityAt: () => T0, laneLiveness: LIVE,
  });

  await watchdog.tickOnce();

  assert.deepEqual(alerts, []);
});

// --- the rendered sentence -----------------------------------------------------------------

test('the idle_done line names both SA tools and the idle duration', () => {
  const line = eventLine({
    kind: 'watchdog.alert',
    payload: { type: 'idle_done', lane: 'lane-idle', ticket_id: 'tk-1', idle_ms: 46 * MIN },
  });

  assert.match(line, /^watchdog: lane lane-idle has been idle 46 min with nothing pending/);
  assert.match(line, /memda_program_lane_end/, 'the line must name the tool that ends the lane');
  assert.match(line, /memda_program_lane_resume/, 'and the tool that reopens the closed session');
  assert.ok(line.length <= LINE_BODY_MAX, 'the sentence fits the one-line budget');
});

// --- the ready-open nudge -------------------------------------------------

/** One `delivered` `lane.message` row — what store-read.js#laneMessageDeliveredBetween counts. */
function deliverLaneMessage(w, programId, ctmSessionId, atMs) {
  w.db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms, created_at_ms, delivered_at_ms)
      VALUES (?, ?, 'lane.message', '{}', 'delivered', 1, ?, ?, ?)`)
    .run(String(programId), String(ctmSessionId), atMs, atMs, atMs);
}

/** Record one report at `atMs` (the real producer, so the row is exactly what production writes). */
function reportAt(w, ctmSessionId, atMs, extra = {}) {
  return recordReport(
    { ctmSessionId, state: 'ready', summary: 'delivered', ...extra },
    { db: w.db, mutate: w.store.mutate, now: () => new Date(atMs) },
  );
}

// The push target a `ready` carries when the lane's hand-in IS checkable. A `ready` with NOTHING
// behind it (no landing job, no push target, not on main) is flagged `unverified_ready` and is the
// EM's to judge, so `readyCloseStep` refuses to auto-close it (`why:'unverified'`). The auto-close
// fixtures below therefore state the world they mean — a VERIFIED hand-in — instead of relying on an empty report row,
// and the one test after them pins the new refusal.
const READY_PUSH = Object.freeze({
  remote_url: 'https://example.test/repo.git', ref: 'refs/heads/lane-ready', sha: 'ca3ad991f56ba65ff9f03b02f7a354e8bca5fae2',
});

test('a ready report 16 min old with nothing delivered since nudges the EM exactly once', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0);
  const clock = fakeClock(T0 + 16 * MIN);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock });

  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'exactly one nudge');
  assert.deepEqual(alerts[0].alert, {
    type: 'lane_ready_open', lane: 'lane-ready', ticket_id: ticketId, report_at: iso(T0),
  });
  assert.equal(alerts[0].programId, programId);

  // A second tick about the SAME report says nothing: one nudge per newest report.
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'one nudge per newest report');

  // …and a NEW ready report is a new fact: its own window, then its own nudge.
  await reportAt(w, 'sess-ready', T0 + 17 * MIN);
  clock.set(T0 + 17 * MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'a fresh ready report is not nudged inside the window');
  clock.set(T0 + 17 * MIN + LANE_READY_NUDGE_MS);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'the new report gets its own nudge');
  assert.equal(alerts[1].alert.report_at, iso(T0 + 17 * MIN));
  assert.equal(LANE_READY_NUDGE_MS, 15 * MIN);
});

test('a report younger than the window, a non-ready report and no report at all are silent', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // 14 min old — inside LANE_READY_NUDGE_MS.
  addLane(w, programId, { slug: 'too-fresh', ctmSessionId: 'sess-fresh' });
  await reportAt(w, 'sess-fresh', T0);
  // `progress` is a lane at work, not a lane done and unanswered.
  addLane(w, programId, { slug: 'working', ctmSessionId: 'sess-working' });
  await recordReport(
    { ctmSessionId: 'sess-working', state: 'progress', summary: 'still going' },
    { db: w.db, mutate: w.store.mutate, now: () => new Date(T0) },
  );
  // …and one lane that never reported at all.
  addLane(w, programId, { slug: 'silent', ctmSessionId: 'sess-silent' });

  const clock = fakeClock(T0 + 14 * MIN);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock });

  await watchdog.tickOnce();
  assert.deepEqual(alerts, []);
});

test('a declared wait or an in-flight landing job silences the nudge', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // (i) the LANE row names a dependency — the stage table cannot see this one, so it is the step's own
  //     `lane.waitingOn` guard that must hold. Written AFTER the report: a report clears the lane's
  //     waiting_on (report.js patches it to null for every non-waiting state).
  const waiting = addLane(w, programId, { slug: 'waiting-lane', ctmSessionId: 'sess-wait' });
  await reportAt(w, 'sess-wait', T0);
  w.mutate('programLaneUpdate', {
    ticketId: waiting, waitingOnJson: JSON.stringify({ kind: 'em', question_id: 'q_1' }), updatedAt: iso(T0),
  });
  // (ii) a landing job the lane named is still running: waiting, not unanswered.
  addLane(w, programId, { slug: 'landing-lane', ctmSessionId: 'sess-landing' });
  await reportAt(w, 'sess-landing', T0, { landing_job_id: 'job-1' });

  const clock = fakeClock(T0 + 16 * MIN);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    readLandingJob: (jobId) => (jobId === 'job-1' ? { id: 'job-1', state: 'running', timestamps: {} } : null),
  });

  await watchdog.tickOnce();
  assert.deepEqual(alerts, [], 'nothing is nudged while something is pending');
});

test('a lane.message delivered AFTER the report silences the nudge — one delivered BEFORE it does not', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // (i) handed its next task AFTER it reported: the EM already answered, so there is nothing to nudge.
  addLane(w, programId, { slug: 'answered', ctmSessionId: 'sess-answered' });
  await reportAt(w, 'sess-answered', T0);
  deliverLaneMessage(w, programId, 'sess-answered', T0 + 5 * MIN);
  // (ii) the message predates the report (an earlier round of work): the report is still unanswered.
  addLane(w, programId, { slug: 'unanswered', ctmSessionId: 'sess-unanswered' });
  deliverLaneMessage(w, programId, 'sess-unanswered', T0);
  await reportAt(w, 'sess-unanswered', T0 + 5 * MIN);

  const clock = fakeClock(T0 + 21 * MIN); // 16 min after the second report, 21 after the first
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock });

  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'only the lane nobody answered is nudged');
  assert.equal(alerts[0].alert.lane, 'unanswered');
});

test('an ended lane and a remote lane are never nudged', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // An ended lane is the follow-through close's business — the tick never even reaches the nudge.
  const ended = addLane(w, programId, { slug: 'ended-lane', ctmSessionId: 'sess-ended' });
  await reportAt(w, 'sess-ended', T0);
  w.mutate('programLaneUpdate', { ticketId: ended, endedJson: JSON.stringify(endedRecord({ at: T0 })), updatedAt: iso(T0) });
  // A remote lane is out of scope in v1.
  addLane(w, programId, { slug: 'remote-lane', ctmSessionId: 'sess-remote', machineId: 'box-1' });
  await reportAt(w, 'sess-remote', T0);

  const clock = fakeClock(T0 + 16 * MIN);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: () => ({ state: 'absent' }) });

  await watchdog.tickOnce();
  assert.deepEqual(alerts, [], 'neither an ended nor a remote lane is nudged');

  // …and the step itself refuses both shapes when called directly (the tick's own guard is not the
  // only one).
  const steps = createLaneCloseSteps({ sendAlert: async () => { throw new Error('must not be called'); } });
  const reports = [{ id: 1, state: 'ready', at: iso(T0) }];
  const base = { ticketId: 'tk-x', programId, slug: 'lane-x', ctmSessionId: 'sess-x', machineId: '' };
  assert.equal(await steps.readyOpenStep({ ...base, ended: endedRecord({ at: T0 }) }, reports, T0 + 16 * MIN), false);
  assert.equal(await steps.readyOpenStep({ ...base, machineId: 'box-1' }, reports, T0 + 16 * MIN), false);
  assert.equal(await steps.readyOpenStep({ ...base }, reports, T0 + 14 * MIN), false, 'inside the window');
});

test('with no db handle wired the delivered-message rule cannot be checked, so nothing is nudged', async () => {
  const alerts = [];
  const steps = createLaneCloseSteps({
    sendAlert: async (programId, alert) => { alerts.push({ programId, alert }); return true; },
  });
  const lane = { ticketId: 'tk-1', programId: 'prog-1', slug: 'lane-x', ctmSessionId: 'sess-x', machineId: '' };

  const sent = await steps.readyOpenStep(lane, [{ id: 1, state: 'ready', at: iso(T0) }], T0 + 16 * MIN);

  assert.equal(sent, false, '"cannot check" is not "nothing was delivered"');
  assert.deepEqual(alerts, []);
  // With the handle wired, the same call DOES nudge — so the branch above is the handle, not the rule.
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const hits = [];
  const wired = createLaneCloseSteps({
    db: w.db, sendAlert: async (program, alert) => { hits.push({ program, alert }); return true; },
  });
  assert.equal(await wired.readyOpenStep({ ...lane, programId }, [{ id: 1, state: 'ready', at: iso(T0) }], T0 + 16 * MIN), true);
  assert.equal(hits.length, 1);
});

// --- the ready lane AUTO-CLOSES -------------------------

/** The lane row's `ended` record, exactly as the store hands it to every reader. */
function readEnded(w, ticketId) {
  return getLane(w.db, ticketId).ended;
}

/** How many program-event rows exist right now ("event count before = after"). */
function countEvents(w) {
  return w.db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;
}

/** The EM's own membership row — `requireEm` (the real `lane_resume`) reads it. */
function addEm(w, programId) {
  w.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', joinedAt: iso(T0) });
}

test('a ready lane 31 min old with nothing pending is ENDED completed/ready_auto_close, then closed', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0, { push: READY_PUSH }); // The auto-close step closes a VERIFIED hand-in
  const clock = fakeClock(T0 + 31 * MIN);
  const calls = [];
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    closeLaneRuntime: async () => ({ state: 'closed' }),
    closeLaneSession: async (lane, deps, opts) => { calls.push({ lane, deps, opts }); return { state: 'closed' }; },
  });

  await watchdog.tickOnce();

  // The END is the step's whole effect: the EM's own `lane_end` shape (program-ops.js), `by:'ctm'` and
  // The auto-close reason, written through the same `programLaneUpdate` op.
  assert.deepEqual(readEnded(w, ticketId), {
    at: iso(T0 + 31 * MIN), by: 'ctm', outcome: 'completed', reason: 'ready_auto_close',
  });
  assert.equal(LANE_READY_CLOSE_MS, 30 * MIN, 'the auto-close window is 30 min');
  assert.deepEqual(calls, [], 'the end and the close are two ticks: the auto-close reuses the follow-through');

  // …and the ordinary follow-through closes the session on a later tick, past LANE_CLOSE_GRACE_MS.
  clock.set(T0 + 42 * MIN);
  await watchdog.tickOnce();
  assert.equal(calls.length, 1, 'exactly one close attempt, on the tick after the end');
  assert.equal(calls[0].lane.ticketId, ticketId);
  assert.equal(calls[0].opts.mode, 'auto', 'the follow-through is an AUTOMATIC close');
  assert.equal(readEnded(w, ticketId).close.state, 'closed', 'and its verdict is recorded on the ended record');
});

test('an open question, a later lane.message, a waiting_on or an in-flight job each prevent it', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  // (i) an OPEN ledger question for the ticket — the EM's to answer, so the lane is never closed.
  const asked = addLane(w, programId, { slug: 'asked', ctmSessionId: 'sess-asked' });
  await reportAt(w, 'sess-asked', T0);
  w.mutate('programQuestionInsert', {
    id: 'q_invented0001', ticketId: asked, question: 'which branch?', defaultChoice: 'main',
    blocking: true, askedAt: iso(T0), dueAt: iso(T0 + 24 * 60 * MIN),
  });
  // (ii) a `lane.message` DELIVERED after the report: the EM already answered, there is nothing to end.
  const answered = addLane(w, programId, { slug: 'answered', ctmSessionId: 'sess-answered' });
  await reportAt(w, 'sess-answered', T0);
  deliverLaneMessage(w, programId, 'sess-answered', T0 + 5 * MIN);
  // (iii) the lane row itself names a dependency (written after the report, which clears it).
  const waiting = addLane(w, programId, { slug: 'waiting-lane', ctmSessionId: 'sess-wait' });
  await reportAt(w, 'sess-wait', T0);
  w.mutate('programLaneUpdate', {
    ticketId: waiting, waitingOnJson: JSON.stringify({ kind: 'em', question_id: 'q_invented0002' }), updatedAt: iso(T0),
  });
  // (iv) a landing job the lane named is still running: the queue owes it something.
  const landing = addLane(w, programId, { slug: 'landing-lane', ctmSessionId: 'sess-landing' });
  await reportAt(w, 'sess-landing', T0, { landing_job_id: 'job-1' });

  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, laneLiveness: LIVE,
    readLandingJob: (jobId) => (jobId === 'job-1' ? { id: 'job-1', state: 'running', timestamps: {} } : null),
  });

  await watchdog.tickOnce();

  for (const [name, id] of [['asked', asked], ['answered', answered], ['waiting-lane', waiting], ['landing-lane', landing]]) {
    assert.equal(readEnded(w, id), null, `${name} is left open by every one of its own blockers`);
  }
});

test('keep_session, a remote lane and an UNKNOWN message answer also prevent it — and write nothing', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'kept', ctmSessionId: 'sess-kept' });
  await reportAt(w, 'sess-kept', T0);
  const reports = latestReports(w.db, ticketId, 5);
  const lane = getLane(w.db, ticketId);
  const writes = [];
  const steps = createLaneCloseSteps({
    db: w.db, store: async (op, args) => { writes.push(op); return {}; },
  });

  assert.deepEqual(await steps.readyCloseStep({ ...lane, keepSession: true }, reports, T0 + 31 * MIN),
    { ended: false, why: 'keep_session' });
  assert.deepEqual(await steps.readyCloseStep({ ...lane, machineId: 'box-1' }, reports, T0 + 31 * MIN),
    { ended: false, why: 'remote' });
  assert.deepEqual(await steps.readyCloseStep({ ...lane, ended: endedRecord({ at: T0 }) }, reports, T0 + 31 * MIN),
    { ended: false, why: 'ended' });
  // No db handle: "cannot check the delivered message" is not "nothing was delivered" (the auto-close's own rule).
  const blind = createLaneCloseSteps({ store: async () => { throw new Error('must not write'); } });
  assert.deepEqual(await blind.readyCloseStep(lane, reports, T0 + 31 * MIN), { ended: false, why: 'answered' });
  // …and nothing was written for any refusal.
  assert.deepEqual(writes, []);
  assert.equal(readEnded(w, ticketId), null);

  // The switch itself: ON in source, and the step's own reader is the one truthiness parser.
  assert.equal(laneReadyCloseEnabled(), true);
});

test('the auto-close writes no alert and no program event — and the nudge still fires inside the window', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const older = addLane(w, programId, { slug: 'lane-old', ctmSessionId: 'sess-old' });
  await reportAt(w, 'sess-old', T0, { push: READY_PUSH }); // The closing lane is verified
  const younger = addLane(w, programId, { slug: 'lane-young', ctmSessionId: 'sess-young' });
  await reportAt(w, 'sess-young', T0 + 16 * MIN, { push: READY_PUSH }); // 15 min before the tick: nudged, not closed
  const before = countEvents(w);
  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  await watchdog.tickOnce();

  assert.equal(readEnded(w, older).reason, 'ready_auto_close', 'the old lane ends');
  assert.equal(readEnded(w, younger), null, 'the young one stays open');
  assert.equal(alerts.length, 1, 'exactly one alert — the nudge, never the auto-close');
  assert.equal(alerts[0].alert.type, 'lane_ready_open');
  assert.equal(alerts[0].alert.ticket_id, younger);
  assert.equal(countEvents(w), before, 'the auto-close writes no program_events row of its own');

  // The step's OWN write set, on a synthetic lane: one `programLaneUpdate`, and nothing else at all.
  const writes = [];
  const steps = createLaneCloseSteps({ db: w.db, store: async (op) => { writes.push(op); return {}; } });
  const synthetic = { ticketId: 'tk-synthetic', programId, slug: 'lane-synthetic', ctmSessionId: 'sess-synthetic', machineId: '' };
  assert.deepEqual(await steps.readyCloseStep(synthetic, [{ id: 1, state: 'ready', at: iso(T0), push: READY_PUSH }], T0 + 31 * MIN),
    { ended: true, why: 'ready_auto_close' });
  assert.deepEqual(writes, ['programLaneUpdate']);

  // …and the other half of the auto-close: the nudge it replaced no longer wakes the EM (a ride row, not a push).
  assert.equal(verdictFor('watchdog.alert', { type: 'lane_ready_open' }), 'ride');
});

test('lane_resume on the auto-closed lane relaunches the SAME session id with its history', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  addEm(w, programId);
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0, { push: READY_PUSH }); // The verified hand-in the auto-close closes
  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  await watchdog.tickOnce();
  assert.equal(readEnded(w, ticketId).reason, 'ready_auto_close');

  // The EM's own reopen door, with fakes: after the follow-through closed the session it reads `absent`,
  // which is the relaunch path (`relaunchClosedLane`) — the same id, its history intact.
  const resumes = [];
  const result = await laneResume({ callerSessionId: EM, ticketId }, {
    db: w.db,
    mutate: w.store.mutate,
    now: () => new Date(T0 + 40 * MIN),
    laneLiveness: () => ({ state: 'absent' }),
    resumeLaneRuntime: async (input) => { resumes.push(input); return { ok: true, id: input.ctmSessionId }; },
  });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'relaunched');
  assert.equal(result.reopened, true);
  assert.equal(resumes.length, 1, 'a closed lane is relaunched, never woken');
  assert.equal(resumes[0].ctmSessionId, 'sess-ready', 'the SAME session id comes back');
  assert.equal(resumes[0].ticketId, ticketId);
  assert.equal(readEnded(w, ticketId), null, 'the lane is open again');
});

test('a ready with NOTHING checkable is NOT auto-closed — the EM judges it, not code', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-bare', ctmSessionId: 'sess-bare' });
  // A shape: prose that says the work is done, and no landing job, no push target, no proof
  // the tip is on main. Before this fix this lane auto-closed exactly like a verified one.
  await reportAt(w, 'sess-bare', T0);
  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  await watchdog.tickOnce();
  assert.equal(readEnded(w, ticketId), null, 'code does not end an unverified hand-in');
  assert.equal(alerts.length, 1, 'the nudge is what the EM gets instead of a silent close');
  assert.equal(alerts[0].alert.type, 'lane_ready_open');
  assert.equal(alerts[0].alert.ticket_id, ticketId);

  // The step's own verdict, on the same lane: `unverified` — and it writes nothing at all.
  const writes = [];
  const steps = createLaneCloseSteps({ db: w.db, store: async (op) => { writes.push(op); return {}; } });
  const lane = getLane(w.db, ticketId);
  assert.deepEqual(await steps.readyCloseStep(lane, latestReports(w.db, ticketId, 5), T0 + 31 * MIN),
    { ended: false, why: 'unverified' });
  assert.deepEqual(writes, [], 'a refusal is not a write');

  // …and a landed job the lane NAMED is evidence: the same step closes that hand-in as the auto-close always did.
  await reportAt(w, 'sess-bare', T0 + 40 * MIN, { landing_job_id: 'job_1' });
  const verified = createLaneCloseSteps({
    db: w.db, store: async (op) => { writes.push(op); return {}; },
    evidenceReaders: { readLandingJob: (id) => ({ id, state: 'landed', branch: 'lane-bare', tip: null, verdict: 'green' }) },
  });
  assert.deepEqual(
    await verified.readyCloseStep(getLane(w.db, ticketId), latestReports(w.db, ticketId, 5), T0 + 90 * MIN),
    { ended: true, why: 'ready_auto_close' });
});

// --- the ready auto-close
// waits for the READY to reach the EM — a lane whose lane→EM row is still pending is never ended ------

/**
 * One lane→EM `program_events` row of the kind a TL report writes — `lane.stage`, from
 * events/parts/03-create-event.js#onReport (the report producer) — shaped exactly as it is written,
 * `state:'pending'`/`last_error:'target_busy'` being the incident's own shape.
 */
function laneReadyRow(w, programId, emSessionId, ticketId, atMs, { kind = 'lane.stage', state = 'pending', deliveredAtMs = null, lastError = 'target_busy' } = {}) {
  w.db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms, last_error, created_at_ms, delivered_at_ms)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
    .run(String(programId), String(emSessionId), kind, JSON.stringify({ ticket_id: ticketId, slug: 'lane-ready', stage: 'ready' }),
      state, atMs, lastError, atMs, deliveredAtMs);
}

test('a ready whose lane→EM row is still pending at +31 min is NOT closed (ready_undelivered)', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0, { push: READY_PUSH }); // VERIFIED, so only the new clause can refuse
  // The observed shape: the READY row was written to the EM and never delivered (the EM was held).
  laneReadyRow(w, programId, EM, ticketId, T0, { state: 'pending', lastError: 'target_busy' });

  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  await watchdog.tickOnce();

  assert.equal(readEnded(w, ticketId), null, 'a hand-in the EM has not seen is never auto-closed');

  // The step's own verdict, on the same lane: `ready_undelivered` — and it writes nothing at all.
  const writes = [];
  const steps = createLaneCloseSteps({ db: w.db, store: async (op) => { writes.push(op); return {}; } });
  const lane = getLane(w.db, ticketId);
  assert.deepEqual(await steps.readyCloseStep(lane, latestReports(w.db, ticketId, 5), T0 + 31 * MIN),
    { ended: false, why: 'ready_undelivered' });
  assert.deepEqual(writes, [], 'a refusal is not a write');
});

test('the 30-min window counts from DELIVERY, not the report time — open at +80, closed at +91', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0, { push: READY_PUSH });
  // Delivered an hour after the report — so the report's own 30 min have long passed, but delivery is
  // the anchor the delivery rule names.
  laneReadyRow(w, programId, EM, ticketId, T0, { state: 'delivered', deliveredAtMs: T0 + 60 * MIN, lastError: null });

  const steps = createLaneCloseSteps({ db: w.db, store: async () => ({}) });
  const lane = getLane(w.db, ticketId);

  assert.deepEqual(await steps.readyCloseStep(lane, latestReports(w.db, ticketId, 5), T0 + 80 * MIN),
    { ended: false, why: 'inside_window' }, 'delivered 20 min ago: still inside the window');

  const writes = [];
  const closing = createLaneCloseSteps({ db: w.db, store: async (op) => { writes.push(op); return {}; } });
  assert.deepEqual(await closing.readyCloseStep(lane, latestReports(w.db, ticketId, 5), T0 + 91 * MIN),
    { ended: true, why: 'ready_auto_close' }, 'delivered 31 min ago: the window is up');
  assert.deepEqual(writes, ['programLaneUpdate']);
});

test('a ready with no lane→EM row (older data) keeps today\'s behavior — closed at +31', async () => {
  const w = world();
  const programId = addProgram(w, 'prog-one');
  const ticketId = addLane(w, programId, { slug: 'lane-ready', ctmSessionId: 'sess-ready' });
  await reportAt(w, 'sess-ready', T0, { push: READY_PUSH }); // no lane→EM row is written anywhere
  const clock = fakeClock(T0 + 31 * MIN);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock, laneLiveness: LIVE });

  await watchdog.tickOnce();

  assert.equal(countEvents(w), 0, 'nothing wrote a program_events row for this report');
  assert.equal(readEnded(w, ticketId).reason, 'ready_auto_close', 'no row → the report time is the anchor');
});
