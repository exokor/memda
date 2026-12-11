'use strict';

// The startup sweep for orphaned `precommit-staged.*` snapshot worktrees
// (tools/precommit-staged-sweep.js), and the SIGTERM/EXIT traps in tools/pre-commit-hook.sh that are
// supposed to make them unnecessary.
//
// WHY: the hook materializes the staged index as a LOCKED, detached worktree and its only cleanup is
// an EXIT trap. A hook killed by SIGKILL (a CTM restart, tools/bounded.js's SIGTERM-then-SIGKILL, a
// session teardown) never runs that trap, and orphaned snapshots pile up -- most still
// locked, which is exactly the state `git worktree prune` cannot reclaim. The sweep is what makes the
// pile-up self-healing; the traps are what stop it growing.
//
// Two halves, deliberately separate:
// 1. the SWEEP'S RULES, unit-tested in process against a throwaway git fixture in a tmpdir --
// liveness and the process scan are injected, so no assertion here depends on a host process;
// 2. the HOOK'S TRAPS, proved by running the REAL hook over a stub fixture (the same shape
// tests/fast-precommit.test.js uses) and SIGTERM-ing it mid-gate.
//
// Every git spawn goes through tools/git-test-env.js, and the
// fixture repo is a fresh tmpdir, so this suite never touches the real repository. No project
// directory is ever spelled here (lint/layout-literal-lint.js): the bin directory NAME comes from the
// tree itself, never from a literal.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../tools/wait-for');
const test = require('node:test');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { REQUIRED_FILES } = require('../tools/test-broker-protocol');
const { resolveBinDir } = require('../packages/shared/repo-root');
const {
  SNAPSHOT_SUBJECT,
  candidateKind,
  isCandidatePath,
  main,
  parseArgs,
  parseLockPid,
  parseWorktreeList,
  pathIsInUse,
  pidAlive,
  sweep,
  treeIsStale,
} = require('../tools/precommit-staged-sweep');
const { BASE_LOCK_REASON } = require('../tools/lib-precommit-base-rerun');

const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_BIN = resolveBinDir(__dirname, { root: REPO_ROOT });
const BIN_DIR_NAME = path.basename(REAL_BIN);
const REAL_HOOK = path.join(REAL_BIN, 'pre-commit-hook.sh');
const WORKTREES = '.worktrees';
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
// Above Linux's PID_MAX_LIMIT (4194304), so `process.kill(pid, 0)` is always ESRCH: a pid that is
// provably dead without depending on what is running on this host.
const DEAD_PID = 4194305;
const FAST_STARTED_LINE = '[fast-stub] started';

// ── the fixture ─────────────────────────────────────────────────────────────────────────────────

function run(cwd, args, env) {
  return execFileSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8' });
}

function git(root, args, env) {
  return run(root, ['git', ...args], env);
}

function makeRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-staged-sweep-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  git(root, ['init', '-q', '-b', 'main'], env);
  git(root, ['config', 'user.email', 'fixture@example.com'], env);
  git(root, ['config', 'user.name', 'Fixture'], env);
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(root, ['add', '-A'], env);
  git(root, ['commit', '-q', '-m', 'seed'], env);
  return { root, env };
}

/** Set every non-symlink entry's mtime `ageMs` into the past (a snapshot nothing has touched since). */
function ageTree(dir, ageMs) {
  const stamp = new Date(Date.now() - ageMs);
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) stack.push(full);
      fs.utimesSync(full, stamp, stamp);
    }
  }
  fs.utimesSync(dir, stamp, stamp);
}

function commitTree(root, env, parents, message) {
  const tree = git(root, ['rev-parse', 'HEAD^{tree}'], env).trim();
  const args = ['commit-tree', tree];
  for (const parent of parents) args.push('-p', parent);
  args.push('-m', message);
  return git(root, args, env).trim();
}

/**
 * A snapshot worktree exactly as tools/pre-commit-hook.sh creates one: detached at a throwaway commit
 * whose subject is the snapshot subject, locked with the gate-pid reason, under `.worktrees`.
 * `name` may carry a subdirectory (`sub/precommit-staged.X`) to exercise the parent-directory rule.
 */
