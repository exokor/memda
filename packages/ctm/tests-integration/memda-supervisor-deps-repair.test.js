'use strict';

// Classify a dead Memda child as a plain crash vs
// "dependencies incomplete", and — for the latter — run a one-shot
// marker-guarded npm-install repair, with a 3-strikes/10min start-limit
// latch once repair doesn't fix it. See lib/memda-deps-repair.js for the
// classify/repair contract and memda-supervisor.js's handleChildFailure ->
// maybeHandleDepsFailure for the wiring.
//
// Repo test rules followed: no process.env mutation at module top level, no
// real npm/subprocess anywhere (every npm/checkDeps seam is a plain function
// stub), every fixture dir created in a test is removed in that test's
// finally/t.after.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor, resolveCrashLogPath } = require('../lib/memda-supervisor');
const {
  classifyChildFailure,
  attemptDepsRepair,
  readBootFailure,
  readCrashLogTail,
} = require('../lib/memda-deps-repair');
const { waitFor } = require('../../../tools/wait-for');

function fakeResponse() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(body = '') {
      this.body += String(body || '');
    },
    json() {
      return JSON.parse(this.body || '{}');
    },
  };
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

function backoffProcessOps(alive) {
  return {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
  };
}

const fastNativeDeps = {
  async check() { return { ok: true, code: 'ok', message: 'ok' }; },
  async rebuild() { return { ok: true }; },
  shouldRebuild() { return false; },
};

async function flushMicrotasks(n = 6) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

// -----------------------------------------------------------------------
// classifyChildFailure — pure unit tests
// -----------------------------------------------------------------------

test('classifyChildFailure: exit code 76 alone classifies as deps_incomplete', () => {
  const result = classifyChildFailure({ exitCode: 76, crashLogTail: '', bootFailure: null });
  assert.equal(result.kind, 'deps_incomplete');
  assert.deepEqual(result.missingModules, []);
});

test('classifyChildFailure: a fresh boot-failure.json (cause deps_incomplete) classifies and collects missing+invalid names', () => {
  const now = 1_800_000_000_000;
  const bootFailure = {
    phase: 'verify',
    code: 76,
    cause: 'deps_incomplete',
    missing: [{ name: 'left-pad', wanted: '^1.0.0' }],
    invalid: [{ name: 'better-sqlite3', wanted: '^11.0.0', found: '9.0.0' }],
    manifestHash: 'hash-abc',
    at: new Date(now - 5000).toISOString(),
  };
  const result = classifyChildFailure({ exitCode: 1, crashLogTail: '', bootFailure, now });
  assert.equal(result.kind, 'deps_incomplete');
  assert.deepEqual(result.missingModules.sort(), ['better-sqlite3', 'left-pad']);
});

test('classifyChildFailure: crash-log tail with 2 distinct "Cannot find module" lines collects both', () => {
  const tail = [
    'agent.js:1',
    "Error: Cannot find module 'left-pad'",
    'some other line',
    "Error: Cannot find module 'sqlite-vec'",
  ].join('\n');
  const result = classifyChildFailure({ exitCode: 1, crashLogTail: tail, bootFailure: null });
  assert.equal(result.kind, 'deps_incomplete');
  assert.deepEqual(result.missingModules.sort(), ['left-pad', 'sqlite-vec']);
});

test('classifyChildFailure: a stale boot-failure (>120s old) is ignored', () => {
  const now = 1_800_000_000_000;
  const bootFailure = {
    cause: 'deps_incomplete',
    missing: [{ name: 'left-pad' }],
    invalid: [],
    manifestHash: 'hash-stale',
    at: new Date(now - 121_000).toISOString(),
  };
  const result = classifyChildFailure({ exitCode: 1, crashLogTail: '', bootFailure, now });
  assert.equal(result.kind, 'crash');
  assert.deepEqual(result.missingModules, []);
});

test('classifyChildFailure: a plain exit 1 with no signal at all is a crash', () => {
  const result = classifyChildFailure({ exitCode: 1, crashLogTail: 'some ordinary crash trace\nno module errors here', bootFailure: null });
  assert.equal(result.kind, 'crash');
  assert.deepEqual(result.missingModules, []);
});

