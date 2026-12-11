'use strict';

// @test-inputs: ../lib/landing/queue-self-check.js ../lib/landing/queue-self-check-tick.js ../lib/landing/queue-holds.js ../lib/landing/rule-breakers.js ../lib/landing/queue-self-check-act.js ../lib/landing/admission-rules.js ../lib/landing/fix-request.js ../lib/landing-fix-sessions.js ../lib/landing/cli-spec.js ../lib/landing/git.js ../bin/land.js ../lib/landing/queue-holds/

// Acceptance tests for the landing queue self-check.
//
// WHAT THIS FILE OWNS. The pure detector's truth tables, the tick's one-notice-per-
// incident life cycle over an injected clock, the replay meta-test over the synthetic snapshot, and the
// `LAND_SELF_CHECK=0` off-switch. The detector is PURE, so most of this file is arithmetic with
// no landing store at all; the tick cases use a scratch root under os.tmpdir() and an injected
// `readSnapshot`, so nothing here races a runner, a gate or the live landing root.
//
// The replay meta-test runs over a SYNTHETIC snapshot (`fixtures/landing-self-check-synthetic.json`, authored
// for this test — no real landing store, job id, branch, path, session, person or machine name is
// copied). It pins the two dominance predicates' TIMING: the stale `quarantine_release_unvalidated`
// holds dominate from the window start, while `revert_pending` first satisfies `held ≥ 3` AND
// `held/nonTerminal ≥ 0.5` only once its third job arrives — so the 30-min sustain rule puts its fault
// one tick later, well after the quarantine fault.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const state = require('../lib/landing/state');
const {
  detectQueueFaults, readSnapshot, SELF_CHECK_STATE_FILE,
  DOMINANCE_MIN_JOBS, DOMINANCE_SHARE, DOMINANCE_SUSTAIN_MS, NO_LANDING_MS, CLEAR_TICKS,
  readVLag, readRenderLimit, parseRenderPhaseRows, emptyVLag,
  V_LAG_MIN_MS, V_LAG_VERIFY_MULTIPLE, PHASE_WALLCLOCK_RATIO, PHASE_WALLCLOCK_RUNS, RENDER_LIMIT_MODULE,
} = require('../lib/landing/queue-self-check');
// The `land status` reader is `fence-status.js`'s, because that module must stay a leaf (it is loaded on
// the `./queue` boot path via `queue-read-models.js`) and so cannot require `./queue-self-check`.
const { readSelfCheckState, selfCheckLine, SELF_CHECK_STATE_FILE: FENCE_STATUS_SELF_CHECK_FILE } = require('../lib/landing/fence-status');
const { createQueueSelfCheckTick, selfCheckEnabled, noticeFor } = require('../lib/landing/queue-self-check-tick');

const FIXTURE = require('./fixtures/landing-self-check-synthetic.json');

const TEMP_DIRS = [];
test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** A scratch landing root: no jobs, no metrics, no runner — the detector's I/O half reads it and the
 *  tick writes `self-check.json` into it. */
function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-self-check-'));
  TEMP_DIRS.push(root);
  state.ensureDirs(root);
  return root;
}

const T0 = Date.parse('2026-12-02T07:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// ── snapshot builders ───────────────────────────────────────

/** n non-terminal jobs, `held` of them carrying one hold reason. */
function heldJobs(held, total, reason = 'revert_pending') {
  return Array.from({ length: total }, (_, index) => (
    index < held
      ? { id: `held-${index}`, state: 'queued', hold: { reason } }
      : { id: `free-${index}`, state: 'queued' }
  ));
}

const snap = (extra = {}) => ({ jobs: [], order: [], target: 'main', lastLandedAt: null, ...extra });
const signatures = (result) => result.faults.map((fault) => fault.signature).sort();

// ── hold_dominance — the sustain truth table ─────────────────────────────────────────────

test('the hold_dominance thresholds are 3 / 0.5 / 30 min', () => {
  assert.equal(DOMINANCE_MIN_JOBS, 3);
  assert.equal(DOMINANCE_SHARE, 0.5);
  assert.equal(DOMINANCE_SUSTAIN_MS, 30 * MIN);
});

test('2 of 2 jobs held (100 %) is below the ≥ 3 floor — no fault, not even a stamp', () => {
  const result = detectQueueFaults(snap({ jobs: heldJobs(2, 2) }), T0, null);
  assert.deepEqual(signatures(result), []);
  assert.deepEqual(result.next.firstSeen, {}, 'below the floor, so no clock is started');
});

test('3 of 5 held for 29 min is not yet sustained; at 30 min it fires', () => {
  const jobs = heldJobs(3, 5);
  const first = detectQueueFaults(snap({ jobs }), T0, null);
  assert.deepEqual(signatures(first), [], 'the clock starts on the first breaching tick, with no fault');
  assert.ok(first.next.firstSeen['hold_dominance:revert_pending'] === T0, 'first-seen stamped at T0');

  const at29 = detectQueueFaults(snap({ jobs }), T0 + 29 * MIN, first.next);
  assert.deepEqual(signatures(at29), [], '29 min of 30 is not sustained');

  const at30 = detectQueueFaults(snap({ jobs }), T0 + 30 * MIN, first.next);
  assert.deepEqual(signatures(at30), ['hold_dominance:revert_pending']);
  const evidence = at30.faults[0].evidence;
  assert.equal(evidence.reason, 'revert_pending');
  assert.equal(evidence.held, 3);
  assert.equal(evidence.nonTerminal, 5);
  assert.equal(evidence.share, 0.6);
  assert.equal(evidence.sustainedMs, 30 * MIN, 'the deciding number is carried');
  assert.equal(at30.faults[0].class, 'queue_rule');
});

test('a dip to 2 of 5 at 20 min DELETES firstSeen, so the next breach starts a new clock', () => {
  const breach = snap({ jobs: heldJobs(3, 5) });
  const first = detectQueueFaults(breach, T0, null);
  const dip = detectQueueFaults(snap({ jobs: heldJobs(2, 5) }), T0 + 20 * MIN, first.next);
  assert.deepEqual(dip.next.firstSeen, {}, 'the clock is gone — a dip resets, it does not accumulate');

  const again = detectQueueFaults(breach, T0 + 25 * MIN, dip.next);
  assert.equal(again.next.firstSeen['hold_dominance:revert_pending'], T0 + 25 * MIN, 're-stamped on re-breach');
  assert.deepEqual(signatures(again), [], 'and nothing fires until 30 min from the RE-breach');
  assert.deepEqual(
    signatures(detectQueueFaults(breach, T0 + 55 * MIN, again.next)),
    ['hold_dominance:revert_pending'],
  );
});

// ── starts_burned_held -------------------------------------------------------------------------

const cappedRow = (extra = {}) => ({ jobId: 'j-burn', tip: 'tip-1', at: T0 - HOUR, starts: 5, max: 5, ...extra });

test('a starts_capped row with NO gate for that job is a fault, and it names the numbers', () => {
  const result = detectQueueFaults(snap({ startsCapped: [cappedRow()] }), T0, null);
  assert.deepEqual(signatures(result), ['starts_burned_held:j-burn']);
  assert.equal(result.faults[0].class, 'queue_rule');
  assert.equal(result.faults[0].subject, 'j-burn');
  assert.equal(result.faults[0].evidence.at, '2026-12-02T06:00:00.000Z');
});

test('a gate that RAN for the job (jobId- or tip-keyed gated row) is not a fault', () => {
  assert.deepEqual(signatures(detectQueueFaults(
    snap({ startsCapped: [cappedRow()], gatedTips: new Set(['j-burn']) }), T0, null,
  )), []);
  assert.deepEqual(signatures(detectQueueFaults(
    snap({ startsCapped: [cappedRow()], gatedTips: new Set(['j-burn@tip-1']) }), T0, null,
  )), []);
});

test('a starts_capped row older than 7 days is not news', () => {
  const old = cappedRow({ at: T0 - 8 * 24 * HOUR });
  assert.deepEqual(signatures(detectQueueFaults(snap({ startsCapped: [old] }), T0, null)), []);
});

test('many capped reaches of one job are ONE fault (per jobId)', () => {
  const result = detectQueueFaults(snap({ startsCapped: [cappedRow(), cappedRow({ at: T0 - 2 * HOUR })] }), T0, null);
  assert.deepEqual(signatures(result), ['starts_burned_held:j-burn']);
});

// ── wrong_cause --------------------------------------------------------------------------------

test('an escalation naming a DIFFERENT hold than the job carries is a fault', () => {
  const jobs = [{ id: 'j-w', state: 'queued', hold: { reason: 'revert_pending' } }];
  const result = detectQueueFaults(snap({
    jobs, escalations: [{ jobId: 'j-w', why: 'target_gone', holdReason: 'conflict', jobHoldReason: 'revert_pending' }],
  }), T0, null);
  assert.deepEqual(signatures(result), ['wrong_cause:j-w']);
  assert.equal(result.faults[0].class, 'queue_rule');
  assert.equal(result.faults[0].evidence.holdReason, 'conflict');
  assert.equal(result.faults[0].evidence.jobHoldReason, 'revert_pending');
});

test('the wordless `target_gone` mark while the job HAS a hold is a fault (the regression)', () => {
  const jobs = [{ id: 'j-t', state: 'queued', hold: { reason: 'gate_failed' } }];
  const result = detectQueueFaults(snap({
    jobs, escalations: [{ jobId: 'j-t', why: 'target_gone', holdReason: null, jobHoldReason: 'gate_failed' }],
  }), T0, null);
  assert.deepEqual(signatures(result), ['wrong_cause:j-t']);
});

test('a truthful record, a TERMINAL job and a job with no hold are all ignored', () => {
  const jobs = [
    { id: 'j-ok', state: 'queued', hold: { reason: 'gate_failed' } },
    { id: 'j-term', state: 'landed', hold: { reason: 'gate_failed' } },
    { id: 'j-nohold', state: 'queued' },
  ];
  const result = detectQueueFaults(snap({
    jobs,
    escalations: [
      { jobId: 'j-ok', why: 'target_gone', holdReason: 'gate_failed', jobHoldReason: 'gate_failed' },
      { jobId: 'j-term', why: 'target_gone', holdReason: null, jobHoldReason: 'gate_failed' },
      { jobId: 'j-nohold', why: 'target_gone', holdReason: null, jobHoldReason: null },
    ],
  }), T0, null);
  assert.deepEqual(signatures(result), [], 'after the hold fix this is an invariant — the detector is its alarm');
});

// ── unjudged_requeue_loop ────────────
//
// The replay (job 01m0000000000000000): `singleton_fallback` / `verifier_owed` refund
// requeues alternating with takes, no admission row, indefinitely. A refund requeue hands the start
// back, so nothing bounds the loop; ≥ 3 refund-requeue transitions with no admission row is the fault.
// A `to:'in_progress'` row (a take) sits BETWEEN the requeues and must NOT break the run.

const REFUND = (jobId, reason, at) => ({ jobId, event: null, to: 'queued', reason, at });
const TAKE = (jobId, at) => ({ jobId, event: null, to: 'in_progress', reason: null, at });
const ADMIT_ROW = (jobId, at) => ({ jobId, event: 'admission', to: null, reason: null, at });

test('3 unjudged refund requeues (with takes between) fire; an admission row between them does not', () => {
  const jobs = [{ id: 'j-loop-a', state: 'queued' }];
  const i1 = [
    REFUND('j-loop-a', 'singleton_fallback', T0),
    TAKE('j-loop-a', T0 + MIN),
    REFUND('j-loop-a', 'verifier_owed', T0 + 2 * MIN),
    TAKE('j-loop-a', T0 + 3 * MIN),
    REFUND('j-loop-a', 'singleton_fallback', T0 + 4 * MIN),
  ];
  const fired = detectQueueFaults(snap({ jobs, transitions: i1 }), T0 + 5 * MIN, null);
  assert.deepEqual(signatures(fired), ['unjudged_requeue_loop:j-loop-a']);
  assert.equal(fired.faults[0].class, 'queue_rule');
  assert.equal(fired.faults[0].subject, 'j-loop-a');
  assert.equal(fired.faults[0].evidence.requeues, 3);

  const judged = [
    REFUND('j-loop-a', 'singleton_fallback', T0),
    REFUND('j-loop-a', 'verifier_owed', T0 + 2 * MIN),
    ADMIT_ROW('j-loop-a', T0 + 3 * MIN),
    REFUND('j-loop-a', 'singleton_fallback', T0 + 4 * MIN),
  ];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: judged }), T0 + 5 * MIN, null)), [],
    'the admission row judged the member, so the two requeues after it are below the floor');
});