function addSnapshot(root, env, name, options = {}) {
  const parent = git(root, ['rev-parse', 'HEAD'], env).trim();
  const snapshot = commitTree(root, env, [parent], options.subject || SNAPSHOT_SUBJECT);
  const head = options.extraCommit ? commitTree(root, env, [snapshot], options.extraCommit) : snapshot;
  const dir = path.join(root, WORKTREES, name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const pid = options.pid === undefined ? DEAD_PID : options.pid;
  const reason = options.reason === undefined ? `pre-commit gate pid ${pid}` : options.reason;
  git(root, ['worktree', 'add', '--detach', '--lock', '--reason', reason, '--quiet', dir, head], env);
  if (options.deleteGitFile) fs.rmSync(path.join(dir, '.git'));
  if (options.ageMs) ageTree(dir, options.ageMs);
  return { dir, snapshot, head };
}

/**
 * A `precommit-base.*` worktree exactly as tools/lib-precommit-base-rerun.js creates one: detached at a
 * real commit of the repository, locked with the base-rerun reason (owner pid). `unreachableHead`
 * parks HEAD on a commit no ref reaches -- a human's dangling work, which the sweep must keep.
 */
function addBaseWorktree(root, env, name, options = {}) {
  const base = options.base || git(root, ['rev-parse', 'HEAD'], env).trim();
  const head = options.unreachableHead ? commitTree(root, env, [], 'dangling human work') : base;
  const dir = path.join(root, WORKTREES, name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const pid = options.pid === undefined ? DEAD_PID : options.pid;
  const reason = options.reason === undefined ? BASE_LOCK_REASON(pid) : options.reason;
  git(root, ['worktree', 'add', '--detach', '--lock', '--reason', reason, '--quiet', dir, head], env);
  if (options.ageMs) ageTree(dir, options.ageMs);
  return { dir, head };
}


function worktreePaths(root, env) {
  return parseWorktreeList(git(root, ['worktree', 'list', '--porcelain'], env)).map((entry) => entry.path);
}

/** Every sweep in process: liveness and the process scan are injected, so nothing here depends on
 * what happens to be running on this host. */
function sweepFixture(root, env, overrides = {}) {
  return sweep({ repo: root, env, alive: () => false, processPaths: () => [], ...overrides });
}

function captureStreams() {
  const out = [];
  const err = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  return {
    stdout: () => out.join(''),
    stderr: () => err.join(''),
    restore: () => { process.stdout.write = originalOut; process.stderr.write = originalErr; },
  };
}

// ── the readers ─────────────────────────────────────────────────────────────────────────────────

test('parseWorktreeList reads the porcelain records, including the lock reason', () => {
  const entries = parseWorktreeList([
    'worktree /repo',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /repo/.worktrees/precommit-staged.Ab12Cd',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    'locked pre-commit gate pid 4242',
    '',
    'worktree /repo/.worktrees/land-x',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    '',
  ].join('\n'));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].lockedReason, null);
  assert.equal(entries[1].lockedReason, 'pre-commit gate pid 4242');
  assert.equal(entries[1].head, '2222222222222222222222222222222222222222');
  assert.equal(entries[2].lockedReason, null);
});

