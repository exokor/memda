'use strict';

// @test-inputs: ../server/parts/39-handle-kill.js ../lib/session-workspace-projection.js

// The worktree finish gate lists the
// rich worktrees of the SESSION's OWN repository — resolved from the session's own path — and a
// branch-name-only match in ANOTHER repository returns null. This file pins the rule against REAL
// throwaway git repositories (only under os.tmpdir()) and the REAL `_findSessionWorktree` and
// `repoToplevelFor` sources, so a session in repo B can never borrow repo A's same-named branch.
//
// Integration tier: the fixtures shell out to `git` (the spawn lives in tests/helpers/git-repo-fixture.js,
// per tier-placement-lint).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const vm = require('node:vm');

const { readLogicalSource } = require('../tests/helpers/source-slice');
const { gitIn } = require('../tests/helpers/git-repo-fixture');
const { repoToplevelFor } = require('../lib/session-workspace-tracking-runtime');
const { safeRealpath } = require('../lib/session-workspace-binding');

const created = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

// A throwaway repo on `branch` with a nested directory to act as a session cwd. `git-repo-fixture`'s
// makeGitRepo refuses a custom nested dir, so build the tiny remainder here (still through gitIn's
// sanitized environment — never an ambient GIT_DIR).
function makeRepo(branch) {
  const dir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ctm-fg-repo-')));
  created.push(dir);
  const git = gitIn(dir);
  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git('config', 'user.email', 'ctm-test@example.com');
  git('config', 'user.name', 'ctm-test');
  fs.writeFileSync(nodePath.join(dir, 'readme.txt'), 'fixture\n');
  git('add', 'readme.txt');
  git('commit', '-q', '-m', 'init');
  const nested = nodePath.join(dir, 'packages', 'inner');
  fs.mkdirSync(nested, { recursive: true });
  return { dir, nested, git };
}

// The REAL _findSessionWorktree, sliced out of the shipped server logical source.
const serverSource = readLogicalSource(nodePath.join(__dirname, '..', 'server.js'));

function extractNamedFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  let params = 0;
  let open = -1;
  for (let i = source.indexOf('(', start); i < source.length; i += 1) {
    if (source[i] === '(') params += 1;
    if (source[i] === ')') params -= 1;
    if (params === 0 && source[i] === '{') { open = i; break; }
  }
  assert.notEqual(open, -1, `missing body for ${name}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (char === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); continue; }
    if (char === '/' && source[i + 1] === '*') { i = source.indexOf('*/', i) + 1; continue; }
    if (char === '\'' || char === '"' || char === '`') {
      for (i += 1; source[i] !== char; i += 1) if (source[i] === '\\') i += 1;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`unterminated ${name}`);
}

function loadFindSessionWorktree() {
  // `_safePathForCompare` delegates to the server's TTL-memoized realpath; the extracted logical
  // source carries the bare identifier, so bind the REAL one (same function the server wires in).
  const sandbox = { path: nodePath, _memoizedSafeRealpath: safeRealpath };
  vm.runInNewContext(
    `${extractNamedFunction(serverSource, '_safePathForCompare')}\n${extractNamedFunction(serverSource, '_findSessionWorktree')}\nthis.find = _findSessionWorktree;`,
    sandbox,
  );
  return sandbox.find;
}

test('the finish gate reads the session\'s own repo — a same-named branch in another repo never matches', async () => {
  const findSessionWorktree = loadFindSessionWorktree();
  // CTM's checkout (repo A) and the session's own repo (repo B) both carry a `lane-x` branch.
  const repoA = makeRepo('lane-x');
  const repoB = makeRepo('lane-x');
  assert.notEqual(repoA.dir, repoB.dir);

  const worktreesA = [
    { id: 'a-main', path: repoA.dir, branch: 'main', isMain: true, state: 'primary' },
    { id: 'a-lane', path: nodePath.join(repoA.dir, '.claude', 'worktrees', 'lane-x'), branch: 'lane-x', ahead: 7, behind: 0 },
  ];
  const worktreesB = [
    { id: 'b-main', path: repoB.dir, branch: 'main', isMain: true, state: 'primary' },
    { id: 'b-lane', path: nodePath.join(repoB.dir, '.claude', 'worktrees', 'lane-x'), branch: 'lane-x', ahead: 2, behind: 0 },
  ];

  // The session lives in repo B; its own toplevel resolves through its cwd.
  const ownRootB = await repoToplevelFor(repoB.nested);
  assert.equal(ownRootB, repoB.dir);
  // Its cwd sits OUTSIDE every worktree, so no path can match and the result can only come from the
  // branch fallback — the case this test pins.
  const outsideDir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ctm-fg-cwd-')));
  created.push(outsideDir);
  const session = { worktree_path: outsideDir, branch: 'lane-x' };

  // The PRE-FIX behaviour (A's list, branch-name-only match) would have returned A's lane-x row.
  const crossRepo = findSessionWorktree(worktreesA, session, null, ownRootB);
  assert.equal(crossRepo, null, 'a branch-name match outside the session repo returns null');

  // No repo root at all → still no branch-name-only match (the fallback needs proof of containment).
  assert.equal(findSessionWorktree(worktreesA, session, null, null), null);

  // With repo B's own worktrees, the same-named branch is found and carries repo B's numbers.
  const own = findSessionWorktree(worktreesB, session, null, ownRootB);
  assert.equal(own && own.id, 'b-lane');
  assert.equal(own.ahead, 2, 'repo B numbers, not repo A\'s 7');
});

test('a path match inside the session repo still wins over the branch fallback', async () => {
  const findSessionWorktree = loadFindSessionWorktree();
  const repoB = makeRepo('lane-x');
  const ownRootB = await repoToplevelFor(repoB.dir);
  const wtPath = nodePath.join(repoB.dir, '.claude', 'worktrees', 'other');
  fs.mkdirSync(wtPath, { recursive: true });
  const worktrees = [
    { id: 'b-main', path: repoB.dir, branch: 'main', isMain: true },
    { id: 'b-other', path: wtPath, branch: 'other', ahead: 1 },
  ];
  const session = { worktree_path: nodePath.join(wtPath, 'sub'), branch: 'lane-x' };
  const wt = findSessionWorktree(worktrees, session, null, ownRootB);
  assert.equal(wt && wt.id, 'b-other', 'the path match is inside the session repo');
});