test('dependency evidence readers are asynchronous and keep bounded fail-open semantics', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-evidence-'));
  const crashLogPath = path.join(liveDataDir, 'crash.log');
  try {
    fs.writeFileSync(path.join(liveDataDir, 'boot-failure.json'), JSON.stringify({
      cause: 'deps_incomplete',
      manifestHash: 'hash-evidence',
    }));
    fs.writeFileSync(crashLogPath, '0123456789');

    const bootPending = readBootFailure(liveDataDir);
    const tailPending = readCrashLogTail(crashLogPath, 4);
    assert.equal(typeof bootPending?.then, 'function', 'boot evidence must not block the supervisor thread');
    assert.equal(typeof tailPending?.then, 'function', 'crash-tail evidence must not block the supervisor thread');
    assert.equal((await bootPending).manifestHash, 'hash-evidence');
    assert.equal(await tailPending, '6789');
    assert.equal(await readBootFailure(path.join(liveDataDir, 'missing')), null);
    assert.equal(await readCrashLogTail(path.join(liveDataDir, 'missing.log')), '');
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------
// attemptDepsRepair — marker-guarded, stub npm/checkDeps (no real npm)
// -----------------------------------------------------------------------

function makeRecordingRunNpmForNode(outcomes) {
  // outcomes: array of {err?} results consumed in call order, last one repeats.
  const calls = [];
  const fn = async (opts) => {
    calls.push({ cwd: opts.cwd, nodePath: opts.nodePath, args: opts.args });
    const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)] || {};
    return {
      err: outcome.err || null,
      stdout: outcome.stdout || '',
      stderr: outcome.stderr || '',
      command: `node <stub-npm-cli.js> ${opts.args.join(' ')}`,
    };
  };
  fn.calls = calls;
  return fn;
}

