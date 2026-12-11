'use strict';
// "orphan reaper" tests.
// Exercises TWO independent defense layers against orphaned
// `fake-memda-server.js` helper processes:
//   1. fake-memda-server.js's own parent-death watch (self-terminates when reparented
//      to launchd, ppid 1).
//   2. dev-server.js's `reapOrphanedFakeMemdaHelpers()` sweep (belt-and-suspenders,
//      catches any orphan that predates a fresh run — e.g. watch disabled/crashed).
//
// Must run under plain `node --test`, NOT Playwright (no Playwright APIs used).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const { pickPortNumber } = require('../tests/helpers/server-fixture.js');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const HELPER_PATH = path.join(__dirname, '../tests/rendering/helpers/fake-memda-server.js');
const devServer = require('../tests/rendering/helpers/dev-server.js');
// Test-side wait deadline = the file's hang guard, never a shorter literal.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

const spawnedPids = []; // every pid we directly spawn — force-killed in after()

function trackPid(pid) {
  if (pid) spawnedPids.push(pid);
}

// Each helper's port must be known before it (or its runner) spawns —
// lease it rather than bind-then-close-then-hand-to-a-child.
function getFreePort() {
  return pickPortNumber();
}

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForHelperHealth(port) {
  let lastObservation = 'no response';
  const healthy = await waitFor(async () => {
    try {
      const res = await testFetch(`http://127.0.0.1:${port}/api/health`);
      lastObservation = `HTTP ${res.status}`;
      return res.ok;
    } catch (error) {
      lastObservation = `${error.code || error.cause?.code || error.name}: ${error.message}`;
      return false;
    }
  }, { intervalMs: 100, label: `helper on port ${port} healthy` }).then(() => true, () => false); // the probe never throws: a rejection is the hang guard
  return { healthy, lastObservation };
}

function waitForChildExit(child, timeoutMs = HANG_GUARD_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

/**
 * Spawns an intermediate "runner" node process that itself spawns the fake-memda
 * helper `detached: true` (mirroring dev-server.js:261-270, where the Playwright
 * WORKER process is the runner and the helper is its detached child). Killing the
 * runner reparents the helper to launchd (ppid 1) — the exact mechanism.
 */
// Python wrapper that makes itself a child subreaper (PR_SET_CHILD_SUBREAPER = 36) and runs the
// runner underneath it. When the runner dies, its orphaned descendants are reparented to THIS
// process (ppid = its pid, never 1) -- the same shape as the `systemd --user` subreaper on the
// Linux host, but deterministic on any host that has python3.
const SUBREAPER_WRAPPER = [
  'import ctypes, os, signal, subprocess, sys',
  'ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)',
  '# reap every exited child (runner and reparented helper) so kill(pid, 0) sees them gone, not zombie',
  'def reap(*_):',
  '    try:',
  '        while os.waitpid(-1, os.WNOHANG)[0]: pass',
  '    except ChildProcessError: pass',
  'signal.signal(signal.SIGCHLD, reap)',
  'subprocess.Popen(sys.argv[1:])',
  'while True: signal.pause()',
].join('\n');

function hasPython3() {
  try { return spawnSync('python3', ['-I', '-c', 'pass'], { stdio: 'ignore' }).status === 0; } catch { /* expected: no python3 on PATH -- the subreaper case skips */ return false; }
}

function spawnOrphanViaRunner(port, extraEnv = {}, { subreaper = false } = {}) {
  const runnerScript = `
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [${JSON.stringify(HELPER_PATH)}], {
      env: Object.assign({}, process.env, ${JSON.stringify(extraEnv)}, { MEMDA_PORT: ${JSON.stringify(String(port))} }),
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    process.stdout.write('RUNNER_PID=' + process.pid + ' HELPER_PID=' + child.pid + '\\n');
    // Just an event-loop keep-alive tick for this detached runner (the test kills it via
    // SIGKILL right after reading HELPER_PID, never waits on this timer to fire) — the
    // interval length is otherwise arbitrary.
    setInterval(() => {}, 200);
  `;
  const runner = subreaper
    ? spawn('python3', ['-I', '-c', SUBREAPER_WRAPPER, process.execPath, '-e', runnerScript], { stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, ['-e', runnerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  trackPid(runner.pid);
  let buf = '';
  let stderr = '';
  let runnerError = null;
  runner.stdout.on('data', (d) => { buf += d.toString(); });
  runner.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-1024); });
  runner.on('error', (err) => { runnerError = err; });
  return waitFor(() => {
    if (runnerError) throw runnerError;
    return /RUNNER_PID=(\d+) HELPER_PID=(\d+)/.test(buf);
  }, { intervalMs: 20, label: 'runner HELPER_PID line' }).then(() => {
    const m = buf.match(/RUNNER_PID=(\d+) HELPER_PID=(\d+)/);
    trackPid(Number(m[1]));
    trackPid(Number(m[2]));
    return { runner, helperPid: Number(m[2]), runnerPid: Number(m[1]) };
  }, (error) => {
    if (error === runnerError) throw error;
    throw new Error(`timed out waiting for HELPER_PID: runner=${runner.pid}, exit=${runner.exitCode}, signal=${runner.signalCode}, stdout=${JSON.stringify(buf.slice(-1024))}, stderr=${JSON.stringify(stderr)}`, { cause: error });
  });
}

after(async () => {
  for (const pid of spawnedPids) {
    if (processAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already exited between check and kill */ } // host-kill: teardown of pids spawned directly by this test (runner + fake-memda helper), not a forked session-host worker
    }
  }
});

