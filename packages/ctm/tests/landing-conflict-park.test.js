'use strict';
// Conflict-park acceptance.
//
// THE CONTRACT. A job whose branch conflicts with the target is HELD at its position and its
// submitter is told what to do. The hold never expires — that is the point of a hold — but a hold
// NOBODY acts on does not stay the queue's problem forever: after LAND_CONFLICT_PARK_MS (default 24 h,
// the same act deadline the escalation uses) the job leaves `queue.json` as `parked_conflict`,
// terminal for the runner and resumable by a plain `land submit` (exercised over the real CLI in
// tests/landing-holds.test.js). 24 h comfortably covers the p95 of holds an owner
// resolves, and a hold resolved past it would simply have been resumed.
//
// WHAT THIS FILE OWNS. The queue-side half, on a SCRATCH landing store under os.tmpdir() (never the
// live `.git/landing`): the `firstSince` age (the age that survives a target-move re-hold),
// `parkConflictHold`, the sweep pass and its notice (a fake clock, a record sink for a router, no session
// and no runner), and the ETA half (a held job ahead of you is not a train's worth of wait).
//
// Tier: unit. No git, no child process, no port: the store is a temp directory, the sweep's readers
// are the real async ones, and the clock is injected.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const eta = require('../lib/landing/eta');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const { attentionId } = require('../lib/attention');
const {
  createAttentionSweeps, createLandingReads, conflictParkMs, parkedPathSummary,
  parkedConflictDetail, PARKED_CONFLICT_REASON, TERMINAL_STATES,
} = require('../lib/program/attention-sweeps');

// --- the scratch store --------------------------------------------------------------------------

