'use strict';

// @test-inputs: ../lib/program/attention-sweeps.js ../lib/program/conflict-escalate.js ../lib/program/events-render.js ../lib/landing/conflict-resolve.js ../lib/landing/queue-holds.js ../lib/env-flags.js ../lib/landing/queue-holds/

// The SWEEP half of the acceptance set: the conflictVerdict / preview sweep row,
// REWRITTEN for the sweep pass (= main-red), covering the bound, the once-only
// guard, and the failure isolation.
//
// THE CONTRACT. The conflict-resolution pass is driven by the CTM sweep, on the census the parking
// pass already keeps (`parkExpiredConflicts`): for every held conflict still INSIDE the park bound, the
// queue spends the hold on an ATTEMPT —
//   * a hold with NO `firstAttemptAt` is attempted, HOWEVER OLD IT IS. The earlier code
//     read the bound from the hold's `firstSince` BEFORE the attempt, so two long-held
//     holds escalated with ZERO attempts;
//   * the bound is the ATTEMPT's age (`firstAttemptAtAt + LAND_CONFLICT_ESCALATE_MS`, default 2 h), which
//     is what stops the pass re-submitting for ever;
//   * an escalation this pass produces is RECORDED even when another pass already stamped
//     `hold.escalated` — the once-only guard is per REASON, not per hold;
//   * one job's failure never stops the pass, and the whole pass is behind
//     `CTM_LANDING_CONFLICT_RESOLVE`, whose `0` is EXACTLY today's hold.
//
// WHY THIS FILE IS SEPARATE FROM tests/landing-conflict-resolve.test.js. That file owns the resolver's
// decision table with its collaborators injected. This one owns what the SWEEP DOES with each
// verdict, over a SCRATCH landing store under os.tmpdir() (never the live `.git/landing`): the real
// async job readers, the real queue writers, a fake clock, a record sink where an escalation lands, and
// no session, runner, port or CTM process. The stale-job pass is turned OFF (`staleJobMs: 0`) so the
// rows a test counts are the conflict pass's own.
//
// Tier: unit.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const { conflictFirstAttempt, heldConflictOf, holdEscalatedFor } = require('../lib/landing/queue-holds');
const { createAttentionSweeps, createLandingReads, conflictParkMs } = require('../lib/program/attention-sweeps');
// The escalation block at
// the foot of this file — the escalation that reaches a LANE EM carries the one call that hands the held
// job to a lane, and the renderer draws it.
const escalators = require('../lib/program/conflict-escalate');
const { eventLineBody } = require('../lib/program/events-render');

const ROOTS = [];
after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

const T0 = Date.parse('2026-11-19T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function store(prefix = 'conflict-escalate-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ROOTS.push(root);
  state.ensureDirs(root);
  return root;
}

/** One job on disk through the queue's own writer, so the fixture cannot drift from the runner's record.
 *  `holdFields` is what `conflictHold()` returns (`{hold, conflictAttempt?}`), spread onto the job. */
function seed(root, { id, tip = `tip-${id}`, repo = null, holdFields = null, extra = {} } = {}) {
  const job = {
    contract: state.CONTRACT,
    id,
    // A directory that EXISTS but is not a git repository: the attempt then reaches a real verdict
    // (a `conflict` fix request) instead of dying in a `resolve_error:*` git spawn, so these tests are
    // about the pass's ordering, not about git. (The resolver's real-merge coverage is
    // tests/landing-conflict-resolve.test.js.)
    repo: repo === null ? notARepo(root) : repo,
    branch: `b-${id}`,
    tip,
    title: `${id}: fixture`,
    kind: null,
    submittedBy: { session: `sess-${id}`, pid: process.pid, cwd: root },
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
    // Pinned to the fake clock, so the SWEEP's own stale-job bound measures 0 and never adds a row to
    // the count a conflict test makes.
    timestamps: { queued: iso(T0) },
    gateLog: null,
    ...extra,
  };
  if (holdFields) Object.assign(job, holdFields);
  queue.enqueue(root, job);
  return queue.readJob(root, id);
}

/** The existing, non-repository working directory the fixture jobs point at. */
function notARepo(root) {
  const dir = path.join(root, 'not-a-repo');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A conflict hold as it is written, held since `firstSince` (an ISO stamp). `firstAttemptAt` is
 * the write-once attempt clock — absent (`null`) is the "never attempted" case that must be
 * attempted; `escalated` is the mark a DIFFERENT pass (`staleJobPass`) may already have written.
 */
function conflictHold(firstSince, {
  paths = ['a.txt'], base = 'b'.repeat(40), tip = null, firstAttemptAt = null, escalated = false,
} = {}) {
  const hold = {
    reason: 'conflict',
    attention_id: null,
    since: firstSince,
    firstSince,
    by: 'preview',
    paths,
    base,
    failing: [],
    log: null,
    escalate: null,
    escalated,
  };
  if (firstAttemptAt) hold.firstAttemptAt = firstAttemptAt;
  const fields = { hold };
  if (tip) fields.conflictSince = { at: firstSince, tip };
  if (firstAttemptAt && tip) fields.conflictAttempt = { at: firstAttemptAt, tip };
  return fields;
}

/** The escalation mark, as `staleJobPass` writes it: `{why, at, deliveredTo}`. */
function staleMark(why, atMs) {
  return { why, at: iso(atMs), deliveredTo: 'owner' };
}

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
}

/**
 * The real sweep over one scratch root: real readers/writers, a record sink for the owner surface, and
 * NO lane — so every escalation this pass decides on lands in `ownerSink`, in order. `staleJobMs: 0`
 * turns the stale-job pass OFF, so the only rows are the conflict pass's own.
 */
function makeSweeps({ root, clock = fakeClock(), ownerSink = [] }) {
  const reads = createLandingReads({}, { listSessions: () => [] });
  const sweeps = createAttentionSweeps({
    router: { raiseAttention: async () => 0, hasAttention: () => false },
    listLandingRoots: async () => [root],
    readJobAsync: reads.readJobAsync,
    isSessionLive: () => false,
    hasLiveWatcher: async () => false,
    waitersOf: async () => [],
    parkConflictHold: queue.parkConflictHold,
    markHoldEscalated: queue.markHoldEscalated,
    now: clock.now,
    staleJobMs: 0,
    // No lane carries this job, so the escalation goes to the owner surface — the seam the test watches.
    laneOfJob: async () => null,
    notifyOwnerConflict: async (record) => { ownerSink.push(record); return undefined; },
  });
  return { sweeps, ownerSink };
}