test('isCandidatePath accepts precommit-staged.<alnum> and precommit-base.<alnum>, directly inside .worktrees', () => {
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-staged.Ab12Cd'), true);
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-staged.0'), true);
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-base.Ab12Cd'), true);
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-base.0'), true);
  assert.equal(isCandidatePath('/repo/.worktrees/land-x'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/nightly-gate.a1'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/verify-abc'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-staged-x'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/sub/precommit-staged.Ab12Cd'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/sub/precommit-base.Ab12Cd'), false);
  assert.equal(isCandidatePath('/repo/precommit-base.Ab12Cd'), false);
  assert.equal(isCandidatePath('/repo/.worktrees/precommit-base.ab-cd'), false);
});

test('candidateKind names the two kinds and refuses everything else', () => {
  assert.equal(candidateKind('/repo/.worktrees/precommit-staged.Ab12Cd'), 'staged');
  assert.equal(candidateKind('/repo/.worktrees/precommit-base.Ab12Cd'), 'base');
  assert.equal(candidateKind('/repo/.worktrees/land-x'), null);
  assert.equal(candidateKind('/repo/precommit-base.Ab12Cd'), null);
  assert.equal(candidateKind(''), null);
  assert.equal(candidateKind(null), null);
});

test('parseLockPid reads the gate pid and the base-rerun pid, and refuses anything else', () => {
  assert.equal(parseLockPid('pre-commit gate pid 1234'), 1234);
  assert.equal(parseLockPid('pre-commit base rerun pid 4321'), 4321);
  assert.equal(parseLockPid('pre-commit gate pid 0'), null);
  assert.equal(parseLockPid('pre-commit base rerun pid 0'), null);
  assert.equal(parseLockPid('a human locked this'), null);
  assert.equal(parseLockPid(''), null);
  assert.equal(parseLockPid(null), null);
  assert.equal(parseLockPid(undefined), null);
});

test('pidAlive reports a live pid as alive and a reaped child as dead', () => {
  assert.equal(pidAlive(process.pid), true);
  const reaped = spawnSync(process.execPath, ['-e', '']);
  assert.equal(reaped.status, 0);
  assert.equal(pidAlive(reaped.pid), false, 'a reaped child is dead');
  assert.equal(pidAlive(DEAD_PID), false, 'a pid above PID_MAX_LIMIT is dead');
});

test('pathIsInUse matches the directory itself and anything under it, and nothing else', () => {
  const target = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-in-use-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-in-use-')));
  try {
    assert.equal(pathIsInUse(target, []), false);
    assert.equal(pathIsInUse(target, [target]), true);
    assert.equal(pathIsInUse(target, [path.join(target, 'nested', 'file')]), true);
    assert.equal(pathIsInUse(target, [outside]), false);
    assert.equal(pathIsInUse(target, [`${target}-sibling`]), false, 'a prefix that is not a path segment is not a match');
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('treeIsStale is false for a fresh file, true once everything is old, and true for a missing dir', (t) => {
  const { root } = makeRepo(t);
  const dir = path.join(root, 'tree');
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'file.txt'), 'x\n');
  assert.equal(treeIsStale(dir, Date.now()), false);
  ageTree(dir, THREE_HOURS_MS);
  assert.equal(treeIsStale(dir, Date.now()), true);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(treeIsStale(dir, Date.now()), true, 'a directory that is already gone counts as old');
});

// ── removal and the rules around it ─────────────────────────────────────────────────────────────

test('an old, dead-pid, locked snapshot worktree is removed and drops out of the worktree list', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.AAAA', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  assert.equal(worktreePaths(root, env).includes(snapshot.dir), true);

  const result = sweepFixture(root, env);

  assert.equal(result.scanned, 1);
  assert.deepEqual(result.removed, [{ path: snapshot.dir, how: 'worktree-remove' }]);
  assert.deepEqual(result.kept, []);
  assert.equal(fs.existsSync(snapshot.dir), false);
  assert.equal(worktreePaths(root, env).includes(snapshot.dir), false);
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-staged.AAAA'), false);
});

test('a fresh snapshot (< 2 h) is kept', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.BBBB', { pid: DEAD_PID });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: snapshot.dir, reason: 'fresh' }]);
  assert.equal(fs.existsSync(snapshot.dir), true);
  assert.equal(worktreePaths(root, env).includes(snapshot.dir), true);
});

test('a snapshot whose lock pid is alive is kept', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.CCCC', { pid: process.pid, ageMs: THREE_HOURS_MS });

  const result = sweep({ repo: root, env, alive: (pid) => pid === process.pid, processPaths: () => [] });

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: snapshot.dir, reason: 'pid-alive' }]);
  assert.equal(fs.existsSync(snapshot.dir), true);
});

test('a snapshot carrying an extra commit on top of it is kept, with the reason "unreachable"', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.DDDD', {
    pid: DEAD_PID, ageMs: THREE_HOURS_MS, extraCommit: 'work a human parked here',
  });
  assert.equal(git(root, ['log', '-1', '--format=%s', snapshot.head], env).trim(), 'work a human parked here');

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: snapshot.dir, reason: 'unreachable' }]);
  assert.equal(fs.existsSync(snapshot.dir), true);
});

test('a snapshot whose .git file is gone (the cut-off cleanup) is unregistered and its directory removed', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.EEEE', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  fs.rmSync(path.join(snapshot.dir, '.git'));
  assert.equal(fs.existsSync(path.join(snapshot.dir, 'seed.txt')), true, 'the tree is still there');

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, [{ path: snapshot.dir, how: 'prune' }]);
  assert.equal(fs.existsSync(snapshot.dir), false);
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-staged.EEEE'), false);
});

test('a snapshot whose directory is already gone is unregistered', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.FFFF', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  fs.rmSync(snapshot.dir, { recursive: true, force: true });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, [{ path: snapshot.dir, how: 'prune' }]);
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-staged.FFFF'), false);
});

