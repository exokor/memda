'use strict';

// The duplicate-instance (exit-code 98) lifecycle decision.
//
// Exit code 98 is EADDRINUSE: packages/agent/agent.js maps it from the port bind failing, i.e. "another
// Memda already holds :3457". Feeding that into the crash backoff produces a respawn storm (many
// code-98 respawns while a healthy daemon already served the port). A healthy
// daemon that proves it runs the disk tree must be ADOPTED instead — the same adopted-daemon
// mechanism bootStart() uses — and only an unhealthy/stale/unreported daemon may keep the backoff.
//
// The decision is pure over its two seams (unit tests below). The supervisor-level tests drive the
// REAL handleChildFailure pipeline with injected fakes: no real process, no real port, no npm.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');
const { resolveDuplicateInstanceExit, DUPLICATE_INSTANCE_EXIT_CODE } = require('../lib/memda-duplicate-instance');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

const IDLE_PORT = 49882; // nothing listens here
const DISK_BUILD = 'a'.repeat(64);
const DAEMON_PID = 7001;

const neverCalled = (name) => async () => { throw new Error(`${name} must not be called`); };

// ---------------------------------------------------------------------------------------------
// The pure decision
// ---------------------------------------------------------------------------------------------

test('exit code 98 is the duplicate-instance code', () => {
  assert.equal(DUPLICATE_INSTANCE_EXIT_CODE, 98);
});

test('any other exit code is not a duplicate instance (nothing is probed)', async () => {
  for (const code of [0, 1, 75, 9, 76, null]) {
    const verdict = await resolveDuplicateInstanceExit({
      code,
      probeHealth: neverCalled('probeHealth'),
      computeLocalHash: neverCalled('computeLocalHash'),
    });
    assert.deepEqual(verdict, { action: 'crash', reason: 'not_duplicate' }, `code=${code}`);
  }
});

test('an unreachable or unhealthy daemon keeps the crash backoff', async () => {
  for (const health of [null, undefined, { ok: false, code: 'memda_unreachable' }]) {
    const verdict = await resolveDuplicateInstanceExit({
      code: 98,
      probeHealth: async () => health,
      computeLocalHash: neverCalled('computeLocalHash'),
    });
    assert.deepEqual(verdict, { action: 'crash', reason: 'unhealthy' }, `health=${JSON.stringify(health)}`);
  }
});