test('two refund requeues are below the floor; the third fires, and it is ONE fault per job', () => {
  const jobs = [{ id: 'j3', state: 'in_progress' }];
  const two = [REFUND('j3', 'train_busy', T0), TAKE('j3', T0 + 1), REFUND('j3', 'train_busy', T0 + 2)];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: two }), T0 + 3, null)), []);
  const three = [...two, TAKE('j3', T0 + 3), REFUND('j3', 'train_busy', T0 + 4), REFUND('j3', 'train_busy', T0 + 5)];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: three }), T0 + 6, null)),
    ['unjudged_requeue_loop:j3'], 'a run of five is still one fault');
});

test('a JUDGED transition (any reason outside the three refund reasons) resets the run', () => {
  const jobs = [{ id: 'j4', state: 'queued' }];
  const rows = [
    REFUND('j4', 'singleton_fallback', T0),
    REFUND('j4', 'verifier_owed', T0 + 1),
    { jobId: 'j4', event: null, to: 'queued', reason: 'gate_failed', at: T0 + 2 },
    REFUND('j4', 'singleton_fallback', T0 + 3),
    REFUND('j4', 'verifier_owed', T0 + 4),
  ];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: rows }), T0 + 5, null)), []);
});

test('a TERMINAL job, a job no longer in the queue, and a job with no rows are all ignored', () => {
  const jobs = [{ id: 'j-term', state: 'landed' }, { id: 'j-quiet', state: 'queued' }];
  const rows = [
    REFUND('j-term', 'singleton_fallback', T0), REFUND('j-term', 'verifier_owed', T0 + 1), REFUND('j-term', 'train_busy', T0 + 2),
    REFUND('j-gone', 'singleton_fallback', T0), REFUND('j-gone', 'verifier_owed', T0 + 1), REFUND('j-gone', 'train_busy', T0 + 2),
  ];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: rows }), T0 + 3, null)), []);
});

test('rows read out of order still fire — the detector sorts them by `at`', () => {
  const jobs = [{ id: 'j5', state: 'queued' }];
  const shuffled = [
    REFUND('j5', 'singleton_fallback', T0 + 4 * MIN),
    REFUND('j5', 'verifier_owed', T0),
    REFUND('j5', 'singleton_fallback', T0 + 2 * MIN),
  ];
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: shuffled }), T0 + 5 * MIN, null)),
    ['unjudged_requeue_loop:j5']);
});

test('a snapshot with no `transitions` key (every reader before this change) is an empty run, never a throw', () => {
  const jobs = [{ id: 'j6', state: 'queued' }];
  assert.deepEqual(signatures(detectQueueFaults({ jobs }, T0, null)), []);
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs, transitions: [] }), T0, null)), []);
  assert.deepEqual(signatures(detectQueueFaults(snap({ jobs: null, transitions: null }), T0, null)), []);
});

// ── no_landing ---------------------------------------------------------------------------

test('3 h 1 min since the last landing, with runnable work throughout, fires — attributed to hold_dominance when hold_dominance fires', () => {
  assert.equal(NO_LANDING_MS, 3 * HOUR);
  // 3 held of 4 non-terminal (hold_dominance breaches, and its clock is already an hour old) beside one runnable job.
  const jobs = heldJobs(3, 4);
  // A tick 3 h ago stamped `runnableSince`; the work stayed runnable and nothing landed since.
  const seeded = { firstSeen: { 'hold_dominance:revert_pending': T0 - HOUR }, runnableSince: T0 - 3 * HOUR - MIN };
  const result = detectQueueFaults(
    snap({ jobs, lastLandedAt: T0 - 3 * HOUR - MIN }), T0, seeded,
  );
  assert.deepEqual(signatures(result), ['hold_dominance:revert_pending', 'no_landing:main'].sort());
  const f3 = result.faults.find((fault) => fault.fault === 'no_landing');
  assert.equal(f3.class, 'queue');
  assert.equal(f3.subject, 'main');
  assert.equal(f3.evidence.sinceLandedMs, 3 * HOUR + MIN);
  assert.equal(f3.evidence.attributedTo, 'hold_dominance:revert_pending', 'the act half sends ONE notice for the incident');
});

test('an EMPTY queue never fires, however long nothing has landed', () => {
  const result = detectQueueFaults(snap({ jobs: [], lastLandedAt: T0 - 40 * HOUR }), T0, null);
  assert.deepEqual(signatures(result), []);
  assert.equal(result.next.runnableSince, null, 'no runnable work, no window');
});

test('runnable work for only 2 h does not fire — the window is 3 h of WAITING, not 3 h of silence', () => {
  const jobs = [{ id: 'r-1', state: 'queued' }];
  // The work only APPEARED 2 h ago (runnableSince is 2 h old), though nothing landed for 5 h.
  const result = detectQueueFaults(
    snap({ jobs, lastLandedAt: T0 - 5 * HOUR }), T0, { firstSeen: {}, runnableSince: T0 - 2 * HOUR },
  );
  assert.deepEqual(signatures(result), []);
});

test('a runnable job that is HELD or backing off is not runnable — the window stays closed', () => {
  const jobs = [
    { id: 'h-1', state: 'queued', hold: { reason: 'conflict' } },
    { id: 'b-1', state: 'queued', retryNotBefore: T0 + HOUR },
  ];
  const result = detectQueueFaults(snap({ jobs, lastLandedAt: T0 - 9 * HOUR }), T0, null);
  assert.deepEqual(signatures(result), []);
  assert.equal(result.next.runnableSince, null);
});

// ── the tick — one notice per incident, clearing after 2 healthy ticks, re-fire is new ──────

test('over 10 ticks the tick notifies ONCE per firing signature, clears after 2 healthy ticks, and re-fires as a new notice', async () => {
  const root = store();
  let clock = T0;
  // ticks 0..6: an immediate fault, 7..8: healthy, 9: the fault returns.
  const withFault = () => snap({ startsCapped: [cappedRow({ at: clock - MIN })] });
  const script = [withFault(), withFault(), withFault(), withFault(), withFault(), withFault(), withFault(),
    snap(), snap(), withFault()];
  const notices = [];
  const events = [];
  const tick = createQueueSelfCheckTick({
    root,
    target: 'main',
    now: () => clock,
    readSnapshot: () => script.shift(),
    appendEvent: (_root, row) => { events.push(row); return 'x'; },
    notify: (notice) => notices.push(notice),
  });

  for (let index = 0; index < 10; index += 1) { await tick.tickOnce(); clock += 5 * MIN; }

  assert.deepEqual(notices.map((notice) => notice.stateKey), ['starts_burned_held:j-burn', 'starts_burned_held:j-burn'],
    'exactly one notice per firing episode — the middle ticks are silent');
  assert.match(notices[0].title, /starts_burned_held/);
  assert.match(notices[0].title, /j-burn/, 'the title names the fault AND its subject');
  assert.match(notices[0].body, /5\/5/, 'the body carries the evidence numbers');
  assert.deepEqual(events.map((row) => `${row.signature}:${row.state}`), [
    'starts_burned_held:j-burn:firing',
    'starts_burned_held:j-burn:cleared',
    'starts_burned_held:j-burn:firing',
  ], 'one EVENT row per state change');
  assert.equal(events[0].event, 'queue_fault');
  assert.equal(events.every((row) => row.contract === undefined || row.contract === 1), true);
  // cleared after exactly CLEAR_TICKS healthy ticks: at tick 8 (the second healthy one)
  assert.equal(events[1].at, new Date(T0 + 8 * 5 * MIN).toISOString());
  assert.equal(CLEAR_TICKS, 2);
});

