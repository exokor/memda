'use strict';

// `tools/box-gate.sh prune` — reclaim the worktrees a run left behind.
//
// A run now removes its OWN throwaway worktree as it ends (PASS or FAIL — see cmd_commit
// and the BOXSCRIPT cleanup), so what is left under <boxHome>/src/project-ci/gate-wt is an
// older box-gate's leftovers, a --keep, and a timed-out run. A long-lived box holds
// many GB of idle kept worktrees; the old rule (empty
// `git status --porcelain`, `main..HEAD` empty) reclaimed almost none of them, because a
// FAILED run's worktree sits with HEAD = the sender's base P1 and its INDEX = the shipped
// tree T (the commit never happened). prune removes ONLY what holds no content off any ref
// — beyond the newest --max-count, older than --max-age-days, a run-id-shaped directory
// name, HEAD reachable from SOME ref (not just main), index clean against HEAD or against
// its own refs/box-gate/<name>, no uncommitted tracked change, no untracked (non-ignored)
// file — and refuses an unsafe --wt-root outright.
//
// Every case runs hermetically against the fake ssh of tests/helpers/box-gate-world.js:
// the "box" is a temp directory tree, so `prune` really enumerates, really runs
// `git worktree remove`, and really refuses — no network, no second Mac.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { git, makeWorld, runBoxGate, setupBox } = require('../tests/helpers/box-gate-world.js');

const DAY_MS = 24 * 60 * 60 * 1000;

// The box worktree root tools/box-gate.sh resolves from the box HOME (tools/box-gate.sh
// resolve_box_paths -> $BOX_HOME/src/project-ci/gate-wt).
function gateWtRoot(world) {
  return path.join(world.boxHome, 'ws', 'tools-ci', 'gate-wt');
}

// A run-id directory name, as cmd_commit mints it (`date -u +%Y%m%dT%H%M%SZ-<pid>`).
// prune removes only a directory whose NAME has this shape.
function runWtName(n) {
  return `20260101T000000Z-${n}`;
}

// A world with the box gate clone already set up (setupBox), so the gate repo exists and
// `git worktree` has a repository to register worktrees against — plus a `lane` branch
// holding a commit that is NOT on main, so "reachable from SOME ref" and "reachable from
// main" can be told apart (a failed run's P1 is often a lane commit).
function setupWorld() {
  const world = makeWorld();
  setupBox(world);
  fs.mkdirSync(gateWtRoot(world), { recursive: true });
  const mainSha = git(world.gateRepo, ['rev-parse', 'main']);
  const mainTree = git(world.gateRepo, ['rev-parse', `${mainSha}^{tree}`]);
  const laneSha = git(world.gateRepo, ['commit-tree', mainTree, '-p', mainSha, '-m', 'lane commit']);
  git(world.gateRepo, ['update-ref', 'refs/heads/lane', laneSha]);
  return world;
}

// The directory mtime the age bound reads, set AFTER any fixture write so those writes do
// not disturb it.
function setMtime(p, ageDays) {
  const t = new Date(Date.now() - (ageDays === undefined ? 0 : ageDays) * DAY_MS);
  fs.utimesSync(p, t, t);
}

// One kept box worktree at <wtRoot>/<name>, detached at main (what the box script's own
// `git worktree add --detach "$WT" "$P1"` produces). `dirty` MODIFIES a tracked file (so
// the worktree differs from the index); `commit` adds a commit the gate made.
function addWorktree(world, name, opts = {}) {
  const wt = path.join(gateWtRoot(world), name);
  git(world.gateRepo, ['worktree', 'add', '--detach', wt, opts.base || 'main']);
  if (opts.dirty) {
    fs.appendFileSync(path.join(wt, 'a.txt'), 'modified in the worktree\n');
  }
  if (opts.commit) {
    fs.writeFileSync(path.join(wt, 'extra.txt'), 'a commit the gate made\n');
    git(wt, ['add', 'extra.txt']);
    git(wt, ['commit', '-qm', 'worktree commit']);
  }
  setMtime(wt, opts.ageDays);
  return wt;
}

