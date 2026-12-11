'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/watchdog-lane-steps.js ../lib/program/watchdog-wiring.js ../lib/program/lane-close.js ../lib/program/store-read.js ../lib/program/report.js ../lib/program/escalation.js ../lib/storage/program-store.js

// NO FALSE STALL while a landing job is alive.
//
// Lives in this file too: a
// GENUINE progress event — a report row the previous tick had not seen, or the landing job it names —
// RESETS `stall_count` to 0 instead of decaying it by one. Same harness, same real store: the watchdog
// is driven through `createWatchdog.tickOnce` over an in-memory SQLite handle.
//
// The problem this pins. Before this change the stall guard was `!inFlightLandingJob(...)`, a STATE-ONLY
// test (`state ∉ {landed, failed, blocked}`). Two holes followed: a non-terminal job behind a runner
// that is provably GONE exempted its lane from the stall count for as long as the record sat there,
// and a CANCELED job — terminal, and never in the resolved set — exempted it FOREVER.
// "in flight" is now `non-terminal ∧ the landing root's runner is alive`,
// and `canceled` is settled.
//
// Every landing fact here is a FAKE reader (with a fake lease
// reader): the test never reads a real landing queue, never probes a pid and never touches a port.
// The watchdog is driven through its real entry point (`createWatchdog.tickOnce`) over an in-memory
// SQLite handle with the real program store, exactly as tests/program-watchdog.test.js does.
//
// Tier: unit.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const {
  createWatchdog, inFlightLandingJob, landingJobIdOf, WAIT_RESOLVED_STATES,
} = require('../lib/program/watchdog');
const { createLaneCloseSteps } = require('../lib/program/watchdog-lane-steps');
const { escalationTrigger } = require('../lib/program/escalation');
const { latestReports } = require('../lib/program/store-read');
const { createReadRunnerAlive } = require('../lib/program/watchdog-wiring');
const { LANE_READY_NUDGE_MS, LANE_IDLE_NUDGE_MS } = require('../lib/program/lane-close');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-05T12:00:00.000Z');
const MIN = 60_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- fixtures -------------------------------------------------------------------------------------

// A program with one lane, written through the REAL store so the watchdog reads exactly what
// production writes. `repoRoot` is an invented path: every landing reader in this file is a fake, so
// nothing ever resolves it against the filesystem.
function world({ programSlug = 'prog-one', laneSessionId = 'sess-tl-1', emSessionId = EM } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: programSlug, title: programSlug, emCtmSessionId: emSessionId, charterJson: '{"goal_md":"go"}',
    createdAt: iso(T0),
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: `${programSlug}-lane`, title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/invented/repo', ctmSessionId: laneSessionId,
    createdAt: iso(T0),
  }).ticket_id;
  store.mutate('programMemberUpsert', {
    ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: iso(T0),
  });
  return { db, store, programId, ticketId, laneSessionId };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => new Date(clock.t);
  clock.set = (ms) => { clock.t = ms; return clock.t; };
  return clock;
}

function makeRouter() {
  const alerts = [];
  return {
    alerts,
    onWatchdogAlert: ({ programId, alert }) => { alerts.push({ programId, alert }); return [alerts.length]; },
  };
}

function makeWatchdog(parts = {}) {
  const router = makeRouter();
  const watchdog = createWatchdog({
    db: parts.db,
    store: (op, args) => parts.store.mutate(op, args),
    router,
    now: parts.clock.now,
    lastActivityAt: parts.lastActivityAt || (() => null),
    readLandingJob: parts.readLandingJob || null,
    readRunnerAlive: parts.readRunnerAlive || null, // The runner half of "in flight"
    mainDivergence: null,
    hostLoad: null,
  });
  return { watchdog, alerts: router.alerts };
}

function report(w, { state = 'progress', summary = 'working', at, waitingOn, question = null, landingJobId = null }) {
  return recordReport(
    { ctmSessionId: w.laneSessionId, state, summary, waiting_on: waitingOn || null, question, landing_job_id: landingJobId },
    { db: w.db, mutate: w.store.mutate, now: () => new Date(at) },
  );
}

function laneRow(w) {
  return w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(w.ticketId);
}

/** The lane's persisted count, and the store's own write for seeding one (as production leaves it). */
function countOf(w) {
  return Number(laneRow(w).stall_count);
}

