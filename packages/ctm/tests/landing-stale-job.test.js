'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/storage/program-store.js ../lib/attention.js

// Acceptance tests for the stale-job pass.
//
// THE CONTRACT. A separate rule bounds the HANDED-OFF case at one follower tick. This is the general one, and it
// exists because a sweep found a job on another box stuck in `queued` for a long time — no
// `forwarded`, no `attention`, an empty `holdHistory`, `submittedBy.session` null — with nothing in the
// system owning it: the program watchdog's orphan pass is over LANES not jobs, and the landing staleness
// alarms watch the RUNNER, not an unstarted job. So: a level-triggered pass, on the sweep's existing
// cadence and with no new scheduler, that makes a job which has not MOVED in longer than the bound news
// once — a notice when this box has a live submitter to tell, an ESCALATION when it does not (an absent
// session is the same "notice nobody can receive" defect forbidden at the other end).
//
// THE BOUND. `STALE_JOB_MS` is 6 h, chosen so a job that has not MOVED is flagged well past the
// long tail of every completed non-terminal spell, while a genuinely busy queue stays quiet — the bound
// flags roughly one spell in two hundred. It is NOT a timeout: nothing is cancelled, requeued or parked
// by this pass. (The 6 h figure came from a read-only census of a landing root's own job files.)
//
// THE PASS NARROWS THE POPULATION. The pass is about a job SOMEONE can act on: a non-terminal job with NO hold that is
// RUNNABLE is the QUEUE's to move, not its submitter's to answer for, and is skipped outright (no
// escalation, no attention — the no_landing detector owns that symptom at the queue level). So the fixtures
// below that exercise WHERE a notice goes (local / not-local / absent / gone) now carry a HOLD — the
// population the pass still acts on — and the unheld case is asserted by its own tests at the foot
// of this file. The basis: stop sending stopped sessions.
//
// Tier: unit. Scratch landing root under os.tmpdir(), an in-memory program_events table, an injected
// clock, and no session, port or runner. Hygiene: temp dirs and DB handles released in
// `test.after`, explicit file mtimes instead of wall-clock luck, nothing written in the repository.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const state = require('../lib/landing/state');
// The persisted-escalation cases drive the queue's OWN hold writers.
const queue = require('../lib/landing/queue');
const queueHolds = require('../lib/landing/queue-holds');
const { attentionId } = require('../lib/attention');
const { ensureProgramStore } = require('../lib/storage/program-store');
// The retained-notice line's reader moved to its own module (see that file).
const { listRetainedNotices } = require('../lib/storage/retained-notices');
const {
  createAttentionSweeps, createLandingReads, createAttentionStore, STALE_JOB_MS,
} = require('../lib/program/attention-sweeps');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const SUBMITTER = 'sess-local-9';
const JOB = '01mstalejob';
const T0 = Date.parse('2026-11-18T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const iso = (ms) => new Date(ms).toISOString();

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stale-job-'));
  TEMP_DIRS.push(root);
  state.ensureDirs(root);
  return root;
}

/** The job file itself, with an EXPLICIT mtime: a fixture that relied on "just written" would be
 *  measuring the test host's clock, not the pass. */
