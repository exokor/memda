'use strict';
const S = require('../state');
const piso = require('../parts/01-iso');
const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const EM = 'sess-em';
const MIN = 60_000;
// Synthetic owner-ask fixtures (not a real session): the ask text, its how-to-answer line and the ids.
const OQ_TEXT = 'Say "go" and I will run the read-only check of the worktrees?';
const OQ_HOW = 'Reply "go" or "stop".';
const OQ_EM = 'sess-oq-em';
const HOUR = 3600_000;



// @test-inputs: ../../../lib/program/watchdog.js ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/owner-questions.js ../../../lib/program/owner-question-reminders.js ../../../lib/program/watchdog-wiring.js ../../../lib/program/events/

// The program watchdog: `main_diverged` reaches only the active
// programs that hold at least one open lane, and a 0-lane program never hears it.
//
// Tier: unit. The watchdog is driven through its real entry point (createWatchdog) over an in-memory
// SQLite handle with the real program store, and every platform fact (the clock, per-session
// activity, the landing job reader, main divergence, host load) plus the alert SINK is a fake — so
// this file never opens a port, never spawns a process, never requires ../db or ../lib/api-router,
// and never reads the wall clock for a decision. Thresholds are asserted against the shipped
// constants: a test that hard-coded 20 minutes would pass while the code disagreed with it.






{ const __split_t = require('../../../lib/storage/program-store'); S.createProgramStore = __split_t.createProgramStore; }
{ const __split_t = require('../../../lib/program/report'); S.recordReport = __split_t.recordReport; }
{ const __split_t = require('../../../lib/program/watchdog'); S.createWatchdog = __split_t.createWatchdog; S.WATCHDOG = __split_t.WATCHDOG; S.WAIT_RESOLVED_STATES = __split_t.WAIT_RESOLVED_STATES; S.jobSettledAtMs = __split_t.jobSettledAtMs; S.loadHysteresisEnabled = __split_t.loadHysteresisEnabled; }
// The reminder tick. The schedule itself is the store's
// (lib/program/owner-questions.js), so the tests below run the REAL owner-question instance over an
// in-memory handle rather than re-stating the ages here.
{ const __split_t = require('../../../lib/program/owner-questions'); S.createOwnerQuestions = __split_t.createOwnerQuestions; S.REMIND_MAX = __split_t.REMIND_MAX; }
{ const __split_t = require('../../../lib/program/owner-question-reminders'); S.createOwnerQuestionReminders = __split_t.createOwnerQuestionReminders; S.REMINDER_LABEL = __split_t.REMINDER_LABEL; }
{ const __split_t = require('../../../lib/program/watchdog-wiring'); S.ownerQuestionReminderDeps = __split_t.ownerQuestionReminderDeps; S.startOwnerQuestionReminderLoop = __split_t.startOwnerQuestionReminderLoop; S.createStallEscalation = __split_t.createStallEscalation; }
// `getLane` is the durable row the stall
// hook's de-dup reads back, and the source-slice pair is the pin on the wiring itself.
{ const __split_t = require('../../../lib/program/store-read'); S.getLane = __split_t.getLane; }
{ const __split_t = require('../../helpers/source-slice'); S.readLogicalSource = __split_t.readLogicalSource; S.extractFunctionSource = __split_t.extractFunctionSource; S.maskStringsAndComments = __split_t.maskStringsAndComments; }

S.OPEN_DBS = [];
test.after(() => {
  for (const db of S.OPEN_DBS) db.close();
});


S.T0 = Date.parse('2026-11-05T12:00:00.000Z');


// --- constants ------------------------------------------------------------------------------------

test('WATCHDOG is verbatim, and the wait-resolved states are the settled ones', () => {
  assert.deepEqual({ ...S.WATCHDOG }, {
    tickMs: 60_000,
    stallIdleMs: 20 * 60_000,
    stallAlertAt: 3,
    waitResolvedGraceMs: 10 * 60_000,
    mainDivergedMs: 60 * 60_000,
    loadPerCoreAlert: 1.5,
    // The hysteresis — the clear line, how long it must hold, and the
    // per-program gap between two alerts.
    loadPerCoreClear: 1.0,
    loadClearHoldMs: 15 * 60_000,
    hostAlertMinGapMs: 2 * 3600_000,
  });
  // `canceled` joins the
  // settled set — a canceled job is terminal, and leaving it out exempted its lane from the stall
  // count forever. The runner-liveness half of "in flight" is covered in
  // tests/program-watchdog-landing-alive.test.js.
  // `parked_conflict` joins the settled set for the same reason `canceled` did — a park IS terminal (the job left the queue).
  assert.deepEqual([...S.WAIT_RESOLVED_STATES], ['landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
  assert.equal(S.jobSettledAtMs(piso.landedJob('j1', S.T0 + MIN)), S.T0 + MIN);
  assert.equal(S.jobSettledAtMs({ state: 'landed', timestamps: { queued: piso.iso(S.T0) } }), S.T0, 'falls back to queued');
  assert.equal(S.jobSettledAtMs({ state: 'landed' }), null, 'no stamp is null, never a guess');
});

test('the hysteresis switch is ON unless CTM_WATCHDOG_LOAD_HYSTERESIS is exactly \'0\'', () => {
  assert.equal(S.loadHysteresisEnabled({}), true, 'unset is ON');
  assert.equal(S.loadHysteresisEnabled({ CTM_WATCHDOG_LOAD_HYSTERESIS: '1' }), true);
  // The requirement spells the read `!== '0'`, so every value but the literal '0' leaves the hysteresis on.
  assert.equal(S.loadHysteresisEnabled({ CTM_WATCHDOG_LOAD_HYSTERESIS: 'false' }), true, 'only \'0\' is off');
  assert.equal(S.loadHysteresisEnabled({ CTM_WATCHDOG_LOAD_HYSTERESIS: '0' }), false);
});

test('createWatchdog refuses a missing store, db or alert sink', () => {
  const router = piso.makeRouter();
  assert.throws(() => S.createWatchdog({ db: {}, router }), /deps\.store/);
  assert.throws(() => S.createWatchdog({ store: () => {}, router }), /deps\.db/);
  assert.throws(() => S.createWatchdog({ store: () => {}, db: {} }), /onWatchdogAlert/);
});

test('a database that never ran a program ticks empty instead of throwing', async () => {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const clock = piso.fakeClock();
  const { watchdog, alerts } = piso.makeWatchdog({ db, store: S.createProgramStore({ getCoreDb: () => db }), clock });
  assert.deepEqual(await watchdog.tickOnce(), { programs: 0, lanes: 0, alerts: 0, batches: 0 });
  assert.equal(alerts.length, 0);
});

// --- The batch close rule rides the watchdog's existing tick --------------------

test('tickOnce runs the injected closeDue with the tick clock and counts the batches it closed', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const seen = [];
  const { watchdog } = piso.makeWatchdog({
    db: w.db, store: S.createProgramStore({ getCoreDb: () => w.db }), clock,
    closeDue: async (nowMs) => { seen.push(nowMs); return ['bat_1', 'bat_2']; },
  });
  clock.set(S.T0);
  const summary = await watchdog.tickOnce();
  assert.deepEqual(seen, [S.T0], 'the sweep is handed the tick\'s own clock');
  assert.equal(summary.batches, 2);
});

test('no closeDue dep → the tick behaves exactly as before (batches 0, no throw)', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  const { watchdog } = piso.makeWatchdog({ db: w.db, store: S.createProgramStore({ getCoreDb: () => w.db }), clock });
  clock.set(S.T0);
  assert.equal((await watchdog.tickOnce()).batches, 0);
});