test('orphaned helper self-terminates within 5s of parent death', async () => {
  const port = await getFreePort();
  const { runner, helperPid } = await spawnOrphanViaRunner(port);
  const health = await waitForHelperHealth(port);
  assert.ok(health.healthy, `helper should be healthy before orphaning (helper=${helperPid}, runner=${runner.pid}, helperAlive=${processAlive(helperPid)}, runnerExit=${runner.exitCode}/${runner.signalCode}, lastHealth=${health.lastObservation})`);

  const runnerExit = waitForChildExit(runner);
  process.kill(runner.pid, 'SIGKILL'); // host-kill: this test's own detached `node -e` runner (spawned to orphan the fake-memda helper), not a forked session-host worker
  assert.ok(await runnerExit, 'runner should exit after SIGKILL before helper parent-death is evaluated');

  const exited = await waitFor(() => !processAlive(helperPid), { intervalMs: 100, label: `orphaned helper ${helperPid} exits after parent death` });
  assert.ok(exited, `orphaned helper (pid ${helperPid}) should exit after parent death but is still alive`);
});

test('orphan reparented to a non-1 subreaper still self-terminates', { skip: (process.platform !== 'linux' && 'PR_SET_CHILD_SUBREAPER and /proc are Linux-only') || (!hasPython3() && 'python3 unavailable (needed for a deterministic subreaper)') }, async () => {
  // NODE_OPTIONS is blanked for the helper: the test runner preloads tests/env-guard.js through
  // it, and env-guard installs its OWN reparent watchdog that would exit the helper and mask a
  // missing watch in fake-memda-server.js itself.
  const port = await getFreePort();
  const { runner, helperPid, runnerPid } = await spawnOrphanViaRunner(port, { NODE_OPTIONS: '' }, { subreaper: true });
  const health = await waitForHelperHealth(port);
  assert.ok(health.healthy, `helper should be healthy before orphaning (helper=${helperPid}, runner=${runnerPid}, lastHealth=${health.lastObservation})`);

  // Kill the intermediate runner; the helper is reparented to the python subreaper (our `runner`).
  process.kill(runnerPid, 'SIGKILL'); // host-kill: this test's own intermediate `node -e` runner, not a forked session-host worker
  await waitFor(() => !processAlive(runnerPid), { intervalMs: 20, label: 'intermediate runner dead' });
  const ppid = Number(require('fs').readFileSync(`/proc/${helperPid}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
  assert.equal(ppid, runner.pid, 'helper must be reparented to the subreaper (ppid is neither 1 nor the dead runner)');
  assert.notEqual(ppid, 1);

  // No wall-clock verdict: wait on the state; a helper that never notices the subreaper is named by
  // the file's hang guard, exactly as the first test does.
  const exited = await waitFor(() => !processAlive(helperPid), { intervalMs: 50, label: `helper ${helperPid} exits after reparenting to subreaper ${ppid}` });
  assert.ok(exited, `helper (pid ${helperPid}, ppid ${ppid}) should exit after reparenting but is still alive`);
});

test('sweep reaps a genuine orphan, leaves a live-parented helper alone', async () => {
  // Disable the helper's own parent-death watch so the orphan lingers, isolating
  // this test to dev-server.js's sweep (defense layer #2).
  //
  // NODE_OPTIONS is blanked for the same reason the subreaper test above blanks it (see its comment): the runner
  // preloads tests/env-guard.js through it, the runner hands its env to the detached helper, and
  // env-guard installs its OWN reparent watchdog in every descendant -- so the orphan would exit 75
  // by itself at the first watchdog tick after the runner dies, and under load that tick lands
  // before the sweep runs: the pid is already reaped, the sweep's process.kill throws, and the
  // sweep reports []. (Reproduced intermittently with CTM_TEST_PARENT_WATCHDOG_MS=50.)
  // With the preload gone the orphan genuinely lingers and only the sweep can end it -- what this
  // test claims to judge.
  const orphanPort = await getFreePort();
  const { runner, helperPid: orphanPid } = await spawnOrphanViaRunner(orphanPort, {
    CTM_FAKE_MEMDA_NO_PARENT_WATCH: '1',
    NODE_OPTIONS: '',
  });
  const health = await waitForHelperHealth(orphanPort);
  assert.ok(health.healthy, `helper should be healthy before orphaning (helper=${orphanPid}, runner=${runner.pid}, helperAlive=${processAlive(orphanPid)}, runnerExit=${runner.exitCode}/${runner.signalCode}, lastHealth=${health.lastObservation})`);
  const runnerExit = waitForChildExit(runner);
  process.kill(runner.pid, 'SIGKILL'); // host-kill: same detached `node -e` runner as the first test (orphans the helper so the sweep has a genuine orphan), not a forked session-host worker
  assert.ok(await runnerExit, 'runner should exit after SIGKILL before reparenting is evaluated');
  assert.ok(processAlive(orphanPid), 'orphan must still be alive (parent watch disabled) before the sweep runs');

  // Non-orphan: spawned directly by this live test process — must NOT be touched.
  const livePort = await getFreePort();
  const liveProc = spawn(process.execPath, [HELPER_PATH], {
    env: { ...process.env, MEMDA_PORT: String(livePort) },
    stdio: 'ignore',
  });
  trackPid(liveProc.pid);
  await waitFor(() => processAlive(liveProc.pid), { intervalMs: 50, label: 'live-parented helper alive' });

  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const processTable = [
    `${orphanPid} 1 ${uid} ${process.execPath} ${HELPER_PATH}`,
    `${liveProc.pid} ${process.pid} ${uid} ${process.execPath} ${HELPER_PATH}`,
  ].join('\n');
  const reaped = await devServer.reapOrphanedFakeMemdaHelpers({ graceMs: 800, processTable });
  assert.ok(
    reaped.includes(orphanPid),
    `sweep should report reaping orphan pid ${orphanPid}, got ${JSON.stringify(reaped)}`,
  );

  const orphanGone = await waitFor(() => !processAlive(orphanPid), { intervalMs: 100, label: `orphan ${orphanPid} gone after the sweep` });
  assert.ok(orphanGone, 'orphan should be gone after the sweep');
  assert.ok(processAlive(liveProc.pid), 'live-parented helper must be untouched by the sweep');

  try { process.kill(liveProc.pid, 'SIGKILL'); } catch { /* expected: best-effort cleanup */ } // host-kill: the live-parented fake-memda helper this test spawned to prove the sweep spares it, not a forked session-host worker
});

test('sweep reaps a helper whose ppid is a subreaper in the orphan-parent set, and only then', async () => {
  // The helper's own watch is disabled so only the sweep can end it; the table row claims a subreaper
  // parent (4242), the shape a Linux orphan has under `systemd --user` (packages/shared/orphan-parents.js).
  const port = await getFreePort();
  const proc = spawn(process.execPath, [HELPER_PATH], {
    env: { ...process.env, MEMDA_PORT: String(port), CTM_FAKE_MEMDA_NO_PARENT_WATCH: '1' },
    stdio: 'ignore',
  });
  trackPid(proc.pid);
  await waitFor(() => processAlive(proc.pid), { intervalMs: 50, label: 'subreaper-row helper alive' });
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const processTable = `${proc.pid} 4242 ${uid} ${process.execPath} ${HELPER_PATH}`;

  const spared = await devServer.reapOrphanedFakeMemdaHelpers({ graceMs: 300, processTable, orphanParents: new Set([1]) });
  assert.deepEqual(spared, [], 'a ppid outside the orphan-parent set is a live parent: never touched');
  assert.ok(processAlive(proc.pid), 'helper must survive a sweep that does not know its parent is a subreaper');

  const reaped = await devServer.reapOrphanedFakeMemdaHelpers({ graceMs: 300, processTable, orphanParents: new Set([1, 4242]) });
  assert.deepEqual(reaped, [proc.pid]);
  const gone = await waitFor(() => !processAlive(proc.pid), { intervalMs: 50, label: `subreaper-row helper ${proc.pid} gone after the sweep` });
  assert.ok(gone, 'helper should be gone after the sweep');
});

test('helper starts normally, serves health, and shuts down cleanly on SIGTERM', async () => {
  const port = await getFreePort();
  const proc = spawn(process.execPath, [HELPER_PATH], {
    env: { ...process.env, MEMDA_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackPid(proc.pid);

  const ready = await waitForHelperHealth(port);
  assert.ok(ready.healthy, `helper should become healthy (pid=${proc.pid}, alive=${processAlive(proc.pid)}, exit=${proc.exitCode}/${proc.signalCode}, lastHealth=${ready.lastObservation})`);

  const res = await testFetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);

  process.kill(proc.pid, 'SIGTERM');
  const exited = await waitFor(() => !processAlive(proc.pid), { intervalMs: 100, label: 'helper exits on SIGTERM' });
  assert.ok(exited, 'helper should exit cleanly on SIGTERM');
});

// A child spawned from a Playwright WORKER must not hold worker-owned pipes: Playwright
// recycles workers between spec files (different `test.use` fixtures, or a failure), the
// pipe reader dies with the worker, and server.js's transient-error breaker exits the
// server on the resulting EPIPE storm (>25 in 5 s) — every spec file after a
// restartServer()-in-beforeAll file then failed with ERR_CONNECTION_REFUSED while each
// file passed alone. In a worker the child gets the log FILE as stdio; in
// globalSetup (no TEST_WORKER_INDEX) it keeps the stamped pipes.
test('worker-spawned harness children get file stdio, globalSetup children keep pipes', () => {
  const fs = require('fs');
  const os = require('os');
  const logFile = path.join(os.tmpdir(), `ctm-render-childstdio-${process.pid}-${Date.now()}.log`);
  const savedWorker = process.env.TEST_WORKER_INDEX;
  const savedLog = process.env.CTM_RENDER_LOG_FILE;
  process.env.CTM_RENDER_LOG_FILE = logFile;
  try {
    delete process.env.TEST_WORKER_INDEX;
    assert.equal(devServer._inPlaywrightWorker(), false);
    assert.deepEqual(devServer._childStdio(), ['ignore', 'pipe', 'pipe']);

    process.env.TEST_WORKER_INDEX = '0';
    assert.equal(devServer._inPlaywrightWorker(), true);
    const stdio = devServer._childStdio();
    assert.equal(stdio[0], 'ignore');
    assert.ok(Number.isInteger(stdio[1]) && stdio[1] > 2, 'stdout is a real fd, not a worker pipe');
    assert.equal(stdio[2], stdio[1], 'stderr shares the same log fd');
    fs.writeSync(stdio[1], 'child-wrote-here\n');
    fs.closeSync(stdio[1]);
    assert.match(fs.readFileSync(logFile, 'utf8'), /child-wrote-here/, 'the fd points at the harness log file');
  } finally {
    if (savedWorker === undefined) delete process.env.TEST_WORKER_INDEX; else process.env.TEST_WORKER_INDEX = savedWorker;
    if (savedLog === undefined) delete process.env.CTM_RENDER_LOG_FILE; else process.env.CTM_RENDER_LOG_FILE = savedLog;
    try { fs.rmSync(logFile, { force: true }); } catch {}
  }
});

// Session-host pool workers are reaped by CTM_DATA_DIR ownership. The kill is real:
// the table rows carry the pids of real short-lived `sleep` children.
function spawnSleeper() {
  const proc = spawn('sleep', ['120'], { stdio: 'ignore' });
  trackPid(proc.pid);
  return proc.pid;
}

test('reapSessionHostsForDataDir matches by data-dir ownership only', async () => {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dir = '/tmp/ctm-render-test-ab';
  const pool = 'node /x/workers/session-host-pool-process.js';
  const exact = spawnSleeper();
  const child = spawnSleeper();
  const sibling = spawnSleeper();
  const other = spawnSleeper();
  const noMarker = spawnSleeper();
  const standalone = spawnSleeper();
  const row = (pid, cmd) => `${pid} 1 ${uid} ${cmd}`;
  const processTable = [
    row(exact, `${pool} FOO=1 CTM_DATA_DIR=${dir} BAR=2`),
    row(child, `${pool} CTM_DATA_DIR=${dir}/f-3 X=1`),
    row(sibling, `${pool} CTM_DATA_DIR=${dir}-other X=1`),
    row(other, `${pool} CTM_DATA_DIR=/tmp/somewhere-else`),
    row(noMarker, `node /x/server.js CTM_DATA_DIR=${dir}`),
    row(standalone, `node /x/workers/session-host-process.js CTM_DATA_DIR=${dir}/f-9`),
  ].join('\n');
  const reaped = await devServer.reapSessionHostsForDataDir(dir, { graceMs: 300, processTable });
  assert.deepEqual([...reaped].sort(), [exact, child, standalone].sort());
  assert.ok(await waitFor(() => !processAlive(exact) && !processAlive(child) && !processAlive(standalone), { label: 'owned hosts gone' }), 'owned hosts are gone');
  assert.ok(processAlive(sibling), 'sibling run dir untouched');
  assert.ok(processAlive(other), 'different data dir untouched');
  assert.ok(processAlive(noMarker), 'row without a session-host script untouched');
});

test('reapSessionHostsForDataDir rejects empty dirs and non-string tables', async () => {
  await assert.rejects(() => devServer.reapSessionHostsForDataDir(''), TypeError);
  await assert.rejects(() => devServer.reapSessionHostsForDataDir(undefined), TypeError);
  assert.deepEqual(await devServer.reapSessionHostsForDataDir('/tmp/x', { processTable: 42 }), []);
});

// Report-only repair: spawn-helper DISCOVERY is pure and only reported, never signaled.
// These cases inject `processTable` (plus a recording `kill` for the legacy option) and spawn or
// signal no real process.
const { parseEtimeSeconds, selectStuckSpawnHelpers, reapStuckSpawnHelpers } = require('../tests/helpers/reap-stuck-spawn-helpers');

// Synthetic executable paths: discovery classifies on comm basename only, so a real node-pty
// install path is not needed — and must not appear in the report.
const SH_A = '/fixture/node-pty/build/Release/spawn-helper';
const SH_B = '/fixture/alt-node-pty/prebuilds/darwin-arm64/spawn-helper';
const SH_TABLE = [
  ` 1568     1   501    17:03:36 ${SH_A}`,
  ` 3047     1   501 01-07:16:26 ${SH_A}`,
  `13689     1   501 02-18:00:03 ${SH_B}`,
  `20001     1   501       00:45 ${SH_A}`,
  `20002  4242   501    05:00:00 ${SH_A}`,
  `20003     1   501       00:03 ${SH_A}`,
  `20004     1   502    05:00:00 ${SH_A}`,
  `20005     1   501    05:00:00 /x/spawn-helper-tool`,
  `20006     1   501    05:00:00 /bin/cat`,
  `${process.pid}     1   501    05:00:00 ${SH_A}`,
].join('\n');

test('parseEtimeSeconds handles mm:ss, hh:mm:ss, dd-hh:mm:ss and garbage', () => {
  assert.equal(parseEtimeSeconds('00:45'), 45);
  assert.equal(parseEtimeSeconds('17:03:36'), 17 * 3600 + 3 * 60 + 36);
  assert.equal(parseEtimeSeconds('02-18:00:03'), 2 * 86400 + 18 * 3600 + 3);
  for (const bad of ['', 'abc', '12', '1-2', null]) assert.ok(Number.isNaN(parseEtimeSeconds(bad)));
});

test('selection keeps only candidate helpers', () => {
  const rows = selectStuckSpawnHelpers(SH_TABLE, { nowUid: 501 });
  assert.deepEqual(rows.map((r) => r.pid), [1568, 3047, 13689, 20001]);
  assert.equal(rows[2].ageSec, 2 * 86400 + 18 * 3600 + 3);
  assert.equal(rows[2].comm, SH_B);
  // null uid skips the uid check
  assert.ok(selectStuckSpawnHelpers(SH_TABLE, { nowUid: null }).some((r) => r.pid === 20004));
  // minAgeSec is the only age control: the 3 s row is below the 30 s default and above 1 s.
  assert.ok(!rows.some((r) => r.pid === 20003));
  assert.ok(selectStuckSpawnHelpers(SH_TABLE, { nowUid: 501, minAgeSec: 1 }).some((r) => r.pid === 20003));
});

test('spawn-helper sweep reports the selected rows and never signals them', () => {
  const calls = [];
  const logs = [];
  const uid = process.getuid();
  const table = SH_TABLE.replace(/ 501 /g, ` ${uid} `);
  const rows = reapStuckSpawnHelpers({ processTable: table, kill: (...args) => calls.push(args), log: (m) => logs.push(m) });
  assert.deepEqual(calls, [], 'the sweep must not signal any process');
  assert.deepEqual(rows.map((r) => r.pid), [1568, 3047, 13689, 20001]);
  assert.equal(logs.length, 1, 'exactly one summary line for the selected rows');
  const line = logs[0];
  assert.match(line, /report-only/);
  assert.match(line, /ownership unverified/);
  assert.match(line, /spawn-helper/);
  for (const row of rows) {
    assert.ok(line.includes(String(row.pid)), `summary names pid ${row.pid}`);
    assert.ok(line.includes(String(row.ageSec)), `summary names age ${row.ageSec}s for pid ${row.pid}`);
  }
  assert.ok(!line.includes(SH_A) && !line.includes(SH_B), 'summary excludes raw executable paths');
  assert.doesNotMatch(line, /kill/i, 'summary must not claim a kill');
  assert.doesNotMatch(line, /stuck/i, 'summary must not claim proven-stuck');
  assert.doesNotMatch(line, /open\(\)|parked/i, 'summary must not claim parked-in-open state');
});

// The legacy `kill` option is accepted and inert: with no injected kill, an unstubbed
// process.kill must never be reached (the mock is restored by node:test after this test).
test('spawn-helper sweep never calls process.kill', (t) => {
  const killSpy = t.mock.method(process, 'kill', () => { throw new Error('process.kill reached by the report-only sweep'); });
  const uid = process.getuid();
  const table = SH_TABLE.replace(/ 501 /g, ` ${uid} `);
  const rows = reapStuckSpawnHelpers({ processTable: table, log: () => {} });
  assert.equal(killSpy.mock.callCount(), 0, 'no process.kill call for any candidate');
  assert.deepEqual(rows.map((r) => r.pid), [1568, 3047, 13689, 20001]);
});

test('spawn-helper sweep reports nothing and signals nothing with no candidates', () => {
  const calls = [];
  const logs = [];
  const rows = reapStuckSpawnHelpers({
    processTable: [
      ' 20005     1   501    05:00:00 /x/spawn-helper-tool',
      ' 20006     1   501    05:00:00 /bin/cat',
    ].join('\n'),
    kill: (...args) => calls.push(args),
    log: (m) => logs.push(m),
  });
  assert.deepEqual(rows, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(logs, []);
});

test('non-string processTable returns [] without killing', () => {
  const calls = [];
  const rows = reapStuckSpawnHelpers({ processTable: 42, kill: (...a) => calls.push(a), log: () => {} });
  assert.deepEqual(rows, []);
  assert.equal(calls.length, 0);
});

// A throw from the caller's logger is a reporting failure only: it must not propagate, and it
// must not swallow the rows that discovery already found.
test('spawn-helper sweep stays nonthrowing and keeps its rows when the logger throws', () => {
  const calls = [];
  const uid = process.getuid();
  const table = SH_TABLE.replace(/ 501 /g, ` ${uid} `);
  let rows;
  assert.doesNotThrow(() => {
    rows = reapStuckSpawnHelpers({
      processTable: table,
      kill: (...args) => calls.push(args),
      log: () => { throw new Error('logger down'); },
    });
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(rows.map((r) => r.pid), [1568, 3047, 13689, 20001]);
});

// (prepush-speed): a spare pair booted by a worker that was then killed is recorded in the port
// file's `spare` slot, and globalTeardown stops it exactly like the live pair.
test('globalTeardown stops a spare pair left behind by a killed worker (no process group survives)', async () => {
  const fs = require('fs');
  const crypto = require('crypto');
  const savedRunId = process.env.CTM_RENDER_RUN_ID;
  process.env.CTM_RENDER_RUN_ID = `wp6-orphan-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const runDir = devServer.DATA_DIR;
  const sleepGroup = () => {
    const child = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' });
    trackPid(child.pid);
    const record = devServer._recordProcess(child);
    assert.ok(record && record.start, 'recorded child identity');
    return record;
  };
  const live = { server: sleepGroup(), fakeMemda: sleepGroup() };
  const spare = { server: sleepGroup(), fakeMemda: sleepGroup() };
  try {
    fs.mkdirSync(path.join(runDir, 'f-2'), { recursive: true });
    fs.writeFileSync(devServer.PORT_FILE, JSON.stringify({
      port: 45301, memdaPort: 45302, dataDir: path.join(runDir, 'f-1'), serverRoot: null,
      server: live.server, fakeMemda: live.fakeMemda, fileKey: '/virtual/a.spec.js', fileSeq: 1,
      spare: { port: 45303, memdaPort: 45304, dataDir: path.join(runDir, 'f-2'), fileSeq: 2, server: spare.server, fakeMemda: spare.fakeMemda, bootMs: 5000, healthyAt: Date.now() },
    }));
    fs.mkdirSync(path.join(runDir, 'f-1'), { recursive: true });
    await devServer.globalTeardown();
    for (const record of [live.server, live.fakeMemda, spare.server, spare.fakeMemda]) {
      assert.equal(devServer._processGroupState(record.pgid), 'absent', `group ${record.pgid} must be gone`);
    }
    assert.equal(fs.existsSync(devServer.PORT_FILE), false);
    assert.equal(fs.existsSync(runDir), false);
  } finally {
    for (const record of [live.server, live.fakeMemda, spare.server, spare.fakeMemda]) {
      try { process.kill(-record.pgid, 'SIGKILL'); } catch { /* expected: already gone */ } // host-kill: teardown of the dev-server process GROUPS this test started (recorded in the run dir), not a forked session-host worker
    }
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* expected: already removed */ }
    try { fs.rmSync(devServer.PORT_FILE, { force: true }); } catch { /* expected: already removed */ }
    if (savedRunId === undefined) delete process.env.CTM_RENDER_RUN_ID; else process.env.CTM_RENDER_RUN_ID = savedRunId;
  }
});

// ============================================================================
// Cases folded in from render-harness-group-cleanup.test.js:
// the render harness fresh-server cleanup verdict must read the KERNEL state of
// the recorded process group, never the bare success of `kill(-pgid, 0)`. The
// helpers/fixtures below are self-contained (own temp pids/groups, own after());
// the block keeps the host module scope free of name collisions.
// ============================================================================
{
// (branch fix/fresh-server-cleanup-reap): the render harness's fresh-server cleanup verdict
// must read the KERNEL state of the recorded process group, never the bare success of
// `kill(-pgid, 0)`.
//
// Measured defect (release artefacts, 3 of 6 bins): after the second SIGKILL window the recorded
// server's group still read 'alive', so `freshServerForFile` threw
// "Unable to verify render-harness fresh-server cleanup" and Playwright mass-skipped every remaining
// case of that spec file -- while the refusal's own follow-up probe read `groupState:"absent"`. The
// captured survivor detail named the cause: one member, `stat:"ZNs"`, `command:"[Coding Task Man]
// <defunct>"`. On Linux `kill(-pgid, 0)` SUCCEEDS for a group whose only member is an unreaped
// zombie, and `_processGroupState` only classified the macOS EPERM all-zombie shape as absent.
//
// These tests exercise dev-server.js's process-group helpers directly: no browser, no server, no
// Playwright. Every process this file starts is killed in after(); nothing here touches a port.
//
// Pre-fix witness: test (a) asserts BOTH that the kernel still reports the group present
// (`kill(-pgid, 0)` succeeds) and that its only member is a zombie -- the exact shape the pre-fix
// success branch returned 'alive' for unconditionally. Run against the pre-fix source (the HEAD blob,
// in a scratch copy) it fails at the final `'absent'` assertion; every other test here passes there.

// Test-side wait deadline = this file's hang guard, never a shorter literal; no test
// below asserts on elapsed time, so the bound is a hang guard and never a verdict.
const HANG_GUARD_MS = hangGuardMsFor(__filename) ?? 10_000;
const REPORT_WAIT_MS = Math.min(HANG_GUARD_MS, 5_000); // python3 reports the pid it forked within ms
const GRACE_MS = 60; // per-signal window handed to _cleanupRecordedProcess: the bound is what is under test

const startedPids = []; // every pid spawned directly here (killed in after())
const startedGroups = []; // every process GROUP created here (detached spawns, killed in after())

function trackPid(pid) {
  if (Number.isInteger(pid) && pid > 1) startedPids.push(pid);
}

function spawnDetachedSleep() {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  trackPid(child.pid);
  // detached: true makes the child the leader of its OWN process group, so pgid === pid and a group
  // signal can never reach this test runner's group.
  startedGroups.push(child.pid);
  return child;
}

function hasPython3() {
  try { return spawnSync('python3', ['-I', '-c', 'pass'], { stdio: 'ignore' }).status === 0; } catch { /* expected: no python3 on PATH -- the zombie case skips */ return false; }
}

const ZOMBIE_SKIP = process.platform !== 'linux'
  ? `Linux-only: on ${process.platform} kill(-pgid, 0) answers EPERM for an all-zombie group, which the pre-existing EPERM branch already reports as absent`
  : (!hasPython3() && 'python3 is unavailable (needed to hold a deterministic unreaped zombie: Node/libuv reaps its own children)');

// python3: fork a child, put it in its OWN process group (`setsid` makes pgid == the child's pid),
// let it exit at once and NEVER wait on it -- so the child is an unreaped ZOMBIE and the group's only
// member, and Linux answers SUCCESS to kill(-pgid, 0) for exactly that shape. The parent then sleeps
// so the zombie is held for the whole test; after() kills the parent.
const ZOMBIE_SCRIPT = [
  'import os, sys, time',
  'pid = os.fork()',
  'if pid == 0:',
  '    os.setsid()',
  '    os._exit(0)',
  'sys.stdout.write("CHILD=" + str(pid) + "\\n")',
  'sys.stdout.flush()',
  'time.sleep(300)',
].join('\n');

async function spawnZombieGroup() {
  const proc = spawn('python3', ['-I', '-c', ZOMBIE_SCRIPT], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  trackPid(proc.pid);
  startedGroups.push(proc.pid);
  proc.unref?.();
  let out = '';
  proc.stdout.on('data', (chunk) => { out += chunk; });
  await waitFor(() => /CHILD=\d+/.test(out), { intervalMs: 25, timeoutMs: REPORT_WAIT_MS, label: 'python3 reports the unreaped pid it forked' });
  const pgid = Number(out.match(/CHILD=(\d+)/)[1]);
  startedGroups.push(pgid);
  return pgid;
}

function waitForAllZombieGroup(pgid) {
  return waitFor(() => {
    const members = devServer._processGroupMembershipSnapshot(pgid);
    return Array.isArray(members) && members.length > 0 && members.every((m) => /Z/.test(m.stat)) ? members : false;
  }, { intervalMs: 25, timeoutMs: REPORT_WAIT_MS, label: `group ${pgid} holds only unreaped zombies` });
}

after(() => {
  for (const pgid of startedGroups) {
    try { process.kill(-pgid, 'SIGKILL'); } catch { /* expected: the group already exited */ } // host-kill: a process GROUP this test spawned directly
  }
  for (const pid of startedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* expected: the process already exited */ } // host-kill: a pid this test spawned directly
  }
});

// Carry onto current main: main's design (dev-server.js:510-514) classifies a
// signal-0 success over an all-zombie group as 'exiting' -- never 'absent' -- so that a terminating
// group is not laundered into absence. main pins that directly in
// tests/typing-latency-enforcement-wiring.test.js:298-311. The carried commit asserted 'absent'; the pin below
// follows main's contract (the anti-laundering intent is unchanged: a zombie-only group is never 'alive').
test('(a): a Linux group whose only member is an unreaped zombie reads exiting, not absent', { skip: ZOMBIE_SKIP }, async () => {
  const pgid = await spawnZombieGroup();
  const members = await waitForAllZombieGroup(pgid);
  // The kernel STILL reports the group present: this bare success is exactly what the pre-fix success
  // branch returned 'alive' for, with no member read at all.
  let kernelSaysPresent = true;
  try { process.kill(-pgid, 0); } catch { /* expected: only reachable if the zombie was reaped between the snapshot and this read */ kernelSaysPresent = false; }
  assert.equal(kernelSaysPresent, true, 'kill(-pgid, 0) must still succeed for an all-zombie group');
  // ...and the group's members are ours, all zombie: nothing signalable is left.
  assert.ok(members.every((m) => m.uid === process.getuid() && /Z/.test(m.stat)), `all members are our zombies: ${JSON.stringify(members)}`);
  // The contract main keeps: an all-zombie group is terminating ('exiting'), never alive and never laundered into 'absent'.
  assert.equal(devServer._processGroupState(pgid), 'exiting', 'an all-zombie group is terminating, not alive');
});

test('(b): a group with a live member still reads alive', async () => {
  const child = spawnDetachedSleep();
  const pgid = child.pid;
  const state = await waitFor(() => {
    const s = devServer._processGroupState(pgid);
    return s === 'alive' ? s : false;
  }, { intervalMs: 25, timeoutMs: REPORT_WAIT_MS, label: `group ${pgid} reads alive` });
  assert.equal(state, 'alive');
  // The members are live (non-zombie) rows, so the all-Z/E rule cannot launder this group away.
  const members = devServer._processGroupMembershipSnapshot(pgid);
  assert.ok(members.length > 0 && members.every((m) => !/Z/.test(m.stat)), `live members: ${JSON.stringify(members)}`);
});

// Carry onto current main: the carried commit added a leader short-circuit (a live, non-zombie
// leader proves the group alive with NO member read). main's dev-server.js:511-514 has no such
// short-circuit -- every default probe classifies the snapshot -- but it DOES gate the member read on
// `probeZombies`, and the hot mid-window poll passes `false` (_waitForGroupAbsent re-reads every
// <= 100 ms for up to one PROCESS_GROUP_GRACE_MS window). The pin below follows that mechanism: the
// default probe reads the member list; the `probeZombies:false` hot-poll form does not. The
// spawn-cost intent the commit cared about is preserved, on main's terms.
test('(b): a Linux live non-zombie group reads alive, and the probeZombies:false hot poll reads no member list', { skip: process.platform !== 'linux' && 'Linux-only: probeZombies gates the /proc member read' }, async () => {
  const child = spawnDetachedSleep();
  const pgid = child.pid;
  await waitFor(() => {
    try { process.kill(-pgid, 0); return true; } catch { /* expected: the just-spawned child has not joined its group yet */ return false; }
  }, { intervalMs: 25, timeoutMs: REPORT_WAIT_MS, label: `group ${pgid} exists` });
  const savedSnapshot = devServer._processGroupMembershipSnapshot;
  let snapshotCalls = 0;
  try {
    devServer._processGroupMembershipSnapshot = (...args) => { snapshotCalls += 1; return savedSnapshot(...args); };
    assert.equal(devServer._processGroupState(pgid, false), 'alive', 'the hot-poll form keeps a live group alive');
    assert.equal(snapshotCalls, 0, 'probeZombies:false must not read the member list on the hot poll');
  } finally {
    devServer._processGroupMembershipSnapshot = savedSnapshot;
  }
});

test('(b): cleanup refuses a live group it cannot kill, then cleans it up for real', async () => {
  const child = spawnDetachedSleep();
  const record = devServer._recordProcess(child);
  assert.ok(record && record.start, 'recorded child identity');
  const saved = {
    killProcessGroup: devServer._killProcessGroup,
    processStart: devServer._processStart,
    survivorDetail: devServer._processGroupSurvivorDetail,
    consoleError: console.error,
  };
  const logs = [];
  try {
    devServer._processStart = () => record.start; // the recorded birth still verifies...
    devServer._killProcessGroup = () => {}; // ...but no signal can land (the group will not die)
    devServer._processGroupSurvivorDetail = () => []; // diagnostic-only: skip the whole-table ps read
    console.error = (...args) => { logs.push(args.map(String).join(' ')); };
    assert.equal(await devServer._cleanupRecordedProcess(record, { graceMs: GRACE_MS }), false, 'a live member after the bounded window is still refused');
    assert.ok(logs.some((line) => line.includes('unresolved owned-process cleanup (group_survived_kill)')), `refusal names group_survived_kill: ${JSON.stringify(logs)}`);
  } finally {
    devServer._killProcessGroup = saved.killProcessGroup;
    devServer._processStart = saved.processStart;
    devServer._processGroupSurvivorDetail = saved.survivorDetail;
    console.error = saved.consoleError;
  }
  // The survivor was real: the group is still there...
  assert.equal(devServer._processGroupState(record.pgid), 'alive', 'the refused group really did survive');
  // ...and the same record is cleaned up as soon as a signal can land.
  assert.equal(await devServer._cleanupRecordedProcess(record), true, 'a killable group is still cleaned up');
  assert.equal(devServer._processGroupState(record.pgid), 'absent');
});

test('(b): cleanup never signals a group whose recorded birth identity no longer verifies', async () => {
  const child = spawnDetachedSleep();
  const record = devServer._recordProcess(child);
  assert.ok(record && record.start, 'recorded child identity');
  const saved = {
    killProcessGroup: devServer._killProcessGroup,
    processStart: devServer._processStart,
    survivorDetail: devServer._processGroupSurvivorDetail,
    consoleError: console.error,
  };
  const calls = [];
  const logs = [];
  try {
    devServer._processStart = () => 'a-different-birth-identity';
    devServer._killProcessGroup = (...args) => { calls.push(args); };
    devServer._processGroupSurvivorDetail = () => [];
    console.error = (...args) => { logs.push(args.map(String).join(' ')); };
    assert.equal(await devServer._cleanupRecordedProcess(record, { graceMs: GRACE_MS }), false, 'an unverified leader is refused');
    assert.deepEqual(calls, [], 'no signal may be sent when the recorded birth identity does not verify');
    assert.ok(logs.some((line) => line.includes('leader_identity_unverified')), `refusal names leader_identity_unverified: ${JSON.stringify(logs)}`);
  } finally {
    devServer._killProcessGroup = saved.killProcessGroup;
    devServer._processStart = saved.processStart;
    devServer._processGroupSurvivorDetail = saved.survivorDetail;
    console.error = saved.consoleError;
  }
  assert.equal(devServer._processGroupState(record.pgid), 'alive', 'the live group was left untouched');
});

test('(c): an unreadable member list reads alive, never absent', async () => {
  const child = spawnDetachedSleep();
  const savedSnapshot = devServer._processGroupMembershipSnapshot;
  try {
    devServer._processGroupMembershipSnapshot = () => null; // pgrep/ps told us nothing at all
    assert.equal(devServer._processGroupState(child.pid), 'alive', 'a null snapshot proves nothing, so the success branch stays alive');
  } finally {
    devServer._processGroupMembershipSnapshot = savedSnapshot;
  }
  // Restored: the same group reads alive from the real member read too.
  assert.equal(devServer._processGroupState(child.pid), 'alive');
});

test('(c): an EPERM read with an unreadable list reads unknown, never absent, and is refused', async () => {
  const realKill = process.kill;
  const savedSnapshot = devServer._processGroupMembershipSnapshot;
  const savedProcessStart = devServer._processStart;
  const savedSurvivorDetail = devServer._processGroupSurvivorDetail;
  const savedConsoleError = console.error;
  const logs = [];
  // No such group exists: the identity below is stubbed, and process.kill is patched to model the
  // macOS EPERM shape (a group with nothing signalable left) with an unreadable member list.
  const record = { pid: 2147480001, pgid: 2147480001, start: 'Thu Nov 26 05:57:23 2026' };
  try {
    devServer._processGroupMembershipSnapshot = () => null;
    process.kill = function patchedKill(pid, signal) {
      if (signal === 0 && pid < 0) {
        const error = new Error('EPERM');
        error.code = 'EPERM';
        error.errno = -1;
        throw error;
      }
      return realKill.apply(this, arguments);
    };
    assert.equal(devServer._processGroupState(record.pgid), 'unknown', 'nothing signalable and nothing readable is unknown, not absent');
    devServer._processStart = () => record.start; // identity verifies, so any refusal must come from the unreadable state
    devServer._processGroupSurvivorDetail = () => [];
    console.error = (...args) => { logs.push(args.map(String).join(' ')); };
    assert.equal(await devServer._cleanupRecordedProcess(record, { graceMs: GRACE_MS }), false, 'an unreadable state is refused');
    assert.ok(logs.some((line) => line.includes('group_presence_unknown')), `refusal names group_presence_unknown: ${JSON.stringify(logs)}`);
  } finally {
    process.kill = realKill;
    devServer._processGroupMembershipSnapshot = savedSnapshot;
    devServer._processStart = savedProcessStart;
    devServer._processGroupSurvivorDetail = savedSurvivorDetail;
    console.error = savedConsoleError;
  }
});
}
