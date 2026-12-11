'use strict';

// The CTM-side half of the gateway boot-
// instrumentation story — one `gateway_ready` lifecycle-journal row the
// FIRST time a spawn's opportunistic /healthz ledger tick reports the
// gateway healthy (see memda-supervisor.js's runMcpReadinessCheck() and
// lib/memda-gateway-ready.js), never again until the next spawn. Logging/
// journal-only — no ordering/timing/heartbeat change. Mirrors the existing
// memda-supervisor-lifecycle-journal.test.js's DI idioms (injected
// checkForegroundLedger, tmpdir journal path, fake spawnProcess).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

// RunMcpReadinessCheck's FIRST gate is isAlive(pid) — unlike
// mcpReadyProbeOnce (used directly by the pre-existing lifecycle-journal
// suite), so this suite needs a processOps that tracks a live pid rather
// than an always-ESRCH stub.
function aliveProcessOps(alive) {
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

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

function readJsonl(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('one gateway_ready row with a numeric ms_since_spawn the first tick the gateway answers healthy', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-gateway-ready-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 51000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5401,
      instanceTag: 'gateway-ready-unit',
      processOps: aliveProcessOps(alive),
      lifecycleJournalPath: journalPath,
      mcpMonitorIntervalMs: 0,
      mcpMonitorStartupGraceMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      // Mirrors memda's real /healthz gatewayConfig.running passthrough
      // (see defaultCheckForegroundLedger's gatewayRunning field).
      checkForegroundLedger: async () => ({ ok: true, gatewayRunning: true }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        return fakeChild(pid);
      },
    });

    const pid = supervisor.spawnMemda('unit-gateway-ready');
    await supervisor.runMcpReadinessCheck();

    const lines = readJsonl(journalPath);
    const readyLines = lines.filter((l) => l.event === 'gateway_ready');
    assert.equal(readyLines.length, 1, JSON.stringify(lines, null, 2));
    assert.equal(readyLines[0].pid, pid);
    assert.equal(typeof readyLines[0].ms_since_spawn, 'number');
    assert.ok(readyLines[0].ms_since_spawn >= 0);

    // A second readiness tick within the SAME spawn must not log a second row.
    await supervisor.runMcpReadinessCheck();
    const linesAfterSecondTick = readJsonl(journalPath).filter((l) => l.event === 'gateway_ready');
    assert.equal(linesAfterSecondTick.length, 1, 'the once-per-spawn latch must suppress a second row within the same spawn');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a second spawn resets the once-flag — one gateway_ready row per spawn', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-gateway-ready-respawn-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 52000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5402,
      instanceTag: 'gateway-ready-respawn-unit',
      processOps: aliveProcessOps(alive),
      lifecycleJournalPath: journalPath,
      mcpMonitorIntervalMs: 0,
      mcpMonitorStartupGraceMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      checkForegroundLedger: async () => ({ ok: true, gatewayRunning: true }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        return fakeChild(pid);
      },
    });

    const firstPid = supervisor.spawnMemda('unit-gateway-ready-first');
    await supervisor.runMcpReadinessCheck();

    const secondPid = supervisor.spawnMemda('unit-gateway-ready-second');
    await supervisor.runMcpReadinessCheck();

    const readyLines = readJsonl(journalPath).filter((l) => l.event === 'gateway_ready');
    assert.equal(readyLines.length, 2, JSON.stringify(readyLines, null, 2));
    assert.equal(readyLines[0].pid, firstPid);
    assert.equal(readyLines[1].pid, secondPid);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('no gateway_ready row when the ledger never reports the gateway running', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-gateway-ready-absent-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 53000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5403,
      instanceTag: 'gateway-ready-absent-unit',
      processOps: aliveProcessOps(alive),
      lifecycleJournalPath: journalPath,
      mcpMonitorIntervalMs: 0,
      mcpMonitorStartupGraceMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      checkForegroundLedger: async () => ({ ok: true, gatewayRunning: false }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        return fakeChild(pid);
      },
    });

    supervisor.spawnMemda('unit-gateway-ready-absent');
    await supervisor.runMcpReadinessCheck();

    const readyLines = readJsonl(journalPath).filter((l) => l.event === 'gateway_ready');
    assert.equal(readyLines.length, 0, JSON.stringify(readyLines, null, 2));

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// Concurrent POST /api/restart/memda (a double-click) used to run apiRestart twice: two kills,
// two spawns 25 ms apart, one of them crashing. The second call must join the in-flight restart.
test('apiRestart: two concurrent calls kill/spawn once and both answer with the same status and body', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-restart-dedupe-'));
  const alive = new Set();
  let nextPid = 52000;
  let spawns = 0;
  const fakeRes = () => {
    const r = { status: null, body: null };
    r.writeHead = (status) => { r.status = status; };
    r.end = (text) => { r.body = text ? JSON.parse(text) : null; };
    return r;
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5402,
      instanceTag: 'restart-dedupe-unit',
      nativeDeps: { check: async () => ({ ok: true, code: 'ok' }), shouldRebuild: () => false, rebuild: async () => ({ ok: true }) },
      processOps: aliveProcessOps(alive),
      lifecycleJournalPath: path.join(configDir, 'memda-lifecycle-unit.jsonl'),
      mcpMonitorIntervalMs: 0,
      mcpMonitorStartupGraceMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      checkForegroundLedger: async () => ({ ok: true, gatewayRunning: true }),
      spawnProcess() {
        spawns++;
        const pid = nextPid++;
        alive.add(pid);
        return fakeChild(pid);
      },
    });

    const a = fakeRes();
    const b = fakeRes();
    await Promise.all([supervisor.apiRestart({}, a), supervisor.apiRestart({}, b)]);

    assert.equal(spawns, 1, 'the second concurrent restart must not spawn another Memda');
    assert.equal(a.status, b.status);
    assert.deepEqual(a.body, b.body);
    assert.ok(a.status === 200 || a.status === 503, `unexpected status ${a.status}`);

    // The latch is released: a later, non-overlapping restart runs for real.
    await supervisor.apiRestart({}, fakeRes());
    assert.equal(spawns, 2);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