test('a throwing closeDue is reported and never aborts the tick', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  const { watchdog, alerts } = piso.makeWatchdog({
    db: w.db, store: S.createProgramStore({ getCoreDb: () => w.db }), clock,
    closeDue: async () => { throw new Error('store down'); },
  });
  clock.set(S.T0);
  const summary = await watchdog.tickOnce();
  assert.equal(summary.batches, 0);
  assert.equal(summary.programs, 1, 'the rest of the tick still ran');
  assert.equal(alerts.length, 0, 'a batch failure is not an owner alert');
});

test('tickOnce starts the batch loop DETACHED — it returns while the loop is still in flight', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let finished = false;
  const { watchdog } = piso.makeWatchdog({
    db: w.db, store: w.store, clock,
    runBatchLoop: async (nowMs) => { started.push(nowMs); await gate; finished = true; return { integrated: [], landed: [], failed: [], errors: [] }; },
  });

  clock.set(S.T0);
  const summary = await watchdog.tickOnce();

  assert.deepEqual(started, [S.T0], 'the loop is handed the tick\'s own clock');
  assert.equal(finished, false, 'an integration runs a full gate — the tick never waits for it');
  assert.deepEqual(Object.keys(summary).sort(), ['alerts', 'batches', 'lanes', 'programs'], 'the tick summary is unchanged');

  release();
  await piso.flush();
  assert.equal(finished, true, 'the loop really did run, detached');
});

test('a second tick while a loop is in flight starts NO second loop, and the next tick after it does', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { watchdog } = piso.makeWatchdog({
    db: w.db, store: w.store, clock,
    runBatchLoop: async (nowMs) => { started.push(nowMs); await gate; },
  });

  clock.set(S.T0);
  await watchdog.tickOnce();
  clock.set(S.T0 + MIN);
  await watchdog.tickOnce();
  assert.deepEqual(started, [S.T0], 'one loop at a time in this process');

  release();
  await piso.flush();
  clock.set(S.T0 + 2 * MIN);
  await watchdog.tickOnce();
  assert.deepEqual(started, [S.T0, S.T0 + 2 * MIN], 'the guard clears when the loop settles');
});

test('a rejecting batch loop is REPORTED and swallowed, and never aborts the tick', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const reported = [];
  const originalError = console.error;
  console.error = (...args) => { reported.push(args.map(String).join(' ')); };
  try {
    const started = [];
    const { watchdog, alerts } = piso.makeWatchdog({
      db: w.db, store: w.store, clock,
      runBatchLoop: async (nowMs) => { started.push(nowMs); throw new Error('integration exploded'); },
    });
    clock.set(S.T0);
    const summary = await watchdog.tickOnce();
    assert.equal(summary.programs, 1, 'the rest of the tick still ran');
    assert.equal(alerts.length, 0, 'a batch failure is not an owner alert');
    await piso.flush();
    assert.equal(started.length, 1);
    assert.ok(reported.some((line) => line.includes('batch loop failed')), 'the rejection is REPORTed');
    // The guard was released by the rejection, so the next tick tries again rather than going quiet.
    clock.set(S.T0 + MIN);
    await watchdog.tickOnce();
    await piso.flush();
    assert.equal(started.length, 2);
  } finally {
    console.error = originalError;
  }
});

test('no runBatchLoop dep → the tick behaves exactly as before (no loop, no throw)', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  const { watchdog } = piso.makeWatchdog({ db: w.db, store: w.store, clock });
  clock.set(S.T0);
  assert.deepEqual(await watchdog.tickOnce(), { programs: 1, lanes: 1, alerts: 0, batches: 0 });
  await piso.flush();
});

// --- Stall counting ------------------------------------------------------------------------