test('attemptDepsRepair: first call attempts + writes a marker; second call at the same hash is attempted:false', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-repair-live-data-'));
  try {
    const runNpmForNode = makeRecordingRunNpmForNode([{ err: null, stdout: 'added 1 package' }]);
    // Models reality: the tree is broken until the install runs, ok after —
    // the pre-check sees not-ok on the first call (so the install
    // proceeds), and tree-ok on the second (so it short-circuits).
    const checkDeps = () => (runNpmForNode.calls.length > 0
      ? { ok: true, missing: [], invalid: [], manifestHash: 'hash-1' }
      : { ok: false, missing: [{ name: 'some-package', wanted: '^1.0.0' }], invalid: [], manifestHash: 'hash-1' });

    const first = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-1', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(first.attempted, true);
    assert.equal(first.ok, true);
    assert.equal(runNpmForNode.calls.length, 1);
    assert.equal(runNpmForNode.calls[0].nodePath, '/fake/node', 'install runs under the pinned node resolution, not bare PATH npm');
    assert.deepEqual(runNpmForNode.calls[0].args.slice(0, 2), ['install', '--omit=dev']);

    const markerPath = path.join(liveDataDir, 'deps-repair-hash-1.json');
    assert.ok(fs.existsSync(markerPath), 'marker file must exist after the first attempt');

    const second = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-1', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(second.attempted, false);
    assert.equal(second.detail, 'tree_ok', 'a now-healthy tree short-circuits before the marker check');
    assert.equal(runNpmForNode.calls.length, 1, 'no second npm install for the same manifest hash');
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('attemptDepsRepair: pre-check — an already-ok tree never installs, never writes a marker (tree_ok)', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-repair-live-data-'));
  try {
    const runNpmForNode = makeRecordingRunNpmForNode([{}]);
    const checkDeps = () => ({ ok: true, missing: [], invalid: [], manifestHash: 'hash-ok' });
    const result = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-ok', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(result.attempted, false);
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'tree_ok');
    assert.equal(runNpmForNode.calls.length, 0, 'stale deps signal on a healthy tree must not trigger npm install');
    assert.deepEqual(fs.readdirSync(liveDataDir), [], 'no marker written for a tree_ok short-circuit');
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('attemptDepsRepair: persistently-broken tree — second call at the same hash is marker_exists, still one install', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-repair-live-data-'));
  try {
    const runNpmForNode = makeRecordingRunNpmForNode([{}]);
    const checkDeps = () => ({ ok: false, missing: [{ name: 'ghost', wanted: '^1.0.0' }], invalid: [], manifestHash: 'hash-b' });
    const first = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-b', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(first.attempted, true);
    assert.equal(first.ok, false);
    const second = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-b', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(second.attempted, false);
    assert.equal(second.detail, 'marker_exists');
    assert.equal(runNpmForNode.calls.length, 1, 'exactly one install per manifest hash, ever');
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('attemptDepsRepair: concurrent callers acquire one atomic marker owner', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-repair-concurrent-'));
  try {
    let releaseInstall;
    const installGate = new Promise((resolve) => { releaseInstall = resolve; });
    let installCalls = 0;
    const runNpmForNode = async () => {
      installCalls += 1;
      await installGate;
      return { err: null, stdout: '', stderr: '', command: 'stub npm install' };
    };
    const checkDeps = () => ({
      ok: false,
      missing: [{ name: 'ghost', wanted: '^1.0.0' }],
      invalid: [],
      manifestHash: 'hash-concurrent',
    });
    const options = {
      memdaDir: '/fake/memda',
      nodeBin: '/fake/node',
      manifestHash: 'hash-concurrent',
      liveDataDir,
      runNpmForNode,
      checkDeps,
    };

    const first = attemptDepsRepair(options);
    const second = attemptDepsRepair(options);
    await new Promise((resolve) => setImmediate(resolve));
    releaseInstall();
    const results = await Promise.all([first, second]);

    assert.equal(installCalls, 1, 'exclusive marker creation permits exactly one npm invocation');
    assert.equal(results.filter((result) => result.attempted).length, 1);
    assert.equal(results.find((result) => !result.attempted)?.detail, 'marker_exists');
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('attemptDepsRepair: marker is written even when the install exits nonzero (crash-safe), and ok:false is recorded', async () => {
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-repair-live-data-'));
  try {
    const installErr = new Error('npm install failed');
    const runNpmForNode = makeRecordingRunNpmForNode([{ err: installErr, stderr: 'ENOENT some-package' }]);
    const checkDeps = () => ({ ok: false, missing: [{ name: 'some-package' }], invalid: [], manifestHash: 'hash-2' });

    const result = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-2', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(result.attempted, true);
    assert.equal(result.ok, false);

    const markerPath = path.join(liveDataDir, 'deps-repair-hash-2.json');
    assert.ok(fs.existsSync(markerPath), 'marker must exist even after a failed install (crash-safe one-shot)');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.result.ok, false);

    // A second attempt at the SAME hash still does not re-install.
    const second = await attemptDepsRepair({
      memdaDir: '/fake/memda', nodeBin: '/fake/node', manifestHash: 'hash-2', liveDataDir, runNpmForNode, checkDeps,
    });
    assert.equal(second.attempted, false);
    assert.equal(runNpmForNode.calls.length, 1);
  } finally {
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------
// Supervisor wiring — driven through the REAL handleChildFailure path
// (spawnMemda() + emitting 'exit' on the fake child), with a stubbed
// attemptDepsRepairFn (its own call log stands in for "the stub npm's call
// log" — attemptDepsRepair's real marker/npm-invocation contract is already
// covered above) and a stubbed readBootFailureFn supplying a controlled
// manifestHash.
// -----------------------------------------------------------------------

function makeStubAttemptDepsRepair({ installOk = false } = {}) {
  const calls = [];
  const attemptedHashes = new Set();
  const fn = async ({ memdaDir, nodeBin, manifestHash, liveDataDir }) => {
    if (attemptedHashes.has(manifestHash)) {
      return { attempted: false, ok: false, detail: 'marker_exists' };
    }
    attemptedHashes.add(manifestHash);
    calls.push({ memdaDir, nodeBin, manifestHash, liveDataDir });
    return { attempted: true, ok: installOk, detail: { ok: installOk } };
  };
  fn.calls = calls;
  return fn;
}

test('meta-test: 10 deps-classified failures at ONE manifest hash → exactly 1 install call, latch engages with lastStartError.code memda_deps_incomplete; a NEW manifest hash is eligible again', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-repair-meta-'));
  const alive = new Set();
  const children = [];
  let nextPid = 50000;
  let currentManifestHash = 'hash-A';

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: false });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5301,
      instanceTag: 'deps-repair-meta-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      attemptDepsRepairFn,
      readBootFailureFn: () => ({ manifestHash: currentManifestHash, cause: 'deps_incomplete', at: new Date().toISOString(), missing: [{ name: 'left-pad' }], invalid: [] }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    for (let i = 0; i < 10; i += 1) {
      supervisor.spawnMemda(i === 0 ? 'boot' : 'deps-repair-meta-test-respawn');
      const current = children[children.length - 1];
      current.emit('exit', 76, null);
      await supervisor.getStatus();
    }

    assert.equal(attemptDepsRepairFn.calls.length, 1, 'exactly one install invocation for the whole 10-failure run at one manifest hash');
    assert.equal(attemptDepsRepairFn.calls[0].manifestHash, 'hash-A');

    const status = await supervisor.getStatus();
    assert.equal(status.lastStartError?.code, 'memda_deps_incomplete', 'the start-limit latch must be engaged');
    assert.ok(Array.isArray(status.lastStartError.missingModules));

    // New manifest hash (new code arrived) — repair is eligible again.
    currentManifestHash = 'hash-B';
    supervisor.spawnMemda('deps-repair-meta-test-new-hash');
    const nextChild = children[children.length - 1];
    nextChild.emit('exit', 76, null);
    await supervisor.getStatus();

    assert.equal(attemptDepsRepairFn.calls.length, 2, 'a new manifest hash gets its own install attempt');
    assert.equal(attemptDepsRepairFn.calls[1].manifestHash, 'hash-B');

    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('meta-test: a successful repair restarts at base delay without touching the latch', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-repair-ok-'));
  const alive = new Set();
  const children = [];
  let nextPid = 51000;
  let supervisor = null; // outside the try so the finally can always stop it
  // Held-shut gate: while it is shut the failure pipeline is provably parked
  // mid-classification, so nothing may install and nothing may respawn.
  let releaseBootEvidence;
  const bootEvidenceGate = new Promise((resolve) => { releaseBootEvidence = resolve; });
  let bootEvidenceEntered = false;

  try {
    // Captured before t.mock.timers.enable(): waitFor() polls on the REAL clock,
    // so the wait itself never advances the mocked restart timer.
    const realSetTimeout = require('node:timers').setTimeout;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: true });
    supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5302,
      instanceTag: 'deps-repair-ok-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      attemptDepsRepairFn,
      readBootFailureFn: async () => {
        bootEvidenceEntered = true;
        await bootEvidenceGate;
        return { manifestHash: 'hash-ok', cause: 'deps_incomplete', at: new Date().toISOString(), missing: [], invalid: [] };
      },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    children[children.length - 1].emit('exit', 76, null);

    // Schedule-ready wait: getStatus() awaits the in-flight failure pipeline, and
    // the pipeline publishes its base-delay restart before it settles — so this
    // status read IS the wait, started while the gate is still shut.
    const scheduled = supervisor.getStatus();

    // Only the gate's own entry needs polling (on the real clock).
    await waitFor(() => bootEvidenceEntered, { setTimeoutFn: realSetTimeout, label: 'failure pipeline reached the boot-evidence read' });
    assert.equal(attemptDepsRepairFn.calls.length, 0, 'no install may start while the failure evidence is still unread');
    assert.equal(children.length, 1, 'no replacement child may spawn while the failure evidence is still unread');

    releaseBootEvidence();
    const status = await scheduled;
    assert.equal(attemptDepsRepairFn.calls.length, 1, 'exactly one install invocation for a successful repair');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000, 'a successful repair restarts at the BASE delay');
    assert.ok(status.mcpMonitor.next_restart_at, 'the base-delay restart must be scheduled on status');
    assert.notEqual(status.lastStartError?.code, 'memda_deps_incomplete', 'a successful repair must not engage the latch');

    // The restart is a mocked timer at exactly the base delay.
    t.mock.timers.tick(4999);
    await flushMicrotasks();
    assert.equal(children.length, 1, 'the base-delay restart must not fire early');
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(children.length, 2, 'the base-delay restart must have respawned');
  } finally {
    // Open the gate first, or a held pipeline would park the stop below forever.
    releaseBootEvidence();
    // killAll()'s shutdown poll is a setTimeout; un-mock it before stopping
    // on both successful and failed assertions.
    t.mock.timers.reset();
    // Stop before removing this case's fixture dir, always and exactly once.
    try {
      if (supervisor) await supervisor.stopForProcessExit('test-cleanup');
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }
});

test('10 crash-classified failures (no deps signature at all) → the stub npm call log stays EMPTY', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-repair-nondeps-'));
  const alive = new Set();
  const children = [];
  let nextPid = 52000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: false });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5303,
      instanceTag: 'deps-repair-nondeps-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      attemptDepsRepairFn,
      readBootFailureFn: () => null, // no boot-failure report at all
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    for (let i = 0; i < 10; i += 1) {
      supervisor.spawnMemda(i === 0 ? 'boot' : 'nondeps-respawn');
      const current = children[children.length - 1];
      current.emit('exit', 1, null); // plain crash exit code, no deps signature
      await flushMicrotasks();
    }

    assert.equal(attemptDepsRepairFn.calls.length, 0, 'zero installs for a plain crash, ever');
    const status = await supervisor.getStatus();
    assert.notEqual(status.lastStartError?.code, 'memda_deps_incomplete');

    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('MEMDA_DEPS_REPAIR=0 disables classification+repair entirely — behavior is byte-identical to a plain crash even on exit 76', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-repair-disabled-'));
  const alive = new Set();
  const children = [];
  let nextPid = 53000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: true });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5304,
      instanceTag: 'deps-repair-disabled-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      attemptDepsRepairFn,
      depsRepairEnabled: () => false,
      readBootFailureFn: () => ({ manifestHash: 'hash-disabled', cause: 'deps_incomplete', at: new Date().toISOString(), missing: [], invalid: [] }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    supervisor.spawnMemda('boot');
    children[children.length - 1].emit('exit', 76, null);
    await flushMicrotasks();

    assert.equal(attemptDepsRepairFn.calls.length, 0, 'deps repair must never run when disabled');
    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'falls through to the ordinary crash-streak path');

    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a manual replacement invalidates an older pending failure classification', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-pending-authority-'));
  const alive = new Set();
  const children = [];
  let nextPid = 55000;
  let releaseEvidence;
  let evidenceReadStarted;
  const evidenceGate = new Promise((resolve) => { releaseEvidence = resolve; });
  const evidenceStarted = new Promise((resolve) => { evidenceReadStarted = resolve; });

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5305,
      instanceTag: 'deps-pending-authority-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      mcpMonitorIntervalMs: 0,
      readBootFailureFn: async () => {
        evidenceReadStarted();
        return evidenceGate;
      },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const child = fakeChild(pid);
        children.push(child);
        return child;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    supervisor.spawnMemda('initial');
    children[0].emit('exit', 1, null);
    await evidenceStarted;

    const replacementPid = supervisor.spawnMemda('manual-replacement');
    releaseEvidence(null);
    await flushMicrotasks();

    const status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.pid, replacementPid);
    assert.equal(status.mcpMonitor.crash_streak, 0, 'stale failure must not mutate the new child generation');
    assert.equal(status.mcpMonitor.next_restart_at, null, 'stale failure must not schedule a restart over the replacement');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart clears an engaged deps-incomplete latch (manual start must never stay blocked)', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-repair-apistart-'));
  const alive = new Set();
  const children = [];
  let nextPid = 54000;

  try {
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: false });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5305,
      instanceTag: 'deps-repair-apistart-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      restartBackoffBaseMs: 100,
      restartBackoffCapMs: 1000,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      depsFailureLatchThreshold: 1,
      attemptDepsRepairFn,
      readBootFailureFn: () => ({ manifestHash: 'hash-apistart', cause: 'deps_incomplete', at: new Date().toISOString(), missing: [{ name: 'left-pad' }], invalid: [] }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    alive.delete(children[children.length - 1].pid);
    children[children.length - 1].emit('exit', 76, null);
    await flushMicrotasks();

    let status = await supervisor.getStatus();
    assert.equal(status.lastStartError?.code, 'memda_deps_incomplete', 'latch must be engaged (threshold=1)');

    // childPid is null (the child already "exited" above), so apiStart falls
    // through to a fresh spawn — mcpReadyProbe is stubbed so it resolves
    // fast, using real timers (mirrors the existing pattern).
    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    assert.equal(res.statusCode, 200);

    status = await supervisor.getStatus();
    assert.notEqual(status.lastStartError?.code, 'memda_deps_incomplete', 'a manual start must clear the latch immediately');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------
// boot-time BRAIN_SCHEMA_AHEAD exit surfaced via lastStartError
// -----------------------------------------------------------------------

test('a boot-time SchemaAheadError in the crash log surfaces as lastStartError.code memda_schema_ahead', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-schema-ahead-'));
  const crashLogPath = path.join(configDir, 'memda-crash.log');
  const alive = new Set();
  const children = [];
  let nextPid = 60000;

  try {
    fs.writeFileSync(crashLogPath, [
      '=== 2026-09-10T00:00:00.000Z pid=1 tag=t source=boot ===',
      "Fatal error in main(): SchemaAheadError: [memda-brain] database schema v62 is ahead of this code's v61 (db=/tmp/x.db) — refusing to migrate; run code at least as new as the database",
      '    at Object.apply (packages/shared/db-migration-runner.js:60:11)',
    ].join('\n'));

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5303,
      instanceTag: 'schema-ahead-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      crashLogPath,
      readBootFailureFn: () => null,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    supervisor.spawnMemda('boot');
    alive.delete(children[children.length - 1].pid);
    children[children.length - 1].emit('exit', 1, null);
    // getStatus() awaits the in-flight failure pipeline (lib/memda-supervisor.js
    // :2421), which the exit handler assigned synchronously (:2404) — the
    // schema-ahead verdict is written inside that same pipeline, so this await
    // IS the wait; no event-loop yield count is needed or safe.
    const status = await supervisor.getStatus();
    assert.equal(status.lastStartError?.code, 'memda_schema_ahead');
    assert.match(status.lastStartError.message, /SchemaAheadError:.*database schema v62 is ahead/);

    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------
// The deps-failure handler must read the SAME instance-scoped
// crash log spawnMemda writes to. Before the fix the path was a `const`
// inside spawnMemda's try block (`resolvedCrashLogPath`), so the handler's
// read threw a swallowed ReferenceError → crashLogTail was ALWAYS '' → a
// crash-log-only "Cannot find module" failure was never classified (the
// surrounding catch is annotated `expected: best-effort crash-log read`).
// -----------------------------------------------------------------------

test('resolveCrashLogPath: explicit crashLogPath wins; else real-home-safe vs configDir-scoped', () => {
  // An explicit crashLogPath (test seam) always wins, regardless of realHomeSafe.
  assert.equal(
    resolveCrashLogPath({ crashLogPath: '/tmp/explicit-crash.log', realHomeSafe: true, instanceTag: 'tag-a', memdaPort: 5300, configDir: '/cfg' }),
    '/tmp/explicit-crash.log',
  );
  assert.equal(
    resolveCrashLogPath({ crashLogPath: '/tmp/explicit-crash.log', realHomeSafe: false, instanceTag: 'tag-a', memdaPort: 5300, configDir: '/cfg' }),
    '/tmp/explicit-crash.log',
  );

  // real-home-safe → ~/.memda/logs/crash-<instanceTag || memdaPort>.log
  assert.equal(
    resolveCrashLogPath({ crashLogPath: null, realHomeSafe: true, instanceTag: 'tag-a', memdaPort: 5300, configDir: '/cfg' }),
    path.join(os.homedir(), '.memda', 'logs', 'crash-tag-a.log'),
  );
  assert.equal(
    resolveCrashLogPath({ crashLogPath: null, realHomeSafe: true, instanceTag: null, memdaPort: 5555, configDir: '/cfg' }),
    path.join(os.homedir(), '.memda', 'logs', 'crash-5555.log'),
  );

  // otherwise → <configDir>/memda-crash.log
  assert.equal(
    resolveCrashLogPath({ crashLogPath: null, realHomeSafe: false, instanceTag: 'tag-a', memdaPort: 5555, configDir: '/cfg' }),
    path.join('/cfg', 'memda-crash.log'),
  );
});

test('a crash-log-only "Cannot find module" (exit code != 76) reaches classifyChildFailure with the real crashLogTail and engages deps repair', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-crashlog-deps-'));
  // With no crashLogPath seam and isRealHomeSafe() false (fake spawnProcess),
  // the supervisor resolves <configDir>/memda-crash.log — the exact path the
  // handler must also read. Seeding it there is what the pre-fix
  // ReferenceError made invisible.
  const resolvedPath = path.join(configDir, 'memda-crash.log');
  const alive = new Set();
  const children = [];
  let nextPid = 56000;
  let capturedClassifyArgs = null;

  try {
    fs.writeFileSync(resolvedPath, [
      '=== 2026-10-14T00:00:00.000Z pid=1 tag=crashlog-deps-test source=boot ===',
      "Error: Cannot find module 'left-pad'",
      'Require stack:',
      '- /tmp/memda/agent.js',
    ].join('\n'));

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attemptDepsRepairFn = makeStubAttemptDepsRepair({ installOk: true });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5310,
      instanceTag: 'crashlog-deps-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      attemptDepsRepairFn,
      // A NON-deps cause carrying a manifestHash: pins the hash deterministically
      // (so the real deps-doctor fallback never runs) without itself
      // classifying as deps_incomplete. Combined with exit code 1, ONLY the
      // crash-log tail can produce a deps_incomplete verdict.
      readBootFailureFn: () => ({ manifestHash: 'hash-crashlog', cause: 'other', at: new Date().toISOString() }),
      classifyChildFailureFn: (args) => { capturedClassifyArgs = args; return classifyChildFailure(args); },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });
    t.after(async () => { await supervisor.stopForProcessExit('test-cleanup'); });

    supervisor.spawnMemda('boot');
    alive.delete(children[children.length - 1].pid);
    children[children.length - 1].emit('exit', 1, null); // NOT 76 — no exit-code shortcut
    // The missing await was what made this case racy: getStatus() awaits the
    // in-flight failure pipeline (lib/memda-supervisor.js:2421), which the exit
    // handler assigned synchronously (:2404) and which runs BOTH the
    // classification and the deps-repair call — so this is the whole wait.
    await supervisor.getStatus();
    await flushMicrotasks();

    assert.ok(capturedClassifyArgs, 'classifyChildFailure must have been called');
    assert.equal(capturedClassifyArgs.exitCode, 1);
    assert.match(
      capturedClassifyArgs.crashLogTail,
      /Cannot find module 'left-pad'/,
      "the handler must read the real crash log (pre-fix this was '' — a swallowed ReferenceError on the out-of-scope const)",
    );
    assert.equal(attemptDepsRepairFn.calls.length, 1, 'a crash-log-classified deps failure must engage the repair path');
    assert.equal(attemptDepsRepairFn.calls[0].manifestHash, 'hash-crashlog');

    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
