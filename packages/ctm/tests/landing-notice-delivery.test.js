'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/landing/queue-holds.js ../lib/landing/queue/parts/03-held-cell.js ../lib/storage/program-store.js ../lib/attention.js ../lib/landing/queue-holds/

// Acceptance (the forwarded outcome is never lost:
// the retained-notice rows; the acceptance cases).
//
// THE CONTRACT. The original conflict notice was addressed to `job.submittedBy.session` — for a forwarded job a
// session on ANOTHER box. Cross-box delivery resolves a machine only for program-lane members
// (lib/program/events-wiring.js#memberMachineOf), so the target read as local here, no session answered
// it, the row went `target_gone` 2.4 s later, and `lib/program/attention-sweeps.js` then skipped that
// state outright: an escalation MARKED on the record and delivered to nobody. Two rules replace it —
// a notice is never addressed off-box, and an escalation is DELIVERED through one of the two
// channels that already exist (the lane EM's stage event, else the owner's landing-conflict notifier) —
// and neither may be lost when the job parks.
//
// WHAT THIS FILE OWNS, per acceptance criterion:
//   Reconciling a terminal outcome raises exactly ONE attention for the LOCAL submitter, through
//           the existing local raise path, and the retained text is readable afterwards;
//   A hold whose submitter is not local on this box produces an escalation and NO local
//           attention row (the incident's `target_gone` outcome replaced by a delivered escalation), and
//           the same rule holds for a terminal OUTCOME for a forwarded job — the card's own flavour. The
//           holder half of this test FAILS on the pre-fix tree: `buildHoldAttention` minted the row;
//   A GONE session escalates to the lane EM when the job belongs to a lane (through
//           escalation.js's own `router.enqueue({kind:'lane.stage'})` seam) and to the owner surface
//           otherwise — both with an injected sink;
//   After a park, `land status`'s cell still renders the park reason and the escalation word;
//   For a forwarded-and-conflict-held job:
//           population — a job FORWARDED here, conflict-held, escalated as `submitter_not_local` — the
//           recipient is the lane that owns the job (its EM), and ONLY a job no lane names records on the
//           owner surface. Locality decides WHETHER the hold escalates, never WHERE it goes: sequencing,
//           not replacement.
//
// Tier: unit. The landing root is a scratch directory under os.tmpdir(), the router writes into a REAL
// `program_events` table (an in-memory SQLite handle built by the real store), the clock is injected, and
// no session, port, runner or CTM process is involved. Hygiene: temp dirs and DB handles are
// released in `test.after`, nothing is written inside the repository.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const { createProgramStore, ensureProgramStore } = require('../lib/storage/program-store');
// The retained-notice line's reader moved to its own module — the store holds
// no renderer (lib/attention.js) require; same reader, same rows.
const { listRetainedNotices } = require('../lib/storage/retained-notices');
const {
  createAttentionSweeps, createLandingReads, createAttentionStore, createWaitersOf,
} = require('../lib/program/attention-sweeps');
// The PRODUCTION lane resolver this file's resolution case is about: the dep events-wiring.js never
// passed, so every escalation fell through to the owner surface (which is `mark and drop` on a box with
// no push wired). Both halves are production's own readers, composed — nothing is invented here.
const { createLaneOf, createLaneOfJob } = require('../lib/program/events-wiring');
// test-reach: require the declaring module, not the program/watchdog barrel that re-exports it
// (watchdog.js:310 destructures landingJobIdOf from ./landing-job-of and re-exports it at :1426).
const { landingJobIdOf } = require('../lib/program/landing-job-of');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const SUBMITTER = 'sess-local-1';
const MIRROR_SESSION = 'sess-mirror-1';
const EM = 'sess-em-1';
const JOB = '01mnotice';
const T0 = Date.parse('2026-11-18T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const iso = (ms) => new Date(ms).toISOString();

function store(prefix = 'ctm-notice-delivery-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(root);
  state.ensureDirs(root);
  return root;
}

// One job on disk through the queue's own writer, so the fixture cannot drift from the record the
// runner writes.
function seed(root, { id, branch = 'design/n', tip = 'tip-n', session = SUBMITTER, extra = {} } = {}) {
  queue.enqueue(root, {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind: null,
    submittedBy: { session, pid: process.pid, cwd: root },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: iso(T0) },
    gateLog: null,
    ...extra,
  });
  return queue.readJob(root, id);
}

/** A TERMINAL job as the mirror writes it once the integrator's outcome lands locally. */
function terminalJob(overrides = {}) {
  return {
    id: JOB,
    state: 'landed',
    branch: 'design/n',
    tip: 'tip-n',
    submittedBy: { session: SUBMITTER },
    timestamps: { landed: iso(T0) },
    ...overrides,
  };
}

async function writeJob(root, job, { rename = false } = {}) {
  const dir = path.join(root, 'jobs');
  await fs.promises.mkdir(dir, { recursive: true });
  const body = `${JSON.stringify(job, null, 2)}\n`;
  if (!rename) {
    await fs.promises.writeFile(path.join(dir, `${job.id}.json`), body);
    return;
  }
  // `rename` moves the jobs DIRECTORY's mtime, which is what makes a second pass re-read the file — the
  // only way to exercise the store's own dedupe rather than the sweep's watermark.
  const tmp = path.join(dir, `.${job.id}.${process.pid}.tmp`);
  await fs.promises.writeFile(tmp, body);
  await fs.promises.rename(tmp, path.join(dir, `${job.id}.json`));
}

// --- the program world: a REAL attention store over a real program_events table --------------------

function openWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const storeApi = createProgramStore({ getCoreDb: () => db });
  // The program tables up front: these tests READ `program_events` directly (the attention store's own
  // rows), and a pass that raises nothing never touches the store's lazy ensure.
  ensureProgramStore(db);
  // Production's enqueue (lib/program/events.js) writes exactly this row; using the store's own op keeps
  // the fixture from inventing a second shape for `program_events`.
  const attention = createAttentionStore({
    handle: () => db,
    enqueue: (event) => storeApi.mutate('programEventEnqueue', {
      programId: event.programId,
      targetCtmSessionId: event.target,
      kind: event.kind,
      payloadJson: JSON.stringify(event.payload || {}),
      createdAtMs: T0,
      nextRetryAtMs: T0,
    }),
  });
  return {
    db,
    storeApi,
    /** The router the sweep talks to: the store's own raise/dedupe/read, plus a record of the seam. */
    router(extra = {}) {
      const enqueued = [];
      const raised = [];
      return {
        raised,
        enqueued,
        raiseAttention: async (record) => { raised.push(record); return attention.raiseAttention(record); },
        hasAttention: (target, id) => attention.hasAttention(target, id),
        attentionRows: () => attention.attentionRows(),
        enqueue: async (event) => { enqueued.push(event); return enqueued.length; },
        ...extra,
      };
    },
  };
}

/** Assert on the ATTENTION STORE: the rows `program_events` holds for this job. */
function attentionRowsFor(db, jobId) {
  return db.prepare("SELECT id, target_ctm_session_id AS target, state, payload_json FROM program_events"
    + " WHERE kind = 'attention' AND json_extract(payload_json, '$.item') = ? ORDER BY id").all(String(jobId));
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
}

/** The real sweep over one scratch root, with the REAL queue writers and injected delivery sinks. */
function makeSweeps({
  router, root, clock = fakeClock(), isSessionLive = () => true, waitersOf = async () => [],
  markHoldEscalated = queue.markHoldEscalated, parkConflictHold = queue.parkConflictHold,
  staleJobMs, laneOfJob, enqueueStageEvent, notifyOwnerConflict,
  // The box-id fact the sweep judges a forwarded job's locality by. The default —
  // no sessions in `listSessions`, i.e. no fact — keeps every earlier test at today's answer.
  localBoxIds = async () => [],
  // The same-machine case spans TWO roots — the mirror's checkout and the integrator's
  // beside it. Default is the single `root` every earlier test used.
  roots = null,
}) {
  const reads = createLandingReads({}, { listSessions: () => [] });
  return createAttentionSweeps({
    router,
    listLandingRoots: async () => (Array.isArray(roots) ? roots : [root]),
    readJobAsync: reads.readJobAsync,
    isSessionLive,
    hasLiveWatcher: async () => false,
    waitersOf,
    markHoldEscalated,
    parkConflictHold,
    now: clock.now,
    staleJobMs,
    laneOfJob,
    enqueueStageEvent,
    notifyOwnerConflict,
    localBoxIds,
    readQueueOrder: reads.readQueueOrder,
  });
}

// --- A local terminal outcome is raised locally, exactly once, and stays readable -------------

test('reconciling a terminal outcome raises exactly ONE attention for the local submitter, and a re-read tick adds none', async () => {
  const world = openWorld();
  const root = store();
  const job = terminalJob();
  await writeJob(root, job);
  const router = world.router();
  const ownerSink = [];
  const sweeps = makeSweeps({ router, root, notifyOwnerConflict: (record) => ownerSink.push(record) });

  await sweeps.sweepLandingAttention();

  const rows = attentionRowsFor(world.db, JOB);
  assert.equal(rows.length, 1, 'exactly one attention row for the local submitter');
  assert.equal(rows[0].target, SUBMITTER);
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'outcome:landed');
  assert.equal(payload.source, 'landing');
  assert.deepEqual(ownerSink, [], 'a local submitter is told LOCALLY — nothing is escalated');
  assert.equal(router.raised.length, 1, 'the raise went through the existing local path');

  // The same pass told the store: the id it recorded is the deterministic one.
  assert.equal(router.hasAttention(SUBMITTER, payload.id), true, 'the store holds this exact notice');

  // The retained text is now READABLE by a human-facing reader — the row `settleEventRow`
  // would settle without rewriting `payload_json`.
  const notices = listRetainedNotices(world.db, { target: SUBMITTER });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].noticeId, payload.id);
  assert.match(notices[0].text, /Landing job 01mnotice \(design\/n\) landed/);
  assert.match(notices[0].text, /Next: continue your plan for the landed work\./);

  // A second tick: the file is RE-READ (the directory mtime moved), so this is the store's own dedupe
  // (the deterministic id), not the sweep's watermark.
  await writeJob(root, job, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 1, 'a second tick appends nothing');
});

// --- A non-local submitter is escalated, never addressed off-box -----------------------------

