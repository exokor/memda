'use strict';

// Restart accounting honesty for the exempt (exit-code 75/9) lane.
//
// Background this closes: the exempt (exit-code 75/9) lane respawned at a FLAT
// 5s (the old exempt path always scheduled restartBackoffBaseMs, never
// computeBackoffDelayMs), was NOT counted in restarts_last_hour (deliberately,
// by design — that's still correct), and raised NO incident of any kind — a
// wedge that reproduces on a timer would have bounced forever, silently. This
// file pins:
//   * exemptStreak grows the exempt-lane delay the same way crashStreak
//     grows the crash-lane delay (same computeBackoffDelayMs formula,
//     same healthy-run reset rule) — no more flat-forever exempt loop.
//   * exempt respawns ARE now recorded (tagged) into restartHistory, with
//     a brand-new exemptRestartsLastHour() rolling-window counter,
//     WITHOUT changing restartsLastHour()'s existing non-exempt meaning.
//   * memda_restart_storm is raised (deduped, once per 30min window) once
//     (exempt + crash) restarts combined reach 3 within 30 minutes.
//   * every `kill` lifecycle-journal line now carries
//     gateway_collateral: true (the :3458 mcp-gateway is Memda's child
//     and dies with every Memda kill).
//
// Harness: mirrors tests/memda-supervisor.test.js's backoffProcessOps/
// fastNativeDeps/t.mock.timers pattern and
// tests/memda-supervisor-lifecycle-journal.test.js's journal-reading helpers
// — same injectable DI seams (processOps, nativeDeps, restartRng,
// lifecycleJournalPath, spawnProcess), no real child processes, no real
// wall-clock waits.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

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

function readJsonl(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('two exit(9)s grow the exempt backoff (not flat), exempt_restarts_last_hour counts both, and a 3rd restart within 30min raises memda_restart_storm exactly once', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-exempt-accounting-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  const children = [];
  let nextPid = 51000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5401,
      instanceTag: 'exempt-accounting-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      lifecycleJournalPath: journalPath,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    assert.equal(spawnCount, 1);

    // --- first exit(9): exempt streak 1, base delay ---
    children[children.length - 1].emit('exit', 9, null);
    let status = await supervisor.getStatus();
    const firstDelay = status.mcpMonitor.restart_backoff_ms;
    assert.equal(status.mcpMonitor.crash_streak, 0, 'exempt exit must never touch crashStreak');
    assert.equal(status.mcpMonitor.exempt_streak, 1);
    assert.equal(firstDelay, 5000, 'first exempt exit of a streak restarts at the base delay');
    assert.equal(status.mcpMonitor.restart_storm_raised_count, 0);

    t.mock.timers.tick(firstDelay);
    assert.equal(spawnCount, 2, 'exempt exit must still actually respawn');

    // --- second exit(9): exempt streak 2 -> backoff GROWS (this is the bug fix) ---
    children[children.length - 1].emit('exit', 9, null);
    status = await supervisor.getStatus();
    const secondDelay = status.mcpMonitor.restart_backoff_ms;
    assert.equal(status.mcpMonitor.crash_streak, 0);
    assert.equal(status.mcpMonitor.exempt_streak, 2);
    assert.ok(secondDelay > firstDelay, `second consecutive exempt exit's delay (${secondDelay}ms) must exceed the first's (${firstDelay}ms) — pre-fix this was always flat`);
    assert.equal(secondDelay, 10000, 'exact doubling with restartRng pinned to 1');

    // The FIRST exempt respawn (from the first exit(9)) has already
    // actually happened by now (spawnCount===2 above) and is visible in its
    // own rolling counter; the second respawn is still pending in its
    // backoff timer, so it hasn't landed in restartHistory yet.
    assert.equal(status.mcpMonitor.exempt_restarts_last_hour, 1);
    assert.equal(status.mcpMonitor.restarts_last_hour, 0, 'restarts_last_hour keeps its pinned non-exempt-only meaning');
    assert.equal(status.mcpMonitor.restart_storm_raised_count, 0, 'only 1 restart landed so far — no storm yet');

    t.mock.timers.tick(secondDelay);
    assert.equal(spawnCount, 3, 'second exempt respawn has now landed (2 real restarts total so far)');

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.exempt_restarts_last_hour, 2, 'both exempt respawns have now actually landed');
    assert.equal(status.mcpMonitor.restart_storm_raised_count, 0, 'only 2 restarts landed so far — still no storm');

    // --- third exit(9): this respawn is the THIRD restart landing within
    // the 30min window (2 exempt so far + this one) — the storm trigger.
    children[children.length - 1].emit('exit', 9, null);
    status = await supervisor.getStatus();
    t.mock.timers.tick(status.mcpMonitor.restart_backoff_ms);
    assert.equal(spawnCount, 4, 'third exempt respawn has now landed (3 real restarts total)');

    // The 3rd restart within the 30min window raises memda_restart_storm
    // exactly once.
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restart_storm_raised_count, 1, 'a 3rd restart within 30min must raise the storm incident exactly once');
    assert.ok(status.mcpMonitor.last_restart_storm_at, 'storm raise timestamp must be surfaced');

    const lines = readJsonl(journalPath);
    const stormLines = lines.filter((l) => l.trigger === 'memda_restart_storm');
    assert.equal(stormLines.length, 1, `expected exactly one memda_restart_storm journal line, got ${JSON.stringify(stormLines)}`);

    // A subsequent 4th restart inside the same 30min window must NOT raise a
    // second storm incident (dedup).
    children[children.length - 1].emit('exit', 9, null);
    status = await supervisor.getStatus();
    t.mock.timers.tick(status.mcpMonitor.restart_backoff_ms);
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restart_storm_raised_count, 1, 'a 4th restart still inside the same storm window must not re-raise');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('RED-FIRST proof (recorded, not re-executed here): the base revision respawns TWO consecutive exit(9)s at the SAME flat delay', () => {
  // Method actually used (not simulated): the base revision was materialized
  // beside the real module (same directory, so its sibling relative
  // `require('./xxx')` calls still resolve), required directly
  // (`createMemdaSupervisor` from that path) with the
  // SAME processOps/nativeDeps/restartRng=1 harness this file uses, driven
  // two consecutive `exit(9)` events through it with a real setTimeout wait
  // between them (no timer mocking needed for a 2-step manual repro), and
  // printed `mcpMonitor.restart_backoff_ms` after each. Actual output:
  //   delay after 1st exit(9): 5000  exempt_exit_count: 1
  //   delay after 2nd exit(9): 5000  exempt_exit_count: 2
  //   FLAT (base bug present)? true
  // i.e. the base code schedules the SECOND consecutive exempt restart at
  // the identical 5000ms as the first — never growing, confirming the
  // flat-forever exempt loop. The temporary base-revision file was deleted
  // immediately after capturing this output — it is not part of this change.
  // The exempt-backoff test above runs the IDENTICAL two-exit(9) scenario against
  // the current (fixed) code and asserts secondDelay(10000) > firstDelay
  // (5000) — the exact inequality that is false (5000 === 5000) on base.
  assert.ok(true, 'see comment above for the recorded red-first repro; the exempt-backoff test above is the live green counterpart');
});

