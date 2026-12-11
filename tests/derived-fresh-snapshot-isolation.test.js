'use strict';
// @test-inputs: ../tools/landing-derived-paths.js

// G0 torn-read race: `derived-fresh` replays every `.ctm.json#landing.refresh` entry's command in a
// PRIVATE COPY of the gated tree, never in the tree it checks.
//
// Before the fix, `checkFresh` ran the command IN `rootDir` and then restored with
// `git checkout -- <path>` (tools/landing-derived-paths.js:133-169). That rewrote an
// owned path inside the tree the gate is judging, and G0 runs `derived-fresh` CONCURRENTLY with the
// phases that read those same paths (tools/test-gate.sh:3181-3191: doc-lint reads
// packages/ctm/docs/INDEX.html, which the refresh entry `node tools/generate-doc-index.js
// --docs-dir packages/ctm/docs` truncate-writes at tools/generate-doc-index.js:138). A
// concurrent reader sees a 0-byte or partial file and fails a correct commit.
//
// These cases build a throwaway repository whose ONE refresh entry REWRITES its owned file
// (`cp src.txt generated.txt`), so a replay inside the fixture is visible in the owned file's
// bytes, size and mtime, and in `git status`/`git worktree list`.
//
// Building the replay tree must not need a
// lock the gated repository SHARES with every other git process in it. `git write-tree` locks the
// index it reads, so a lock held by a concurrent gate, or left behind by a run that was killed,
// fail-closes the whole phase and (first phase, fail-fast) every other G0 phase with it. The check
// now reads a PRIVATE COPY of the index (tools/landing-derived-paths.js `privateReplayIndex`) and
// registers its replay worktree under a name of its own, so both checks hold the shared lock and
// run the check concurrently.
//
// Test hygiene: no module-top process.env mutation (the child gets `sanitizedGitEnv()`), every
// fixture is removed in `t.after()`, and no sleep is used as synchronisation -- the reader loop
// yields to the event loop with setImmediate until the child has exited.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { gitFailure } = require('../tools/landing-derived-paths.js');

const CHECK = binScript('landing-derived-paths.js', __dirname);
const OWNED = 'generated.txt';
const SOURCE = 'src.txt';
const FRESH = 'fresh\n';
const STALE = 'stale\n';
// The refresh entry the fixtures declare: its command REWRITES the one path it owns.
const REFRESH_RUN = `cp ${SOURCE} ${OWNED}`;
// The reader floor: the reader must have read the owned file at least this many times.
const MIN_READS = 50;

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

// A throwaway git repository carrying one `landing.refresh` entry that rewrites its owned path.
// `committed` is the committed (staged) content of that path, so `committed === FRESH` is a tree the
// refresh pass agrees with and `committed === STALE` is one where the entry changes it.
function makeRepo(t, committed) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'derived-fresh-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.ctm.json'),
    `${JSON.stringify({ landing: { refresh: [{ paths: [OWNED], run: REFRESH_RUN }] } })}\n`);
  fs.writeFileSync(path.join(root, SOURCE), FRESH);
  fs.writeFileSync(path.join(root, OWNED), committed);
  git(['init', '-q'], root);
  git(['config', 'user.email', 'fixture@example.com'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['add', '-A'], root);
  git(['commit', '-q', '-m', 'baseline'], root);
  return root;
}

// Everything the gate can observe about the gated tree, before and after a check: the owned path's
// bytes (size, mtime, sha256) and git's own view of the tree (a dirty path `git checkout --` used to
// hide, and any worktree the check registered and failed to remove).
function treeFingerprint(root) {
  const file = path.join(root, OWNED);
  const stat = fs.statSync(file);
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    status: git(['status', '--porcelain'], root),
    worktrees: git(['worktree', 'list', '--porcelain'], root),
  };
}

function runCheck(root) {
  return spawnSync(process.execPath, [CHECK, '--check', '--root', root], {
    cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv(),
  });
}

// The real `git` binary, for a test that puts a shim in front of it: the first executable
// `git` on the caller's PATH, resolved BEFORE the shim directory is prepended to it.
function realGitPath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
 /* expected: this PATH entry has no executable `git`; keep looking. */
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return 'git';
}