test('a hold whose submitter is not local on this box writes NO local attention row and delivers an escalation', async () => {
  const world = openWorld();
  const root = store();
  // The incident's shape: the job was FORWARDED here, so `submittedBy.session` names a session that was
  // resolved on the FORWARDING box (lib/landing/forward.js#cmdImport writes `forwarded.from`).
  seed(root, {
    id: JOB,
    session: MIRROR_SESSION,
    extra: { forwarded: { from: 'mirror-box', session: MIRROR_SESSION, integratorJobId: 'i-1' } },
  });

  const held = queue.holdJob(root, JOB, {
    reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview',
  });

  // (1) THE HOLDER refuses the off-box target — before this change this asserted a row addressed to a session on
  //     another box (the incident). `job.attention` is never minted and the escalation is REQUESTED.
  assert.equal(held.hold.attention_id, null, 'no local attention id is minted for a session on another box');
  assert.equal(held.attention, null, 'no local attention record is stored on the job');
  assert.equal(held.hold.escalate.why, 'submitter_not_local', 'the hold records the escalation it requests');
  assert.match(held.hold.escalate.at, /^\d{4}-\d{2}-\d{2}T/);

  // (2) THE SWEEP delivers it. The bound is injected small so the test drives the same pass production
  //     runs, and the sink is the owner surface (no lane owns this job).
  const ownerSink = [];
  const clock = fakeClock(T0 + HOUR);
  const sweeps = makeSweeps({
    router: world.router(),
    root,
    clock,
    staleJobMs: 1,
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });
  await sweeps.sweepLandingAttention();

  assert.deepEqual(
    attentionRowsFor(world.db, JOB), [],
    'the escalation is the answer — no local attention row exists for this job',
  );
  assert.equal(ownerSink.length, 1, 'the escalation was DELIVERED to the owner surface');
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  assert.deepEqual(ownerSink[0].paths, ['a.txt']);

  // The delivery is recorded on the hold, and a second tick does not deliver it again.
  const after = queue.readJob(root, JOB);
  assert.equal(after.hold.escalated.why, 'submitter_not_local');
  assert.equal(after.hold.escalated.deliveredTo, 'owner');
  await writeJob(root, after, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(ownerSink.length, 1, 'escalated once, never repeatedly');
});

test('a hold whose record names NO session escalates as `submitter_absent` (there is nobody to address)', () => {
  const root = store();
  seed(root, { id: 'n-nosess', session: null });
  const held = queue.holdJob(root, 'n-nosess', { reason: 'conflict', paths: ['b.txt'], base: 'c'.repeat(40), by: 'preview' });
  assert.equal(held.hold.attention_id, null);
  assert.equal(held.hold.escalate.why, 'submitter_absent');
});

test('a FORWARDED job\'s terminal OUTCOME escalates off-box too — the card\'s own flavour, and never a local row', async () => {
  const world = openWorld();
  const root = store();
  const forwarded = (id) => ({
    id, state: 'landed', branch: 'design/f', tip: 'tip-f',
    submittedBy: { session: MIRROR_SESSION },
    forwarded: { from: 'mirror-box', session: MIRROR_SESSION, integratorJobId: 'i-2' },
    timestamps: { landed: iso(T0) },
  });
  await writeJob(root, forwarded(JOB));
  const ownerSink = [];
  const sweeps = makeSweeps({
    router: world.router(), root, notifyOwnerConflict: (record) => ownerSink.push(record),
  });

  await sweeps.sweepLandingAttention();

  assert.deepEqual(attentionRowsFor(world.db, JOB), [], 'the outcome is never addressed to another box');
  assert.equal(ownerSink.length, 1, 'the escalation is DELIVERED instead');
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  assert.equal(ownerSink[0].state, 'landed');

  // A job with no hold to mark gets its once-only guard from the pass itself — a second tick over
  // the re-read file delivers nothing more.
  await writeJob(root, forwarded(JOB), { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(ownerSink.length, 1, 'delivered once, never per tick');
});

// --- A gone session escalates to the lane EM, else to the owner surface ----------------------

test('a GONE local session escalates to the lane EM through escalation.js\'s own lane.stage seam', async () => {
  const world = openWorld();
  const root = store();
  await writeJob(root, terminalJob());
  const router = world.router();
  const sweeps = makeSweeps({
    router,
    root,
    isSessionLive: () => false, // the gone session: exactly the original miss
    laneOfJob: async () => ({ programId: 'prg_lane_1', target: 'sess-em-1' }),
    notifyOwnerConflict: () => { throw new Error('the owner surface must not be reached when a lane owns the job'); },
  });

  await sweeps.sweepLandingAttention();

  assert.deepEqual(attentionRowsFor(world.db, JOB), [], 'a dead target is never sent a row');
  assert.equal(router.enqueued.length, 1, 'exactly one delivery');
  const [event] = router.enqueued;
  assert.equal(event.programId, 'prg_lane_1');
  assert.equal(event.target, 'sess-em-1');
  assert.equal(event.kind, 'lane.stage', 'the EXISTING escalation seam (lib/program/escalation.js:208-228)');
  assert.equal(event.payload.reason, 'landing_escalation');
  assert.equal(event.payload.why, 'target_gone');
  assert.equal(event.payload.jobId, JOB);
  assert.equal(event.payload.state, 'landed');
  assert.match(event.payload.detail, /01mnotice/);
});

test('the same gone session with NO lane escalates to the owner surface, through the injected sink', async () => {
  const world = openWorld();
  const root = store();
  await writeJob(root, terminalJob());
  const router = world.router();
  const laneSink = [];
  const ownerSink = [];
  const sweeps = makeSweeps({
    router,
    root,
    isSessionLive: () => false,
    enqueueStageEvent: async (lane, record) => laneSink.push({ lane, record }),
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });

  await sweeps.sweepLandingAttention();

  assert.deepEqual(laneSink, [], 'no lane owns this job');
  assert.deepEqual(router.enqueued, [], 'and nothing was enqueued to a lane');
  assert.deepEqual(attentionRowsFor(world.db, JOB), []);
  assert.equal(ownerSink.length, 1);
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'target_gone');
  assert.match(ownerSink[0].detail, /01mnotice/);
});

test('an INJECTED lane sink takes the escalation and the owner surface is left alone', async () => {
  const world = openWorld();
  const root = store();
  await writeJob(root, terminalJob());
  const laneSink = [];
  const ownerSink = [];
  const sweeps = makeSweeps({
    router: world.router(),
    root,
    isSessionLive: () => false,
    laneOfJob: async () => ({ programId: 'prg_lane_2', target: 'sess-em-2' }),
    enqueueStageEvent: async (lane, record) => laneSink.push({ lane, record }),
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });

  await sweeps.sweepLandingAttention();

  assert.equal(laneSink.length, 1, 'the lane arm took it');
  assert.equal(laneSink[0].lane.target, 'sess-em-2');
  assert.equal(laneSink[0].record.kind, 'landing_escalation');
  assert.equal(laneSink[0].record.why, 'target_gone');
  assert.deepEqual(ownerSink, [], 'one escalation, one recipient — never both');
});

// --- The PARK notice and the RELEASE notice obey the same rule, and the lane arm is
//     wired from production's own readers -----------------------------------------------------------------

test('a forwarded job that PARKS writes NO local row addressed off-box — the escalation is the notice', async () => {
  const world = openWorld();
  const root = store();
  // The incident's shape one lifecycle stage later: the job is conflict-held here but was FORWARDED
  // here, so its submitter session lives on the forwarding box. The hold is aged past the park bound.
  seed(root, {
    id: JOB,
    session: MIRROR_SESSION,
    extra: {
      forwarded: { from: 'mirror-box', session: MIRROR_SESSION, integratorJobId: 'i-4' },
      hold: {
        reason: 'conflict', attention_id: null, since: iso(T0 - 25 * HOUR), firstSince: iso(T0 - 25 * HOUR),
        by: 'preview', paths: ['a.txt'], base: 'b'.repeat(40), failing: [], log: null,
        escalate: { why: 'submitter_not_local', at: iso(T0 - 25 * HOUR) },
      },
      conflictSince: { at: iso(T0 - 25 * HOUR), tip: 'tip-n' },
    },
  });

  const ownerSink = [];
  // `staleJobMs: 0` turns item 5's general pass OFF, so an escalation below can only come from the
  // PARKING pass — the site this test is about.
  const sweeps = makeSweeps({
    router: world.router(), root, clock: fakeClock(T0), staleJobMs: 0,
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });
  await sweeps.sweepLandingAttention();

  const parked = queue.readJob(root, JOB);
  assert.equal(parked.state, 'parked_conflict', 'the park still happens — it is the queue\'s state');
  assert.equal(parked.hold, undefined, 'the live hold moved into holdHistory[]');
  assert.equal(parked.holdHistory.length, 1);
  assert.deepEqual(
    attentionRowsFor(world.db, JOB), [],
    'no local attention row is minted for a session this box does not own',
  );
  assert.equal(ownerSink.length, 1, 'the escalation path is taken instead of the local raise');
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  assert.deepEqual(ownerSink[0].paths, ['a.txt']);

  // The control: the SAME park on a LOCAL job still raises its local notice — this is a locality test,
  // never "a park notifies nobody". Its own root keeps the two censuses apart.
  const localRoot = store();
  seed(localRoot, {
    id: 'n-local-park',
    extra: {
      hold: {
        reason: 'conflict', attention_id: null, since: iso(T0 - 25 * HOUR), firstSince: iso(T0 - 25 * HOUR),
        by: 'preview', paths: ['a.txt'], base: 'b'.repeat(40), failing: [], log: null,
      },
      conflictSince: { at: iso(T0 - 25 * HOUR), tip: 'tip-n' },
    },
  });
  const localSweeps = makeSweeps({
    router: world.router(), root: localRoot, clock: fakeClock(T0), staleJobMs: 0, notifyOwnerConflict: () => {},
  });
  await localSweeps.sweepLandingAttention();
  const localRows = attentionRowsFor(world.db, 'n-local-park');
  assert.equal(localRows.length, 1, 'a local submitter still hears that its job parked');
  assert.equal(localRows[0].target, SUBMITTER);
});

test('a RELEASED hold on a forwarded job writes no off-box local row (the same rule)', () => {
  const root = store();
  seed(root, {
    id: 'n-fwd',
    session: MIRROR_SESSION,
    extra: { forwarded: { from: 'mirror-box', session: MIRROR_SESSION, integratorJobId: 'i-5' } },
  });
  queue.holdJob(root, 'n-fwd', { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });
  const released = queue.releaseHold(root, 'n-fwd', { how: 'retip' });

  assert.equal(released.attention, null, 'no local notice for a session this box does not own');
  assert.equal(released.holdHistory.length, 1, 'the release itself still happened — it is the queue\'s state');
  assert.equal(released.holdHistory[0].how, 'retip');
  assert.match(released.holdHistory[0].released_at, /^\d{4}-\d{2}-\d{2}T/);

  // The control: the same release on a LOCAL job still mints the notice the session can act on.
  seed(root, { id: 'n-local' });
  queue.holdJob(root, 'n-local', { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });
  const localRelease = queue.releaseHold(root, 'n-local', { how: 'retip' });
  assert.equal(localRelease.attention.reason, 'released');
  assert.equal(localRelease.attention.session, SUBMITTER);
});

test('production\'s laneOfJob resolves the lane EM of a job a local lane waits on, so the escalation reaches it through the router', async () => {
  const world = openWorld();
  const root = store();
  await writeJob(root, terminalJob());

  // A REAL program store: one program with an EM, one LOCAL lane whose newest report names the job.
  const programs = createProgramStore({ getCoreDb: () => world.db });
  programs.mutate('programCreate', { id: 'prg_lane_1', title: 'prog', emCtmSessionId: EM, createdAt: iso(T0) });
  programs.mutate('programLaneCreate', {
    ticketId: 'lane_1', programId: 'prg_lane_1', slug: 'lane-x', title: 'lane-x',
    laneClass: 'implementation', whySession: 'repo_home', repoRoot: '/repo/a',
    ctmSessionId: 'sess-tl-1', machineId: '', createdAt: iso(T0),
  });
  programs.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl-1', programId: 'prg_lane_1', role: 'tl', ticketId: 'lane_1', joinedAt: iso(T0),
  });
  programs.mutate('programReportAppend', {
    ticketId: 'lane_1', ctmSessionId: 'sess-tl-1', state: 'progress', summary: 'on it', landingJobId: JOB, at: iso(T0),
  });

  const laneOfJob = createLaneOfJob(createWaitersOf(() => world.db, landingJobIdOf), createLaneOf(() => world.db));
  assert.deepEqual(await laneOfJob(JOB), { programId: 'prg_lane_1', target: EM });
  assert.equal(await laneOfJob('n-nobody-names-me'), null, 'a job no lane names has no lane to escalate to');

  // The sweep over that resolver delivers through the ROUTER — the owner surface is never reached.
  const router = world.router();
  const sweeps = makeSweeps({
    router,
    root,
    isSessionLive: () => false, // the gone session: the original miss
    laneOfJob,
    notifyOwnerConflict: () => { throw new Error('the owner surface must not be reached when a lane owns the job'); },
  });
  await sweeps.sweepLandingAttention();

  assert.equal(router.enqueued.length, 1, 'exactly one delivery, through the program router');
  assert.equal(router.enqueued[0].programId, 'prg_lane_1');
  assert.equal(router.enqueued[0].target, EM, 'the lane\'s EM is the recipient');
  assert.equal(router.enqueued[0].kind, 'lane.stage');
  assert.equal(router.enqueued[0].payload.reason, 'landing_escalation');
  assert.equal(router.enqueued[0].payload.why, 'target_gone');
});