test('the state file carries the detector clock and the dedupe map, and a tick that throws is REPORTed not fatal', async () => {
  const root = store();
  const warnings = [];
  const tick = createQueueSelfCheckTick({
    root,
    target: 'main',
    now: () => T0,
    readSnapshot: () => snap({ jobs: heldJobs(3, 5) }),
    logger: { warn: (line) => warnings.push(line) },
    notify: () => { throw new Error('push exploded'); },
    appendEvent: () => { throw new Error('metrics exploded'); },
  });
  await tick.tickOnce(); // stamps firstSeen; notify is not called yet
  let clock = T0 + 30 * MIN;
  const tick2 = createQueueSelfCheckTick({
    root, target: 'main', now: () => clock,
    readSnapshot: () => snap({ jobs: heldJobs(3, 5) }),
    logger: { warn: (line) => warnings.push(line) },
    notify: () => { throw new Error('push exploded'); },
    appendEvent: () => { throw new Error('metrics exploded'); },
  });
  await tick2.tickOnce();

  const document = readSelfCheckState(root);
  assert.equal(document.contract, 1);
  assert.equal(document.firstSeen['hold_dominance:revert_pending'], T0);
  assert.equal(document.firing['hold_dominance:revert_pending'].notifiedAt, T0 + 30 * MIN);
  assert.ok(warnings.some((line) => /metric append failed/.test(line)), 'a failed append is reported');
  assert.ok(warnings.some((line) => /notify failed/.test(line)), 'a throwing notifier is reported, never fatal');
});

test('the injected `act(faults, ctx)` seam sees the faults, its ctx, and a throw never stops the tick', async () => {
  const root = store();
  const seen = [];
  const warnings = [];
  const tick = createQueueSelfCheckTick({
    root, target: 'main', workdir: '/w', now: () => T0,
    readSnapshot: () => snap({ startsCapped: [cappedRow()] }),
    appendEvent: () => 'x',
    notify: () => {},
    logger: { warn: (line) => warnings.push(line) },
    act: (faults, ctx) => { seen.push({ faults, ctx }); throw new Error('the injected act faulted'); },
  });
  const result = await tick.tickOnce();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].faults.map((fault) => fault.signature), ['starts_burned_held:j-burn']);
  // The ctx gained `now` and `newSignatures` (the per-incident gate the act half reads).
  assert.equal(seen[0].ctx.root, root);
  assert.equal(seen[0].ctx.workdir, '/w');
  assert.equal(seen[0].ctx.target, 'main');
  assert.equal(seen[0].ctx.now, T0);
  assert.deepEqual(seen[0].ctx.newSignatures, ['starts_burned_held:j-burn'], 'newly-firing this tick');
  assert.ok(warnings.some((line) => /act threw/.test(line)), 'the seam is REPORTed, never a brake');
  assert.equal(result.faults.length, 1, 'and the tick still returned its faults');
});

// ── the off-switch --------------------------------------------------------------------------

test('LAND_SELF_CHECK=0 disables the tick; any other value (or none) leaves it ON', async () => {
  const prior = process.env.LAND_SELF_CHECK;
  try {
    process.env.LAND_SELF_CHECK = '0';
    assert.equal(selfCheckEnabled(), false);
    const root = store();
    let touched = 0;
    const tick = createQueueSelfCheckTick({
      root, target: 'main', now: () => T0,
      readSnapshot: () => { touched += 1; return snap(); },
      appendEvent: () => { touched += 1; return 'x'; },
    });
    assert.equal(await tick.tickOnce(), null);
    assert.equal(touched, 0, 'nothing is read, written or notified while disabled');
    assert.equal(readSelfCheckState(root), null, 'and no state file is created');

    process.env.LAND_SELF_CHECK = '1';
    assert.equal(selfCheckEnabled(), true);
    delete process.env.LAND_SELF_CHECK;
    assert.equal(selfCheckEnabled(), true, 'default ON in source (polarity: off is exactly "0")');
  } finally {
    if (prior === undefined) delete process.env.LAND_SELF_CHECK;
    else process.env.LAND_SELF_CHECK = prior;
  }
});

// ── the I/O half: readSnapshot ---------------------------------------------------------------------

test('readSnapshot reads jobs, the landed frontier and the metrics the detector reads — and never throws', async () => {
  const root = store();
  assert.deepEqual(await readSnapshot(root, { now: T0, target: 'main' }), {
    jobs: [], order: [], target: 'main', lastLandedAt: null, startsCapped: [], gatedTips: new Set(), escalations: [],
    transitions: [],
    vLag: emptyVLag(),
    phaseRuns: [],
    // The render limit is a property of the RUNNING CODE, not of the landing root, so even a quiet root
    // carries it (phase_wallclock stays armed); it is read at runtime, never copied.
    renderLimit: await readRenderLimit(),
  }, 'an empty root is an empty snapshot, not an error');

  const jobFile = path.join(root, 'jobs', 'j-landed.json');
  fs.writeFileSync(jobFile, JSON.stringify({
    contract: 1, id: 'j-landed', state: 'landed', timestamps: { queued: T0 - HOUR, landed: T0 - 2 * HOUR },
  }));
  fs.writeFileSync(path.join(root, 'jobs', 'j-held.json'), JSON.stringify({
    contract: 1, id: 'j-held', state: 'queued', hold: { reason: 'revert_pending', escalated: { why: 'target_gone', at: '2026-12-02T06:00:00.000Z' } },
    timestamps: { queued: T0 - HOUR },
  }));
  fs.writeFileSync(path.join(root, 'metrics', '2026-12-02.jsonl'), [
    JSON.stringify({ contract: 1, jobId: 'j-gate', from: 'queued', to: 'gated', at: '2026-12-02T05:00:00.000Z', gateSeconds: 12 }),
    JSON.stringify({ contract: 2, event: 'starts_capped', jobId: 'j-burn', tip: 'tip-1', starts: 5, max: 5, at: '2026-12-02T06:00:00.000Z' }),
  ].join('\n') + '\n');

  const snapshot = await readSnapshot(root, { now: T0, target: 'main' });
  assert.equal(snapshot.lastLandedAt, T0 - 2 * HOUR, 'the landing frontier is the max timestamps.landed');
  assert.deepEqual(snapshot.startsCapped.map((row) => row.jobId), ['j-burn']);
  assert.equal(snapshot.startsCapped[0].at, Date.parse('2026-12-02T06:00:00.000Z'));
  assert.ok(snapshot.gatedTips.has('j-gate'), 'a finite gateSeconds > 0 gates that job');
  assert.deepEqual(snapshot.escalations, [{
    jobId: 'j-held', why: 'target_gone', holdReason: null, jobHoldReason: 'revert_pending', at: '2026-12-02T06:00:00.000Z',
  }], 'the escalation carries both the record\'s reason and the job\'s hold');
  // The unjudged_requeue_loop input: the contract-1 transition row (to:'gated') is kept; the contract-2
  // `starts_capped` row (no `to`) is not a transition and is dropped.
  assert.deepEqual(snapshot.transitions, [{
    jobId: 'j-gate', event: null, to: 'gated', reason: null, at: Date.parse('2026-12-02T05:00:00.000Z'),
  }], 'readSnapshot collects the transition rows the requeue-loop check reads, from the same metrics pass');

  fs.writeFileSync(path.join(root, 'queue.json'), '{ this is not json');
  await assert.doesNotReject(readSnapshot(root, { now: T0, target: 'main' }), 'a torn state file never throws or rejects');
});

test('selfCheckLine: `not armed` with no state file, `ok` when idle, `<n> firing (…)` when firing', () => {
  const root = store();
  assert.equal(FENCE_STATUS_SELF_CHECK_FILE, SELF_CHECK_STATE_FILE,
    'the reader and the writer name ONE file — the pin that keeps fence-status a leaf module');
  assert.equal(selfCheckLine(root), 'self-check: not armed');
  assert.equal(selfCheckLine(null), null, 'no root is no line at all (the caller decides to print)');
  state.writeJsonAtomic(path.join(root, 'self-check.json'), { contract: 1, firstSeen: {}, runnableSince: null, firing: {}, healthyTicks: {} });
  assert.equal(selfCheckLine(root), 'self-check: ok');
  state.writeJsonAtomic(path.join(root, 'self-check.json'), {
    contract: 1, firstSeen: {}, runnableSince: null,
    firing: { 'hold_dominance:revert_pending': { since: T0, notifiedAt: T0 }, 'no_landing:main': { since: T0, notifiedAt: T0 } },
    healthyTicks: {},
  });
  assert.equal(selfCheckLine(root), 'self-check: 2 firing (hold_dominance:revert_pending, no_landing:main)');
});

// ── the replay meta-test over the synthetic snapshot ─────────────────────────────────────────

/** Reconstruct the detector's snapshot at time `at` from the fixture: a job is non-terminal at `at` when
 *  it had been queued and had not reached a terminal state, and it holds reason R when a hold spell
 *  covers `at`. */
