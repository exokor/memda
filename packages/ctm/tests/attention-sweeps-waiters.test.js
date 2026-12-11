'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/landing/rewake-watch.js ../lib/program/watchdog.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/attention.js

// The landing
// outcome attention is a RECIPIENT SET (submitter ∪ declared waiters), an ABSENT submitter still hears
// it, and a stale watcher lock does not suppress it.
// The first pass after a CTM start re-reads every job file, so an outcome that
// settled before this process started — by more than OUTCOME_FRESH_GRACE_MS — is history and is raised
// for nobody, while the holder's own `job.attention` notice is untouched.
//
// Tier: unit. The router is a fake (an in-process record sink, no CTM, no port, no session), the
// landing readers are the real ones over a temp directory, and the waiter reader is the production
// createWaitersOf over an in-memory SQLite handle whose program tables come from the real store
// (lib/storage/program-store.js, which runs lib/migrations/v64-program-store.js#ensureProgramStoreSchema
// on its first read) — the same fixture tests/program-watchdog.test.js and
// tests/attention-contract.test.js build. Hygiene rules no process.env at module scope, every
// handle closed in test.after, every temp root removed there too.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  createAttentionSweeps, createLandingReads, createWaitersOf, storedAttentionIsCurrent,
  OUTCOME_FRESH_GRACE_MS,
} = require('../lib/program/attention-sweeps');
// test-reach: require the declaring module, not the program/watchdog barrel that re-exports it
// (watchdog.js:310 destructures both from ./landing-job-of and re-exports them at :1426).
const { landingJobIdOf, inFlightLandingJob } = require('../lib/program/landing-job-of');
const { attentionId } = require('../lib/attention');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const EM = 'sess-em';
const SUBMITTER = 'sess-submitter-1';
const WAITER = 'sess-waiter-1';
const JOB = '01mjobwake';
const OTHER_JOB = '01mjobother';
const T0 = 1_000_000;

function iso(ms) {
  return new Date(ms).toISOString();
}

// --- the program store world ----------------------------------------------------------------------

function openProgramStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  return { db, mutate: (op, args) => store.mutate(op, args) };
}

function addProgram(w, { state = 'active' } = {}) {
  return w.mutate('programCreate', {
    title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}', state, createdAt: iso(T0),
  }).id;
}

function addLane(w, programId, {
  session = WAITER, machineId = null, waitingOnJson = null, endedJson = null, slug = 'lane-one',
} = {}) {
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: session,
    machineId, waitingOnJson, createdAt: iso(T0),
  }).ticket_id;
  if (endedJson !== null) {
    w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(endedJson), updatedAt: iso(T0) });
  }
  return ticketId;
}

function addReport(w, ticketId, {
  session = WAITER, at = T0, state = 'waiting', waitingOnJson = null, landingJobId = null,
} = {}) {
  return w.mutate('programReportAppend', {
    ticketId, ctmSessionId: session, state, summary: 'waiting on the landing job',
    waitingOnJson, landingJobId, at: iso(at),
  }).id;
}

// --- the landing side -----------------------------------------------------------------------------

async function tempLandingRoot() {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-waiters-'));
  TEMP_DIRS.push(base);
  const root = path.join(base, 'landing');
  await fs.promises.mkdir(path.join(root, 'jobs'), { recursive: true });
  return root;
}

// `rename` moves the DIRECTORY's mtime, which is what makes a second pass re-read the file.
async function writeJob(root, job, { rename = false } = {}) {
  const dir = path.join(root, 'jobs');
  const body = `${JSON.stringify(job, null, 2)}\n`;
  if (!rename) {
    await fs.promises.writeFile(path.join(dir, `${job.id}.json`), body);
    return;
  }
  const tmp = path.join(dir, `.${job.id}.${process.pid}.tmp`);
  await fs.promises.writeFile(tmp, body);
  await fs.promises.rename(tmp, path.join(dir, `${job.id}.json`));
}

function terminalJob(overrides = {}) {
  return {
    id: JOB, state: 'landed', branch: 'design/x', tip: 'deadbeef',
    submittedBy: { session: SUBMITTER }, ...overrides,
  };
}

/** The same job with the queue's own terminal stamp: `timestamps` is keyed by the state it entered. */
function settledJob(settledAtMs, overrides = {}) {
  return terminalJob({ timestamps: { landed: iso(settledAtMs) }, ...overrides });
}

/** The fake router: every record raised in the pass, in order. `hasAttention` is always false, so the
 *  count of records IS the count of notices this pass decided on. */
function fakeRouter() {
  const raised = [];
  return {
    raised,
    raiseAttention: async (record) => { raised.push(record); return raised.length; },
    hasAttention: () => false,
  };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
}