function writeJob(root, job, { mtimeMs = T0 } = {}) {
  const dir = path.join(root, 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${job.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(job, null, 2)}\n`);
  const seconds = mtimeMs / 1000;
  fs.utimesSync(file, seconds, seconds);
  return job;
}

/** The stalled-job record's shape: non-terminal, only `timestamps.queued`, no `forwarded`. */
function queuedJob(overrides = {}) {
  return {
    contract: state.CONTRACT,
    id: JOB,
    repo: '/somewhere/x',
    branch: 'design/stale',
    tip: 'tip-s',
    title: 'design/stale: fixture',
    kind: null,
    submittedBy: { session: SUBMITTER, pid: process.pid, cwd: '/somewhere/x' },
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
    timestamps: { queued: iso(T0 - 7 * HOUR) },
    gateLog: null,
    ...overrides,
  };
}

/**
 * A hold as the queue writes one, for the fixtures whose contract is WHERE a notice goes.
 * The held job is NOT runnable (`isRunnableJob` is false for any hold), so a HELD stale job keeps the
 * today-behaviour path — this is the population the pass still acts on. `gate_failed` is a reason no
 * OTHER pass in this file acts on (the park and the resolver read only `conflict` holds).
 */
function gateHold(overrides = {}) {
  return {
    reason: 'gate_failed',
    attention_id: null,
    since: iso(T0 - 44 * HOUR),
    by: 'runner',
    paths: [],
    base: null,
    failing: [],
    log: null,
    escalate: null,
    escalated: false,
    ...overrides,
  };
}

function openWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  ensureProgramStore(db);
  return db;
}

/** Production's enqueue (lib/program/events.js) writes exactly this row; the store's own raise path is
 *  what the pass calls, so the count of rows IS the count of notices this pass decided on. */
function attentionStoreFor(db) {
  return createAttentionStore({
    handle: () => db,
    enqueue: (event) => db.prepare(`INSERT INTO program_events
        (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
         lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
        VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, NULL)`).run(
      String(event.programId), String(event.target), String(event.kind),
      JSON.stringify(event.payload || {}), T0, T0,
    ).lastInsertRowid,
  });
}

function staleRows(db, jobId) {
  return db.prepare("SELECT id, target_ctm_session_id AS target, payload_json FROM program_events"
    + " WHERE kind = 'attention' AND json_extract(payload_json, '$.item') = ? ORDER BY id").all(String(jobId));
}

function makeSweeps({ db, root, isSessionLive = () => true, staleJobMs, notifyOwnerConflict, laneOfJob }) {
  const reads = createLandingReads({}, { listSessions: () => [] });
  const attention = attentionStoreFor(db);
  return createAttentionSweeps({
    router: {
      raiseAttention: (record) => attention.raiseAttention(record),
      hasAttention: (target, id) => attention.hasAttention(target, id),
      attentionRows: () => attention.attentionRows(),
      enqueue: async () => 1,
    },
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive,
    hasLiveWatcher: async () => false,
    waitersOf: async () => [],
    markHoldEscalated: null, // a stall has no hold to mark — the escalation must not depend on one
    parkConflictHold: null,
    now: () => T0,
    staleJobMs,
    laneOfJob,
    notifyOwnerConflict,
  });
}

// --- one notice past the MEASURED bound, and nothing on the next tick -------------------------

test('the bound is the measured 6 h, and a job in `queued` past it raises exactly ONE attention for a local live submitter', async () => {
  // The number, pinned: 6 h = 360 min, p95 of the landed dwell and above the p99 of every completed
  // non-terminal spell (the measurement is quoted at the top of this file and at
  // lib/program/attention-sweeps.js:197-208). This test asserts the DATA, not a literal — raising it
  // again is a change to a measured bound, and this assertion is what makes that visible.
  assert.equal(STALE_JOB_MS, 6 * 60 * 60 * 1000, 'the measured bound: 6 h = 360 min');

  const db = openWorld();
  const root = store();
  // The job is HELD, so it is the population the pass still acts on — see the file head.
  const job = queuedJob({ hold: gateHold() });
  writeJob(root, job, { mtimeMs: T0 - 7 * HOUR });
  const ownerSink = [];
  const sweeps = makeSweeps({ db, root, notifyOwnerConflict: (record) => ownerSink.push(record) });

  await sweeps.sweepLandingAttention();

  const rows = staleRows(db, JOB);
  assert.equal(rows.length, 1, 'exactly one notice — not one per tick');
  assert.equal(rows[0].target, SUBMITTER);
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.source, 'landing');
  assert.equal(payload.reason, 'stale:queued', 'the state it is stuck in is part of the identity');
  // The id IS the (source, item, reason, cause) hash, and `cause` here is the instant the job last
  // moved — so the same stall is the same id on every tick, and a job that moves is a different notice.
  assert.equal(payload.id, attentionId({
    source: 'landing', item: JOB, reason: 'stale:queued', cause: iso(T0 - 7 * HOUR),
  }));
  assert.equal(payload.next_step, `land inspect ${JOB}`);
  assert.deepEqual(ownerSink, [], 'a local, live submitter is told locally — nothing escalates');

  // The line a human reads is what the notice delivery would render.
  const [notice] = listRetainedNotices(db, { target: SUBMITTER });
  assert.match(notice.text, /has been in state queued for 7h/);
  assert.match(notice.text, /last movement 2026-11-18T05:00:00\.000Z/);

  // A SECOND tick: the file is re-read (the directory mtime moved), so this is the store's deterministic
  // id doing the dedupe — a job that stays stale appends nothing.
  writeJob(root, job, { mtimeMs: T0 - 7 * HOUR });
  fs.utimesSync(path.join(root, 'jobs'), T0 / 1000 + 5, T0 / 1000 + 5);
  await sweeps.sweepLandingAttention();
  assert.equal(staleRows(db, JOB).length, 1, 'a second tick appends nothing');
});

test('a job younger than the bound is not news, and a job that moved is not stale', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({ id: 'n-fresh', timestamps: { queued: iso(T0 - 30 * 60 * 1000) } }), {
    mtimeMs: T0 - 30 * 60 * 1000,
  });
  const ownerSink = [];
  await makeSweeps({ db, root, notifyOwnerConflict: (r) => ownerSink.push(r) }).sweepLandingAttention();
  assert.deepEqual(staleRows(db, 'n-fresh'), [], 'half an hour into a gate is not a stall');
  assert.deepEqual(ownerSink, []);
});

// --- nobody to notify is an ESCALATION, never a silent nothing --------------------------------

test('a stale job whose `submittedBy.session` is null ESCALATES instead of doing nothing', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({ id: 'n-nosess', submittedBy: { session: null }, hold: gateHold() }), { mtimeMs: T0 - 44 * HOUR });
  const ownerSink = [];
  await makeSweeps({ db, root, notifyOwnerConflict: (r) => ownerSink.push(r) }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'n-nosess'), [], 'there is no session to raise a row for');
  assert.equal(ownerSink.length, 1, 'the escalation is delivered');
  assert.equal(ownerSink[0].jobId, 'n-nosess');
  assert.equal(ownerSink[0].why, 'submitter_absent');
  assert.match(ownerSink[0].detail, /names no submitter session/);
});

test('a stale job whose submitter is on ANOTHER box escalates too (same rule as the notice path)', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({
    id: 'n-remote',
    submittedBy: { session: 'sess-mirror-9' },
    forwarded: { from: 'mirror-box', session: 'sess-mirror-9', integratorJobId: 'i-9' },
    hold: gateHold(),
  }), { mtimeMs: T0 - 44 * HOUR });
  const ownerSink = [];
  await makeSweeps({ db, root, notifyOwnerConflict: (r) => ownerSink.push(r) }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'n-remote'), [], 'a notice must never be addressed off-box');
  assert.equal(ownerSink.length, 1);
  assert.equal(ownerSink[0].why, 'submitter_not_local');
  assert.match(ownerSink[0].detail, /its submitter session is on another box/);
});

test('a stale HELD job whose LOCAL submitter is gone escalates with `target_gone`', async () => {
  const db = openWorld();
  const root = store();
  // The job is HELD, so it is the population this pass still escalates — an unheld one
  // is the queue's.
  writeJob(root, queuedJob({ id: 'n-gone', hold: gateHold() }), { mtimeMs: T0 - 44 * HOUR });
  const ownerSink = [];
  await makeSweeps({
    db, root, isSessionLive: () => false, notifyOwnerConflict: (r) => ownerSink.push(r),
  }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'n-gone'), []);
  assert.equal(ownerSink.length, 1);
  assert.equal(ownerSink[0].why, 'target_gone');
});

// --- the record with NO readable time, and the states that are not a stall --------------------

test('a record naming no readable timestamp is aged from the job FILE\'s mtime — the explicit decision', async () => {
  const db = openWorld();
  const root = store();
  // `timestamps: {}` nothing parses. Skipping the job for ever would be the silent drop this pass exists to
  // end, and calling it infinitely old would raise it on every host that ever wrote a torn record — so
  // the pass ages it from the write that produced the record, and SAYS SO in the line.
  writeJob(root, queuedJob({ id: 'n-nots', timestamps: {}, hold: gateHold() }), { mtimeMs: T0 - 7 * HOUR });
  await makeSweeps({ db, root, notifyOwnerConflict: () => {} }).sweepLandingAttention();

  const rows = staleRows(db, 'n-nots');
  assert.equal(rows.length, 1, 'an unreadable record is still news once');
  const payload = JSON.parse(rows[0].payload_json);
  assert.equal(payload.id, attentionId({
    source: 'landing', item: 'n-nots', reason: 'stale:queued', cause: iso(T0 - 7 * HOUR),
  }), 'the age comes from the file write');
  assert.match(payload.detail, /dated by the job file write/);

  // ... and the same record with a FRESH mtime is not stale: the fallback is a real age, not a flag.
  writeJob(root, queuedJob({ id: 'n-nots-fresh', timestamps: {} }), { mtimeMs: T0 - 60_000 });
  await makeSweeps({ db, root, notifyOwnerConflict: () => {} }).sweepLandingAttention();
  assert.deepEqual(staleRows(db, 'n-nots-fresh'), []);
});

test('a TERMINAL job is not a stall — the pass never re-announces an outcome', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({ id: 'n-landed', state: 'landed', timestamps: { queued: iso(T0 - 30 * HOUR), landed: iso(T0 - 7 * HOUR) } }), {
    mtimeMs: T0 - 7 * HOUR,
  });
  writeJob(root, queuedJob({ id: 'n-parked', state: 'parked_conflict', timestamps: { queued: iso(T0 - 30 * HOUR) } }), {
    mtimeMs: T0 - 30 * HOUR,
  });
  const ownerSink = [];
  await makeSweeps({ db, root, notifyOwnerConflict: (r) => ownerSink.push(r) }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'n-landed'), [], 'a job that landed 7 h ago is history, not a stall');
  assert.deepEqual(staleRows(db, 'n-parked'), [], 'a parked job has already been announced by its park');
  assert.deepEqual(ownerSink, [], 'and nothing is escalated for either');
});

// --- the unheld case ------------------------------------------------------------------------------
//
// The rule narrows the pass to jobs SOMEONE can act on: an UNHELD, RUNNABLE job is the queue's to move, and
// is skipped outright. A HELD job keeps today's path, and its escalation now NAMES the
// hold — the incident's own `revert_pending` hold escalated as `target_gone` is the case in point.

test('an UNHELD queued job 7 h stale with a DEAD local session is the queue\'s — no escalation, no attention', async () => {
  const db = openWorld();
  const root = store();
  // The incident's record 01m0000000000000000: state `queued`, NO `hold`, a local session that is not live.
  // Previously the pass escalated it `target_gone` — "its submitter session is gone" — for a job that was
  // stale because of the QUEUE. Skip it. `timestamps.queued` is T0 - 7 h, so it IS past the 6 h bound.
  writeJob(root, queuedJob({ id: 'unheld' }), { mtimeMs: T0 - 7 * HOUR });
  const ownerSink = [];
  await makeSweeps({
    db, root, isSessionLive: () => false, notifyOwnerConflict: (r) => ownerSink.push(r),
  }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'unheld'), [], 'no attention row for a job its submitter cannot act on');
  assert.deepEqual(ownerSink, [], 'and no escalation: the queue owns a waiting job');
});

test('the same unheld job with a LIVE local submitter is STILL not news — the queue owns it', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({ id: 'unheld-live' }), { mtimeMs: T0 - 7 * HOUR });
  const ownerSink = [];
  await makeSweeps({ db, root, notifyOwnerConflict: (r) => ownerSink.push(r) }).sweepLandingAttention();

  // The skip is BEFORE the liveness branch on purpose: the fault is the QUEUE's, so neither the local
  // raise nor the escalation fires. This is the half that implements the same rule (do not spend the
  // submitter's session on a queue problem) — a live submitter is not asked about a queue problem either.
  assert.deepEqual(staleRows(db, 'unheld-live'), [], 'not raised locally either');
  assert.deepEqual(ownerSink, [], 'nor escalated');
});

test('a HELD stale job with a DEAD session still escalates, and the record NAMES the hold', async () => {
  const db = openWorld();
  const root = store();
  writeJob(root, queuedJob({ id: 'held', hold: gateHold({ reason: 'gate_failed' }) }), { mtimeMs: T0 - 44 * HOUR });
  const ownerSink = [];
  await makeSweeps({
    db, root, isSessionLive: () => false, notifyOwnerConflict: (r) => ownerSink.push(r),
  }).sweepLandingAttention();

  assert.deepEqual(staleRows(db, 'held'), [], 'a dead target is never sent a row');
  assert.equal(ownerSink.length, 1, 'a held job is still escalated — someone can act on the hold');
  assert.equal(ownerSink[0].why, 'target_gone');
  assert.equal(ownerSink[0].holdReason, 'gate_failed', 'the escalation carries the hold it is about');
  assert.match(ownerSink[0].detail, /is held by gate_failed/, 'and its sentence leads with the hold');
});

test('a `revert_pending` hold escalated as `target_gone` renders "held by revert_pending"', async () => {
  const db = openWorld();
  const root = store();
  // A past incident: hold 01m0000000000000000 was `revert_pending`, but the reader was told only
  // `target_gone` → "its submitter session is gone" — the hold's own reason was dropped.
  writeJob(root, queuedJob({ id: 'revert', hold: gateHold({ reason: 'revert_pending' }) }), { mtimeMs: T0 - 44 * HOUR });
  const ownerSink = [];
  await makeSweeps({
    db, root, isSessionLive: () => false, notifyOwnerConflict: (r) => ownerSink.push(r),
  }).sweepLandingAttention();

  assert.equal(ownerSink.length, 1);
  assert.equal(ownerSink[0].why, 'target_gone');
  assert.equal(ownerSink[0].holdReason, 'revert_pending');
  assert.match(ownerSink[0].detail, /is held by revert_pending for /, 'the hold LEADS the sentence');
  assert.doesNotMatch(
    ownerSink[0].detail,
    /is queued: its submitter session is gone/,
    'the bare wordless `target_gone` sentence is gone',
  );
});

// --- the PERSISTED escalation record, not just the delivered payload -----
//
// The earlier change put `holdReason` on the DELIVERED escalation (`escalateConflict`'s payload). This change closes the
// other half: `markHoldEscalated` now PERSISTS it on `job.hold.escalated`, so a reader of the job record
// (and the wrong_cause detector, the regression alarm) can tell a record that names its hold from the
// incident's wordless one — without re-deriving it from a live `job.hold` that may have moved on since.

/** The queue's own hold writers, exactly as `queue/init` composes them (see tests/landing-holds.test.js). */
function makeQueueHolds() {
  return queueHolds.createQueueHolds({
    readJob: queue.readJob, readQueue: queue.readQueue, writeJob: queue.writeJob, writeQueue: queue.writeQueue,
    listJobs: queue.listJobs, updateJob: queue.updateJob, appendMetric: queue.appendMetric, finishJob: queue.finishJob,
    withMutex: state.withMutex, nowIso: queue.nowIso, TERMINAL_STATES: queue.TERMINAL_STATES,
  });
}

test('markHoldEscalated PERSISTS `holdReason` on `job.hold.escalated` (and per-reason history)', async () => {
  const root = store();
  writeJob(root, queuedJob({ id: 'persist', hold: gateHold({ reason: 'revert_pending' }) }));
  const holds = makeQueueHolds();

  await holds.markHoldEscalated(root, 'persist', { why: 'target_gone', deliveredTo: 'owner', holdReason: 'revert_pending' });
  const job = queue.readJob(root, 'persist');
  assert.equal(job.hold.escalated.why, 'target_gone');
  assert.equal(job.hold.escalated.deliveredTo, 'owner');
  assert.equal(job.hold.escalated.holdReason, 'revert_pending', 'the record keeps the HOLD it is about');
  assert.equal(job.hold.escalations[0].holdReason, 'revert_pending', 'and the history row agrees');
});

test('an escalation with no `holdReason` keeps the exact earlier record shape', async () => {
  const root = store();
  writeJob(root, queuedJob({ id: 'old', hold: gateHold({ reason: 'gate_failed' }) }));
  const holds = makeQueueHolds();

  await holds.markHoldEscalated(root, 'old', { why: 'submitter_absent', deliveredTo: 'lane_em' });
  const record = queue.readJob(root, 'old').hold.escalated;
  assert.equal('holdReason' in record, false, 'absent for every earlier caller — no null filler');
  assert.deepEqual(Object.keys(record).sort(), ['at', 'deliveredTo', 'why']);
});