const whyRows = (sink, why) => sink.filter((row) => row && row.why === why);
function fixRequestFiles(root) {
  try {
    return fs.readdirSync(path.join(root, 'fix-requests'));
  } catch {
    return [];
  }
}

// --- A hold that was never attempted is ATTEMPTED, however old it is -------------------------

describe('firstAttemptAt == null ⇒ an attempt, never the bare age bound', () => {
  test('an 18.1 h hold with no firstAttemptAt is attempted (a fixer request), never age-escalated', async () => {
    const root = store();
    const clock = fakeClock(T0);
    const heldSince = iso(T0 - 18.1 * HOUR);
    seed(root, { id: 'j-new', holdFields: conflictHold(heldSince, { paths: ['src/unowned.js'] }) });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    // The verdict came from an ATTEMPT: the unowned path has no clean merge and no regenerate entry, so
    // the pass writes exactly one `conflict` fix request — and NOTHING escalates on the hold's age.
    assert.deepEqual(whyRows(ownerSink, 'conflict_unresolved'), [], 'the bare age bound escalates nothing');
    assert.equal(ownerSink.length, 0, 'no escalation at all this pass');
    assert.equal(fixRequestFiles(root).length, 1, 'the attempt ran and opened the conflict fix request');

    // ... and the attempt is stamped, write-once, from the write path the hold itself owns.
    const held = queue.readJob(root, 'j-new');
    assert.equal(conflictFirstAttempt(held), iso(T0), 'the first attempt is recorded on the hold');
    assert.equal(held.conflictAttempt.at, iso(T0), 'the attempt clock is carried on the job');
    assert.equal(held.conflictAttempt.tip, 'tip-j-new', 'and the tip it was about');
    // The resolve pass now records its outcome on the same record.
    assert.equal(held.conflictAttempt.outcome, 'fix_request', 'the pass recorded its outcome');
    assert.equal(typeof held.conflictAttempt.outcomeAt, 'string', 'and when');
    assert.equal(held.hold.firstAttemptAt, iso(T0), 'and mirrored onto the live hold');
    assert.equal(held.hold.escalated, false, 'the attempt is not an escalation');
  });

  test('the stamp is WRITE-ONCE: a second tick inside the bound neither moves the clock nor escalates', async () => {
    const root = store();
    const clock = fakeClock(T0);
    seed(root, { id: 'j-once', holdFields: conflictHold(iso(T0 - 5 * HOUR)) });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();
    clock.t = T0 + 90 * 60 * 1000; // 90 m later, still inside the 2 h bound measured from the attempt
    await sweeps.sweepLandingAttention();

    const held = queue.readJob(root, 'j-once');
    assert.equal(held.hold.firstAttemptAt, iso(T0), 'the first attempt is still the clock');
    assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 0, '90 m of attempts is inside the bound');
    assert.equal(fixRequestFiles(root).length, 1, 'the fix-request writer is idempotent per (kind, units) — one request');
  });

  test('a re-stamp of an already-stamped hold keeps its paths, base and by', async () => {
    // A second stamp call (another process, no memo) used to fall through to a full re-hold built from
    // the stamp's own empty opts — paths [], base/by null — and the resolver escalated `no_conflict_paths`.
    const root = store();
    seed(root, { id: 'j-restamp', holdFields: conflictHold(iso(T0 - HOUR), { paths: ['x.js', 'y.js'], firstAttemptAt: iso(T0 - 30 * 60 * 1000), tip: 'tip-restamp' }) });
    const before = queue.readJob(root, 'j-restamp');
    await queue.holdJob(root, 'j-restamp', { reason: 'conflict', firstAttemptAt: iso(T0) });
    const after = queue.readJob(root, 'j-restamp');
    assert.deepEqual(after.hold.paths, ['x.js', 'y.js'], 'the conflict files survive a re-stamp');
    assert.equal(after.hold.base, before.hold.base);
    assert.equal(after.hold.by, 'preview');
    assert.equal(after.hold.firstAttemptAt, iso(T0 - 30 * 60 * 1000), 'the first attempt is still the clock');
  });

  test('with no readable paths the attempt still runs and escalates with its OWN reason', async () => {
    const root = store();
    const clock = fakeClock(T0);
    seed(root, { id: 'j-nopaths', holdFields: conflictHold(iso(T0 - 20 * HOUR), { paths: [] }) });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    // The attempt could not even name what to fix, so it escalates — the attempt's reason, never the bare
    // age bound (which is what the earlier code would have said, on the hold's age alone).
    assert.equal(ownerSink.length, 1);
    assert.equal(ownerSink[0].why, 'no_conflict_paths', 'the attempt\'s own verdict');
    assert.equal(fixRequestFiles(root).length, 0, 'nothing to ask a fixer for');
    assert.equal(queue.readJob(root, 'j-nopaths').hold.firstAttemptAt, iso(T0), 'the attempt is still recorded');
  });
});

// --- The bound is the ATTEMPT's age ----------------------------------------------------------