/** A sweep over one temp root with the real job reader and injected liveness/watcher/waiter readers.
 * `now` is the clock the sweep is CREATED with; unless a test says otherwise. */
function makeSweeps({
  router, root, waitersOf, isSessionLive = () => true, hasLiveWatcher = async () => false, now,
}) {
  // The session list is an explicit dependency now. These tests drive the sweep from a temp
  // root they name themselves, so the session list is deliberately empty.
  const reads = createLandingReads({}, { listSessions: () => [] });
  return createAttentionSweeps({
    router,
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive,
    hasLiveWatcher,
    waitersOf,
    now: typeof now === 'function' ? now : fakeClock().now,
  });
}

// A declared waiter hears the outcome

test('a lane whose newest report names the job via waiting_on {landing_job} gets the outcome, and the submitter is named', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const ticketId = addLane(w, programId, { session: WAITER });
  addReport(w, ticketId, { waitingOnJson: { kind: 'landing_job', id: JOB } });
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const waitersOf = createWaitersOf(() => w.db, landingJobIdOf);
  assert.deepEqual(await waitersOf(JOB), [WAITER], 'the production reader finds the lane');

  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();

  assert.equal(router.raised.length, 2, 'the submitter AND the waiter');
  const [submitterRecord, waiterRecord] = router.raised;
  assert.equal(submitterRecord.session, SUBMITTER);
  assert.equal(submitterRecord.detail, `Landing job ${JOB} (design/x) landed.`);
  assert.equal(waiterRecord.session, WAITER);
  assert.equal(waiterRecord.source, 'landing');
  assert.equal(waiterRecord.item, JOB);
  assert.equal(waiterRecord.reason, 'outcome:landed');
  assert.equal(
    waiterRecord.detail,
    `Landing job ${JOB} (design/x) landed — submitted by session ${SUBMITTER.slice(0, 8)};`
    + ' your report said you were waiting on it.',
  );
  assert.equal(waiterRecord.next_step, 'continue your plan for the landed work.');
  // The deterministic id is the same holder id for both recipients — the DEDUP is per target.
  assert.equal(waiterRecord.id, attentionId({ source: 'landing', item: JOB, reason: 'outcome:landed', cause: 'deadbeef' }));
  assert.equal(waiterRecord.id, submitterRecord.id);
  assert.equal(waiterRecord.raised_at, iso(T0));
});

test('the same via the report landing_job_id column, and the NEWEST report is the one that counts', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const ticketId = addLane(w, programId, { session: WAITER });
  addReport(w, ticketId, { at: T0, waitingOnJson: { kind: 'landing_job', id: OTHER_JOB } });
  addReport(w, ticketId, { at: T0 + 10, landingJobId: JOB });
  const waitersOf = createWaitersOf(() => w.db, landingJobIdOf);
  assert.deepEqual(await waitersOf(JOB), [WAITER], 'the newer report (landing_job_id) wins');

  const root = await tempLandingRoot();
  await writeJob(root, terminalJob({ state: 'failed', tip: null, reason: 'gate_failed' }));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();

  assert.equal(router.raised.length, 2);
  const waiterRecord = router.raised[1];
  assert.equal(waiterRecord.session, WAITER);
  assert.equal(waiterRecord.reason, 'outcome:failed');
  // The cause is never a FIELD on the record — it rides the deterministic id.
  assert.equal(waiterRecord.id, attentionId({ source: 'landing', item: JOB, reason: 'outcome:failed', cause: null }));
  assert.equal(
    waiterRecord.detail,
    `Landing job ${JOB} (design/x) failed: gate_failed — submitted by session ${SUBMITTER.slice(0, 8)};`
    + ' your report said you were waiting on it.',
  );
  assert.equal(waiterRecord.next_step, `land inspect ${JOB}`);
});

// A lane waiting on something else hears nothing

test('a lane whose newest report names a DIFFERENT job (or a non-landing wait) gets nothing', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const otherJob = addLane(w, programId, { session: 'sess-other-job', slug: 'lane-other-job' });
  addReport(w, otherJob, { session: 'sess-other-job', landingJobId: OTHER_JOB });
  const nonLanding = addLane(w, programId, { session: 'sess-non-landing', slug: 'lane-non-landing' });
  addReport(w, nonLanding, { session: 'sess-non-landing', waitingOnJson: { kind: 'ask', id: JOB } });
  const laneLevel = addLane(w, programId, { session: 'sess-lane-level', slug: 'lane-lane-level', waitingOnJson: { kind: 'landing_job', id: OTHER_JOB } });
  addReport(w, laneLevel, { session: 'sess-lane-level' });
  const waitersOf = createWaitersOf(() => w.db, landingJobIdOf);
  assert.deepEqual(await waitersOf(JOB), []);

  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER]);
});