// --- The park does not erase why the job left, nor that somebody was told ---------------------

test('after a park, the status cell still renders the park reason AND the escalation word', () => {
  const root = store();
  seed(root, { id: 'n-park', session: MIRROR_SESSION });
  queue.holdJob(root, 'n-park', { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });
  queue.markHoldEscalated(root, 'n-park', { why: 'submitter_not_local', deliveredTo: 'owner' });

  // The earlier gap: `parkConflictHold` DELETES `job.hold` (it moves into `holdHistory[]`), and `holdTag`
  // read only `job.hold` — so the whole HELD cell vanished at exactly the moment a human reads the row.
  const parked = queue.parkConflictHold(root, 'n-park', { why: 'conflict_expired', now: T0 + 25 * HOUR });
  assert.equal(parked.hold, undefined, 'the live hold is gone');
  assert.equal(parked.state, 'parked_conflict');
  assert.equal(parked.holdHistory.length, 1, 'the hold is archived, not deleted');

  const cell = `${queue.stateCell(parked, T0 + 25 * HOUR)}${queue.holdTag(parked)}`;
  assert.match(cell, /HELD:conflict/, 'the hold reason survives the park');
  assert.match(cell, /escalated: submitter_not_local/, 'so does the escalation word');
  assert.match(cell, /parked: conflict_expired/, 'and why the job left the queue');

  // Non-regression: a job that is NOT held (never held, or released) keeps its byte-identical empty tag.
  seed(root, { id: 'n-plain' });
  assert.equal(queue.holdTag(queue.readJob(root, 'n-plain')), '');
});