describe('a hold whose firstAttemptAt is older than LAND_CONFLICT_ESCALATE_MS escalates', () => {
  test('a 3 h-old attempt escalates once (default 2 h bound); a 5 m-old attempt is only re-attempted', async () => {
    const root = store();
    const clock = fakeClock(T0);
    seed(root, {
      id: 'j-bound',
      holdFields: conflictHold(iso(T0 - 9 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR), tip: 'tip-j-bound' }),
    });
    seed(root, {
      id: 'j-fresh',
      holdFields: conflictHold(iso(T0 - 9 * HOUR), { firstAttemptAt: iso(T0 - 5 * 60 * 1000), tip: 'tip-j-fresh' }),
    });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    const rows = whyRows(ownerSink, 'conflict_unresolved');
    assert.equal(rows.length, 1, 'exactly the hold past its attempt bound escalates');
    assert.equal(rows[0].jobId, 'j-bound');
    assert.deepEqual(rows[0].paths, ['a.txt'], 'and the escalation names the conflict');
    assert.match(rows[0].detail, /conflict-held for/, 'the detail says what the bound was about');
    // The young one is still just held — inside the bound, doing nothing is correct (the next tick tries).
    assert.equal(queue.readJob(root, 'j-fresh').state, 'queued');

    // Once per reason, not every tick.
    clock.t = T0 + 5 * 60 * 1000;
    await sweeps.sweepLandingAttention();
    assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 1, 'delivered exactly once');
    const mark = queue.readJob(root, 'j-bound').hold.escalated;
    assert.equal(mark && mark.why, 'conflict_unresolved');
    assert.equal(mark.deliveredTo, 'owner');
  });

  test('the bound is the operator\'s knob: LAND_CONFLICT_ESCALATE_MS=1h escalates a 90 m-old attempt', async () => {
    const root = store();
    const clock = fakeClock(T0);
    seed(root, {
      id: 'j-knob',
      holdFields: conflictHold(iso(T0 - 6 * HOUR), { firstAttemptAt: iso(T0 - 90 * 60 * 1000), tip: 'tip-j-knob' }),
    });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });
    const previous = process.env.LAND_CONFLICT_ESCALATE_MS;
    process.env.LAND_CONFLICT_ESCALATE_MS = String(HOUR);
    try {
      await sweeps.sweepLandingAttention();
      assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 1);
    } finally {
      if (previous === undefined) delete process.env.LAND_CONFLICT_ESCALATE_MS;
      else process.env.LAND_CONFLICT_ESCALATE_MS = previous;
    }
  });

  test('a hold INSIDE the park bound is still parked at the park bound, exactly as before ("keep the park")', async () => {
    const root = store();
    const clock = fakeClock(T0);
    const parkMs = conflictParkMs();
    seed(root, { id: 'j-park', holdFields: conflictHold(iso(T0 - parkMs - HOUR)) });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    const parked = queue.readJob(root, 'j-park');
    assert.equal(parked.state, 'parked_conflict', 'a 25 h hold leaves the queue');
    // ... and its own notice is the notice: the escalation pass does not ALSO raise a second alarm for a job
    // that is leaving (see the order comment in lib/program/attention-sweeps.js#parkExpiredConflicts).
    assert.deepEqual(whyRows(ownerSink, 'conflict_unresolved'), []);
  });
});

// --- The resolver's verdict is recorded even when another pass stamped `escalated` ----

describe('the resolver verdict is never swallowed by the once-only guard', () => {
  test('the incident replay: the stale-job pass stamped submitter_not_local; the resolver still records conflict_unresolved', async () => {
    const root = store();
    const clock = fakeClock(T0);
    const heldSince = iso(T0 - 18.1 * HOUR);
    // A held row of the same shape: held well past the stale window, and already escalated
    // by the `staleJobPass` with ITS reason. No `firstAttemptAt` — the resolver had never run.
    seed(root, {
      id: 'j-incident',
      holdFields: conflictHold(heldSince, {
        paths: ['src/unowned.js'],
        escalated: staleMark('submitter_not_local', T0 - 6 * HOUR),
      }),
    });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    // Pass 1: the hold is 18.1 h old and has never been attempted — so it IS attempted, and the
    // mark another pass already wrote is PRESERVED (the stamp is a narrow patch, never a hold rebuild).
    await sweeps.sweepLandingAttention();
    const afterFirst = queue.readJob(root, 'j-incident');
    assert.equal(afterFirst.hold.firstAttemptAt, iso(T0), 'the first attempt is now on the record');
    assert.equal(afterFirst.hold.escalated.why, 'submitter_not_local', 'the marked reason survives the stamp');
    assert.deepEqual(whyRows(ownerSink, 'conflict_unresolved'), [], 'no escalation on the first pass');

    // Pass 2, past the attempt bound: the resolver escalates, and its reason is RECORDED even though
    // `hold.escalated` was already set — the earlier guard at conflict-escalate.js:298 dropped it.
    clock.t = T0 + 3 * HOUR;
    await sweeps.sweepLandingAttention();

    const rows = whyRows(ownerSink, 'conflict_unresolved');
    assert.equal(rows.length, 1, 'the resolver\'s verdict is delivered');
    assert.equal(rows[0].jobId, 'j-incident');
    const held = queue.readJob(root, 'j-incident');
    assert.equal(held.hold.escalated.why, 'conflict_unresolved', 'the record now names the resolver\'s reason');
    assert.deepEqual(
      (held.hold.escalations || []).map((row) => row.why),
      ['submitter_not_local', 'conflict_unresolved'],
      'per REASON, not once per hold — both are on the record',
    );
    assert.equal(held.hold.escalated.deliveredTo, 'owner', 'and it names the recipient that was told');

    // ... and a third tick adds nothing: the same reason is already recorded.
    clock.t = T0 + 4 * HOUR;
    await sweeps.sweepLandingAttention();
    assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 1, 'once per reason, never repeatedly');
    assert.equal((queue.readJob(root, 'j-incident').hold.escalations || []).length, 2);
  });
});

// --- Isolation — one job's failure never stops the pass --------------------------------------

