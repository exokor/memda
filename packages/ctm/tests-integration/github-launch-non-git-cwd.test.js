'use strict';

// A session that
// does not work on a git repo is never affected by GitHub. Session launch asks the GitHub selector
// service for its token-free launch inputs BEFORE the session folder is considered, and on a machine
// WITH GitHub metadata that read fails closed (`context_unavailable`, `github_config_conflict`, ...).
// A session in a plain folder (`~`, `/tmp/notes`, a scratch dir) therefore used to be refused even
// though it has nothing to do with git.
//
// `readGithubLaunchSpecFields({ ..., cwd })` now answers that question from the FOLDER alone: with no
// explicit account id and a folder that is provably NOT inside a git work tree, the service is never
// consulted. Everything below drives the real helper with a spy service -- no server, no DB file, no
// child process and no real HOME; every temp dir lives under the first probe-clean scratch base (os.tmpdir(), HOME, /var/tmp, /dev/shm) and is removed in after().

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { githubError } = require('@memda/shared/github-account-selection');
const {
  isInsideGitWorkTree,
  readGithubLaunchSpecFields,
} = require('../lib/github-launch-context');

const GH_INPUTS = Object.freeze({ enabled: true, machineId: 'machine-1', world: { accounts: [], bindings: {}, revision: 1 } });

let tempRoot = '';

// The temp base must itself be outside any git work tree: on some Linux boxes a sandbox leaves a
// `.git` entry directly in /tmp (a bind-mount point), which would make every fixture "inside git".
//
// A leaked EMPTY /tmp/.git makes the runner's own TMPDIR *and* the
// hermetic HOME (both sit under os.tmpdir()) read as "inside a work tree", which silently turned
// this whole suite into skips. The probe is authoritative, so fall back to the other world-writable
// scratch roots until one answers `false` instead of asserting that TMPDIR/HOME are clean.
const CANDIDATE_BASES = Object.freeze([
  os.tmpdir(),
  os.homedir(),
  '/var/tmp', // POSIX scratch: the usual fallback when /tmp carries a stray marker
  '/dev/shm', // Linux tmpfs; absent on macOS, where the probe answers null and the next base runs
]);

function writableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false; // missing or read-only: not a base this suite can build a fixture under
  }
}

async function plainTempBase() {
  for (const base of CANDIDATE_BASES) {
    if (!writableDir(base)) continue;
    if (await isInsideGitWorkTree(base) === false) return base;
  }
  return null;
}

// Set only when NO candidate scratch root is outside git (e.g. the suite runner's private TMPDIR/HOME
// and the /var/tmp + /dev/shm fallbacks all sit under a directory that holds a stray `.git`): the
// tests that need a provably plain folder skip with this reason. On a host with one clean scratch
// root they run.
let noPlainBase = '';
function skipWithoutPlainBase(t) {
  if (!noPlainBase) return false;
  t.skip(noPlainBase);
  return true;
}

before(async () => {
  const base = await plainTempBase();
  if (!base) noPlainBase = 'no temp base outside a git work tree on this machine (os.tmpdir(), HOME, /var/tmp and /dev/shm all sit under a directory holding a .git entry)';
  tempRoot = fs.mkdtempSync(path.join(base || os.tmpdir(), '.ctm-github-non-git-cwd-'));
  // A plain folder with nothing git about it, plus one that DOES look like a checkout (`.git/` dir)
  // and one that looks like a linked worktree/submodule (`.git` FILE).
  fs.mkdirSync(path.join(tempRoot, 'plain', 'nested', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'repo', '.git', 'objects'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'repo', 'src', 'inner'), { recursive: true });
  fs.mkdirSync(path.join(tempRoot, 'linked', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tempRoot, 'linked', '.git'), 'gitdir: /somewhere/else/.git/worktrees/linked\n');
});

