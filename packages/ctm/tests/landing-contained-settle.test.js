'use strict';
// Acceptance: the runner
// settles drawn jobs whose tip the target already contains.
//
// PURE UNIT TEST: no child_process, no git spawns, no repository. `settleContainedJobs` takes its
// inclusion reader AND its two terminal writes by injection, so every branch below is a plain
// function call; the one test that runs the REAL queue writers does so against a scratch directory
// under os.tmpdir() (never against the repository).
//
// The call site in `lib/landing/batch-runner.js` (`runTrain` -> `settleContainedMembers`) is NOT
// covered here: covering it needs a real repository whose tips are real commits (a git spawn), and a
// unit-tier file may not spawn (tools/tier-placement-lint.js). Its caller half is reported as
// uncovered evidence in the worker report rather than faked with a stub that proves nothing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const containedSettle = require('../lib/landing/contained-settle');
const progress = require('../lib/landing/execution-progress');
const queue = require('../lib/landing/queue');
const eta = require('../lib/landing/eta');
const state = require('../lib/landing/state');

const ROOT = '/tmp/landing-contained-settle-fixture';

// Two drawn jobs, as `takeNextBatch` hands them to the train: `tip` is the only field the inclusion
// question reads.
const J1 = { id: 'j1', branch: 'b1', tip: 'tip-1', state: 'in_progress' };
const J2 = { id: 'j2', branch: 'b2', tip: 'tip-2', state: 'in_progress' };

// The reader the module is given in production: `inspectInclusion` over a git probe. Here the probe
// is a plain function, so which tips are contained is a fixture, not a repository.
function readerFor(containedTips) {
  return (jobs, targetOid) => progress.inspectInclusion(jobs, targetOid, (tip) => containedTips.includes(tip));
}

// The two terminal writes, recorded instead of performed.
function recorder() {
  const finished = [];
  const metrics = [];
  return {
    finished,
    metrics,
    finishJob: (root, id, patch, metric) => { finished.push({ root, id, patch, metric }); return { id, ...patch }; },
    appendMetric: (root, entry) => { metrics.push({ root, ...entry }); },
  };
}

test('J1 is contained and settles landed with the landedBy, J2 stays for the train', () => {
  const seen = recorder();
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [J1, J2], inspect: readerFor(['tip-1']), finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  // The returned halves: exactly the not-proven job comes back, in its drawn order.
  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j2']);
  assert.strictEqual(result.remaining[0], J2, 'the drawn record rides through untouched');
  assert.deepStrictEqual(result.settled.map((job) => job.id), ['j1']);

  // One terminal write for J1, with exact `landedBy` and no verdict (being
  // contained in the target is NOT a PASS).
  assert.strictEqual(seen.finished.length, 1, JSON.stringify(seen.finished));
  assert.strictEqual(seen.finished[0].root, ROOT);
  assert.strictEqual(seen.finished[0].id, 'j1');
  assert.deepStrictEqual(seen.finished[0].patch.landedBy, { kind: 'already_in_target', proof: 'ancestor-proven' });
  assert.strictEqual(seen.finished[0].patch.state, 'landed');
  assert.strictEqual(seen.finished[0].patch.reason, null);
  assert.ok(!('verdict' in seen.finished[0].patch), 'no verdict is written for a job no gate judged');
  assert.match(seen.finished[0].patch.timestamps.landed, /^\d{4}-\d{2}-\d{2}T/);

  // Exactly one metrics row, and it is the settlement event.
  assert.deepStrictEqual(seen.metrics, [{ root: ROOT, event: 'settled_already_in_target', jobId: 'j1' }]);
});

test('the real queue writers record the landing and the event row on disk', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contained-settle-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  state.ensureDirs(root);
  queue.enqueue(root, { ...J1, title: 'b1: fixture', submittedBy: { session: null, pid: process.pid, cwd: '/' }, timestamps: { queued: queue.nowIso(), started: queue.nowIso() } });
  queue.enqueue(root, { ...J2, title: 'b2: fixture', submittedBy: { session: null, pid: process.pid, cwd: '/' }, timestamps: { queued: queue.nowIso(), started: queue.nowIso() } });

  const result = containedSettle.settleContainedJobs({
    root, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: queue.peekRunnable(root, {}).map((id) => queue.readJob(root, id)),
    inspect: readerFor(['tip-1']),
  });

  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j2'], 'J2 is still queued for the train');
  assert.deepStrictEqual(queue.peekRunnable(root, {}), ['j2'], 'the queue order keeps exactly the un-landed job');

  const landed = queue.readJob(root, 'j1');
  assert.strictEqual(landed.state, 'landed');
  assert.deepStrictEqual(landed.landedBy, { kind: 'already_in_target', proof: 'ancestor-proven' });
  assert.match(landed.timestamps.landed, /^\d{4}-\d{2}-\d{2}T/);

  const rows = metricRows(root);
  const settleRows = rows.filter((row) => row.event === 'settled_already_in_target');
  assert.deepStrictEqual(settleRows.map((row) => row.jobId), ['j1'], JSON.stringify(rows));
  // The transition row the queue's own `finishJob` writes rides beside it, and the ETA reader
  // (lib/landing/eta.js, one sample per train) skips the event row rather than sampling it as a
  // train (no `gateSeconds`, no `to`).
  const transition = rows.filter((row) => row.jobId === 'j1' && row.to === 'landed');
  assert.strictEqual(transition.length, 1, JSON.stringify(rows));
  assert.deepStrictEqual(eta.recentTrainSeconds(root), [], 'the event row is not a train sample');
});

