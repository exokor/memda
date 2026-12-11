'use strict';

// The Memda supervisor must have ONE lifecycle owner.
//
// The incident: a fleet-apply apiRestart spawned a Memda while bootStart was
// still awaiting its adoption verdict; bootStart's pre-spawn killAll() then SIGTERM'd the other
// caller's tracked child, whose exit handler read that deliberate kill as `external_signal` and
// armed a 5 s restart timer — which later spawned a THIRD daemon and moved `child` off the live one
// (repeated respawns while the daemon served its API port).
//
// Every process op below is an injected FAKE. No real process is spawned, no real port is bound
// (memdaPort is an idle port nothing listens on — never 3456/3457), and the production code this
// exercises arms no timer of its own: the only real timers are killAll()'s own liveness polls.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');
const { withLifecycleQueue } = require('../lib/memda-lifecycle-queue');

const IDLE_PORT = 49881; // nothing listens here
const DAEMON_PID = 4242; // the daemon the supervised CTM finds already running
const DISK_BUILD = 'a'.repeat(64);
const DAEMON_BUILD = 'b'.repeat(64); // != DISK_BUILD, so bootStart's adoption verdict is 'restart'

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-lifecycle-race-${label}-`));
}

function fakeResponse() {
  return { statusCode: null, writeHead(code) { this.statusCode = code; }, end() {} };
}

// A fake process table: `live` is both the pid set kill(pid, 0) answers for and the set of rows
// listPidsWithPpid() reports (as this instance's own Memda children, reparented to init).
function buildHarness({ configDir, probe }) {
  const calls = { kill: [], spawns: [] };
  const live = new Set();
  const children = new Map();
  const rowsFor = (pids) => [...pids].map((pid) => ({ pid, ppid: 1, command: 'Memda' }));
  let nextPid = 61000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0, // no readiness monitor: this file drives every transition itself
    mcpReadyTimeoutMs: 0,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    liveDataDirPath: path.join(configDir, 'live-data'),
    orphanReapEnabled: () => false, // the pre-spawn reap must not touch the injected table
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    mcpReadyProbe: async () => ({ ok: true }),
    checkForegroundLedger: probe,
    computeLocalBuildHash: async () => DISK_BUILD,
    bootAdoptionSleep: async () => {},
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        calls.kill.push([pid, signal]);
        if (signal === 0 || signal === undefined) {
          if (live.has(pid)) return;
          throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
        }
        live.delete(pid);
        // A real SIGTERM'd child dies and reports it asynchronously; emitting here (before
        // killAll()'s liveness poll) is exactly the window the incident's exit handler saw.
        const child = children.get(pid);
        if (child) child.emit('exit', null, signal);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return rowsFor(live); },
      async listPidRow(pid) { return rowsFor(live).filter((row) => row.pid === pid); },
      async getProcessUptime() { return 5; },
    },
    spawnProcess() {
      const pid = nextPid;
      nextPid += 1;
      const child = new EventEmitter();
      child.pid = pid;
      child.unref = () => {};
      live.add(pid);
      children.set(pid, child);
      calls.spawns.push(pid);
      return child;
    },
  });
  return { supervisor, calls, children, live };
}

function withQuietLogs(fn) {
  return async () => {
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    console.log = () => {};
    console.error = () => {};
    console.warn = () => {};
    try {
      await fn();
    } finally {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    }
  };
}

test('the queue serializes different operations, merges a repeated one, and survives a rejection', withQuietLogs(async () => {
  const trace = [];
  let releaseBoot;
  let releaseQuiet;
  const bootGate = new Promise((resolve) => { releaseBoot = resolve; });
  const quietGate = new Promise((resolve) => { releaseQuiet = resolve; });
  const supervisor = withLifecycleQueue({
    async bootStart() { trace.push('boot:enter'); await bootGate; trace.push('boot:exit'); },
    async apiRestart() { trace.push('restart:enter'); trace.push('restart:exit'); },
    async restartQuiet() { trace.push('quiet:enter'); await quietGate; trace.push('quiet:exit'); },
    async apiStart() { throw new Error('boom'); },
    async apiStop() { trace.push('stop:enter'); trace.push('stop:exit'); },
    untouched: 'kept',
  });

  // Two DIFFERENT operations started together never interleave: the restart waits for the boot.
  const boot = supervisor.bootStart();
  const restart = supervisor.apiRestart();
  await waitFor(() => trace.includes('boot:enter'), { label: 'boot entered' });
  assert.deepEqual(trace, ['boot:enter'], 'the restart must not start while the boot is in flight');
  releaseBoot();
  await Promise.all([boot, restart]);
  assert.deepEqual(trace, ['boot:enter', 'boot:exit', 'restart:enter', 'restart:exit']);

  // A repeated operation MERGES into the in-flight job (both callers inside one queue turn — what
  // apiRestart's own single-flight needs to answer a double-click with one kill/spawn), and a later
  // operation still waits for that whole job.
  trace.length = 0;
  const quietA = supervisor.restartQuiet();
  const quietB = supervisor.restartQuiet();
  const stop = supervisor.apiStop();
  await waitFor(() => trace.filter((line) => line === 'quiet:enter').length === 2, { label: 'both merged callers entered' });
  assert.deepEqual(trace, ['quiet:enter', 'quiet:enter'], 'the repeated call joins the in-flight job');
  releaseQuiet();
  await Promise.all([quietA, quietB, stop]);
  assert.deepEqual(trace, ['quiet:enter', 'quiet:enter', 'quiet:exit', 'quiet:exit', 'stop:enter', 'stop:exit']);

  // A rejection reaches its own caller without poisoning the queue for the next one.
  trace.length = 0;
  await assert.rejects(supervisor.apiStart(), /boom/);
  await supervisor.apiStop();
  assert.deepEqual(trace, ['stop:enter', 'stop:exit']);
  assert.equal(supervisor.untouched, 'kept', 'every other property passes through untouched');
}));

test('a boot start and a concurrent api restart end with exactly one live, tracked child', withQuietLogs(async () => {
  const configDir = makeConfigDir('boot-restart-race');
  fs.writeFileSync(path.join(configDir, 'memda.pid'), `${DAEMON_PID}\n`);
  let probes = 0;
  const adoptionGate = deferred();
  const h = buildHarness({
    configDir,
    // Boot finds a daemon whose build differs from disk: verdict 'restart' — kill it, then spawn.
    probe: async () => {
      probes += 1;
      await adoptionGate.promise;
      return { ok: true, code: { buildHash: DAEMON_BUILD } };
    },
  });
  h.live.add(DAEMON_PID);
  try {
    const bootP = h.supervisor.bootStart();
    await waitFor(() => probes === 1, { label: 'boot adoption probe' });

    // The concurrent caller is fleet-apply's restart API. On the pre-change code it runs its whole
    // kill+spawn sequence while bootStart is parked here.
    const restartP = h.supervisor.apiRestart({}, fakeResponse());
    adoptionGate.resolve();
    await Promise.all([bootP, restartP]);

    const aliveSpawns = h.calls.spawns.filter((pid) => h.live.has(pid));
    // Both callers did run and spawn (the queue serialized them; it did not drop one), and only the
    // last one's child is left alive.
    assert.equal(h.calls.spawns.length, 2, `both lifecycle callers spawned (spawns ${JSON.stringify(h.calls.spawns)})`);
    assert.equal(
      aliveSpawns.length, 1,
      `exactly one spawned Memda may be alive (spawns ${JSON.stringify(h.calls.spawns)}, alive ${JSON.stringify(aliveSpawns)})`,
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.pidSource, 'child', 'the survivor is the supervisor-tracked child, not a stray daemon');
    assert.equal(status.pid, aliveSpawns[0], 'childPid is the surviving child');
    assert.equal(status.mcpMonitor.next_restart_at, null, 'no restart may stay armed while a child is alive');
    assert.equal(status.mcpMonitor.crash_streak, 0, 'a serialized restart is not a crash loop');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a pid killAll signalled never schedules a restart, but a later genuine crash still does', withQuietLogs(async () => {
  const configDir = makeConfigDir('killall-crash');
  const h = buildHarness({ configDir, probe: async () => ({ ok: false, code: 'test_no_daemon' }) });
  try {
    const killedPid = h.supervisor.spawnMemda('test');
    await h.supervisor.killAll(100); // the supervisor's own pre-spawn cleanup kill

    // getStatus() awaits any in-flight failure pipeline, so this reading is the settled one.
    const afterKill = await h.supervisor.getStatus();
    assert.equal(afterKill.mcpMonitor.next_restart_at, null, 'a supervisor-initiated kill is deliberate: no restart');
    assert.equal(afterKill.mcpMonitor.restart_backoff_ms, null, 'and no backoff is armed for it');
    assert.equal(afterKill.mcpMonitor.crash_streak, 0, 'a supervisor-initiated kill is not a crash');

    // ...and the next child's own unexpected exit is still a crash with the ordinary backoff.
    const crashedPid = h.supervisor.spawnMemda('test');
    assert.notEqual(crashedPid, killedPid);
    h.children.get(crashedPid).emit('exit', 1, null);
    await waitFor(
      async () => (await h.supervisor.getStatus()).mcpMonitor.next_restart_at !== null,
      { label: 'crash restart armed' },
    );
    const afterCrash = await h.supervisor.getStatus();
    assert.equal(afterCrash.mcpMonitor.crash_streak, 1, 'the later genuine crash still counts on the streak');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a spawn with a pending restart retires it (next_restart_at null)', withQuietLogs(async () => {
  const configDir = makeConfigDir('spawn-retires-restart');
  const h = buildHarness({ configDir, probe: async () => ({ ok: false, code: 'test_no_daemon' }) });
  try {
    const crashedPid = h.supervisor.spawnMemda('test');
    h.children.get(crashedPid).emit('exit', 1, null);
    await waitFor(
      async () => (await h.supervisor.getStatus()).mcpMonitor.next_restart_at !== null,
      { label: 'crash restart armed' },
    );

    const spawnedPid = h.supervisor.spawnMemda('manual');
    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'the spawn must clear the armed restart');
    assert.equal(status.mcpMonitor.restart_backoff_ms, null, 'and its backoff reading with it');
    assert.equal(status.pid, spawnedPid, 'the new child is the tracked one');
    // The armed restart and its timer handle are retired by the same clearRestartTimer() call, so
    // the status contract above is the observable form of "the pending timer is gone".
    assert.deepEqual(h.calls.spawns, [crashedPid, spawnedPid], 'nothing else was spawned');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));
