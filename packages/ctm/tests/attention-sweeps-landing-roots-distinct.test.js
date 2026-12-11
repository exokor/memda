'use strict';
// @test-inputs: ../lib/program/attention-sweeps.js ../lib/process-launch.js

// createLandingReads().listLandingRoots `await`ed `commonDirFor(session.cwd)` once per SESSION,
// every 2 s — the awaits dominated a past profile of one poll, most of the cost the await chain
// itself, because `commonDirFor` memoizes FOREVER and every one of those awaits still cost a
// microtask turn to reach a cache hit. The loop now resolves each session's cache KEY synchronously,
// collects the DISTINCT misses and awaits only those.
//
//   60 sessions over 3 cwds with a WARM cache: `git` is invoked 0 times, the returned roots are
//          identical to the cold pass, and the whole call resolves in ONE microtask turn — measured
//          against a self-perpetuating microtask chain, the same measurement applied to the
//          per-session-await shape the fix removes (asserted here as a control, so this test cannot
//          silently stop detecting the regression).
//   (a live re-measure) is not this file's business.
//
// Tier: unit. The git runner is a fake broker client answering in-process (no git process, no session,
// no port, no network); the injected clock keeps the jobs-dir TTL deterministic; the scratch roots live
// under os.tmpdir(). Test hygiene: `fs.promises.access` is wrapped in `before` and restored in
// `after`, the broker hook is detached in `after`, and no test waits on the wall clock.

const { test, describe, after, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLandingReads } = require('../lib/program/attention-sweeps');
const processLaunch = require('../lib/process-launch');

const T0 = 1_700_000_000_000;
const SESSIONS_PER_DIR = 20; // 3 cwds x 20 = the 60 sessions the test names

const tmpDirs = [];
const realAccess = fs.promises.access;
let accessCalls = 0;

before(() => {
  fs.promises.access = function countingAccess(...args) {
    accessCalls += 1;
    return realAccess.apply(fs.promises, args);
  };
});