test('a worktree that is not named precommit-staged.* is never touched', (t) => {
  const { root, env } = makeRepo(t);
  const land = addSnapshot(root, env, 'land-x', { ageMs: THREE_HOURS_MS });
  const nightly = addSnapshot(root, env, 'nightly-gate.a1b2', { ageMs: THREE_HOURS_MS });
  const wrongParent = addSnapshot(root, env, 'sub/precommit-staged.ZZZZ', { ageMs: THREE_HOURS_MS });

  const result = sweepFixture(root, env);

  assert.equal(result.scanned, 0, 'none of these is a candidate');
  assert.deepEqual(result.removed, []);
  for (const entry of [land, nightly, wrongParent]) {
    assert.equal(fs.existsSync(entry.dir), true, `${entry.dir} survives`);
    assert.equal(worktreePaths(root, env).includes(entry.dir), true);
  }
});

test('a node_modules symlink inside the snapshot survives, and its target is never walked', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.GGGG', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const install = path.join(root, 'outside-install');
  fs.mkdirSync(path.join(install, 'node_modules'), { recursive: true });
 // Fresh on purpose: if the walk followed this symlink, the snapshot would look young and be kept.
  fs.writeFileSync(path.join(install, 'node_modules', 'index.js'), 'module.exports = 1;\n');
  fs.symlinkSync(install, path.join(snapshot.dir, 'node_modules'), 'dir');

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, [{ path: snapshot.dir, how: 'worktree-remove' }]);
  assert.equal(fs.existsSync(snapshot.dir), false);
  assert.equal(fs.existsSync(install), true, 'the symlink target is never removed');
  assert.equal(fs.existsSync(path.join(install, 'node_modules', 'index.js')), true);
  assert.equal(fs.readFileSync(path.join(install, 'node_modules', 'index.js'), 'utf8'), 'module.exports = 1;\n');
});

test('--max 1 removes exactly one candidate per run', (t) => {
  const { root, env } = makeRepo(t);
  const first = addSnapshot(root, env, 'precommit-staged.HHHH', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const second = addSnapshot(root, env, 'precommit-staged.IIII', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });

  const result = sweepFixture(root, env, { max: 1 });

  assert.equal(result.removed.length, 1);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].reason, 'max');
  const survivors = [first.dir, second.dir].filter((dir) => fs.existsSync(dir));
  assert.equal(survivors.length, 1);
  assert.equal(result.kept[0].path, survivors[0]);
});

test('the wall deadline stops the run between steps and nothing is removed', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.OPQR', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  let tick = 0;
  const clock = () => (tick += 1000);

  const result = sweepFixture(root, env, { deadlineMs: 2500, now: clock });

  assert.equal(result.deadlineReached, true);
  assert.deepEqual(result.removed, []);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].reason, 'deadline');
  assert.equal(fs.existsSync(snapshot.dir), true);
});

test('a process scan that cannot run or that names the path keeps the candidate', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.JJJJ', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });

  assert.deepEqual(sweepFixture(root, env, { processPaths: () => null }).kept, [{ path: snapshot.dir, reason: 'scan-unavailable' }]);
  assert.deepEqual(sweepFixture(root, env, { processPaths: () => [snapshot.dir] }).kept, [{ path: snapshot.dir, reason: 'in-use' }]);
  assert.deepEqual(
    sweepFixture(root, env, { processPaths: () => [path.join(snapshot.dir, 'nested', 'x.js')] }).kept,
    [{ path: snapshot.dir, reason: 'in-use' }],
  );
  assert.equal(fs.existsSync(snapshot.dir), true);
});

test('a snapshot with a different HEAD subject is kept', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.KKKK', {
    pid: DEAD_PID, ageMs: THREE_HOURS_MS, subject: 'some other commit',
  });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.kept, [{ path: snapshot.dir, reason: 'subject' }]);
  assert.equal(fs.existsSync(snapshot.dir), true);
});

// ── the precommit-base.* kind (tools/lib-precommit-base-rerun.js) ──────────────────────────────────
//
// The base-rerun worktree shares the failure mode: its `finally` is the only reclaimer, so a SIGKILL
// mid-rerun leaves it registered. The sweep must prove it dead from its own lock reason, and it must
// NEVER touch one whose HEAD is not reachable from a ref (that is not this module's worktree).

