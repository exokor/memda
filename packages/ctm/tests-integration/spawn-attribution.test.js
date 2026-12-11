'use strict';
// @test-inputs: ../lib/spawn-attribution.js ../lib/process-launch.js

// The passive child-process
// census in lib/spawn-attribution.js. These tests pin the per-thread subscription model, the
// label/site derivation and the known spawnSync gap. Measurement only -- every assertion is
// about what the census OBSERVED, never about a spawn's own behaviour.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const childProcess = require('node:child_process');
const { execFile, spawnSync } = childProcess;
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const processLaunch = require('../lib/process-launch');
const attribution = require('../lib/spawn-attribution');
const MODULE_PATH = require.resolve('../lib/spawn-attribution');

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, () => resolve());
  });
}

// One more turn of the loop after the callback, so the census's own 'close' listener (which
// is registered before execFile's own 'close' handler) has certainly recorded.
const settle = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------------------------
// The synchronous
// spawn time of every NATIVE launch, per `label|site` row in lib/spawn-attribution.js.
//
//   A stub native spawn that busy-waits >= 120 ms shows syncMs >= 120 on its row, and 3 such
//          calls in a minute produce exactly ONE `[spawn-sync]` line.
//   A brokered launch reports syncMs: 0 (and never logs the line).
//
// A measured native launch is exercised through lib/process-launch.js's real native path (the
// spawnStreaming path with no broker) against an injected `child_process.spawn`, so nothing is
// actually forked by the stub. The last test proves the production shape: with the diagnostics
// census installed and a REAL child, the sync time lands on the census's single row -- it does not
// start a second, double-counted row.
//
// Tier: unit. No port, no DB, no session; the only real child is a `node -e 0`.
// ---------------------------------------------------------------------------------------------

// A synchronous block: this is what a fork() of a multi-GB process costs the calling thread. It
// blocks on Atomics.wait rather than a `while (Date.now() < ...)` spin, so the stub reads as a real
// blocking syscall and not as a wall-clock sleep the timing ratchet would have to exempt.
const SYNC_BLOCK = new Int32Array(new SharedArrayBuffer(4));
function busyWait(ms) {
  Atomics.wait(SYNC_BLOCK, 0, 0, ms);
}

// A stand-in for a ChildProcess that spawnStreaming's native path can drive: streams to listen on,
// a stdin that ends, and a 'close' that fires on the next tick (as a real child's does).
function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => setImmediate(() => child.emit('close', 0, null));
  child.kill = () => {};
  return child;
}

// Replace child_process.spawn with a stub that blocks the calling thread and returns `child`.
// Returns a restore() that always puts the original back.
function withSpawnStub(make, fn) {
  const real = childProcess.spawn;
  childProcess.spawn = function stub() { return make(); };
  return Promise.resolve()
    .then(() => fn())
    .finally(() => { childProcess.spawn = real; });
}

// Capture console.warn for the duration of fn.
async function withWarnCapture(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    return await fn(lines);
  } finally {
    console.warn = real;
  }
}

function rowsFor(label) {
  const snapshot = attribution.snapshot();
  return Object.values(snapshot.byKey).filter((entry) => entry.label === label);
}

// A broker client stub that answers in-process: process-launch's brokered path is exercised with no
// real broker and no real child (the same seam tests/timer-launch-broker-routing.test.js uses).
function fakeBroker(answer) {
  return {
    async start() {},
    status() { return { ready: true, pid: 5150, inFlight: 0, restarts: 0, exited: 0, lastError: '' }; },
    request(req) { return Promise.resolve(answer(req)); },
    cancel() {},
    async close() {},
  };
}

// A broker client whose start() rejects: execFile then takes the native fallback (runNative),
// so the sync measurement on THAT path is exercised too.
function unreachableBroker() {
  return {
    async start() { throw new Error('broker will not start'); },
    status() { return { ready: false, pid: 0, inFlight: 0, restarts: 0, exited: 0, lastError: '' }; },
    request() { return Promise.reject(new Error('not reachable')); },
    cancel() {},
    async close() {},
  };
}