// The check run beside other checks in the same repository: same child, collected by promise
// so N of them can be in flight at once.
function runCheckAsync(root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHECK, '--check', '--root', root], {
      cwd: REPO_ROOT, env: sanitizedGitEnv(), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (status) => { resolve({ status, stdout, stderr }); });
  });
}

// The lock at issue: the gated repository's own index lock, the one `git write-tree`
// takes and every git process in that repository shares (`git init` fixture: main worktree).
function indexLockPath(root) {
  return path.join(root, '.git', 'index.lock');
}

test('a fresh tree passes and leaves rootDir byte-identical', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const before = treeFingerprint(root);

  const result = runCheck(root);

  assert.equal(result.status, 0, `expected PASS; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.stdout, '', result.stdout);
  assert.equal(result.stderr, '', result.stderr);
  assert.deepEqual(treeFingerprint(root), before,
    'a fresh derived-fresh run must not write into, restore or dirty the tree it checks');
});

test('a stale tree fails without writing into rootDir', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, STALE);
  const before = treeFingerprint(root);

  const result = runCheck(root);

  assert.equal(result.status, 1, `expected FAIL; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr,
    /derived-fresh: generated\.txt is stale — run: cp src\.txt generated\.txt/, result.stderr);
 // The entry rewrote its owned path SOMEWHERE (the check really replayed it) -- and that somewhere
 // is not this tree: no restore ran, so the committed bytes are still exactly the committed bytes.
  assert.deepEqual(treeFingerprint(root), before,
    'a stale derived-fresh run must not rewrite the tree it checks');
  assert.equal(fs.readFileSync(path.join(root, OWNED), 'utf8'), STALE);
});

// derived-fresh failed immediately with "could not build a private
// replay tree (git exit 128: remove the file manually to continue.)" -- `git write-tree` in rootDir
// takes `<index>.lock` to write its cache-tree back, and a G0 phase running git in the same tree held
// it. The check writes the tree from a private copy of the index, so a held lock is not its business.
test('a held index.lock in rootDir does not fail the check, and the index is not written', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const index = path.join(root, '.git', 'index');
  const lock = `${index}.lock`;
  fs.writeFileSync(lock, '');
  const indexBefore = fs.readFileSync(index);

  const result = runCheck(root);

  assert.equal(result.status, 0, `expected PASS with a held index lock; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.stderr, '', result.stderr);
  assert.ok(fs.existsSync(lock), 'the check must not remove a lock it does not own');
  assert.deepEqual(fs.readFileSync(index), indexBefore, 'the check must not write the gated tree\'s index');
  fs.rmSync(lock);
});

test('a concurrent reader never sees the owned path change under --check', { timeout: 60000 }, async (t) => {
  const root = makeRepo(t, STALE);
  const owned = path.join(root, OWNED);
  const committedBytes = fs.readFileSync(owned);
  const child = spawn(process.execPath, [CHECK, '--check', '--root', root], {
    cwd: REPO_ROOT, env: sanitizedGitEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => { exited = true; exitCode = code; });

 // The reader runs while the check runs, and for MIN_READS reads after it: the pre-fix check
 // rewrote this file in place (`cp` truncate-writes, then `git checkout --` restored it), so a read
 // landing inside that window returned bytes the commit never had.
  let reads = 0;
  const mismatches = [];
  while (!exited || reads < MIN_READS) {
    let bytes = null;
    try {
      bytes = fs.readFileSync(owned);
    } catch (error) {
 /* expected: the pre-fix code unlinked this path (its `git checkout --` restore) between its
 `cp` write and its exit; the read is recorded as a mismatch, never rethrown. */
      if (error.code !== 'ENOENT') throw error;
    }
    if (bytes === null || !bytes.equals(committedBytes)) {
      mismatches.push(`read ${reads}: ${bytes === null ? '<missing>' : JSON.stringify(bytes.toString('utf8'))}`);
    }
    reads += 1;
    await new Promise((resolve) => { setImmediate(resolve); });
  }

  assert.ok(mismatches.length === 0,
    `the gated tree changed under a concurrent reader ${mismatches.length}/${reads} times: ${mismatches.slice(0, 5).join(', ')}`);
  assert.ok(reads >= MIN_READS, `expected at least ${MIN_READS} reads, got ${reads}`);
  assert.equal(exitCode, 1, `the stale tree must still fail; stdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stderr, /derived-fresh: generated\.txt is stale — run: cp src\.txt generated\.txt/, stderr);
  assert.deepEqual(fs.readFileSync(owned), committedBytes, 'the reader must still see the committed bytes');
});