/** The child prints this EXACT line once the worktree is fully created and it is blocked inside the
 * rerun. The test waits for it before its SIGKILL (see below): `git worktree list` shows a worktree
 * as soon as `git worktree add` REGISTERS it, which is BEFORE it has checked the tree out, so a kill
 * on that weaker signal leaves `git worktree add` -- a grandchild that outlives the killed child --
 * still writing files whose mtimes then stay fresh through the test's ageTree(). */
const BASE_RERUN_BLOCKED_LINE = '[base-rerun-child] worktree added; blocking inside the rerun';

/** A child that calls the REAL runFailedFilesOnBase (so the lock argv is produced by the module under
 * test, not re-spelled here), lets it create the worktree, and then blocks inside the rerun until a
 * SIGKILL lands -- exactly the bounded.js / CTM-restart / session-teardown shape. */
const BASE_RERUN_CHILD = `
'use strict';
const { execFileSync } = require('node:child_process');
const [libPath, repoRoot, base] = process.argv.slice(2);
const { runFailedFilesOnBase } = require(libPath);
const runCheck = async (check) => {
  if (check.name === 'base-worktree-add') {
    execFileSync(check.argv[0], check.argv.slice(1), { cwd: check.cwd, env: process.env, stdio: 'ignore' });
    return { name: check.name, code: 0, killed: false, output: '' };
  }
 // A live timer, not a bare pending promise: a promise alone leaves the event loop empty and node
 // exits by itself, which would race the test's SIGKILL.
  console.log(${JSON.stringify(BASE_RERUN_BLOCKED_LINE)});
  return new Promise((resolve) => setTimeout(resolve, 120000));
};
runFailedFilesOnBase({
  root: repoRoot, base, repoRoot, canonical: '', project: 'ctm', files: ['made-up.test.js'],
  remainingMs: 600000, projectDirs: {},
  runnerFor: () => ({ dir: repoRoot, strip: '', prefix: [] }),
  rootRunnerArgv: () => ['node', '-e', ''],
  prepareRootInvocation: async () => null,
  runCheck,
}).catch(() => {});
`;

test('a SIGKILLed base rerun leaves a precommit-base.* worktree that the next sweep reclaims', async (t) => {
  const { root, env } = makeRepo(t);
  const base = git(root, ['rev-parse', 'HEAD'], env).trim();
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-base-rerun-child-'));
  t.after(() => fs.rmSync(scriptDir, { recursive: true, force: true }));
  const script = path.join(scriptDir, 'child.js');
  fs.writeFileSync(script, BASE_RERUN_CHILD);
  const libPath = path.join(REAL_BIN, 'lib-precommit-base-rerun.js');
  const child = spawn(process.execPath, [script, libPath, root, base], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch (error) {
 // REPORT: the child is normally already reaped below; a SIGKILL against a gone pid is not a
 // failure here -- the exit-signal assertion is the verdict.
 /* expected: the child has already exited (ESRCH) */
    }
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });

 // tools/wait-for.js: a condition wait under the file's default hang guard.
  await waitFor(() => git(root, ['worktree', 'list', '--porcelain'], env).includes(`precommit-base.`),
    { label: 'the child created its base worktree' });
 // ...and then wait for the child itself to say the worktree is fully created and it is blocked
 // inside the rerun. The listing above appears at REGISTRATION, before `git worktree add` changed
 // into the new directory and wrote the tree; SIGKILLing on that weaker signal leaves that git (a
 // grandchild the kill does not reach) still writing files, so their mtimes stay fresh through the
 // ageTree() below and the sweep then -- correctly -- answers 'fresh' and keeps the worktree. The
 // marker is printed only after `runFilesAtRev`'s `git worktree add` call has returned (the process
 // is reaped), which is the quiescence this test needs.
  await waitFor(() => out.includes(BASE_RERUN_BLOCKED_LINE),
    { label: 'the child blocked inside the rerun (its base worktree is fully created)' });
  const dirName = fs.readdirSync(path.join(root, WORKTREES)).filter((name) => name.startsWith('precommit-base.'))[0];
  const dir = path.join(root, WORKTREES, dirName);
 // The lock reason names the CHILD's pid: proof the argv came from the module under test's own code.
  assert.match(git(root, ['worktree', 'list', '--porcelain'], env),
    new RegExp(`^locked pre-commit base rerun pid ${child.pid}$`, 'm'), 'the worktree is locked with the child pid');

  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  process.kill(child.pid, 'SIGKILL');
  const killed = await exited;
  assert.equal(killed.signal, 'SIGKILL', `the child was killed mid-rerun\n${out}`);

 // The kill skipped the `finally`: the worktree is still registered and its directory is still there.
  assert.equal(fs.existsSync(dir), true, 'the worktree directory survived the kill');
  assert.equal(worktreePaths(root, env).includes(dir), true, 'and stayed registered');

  ageTree(dir, THREE_HOURS_MS);
  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, [{ path: dir, how: 'worktree-remove' }]);
  assert.equal(fs.existsSync(dir), false, 'the next sweep removed the directory');
  assert.equal(worktreePaths(root, env).includes(dir), false, 'and deregistered the worktree');
});

