'use strict';
// Acceptance: a `blocked` job is terminal for the RUNNER but retirable by three recorded
// transitions, and `land status --json` is bounded.
//
// PURE-ish UNIT TEST: no child_process, no repository, no gate. Every case runs against a scratch
// landing store under os.tmpdir() (NEVER the live `.git/landing`), and the ancestry probe the sweep
// uses is injected, so it is a plain function call. The CLI halves (the exit code, the
// `land status --json | wc -c`) are driven through `bin/land.js` in
// tests-integration/landing-queue.test.js — a unit-tier file may not spawn.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const containedSettle = require('../lib/landing/contained-settle');
const eta = require('../lib/landing/eta');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

// --- the scratch store -------------------------------------------------------------------------

function mkRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const roots = [];
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function store(prefix = 'landing-retire-') {
  const root = mkRoot(prefix);
  roots.push(root);
  state.ensureDirs(root);
  return root;
}

// One job on disk, in the state the case needs. `finishJob` is the queue's own terminal write, so
// the fixture is exactly what a runner would have left behind.
function seed(root, { id, branch, tip, state: jobState = 'queued', verdict = null, kind = null, extra = {} }) {
  const job = {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: `${branch}: fixture`,
    kind,
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict,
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

function rows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

// Transition 2: `land cancel <blocked>` ------------------------------------------

test('retireJob(operator) moves a blocked job to canceled and leaves its verdict alone', () => {
  const root = store();
  const original = { state: 'FAIL', reason: 'sentinel' };
  seed(root, { id: 'b-1', branch: 'main', tip: 'a'.repeat(40), state: 'blocked', verdict: original });
  const actor = { session: null, pid: 4242, cwd: '/repo' };

  const next = queue.retireJob(root, 'b-1', { kind: 'operator', actor });

  assert.equal(next.state, 'canceled');
  assert.equal(next.retiredBy.kind, 'operator', 'the operator transition names itself');
  assert.equal(next.retiredBy.jobId, null, 'no job superseded this one');
  assert.equal(next.retiredBy.priorState, 'blocked');
  assert.deepEqual(next.retiredBy.actor, actor);
  assert.match(next.retiredBy.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(next.verdict, original, 'retiring judges nothing — the verdict is untouched');
  assert.match(next.timestamps.canceled, /^\d{4}-\d{2}-\d{2}T/);

  // The record is on disk and the job file still EXISTS (retirement is a transition, never a delete).
  const onDisk = queue.readJob(root, 'b-1');
  assert.deepEqual(onDisk, next);
  assert.ok(fs.existsSync(queue.jobFile(root, 'b-1')), 'no job file is ever deleted');
  assert.deepEqual(queue.readQueue(root).order, [], 'the retired job left the queue');

  const event = rows(root).filter((row) => row.event === 'job_retired');
  assert.equal(event.length, 1, JSON.stringify(rows(root)));
  assert.equal(event[0].jobId, 'b-1');
  assert.equal(event[0].kind, 'operator');
  assert.deepEqual(eta.recentTrainSeconds(root), [], 'the event row is not a train sample');
});

test('retireJob refuses every other state with job_terminal, and never mutates it', () => {
  const root = store();
  for (const [id, jobState] of [['l-1', 'landed'], ['f-1', 'failed'], ['c-1', 'canceled']]) {
    seed(root, { id, branch: 'main', tip: 'b'.repeat(40), state: jobState, verdict: 'PASS' });
    assert.throws(
      () => queue.retireJob(root, id, { kind: 'operator', actor: null }),
      (error) => error.code === 'job_terminal' && /already/.test(error.message),
      `${jobState} must stay non-retirable`,
    );
    assert.deepEqual(queue.readJob(root, id), {
      ...queue.readJob(root, id), state: jobState, verdict: 'PASS',
    });
    assert.equal(queue.readJob(root, id).retiredBy, undefined, 'a refused retire writes nothing');
  }
  // A job still in flight is not retirable either: retirement is about a TERMINAL blocked record.
  seed(root, { id: 'q-1', branch: 'main', tip: 'c'.repeat(40), state: 'queued' });
  assert.throws(() => queue.retireJob(root, 'q-1', { kind: 'operator' }), (error) => error.code === 'job_terminal');
  // …and an unknown id is job_not_found, exactly as every other queue verb reports it.
  assert.throws(() => queue.retireJob(root, 'nope', { kind: 'operator' }), (error) => error.code === 'job_not_found');
  // The kind is a closed enum: a caller cannot invent a retirement reason.
  seed(root, { id: 'b-9', branch: 'main', tip: 'd'.repeat(40), state: 'blocked' });
  assert.throws(() => queue.retireJob(root, 'b-9', { kind: 'whatever' }), (error) => error.code === 'retire_kind_invalid');
  assert.equal(queue.readJob(root, 'b-9').state, 'blocked');
});

test('the retirable set is exactly `blocked`, and `blocked` stays terminal for the runner', () => {
  const root = store();
  seed(root, { id: 'b-1', branch: 'main', tip: 'a'.repeat(40), state: 'blocked' });
  seed(root, { id: 'q-1', branch: 'main', tip: 'b'.repeat(40), state: 'queued' });

  assert.deepEqual([...queue.RETIRABLE_STATES], ['blocked']);
  assert.ok(queue.TERMINAL_STATES.includes('blocked'), 'the runner must still treat blocked as terminal');
  assert.equal(queue.isTerminal({ state: 'blocked' }), true);
  assert.equal(queue.isActive({ state: 'blocked' }), false);
  // The runner's pick rule reads the queue ORDER, and a blocked job is not in it — retiring one
  // cannot put it back either, because `retireJob` only ever writes a terminal state.
  assert.deepEqual(queue.readQueue(root).order, ['q-1']);
  assert.deepEqual(queue.peekRunnable(root, {}), ['q-1'], 'the runner never sees a blocked job');
  assert.equal(queue.takeNextJob(root, {}).id, 'q-1');
});

// Transition 1: the reconcile sweep ----------------------------------------------

test('the sweep settles only ancestor-proven blocked jobs, with no verdict', () => {
  const root = store();
  seed(root, { id: 'anc', branch: 'main', tip: 'a'.repeat(40), state: 'blocked', verdict: null });
  seed(root, { id: 'not-anc', branch: 'main', tip: 'b'.repeat(40), state: 'blocked', verdict: null });
  // A publish job is never settled on ancestry: its work is the PUSH, not the commit content.
  seed(root, { id: 'pub', branch: 'landing/origin-main', tip: 'a'.repeat(40), state: 'blocked', kind: 'sync' });
  // A landed job is not a candidate at all.
  seed(root, { id: 'done', branch: 'main', tip: 'a'.repeat(40), state: 'landed', verdict: 'PASS' });

  const ancestors = new Set(['a'.repeat(40)]);
  const result = containedSettle.settleContainedBlockedJobs({
    root,
    target: 'main',
    targetTip: 'main-tip',
    isAncestor: (tip) => ancestors.has(tip),
  });

  assert.deepEqual(result.settled, ['anc']);
  assert.equal(result.scanned, 2, 'the publish job is not even scanned');

  const landed = queue.readJob(root, 'anc');
  assert.equal(landed.state, 'landed');
  assert.equal(landed.reason, null);
  assert.deepEqual(landed.landedBy, { kind: 'already_in_target', proof: 'ancestor-proven', priorState: 'blocked' });
  assert.equal(landed.verdict, null, 'contained in the target is NOT a PASS — no verdict is written');
  assert.match(landed.timestamps.landed, /^\d{4}-\d{2}-\d{2}T/);

  assert.equal(queue.readJob(root, 'not-anc').state, 'blocked', 'an unproven job stays blocked');
  assert.equal(queue.readJob(root, 'pub').state, 'blocked', 'a publish job is never settled on ancestry');
  assert.equal(queue.readJob(root, 'done').state, 'landed');
  assert.equal(queue.readJob(root, 'done').landedBy, undefined);

  const event = rows(root).filter((row) => row.event === 'settled_already_in_target');
  assert.deepEqual(event.map((row) => row.jobId), ['anc']);
  assert.equal(event[0].priorState, 'blocked');

  // Idempotent: a second sweep finds nothing left to settle.
  const again = containedSettle.settleContainedBlockedJobs({
    root, target: 'main', targetTip: 'main-tip', isAncestor: (tip) => ancestors.has(tip),
  });
  assert.deepEqual(again.settled, []);
});

test('unreadable evidence never settles — a throwing or unavailable probe leaves the job blocked', () => {
  const root = store();
  seed(root, { id: 'b-1', branch: 'main', tip: 'a'.repeat(40), state: 'blocked' });

  const throwing = containedSettle.settleContainedBlockedJobs({
    root, target: 'main', targetTip: 'main-tip',
    isAncestor: () => { throw new Error('probe exploded'); },
  });
  assert.deepEqual(throwing.settled, []);
  assert.equal(queue.readJob(root, 'b-1').state, 'blocked');

  // No probe and no reader at all is "nothing is proven", not "everything is contained".
  assert.deepEqual(containedSettle.settleContainedBlockedJobs({ root, target: 'main', targetTip: 'main-tip' }).settled, []);
  // A target tip that never resolved makes no ancestry claim either.
  assert.deepEqual(
    containedSettle.settleContainedBlockedJobs({ root, target: 'main', targetTip: null, isAncestor: () => true }).settled,
    [],
  );
  assert.equal(queue.readJob(root, 'b-1').state, 'blocked');
});

test('the scan is bounded by `limit`, so one call cannot do unbounded git work', () => {
  const root = store();
  for (let index = 0; index < 7; index += 1) {
    seed(root, { id: `b-${index}`, branch: 'main', tip: `${index}`.padStart(40, 'a'), state: 'blocked' });
  }
  const result = containedSettle.settleContainedBlockedJobs({
    root, target: 'main', targetTip: 'main-tip', limit: 3, isAncestor: () => false,
  });
  assert.equal(result.scanned, 3, 'exactly `limit` blocked jobs are probed per call');
  assert.deepEqual(result.settled, []);
});

// Transition 3: superseded by a newer job for the same branch --------------------

test('a newer job for branch B retires B’s earlier blocked jobs and nothing else', () => {
  const root = store();
  seed(root, { id: 'b-old-1', branch: 'b', tip: 'a'.repeat(40), state: 'blocked', verdict: null });
  seed(root, { id: 'b-old-2', branch: 'b', tip: 'b'.repeat(40), state: 'blocked', verdict: 'FAIL' });
  seed(root, { id: 'other', branch: 'c', tip: 'c'.repeat(40), state: 'blocked', verdict: null });
  seed(root, { id: 'b-queued', branch: 'b', tip: 'd'.repeat(40), state: 'queued' });

  const retired = queue.retireSupersededForBranch(root, 'b', { jobId: 'b-new', actor: { pid: 7 } });

  assert.deepEqual(retired.map((job) => job.id).sort(), ['b-old-1', 'b-old-2']);
  for (const id of ['b-old-1', 'b-old-2']) {
    const job = queue.readJob(root, id);
    assert.equal(job.state, 'canceled');
    assert.equal(job.retiredBy.kind, 'superseded');
    assert.equal(job.retiredBy.jobId, 'b-new', 'the record names the job that superseded it');
    assert.equal(job.retiredBy.priorState, 'blocked');
  }
  assert.deepEqual(queue.readJob(root, 'b-old-2').verdict, 'FAIL', 'the verdict survives the retirement');
  assert.equal(queue.readJob(root, 'other').state, 'blocked', 'another branch’s blocked job is untouched');
  assert.equal(queue.readJob(root, 'b-queued').state, 'queued', 'an active job is not retired');
  assert.deepEqual(queue.readQueue(root).order, ['b-queued']);

  const event = rows(root).filter((row) => row.event === 'job_retired');
  assert.deepEqual(event.map((row) => row.jobId).sort(), ['b-old-1', 'b-old-2']);
  assert.ok(event.every((row) => row.kind === 'superseded' && row.supersededBy === 'b-new'));
});

test('the sync claim path retires the branch’s prior blocked job under its own hold', () => {
  const root = store();
  const common = fs.realpathSync(path.dirname(root));
  seed(root, {
    id: 'blocked-sync',
    branch: 'landing/origin-main',
    tip: 'e'.repeat(40),
    state: 'blocked',
    kind: 'sync',
    extra: { repo: common, syncAttempt: 1 },
  });

  const tip = 'f'.repeat(40);
  const candidate = {
    contract: state.CONTRACT,
    id: 'sync-new',
    kind: 'sync',
    syncAttempt: 2,
    repo: common,
    branch: 'landing/origin-main',
    tip,
    title: 'origin/main sync (attempt 2)',
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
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
  };
  const identity = {
    common,
    target: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    tip,
    syncAttempt: 2,
    policyDigest: 'a'.repeat(64),
  };

  const claimed = queue.claimSyncJob(root, candidate, identity);
  assert.equal(claimed.created, true, 'a fresh sync job is created');
  assert.equal(claimed.jobId, 'sync-new');
  assert.equal(queue.readJob(root, 'blocked-sync').state, 'canceled');
  assert.equal(queue.readJob(root, 'blocked-sync').retiredBy.kind, 'superseded');
  assert.equal(queue.readJob(root, 'blocked-sync').retiredBy.jobId, 'sync-new');
});

// The bounded `land status` window ---------------------------

test('statusJobs lists active jobs plus the last 24 h, and never a retired or settled job', () => {
  const now = Date.parse('2026-11-10T12:00:00.000Z');
  const at = (ms) => new Date(now - ms).toISOString();
  const HOUR = 60 * 60 * 1000;
  const jobs = [
    { id: 'a1', state: 'queued', timestamps: { queued: at(200 * HOUR) } },
    { id: 'a2', state: 'in_progress', timestamps: { queued: at(1 * HOUR) } },
    { id: 't-fresh', state: 'landed', timestamps: { landed: at(2 * HOUR) } },
    { id: 't-old', state: 'landed', timestamps: { landed: at(30 * HOUR) } },
    { id: 't-failed', state: 'failed', timestamps: { gated: at(3 * HOUR) } },
    { id: 't-blocked', state: 'blocked', timestamps: { gated: at(4 * HOUR) } },
    // Retired by an operator / by a newer job: history, never news, however fresh.
    { id: 'r-op', state: 'canceled', timestamps: { canceled: at(1 * HOUR) }, retiredBy: { kind: 'operator' } },
    { id: 'r-sup', state: 'canceled', timestamps: { canceled: at(1 * HOUR) }, retiredBy: { kind: 'superseded', jobId: 'x' } },
    // Settled by the reconcile sweep: `landed`, but not a landing anybody performed.
    { id: 'r-settled', state: 'landed', timestamps: { landed: at(1 * HOUR) }, landedBy: { kind: 'already_in_target', priorState: 'blocked' } },
    // A QUEUED job settled already_in_target by the ordinary contained-settle is still news to its lead.
    { id: 't-queued-settled', state: 'landed', timestamps: { landed: at(1 * HOUR) }, landedBy: { kind: 'already_in_target', priorState: 'queued' } },
    // A terminal job whose final transition cannot be dated is not news either.
    { id: 't-undated', state: 'landed', timestamps: {} },
  ];

  const shown = queue.statusJobs(jobs, { now }).map((job) => job.id);
  assert.deepEqual(shown, ['a1', 'a2', 't-fresh', 't-failed', 't-blocked', 't-queued-settled']);

  // The cap is a hard bound, and it keeps the NEWEST rows (arrival order, tail).
  const many = Array.from({ length: 400 }, (_, index) => ({
    id: `j-${String(index).padStart(3, '0')}`, state: 'landed', timestamps: { landed: at(1 * HOUR) },
  }));
  const capped = queue.statusJobs(many, { now });
  assert.equal(capped.length, 50);
  assert.equal(capped[capped.length - 1].id, 'j-399', 'the newest arrive last and survive the cap');

  // PURE: the same records in, the same rows out — nothing here reads a file or a clock of its own.
  assert.deepEqual(queue.statusJobs(jobs, { now }).map((job) => job.id), shown);
});

test('a 400-job store serializes its status window well under the 32 KB bound', () => {
  const root = store('landing-status-size-');
  const HOUR = 60 * 60 * 1000;
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  for (let index = 0; index < 400; index += 1) {
    // The shape a real store has after a target move: a long tail of old terminal residue (blocked
    // records from before the fix, landed records from landed trains) plus a handful of live jobs.
    const old = index < 396;
    const id = queue.newJobId(Date.now() - (500 - index) * 1000);
    const job = {
      contract: state.CONTRACT,
      id,
      repo: path.join(root, '..'),
      branch: index % 3 === 0 ? 'landing/origin-main' : `branch-${index}`,
      tip: String(index).padStart(40, '0'),
      title: `branch-${index}: add file ${index}`,
      submittedBy: { session: 's', pid: 1, cwd: '/' },
      state: index >= 396 ? 'queued' : (index % 2 ? 'blocked' : 'landed'),
      reason: null,
      priority: 'normal',
      priorityHistory: [],
      preemptions: 0,
      base: null,
      train: null,
      tree: null,
      verdict: index % 2 ? null : 'PASS',
      conflictPaths: [],
      conflictPreview: null,
      overlapWithTarget: [],
      policySource: 'refs/heads/main',
      runnerPid: null,
      timestamps: { queued: at(old ? 40 * HOUR : 1 * HOUR), landed: at(old ? 40 * HOUR : 1 * HOUR) },
      gateLog: null,
    };
    fs.writeFileSync(path.join(queue.jobsDir(root), `${id}.json`), JSON.stringify(job));
  }

  const window = queue.statusJobs(queue.listJobs(root));
  assert.equal(window.length, 4, 'only the four live jobs survive the 24 h window');
  const serialized = JSON.stringify(window.map((job) => queue.jobSummary(job)));
  assert.ok(
    Buffer.byteLength(serialized) <= 32768,
    `jobs[] serialized to ${Buffer.byteLength(serialized)} bytes, over the 32768-byte bound`,
  );
});