// --- An OWNED conflict escalates to its lane EM; an unowned one still records on the
// owner surface ---------------------------------------------------------------------------------------
//
// The population is a job FORWARDED here and conflict-held: `noticeTargetIsLocal` is false for any job
// with a non-empty `forwarded.from`, so the hold escalates as `submitter_not_local`. That rule decides
// WHETHER the hold escalates — the recipient is chosen later, by the lane that OWNS the job
// (lib/program/conflict-escalate.js#deliverEscalation: lane arm first, owner surface only when no lane
// owns it). Both halves are pinned below on ONE fixture, varying only lane ownership.

/** One program with an EM, plus ONE LOCAL lane whose newest report names `jobId` — production's own
 *  ownership rule (lib/program/events-wiring.js#createLaneOfJob over #createWaitersOf/landingJobIdOf). */
function laneOwningJob(world, jobId, programId = 'prg_owned_1') {
  const programs = createProgramStore({ getCoreDb: () => world.db });
  programs.mutate('programCreate', { id: programId, title: 'prog', emCtmSessionId: EM, createdAt: iso(T0) });
  programs.mutate('programLaneCreate', {
    ticketId: `${programId}-lane`, programId, slug: 'lane-x', title: 'lane-x',
    laneClass: 'implementation', whySession: 'repo_home', repoRoot: '/repo/a',
    ctmSessionId: 'sess-tl-1', machineId: '', createdAt: iso(T0),
  });
  programs.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl-1', programId, role: 'tl', ticketId: `${programId}-lane`, joinedAt: iso(T0),
  });
  programs.mutate('programReportAppend', {
    ticketId: `${programId}-lane`, ctmSessionId: 'sess-tl-1', state: 'progress', summary: 'on it',
    landingJobId: jobId, at: iso(T0),
  });
  return createLaneOfJob(createWaitersOf(() => world.db, landingJobIdOf), createLaneOf(() => world.db));
}

/** The fixture: one job forwarded here from another box, conflict-held by the real holder. */
function seedForwardedHold(root, id = JOB) {
  seed(root, {
    id,
    session: MIRROR_SESSION,
    extra: { forwarded: { from: 'mirror-box', session: MIRROR_SESSION, originalJobId: 'i-orig-1' } },
  });
  return queue.holdJob(root, id, { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });
}