// The submitter that is also a waiter gets exactly one notice

test('a submitter that is also a declared waiter gets exactly ONE notice', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const ticketId = addLane(w, programId, { session: SUBMITTER });
  addReport(w, ticketId, { session: SUBMITTER, landingJobId: JOB });
  const waitersOf = createWaitersOf(() => w.db, landingJobIdOf);
  assert.deepEqual(await waitersOf(JOB), [SUBMITTER], 'the reader does name the submitter');

  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();
  assert.equal(router.raised.length, 1);
  assert.equal(router.raised[0].session, SUBMITTER);
  assert.equal(router.raised[0].detail, `Landing job ${JOB} (design/x) landed.`, 'the SUBMITTER form, not the waiter form');
});

// A live watcher suppresses the submitter only

test('a live watcher lock suppresses the submitter notice and never the waiter notice', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const ticketId = addLane(w, programId, { session: WAITER });
  addReport(w, ticketId, { landingJobId: JOB });
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
  // Both recipients have a lock, both naming THIS pid: one is live, the other must still be told.
  await fs.promises.writeFile(path.join(root, 'watchers', `${JOB}.${SUBMITTER}.pid`), `${process.pid}\n`);
  await fs.promises.writeFile(path.join(root, 'watchers', `${JOB}.${WAITER}.pid`), `${process.pid}\n`);

  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  assert.equal(await reads.hasLiveWatcher(root, JOB, SUBMITTER), true, 'the fixture lock is live');
  const router = fakeRouter();
  await makeSweeps({
    router, root, waitersOf: createWaitersOf(() => w.db, landingJobIdOf), hasLiveWatcher: reads.hasLiveWatcher,
  }).sweepLandingAttention();

  assert.deepEqual(router.raised.map((r) => r.session), [WAITER], 'the watcher delivers its OWN outcome');
  assert.match(router.raised[0].detail, /submitted by session sess-sub;/);
});

// The extracted rule is the watchdog's own

test('landingJobIdOf is the id half of inFlightLandingJob (one rule, two readers)', () => {
  const lane = { waitingOn: { kind: 'landing_job', id: 'lane-job' } };
  assert.equal(landingJobIdOf(lane, []), 'lane-job', 'the lane-level wait');
  assert.equal(landingJobIdOf({}, [{ waitingOn: { kind: 'landing_job', job_id: 'report-job' } }]), 'report-job', 'job_id spelling');
  assert.equal(landingJobIdOf({}, [{ landingJobId: 'newest-job' }]), 'newest-job', 'the newest report wins');
  assert.equal(landingJobIdOf(lane, [{ landingJobId: 'newest-job' }]), 'newest-job');
  assert.equal(landingJobIdOf({}, [{ waitingOn: { kind: 'ask', id: 'x' } }]), null, 'only a landing wait counts');
  assert.equal(landingJobIdOf({}, []), null);
  assert.equal(landingJobIdOf(undefined, undefined), null, 'never throws on a missing lane/report');
  // ... and inFlightLandingJob is that id, narrowed by the queue's own verdict.
  assert.equal(inFlightLandingJob(lane, [], () => ({ state: 'queued' })), 'lane-job');
  assert.equal(inFlightLandingJob(lane, [], () => ({ state: 'landed' })), null, 'a settled job is not a wait');
  assert.equal(inFlightLandingJob(lane, [], null), null, 'no reader, no wait');
  assert.equal(inFlightLandingJob(lane, []), null);
});

// → an ABSENT submitter is no longer told (the verdict gates the notice)

test('a terminal job whose submitter is ABSENT from the session map raises NOTHING', async () => {
  const w = openProgramStore();
  const addProgramLane = () => addLane(w, addProgram(w), { session: WAITER });
  addProgramLane(); // an unrelated lane, so the world is not empty
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());

  for (const absent of [() => false, createLandingReads({ getSession: () => null }, { listSessions: () => [] }).isSessionLive]) {
    const router = fakeRouter();
    await makeSweeps({ router, root, waitersOf: createWaitersOf(() => w.db, landingJobIdOf), isSessionLive: absent })
      .sweepLandingAttention();
    // The landing sweep no
    // longer raises a notice for a session the platform calls dead — that was the earlier behaviour
    // (the drain settled the row `target_gone` afterwards), and it is exactly the noise this sweep removes.
    assert.deepEqual(router.raised, [], 'no notice for a session that is not live');
  }
});

// An unreadable liveness verdict still skips the tick

