// Regression coverage for moving the two remaining ON-MAIN git paths off the event loop.
//
// The synchronous
// fork/exec spawn prefix of two git paths is a main-loop freeze risk:
//   1. _revParseCurrentBranch    — the 30s branch sweep, one `git rev-parse` per session cwd
//   2. richWorktreeStatusForPath — the on-turn-finish single-worktree status badge refresh
// This suite verifies the dedicated worktree-worker ops that let them run off-thread, and that
// the server routes through them (skip-on-fail, never an on-main spawn storm under load).

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

let pool = null;
let gitDir = '';
let nonGitDir = '';

before(async () => {
  // A real, self-contained git repo with one commit so rev-parse has a branch.
  gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-git-offload-'));
  const run = (args) => execFileSync('git', ['-C', gitDir, ...args], { env: sanitizedGitEnv(), stdio: 'pipe' });
  run(['init', '-q', '-b', 'work']);
  run(['config', 'user.email', 't@t']);
  run(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(gitDir, 'f.txt'), 'hi');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);

  nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-nongit-'));

  pool = createWorktreeWorkerClient({ requestTimeoutMs: 10000 });
  await pool.start();
});

after(async () => {
  if (pool) await pool.close();
  for (const d of [gitDir, nonGitDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

test('getBranch op returns the branch for a real git dir', async () => {
  const res = await pool.request('getBranch', { cwd: gitDir });
  assert.equal(res.branch, 'work');
});

test('getBranch op rejects for a non-git dir', async () => {
  await assert.rejects(pool.request('getBranch', { cwd: nonGitDir }));
});

test('richWorktreeStatusForPath op returns a status object for a real worktree', async () => {
  const res = await pool.request('richWorktreeStatusForPath', { worktreePath: gitDir, opts: { mainBranch: 'work' } });
  assert.ok(res && typeof res === 'object', 'op resolves a result envelope');
  assert.ok('worktree' in res, 'result carries a worktree field');
  // A valid worktree yields a status object (shape per git-utils richWorktreeStatusForPath).
  assert.ok(res.worktree && typeof res.worktree === 'object', 'worktree is a status object for a real worktree');
});

test('richWorktreeStatusForPath op returns null for a non-git path', async () => {
  const res = await pool.request('richWorktreeStatusForPath', {
    worktreePath: nonGitDir,
    opts: { mainBranch: 'main' },
  });
  assert.equal(res.worktree, null);
});

test('server routes both on-main git paths through the dedicated worker with no fallback', () => {
  const srv = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  // The tracking observer obtains branch and changes in the same dedicated worker operation.
  const rev = srv.slice(srv.indexOf('const _workspaceTrackingRuntime ='), srv.indexOf('function _observeWorkspaceActivity('));
  assert.ok(rev.includes("_runWorktreeWorkerOp('observeWorktree'"), 'tracking must dispatch the dedicated worker op');
  assert.doesNotMatch(rev, /execFile|spawn|_offthreadRead|_getReadPoolClient/);
  assert.ok(rev.includes('result?.observation'), 'the worker observation is the only result source');

  // _refreshOneSessionWorktreeStatus: offthread op + a skip sentinel that keeps the cached badge.
  const wt = srv.slice(srv.indexOf('async function _refreshOneSessionWorktreeStatus('),
                       srv.indexOf('function normalizeMemdaClientModelSelection('));
  assert.ok(wt.includes("_runWorktreeWorkerOp('richWorktreeStatusForPath'"), 'turn-finish badge must dispatch the dedicated worker op');
  assert.ok(wt.includes('catch { return false; }'), 'a wedged worker must preserve the badge, not run git on main');
});

test('dedicated worker registers both ops', () => {
  const w = fs.readFileSync(path.join(__dirname, '..', 'workers', 'worktree-worker.js'), 'utf8');
  assert.ok(w.includes("case 'richWorktreeStatusForPath':"), 'worker handles richWorktreeStatusForPath');
  assert.ok(w.includes("case 'getBranch':"), 'worker handles getBranch');
});
