'use strict';
// Acceptance.
//
// THE CONTRACT. A `gate_failed` hold whose holder already escalated to a submitter who CANNOT act
// (`hold.escalate.why` is `submitter_absent` or `submitter_not_local`) waited 167.7 of the census's
// 171.5 held job-hours. 36 of 37 closed `gate_failed` holds ended with a human retip and one job sat
// 14.8 h. The queue ADOPTS such a hold once its age reaches `LAND_ADOPT_HOLD_MS` (30 min), and
// makes it follow the EXISTING queue-owned path: release on a target move (`how: 'target_moved'`), and
// one `fix_forward` request after two distinct failed tips.
//
// WHAT THIS FILE OWNS:
//   * the pure predicate `isAdopted` / `isQueueOwnedOrAdopted` (a truth table, no queue state);
//   * the release path (`releaseQueueOwnedHolds`) on a scratch landing store, driven exactly as the
//     existing queue-owned tests drive it (`tests/landing-holds.test.js`), with the fix-request writer
//     wired the same way the production path wires it.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const queue = require('../lib/landing/queue');
const queueHolds = require('../lib/landing/queue-holds');
const state = require('../lib/landing/state');
const fixRequestLib = require('../lib/landing/fix-request');
const repoFixture = require('./helpers/git-repo-fixture');

// --- the scratch landing store (mirrors tests/landing-holds.test.js) ------------------------------

const roots = [];

