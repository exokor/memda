'use strict';
// @test-inputs: ../lib/program/attention-sweeps.js ../lib/process-launch.js

//
//   lib/program/attention-sweeps.js's ONE launcher is lib/process-launch.js's execFile, so
//                the `git rev-parse --git-common-dir` probe `commonDirFor` makes from the 2 s program
//                drain goes over the spawn broker instead of forking CTM's main thread. Proven
//                behaviourally with `process-launch._setBrokerForTest`: the call is counted brokered and
//                the fake client sees the exact `-C <cwd> rev-parse …` argv.
//   50 sessions over 2 distinct git common dirs cost AT MOST 2 `fs.promises.access` calls on
//                the first pass and ZERO on a second pass inside the 30 s window — the answer is keyed by
//                the landing root (the common dir's own output), not by the session.
//   After the window elapses (an INJECTED clock — no wall-clock wait) the root is probed
//                again, so a `jobs` directory created in the meantime becomes a root within the window.
//
// Tier: unit. The git runner is a fake broker client that answers in-process (no git process, no
// session, no port, no network); the clock is injected; the scratch roots live under `os.tmpdir()`.
// Test hygiene: `fs.promises.access` is wrapped in `before` and restored in `after`, the
// broker hook is detached in `after`, and no test waits on the wall clock.

const { test, describe, after, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLandingReads, createAttentionSweeps } = require('../lib/program/attention-sweeps');
const processLaunch = require('../lib/process-launch');

const T0 = 1_700_000_000_000;
const SESSIONS_PER_DIR = 25;

const tmpDirs = [];
const realAccess = fs.promises.access;
let accessCalls = 0;

before(() => {
  // Counts `fs.promises.access` calls; the wrapper is transparent, so the reader under test is the
  // production one and every scratch file it asks about is really on disk.
  fs.promises.access = function countingAccess(...args) {
    accessCalls += 1;
    return realAccess.apply(fs.promises, args);
  };
});