// The gated repository's index lock is held by
// someone else -- a concurrent gate, or a run that was killed with the lock still on disk. Building
// the replay tree used `git write-tree` against that shared index, which fail-closed the phase with
// `git exit 128: remove the file manually to continue.`. A FRESH tree is still fresh while the lock
// is held: the check reads the committed index, and reading it is not a write.
test('a lock held by another git process in the gated repo does not fail the check', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const before = treeFingerprint(root);
  const lock = indexLockPath(root);
  fs.writeFileSync(lock, ''); // what a killed `git write-tree` leaves behind

  const result = runCheck(root);

  assert.equal(result.status, 0,
    `a lock this check never takes must not fail it; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /could not diff|could not build a private replay tree/, result.stderr);
  assert.equal(result.stderr, '', result.stderr);
  assert.ok(fs.existsSync(lock), 'the check must leave a lock it did not take exactly where it found it');
 // The tree is untouched, the lock is not the check's, and no replay registration survived.
  assert.deepEqual({
    size: fs.statSync(path.join(root, OWNED)).size,
    mtimeMs: fs.statSync(path.join(root, OWNED)).mtimeMs,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, OWNED))).digest('hex'),
    status: before.status,
    worktrees: git(['worktree', 'list', '--porcelain'], root),
  }, before, 'the check must not write into the tree it checks or leave a worktree registered');
});

// The concurrency the failure exposed -- several gates sharing one repository at once, each
// running `derived-fresh`. Every one of them must still reach its verdict, and none may leave its
// replay worktree registered. The run count is above the two that collide (`git write-tree` locks
// the one shared index) so the pre-fix code fails here intermittently; the post-fix code has nothing
// shared to contend on.
test('concurrent checks in one repository all pass and leave no replay worktree behind', { timeout: 120000 }, async (t) => {
  const root = makeRepo(t, FRESH);
  const alone = git(['worktree', 'list', '--porcelain'], root);
  const CONCURRENT = 8;
  const results = await Promise.all(Array.from({ length: CONCURRENT }, () => runCheckAsync(root)));

  results.forEach((result, index) => {
    assert.equal(result.status, 0,
      `check ${index} of ${CONCURRENT} must pass; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(result.stderr, '', `check ${index} of ${CONCURRENT} must be silent`);
  });
  assert.equal(git(['worktree', 'list', '--porcelain'], root), alone,
    'every replay worktree must be gone from the gated repo once the checks exit');
});

// The leak a killed run leaves -- registrations named `tree` left by runs killed
// between `git worktree add` and their teardown (the name every run used to ask for). A leaked
// registration, with its directory gone, must not collide with a new run or change its verdict.
test('a leaked replay registration in the gated repo does not collide with a new run', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const admin = path.join(root, '.git', 'worktrees', 'tree');
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(root, 'gone', 'tree', '.git')}\n`);
  fs.writeFileSync(path.join(admin, 'HEAD'), 'ref: refs/heads/gone\n');

  const result = runCheck(root);

  assert.equal(result.status, 0,
    `a leaked registration must not fail the check; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.stderr, '', result.stderr);
  assert.equal(fs.readFileSync(path.join(root, OWNED), 'utf8'), FRESH);
});