test('a liveness read that THROWS raises nothing this tick and loses nothing (REPORT path)', async () => {
  const w = openProgramStore();
  addLane(w, addProgram(w), { session: WAITER });
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const realError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const router = fakeRouter();
    const throwing = makeSweeps({
      router, root, waitersOf: createWaitersOf(() => w.db, landingJobIdOf),
      isSessionLive: () => { throw new Error('no session map'); },
    });
    assert.deepEqual(await throwing.sweepLandingAttention(), [], 'the sweep resolves, it does not reject');
    assert.deepEqual(router.raised, [], 'nothing is raised on an unreadable verdict');
    assert.equal(logged.length, 1);
    assert.match(logged[0], /\[program-events\] attention liveness read failed: no session map/);

    // The record is still in the job file: the next write of that file is read again and raises it.
    const healthy = fakeRouter();
    await writeJob(root, terminalJob(), { rename: true });
    await makeSweeps({ router: healthy, root, waitersOf: createWaitersOf(() => w.db, landingJobIdOf) })
      .sweepLandingAttention();
    assert.deepEqual(healthy.raised.map((r) => r.session), [SUBMITTER]);
  } finally {
    console.error = realError;
  }
});

// A stale watcher lock does not suppress the notice

test('a watcher lock naming a DEAD pid answers false, so the submitter notice is raised', async () => {
  const w = openProgramStore();
  addLane(w, addProgram(w), { session: WAITER });
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'watchers', `${JOB}.${SUBMITTER}.pid`), '2147483647\n');
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  assert.equal(await reads.hasLiveWatcher(root, JOB, SUBMITTER), false, 'a parked session leaves a stale lock');

  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: async () => [], hasLiveWatcher: reads.hasLiveWatcher }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER]);
});

// --- a RECYCLED pid does not suppress the notice -----------------------------------
// The watcher's lock names its process by pid AND /proc start time, because a killed watcher leaves
// its lock behind and a bare pid can be recycled by an unrelated process — a bare-pid liveness test
// then reads a dead watcher as alive and the submitter is never told. `hasLiveWatcher` is the reader that
// decides this, and it must say "not live" on a start-time mismatch.

test('a lock whose start time differs from the live pid\'s does NOT suppress the notice', async (t) => {
  const rw = require('../lib/landing/rewake-watch');
  // Both halves compare start times, which only /proc supplies. Without it (macOS) the reader falls
  // back to the pid by design (lockHolderAlive; landing-rewake-watch.test.js covers that fallback).
  const realStartTime = await rw.readProcStartTime(process.pid);
  if (realStartTime === null) {
    t.skip('/proc is not readable on this host, so there is no start time to compare');
    return;
  }

  // (1) live pid, WRONG start time: the recycled-pid case — the notice must be raised.
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
  const lockFile = path.join(root, 'watchers', `${JOB}.${SUBMITTER}.pid`);
  await fs.promises.writeFile(lockFile, `${process.pid} 1\n`);
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  assert.equal(await reads.hasLiveWatcher(root, JOB, SUBMITTER), false, 'the pid is alive, but it is not the process that wrote this lock');
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: async () => [], hasLiveWatcher: reads.hasLiveWatcher }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER], 'the submitter hears the outcome');

  // (2) the SAME pid with its REAL start time IS the live watcher: it delivers its own outcome, so
  // the notice is suppressed.
  const liveRoot = await tempLandingRoot();
  await writeJob(liveRoot, terminalJob());
  await fs.promises.mkdir(path.join(liveRoot, 'watchers'), { recursive: true });
  await fs.promises.writeFile(path.join(liveRoot, 'watchers', `${JOB}.${SUBMITTER}.pid`), `${process.pid} ${realStartTime}\n`);
  const liveReads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  assert.equal(await liveReads.hasLiveWatcher(liveRoot, JOB, SUBMITTER), true, 'the real live process holds the lock');
  const liveRouter = fakeRouter();
  await makeSweeps({ router: liveRouter, root: liveRoot, waitersOf: async () => [], hasLiveWatcher: liveReads.hasLiveWatcher })
    .sweepLandingAttention();
  assert.deepEqual(liveRouter.raised.map((r) => r.session), [], 'a live watcher delivers its own outcome — no notice');
});

test('a legacy pid-only lock is still a live watcher, exactly as before', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  await fs.promises.mkdir(path.join(root, 'watchers'), { recursive: true });
  await fs.promises.writeFile(path.join(root, 'watchers', `${JOB}.${SUBMITTER}.pid`), `${process.pid}\n`);
  const reads = createLandingReads({ getSession: () => ({ status: 'idle' }) }, { listSessions: () => [] });
  assert.equal(await reads.hasLiveWatcher(root, JOB, SUBMITTER), true, 'a lock written by an older watcher still counts');
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: async () => [], hasLiveWatcher: reads.hasLiveWatcher }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [], 'and it still suppresses the notice');
});

// --- A restart re-reads every job file, and history is not news ---------------

const SETTLED_2H_MS = T0 - 2 * 60 * 60 * 1000;
const SETTLED_5MIN_MS = T0 - 5 * 60 * 1000;