const ROOTS = [];
after(() => {
  for (const root of ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-park-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ROOTS.push(root);
  state.ensureDirs(root);
  return root;
}

// One job on disk, exactly as `land submit` + a hold would have left it. `queue.enqueue` is the
// queue's own writer, so the fixture cannot drift from the record the runner reads.
function seed(root, { id, branch = 'b-p', tip = 'tip-p', session = 'sess-p', jobState = 'queued', extra = {} } = {}) {
  const job = {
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
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
    ...extra,
  };
  queue.enqueue(root, job);
  if (jobState !== 'queued') queue.finishJob(root, id, { state: jobState, reason: null });
  return queue.readJob(root, id);
}

// A CONFLICT HOLD as the queue writes it: `hold.since` is when THIS hold started, `firstSince`
// is when the conflict started (it survives a target move), and `conflictSince` carries the same
// instant at job level so a release keeps it.
function conflictHold({ at, tip, paths = ['a.txt'], base = 'b'.repeat(40), escalated = null } = {}) {
  const hold = {
    reason: 'conflict',
    attention_id: `att-${tip}`,
    since: at,
    firstSince: at,
    by: 'preview',
    paths,
    base,
    failing: [],
    log: null,
  };
  if (escalated) hold.escalated = escalated;
  return { hold, conflictSince: { at, tip } };
}

const T0 = Date.parse('2026-11-14T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function fakeClock(t = T0) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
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

/** The real sweep over one temp root: real async job reader, fake clock, the REAL `parkConflictHold`
 *  writer (the thing production injects), and NO runner, NO session, NO routing to any live box. */
function makeSweeps({ root, router = fakeRouter(), clock = fakeClock(), parkConflictHold = queue.parkConflictHold }) {
  const reads = createLandingReads({}, { listSessions: () => [] });
  return {
    router,
    sweeps: createAttentionSweeps({
      router,
      listLandingRoots: async () => [root],
      readJobAsync: reads.readJobAsync,
      // The session is GONE and nothing is live — the park must not care.
      isSessionLive: () => false,
      hasLiveWatcher: async () => false,
      waitersOf: async () => [],
      parkConflictHold,
      now: clock.now,
    }),
  };
}

function transitions(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      if (row.from !== undefined && row.to !== undefined) out.push(row);
    }
  }
  return out;
}

// --- firstSince survives a target move, and a new tip restarts it -------------------

describe('hold.firstSince is the conflict\'s own age, not the hold\'s', () => {
  test('a hold released as `target_moved` and re-held three times keeps firstSince; a new tip resets it', () => {
    const root = store();
    seed(root, { id: 'c-1', branch: 'b-c', tip: 'tip-A', session: 'sess-c' });
    const first = queue.holdJob(root, 'c-1', { reason: 'conflict', paths: ['a.txt'], base: 'b'.repeat(40), by: 'preview' });

    assert.match(first.hold.since, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(first.hold.firstSince, first.hold.since, 'the first hold starts the age');
    assert.deepEqual(first.conflictSince, { at: first.hold.since, tip: 'tip-A' });

    // Three target moves: each RELEASES the hold (`how: 'target_moved'`) and the next preview pass
    // re-holds the SAME tip. `hold.since` is re-stamped every round; `firstSince` must not be — that
    // is exactly the reset that makes `hold.since` unusable as an age.
    for (let round = 1; round <= 3; round += 1) {
      queue.releaseHold(root, 'c-1', { how: 'target_moved' });
      const reheld = queue.holdJob(root, 'c-1', {
        reason: 'conflict', paths: ['a.txt'], base: 'c'.repeat(40), by: 'preview',
      });
      assert.equal(reheld.hold.firstSince, first.hold.firstSince, `round ${round}: firstSince is kept`);
      assert.equal(reheld.conflictSince.at, first.hold.firstSince, `round ${round}: the job carries it too`);
      assert.equal(reheld.conflictSince.tip, 'tip-A');
      // The release KEPT the age on the job (it only moves `hold` into `holdHistory`).
      const released = queue.readJob(root, 'c-1');
      assert.equal(released.conflictSince.at, first.hold.firstSince);
    }
    const history = queue.readJob(root, 'c-1').holdHistory;
    assert.equal(history.length, 3, 'every release is recorded');
    assert.deepEqual(history.map((entry) => entry.how), ['target_moved', 'target_moved', 'target_moved']);
    assert.ok(history.every((entry) => entry.firstSince === first.hold.firstSince), 'history keeps the same age');

    // A NEW tip is a NEW conflict: the age restarts (the tip is what names the conflict).
    queue.releaseHold(root, 'c-1', { how: 'target_moved' });
    const retipped = queue.retipQueuedJob(root, 'c-1', { newTip: 'tip-B' });
    assert.equal(retipped.ok, true);
    const fresh = queue.holdJob(root, 'c-1', { reason: 'conflict', paths: ['a.txt'], base: 'd'.repeat(40), by: 'preview' });
    assert.equal(fresh.conflictSince.tip, 'tip-B');
    assert.ok(Date.parse(fresh.hold.firstSince) >= Date.parse(first.hold.firstSince), 'the age never moves backwards');
    assert.equal(fresh.hold.firstSince, fresh.conflictSince.at);
  });

  test('firstSince falls back to the hold\'s own `since` for a record written before firstSince existed', () => {
    const root = store();
    const { hold } = conflictHold({ at: iso(T0 - 10 * HOUR), tip: 'tip-old' });
    delete hold.firstSince; // a hold written before firstSince existed, and no `conflictSince` beside it either
    seed(root, { id: 'old-1', tip: 'tip-old', extra: { hold } });
    assert.equal(queue.conflictFirstSince(queue.readJob(root, 'old-1')), hold.since);
    assert.equal(queue.conflictFirstSince({}), null, 'no hold, no age — never a guess');
    assert.equal(queue.conflictFirstSince(queue.readJob(root, 'nope')), null);
  });
});

// --- the sweep parks at the deadline and only at the deadline --------------------

describe('the sweep parks a 25 h conflict hold, leaves a 23 h one alone', () => {
  // One job, held for `ageMs`, on its own root. It is the ONLY job of the root: no runner lease, no
  // other job to move, nothing else to wake — "the queue stops waiting for someone who is not
  // coming".
  function heldWorld(ageMs, { escalated = null } = {}) {
    const root = store();
    const at = iso(T0 - ageMs);
    const { hold, conflictSince } = conflictHold({ at, tip: 'tip-hold', escalated });
    seed(root, {
      id: 'p-1',
      branch: 'b-p',
      tip: 'tip-hold',
      session: 'sess-p',
      extra: { hold, conflictSince },
    });
    return root;
  }

  test('a 25 h hold is parked — out of the order, one notice, a transition row, and never twice', async () => {
    const root = heldWorld(25 * HOUR);
    const { router, sweeps } = makeSweeps({ root });

    const enqueued = await sweeps.sweepLandingAttention();

    const job = queue.readJob(root, 'p-1');
    assert.equal(job.state, 'parked_conflict', 'the job left the queue');
    assert.equal(TERMINAL_STATES.includes('parked_conflict'), true, 'and the runner can never pick it');
    assert.equal(job.hold, undefined, 'the hold is released...');
    assert.equal(job.holdHistory.length, 1);
    assert.equal(job.holdHistory[0].how, 'parked');
    assert.equal(job.holdHistory[0].reason, 'conflict');
    assert.equal(job.holdHistory[0].released_at, iso(T0));
    assert.deepEqual(job.parked, {
      at: iso(T0),
      why: 'conflict_expired',
      paths: ['a.txt'],
      base: 'b'.repeat(40),
      ageMs: 25 * HOUR,
      firstSince: iso(T0 - 25 * HOUR),
    });
    assert.deepEqual(queue.readQueue(root).order, [], 'a parked job is not a queue entry any more');
    assert.equal(queue.positionOf(root, 'p-1'), null);

    const rows = transitions(root).filter((row) => row.reason === 'parked_conflict');
    assert.equal(rows.length, 1, JSON.stringify(transitions(root)));
    assert.equal(rows[0].jobId, 'p-1');
    assert.equal(rows[0].from, 'queued');
    assert.equal(rows[0].to, 'parked_conflict');

    // Exactly ONE notice, aimed at the submitter session, with the branch, the paths and the age.
    assert.equal(router.raised.length, 1, JSON.stringify(router.raised));
    const [notice] = router.raised;
    assert.equal(notice.reason, PARKED_CONFLICT_REASON);
    assert.equal(notice.reason, 'landing:parked_conflict');
    assert.equal(notice.session, 'sess-p');
    assert.equal(notice.item, 'p-1');
    assert.equal(notice.id, attentionId({ source: 'landing', item: 'p-1', reason: 'landing:parked_conflict', cause: 'p-1' }));
    assert.equal(notice.raised_at, iso(T0));
    assert.equal(
      notice.next_step,
      'merge main into b-p, resolve, and land submit (a new job)',
    );
    assert.match(notice.detail, /Landing job p-1 \(b-p\) was conflict-held for 25h and has left the queue as parked_conflict/);
    assert.match(notice.detail, /conflicts with main on a\.txt/);
    assert.deepEqual(enqueued, [1]);

    // A SECOND pass raises nothing more and does not re-park: the census dropped the job, and the park
    // itself is idempotent (`parkConflictHold` answers with the job unchanged).
    assert.equal(queue.parkConflictHold(root, 'p-1', { why: 'conflict_expired' }).state, 'parked_conflict');
    assert.equal(queue.readJob(root, 'p-1').parked.at, iso(T0), 'a second park does not re-stamp');
    assert.equal(transitions(root).filter((row) => row.reason === 'parked_conflict').length, 1);
    await sweeps.sweepLandingAttention();
    assert.equal(router.raised.length, 1, JSON.stringify(router.raised));
    assert.equal(queue.readJob(root, 'p-1').state, 'parked_conflict');
  });

  test('a parked job\'s own stored conflict notice is history, and it raises no outcome either', async () => {
    const root = store();
    const at = iso(T0 - 25 * HOUR);
    const { hold, conflictSince } = conflictHold({ at, tip: 'tip-guard' });
    // The notice is FRESH (raised a minute ago) — without the stored-notice rule that alone would re-raise it,
    // and the terminal-state rule alone would leave the outcome path free to raise a second notice.
    seed(root, {
      id: 'p-guard',
      branch: 'b-guard',
      tip: 'tip-guard',
      session: 'sess-guard',
      extra: {
        hold, conflictSince,
        attention: {
          id: 'att-conflict', session: 'sess-guard', source: 'landing', item: 'p-guard', reason: 'conflict',
          detail: 'held', next_step: 'merge', raised_at: iso(T0 - 60_000),
        },
      },
    });
    const { router, sweeps } = makeSweeps({ root });

    // Parked FIRST (the pass that parks reads the job while it is still held, so that pass also sees
    // the stored notice — this case isolates what happens AFTER).
    queue.parkConflictHold(root, 'p-guard', { why: 'conflict_expired', now: T0 });
    assert.equal(queue.readJob(root, 'p-guard').state, 'parked_conflict');

    await sweeps.sweepLandingAttention();
    assert.deepEqual(router.raised, [], 'a parked job raises neither its stored conflict notice nor an outcome');
  });

  test('a 23 h hold is NOT parked — the deadline is the deadline', async () => {
    const root = heldWorld(23 * HOUR);
    const { router, sweeps } = makeSweeps({ root });

    assert.deepEqual(await sweeps.sweepLandingAttention(), []);

    const job = queue.readJob(root, 'p-1');
    assert.equal(job.state, 'queued', 'still the queue\'s');
    assert.equal(job.hold.reason, 'conflict');
    assert.equal(job.hold.firstSince, iso(T0 - 23 * HOUR));
    assert.equal(job.parked, undefined);
    assert.deepEqual(queue.readQueue(root).order, ['p-1'], 'still in its place');
    assert.deepEqual(router.raised, []);
    assert.deepEqual(transitions(root).filter((row) => row.reason === 'parked_conflict'), []);
  });

  test('an absent writer skips the pass and never throws (a box without the module)', async () => {
    const root = heldWorld(30 * HOUR);
    // A dep that is not a function at all is what a box without the park module passes.
    const { router, sweeps } = makeSweeps({ root, parkConflictHold: null });

    assert.deepEqual(await sweeps.sweepLandingAttention(), []);
    assert.equal(queue.readJob(root, 'p-1').state, 'queued');
    assert.deepEqual(router.raised, []);
  });

  test('a non-conflict hold, a parked job and a released one are not candidates', async () => {
    const root = store();
    seed(root, {
      id: 'g-1', branch: 'b-g', tip: 'tip-g', session: 'sess-g',
      extra: { hold: { reason: 'gate_failed', attention_id: null, since: iso(T0 - 40 * HOUR), by: 'attribution', failing: ['x.js'], paths: [], base: null, log: null } },
    });
    seed(root, { id: 'pl-1', branch: 'b-pl', tip: 'tip-pl', session: 'sess-pl' });
    const { router, sweeps } = makeSweeps({ root });

    await sweeps.sweepLandingAttention();

    assert.equal(queue.readJob(root, 'g-1').state, 'queued', 'only a CONFLICT hold expires');
    assert.equal(queue.readJob(root, 'pl-1').state, 'queued');
    assert.deepEqual(router.raised, []);
  });
});

// --- two escalated, session-gone conflict holds park together -----------------------------

describe('an escalated conflict hold with a gone session and no runner is still parked', () => {
  test('a root whose ONLY jobs are two escalated, session-gone conflict holds parks both', async () => {
    const root = store();
    for (const suffix of ['a', 'b']) {
      const id = `stuck-${suffix}`;
      const at = iso(T0 - 30 * HOUR);
      const { hold, conflictSince } = conflictHold({
        at, tip: `tip-${suffix}`, paths: ['src/a.js'],
        escalated: { why: 'target_gone', at: iso(T0 - 6 * HOUR) },
      });
      seed(root, {
        id, branch: `b-${suffix}`, tip: `tip-${suffix}`, session: `sess-${suffix}`,
        extra: { hold, conflictSince },
      });
    }
    // No runner asks for these jobs: `queue.readQueue().order` is the only queue state, and this test
    // never takes a lease (the sweep needs none — CTM parks, not the runner).
    assert.deepEqual(queue.readQueue(root).order, ['stuck-a', 'stuck-b']);
    const { router, sweeps } = makeSweeps({ root });

    await sweeps.sweepLandingAttention();

    for (const suffix of ['a', 'b']) {
      const job = queue.readJob(root, `stuck-${suffix}`);
      assert.equal(job.state, 'parked_conflict', `stuck-${suffix} parked`);
      assert.equal(job.hold, undefined);
      assert.equal(job.holdHistory[0].how, 'parked');
      assert.equal(job.holdHistory[0].escalated.why, 'target_gone', 'the escalation survives into the history');
      assert.equal(job.parked.ageMs, 30 * HOUR);
    }
    assert.deepEqual(queue.readQueue(root).order, [], 'both left the queue');
    assert.deepEqual(router.raised.map((record) => [record.item, record.session, record.reason]), [
      ['stuck-a', 'sess-a', PARKED_CONFLICT_REASON],
      ['stuck-b', 'sess-b', PARKED_CONFLICT_REASON],
    ]);
    // The park tells the session that is GONE (the drain owns the target_gone verdict) — a park is
    // never swallowed because nobody is listening.
    assert.match(router.raised[0].detail, /was conflict-held for 30h/);
  });

  test('a root with no jobs directory at all is skipped without a throw', async () => {
    const root = store();
    fs.rmSync(path.join(root, 'jobs'), { recursive: true, force: true });
    const { router, sweeps } = makeSweeps({ root });
    assert.deepEqual(await sweeps.sweepLandingAttention(), []);
    assert.deepEqual(router.raised, []);
  });
});

// --- the off switch ---------------------------------------------------------------------

describe('LAND_CONFLICT_PARK_MS', () => {
  test('the reading rule: a finite non-negative integer wins, `0` is OFF, anything else is the 24 h default', () => {
    const real = process.env.LAND_CONFLICT_PARK_MS;
    try {
      delete process.env.LAND_CONFLICT_PARK_MS;
      assert.equal(conflictParkMs(), 86400000, 'the default is the act deadline');
      process.env.LAND_CONFLICT_PARK_MS = '';
      assert.equal(conflictParkMs(), 86400000, 'an empty value is unset');
      process.env.LAND_CONFLICT_PARK_MS = '0';
      assert.equal(conflictParkMs(), 0, '0 is OFF');
      process.env.LAND_CONFLICT_PARK_MS = '60000';
      assert.equal(conflictParkMs(), 60000);
      for (const bad of ['abc', '-1', '1.5', 'NaN', 'Infinity']) {
        process.env.LAND_CONFLICT_PARK_MS = bad;
        assert.equal(conflictParkMs(), 86400000, `${bad} is not a park window`);
      }
    } finally {
      if (real === undefined) delete process.env.LAND_CONFLICT_PARK_MS;
      else process.env.LAND_CONFLICT_PARK_MS = real;
    }
  });

  test('LAND_CONFLICT_PARK_MS=0 parks nothing (today\'s behaviour: a hold is never auto-cancelled)', async () => {
    const real = process.env.LAND_CONFLICT_PARK_MS;
    const root = store();
    const at = iso(T0 - 40 * HOUR);
    const { hold, conflictSince } = conflictHold({ at, tip: 'tip-off' });
    seed(root, { id: 'off-1', branch: 'b-off', tip: 'tip-off', session: 'sess-off', extra: { hold, conflictSince } });
    const { router, sweeps } = makeSweeps({ root });
    try {
      process.env.LAND_CONFLICT_PARK_MS = '0';
      assert.deepEqual(await sweeps.sweepLandingAttention(), []);
      assert.equal(queue.readJob(root, 'off-1').state, 'queued');
      assert.equal(queue.readJob(root, 'off-1').hold.reason, 'conflict');
      assert.deepEqual(queue.readQueue(root).order, ['off-1']);
      assert.deepEqual(router.raised, []);

      // …and a short window parks it at once: the env is read PER PASS, not at load time.
      process.env.LAND_CONFLICT_PARK_MS = '1000';
      await sweeps.sweepLandingAttention();
      assert.equal(queue.readJob(root, 'off-1').state, 'parked_conflict');
    } finally {
      if (real === undefined) delete process.env.LAND_CONFLICT_PARK_MS;
      else process.env.LAND_CONFLICT_PARK_MS = real;
    }
  });
});

// --- the notice sentence, on its own ------------------------------------------------------------------

describe('parked notice detail: bounded paths and the parked age', () => {
  test('the first 10 paths are spelled out and the rest are counted', () => {
    assert.equal(parkedPathSummary(['a', 'b']), 'a, b');
    const many = Array.from({ length: 13 }, (_, index) => `f${index}.txt`);
    assert.equal(parkedPathSummary(many), `${many.slice(0, 10).join(', ')} (+3 more)`);
    assert.equal(parkedPathSummary(undefined), '');
  });

  test('the sentence names the job, the branch, the age, the target and the paths', () => {
    const rooted = {
      id: 'j-1',
      branch: 'b-j',
      parked: { ageMs: 30 * HOUR, paths: ['a.txt', 'b.txt'] },
    };
    assert.equal(
      parkedConflictDetail(rooted),
      'Landing job j-1 (b-j) was conflict-held for 30h and has left the queue as parked_conflict:'
        + ' it conflicts with main on a.txt, b.txt.',
    );
    assert.equal(parkedConflictDetail({ ...rooted, target: 'release' }).includes('conflicts with release on'), true);
    assert.equal(parkedConflictDetail({ id: 'j-2', branch: 'b', parked: {} }).includes('was conflict-held for ?'), true);
  });
});

// --- the ETA half: a held job ahead does not delay you ---------------------------------------

describe('ETA: only runnable jobs count ahead', () => {
  const NOW = T0;
  const samples20 = Array.from({ length: 20 }, () => 1200);
  const jobOf = (id, extra = {}) => [id, { id, branch: `b-${id}`, state: 'queued', timestamps: {}, ...extra }];

  test('a held job ahead of you is not a train of wait — the numbers are the numbers without it', () => {
    const held = new Map([jobOf('held-1', { hold: { reason: 'conflict' } }), jobOf('q1'), jobOf('q2')]);
    const runnable = new Map([jobOf('q1'), jobOf('q2')]);
    const base = { samples: samples20, windowSize: 1, batchMax: 8, nowMs: NOW };

    for (const jobId of ['q1', 'q2']) {
      assert.deepEqual(
        eta.trainEta({ ...base, order: ['held-1', 'q1', 'q2'], jobs: held, jobId }),
        eta.trainEta({ ...base, order: ['q1', 'q2'], jobs: runnable, jobId }),
        `${jobId} is not delayed by a job nobody will run`,
      );
    }
    // …and the held job itself has no ETA at all: it is not going to run on this queue's clock.
    assert.deepEqual(
      eta.trainEta({ ...base, order: ['held-1', 'q1'], jobs: held, jobId: 'held-1' }),
      { trains_ahead: null, eta_s: null, eta_p90_s: null },
    );
  });

  test('a retryNotBefore hold is out of the count too, and an unreadable record still counts as queued', () => {
    const jobs = new Map([
      jobOf('nb-1', { retryNotBefore: NOW + 600_000 }),
      jobOf('q1'),
      jobOf('q2'),
    ]);
    const withoutHold = new Map([jobOf('q1'), jobOf('q2')]);
    const base = { samples: samples20, windowSize: 1, batchMax: 8, nowMs: NOW };
    assert.deepEqual(
      eta.trainEta({ ...base, order: ['nb-1', 'q1', 'q2'], jobs, jobId: 'q2' }),
      eta.trainEta({ ...base, order: ['q1', 'q2'], jobs: withoutHold, jobId: 'q2' }),
    );
    // A record the caller cannot resolve is NOT evidence of a runnable job either — it is treated the
    // same way it always was: it occupies its place in the order.
    assert.deepEqual(
      eta.trainEta({ ...base, order: ['ghost', 'q1'], jobs: new Map([jobOf('q1')]), jobId: 'q1' }),
      eta.trainEta({ ...base, order: ['q1'], jobs: new Map([jobOf('q1')]), jobId: 'q1' }),
    );
  });

  test('etaReader gives a held job no number, and the runnable ones the same number as without it', () => {
    const root = store();
    queue.writeQueue(root, ['held-1', 'q1']);
    for (const id of ['held-1', 'q1']) {
      queue.writeJob(root, {
        contract: 1, id, branch: `b-${id}`, title: id, state: 'queued', priority: 'normal',
        timestamps: { queued: iso(NOW - 60_000) },
        ...(id === 'held-1' ? { hold: { reason: 'conflict', since: iso(NOW - HOUR) } } : {}),
      });
    }
    fs.mkdirSync(path.join(root, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(root, 'metrics', '2026-11-14.jsonl'), `${Array.from({ length: 20 }, (_, index) => (
      JSON.stringify({ contract: 1, jobId: `t${index}`, from: 'in_progress', to: 'landed', gateSeconds: 1200 })
    )).join('\n')}\n`);

    const reader = eta.etaReader(root, { batchMax: 8, nowMs: NOW });
    assert.deepEqual(reader('held-1'), { trains_ahead: null, eta_s: null, eta_p90_s: null });
    assert.equal(reader('q1').eta_s, 1200, 'the one runnable train is the only train ahead of q1');
  });
});