function store(prefix = 'landing-adopt-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function seed(root, { id, branch = 'b1', tip = 'a'.repeat(40), session = 'session-holds', kind = null, extra = {} } = {}) {
  const job = {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind,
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
  return queue.readJob(root, id);
}

// Backdate the live hold's `since` by `ms`, so adoption's age bound is met without waiting. This is the
// SAME fact adoption measures (`now − hold.since`), moved in the fixture rather than faked in the predicate.
function ageHold(root, id, ms) {
  const job = queue.readJob(root, id);
  assert.ok(job && job.hold, `job ${id} must be held to age it`);
  job.hold = { ...job.hold, since: new Date(Date.now() - ms).toISOString() };
  queue.writeJob(root, job);
  return queue.readJob(root, id);
}

// The holder factory with the REAL fix-request writer, built the way `lib/landing/queue/init/01.js` (and
// tests/landing-holds.test.js#holdsWithFixer) builds it, so this exercises the production write.
function holdsWithFixer({ writeFixRequest = fixRequestLib.writeFixRequest, revParseOrNull = null } = {}) {
  return queueHolds.createQueueHolds({
    readJob: queue.readJob, readQueue: queue.readQueue, writeJob: queue.writeJob, writeQueue: queue.writeQueue,
    listJobs: queue.listJobs, updateJob: queue.updateJob, appendMetric: queue.appendMetric, finishJob: queue.finishJob,
    withMutex: state.withMutex, nowIso: queue.nowIso, TERMINAL_STATES: queue.TERMINAL_STATES,
    revParseOrNull, writeFixRequest,
    // The mutex-Free terminal writer the conflict-adoption sweep fails a job through.
    // Production wires `mainRed.finishJobLocked` here; `queue.finishJob` is the same writer wrapped in
    // the (here untouched) mutex — the shape `tests/landing-take-mutex-hold.test.js` also uses.
    finishJobLocked: queue.finishJob,
  });
}

function fixRequests(root) {
  const dir = fixRequestLib.fixRequestsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
}

const heldFixesFor = (root, id) => fixRequests(root)
  .filter((record) => record.kind === 'fix_forward' && record.reason === 'queue_job_held' && record.culpritJobId === id);

// --- The truth table -----------------------------------------------------------------

describe('isAdopted — the fold (PURE)', () => {
  const MIN = 60_000;
  const NOW = Date.parse('2026-12-07T00:00:00.000Z');
  const since = (ms) => new Date(NOW - ms).toISOString();
  const gf = (ageMs, extra = {}) => ({ reason: 'gate_failed', since: since(ageMs), escalate: { why: 'submitter_absent', at: since(ageMs) }, ...extra });
  const adopted = (job, now = NOW, env = {}) => queueHolds.isAdopted(job, now, env);
  const held = (hold) => ({ state: 'queued', hold });

  test('each escalated why is adopted past the bound, and only those whys', () => {
    assert.equal(adopted(held(gf(31 * MIN))), true, 'submitter_absent');
    assert.equal(adopted(held(gf(31 * MIN, { escalate: { why: 'submitter_not_local' } }))), true, 'submitter_not_local');
    assert.equal(adopted(held(gf(31 * MIN, { escalate: { why: 'owner' } }))), false, 'an unknown why is not adoption');
    assert.equal(adopted(held({ reason: 'gate_failed', since: since(31 * MIN) })), false, 'no escalate at all');
    assert.equal(adopted(held({ reason: 'gate_failed', since: since(31 * MIN), escalate: null })), false, 'null escalate');
  });

  test('the age bound is exact: 29 min no, 31 min yes, and the default is 30 min', () => {
    assert.equal(adopted(held(gf(29 * MIN))), false, 'younger than the bound');
    assert.equal(adopted(held(gf(31 * MIN))), true, 'older than the bound');
    assert.equal(adopted(held(gf(30 * MIN))), true, 'exactly the bound is adopted');
    assert.equal(queueHolds.adoptHoldMs({}), 1_800_000);
  });

  test('only a gate_failed hold is adoptable; other reasons are not', () => {
    assert.equal(adopted(held({ reason: 'conflict', since: since(31 * MIN), escalate: { why: 'submitter_absent' } })), false);
    assert.equal(adopted(held({ reason: 'quarantine_release_unvalidated', since: since(31 * MIN), escalate: { why: 'submitter_absent' } })), false);
    assert.equal(adopted(held({ reason: 'known_red', since: since(31 * MIN), escalate: { why: 'submitter_absent' } })), false);
  });

  test('a job that is not (still) queued is never adopted; an unreadable job/hold is not either', () => {
    assert.equal(adopted({ state: 'landed', hold: gf(31 * MIN) }), false);
    assert.equal(adopted({ state: 'in_progress', hold: gf(31 * MIN) }), false);
    assert.equal(adopted({ state: undefined, hold: gf(31 * MIN) }), true, 'no state field (an older record) is treated as queued');
    assert.equal(adopted(null), false);
    assert.equal(adopted({ state: 'queued' }), false, 'no hold');
    assert.equal(adopted(held({ reason: 'gate_failed', since: 'not-a-date', escalate: { why: 'submitter_absent' } })), false, 'unparseable since');
  });

  test('LAND_ADOPT_HOLD_MS overrides the bound when finite and > 0', () => {
    assert.equal(queueHolds.adoptHoldMs({ LAND_ADOPT_HOLD_MS: '60000' }), 60_000);
    assert.equal(queueHolds.adoptHoldMs({ LAND_ADOPT_HOLD_MS: '0' }), 1_800_000, 'zero is not a bound');
    assert.equal(queueHolds.adoptHoldMs({ LAND_ADOPT_HOLD_MS: '-5' }), 1_800_000, 'negative is not a bound');
    assert.equal(queueHolds.adoptHoldMs({ LAND_ADOPT_HOLD_MS: 'nope' }), 1_800_000, 'unreadable falls back');
    assert.equal(adopted(held(gf(2_000)), NOW, { LAND_ADOPT_HOLD_MS: '1000' }), true);
    assert.equal(adopted(held(gf(500)), NOW, { LAND_ADOPT_HOLD_MS: '1000' }), false);
  });

  test('LAND_ADOPT_HOLDS=0 turns adoption off entirely (source default ON)', () => {
    assert.equal(queueHolds.adoptionEnabled({}), true);
    assert.equal(queueHolds.adoptionEnabled(undefined), true);
    assert.equal(queueHolds.adoptionEnabled({ LAND_ADOPT_HOLDS: '0' }), false);
    assert.equal(adopted(held(gf(31 * MIN)), NOW, { LAND_ADOPT_HOLDS: '0' }), false);
    assert.equal(queueHolds.isAdopted(held(gf(31 * MIN)), NOW, { LAND_ADOPT_HOLDS: '0' }), false);
  });

  test('isQueueOwnedOrAdopted keeps isQueueOwned and adds the adopted arm', () => {
    const owned = { submittedBy: { session: null }, kind: 'quarantine' };
    assert.equal(queueHolds.isQueueOwnedOrAdopted(owned, NOW, {}), true, 'queue-owned stays owned');
    assert.equal(queueHolds.isQueueOwnedOrAdopted(held(gf(31 * MIN)), NOW, {}), true, 'an adopted job');
    assert.equal(queueHolds.isQueueOwnedOrAdopted(held(gf(29 * MIN)), NOW, {}), false, 'too young');
    assert.equal(queueHolds.isQueueOwnedOrAdopted(held(gf(31 * MIN)), NOW, { LAND_ADOPT_HOLDS: '0' }), false, 'off switch');
    // isQueueOwned itself is unchanged: a session that cannot act does NOT make a job queue-owned.
    assert.equal(queueHolds.isQueueOwned({ submittedBy: { session: 'session-x' }, kind: 'quarantine' }), false);
  });
});

// --- The release on a target move -------------------------------------------

describe('an adopted hold releases on a target move; a local present submitter does not', () => {
  test('a session-less (submitter_absent) gate_failed hold releases with target_moved once adopted', () => {
    const root = store();
    seed(root, { id: 'ad-1', branch: 'b-ad-1', session: null });
    const holds = holdsWithFixer();

    const held = holds.holdJob(root, 'ad-1', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution', targetTip: 'tip-a' });
    assert.equal(held.hold.reason, 'gate_failed');
    assert.equal(held.hold.escalate.why, 'submitter_absent');
    assert.deepEqual(held.queueOwnedRetry, { tips: ['tip-a'], fixRequestId: null }, 'an adopted job keeps tip history');

    // A YOUNG hold is not adopted: the same target move releases nothing, and the hold stands.
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 0);
    assert.equal(queue.readJob(root, 'ad-1').hold.reason, 'gate_failed');

    // Age it past the bound: the hold is stale evidence, so a DIFFERENT tip releases it in place.
    ageHold(root, 'ad-1', 31 * 60_000);
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-a'), 0, 'the tip it failed against stands');
    assert.equal(queue.readJob(root, 'ad-1').hold.reason, 'gate_failed');
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 1);
    const released = queue.readJob(root, 'ad-1');
    assert.equal(released.hold, undefined);
    assert.equal(released.state, 'queued', 'released, not killed — it keeps its place');
    assert.equal(released.holdHistory[released.holdHistory.length - 1].how, 'target_moved');
    assert.equal(released.holdHistory[released.holdHistory.length - 1].reason, 'gate_failed');
  });

  test('a forwarded (submitter_not_local) gate_failed hold is adopted too', () => {
    const root = store();
    seed(root, {
      id: 'fwd-1', branch: 'b-fwd', session: 'session-remote',
      extra: { forwarded: { from: 'other-box', session: 'session-remote' } },
    });
    const holds = holdsWithFixer();
    const held = holds.holdJob(root, 'fwd-1', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution', targetTip: 'tip-a' });
    assert.equal(held.hold.escalate.why, 'submitter_not_local');
    ageHold(root, 'fwd-1', 31 * 60_000);
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 1);
  });

  test('a LOCAL PRESENT submitter keeps today — no retry record, hold stands', () => {
    const root = store();
    seed(root, { id: 'loc-1', branch: 'b-loc', session: 'session-local' });
    const holds = holdsWithFixer();
    const held = holds.holdJob(root, 'loc-1', { reason: 'gate_failed', failing: ['x.js'], by: 'attribution', targetTip: 'tip-a' });
    assert.equal(held.hold.escalate, undefined, 'a local notice, not an escalation');
    assert.equal(held.queueOwnedRetry, undefined, 'a session-owned local job grows no retry ledger');

    ageHold(root, 'loc-1', 31 * 60_000);
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 0);
    assert.equal(queue.readJob(root, 'loc-1').hold.reason, 'gate_failed');
    assert.equal(queue.readJob(root, 'loc-1').queueOwnedRetry, undefined, 'still none after the sweep');
  });
});

