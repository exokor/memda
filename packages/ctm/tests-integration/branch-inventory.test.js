'use strict';

const { afterEach, describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  classifyInventory,
  gatherGitFacts,
  normalizeBranch,
} = require('../lib/branch-inventory');

// CRITICAL: see tools/git-test-env.js's header --
// every git invocation in this file must use its scrubbed env, never bare
// process.env, so a leaked ambient GIT_DIR can't redirect mkRepo()'s `git init`/
// `git add .`/`git commit` onto the real repo.
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');

const NOW = Date.UTC(2026, 5, 1); // fixed clock so ageDays is deterministic

function iso(daysAgo) {
  return new Date(NOW - daysAgo * 86400000).toISOString();
}

describe('classifyInventory (pure)', () => {
  test('a branch never touched by any session is orphaned', () => {
    const out = classifyInventory({
      branches: [{ ref: 'abandoned-feature', head: 'aaa', committerDate: iso(40) }],
      worktrees: [],
      mergedSet: new Set(['abandoned-feature']),
      linked: { branches: [], worktreePaths: [] },
      now: NOW,
    });
    const b = out.branches[0];
    assert.equal(b.isOrphan, true);
    assert.equal(b.merged, true);
    assert.equal(b.safeToClean, true, 'merged + orphan + no worktree => safe');
    assert.equal(b.ageDays, 40);
  });

  test('a branch in startup_tasks is linked (spared)', () => {
    const out = classifyInventory({
      branches: [{ ref: 'feature-x', head: 'bbb', committerDate: iso(2) }],
      worktrees: [],
      mergedSet: new Set(),
      linked: {
        branches: [{ ref: 'feature-x', source: 'startup_task', sessionId: 's1', label: 'Feature X' }],
        worktreePaths: [],
      },
      now: NOW,
    });
    const b = out.branches[0];
    assert.equal(b.isOrphan, false);
    assert.equal(b.linked, true);
    assert.equal(b.linkedSource, 'startup_task');
    assert.equal(b.sessionLabel, 'Feature X');
    assert.equal(b.safeToClean, false);
  });

  test('a branch only in agent_sessions history is linked (spared)', () => {
    const out = classifyInventory({
      branches: [{ ref: 'old-work', head: 'ccc', committerDate: iso(90) }],
      mergedSet: new Set(['old-work']),
      linked: { branches: [{ ref: 'old-work', source: 'agent_session', sessionId: 's2' }] },
      now: NOW,
    });
    assert.equal(out.branches[0].isOrphan, false);
    assert.equal(out.branches[0].safeToClean, false);
  });

  test('main/master are never orphaned', () => {
    const out = classifyInventory({
      branches: [{ ref: 'main', head: 'ddd' }, { ref: 'master', head: 'eee' }],
      mergedSet: new Set(['main', 'master']),
      now: NOW,
    });
    assert.equal(out.branches[0].isOrphan, false);
    assert.equal(out.branches[1].isOrphan, false);
    assert.equal(out.branches[0].safeToClean, false);
  });

  test('CTM-internal refs are orphaned but NOT auto-safe', () => {
    const out = classifyInventory({
      branches: [
        { ref: 'ctm/pre-sync/codex-remote', head: 'p', committerDate: iso(20) },
        { ref: '_remote_main', head: 'q', committerDate: iso(30) },
        { ref: '_refs/main_snapshot', head: 'r', committerDate: iso(30) },
      ],
      mergedSet: new Set(['ctm/pre-sync/codex-remote', '_remote_main', '_refs/main_snapshot']),
      now: NOW,
    });
    for (const b of out.branches) {
      assert.equal(b.isOrphan, true, b.ref + ' still flagged orphaned');
      assert.equal(b.internal, true, b.ref + ' marked internal');
      assert.equal(b.safeToClean, false, b.ref + ' excluded from auto-safe');
    }
    assert.equal(out.counts.safeBranches, 0);
  });

  test('unmerged orphan branch is NOT safe to clean', () => {
    const out = classifyInventory({
      branches: [{ ref: 'abandoned', head: 'fff', committerDate: iso(10) }],
      mergedSet: new Set(),
      now: NOW,
    });
    assert.equal(out.branches[0].isOrphan, true);
    assert.equal(out.branches[0].safeToClean, false, 'unmerged => not auto-safe');
  });

  test('orphan branch WITH a worktree is not bare-safe (must remove worktree first)', () => {
    const out = classifyInventory({
      branches: [{ ref: 'wt-branch', head: 'ggg', committerDate: iso(5) }],
      worktrees: [{ path: '/wt/wt-branch', branch: 'wt-branch', dirtyFiles: 0 }],
      mergedSet: new Set(['wt-branch']),
      now: NOW,
    });
    const b = out.branches[0];
    assert.equal(b.hasWorktree, true);
    assert.equal(b.isOrphan, true);
    assert.equal(b.safeToClean, false, 'has worktree => branch delete blocked');
    // ...but the worktree itself is safe to clean
    const wt = out.worktrees[0];
    assert.equal(wt.orphan, true);
    assert.equal(wt.safeToClean, true);
  });

  test('live session on a worktree path links its branch even if branch name differs', () => {
    const out = classifyInventory({
      branches: [{ ref: 'drifted-branch', head: 'hhh', committerDate: iso(1) }],
      worktrees: [{ path: '/wt/recovery', branch: 'drifted-branch', dirtyFiles: 0 }],
      mergedSet: new Set(['drifted-branch']),
      liveWorktreePaths: new Set(['/wt/recovery']),
      now: NOW,
    });
    assert.equal(out.branches[0].isOrphan, false, 'live session at that path => linked');
    assert.equal(out.worktrees[0].orphan, false);
    assert.equal(out.worktrees[0].hasLiveSession, true);
  });

  test('dirty orphan worktree is not auto-safe', () => {
    const out = classifyInventory({
      worktrees: [{ path: '/wt/dirty', branch: 'dirty-b', dirtyFiles: 3 }],
      mergedSet: new Set(['dirty-b']),
      now: NOW,
    });
    assert.equal(out.worktrees[0].orphan, true);
    assert.equal(out.worktrees[0].safeToClean, false);
  });

  test('counts: orphanTotal de-dupes a branch that also has an orphan worktree', () => {
    const out = classifyInventory({
      branches: [
        { ref: 'bare-orphan', head: 'i', committerDate: iso(3) },
        { ref: 'wt-orphan', head: 'j', committerDate: iso(3) },
      ],
      worktrees: [{ path: '/wt/wt-orphan', branch: 'wt-orphan', dirtyFiles: 0 }],
      mergedSet: new Set(['bare-orphan', 'wt-orphan']),
      now: NOW,
    });
    assert.equal(out.counts.orphanBranches, 2);
    assert.equal(out.counts.orphanWorktrees, 1);
    // distinct things: bare-orphan (no wt) + wt-orphan (counted once via worktree)
    assert.equal(out.counts.orphanTotal, 2);
    assert.equal(out.counts.safeTotal, out.counts.safeBranches + out.counts.safeWorktrees);
  });
});