test('an OWNED conflict hold escalates to the lane EM and never to the owner surface', async () => {
  const world = openWorld();
  const root = store();
  const held = seedForwardedHold(root);
  // The record: locality requested the escalation and named no recipient — a REQUEST, not a delivery.
  assert.equal(held.hold.escalate.why, 'submitter_not_local');
  assert.equal(held.hold.escalated, undefined, 'requesting an escalation is not delivering one');

  const laneOfJob = laneOwningJob(world, JOB);
  assert.deepEqual(await laneOfJob(JOB), { programId: 'prg_owned_1', target: EM }, 'a local lane owns the job');

  const router = world.router();
  const sweeps = makeSweeps({
    router,
    root,
    clock: fakeClock(T0 + HOUR),
    staleJobMs: 1,
    laneOfJob,
    notifyOwnerConflict: () => { throw new Error('the owner surface must not be reached when a lane owns the job'); },
  });
  await sweeps.sweepLandingAttention();

  assert.equal(router.enqueued.length, 1, 'exactly one delivery, through the program router');
  assert.equal(router.enqueued[0].kind, 'lane.stage');
  assert.equal(router.enqueued[0].programId, 'prg_owned_1');
  assert.equal(router.enqueued[0].target, EM, 'the lane EM is the recipient');
  assert.equal(router.enqueued[0].payload.reason, 'landing_escalation');
  assert.equal(router.enqueued[0].payload.jobId, JOB);
  assert.equal(router.enqueued[0].payload.why, 'submitter_not_local', 'the reason rides the lane arm');
  assert.deepEqual(attentionRowsFor(world.db, JOB), [], 'still no local attention row for another box\'s session');

  const after = queue.readJob(root, JOB);
  assert.equal(after.hold.escalated.why, 'submitter_not_local');
  assert.equal(after.hold.escalated.deliveredTo, 'lane_em', 'the record names the lane EM, not the owner');
  await writeJob(root, after, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(router.enqueued.length, 1, 'delivered once per REASON, never repeatedly');
});

test('the SAME forwarded conflict hold with NO lane still records on the owner surface', async () => {
  const world = openWorld();
  const root = store();
  seedForwardedHold(root);

  // A real program world, but no lane names THIS job — the unowned half of the pair.
  const laneOfJob = laneOwningJob(world, 'i-nobody-names-me');
  assert.equal(await laneOfJob(JOB), null, 'no lane names this job, so nothing owns it');

  const router = world.router();
  const ownerSink = [];
  const sweeps = makeSweeps({
    router,
    root,
    clock: fakeClock(T0 + HOUR),
    staleJobMs: 1,
    laneOfJob,
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });
  await sweeps.sweepLandingAttention();

  assert.equal(router.enqueued.length, 0, 'there is no lane to escalate through');
  assert.equal(ownerSink.length, 1, 'the owner surface still records it — sequencing, not replacement');
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  assert.deepEqual(ownerSink[0].paths, ['a.txt']);
  assert.deepEqual(attentionRowsFor(world.db, JOB), []);
  assert.equal(queue.readJob(root, JOB).hold.escalated.deliveredTo, 'owner');
});

// --- A hold that blames a job forwarded from THIS machine's own mirror reaches
// the submitting lane session; one from another machine keeps today's path ---------------------------------
//
// The observed shape: two integrator jobs sat held `gate_failed` for hours while their lane sessions
// thought they were queued. The job files carried `forwarded.from: 'bx-example01'` — the MIRROR on the
// SAME machine, which forwards to the integrator checkout beside it — so `noticeTargetIsLocal` said
// "another box" (the holder has no session map and cannot know better), the holder minted no notice, and
// the hold recorded only `escalate.why: submitter_not_local`. The sweep DELIVERS the hold, so it is the
// side that can read the box-id fact (`localBoxIds`) and rebuild the notice the holder could not mint —
// through the holder's own builder (`holdNoticeOf`), so text and deterministic id cannot drift.

const MIRROR_BOX = 'bx-example01';
const GATE_CMD = 'node ../../tools/lint-parallel.js --config lint/lint-chain.json';
const GATE_LOG = '/home/x/.git/landing/gate-logs/01mnotice.log';

/** The incident's shape through the REAL holder: a job forwarded here, held `gate_failed` on a lint. */
function seedForwardedGateHold(root, { id = JOB, from = MIRROR_BOX } = {}) {
  seed(root, {
    id,
    session: MIRROR_SESSION,
    extra: { tip: 'tip-hold', forwarded: { from, session: MIRROR_SESSION, originalJobId: 'i-orig-hold' } },
  });
  return queue.holdJob(root, id, {
    reason: 'gate_failed',
    paths: ['lib/x.js'],
    failing: [GATE_CMD],
    log: GATE_LOG,
    by: 'attribution',
    rerun: GATE_CMD,
    evidence: { batchId: 'batch-hold', failingFiles: ['lib/x.js'], wake: GATE_CMD },
  });
}

test('a gate_failed hold on a job forwarded from this machine\'s OWN mirror reaches that session with reason, failing names and log path', async () => {
  const world = openWorld();
  const root = store();
  const held = seedForwardedGateHold(root);

  // (1) THE HOLDER cannot know the box is local — no session map — so it mints no notice and requests
  //     the escalation, exactly as the incident's job files show.
  assert.equal(held.hold.attention_id, null, 'the holder mints no local notice for a forwarded job');
  assert.equal(held.attention, null);
  assert.equal(held.hold.escalate.why, 'submitter_not_local');

  // (2) THE SWEEP reads the fact: the forwarding box is a clone on THIS machine, so the session is
  //     local and the hold's own notice is rebuilt and raised — through the existing local raise path.
  const ownerSink = [];
  const router = world.router();
  const sweeps = makeSweeps({
    router,
    root,
    localBoxIds: async () => [MIRROR_BOX],
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });
  await sweeps.sweepLandingAttention();

  const rows = attentionRowsFor(world.db, JOB);
  assert.equal(rows.length, 1, 'exactly one notice for the hold');
  assert.equal(rows[0].target, MIRROR_SESSION, 'addressed to the SUBMITTING lane session');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'gate_failed', 'the hold reason rides the notice');
  assert.match(payload.detail, /is HELD at position 1/, 'the notice names its place in the queue');
  assert.match(payload.detail, /lint-parallel\.js --config lint\/lint-chain\.json/, 'the failing command');
  assert.match(payload.detail, /01mnotice\.log/, 'the gate log path');
  assert.match(payload.next_step, /lint-parallel\.js/, 'and the rerun command leads the one instruction');
  assert.equal(router.raised.length, 1, 'the notice went through the existing local raise path');
  assert.deepEqual(ownerSink, [], 'the session is local — nothing is escalated away from it');

  // Idempotent: the rebuilt notice carries the holder's own deterministic id, so a re-read tick (the
  // directory mtime moved) appends nothing.
  await writeJob(root, queue.readJob(root, JOB), { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 1, 'one notice per hold, never one per sweep');
});

test('a conflict hold on a job forwarded from this machine\'s own mirror reaches the session too', async () => {
  const world = openWorld();
  const root = store();
  seed(root, {
    id: JOB,
    session: MIRROR_SESSION,
    extra: { forwarded: { from: MIRROR_BOX, session: MIRROR_SESSION, originalJobId: 'i-orig-holdc' } },
  });
  queue.holdJob(root, JOB, { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });

  const router = world.router();
  const sweeps = makeSweeps({ router, root, localBoxIds: async () => [MIRROR_BOX], notifyOwnerConflict: () => {} });
  await sweeps.sweepLandingAttention();

  const rows = attentionRowsFor(world.db, JOB);
  assert.equal(rows.length, 1, 'the same-machine conflict hold is a local notice');
  assert.equal(rows[0].target, MIRROR_SESSION);
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'conflict');
  assert.match(payload.detail, /it conflicts with main at bbbbbbbbbb on a\.txt/, 'the same sentence a local hold carries');
});