test('silent 20 min → stall_count 1, and the third tick past idle sends exactly ONE stall alert', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 }); // the lane's last evidence is its own report
  const sessionAt = { [w.laneSessionId]: S.T0 };
  const { watchdog, alerts } = piso.makeWatchdog({
    db: w.db, store: w.store, clock, lastActivityAt: (id) => sessionAt[id] ?? null,
  });

  clock.set(S.T0 + 20 * MIN);
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 1, 'silent 20 min → stall_count 1');
  assert.equal(alerts.length, 0, 'one stall is not yet an alert');

  clock.set(S.T0 + 40 * MIN);
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 2);
  assert.equal(alerts.length, 0);

  clock.set(S.T0 + 60 * MIN);
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 3);
  assert.equal(alerts.length, 1, 'exactly one alert at stallAlertAt');
  assert.deepEqual(alerts[0], {
    programId: w.programId,
    alert: { type: 'stall', lane: 'prog-one-lane', stall_count: 3, idle_ms: 60 * MIN },
  });

  clock.set(S.T0 + 61 * MIN);
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 4, 'the counter keeps climbing');
  assert.equal(alerts.length, 1, 'and does NOT re-alert until it decays and climbs back');
});

test('a report in between decrements the count by one, floored at 0, and re-arms the episode', async () => {
  const w = piso.world();
  const clock = piso.fakeClock();
  await piso.report(w, { at: S.T0 });
  const { watchdog, alerts } = piso.makeWatchdog({ db: w.db, store: w.store, clock, lastActivityAt: () => null });

  for (const at of [S.T0 + 20 * MIN, S.T0 + 40 * MIN, S.T0 + 60 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
  }
  assert.equal(Number(piso.laneRow(w).stall_count), 3);
  assert.equal(alerts.length, 1);

  // Progress: three reports, each seen by the next tick, decay 3 → 2 → 1 → 0.
  let n = 1;
  for (const at of [S.T0 + 61 * MIN, S.T0 + 62 * MIN, S.T0 + 63 * MIN]) {
    await piso.report(w, { at, summary: `progress ${n}` });
    clock.set(at);
    await watchdog.tickOnce();
    n += 1;
  }
  assert.equal(Number(piso.laneRow(w).stall_count), 0, 'decays by 1 per tick with progress, floored at 0');
  assert.equal(alerts.length, 1, 'a decayed episode does not re-alert by itself');

  // Silent again: the counter climbs back to the threshold and the NEW episode alerts once.
  for (const at of [S.T0 + 83 * MIN, S.T0 + 103 * MIN, S.T0 + 123 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
  }
  assert.equal(Number(piso.laneRow(w).stall_count), 3);
  assert.equal(alerts.length, 2, 'the second stall episode alerts again');
  assert.equal(alerts[1].alert.type, 'stall');
  assert.equal(alerts[1].alert.stall_count, 3);
});

test('an ENDED lane is never counted, even when it has been silent for an hour', async () => {
  const ended = piso.world({ programSlug: 'prog-ended' });
  // The lane ends the way lib/program/report.js's `dropped` report ends it.
  ended.mutate('programLaneUpdate', {
    ticketId: ended.ticketId,
    endedJson: JSON.stringify({ at: piso.iso(S.T0), by: 'em', outcome: 'stopped' }),
  });
  const clock = piso.fakeClock(S.T0 + 60 * MIN);
  const { watchdog, alerts } = piso.makeWatchdog({ db: ended.db, store: ended.store, clock, lastActivityAt: () => null });
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(ended).stall_count), 0, 'an ended lane is not watched');
  assert.equal(alerts.length, 0);
});

test('worker activity counts as the lane\'s activity when the workers table is readable', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 25 * MIN);
  await piso.report(w, { at: S.T0 });
  // "Its workers' activity if readable": worker_sessions lives in its own CTM domain, so
  // this fixture provides exactly the two columns the watchdog reads.
  w.db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT)');
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)')
    .run('worker-1', w.laneSessionId);
  const { watchdog } = piso.makeWatchdog({
    db: w.db,
    store: w.store,
    clock,
    lastActivityAt: (id) => (id === 'worker-1' ? S.T0 + 24 * MIN : null),
  });
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 0, 'a worker that moved 1 min ago is progress, not a stall');
});

test('a lane whose latest report names an in-flight landing job never counts a stall', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 60 * MIN);
  await piso.report(w, { at: S.T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  const { watchdog, alerts } = piso.makeWatchdog({
    db: w.db, store: w.store, clock, lastActivityAt: () => null,
    readLandingJob: (jobId) => (jobId === 'job-1' ? piso.jobRecord('job-1', 'in_progress') : null),
  });

  // Five ticks, 60-140 min of silence: without the guard every one of them counts a stall.
  for (const at of [S.T0 + 60 * MIN, S.T0 + 80 * MIN, S.T0 + 100 * MIN, S.T0 + 120 * MIN, S.T0 + 140 * MIN]) {
    clock.set(at);
    await watchdog.tickOnce();
  }
  assert.equal(Number(piso.laneRow(w).stall_count), 0, 'the queue, not the lane, bounds this wait');
  assert.equal(alerts.length, 0, 'no stall alert is sent');
});

test('the exemption releases the tick after the job settles — the lane stalls again', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 60 * MIN);
  await piso.report(w, { at: S.T0, summary: 'submitted the lane', landingJobId: 'job-1' });
  let job = piso.jobRecord('job-1', 'in_progress');
  const { watchdog, alerts } = piso.makeWatchdog({
    db: w.db, store: w.store, clock, lastActivityAt: () => null, readLandingJob: () => job,
  });

  clock.set(S.T0 + 60 * MIN);
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 0, 'still in flight');

  job = piso.jobRecord('job-1', 'landed');
  clock.set(S.T0 + 80 * MIN); // the lane has been silent 80 min by now
  await watchdog.tickOnce();
  assert.equal(Number(piso.laneRow(w).stall_count), 1, 'a settled job is no longer a wait — the stall counts');
  assert.equal(alerts.length, 0, 'one stall is not yet an alert');
});