test('every drawn job contained → nothing remains (there is no train to build)', () => {
  const seen = recorder();
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [J1, J2], inspect: readerFor(['tip-1', 'tip-2']), finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  assert.deepStrictEqual(result.remaining, []);
  assert.deepStrictEqual(result.settled.map((job) => job.id), ['j1', 'j2']);
  assert.deepStrictEqual(seen.metrics.map((row) => row.jobId), ['j1', 'j2'], 'one row per settlement');
});

test('a reader that throws for a job reports it and never settles on the unread evidence', () => {
  const seen = recorder();
  const reported = [];
  const saved = console.error;
  console.error = (...args) => { reported.push(args.join(' ')); };
  test.after(() => { console.error = saved; });

  const reader = (jobs) => {
    if (jobs[0].id === 'j1') throw new Error('probe exploded');
    return progress.inspectInclusion(jobs, 'main-tip', () => true);
  };
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [J1, J2], inspect: reader, finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  console.error = saved;
  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j1'], 'the unread job stays for the train');
  assert.deepStrictEqual(result.settled.map((job) => job.id), ['j2'], 'the readable job is still settled');
  assert.strictEqual(reported.length, 1, JSON.stringify(reported));
  assert.match(reported[0], /j1/, 'the report names the job');
  assert.match(reported[0], /probe exploded/, 'the report carries the error');
  assert.deepStrictEqual(seen.finished.map((row) => row.id), ['j2'], 'j1 is never finished on evidence nobody read');
});

test('a probe error inside the real reader is unread evidence too — the job stays', () => {
  const seen = recorder();
  const reader = (jobs, targetOid) => progress.inspectInclusion(jobs, targetOid, () => {
    throw Object.assign(new Error('git exploded'), { code: 'git_failed' });
  });
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [J1], inspect: reader, finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j1']);
  assert.deepStrictEqual(result.settled, []);
  assert.deepStrictEqual(seen.finished, []);
  assert.deepStrictEqual(seen.metrics, []);
});

test('an unresolved target tip settles nothing — no inclusion claim can be made', () => {
  const seen = recorder();
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: null,
    jobs: [J1, J2], inspect: readerFor(['tip-1', 'tip-2']), finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j1', 'j2']);
  assert.deepStrictEqual(result.settled, []);
  assert.deepStrictEqual(seen.finished, []);
  assert.deepStrictEqual(seen.metrics, []);
});

test('a publish job (`kind: \'sync\'`) is never settled on ancestry — its work is the push', () => {
  const seen = recorder();
  const publish = { id: 'sync-1', kind: 'sync', branch: 'origin/main', tip: 'tip-1', state: 'in_progress' };
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [publish, J1], inspect: readerFor(['tip-1']), finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });

  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['sync-1'], 'the publish job still needs its train');
  assert.deepStrictEqual(result.settled.map((job) => job.id), ['j1'], 'the lane job with the same tip is settled');
  assert.deepStrictEqual(seen.finished.map((row) => row.id), ['j1']);
  assert.deepStrictEqual(seen.metrics, [{ root: ROOT, event: 'settled_already_in_target', jobId: 'j1' }]);
});

test('a job with no tip is never settled, and an empty draw is a no-op', () => {
  const seen = recorder();
  const result = containedSettle.settleContainedJobs({
    root: ROOT, cwd: '/repo', target: 'main', targetTip: 'main-tip',
    jobs: [{ id: 'j3', branch: 'b3', tip: null }], inspect: readerFor([]), finishJob: seen.finishJob, appendMetric: seen.appendMetric,
  });
  assert.deepStrictEqual(result.remaining.map((job) => job.id), ['j3']);
  assert.deepStrictEqual(result.settled, []);

  const empty = containedSettle.settleContainedJobs({ root: ROOT, targetTip: 'main-tip', jobs: [] });
  assert.deepStrictEqual(empty, { remaining: [], settled: [] });
});

function metricRows(root) {
  const dir = path.join(root, 'metrics');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const rows = [];
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(line));
  }
  return rows;
}


test('configure preserves one dependency getter read and the same callback receiver across extracted reconcile helpers', () => {
  const batchRunner = require('../lib/landing/batch-runner');
  const reconcile = require('../lib/landing/batch-reconcile');
  let getterReads = 0, parentReceiver, childReceiver;
  const barrier = new Error('stop before any repository or Git access');
  const next = {
    get branchRef() {
      getterReads += 1;
      return function branchRef() { parentReceiver = this; throw barrier; };
    },
    submitterWorkdir() { childReceiver = this; throw barrier; },
  };
  batchRunner.configure(next);
  assert.equal(getterReads, 1, 'configure reads each supplied dependency once');
  const observe = () => {
    assert.equal(batchRunner.fastPathApplies({}, '/unused', { target: 'main' }, { tip: 'unused' }), false);
    assert.throws(() => reconcile.settleContainedMembers({}, [{}]), error => error === barrier);
    assert.ok(parentReceiver);
    assert.strictEqual(childReceiver, parentReceiver, 'both paths call through the same dependency object');
  };
  try {
    observe();
    batchRunner.configure({ fixtureGeneration: 'next' });
    observe();
    assert.equal(getterReads, 1, 'partial updates retain already-read dependency values');
  } finally {
    batchRunner.configure({ branchRef: undefined, submitterWorkdir: undefined, fixtureGeneration: undefined });
  }
});