// ---- real-git integration for gatherGitFacts ----
const dirs = [];
function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-inv-'));
  dirs.push(dir);
  const g = (...args) => execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv() });
  g('init', '-q', '--initial-branch=main');
  g('config', 'user.email', 'ctm@example.com');
  g('config', 'user.name', 'CTM Test');
  g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return { dir: fs.realpathSync(dir), g };
}
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('gatherGitFacts (real git)', () => {
  const git = (cwd, args) =>
    new Promise((resolve) => {
      try { resolve(String(execFileSync('git', args, { cwd, env: sanitizedGitEnv() }))); }
      catch { resolve(''); }
    });

  test('enumerates branches + merged set', async () => {
    const { dir, g } = mkRepo();
    // merged branch (no new commits)
    g('branch', 'merged-feature');
    // unmerged branch with a commit
    g('checkout', '-q', '-b', 'unmerged-feature');
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
    g('add', '.');
    g('commit', '-q', '-m', 'work');
    g('checkout', '-q', 'main');

    const facts = await gatherGitFacts(dir, git, 'main');
    const names = facts.branches.map(b => b.ref).sort();
    assert.deepEqual(names, ['main', 'merged-feature', 'unmerged-feature']);
    assert.equal(facts.mergedSet.has('merged-feature'), true);
    assert.equal(facts.mergedSet.has('unmerged-feature'), false);
    for (const b of facts.branches) {
      assert.ok(b.head, 'has short sha');
      assert.ok(b.committerDate, 'has committer date');
    }
  });

  test('classify end-to-end: unmerged orphan not safe, merged orphan safe', async () => {
    const { dir, g } = mkRepo();
    g('branch', 'merged-feature'); // merged, never session-linked
    g('checkout', '-q', '-b', 'wip');
    fs.writeFileSync(path.join(dir, 'w.txt'), 'y');
    g('add', '.'); g('commit', '-q', '-m', 'wip');
    g('checkout', '-q', 'main');

    const facts = await gatherGitFacts(dir, git, 'main');
    const out = classifyInventory({ ...facts, worktrees: [], linked: {}, now: NOW });
    const snap = out.branches.find(b => b.ref === 'merged-feature');
    const wip = out.branches.find(b => b.ref === 'wip');
    assert.equal(snap.safeToClean, true);
    assert.equal(wip.isOrphan, true);
    assert.equal(wip.safeToClean, false);
  });
});

describe('normalizeBranch', () => {
  test('strips refs/heads/', () => {
    assert.equal(normalizeBranch('refs/heads/foo'), 'foo');
    assert.equal(normalizeBranch('  bar  '), 'bar');
    assert.equal(normalizeBranch(null), '');
  });
});