describe('a job whose resolution cannot be attempted does not block the pass', () => {
  test('a census entry whose job file vanished produces nothing, and the other job is still handled', async () => {
    const root = store();
    const clock = fakeClock(T0);
    // Both holds are seconds old, so pass 1 only ATTEMPTS them (fix requests), and escalates nothing.
    seed(root, { id: 'iso-gone', holdFields: conflictHold(iso(T0), { tip: 'tip-iso-gone' }) });
    seed(root, { id: 'iso-live', holdFields: conflictHold(iso(T0), { tip: 'tip-iso-live' }) });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    // Pass 1 builds the census (both holds are seconds old: nothing escalates).
    assert.deepEqual(await sweeps.sweepLandingAttention(), []);
    assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 0);

    // The job FILE disappears under the pass (a queue cleanup, a torn write) while its census entry
    // stays — the resolver has nothing to read and must not take the root's other job down with it.
    fs.rmSync(path.join(root, 'jobs', 'iso-gone.json'));
    clock.t = T0 + 3 * HOUR;

    const raised = await sweeps.sweepLandingAttention();

    const rows = whyRows(ownerSink, 'conflict_unresolved');
    assert.equal(rows.length, 1, 'exactly one escalation — the job that could still be read');
    assert.equal(rows[0].jobId, 'iso-live');
    // ... and it is the escalation verdict, not some other pass's row: the job that could not be attempted
    // produces nothing, and the one that could still be read gets escalated exactly once.
    assert.equal(fs.existsSync(path.join(root, 'jobs', 'iso-gone.json')), false, 'nothing was written back for the vanished job');
    assert.ok(Array.isArray(raised));
  });
});

// --- Reversibility — CTM_LANDING_CONFLICT_RESOLVE=0 is exactly today's hold -------------------

describe('CTM_LANDING_CONFLICT_RESOLVE=0 is exactly today\'s hold', () => {
  test('with the pass OFF a bound-passed hold does nothing at all; with it ON the same hold escalates', async () => {
    const root = store();
    const clock = fakeClock(T0);
    const holdFields = conflictHold(iso(T0 - 9 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR), tip: 'tip-rev-1' });
    const seeded = seed(root, { id: 'rev-1', holdFields });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });
    const previous = process.env.CTM_LANDING_CONFLICT_RESOLVE;
    process.env.CTM_LANDING_CONFLICT_RESOLVE = '0';
    let offRaised;
    try {
      offRaised = await sweeps.sweepLandingAttention();
    } finally {
      if (previous === undefined) delete process.env.CTM_LANDING_CONFLICT_RESOLVE;
      else process.env.CTM_LANDING_CONFLICT_RESOLVE = previous;
    }

    // TODAY'S HOLD, byte for byte: the job keeps its hold and its state, no notice is raised anywhere,
    // and no request/job/commit is produced.
    assert.deepEqual(offRaised, []);
    assert.deepEqual(ownerSink, []);
    const untouched = queue.readJob(root, 'rev-1');
    assert.equal(untouched.state, 'queued');
    assert.deepEqual(untouched.hold, seeded.hold, 'the hold is exactly what it was');
    assert.equal(untouched.holdHistory, undefined, 'no release happened');
    assert.deepEqual(fixRequestFiles(root), [], 'no fix request was written');
    assert.deepEqual(fs.readdirSync(path.join(root, 'jobs')), ['rev-1.json'], 'no resolve job was created');

    // ... and with the flag back to its default the SAME fixture escalates, which is what makes the
    // switch a real reversal rather than a dead branch.
    clock.t = T0 + 60 * 1000;
    await sweeps.sweepLandingAttention();
    assert.equal(whyRows(ownerSink, 'conflict_unresolved').length, 1);
  });
});

// --- no silent park: the park is ANNOUNCED, not silent ------------------------------

// The rule: a conflict hold that passes LAND_CONFLICT_ESCALATE_MS with NEITHER a resolution NOR a
// delivered escalation naming a recipient is the failure. So the record must show BOTH halves at once —
// at the bound it escalates (someone is told), and at the park the escalation is still readable, so a
// reader arriving after the job has left the queue can see that it was announced.
describe('no silent park — the bound escalates and the park keeps the record', () => {
  test('past the attempt bound it escalates, naming a recipient; the park leaves that readable', async () => {
    const root = store();
    const clock = fakeClock(T0);
    const parkMs = conflictParkMs();
    // An UNOWNED path with no clean merge — the hold can only escalate — and an attempt
    // already spent longer ago than the bound.
    seed(root, {
      id: 'announce-1',
      holdFields: conflictHold(iso(T0 - 9 * HOUR), { paths: ['src/unowned.js'], firstAttemptAt: iso(T0 - 3 * HOUR), tip: 'tip-announce-1' }),
    });
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    // Step 3: an escalation row EXISTS and NAMES a real recipient.
    const rows = whyRows(ownerSink, 'conflict_unresolved');
    assert.equal(rows.length, 1, 'exactly one escalation');
    assert.equal(rows[0].jobId, 'announce-1');
    const held = queue.readJob(root, 'announce-1');
    assert.equal(held.state, 'queued', 'an escalation is not a settlement: the job is still held');
    assert.ok(held.hold && held.hold.escalated, 'the record names WHO was told');
    assert.equal(held.hold.escalated.why, 'conflict_unresolved');
    assert.equal(held.hold.escalated.deliveredTo, 'owner', 'a real recipient, readable from the job record');

    // T0 + 25 h: PAST the park bound — the job leaves the queue.
    clock.t = T0 + parkMs + HOUR;
    await sweeps.sweepLandingAttention();

    // Step 4: parked, AND the escalation is still readable from the job record after the park.
    const parked = queue.readJob(root, 'announce-1');
    assert.equal(parked.state, 'parked_conflict', 'the job left the queue');
    assert.equal(parked.hold, undefined, 'the hold moved into holdHistory');
    const last = parked.holdHistory[parked.holdHistory.length - 1];
    assert.equal(last.how, 'parked');
    assert.ok(last.escalated, 'the park is announced, never silent');
    assert.equal(last.escalated.why, 'conflict_unresolved');
    assert.equal(last.escalated.deliveredTo, 'owner');
  });

  test('the invariant, stated as a property: a parked conflict hold always carries a delivered escalation', async () => {
    const root = store();
    const clock = fakeClock(T0);
    seed(root, {
      id: 'announce-2',
      holdFields: conflictHold(iso(T0 - 9 * HOUR), { paths: ['unowned.js'], firstAttemptAt: iso(T0 - 3 * HOUR), tip: 'tip-announce-2' }),
    });
    const { sweeps } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();
    clock.t = T0 + conflictParkMs() + HOUR;
    await sweeps.sweepLandingAttention();

    const parked = queue.readJob(root, 'announce-2');
    const last = (parked.holdHistory || [])[parked.holdHistory.length - 1];
    // "neither a resolution nor a delivered escalation naming a recipient" is the failure: a resolution
    // would have moved the job out of `queued`; this job was never resolved, so the escalation MUST be
    // here — and it must name a surface a human actually watches.
    assert.equal(parked.state, 'parked_conflict');
    assert.ok(last && last.escalated, 'a parked conflict hold is never silent');
    assert.ok(['lane_em', 'owner'].includes(last.escalated.deliveredTo), 'and it names a real recipient');
  });
});