// The shape a FAILED run leaves (tools/box-gate.sh BOXSCRIPT): the box made the worktree,
// read the shipped tree T into the index AND working tree, then the pre-commit hook
// failed, so the commit never happened. The worktree therefore sits with HEAD = the
// sender's base P1 (a `lane` commit, not on main) and its INDEX = T, while the gate repo
// holds refs/box-gate/<name> = a commit whose tree is exactly T and whose parent is P1.
// `git status --porcelain` is never empty for this shape (index != HEAD), which is why the
// old rule reclaimed nothing.
function addFailedRunWorktree(world, name, opts = {}) {
  const wt = path.join(gateWtRoot(world), name);
  const p1 = git(world.gateRepo, ['rev-parse', opts.p1 || 'lane']);
  git(world.gateRepo, ['worktree', 'add', '--detach', wt, p1]);
  fs.writeFileSync(path.join(wt, 'shipped.txt'), 'the shipped tree\n');
  git(wt, ['add', '-A']);
  const t = git(wt, ['write-tree']);
  const c0 = git(world.gateRepo, ['commit-tree', t, '-p', p1, '-m', 'box-gate-transfer']);
  git(world.gateRepo, ['update-ref', `refs/box-gate/${name}`, c0]);
  if (opts.stageExtra) {
    // The index then differs from BOTH HEAD and its refs/box-gate/<name>.
    fs.writeFileSync(path.join(wt, 'shipped.txt'), 'a DIFFERENT staged tree\n');
    git(wt, ['add', 'shipped.txt']);
  }
  if (opts.uncommitted) {
    fs.appendFileSync(path.join(wt, 'a.txt'), 'modified after the read-tree\n');
  }
  if (opts.untracked) {
    fs.writeFileSync(path.join(wt, 'stray.txt'), 'untracked\n');
  }
  setMtime(wt, opts.ageDays);
  return wt;
}

// A worktree whose HEAD is a commit on NO ref: an empty-parent-tree commit built with
// `git commit-tree` and never given a ref.
function addDanglingWorktree(world, name, opts = {}) {
  const wt = path.join(gateWtRoot(world), name);
  const mainSha = git(world.gateRepo, ['rev-parse', 'main']);
  const tree = git(world.gateRepo, ['rev-parse', `${mainSha}^{tree}`]);
  const dangling = git(world.gateRepo, ['commit-tree', tree, '-p', mainSha, '-m', 'dangling']);
  git(world.gateRepo, ['worktree', 'add', '--detach', wt, dangling]);
  setMtime(wt, opts.ageDays);
  return wt;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── the removal rule ─────────────────────────────────────────────────────────────

test('prune: a clean worktree past the count AND age bounds is removed; the newest is kept', () => {
  const world = setupWorld();
  const newest = addWorktree(world, runWtName(1), { ageDays: 0 });
  const oldA = addWorktree(world, runWtName(2), { ageDays: 10 });
  const oldB = addWorktree(world, runWtName(3), { ageDays: 20 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  // The newest is inside the count bound, so it is kept even though the age bound (0)
  // would otherwise let it go; the two older, clean, on-ref worktrees are removed.
  assert.equal(fs.existsSync(newest), true, 'the newest worktree was removed');
  assert.equal(fs.existsSync(oldA), false, 'old-a was not removed');
  assert.equal(fs.existsSync(oldB), false, 'old-b was not removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(newest)} \\(within the newest 1 \\(count bound\\)\\)`));
  assert.match(r.stdout, new RegExp(`remove ${escapeRe(oldA)} `));
  assert.match(r.stdout, /summary scanned=3 kept=1 removed=2 freed_bytes=\d+/);
});

test('prune: a FAILED-run worktree (HEAD=P1, index=T, refs/box-gate/<id>=T) is removed', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const failed = addFailedRunWorktree(world, runWtName(2), { ageDays: 20 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  // `git status --porcelain` is non-empty for this shape (index T != HEAD P1), yet it holds
  // nothing off a ref — its tree T is refs/box-gate/<name> — so it is reclaimed.
  assert.equal(fs.existsSync(failed), false, 'a failed-run worktree was not removed');
  assert.match(r.stdout, new RegExp(`remove ${escapeRe(failed)} `));
});

test('prune: a worktree whose HEAD is on a non-main branch is removable', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  // Detached at `lane`, a commit NOT reachable from main: the old `main..HEAD` rule kept
  // every such worktree forever.
  const laneWt = addWorktree(world, runWtName(2), { ageDays: 10, base: 'lane' });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(laneWt), false, 'a non-main-branch worktree was not removed');
  assert.match(r.stdout, new RegExp(`remove ${escapeRe(laneWt)} `));
});

test('prune: a worktree with a modified tracked file is KEPT (uncommitted changes)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const dirty = addWorktree(world, runWtName(2), { ageDays: 10, dirty: true });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(dirty), true, 'a dirty worktree was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(dirty)} \\(uncommitted changes\\)`));
});

test('prune: a FAILED-run worktree with one extra modified tracked file is KEPT (uncommitted changes)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const dirty = addFailedRunWorktree(world, runWtName(2), { ageDays: 10, uncommitted: true });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(dirty), true, 'a failed-run worktree with a modified file was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(dirty)} \\(uncommitted changes\\)`));
});

