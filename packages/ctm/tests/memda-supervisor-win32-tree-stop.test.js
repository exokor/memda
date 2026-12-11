'use strict';

// "on Windows, stopping the supervisor must stop the whole server tree".
//
// The failure this guards: `create-memda stop` exits 0 and frees the CTM port, but the Memda process
// CTM had spawned stays alive and orphaned, so a later install's own Memda cannot take its port.
// The supervisor logged two lines from this caller (lib/memda-supervisor.js, NOT tools/memda-supervise.js,
// which logs as `memda-supervise:`):
//   [memda] ps snapshot failed: ENOENT (0 bytes)                          <- listPidsWithPpid()
//   [memda] kill-authority: ps snapshot failed — signalling own child only <- collectManagedPids()
//
// Two platform facts decide this file:
//   * win32 has no `ps`, so the "ps snapshot" branch above is win32's NORMAL path, not a corner;
//   * `taskkill /T /F` can be REFUSED under a non-interactive logon — even for the kit's
//     OWN children — while `process.kill(pid)` still works. A refused
//     taskkill that is reported as "signalled" is how Memda outlives the CTM that owned it.
//
// Everything here is injected: a fake child EventEmitter, a fake processOps (platform 'win32' or
// 'linux', no real ps, no signal), the platform seam's injected command runner (`run`) and a fake
// spawn. No real `taskkill`, no real `ps`, no real process is signalled and no port is bound — the
// only port named is IDLE_PORT, which nothing listens on (never 3456/3457).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');
const { killTree, treeStopTargets } = require('@memda/shared/platform/process-tree');

// Made-up pids. CTM's own supervisor pid, the Memda daemon CTM spawned, the
// worker below that daemon, and a same-title process that is NOT ours (ppid 5) and must be skipped.
const MY_PID = 4100;
const DAEMON_PID = 113524;
const WORKER_PID = 113700;
const FOREIGN_PID = 99001;
const IDLE_PORT = 49963;

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

// The CIM inventory shape (`Get-CimInstance Win32_Process | Select-Object … | ConvertTo-Json`),
// as proc-info.parseCimOutput reads it: the daemon, one worker below it, and an unrelated process.
const CIM_ROWS = JSON.stringify([
  { ProcessId: DAEMON_PID, ParentProcessId: MY_PID, Start: 1, ExecutablePath: 'node.exe', CommandLine: 'node agent.js' },
  { ProcessId: WORKER_PID, ParentProcessId: DAEMON_PID, Start: 2, ExecutablePath: 'node.exe', CommandLine: 'node worker.js' },
  { ProcessId: 4242, ParentProcessId: 1, Start: 3, ExecutablePath: 'other.exe', CommandLine: 'other' },
]);