test('an unreadable landing job is not a wait — absent, null and throwing readers all count', async () => {
  const cases = [
    ['absent reader', undefined],
    ['reader returns null', () => null],
    ['reader throws', () => { throw new Error('queue down'); }],
  ];
  for (const [label, readLandingJob] of cases) {
    const w = piso.world({ programSlug: `prog-${label.replace(/\W+/g, '-')}` });
    const clock = piso.fakeClock(S.T0 + 60 * MIN);
    await piso.report(w, { at: S.T0, summary: 'submitted the lane', landingJobId: 'job-1' });
    const { watchdog, alerts } = piso.makeWatchdog({
      db: w.db, store: w.store, clock, lastActivityAt: () => null, readLandingJob,
    });
    await watchdog.tickOnce();
    assert.equal(Number(piso.laneRow(w).stall_count), 1, `${label}: the stall counts as today`);
    assert.equal(alerts.length, 0, `${label}: one stall is not yet an alert`);
  }
});

// --- A resolved wait with no report ---------------------------------------------------------

test('a lane waiting on a job that landed 10 min ago with no report since alerts once', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 20 * MIN);
  await piso.report(w, { state: 'waiting', at: S.T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  assert.equal(JSON.parse(piso.laneRow(w).waiting_on_json).id, 'job-1', 'the waiting report set the lane wait');
  const job = piso.landedJob('job-1', S.T0 + 10 * MIN);
  const { watchdog, alerts } = piso.makeWatchdog({
    db: w.db, store: w.store, clock, readLandingJob: (jobId) => (jobId === 'job-1' ? job : null),
  });

  await watchdog.tickOnce();
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0], {
    programId: w.programId,
    alert: { type: 'wait_resolved_no_report', lane: 'prog-one-lane', job_id: 'job-1', settled_at: piso.iso(S.T0 + 10 * MIN) },
  });

  clock.advance(30 * MIN);
  await watchdog.tickOnce();
  clock.advance(30 * MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'one alert per (lane, job), ever');
});

test('inside the grace, a non-terminal job, and a report after the settle all stay silent', async () => {
  const insideGrace = piso.world({ programSlug: 'prog-grace' });
  const clock = piso.fakeClock(S.T0 + 5 * MIN);
  await piso.report(insideGrace, { state: 'waiting', at: S.T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  const a = piso.makeWatchdog({
    db: insideGrace.db, store: insideGrace.store, clock,
    readLandingJob: () => piso.landedJob('job-1', S.T0 + 1 * MIN),
  });
  await a.watchdog.tickOnce();
  assert.equal(a.alerts.length, 0, 'settled 4 min ago is inside the 10 min grace');

  const stillQueued = piso.world({ programSlug: 'prog-queued' });
  const b = piso.makeWatchdog({
    db: stillQueued.db, store: stillQueued.store, clock: piso.fakeClock(S.T0 + 60 * MIN),
    readLandingJob: () => ({ id: 'job-1', state: 'in_progress', timestamps: { started: piso.iso(S.T0) } }),
  });
  await piso.report(stillQueued, { state: 'waiting', at: S.T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  await b.watchdog.tickOnce();
  assert.equal(b.alerts.length, 0, 'a job that has not settled has not resolved the wait');

  const afterSettle = piso.world({ programSlug: 'prog-reported' });
  await piso.report(afterSettle, { state: 'waiting', at: S.T0, waitingOn: { kind: 'landing_job', id: 'job-1' } });
  await piso.report(afterSettle, { state: 'progress', at: S.T0 + 20 * MIN, summary: 'picked it up again' });
  const c = piso.makeWatchdog({
    db: afterSettle.db, store: afterSettle.store, clock: piso.fakeClock(S.T0 + 60 * MIN),
    readLandingJob: () => piso.landedJob('job-1', S.T0 + 10 * MIN),
  });
  await c.watchdog.tickOnce();
  assert.equal(c.alerts.length, 0, 'a report followed the settle — the lane is not silent');
});

test('main ahead past 60 min alerts every program WITH AN OPEN LANE once, carrying the count', async () => {
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const w = piso.multiWorld();
  const p1 = w.program('prog-alpha', 'em-alpha');
  const p2 = w.program('prog-beta', 'em-beta');
  const p3 = w.program('prog-token', 'em-token'); // an EM with no lane at all
  w.lane(p1, 'prog-alpha', { sessionId: 'tl-alpha' });
  w.lane(p2, 'prog-beta', { sessionId: 'tl-beta' });
  let divergence = { ahead: 2, since_ms: clock.t - 61 * MIN };
  const { watchdog, alerts } = piso.divergenceWatchdog(w, clock, () => divergence);

  const first = await watchdog.tickOnce();
  assert.equal(first.programs, 3, 'all three programs are active and were read');
  assert.equal(first.alerts, 1, 'ONE divergence step sent — the 0-lane program is not a recipient');
  assert.deepEqual(alerts.map((entry) => entry.programId).sort(), [p1, p2].sort(), 'only the programs with an open lane');
  for (const entry of alerts) {
    assert.equal(entry.alert.type, 'main_diverged');
    assert.equal(entry.alert.ahead, 2, 'the alert carries the count');
    assert.equal(entry.alert.since, piso.iso(divergence.since_ms));
  }

  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'one alert per divergence episode');

  // Cleared, then a NEW divergence: a new episode alerts again.
  divergence = null;
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2);
  divergence = { ahead: 1, since_ms: clock.t };
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'not yet past 60 min of the new episode');
  clock.advance(61 * MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 4, 'the new episode alerts both open-lane EMs again');
  assert.deepEqual([...new Set(alerts.slice(2).map((entry) => entry.alert.ahead))], [1]);

  // A one-commit divergence inside the hour never alerts.
  divergence = { ahead: 1, since_ms: clock.t };
  clock.advance(59 * MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 4);

  assert.ok(!alerts.some((entry) => entry.programId === p3), 'the 0-lane program\'s EM was never woken');
});

// One program with an open lane, one with none, main ahead past the threshold → exactly one
// alert, to the program that has the lane.
test('a 0-lane program is not a recipient — exactly one alert, to the program with the lane', async () => {
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const w = piso.multiWorld();
  const a = w.program('prog-a', 'em-a');
  w.lane(a, 'prog-a', { sessionId: 'tl-a' });
  const b = w.program('prog-b', 'em-b'); // 0 lanes
  const since = clock.t - 61 * MIN;
  const { watchdog, alerts } = piso.divergenceWatchdog(w, clock, () => ({ ahead: 3, since_ms: since }));

  const tick = await watchdog.tickOnce();
  assert.equal(tick.programs, 2);
  assert.equal(tick.lanes, 1, 'the 0-lane program contributes no lane to the tick');
  assert.deepEqual(alerts, [{ programId: a, alert: { type: 'main_diverged', ahead: 3, since: piso.iso(since) } }]);

  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'one alert for the episode, and B sent nothing on either tick');
});

