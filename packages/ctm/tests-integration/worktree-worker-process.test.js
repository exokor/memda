'use strict';

// The worktree worker runs as
// its own forked process by default (CTM_WORKTREE_WORKER_PROCESS unset) and as today's
// worker_thread with the flag set to 0. These tests drive BOTH transports through the REAL client
// (lib/worktree-worker-client.js) against a REAL temp git repo, and compare the results
// deep-equal. Nothing here mocks git or the worker.
//
// The env flag is flipped per client (the client reads it in start()), never at module top level,
// and always restored.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../../../tools/wait-for');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');

const REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 2_000;
const ENV_KEYS = ['CTM_WORKTREE_WORKER_PROCESS', 'CTM_PERF_ATTRIBUTION', 'NODE_ENV'];
const IS_LINUX = process.platform === 'linux';

let savedEnv;
let repoDir;     // plain temp repo: one commit on main, used by the op-parity cases
let slowRepoDir; // temp repo whose core.fsmonitor hook sleeps, so one git child is observable

// Path the slow repo's fsmonitor hook creates the moment the worker's git child starts. It is the
// causal barrier for "the request is in flight" and the sampler window for: no test
// has to guess a delay.
function slowStatusSentinel(dir) {
  return path.join(dir, '.git', 'fsmonitor-ran');
}