function seedCount(w, count, at = T0) {
  w.store.mutate('programLaneUpdate', { ticketId: w.ticketId, stallCount: count, updatedAt: iso(at) });
}

/** The queue's job record as lib/landing/queue.js writes it: `timestamps` keyed by the state entered. */
function jobRecord(id, state, stampedAt = T0) {
  return { id, state, timestamps: { queued: iso(T0 - 10 * MIN), [state]: iso(stampedAt) } };
}

/** A reader that records the lanes it was asked about, so "the guard ran" is assertable. */
function spyRunnerAlive(answer) {
  const seen = [];
  return { seen, readRunnerAlive: (lane) => { seen.push(lane && lane.ticketId); return answer; } };
}

// --- A queued job behind an ALIVE runner is not a stall ------------------------------------

test('a lane waiting on a queued job with an alive runner for 2 h counts no stall and no alert', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  const spy = spyRunnerAlive(true);
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    readLandingJob: (jobId) => (jobId === 'job-1' ? jobRecord('job-1', 'queued') : null),
    readRunnerAlive: spy.readRunnerAlive,
  });

  // 12 ticks of 10 min = the 2 h the rule names. Without the runner clause the last ten of them would
  // each be "a working lane with no report and no activity for 20 min".
  for (let i = 1; i <= 12; i += 1) {
    clock.set(T0 + i * 10 * MIN);
    await watchdog.tickOnce();
  }
  assert.equal(Number(laneRow(w).stall_count), 0, 'the lane is waiting on its own job — queue time is not its fault');
  assert.equal(alerts.length, 0, 'no stall alert is sent');
  assert.ok(spy.seen.length >= 1, 'the runner reader is what the guard consulted (the clause is reachable)');
});

// --- The same job with a DEAD runner is a real stall ----------------------------------------

test('a non-terminal job behind a PROVABLY DEAD runner counts the stall, and alerts at three', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  const spy = spyRunnerAlive(false); // the lease's own verdict: `runnerSummary(root).alive === false`
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    readLandingJob: (jobId) => (jobId === 'job-1' ? jobRecord('job-1', 'in_progress') : null),
    readRunnerAlive: spy.readRunnerAlive,
  });

  for (const [i, at] of [30, 40, 50].map((m) => T0 + m * MIN).entries()) {
    clock.set(at);
    await watchdog.tickOnce();
    assert.equal(Number(laneRow(w).stall_count), i + 1, `tick ${i + 1}: the broken queue is the lane's stall`);
  }
  assert.equal(alerts.length, 1, 'exactly one stall alert at stallAlertAt');
  assert.equal(alerts[0].alert.type, 'stall');
  assert.equal(alerts[0].alert.stall_count, 3);
  assert.ok(spy.seen.length >= 3, 'the dead-runner reader was consulted on every counting tick');
});

// --- A canceled job no longer exempts the lane ----------------------------------------------

test('a CANCELED job no longer exempts the lane — the stall counts again', async () => {
  const w = world();
  const clock = fakeClock(T0 + 30 * MIN);
  await report(w, { at: T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    readLandingJob: () => jobRecord('job-1', 'canceled', T0 + 5 * MIN),
    readRunnerAlive: () => true, // an ALIVE runner: the job is settled, so the runner is irrelevant
  });

  await watchdog.tickOnce();
  assert.equal(Number(laneRow(w).stall_count), 1, 'a canceled job is terminal — the wait is over, so the lane ages');
  assert.equal(alerts.length, 0, 'one stall is not yet an alert');
  assert.ok(WAIT_RESOLVED_STATES.includes('canceled'), 'the resolved set the guard and the wait step share');
});