// With NO open lane the step sends nothing AND does not mark the episode, so a program that
// gains its first lane inside the same episode is alerted on a later tick instead of being skipped.
test('no open lane → nothing sent and the episode stays alertable when a lane appears', async () => {
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const w = piso.multiWorld();
  const b = w.program('prog-b', 'em-b'); // 0 lanes
  const since = clock.t - 61 * MIN;      // ONE episode for the whole test
  const { watchdog, alerts } = piso.divergenceWatchdog(w, clock, () => ({ ahead: 2, since_ms: since }));

  const before = await watchdog.tickOnce();
  assert.equal(before.alerts, 0, 'no recipient → the divergence step sent nothing');
  assert.deepEqual(alerts, [], 'a 0-lane program gets nothing');

  clock.advance(MIN);
  assert.deepEqual(await watchdog.tickOnce(), { programs: 1, lanes: 0, alerts: 0, batches: 0 });
  assert.deepEqual(alerts, [], 'still nothing: the episode was NOT marked alerted');

  // B gains its first lane inside the SAME episode (same since_ms): the alert is not lost.
  w.lane(b, 'prog-b', { sessionId: 'tl-b' });
  clock.advance(MIN);
  const after = await watchdog.tickOnce();
  assert.equal(after.lanes, 1);
  assert.deepEqual(alerts, [{ programId: b, alert: { type: 'main_diverged', ahead: 2, since: piso.iso(since) } }]);

  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'and only once for that episode');
});

// "open lane" is an UNENDED lane anywhere — an all-ended program is a 0-lane program, and a
// lane whose machine_id names a box counts exactly like one on the hub.
test('ended lanes count as none; a lane on a box counts as open', async () => {
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const w = piso.multiWorld();
  const stopped = w.program('prog-stopped', 'em-stopped');
  const stoppedLane = w.lane(stopped, 'prog-stopped', { sessionId: 'tl-stopped' });
  w.mutate('programLaneUpdate', {
    ticketId: stoppedLane, endedJson: JSON.stringify({ at: piso.iso(S.T0), by: 'em', outcome: 'stopped' }),
  });
  const onBox = w.program('prog-box', 'em-box');
  w.lane(onBox, 'prog-box', { sessionId: 'tl-box', machineId: 'box-1' });

  const { watchdog, alerts } = piso.divergenceWatchdog(w, clock, () => ({ ahead: 1, since_ms: clock.t - 61 * MIN }));
  const tick = await watchdog.tickOnce();
  assert.equal(tick.programs, 2);
  assert.equal(tick.lanes, 1, 'the ended lane is not watched at all');
  assert.deepEqual(alerts.map((entry) => entry.programId), [onBox], 'a lane on a box is still an open lane');
});

// The production dep is
// async, so the tick must survive a REJECTED promise exactly as it survives a synchronous throw —
// "no evidence this tick", never a dead watchdog and never an aborted tick.
test('a mainDivergence dep that rejects yields no divergence alert and the tick completes', async () => {
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const sharedDb = new Database(':memory:');
  S.OPEN_DBS.push(sharedDb);
  const store = S.createProgramStore({ getCoreDb: () => sharedDb });
  const programId = store.mutate('programCreate', {
    slug: 'prog-reject', title: 'reject', emCtmSessionId: 'em-reject', charterJson: '{}', createdAt: piso.iso(S.T0),
  }).id;
  store.mutate('programLaneCreate', {
    programId, slug: 'prog-reject-lane', title: 'L', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 's', repoRoot: '/repo', ctmSessionId: 'tl-reject', createdAt: piso.iso(S.T0),
  });
  const { watchdog, alerts } = piso.makeWatchdog({
    db: sharedDb,
    store,
    clock,
    mainDivergence: () => Promise.reject(new Error('git rev-list failed')),
    // Both lanes busy, so this tick observes divergence alerts ALONE.
    lastActivityAt: () => clock.t,
  });

  const summary = await watchdog.tickOnce();
  assert.strictEqual(summary.programs, 1, 'the tick ran');
  assert.deepEqual(alerts, [], 'a rejected divergence dep is no divergence');

  // A resolved dep on the next tick still works: the rejection left no state behind.
  let divergence = { ahead: 2, since_ms: clock.t - 61 * MIN };
  const next = piso.makeWatchdog({
    db: sharedDb, store, clock,
    mainDivergence: () => Promise.resolve(divergence),
    lastActivityAt: () => clock.t,
  });
  await next.watchdog.tickOnce();
  assert.deepEqual(next.alerts.map((entry) => entry.alert.type), ['main_diverged']);
});

test('load1/cores above 1.5 while a lane lives alerts once per episode — and the episode ends only after 15 min at or under 1.0', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  await piso.report(w, { at: S.T0 + 61 * MIN });
  const loadRef = { load: { load1: 4, cores: 2 } }; // 2.0 per core
  const { watchdog, alerts } = piso.loadedWatchdog(w, clock, loadRef);

  await watchdog.tickOnce();
  assert.deepEqual(alerts, [{ programId: w.programId, alert: { type: 'host_overloaded', load1: 4, cores: 2 } }]);

  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'one alert per overload episode');

  // 1 minute at 0.5 per core is INSIDE the 15-minute hold: the episode is still open, so the rise
  // below is the SAME episode, not a new one (this is exactly the alert-storm behaviour the hold ends).
  loadRef.load = { load1: 1, cores: 2 };
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1);

  loadRef.load = { load1: 8, cores: 2 };
  clock.advance(MIN);
  await watchdog.tickOnce();
  assert.equal(alerts.length, 1, 'a rise inside the clear-hold is the same episode');

  // The clear line holds for the whole 15 minutes: NOW the episode is over.
  loadRef.load = { load1: 1, cores: 2 };
  for (let minute = 0; minute < 16; minute += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce();
  }
  loadRef.load = { load1: 8, cores: 2 };
  clock.set(S.T0 + 61 * MIN + 2 * 60 * MIN + 5 * MIN); // past the 2 h per-program gap
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'a new overload episode alerts again');
  assert.deepEqual(alerts[1].alert, { type: 'host_overloaded', load1: 8, cores: 2 });
});