// --- writer/reader pair (lib/landing/queue-holds.js) -------------------------------------------
//
// The resolver's clock and the escalation rule are only as good as the writer/reader pair they live on,
// so the pair is pinned here: `holdJobLocked`'s write-once `firstAttemptAt` stamp (which must not disturb
// an escalation another pass already wrote), `markHoldEscalated`'s per-reason record, and the readers
// (`conflictFirstAttempt`, `heldConflictOf`, `holdEscalatedFor`).

describe('the hold writer/reader pair (write-once attempt, per-reason escalation)', () => {
  test('holdJob stamps firstAttemptAt write-once and never disturbs an existing escalation mark', async () => {
    const root = store();
    const seeded = seed(root, {
      id: 'pair-1',
      holdFields: conflictHold(iso(T0 - 8 * HOUR), { escalated: staleMark('submitter_not_local', T0 - 7 * HOUR) }),
    });
    assert.equal(conflictFirstAttempt(seeded), null, 'never attempted yet');

    const first = await queue.holdJob(root, 'pair-1', { reason: 'conflict', firstAttemptAt: iso(T0) });
    assert.equal(first.hold.firstAttemptAt, iso(T0));
    assert.deepEqual(first.conflictAttempt, { at: iso(T0), tip: 'tip-pair-1' });
    assert.equal(first.hold.escalated.why, 'submitter_not_local', 'the other pass\'s mark survives');
    assert.equal(first.hold.since, iso(T0 - 8 * HOUR), 'and the hold itself is not rebuilt');

    await queue.holdJob(root, 'pair-1', { reason: 'conflict', firstAttemptAt: iso(T0 + HOUR) });
    const after = queue.readJob(root, 'pair-1');
    assert.equal(after.hold.firstAttemptAt, iso(T0), 'write-once: a later stamp does not move the clock');
    assert.deepEqual(heldConflictOf(after).firstAttemptAt, iso(T0), 'and the resolver\'s reader agrees');
  });

  test('markHoldEscalated records per reason, keeps `escalated` as the latest, and is idempotent', async () => {
    const root = store();
    seed(root, { id: 'pair-2', holdFields: conflictHold(iso(T0 - 4 * HOUR)) });

    await queue.markHoldEscalated(root, 'pair-2', { why: 'submitter_not_local', deliveredTo: 'owner' });
    await queue.markHoldEscalated(root, 'pair-2', { why: 'conflict_unresolved', deliveredTo: 'lane_em' });
    const held = queue.readJob(root, 'pair-2');
    assert.deepEqual((held.hold.escalations || []).map((row) => row.why), ['submitter_not_local', 'conflict_unresolved']);
    assert.equal(held.hold.escalated.why, 'conflict_unresolved', 'the summary row is the LATEST escalation');
    assert.equal(held.hold.escalated.deliveredTo, 'lane_em');
    assert.equal(holdEscalatedFor(held.hold, 'submitter_not_local'), true);
    assert.equal(holdEscalatedFor(held.hold, 'conflict_unresolved'), true);
    assert.equal(holdEscalatedFor(held.hold, 'stale'), false);

    await queue.markHoldEscalated(root, 'pair-2', { why: 'conflict_unresolved', deliveredTo: 'owner' });
    assert.equal((queue.readJob(root, 'pair-2').hold.escalations || []).length, 2, 'the same reason is recorded once');
  });

  test('conflictFirstAttempt answers null for a hold that is not a conflict, and for no hold at all', () => {
    assert.equal(conflictFirstAttempt(null), null);
    assert.equal(conflictFirstAttempt({}), null);
    assert.equal(conflictFirstAttempt({ hold: { reason: 'gate_failed' } }), null);
    assert.equal(conflictFirstAttempt({ hold: { reason: 'conflict' } }), null);
    assert.equal(
      conflictFirstAttempt({ hold: { reason: 'conflict', firstAttemptAt: iso(T0) } }),
      iso(T0),
      'the live hold carries it',
    );
  });
});
// --- the lane handover: the escalation
//     that reaches a lane EM carries the ONE call that hands the held job to a lane -------------------
//
// The point is that the EM reading the escalation does not have to be TOLD the rule again: the
// row it receives contains the call to make. Three things must hold together, so all three are here — the
// slug rule (pure), the payload the sweep produces on its PRODUCTION path (`router.enqueue`, the arm
// events-wiring.js actually wires), and the line the renderer draws from that payload.

const LANE_SLUG_RE = /^[a-z][a-z0-9-]{1,23}$/;

describe('the lane-slug rule is lane-create.js\' own, and the handover names the job\'s branch', () => {
  test('merge-<branch>: lowercased, runs of other characters collapsed, ≤24 chars, trailing - stripped', () => {
    // The shapes a real branch takes: a slash, capitals, underscores and dots all collapse to one `-`.
    assert.equal(escalators.mergeSlugFor('feat/lane-or-here'), 'merge-feat-lane-or-here');
    assert.equal(escalators.mergeSlugFor('Fix_Dots.here'), 'merge-fix-dots-here');
    assert.equal(escalators.mergeSlugFor('a//b'), 'merge-a-b');
    // Leading separators are dropped, so the slug still OPENS with a letter (`^[a-z]`).
    assert.equal(escalators.mergeSlugFor('/leading'), 'merge-leading');
    // A branch too long for the 24-char rule is truncated, and the truncation never leaves a `-` behind.
    const long = escalators.mergeSlugFor('feature/a-very-long-branch-name-that-would-not-fit-at-all-');
    assert.equal(long.length, 24, 'the WHOLE slug is at most 24 chars');
    assert.equal(long.endsWith('-'), false, 'and never ends in a separator');
    // Every case the rule can produce satisfies the regex lane-create.js enforces on the other side.
    for (const branch of ['feat/x', 'release/2026-11-19', 'A'.repeat(60), 'x', 'weird@@@chars', 'trailing-']) {
      const slug = escalators.mergeSlugFor(branch);
      assert.match(slug, LANE_SLUG_RE, `${branch} → ${slug}`);
      assert.ok(slug.length <= 24, `${slug} fits`);
    }
  });

  test('the handover line names the branch verbatim and the derived slug', () => {
    const line = escalators.handoverLineFor('feat/lane-or-here');
    assert.equal(
      line,
      'To hand it to a lane: memda_program_lane_create({ repo_root, adopt: { branch: "feat/lane-or-here" },'
        + ' slug: "merge-feat-lane-or-here" }).',
    );
  });
});

