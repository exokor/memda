'use strict';
// Acceptance:
// `git.currentBranch` is the plumbing half of "resolve the current branch". `git symbolic-ref -q
// --short HEAD` prints the short name and exits 0; exits 1 when HEAD is not a symbolic ref (detached
// HEAD) — the typed `null`; and exits 128 outside a repository, which stays a `git_failed` throw.
//
// The three cases are the whole contract, so they are pinned at the lowest level. Fixture git lives
// in tests/helpers/landing-world.js (the sanctioned fixture home): apart from the incident block at
// the bottom — one `/bin/sh` child through `train.runShell`, which is the point of that case — this
// file spawns nothing itself and stays in the unit tier, and the registry owns every temp dir it
// creates.
//
// The incident the block at the bottom pins: a land runner relaunched as a systemd unit
// named node by absolute path, but the unit's PATH had no node directory, so every
// `/bin/sh -c "node bin/…"` refresh child exited 127 and the batch failed
// most of its members with refresh_failed. `git.childEnv` now puts the runner's own node directory on
// every child PATH; a PATH that already names it, or an explicit `extra.PATH`, is left as given.
const { test, describe, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const git = require('../lib/landing/git');
const train = require('../lib/landing/train');

const { mkTmp, initRepo, runOk, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

// A scratch repository with one commit; `branch` names the branch to check out (`main` is the init
// branch, so `main` means "leave it where init put it").
function mkRepoOnBranch(prefix, branch = 'main') {
  const dir = mkTmp(prefix);
  initRepo(dir);
  fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  if (branch !== 'main') runOk(dir, ['checkout', '-q', '-b', branch]);
  return dir;
}

describe('landing git primitive: currentBranch', () => {
  test('a branch checkout resolves to its short name (slashed names intact)', () => {
    const repo = mkRepoOnBranch('ctm-landing-current-branch-', 'main');
    assert.strictEqual(git.currentBranch(repo), 'main', 'the init branch is reported by name');
    runOk(repo, ['checkout', '-q', '-b', 'feat/x']);
    assert.strictEqual(git.currentBranch(repo), 'feat/x', 'a slashed branch name is not a revision');
  });

  test('a detached HEAD is a typed null, never a throw (git-symbolic-ref exit 1)', () => {
    const repo = mkRepoOnBranch('ctm-landing-current-branch-detached-', 'main');
    runOk(repo, ['checkout', '-q', '--detach']);
    assert.strictEqual(git.currentBranch(repo), null);
  });

  test('a directory that is not a repository throws git_failed (exit 128)', () => {
    const plain = mkTmp('ctm-landing-current-branch-plain-');
    assert.throws(
      () => git.currentBranch(plain),
      (error) => {
        assert.strictEqual(error.code, 'git_failed', `typed git_failed, got ${error.code}: ${error.message}`);
        assert.match(error.message, /symbolic-ref/);
        return true;
      },
    );
  });
});

// ── Incident: the land runner's children must find the runner's own node ────────────────
// The contract: every child the queue spawns (`git.childEnv` → `train.runShell`) finds the node the
// runner itself runs on, whatever PATH the runner inherited — and a PATH that already names that
// directory, or an explicit `extra.PATH`, is left exactly as given.
const NODE_DIR = path.dirname(process.execPath);
// A systemd unit's default search path: no node directory on it.
const UNIT_PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(path.delimiter);

describe('git.childEnv PATH — the runner\'s node is on every child PATH', () => {
  // PATH is changed only inside a case and restored after it.
  let savedPath;
  beforeEach(() => { savedPath = process.env.PATH; });
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  });

  test('a PATH without the runner\'s node directory gets it prepended', () => {
    process.env.PATH = UNIT_PATH;
    const env = git.childEnv();
    assert.equal(env.PATH, [NODE_DIR, UNIT_PATH].join(path.delimiter));
  });

  test('a PATH that already names the directory is unchanged, wherever it sits', () => {
    const already = [UNIT_PATH, NODE_DIR].join(path.delimiter);
    process.env.PATH = already;
    assert.equal(git.childEnv().PATH, already);
  });

  test('no PATH at all becomes just the runner\'s node directory', () => {
    delete process.env.PATH;
    assert.equal(git.childEnv().PATH, NODE_DIR);
  });

  test('an explicit extra.PATH still wins', () => {
    process.env.PATH = UNIT_PATH;
    assert.equal(git.childEnv({ PATH: '/only/this' }).PATH, '/only/this');
  });

  test('withRunnerNode is pure over its argument', () => {
    assert.equal(git.withRunnerNode('/a:/b'.split(':').join(path.delimiter)), [NODE_DIR, '/a', '/b'].join(path.delimiter));
    assert.equal(git.withRunnerNode(undefined), NODE_DIR);
  });
});

describe('train.runShell PATH: the runner-node PATH fix, reproduced', () => {
  let savedPath;
  beforeEach(() => { savedPath = process.env.PATH; });
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  });

  test('`node` resolves in a /bin/sh child under a systemd-unit PATH (exit 7, never 127)', async () => {
    process.env.PATH = UNIT_PATH;
    const result = await train.runShell('node -e "process.exit(7)"', { cwd: __dirname, timeoutMs: 60000 });
    assert.equal(result.status, 7, `node was not found by the child: ${JSON.stringify(result)}`);
  });
});