test('load oscillating 1.4↔1.6 per core every 2 min for 6 h sends exactly ONE alert', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  await piso.report(w, { at: S.T0 + 61 * MIN });
  const loadRef = { load: { load1: 2.8, cores: 2 } };
  const { watchdog, alerts } = piso.loadedWatchdog(w, clock, loadRef);

  // 6 h at one tick per 2 min. 1.4 per core is ABOVE the clear line, so no hold ever accumulates and
  // the 1.6 ticks are the same episode: the oscillating shape that produced an alert per rise.
  for (let minute = 0; minute < 360; minute += 2) {
    loadRef.load = minute % 4 === 0 ? { load1: 2.8, cores: 2 } : { load1: 3.2, cores: 2 };
    await watchdog.tickOnce();
    clock.advance(2 * MIN);
  }

  assert.equal(alerts.length, 1, '180 ticks, one alert');
  assert.deepEqual(alerts[0], { programId: w.programId, alert: { type: 'host_overloaded', load1: 3.2, cores: 2 } });
});

test('the episode re-arms after 15 min at or under 1.0, but the 2 h per-program gap still silences it', async () => {
  const first = await piso.hysteresisRun({ riseAfterHoldMs: 1 * MIN, alertGapFromFirstMs: 33 * MIN });
  assert.equal(first.alerts.length, 1, 'a rise 33 min after the first alert is inside the 2 h gap');

  const second = await piso.hysteresisRun({ riseAfterHoldMs: 1 * MIN, alertGapFromFirstMs: 2 * 3600_000 });
  assert.equal(second.alerts.length, 2, 'past the gap the new episode is reported');
  assert.deepEqual(second.alerts[1].alert, { type: 'host_overloaded', load1: 4, cores: 2 });
});

test('the 2 h gap is PER PROGRAM — a program inside its gap stays quiet while another is told', async () => {
  // TWO programs on this host, over ONE store: prog-a hosts a lane here from the start, prog-b's lane
  // lives on a box until it is moved to the hub mid-test (the `hosting` set).
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const program = (slug, machineId) => {
    const programId = mutate('programCreate', {
      slug, title: slug, emCtmSessionId: EM, charterJson: '{}', createdAt: piso.iso(S.T0),
    }).id;
    const ticketId = mutate('programLaneCreate', {
      programId, slug: `${slug}-lane`, title: 'L', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 's', sourceMd: 's', repoRoot: '/repo', ctmSessionId: `${slug}-sess`,
      machineId, createdAt: piso.iso(S.T0),
    }).ticket_id;
    return { programId, ticketId };
  };
  const a = program('prog-a', undefined);
  const b = program('prog-b', 'box-1');
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  const loadRef = { load: { load1: 4, cores: 2 } };
  const { watchdog, alerts } = piso.loadedWatchdog({ db, store }, clock, loadRef);

  await watchdog.tickOnce(); // t0: only prog-a hosts a lane → only prog-a is told
  assert.deepEqual(alerts.map((entry) => entry.programId), [a.programId]);

  loadRef.load = { load1: 1, cores: 2 }; // at or under the clear line for the full 15 min
  for (let minute = 1; minute <= 16; minute += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce();
  }
  mutate('programLaneUpdate', { ticketId: b.ticketId, machineId: '' }); // prog-b's lane is hosted here now
  loadRef.load = { load1: 4, cores: 2 };
  await watchdog.tickOnce();
  assert.deepEqual(alerts.map((entry) => entry.programId), [a.programId, b.programId],
    'prog-b has no entry in the gap map, so it is told even though the episode above was prog-a\'s');
  await watchdog.tickOnce();
  assert.equal(alerts.length, 2, 'neither program is told twice');

  // The next episode, at t0+2h: prog-a's gap has expired, prog-b's (t0+17 min) has not.
  loadRef.load = { load1: 1, cores: 2 };
  for (let minute = 0; minute < 16; minute += 1) {
    clock.advance(MIN);
    await watchdog.tickOnce();
  }
  clock.set(S.T0 + 61 * MIN + 2 * 3600_000);
  loadRef.load = { load1: 4, cores: 2 };
  await watchdog.tickOnce();
  assert.deepEqual(alerts.map((entry) => entry.programId), [a.programId, b.programId, a.programId],
    'the gap is per program, not per host');
});