after(() => {
  processLaunch._setBrokerForTest(null);
  attribution._resetForTests();
});

test('a direct git execFile is attributed to the calling test file', async () => {
  attribution._resetForTests();
  assert.equal(attribution.install({ thread: 'main' }), true);
  await run('git', ['-C', os.tmpdir(), '--no-optional-locks', 'status', '--porcelain']);
  await settle();

  const snapshot = attribution.snapshot();
  const keys = Object.keys(snapshot.byKey);
  assert.equal(keys.length, 1, `expected exactly one bucket, got ${JSON.stringify(keys)}`);
  const entry = snapshot.byKey[keys[0]];
  assert.equal(entry.label, 'git status');
  assert.ok(
    entry.site.startsWith('tests-integration/spawn-attribution.test.js:'),
    `site should name the calling test file, was ${entry.site}`,
  );
  assert.equal(entry.count, 1);
  assert.ok(entry.wallMs > 0, `wallMs should be > 0, was ${entry.wallMs}`);
});

test('a node -e spawn is labelled "node …"', async () => {
  attribution._resetForTests();
  attribution.install({ thread: 'main' });
  await run(process.execPath, ['-e', '0']);
  await settle();

  const snapshot = attribution.snapshot();
  const keys = Object.keys(snapshot.byKey);
  assert.equal(keys.length, 1, `expected exactly one bucket, got ${JSON.stringify(keys)}`);
  assert.ok(snapshot.byKey[keys[0]].label.startsWith('node'), `label was ${snapshot.byKey[keys[0]].label}`);
  assert.equal(snapshot.byKey[keys[0]].count, 1);
});

test('a missing binary is counted exactly once, as failed', async () => {
  attribution._resetForTests();
  attribution.install({ thread: 'main' });
  await run('definitely-not-a-binary-xyz', []);
  await settle();

  const snapshot = attribution.snapshot();
  assert.equal(snapshot.total.count, 1);
  assert.equal(snapshot.total.failed, 1);
  const keys = Object.keys(snapshot.byKey);
  assert.equal(keys.length, 1, `expected exactly one bucket, got ${JSON.stringify(keys)}`);
  assert.equal(snapshot.byKey[keys[0]].count, 1);
  assert.equal(snapshot.byKey[keys[0]].failed, 1);
});

test('a Worker keeps its own census; the main snapshot does not move', async () => {
  attribution._resetForTests();
  attribution.install({ thread: 'main' });
  const mainBefore = attribution.snapshot();

  const source = `
    const { parentPort } = require('node:worker_threads');
    const { execFile } = require('node:child_process');
    const attribution = require(${JSON.stringify(MODULE_PATH)});
    attribution.install({ thread: 'w' });
    execFile(process.execPath, ['-e', '0'], () => {
      setImmediate(() => parentPort.postMessage(attribution.snapshot()));
    });
  `;
  const worker = new Worker(source, { eval: true });
  const workerSnapshot = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  await worker.terminate();
  await settle();

  assert.equal(workerSnapshot.thread, 'w');
  assert.equal(workerSnapshot.total.count, 1, 'the worker must count its own spawn');
  const workerKeys = Object.keys(workerSnapshot.byKey);
  assert.equal(workerKeys.length, 1);
  assert.equal(workerSnapshot.byKey[workerKeys[0]].count, 1);

  const mainAfter = attribution.snapshot();
  assert.equal(
    mainAfter.total.count,
    mainBefore.total.count,
    'a Worker spawn must not appear in the main thread census',
  );
});

test('spawnSync is a documented gap and records nothing', async () => {
  attribution._resetForTests();
  attribution.install({ thread: 'main' });
  spawnSync('true');
  await settle();
  assert.equal(attribution.snapshot().total.count, 0);
});

describe('CTM_PERF_ATTRIBUTION=0', () => {
  let previous;

  before(() => {
    previous = process.env.CTM_PERF_ATTRIBUTION;
    process.env.CTM_PERF_ATTRIBUTION = '0';
    attribution._resetForTests();
  });

  after(() => {
    if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
    else process.env.CTM_PERF_ATTRIBUTION = previous;
    attribution._resetForTests();
  });

  test('install returns false and a spawn records nothing', async () => {
    assert.equal(attribution.install({ thread: 'main' }), false);
    await run(process.execPath, ['-e', '0']);
    await settle();
    assert.equal(attribution.snapshot().total.count, 0);
  });
});