/** One waiter lane waiting on JOB, through the production reader. */
async function waiterWorld() {
  const w = openProgramStore();
  const ticketId = addLane(w, addProgram(w), { session: WAITER });
  addReport(w, ticketId, { landingJobId: JOB });
  const waitersOf = createWaitersOf(() => w.db, landingJobIdOf);
  assert.deepEqual(await waitersOf(JOB), [WAITER], 'the fixture lane really is a waiter');
  return waitersOf;
}

test('a job settled 2 h before the sweeps existed raises NOTHING — not the absent submitter, not the waiter', async () => {
  const waitersOf = await waiterWorld();
  const root = await tempLandingRoot();
  await writeJob(root, settledJob(SETTLED_2H_MS));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf, isSessionLive: () => false }).sweepLandingAttention();
  assert.deepEqual(router.raised, [], 'the first pass after a restart must not replay delivered outcomes');
});

test('a job settled 5 min before the sweeps existed is inside the restart window and still raises, for both recipients', async () => {
  assert.equal(OUTCOME_FRESH_GRACE_MS, 15 * 60 * 1000, 'the window is 15 minutes');
  assert.ok(SETTLED_5MIN_MS > T0 - OUTCOME_FRESH_GRACE_MS, 'the fixture really is inside the window');
  const waitersOf = await waiterWorld();
  const root = await tempLandingRoot();
  await writeJob(root, settledJob(SETTLED_5MIN_MS));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER, WAITER], 'a restart is not a reason to drop a fresh outcome');
  assert.equal(router.raised[0].reason, 'outcome:landed');
});

test('a job settled AFTER the sweeps were created raises', async () => {
  const waitersOf = await waiterWorld();
  const root = await tempLandingRoot();
  await writeJob(root, settledJob(T0 + 60 * 1000));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER, WAITER]);
});

test('a job with no readable settle stamp is FRESH, never silently swallowed', async () => {
  const waitersOf = async () => [];
  const root = await tempLandingRoot();
  for (const timestamps of [undefined, {}, { landed: '' }, { landed: 'not-a-date' }, { landed: 1234 }]) {
    await writeJob(root, terminalJob({ timestamps }));
    const router = fakeRouter();
    await makeSweeps({ router, root, waitersOf }).sweepLandingAttention();
    assert.deepEqual(
      router.raised.map((r) => r.session), [SUBMITTER],
      `timestamps=${JSON.stringify(timestamps)} is unknown, so it raises`,
    );
  }
});

test('a stale job\'s own `job.attention` notice is still raised — only outcomes are filtered', async () => {
  const root = await tempLandingRoot();
  const notice = {
    id: 'att-holder-wake', session: SUBMITTER, source: 'landing', item: JOB, reason: 'hold:deadline',
    detail: 'the hold on this job expired', next_step: 'decide', raised_at: iso(T0),
  };
  await writeJob(root, settledJob(SETTLED_2H_MS, { attention: notice }));

  const router = fakeRouter();
  const raisedIds = await makeSweeps({
    router, root, waitersOf: async () => [WAITER], isSessionLive: () => false,
  }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.id), ['att-holder-wake'], 'the holder notice, and no outcome');
  assert.deepEqual(raisedIds, [1], 'exactly one event was enqueued');
});

// --- the reader itself: local, un-ended, and never throwing ---------------------------------------

test('createWaitersOf keeps only LOCAL, un-ended lanes of un-ended programs, deduped', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const localTicket = addLane(w, programId, { session: WAITER, slug: 'lane-local' });
  addReport(w, localTicket, { landingJobId: JOB });
  // The same session again, on a second lane: one recipient, not two.
  const twin = addLane(w, programId, { session: WAITER, slug: 'lane-twin' });
  addReport(w, twin, { landingJobId: JOB });
  // A lane another machine owns: it is the member's business, not this CTM's.
  const remote = addLane(w, programId, { session: 'sess-remote', machineId: 'box-a', slug: 'lane-remote' });
  addReport(w, remote, { session: 'sess-remote', landingJobId: JOB });
  // An ENDED lane: its session is no longer waiting on anything.
  const ended = addLane(w, programId, { session: 'sess-ended', slug: 'lane-ended', endedJson: { at: iso(T0), outcome: 'landed' } });
  addReport(w, ended, { session: 'sess-ended', landingJobId: JOB });
  // A lane with no session at all.
  const orphan = addLane(w, programId, { session: null, slug: 'lane-orphan' });
  addReport(w, orphan, { session: '', landingJobId: JOB });
  // An ENDED program: its remaining lanes are not recipients either.
  const endedProgram = addProgram(w, { state: 'ended' });
  const endedProgramLane = addLane(w, endedProgram, { session: 'sess-ended-program', slug: 'lane-p' });
  addReport(w, endedProgramLane, { session: 'sess-ended-program', landingJobId: JOB });

  assert.deepEqual(await createWaitersOf(() => w.db, landingJobIdOf)(JOB), [WAITER]);
  assert.deepEqual(await createWaitersOf(() => w.db, landingJobIdOf)(OTHER_JOB), []);
  assert.deepEqual(await createWaitersOf(() => w.db, landingJobIdOf)(''), []);
});