function replaySnapshotAt(fixture, at) {
  const jobs = [];
  for (const job of fixture.jobs) {
    const queued = Date.parse(job.queuedAt);
    if (!(queued <= at)) continue;
    if (job.terminalAt && Date.parse(job.terminalAt) <= at) continue;
    const active = job.holds.filter((hold) => Date.parse(hold.since) <= at
      && (hold.releasedAt == null || at < Date.parse(hold.releasedAt)));
    jobs.push({ id: job.id, state: 'queued', ...(active.length ? { hold: { reason: active[active.length - 1].reason } } : {}) });
  }
  let lastLandedAt = null;
  for (const landing of fixture.landings) {
    const parsed = Date.parse(landing);
    if (parsed <= at && (lastLandedAt == null || parsed > lastLandedAt)) lastLandedAt = parsed;
  }
  return { jobs, order: jobs.map((job) => job.id), target: fixture.target, lastLandedAt };
}

test('stepping the detector every 5 min over the synthetic snapshot times both dominance faults', () => {
  const start = Date.parse(FIXTURE.windowStart);
  const end = Date.parse(FIXTURE.windowEnd);
  const step = FIXTURE.stepMs;
  assert.equal(step, 5 * MIN, 'the tick period the fixture was trimmed for');

  let previous = null;
  const fires = {};
  for (let at = start; at <= end; at += step) {
    const result = detectQueueFaults(replaySnapshotAt(FIXTURE, at), at, previous);
    previous = result.next;
    for (const fault of result.faults) if (!fires[fault.signature]) fires[fault.signature] = at;
  }

  // The predicate cannot reach `held ≥ 3` for `revert_pending` before its third job arrives, and the
  // stale `quarantine_release_unvalidated` holds dominate from the window start — so quarantine first
  // fires at the 06:30Z tick and revert_pending at 08:30Z, 30 min after its predicate first holds.
  assert.equal(new Date(fires['hold_dominance:quarantine_release_unvalidated']).toISOString(), '2026-01-01T06:30:00.000Z',
    'the long-stale quarantine holds dominate the queue from the start of the window');
  assert.equal(new Date(fires['hold_dominance:revert_pending']).toISOString(), '2026-01-01T08:30:00.000Z',
    'revert_pending is detected once it is both ≥ 3 jobs and ≥ 50 % of the queue, sustained 30 min');
  assert.equal(fires['hold_dominance:revert_pending'] > fires['hold_dominance:quarantine_release_unvalidated'], true,
    'and the revert fault is genuinely later than the quarantine fault');
});

// ── the act half — breaker, releases, fix-request, one notice ─
//
// The act half is `lib/landing/queue-self-check-act.js`; the breaker state is `lib/landing/rule-breakers.js`.
// Everything below runs on the same SCRATCH roots the detector cases use — no runner, no gate, no
// live landing root — with the queue's OWN writers (`queue.enqueue`/`holdJob`/`releaseHold`) behind the
// act's injectable `holds`.

const queue = require('../lib/landing/queue');
const ruleBreakers = require('../lib/landing/rule-breakers');
const { createRuleBreakerAct, RELEASE_HOW } = require('../lib/landing/queue-self-check-act');
const admissionRules = require('../lib/landing/admission-rules');
const fixRequestLib = require('../lib/landing/fix-request');

const SIG_F1 = 'hold_dominance:revert_pending';
const noGit = () => ({ status: 1, stdout: '', stderr: '' });

/** One queued job on the scratch store, exactly what `land submit` leaves behind. `starts` is the
 * the start counter a case can pre-spend so the refund is observable. */
function seedJob(root, { id, tip = 'a'.repeat(40), starts = null } = {}) {
  queue.enqueue(root, {
    contract: state.CONTRACT, id, repo: root, branch: `b-${id}`, tip, title: `${id}: fixture`,
    kind: null, submittedBy: { session: 'session-fixture', pid: process.pid, cwd: root },
    state: 'queued', reason: null, priority: 'normal', priorityHistory: [], preemptions: 0,
    base: null, train: null, tree: null, verdict: null, conflictPaths: [], conflictPreview: null,
    overlapWithTarget: [], policySource: 'refs/heads/main', runnerPid: null,
    timestamps: { queued: queue.nowIso() }, gateLog: null,
    ...(starts ? { starts } : {}),
  });
  return queue.readJob(root, id);
}

function metricRows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      rows.push(JSON.parse(line));
    }
  }
  return rows;
}

const breakerRows = (root) => metricRows(root).filter((row) => row.event === 'rule_breaker');

function fixRequestRecords(root) {
  const dir = fixRequestLib.fixRequestsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

/** The act, wired to the queue's own writers and a git probe that answers "no commit". */
function breakerAct(extra = {}) {
  return createRuleBreakerAct({
    holds: queue, breaks: ruleBreakers, fixRequests: fixRequestLib, rules: admissionRules.RULES,
    gitRun: noGit, logger: { warn: () => {} }, ...extra,
  });
}

const f1Fault = (reason = 'revert_pending') => ({
  fault: 'hold_dominance', signature: `hold_dominance:${reason}`, subject: reason, class: 'queue_rule',
  evidence: { reason, held: 3, nonTerminal: 3, share: 1, since: new Date(T0).toISOString(), sustainedMs: 30 * MIN },
});

// ──────────────────────────────────────────────────────────────────────────────

test('a hold_dominance fault on revert_pending opens the breaker, releases every hold with starts unchanged, and writes one row + one fix-request', () => {
  const root = store();
  const ids = ['j-1', 'j-2', 'j-3'];
  for (const id of ids) {
    seedJob(root, { id, starts: { tip: 'a'.repeat(40), count: 1 } });
    queue.holdJob(root, id, { reason: 'revert_pending', refundStart: true });
  }
  // The hold itself refunded the start, so the counter is ALREADY 0 before the breaker runs.
  for (const id of ids) assert.equal(queue.readJob(root, id).starts.count, 0, 'the start was refunded at hold time');

  const receipts = breakerAct()([f1Fault()], { root, workdir: '', target: 'main', now: T0 + 30 * MIN, newSignatures: [SIG_F1] });
  const receipt = receipts[SIG_F1];
  assert.ok(receipt.breakerId, 'a breaker id came back');
  assert.deepEqual(receipt.releasedJobs.slice().sort(), ids.slice().sort(), 'every hold of the reason was released');
  assert.ok(receipt.fixRequestId, 'a fix-request id came back');

  for (const id of ids) {
    const job = queue.readJob(root, id);
    assert.equal(job.hold, undefined, `${id} is no longer held`);
    assert.equal(job.holdHistory[job.holdHistory.length - 1].how, RELEASE_HOW, 'the release names the breaker');
    assert.equal(job.starts.count, 0, 'the release left starts.count unchanged (refunded at hold time, never re-spent)');
  }

  const document = ruleBreakers.readBreakers(root);
  assert.equal(document.rules.revert_pending.state, 'open');
  assert.equal(document.rules.revert_pending.id, receipt.breakerId);
  assert.equal(document.rules.revert_pending.fixRequestId, receipt.fixRequestId);
  assert.deepEqual(document.rules.revert_pending.modules, ['lib/landing/revert-pending-admission.js']);

  const rows = breakerRows(root);
  assert.equal(rows.length, 1, 'exactly ONE rule_breaker row for the open');
  assert.equal(rows[0].state, 'open');
  assert.equal(rows[0].reason, 'revert_pending');
  assert.deepEqual(rows[0].releasedJobs.slice().sort(), ids.slice().sort());
  assert.equal(rows[0].fixRequestId, receipt.fixRequestId);

  const requests = fixRequestRecords(root);
  assert.equal(requests.length, 1, 'exactly ONE queue_rule fix-request');
  assert.equal(requests[0].kind, 'queue_rule');
  assert.deepEqual(requests[0].units, [{
    kind: 'queue_rule', identityKey: SIG_F1, phase: null,
    file: 'lib/landing/revert-pending-admission.js', cases: [], paths: ['lib/landing/revert-pending-admission.js'],
  }]);

  // A SECOND run of the same incident opens nothing new and releases nothing (idempotent while open).
  const again = breakerAct()([f1Fault()], { root, workdir: '', target: 'main', now: T0 + 35 * MIN, newSignatures: [SIG_F1] });
  assert.equal(again[SIG_F1].breakerId, receipt.breakerId, 'the same breaker, not a new one');
  assert.deepEqual(again[SIG_F1].releasedJobs, [], 'nothing left to release');
  assert.equal(breakerRows(root).length, 1, 'still ONE row');
  assert.equal(fixRequestRecords(root).length, 1, 'still ONE fix-request');
});

// ──────────────────────────────────────────────────────────────────────────────

test('while a non-safety rule is open, screenAdmission keeps the member with a `suspended` row; a safety rule forced open still screens', () => {
  const root = store();
  const member = { id: 'm-1', tip: 'b'.repeat(40) };
  const gitRun = (_cwd, args) => {
    if (args[0] === 'merge-base') return { status: 0, stdout: 'base-sha\n', stderr: '' };
    if (args[0] === 'diff') return { status: 0, stdout: 'src/unrelated.js\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  // Force BOTH breakers open in the state file — the safety one is a lie the guard must ignore.
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: ['lib/landing/revert-pending-admission.js'] });
  ruleBreakers.openBreaker(root, 'quarantine_release_unvalidated', { now: T0, modules: ['lib/landing/quarantine-release-admission.js'] });

  const progress = [];
  const kept = admissionRules.screenAdmission({
    ctx: { root }, deps: { progress: (line) => progress.push(line) }, workdir: root, config: { target: 'main' },
    members: [member], gitRun,
  });
  assert.equal(kept.length, 1, 'a suspended rule keeps every member (fails OPEN)');

  const rows = metricRows(root).filter((row) => row.event === 'admission');
  const suspended = rows.filter((row) => row.verdict === 'SUSPENDED');
  assert.equal(suspended.length, 1, 'exactly ONE rule was treated as suspended');
  assert.equal(suspended[0].reason, 'revert_pending');
  assert.equal(suspended[0].breakerId, ruleBreakers.readBreakers(root).rules.revert_pending.id);
  assert.equal(
    rows.some((row) => row.reason === 'quarantine_release_unvalidated' && row.verdict === 'SUSPENDED'), false,
    'the safety rule was NEVER suspended, though its breaker file says open (defence in depth)',
  );
});

// ──────────────────────────────────────────────────────────────────────────────

test('a hold_dominance fault on a SAFETY reason opens NO breaker and releases nothing — one fix-request each', () => {
  for (const reason of ['conflict', 'quarantine_release_unvalidated']) {
    const root = store();
    const ids = [`${reason}-1`, `${reason}-2`, `${reason}-3`];
    for (const id of ids) { seedJob(root, { id }); queue.holdJob(root, id, { reason }); }
    const sig = `hold_dominance:${reason}`;

    const receipts = breakerAct()([f1Fault(reason)], { root, workdir: '', target: 'main', now: T0, newSignatures: [sig] });
    assert.equal(receipts[sig].breakerId, null, `${reason} is never suspended`);
    assert.deepEqual(receipts[sig].releasedJobs, [], 'nothing is released for a safety reason');
    assert.equal(ruleBreakers.readBreakers(root).rules[reason], undefined, 'no breaker entry was written');
    assert.equal(breakerRows(root).length, 0, 'no rule_breaker row');

    const requests = fixRequestRecords(root);
    assert.equal(requests.length, 1, 'exactly ONE fix-request');
    assert.equal(requests[0].kind, 'queue_rule');
    const expectedFile = reason === 'conflict' ? null : 'lib/landing/quarantine-release-admission.js';
    assert.equal(requests[0].units[0].file, expectedFile, 'a registered rule names its module; `conflict` names none');

    for (const id of ids) assert.ok(queue.readJob(root, id).hold, `${id} is STILL held`);
  }
});

// ──────────────────────────────────────────────────────────────────────────────

test('a landed commit touching the rule module closes the breaker (repair_landed); a non-touching commit does not; operator close is `by:\'operator\'`', () => {
  const root = store();
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: ['lib/landing/revert-pending-admission.js'] });
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, true);

  const notRepair = ruleBreakers.closeRepairedBreakers(root, {
    workdir: root, target: 'main', now: T0 + MIN,
    gitRun: () => ({ status: 0, stdout: 'aaaa1111\nsrc/other.js\n' }),
  });
  assert.deepEqual(notRepair.closed, [], 'a commit that does not touch the module is not the repair');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, true, 'still open');

  const repaired = ruleBreakers.closeRepairedBreakers(root, {
    workdir: root, target: 'main', now: T0 + HOUR,
    gitRun: () => ({ status: 0, stdout: 'deadbeef00\nlib/landing/revert-pending-admission.js\n' }),
  });
  assert.deepEqual(repaired.closed, [{ reason: 'revert_pending', commit: 'deadbeef00' }]);
  const entry = ruleBreakers.readBreakers(root).rules.revert_pending;
  assert.equal(entry.state, 'closed');
  assert.equal(entry.closedBy, 'repair_landed');
  assert.equal(entry.commit, 'deadbeef00');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, false, 'screened again');

  assert.deepEqual(breakerRows(root).map((row) => `${row.state}:${row.by}`), ['open:self_check', 'closed:repair_landed'],
    'one EVENT row per state change');

  // (b) the operator close — exactly what `land rule close <reason>` calls.
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0 + 2 * HOUR, modules: ['lib/landing/revert-pending-admission.js'] });
  const op = ruleBreakers.closeBreaker(root, 'revert_pending', { by: 'operator', now: T0 + 3 * HOUR });
  assert.equal(op.closed, true);
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.closedBy, 'operator');
  assert.equal(ruleBreakers.closeBreaker(root, 'revert_pending', { by: 'operator' }).closed, false,
    'closing a breaker that is not open writes nothing');
});