test('a precommit-base.* worktree whose owner pid is alive is kept', (t) => {
  const { root, env } = makeRepo(t);
  const base = addBaseWorktree(root, env, 'precommit-base.AAAA', { pid: process.pid, ageMs: THREE_HOURS_MS });

  const result = sweep({ repo: root, env, alive: (pid) => pid === process.pid, processPaths: () => [] });

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: base.dir, reason: 'pid-alive' }]);
  assert.equal(fs.existsSync(base.dir), true);
});

test('a precommit-base.* worktree whose HEAD is not reachable from a ref is kept (not ours)', (t) => {
  const { root, env } = makeRepo(t);
  const base = addBaseWorktree(root, env, 'precommit-base.BBBB', { pid: DEAD_PID, ageMs: THREE_HOURS_MS, unreachableHead: true });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: base.dir, reason: 'unreachable' }]);
  assert.equal(fs.existsSync(base.dir), true);
});

test('a precommit-base.* worktree with no parseable owner pid is kept (cannot prove death)', (t) => {
  const { root, env } = makeRepo(t);
  const base = addBaseWorktree(root, env, 'precommit-base.CCCC', { reason: 'a human locked this', ageMs: THREE_HOURS_MS });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, [{ path: base.dir, reason: 'lock-unparsed' }]);
  assert.equal(fs.existsSync(base.dir), true);
});

test('a precommit-base.* worktree whose directory is already gone is unregistered', (t) => {
  const { root, env } = makeRepo(t);
  const base = addBaseWorktree(root, env, 'precommit-base.DDDD', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  fs.rmSync(base.dir, { recursive: true, force: true });

  const result = sweepFixture(root, env);

  assert.deepEqual(result.removed, [{ path: base.dir, how: 'prune' }]);
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-base.DDDD'), false);
});

test('one sweep reclaims a dead staged snapshot and a dead base worktree (shared --max)', (t) => {
  const { root, env } = makeRepo(t);
  const staged = addSnapshot(root, env, 'precommit-staged.SSSS', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const base = addBaseWorktree(root, env, 'precommit-base.EEEE', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });

  const result = sweepFixture(root, env);

  assert.equal(result.scanned, 2);
  assert.deepEqual(result.removed.map((row) => row.path).sort(), [staged.dir, base.dir].sort());
  assert.equal(fs.existsSync(staged.dir), false);
  assert.equal(fs.existsSync(base.dir), false);
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-'), false);
});

test('--max bounds both kinds together (a max of 1 leaves the other kind alone)', (t) => {
  const { root, env } = makeRepo(t);
  const staged = addSnapshot(root, env, 'precommit-staged.TTTT', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const base = addBaseWorktree(root, env, 'precommit-base.FFFF', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });

  const result = sweepFixture(root, env, { max: 1 });

  assert.equal(result.removed.length, 1);
  assert.equal(result.kept.length, 1);
  const survivors = [staged.dir, base.dir].filter((dir) => fs.existsSync(dir));
  assert.equal(survivors.length, 1);
});

// ── the CLI ─────────────────────────────────────────────────────────────────────────────────────

test('parseArgs reads --repo, --max, --deadline-ms and --json, and refuses anything else', () => {
  assert.deepEqual(parseArgs(['--repo', '/r']), { repo: '/r', json: false });
  assert.deepEqual(parseArgs(['--repo', '/r', '--max', '1', '--deadline-ms', '50', '--json']),
    { repo: '/r', max: 1, deadlineMs: 50, json: true });
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(['--repo']), /usage/);
  assert.throws(() => parseArgs(['--repo', '/r', '--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--repo', '/r', '--max', 'x']), /--max/);
});