after(() => {
  fs.promises.access = realAccess;
  processLaunch._setBrokerForTest(null);
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort scratch cleanup */ }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A scratch git common dir that really has `<dir>/landing/jobs` on disk. */
function commonDir(prefix) {
  const dir = mkTmp(prefix);
  fs.mkdirSync(path.join(dir, 'landing', 'jobs'), { recursive: true });
  return dir;
}

/** The fake broker client: `git -C <cwd> rev-parse ...` answers the common dir mapped to that cwd. */
function fakeGitBroker(commonDirFor) {
  const calls = [];
  return {
    calls,
    async start() {},
    status() { return { ready: true, pid: 4242, inFlight: 0, restarts: 0, exited: 0, lastError: '' }; },
    request(req) {
      calls.push(req);
      const dir = commonDirFor(req.args[1]);
      if (!dir) return Promise.resolve({ code: 128, signal: null, stdout: '', stderr: 'fatal: not a git repository\n' });
      return Promise.resolve({ code: 0, signal: null, stdout: `${dir}\n`, stderr: '' });
    },
    cancel() {},
    async close() {},
  };
}

/** 60 sessions over 3 DISTINCT cwds (20 sessions share each cwd's repository). */
function fixture() {
  const dirs = [commonDir('ctm-roots-distinct-a-'), commonDir('ctm-roots-distinct-b-'), commonDir('ctm-roots-distinct-c-')];
  const map = new Map();
  const sessions = [];
  dirs.forEach((dir, index) => {
    const cwd = path.join(dir, '..', `worktree-${index}`);
    map.set(path.resolve(cwd), dir);
    for (let n = 0; n < SESSIONS_PER_DIR; n += 1) sessions.push({ id: `sess-${index}-${n}`, cwd });
  });
  return { dirs, map, sessions, roots: dirs.map((dir) => path.join(dir, 'landing')).sort() };
}

/**
 * Runs `fn()` while a self-perpetuating microtask chain counts every turn the event loop takes before
 * fn's promise resolves. A function that awaits nothing (all cache hits) costs the same as a bare
 * resolved promise; one await per session costs a turn per session. Nothing here is a wall-clock
 * measurement — it is a count of already-queued microtasks.
 */
async function measureTurns(fn) {
  let turns = 0;
  let stop = false;
  const spin = (async () => { while (!stop) { turns += 1; await null; } })();
  let value;
  try {
    value = await fn();
  } finally {
    stop = true;
  }
  await spin;
  return { turns, value };
}

function readsOver(sessions, map, now) {
  processLaunch._setBrokerForTest(fakeGitBroker((cwd) => map.get(path.resolve(cwd)) || null));
  return createLandingReads({}, { listSessions: () => sessions, now });
}

describe('listLandingRoots over DISTINCT cwds', () => {
  test('a cold pass resolves each distinct cwd once; a warm pass resolves with 0 git probes and 0 fs accesses', async () => {
    const { map, sessions, roots } = fixture();
    assert.strictEqual(sessions.length, 60, 'the test names 60 sessions');
    const client = fakeGitBroker((cwd) => map.get(path.resolve(cwd)) || null);
    processLaunch._setBrokerForTest(client);
    const reads = createLandingReads({}, { listSessions: () => sessions, now: () => T0 });
    try {
      const coldAccesses = accessCalls;
      const cold = await reads.listLandingRoots();
      assert.strictEqual(client.calls.length, 3, 'one probe per distinct cwd, not one per session');
      assert.strictEqual(accessCalls - coldAccesses, 3, 'one jobs-dir access per distinct root');
      assert.deepStrictEqual(cold.slice().sort(), roots);

      // Second pass with the SAME client (which keeps its own call log): the cache is warm for both
      // the common dir and the jobs dir, so nothing may spawn and nothing may touch the filesystem.
      const warmAccesses = accessCalls;
      const { turns, value } = await measureTurns(() => reads.listLandingRoots());
      assert.strictEqual(client.calls.length, 3, 'a warm cache invokes git 0 more times');
      assert.strictEqual(accessCalls - warmAccesses, 0, 'a warm jobs-dir cache probes no path');
      assert.deepStrictEqual(value.slice().sort(), cold.slice().sort(), 'the returned roots are unchanged');
      assert.ok(turns <= 4, `the warm call resolved in ${turns} microtask turn(s), not one per session`);
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });

  test('control: the per-session-await shape the fix removed costs one microtask turn per session', async () => {
    const { sessions } = fixture();
    const { turns } = await measureTurns(async () => {
      for (const session of sessions) await Promise.resolve(session.cwd);
    });
    assert.ok(turns >= 30, `the turn counter is sensitive: ${turns} turns for ${sessions.length} per-session awaits`);
  });

  test('a cwd adopted after the first pass costs exactly one probe and does not re-probe the rest', async () => {
    const { dirs, map, sessions, roots } = fixture();
    const client = fakeGitBroker((cwd) => map.get(path.resolve(cwd)) || null);
    processLaunch._setBrokerForTest(client);
    const reads = createLandingReads({}, { listSessions: () => sessions, now: () => T0 });
    try {
      assert.deepStrictEqual((await reads.listLandingRoots()).slice().sort(), roots);
      assert.strictEqual(client.calls.length, 3);

      // A session opened in a fourth repository: just its own cwd is resolved.
      const late = path.join(dirs[0], '..', 'worktree-late');
      map.set(path.resolve(late), dirs[0]);
      sessions.push({ id: 'sess-late', cwd: late });
      const next = await reads.listLandingRoots();
      assert.strictEqual(client.calls.length, 4, 'only the new distinct cwd is probed');
      assert.deepStrictEqual(next.slice().sort(), roots, 'the late cwd resolves to a root already known');
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });

  test('sessions with no cwd are skipped and never counted as a distinct miss', async () => {
    const { map, sessions, roots } = fixture();
    const client = fakeGitBroker((cwd) => map.get(path.resolve(cwd)) || null);
    processLaunch._setBrokerForTest(client);
    const withGaps = sessions.concat([{ id: 'no-cwd-1' }, null, { id: 'no-cwd-2', cwd: '' }]);
    const reads = createLandingReads({}, { listSessions: () => withGaps, now: () => T0 });
    try {
      assert.deepStrictEqual((await reads.listLandingRoots()).slice().sort(), roots);
      assert.strictEqual(client.calls.length, 3);
    } finally {
      processLaunch._setBrokerForTest(null);
    }
  });
});
