'use strict';
// Acceptance: the WIRED production cancel path — `bin/land.js cancel` is where the destination
// pointer was left unwritten, and this file is the committed cover for the two branches that close it.
//
//   `land cancel <id>` on a `blocked` job goes through
//                 `queue.retireJob(root, id, { kind:'operator', cwd, targetTip })`. The prober is
//                 hoisted OUT of the queue mutex, and its record still travels inside the
//                 SAME single `writeJob` as `retiredBy` — asserted both against the real CLI
//                 (the record on disk) and in-process (one write, prober called outside the hold).
//   the dead-lease branch of the same verb goes through `queue.finishJob(..., { state:
//                 'canceled', ...proof.landedAsPatch(job, { cwd, targetTip }) })`, so a queued job
//                 carries `landedAs` BESIDE its `canceledBy`.
//   The no-fabrication half, on both branches: a job whose commit is NOT in the target
//                 gets NO `landedAs` FIELD at all (not `null`, not `unknown`) and keeps the
//                 `retiredBy`/`canceledBy` the branch already wrote. And a context-free caller (the
//                 sync-claim path), which passes neither `cwd` nor `targetTip`, has no reader at all —
//                 so it can spawn no git child and prove nothing.
//
// INTEGRATION tier: every case builds a real git repository under `os.tmpdir()` and spawns the real
// CLI (`bin/land.js cancel <id>`) against it, so this file must NOT live under `tests/`. The landing
// store is the fixture repository's own `<git-common-dir>/landing` — never this repository's.
//
// @test-inputs: ../lib/landing/provenance.js ../lib/landing/git.js ../lib/landing/queue/parts/02-main-red.js ../bin/land.js ../lib/landing/queue.js ../lib/landing/queue/init/01.js ../lib/landing/state.js ../../../tools/wait-for.js ../../../tools/git-test-env.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const mainRed = require('../lib/landing/queue/parts/02-main-red');
const provenance = require('../lib/landing/provenance');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

// The CLI itself, located the way `layout-literal-lint` requires (no `path.join(..., 'bin', ...)`).
const LAND = require.resolve('../bin/land.js');
const HANG_GUARD_MS = hangGuardMsFor(__filename);

// --- fixtures ----------------------------------------------------------------------------------

const tmpDirs = [];
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix) {
  // realpath: `bin/land.js` resolves its toplevel through `fs.realpathSync`, so the fixture is
  // realpath'd here too and both sides name the same store directory on every platform.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Cancel Wiring Test',
  GIT_AUTHOR_EMAIL: 'cancel-wiring@example.com',
  GIT_COMMITTER_NAME: 'Cancel Wiring Test',
  GIT_COMMITTER_EMAIL: 'cancel-wiring@example.com',
};

// A host /etc/gitconfig can install hooks for every repo; system config is off and the identity is in
// the environment, exactly as tests-integration/landing-provenance does.
function git(cwd, args) {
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
    git(dir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    /* expected: exit 1 is git's "not an ancestor" answer, which is data here, not a failure */
    void error;
    return false;
  }
}