test('the SAME forwarded gate_failed hold from ANOTHER machine keeps today\'s path — no local row, escalation recorded', async () => {
  const world = openWorld();
  const root = store();
  seedForwardedGateHold(root);

  const ownerSink = [];
  const router = world.router();
  // The fact says the forwarding box is NOT here — the other-machine case, which must stay unchanged.
  const sweeps = makeSweeps({
    router,
    root,
    clock: fakeClock(T0 + HOUR),
    staleJobMs: 1,
    localBoxIds: async () => ['bx-elsewhere'],
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });
  await sweeps.sweepLandingAttention();

  assert.deepEqual(attentionRowsFor(world.db, JOB), [], 'no local attention row for another machine\'s session');
  assert.equal(ownerSink.length, 1, 'the escalation is still DELIVERED');
  assert.equal(ownerSink[0].jobId, JOB);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  const after = queue.readJob(root, JOB);
  assert.equal(after.hold.escalated.why, 'submitter_not_local');
  assert.equal(after.hold.escalated.deliveredTo, 'owner');
  assert.equal(router.raised.length, 0, 'nothing was raised locally');

  await writeJob(root, after, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(ownerSink.length, 1, 'escalated once, never repeatedly');
});

// --- Review fix: the box-id fact is a fact of the PASS, not of the sweep instance -------------
//
// The session list MOVES at runtime. If the union were memoized for the instance's life, the first
// forwarded job seen before any session has a cwd in the mirror clone would freeze `[]` forever and
// every later same-machine forwarded hold would stay silent — the incident again. The sweep must
// re-read the union on each pass (the per-cwd resolution stays cached in `localBoxIds`, so it is
// cheap); a memo MAY span one pass, never the instance.

test('the box-id fact is re-read every pass — pass 2 sees the mirror session and raises the one notice', async () => {
  const world = openWorld();
  const root = store();
  seedForwardedGateHold(root);

  // The dep models the moved session list: pass 1 has no cwd in the mirror clone yet (empty union),
  // pass 2 does. Only the WHOLE-pass scope makes pass 2 ask again.
  let boxIds = [];
  const ownerSink = [];
  const router = world.router();
  const sweeps = makeSweeps({
    router,
    root,
    localBoxIds: async () => boxIds,
    notifyOwnerConflict: (record) => ownerSink.push(record),
  });

  await sweeps.sweepLandingAttention();
  assert.deepEqual(attentionRowsFor(world.db, JOB), [], 'no box-id fact yet: the hold is silent this pass');

  // The mirror session appears (its cwd resolves to the forwarding box). A later tick must NOT reuse
  // pass 1's empty union — the file is re-read (the rename moves the jobs dir mtime) and the union is
  // recomputed.
  boxIds = [MIRROR_BOX];
  await writeJob(root, queue.readJob(root, JOB), { rename: true });
  await sweeps.sweepLandingAttention();

  const rows = attentionRowsFor(world.db, JOB);
  assert.equal(rows.length, 1, 'exactly one notice once the fact is readable — never frozen at pass 1');
  assert.equal(rows[0].target, MIRROR_SESSION);
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.reason, 'gate_failed');
  assert.match(payload.detail, /lint-parallel\.js --config lint\/lint-chain\.json/, 'the failing command');
  assert.match(payload.detail, /01mnotice\.log/, 'the gate log path');
  assert.deepEqual(ownerSink, [], 'by pass 2 the session is local — nothing is escalated');
});

test('within ONE pass the union is read once, however many forwarded jobs the tick holds', async () => {
  const world = openWorld();
  // Two roots in one tick, each with a forwarded gate hold — the per-PASS memo must make that ONE read.
  const rootA = store();
  const rootB = store();
  seedForwardedGateHold(rootA, { id: '01mnotice-a' });
  seedForwardedGateHold(rootB, { id: '01mnotice-b' });

  let reads = 0;
  const router = world.router();
  const sweeps = createAttentionSweeps({
    router,
    listLandingRoots: async () => [rootA, rootB],
    readJobAsync: createLandingReads({}, { listSessions: () => [] }).readJobAsync,
    isSessionLive: () => true,
    hasLiveWatcher: async () => false,
    waitersOf: async () => [],
    markHoldEscalated: queue.markHoldEscalated,
    parkConflictHold: queue.parkConflictHold,
    now: fakeClock().now,
    localBoxIds: async () => { reads += 1; return [MIRROR_BOX]; },
    notifyOwnerConflict: () => {},
  });

  await sweeps.sweepLandingAttention();
  assert.equal(reads, 1, 'one union read for the whole pass');
  assert.equal(attentionRowsFor(world.db, '01mnotice-a').length, 1);
  assert.equal(attentionRowsFor(world.db, '01mnotice-b').length, 1);
});

// --- A MIRROR job whose work the INTEGRATOR has HELD tells its OWN session ----
//
// THE SHAPE: a mirror checkout (box bx-example01) forwards a job to the integrator checkout (box bx-example02)
// as a new integrator job. The integrator holds it on a conflict (.gitignore, docs/README.md), while the
// submitter's `land status` / `memda_landing_status` still shows `forwarded`: the hold lives only nested
// in the MIRROR job file, and nothing raises a notice (the integrator's own holder refuses —
// `escalate.why: 'submitter_not_local'` — because the session is on the mirror's box). The fix covered the
// SAME-machine mirror (the integrator checkout is a clone on this box). This covers the OTHER-machine
// case, and proves the two do not both fire.

const INTEGRATOR_BOX = 'bx-example02';
const INTEGRATOR_JOB = '01m0000000000000002';

