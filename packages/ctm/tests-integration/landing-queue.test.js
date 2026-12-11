'use strict';
// Acceptance:
// the `land` CLI as a serial queue — FIFO order, `runner: 'other'`, the train
// gate, the verdict cache, regenerate-vs-block, and the two refusals.
// A second block of cases lives on its own fixture world, so the sentinel gate above is
// untouched.
//
// Everything here runs on SCRATCH repositories under os.tmpdir() with their own identity and with the
// host's global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`,
// never this repository's own suite. The cases that need real lease/process semantics
// drive `node bin/land.js` as CHILD PROCESSES and coordinate through files in a sentinel directory, so
// nothing depends on wall-clock timing except the two bounds the doc states explicitly
// ("within 1 s", "landed in < 2 s").
//
// Split (mechanical, no test changes, no assertion changes) out of one oversized
// file that was reaching the 300 s integration-tier file timeout. This file carries the
// policy/IPC cases plus the submit precheck, the post-landing sweep, the
// refresh pass, land init and the committed-policy case. Its siblings carry the gate-timeout,
// telemetry, runner-exit, base diagnosis, event-row and batch/bisection/window cases
// (tests-integration/landing-queue-runner.test.js) and the member withdraw/preempt/stop and
// retirement cases (tests-integration/landing-queue-batch.test.js).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const train = require('../lib/landing/train');
const gate = require('../lib/landing/gate');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const submit = require('../lib/landing/submit');
const ctmView = require('../lib/landing/ctm-view');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