//   main         : base
//   job/anc      : one commit, fast-forwarded onto main — its tip IS in the target (ancestry arm)
//   job/unlanded : one commit whose content is nowhere in main — nothing can prove it landed
function mkRepo() {
  const dir = mkTmp('landing-cancel-wiring-');
  git(dir, ['init', '-q', '-b', 'main', '.']);
  git(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  git(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  write(dir, 'base.txt', 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);

  git(dir, ['checkout', '-q', '-b', 'job/anc']);
  write(dir, 'anc.txt', 'work that landed\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'job: work that landed']);
  const ancTip = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '-q', '--ff-only', 'job/anc']);
  const mainTip = git(dir, ['rev-parse', 'HEAD']).trim();

  git(dir, ['checkout', '-q', '-b', 'job/unlanded', 'main']);
  write(dir, 'unlanded.txt', 'work nobody integrated\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'job: unlanded work']);
  const unlandedTip = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-q', 'main']);

  return { dir, ancTip, unlandedTip, mainTip };
}

// The CLI resolves its store as `<git-common-dir>/landing` (bin/land.js#context); this fixture has no
// worktrees, so the common dir is `<repo>/.git`.
function storeRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

// One job on disk, in the state the case needs — the queue's own writers, so the fixture is exactly
// what a runner would have left behind.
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

function readRecord(root, id) {
  return JSON.parse(fs.readFileSync(queue.jobFile(root, id), 'utf8'));
}

// A DEAD loopback endpoint — never the owner's live workbench (ports 3456/3457 are never touched by a
// test). Every `land` invocation wires repo-trust from CTM first and degrades OPEN when the read
// fails (lib/trusted-repos.js); this fixture has no `.ctm.json`, so no trust decision is ever made
// and the dead endpoint only keeps the test from depending on whatever is listening locally.
function landCli(repo, args) {
  return spawnSync(process.execPath, [LAND, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...sanitizedGitEnv(process.env),
      CTM_API_BASE_URL: 'http://127.0.0.1:1',
      CTM_TOKEN: '',
    },
    timeout: HANG_GUARD_MS,
  });
}

// --- the blocked branch (retireJob) ---------------------------------------------------------

test('land cancel on a BLOCKED job whose commit IS in the target writes ancestor-proven landedAs', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 'b1', branch: 'job/anc', tip: fx.ancTip });
  assert.ok(isAncestor(fx.dir, fx.ancTip, fx.mainTip), 'fixture: the job commit is in the target');

  const res = landCli(fx.dir, ['cancel', 'b1']);
  assert.equal(res.status, 0, `land cancel exited ${res.status}: ${res.stderr}`);
  assert.equal(res.stdout.trim(), 'job b1 canceled');

  const rec = readRecord(root, 'b1');
  assert.equal(rec.state, 'canceled');
  assert.equal(rec.retiredBy.kind, 'operator', 'the retirement is still recorded as the operator’s');
  assert.ok(rec.landedAs, 'a proven destination is written by the wired path');
  assert.deepEqual(
    Object.keys(rec.landedAs).sort(),
    ['at', 'branch', 'commit', 'detectedBy', 'jobId'],
    'the record shape, and nothing else',
  );
  assert.equal(rec.landedAs.detectedBy, 'ancestor-proven');
  assert.equal(rec.landedAs.commit, fx.ancTip, 'the real commit the target contains');
  assert.equal(rec.landedAs.jobId, 'b1');
  assert.equal(rec.landedAs.branch, 'job/anc');
  assert.match(rec.landedAs.at, /^\d{4}-\d{2}-\d{2}T/);
});

test('land cancel on a BLOCKED job whose commit is NOT in the target writes NO landedAs field', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 'b2', branch: 'job/unlanded', tip: fx.unlandedTip });
  assert.ok(!isAncestor(fx.dir, fx.unlandedTip, fx.mainTip), 'fixture: the job commit is not in the target');

  const res = landCli(fx.dir, ['cancel', 'b2']);
  assert.equal(res.status, 0, `land cancel exited ${res.status}: ${res.stderr}`);
  assert.equal(res.stdout.trim(), 'job b2 canceled');

  const rec = readRecord(root, 'b2');
  assert.equal(rec.state, 'canceled');
  assert.equal(rec.retiredBy.kind, 'operator', 'the operator’s retirement is kept');
  assert.equal('landedAs' in rec, false, 'an unproven job stays flagged — no field, not null, not unknown');
});

// --- the queued branch (finishJob) ----------------------------------------------------------

test('land cancel on a QUEUED job whose commit IS in the target writes landedAs beside canceledBy', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 'q1', branch: 'job/anc', tip: fx.ancTip, jobState: 'queued' });

  const res = landCli(fx.dir, ['cancel', 'q1']);
  assert.equal(res.status, 0, `land cancel exited ${res.status}: ${res.stderr}`);
  assert.equal(res.stdout.trim(), 'job q1 canceled');

  const rec = readRecord(root, 'q1');
  assert.equal(rec.state, 'canceled');
  assert.ok(rec.canceledBy && typeof rec.canceledBy.at === 'string', 'the direct cancel is recorded');
  assert.equal(typeof rec.canceledBy.pid, 'number');
  assert.equal(rec.retiredBy, undefined, 'the queued branch retires nothing');
  assert.ok(rec.landedAs, 'the queued-cancel gap this path closed');
  assert.equal(rec.landedAs.detectedBy, 'ancestor-proven');
  assert.equal(rec.landedAs.commit, fx.ancTip);
  assert.equal(rec.landedAs.jobId, 'q1');
  assert.equal(rec.landedAs.branch, 'job/anc');
});