test('a probe that throws keeps the crash backoff', async () => {
  const verdict = await resolveDuplicateInstanceExit({
    code: 98,
    probeHealth: async () => { throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
    computeLocalHash: neverCalled('computeLocalHash'),
  });
  assert.deepEqual(verdict, { action: 'crash', reason: 'unhealthy' });
});

test('a healthy daemon with no pid to adopt keeps the crash backoff', async () => {
  const verdict = await resolveDuplicateInstanceExit({
    code: 98,
    probeHealth: async () => ({ ok: true }),
    computeLocalHash: neverCalled('computeLocalHash'),
  });
  assert.deepEqual(verdict, { action: 'crash', reason: 'no_pid' });
});

test('a daemon whose build differs from disk (or is unreported) keeps the crash backoff', async () => {
  const cases = [
    { name: 'different build', code: { buildHash: 'b'.repeat(64) } },
    { name: 'unreported build', code: {} },
    { name: 'non-string build', code: { buildHash: 42 } },
  ];
  for (const { name, code } of cases) {
    const verdict = await resolveDuplicateInstanceExit({
      code: 98,
      probeHealth: async () => ({ ok: true, pid: DAEMON_PID, code }),
      computeLocalHash: async () => DISK_BUILD,
    });
    assert.deepEqual(verdict, { action: 'crash', reason: 'build-changed' }, name);
  }
});

test('a healthy daemon running the disk tree is adopted', async () => {
  const verdict = await resolveDuplicateInstanceExit({
    code: 98,
    probeHealth: async () => ({ ok: true, pid: DAEMON_PID, code: { buildHash: DISK_BUILD } }),
    computeLocalHash: async () => DISK_BUILD,
  });
  assert.deepEqual(verdict, { action: 'adopt', pid: DAEMON_PID, build: DISK_BUILD });
});

// ---------------------------------------------------------------------------------------------
// The supervisor path: exit 98 -> adopt, everything else -> the existing backoff
// ---------------------------------------------------------------------------------------------

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-duplicate-instance-${label}-`));
}

function lifecycleRows(configDir) {
  try {
    return fs.readFileSync(path.join(configDir, 'lifecycle.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

// `probe` is the injected /healthz seam, exactly like the one bootStart() passes to
// resolveBootAdoption() — the shared /healthz probe carries the daemon's own pid;
// `listeningPids` answers the supervisor's unrelated lsof/ps discovery reads.
function buildHarness({ configDir, probe, listeningPids = () => [] }) {
  const calls = { kill: [], spawns: [] };
  const live = new Set();
  const children = new Map();
  let nextPid = 62000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0, // no readiness monitor: this file drives every transition itself
    mcpReadyTimeoutMs: 0,
    mcpReadyRetryMs: 25,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    liveDataDirPath: path.join(configDir, 'live-data'),
    orphanReapEnabled: () => false,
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
        const child = children.get(pid);
        if (child) child.emit('exit', null, signal);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return listeningPids(); },
      // Deliberately blind: adoption here must come from the discovery seam, never from getStatus()'s own
      // pid-file/discovery branch.
      async listPidsWithPpid() { return []; },
      async listPidRow() { return []; },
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
    const originals = { log: console.log, error: console.error, warn: console.warn };
    console.log = () => {};
    console.error = () => {};
    console.warn = () => {};
    try {
      await fn();
    } finally {
      console.log = originals.log;
      console.error = originals.error;
      console.warn = originals.warn;
    }
  };
}

test('a code-98 exit adopts the healthy same-build daemon instead of respawning', withQuietLogs(async () => {
  const configDir = makeConfigDir('adopt');
  const h = buildHarness({
    configDir,
    probe: async () => ({ ok: true, pid: DAEMON_PID, code: { buildHash: DISK_BUILD } }),
  });
  h.live.add(DAEMON_PID); // the daemon that owns the port is up
  try {
    const crashedPid = h.supervisor.spawnMemda('test');
    h.children.get(crashedPid).emit('exit', 98, null);

    await waitFor(
      () => lifecycleRows(configDir).some((row) => row.event === 'adopt' && row.trigger === 'duplicate_instance'),
      { label: 'duplicate_instance adopt row' },
    );

    const adoptRow = lifecycleRows(configDir).find((row) => row.event === 'adopt' && row.trigger === 'duplicate_instance');
    assert.equal(adoptRow.pid, DAEMON_PID);

    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.adopted_pid, DAEMON_PID, 'the port owner is the supervised daemon now');
    assert.equal(status.mcpMonitor.next_restart_at, null, 'a code-98 exit must not arm a restart');
    assert.equal(status.mcpMonitor.restart_backoff_ms, null);
    assert.equal(status.mcpMonitor.crash_streak, 0, 'a duplicate instance is not a crash');
    assert.equal(h.calls.spawns.length, 1, 'no respawn: the survivor is the daemon already on the port');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a code-98 exit against a daemon on another build keeps the crash backoff', withQuietLogs(async () => {
  const configDir = makeConfigDir('build-changed');
  const h = buildHarness({
    configDir,
    probe: async () => ({ ok: true, pid: DAEMON_PID, code: { buildHash: 'b'.repeat(64) } }),
  });
  h.live.add(DAEMON_PID);
  try {
    const crashedPid = h.supervisor.spawnMemda('test');
    h.children.get(crashedPid).emit('exit', 98, null);

    await waitFor(
      async () => (await h.supervisor.getStatus()).mcpMonitor.next_restart_at !== null,
      { label: 'crash backoff armed' },
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'an unproven daemon still counts as a crash');
    assert.equal(
      lifecycleRows(configDir).filter((row) => row.event === 'adopt').length, 0,
      'nothing was adopted',
    );
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a code-98 exit against an unreachable port keeps the crash backoff', withQuietLogs(async () => {
  const configDir = makeConfigDir('unreachable');
  const h = buildHarness({ configDir, probe: async () => ({ ok: false, code: 'memda_unreachable' }) });
  try {
    const crashedPid = h.supervisor.spawnMemda('test');
    h.children.get(crashedPid).emit('exit', 98, null);

    await waitFor(
      async () => (await h.supervisor.getStatus()).mcpMonitor.next_restart_at !== null,
      { label: 'crash backoff armed' },
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);
    assert.equal(status.mcpMonitor.adopted_pid, null, 'nothing to adopt when nothing answers on the port');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a healthy /healthz that reports no pid keeps the crash backoff (no lsof/ps guess)', withQuietLogs(async () => {
  const configDir = makeConfigDir('no-pid');
  // The shared probe carries /healthz's own pid; a daemon that omits it is not adoptable, even when
  // something else listens on the port.
  const h = buildHarness({
    configDir,
    probe: async () => ({ ok: true, pid: null, code: { buildHash: DISK_BUILD } }),
    listeningPids: () => [DAEMON_PID],
  });
  h.live.add(DAEMON_PID);
  try {
    const crashedPid = h.supervisor.spawnMemda('test');
    h.children.get(crashedPid).emit('exit', 98, null);

    await waitFor(
      async () => (await h.supervisor.getStatus()).mcpMonitor.next_restart_at !== null,
      { label: 'crash backoff armed' },
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.adopted_pid, null);
    assert.equal(lifecycleRows(configDir).some((row) => row.event === 'adopt' && row.trigger === 'duplicate_instance'), false);
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));