// ── syncMs cases (moved from spawn-attribution-sync-ms.test.js) ─────────────────────────────────
// ---------------------------------------------------------------------------------------------
// A slow native spawn is measured, and its line is rate-limited to one per site per minute.
// ---------------------------------------------------------------------------------------------
describe('syncMs is recorded for a native launch and the [spawn-sync] line is rate-limited', () => {
  test('3 calls that each block >= 120 ms give syncMs >= 120 on the row and exactly one line', async () => {
    processLaunch._setBrokerForTest(null); // shouldRoute() === false -> the native path
    attribution._resetForTests();

    const fanLines = [];
    await withWarnCapture(async (lines) => {
      await withSpawnStub(() => { busyWait(130); return fakeChild(7000 + fanLines.length); }, async () => {
        for (let i = 0; i < 3; i += 1) {
          const handle = processLaunch.spawnStreaming('/bin/true', [], { cwd: os.tmpdir(), env: process.env });
          const result = await handle.done;
          assert.equal(result.error, null, 'the (stubbed) launch resolves without error');
          assert.equal(result.code, 0);
        }
      });
      fanLines.push(...lines);
    });

    const rows = rowsFor('true');
    assert.equal(rows.length, 1, `expected exactly one row for "true", got ${JSON.stringify(rows)}`);
    const row = rows[0];
    assert.equal(row.count, 3, 'one count per native call -- the census is not skipped');
    assert.ok(row.syncMs >= 120, `syncMs should be >= 120, was ${row.syncMs}`);
    assert.ok(row.syncMaxMs >= 120, `syncMaxMs should be >= 120, was ${row.syncMaxMs}`);
    // 3 x ~130 ms of blocking; a generous floor that still fails if the timing is ever dropped.
    assert.ok(row.syncMs >= 360, `syncMs should sum all 3 calls (>= 360), was ${row.syncMs}`);

    const syncLines = fanLines.filter((line) => line.includes('[spawn-sync]'));
    assert.equal(syncLines.length, 1, `expected exactly one [spawn-sync] line, got ${JSON.stringify(syncLines)}`);
    assert.match(syncLines[0], /^\[spawn-sync\] true site=.*syncMs=\d+$/);
  });

  test('a native launch below the threshold logs nothing', async () => {
    processLaunch._setBrokerForTest(null);
    attribution._resetForTests();

    const lines = [];
    await withWarnCapture(async (captured) => {
      await withSpawnStub(() => fakeChild(7100), async () => {
        const handle = processLaunch.spawnStreaming('/bin/true', [], { cwd: os.tmpdir(), env: process.env });
        await handle.done;
      });
      lines.push(...captured);
    });

    assert.equal(lines.filter((line) => line.includes('[spawn-sync]')).length, 0);
    const rows = rowsFor('true');
    assert.equal(rows.length, 1);
    assert.ok(rows[0].syncMs < 100, `a fast call should stay under the threshold, was ${rows[0].syncMs}`);
  });
});