test('the tick acts ONCE per incident (releases once, one notice); a re-trip after close is a NEW incident with a NEW notice', async () => {
  const root = store();
  for (const id of ['t-1', 't-2', 't-3']) {
    seedJob(root, { id, starts: { tip: 'a'.repeat(40), count: 1 } });
    queue.holdJob(root, id, { reason: 'revert_pending', refundStart: true });
  }
  let clock = T0;
  let snapshot = snap({ jobs: heldJobs(3, 5) });
  const notices = [];
  const tick = createQueueSelfCheckTick({
    root, target: 'main', workdir: '', now: () => clock,
    readSnapshot: () => snapshot,
    appendEvent: (r, row) => queue.appendMetric(r, row),
    act: breakerAct(),
    notify: (notice) => notices.push(notice),
  });

  await tick.tickOnce();                 // T0: stamps firstSeen, no fault
  clock += 30 * MIN;
  await tick.tickOnce();                 // fires hold_dominance -> act opens + releases, one notice
  clock += 5 * MIN;
  await tick.tickOnce();                 // still firing -> NO second notice, NO second action
  assert.equal(notices.length, 1, 'one notice per incident');
  assert.ok(notices[0].receipt && notices[0].receipt.breakerId, 'the notice carries the act receipt');
  assert.match(notices[0].body, /Breaker .* OPEN/, 'and says what the queue did');
  assert.equal(breakerRows(root).filter((row) => row.state === 'open').length, 1, 'one open row');
  for (const id of ['t-1', 't-2', 't-3']) assert.equal(queue.readJob(root, id).hold, undefined, `${id} released once`);

  // The breaker closes; the fault clears for 2 healthy ticks; then the SAME rule dominates again.
  ruleBreakers.closeBreaker(root, 'revert_pending', { by: 'operator', now: clock });
  snapshot = snap(); await tick.tickOnce(); clock += 5 * MIN;
  snapshot = snap(); await tick.tickOnce(); clock += 5 * MIN;   // second healthy tick -> cleared

  for (const id of ['t-4', 't-5', 't-6']) { seedJob(root, { id }); queue.holdJob(root, id, { reason: 'revert_pending' }); }
  snapshot = snap({ jobs: heldJobs(3, 5) });
  await tick.tickOnce();                 // re-stamps firstSeen (the clock was cleared with the fault)
  clock += 30 * MIN;
  await tick.tickOnce();                 // fires again — a NEW incident
  assert.equal(notices.length, 2, 'a re-trip after close is a NEW incident with a NEW notice');
  assert.equal(breakerRows(root).filter((row) => row.state === 'open').length, 2, 'two opens');
  assert.equal(queue.readJob(root, 't-4').hold, undefined, 'the new incident released the new holds');
});

// ──────────────────────────────────────────────────────────────────────────────

test('the act half reaches NO hold writer — recording fakes for every queue-holds entry point see zero holds', () => {
  const root = store();
  seedJob(root, { id: 's-1' });
  queue.holdJob(root, 's-1', { reason: 'revert_pending', refundStart: true });

  const calls = [];
  const spy = (name) => () => { calls.push(name); return undefined; };
  const holds = {
    listJobs: (r) => queue.listJobs(r),
    releaseHold: (r, id, opts) => { calls.push('releaseHold'); return queue.releaseHold(r, id, opts); },
    holdJob: spy('holdJob'), holdJobLocked: spy('holdJobLocked'),
    releaseHoldLocked: spy('releaseHoldLocked'), markHoldEscalated: spy('markHoldEscalated'),
    parkConflictHold: spy('parkConflictHold'), resumeParkedBranch: spy('resumeParkedBranch'),
  };
  breakerAct({ holds })([f1Fault()], { root, workdir: '', target: 'main', now: T0, newSignatures: [SIG_F1] });

  assert.deepEqual(calls.filter((name) => name !== 'releaseHold'), [],
    'the act half calls NO hold writer — a hold would be a brake');
  assert.ok(calls.includes('releaseHold'), 'and it DID release through the injected writer');
});

test('a 50-job queue with 30 jobs held by a SAFETY reason gives 0 releases and exactly 1 notice', async () => {
  const root = store();
  const clock = T0;
  const notices = [];
  const releases = [];
  // hold_dominance fires on the FIRST tick: its clock is already an hour old (a pre-existing incident).
  state.writeJsonAtomic(path.join(root, SELF_CHECK_STATE_FILE), {
    contract: 1, firstSeen: { 'hold_dominance:conflict': T0 - HOUR }, runnableSince: null, firing: {}, healthyTicks: {},
  });
  const holds = {
    listJobs: (r) => queue.listJobs(r),
    releaseHold: (r, id, opts) => { releases.push(id); return queue.releaseHold(r, id, opts); },
  };
  const tick = createQueueSelfCheckTick({
    root, target: 'main', workdir: '', now: () => clock,
    readSnapshot: () => snap({ jobs: heldJobs(30, 50, 'conflict') }),
    appendEvent: (r, row) => queue.appendMetric(r, row),
    act: breakerAct({ holds }),
    notify: (notice) => notices.push(notice),
  });
  await tick.tickOnce();
  assert.equal(releases.length, 0, 'a safety reason is never released');
  assert.equal(notices.length, 1, 'exactly ONE notice');
  assert.match(notices[0].stateKey, /hold_dominance:conflict/);
  assert.equal(ruleBreakers.readBreakers(root).rules.conflict, undefined, 'no breaker for a safety reason');
});

// ──────────────────────────────────────────────────────────────────────────────

test('invariant: hold -> breaker release -> re-hold, repeated, leaves starts.count at 0', () => {
  const root = store();
  seedJob(root, { id: 'c3', starts: { tip: 'a'.repeat(40), count: 1 } });
  for (let round = 0; round < 5; round += 1) {
    queue.holdJob(root, 'c3', { reason: 'revert_pending', refundStart: true });
    assert.equal(queue.readJob(root, 'c3').starts.count, 0, `round ${round}: the hold refunded the start`);
    const receipts = breakerAct()([f1Fault()], { root, workdir: '', target: 'main', now: T0 + round * MIN, newSignatures: [SIG_F1] });
    assert.ok(receipts[SIG_F1].breakerId, `round ${round}: the breaker opened`);
    assert.equal(queue.readJob(root, 'c3').hold, undefined, `round ${round}: the breaker released the hold`);
    assert.equal(queue.readJob(root, 'c3').starts.count, 0, `round ${round}: still 0 — a release never re-spends a start`);
    ruleBreakers.closeBreaker(root, 'revert_pending', { by: 'operator', now: T0 + round * MIN + 1000 });
  }
  assert.equal(queue.readJob(root, 'c3').state, 'queued', 'the job is still the queue\'s, in place, after 5 rounds');
});