/** The real sweep over one scratch root with a LANE owning the job. `withSeam` picks WHICH arm
 *  `deliverToLane` takes: the router (production — lib/program/events-wiring.js wires `laneOfJob` and the
 *  router; the seam is left unset) or the injected `enqueueStageEvent` (what tests/landing-notice-delivery
 *  passes). Both must carry the same handover, so both are exercised. */
function makeLaneSweeps({ root, clock = fakeClock(), lane = { programId: 'prog-3d', target: 'sess-em-3d' }, withSeam = false }) {
  const enqueued = [];
  const stageSink = [];
  const ownerSink = [];
  const sweeps = createAttentionSweeps({
    router: {
      raiseAttention: async () => 0,
      hasAttention: () => false,
      enqueue: async (event) => { enqueued.push(event); return 1; },
    },
    listLandingRoots: async () => [root],
    readJobAsync: createLandingReads({}, { listSessions: () => [] }).readJobAsync,
    isSessionLive: () => false,
    hasLiveWatcher: async () => false,
    waitersOf: async () => [],
    parkConflictHold: queue.parkConflictHold,
    markHoldEscalated: queue.markHoldEscalated,
    now: clock.now,
    laneOfJob: async () => lane,
    ...(withSeam ? { enqueueStageEvent: async (owner, record) => stageSink.push({ owner, record }) } : {}),
    notifyOwnerConflict: async (record) => { ownerSink.push(record); return undefined; },
  });
  return { sweeps, enqueued, stageSink, ownerSink };
}

/** The event the renderer is handed for a router delivery: `{kind, payload}` — see lib/program/events.js. */
function renderedLine(event) {
  return eventLineBody({ kind: event.kind, payload: event.payload });
}

describe('an escalation to a lane EM carries `handover`, and the rendered row draws it', () => {
  test('the router delivery carries the job\'s branch and a valid slug, and the line renders it', async () => {
    const root = store('handover-');
    const clock = fakeClock(T0);
    seed(root, { id: 'ho-1', extra: { branch: 'feat/lane-or-here' }, holdFields: conflictHold(iso(T0 - 3 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR) }) });
    const { sweeps, enqueued, stageSink, ownerSink } = makeLaneSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    assert.equal(enqueued.length, 1, 'one escalation, through the router — the arm production wires');
    assert.deepEqual(stageSink, [], 'and not through the seam production leaves unwired');
    assert.deepEqual(ownerSink, [], 'a job a lane owns never also goes to the owner');
    const event = enqueued[0];
    assert.equal(event.kind, 'lane.stage');
    assert.equal(event.payload.reason, 'landing_escalation');
    assert.equal(event.payload.why, 'conflict_unresolved');
    assert.equal(event.payload.branch, 'feat/lane-or-here');
    assert.equal(
      event.payload.handover,
      'To hand it to a lane: memda_program_lane_create({ repo_root, adopt: { branch: "feat/lane-or-here" },'
        + ' slug: "merge-feat-lane-or-here" }).',
      'the payload carries the exact call, built from the job\'s own branch',
    );
    // ... and the escalation is still exactly the escalation: the same payload an EM got before the
    // handover existed, plus the one field (nothing was reordered or renamed — the "owner arm
    // unchanged" read the other way round).
    for (const field of ['jobId', 'state', 'paths', 'detail']) assert.ok(field in event.payload, field);
    // At the renderer: the row a lane EM reads contains the call.
    const line = renderedLine(event);
    assert.ok(line.includes(event.payload.handover), 'the rendered line carries the handover verbatim');
    assert.match(line, /memda_program_lane_create\(\{ repo_root, adopt: \{ branch: "feat\/lane-or-here" \}/);
    assert.equal(line.length <= 400, true, 'and still fits the line budget');
    // The job records WHO was told, so a restarted process does not deliver it twice.
    assert.equal(queue.readJob(root, 'ho-1').hold.escalated.deliveredTo, 'lane_em');
  });

  test('the injected lane seam (enqueueStageEvent) carries the same `handover`', async () => {
    const root = store('handover-seam-');
    const clock = fakeClock(T0);
    seed(root, { id: 'ho-seam', extra: { branch: 'release/2026-11-19' }, holdFields: conflictHold(iso(T0 - 3 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR) }) });
    const { sweeps, enqueued, stageSink } = makeLaneSweeps({ root, clock, withSeam: true });

    await sweeps.sweepLandingAttention();

    assert.equal(stageSink.length, 1, 'the seam took it');
    assert.deepEqual(enqueued, [], 'and the router was not also written to');
    assert.equal(stageSink[0].record.kind, 'landing_escalation');
    assert.equal(stageSink[0].record.branch, 'release/2026-11-19');
    assert.match(stageSink[0].record.handover, /slug: "merge-release-2026-11-19"/);
  });

  test('a job that names NO branch carries no handover — nothing is invented, and the line never reads `lane : unknown`', async () => {
    const root = store('handover-none-');
    const clock = fakeClock(T0);
    seed(root, { id: 'ho-none', extra: { branch: null }, holdFields: conflictHold(iso(T0 - 3 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR) }) });
    const { sweeps, enqueued } = makeLaneSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].payload.branch, null);
    assert.equal('handover' in enqueued[0].payload, false, 'no branch, no invented slug');
    // ... and the rendered row carries no handover. It names no lane, so it says
    // what happened and the producer's own detail — never the empty `lane : unknown`.
    assert.equal(renderedLine(enqueued[0]), 'landing_escalation — Landing job ho-none (no branch) is held by conflict on a.txt for 0m; '
      + 'it has been conflict-held for 0m and the queue could not resolve it inside its bound.');
  });

  test('the OWNER arm is unchanged: its record carries no `handover` field at all', async () => {
    const root = store('handover-owner-');
    const clock = fakeClock(T0);
    seed(root, { id: 'ho-owner', extra: { branch: 'feat/owner-run' }, holdFields: conflictHold(iso(T0 - 3 * HOUR), { firstAttemptAt: iso(T0 - 3 * HOUR) }) });
    // No lane owns this job: the escalation takes the owner surface, exactly as before.
    const { sweeps, ownerSink } = makeSweeps({ root, clock });

    await sweeps.sweepLandingAttention();

    assert.equal(ownerSink.length, 1);
    assert.equal(ownerSink[0].jobId, 'ho-owner');
    assert.equal('handover' in ownerSink[0], false, 'the owner surface is told what it was always told');
    assert.equal(queue.readJob(root, 'ho-owner').hold.escalated.deliveredTo, 'owner');
  });
});