// The scratch world, the git/env helpers, the sentinel readers, the queue-state readers and the CLI
// drivers live in tests/helpers/landing-world.js, shared with tests-integration/landing-retip.test.js
// (the re-tip cases). This file owns only its own registry, so its temp dirs and children are
// cleaned up by ITS hooks and nothing the sibling file created is touched.
const {
  LAND, SENTINEL,
  mkTmp, runOk, waitUntil, initRepo, mkWorld, mkFreshRepo, makeBranch, commitFile, addWorktree,
  sentinelPath, gateCount, gateLines, gateFields, runnerPids, releaseGates,
  landingDir, jobs, jobsByArrival, jobById, queueOrder, metricSequence, trainDirFor,
  worktreeNames, landEnv, landAsync, landSync, payloadOf, waitFor, waitTerminal,
  waitAllTerminal, waitNoRunner, advanceTarget,
  killChildren, cleanup,
} = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- -----------------------------------------------------------------------------
describe('two submitters, one runner', () => {
  test('both land in FIFO order, the second train is built on the first landing, and a non-runner submit returns runner:other in under 1 s', async () => {
    const world = mkWorld();
    const b1 = makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const b2 = makeBranch(world.repo, 'b2', { 'b.txt': 'two\n' }, 'b2: add b');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const wt2 = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');
    assert.notStrictEqual(b1, b2);

    // Hold gate 1 open, so both jobs are queued before either can be decided.
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    // The first submit starts the runner (a detached `land run`) and returns immediately with
    // `runner: 'self'`; the submit process itself is already gone, which is why every case below
    // waits on the job FILE rather than on the submit process.
    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-a' });
    assert.strictEqual(first.code, 0, first.err);
    assert.strictEqual(payloadOf(first).runner, 'self', 'a submit with no live runner starts one');
    await waitUntil(() => gateCount(world) >= 1, 60000, 'the first gate to start');

    const second = await landAsync(world, wt2, ['submit', '--json'], { CTM_SESSION_ID: 'session-b' });

    const payload = payloadOf(second);
    assert.strictEqual(payload.contract, 1);
    assert.strictEqual(payload.runner, 'other', `the second submitter must not become the runner: ${JSON.stringify(payload)}`);
    assert.strictEqual(typeof payload.position, 'number');
    // `eta_s` is null until 20 TRAINS have landed (never a guess), while the
    // train count is known immediately: job 1 is the running train, so this queued job is 1 behind.
    assert.strictEqual(payload.eta_s, null, 'fewer than 20 train samples means "unknown", never a guess');
    assert.strictEqual(payload.eta_p90_s, null);
    assert.strictEqual(payload.trains_ahead, 1);
    // No submit ever waits for the gate: both submits returned while the first gate is still held
    // (it is released only below), which is the structural proof — no wall-clock budget.
    assert.strictEqual(second.code, 0);
    assert.strictEqual(gateCount(world), 1, 'a non-runner submit must never spawn a gate');

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2);
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id} should have landed: ${JSON.stringify(job)}`);
      assert.strictEqual(job.verdict, 'PASS');
    }

    // Exactly two new first-parent commits on the target, and the second train is built on the first
    // landing — its first parent IS the first landing.
    const log = runOk(world.repo, ['log', '--first-parent', '--format=%H', `${world.base}..main`]).split('\n').filter(Boolean);
    assert.strictEqual(log.length, 2, `expected exactly two new first-parent commits, got ${JSON.stringify(log)}`);
    const gates = gateLines(world).map(gateFields);
    assert.strictEqual(gates.length, 2);
    assert.strictEqual(gates[0].base, world.base);
    assert.strictEqual(gates[1].base, log[1], 'round 2 must be built on the first landing');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), log[0]);
    assert.strictEqual(all[0].train, b1, 'the first job fast-forwards the target to its own tip');

    // FIFO: the order jobs were enqueued is the order they ran, and both are queue.json's order.
    assert.deepStrictEqual(metricSequence(world, 'in_progress'), metricSequence(world, 'queued'));
    assert.deepStrictEqual(metricSequence(world, 'queued'), all.map((job) => job.id));

    // No train worktree is left behind, and no stray registration.
    for (const job of all) assert.ok(!fs.existsSync(trainDirFor(world, job.id)), `train worktree ${job.id} should be gone`);
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-b1', 'wt-b2']);
    assert.ok(runnerPids(world).length > 0, 'the sentinel must have recorded the runner pid');
  });
});

// --- -------------------------------------------------------------------------------------
describe('target moved under the gate', () => {
  test('a target moved once is retrained once, on the moved tip, and lands', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    await waitUntil(() => gateCount(world) >= 1, 60000, 'gate 1');
    const moved = commitFile(world.repo, 'foreign-1.txt', 'foreign\n', 'foreign: advance main');
    releaseGates(world);

    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(gateCount(world), 2, 'exactly one retrain, no more');
    const gates = gateLines(world).map(gateFields);
    assert.strictEqual(gates[0].base, world.base);
    assert.strictEqual(gates[1].base, moved, 'round 2 must be built on the moved target');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);
    assert.doesNotThrow(() => runOk(world.repo, ['merge-base', '--is-ancestor', moved, 'main']),
      'the foreign commit must still be reachable from the target');
  });

  test('a target that moves past the compare-and-swap is retrained, and the foreign commit survives', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    // Nothing has the target checked out, so the landing must go through the compare-and-swap and the
    // `cas_lost` arm — not through `git merge --ff-only`.
    runOk(world.repo, ['checkout', '-q', '--detach']);
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, submit.err);
    await waitUntil(() => gateCount(world) >= 1, 60000, 'gate 1');
    const foreign = advanceTarget(world, 'foreign-1.txt', 'foreign\n', 'foreign: advance main');
    releaseGates(world);

    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.landedVia, 'cas', 'no worktree holds the target, so a compare-and-swap is used');
    assert.deepStrictEqual(job.foreignCommits, [foreign], 'the commit that landed under us is recorded');
    assert.strictEqual(gateCount(world), 2, 'the stale train was rebuilt and re-gated, not forced');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);
    assert.doesNotThrow(() => runOk(world.repo, ['merge-base', '--is-ancestor', foreign, 'main']),
      'the foreign commit must stay reachable from the target — the swap must never rewind over it');
  });

  test('landTrain refuses a stale expectedBase instead of rewinding the ref', () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    runOk(world.repo, ['checkout', '-q', '--detach']);
    const foreign = advanceTarget(world, 'foreign-1.txt', 'foreign\n', 'foreign: advance main');
    const stale = world.base;
    const trainCommit = runOk(world.repo, ['rev-parse', 'b1']).trim();

    assert.throws(
      () => train.landTrain(world.repo, 'main', trainCommit, stale),
      (error) => error && error.code === 'cas_lost' && error.current === foreign,
      'a compare-and-swap against a stale base is `cas_lost`, never a silent rewind',
    );
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), foreign, 'the target did not move');
    assert.doesNotThrow(() => runOk(world.repo, ['merge-base', '--is-ancestor', foreign, 'main']));
  });

  test('a target moved on every round blocks with target_moving after exactly 3 rounds, and is never rewound', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const submit = await landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(submit.code, 0, 'the submit itself succeeded; the JOB is what blocked');
    const foreign = [];
    for (let round = 1; round <= 3; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- rounds are strictly ordered by construction
      await waitUntil(() => gateCount(world) >= round, 60000, `gate ${round}`);
      foreign.push(commitFile(world.repo, `foreign-${round}.txt`, `foreign ${round}\n`, `foreign: advance ${round}`));
      fs.writeFileSync(sentinelPath(world, 'release-count'), `${round}\n`);
    }

    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'blocked');
    assert.strictEqual(job.reason, 'target_moving');
    assert.strictEqual(gateCount(world), 3, 'exactly three rounds, never a fourth');
    assert.deepStrictEqual(job.foreignCommits, foreign, 'the foreign commits are named');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), foreign[foreign.length - 1], 'the target is never rewound');
    assert.strictEqual(runOk(world.repo, ['rev-list', '--count', `${world.base}..main`]).trim(), '3');

    // …and the exit-code contract reports it: blocked ⇒ 1.
    const waited = waitFor(world, wt1, job.id);
    assert.strictEqual(waited.status, 1, waited.stdout);
    assert.match(waited.stdout, /blocked \(target_moving\)/);
  });
});

// --- -------------------------------------------------------------------------------------
describe('a gate that dirties its train worktree', () => {
  test('fails gate_dirtied_tree, removes the train worktree, leaves the target untouched', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    fs.writeFileSync(sentinelPath(world, 'dirty'), '');

    const result = landSync(world, wt1, ['submit', '--json']);
    assert.strictEqual(result.status, 0, `the submit itself succeeds: ${result.stderr}`);
    const job = await waitTerminal(world, payloadOf(result).jobId);
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.reason, 'gate_dirtied_tree');
    assert.strictEqual(job.verdict, 'FAIL');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'the target must not move');
    assert.ok(!fs.existsSync(trainDirFor(world, job.id)), 'the train worktree is removed');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-b1']);

    // The log records what was left behind and when the gate was
    // running. The sentinel's `dirty` world writes three strays: gate-dirt.txt, stray.txt, and git's own
    // merge-driver temporary `.merge_file_AbC123` (7 bytes, `{"x":1}`) — only the last gets content.
    const log = fs.readFileSync(path.join(landingDir(world), 'logs', `${job.id}.log`), 'utf8');
    const windowLines = log.split('\n').filter((line) => line.startsWith('[gate] window: '));
    assert.strictEqual(windowLines.length, 1, log);
    const window = JSON.parse(windowLines[0].slice('[gate] window: '.length));
    assert.ok(!Number.isNaN(Date.parse(window.startedAt)), `startedAt is an ISO time: ${windowLines[0]}`);
    assert.ok(!Number.isNaN(Date.parse(window.finishedAt)), `finishedAt is an ISO time: ${windowLines[0]}`);
    assert.ok(Date.parse(window.finishedAt) >= Date.parse(window.startedAt), 'the window is not negative');

    const records = log.split('\n')
      .filter((line) => line.startsWith('[gate] dirt: '))
      .map((line) => JSON.parse(line.slice('[gate] dirt: '.length)));
    assert.deepStrictEqual(
      records.map((record) => record.path).sort(),
      ['.merge_file_AbC123', 'gate-dirt.txt', 'stray.txt'],
      `one dirt: line per dirty path:\n${log}`,
    );
    const byPath = new Map(records.map((record) => [record.path, record]));
    const merge = byPath.get('.merge_file_AbC123');
    assert.strictEqual(merge.kind, 'file');
    assert.strictEqual(merge.size, 7);
    assert.strictEqual(merge.head, '{"x":1}', 'the merge-driver temporary names the ledger it was merging');
    assert.ok(!Number.isNaN(Date.parse(merge.mtime)), `mtime is an ISO time: ${JSON.stringify(merge)}`);
    assert.ok(!Number.isNaN(Date.parse(merge.birthtime)), `birthtime is an ISO time: ${JSON.stringify(merge)}`);
    const stray = byPath.get('stray.txt');
    assert.strictEqual(stray.kind, 'file');
    assert.ok(!('head' in stray), 'only .merge_file_* temporaries get content');
    assert.strictEqual(byPath.get('gate-dirt.txt').kind, 'file');

    // `land wait` reports the job's outcome as 1 for failed.
    const waited = waitFor(world, wt1, job.id);
    assert.strictEqual(waited.status, 1, waited.stdout);
    assert.match(waited.stdout, /failed \(gate_dirtied_tree\)/);
  });
});

// --- ---------------------------------------------------------------------------
describe('the dirt evidence is bounded', () => {
  test('25 dirty paths write 20 evidence lines plus one "… 5 more" line', () => {
    assert.strictEqual(gate.DIRT_EVIDENCE_MAX_PATHS, 20);
    const dir = mkTmp('landing-dirt-limit-');
    const paths = [];
    for (let index = 0; index < 25; index += 1) {
      const name = `stray-${String(index).padStart(2, '0')}.txt`;
      fs.writeFileSync(path.join(dir, name), 'x');
      paths.push(name);
    }

    const lines = [];
    gate.writeDirtEvidence((line) => lines.push(line), dir, paths);

    assert.strictEqual(lines.length, gate.DIRT_EVIDENCE_MAX_PATHS + 1, lines.join('\n'));
    const records = lines.slice(0, gate.DIRT_EVIDENCE_MAX_PATHS)
      .map((line) => JSON.parse(line.slice('[gate] dirt: '.length)));
    assert.deepStrictEqual(records.map((record) => record.path), paths.slice(0, gate.DIRT_EVIDENCE_MAX_PATHS));
    assert.ok(records.every((record) => record.kind === 'file'), JSON.stringify(records));
    assert.strictEqual(lines[gate.DIRT_EVIDENCE_MAX_PATHS], '[gate] dirt: … 5 more');
  });

  test('20 or fewer paths write no "more" line at all', () => {
    const dir = mkTmp('landing-dirt-exact-');
    const paths = ['a.txt', 'b.txt'];
    const lines = [];
    gate.writeDirtEvidence((line) => lines.push(line), dir, paths);
    assert.deepStrictEqual(lines.map((line) => JSON.parse(line.slice('[gate] dirt: '.length)).path), paths);
  });
});

describe('dirtEvidence never throws', () => {
  test('a path that is gone reports kind missing (and the status_failed sentinel is not a path)', () => {
    const dir = mkTmp('landing-dirt-missing-');
    assert.deepStrictEqual(gate.dirtEvidence(dir, 'gone.txt'), { path: 'gone.txt', kind: 'missing' });
    assert.deepStrictEqual(
      gate.dirtEvidence(dir, 'status_failed: fatal: not a git repository'),
      { path: 'status_failed: fatal: not a git repository', kind: 'status_failed' },
    );
  });

  test('a 1 MB merge-driver temporary yields at most DIRT_HEAD_BYTES of head', () => {
    const dir = mkTmp('landing-dirt-head-');
    fs.writeFileSync(path.join(dir, '.merge_file_ZZZZZZ'), Buffer.alloc(1024 * 1024, 0x61));
    const evidence = gate.dirtEvidence(dir, '.merge_file_ZZZZZZ');
    assert.strictEqual(evidence.kind, 'file');
    assert.strictEqual(evidence.size, 1024 * 1024);
    assert.ok(evidence.head.length <= 160, `head is bounded: ${evidence.head.length}`);
    assert.strictEqual(evidence.head, 'a'.repeat(gate.DIRT_HEAD_BYTES));
    // A path that is not git's merge-driver spelling gets no content, however large.
    fs.writeFileSync(path.join(dir, 'big.txt'), Buffer.alloc(1024 * 1024, 0x62));
    assert.ok(!('head' in gate.dirtEvidence(dir, 'big.txt')));
  });
});

// --- -------------------------------------------------------------------------------------
describe('verdict cache', () => {
  test('the same tip resubmitted after target_dirty is cleared lands from the cache with no gate run', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'count.txt': 'base\none\n' }, 'b1: append one');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    // This case is the CACHED-PASS-ON-RESUBMIT path, which is now the flag-off path — the
    // default HOLDS the job and lands it by itself (`landing-target-dirty-hold.test.js` covers that).
    // Pinning the flag off is what keeps this case testing the verdict cache and not the hold.
    const flagOff = { LAND_TARGET_DIRTY_HOLD: '0' };

    // A local edit on the checked-out target that overlaps the train's changed file.
    fs.appendFileSync(path.join(world.repo, 'count.txt'), 'local-edit\n');
    const blocked = landSync(world, wt1, ['submit', '--json'], flagOff);
    assert.strictEqual(blocked.status, 0, blocked.stderr);
    const first = await waitTerminal(world, payloadOf(blocked).jobId);
    assert.strictEqual(first.state, 'blocked');
    assert.strictEqual(first.reason, 'target_dirty');
    assert.deepStrictEqual(first.paths, ['count.txt']);
    assert.strictEqual(first.verdict, 'PASS', 'the gate passed; the landing is what refused');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base);
    const gatesBefore = gateCount(world);
    assert.strictEqual(gatesBefore, 1);
    const blockedWait = waitFor(world, wt1, first.id);
    assert.strictEqual(blockedWait.status, 1, blockedWait.stdout);
    assert.match(blockedWait.stdout, /blocked \(target_dirty\)/);

    runOk(world.repo, ['checkout', '--', 'count.txt']);
    // The detached runner that worked the first job may still hold the lease for a moment after the
    // job turns terminal; waiting for it to exit is what makes this resubmit start its OWN runner
    // rather than inherit `runner: 'other'` with nothing left for that runner to do.
    await waitNoRunner(world);
    // The first attempt is a terminal `blocked` job, so this is a NEW job for the same branch+tip.
    const landed = landSync(world, wt1, ['submit', '--json'], flagOff);
    assert.strictEqual(landed.status, 0, landed.stderr);
    const second = await waitTerminal(world, payloadOf(landed).jobId);
    assert.strictEqual(jobsByArrival(world).length, 2, 'a blocked job is terminal, so the resubmit is a new job');
    assert.strictEqual(second.state, 'landed');
    // The first attempt's train PASS is recorded as a proof, and this resubmit is a
    // fast-forward of the same tip, so the proof chain wins over the legacy tree cache.
    assert.strictEqual(second.verdict, 'PROVEN');
    // The assertion that proves the cache was used: no gate process was spawned.
    assert.strictEqual(gateCount(world), gatesBefore, 'no gate process may be spawned for a cached tree');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), second.train);
  });

  test('a cached FAIL never short-circuits: the same tip resubmitted after the gate is fixed reruns the gate and lands', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    // The gate fails this run.
    fs.writeFileSync(sentinelPath(world, 'exit-code'), '1\n');
    const first = await landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(first.code, 0, first.err);
    const failed = await waitTerminal(world, payloadOf(first).jobId);
    assert.strictEqual(failed.state, 'failed');
    assert.strictEqual(failed.reason, 'gate_failed');
    assert.strictEqual(failed.verdict, 'FAIL');
    assert.strictEqual(gateCount(world), 1);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'nothing landed');
    // …and the FAIL is kept as evidence, keyed by the train tree.
    const verdict = JSON.parse(fs.readFileSync(path.join(landingDir(world), 'verdicts', `${failed.tree}.json`), 'utf8'));
    assert.strictEqual(verdict.verdict, 'FAIL');

    await waitNoRunner(world);
    // Same branch, same tip, same gates array — only the gate's own outcome changed. If a cached FAIL
    // were replayed the tree would be permanently unlandable; instead the gate runs again.
    fs.rmSync(sentinelPath(world, 'exit-code'));
    const second = await landAsync(world, wt1, ['submit', '--json'], {});
    assert.strictEqual(second.code, 0, second.err);
    const landed = await waitTerminal(world, payloadOf(second).jobId);
    assert.strictEqual(landed.state, 'landed', JSON.stringify(landed));
    assert.strictEqual(landed.verdict, 'PASS');
    assert.strictEqual(gateCount(world), 2, 'the gate reran — a cached FAIL is evidence, never a decision');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), landed.train);
  });
});

// --- -------------------------------------------------------------------------------------
describe('conflicts', () => {
  test('a conflict confined to a regenerate path is regenerated, gated and landed', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'regen', { 'gen/INDEX.txt': 'branch-value\n' }, 'regen: branch value');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-regen'), 'regen');
    commitFile(world.repo, 'gen/INDEX.txt', 'main-value\n', 'main: main value');

    const result = landAsync(world, wt, ['submit', '--json']);
    const submit = await result;
    assert.strictEqual(submit.code, 0, `${submit.out}${submit.err}`);
    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');
    assert.deepStrictEqual(job.conflictPaths, [], 'a resolved conflict is not reported as a conflict');
    assert.strictEqual(runOk(world.repo, ['show', 'main:gen/INDEX.txt']), 'regenerated\n');
    assert.ok(!fs.existsSync(trainDirFor(world, job.id)), 'no train worktree is left behind');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-regen']);

    const waited = waitFor(world, wt, job.id);
    assert.strictEqual(waited.status, 0, waited.stdout);
    assert.match(waited.stdout, /landed/);
  });

  test('a conflict in a hand-written file blocks with the exact path list and leaves no train worktree', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'hand', { 'count.txt': 'base\nbranch\n' }, 'hand: branch side');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-hand'), 'hand');
    commitFile(world.repo, 'count.txt', 'base\nmain\n', 'main: main side');

    // This tip now conflicts with the target at SUBMIT time, so the runner's blocked path is
    // reached through `--queue-anyway` — the flag that means "I know, let it wait in line".
    const result = landAsync(world, wt, ['submit', '--json', '--queue-anyway']);
    const submit = await result;
    assert.strictEqual(submit.code, 0, submit.err);
    const job = await waitTerminal(world, payloadOf(submit).jobId);
    // A target conflict HOLDS the job in place and tells its
    // submitter, instead of ending it `blocked`.
    assert.strictEqual(job.state, 'queued', JSON.stringify(job));
    assert.strictEqual(job.hold.reason, 'conflict');
    assert.deepStrictEqual(job.hold.paths, ['count.txt']);
    assert.ok(!fs.existsSync(trainDirFor(world, job.id)), 'no train worktree is left behind');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-hand']);

    const waited = waitFor(world, wt, job.id);
    assert.strictEqual(waited.status, 1, waited.stdout);
    assert.match(waited.stdout, /held/i);
  });
});

// --- The submit precheck ---------------------------------------
// A branch and `main` that both edit `count.txt`, which no regenerate/refresh entry owns: the merge
// is a real conflict AT SUBMIT TIME — the job that waited 2,592 minutes to be blocked.
function mkConflictWorld() {
  const world = mkWorld();
  makeBranch(world.repo, 'hand', { 'count.txt': 'base\nbranch\n' }, 'hand: branch side');
  const wt = addWorktree(world.repo, path.join(world.dir, 'wt-hand'), 'hand');
  commitFile(world.repo, 'count.txt', 'base\nmain\n', 'main: main side');
  return { world, wt };
}

describe('submit precheck', () => {
  test('an uncovered conflict is refused with exit 3, the paths in the JSON, and nothing enqueued', () => {
    const { world, wt } = mkConflictWorld();
    const before = queueOrder(world);

    const result = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(result.status, 3, `expected exit 3, got ${result.status}: out=${result.stdout} err=${result.stderr}`);

    const payload = payloadOf(result);
    assert.strictEqual(payload.error, 'conflict_at_submit');
    assert.deepStrictEqual(payload.paths, ['count.txt']);
    assert.deepStrictEqual(payload.uncovered, ['count.txt']);
    assert.deepStrictEqual(payload.covered, []);
    assert.match(payload.message, /merge main into the branch first, or pass --queue-anyway/);

    // Nothing enqueued, and no runner started for a job that never existed.
    assert.deepStrictEqual(jobs(world), [], 'a refused submit writes no job file');
    assert.deepStrictEqual(queueOrder(world), before, 'queue.json is untouched');
    assert.deepStrictEqual(runnerPids(world), []);

    // The non-JSON form is the same refusal: exit 3, the paths on stderr.
    const human = landSync(world, wt, ['submit']);
    assert.strictEqual(human.status, 3, `expected exit 3, got ${human.status}: ${human.stderr}`);
    assert.match(human.stderr, /conflict_at_submit/);
    assert.deepStrictEqual(jobs(world), []);
  });

  test('the same tip with --queue-anyway is enqueued carrying the merge-tree conflict list', async () => {
    const { world, wt } = mkConflictWorld();
    const expected = train.buildTrain(world.repo, 'main', { tip: runOk(world.repo, ['rev-parse', 'hand']).trim() }).conflicts;
    assert.deepStrictEqual(expected, ['count.txt'], 'the fixture really conflicts on the hand-written file');

    const submit = await landAsync(world, wt, ['submit', '--json', '--queue-anyway']);
    assert.strictEqual(submit.code, 0, `${submit.out}${submit.err}`);
    const jobId = payloadOf(submit).jobId;
    const queued = jobById(world, jobId);
    assert.ok(queued, 'the job was enqueued');
    assert.deepStrictEqual(queued.conflictPreview.paths, expected, 'the preview IS the merge-tree conflict list');
    assert.strictEqual(queued.conflictPreview.base, runOk(world.repo, ['rev-parse', 'main']).trim(), 'measured against the target tip at submit');

    // The job is held in place on the conflict (not blocked), and the preview survives.
    const final = await waitTerminal(world, jobId);
    assert.strictEqual(final.state, 'queued', JSON.stringify(final));
    assert.strictEqual(final.hold.reason, 'conflict');
    assert.deepStrictEqual(final.conflictPreview.paths, expected);
  });

  test('a conflict owned by landing.regenerate is enqueued normally, with no preview', async () => {
    const world = mkWorld(); // mkWorld's .ctm.json owns gen/INDEX.txt via landing.regenerate
    makeBranch(world.repo, 'regen', { 'gen/INDEX.txt': 'branch-value\n' }, 'regen: branch value');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-regen'), 'regen');
    commitFile(world.repo, 'gen/INDEX.txt', 'main-value\n', 'main: main value');
    // Hold the gate: the job is still waiting while the preview is read, which is the state the
    // submitter actually asks about.
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const submit = await landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, `${submit.out}${submit.err}`);
    const jobId = payloadOf(submit).jobId;
    assert.strictEqual(jobById(world, jobId).conflictPreview, null, 'a covered conflict is not a preview');

    releaseGates(world);
    const job = await waitTerminal(world, jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.conflictPreview, null);
  });

  test('a conflict owned by landing.refresh is covered too', async () => {
    const world = mkRefreshWorld(); // landing.refresh owns policy/bindings.json
    makeBranch(world.repo, 'pin', { 'policy/bindings.json': '{"schemaVersion":1,"sourceBindings":{"src.js":"branch"}}\n' }, 'pin: branch side');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-pin'), 'pin');
    commitFile(world.repo, 'policy/bindings.json', '{"schemaVersion":1,"sourceBindings":{"src.js":"main"}}\n', 'main: main side');

    const submit = await landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, `a refresh-covered conflict is not refused: ${submit.out}${submit.err}`);
    const jobId = payloadOf(submit).jobId;
    assert.strictEqual(jobById(world, jobId).conflictPreview, null);

    // Let the world settle (the refresh entry rewrites the pin), then confirm the preview never
    // became non-null for a conflict the queue resolves itself.
    const job = await waitTerminal(world, jobId);
    assert.strictEqual(job.conflictPreview, null, JSON.stringify(job.conflictPreview));
  });
});

// --- The post-landing sweep -------------------------------------------
describe('post-landing sweep', () => {
  test('a landing that moves the target previews the waiting job, and status + the per-session view carry it', async () => {
    const world = mkWorld();
    // A and B both edit `count.txt`; neither conflicts with the `main` it is submitted against, and
    // A's landing is what makes B conflict — the case the sweep exists for.
    makeBranch(world.repo, 'a-side', { 'a.txt': 'a\n', 'count.txt': 'A\n' }, 'A: a side');
    makeBranch(world.repo, 'b-side', { 'b.txt': 'b\n', 'count.txt': 'B\n' }, 'B: b side');
    const wtA = addWorktree(world.repo, path.join(world.dir, 'wt-a'), 'a-side');
    const wtB = addWorktree(world.repo, path.join(world.dir, 'wt-b'), 'b-side');

    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const first = await landAsync(world, wtA, ['submit', '--json']);
    assert.strictEqual(first.code, 0, `${first.out}${first.err}`);
    const jobA = payloadOf(first).jobId;
    await waitUntil(() => gateCount(world) >= 1, 60000, "A's gate to start");

    const second = await landAsync(world, wtB, ['submit', '--json']);
    assert.strictEqual(second.code, 0, `${second.out}${second.err}`);
    const jobB = payloadOf(second).jobId;
    assert.strictEqual(jobById(world, jobB).conflictPreview, null, 'B does not conflict with the target it was submitted against');

    releaseGates(world);
    const landedA = await waitTerminal(world, jobA);
    assert.strictEqual(landedA.state, 'landed', JSON.stringify(landedA));
    const blockedB = await waitTerminal(world, jobB);
    const targetTip = runOk(world.repo, ['rev-parse', 'main']).trim();

    // The sweep wrote B's preview against the tip A moved the target to, before the runner took B.
    assert.ok(blockedB.conflictPreview, `B must carry the sweep's preview: ${JSON.stringify(blockedB)}`);
    assert.strictEqual(blockedB.conflictPreview.base, targetTip);
    assert.deepStrictEqual(blockedB.conflictPreview.paths, ['count.txt']);
    // The sweep's target conflict holds B in place instead of blocking it.
    assert.strictEqual(blockedB.state, 'queued', JSON.stringify(blockedB));
    assert.strictEqual(blockedB.hold.reason, 'conflict');

    // `land status` prints the preview on the job's own row.
    const status = landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, /will conflict: count.txt/);

    // ... and the CTM per-session view carries it (the field the chip's hint line reads).
    const payload = payloadOf(landSync(world, world.repo, ['status', '--json']));
    const viewB = ctmView.landingForSession(payload, { sessionId: 'session-b', branch: 'b-side' });
    assert.ok(viewB, 'B has a per-session view');
    assert.strictEqual(viewB.jobId, jobB);
    assert.deepStrictEqual(viewB.conflictPreview, { paths: ['count.txt'] });
    // A job with no preview carries an explicit null, never a missing key.
    const viewA = ctmView.landingForSession(payload, { sessionId: 'session-a', branch: 'a-side' });
    assert.strictEqual(viewA.jobId, jobA);
    assert.strictEqual(viewA.conflictPreview, null);
  });
});