test('createWaitersOf never throws — a broken store, a missing rule and a resolver miss all answer []', async () => {
  const realError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const exploding = createWaitersOf(() => { throw new Error('no core handle'); }, landingJobIdOf);
    assert.deepEqual(await exploding(JOB), []);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /\[program-events\] waiters read failed: no core handle/);

    // A database that never ran a program has no tables at all: `prepare` throws, and that is not a
    // failed sweep either.
    const bare = new Database(':memory:');
    OPEN_DBS.push(bare);
    assert.deepEqual(await createWaitersOf(() => bare, landingJobIdOf)(JOB), []);

    // No rule injected (the wiring forgot it) and no handle at all: still [] rather than a throw.
    assert.deepEqual(await createWaitersOf(() => null)(JOB), []);
    assert.deepEqual(await createWaitersOf(() => null, landingJobIdOf)(JOB), []);
  } finally {
    console.error = realError;
  }
});

test('a waitersOf that throws is REPORTED and never hides the submitter notice', async () => {
  const w = openProgramStore();
  addLane(w, addProgram(w), { session: WAITER });
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const realError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const router = fakeRouter();
    await makeSweeps({
      router, root, waitersOf: async () => { throw new Error('reader down'); },
    }).sweepLandingAttention();
    assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER]);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /\[program-events\] waiters read failed: reader down/);
  } finally {
    console.error = realError;
  }
});

test('with no waitersOf dep at all the sweep is exactly the pre-change one', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, terminalJob());
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: undefined }).sweepLandingAttention();
  assert.deepEqual(router.raised.map((r) => r.session), [SUBMITTER]);
});

// A stored
// `job.attention` notice is raised only while it is CURRENT ----------------------------------------
//
// The first pass after a CTM start reads EVERY job file (the per-root watermark starts empty), so
// without this rule the restart that switches the landing sweep on replays every notice the queue has
// ever written — including history rows (terminal jobs, or `released` notices whose hold is gone).

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const OUTSIDE_GRACE_MS = OUTCOME_FRESH_GRACE_MS + 1;

/** A holder notice: the shape the landing queue writes into `job.attention`. */
function storedNotice(overrides = {}) {
  return {
    id: 'att-holder', session: SUBMITTER, source: 'landing', item: JOB, reason: 'conflict',
    detail: 'Landing job is HELD: it conflicts with main.', next_step: 'merge main, resolve, re-submit.',
    raised_at: iso(T0), ...overrides,
  };
}