test('the wait step treats a CANCELED job as resolved — one wait_resolved_no_report alert', async () => {
  const w = world();
  const clock = fakeClock(T0 + 30 * MIN);
  await report(w, { state: 'waiting', at: T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  const { watchdog, alerts } = makeWatchdog({
    db: w.db, store: w.store, clock,
    readLandingJob: () => jobRecord('job-1', 'canceled', T0 + 5 * MIN),
    readRunnerAlive: () => true,
  });

  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'a canceled dependency resolved: the lane must report or be chased');
  assert.equal(alerts[0].alert.type, 'wait_resolved_no_report');
  assert.equal(alerts[0].alert.job_id, 'job-1');
  assert.equal(alerts[0].alert.settled_at, iso(T0 + 5 * MIN));
});

// --- the three answers of the runner reader --------------------------------------------------------

test('only a literal `false` releases the lane — unknown/null/absent/throwing keep today\'s answer', async () => {
  const cases = [
    ['reader absent', undefined],
    ['reader answers null (no lease record)', () => null],
    ['reader throws (unreadable landing root)', () => { throw new Error('queue unreadable'); }],
  ];
  for (const [label, readRunnerAlive] of cases) {
    const w = world({ programSlug: `prog-${label.replace(/\W+/g, '-')}` });
    const clock = fakeClock(T0 + 60 * MIN);
    await report(w, { at: T0, summary: 'submitted the lane', landingJobId: 'job-1' });
    const { watchdog, alerts } = makeWatchdog({
      db: w.db, store: w.store, clock,
      readLandingJob: () => jobRecord('job-1', 'in_progress'),
      readRunnerAlive,
    });
    await watchdog.tickOnce();
    assert.equal(Number(laneRow(w).stall_count), 0, `${label}: unknown is never "dead" — the exemption is kept`);
    assert.equal(alerts.length, 0, `${label}: no alert`);
  }
});

test('the predicate itself — non-terminal ∧ runner not provably dead, over both readers', () => {
  const lane = { ticketId: 't-1', waitingOn: { kind: 'landing_job', id: 'job-1' } };
  const queued = () => jobRecord('job-1', 'queued');
  assert.equal(landingJobIdOf(lane, []), 'job-1', 'the id half is unchanged (one rule, two readers)');
  assert.equal(inFlightLandingJob(lane, [], queued, () => true), 'job-1', 'alive runner → in flight');
  assert.equal(inFlightLandingJob(lane, [], queued, () => null), 'job-1', 'unknown → in flight (the pre-change answer)');
  assert.equal(inFlightLandingJob(lane, [], queued), 'job-1', 'no runner dep at all → in flight (the pre-change answer)');
  assert.equal(inFlightLandingJob(lane, [], queued, () => false), null, 'provably dead runner → NOT in flight');
  // Every terminal state releases the lane, with or without a runner reader.
  for (const state of WAIT_RESOLVED_STATES) {
    assert.equal(inFlightLandingJob(lane, [], () => jobRecord('job-1', state), () => true), null, `${state} is settled`);
  }
});

// --- the lane steps read the SAME predicate (one answer per process) --------------------------------

test('the lane steps hand the watchdog\'s own runner reader to the shared in-flight predicate', async () => {
  const seen = [];
  const readRunnerAlive = () => true;
  const steps = createLaneCloseSteps({
    sendAlert: async () => true,
    laneActivityMs: () => T0,
    readLandingJob: () => jobRecord('job-1', 'queued'),
    readRunnerAlive,
    inFlightLandingJob: (lane, reports, readLandingJob, readRunnerAliveArg) => {
      seen.push(readRunnerAliveArg);
      return readRunnerAliveArg === readRunnerAlive ? 'job-1' : null;
    },
  });
  const lane = {
    programId: 'prog-one', slug: 'prog-one-lane', ticketId: 't-1', ctmSessionId: 'sess-tl-1',
    machineId: '', waitingOn: null, ended: null,
  };
  const progress = [{ id: 'r-1', state: 'progress', at: iso(T0), landingJobId: 'job-1' }];
  const ready = [{ id: 'r-2', state: 'ready', at: iso(T0), landingJobId: 'job-1' }];
  const at = T0 + Math.max(LANE_IDLE_NUDGE_MS, LANE_READY_NUDGE_MS) + MIN;

  assert.equal(await steps.idleDoneStep(lane, { stage: 'idle' }, progress, at), false, 'idle nudge suppressed');
  assert.equal(await steps.readyOpenStep(lane, ready, at), false, 'ready nudge suppressed');
  assert.equal(seen.length, 2, 'both steps reached the predicate');
  assert.ok(seen.every((fn) => fn === readRunnerAlive), 'and both passed the SAME runner reader through');
});

test('with a DEAD runner the idle nudge is no longer suppressed (the stall branch\'s own answer)', async () => {
  const lane = {
    programId: 'prog-one', slug: 'prog-one-lane', ticketId: 't-1', ctmSessionId: 'sess-tl-1',
    machineId: '', waitingOn: null, ended: null,
  };
  const sent = [];
  const reports = [{ id: 'r-1', state: 'progress', at: iso(T0), landingJobId: 'job-1' }];
  const deps = {
    sendAlert: async (programId, alert) => { sent.push(alert); return true; },
    laneActivityMs: () => T0,
    readLandingJob: () => jobRecord('job-1', 'in_progress'),
    inFlightLandingJob,
    laneLiveness: () => ({ state: 'live' }),
    sessionStatusFor: () => 'idle',
  };
  const at = T0 + LANE_IDLE_NUDGE_MS + MIN;

  const dead = createLaneCloseSteps({ ...deps, readRunnerAlive: () => false });
  assert.equal(await dead.idleDoneStep(lane, { stage: 'idle' }, reports, at), true, 'a dead runner is not a wait');

  const alive = createLaneCloseSteps({ ...deps, readRunnerAlive: () => true });
  assert.equal(await alive.idleDoneStep(lane, { stage: 'idle' }, reports, at), false, 'an alive runner is');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'idle_done');
});