/** The incident's MIRROR record: THIS box forwarded `id` to `integrator`, which then held it. */
function seedMirrorRemoteHold(root, {
  id = JOB,
  session = SUBMITTER,
  integrator = INTEGRATOR_BOX,
  integratorJobId = INTEGRATOR_JOB,
  remoteHold = { reason: 'conflict', paths: ['.gitignore', 'docs/README.md'], base: '6d80354b'.repeat(5), targetRef: 'refs/heads/main' },
} = {}) {
  seed(root, {
    id,
    session,
    extra: {
      state: 'forwarded',
      forwarded: {
        integrator, integratorJobId, remoteState: 'queued', remoteHold,
        observedAt: iso(T0), integratorRev: `queued@${iso(T0)}`,
      },
      timestamps: { queued: iso(T0), started: iso(T0) },
    },
  });
  return queue.readJob(root, id);
}

test('a mirror job whose work the integrator HELD raises exactly ONE notice to its own session, naming reason, paths and the integrator job id', async () => {
  const world = openWorld();
  const root = store();
  seedMirrorRemoteHold(root);

  // The integrator is ANOTHER box: its own sweep cannot reach this session, so the MIRROR's sweep must.
  const router = world.router();
  const sweeps = makeSweeps({ router, root, localBoxIds: async () => ['bx-somewhere-else'], notifyOwnerConflict: () => {} });
  await sweeps.sweepLandingAttention();

  const rows = attentionRowsFor(world.db, JOB);
  assert.equal(rows.length, 1, 'exactly one notice for the remote hold');
  assert.equal(rows[0].target, SUBMITTER, 'addressed to the MIRROR job\'s own submittedBy/session');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.source, 'landing');
  assert.equal(payload.reason, 'conflict', 'the integrator\'s hold reason rides the notice');
  assert.match(payload.detail, /\.gitignore, docs\/README\.md/, 'the conflict paths');
  assert.match(payload.detail, new RegExp(`integrator ${INTEGRATOR_BOX} as job ${INTEGRATOR_JOB}`), 'the integrator and its job id');
  assert.equal(router.raised.length, 1, 'the raise went through the existing local path');

  // A re-read tick (the directory mtime moved) appends nothing: the notice's id is deterministic on
  // (job id, reason, base, integratorRev), so a repeat sweep re-raises the SAME row.
  await writeJob(root, queue.readJob(root, JOB), { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 1, 'one notice per remote hold, never one per sweep');

  // A NEW hold (the integrator moved its base) is NEW news — a fresh deterministic id notifies again.
  const moved = queue.readJob(root, JOB);
  moved.forwarded = { ...moved.forwarded, integratorRev: `queued@${iso(T0 + HOUR)}`, remoteHold: { ...moved.forwarded.remoteHold, base: 'f'.repeat(40) } };
  await writeJob(root, moved, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 2, 'a new remote hold notifies again');
});

test('with the integrator on THIS machine its own sweep owns the notice — the mirror yields, so the submitter gets ONE, not two', async () => {
  const world = openWorld();
  // Two checkouts on the SAME machine: the mirror forwards to the integrator beside it.
  const mirrorRoot = store('ctm-mirror-remote-');
  const integRoot = store('ctm-mirror-remote-integ-');
  // The mirror's own job (what the session sees) — forwarded to MIRROR_BOX, held there.
  seedMirrorRemoteHold(mirrorRoot, { id: 'mirror-job', session: MIRROR_SESSION, integrator: MIRROR_BOX, integratorJobId: 'integ-job' });
  // The integrator's copy, forwarded from the mirror's box and held.
  seed(integRoot, {
    id: 'integ-job',
    session: MIRROR_SESSION,
    extra: { forwarded: { from: MIRROR_BOX, session: MIRROR_SESSION, originalJobId: 'mirror-job' } },
  });
  queue.holdJob(integRoot, 'integ-job', { reason: 'conflict', paths: ['.gitignore'], base: 'a'.repeat(40), by: 'preview' });

  const router = world.router();
  const sweeps = makeSweeps({
    router, root: mirrorRoot, roots: [mirrorRoot, integRoot],
    localBoxIds: async () => [MIRROR_BOX], notifyOwnerConflict: () => {},
  });
  await sweeps.sweepLandingAttention();

  // ONE notice TOTAL for the session: the integrator's own job raises it; the mirror's job
  // yields because its integrator IS this machine — so no second row, under any id.
  assert.equal(attentionRowsFor(world.db, 'mirror-job').length, 0, 'the mirror YIELDS — it does not raise a second notice');
  const integRows = attentionRowsFor(world.db, 'integ-job');
  assert.equal(integRows.length, 1, 'exactly one notice, from the integrator side');
  assert.equal(integRows[0].target, MIRROR_SESSION);
  assert.equal(router.raised.length, 1, 'one raise across both roots');

  // Idempotent across a re-read tick, still exactly one.
  await writeJob(mirrorRoot, queue.readJob(mirrorRoot, 'mirror-job'), { rename: true });
  await writeJob(integRoot, queue.readJob(integRoot, 'integ-job'), { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, 'mirror-job').length + attentionRowsFor(world.db, 'integ-job').length, 1, 'still one notice');
});

test('once the integrator releases the hold, the mirror raises nothing new for it', async () => {
  const world = openWorld();
  const root = store();
  seedMirrorRemoteHold(root);
  const router = world.router();
  const sweeps = makeSweeps({ router, root, localBoxIds: async () => ['bx-somewhere-else'], notifyOwnerConflict: () => {} });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 1);

  // The integrator clears the hold (`remoteHold: null`): the mirror's next tick reads a job that is no
  // longer held, so it raises nothing new and the row count is unchanged.
  const cleared = queue.readJob(root, JOB);
  cleared.forwarded = { ...cleared.forwarded, remoteHold: null };
  await writeJob(root, cleared, { rename: true });
  await sweeps.sweepLandingAttention();
  assert.equal(attentionRowsFor(world.db, JOB).length, 1, 'a cleared remote hold raises nothing new');
});