test('CTM_WATCHDOG_LOAD_HYSTERESIS=0 restores today\'s alert-per-rise behaviour', async () => {
  const previous = process.env.CTM_WATCHDOG_LOAD_HYSTERESIS;
  process.env.CTM_WATCHDOG_LOAD_HYSTERESIS = '0';
  try {
    // (1) The pre-hold episode: the moment the ratio comes back to or under 1.5 the episode is over, so
    // the very next rise alerts again — the test above, unchanged.
    const w = piso.world();
    const clock = piso.fakeClock(S.T0 + 61 * MIN);
    await piso.report(w, { at: S.T0 + 61 * MIN });
    const loadRef = { load: { load1: 4, cores: 2 } };
    const { watchdog, alerts } = piso.loadedWatchdog(w, clock, loadRef);
    await watchdog.tickOnce();
    assert.equal(alerts.length, 1);
    loadRef.load = { load1: 1, cores: 2 }; // 0.5 per core: the episode is over, flag or no flag
    clock.advance(MIN);
    await watchdog.tickOnce();
    loadRef.load = { load1: 8, cores: 2 };
    clock.advance(MIN);
    await watchdog.tickOnce();
    assert.equal(alerts.length, 2, 'with the flag off a one-minute dip ends the episode');

    // (2) The oscillation: every 1.6 rise alerts, so 6 h of 2-minute oscillation
    // is one alert per rise — the pre-fix behaviour, reproduced.
    const osc = piso.world({ programSlug: 'prog-osc' });
    const oscClock = piso.fakeClock(S.T0 + 61 * MIN);
    await piso.report(osc, { at: S.T0 + 61 * MIN });
    const oscRef = { load: { load1: 2.8, cores: 2 } };
    const oscWatchdog = piso.loadedWatchdog(osc, oscClock, oscRef);
    for (let minute = 0; minute < 360; minute += 2) {
      oscRef.load = minute % 4 === 0 ? { load1: 2.8, cores: 2 } : { load1: 3.2, cores: 2 };
      await oscWatchdog.watchdog.tickOnce();
      oscClock.advance(2 * MIN);
    }
    assert.equal(oscWatchdog.alerts.length, 90, 'alert per rise, exactly as before the hold');
  } finally {
    if (previous === undefined) delete process.env.CTM_WATCHDOG_LOAD_HYSTERESIS;
    else process.env.CTM_WATCHDOG_LOAD_HYSTERESIS = previous;
  }
});

test('an overloaded host with no live lane here is silent, and a null sample is silent', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 61 * MIN);
  await piso.report(w, { at: S.T0 + 61 * MIN });
  // The lane lives on a BOX, so this machine hosts no lane ("hosting a lane").
  w.mutate('programLaneUpdate', { ticketId: w.ticketId, machineId: 'box-1' });
  const overloaded = piso.makeWatchdog({ db: w.db, store: w.store, clock, hostLoad: () => ({ load1: 9, cores: 2 }) });
  await overloaded.watchdog.tickOnce();
  assert.equal(overloaded.alerts.length, 0);

  const noSample = piso.world({ programSlug: 'prog-null' });
  const c = piso.makeWatchdog({ db: noSample.db, store: noSample.store, clock: piso.fakeClock(S.T0), hostLoad: () => null });
  await c.watchdog.tickOnce();
  assert.equal(c.alerts.length, 0);
});

// --- the loop -------------------------------------------------------------------------------------

test('startLoop ticks on the injected interval, is unref\'d, never overlaps and stop() is idempotent', async () => {
  const w = piso.world();
  const clock = piso.fakeClock(S.T0 + 25 * MIN);
  await piso.report(w, { at: S.T0 });
  const { watchdog } = piso.makeWatchdog({ db: w.db, store: w.store, clock, lastActivityAt: () => null });

  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const created = [];
  const cleared = [];
  let unrefCalls = 0;
  let fire = null;
  global.setInterval = (fn, ms) => {
    fire = fn;
    const handle = { ms, unref() { unrefCalls += 1; return this; } };
    created.push(handle);
    return handle;
  };
  global.clearInterval = (handle) => { cleared.push(handle); };
  try {
    const loop = await watchdog.startLoop({ intervalMs: 5, onError: () => { throw new Error('onError must not run'); } });
    assert.equal(typeof loop.stop, 'function');
    assert.equal(created.length, 1);
    assert.equal(created[0].ms, 1_000, 'the interval is floored so a bad value cannot spin');
    assert.equal(unrefCalls, 1, 'the timer never holds the process open');
    fire();
    assert.equal(Number(piso.laneRow(w).stall_count), 1, 'the loop ran a tick');
    loop.stop();
    loop.stop();
    assert.deepEqual(cleared, [created[0]], 'stop() clears once and is idempotent');
    fire();
    assert.equal(Number(piso.laneRow(w).stall_count), 1, 'no tick after stop()');
  } finally {
    global.setInterval = realSet;
    global.clearInterval = realClear;
  }
});

test('startLoop reports a failing tick through onError and never throws into the timer', async () => {
  const errors = [];
  const watchdog = S.createWatchdog({
    db: {},
    store: () => {},
    router: piso.makeRouter(),
    // A clock that fails is the one thing outside every guard in tickOnce: the loop must hand it to
    // onError rather than let it escape into the timer.
    now: () => { throw new Error('clock down'); },
  });
  const realSet = global.setInterval;
  let fire = null;
  global.setInterval = (fn) => { fire = fn; return { unref: () => {} }; };
  // The loop's tick is async (tickOnce awaits the store's promise), so a fired tick reports through
  // onError one microtask later: flushing is what keeps "does not throw into the timer" observable.
  const flushTick = () => new Promise((resolve) => { setImmediate(resolve); });
  try {
    const loop = await watchdog.startLoop({ intervalMs: 60_000, onError: (error) => errors.push(error) });
    assert.doesNotThrow(() => fire());
    await flushTick();
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /clock down/);
    assert.doesNotThrow(() => fire(), 'a still-failing tick never escapes the loop');
    await flushTick();
    assert.equal(errors.length, 2);
    loop.stop();
    fire();
    assert.equal(errors.length, 2, 'no tick after stop()');
  } finally {
    global.setInterval = realSet;
  }
});

// --- The reminder tick -----------------
// The reminder tick: 30 min, 2 h, 6 h, 24 h, then every 24 h; an owner prompt restarts the clock; a
// closed row never reminds. The per-row cap of 8 was removed, so the
// daily cadence runs forever — REMIND_MAX is still exported for
// lib/progress-ledger.js's own schedule, but it no longer stops a reminder. The ages live in
// lib/program/owner-questions.js, so these tests drive the REAL store over an in-memory handle with a
// counter clock and record the two deliveries the wiring would make (the browser frame, the phone
// push) — no timer, no port, no waits.