// --- the production reader (lib/program/watchdog-wiring.js#createReadRunnerAlive) -------------------

test('createReadRunnerAlive answers the lease\'s own verdict, and never throws', () => {
  // Both readers are injected so the three answers are driven without a repository on disk; the
  // production pair is the queue's own (`runnerSummary` over `<git common dir>/landing`).
  const asked = [];
  const readRunnerAlive = createReadRunnerAlive({
    landingRoot: (repoRoot) => path.join(repoRoot, '.git', 'landing'),
    runnerSummary: (root) => { asked.push(root); return { alive: true }; },
  });
  assert.equal(readRunnerAlive({ repoRoot: '/invented/repo' }), true, 'a live runner is `true`');
  assert.deepEqual(asked, [path.join('/invented/repo', '.git', 'landing')], 'handed the lane\'s own landing root');

  const over = (runnerSummary) => createReadRunnerAlive({ landingRoot: () => '/invented/landing', runnerSummary });
  assert.equal(over(() => ({ alive: false }))({ repoRoot: '/r' }), false, 'a dead runner is `false`');
  assert.equal(over(() => null)({ repoRoot: '/r' }), null, 'no lease record = unknown, never dead');
  assert.equal(over(() => ({ alive: 'yes' }))({ repoRoot: '/r' }), null, 'a non-boolean verdict is "did not answer"');
  assert.equal(over(() => { throw new Error('unreadable'); })({ repoRoot: '/r' }), null, 'a throwing reader is unknown');
  // A landing root that cannot be resolved (the production default runs `git rev-parse`, which throws
  // outside a checkout) is unknown too: never a throw, never a dead runner.
  const badRoot = createReadRunnerAlive({ landingRoot: () => { throw new Error('not a repo'); } });
  assert.equal(badRoot({ repoRoot: '/r' }), null);
  // No repo root: no queue to read, and neither reader is even called.
  const never = createReadRunnerAlive({ runnerSummary: () => { throw new Error('must not be called'); } });
  assert.equal(never({}), null);
  assert.equal(never(null), null);
});

// --- a genuine progress event resets the stall count ------------------------
//
// `stall_count` used to fall by exactly ONE per tick on progress, so a lane landing work normally still
// needed as many ticks as its count to recover. A lane that never recovered sat at its full count, and
// `escalationTrigger` T3 (`stallCount >= 3`) kept `lib/program/progress-ledger.js` reporting it
// `escalation_due` on every EM Stop hook for days. A GENUINE progress event now resets the count to 0;
// decay-by-one survives only as the fallback for the weaker signal, the activity stamp moving.
//
// Every test injects the clock and every reader; nothing sleeps, and the store is the real one.

test('a NEW non-waiting report row resets the count to 0 in ONE tick', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock });

  clock.set(T0 + 20 * MIN);
  await watchdog.tickOnce();
  clock.set(T0 + 40 * MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 2, 'silence climbs exactly as before this change');
  assert.equal(alerts.length, 0);

  await report(w, { at: T0 + 41 * MIN, summary: 'the work landed into the queue' });
  clock.set(T0 + 41 * MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 0, 'a new report row is progress: 2 → 0 in one tick, not 2 → 1');
});