// The race the check can still lose. `git worktree add` makes its
// admin directory BEFORE it writes the `locked` ("initializing") and `gitdir` files, and a
// `git worktree prune` that lands in that window deletes the entry as "gitdir file does not exist".
// A run's teardown used to prune unconditionally, so a finishing run removed a concurrent run's
// half-built registration. That window is pinned here as exactly what git leaves in it: an admin
// directory holding neither file. A clean teardown must leave it alone.
test('a clean teardown never prunes another run’s registration still being initialized', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const admin = path.join(root, '.git', 'worktrees', 'derived-fresh-replay-initializing');
  fs.mkdirSync(admin, { recursive: true });

  const result = runCheck(root);

  assert.equal(result.status, 0,
    `the check must pass; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.stderr, '', result.stderr);
  assert.ok(fs.existsSync(admin),
    'a registration another run is still initializing must survive this run’s teardown');
});

// The prior case pins a
// run whose teardown SUCCEEDS; this pins the one whose teardown cannot unregister -- git exits 128
// ("'<dir>' is not a working tree") whether its `worktree add` failed midway or a concurrent process
// took the registration first.
//
// The pre-fix fallback for that failure was a REPOSITORY-WIDE `git worktree prune`, and that is the
// interleaving below lost to: `git worktree add` creates `<common>/worktrees/<name>` with one
// `mkdirat` and only THEN writes `locked` and `gitdir` into it (git 2.43, strace: mkdirat
// .git/worktrees, mkdirat .git/worktrees/<name>, open <name>/locked, open <name>/gitdir), while
// `prune` deletes every admin directory that has no `gitdir` file -- "Removing worktrees/<id>:
// gitdir file does not exist" -- and spares only a `locked` one. So one run's failed teardown
// deleted every concurrent run's half-made registration, and their `worktree add` then died with
// "could not open '<admin>/locked' for writing: No such file or directory".
//
// The fault is injected through a PATH shim that fails exactly `worktree remove` and logs every git
// invocation, so both halves are pinned: the sibling registration survives this run's teardown, and
// no `prune` is ever run against the shared repository.
test('a teardown that cannot unregister its own worktree never prunes a concurrent one', { timeout: 60000 }, (t) => {
  const root = makeRepo(t, FRESH);
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-fresh-shim-'));
  t.after(() => fs.rmSync(shim, { recursive: true, force: true }));
  const calls = path.join(shim, 'calls.log');
  const shimGit = path.join(shim, 'git');
  fs.writeFileSync(shimGit, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'for arg in "$@"; do',
    '  if [ "$arg" = "remove" ]; then',
    '    echo "fatal: \'<replay dir>\' is not a working tree" >&2',
    '    exit 128',
    '  fi',
    'done',
    `exec ${realGitPath()} "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(shimGit, 0o755);

 // The concurrent run's half-built registration, exactly as git leaves it in the window above.
  const sibling = path.join(root, '.git', 'worktrees', 'derived-fresh-replay-halvesib');
  fs.mkdirSync(sibling, { recursive: true });

  const result = spawnSync(process.execPath, [CHECK, '--check', '--root', root], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...sanitizedGitEnv(), PATH: `${shim}:${process.env.PATH}` },
  });

  assert.equal(result.status, 0,
    `a teardown that could not unregister must not change the verdict; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.stderr, '', result.stderr);
  assert.ok(fs.existsSync(sibling),
    'this run’s teardown must not delete a concurrent run’s registration (no repo-wide prune)');
  assert.deepEqual(fs.readdirSync(path.join(root, '.git', 'worktrees')), ['derived-fresh-replay-halvesib'],
    'this run must still drop its OWN registration, by its own name');
  assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /(^|\s)prune(\s|$)/,
    'a repository-wide `git worktree prune` is the interleaving this check lost to and must never run');
});

// What a red gate PRINTS. The only output was git's trailing advice, because the reader kept
// the last stderr line -- git puts `fatal: Unable to create '<path>.lock': File exists.` FIRST and
// three lines of advice after it, so the file it could not lock was the one fact the message lost.
test('a git failure reports the lock it could not take, never git’s trailing advice', () => {
  const lock = path.join(os.tmpdir(), 'fixture-repo', '.git', 'index.lock');
  const error = {
    status: 128,
    stderr: [
      `fatal: Unable to create '${lock}': File exists.`,
      '',
      'Another git process seems to be running in this repository, e.g.',
      "an editor opened by 'git commit'. Please make sure all processes",
      'are terminated then try again. If it still fails, a git process',
      'may have crashed in this repository earlier:',
      'remove the file manually to continue.',
      '',
    ].join('\n'),
  };

  const reported = gitFailure(error);

  assert.equal(reported, `git exit 128: fatal: Unable to create '${lock}': File exists.`, reported);
  assert.doesNotMatch(reported, /remove the file manually/, reported);
  assert.doesNotMatch(reported, /\n/, reported);
});

test('a git failure with no stderr still reports git’s exit status', () => {
  assert.equal(gitFailure({ status: 128 }), 'git exit 128');
  assert.equal(gitFailure({}), 'git exit 1', 'a spawn failure is an exit status too, never a silent 0');
  assert.equal(gitFailure({ status: 1, stderr: 'error: could not read\n' }), 'git exit 1: error: could not read');
});