after(() => {
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

function plainDir() { return path.join(tempRoot, 'plain'); }
function repoDir() { return path.join(tempRoot, 'repo'); }
function linkedDir() { return path.join(tempRoot, 'linked'); }

/** The spy service: records every read, returns `result` (or throws `error` when one is given). */
function spyService({ result = GH_INPUTS, error = null } = {}) {
  const calls = [];
  return {
    calls,
    service: {
      async readLaunchInputs(args) {
        calls.push(args);
        if (error) throw error;
        return result;
      },
    },
  };
}

test('isInsideGitWorkTree answers true/false and null (= unknown) from the folder alone', async (t) => {
  if (skipWithoutPlainBase(t)) return;
  assert.equal(await isInsideGitWorkTree(repoDir()), true, 'a `.git/` directory is a work tree');
  assert.equal(await isInsideGitWorkTree(path.join(repoDir(), 'src', 'inner')), true, 'a nested folder of a checkout is inside one');
  assert.equal(await isInsideGitWorkTree(linkedDir()), true, 'a `.git` FILE (worktree/submodule redirector) is a work tree');
  assert.equal(await isInsideGitWorkTree(path.join(linkedDir(), 'sub')), true, 'a folder under a `.git`-file ancestor is inside one');
  assert.equal(await isInsideGitWorkTree(plainDir()), false, 'a plain temp folder is not inside any work tree');
  assert.equal(await isInsideGitWorkTree(path.join(tempRoot, 'plain', 'nested', 'deep')), false);
  assert.equal(await isInsideGitWorkTree(path.join(plainDir(), 'does-not-exist')), null, 'ENOENT is unknown, never `false`');
  assert.equal(await isInsideGitWorkTree(''), null, 'an empty folder is unknown');
  assert.equal(await isInsideGitWorkTree('relative/folder'), null, 'a relative folder is unknown');
  assert.equal(await isInsideGitWorkTree(null), null);
  assert.equal(await isInsideGitWorkTree(undefined), null);
});

test('a non-git folder with no explicit account never consults the service', async (t) => {
  if (skipWithoutPlainBase(t)) return;
  const spy = spyService();
  const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', agentRole: 'owner', cwd: plainDir() });
  assert.deepEqual(fields, { githubLaunchEnabled: true, githubLaunchInputs: null });
  assert.equal(spy.calls.length, 0, 'readLaunchInputs was never called');
  // The nested form of the same folder is the same answer.
  const nested = spyService();
  const nestedFields = await readGithubLaunchSpecFields({ service: nested.service, sessionId: 's2', cwd: path.join(plainDir(), 'nested', 'deep') });
  assert.equal(nestedFields.githubLaunchInputs, null);
  assert.equal(nested.calls.length, 0);
});

test('githubLaunchEnabled still reports whether a service existed at all', async (t) => {
  if (skipWithoutPlainBase(t)) return;
  assert.deepEqual(
    await readGithubLaunchSpecFields({ service: null, sessionId: 's1', cwd: plainDir() }),
    { githubLaunchEnabled: false, githubLaunchInputs: null },
  );
  const spy = spyService();
  assert.equal((await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', cwd: plainDir() })).githubLaunchEnabled, true);
});

test('a folder holding `.git/` (and a nested subdir of it) still reads the service', async () => {
  for (const cwd of [repoDir(), path.join(repoDir(), 'src', 'inner')]) {
    const spy = spyService();
    const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', agentRole: 'worker', cwd });
    assert.equal(fields.githubLaunchInputs, GH_INPUTS, `the service result is returned for ${cwd}`);
    assert.deepEqual(spy.calls, [{ sessionId: 's1', explicitAccountId: null, agentRole: 'worker' }]);
  }
});

test('a folder whose ancestor holds a `.git` FILE (worktree style) still reads the service', async () => {
  for (const cwd of [linkedDir(), path.join(linkedDir(), 'sub')]) {
    const spy = spyService();
    const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', cwd });
    assert.equal(fields.githubLaunchInputs, GH_INPUTS, `the service result is returned for ${cwd}`);
    assert.equal(spy.calls.length, 1);
  }
});

test('an explicit account id always reads the service, even in a non-git folder', async () => {
  const spy = spyService();
  const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', explicitAccountId: 'acct-a', cwd: plainDir() });
  assert.equal(fields.githubLaunchInputs, GH_INPUTS);
  assert.deepEqual(spy.calls, [{ sessionId: 's1', explicitAccountId: 'acct-a', agentRole: '' }]);

  const refusing = spyService({ error: githubError('context_unavailable') });
  await assert.rejects(
    readGithubLaunchSpecFields({ service: refusing.service, sessionId: 's1', explicitAccountId: 'acct-a', cwd: plainDir() }),
    (error) => error.code === 'context_unavailable',
    'the service own refusal still rejects for git work',
  );
  assert.equal(refusing.calls.length, 1);
});

test('a missing or empty cwd is unknown, so the service is still read', async () => {
  for (const cwd of [path.join(plainDir(), 'does-not-exist'), '']) {
    const spy = spyService();
    const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', cwd });
    assert.equal(fields.githubLaunchInputs, GH_INPUTS, `the service is read for cwd=${JSON.stringify(cwd)}`);
    assert.equal(spy.calls.length, 1);
  }
  // An omitted `cwd` is the pre-change call shape and keeps today's behaviour too.
  const spy = spyService();
  assert.equal((await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1' })).githubLaunchInputs, GH_INPUTS);
  assert.equal(spy.calls.length, 1);
});

test('a non-git folder resolves even when the service would have thrown', async (t) => {
  if (skipWithoutPlainBase(t)) return;
  const spy = spyService({ error: githubError('context_unavailable') });
  const fields = await readGithubLaunchSpecFields({ service: spy.service, sessionId: 's1', cwd: plainDir() });
  assert.deepEqual(fields, { githubLaunchEnabled: true, githubLaunchInputs: null });
  assert.equal(spy.calls.length, 0);
});