test('progress, ready, blocked and failed all reset — each says something the program did not know', async () => {
  for (const state of ['progress', 'ready', 'blocked', 'failed']) {
    const w = world({ programSlug: `prog-${state}` });
    const clock = fakeClock(T0);
    await report(w, { at: T0, summary: 'opening report' });
    seedCount(w, 4, T0);
    const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock });

    clock.set(T0); // the process's first tick: baseline only, 4 is untouched
    await watchdog.tickOnce();
    assert.equal(countOf(w), 4, `${state}: the baseline tick resets nothing`);

    await report(w, { at: T0 + MIN, state, summary: `${state} report` });
    clock.set(T0 + MIN);
    await watchdog.tickOnce();
    assert.equal(countOf(w), 0, `${state}: a new report row resets the count`);
  }
  // `dropped` obeys the same rule, but a `dropped` report ENDS the lane (lib/program/report.js) and an
  // ended lane never reaches the stall step at all — so there is nothing left to reset there.
});

test('a NEW landing job id resets the count — the durable form of a commit', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  seedCount(w, 9, T0);
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, readLandingJob: () => null, readRunnerAlive: () => true,
  });

  clock.set(T0); // baseline
  await watchdog.tickOnce();
  assert.equal(countOf(w), 9, 'the baseline tick records job-1 and resets nothing');

  await report(w, { at: T0 + MIN, summary: 'landed the work', landingJobId: 'job-2' });
  clock.set(T0 + MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 0, 'a job id the previous tick had not seen is new durable work: 9 → 0');
});

test('a WAIT on a NEW landing job still resets — the commit is the progress', async () => {
  // The one place the two clauses meet. The first excludes `waiting` (a HOLD), but the second keys on the
  // landing job id, and a report that names a job id it had not named before is the durable record of a
  // commit. lib/program/report.js writes exactly this
  // shape for a lane that pushed and is now waiting on its own job, and it must recover too; the count
  // is still exempt from CLIMBING while that job is in flight (the exemption at the increment branch).
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { state: 'waiting', at: T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  seedCount(w, 7, T0);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock });

  clock.set(T0);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 7, 'baseline tick');

  await report(w, { state: 'waiting', at: T0 + MIN, waitingOn: { kind: 'landing_job', id: 'job-2' } });
  clock.set(T0 + MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 0, 'job-2 is a commit the previous tick had not seen: 7 → 0');
});

test('raw session activity that moves every tick does NOT reset the count — it decays by one', async () => {
  // THE GUARD. `laneActivityMs` takes the MAX of the newest report time and the session's/workers'
  // `lastActivityAt`, so a reset keyed on `progressed` would let a lane clear its own count forever by
  // grinding ordinary tool calls without ever reporting. Nothing here is a new report row.
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  seedCount(w, 5, T0);
  const tool = { at: T0 };
  const { watchdog } = makeWatchdog({
    db: w.db, store: w.store, clock, lastActivityAt: () => tool.at,
  });

  clock.set(T0);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 5, 'the first tick only records the baseline');

  const seen = [];
  for (const m of [1, 2, 3]) {
    tool.at = T0 + m * MIN; // the session touched a tool: the stamp moves forward on EVERY tick
    clock.set(T0 + m * MIN);
    await watchdog.tickOnce();
    seen.push(countOf(w));
  }
  assert.deepEqual(seen, [4, 3, 2], 'activity alone is the weaker signal: it decays by one, 5 → 4 → 3 → 2');
  assert.ok(seen.every((count) => count > 0), 'no tick whose only evidence is a tool call ever reaches 0');
});

test('a `waiting` report is a HOLD — blocked on someone else never resets the count', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  seedCount(w, 6, T0);
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock });

  clock.set(T0);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 6, 'baseline tick');

  await report(w, { state: 'waiting', at: T0, waitingOn: { kind: 'lane', ticket_id: 'other-lane' } });
  clock.set(T0);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 6, 'the lane is blocked on another lane: the count holds, it is not reset to 0');

  // A second hold 5 min later moves the activity stamp, which is the OLD, weaker signal: the count decays
  // by one exactly as it did before this change. A hold is never a reset, and never an increment either.
  await report(w, { state: 'waiting', at: T0 + 5 * MIN, waitingOn: { kind: 'lane', ticket_id: 'other-lane' } });
  clock.set(T0 + 5 * MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 5, 'a hold decays by one like any activity movement — it never resets');
});