test('storedAttentionIsCurrent is the currency rule, table-driven', () => {
  assert.equal(OUTCOME_FRESH_GRACE_MS, 15 * 60 * 1000, 'the window is the outcome one, shared');
  const old = iso(T0 - TWO_DAYS_MS);
  const cases = [
    // Still held — non-terminal AND the current hold carries the notice's own reason.
    { why: 'queued + matching hold.reason, however old', job: { state: 'queued', hold: { reason: 'conflict' } }, attention: storedNotice({ raised_at: old }), expected: true },
    { why: 'in_progress + matching hold.reason, however old', job: { state: 'in_progress', hold: { reason: 'gate_failed' } }, attention: storedNotice({ reason: 'gate_failed', raised_at: old }), expected: true },
    { why: 'a hold for a DIFFERENT reason does not keep an old notice current', job: { state: 'queued', hold: { reason: 'gate_failed' } }, attention: storedNotice({ reason: 'conflict', raised_at: old }), expected: false },
    { why: 'a hold on a TERMINAL job holds nothing (only non-terminal jobs hold)', job: { state: 'landed', hold: { reason: 'conflict' } }, attention: storedNotice({ raised_at: old }), expected: false },
    { why: 'blocked is one of TERMINAL_STATES, so its hold does not keep the notice current', job: { state: 'blocked', hold: { reason: 'conflict' } }, attention: storedNotice({ raised_at: old }), expected: false },
    // Terminal — only the restart window keeps a settled job's notice current.
    { why: 'terminal, older than the window, is history', job: { state: 'failed' }, attention: storedNotice({ raised_at: iso(T0 - OUTSIDE_GRACE_MS) }), expected: false },
    { why: 'terminal, exactly on the window edge, is still news', job: { state: 'canceled' }, attention: storedNotice({ raised_at: iso(T0 - OUTCOME_FRESH_GRACE_MS) }), expected: true },
    { why: 'terminal, raised after the sweep started', job: { state: 'landed' }, attention: storedNotice({ raised_at: iso(T0 + 60_000) }), expected: true },
    // A released notice — the hold is gone, so only the window keeps it current.
    { why: 'released (queued, no hold) inside the window', job: { state: 'queued' }, attention: storedNotice({ reason: 'released', raised_at: iso(T0 - 60_000) }), expected: true },
    { why: 'released (in_progress, no hold) outside the window', job: { state: 'in_progress' }, attention: storedNotice({ reason: 'released', raised_at: iso(T0 - OUTSIDE_GRACE_MS) }), expected: false },
    { why: 'a released notice whose stale hold object matches nothing', job: { state: 'in_progress', hold: { reason: 'conflict' } }, attention: storedNotice({ reason: 'released', raised_at: iso(T0 - OUTSIDE_GRACE_MS) }), expected: false },
    // An unreadable stamp is FRESH on a non-terminal job, history on a terminal one.
    { why: 'unparseable raised_at, non-terminal, is raised', job: { state: 'queued' }, attention: storedNotice({ raised_at: 'not-a-date' }), expected: true },
    { why: 'unparseable raised_at, non-terminal and still held, is raised', job: { state: 'queued', hold: { reason: 'conflict' } }, attention: storedNotice({ reason: 'conflict', raised_at: 'not-a-date' }), expected: true },
    { why: 'unparseable raised_at on a terminal job is not raised', job: { state: 'landed' }, attention: storedNotice({ raised_at: '' }), expected: false },
    { why: 'a missing raised_at is unparseable too', job: { state: 'failed' }, attention: storedNotice({ raised_at: undefined }), expected: false },
    { why: 'a numeric raised_at is not a time stamp (non-terminal: raised)', job: { state: 'queued' }, attention: storedNotice({ raised_at: 1234 }), expected: true },
    { why: 'a numeric raised_at is not a time stamp (terminal: not raised)', job: { state: 'landed' }, attention: storedNotice({ raised_at: 1234 }), expected: false },
  ];
  for (const c of cases) {
    assert.equal(storedAttentionIsCurrent(c.job, c.attention, T0), c.expected, `${c.why} — ${JSON.stringify(c.job)}`);
  }
});

test('through the sweep: only the current stored notices are raised', async () => {
  const root = await tempLandingRoot();
  const old = iso(T0 - TWO_DAYS_MS);
  const settled = { submittedBy: { session: SUBMITTER }, branch: 'design/x' };
  // Every terminal job settled 2 days before `startedAtMs`, so the outcome filter is silent and the
  // assertions below are about the STORED notices alone.
  await writeJob(root, {
    id: '01mheld', state: 'queued', ...settled,
    hold: { reason: 'conflict', attention_id: 'att-held' },
    attention: storedNotice({ id: 'att-held', item: '01mheld', raised_at: old }),
  });
  await writeJob(root, {
    id: '01mrelfresh', state: 'queued', ...settled,
    attention: storedNotice({ id: 'att-rel-fresh', item: '01mrelfresh', reason: 'released', raised_at: iso(T0 - 60_000) }),
  });
  await writeJob(root, {
    id: '01mrelold', state: 'in_progress', ...settled,
    attention: storedNotice({ id: 'att-rel-old', item: '01mrelold', reason: 'released', raised_at: iso(T0 - OUTSIDE_GRACE_MS) }),
  });
  await writeJob(root, {
    id: '01mtermstale', state: 'landed', ...settled, timestamps: { landed: old },
    attention: storedNotice({ id: 'att-term-stale', item: '01mtermstale', raised_at: old }),
  });
  await writeJob(root, {
    id: '01mtermbad', state: 'failed', ...settled, timestamps: { failed: old },
    attention: storedNotice({ id: 'att-term-bad', item: '01mtermbad', reason: 'released', raised_at: '' }),
  });

  const router = fakeRouter();
  const enqueued = await makeSweeps({ router, root, waitersOf: async () => [] }).sweepLandingAttention();

  assert.deepEqual(
    router.raised.map((r) => r.id).sort(), ['att-held', 'att-rel-fresh'],
    'the held notice (whatever its age) and the released one inside the window — nothing else',
  );
  assert.deepEqual(enqueued, [1, 2], 'exactly two events were enqueued');
});

