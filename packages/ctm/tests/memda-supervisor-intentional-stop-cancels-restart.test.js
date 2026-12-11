'use strict';

// Pin — the ORDER of two events that both look like "Memda went away":
//
//   1. an EXTERNAL SIGTERM reaches the child FIRST (a process-group signal, a
//      plain `kill -TERM`, a box-level shutdown). handleChildFailure() classifies
//      that exit `external_signal` (lib/memda-exit-classifier.js) — deliberately
//      never a crash — and schedules a restart at the base delay
//      (scheduleRestart(restartBackoffBaseMs, 'external_signal')).
//   2. CTM's own intentional stop path runs SECOND (stopForProcessExit /
//      apiStop / apiRestart's runRestart). Each of those sets
//      intentionallyStopped = true and calls clearRestartTimer() — and it is
//      that ORDER which is the contract this file pins: a restart the external
//      signal already scheduled must never survive an intentional stop.
//
// Nothing else pins it. Setting `intentionallyStopped` at exit time would make
// handleChildFailure() return before it schedules anything, so the ONLY way to
// reach the state under test is signal-first, stop-second — exactly the real
// race (a process-group SIGTERM arriving before CTM's own shutdown). Each case
// therefore asserts, in this order:
//   (a) the exit really was classified external_signal and DID schedule a
//       restart (restart_backoff_ms / next_restart_at / the externalStops ring),
//   (b) the stop path cleared that pending timer,
//   (c) ticking the fake clock past the scheduled delay spawns nothing.
// (c) is the invariant. The fake-clock tick is the causal barrier, never a
// sleep (tools/test-timing-lint.js TM-1).
//
// Everything is injected: a fake EventEmitter child, fake processOps (no real
// ps table, no real signal), a synchronous native-deps stub and mock timers.
// No real Memda is started and no port is bound — the supervisor's own port
// probe fails fast against IDLE_PORT, which nothing listens on (never 3456/3457).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

// Nothing listens here; waitForPortFree()'s connect() therefore errors out
// immediately instead of polling. Never the live primary's 3456/3457.
const IDLE_PORT = 49961;
const BASE_DELAY_MS = 5000;

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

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
      if (this.onEnd) this.onEnd();
    },
    json() {
      return JSON.parse(this.body || '{}');
    },
  };
}

// Counting harness: every spawn goes through spawnProcess, so `spawnCount` is
// the number of Memda processes this supervisor lifetime actually started.
function buildHarness({ configDir }) {
  const state = { alive: new Set(), children: [], spawnCount: 0, nextPid: 41000 };
  const supervisor = createMemdaSupervisor({
    ctmDir: path.join(__dirname, '..'),
    configDir,
    memdaPort: IDLE_PORT,
    instanceTag: 'intentional-stop-test',
    restartBackoffBaseMs: BASE_DELAY_MS,
    // No monitor tick: this file is about the exit/stop handshake only.
    mcpMonitorIntervalMs: 0,
    // Success on the first attempt, so waitForMcpReady never needs a retry
    // sleep (which a mocked clock would otherwise swallow).
    mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
    // execFile-based checks would rely on the global setTimeout this file
    // mocks — the stub keeps them synchronous.
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: 4100,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) {
          if (!state.alive.has(pid)) throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
          return;
        }
        if (signal === 'SIGTERM' || signal === 'SIGKILL') state.alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
    },
    spawnProcess() {
      const pid = state.nextPid++;
      state.alive.add(pid);
      state.spawnCount += 1;
      state.children.push(fakeChild(pid));
      return state.children[state.children.length - 1];
    },
  });
  return { supervisor, state };
}

// The race under test: an EXTERNAL SIGTERM kills the child first, so the exit
// handler classifies it external_signal and schedules the base-delay restart
// BEFORE any intentional stop path runs.
async function exitByExternalSigterm(h) {
  h.supervisor.spawnMemda('unit-intentional-stop');
  assert.equal(h.state.spawnCount, 1, 'exactly one boot spawn');
  const child = h.state.children[0];
  h.state.alive.delete(child.pid);
  child.emit('exit', null, 'SIGTERM');

  const status = await h.supervisor.getStatus();
  assert.equal(status.externalStops.windowCount30m, 1, 'the exit was classified external_signal, not a crash');
  assert.equal(status.mcpMonitor.crash_streak, 0, 'an external signal is never a crash');
  assert.equal(status.mcpMonitor.restart_backoff_ms, BASE_DELAY_MS, 'the external signal scheduled the base-delay restart');
  assert.ok(status.mcpMonitor.next_restart_at, 'the external signal left a restart timer pending');
}

// (c) shared tail: advance the fake clock past the delay the external signal
// scheduled and prove nothing spawned from it.
function assertNoRestartFired(t, h, expectedSpawns) {
  t.mock.timers.tick(BASE_DELAY_MS + 1);
  assert.equal(
    h.state.spawnCount,
    expectedSpawns,
    'no restart may fire past the scheduled delay once the stop was intentional',
  );
}

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-intentional-stop-${label}-`));
}

test('stopForProcessExit() cancels an already-scheduled external-signal restart', async (t) => {
  const configDir = makeConfigDir('process-exit');
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = buildHarness({ configDir });

    await exitByExternalSigterm(h);

    await h.supervisor.stopForProcessExit('intentional-stop');
    assert.equal(h.supervisor.isIntentionallyStopped(), true);
    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'the intentional stop cleared the pending restart timer');
    assert.equal(status.mcpMonitor.restart_backoff_ms, null);

    assertNoRestartFired(t, h, 1);
    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStop() cancels an already-scheduled external-signal restart', async (t) => {
  const configDir = makeConfigDir('api-stop');
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = buildHarness({ configDir });

    await exitByExternalSigterm(h);

    // apiStop() is fire-and-forget (no returned promise); its response is
    // written off the tail of its own killAll(), which is real socket I/O —
    // awaiting that completion is a causal barrier, not a sleep.
    const res = fakeResponse();
    const stopped = new Promise((resolve) => { res.onEnd = resolve; });
    h.supervisor.apiStop(null, res);
    await stopped;
    assert.equal(res.statusCode, 200);
    assert.equal(h.supervisor.isIntentionallyStopped(), true);

    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'apiStop must cancel the pending restart timer');
    assert.equal(status.mcpMonitor.restart_backoff_ms, null);

    assertNoRestartFired(t, h, 1);
    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiRestart() (runRestart) cancels an already-scheduled external-signal restart', async (t) => {
  const configDir = makeConfigDir('api-restart');
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = buildHarness({ configDir });

    await exitByExternalSigterm(h);

    // runRestart() clears the pending timer, then spawns its OWN replacement
    // child and clears intentionallyStopped — so a stale timer that survived
    // would fire into a supervisor that is no longer stopped and spawn a
    // SECOND, unrequested child.
    const res = fakeResponse();
    await h.supervisor.apiRestart(null, res);
    assert.equal(res.statusCode, 200);
    assert.equal(h.state.spawnCount, 2, 'the restart spawned exactly its own one replacement child');

    const status = await h.supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'apiRestart must cancel the pending restart timer');

    assertNoRestartFired(t, h, 2);
    t.mock.timers.reset();
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