// ── The CTM main thread stops sleeping on the landing mutex ─────────────────────────────────
//
// `state.withMutex` waits between claims with `sleepSync` (`Atomics.wait`), so a landing-runner hold of
// `<root>/.mutex` freeze the whole CTM event loop for up to `timeoutMs` (10 s) — 27 such blocks in 24 h
// on the primary, 270 s of frozen server. `withMutexAsync` is the twin that yields instead, and every
// main-thread path must reach it.

/** `<root>/.mutex` claimed by `pid` — the real on-disk shape (`owner.json`), so `reapMutexIfDead` sees a
 *  LIVE holder and `withMutexAsync` has to wait for it rather than reap it. */
function claimForeign(root, pid = process.ppid, name) {
  const dir = state.mutexPath(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, state.OWNER_FILENAME), JSON.stringify({ pid, since: new Date().toISOString() }));
  return dir;
}

describe('withMutexAsync waits without blocking the loop', () => {
  test('a foreign hold is waited out while a 10 ms interval keeps ticking', async () => {
    const root = store('mutex-aa-');
    const dir = claimForeign(root);
    let ticks = 0;
    let released = false;
    // Causal barrier, never a wall-clock budget: the interval itself releases the holder once it has
    // ticked 10 times, and the claim can only resolve after the directory is gone — so the resolution
    // ORDER is the proof the loop stayed free, and there is no timer to race.
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks >= 10 && !released) { fs.rmSync(dir, { recursive: true, force: true }); released = true; }
    }, 10);
    let resolvedAfterRelease = false;
    try {
      assert.equal(await state.withMutexAsync(root, () => 'held'), 'held');
      resolvedAfterRelease = released;
    } finally {
      clearInterval(timer);
    }
    assert.equal(released, true, 'the interval released the foreign holder');
    assert.ok(ticks >= 10, `the event loop stayed free while waiting (${ticks} ticks)`);
    assert.equal(resolvedAfterRelease, true, 'the claim resolved only after the release');
    assert.equal(fs.existsSync(dir), false, 'and the mutex is free once the hold is over');
  });

  test('a 200 ms timeout rejects mutex_timeout — and the loop stays free during the wait', async () => {
    const root = store('mutex-ab-');
    claimForeign(root);
    let ticks = 0;
    let t = 0;
    // The deadline is on the INJECTED clock, advanced by the interval — a causal barrier, not a real
    // wait: the timeout can only be reached if the loop is free enough to run the interval that moves
    // the clock, so a blocked loop would hang instead of rejecting.
    const now = () => t;
    const timer = setInterval(() => { ticks += 1; t += 100; }, 10);
    try {
      await assert.rejects(
        () => state.withMutexAsync(root, () => 'never', { timeoutMs: 200, now }),
        (error) => { assert.equal(error.code, 'mutex_timeout'); return true; },
      );
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 2, `the loop stayed free during the wait (${ticks} ticks advanced the injected clock to ${t} ms)`);
  });

  test('a dead holder is reaped and the async claim succeeds', async () => {
    const root = store('mutex-ac-');
    const DEAD_PID = 999999; // no such process on this host
    const dir = claimForeign(root, DEAD_PID);
    const kill = (pid) => {
      if (pid === DEAD_PID) { const error = new Error('no such process'); error.code = 'ESRCH'; throw error; }
      return process.kill(pid, 0);
    };
    assert.equal(await state.withMutexAsync(root, () => 'reaped', { timeoutMs: 2000, kill }), 'reaped');
    assert.equal(fs.existsSync(dir), false, 'the dead holder was reaped and the hold released');
  });

  test('a >1000 ms wait and hold each warn once, on the injected clock — no real sleeping', async () => {
    const root = store('mutex-ae-');
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    try {
      let t = 5_000_000;
      const now = () => (t += 2000); // every read is 2 s later: the warnings need no timer at all
      assert.equal(await state.withMutexAsync(root, () => 'ok', { now, label: 'unit' }), 'ok');
    } finally {
      console.warn = realWarn;
    }
    // No real-time assertion here on purpose: the injected clock is the proof nothing slept, and an
    // `assert(Date.now() - … < N)` would itself be a wall-clock budget.
    const lines = warnings.filter((line) => line.startsWith('[landing-mutex]'));
    const waitLines = lines.filter((line) => line.includes('] wait '));
    const holdLines = lines.filter((line) => line.includes('] hold '));
    assert.equal(waitLines.length, 1, `ONE slow-wait line (${JSON.stringify(warnings)})`);
    assert.equal(holdLines.length, 1, `ONE slow-hold line (${JSON.stringify(warnings)})`);
    assert.match(waitLines[0], /^\[landing-mutex\] wait \d+ms on \.mutex pid=\d+ label=unit$/);
    assert.match(holdLines[0], /^\[landing-mutex\] hold \d+ms on \.mutex pid=\d+ label=unit$/);
  });

  test('a fast claim and hold warn nothing', async () => {
    const root = store('mutex-ae-quiet-');
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    try {
      assert.equal(await state.withMutexAsync(root, () => 'ok'), 'ok');
    } finally {
      console.warn = realWarn;
    }
    assert.deepEqual(warnings.filter((line) => line.startsWith('[landing-mutex]')), []);
  });

  test('releases the mutex when fn rejects or returns a promise', async () => {
    const root = store('mutex-release-');
    await assert.rejects(() => state.withMutexAsync(root, async () => { throw new Error('nope'); }), /nope/);
    assert.equal(fs.existsSync(state.mutexPath(root)), false, 'a rejected fn still releases the mutex');
    assert.equal(await state.withMutexAsync(root, () => Promise.resolve('later')), 'later', 'a promise is awaited');
    assert.equal(fs.existsSync(state.mutexPath(root)), false, 'and released after it settles');
  });
});