// --- One fix_forward request after two distinct tips ---------------------------------

describe('exactly one fix_forward request after failures on two distinct tips', () => {
  const failing = ['tools/ledger-driver-lint.js --strict', 'tests/queue.test.js'];

  test('the second distinct tip opens one request; a third writes no second', () => {
    const root = store();
    seed(root, { id: 'ad-fix', branch: 'b-ad-fix', session: null });
    const holds = holdsWithFixer();
    const hold = (tip) => holds.holdJob(root, 'ad-fix', { reason: 'gate_failed', failing, by: 'attribution', targetTip: tip });

    const first = hold('tip-1');
    assert.deepEqual(first.queueOwnedRetry, { tips: ['tip-1'], fixRequestId: null });
    assert.deepEqual(fixRequests(root), [], 'one tip is not yet persistent');

    // Main moved: the adopted hold releases, the job re-fails on the new tip — the failure is PERSISTENT.
    ageHold(root, 'ad-fix', 31 * 60_000);
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-2'), 1);
    const second = hold('tip-2');
    assert.deepEqual(second.queueOwnedRetry.tips, ['tip-1', 'tip-2']);
    const requests = heldFixesFor(root, 'ad-fix');
    assert.equal(requests.length, 1, JSON.stringify(fixRequests(root)));
    assert.equal(second.queueOwnedRetry.fixRequestId, requests[0].id);
    assert.equal(requests[0].kind, 'fix_forward');
    assert.equal(requests[0].reason, 'queue_job_held');
    assert.equal(requests[0].culpritJobId, 'ad-fix');

    // A third distinct tip writes NO second request — `fixRequestId` is the write-once latch.
    ageHold(root, 'ad-fix', 31 * 60_000);
    assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-9'), 1);
    const third = hold('tip-9');
    assert.deepEqual(third.queueOwnedRetry.tips, ['tip-1', 'tip-2', 'tip-9']);
    assert.equal(third.queueOwnedRetry.fixRequestId, requests[0].id);
    assert.equal(heldFixesFor(root, 'ad-fix').length, 1, JSON.stringify(fixRequests(root)));
  });

  test('lead review: a hold the SUBMITTER retipped before the bound is never adopted -- no request on the next tip', () => {
    // A retip release leaves a retry tip in the ledger but proves no adoption; only a hold released
    // by the adoption rule itself (`how: 'target_moved'`) or a still-adopted hold may open a request.
    const root = store();
    seed(root, { id: 'ad-retip', branch: 'b-ad-retip', session: null });
    const holds = holdsWithFixer();
    const hold = (tip) => holds.holdJob(root, 'ad-retip', { reason: 'gate_failed', failing, by: 'attribution', targetTip: tip });
    hold('tip-1');
    holds.releaseHold(root, 'ad-retip', { how: 'retip' });
    const second = hold('tip-2');
    assert.deepEqual(second.queueOwnedRetry.tips, ['tip-1', 'tip-2']);
    assert.equal(second.queueOwnedRetry.fixRequestId, null);
    assert.deepEqual(heldFixesFor(root, 'ad-retip'), [], JSON.stringify(fixRequests(root)));
  });

  test('meta: 50 sweeps across 5 distinct tips still write exactly one request', () => {
    const root = store();
    seed(root, { id: 'ad-meta', branch: 'b-ad-meta', session: null });
    const holds = holdsWithFixer();
    const hold = (tip) => holds.holdJob(root, 'ad-meta', { reason: 'gate_failed', failing, by: 'attribution', targetTip: tip });

    hold('tip-1');
    const tips = ['tip-2', 'tip-3', 'tip-4', 'tip-5', 'tip-1'];
    for (let i = 0; i < 50; i += 1) {
      const tip = tips[i % tips.length];
      const current = queue.readJob(root, 'ad-meta');
      if (current.hold) ageHold(root, 'ad-meta', 31 * 60_000);
      holds.releaseQueueOwnedHolds(root, tip);
      const after = queue.readJob(root, 'ad-meta');
      if (!after.hold) hold(tip);
    }
    const ledger = queue.readJob(root, 'ad-meta').queueOwnedRetry;
    assert.equal(ledger.tips.length, 5, 'five distinct tips were recorded, deduplicated');
    assert.equal(heldFixesFor(root, 'ad-meta').length, 1, JSON.stringify(fixRequests(root)));
  });

  test('LAND_ADOPT_HOLDS=0 restores today — no release, no request', () => {
    const root = store();
    seed(root, { id: 'off-1', branch: 'b-off', session: null });
    const holds = holdsWithFixer();
    holds.holdJob(root, 'off-1', { reason: 'gate_failed', failing, by: 'attribution', targetTip: 'tip-a' });
    ageHold(root, 'off-1', 31 * 60_000);
    const prev = process.env.LAND_ADOPT_HOLDS;
    process.env.LAND_ADOPT_HOLDS = '0';
    try {
      assert.equal(queueHolds.isAdopted(queue.readJob(root, 'off-1'), Date.now(), process.env), false);
      assert.equal(holds.releaseQueueOwnedHolds(root, 'tip-b'), 0);
      assert.equal(queue.readJob(root, 'off-1').hold.reason, 'gate_failed');
    } finally {
      if (prev === undefined) delete process.env.LAND_ADOPT_HOLDS;
      else process.env.LAND_ADOPT_HOLDS = prev;
    }
  });
});