test('prune: a FAILED-run worktree with an untracked non-ignored file is KEPT (untracked files)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const stray = addFailedRunWorktree(world, runWtName(2), { ageDays: 10, untracked: true });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(stray), true, 'a worktree with an untracked file was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(stray)} \\(untracked files\\)`));
});

test('prune: a worktree whose HEAD is a commit on no ref is KEPT (commits not on any ref)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const unmerged = addWorktree(world, runWtName(2), { ageDays: 10, commit: true });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(unmerged), true, 'a worktree with an unrefd commit was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(unmerged)} \\(commits not on any ref\\)`));
});

test('prune: a worktree whose HEAD is on no ref, detached, is KEPT (commits not on any ref)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const dangling = addDanglingWorktree(world, runWtName(2), { ageDays: 10 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(dangling), true, 'a worktree at a ref-less commit was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(dangling)} \\(commits not on any ref\\)`));
});

test('prune: a FAILED-run worktree whose staged index differs from HEAD and its run ref is KEPT', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  const staged = addFailedRunWorktree(world, runWtName(2), { ageDays: 10, stageExtra: true });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(staged), true, 'a worktree with unheld staged content was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(staged)} \\(staged changes not held by any ref\\)`));
});

test('prune: a directory whose name is not a run id is KEPT (not a box-gate run worktree)', () => {
  const world = setupWorld();
  addWorktree(world, runWtName(1), { ageDays: 0 });
  // Real boxes hold hand-made worktrees under the same root; only a run-id name can be one
  // this script created.
  const hand = addWorktree(world, 'hand-made-wt', { ageDays: 30 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(hand), true, 'a non-run-id directory was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(hand)} \\(not a box-gate run worktree\\)`));
});

// ── the two bounds, each on its own ──────────────────────────────────────────────

test('prune: a worktree inside the count bound is KEPT even when older than the age bound', () => {
  const world = setupWorld();
  const aOld = addWorktree(world, runWtName(1), { ageDays: 30 });
  const bOlder = addWorktree(world, runWtName(2), { ageDays: 60 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '1']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  // Both are older than the 1-day age bound, so only the count bound can be doing the
  // keeping: the newest of the two is kept, the other (beyond count) is removed.
  assert.equal(fs.existsSync(aOld), true, 'the newest-but-old worktree was removed (count bound not honoured)');
  assert.equal(fs.existsSync(bOlder), false, 'the beyond-count old worktree was not removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(aOld)} \\(within the newest 1 \\(count bound\\)\\)`));
});

test('prune: a worktree younger than the age bound is KEPT even when beyond the count bound', () => {
  const world = setupWorld();
  const newest = addWorktree(world, runWtName(1), { ageDays: 0 });
  const young = addWorktree(world, runWtName(2), { ageDays: 1 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '7']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.equal(fs.existsSync(newest), true, 'the newest worktree was removed');
  assert.equal(fs.existsSync(young), true, 'a worktree younger than the age bound was removed');
  assert.match(r.stdout, new RegExp(`keep ${escapeRe(young)} \\(younger than 7d \\(age bound\\)\\)`));
});

// ── --dry-run ────────────────────────────────────────────────────────────────────

test('prune --dry-run reports what it would remove and removes nothing', () => {
  const world = setupWorld();
  const wtRoot = gateWtRoot(world);
  const newest = addWorktree(world, runWtName(1), { ageDays: 0 });
  const oldA = addWorktree(world, runWtName(2), { ageDays: 10 });
  const oldB = addFailedRunWorktree(world, runWtName(3), { ageDays: 20 });

  const r = runBoxGate(world, ['prune', '--host', 'box-test', '--max-count', '1', '--max-age-days', '0', '--dry-run']);
  assert.equal(r.status, 0, `prune exited ${r.status}\n${r.stdout}\n${r.stderr}`);

  assert.deepEqual(fs.readdirSync(wtRoot).sort(), [runWtName(1), runWtName(2), runWtName(3)].sort());
  assert.equal(fs.existsSync(newest), true);
  assert.equal(fs.existsSync(oldA), true);
  assert.equal(fs.existsSync(oldB), true);
  assert.match(r.stdout, new RegExp(`would remove ${escapeRe(oldA)} `));
  assert.match(r.stdout, new RegExp(`would remove ${escapeRe(oldB)} `));
  assert.match(r.stdout, /summary scanned=3 kept=1 removed=0 freed_bytes=0 dry_run=1/);
});

// ── the --wt-root guard ──────────────────────────────────────────────────────────

test('prune refuses an unsafe --wt-root (non-zero, before any removal)', () => {
  const world = setupWorld();
  const wtRoot = gateWtRoot(world);
  addWorktree(world, runWtName(1), { ageDays: 30 });
  const before = fs.readdirSync(wtRoot).sort();

  const roots = [
    ['/', /refusing/],
    [world.boxHome, /refusing/], // the box HOME itself
  ];
  for (const [root, expected] of roots) {
    const r = runBoxGate(world, ['prune', '--host', 'box-test', '--wt-root', root]);
    assert.notEqual(r.status, 0, `--wt-root ${root} was not refused\n${r.stdout}\n${r.stderr}`);
    assert.match(`${r.stdout}\n${r.stderr}`, expected, `no refusal for --wt-root ${root}`);
  }

  // Not a directory.
  const missing = runBoxGate(world, ['prune', '--host', 'box-test', '--wt-root', path.join(world.root, 'nope')]);
  assert.notEqual(missing.status, 0, 'a nonexistent --wt-root was not refused');
  assert.match(`${missing.stdout}\n${missing.stderr}`, /refusing: --wt-root is not a directory/);

  // An existing directory that holds no worktree the gate repo recognises.
  const empty = path.join(world.root, 'empty-wt');
  fs.mkdirSync(empty, { recursive: true });
  const noWt = runBoxGate(world, ['prune', '--host', 'box-test', '--wt-root', empty]);
  assert.notEqual(noWt.status, 0, 'a --wt-root with no recognised worktree was not refused');
  assert.match(`${noWt.stdout}\n${noWt.stderr}`, /refusing: no git-recognised worktree/);

  // Every refusal happened before any removal: nothing under the real root moved.
  assert.deepEqual(fs.readdirSync(wtRoot).sort(), before, 'a refusal removed something');
});