test('the CLI is silent and exits 0 when there is nothing to sweep', (t) => {
  const { root, env } = makeRepo(t);
  const capture = captureStreams();
  let code;
  try {
    code = main(['--repo', root], { env, alive: () => false, processPaths: () => [] });
  } finally {
    capture.restore();
  }
  assert.equal(code, 0);
  assert.equal(capture.stdout(), '');
  assert.equal(capture.stderr(), '');
});

test('the CLI prints one summary line on stderr when it removed something', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.LLLL', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const capture = captureStreams();
  let code;
  try {
    code = main(['--repo', root], { env, alive: () => false, processPaths: () => [] });
  } finally {
    capture.restore();
  }
  assert.equal(code, 0);
  assert.equal(capture.stdout(), '');
  assert.match(capture.stderr(), /\[pre-commit\] swept 1 stale precommit worktree\(s\)\n/);
  assert.equal(fs.existsSync(snapshot.dir), false);
});

test('--json reports every decision on stdout and says nothing on stderr', (t) => {
  const { root, env } = makeRepo(t);
  const snapshot = addSnapshot(root, env, 'precommit-staged.MMMM', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  const capture = captureStreams();
  let code;
  try {
    code = main(['--repo', root, '--json'], { env, alive: () => false, processPaths: () => [] });
  } finally {
    capture.restore();
  }
  assert.equal(code, 0);
  assert.equal(capture.stderr(), '');
  const report = JSON.parse(capture.stdout());
  assert.equal(report.scanned, 1);
  assert.deepEqual(report.removed, [{ path: snapshot.dir, how: 'worktree-remove' }]);
});

test('the CLI refuses to run without --repo', () => {
  const capture = captureStreams();
  let code;
  try {
    code = main([]);
  } finally {
    capture.restore();
  }
  assert.equal(code, 2);
  assert.match(capture.stderr(), /usage: precommit-staged-sweep\.js --repo/);
});

// ── the hook: traps and the startup sweep, against a stub fixture ────────────────────────────────

function fastRunnerStub({ sleep }) {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "const rootArg = args[args.indexOf('--root') + 1];",
    "fs.writeFileSync(path.join(rootArg, 'fast-started'), 'yes\\n');",
    `console.log('${FAST_STARTED_LINE}');`,
    sleep ? 'setTimeout(() => {}, 120000);' : 'process.exit(0);',
    '',
  ].join('\n');
}

function gateStub() {
  return [
    '#!/bin/bash',
    '# MODE_COMMIT MODE_STAGED_SNAPSHOT --plan-base: the hook feature-probes these strings.',
    'set -uo pipefail',
    'echo "[test-gate-stub] args=$*"',
    'echo "[test-gate] VERDICT: PASS"',
    'exit 0',
    '',
  ].join('\n');
}

/** The hook fixture tests/fast-precommit.test.js uses: real hook and broker files, stubbed checks. */
function makeHookFixture(t, { sleep }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-staged-hook-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  const binDir = path.join(root, BIN_DIR_NAME);
  run(root, ['git', 'init', '-q', '-b', 'main'], env);
  run(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  run(root, ['git', 'config', 'user.name', 'Fixture'], env);
  fs.mkdirSync(binDir, { recursive: true });
  for (const file of REQUIRED_FILES) {
    const target = path.resolve(root, BIN_DIR_NAME, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(REAL_BIN, file), target);
  }
  fs.copyFileSync(REAL_HOOK, path.join(binDir, 'pre-commit-hook.sh'));
  for (const file of ['program-precheck-mode.js', 'lib-tree-subs.sh', 'deps-doctor.js', 'lib-precommit-sentinel.sh',
    'precommit-staged-sweep.js', 'git-test-env.js']) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(binDir, file));
  }
  fs.writeFileSync(path.join(binDir, 'fast-precommit.js'), fastRunnerStub({ sleep }));
  fs.writeFileSync(path.join(binDir, 'test-gate.sh'), gateStub());
  fs.chmodSync(path.join(binDir, 'test-gate.sh'), 0o755);
 // The privacy scan is not what this fixture covers: stubs, exactly like the sibling suite.
  fs.writeFileSync(path.join(binDir, 'check-isolated-commit.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  fs.mkdirSync(path.join(binDir, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(binDir, 'privacy', 'cli.js'),
    "#!/usr/bin/env node\nif (process.argv[2] === 'commit-base') process.stdout.write(require('node:child_process').execFileSync('git', ['-C', process.argv[process.argv.indexOf('--repo') + 1], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());\nprocess.exit(0);\n");
  run(root, [process.execPath, path.join(BIN_DIR_NAME, 'test-broker-protocol.js'), '--write-manifest'], env);
  fs.writeFileSync(path.join(root, 'marker.txt'), 'seed\n');
  run(root, ['git', 'add', '-A'], env);
  run(root, ['git', 'commit', '-q', '-m', 'seed'], env);
  return { root, env };
}