test('meta: one first pass over 400 job files replays only the 5 still-held notices and no outcome', async () => {
  const root = await tempLandingRoot();
  const old = iso(Date.now() - TWO_DAYS_MS);
  const pad = (n) => String(n).padStart(3, '0');
  const jobs = [];
  // 380 terminal jobs with no notice at all — pure history, nothing may be raised for them.
  for (let i = 0; i < 380; i += 1) {
    jobs.push({
      id: `01mhist${pad(i)}`, state: 'landed', branch: 'design/x',
      submittedBy: { session: SUBMITTER }, timestamps: { landed: old },
    });
  }
  // 15 terminal jobs whose stored notice was raised more than a day ago — history, not news.
  for (let i = 0; i < 15; i += 1) {
    jobs.push({
      id: `01mterm${pad(i)}`, state: 'failed', branch: 'design/x',
      submittedBy: { session: SUBMITTER }, timestamps: { failed: old },
      attention: storedNotice({ id: `att-term-${i}`, item: `01mterm${pad(i)}`, raised_at: old }),
    });
  }
  // 5 queued jobs still held for the notice's own reason — the sessions that really must act.
  for (let i = 0; i < 5; i += 1) {
    jobs.push({
      id: `01mheld${pad(i)}`, state: 'queued', branch: 'design/x',
      submittedBy: { session: SUBMITTER },
      hold: { reason: 'conflict', attention_id: `att-held-${i}` },
      attention: storedNotice({ id: `att-held-${i}`, item: `01mheld${pad(i)}`, raised_at: old }),
    });
  }
  for (const job of jobs) await writeJob(root, job);

  const router = fakeRouter();
  // The real clock: every notice above is a day or more old, which is exactly what the replay check is
  // about — a fake in 1970 would make the whole queue look fresh.
  const enqueued = await makeSweeps({
    router, root, waitersOf: async () => [], now: () => Date.now(),
  }).sweepLandingAttention();

  assert.equal(router.raised.length, 5, 'exactly the still-held notices are replayed');
  assert.deepEqual(
    router.raised.map((r) => r.reason), Array(5).fill('conflict'),
    'no outcome notice (reason `outcome:<state>`) is in the set',
  );
  assert.deepEqual(
    router.raised.map((r) => r.item).sort(), [0, 1, 2, 3, 4].map((i) => `01mheld${pad(i)}`),
    'the five held jobs, and nothing else',
  );
  assert.deepEqual(enqueued, [1, 2, 3, 4, 5], 'exactly five events were enqueued');
});

// --- a postMergeCulprit is runner evidence, never a session notice ---------------

const REVERT_JOB = '01mrevertjob';

function culpritJob(settledAtMs, culprit) {
  return settledJob(settledAtMs, { postMergeCulprit: { identity: 'x', wake: 'Your landing was reverted by job 01mrevertjob.', ...culprit } });
}

test('a stale landed job with a FRESH verdict raises NOTHING — not to the submitter, not to the waiter', async () => {
  const w = openProgramStore();
  const programId = addProgram(w);
  const ticketId = addLane(w, programId, { session: WAITER });
  addReport(w, ticketId, { landingJobId: JOB });
  const root = await tempLandingRoot();
  await writeJob(root, culpritJob(T0 - 24 * 3600 * 1000, { at: iso(T0), revertJob: REVERT_JOB }));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: createWaitersOf(() => w.db, landingJobIdOf), hasLiveWatcher: async () => true })
    .sweepLandingAttention();

  // The verdict never reaches a session. The job settled before this process started, so makes
  // its own outcome history too — the record is read by `land status` / `land inspect` and by nothing else.
  assert.deepEqual(router.raised, [], 'a post-merge verdict is not a reason to type into a session');
});

test('a fresh landed job with a verdict raises ONLY outcome:landed; a fix-forward wake raises nothing extra', async () => {
  const root = await tempLandingRoot();
  await writeJob(root, culpritJob(T0, { at: iso(T0 + 5) }));
  const router = fakeRouter();
  await makeSweeps({ router, root, waitersOf: async () => [] }).sweepLandingAttention();

  assert.deepEqual(router.raised.map((r) => r.reason), ['outcome:landed'], 'one notice, and it is the job\'s own outcome');
  assert.equal(router.raised[0].id, attentionId({ source: 'landing', item: JOB, reason: 'outcome:landed', cause: 'deadbeef' }));
});

test('a stale verdict — whatever its `at` — is history too', async () => {
  const stale = T0 - 24 * 3600 * 1000;
  for (const culprit of [{ at: iso(stale), revertJob: REVERT_JOB }, { revertJob: REVERT_JOB }, { at: 'not-a-date' }, { at: iso(T0) }]) {
    const root = await tempLandingRoot();
    await writeJob(root, culpritJob(stale, culprit));
    const router = fakeRouter();
    await makeSweeps({ router, root, waitersOf: async () => [WAITER] }).sweepLandingAttention();
    assert.deepEqual(router.raised, [], `nothing for ${JSON.stringify(culprit)}`);
  }
});