// ── the CLI surface ──────────────────────────────────────────────────────────────────

test('`queue_rule` is a declared fix-request kind and the fixer planner does not reject it', () => {
  assert.ok(fixRequestLib.REQUEST_KINDS.includes('queue_rule'));
  // Load the SPLIT ENTRY, never the part: `parts/01-code-red.js` reads its flags through the shared `S`
  // state object, which only the entry (`lib/landing-fix-sessions.js`) populates (`S.intFlag = …`).
  const { planFixer } = require('../lib/landing-fix-sessions');
  // `planFixer` switches on nothing but `code_red`, so a `queue_rule` request is planned like a
  // `fix_forward` — it does not throw and it is not filtered out.
  const request = {
    contract: 1, id: 'qr-1', kind: 'queue_rule', createdAt: new Date(T0).toISOString(),
    units: [{ kind: 'queue_rule', identityKey: SIG_F1, phase: null, file: 'lib/landing/revert-pending-admission.js', cases: [], paths: ['lib/landing/revert-pending-admission.js'] }],
  };
  assert.doesNotThrow(() => planFixer([request], { fenceRed: false, now: T0 }));
});

test('bin/land.js declares the `rule` verb (one-line dispatch; the file stays size-frozen)', () => {
  const land = require('../bin/land.js');
  assert.deepEqual(land.FLAG_SPECS.rule, { bool: ['json'], value: [] });
});

test('`land rule`\'s usage/help run IN-PROCESS through the captured output seam (no subprocess; the repo-backed status/close paths live in tests-integration)', () => {
  const chunks = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  process.stderr.write = () => true;
  try {
    // No subcommand -> the usage block, exit 2; `help` -> the SAME block, exit 0. Both return BEFORE
    // `cmdRule` resolves the landing root (`commonDir`, a git spawn), so neither needs a repository — this
    // is the unit-testable half of the verb. The repo-backed status/close assertions are the integration
    // file's (tier-placement-lint: a unit file must not spawn).
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: [] }, '/nonexistent'), 2, 'no subcommand is a usage error');
    assert.match(chunks.join(''), /usage:\n {2}land rule status \[--json\]/, 'the usage block names the verb');
    chunks.length = 0;
    assert.equal(ruleBreakers.cmdRule({ flags: new Set(), positionals: ['help'] }, '/nonexistent'), 0, '`help` is the success form of the usage block');
    assert.match(chunks.join(''), /land rule close <reason>/, 'and lists close');
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
});

// ── The async snapshot + the in-flight guard ─────────────────────────────────────

test('a slow (async) snapshot read never overlaps ticks — the re-entrant call is skipped and counted', async () => {
  const root = store();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const tick = createQueueSelfCheckTick({
    root, target: 'main', now: () => T0,
    readSnapshot: async () => { reads += 1; await gate; return snap(); },
    appendEvent: () => 'x',
    logger: { warn: () => {} },
  });
  const first = tick.tickOnce();          // in flight: blocked on the async snapshot (await works on a value too)
  const second = await tick.tickOnce();   // the next interval fires while the first is still running
  assert.equal(second, null, 'the overlapped tick is skipped, never queued');
  assert.equal(tick.skippedTicks(), 1, 'the skip is counted');
  assert.equal(reads, 1, 'the snapshot was read exactly once');
  release();
  assert.ok(await first, 'the first tick completed normally');
  await tick.tickOnce();                  // the guard released, so a later tick runs
  assert.equal(tick.skippedTicks(), 1, 'a later tick is not skipped');
  assert.equal(reads, 2);
});

// ── The repair probe's ARGV and its stdout parse (unit) ──────────────────────────
//
// The fault this fixes is in `git log` itself: a merge commit lists no files without `--diff-merges`,
// and `--since` filters on the commit date — so a repair that lands as a MERGE was invisible. Proving
// that needs a REPOSITORY, which is a process; those cases live in
// tests-integration/landing-drift-report.test.js (real git, sanitizedGitEnv). Here we pin the two
// things a unit test can: the EXACT argv the probe builds, and how its stdout is read.
//
// MERGE_PROBE_STDOUT / MERGE_PROBE_NOFILES_STDOUT are the bytes the probe emits for the shape
//   git log --first-parent --diff-merges=first-parent --format=%H --name-only <tipAtOpen>..<target>
// on a fixture repo (base -> lane commit -> `--no-ff` merge). Pinning the bytes is what makes
// this a unit test: no git, no spawn.

const RULE_MODULE = 'lib/landing/revert-pending-admission.js';
const MERGE_SHA = '0123456789abcdef0123456789abcdef01234567';
const TIP_AT_OPEN = 'b'.repeat(40);
// The NEW probe output: the merge commit, a blank line, then the file its first-parent diff names.
const MERGE_PROBE_STDOUT = `${MERGE_SHA}\n\n${RULE_MODULE}\n`;
// The OLD probe output (no --first-parent/--diff-merges): the merge sha ALONE — no files — hence "not repaired".
const MERGE_PROBE_NOFILES_STDOUT = `${MERGE_SHA}\n`;

/** A recording fake `gitRun`: captures every `(cwd, args)` and answers with `stdout`. */
function recordingGit(stdout) {
  const calls = [];
  const gitRun = (cwd, args) => { calls.push({ cwd, args }); return { status: 0, stdout, stderr: '' }; };
  return { gitRun, calls };
}

test('the repair probe ranges `<tipAtOpen>..<target>` and carries --first-parent --diff-merges=first-parent', () => {
  const root = store();
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: TIP_AT_OPEN });
  const { gitRun, calls } = recordingGit(MERGE_PROBE_STDOUT);

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: '/w', target: 'main', now: T0 + 10 * MIN, gitRun });
  assert.deepEqual(result.closed, [{ reason: 'revert_pending', commit: MERGE_SHA }],
    'the repair is seen THROUGH the merge and the MERGE sha is the commit recorded');
  assert.equal(calls.length, 1, 'exactly one probe');
  assert.equal(calls[0].cwd, '/w');
  assert.deepEqual(calls[0].args.slice(0, 4), ['log', '--first-parent', '--diff-merges=first-parent', '--format=%H'],
    'the walk is first-parent (so the landing merge is on the chain) and its diff names the merged files');
  assert.ok(calls[0].args.includes(`${TIP_AT_OPEN}..main`), 'the range is decided by GRAPH position, never by date');
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.closedBy, 'repair_landed');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, false, 'screened again');
});

test('a probe whose files do not match the rule module leaves the breaker open', () => {
  const root = store();
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: TIP_AT_OPEN });
  const { gitRun } = recordingGit(`${MERGE_SHA}\n\nsrc/other.js\n`);

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: '/w', target: 'main', now: T0 + 10 * MIN, gitRun });
  assert.deepEqual(result.closed, [], 'a merge touching only other files is not the repair');
  assert.equal(ruleBreakers.isRuleSuspended(root, 'revert_pending').suspended, true, 'still open');
});

test('the OLD probe output (a sha with no --name-only files) is "not repaired" — the regression this case closes', () => {
  const root = store();
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE], targetTipAtOpen: TIP_AT_OPEN });
  const { gitRun } = recordingGit(MERGE_PROBE_NOFILES_STDOUT);

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: '/w', target: 'main', now: T0 + 10 * MIN, gitRun });
  assert.deepEqual(result.closed, [], 'a bare sha proves nothing about the files that landed');
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.state, 'open');
});

test('with no targetTipAtOpen the probe falls back to `--since <openedAt>` (same two flags)', () => {
  const root = store();
  ruleBreakers.openBreaker(root, 'revert_pending', { now: T0, modules: [RULE_MODULE] }); // no tip recorded
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.targetTipAtOpen, null);
  const { gitRun, calls } = recordingGit(MERGE_PROBE_STDOUT);

  const result = ruleBreakers.closeRepairedBreakers(root, { workdir: '/w', target: 'main', now: T0 + 10 * MIN, gitRun });
  assert.deepEqual(result.closed, [{ reason: 'revert_pending', commit: MERGE_SHA }], 'the --since fallback sees the merge');
  const args = calls[0].args;
  assert.equal(args[0], 'log');
  assert.ok(args.includes('--first-parent') && args.includes('--diff-merges=first-parent'), 'the fallback keeps both flags');
  assert.ok(args.includes('--since') && args.includes(new Date(T0).toISOString()), 'and pins the breaker open time');
  assert.ok(!args.includes(`${TIP_AT_OPEN}..main`), 'the range form is not used when no tip was recorded');
});

test('the act records the target tip at open, so a later merge can be ranged over', () => {
  const base = 'c'.repeat(40);
  const seen = [];
  const act = createRuleBreakerAct({
    holds: queue, breaks: ruleBreakers, fixRequests: fixRequestLib, rules: admissionRules.RULES,
    gitRun: (cwd, args) => { seen.push(args); return { status: 0, stdout: `${base}\n`, stderr: '' }; },
    logger: { warn: () => {} },
  });
  const root = store();
  seedJob(root, { id: 'm-1' });
  queue.holdJob(root, 'm-1', { reason: 'revert_pending', refundStart: true });

  act([f1Fault()], { root, workdir: '/w', target: 'main', now: T0, newSignatures: [SIG_F1] });
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.targetTipAtOpen, base,
    'the breaker records the resolved target tip (git rev-parse --verify main)');
  assert.deepEqual(seen[0], ['rev-parse', '--verify', 'main'], 'resolved through the rev-parse the act builds');
});