after(() => {
  fs.promises.access = realAccess;
  processLaunch._setBrokerForTest(null);
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A scratch git common dir; `withJobs` creates the `<dir>/landing/jobs` marker the reader looks for. */
function commonDir(prefix, withJobs) {
  const dir = mkTmp(prefix);
  if (withJobs) fs.mkdirSync(path.join(dir, 'landing', 'jobs'), { recursive: true });
  return dir;
}

/**
 * The fake broker client: `git -C <cwd> rev-parse …` answers the common dir the test mapped to that cwd.
 * This is the same seam `_setBrokerForTest` installs in production's own tests — nothing is spawned.
 */
function fakeGitBroker(commonDirFor) {
  const calls = [];
  return {
    calls,
    async start() {},
    status() {
      return { ready: true, pid: 4242, inFlight: 0, restarts: 0, exited: 0, lastError: '' };
    },
    request(req) {
      calls.push(req);
      const cwd = req.args[1];
      const dir = commonDirFor(cwd);
      if (!dir) return Promise.resolve({ code: 128, signal: null, stdout: '', stderr: 'fatal: not a git repository\n' });
      return Promise.resolve({ code: 0, signal: null, stdout: `${dir}\n`, stderr: '' });
    },
    cancel() {},
    async close() {},
  };
}

/** 50 sessions whose cwds resolve to `dirs.length` distinct common dirs (25 sessions each). */
function sessionsFor(dirs) {
  const sessions = [];
  const map = new Map();
  dirs.forEach((dir, index) => {
    for (let n = 0; n < SESSIONS_PER_DIR; n += 1) {
      const cwd = path.join(dir, '..', `worktree-${index}-${n}`);
      map.set(path.resolve(cwd), dir);
      sessions.push({ id: `sess-${index}-${n}`, cwd });
    }
  });
  return { sessions, map };
}

function readsOver(sessions, map, now) {
  processLaunch._setBrokerForTest(fakeGitBroker((cwd) => map.get(path.resolve(cwd)) || null));
  return createLandingReads({}, { listSessions: () => sessions, now });
}

// --- The launcher is process-launch ------------------------------------------------------------------

describe('lib/program/attention-sweeps.js launches through lib/process-launch', () => {
  test('commonDirFor is brokered (the rev-parse probe goes to the broker, not node:child_process)', async () => {
    const dir = commonDir('ctm-roots-broker-', true);
    const cwd = path.join(dir, '..', 'worktree-broker');
    const client = fakeGitBroker(() => dir);
    processLaunch._setBrokerForTest(client);
    try {
      const before = processLaunch.status().brokered;
      const reads = createLandingReads({}, { listSessions: () => [{ id: 'sess-broker', cwd }], now: () => T0 });
      const roots = await reads.listLandingRoots();
      assert.deepStrictEqual(roots, [path.join(dir, 'landing')]);
      assert.strictEqual(processLaunch.status().brokered, before + 1, 'the probe was counted as brokered');
      assert.strictEqual(client.calls.length, 1);
      assert.deepStrictEqual(
        [client.calls[0].file, ...client.calls[0].args],
        ['git', '-C', path.resolve(cwd), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        'the broker got the exact command',
      );
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });
});

// --- One access per distinct common dir, not per session ---------------------------------------------

describe('one access per distinct git common dir per 30 s', () => {
  test('50 sessions over 2 common dirs cost 2 accesses on the first pass and 0 on the next', async () => {
    const dirA = commonDir('ctm-roots-a-', true);
    const dirB = commonDir('ctm-roots-b-', true);
    const { sessions, map } = sessionsFor([dirA, dirB]);
    assert.strictEqual(sessions.length, 50);
    const clock = { t: T0 };
    const reads = readsOver(sessions, map, () => clock.t);
    try {
      const first = accessCalls;
      const roots1 = await reads.listLandingRoots();
      assert.strictEqual(accessCalls - first, 2, 'exactly one access per distinct common dir');
      assert.deepStrictEqual(
        roots1.slice().sort(),
        [path.join(dirA, 'landing'), path.join(dirB, 'landing')].sort(),
      );

      clock.t = T0 + 29_999; // still inside the 30 s window
      const roots2 = await reads.listLandingRoots();
      assert.strictEqual(accessCalls - first, 2, 'a second pass inside the window probes nothing');
      assert.deepStrictEqual(roots2.slice().sort(), roots1.slice().sort());
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });

  test('a common dir with no jobs directory costs its one access and is not a root', async () => {
    const withJobs = commonDir('ctm-roots-yes-', true);
    const withoutJobs = commonDir('ctm-roots-no-', false);
    const { sessions, map } = sessionsFor([withJobs, withoutJobs]);
    const reads = readsOver(sessions, map, () => T0);
    try {
      const first = accessCalls;
      const roots = await reads.listLandingRoots();
      assert.strictEqual(accessCalls - first, 2, 'the miss is probed once too, then remembered');
      assert.deepStrictEqual(roots, [path.join(withJobs, 'landing')]);
      const again = await reads.listLandingRoots();
      assert.strictEqual(accessCalls - first, 2, 'the remembered MISS is not re-probed either');
      assert.deepStrictEqual(again, [path.join(withJobs, 'landing')]);
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });
});

// --- The window expires (injected clock) -------------------------------------------------------------

describe('after the window the root is probed again', () => {
  test('a jobs directory created inside the window is found on the next pass after it elapses', async () => {
    const dirA = commonDir('ctm-roots-ttl-a-', true);
    const dirB = commonDir('ctm-roots-ttl-b-', false);
    const { sessions, map } = sessionsFor([dirA, dirB]);
    const clock = { t: T0 };
    const reads = readsOver(sessions, map, () => clock.t);
    try {
      const first = accessCalls;
      assert.deepStrictEqual(await reads.listLandingRoots(), [path.join(dirA, 'landing')]);
      assert.strictEqual(accessCalls - first, 2);

      // The queue writes `<common>/landing/jobs` for the first time in dirB.
      fs.mkdirSync(path.join(dirB, 'landing', 'jobs'), { recursive: true });

      clock.t = T0 + 30_000; // exactly the TTL: the entry is stale
      const roots = await reads.listLandingRoots();
      assert.strictEqual(accessCalls - first, 4, 'both roots are probed once more after the window');
      assert.deepStrictEqual(
        roots.slice().sort(),
        [path.join(dirA, 'landing'), path.join(dirB, 'landing')].sort(),
        'the new jobs directory is a root within the window',
      );
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });

  test('a root that disappears is dropped on the first pass after the window', async () => {
    const dir = commonDir('ctm-roots-gone-', true);
    const { sessions, map } = sessionsFor([dir]);
    const clock = { t: T0 };
    const reads = readsOver(sessions, map, () => clock.t);
    try {
      assert.deepStrictEqual(await reads.listLandingRoots(), [path.join(dir, 'landing')]);
      fs.rmSync(path.join(dir, 'landing'), { recursive: true, force: true });
      assert.deepStrictEqual(await reads.listLandingRoots(), [path.join(dir, 'landing')], 'still inside the window');
      clock.t = T0 + 30_001;
      assert.deepStrictEqual(await reads.listLandingRoots(), [], 'the stale hit is gone after the window');
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });
});

// --- Sweep probes ---------------------
// Moved here (from tests/attention-sweeps-root-walk-once.test.js) so that NO NEW test file reaches
// lib/program/attention-sweeps.js and the hub modules behind it — this file already imports it.
//
//   A sweep over 10 delivered landing rows: `listLandingRoots` once, `readJobAsync` ≤ once per
//          (root, job).
//
// Tier: unit. `createAttentionSweeps` is driven over counting fakes — no port, no child process, no file,
// no clock read. The rows carry no matching hold, so the sweep stops after the lookup and no writer runs.

const ROOT_A = '/repo/a/landing';
const ROOT_B = '/repo/b/landing';
const NOW = 1_000_000_000_000; // far past any deliveredAtMs below, so every row is past the deadline

/** A landing attention row (the shape `router.attentionRows()` serves). */
function landingRow(jobId, id = `att-${jobId}`) {
  return { payload: { source: 'landing', item: jobId, id }, state: 'delivered', deliveredAtMs: 1 };
}

/** Counting readers: `roots` counts `listLandingRoots`, `reads` records each (root, file) read. */
function countingReads({ roots = [ROOT_A, ROOT_B], jobsIn = () => null, throwRoots = false } = {}) {
  const calls = { roots: 0, reads: [] };
  return {
    calls,
    listLandingRoots: async () => {
      calls.roots += 1;
      if (throwRoots) throw new Error('no readable root list');
      return roots;
    },
    // A job that carries no `hold` — the sweep looks it up and then stops (`if (!hold …) continue`).
    readJobAsync: async (root, file) => {
      calls.reads.push(`${root}::${file}`);
      return jobsIn(root, file);
    },
  };
}

function sweepsOver(rows, reads, extra = {}) {
  return createAttentionSweeps({
    router: { attentionRows: () => rows },
    listLandingRoots: reads.listLandingRoots,
    readJobAsync: reads.readJobAsync,
    now: () => NOW,
    ...extra,
  });
}

// --- One root walk per sweep -----------------------------------------------------------------------------------------

test('10 landing rows over 5 jobs → listLandingRoots once, one read per (root, job)', async () => {
  const reads = countingReads({
    // The job file exists only in ROOT_B, so every row's lookup is (miss in A) + (hit in B).
    jobsIn: (root, file) => (root === ROOT_B ? { id: file.replace(/\.json$/, '') } : null),
  });
  const rows = [];
  for (let i = 0; i < 10; i += 1) rows.push(landingRow(`j${i % 5}`));

  const sweeps = sweepsOver(rows, reads);
  const raised = await sweeps.sweepAttentionDeadlines();

  assert.deepEqual(raised, [], 'no row matched a hold, so nothing was escalated');
  assert.equal(reads.calls.roots, 1, 'the root walk happened ONCE for the whole sweep');
  // 5 distinct jobs × (miss A + hit B) = 10 reads — one per (root, job), NOT 2 per row (20).
  assert.equal(reads.calls.reads.length, 10, 'one read per (root, job file)');
  assert.equal(new Set(reads.calls.reads).size, reads.calls.reads.length, 'no (root, job) was read twice');
});

// --- probes: unlisted shapes ----------------------------------------------------------------------

test('probe: a job found in the FIRST root is read once (the walk short-circuits)', async () => {
  const reads = countingReads({ jobsIn: (root, file) => (root === ROOT_A ? { id: file } : null) });
  const rows = [landingRow('j1'), landingRow('j1'), landingRow('j1')];

  await sweepsOver(rows, reads).sweepAttentionDeadlines();
  assert.equal(reads.calls.roots, 1);
  assert.deepEqual(reads.calls.reads, [`${ROOT_A}::j1.json`], 'the hit in the first root ends the lookup');
});

test('probe: no qualifying row means NO root walk and NO read (the walk stays lazy)', async () => {
  const reads = countingReads();
  // Only rows that never reach findJob: a non-landing source, a missing item, and a row inside the
  // deadline / not delivered.
  const rows = [
    { payload: { source: 'other', item: 'x' }, state: 'delivered', deliveredAtMs: 1 },
    { payload: { source: 'landing' }, state: 'delivered', deliveredAtMs: 1 },
    { payload: { source: 'landing', item: 'y' }, state: 'pending', deliveredAtMs: 0 },
  ];
  const raised = await sweepsOver(rows, reads).sweepAttentionDeadlines();
  assert.deepEqual(raised, []);
  assert.equal(reads.calls.roots, 0, 'nothing qualified, so the roots were never walked');
  assert.equal(reads.calls.reads.length, 0);
});

test('probe: a throwing listLandingRoots is "no job" — attempted once, never thrown', async () => {
  const reads = countingReads({ throwRoots: true });
  const rows = [landingRow('j1'), landingRow('j2')];
  const sweeps = sweepsOver(rows, reads);
  let raised;
  await assert.doesNotReject(async () => { raised = await sweeps.sweepAttentionDeadlines(); });
  assert.deepEqual(raised, []);
  assert.equal(reads.calls.roots, 1, 'the failing walk is attempted once and its failure cached for the sweep');
  assert.equal(reads.calls.reads.length, 0);
});

test('probe: the cache is PER SWEEP — a second call re-reads (a job file can change between ticks)', async () => {
  const reads = countingReads({ jobsIn: (root, file) => (root === ROOT_B ? { id: file } : null) });
  const rows = [landingRow('j1')];
  const sweeps = sweepsOver(rows, reads);

  await sweeps.sweepAttentionDeadlines();
  await sweeps.sweepAttentionDeadlines();
  assert.equal(reads.calls.roots, 2, 'one root walk per sweep call');
  assert.equal(reads.calls.reads.length, 4, 'each sweep re-reads its (root, job) — no cross-sweep cache');
});

test('probe: a throwing readJobAsync still propagates — the memo adds no new failure mode', async () => {
  // Parity probe for the one call the hoist moved: `readJobAsync` was never guarded (only the root walk
  // was), so a job file that cannot be READ escapes `sweepAttentionDeadlines` exactly as it did before.
  // The read throws BEFORE the cache is written, so nothing is cached as a value either.
  const calls = { roots: 0, reads: 0 };
  const sweeps = createAttentionSweeps({
    router: { attentionRows: () => [landingRow('j1'), landingRow('j2')] },
    listLandingRoots: async () => { calls.roots += 1; return [ROOT_A]; },
    readJobAsync: async () => { calls.reads += 1; throw new Error('jobs dir unreadable'); },
    now: () => NOW,
  });
  await assert.rejects(sweeps.sweepAttentionDeadlines(), /jobs dir unreadable/);
  assert.equal(calls.roots, 1, 'the root walk happened once, before the read failed');
  assert.equal(calls.reads, 1, 'the throw aborts the sweep — the second row never reaches a read');
});

test('probe: an empty row set returns [] and touches nothing', async () => {
  const reads = countingReads();
  const raised = await sweepsOver([], reads).sweepAttentionDeadlines();
  assert.deepEqual(raised, []);
  assert.equal(reads.calls.roots, 0);
  assert.equal(reads.calls.reads.length, 0);
});