// --- (landing-queue follow-up): the queue ADOPTS an escalated CONFLICT
// hold ---------------------------------------------------------------------------------------------
//
// THE CONTRACT. A `conflict` hold is unlike a `gate_failed` one: a target move alone does not make it
// stale, so it cannot be released on a tip change — the conflict has to be RE-DECIDED. The census
// found 4 such holds sitting 8.6-11.6 h with `escalate.why` = `submitter_absent`/`submitter_not_local`,
// i.e. nobody was ever going to act. So an escalated conflict hold past `LAND_ADOPT_HOLD_MS` (the SAME
// switch and bound as the earlier fix, no new knob) is ADOPTED, and on the queue tick the queue re-merges the job's
// tip against the CURRENT target tip with the runner's own `git.mergeTree`:
//   * CLEAN  -> the conflict is gone: release the hold (`how: 'conflict_adopted_retip'`, a metric row,
//               a `holdHistory` entry) and the job is requeued in place;
//   * CONFLICT -> FAIL LOUDLY: terminal `failed` / reason `conflict_unresolvable`, the paths on the
//               record, a metric row — never left idle, never silently dropped, never force-resolved.
//
// These cases use REAL temp git repos (the merge oracle is git itself); the spawn lives in
// tests/helpers/git-repo-fixture.js, so this file stays unit-tier.