// The ages for reminders 1..8, read off the store's own schedule (REMIND_AGES_MS + a day each).
S.OQ_OFFSETS = [30 * MIN, 2 * HOUR, 6 * HOUR, 24 * HOUR, 48 * HOUR, 72 * HOUR, 96 * HOUR, 120 * HOUR];
// Reminders 9..11 — past the OLD cap of 8 the same schedule keeps producing one a day.
S.OQ_TICKS = [...S.OQ_OFFSETS, 144 * HOUR, 168 * HOUR, 192 * HOUR];

test('reminders fire at 30 min, 2 h, 6 h, 24 h then daily, and keep going past the old cap of 8', async () => {
  const w = piso.reminderWorld();
  const question = 'Q'.repeat(200);
  const opened = await w.questions.open({ ask: 'Do you want me to run the read-only check now?', askerSessionId: OQ_EM, question, howToAnswer: OQ_HOW });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.question.id;

  assert.ok(S.OQ_TICKS.length > S.REMIND_MAX, 'the schedule under test runs PAST the old cap of 8');
  for (const [index, offset] of S.OQ_TICKS.entries()) {
    // Nothing is due one millisecond before the age...
    w.clock.ms = S.T0 + offset - 1;
    assert.equal(await w.reminders.tick(), 0, `not due 1 ms before reminder ${index + 1} (${offset} ms)`);
    // ...and exactly one reminder is due AT the age.
    w.clock.ms = S.T0 + offset;
    assert.equal(await w.reminders.tick(), 1, `reminder ${index + 1} fires at ${offset} ms`);
  }

  // There is NO cap — the row reminded more times than the old REMIND_MAX and is still counting.
  assert.equal(w.frames.length, S.OQ_TICKS.length);
  assert.equal(w.pushes.length, S.OQ_TICKS.length);
  assert.equal(w.ops.filter((op) => op === 'ownerQuestionMarkReminded').length, S.OQ_TICKS.length);
  assert.deepEqual(piso.remindCounts(w), [{ asker_session_id: OQ_EM, remind_count: S.OQ_TICKS.length }]);

  // The frame: reason owner_question, the question as the snippet (clipped), live-confirmed —
  // the exact shape lib/idle-notify.js broadcasts, so the client's toast/sound/dedupe path applies.
  const first = w.frames[0];
  assert.equal(first.type, 'waiting-for-input');
  assert.equal(first.id, OQ_EM);
  assert.equal(first.reason, 'owner_question');
  assert.equal(first.label, S.REMINDER_LABEL);
  assert.equal(first.snippet, question.slice(0, 160));
  assert.equal(first.snippet.length, 160, 'the snippet is clipped to the banner size');
  assert.equal(first.liveConfirmed, true);
  assert.equal(first.timestamp, S.T0 + S.OQ_TICKS[0]);
  // One fingerprint per (row, reminder number): a later reminder is never eaten by the 30 s dedupe.
  assert.deepEqual(w.frames.map((frame) => frame.fingerprint), S.OQ_TICKS.map((_, i) => `oq:${id}:${i + 1}`));
  assert.deepEqual(w.frames.map((frame) => frame.timestamp), S.OQ_TICKS.map((offset) => S.T0 + offset));

  // The push is the idle-notify call, one per reminder, with the 64-char private preview.
  assert.deepEqual(w.pushes[0], {
    sessionId: OQ_EM, source: 'owner-question-reminder', createdAt: S.T0 + S.OQ_TICKS[0], privatePreview: question.slice(0, 64),
  });
  assert.equal(w.pushes[0].privatePreview.length, 64);
  assert.deepEqual(w.pushes.map((push) => push.createdAt), S.OQ_TICKS.map((offset) => S.T0 + offset));
});

test('an owner prompt at 1 h moves the next reminder to 1 h 30 min', async () => {
  const w = piso.reminderWorld();
  const opened = await w.questions.open({ ask: OQ_TEXT, askerSessionId: OQ_EM, question: OQ_TEXT, howToAnswer: OQ_HOW });

  // The owner types at 1 h. The open row is re-keyed from the prompt's OWN time — the state a process
  // that was down across the 30-min mark comes back in (no reminder has been delivered yet).
  w.clock.ms = S.T0 + HOUR;
  assert.equal(await w.questions.noteOwnerPrompt(OQ_EM, S.T0 + HOUR), 1, 'one open row re-keyed');
  assert.equal(
    w.db.prepare('SELECT schedule_base_ms FROM owner_questions WHERE id = ?').get(opened.question.id).schedule_base_ms,
    S.T0 + HOUR, 'the schedule base is the prompt\'s time, not the ask time',
  );

  assert.equal(await w.reminders.tick(), 0, 'nothing is due AT the prompt');
  w.clock.ms = S.T0 + HOUR + 29 * MIN + 59_000;
  assert.equal(await w.reminders.tick(), 0, '29:59 after the prompt is not yet the half-hour mark');
  w.clock.ms = S.T0 + HOUR + 30 * MIN;
  assert.equal(await w.reminders.tick(), 1, 'the half-hour reminder counts from the prompt');
  assert.equal(w.frames[0].timestamp, S.T0 + HOUR + 30 * MIN);
  assert.equal(w.frames[0].reason, 'owner_question');
});

test('a closed question never reminds', async () => {
  const w = piso.reminderWorld();
  const opened = await w.questions.open({ ask: OQ_TEXT, askerSessionId: OQ_EM, question: OQ_TEXT, howToAnswer: OQ_HOW });
  const closed = await w.questions.close({
    callerSessionId: OQ_EM, id: opened.question.id, state: 'withdrawn', reason: 'the owner answered in the terminal',
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));

  w.clock.ms = S.T0 + 30 * HOUR; // past every age up to 24 h
  assert.equal(await w.reminders.tick(), 0);
  assert.deepEqual(w.frames, []);
  assert.deepEqual(w.pushes, []);
  assert.deepEqual(piso.remindCounts(w), [{ asker_session_id: OQ_EM, remind_count: 0 }]);
});