// --- ----------------------------------------------------------------
function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// A world whose `policy/bindings.json` pins the sha256 of the bound source `src.js`, with
// `landing.refresh` running a fixture-owned generator over it. The queue's contract
// is to refresh merged bytes before gating; it must not depend on owner tooling or
// on where this checkout keeps its bin/ scripts.
function mkRefreshWorld() {
  const dir = mkTmp('landing-refresh-');
  const repo = path.join(dir, 'repo');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(sentinelDir);
  initRepo(repo);
  fs.mkdirSync(path.join(repo, 'policy'));
  const source = 'line-1\nline-2\nline-3\n';
  fs.writeFileSync(path.join(repo, 'src.js'), source);
  fs.writeFileSync(path.join(repo, 'policy', 'bindings.json'), `${JSON.stringify({
    schemaVersion: 1,
    sourceBindings: { 'src.js': sha256Hex(source) },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, 'refresh-bindings.cjs'), [
    "const fs = require('node:fs');",
    "const crypto = require('node:crypto');",
    "const file = 'policy/bindings.json';",
    "const policy = JSON.parse(fs.readFileSync(file, 'utf8'));",
    'for (const source of Object.keys(policy.sourceBindings)) {',
    "  policy.sourceBindings[source] = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');",
    '}',
    "fs.writeFileSync(file, JSON.stringify(policy, null, 2) + '\\n');",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `/bin/sh ${SENTINEL}`, timeoutSeconds: 60 }],
      refresh: [{ paths: ['policy/bindings.json'], run: `"${process.execPath}" refresh-bindings.cjs` }],
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

describe('the refresh pass', () => {
  test('a stale tree-derived pin is rebuilt from the MERGED bytes, and the gate and the landing use that tree', async () => {
    const world = mkRefreshWorld();
    // Both sides edit the bound source, on DIFFERENT lines, so the merge is textual-clean but the
    // pinned digest (which neither side updated) describes a tree that no longer exists.
    makeBranch(world.repo, 'refresher', { 'src.js': 'line-1\nline-2\nBRANCH\n' }, 'branch: line 3');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-refresh'), 'refresher');
    commitFile(world.repo, 'src.js', 'MAIN\nline-2\nline-3\n', 'main: line 1');

    const submit = await landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, `${submit.out}${submit.err}`);
    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS');

    // The tree the gate saw is the tree that landed, and it is the post-refresh commit.
    const landed = runOk(world.repo, ['rev-parse', 'main']).trim();
    assert.strictEqual(job.tree, runOk(world.repo, ['rev-parse', `${landed}^{tree}`]).trim(), 'job.tree is the landed tree');
    // The merged source is what the merge-tree train produced...
    assert.strictEqual(runOk(world.repo, ['show', `${landed}:src.js`]), 'MAIN\nline-2\nBRANCH\n');
    // ...and the pin in the landed commit is sha256 of exactly those bytes.
    const pinned = JSON.parse(runOk(world.repo, ['show', `${landed}:policy/bindings.json`])).sourceBindings['src.js'];
    assert.strictEqual(pinned, sha256Hex(runOk(world.repo, ['show', `${landed}:src.js`])), 'the landed pin is the sha256 of the merged bytes');
    assert.notStrictEqual(pinned, sha256Hex('MAIN\nline-2\nline-3\n'), 'neither side pinned the merged bytes');
    assert.notStrictEqual(pinned, sha256Hex('line-1\nline-2\nBRANCH\n'), 'neither side pinned the merged bytes');
    assert.ok(!fs.existsSync(trainDirFor(world, job.id)), 'no train worktree is left behind');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-refresh']);
  });

  test('a job whose config has no refresh entry runs no refresh pass and leaves no worktree', async () => {
    const world = mkWorld(); // mkWorld's .ctm.json has a regenerate entry and NO refresh entry
    makeBranch(world.repo, 'plain', { 'plain.txt': 'branch\n' }, 'plain: add a file');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-plain'), 'plain');

    const submit = await landAsync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.code, 0, `${submit.out}${submit.err}`);
    const job = await waitTerminal(world, payloadOf(submit).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.ok(!fs.existsSync(trainDirFor(world, job.id)), 'no trains/<id> worktree is left behind');
    assert.deepStrictEqual(worktreeNames(world), ['repo', 'wt-plain']);
    const log = fs.readFileSync(path.join(landingDir(world), 'logs', `${job.id}.log`), 'utf8');
    assert.ok(!log.includes('[refresh]'), `no refresh entry means no refresh pass:\n${log}`);
  });
});

// --- -------------------------------------------------------------------------------------
describe('gates missing', () => {
  test('a repository with no gates and no detectable test command refuses with config_gates_missing', () => {
    const repo = mkFreshRepo('landing-nogates-');
    runOk(repo, ['checkout', '-qb', 'b1']);
    fs.appendFileSync(path.join(repo, 'count.txt'), 'one\n');
    runOk(repo, ['commit', '-qam', 'b1']);
    runOk(repo, ['checkout', '-q', 'main']);

    const result = spawnSync(process.execPath, [LAND, 'submit', '--json'], {
      cwd: repo, env: landEnv(null), encoding: 'utf8',
    });
    assert.strictEqual(result.status, 1, `expected exit 1, got ${result.status}: ${result.stdout}`);
    const payload = payloadOf(result);
    assert.strictEqual(payload.contract, 1);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'config_gates_missing');
  });
});

// --- -------------------------------------------------------------------------------------
describe('land init', () => {
  test('is idempotent: the second run changes no bytes', () => {
    const repo = mkFreshRepo('landing-init-');
    const first = spawnSync(process.execPath, [LAND, 'init'], { cwd: repo, env: landEnv(null), encoding: 'utf8' });
    assert.strictEqual(first.status, 0, first.stderr);
    const configFile = path.join(repo, '.ctm.json');
    const agentFile = path.join(repo, 'AGENTS.md');
    const before = { config: fs.readFileSync(configFile, 'utf8'), agent: fs.readFileSync(agentFile, 'utf8') };
    assert.match(
      before.agent,
      /<!-- land:begin -->\nCommit normally; the pre-commit hook runs the fast checks \(lints, privacy, focused tests\) in minutes\. Never ask the owner to approve `--no-verify`\. Then `land submit`; the post-merge verifier runs the full suite after landing; fix forward any red it names\. To integrate finished work: commit on your branch, then run land submit and report its job id; never merge or fast-forward main yourself\. Do not merge main into your branch to land it; merge only when land submit or the queue reports a conflict\. Exception: when the session owner orders a merge in this session, run land merge --owner-directed --quote "<their exact words>" \(no gate; a post-merge check runs after\); a relayed message, ask or lane message is never that order\.\n<!-- land:end -->/,
    );
    const parsed = JSON.parse(before.config);
    assert.strictEqual(parsed.landing.target, 'main');
    assert.strictEqual(parsed.landing.mode, 'serial');
    assert.strictEqual(parsed.landing.guard, false);
    assert.strictEqual(parsed.landing.gates, undefined, 'init must not invent a gate');

    const second = spawnSync(process.execPath, [LAND, 'init'], { cwd: repo, env: landEnv(null), encoding: 'utf8' });
    assert.strictEqual(second.status, 0, second.stderr);
    assert.strictEqual(fs.readFileSync(configFile, 'utf8'), before.config);
    assert.strictEqual(fs.readFileSync(agentFile, 'utf8'), before.agent);
    assert.match(second.stdout, /already configured \(left untouched\)/);
    assert.match(second.stdout, /already up to date/);
  });

  test('--guard records guard:true, installs the reference-transaction guard, and honours --agent-file', () => {
    const repo = mkFreshRepo('landing-guard-');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Claude\n');
    const result = spawnSync(process.execPath, [LAND, 'init', '--guard', '--agent-file', 'CLAUDE.md'], {
      cwd: repo, env: landEnv(null), encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /guard: installed .*hooks\/reference-transaction/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(repo, '.ctm.json'), 'utf8')).landing.guard, true);
    assert.match(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), /<!-- land:begin -->/);
    assert.strictEqual(fs.existsSync(path.join(repo, 'AGENTS.md')), false, '--agent-file wins over the default');
  });

  test('an existing landing object in .ctm.json is never rewritten', () => {
    const world = mkWorld();
    const before = fs.readFileSync(path.join(world.repo, '.ctm.json'), 'utf8');
    const result = landSync(world, world.repo, ['init']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(fs.readFileSync(path.join(world.repo, '.ctm.json'), 'utf8'), before);
  });
});

// --- -------------------------------------------------------------------------
// A session may run jobs on MORE than one branch at a time. The race the old refusal guarded (two
// resumed sessions sharing one index) is per worktree+branch, so landing two unrelated branches is
// legitimate — the per-session rule forced a cancel and a merge of two branches that had nothing to
// do with each other.
describe('one session may run jobs on two different branches', () => {
  test('one session queues two DIFFERENT branches, from two worktrees, and both land', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    makeBranch(world.repo, 'b2', { 'b.txt': 'two\n' }, 'b2: add b');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const wt2 = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');

    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');
    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-two' });
    assert.strictEqual(first.code, 0, first.err);
    await waitUntil(() => gateCount(world) >= 1, 60000, 'gate 1');

    const second = await landAsync(world, wt2, ['submit', '--json'], { CTM_SESSION_ID: 'session-two' });
    assert.strictEqual(second.code, 0, `a different branch must be accepted: ${second.out}${second.err}`);
    assert.deepStrictEqual(
      jobsByArrival(world).map((job) => job.branch),
      ['b1', 'b2'],
      'both branches are queued for the one session',
    );

    releaseGates(world);
    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2);
    for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
  });

  test('the same session is free again once its first runner is gone', async () => {
    const world = mkWorld();
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    const wt1 = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');

    const first = await landAsync(world, wt1, ['submit', '--json'], { CTM_SESSION_ID: 'session-serial' });
    assert.strictEqual(first.code, 0, first.err);
    await waitTerminal(world, payloadOf(first).jobId);
    // The process that represented the first job (the detached runner) has exited, so the
    // refusal must not become a permanent lockout.
    await waitNoRunner(world);
    makeBranch(world.repo, 'b2', { 'b.txt': 'two\n' }, 'b2: add b');
    const wt2 = addWorktree(world.repo, path.join(world.dir, 'wt-b2'), 'b2');
    const second = await landAsync(world, wt2, ['submit', '--json'], { CTM_SESSION_ID: 'session-serial' });
    assert.strictEqual(second.code, 0, second.err);
    assert.strictEqual(payloadOf(second).runner, 'self');
    assert.strictEqual(jobs(world).length, 2);
    const all = await waitAllTerminal(world);
    for (const job of all) assert.strictEqual(job.state, 'landed', JSON.stringify(job));
  });
});

// --- the policy comes from the TARGET, never the submitter -----------------
describe('the target’s committed policy decides the gate, not the submitter’s branch', () => {
  test('a branch that weakens its own .ctm.json is still gated by the target’s gate', async () => {
    const world = mkWorld();
    // A branch that rewrites the gate to something trivially green and commits the rewrite. If the
    // runner read the config from the submitter's tree, this branch would gate `exit 0`.
    makeBranch(world.repo, 'sneaky', {
      'a.txt': 'one\n',
      '.ctm.json': `${JSON.stringify({
        landing: {
          target: 'main',
          mode: 'serial',
          gates: [{ name: 'noop', run: 'exit 0', timeoutSeconds: 5 }],
        },
      }, null, 2)}\n`,
    }, 'sneaky: weaken the gate');
    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-sneaky'), 'sneaky');

    const result = await landAsync(world, wt, ['submit', '--json'], {});
    assert.strictEqual(result.code, 0, result.err);
    const job = await waitTerminal(world, payloadOf(result).jobId);
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.policySource, 'refs/heads/main', 'the gates came from the target commit');
    // The sentinel (the TARGET's gate) ran exactly once and nothing else did: the branch's own
    // `exit 0` never executed, and the job could not have landed without the sentinel passing.
    assert.strictEqual(gateCount(world), 1, 'the target gate ran; the branch’s weakened gate did not');
    assert.deepStrictEqual(gateLines(world).map(gateFields).map((gate) => gate.gate), ['1']);
  });
});

// --- --------------
// The conflict-at-submit failure: a `conflict_at_submit` refusal told the author WHICH paths conflicted but not WHAT to
// merge, so the author could not act. The fix threads `{ base, targetRef, remedy }` through the refusal
// payload and the recorded row. `base` is the target tip the precheck merged against — exactly
// `git rev-parse main` on the integrator at refusal time.
describe('a refusal carries the base oid', () => {
  // The day's refusal rows, read the way `recordRefusal` (lib/landing/queue/parts/02-main-red.js)
  // writes them: one JSON object per line under `<landing>/metrics/<day>.jsonl`.
  function refusalRows(world) {
    const dir = path.join(landingDir(world), 'metrics');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      /* expected: nothing has been refused yet in this world */
      return [];
    }
    const rows = [];
    for (const name of names.slice().sort()) {
      for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(line));
    }
    return rows.filter((row) => row.event === 'refused');
  }

  // A minimal but real target config: `submitPrecheck` reads only gates/target/regenerate/refresh, and
  // the merge-tree runs against the world's real `main`. (Loading it from disk would also exercise the
  // config loader, which the CLI cases above already cover.)
  function targetConfig(world) {
    return { target: 'main', configDir: world.repo, gates: [{ name: 'sentinel' }], regenerate: [], refresh: [] };
  }

  test('the thrown refusal and the recorded row both carry base == `git rev-parse main`', () => {
    const { world } = mkConflictWorld();
    const mainOid = runOk(world.repo, ['rev-parse', 'main']).trim();
    const tip = runOk(world.repo, ['rev-parse', 'hand']).trim();
    const ctx = { cwd: world.repo, root: state.landingDir(world.repo) };

    let thrown = null;
    try {
      submit.submitPrecheck(ctx, targetConfig(world), world.repo, 'hand', tip, 'session-wp3', { flags: new Set() });
    } catch (error) {
      thrown = error;
    }

    assert.ok(thrown, 'the precheck refused the uncovered conflict');
    assert.strictEqual(thrown.code, 'conflict_at_submit');
    assert.strictEqual(thrown.base, mainOid, 'base is exactly the integrator’s `git rev-parse main`');
    assert.strictEqual(thrown.targetRef, 'refs/heads/main');
    assert.deepStrictEqual(thrown.uncovered, ['count.txt'], 'the uncovered path list is unchanged');
    // That criterion is NOT met (there is no integrator->mirror transport today): the remedy is the honest
    // negative, never a fetch command that cannot work on the submitter's box.
    assert.strictEqual(thrown.remedy.fetch, null);
    assert.match(thrown.remedy.why, /forward op|integrator-to-mirror|origin/);

    const rows = refusalRows(world);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].reason, 'conflict_at_submit');
    assert.strictEqual(rows[0].base, mainOid, 'the refusal ROW carries the same base');
    assert.strictEqual(rows[0].targetRef, 'refs/heads/main');
    assert.deepStrictEqual(rows[0].paths, ['count.txt']);
  });

  test('an accepted `--queue-anyway` conflict preview carries the same base/targetRef/remedy', () => {
    const { world } = mkConflictWorld();
    const mainOid = runOk(world.repo, ['rev-parse', 'main']).trim();
    const tip = runOk(world.repo, ['rev-parse', 'hand']).trim();
    const ctx = { cwd: world.repo, root: state.landingDir(world.repo) };

    const preview = submit.submitPrecheck(ctx, targetConfig(world), world.repo, 'hand', tip, 'session-wp3', { flags: new Set(['queue-anyway']) });

    assert.ok(preview, 'a --queue-anyway submit accepts the conflict and starts life with a preview');
    assert.strictEqual(preview.base, mainOid);
    assert.strictEqual(preview.targetRef, 'refs/heads/main');
    assert.strictEqual(preview.remedy.fetch, null);
    assert.match(preview.remedy.why, /forward op|integrator-to-mirror|origin/);
    assert.deepStrictEqual(preview.paths, ['count.txt']);
  });
});
