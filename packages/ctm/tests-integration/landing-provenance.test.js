'use strict';
// Acceptance:
// `landedAs` — the destination pointer — and the prober that decides it, `lib/landing/provenance.js`.
//
//   A retired (`canceled`) job whose commits are an ANCESTOR of the target carries
//          `landedAs.detectedBy:'ancestor-proven'` with a real `commit` and `jobId`.
//   A job whose work reached main by REBASE (so it is not an ancestor) is detected by
//          patch-id or tree equality — or returns `detectedBy:'unknown'`, and NO `landedAs` is
//          written and the job stays flagged. The no-fabrication half is asserted directly.
//   `landedAs` is written in the SAME atomic `writeJob` as `retiredBy`: exactly one write to
//          the job file, and the record read back carries both.
//   The prober is BOUNDED — a constant number of git children per candidate arm, no
//          `rev-list` walk — and a 200-job fixture finishes inside the pass deadline.
//
// INTEGRATION tier: real git repositories are built under `os.tmpdir()` (a rebase cannot be faked),
// so this file spawns `git` and must NOT live under `tests/`. The landing store is likewise a scratch
// directory — never this repository's own `<git-common-dir>/landing`.
//
// @test-inputs: ../lib/landing/provenance.js ../lib/landing/git.js ../lib/landing/proof.js ../lib/landing/execution-progress.js ../lib/landing/state.js ../lib/landing/queue/init/01.js ../lib/landing/queue.js ../lib/landing/contained-settle.js ../../../tools/wait-for.js ../../../tools/git-test-env.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const proof = require('../lib/landing/proof');
const provenance = require('../lib/landing/provenance');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

// --- fixtures ----------------------------------------------------------------------------------

const tmpDirs = [];
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Provenance Test',
  GIT_AUTHOR_EMAIL: 'provenance@example.com',
  GIT_COMMITTER_NAME: 'Provenance Test',
  GIT_COMMITTER_EMAIL: 'provenance@example.com',
};

// A host /etc/gitconfig can install hooks for every repo; the repository-local config carries the
// identity and system/global config is off, exactly as tests-integration/landing-git-primitives does.
function run(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function write(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), body);
}