const repos = repoFixture.makeRepoTracker();
after(() => repos.cleanup());

function metricsRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

// A repo whose `feature` tip merges CLEANLY onto `main` (the two sides touched unrelated files).
function cleanMergeRepo() {
  const repo = repos.make({ branch: 'main' });
  const g = repo.git;
  g('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo.dir, 'feature.txt'), 'feature\n');
  g('add', 'feature.txt');
  g('commit', '-q', '-m', 'feature work');
  const featureTip = g('rev-parse', 'HEAD').trim();
  g('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo.dir, 'main.txt'), 'main\n');
  g('add', 'main.txt');
  g('commit', '-q', '-m', 'main moves');
  return { dir: repo.dir, featureTip, mainTip: g('rev-parse', 'HEAD').trim() };
}

// A repo whose `feature` tip CONFLICTS onto `main` (both sides rewrote `shared.txt` from one base).
function conflictingRepo() {
  const repo = repos.make({ branch: 'main' });
  const g = repo.git;
  fs.writeFileSync(path.join(repo.dir, 'shared.txt'), 'base\n');
  g('add', 'shared.txt');
  g('commit', '-q', '-m', 'shared base');
  g('checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(repo.dir, 'shared.txt'), 'feature side\n');
  g('add', 'shared.txt');
  g('commit', '-q', '-m', 'feature edits');
  const featureTip = g('rev-parse', 'HEAD').trim();
  g('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo.dir, 'shared.txt'), 'main side\n');
  g('add', 'shared.txt');
  g('commit', '-q', '-m', 'main edits');
  return { dir: repo.dir, featureTip, mainTip: g('rev-parse', 'HEAD').trim() };
}

// A job whose checkout is the real repo, submitted from ANOTHER box — the `submitter_not_local`
// escalation a conflict hold gets when its submitter cannot act on this machine.
function seedRemoteConflictJob(root, { id, branch, tip, dir }) {
  return seed(root, {
    id, branch, tip, session: 'session-remote',
    extra: {
      repo: path.join(dir, '.git'),
      submittedBy: { session: 'session-remote', pid: process.pid, cwd: dir },
      forwarded: { from: 'other-box', session: 'session-remote' },
    },
  });
}

// Backdate a CONFLICT hold's own age clock (`hold.firstSince`, the field `conflictFirstSince`
// reads first), so the `LAND_ADOPT_HOLD_MS` bound is met without waiting.
function ageConflictHold(root, id, ms) {
  const job = queue.readJob(root, id);
  assert.ok(job && job.hold && job.hold.reason === 'conflict', `job ${id} must carry a conflict hold to age it`);
  const at = new Date(Date.now() - ms).toISOString();
  job.hold = { ...job.hold, since: at, firstSince: at };
  if (job.conflictSince) job.conflictSince = { ...job.conflictSince, at };
  queue.writeJob(root, job);
  return queue.readJob(root, id);
}

describe('an adopted conflict hold is re-merged — released when clean, failed when not', () => {
  test('aged escalated conflict hold, tip now merges clean -> released as conflict_adopted_retip', () => {
    const root = store();
    const { dir, featureTip, mainTip } = cleanMergeRepo();
    seedRemoteConflictJob(root, { id: 'cf-clean', branch: 'feature', tip: featureTip, dir });
    const holds = holdsWithFixer();

    const held = holds.holdJob(root, 'cf-clean', { reason: 'conflict', paths: ['shared.txt'] });
    assert.equal(held.hold.reason, 'conflict');
    assert.equal(held.hold.escalate.why, 'submitter_not_local', 'a forwarded job escalates as not-local');

    // The pure predicate: young is not adopted, aged is — and the same escalate reason as the gate_failed rule.
    assert.equal(queueHolds.isConflictAdopted(queue.readJob(root, 'cf-clean'), Date.now()), false, 'young -> not adopted');
    ageConflictHold(root, 'cf-clean', 31 * 60_000);
    assert.equal(queueHolds.isConflictAdopted(queue.readJob(root, 'cf-clean'), Date.now()), true, 'aged -> adopted');

    holds.releaseQueueOwnedHoldsLocked(root, mainTip);

    const released = queue.readJob(root, 'cf-clean');
    assert.equal(released.hold, undefined, 'the hold is released');
    assert.equal(released.state, 'queued', 'released, not killed — it keeps its place on main');
    const hist = released.holdHistory[released.holdHistory.length - 1];
    assert.equal(hist.how, 'conflict_adopted_retip');
    assert.equal(hist.reason, 'conflict');

    const rows = metricsRows(root).filter((row) => row.jobId === 'cf-clean' && row.reason === 'conflict_adopted_retip');
    assert.equal(rows.length, 1, JSON.stringify(metricsRows(root)));
    assert.equal(rows[0].targetTip, mainTip, 'the row names the tip it was re-merged against');
  });

  test('aged escalated conflict hold, tip still conflicts -> failed with conflict_unresolvable', () => {
    const root = store();
    const { dir, featureTip, mainTip } = conflictingRepo();
    seedRemoteConflictJob(root, { id: 'cf-bad', branch: 'feature', tip: featureTip, dir });
    const holds = holdsWithFixer();

    const held = holds.holdJob(root, 'cf-bad', { reason: 'conflict', paths: ['shared.txt'] });
    assert.equal(held.hold.escalate.why, 'submitter_not_local');
    ageConflictHold(root, 'cf-bad', 31 * 60_000);

    holds.releaseQueueOwnedHoldsLocked(root, mainTip);

    const failed = queue.readJob(root, 'cf-bad');
    assert.equal(failed.state, 'failed', 'a real conflict is terminal, not held');
    assert.equal(failed.reason, 'conflict_unresolvable');
    assert.equal(queueHolds.isHeld(failed), false, 'never left idle as a hold');
    assert.equal(queue.readJob(root, 'cf-bad').state, 'failed', 'and the terminal state is what is on disk');
    assert.ok((failed.conflictPaths || []).includes('shared.txt'), JSON.stringify(failed.conflictPaths));
    assert.equal(queue.readQueue(root).order.includes('cf-bad'), false, 'the terminal writer dropped it from the queue');

    const rows = metricsRows(root).filter((row) => row.jobId === 'cf-bad' && row.reason === 'conflict_unresolvable');
    assert.equal(rows.length, 1, JSON.stringify(metricsRows(root)));
    assert.ok((rows[0].paths || []).includes('shared.txt'));
  });

  test('young, non-escalated, or switched-off conflict holds are left exactly as they are', () => {
    const root = store();
    const { dir, featureTip, mainTip } = cleanMergeRepo();
    // (1) YOUNG — an adoption candidate in every way but its age.
    seedRemoteConflictJob(root, { id: 'cf-young', branch: 'feature', tip: featureTip, dir });
    // (2) NOT ESCALATED — a local, present submitter (no `escalate`, so never adopted).
    seed(root, {
      id: 'cf-local', branch: 'feature', tip: featureTip, session: 'session-local',
      extra: { repo: path.join(dir, '.git'), submittedBy: { session: 'session-local', pid: process.pid, cwd: dir } },
    });
    // (3) OFF — an aged escalated hold, but adoption is switched off for the sweep.
    seedRemoteConflictJob(root, { id: 'cf-off', branch: 'feature', tip: featureTip, dir });
    const holds = holdsWithFixer();

    assert.equal(holds.holdJob(root, 'cf-young', { reason: 'conflict', paths: [] }).hold.escalate.why, 'submitter_not_local');
    assert.equal(holds.holdJob(root, 'cf-local', { reason: 'conflict', paths: [] }).hold.escalate, undefined, 'a local notice, not an escalation');
    holds.holdJob(root, 'cf-off', { reason: 'conflict', paths: [] });
    ageConflictHold(root, 'cf-off', 31 * 60_000);
    assert.equal(queueHolds.isConflictAdopted(queue.readJob(root, 'cf-off'), Date.now()), true, 'aged + escalated IS adopted in the predicate');

    const prev = process.env.LAND_ADOPT_HOLDS;
    process.env.LAND_ADOPT_HOLDS = '0';
    try {
      holds.releaseQueueOwnedHoldsLocked(root, mainTip);
    } finally {
      if (prev === undefined) delete process.env.LAND_ADOPT_HOLDS;
      else process.env.LAND_ADOPT_HOLDS = prev;
    }

    assert.equal(queue.readJob(root, 'cf-young').hold.reason, 'conflict', 'young -> untouched');
    assert.equal(queue.readJob(root, 'cf-local').hold.reason, 'conflict', 'not escalated -> untouched');
    assert.equal(queue.readJob(root, 'cf-off').hold.reason, 'conflict', 'adoption off -> untouched');
  });
});