test('a target that cannot be resolved records null (falls back to --since), never throws', () => {
  const act = createRuleBreakerAct({
    holds: queue, breaks: ruleBreakers, fixRequests: fixRequestLib, rules: admissionRules.RULES,
    gitRun: () => ({ status: 128, stdout: '', stderr: 'unknown revision' }), logger: { warn: () => {} },
  });
  const root = store();
  seedJob(root, { id: 'm-2' });
  queue.holdJob(root, 'm-2', { reason: 'revert_pending', refundStart: true });

  assert.doesNotThrow(() => act([f1Fault()], { root, workdir: '/w', target: 'main', now: T0, newSignatures: [SIG_F1] }));
  assert.equal(ruleBreakers.readBreakers(root).rules.revert_pending.targetTipAtOpen, null);
});

// ── `land help` lists the verb ───────────────────────────────────────────────────

test('cli-spec.usageText lists `land rule status|close <reason>`', () => {
  const cliSpec = require('../lib/landing/cli-spec');
  const usage = cliSpec.usageText(300);
  assert.match(usage, /land rule status\|close <reason>/, 'the new verb is documented in `land help`');
  const land = require('../bin/land.js');
  assert.match(land.USAGE, /land rule status\|close <reason>/, 'and bin/land.js re-exports the same text');
});

// ── `v_lag` ────────────────────────────────────────
//
// This check is a PURE detector + an act on the tick's existing seam. Its git read is injectable, so these cases
// stay arithmetic plus one scratch `readVLag` call — no repository, no runner, no gate.

const SIG_F4 = 'v_lag:main';
const V_MEDIAN_S = 2773;

/** The v_lag detector's input: V's oldest unverified commit `ageMs` old, median verify `V_MEDIAN_S`. */
const vLagSnapshot = (ageMs, overrides = {}) => snap({
  vLag: {
    oldestUnverifiedAt: T0 - ageMs, verifySeconds: [V_MEDIAN_S], liveVerifierClaim: false,
    validated: 'f'.repeat(40), ...overrides,
  },
});

const vLagFault = (evidence = {}) => ({
  fault: 'v_lag', signature: SIG_F4, subject: 'main', class: 'queue',
  evidence: {
    target: 'main', validated: 'f'.repeat(40), oldestUnverifiedAt: new Date(T0 - 3.5 * HOUR).toISOString(),
    ageMs: 3.5 * HOUR, boundMs: 4 * V_MEDIAN_S * 1000, medianVerifyMs: V_MEDIAN_S * 1000, samples: 1, ...evidence,
  },
});

test('v_lag fires at 3.5 h against a 2773 s median verify period, does not at 2 h, and never with a live verifier claim', () => {
  assert.equal(V_LAG_MIN_MS, 2 * HOUR);
  assert.equal(V_LAG_VERIFY_MULTIPLE, 4);

  const fired = detectQueueFaults(vLagSnapshot(3.5 * HOUR), T0, null);
  assert.deepEqual(signatures(fired), [SIG_F4]);
  const f4 = fired.faults[0];
  assert.equal(f4.class, 'queue');
  assert.equal(f4.subject, 'main');
  assert.equal(f4.evidence.medianVerifyMs, V_MEDIAN_S * 1000);
  assert.equal(f4.evidence.boundMs, 4 * V_MEDIAN_S * 1000, '4 × the measured median (≈ 3.081 h) beats the 2 h floor');
  assert.equal(f4.evidence.ageMs, 3.5 * HOUR);
  assert.equal(f4.evidence.oldestUnverifiedAt, new Date(T0 - 3.5 * HOUR).toISOString());

  // 2 h is exactly the FLOOR and under the 4 × 2773 s bound — no fault.
  assert.deepEqual(signatures(detectQueueFaults(vLagSnapshot(2 * HOUR), T0, null)), [], '2 h < 3.081 h');
  // A live claim means verification is already in flight, whatever the age.
  assert.deepEqual(signatures(detectQueueFaults(vLagSnapshot(3.5 * HOUR, { liveVerifierClaim: true }), T0, null)), []);
  // With NO measured period the floor decides: 2.5 h fires, 1.5 h does not.
  assert.deepEqual(signatures(detectQueueFaults(
    snap({ vLag: { oldestUnverifiedAt: T0 - 2.5 * HOUR, verifySeconds: [], liveVerifierClaim: false, validated: 'f'.repeat(40) } }),
    T0, null,
  )), [SIG_F4], 'no verify rows measured -> the 2 h floor decides');
  assert.deepEqual(signatures(detectQueueFaults(
    snap({ vLag: { oldestUnverifiedAt: T0 - 1.5 * HOUR, verifySeconds: [], liveVerifierClaim: false, validated: 'f'.repeat(40) } }),
    T0, null,
  )), []);
  // A snapshot without any vLag (every earlier caller) never fires v_lag.
  assert.deepEqual(signatures(detectQueueFaults(snap(), T0, null)), []);
});

test('readVLag reads V from the fence observation and takes the OLDEST first-parent commit of V..target (one git call)', () => {
  const root = store();
  state.writeJsonAtomic(path.join(root, 'fence-state.json'), { validated: 'a'.repeat(40), since: null });
  const calls = [];
  const gitRun = (cwd, args) => { calls.push({ cwd, args }); return { status: 0, stdout: 'newest 1800000000\noldest 1790000000\n' }; };

  const vLag = readVLag(root, { target: 'main', workdir: '/w', gitRun, verifySeconds: [10, 20, 30] });
  assert.equal(vLag.validated, 'a'.repeat(40));
  assert.equal(vLag.oldestUnverifiedAt, 1790000000 * 1000, '`git log` is newest-first — the OLDEST commit is the LAST line');
  assert.deepEqual(vLag.verifySeconds, [10, 20, 30]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['log', '--first-parent', '--format=%H %ct', `${'a'.repeat(40)}..refs/heads/main`]);

  // No observation -> no V, so not even a git call.
  const bare = store();
  const calls2 = [];
  assert.equal(readVLag(bare, { target: 'main', workdir: '/w', gitRun: (c, a) => { calls2.push(a); return { status: 0, stdout: '' }; } }).oldestUnverifiedAt, null);
  assert.equal(calls2.length, 0, 'without a V there is nothing to range over');

  // A failed git read is "no lag measured", never a throw.
  assert.equal(readVLag(root, { target: 'main', workdir: '/w', gitRun: () => ({ status: 1, stdout: '' }) }).oldestUnverifiedAt, null);
});

test('the v_lag action calls the injected recovery launcher exactly ONCE per incident — a second tick does not call it again', async () => {
  const root = store();
  const calls = [];
  const launcher = (options) => { calls.push(options); return { pid: 4242, mode: 'direct' }; };
  const act = breakerAct({ launcher, launchOptions: { cwd: '/w', script: '/s' } });
  let clock = T0;
  const notices = [];
  const tick = createQueueSelfCheckTick({
    root, target: 'main', workdir: '/w', now: () => clock,
    readSnapshot: () => vLagSnapshot(3.5 * HOUR),
    appendEvent: () => 'x', act, notify: (notice) => notices.push(notice),
  });
  await tick.tickOnce();
  clock += 5 * MIN;
  await tick.tickOnce(); // same incident, still firing -> NO second launch, NO second notice

  assert.equal(calls.length, 1, 'exactly ONE launch for the incident');
  assert.equal(calls[0].reason, 'v_lag');
  assert.equal(calls[0].cwd, '/w', 'the launcher keeps its own options, plus the reason');
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].receipt, { kind: 'v_lag', action: 'launched', reason: 'v_lag', launcher: { pid: 4242, mode: 'direct' } }, 'its result rides the receipt');
  assert.match(notices[0].body, /Recovery runner launched \(pid 4242\)/);

  // An act call with NO newly-firing signature does nothing at all.
  const before = calls.length;
  act([vLagFault()], { root, workdir: '/w', target: 'main', now: clock, newSignatures: [] });
  assert.equal(calls.length, before);

  // A tick armed WITHOUT a launcher reports `no_launcher` and spawns nothing.
  const noLauncher = breakerAct()([vLagFault()], { root, workdir: '/w', target: 'main', now: clock, newSignatures: [SIG_F4] });
  assert.equal(noLauncher[SIG_F4].action, 'no_launcher');
  assert.equal(noLauncher[SIG_F4].launcher, null);

  // A launcher that throws is REPORTed and answered `launch_failed`, never a brake.
  const failed = breakerAct({ launcher: () => { throw new Error('boom'); } })([vLagFault()], { root, workdir: '/w', target: 'main', now: clock, newSignatures: [SIG_F4] });
  assert.equal(failed[SIG_F4].action, 'launch_failed');
});

// ── `phase_wallclock` ───────────────────────────────
//
// The gate log does record a phase's elapsed wall seconds AND its rc, in the SECTION
// verdict row. These two strings are the SHAPE a verifier gate log writes under
// <repo>/.git/landing/logs/ :
//   a PASS row:  [test-gate] PASS  ctm-render-edited (…s wall, …)
//   a FAIL row:  [test-gate] FAIL  ctm-render-edited (exit 1, …s wall, …)
// Each run reprints every such row in its `[test-gate] --- summary ---` block, which is what makes a
// bounded tail read sufficient.

const RECORDED_RENDER_FAIL = '[test-gate] FAIL  ctm-render-edited (exit 1, 1200s wall, 400.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0, admission-wait 0s)';
const RECORDED_RENDER_PASS = '[test-gate] PASS  ctm-render-edited (1800s wall, 800.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0, admission-wait 0s)';
const RENDER_LIMIT_EVIDENCE = `${RENDER_LIMIT_MODULE}:97`;
const renderRun = (runId, rc, elapsedMs, phase = 'ctm-render-edited') => ({ runId, phase, rc, elapsedMs });
const renderLimit = () => ({ ms: 1200000, file: RENDER_LIMIT_MODULE, line: 97 });
const renderSnapshot = (rows) => snap({ phaseRuns: rows, renderLimit: renderLimit() });