test('a high count clears in ONE tick after a genuine report, and T3 stops firing', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  seedCount(w, 24, T0); // a synthetic high count
  const { watchdog } = makeWatchdog({ db: w.db, store: w.store, clock });

  clock.set(T0);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 24, 'the process\'s first tick is a baseline — it resets nothing');
  assert.equal(
    escalationTrigger({ lane: laneRow(w), reports: latestReports(w.db, w.ticketId, 5), stallCount: 24 }).trigger,
    'T3', 'the stuck counter is what the ledger reads as `escalation_due`',
  );

  await report(w, { at: T0 + MIN, summary: 'the work landed into the queue', landingJobId: 'job-1' });
  clock.set(T0 + MIN);
  // BOUNDED loop with an iteration ceiling: a regression back to decay-by-one would need many ticks, so
  // it FAILS here instead of hanging.
  let ticks = 0;
  for (; ticks < 5; ticks += 1) {
    await watchdog.tickOnce();
    if (countOf(w) === 0) break;
  }
  assert.ok(ticks < 5, 'the count must clear in ONE tick, not decay one per tick toward zero');
  assert.equal(countOf(w), 0, 'a high count → 0');
  const after = escalationTrigger({
    lane: laneRow(w), reports: latestReports(w.db, w.ticketId, 5), stallCount: countOf(w),
  });
  assert.notEqual(after && after.trigger, 'T3', 'no T3 for this lane: the Stop-hook wake loop is over');
  assert.equal(after, null, 'and nothing else escalates for it either');
});

test('the fix makes the counter recover faster, never unreachable — silence still alerts', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  seedCount(w, 24, T0);
  const { watchdog, alerts } = makeWatchdog({ db: w.db, store: w.store, clock });

  clock.set(T0);
  await watchdog.tickOnce();
  await report(w, { at: T0 + MIN, summary: 'a genuine report' });
  clock.set(T0 + MIN);
  await watchdog.tickOnce();
  assert.equal(countOf(w), 0, 'reset');

  // Then the lane goes quiet again: the counter must still climb to the alert threshold and alert ONCE.
  const climbs = [];
  for (const m of [22, 42, 62]) {
    clock.set(T0 + m * MIN);
    await watchdog.tickOnce();
    climbs.push(countOf(w));
  }
  assert.deepEqual(climbs, [1, 2, 3], 'a silent lane past stallIdleMs still increments');
  assert.equal(alerts.length, 1, 'and still alerts once per episode at stallAlertAt');
  assert.equal(alerts[0].alert.type, 'stall');
  assert.equal(alerts[0].alert.stall_count, 3);
});

test('the first tick after a restart resets nothing — the count survives until a NEW row appears', async () => {
  const w = world();
  const clock = fakeClock(T0);
  await report(w, { at: T0, summary: 'opening report' });
  seedCount(w, 24, T0);

  // A process that starts while the lane is quiet: its first tick has no previous report to compare
  // against, so it records the baseline and resets nothing — today's answer (no progress, no decay).
  const first = makeWatchdog({ db: w.db, store: w.store, clock });
  clock.set(T0);
  await first.watchdog.tickOnce();
  assert.equal(countOf(w), 24, 'the restart tick does not clear a seeded count');
  clock.set(T0 + 30 * MIN);
  await first.watchdog.tickOnce();
  assert.equal(countOf(w), 25, 'and the lane still climbs while it is silent');

  // A RESTART (fresh in-memory stallState) mid-flight: the report row from before the restart is history,
  // not progress. The count clears on the first tick that sees a row this process had not seen.
  const second = makeWatchdog({ db: w.db, store: w.store, clock });
  clock.set(T0 + 60 * MIN);
  await second.watchdog.tickOnce();
  assert.equal(countOf(w), 26, 'the first tick of the new process resets nothing either');
  await report(w, { at: T0 + 61 * MIN, summary: 'work landed' });
  clock.set(T0 + 61 * MIN);
  await second.watchdog.tickOnce();
  assert.equal(countOf(w), 0, 'the first tick that sees a NEW report row clears the count');
});