// `git merge-base --is-ancestor` exits 1 for "no", so it cannot be read through execFileSync's
// throw-on-nonzero the ordinary way.
function isAncestor(dir, ancestor, descendant) {
  try {
    run(dir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    /* expected: exit 1 is git's "not an ancestor" answer, which is data here, not a failure */
    void error;
    return false;
  }
}

// A scratch repository shaped for the three arms:
//   main -> base
//   job/anc      : one commit, fast-forwarded onto main (its tip IS an ancestor of the target)
//   job/rebased  : one commit with identical CONTENT cherry-picked onto main under a new sha (so its
//                  tip is NOT an ancestor, but it is patch-id/tree equivalent)
//   job/unlanded : one commit whose content is nowhere in main (nothing can prove it landed)
function mkFixtureRepo() {
  const dir = mkTmp('landing-provenance-');
  run(dir, ['init', '-q', '-b', 'main', '.']);
  run(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  run(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  write(dir, 'base.txt', 'base\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'base']);

  run(dir, ['checkout', '-q', '-b', 'job/anc']);
  write(dir, 'anc.txt', 'ancestor work\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'job: ancestor work']);
  const ancTip = run(dir, ['rev-parse', 'HEAD']).trim();
  run(dir, ['checkout', '-q', 'main']);
  run(dir, ['merge', '-q', '--ff-only', 'job/anc']); // main's tip becomes ancTip

  run(dir, ['checkout', '-q', '-b', 'job/rebased']);
  write(dir, 'rebased.txt', 'rebased work\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'job: rebased work']);
  const rebasedTip = run(dir, ['rev-parse', 'HEAD']).trim();
  run(dir, ['checkout', '-q', 'main']);
  run(dir, ['cherry-pick', '--no-commit', rebasedTip]);
  run(dir, ['commit', '-qm', 'main: same content, new sha']);
  const rebasedMainTip = run(dir, ['rev-parse', 'HEAD']).trim();

  run(dir, ['checkout', '-q', '-b', 'job/unlanded', 'main']);
  write(dir, 'unlanded.txt', 'work nobody integrated\n');
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-qm', 'job: unlanded work']);
  const unlandedTip = run(dir, ['rev-parse', 'HEAD']).trim();
  run(dir, ['checkout', '-q', 'main']);
  const mainTip = run(dir, ['rev-parse', 'HEAD']).trim();

  return { dir, ancTip, rebasedTip, rebasedMainTip, unlandedTip, mainTip };
}

// A scratch landing store (`<root>/jobs`, `<root>/metrics`) — never the live one.
function store(prefix = 'landing-provenance-store-') {
  const root = mkTmp(prefix);
  state.ensureDirs(root);
  return root;
}

// One job on disk, in the state the case needs. `finishJob` is the queue's own terminal write, so the
// fixture is exactly what a runner would have left behind.
function seedJob(root, { id, branch, tip, jobState = 'blocked' }) {
  const job = {
    contract: state.CONTRACT,
    id,
    repo: root,
    branch,
    tip,
    title: `${branch}: fixture`,
    kind: null,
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
  queue.enqueue(root, job);
  if (jobState !== 'queued') queue.finishJob(root, id, { state: jobState, reason: null });
  return queue.readJob(root, id);
}

// --- Ancestry ---------------------------------------------------------------------------

test('a retired job whose commit IS an ancestor of the target gets ancestor-proven landedAs', () => {
  const fx = mkFixtureRepo();
  const root = store();
  const job = seedJob(root, { id: 'a1', branch: 'job/anc', tip: fx.ancTip });

  const next = queue.retireJob(root, 'a1', {
    kind: 'operator', actor: null, cwd: fx.dir, targetTip: fx.mainTip,
  });

  assert.equal(next.state, 'canceled', 'the retirement still lands the job in canceled');
  assert.ok(next.landedAs, 'a proven destination is written');
  assert.equal(next.landedAs.detectedBy, 'ancestor-proven');
  assert.equal(next.landedAs.commit, fx.ancTip, 'the real commit that is in the target');
  assert.equal(next.landedAs.jobId, 'a1');
  assert.equal(next.landedAs.branch, 'job/anc');
  assert.match(next.landedAs.at, /^\d{4}-\d{2}-\d{2}T/);

  // ... and it is on DISK, not only in the returned record.
  const onDisk = queue.readJob(root, 'a1');
  assert.deepEqual(onDisk.landedAs, next.landedAs);
  assert.equal(onDisk.retiredBy.kind, 'operator');
  assert.equal(job.landedAs, undefined, 'the pre-retire record never carried one');
});

// --- Rebase detection, and the no-fabrication half --------------------------------------

test('a rebased (non-ancestor) landing is found by patch-id or tree equality', () => {
  const fx = mkFixtureRepo();
  const root = store();
  seedJob(root, { id: 'b1', branch: 'job/rebased', tip: fx.rebasedTip });

  // The rebased commit is deliberately NOT an ancestor of the target.
  assert.equal(isAncestor(fx.dir, fx.rebasedTip, fx.rebasedMainTip), false,
    'fixture sanity: the rebased tip is not an ancestor of the target');

  const next = queue.retireJob(root, 'b1', {
    kind: 'operator', actor: null, cwd: fx.dir, targetTip: fx.rebasedMainTip,
  });

  assert.ok(next.landedAs, 'the content is provably in the target');
  assert.ok(
    ['patch-id', 'tree-equal'].includes(next.landedAs.detectedBy),
    `expected patch-id or tree-equal, got ${next.landedAs.detectedBy}`,
  );
  assert.equal(next.landedAs.commit, fx.rebasedTip);
});

test('an inconclusive probe writes NO landedAs and the job stays flagged', () => {
  const fx = mkFixtureRepo();
  const root = store();
  seedJob(root, { id: 'b2', branch: 'job/unlanded', tip: fx.unlandedTip });

  const next = queue.retireJob(root, 'b2', {
    kind: 'operator', actor: null, cwd: fx.dir, targetTip: fx.mainTip,
  });

  // The recognised transition still happened — nothing is fabricated and nothing is lost.
  assert.equal(next.state, 'canceled');
  assert.equal(next.retiredBy.kind, 'operator');
  assert.equal(next.landedAs, undefined, 'no landedAs field is written when nothing proves a landing');
  assert.equal(queue.readJob(root, 'b2').landedAs, undefined, 'and it is absent on disk too');

  // The prober itself reports the honest third outcome rather than a guess.
  const record = provenance.findLandedAs({ id: 'b2', branch: 'job/unlanded', tip: fx.unlandedTip }, {
    cwd: fx.dir, targetTip: fx.mainTip,
  });
  assert.equal(record.detectedBy, 'unknown');
  assert.equal(record.commit, null, 'an inconclusive record never names a commit');
});

test('with no repository context at all, nothing is proven (the safe default)', () => {
  const root = store();
  seedJob(root, { id: 'b3', branch: 'job/none', tip: null });
  const next = queue.retireJob(root, 'b3', { kind: 'operator', actor: null });
  assert.equal(next.landedAs, undefined);
  assert.equal(next.retiredBy.kind, 'operator');
});

test('a merge tip is never reported patch-equivalent (git cherry does not list merges)', () => {
  const fx = mkFixtureRepo();
  run(fx.dir, ['checkout', '-q', '-b', 'job/merge', 'main']);
  write(fx.dir, 'merged.txt', 'unintegrated merge side\n');
  run(fx.dir, ['add', '-A']);
  run(fx.dir, ['commit', '-qm', 'job: side']);
  run(fx.dir, ['checkout', '-q', 'main']);
  write(fx.dir, 'main-only.txt', 'main moved on\n');
  run(fx.dir, ['add', '-A']);
  run(fx.dir, ['commit', '-qm', 'main: moved on']);
  run(fx.dir, ['checkout', '-q', 'job/merge']);
  run(fx.dir, ['merge', '-q', '--no-ff', 'main', '-m', 'job: merge main']);
  const mergeTip = run(fx.dir, ['rev-parse', 'HEAD']).trim();
  const mainTip = run(fx.dir, ['rev-parse', 'main']).trim();

  const record = provenance.findLandedAs({ id: 'm1', branch: 'job/merge', tip: mergeTip }, {
    cwd: fx.dir, targetTip: mainTip,
  });
  assert.equal(record.detectedBy, 'unknown', 'a merge tip proves nothing by patch-id');
});

// --- One atomic write --------------------------------------------------------------------

test('landedAs and retiredBy are written by ONE writeJob — one write, no torn record', () => {
  const fx = mkFixtureRepo();
  const root = store();
  seedJob(root, { id: 'c1', branch: 'job/anc', tip: fx.ancTip });

  const realWrite = state.writeJsonAtomic;
  const writes = [];
  state.writeJsonAtomic = (file, obj) => {
    writes.push(path.basename(file));
    return realWrite(file, obj);
  };
  let next;
  try {
    next = queue.retireJob(root, 'c1', {
      kind: 'operator', actor: null, cwd: fx.dir, targetTip: fx.mainTip,
    });
  } finally {
    state.writeJsonAtomic = realWrite;
  }

  const jobWrites = writes.filter((name) => name === 'c1.json');
  assert.equal(jobWrites.length, 1, `the job record is written exactly once, saw ${JSON.stringify(writes)}`);
  assert.ok(next.retiredBy && next.landedAs, 'both fields travel in that one write');
  const onDisk = JSON.parse(fs.readFileSync(queue.jobFile(root, 'c1'), 'utf8'));
  assert.ok(onDisk.retiredBy, 'retiredBy is on disk');
  assert.ok(onDisk.landedAs, 'landedAs is on disk in the same record');
});

test('a supersede-retired job is not accounted for by retiredBy alone', () => {
  const fx = mkFixtureRepo();
  const root = store();
  seedJob(root, { id: 'c2', branch: 'job/unlanded', tip: fx.unlandedTip });

  const next = queue.retireJob(root, 'c2', {
    kind: 'superseded', jobId: 'c3', actor: null, cwd: fx.dir, targetTip: fx.mainTip,
  });
  assert.equal(next.retiredBy.kind, 'superseded');
  assert.equal(next.retiredBy.jobId, 'c3');
  assert.equal(next.landedAs, undefined, 'the newer job’s name is not a destination pointer');
});

// --- Bounded ----------------------------------------------------------------------------

test('one git child per candidate arm, no rev-list walk — 200 jobs', () => {
  const jobs = Array.from({ length: 200 }, (_, index) => ({
    id: `d${index}`, branch: `branch/${index}`, tip: `job-tip-${index}`,
  }));
  let probeCalls = 0;
  let cherryCalls = 0;
  let treeCalls = 0;
  const deadlineMs = hangGuardMsFor(__filename);
  const started = Date.now();
  for (const job of jobs) {
    const record = provenance.findLandedAs(job, {
      targetTip: 'target-tip',
      probe: () => { probeCalls += 1; return false; },
      cherry: () => { cherryCalls += 1; return new Set(); },
      // Distinct trees: the job's tree is never the target's, so nothing is proven and the arm
      // still asks exactly twice (job, then target).
      treeOf: (commit) => { treeCalls += 1; return commit === 'target-tip' ? 'T-target' : 'T-job'; },
    });
    assert.equal(record.detectedBy, 'unknown');
  }
  const elapsed = Date.now() - started;

  assert.equal(probeCalls, 200, 'exactly one ancestry probe per candidate');
  assert.equal(cherryCalls, 200, 'exactly one patch-id child per candidate');
  assert.equal(treeCalls, 400, 'at most two tree reads per candidate (the job, then the target)');
  assert.ok(elapsed < deadlineMs, `200 candidates finished in ${elapsed}ms, budget ${deadlineMs}ms`);
});

test('a 200-job fixture against a REAL repository finishes inside the pass deadline', () => {
  const fx = mkFixtureRepo();
  const jobs = Array.from({ length: 200 }, (_, index) => ({
    id: `r${index}`, branch: 'job/anc', tip: fx.ancTip,
  }));
  const deadlineMs = hangGuardMsFor(__filename);
  const started = Date.now();
  for (const job of jobs) {
    const record = provenance.findLandedAs(job, { cwd: fx.dir, targetTip: fx.mainTip });
    assert.equal(record.detectedBy, 'ancestor-proven');
    assert.equal(record.commit, fx.ancTip);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < deadlineMs, `200 real candidates finished in ${elapsed}ms, budget ${deadlineMs}ms`);
});

// --- the shared tree reader is the one in proof.js ----------------------------------------------

test('proof.treeOf is the tree reader the prober reuses (injected, not forked)', () => {
  const fx = mkFixtureRepo();
  const seen = [];
  const record = provenance.findLandedAs(
    { id: 't1', branch: 'job/rebased', tip: fx.rebasedTip },
    {
      cwd: fx.dir,
      targetTip: fx.rebasedMainTip,
      // Force the tree arm by disabling the two arms ahead of it in the order.
      probe: () => false,
      cherry: () => new Set(),
      treeOf: (commit) => { seen.push(commit); return proof.treeOf(fx.dir, commit); },
    },
  );
  assert.equal(record.detectedBy, 'tree-equal');
  assert.deepEqual(seen, [fx.rebasedTip, fx.rebasedMainTip], 'the job tree, then the target tree');
});