const phaseWallclockFault = () => ({
  fault: 'phase_wallclock', signature: 'phase_wallclock:ctm-render-edited', subject: 'ctm-render-edited', class: 'queue_rule',
  evidence: {
    phase: 'ctm-render-edited', runs: 5, redRuns: 2, limitMs: 1200000, limitFile: RENDER_LIMIT_MODULE, limitLine: 97,
    limit: RENDER_LIMIT_EVIDENCE, thresholdMs: 1176000, elapsedMs: [1190000, 1190000], runIds: ['r4', 'r5'],
  },
});

test('the recorded gate-log row carries the render phase\'s rc and elapsed wall seconds', () => {
  assert.deepEqual(parseRenderPhaseRows(RECORDED_RENDER_FAIL), [{ phase: 'ctm-render-edited', rc: 1, elapsedMs: 1200000 }]);
  assert.deepEqual(parseRenderPhaseRows(RECORDED_RENDER_PASS), [{ phase: 'ctm-render-edited', rc: 0, elapsedMs: 1800000 }]);
  // A non-render phase row is ignored; the SUMMARY's later row for the same phase wins.
  assert.deepEqual(parseRenderPhaseRows(`[test-gate] FAIL  ctm-unit (exit 1, 3600s wall, 2000.0 cpu-s)\n${RECORDED_RENDER_FAIL}`),
    [{ phase: 'ctm-render-edited', rc: 1, elapsedMs: 1200000 }]);
  assert.deepEqual(parseRenderPhaseRows(''), []);
});

test('readRenderLimit reads DEFAULT_GLOBAL_TIMEOUT_MS at runtime and reports its own file:line', async () => {
  const limit = await readRenderLimit();
  assert.ok(limit, 'the render budget file is readable from the running code');
  assert.equal(limit.ms, 1200000, '20 * 60000 ms');
  assert.equal(limit.file, RENDER_LIMIT_MODULE);
  // Read from this project's tests/ directory, not the repo root: the export moves the project down a level.
  const sourceLine = fs.readFileSync(path.resolve(__dirname, 'rendering', 'render-suite-budget.js'), 'utf8').split('\n')[limit.line - 1];
  assert.match(sourceLine, /DEFAULT_GLOBAL_TIMEOUT_MS/, 'the reported line number points at the constant');
});

test('two render reds at 1190 s of a 1200 s limit in 5 runs fire, with the limit\'s file:line in the evidence', () => {
  assert.equal(PHASE_WALLCLOCK_RATIO, 0.98);
  assert.equal(PHASE_WALLCLOCK_RUNS, 5);

  const fired = detectQueueFaults(renderSnapshot([
    renderRun('r1', 0, 1000000), renderRun('r2', 0, 1000000), renderRun('r3', 0, 1000000),
    renderRun('r4', 1, 1190000), renderRun('r5', 1, 1190000),
  ]), T0, null);
  assert.deepEqual(signatures(fired), ['phase_wallclock:ctm-render-edited']);
  const f5 = fired.faults[0];
  assert.equal(f5.class, 'queue_rule');
  assert.equal(f5.subject, 'ctm-render-edited');
  assert.equal(f5.evidence.limit, RENDER_LIMIT_EVIDENCE, 'the evidence names the limit file:line');
  assert.equal(f5.evidence.limitMs, 1200000);
  assert.equal(f5.evidence.redRuns, 2);
  assert.equal(f5.evidence.runs, PHASE_WALLCLOCK_RUNS);
  assert.equal(f5.evidence.thresholdMs, 1176000);

  // ONCE in 5 runs -> no fault.
  assert.deepEqual(signatures(detectQueueFaults(renderSnapshot([
    renderRun('r1', 0, 1000000), renderRun('r2', 0, 1000000), renderRun('r3', 0, 1000000),
    renderRun('r4', 0, 1000000), renderRun('r5', 1, 1190000),
  ]), T0, null)), []);
  // GREEN at 1199 s is not a red -> no fault (it did not fail; only wall time was high).
  assert.deepEqual(signatures(detectQueueFaults(renderSnapshot([
    renderRun('r1', 0, 1199000), renderRun('r2', 0, 1199000),
  ]), T0, null)), []);
  // RED but under the 98 % ratio (1175 s < 1176 s) -> no fault.
  assert.deepEqual(signatures(detectQueueFaults(renderSnapshot([
    renderRun('r1', 1, 1175000), renderRun('r2', 1, 1175000),
  ]), T0, null)), []);
  // A red run OUTSIDE the last-5 window does not count.
  assert.deepEqual(signatures(detectQueueFaults(renderSnapshot([
    renderRun('r0', 1, 1190000), renderRun('r1', 1, 1190000),
    renderRun('r2', 0, 1), renderRun('r3', 0, 1), renderRun('r4', 0, 1), renderRun('r5', 0, 1),
  ]), T0, null)), []);
  // No limit known -> phase_wallclock cannot fire.
  assert.deepEqual(signatures(detectQueueFaults(snap({ phaseRuns: [renderRun('r1', 1, 1199000)], renderLimit: null }), T0, null)), []);
});

test('readSnapshot reads the render phase facts from the recent verifier runs\' log tails', async () => {
  const root = store();
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  const tip = 'c'.repeat(40);
  fs.writeFileSync(path.join(root, 'metrics', '2026-12-02.jsonl'), `${JSON.stringify({
    contract: 2, event: 'verify', target: 'main', tip, verdict: 'FAIL', seconds: 2773, at: new Date(T0 - HOUR).toISOString(),
  })}\n`);
  fs.writeFileSync(path.join(root, 'logs', `verify-main-${tip.slice(0, 12)}.log`), `${RECORDED_RENDER_FAIL}\n`);

  const snapshot = await readSnapshot(root, { now: T0, target: 'main' });
  assert.deepEqual(snapshot.phaseRuns, [{
    runId: `verify-main-${tip.slice(0, 12)}`, phase: 'ctm-render-edited', rc: 1, elapsedMs: 1200000,
  }]);
  assert.equal(snapshot.renderLimit.ms, 1200000);
  // The same run feeds v_lag's verify durations off the same metrics pass.
  assert.deepEqual(snapshot.vLag.verifySeconds, [2773]);
});

test('the phase_wallclock action writes ONE queue_rule fix-request naming the limit\'s file:line and quarantines nothing', () => {
  const root = store();
  const receipts = breakerAct()([phaseWallclockFault()], { root, workdir: '', target: 'main', now: T0, newSignatures: ['phase_wallclock:ctm-render-edited'] });
  const receipt = receipts['phase_wallclock:ctm-render-edited'];
  assert.ok(receipt.fixRequestId, 'a fix-request id came back');
  assert.equal(receipt.limit, RENDER_LIMIT_EVIDENCE);

  const requests = fixRequestRecords(root);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'queue_rule');
  assert.deepEqual(requests[0].units[0].paths, [RENDER_LIMIT_MODULE], 'the fix-request names the limit module');
  assert.equal(receipt.breakerId, null, 'the limit is not a registrable admission rule — no breaker');
  assert.equal(ruleBreakers.readBreakers(root).rules.phase_wallclock, undefined);
  assert.equal(breakerRows(root).length, 0);
  assert.equal(fs.existsSync(path.join(root, 'quarantine-streaks')), false,
    'no test was quarantined — the phase ran out of wall clock, it did not fail a test');

  // Idempotent: a re-run of the same signature writes no second request.
  breakerAct()([phaseWallclockFault()], { root, workdir: '', target: 'main', now: T0 + MIN, newSignatures: ['phase_wallclock:ctm-render-edited'] });
  assert.equal(fixRequestRecords(root).length, 1);
});

test('noticeFor: v_lag and phase_wallclock carry their own sentence and the act receipt clause', () => {
  const v = noticeFor(vLagFault(), { kind: 'v_lag', action: 'launched', reason: 'v_lag', launcher: { pid: 4242 } });
  assert.match(v.title, /v_lag — main/);
  assert.match(v.body, /behind main/);
  assert.match(v.body, /Recovery runner launched \(pid 4242\)/);
  const p = noticeFor(phaseWallclockFault(), { kind: 'phase_wallclock', fixRequestId: 'qr-9', limit: RENDER_LIMIT_EVIDENCE });
  assert.match(p.title, /phase_wallclock — ctm-render-edited/);
  assert.match(p.body, /finished red at 1190s/);
  assert.match(p.body, /render-suite-budget\.js:97/);
  assert.match(p.body, /Fix-request written for .*render-suite-budget\.js:97 \(qr-9\)/);
  assert.equal(v.stateKey, SIG_F4);
});

test('noticeFor: unjudged_requeue_loop names the requeue count, and the detector names the job', () => {
  const jobs = [{ id: 'j-loop', state: 'queued' }];
  const rows = [
    REFUND('j-loop', 'singleton_fallback', T0), TAKE('j-loop', T0 + 1), REFUND('j-loop', 'verifier_owed', T0 + 2),
    TAKE('j-loop', T0 + 3), REFUND('j-loop', 'train_busy', T0 + 4),
  ];
  const fired = detectQueueFaults(snap({ jobs, transitions: rows }), T0 + 5, null);
  const notice = noticeFor(fired.faults[0]);
  assert.match(notice.title, /unjudged_requeue_loop — j-loop/);
  assert.match(notice.body, /requeued unjudged 3 times/);
  assert.match(notice.body, /nothing bounds the loop/);
  assert.equal(notice.stateKey, 'unjudged_requeue_loop:j-loop');
});