function runHook(root, env) {
  try {
    return { status: 0, out: run(root, ['bash', path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh')], env) };
  } catch (error) {
    return { status: error.status === undefined ? 1 : error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

test('the hook sweeps a stale snapshot left by an earlier killed run, before it creates its own', (t) => {
  const { root, env } = makeHookFixture(t, { sleep: false });
  const stale = addSnapshot(root, env, 'precommit-staged.NNNN', { pid: DEAD_PID, ageMs: THREE_HOURS_MS });
  fs.writeFileSync(path.join(root, 'marker.txt'), 'change\n');
  run(root, ['git', 'add', 'marker.txt'], env);

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[pre-commit\] ok \(fast mode\)/);
  assert.equal(fs.existsSync(stale.dir), false, 'the startup sweep reclaimed it');
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-staged.NNNN'), false);
});

test('the hook installs INT/TERM/HUP traps whose handlers exit 128+signal, EXIT still owning cleanup', () => {
  const hook = fs.readFileSync(REAL_HOOK, 'utf8');
  assert.match(hook, /^trap 'exit 130' INT$/m);
  assert.match(hook, /^trap 'exit 143' TERM$/m);
  assert.match(hook, /^trap 'exit 129' HUP$/m);
  assert.match(hook, /^trap cleanup_staged_tmp EXIT$/m);
 // …and cleanup_staged_tmp ignores further signals and UNLOCKS FIRST, before any slow step.
  const body = hook.slice(hook.indexOf('cleanup_staged_tmp() {'), hook.indexOf('\ntrap cleanup_staged_tmp EXIT'));
  assert.match(body, /trap '' INT TERM HUP/);
  const unlock = body.indexOf('worktree unlock "$STAGED_TMP"');
  assert.ok(unlock > -1, 'cleanup_staged_tmp unlocks the snapshot');
  for (const later of ['rm -f "${GATE_LOG:-}"', 'worktree remove --force --force']) {
    assert.ok(body.indexOf(later) > unlock, `${later} comes after the unlock`);
  }
});

test('a SIGTERM mid-gate removes the staged worktree and exits 143', async (t) => {
  const { root, env } = makeHookFixture(t, { sleep: true });
  fs.writeFileSync(path.join(root, 'marker.txt'), 'change\n');
  run(root, ['git', 'add', 'marker.txt'], env);
  const stagedParent = path.join(root, WORKTREES);

 // Its own process group, so the SIGTERM reaches the sleeping runner too: bash runs its TERM trap
 // only once the foreground child has exited, which is exactly the teardown this must survive.
  const child = spawn('bash', [path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh')], {
    cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let staged = null;
  let signalled = false;
  const signalOnce = () => {
    if (signalled) return;
    signalled = true;
    staged = fs.readdirSync(stagedParent).filter((name) => name.startsWith('precommit-staged.'));
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
 // REPORT: the hook exited on its own first; the exit-code assertion below will say so.
      output += `[test] SIGTERM not delivered: ${error.message}\n`;
    }
  };
  child.stdout.on('data', (chunk) => { output += chunk; if (output.includes(FAST_STARTED_LINE)) signalOnce(); });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
 // The hook is normally already reaped here; a SIGKILL against a group that is gone is not
 // something this test can fail on -- the exit-code assertion above is the verdict.
 /* expected: the process group has already exited (ESRCH) */
    }
  });

  const exit = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));

  assert.equal(exit.code, 143, `expected 143 (128+SIGTERM), got ${exit.code}/${exit.signal}\n${output}`);
  assert.equal(staged.length, 1, `the hook had materialized a snapshot\n${output}`);
  assert.equal(fs.existsSync(path.join(stagedParent, staged[0])), false, 'the EXIT trap removed the snapshot');
  assert.equal(git(root, ['worktree', 'list', '--porcelain'], env).includes('precommit-staged.'), false);
});
