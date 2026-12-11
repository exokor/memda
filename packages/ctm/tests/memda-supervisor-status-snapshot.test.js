'use strict';

// The Memda
// status GET must not read the whole (~1 MB on a busy host) process table on every request.
//
//   A live pid-file pid is proven OURS by one `ps -p <pid>` row (listPidRow), never by the
//         whole `ps -axo` table; the table read survives only on the discovery branch.
//   GET paths call getStatusSnapshot(): the last computed status is served while it is
//         younger than mcpMonitorIntervalMs AND its pid still passes kill(pid, 0); otherwise ONE
//         single-flight getStatus() runs, shared by every concurrent caller. The cache is dropped
//         by apiStop / apiStart / apiRestart / restartQuiet / killAll / the child 'exit' handler.
//   Anti-goal — no kill path (collectManagedPids, reapOrphanMemdaProcesses, stop) may read the
//         snapshot; they need a fresh whole-table read taken immediately before they signal.
//
// Every process op below is an injected FAKE: this file never reads the real ps table and never
// signals a real process. `mcpMonitorIntervalMs` is the snapshot's max age, so the harness sets it
// to a value no test can outrun by accident (rather than sleeping to expire a cache).

const test = require('node:test');
const { waitFor } = require('../../../tools/wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

// A port nothing listens on, so waitForPortFree()'s connect() fails fast. Never 3456/3457.
const IDLE_PORT = 49878;
const SNAPSHOT_WINDOW_MS = 60000;
const PID_FILE_PID = 4242;

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-status-snapshot-${label}-`));
}

// Counting harness: every injected process op records its calls, so a test asserts how many `ps`
// reads (whole-table vs per-pid) a code path actually performed.
function buildHarness({
  configDir,
  alive = new Set([PID_FILE_PID]),
  table = [],
  memdaPort = IDLE_PORT,
  isDisabled = () => false,
  mcpReadyProbe = null,
  checkForegroundLedger = null,
}) {
  const calls = { listPidsWithPpid: 0, listPidRow: [], kill: [], findListeningPidsByExactCommand: 0 };
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort,
    isDisabled,
    mcpMonitorIntervalMs: SNAPSHOT_WINDOW_MS,
    mcpReadyTimeoutMs: 0,
    // Both seams stay injectable so the memory-report cases drive a readiness tick without a
    // real daemon, a real /healthz socket or a real elapsed time.
    mcpReadyProbe,
    checkForegroundLedger,
    // Lifecycle rows go to the fixture's OWN journal. Without this the supervisor falls back
    // to the real ~/.memda path, so a test reading <configDir>/lifecycle.jsonl sees zero rows.
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        calls.kill.push([pid, signal]);
        if (signal === 0 && alive.has(pid)) return;
        throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() {
        calls.findListeningPidsByExactCommand += 1;
        return [];
      },
      async listPidsWithPpid() {
        calls.listPidsWithPpid += 1;
        return table;
      },
      async listPidRow(pid) {
        calls.listPidRow.push(pid);
        return alive.has(pid) ? [{ pid, ppid: 1, command: 'Memda' }] : [];
      },
    },
  });
  return { supervisor, calls, alive };
}

function writePidFile(configDir, pid = PID_FILE_PID) {
  fs.writeFileSync(path.join(configDir, 'memda.pid'), `${pid}\n`);
}

test('an adopted pid-file daemon is proven owned by ONE per-pid read, not the whole table', async () => {
  const configDir = makeConfigDir('adopted');
  writePidFile(configDir);
  const { supervisor, calls } = buildHarness({ configDir });

  const results = [];
  for (let i = 0; i < 11; i += 1) results.push(await supervisor.getStatusSnapshot());

  assert.equal(calls.listPidsWithPpid, 0, '11 status reads must never read the whole process table');
  assert.deepEqual(
    calls.listPidRow, [PID_FILE_PID],
    'exactly one per-pid ownership read: the first read computes, the other ten are served from the snapshot',
  );

  for (const status of results) {
    assert.equal(status.running, true, 'the adopted daemon is alive');
    assert.equal(status.pid, PID_FILE_PID);
    assert.equal(status.pidSource, 'pid_file');
    assert.equal(typeof status.snapshotAgeMs, 'number', 'every snapshot read reports its age');
    assert.ok(status.snapshotAgeMs < SNAPSHOT_WINDOW_MS);
  }
});

test('a snapshot never reports a dead daemon as running', async () => {
  const configDir = makeConfigDir('dead-pid');
  writePidFile(configDir);
  const { supervisor, calls, alive } = buildHarness({ configDir });

  const first = await supervisor.getStatusSnapshot();
  assert.equal(first.running, true);
  assert.equal(calls.listPidRow.length, 1);

  // The saved daemon dies: kill(pid, 0) now throws ESRCH and no ps row lists it any more.
  alive.delete(PID_FILE_PID);

  const second = await supervisor.getStatusSnapshot();
  assert.equal(second.running, false, 'a dead pid must never be reported as running');
  assert.equal(second.pid, null);
  assert.equal(second.pidSource, 'stale_pid_file');
  assert.equal(calls.listPidRow.length, 1, 'a pid that fails isAlive() needs no ps row at all');
  assert.equal(calls.listPidsWithPpid, 1, 'the expired snapshot recomputes through the discovery branch');
});

test('five concurrent reads on a cold cache share ONE getStatus computation', async () => {
  const configDir = makeConfigDir('concurrent'); // no pid file -> the discovery branch computes
  const { supervisor, calls } = buildHarness({ configDir });

  const results = await Promise.all(Array.from({ length: 5 }, () => supervisor.getStatusSnapshot()));

  assert.equal(calls.listPidsWithPpid, 1, 'one getStatus() for five concurrent callers (single-flight)');
  assert.equal(calls.listPidRow.length, 0, 'no saved pid, so no per-pid ownership read');
  for (const status of results) assert.equal(status.running, false);
});

test('killAll takes its own fresh whole-table read and drops the snapshot', async () => {
  const configDir = makeConfigDir('kill-path');
  writePidFile(configDir);
  const { supervisor, calls } = buildHarness({ configDir });

  await supervisor.getStatusSnapshot();
  assert.equal(calls.listPidsWithPpid, 0, 'the cached read needs no table');

  await supervisor.killAll(0);
  assert.equal(calls.listPidsWithPpid, 1, 'collectManagedPids() must read the table fresh, immediately before signalling');

  await supervisor.getStatusSnapshot();
  assert.equal(calls.listPidRow.length, 2, 'killAll must have invalidated the cached snapshot');
});

test('getStatus() with no pid file still uses the whole-table read (discovery)', async () => {
  const configDir = makeConfigDir('discovery');
  const { supervisor, calls } = buildHarness({ configDir });

  const status = await supervisor.getStatus();

  assert.equal(status.running, false);
  assert.equal(calls.listPidsWithPpid, 1, 'discovery genuinely needs the table');
  assert.equal(calls.listPidRow.length, 0, 'with no saved pid there is nothing per-pid to prove');
});

// The object createMemdaSupervisor returns — through withRestartSettled —
// exposes the exec an FDA grant must name. It is pure and synchronous, so it answers even when
// this process never spawned the daemon (the adopted-pid-file restart shape), where a
// "the exec of the last spawn" accessor would have nothing to report.
test('memdaExecPath() exists on the returned supervisor and answers a non-empty string', () => {
  const configDir = makeConfigDir('fda-exec');
  const { supervisor } = buildHarness({ configDir });

  assert.equal(typeof supervisor.memdaExecPath, 'function');
  const execPath = supervisor.memdaExecPath();
  assert.equal(typeof execPath, 'string');
  assert.ok(execPath.length > 0, 'the FDA hint must never be handed an empty path');
  assert.equal(execPath, supervisor.memdaExecPath(), 'pure — same answer on every call');
});

// The snapshot accessor must never wait on the crash-recovery pipeline
// (`pendingChildFailure`). During a deps-incomplete crash the pipeline can run an npm install
// (lib/memda-deps-repair.js, timeoutMs 180000), so a status/identity read that awaited it could
// hang an /api/instance/manifest request for minutes. Every daemon below is a FAKE child + FAKE
// repair seam; no real process, ps table, or npm run is involved.
const RECOVERY_POLL_TIMEOUT = Symbol('recovery-poll-timeout');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// The failure pipeline journals its deps-latch decision synchronously (appendFileSync) immediately
// before it resolves — a deterministic "the pipeline settled" signal, unlike counting microtasks
// (the pipeline's two leading awaits are real fs reads, so their completion order is a scheduling
// detail, not something this test may assume).
function readLifecycleRows(configDir) {
  try {
    return fs.readFileSync(path.join(configDir, 'lifecycle.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { /* expected: no journal yet, or a torn last line — treated as "no rows" */ return []; }
}

function buildRecoveryHarness({ configDir, spawnPid = null, mcpReadyProbe = null, checkForegroundLedger = null }) {
  const calls = { listPidsWithPpid: 0, listPidRow: [], kill: [] };
  const alive = new Set(); // the fake daemon's pid is never alive: getStatus() must not adopt it
  const children = [];
  const repair = deferred(); // resolved by the test: the repair seam is pending until then
  let nextPid = 61000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: SNAPSHOT_WINDOW_MS,
    mcpReadyTimeoutMs: 0,
    mcpReadyProbe,
    checkForegroundLedger,
    liveDataDirPath: path.join(configDir, 'live-data'),
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    orphanReapEnabled: () => false, // keep the fake process table untouched by the pre-spawn reap
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    // The first deps-classified failure latches (no restart timer to clean up) once the
    // repair seam resolves as "attempted and failed" below.
    depsFailureLatchThreshold: 1,
    classifyChildFailureFn: () => ({ kind: 'deps_incomplete', missingModules: [] }),
    attemptDepsRepairFn: () => repair.promise,
    readBootFailureFn: async () => ({ manifestHash: 'test-manifest' }),
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        calls.kill.push([pid, signal]);
        if (signal === 0 && alive.has(pid)) return;
        throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() {
        calls.listPidsWithPpid += 1;
        return [];
      },
      async listPidRow(pid) {
        calls.listPidRow.push(pid);
        return alive.has(pid) ? [{ pid, ppid: 1, command: 'Memda' }] : [];
      },
    },
    spawnProcess() {
      const child = new EventEmitter();
      // `spawnPid` pins the pid so a test can drive the SAME-PID-yet-new-generation case (the OS
      // reusing a pid, or a supervisor whose next spawn happens to land on it). Never a real process.
      child.pid = spawnPid == null ? nextPid++ : spawnPid;
      child.unref = () => {};
      children.push(child);
      return child;
    },
  });
  return { supervisor, calls, children, repair, alive };
}

test('getStatusSnapshot() answers at once while the child-failure pipeline is still running', async () => {
  const configDir = makeConfigDir('recovering');
  const h = buildRecoveryHarness({ configDir });
  const originalError = console.error;
  const originalLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    h.supervisor.spawnMemda('test');
    assert.equal(h.children.length, 1, 'the fake child was spawned');
    // The fake daemon dies; its crash log classifies as deps_incomplete, so the supervisor's
    // failure pipeline awaits the (never-settling until we say so) repair seam.
    h.children[0].emit('exit', 1, null);

    // Clock-free: an answer that does not wait settles within microtasks, i.e. before one
    // setImmediate turn; an answer that awaits the never-settled pipeline loses the race.
    const result = await Promise.race([
      h.supervisor.getStatusSnapshot(),
      new Promise((resolve) => { setImmediate(() => resolve(RECOVERY_POLL_TIMEOUT)); }),
    ]);

    assert.notEqual(
      result, RECOVERY_POLL_TIMEOUT,
      'getStatusSnapshot() must answer instead of waiting on the pending recovery pipeline',
    );
    assert.equal(result.recovering, true, 'the answer is flagged as a recovery snapshot');
    assert.equal(result.running, false);
    assert.equal(result.pid, null);
    assert.equal(result.pidSource, null);
    assert.equal(result.snapshotAgeMs, 0, 'a recovery answer has no cache age');
    assert.equal(h.calls.listPidsWithPpid, 0, 'no status computation may run while the pipeline is pending');

    // The recovery answer is NOT cached: the cache is still empty, so once the pipeline settles
    // the next read computes through getStatus() instead of replaying it.
    h.repair.resolve({ attempted: true, ok: false });
    // The failure pipeline finishes once its repair seam resolves (its deps_latch row is the barrier).
    await waitFor(() => readLifecycleRows(configDir).some((row) => row.trigger === 'deps_latch'), {
      label: 'deps_latch lifecycle row',
    });
    await new Promise((resolve) => setImmediate(resolve)); // pendingChildFailure clears one microtask later

    const settled = await h.supervisor.getStatusSnapshot();
    assert.notEqual(settled.recovering, true, 'the recovery answer must never be served from the cache');
    assert.equal(settled.running, false);
    assert.equal(h.calls.listPidsWithPpid, 1, 'the settled pipeline makes the next read run getStatus()');
  } finally {
    console.error = originalError;
    console.log = originalLog;
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('no kill path in memda-supervisor.js can reach getStatusSnapshot', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-supervisor.js'), 'utf8');
  // Comments (which legitimately name the accessor) are not call sites.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  assert.match(code, /async function getStatusSnapshot\(\) \{/, 'the snapshot accessor must exist');
  assert.match(code, /\n    getStatusSnapshot,\n/, 'it must be exported next to getStatus');
  // A call site would be `getStatusSnapshot(` — the definition is the ONLY such occurrence, so no
  // kill path (or anything else) inside this file reads the snapshot instead of a fresh table.
  assert.deepEqual(
    code.match(/getStatusSnapshot\(/g) || [], ['getStatusSnapshot('],
    'the definition must be the only getStatusSnapshot( call site in memda-supervisor.js',
  );
});

// The hosted
// runtime context (server.js _buildHostedRuntimeContextUncached — /readyz, setup-status and the
// rest of the ~30 s read-only polls) now takes its Memda state from the snapshot. This test pins
// WHY that matters: the never-settling child-failure pipeline has the same shape as a real
// deps-incomplete crash, where the repair seam can run an npm install for up to 180 s. The
// snapshot answers immediately; the full getStatus() — the pre-change hosted-context path — is
// still waiting on the pipeline a setImmediate turn later.
test('the snapshot answers recovering:true while the full getStatus() still waits on the pipeline', async () => {
  const configDir = makeConfigDir('snapshot-vs-full-path');
  const h = buildRecoveryHarness({ configDir });
  const originalError = console.error;
  const originalLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    h.supervisor.spawnMemda('test');
    h.children[0].emit('exit', 1, null); // the pipeline is pending, and never settles until repair

    const snapshot = await Promise.race([
      h.supervisor.getStatusSnapshot(),
      new Promise((resolve) => { setImmediate(() => resolve(RECOVERY_POLL_TIMEOUT)); }),
    ]);
    assert.notEqual(snapshot, RECOVERY_POLL_TIMEOUT, 'the snapshot must not wait on the pipeline');
    assert.equal(snapshot.recovering, true, 'the hosted context gets an accurate CRASH-RECOVERY answer, not a hang');
    assert.equal(snapshot.running, false);
    assert.equal(snapshot.pid, null);

    const fullPath = await Promise.race([
      h.supervisor.getStatus().then(() => 'settled', () => 'rejected'),
      new Promise((resolve) => { setImmediate(() => resolve(RECOVERY_POLL_TIMEOUT)); }),
    ]);
    assert.equal(
      fullPath, RECOVERY_POLL_TIMEOUT,
      'getStatus() awaits pendingChildFailure — exactly the wait removed from every hosted-context caller',
    );
  } finally {
    h.repair.resolve({ attempted: true, ok: false });
    // Let the pipeline (and the dangling getStatus() above) finish before the tmp dir goes away.
    await waitFor(() => readLifecycleRows(configDir).some((row) => row.trigger === 'deps_latch'), {
      label: 'deps_latch lifecycle row',
    });
    await new Promise((resolve) => setImmediate(resolve));
    console.error = originalError;
    console.log = originalLog;
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// getStatus()'s two adoption branches arm the readiness monitor.
// apiStop() latches intentionallyStopped AND disarms the monitor, so a status read arriving after
// a stop (any GET caller, the UI poll, the repair doctor) must not arm it again — otherwise a
// deliberately stopped Memda gets polled, and eventually recovered/respawned, forever.
//
// There is NO timer-injection seam in createMemdaSupervisor: the module calls the ambient
// setInterval() (lib/memda-supervisor.js:1020 — the file's only setInterval) and the monitor's
// timer handle is closure-private (mcpMonitorSnapshot() exposes counters, not the handle — hence
// stopMcpReadinessMonitor()'s return value below is the handle-observable assertion). This test
// therefore swaps globalThis.setInterval for the duration of its own body, delegating to the real
// timer so nothing else changes behaviour, and restores it in finally. No production hook is added.

function fakeResponse() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body = '') { this.body += String(body || ''); },
  };
}

function buildStopHarness({ configDir }) {
  const calls = { listPidsWithPpid: 0, listPidRow: [], kill: [] };
  const alive = new Set([PID_FILE_PID]); // the adopted daemon is alive; the fake CHILD below is not
  const children = [];
  let nextPid = 63000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: SNAPSHOT_WINDOW_MS,
    mcpReadyTimeoutMs: 0,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    orphanReapEnabled: () => false, // the pre-spawn reap must not touch the injected table
    mcpReadyProbe: async () => ({ ok: false, code: 'test_probe_unavailable', message: 'no daemon in this test' }),
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        calls.kill.push([pid, signal]);
        if (signal === 0 && alive.has(pid)) return;
        throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() {
        calls.listPidsWithPpid += 1;
        return [];
      },
      async listPidRow(pid) {
        calls.listPidRow.push(pid);
        return alive.has(pid) ? [{ pid, ppid: 1, command: 'Memda' }] : [];
      },
    },
    spawnProcess() {
      const child = new EventEmitter();
      child.pid = nextPid;
      nextPid += 1;
      child.unref = () => {};
      children.push(child);
      return child;
    },
  });
  return { supervisor, calls, children, alive };
}

test('a status read after apiStop() never re-arms the readiness monitor; apiStart() arms it again', async () => {
  const configDir = makeConfigDir('monitor-arm');
  writePidFile(configDir);
  const h = buildStopHarness({ configDir });

  const realSetInterval = globalThis.setInterval;
  const armedDelays = []; // one entry per timer the supervisor arms
  globalThis.setInterval = (fn, ms, ...rest) => {
    armedDelays.push(ms);
    return realSetInterval(fn, ms, ...rest);
  };
  try {
    // 1. apiStop(): latches intentionallyStopped and disarms the monitor.
    const stopRes = fakeResponse();
    h.supervisor.apiStop({}, stopRes);
    await waitFor(() => stopRes.statusCode != null, { label: 'apiStop response' });
    assert.equal(stopRes.statusCode, 200);
    assert.equal(h.supervisor.isIntentionallyStopped(), true, 'apiStop latches the intentional-stop state');

    // 2. A status read that ADOPTS the live owned pid-file daemon must not arm the monitor.
    const stopped = await h.supervisor.getStatus();
    assert.equal(stopped.running, true);
    assert.equal(stopped.pid, PID_FILE_PID);
    assert.equal(stopped.pidSource, 'pid_file', 'the adoption branch under test really ran');
    assert.deepEqual(armedDelays, [], 'no readiness monitor may be armed by a status read after an intentional stop');
    assert.equal(h.supervisor.stopMcpReadinessMonitor(), false, 'nothing was armed for that read to disarm');

    // 3. apiStart() clears the latch. Its own spawn arms the monitor; disarm that one so step 4
    //    observes exactly the adoption branch's own arming.
    const startRes = fakeResponse();
    await h.supervisor.apiStart({}, startRes);
    assert.equal(h.supervisor.isIntentionallyStopped(), false, 'apiStart clears the latch');
    assert.equal(h.supervisor.stopMcpReadinessMonitor(), true, 'the start path supervises again');

    // 4. With the latch clear, the same adoption arms the monitor.
    writePidFile(configDir); // apiStart's orphan probe dropped the unowned pid file
    const armedBefore = armedDelays.length;
    const running = await h.supervisor.getStatus();
    assert.equal(running.running, true);
    assert.equal(running.pidSource, 'pid_file');
    assert.equal(armedDelays.length, armedBefore + 1, 'adoption arms the monitor once the latch is clear');
    assert.equal(armedDelays[armedDelays.length - 1], SNAPSHOT_WINDOW_MS);
  } finally {
    globalThis.setInterval = realSetInterval;
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// ── The child's own memory capability report, and the pid it belongs to ─────────────────────
// `mcpMonitor.code` is the ONE passthrough by which Memda's boot-frozen memory report reaches CTM
// (see lib/agent-memory-runtime.js's other half). It is carried with the pid it was observed from,
// so a report left over from a PREVIOUS child can never be served as the new child's evidence.
const SECOND_PID = 5555;

function memoryReport(pid) {
  return {
    schema: 1,
    pid,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: 'a'.repeat(40),
    // The whole CLOSED key set, in closed order: this daemon reports its two loaded policies and leaves
    // the rest — including `query_context_policy` — as the normalized null an older build produces.
    capabilities: {
      capture_policy: 2, recall_policy: 2, usage_schema: null, context_state_policy: null,
      query_context_policy: null,
    },
  };
}

function statusHarness({ configDir, alive, ledgerCode = true }) {
  return buildHarness({
    configDir,
    alive,
    mcpReadyProbe: async () => ({ ok: true }),
    // The ledger tick's /healthz answer, for whatever pid it was asked about — exactly what a real
    // Memda reports about itself (code.memory carries its OWN pid). `ledgerCode:false` plays an
    // OLDER daemon whose /healthz has no `code` block at all (the absent-report case).
    checkForegroundLedger: async ({ pid }) => (ledgerCode
      ? { ok: true, ledgerError: null, gatewayRunning: true, code: { bootSha: 'a'.repeat(40), memory: memoryReport(pid) } }
      : { ok: true, ledgerError: null, gatewayRunning: true }),
  });
}

test('mcpMonitor.code carries the running child\'s memory report — and drops a previous pid\'s', async () => {
  const configDir = makeConfigDir('code-memory');
  writePidFile(configDir);
  const alive = new Set([PID_FILE_PID]);
  const { supervisor, calls } = statusHarness({ configDir, alive });

  await supervisor.runMcpReadinessCheck({ pid: PID_FILE_PID, source: 'test' });
  const first = await supervisor.getStatusSnapshot();
  assert.equal(first.pid, PID_FILE_PID);
  assert.equal(first.mcpMonitor.code.memory.pid, PID_FILE_PID,
    "the running child's own report is passed through whole (pid included)");
  assert.equal(first.mcpMonitor.code.memory.capabilities.capture_policy, 2);
  assert.equal(first.mcpMonitor.code.bootSha, 'a'.repeat(40), 'the existing code fields are untouched');

  // Lifecycle evidence: the gateway_ready row carries the daemon's OWN report, and only while
  // its pid matches the pid the tick probed.
  const readyRows = readLifecycleRows(configDir).filter((row) => row.event === 'gateway_ready');
  assert.equal(readyRows.length, 1, 'exactly one gateway_ready row (the once-per-spawn gate)');
  // The row's own `pid` is the pid this TICK observed (an adopted daemon, so childPid is null), and
  // it must agree with the identity inside the report it carries.
  assert.equal(readyRows[0].pid, PID_FILE_PID);
  assert.equal(readyRows[0].code_memory.pid, PID_FILE_PID);
  assert.deepEqual(readyRows[0].code_memory, memoryReport(PID_FILE_PID));

  // Refreshing the monitor and re-reading the snapshot must not add a process lookup: the report is
  // in-memory evidence, never a `ps`/pid-file read on the status path.
  const readsBefore = calls.listPidRow.length + calls.listPidsWithPpid;
  for (let i = 0; i < 3; i += 1) await supervisor.getStatusSnapshot();
  assert.equal(calls.listPidRow.length + calls.listPidsWithPpid, readsBefore,
    'cached snapshot reads and their mcpMonitor re-composition perform no process lookup');

  // The child is replaced: a NEW pid is running (and the old one is gone), so the cached snapshot is
  // dropped and the status recomputes against the new child.
  alive.delete(PID_FILE_PID);
  alive.add(SECOND_PID);
  writePidFile(configDir, SECOND_PID);
  const second = await supervisor.getStatusSnapshot();
  assert.equal(second.pid, SECOND_PID, 'the status is about the new child');
  assert.equal(second.mcpMonitor.code, null,
    "the previous child's report must never masquerade as the new child's evidence");

  // …and the new child's own report lands as soon as its tick is observed — visible on the very next
  // CACHED snapshot read, without another process lookup.
  await supervisor.runMcpReadinessCheck({ pid: SECOND_PID, source: 'test' });
  const third = await supervisor.getStatusSnapshot();
  assert.equal(third.mcpMonitor.code.memory.pid, SECOND_PID);
  assert.equal(third.mcpMonitor.code.memory.capabilities.recall_policy, 2);
});

test('a daemon that reports no code block keeps the lifecycle memory field null', async () => {
  const configDir = makeConfigDir('code-memory-absent');
  writePidFile(configDir);
  const { supervisor } = statusHarness({ configDir, alive: new Set([PID_FILE_PID]), ledgerCode: false });

  await supervisor.runMcpReadinessCheck({ pid: PID_FILE_PID, source: 'test' });
  const status = await supervisor.getStatusSnapshot();
  assert.equal(status.mcpMonitor.code, null, 'no observed report ⇒ null, never a guess from disk');

  const rows = readLifecycleRows(configDir);
  const ready = rows.filter((row) => row.event === 'gateway_ready');
  assert.equal(ready.length, 1);
  assert.equal(ready[0].code_memory, null, 'an absent report is null on the lifecycle row too');
  // Every other lifecycle row is null as well — the field is only ever filled from an observation.
  assert.ok(rows.every((row) => row.event === 'gateway_ready' || !row.code_memory));
});

test('a respawn that REUSES the pid still invalidates the previous generation\'s report', async () => {
  // The bounded known-generation defense: pid equality alone is not identity. Both spawns below are
  // INJECTED fakes (fake processOps + fake spawnProcess, orphan reap disabled) — no real process is
  // spawned and no signal is sent; causality is by explicit method calls, never by sleeping.
  const configDir = makeConfigDir('code-memory-generation');
  const SAME_PID = 61042;
  const h = buildRecoveryHarness({
    configDir,
    spawnPid: SAME_PID,
    mcpReadyProbe: async () => ({ ok: true }),
    checkForegroundLedger: async ({ pid }) => ({
      ok: true, ledgerError: null, gatewayRunning: true,
      code: { bootSha: 'a'.repeat(40), memory: memoryReport(pid) },
    }),
  });
  h.alive.add(SAME_PID); // the fake daemon answers kill(pid, 0), so getStatus() reports pidSource 'child'
  try {
    // Generation 1: spawn (synchronous choke point) → observe its report.
    h.supervisor.spawnMemda('test');
    assert.equal(h.children.length, 1, 'the fake child was spawned');
    await h.supervisor.runMcpReadinessCheck({ pid: SAME_PID, source: 'test' });
    const first = await h.supervisor.getStatusSnapshot();
    assert.equal(first.pid, SAME_PID);
    assert.equal(first.mcpMonitor.code.memory.pid, SAME_PID, 'generation 1 report is current evidence');

    // Generation 2 lands on the SAME pid: the tick that observed generation 1 is now stale, so the
    // report must be dropped even though `pid` still matches.
    h.supervisor.spawnMemda('test');
    assert.equal(h.children.length, 2, 'the second fake child was spawned');
    const during = await h.supervisor.getStatusSnapshot();
    assert.equal(during.pid, SAME_PID, 'the status is still about this pid');
    assert.equal(during.mcpMonitor.code, null,
      'a report from the previous supervised generation is never current evidence');

    // The new generation's own tick restores it.
    await h.supervisor.runMcpReadinessCheck({ pid: SAME_PID, source: 'test' });
    const after = await h.supervisor.getStatusSnapshot();
    assert.equal(after.mcpMonitor.code.memory.pid, SAME_PID);
    assert.deepEqual(after.mcpMonitor.code.memory, memoryReport(SAME_PID));
  } finally {
    h.supervisor.stopMcpReadinessMonitor(); // no timer outlives this test
  }
});

test('an OLD generation\'s in-flight tick cannot bless its report after a same-pid respawn', async () => {
  // The concurrency finding: the ledger probe is awaited, so a tick that STARTED in generation 1 can
  // RESOLVE after generation 2 spawned on the same pid. Identity must record the generation the tick
  // OBSERVED (captured before its awaits), and the once-only gateway row must not be consumed by it.
  // Determinism is by explicit deferred barriers — no sleeps, no real processes, no signals.
  const configDir = makeConfigDir('code-memory-inflight');
  const SAME_PID = 61043;
  let releaseLedger = null;
  const ledgerGate = new Promise((resolve) => { releaseLedger = resolve; });
  let ledgerEntered = null;
  const entered = new Promise((resolve) => { ledgerEntered = resolve; });
  let gateNextLedger = true;
  const h = buildRecoveryHarness({
    configDir,
    spawnPid: SAME_PID,
    mcpReadyProbe: async () => ({ ok: true }),
    checkForegroundLedger: async ({ pid: tickPid }) => {
      if (gateNextLedger) {
        gateNextLedger = false;
        ledgerEntered();
        await ledgerGate;
      }
      return { ok: true, ledgerError: null, gatewayRunning: true, code: { bootSha: 'a'.repeat(40), memory: memoryReport(tickPid) } };
    },
  });
  h.alive.add(SAME_PID);
  try {
    h.supervisor.spawnMemda('test');
    assert.equal(h.children.length, 1);
    // Generation 1's tick — parked INSIDE the awaited ledger probe.
    const gen1Tick = h.supervisor.runMcpReadinessCheck({ pid: SAME_PID, source: 'test' });
    await entered;
    assert.equal(readLifecycleRows(configDir).filter((row) => row.event === 'gateway_ready').length, 0,
      'the parked tick has not logged anything yet');

    // Generation 2, same pid, while generation 1's probe is still in flight.
    h.supervisor.spawnMemda('test');
    assert.equal(h.children.length, 2);
    releaseLedger();
    await gen1Tick;

    // The stale tick resolved under generation 2 but OBSERVED generation 1: it must not be blessed.
    const during = await h.supervisor.getStatusSnapshot();
    assert.equal(during.pid, SAME_PID);
    assert.equal(during.mcpMonitor.code, null,
      'a report observed by an older generation is never current evidence, even on the same pid');
    assert.equal(readLifecycleRows(configDir).filter((row) => row.event === 'gateway_ready').length, 0,
      'and it must not consume the new generation\'s once-only gateway row');

    // A fresh tick in the CURRENT generation restores both the report and the row.
    await h.supervisor.runMcpReadinessCheck({ pid: SAME_PID, source: 'test' });
    const after = await h.supervisor.getStatusSnapshot();
    assert.deepEqual(after.mcpMonitor.code.memory, memoryReport(SAME_PID));
    const rows = readLifecycleRows(configDir).filter((row) => row.event === 'gateway_ready');
    assert.equal(rows.length, 1, 'exactly one gateway row — the current generation\'s');
    assert.equal(rows[0].code_memory.pid, SAME_PID);
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
  }
});

// MEMDA_SUPERVISOR_DISABLED teardown: a DISABLED supervisor with no child and no
// adopted daemon owns nothing, so its status and teardown paths must not read the ps table, spawn
// lsof probes, or signal anything — the disabled box's SIGTERM teardown left two uninterruptible
// lsof survivors behind (one per process-title candidate). The guard is "disabled AND nothing
// owned", never bare isDisabled(): the flag can flip AFTER a daemon was adopted, and that daemon is
// still ours to reap (third test below). Every op is the harness's FAKE processOps.
const DISCOVERABLE_PID = 4343;
// ppid 1 -> this supervisor's reparented orphan -> owned (memda-kill-authority isOwnedRow).
const DISCOVERABLE_ROW = { pid: DISCOVERABLE_PID, ppid: 1, command: 'Memda' };

test('disabled with nothing owned: getStatus and stopForProcessExit discover, probe and signal nothing', async () => {
  const configDir = makeConfigDir('disabled-no-ownership');
  writePidFile(configDir, DISCOVERABLE_PID); // a discoverable pid file the disabled path must not read
  const { supervisor, calls } = buildHarness({
    configDir,
    alive: new Set([DISCOVERABLE_PID]),
    table: [DISCOVERABLE_ROW], // an OWNED row the enabled control test below really discovers
    isDisabled: () => true,
  });
  try {
    const status = await supervisor.getStatus();
    assert.equal(status.running, false);
    assert.equal(status.pid, null);
    assert.equal(status.pidSource, 'none', 'a disabled supervisor never adopts the pid-file daemon');
    assert.equal(calls.listPidsWithPpid, 0, 'no whole-table snapshot');
    assert.equal(calls.findListeningPidsByExactCommand, 0, 'no lsof probe');
    assert.equal(calls.listPidRow.length, 0, 'no per-pid ownership probe either');
    assert.deepEqual(calls.kill, [], 'not even a kill(pid, 0) liveness probe');

    await supervisor.stopForProcessExit('test');
    assert.equal(calls.listPidsWithPpid, 0, 'the teardown path (stopForProcessExit -> killAll) reads no table');
    assert.equal(calls.findListeningPidsByExactCommand, 0, 'and spawns no lsof probe');
    assert.deepEqual(calls.kill, [], 'and never signals');
  } finally {
    supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('enabled control: the same owned daemon IS discovered through the whole table', async () => {
  const configDir = makeConfigDir('enabled-control');
  const { supervisor, calls } = buildHarness({
    configDir,
    alive: new Set([DISCOVERABLE_PID]),
    table: [DISCOVERABLE_ROW],
    isDisabled: () => false,
  });
  try {
    const status = await supervisor.getStatus();
    assert.equal(status.running, true, 'the disabled run above must be the guard, not an undiscoverable fixture');
    assert.equal(status.pid, DISCOVERABLE_PID);
    assert.equal(status.pidSource, 'discovered');
    assert.equal(calls.listPidsWithPpid, 1, 'discovery genuinely needs the table');
    assert.ok(calls.findListeningPidsByExactCommand >= 1, 'and probes lsof for the title candidates');
  } finally {
    supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('disabled AFTER adoption: killAll still takes a fresh table read and signals the adopted daemon', async () => {
  const configDir = makeConfigDir('disabled-after-adoption');
  writePidFile(configDir, DISCOVERABLE_PID);
  let disabled = false;
  const { supervisor, calls } = buildHarness({
    configDir,
    alive: new Set([DISCOVERABLE_PID]),
    table: [DISCOVERABLE_ROW],
    isDisabled: () => disabled,
  });
  try {
    const adopted = await supervisor.getStatus();
    assert.equal(adopted.running, true);
    assert.equal(adopted.pid, DISCOVERABLE_PID);
    assert.equal(adopted.pidSource, 'pid_file', 'the daemon was adopted while the supervisor was enabled');

    disabled = true; // the setting flips AFTER a daemon was adopted
    await supervisor.killAll(0);

    assert.equal(
      calls.listPidsWithPpid, 1,
      'killAll must still take its own fresh whole-table read before signalling an owned daemon',
    );
    assert.deepEqual(
      calls.kill.filter(([, signal]) => signal !== 0),
      [[DISCOVERABLE_PID, 'SIGTERM'], [DISCOVERABLE_PID, 'SIGKILL']],
      'the adopted daemon is still signalled — the disabled guard covers only a supervisor that owns nothing',
    );
  } finally {
    supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