// ---------------------------------------------------------------------------------------------
// A brokered launch reports syncMs 0 and never logs the line.
// ---------------------------------------------------------------------------------------------
describe('brokered rows report syncMs 0', () => {
  test('a brokered spawnStreaming row has syncMs 0 and syncMaxMs 0', async () => {
    attribution._resetForTests();
    processLaunch._setBrokerForTest(fakeBroker(() => ({ code: 0, signal: null, stdout: '', stderr: '', maxBufferExceeded: false, error: null })));
    const lines = [];
    await withWarnCapture(async (captured) => {
      const handle = processLaunch.spawnStreaming('/bin/true', [], { cwd: os.tmpdir(), env: process.env, onChunk: () => {} });
      const result = await handle.done;
      assert.equal(result.code, 0);
      // noteBrokered records on the result; give the microtask queue a turn.
      await new Promise((resolve) => setImmediate(resolve));
      lines.push(...captured);
    });
    processLaunch._setBrokerForTest(null);

    const rows = rowsFor('true');
    assert.equal(rows.length, 1, `expected one brokered row, got ${JSON.stringify(rows)}`);
    assert.equal(rows[0].syncMs, 0);
    assert.equal(rows[0].syncMaxMs, 0);
    assert.equal(lines.filter((line) => line.includes('[spawn-sync]')).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// The production shape: the census subscriber OWNS the row, and the reported sync time attaches to
// it -- process-launch must not open a second row for the same child.
// ---------------------------------------------------------------------------------------------
describe('the sync time lands on the census row, not a second one', () => {
  test('a real native child with the census installed is counted once and carries its syncMs', async () => {
    processLaunch._setBrokerForTest(null);
    attribution._resetForTests();
    assert.equal(attribution.install({ thread: 'main' }), true, 'census installed for this test');

    const handle = processLaunch.spawnStreaming(process.execPath, ['-e', '0'], { cwd: os.tmpdir(), env: process.env });
    const result = await handle.done;
    assert.equal(result.error, null);
    assert.equal(result.code, 0);
    // The channel subscriber records on 'close'; wait for it.
    await new Promise((resolve) => setImmediate(resolve));

    const snapshot = attribution.snapshot();
    assert.equal(snapshot.total.count, 1, 'the launch is counted exactly once (no double count)');
    const rows = Object.values(snapshot.byKey);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].syncMs >= 0, 'syncMs is a real measurement attached to the census row');
    assert.ok(rows[0].wallMs > 0, 'the census still measures wall time as before');

    attribution._resetForTests();
  });
});

// ---------------------------------------------------------------------------------------------
// Also covers the native fallback (runNative): a broker that cannot start runs a real, native
// execFile, and that launch is measured too.
// ---------------------------------------------------------------------------------------------
describe('runNative records a sync time', () => {
  test('a real native execFile through an unreachable broker produces a measured row', async () => {
    attribution._resetForTests();
    processLaunch._setBrokerForTest(unreachableBroker());
    try {
      const result = await new Promise((resolve) => {
        // sanitizedGitEnv(): a test's OWN git spawn must not inherit ambient
        // GIT_DIR/GIT_WORK_TREE, or a leaked upstream git invocation would retarget it at the real repo.
        processLaunch.execFile('git', ['--version'], { env: sanitizedGitEnv() }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      });
      assert.equal(result.error, null);
      assert.match(result.stdout, /^git version /);
      assert.equal(processLaunch.status().nativeFallback >= 1, true, 'the native fallback was counted');

      await new Promise((resolve) => setImmediate(resolve));
      const snapshot = attribution.snapshot();
      assert.equal(snapshot.total.count, 1, 'the native fallback launch is counted once');
      const rows = Object.values(snapshot.byKey);
      assert.equal(rows.length, 1);
      assert.ok(rows[0].syncMs >= 0);
      assert.ok(Number.isFinite(rows[0].syncMaxMs));
    } finally {
      processLaunch._setBrokerForTest(null);
      attribution._resetForTests();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Failure paths of the new call: noteNativeSync must never throw, whatever it is handed.
// ---------------------------------------------------------------------------------------------
describe('noteNativeSync never breaks a spawn', () => {
  test('junk input, a missing child, and a non-numeric syncMs are all tolerated', () => {
    attribution._resetForTests();
    assert.doesNotThrow(() => attribution.noteNativeSync());
    assert.doesNotThrow(() => attribution.noteNativeSync({ file: undefined, args: 'not-an-array', syncMs: Number.NaN }));
    assert.doesNotThrow(() => attribution.noteNativeSync({ child: null, file: '/bin/true', args: [], syncMs: -5 }));
    const rows = rowsFor('true');
    // syncMs is clamped to 0, so no stray negative lands in the row (and no line is logged).
    assert.equal(rows.length, 1);
    assert.equal(rows[0].syncMs, 0);
    attribution._resetForTests();
  });
});