function gitIn(cwd) {
  // sanitizedGitEnv() (tools/git-test-env.js): a fixture `git` must never
  // inherit an ambient GIT_DIR/GIT_WORK_TREE, and must not pick up a managed system gitconfig or
  // start background maintenance on the fixture.
  return (...args) => execFileSync('git', [
    '-c', 'user.email=fx3@test', '-c', 'user.name=fx3', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(dir, { slowStatus = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const git = gitIn(dir);
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');
  if (slowStatus) {
    // The hook makes every `git status` in this repo take ~0.6 s, which turns "the worker's git
    // child is alive right now" from a race into a window a 10 ms /proc sampler cannot miss. The
    // hook also drops a sentinel file as its first action, so a test can wait for the git child to
    // actually be running instead of sleeping.
    const hook = path.join(dir, '.git', 'fsmonitor-hook.sh');
    fs.writeFileSync(hook, `#!/bin/sh\n: > "${slowStatusSentinel(dir)}"\nsleep 0.6\nexit 1\n`);
    fs.chmodSync(hook, 0o755);
    git('config', 'core.fsmonitor', hook);
  }
}

before(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  // The worker's own child-process census is on by default; pin it so a hermetic-runner default
  // cannot silently make the census assertion vacuous.
  process.env.CTM_PERF_ATTRIBUTION = '1';
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fx3-repo-'));
  slowRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fx3-slow-repo-'));
  makeRepo(repoDir);
  makeRepo(slowRepoDir, { slowStatus: true });
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv?.[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of [repoDir, slowRepoDir]) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The client picks its transport in start(), so the mode is set per client and restored after.
async function withClient(mode, run) {
  const previous = process.env.CTM_WORKTREE_WORKER_PROCESS;
  if (mode === 'process') delete process.env.CTM_WORKTREE_WORKER_PROCESS;
  else process.env.CTM_WORKTREE_WORKER_PROCESS = '0';
  const client = createWorktreeWorkerClient({
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  });
  try {
    await client.start();
    return await run(client);
  } finally {
    if (previous === undefined) delete process.env.CTM_WORKTREE_WORKER_PROCESS;
    else process.env.CTM_WORKTREE_WORKER_PROCESS = previous;
    await client.close();
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; /* expected: ESRCH means the process is gone */
  }
}

async function waitForGone(pid, budgetMs) {
  try {
    await waitFor(() => !isAlive(pid), {
      timeoutMs: budgetMs,
      intervalMs: 25,
      label: `worker process ${pid} to exit`,
    });
    return true;
  } catch {
    return false; /* expected: the poll deadline passed with the process still alive */
  }
}

// /proc/<pid>/stat: field 4 (ppid) is the FIRST field after the parenthesised comm, which may
// itself contain spaces — hence the lastIndexOf(')').
function readParentPid(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}

function readChildPids(pid) {
  const children = new Set();
  let tids = [];
  try {
    tids = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return children; /* expected: the worker process is gone */
  }
  for (const tid of tids) {
    let raw = '';
    try {
      raw = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8');
    } catch {
      continue; /* expected: the thread exited between readdir and read */
    }
    for (const value of raw.trim().split(/\s+/)) if (value) children.add(Number(value));
  }
  return children;
}

// Records {pid, ppid} for every direct child of the worker process seen while sampling — the
// child's ppid is read at sample time, because the git process may be gone by the time the op
// returns.
function startChildSampler(workerPid, intervalMs = 10) {
  const seen = new Map();
  const timer = setInterval(() => {
    for (const childPid of readChildPids(workerPid)) {
      if (seen.has(childPid)) continue;
      try {
        seen.set(childPid, readParentPid(childPid));
      } catch {
        /* expected: the child exited before /proc could be read; another sample will catch the next one */
      }
    }
  }, intervalMs);
  return { seen, stop: () => clearInterval(timer) };
}

const OPS = [
  ['getBranch', {}],
  ['resolveRef', { ref: 'HEAD' }],
  ['repoFacts', {}],
  ['statusV2', {}],
  ['listWorktrees', {}],
  ['getUnmergedCommitList', { branch: 'main', baseBranch: 'main' }],
];

test('the same real git ops return deep-equal results in process mode and thread mode', async () => {
  const collect = async (mode) => {
    const results = {};
    const transport = await withClient(mode, async (client) => {
      for (const [op, payload] of OPS) {
        results[op] = await client.request(op, { cwd: repoDir, ...payload });
      }
      return client.worker instanceof Worker ? 'worker_thread' : 'process';
    });
    return { results, transport };
  };

  const threaded = await collect('thread');
  const forked = await collect('process');

  assert.equal(threaded.transport, 'worker_thread');
  assert.equal(forked.transport, 'process');
  assert.deepEqual(forked.results, threaded.results);
  assert.equal(forked.results.getBranch.branch, 'main');
  assert.match(forked.results.resolveRef.sha, /^[0-9a-f]{40}$/);
});

test('process mode forks the worker, and the op runs git inside that process', async () => {
  await withClient('process', async (client) => {
    const workerPid = client.worker.pid;
    assert.equal(typeof workerPid, 'number');
    assert.notEqual(workerPid, process.pid);
    assert.equal(isAlive(workerPid), true, 'the forked worker process is not running');
    if (IS_LINUX) assert.equal(readParentPid(workerPid), process.pid, 'the worker is not our own child process');

    const censusBefore = client.getStatus().spawns.total.count;
    const sampler = startChildSampler(workerPid);
    try {
      await client.request('statusV2', { cwd: slowRepoDir });
    } finally {
      sampler.stop();
    }

    // The census in getStatus() is the WORKER's own (its status rides every message): a spawn in
    // this test process could not appear there.
    const census = client.getStatus().spawns;
    assert.ok(
      census.total.count > censusBefore,
      `worker census did not grow across the op (${censusBefore} -> ${census.total.count})`,
    );
    assert.ok(
      Object.keys(census.byKey).some(key => key.includes('git')),
      `no git call site in the worker census: ${JSON.stringify(census.byKey)}`,
    );

    if (IS_LINUX) {
      assert.ok(sampler.seen.size > 0, 'no git child of the worker process was observed');
      for (const [childPid, parentPid] of sampler.seen) {
        assert.equal(parentPid, workerPid, `git child ${childPid} ran under pid ${parentPid}, not the worker ${workerPid}`);
      }
    }
  });
});

test('SIGKILLing the worker process rejects the in-flight request and the next request starts a new worker', async () => {
  const client = createWorktreeWorkerClient({
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  });
  try {
    await client.start();
    const firstPid = client.worker.pid;
    // already ran a status in this repo, so clear the sentinel first: the wait below must
    // observe THIS request's git child, not a leftover from the previous op.
    fs.rmSync(slowStatusSentinel(slowRepoDir), { force: true });
    const inflight = client.request('statusV2', { cwd: slowRepoDir });
    // Causal barrier instead of a sleep: the slow repo's fsmonitor hook drops this sentinel as its
    // first action, so its existence proves the request reached the worker and its git child is
    // running. The hook then sleeps 0.6 s, so the kill below is guaranteed to land in flight.
    await waitFor(() => fs.existsSync(slowStatusSentinel(slowRepoDir)), {
      timeoutMs: REQUEST_TIMEOUT_MS,
      intervalMs: 10,
      label: 'the worker git child to start (fsmonitor sentinel)',
    });
    process.kill(firstPid, 'SIGKILL');

    await assert.rejects(inflight, (error) => {
      assert.equal(error.code, 'CTM_WORKTREE_WORKER_EXIT');
      return true;
    });

    const next = await client.request('getBranch', { cwd: repoDir });
    assert.equal(next.branch, 'main');
    assert.equal(typeof client.worker.pid, 'number');
    assert.notEqual(client.worker.pid, firstPid);
  } finally {
    await client.close();
  }
});

test('close() leaves no worker process alive', async () => {
  const client = createWorktreeWorkerClient({
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  });
  await client.start();
  const pid = client.worker.pid;
  assert.equal(isAlive(pid), true);

  await client.close();

  const gone = await waitForGone(pid, CLOSE_TIMEOUT_MS + 1000);
  assert.equal(gone, true, `worker process ${pid} is still alive after close()`);
});

test('CTM_WORKTREE_WORKER_PROCESS=0 keeps the worker_thread transport', async () => {
  await withClient('thread', async (client) => {
    assert.ok(client.worker instanceof Worker, 'flag 0 did not start a worker_thread');
    const result = await client.request('getBranch', { cwd: repoDir });
    assert.deepEqual(result, { branch: 'main' });
  });
});

test('a forked worker that exits before ready rejects the request instead of hanging', async () => {
  // Regression: a forked process reports a crash with 'exit' only (a worker_thread emits 'error'
  // first), and if the client unrefs the child, start() never settles and the event loop empties
  // under the awaiting caller. The request must reject with the typed exit code.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fx3-early-exit-'));
  const workerPath = path.join(dir, 'early-exit-worker.js');
  fs.writeFileSync(workerPath, "'use strict';\nprocess.exit(3);\n");
  const previous = process.env.CTM_WORKTREE_WORKER_PROCESS;
  delete process.env.CTM_WORKTREE_WORKER_PROCESS;
  const client = createWorktreeWorkerClient({
    workerPath,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  });
  try {
    await assert.rejects(client.request('getBranch', { cwd: repoDir }), (error) => {
      assert.equal(error.code, 'CTM_WORKTREE_WORKER_EXIT');
      assert.match(error.message, /code 3/);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env.CTM_WORKTREE_WORKER_PROCESS;
    else process.env.CTM_WORKTREE_WORKER_PROCESS = previous;
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