// The seam's one system-call shape. Records every invocation; `refuse` makes taskkill fail the way
// win32 can refuse it (non-zero exit, "ERROR: Access denied") while the inventory still answers.
function fakeRunner(calls, { refuse = false } = {}) {
  return async (file, args, options) => {
    calls.push({ file, args, options });
    if (refuse) throw Object.assign(new Error('ERROR: Access denied'), { code: 1 });
    return { stdout: CIM_ROWS, stderr: '' };
  };
}

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-r17-${label}-`));
}

// The win32 stop is a TREE stop on the child's pid, and `/F` rides the caller's
// escalation step rather than the first, graceful one.
test('win32 stop asks taskkill for the child pid with /T — /F only on the escalation step', async () => {
  const calls = [];
  const run = fakeRunner(calls);

  const graceful = await killTree(DAEMON_PID, { platform: 'win32', run, force: false });
  assert.deepEqual(
    calls.map((call) => [call.file, call.args]),
    [['taskkill.exe', ['/PID', String(DAEMON_PID), '/T']]],
    'the graceful step is taskkill /T on the child pid, with no /F yet',
  );
  assert.equal(graceful.ok, true);
  assert.equal(graceful.forced, false, 'a graceful tree stop is not reported as forced');

  const forced = await killTree(DAEMON_PID, { platform: 'win32', run, force: true });
  assert.deepEqual(calls[1].args, ['/PID', String(DAEMON_PID), '/T', '/F'], '/F arrives only on the escalation step');
  assert.equal(forced.ok, true);
  assert.equal(forced.forced, true);
});

// The pid set a stop must reach is the child AND everything below it, so each level
// is stopped directly instead of depending on taskkill's own /T walk.
test('the win32 tree-stop target set is the child plus its descendants, never only the child', async () => {
  const calls = [];
  const targets = await treeStopTargets([DAEMON_PID], { platform: 'win32', run: fakeRunner(calls) });
  assert.deepEqual(targets.slice().sort((a, b) => a - b), [DAEMON_PID, WORKER_PID], 'the daemon and its worker, not the daemon alone');
  assert.ok(!targets.includes(4242), 'an unrelated process is not a descendant of the child');
});

// A REFUSED taskkill is not a stopped process. The pid is still stopped, and the
// result says the tree stop fell back to a direct terminate.
test('a refused taskkill still stops the pid, and reports the direct terminate', async () => {
  const terminated = [];
  const result = await killTree(DAEMON_PID, {
    platform: 'win32',
    run: fakeRunner([], { refuse: true }),
    force: false,
    terminate: (pid, signal) => { terminated.push([pid, signal]); },
  });
  assert.deepEqual(terminated, [[DAEMON_PID, 'SIGTERM']], 'the refused pid is terminated directly, with the caller\'s signal');
  assert.equal(result.ok, true);
  assert.equal(result.method, 'pid', 'the result names the mechanism that actually stopped it');
});

// The supervisor harness: child spawned through the injected spawn, ps unusable, everything recorded.
// `killThrows` models a stop that FAILED (the seam threw), so 's report-not-swallow path is
// reachable; the pid still leaves `alive`, so the caller's wait loop is not slowed down by it.
function buildWin32Harness({ configDir, refusal = true, killThrows = false }) {
  const state = {
    alive: new Set([DAEMON_PID, WORKER_PID]),
    calls: { killTree: [], treeStopTargets: [], requestShutdown: [], listPidsWithPpid: 0 },
  };
  const supervisor = createMemdaSupervisor({
    ctmDir: path.join(__dirname, '..'),
    configDir,
    memdaPort: IDLE_PORT,
    instanceTag: 'r17-pin',
    isDisabled: () => false,
    // No monitor tick: this file is about the stop handshake only.
    mcpMonitorIntervalMs: 0,
    mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: MY_PID,
      platform: 'win32',
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) {
          if (!state.alive.has(pid)) throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
          return;
        }
        state.alive.delete(pid);
      },
      killTree(pid, options) {
        state.calls.killTree.push([pid, options]);
        // Either taskkill /T stopped it or, when taskkill is refused, the seam's direct terminate
        // did — the contract this caller depends on is "the pid is gone".
        state.alive.delete(pid);
        if (killThrows) throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
        return { ok: true, method: refusal ? 'pid' : 'taskkill', forced: options.force };
      },
      treeStopTargets(roots, options) {
        state.calls.treeStopTargets.push([roots, options]);
        return Promise.resolve([...roots, WORKER_PID]);
      },
      requestShutdown(child, options) {
        state.calls.requestShutdown.push([child && child.pid, options]);
        return true;
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      // win32: the whole-table `ps -axo` read cannot run at all.
      async listPidsWithPpid() { state.calls.listPidsWithPpid += 1; return null; },
    },
    spawnProcess() { return fakeChild(DAEMON_PID); },
  });
  return { supervisor, state };
}

// With no `ps` at all — win32's normal path — the stop reaches the child AND the
// tree below it, and it is the graceful step that goes first.
test('on win32 with no ps, the stop signals the whole tree below the child, not only the child', async () => {
  const configDir = makeConfigDir('win32-tree');
  try {
    const h = buildWin32Harness({ configDir });
    h.supervisor.spawnMemda('r17-pin');
    await h.supervisor.stopForProcessExit('r17-pin');

    assert.equal(h.state.calls.listPidsWithPpid > 0, true, 'the ps snapshot was attempted (and is what failed on win32)');
    assert.deepEqual(h.state.calls.treeStopTargets, [[[DAEMON_PID], { platform: 'win32' }]], 'the seam is asked for the tree below the child the supervisor owns');

    const stopped = h.state.calls.killTree.map(([pid]) => pid);
    assert.ok(stopped.includes(DAEMON_PID), 'the Memda daemon CTM spawned is stopped');
    assert.ok(stopped.includes(WORKER_PID), 'the worker below it is stopped too — not only the child');

    const first = h.state.calls.killTree.find(([pid]) => pid === DAEMON_PID);
    assert.equal(first[1].signal, 'SIGTERM');
    assert.equal(first[1].platform, 'win32');
    assert.equal(first[1].force, false, 'the first step is graceful — taskkill /T, no /F');
    assert.ok(
      h.state.calls.killTree.filter(([, options]) => options.force === false).length >= 2,
      'the graceful pass covers the whole set (daemon and worker), not the daemon alone',
    );

    assert.deepEqual(h.state.calls.requestShutdown, [[DAEMON_PID, { platform: 'win32' }]], 'Memda is asked to stop over the fork IPC first');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// POSIX is untouched — the same ps snapshot, the same pids, the same SIGTERM-then-SIGKILL
// ladder, and no win32-only enumeration anywhere near it.
test('on POSIX the ps snapshot still decides the stop, exactly as today', async () => {
  const configDir = makeConfigDir('posix');
  try {
    const rows = [
      { pid: DAEMON_PID, ppid: MY_PID, command: 'Memda r17-pin' },
      { pid: WORKER_PID, ppid: MY_PID, command: 'memda-r17-pin' },
      { pid: FOREIGN_PID, ppid: 5, command: 'Memda r17-pin' }, // same title, somebody else's instance
    ];
    const state = { alive: new Set([DAEMON_PID, WORKER_PID, FOREIGN_PID]), calls: { signals: [], treeStopTargets: [], listPidsWithPpid: 0 } };
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: IDLE_PORT,
      instanceTag: 'r17-pin',
      isDisabled: () => false,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      processOps: {
        pid: MY_PID,
        platform: 'linux',
        kill(pid, signal) {
          if (signal === 0 || signal === undefined) {
            if (!state.alive.has(pid)) throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
            return;
          }
          state.calls.signals.push([pid, signal]);
          state.alive.delete(pid);
        },
        // The POSIX path never reaches these two: killTreeSeam uses the group-capable signal first.
        killTree() { throw new Error('POSIX must not route the stop through the win32 tree seam'); },
        treeStopTargets(roots, options) {
          state.calls.treeStopTargets.push([roots, options]);
          return Promise.resolve(roots);
        },
        requestShutdown() { throw new Error('the POSIX path must not reach the win32 IPC request'); },
        async findPidsByExactCommand() { return []; },
        async findListeningPidsByExactCommand() { return []; },
        async listPidsWithPpid() { state.calls.listPidsWithPpid += 1; return rows; },
      },
      spawnProcess() { return fakeChild(DAEMON_PID); },
    });

    supervisor.spawnMemda('r17-pin');
    await supervisor.stopForProcessExit('r17-pin');

    assert.equal(state.calls.listPidsWithPpid > 0, true, 'POSIX still reads the ps snapshot');
    assert.deepEqual(
      state.calls.signals,
      [[DAEMON_PID, 'SIGTERM'], [WORKER_PID, 'SIGTERM']],
      'exactly the owned rows of the ps snapshot are signalled — same set, same SIGTERM, as before this change',
    );
    assert.ok(!state.calls.signals.some(([pid]) => pid === FOREIGN_PID), 'a same-title process that is not ours is never signalled');
    assert.deepEqual(state.calls.treeStopTargets, [], 'the ps snapshot path never consults the win32 tree enumeration');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// Second half: with no ps on POSIX either, the fallback still collapses to the child it already
// owns and enumerates nothing extra (the seam hands the roots straight back off win32).
test('on POSIX with a failed ps snapshot the managed set is still just the child', async () => {
  const configDir = makeConfigDir('posix-no-ps');
  try {
    const state = { alive: new Set([DAEMON_PID, WORKER_PID]), calls: { signals: [], treeStopTargets: [] } };
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: IDLE_PORT,
      instanceTag: 'r17-pin',
      isDisabled: () => false,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      processOps: {
        pid: MY_PID,
        platform: 'linux',
        kill(pid, signal) {
          if (signal === 0 || signal === undefined) {
            if (!state.alive.has(pid)) throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
            return;
          }
          state.calls.signals.push([pid, signal]);
          state.alive.delete(pid);
        },
        killTree() { throw new Error('POSIX must not route the stop through the win32 tree seam'); },
        treeStopTargets(roots) {
          state.calls.treeStopTargets.push(roots);
          return Promise.resolve(roots);
        },
        async findPidsByExactCommand() { return []; },
        async findListeningPidsByExactCommand() { return []; },
        async listPidsWithPpid() { return null; },
      },
      spawnProcess() { return fakeChild(DAEMON_PID); },
    });

    supervisor.spawnMemda('r17-pin');
    await supervisor.stopForProcessExit('r17-pin');

    assert.deepEqual(state.calls.signals, [[DAEMON_PID, 'SIGTERM']], 'POSIX keeps today\'s child-only fallback');
    assert.deepEqual(state.calls.treeStopTargets, [[DAEMON_PID]], 'the seam is handed the roots and adds no descendant on POSIX');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// A stop was INVISIBLE — `killTreeSeam`'s result was discarded in an
// empty `try { … } catch {}`, so nothing named the method that stopped a pid (`method:'pid'` when
// taskkill was refused, the win32 norm) and a failed stop vanished. One line per pid
// per step now, and the catch REPORTS instead of swallowing.
test('every stop logs its method and pid, and a failed stop is reported rather than swallowed', async () => {
  const configDir = makeConfigDir('g20');
  const savedLog = console.log;
  const savedWarn = console.warn;
  try {
    // (a) A REFUSED taskkill: the seam stops the pid directly, and the line says so.
    const logged = [];
    console.log = (...args) => logged.push(args.join(' '));
    console.warn = (...args) => logged.push(args.join(' '));
    const refused = buildWin32Harness({ configDir, refusal: true });
    refused.supervisor.spawnMemda('r17-pin');
    await refused.supervisor.stopForProcessExit('r17-pin');

    const stops = logged.filter((line) => line.includes('killAll SIGTERM'));
    assert.ok(stops.some((line) => line.includes(`pid=${DAEMON_PID}`) && line.includes('method=pid')),
      `the daemon's stop names the refusing-taskkill method and its pid: ${JSON.stringify(logged)}`);
    assert.ok(stops.some((line) => line.includes(`pid=${WORKER_PID}`)), JSON.stringify(logged));
    assert.equal(stops.length, refused.state.calls.killTree.length,
      'one line per seam call — the method is never inferred for an unlogged stop');
    for (const line of stops) assert.match(line, /method=\S+/, line);

    // (b) A taskkill that was NOT refused names `taskkill`, so the two mechanisms are distinguishable.
    const accepted = [];
    console.log = (...args) => accepted.push(args.join(' '));
    console.warn = (...args) => accepted.push(args.join(' '));
    const ok = buildWin32Harness({ configDir, refusal: false });
    ok.supervisor.spawnMemda('r17-pin');
    await ok.supervisor.stopForProcessExit('r17-pin');
    assert.ok(accepted.some((line) => line.includes(`pid=${DAEMON_PID}`) && line.includes('method=taskkill')),
      JSON.stringify(accepted));

    // (c) REPORT, never silence: a stop that THREW is logged with its errno class.
    const failures = [];
    console.log = (...args) => failures.push(args.join(' '));
    console.warn = (...args) => failures.push(args.join(' '));
    const throwing = buildWin32Harness({ configDir, refusal: true, killThrows: true });
    throwing.supervisor.spawnMemda('r17-pin');
    await throwing.supervisor.stopForProcessExit('r17-pin');
    assert.ok(failures.some((line) => line.includes(`killAll SIGTERM pid=${DAEMON_PID} failed: ESRCH`)),
      `the failed stop is reported: ${JSON.stringify(failures)}`);
  } finally {
    console.log = savedLog;
    console.warn = savedWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