describe('the non-blocking queue-hold writers (facade)', () => {
  test('holdJobAsync / releaseHoldAsync write the same records as the sync writers', async () => {
    const root = store('mutex-writers-');
    seed(root, { id: 'j-w' });
    await queue.holdJobAsync(root, 'j-w', { reason: 'conflict' });
    assert.equal(queue.readJob(root, 'j-w').hold.reason, 'conflict', 'held asynchronously');
    await queue.releaseHoldAsync(root, 'j-w', { how: 'rule_breaker' });
    const job = queue.readJob(root, 'j-w');
    assert.equal(job.hold, undefined, 'released asynchronously');
    assert.equal(job.holdHistory[job.holdHistory.length - 1].how, 'rule_breaker', 'the release names its reason');
  });

  test('markHoldEscalatedAsync records the escalation; parkConflictHoldAsync parks the hold', async () => {
    const root = store('mutex-mark-');
    seed(root, { id: 'j-m', holdFields: conflictHold(iso(T0)) });
    await queue.markHoldEscalatedAsync(root, 'j-m', { why: 'conflict', deliveredTo: 'owner' });
    assert.equal(holdEscalatedFor(queue.readJob(root, 'j-m').hold, 'conflict'), true, 'escalation recorded');
    const parked = await queue.parkConflictHoldAsync(root, 'j-m', { why: 'conflict_expired', now: T0 + HOUR });
    assert.equal(parked.state, 'parked_conflict', 'parked asynchronously');
    assert.equal(queue.readJob(root, 'j-m').hold, undefined, 'the hold moved into holdHistory[]');
  });

  test('the async siblings resolve null for an unknown job, exactly as the sync writers do', async () => {
    const root = store('mutex-missing-');
    assert.equal(await queue.holdJobAsync(root, 'nope', { reason: 'conflict' }), null);
    assert.equal(await queue.releaseHoldAsync(root, 'nope'), null);
  });

  test('a mutex failure propagates out of every async sibling — never swallowed', async () => {
    const queueHolds = require('../lib/landing/queue-holds');
    const base = {
      readJob: () => null, readQueue: () => ({ order: [] }), writeJob: () => {}, writeQueue: () => {},
      listJobs: () => [], updateJob: () => {}, appendMetric: () => {}, finishJob: () => {},
      nowIso: () => new Date().toISOString(), TERMINAL_STATES: [],
    };
    const broken = queueHolds.createQueueHolds({
      ...base,
      withMutex: (r, fn) => fn(),
      withMutexAsync: () => Promise.reject(Object.assign(new Error('timed out'), { code: 'mutex_timeout' })),
    });
    for (const call of [
      () => broken.holdJobAsync('/nowhere', 'j', { reason: 'conflict' }),
      () => broken.releaseHoldAsync('/nowhere', 'j'),
      () => broken.markHoldEscalatedAsync('/nowhere', 'j', { why: 'conflict' }),
      () => broken.parkConflictHoldAsync('/nowhere', 'j'),
    ]) {
      await assert.rejects(call, (error) => error.code === 'mutex_timeout');
    }
    // A bare double that injects ONLY the sync mutex still works: the async siblings fall back to it.
    const fallback = queueHolds.createQueueHolds({ ...base, withMutex: (r, fn) => fn() });
    assert.equal(await fallback.holdJobAsync('/nowhere', 'j', { reason: 'conflict' }), null);
  });
});

describe('no main-thread caller reaches a synchronous hold writer', () => {
  const SYNC_WRITERS = new Set(['holdJob', 'markHoldEscalated', 'parkConflictHold', 'releaseHold']);

  /** Every CALL whose callee names a sync writer — a bare `holdJob(...)` or a method call
   *  (`queue.holdJob(...)`, `holds.releaseHold(...)`). A READ of the name is deliberately not flagged:
   *  the injected dep seams keep their historical key (`deps.markHoldEscalated`) so existing test doubles
   *  keep working, and a read cannot block the loop — only a CALL can take the synchronous mutex. */
  function syncWriterCalls(source) {
    const acorn = require('acorn');
    const hits = [];
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    const visit = (node) => {
      if (node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const child of node) visit(child); return; }
      if (typeof node.type !== 'string') return;
      if (node.type === 'CallExpression') {
        const callee = node.callee;
        const name = callee && callee.type === 'Identifier' ? callee.name
          : (callee && callee.type === 'MemberExpression' && !callee.computed
            && callee.property && callee.property.type === 'Identifier' ? callee.property.name : null);
        if (name && SYNC_WRITERS.has(name)) hits.push(`${name}() at line ${node.loc.start.line}`);
      }
      for (const key of Object.keys(node)) {
        if (key === 'loc' || key === 'start' || key === 'end') continue;
        visit(node[key]);
      }
    };
    visit(ast);
    return hits;
  }

  for (const rel of [
    'lib/program/conflict-escalate.js',
    'lib/program/attention-sweeps.js',
    'lib/landing/queue-self-check-act.js',
  ]) {
    test(`${rel} reaches only the *Async hold writers`, () => {
      const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.deepEqual(syncWriterCalls(source), [], `${rel} calls a synchronous hold writer`);
    });
  }
});