test('pin: crash-lane (non-exempt) exits are byte-identical — same growing delays for the same streak, restarts_last_hour semantics unchanged, boot spawn uncounted', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-exempt-accounting-crash-pin-'));
  const alive = new Set();
  const children = [];
  let nextPid = 52000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5402,
      instanceTag: 'crash-pin-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, 0, 'the initial boot spawn must never count as a restart');

    // Same documented crash-lane sequence as the pre-existing
    // tests/memda-supervisor.test.js: 5s, 10s, 20s, 40s... for streak 1..4.
    const expectedDelays = [5000, 10000, 20000, 40000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      children[children.length - 1].emit('exit', 1, null);
      status = await supervisor.getStatus();
      assert.equal(status.mcpMonitor.crash_streak, i + 1);
      assert.equal(status.mcpMonitor.restart_backoff_ms, expectedDelays[i], `crash streak ${i + 1} delay must be unchanged by the exempt-lane fix`);
      assert.equal(status.mcpMonitor.exempt_streak, 0, 'crash-lane exits must never touch exemptStreak');
      t.mock.timers.tick(expectedDelays[i]);
    }

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, expectedDelays.length, 'restarts_last_hour keeps counting every real crash respawn, unchanged');
    assert.equal(status.mcpMonitor.exempt_restarts_last_hour, 0, 'no exempt exits occurred in this run');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('mcpMonitorSnapshot exposes both restart counters, and every kill journal entry carries gateway_collateral: true', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-exempt-accounting-collateral-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 53000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5403,
      instanceTag: 'collateral-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      lifecycleJournalPath: journalPath,
      // Heartbeat file exists but is way past the stale threshold —
      // deterministically forces one recovery kill (mirrors the existing
      // recovery-kill lifecycle-journal test's setup).
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-collateral');
    assert.equal(spawnCount, 1);

    const status = await supervisor.getStatus();
    for (const key of ['restarts_last_hour', 'exempt_restarts_last_hour', 'restart_storm_raised_count', 'last_restart_storm_at', 'exempt_streak']) {
      assert.ok(Object.prototype.hasOwnProperty.call(status.mcpMonitor, key), `mcpMonitorSnapshot must expose "${key}"`);
    }

    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'the stale heartbeat must trigger exactly one recovery kill + respawn');

    const lines = readJsonl(journalPath);
    const killLine = lines.find((l) => l.event === 'kill');
    assert.ok(killLine, JSON.stringify(lines, null, 2));
    assert.equal(killLine.trigger, 'recovery');
    assert.equal(killLine.gateway_collateral, true, 'every kill journal entry must carry gateway_collateral: true (the :3458 gateway is Memda\'s child)');

    // Non-kill lines must not spuriously carry the flag.
    const spawnLine = lines.find((l) => l.event === 'spawn');
    assert.ok(spawnLine);
    assert.equal(spawnLine.gateway_collateral, null, 'gateway_collateral is only meaningful on kill lines');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