test('land cancel on a QUEUED job whose commit is NOT in the target keeps canceledBy and no landedAs', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 'q2', branch: 'job/unlanded', tip: fx.unlandedTip, jobState: 'queued' });

  const res = landCli(fx.dir, ['cancel', 'q2']);
  assert.equal(res.status, 0, `land cancel exited ${res.status}: ${res.stderr}`);
  assert.equal(res.stdout.trim(), 'job q2 canceled');

  const rec = readRecord(root, 'q2');
  assert.equal(rec.state, 'canceled');
  assert.equal(typeof rec.canceledBy.pid, 'number', 'the cancel is still recorded');
  assert.equal('landedAs' in rec, false, 'no proof, no field');
});

// --- the hoist (prober outside the hold), one write -------------------------------------------

test('the prober runs OUTSIDE the queue mutex and the retired record is still ONE write', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 'h1', branch: 'job/anc', tip: fx.ancTip });

  const observed = [];
  const writes = [];
  let inHold = false;
  const realMutex = state.withMutex;
  const realWrite = state.writeJsonAtomic;
  state.withMutex = (mutexRoot, fn) => {
    inHold = true;
    try {
      return realMutex(mutexRoot, fn);
    } finally {
      inHold = false;
    }
  };
  state.writeJsonAtomic = (file, obj) => {
    writes.push([path.basename(file), inHold]);
    return realWrite(file, obj);
  };
  let next;
  try {
    next = queue.retireJob(root, 'h1', {
      kind: 'operator',
      actor: null,
      cwd: fx.dir,
      targetTip: fx.mainTip,
      // The injected reader records where the prober was called from: the hoist moved that call out of
      // `state.withMutex`, and this is the assertion that keeps it there.
      probe: () => {
        observed.push(inHold);
        return true;
      },
    });
  } finally {
    state.withMutex = realMutex;
    state.writeJsonAtomic = realWrite;
  }

  assert.deepEqual(observed, [false], 'the ancestry probe ran BEFORE the hold was taken');
  const jobWrites = writes.filter(([name]) => name === 'h1.json');
  assert.equal(jobWrites.length, 1, `the job record is written exactly once, saw ${JSON.stringify(writes)}`);
  assert.equal(jobWrites[0][1], true, 'that one write happens inside the hold, as the mutex requires');
  assert.ok(next.retiredBy && next.landedAs, 'both fields travel in that one write');
  const onDisk = readRecord(root, 'h1');
  assert.ok(onDisk.retiredBy, 'retiredBy is on disk');
  assert.equal(onDisk.landedAs.detectedBy, 'ancestor-proven', 'landedAs is on disk in the same record');
});

test('a context-free caller (the sync claim path) has no reader, proves nothing, spawns no git', () => {
  const fx = mkRepo();
  const root = storeRoot(fx.dir);
  seedJob(root, { id: 's1', branch: 'job/anc', tip: fx.ancTip });

  // The mutex-free body is what `retireSupersededForBranch` calls under the hold it already owns, and
  // it is given no repository context at all: `cwd`/`targetTip` are absent, so provenance builds no
  // ancestry/cherry/tree reader (`ancestryReader(null, …)` -> null) and cannot spawn a git child.
  const retired = mainRed.retireJobLocked(root, 's1', { kind: 'operator' });
  assert.equal(retired.state, 'canceled');
  assert.equal('landedAs' in retired, false, 'nothing is proven and nothing is fabricated');
  assert.equal('landedAs' in readRecord(root, 's1'), false);

  // The property stated directly on the prober, so a future reader of the reader-null case has it: no
  // context means no arm can run at all.
  assert.equal(
    provenance.landedAsOf({ id: 'x', branch: 'job/anc', tip: fx.ancTip }, {}),
    null,
    'without cwd/targetTip every arm is inert — the sync-claim path runs 0 git children',
  );
});
