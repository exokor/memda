'use strict';

// A CRASH/AUTO RESPAWN is never refused on a CTM↔Memda pair-protocol skew.
//
// WHY. Refusing the respawn would turn a version mismatch into a full Memda outage — a Memda that
// is down fails EVERY memory read on this machine, which is strictly worse than the one route the
// skew breaks. The supervisor therefore still spawns and makes the skew VISIBLE: exactly one
// `pair_protocol_skew` line in the lifecycle journal per skewed spawn, plus a `pair_protocol_skew`
// field on every status answer.
//
// Both versions are injected through the supervisor's public seams — `bootPairProtocol` (the boot
// capture) and `readPairProtocol` (production reads the on-disk protocol fresh at spawn time). No
// checked-in file is edited, and `boot 1 / on-disk 2` is exactly the pair under test.
//
// Tier: unit. Every process op below is an injected FAKE: no real process is spawned, no port is
// bound (memdaPort is an idle port nothing listens on — never 3456/3457), and every write goes to a
// temp configDir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createMemdaSupervisor } = require('../lib/memda-supervisor');

const IDLE_PORT = 49873; // nothing listens here
const BOOT_VERSION = 1; // what this CTM booted with
const DISK_VERSION = 2; // what a Memda spawned now would require: strictly ahead

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-pair-protocol-${label}-`));
}

function lifecycleRows(configDir) {
  try {
    return fs.readFileSync(path.join(configDir, 'lifecycle.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    /* expected: no journal written yet in this test — an absent file means "no rows". */
    return [];
  }
}

function buildHarness({ configDir, bootPairProtocol, readPairProtocol }) {
  const calls = { kill: [], spawns: [] };
  const live = new Set();
  const children = new Map();
  let nextPid = 63000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    bootPairProtocol,
    readPairProtocol,
    mcpMonitorIntervalMs: 0, // no readiness monitor: this file drives every transition itself
    mcpReadyTimeoutMs: 0,
    crashLogPath: path.join(configDir, 'crash.log'),
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    liveDataDirPath: path.join(configDir, 'live-data'),
    orphanReapEnabled: () => false, // the pre-spawn reap must not touch the injected table
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    mcpReadyProbe: async () => ({ ok: true }),
    checkForegroundLedger: async () => ({ ok: true, ledgerError: null, gatewayRunning: true }),
    computeLocalBuildHash: async () => 'a'.repeat(64),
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
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return [...live].map((pid) => ({ pid, ppid: 1, command: 'Memda' })); },
      async listPidRow(pid) { return [...live].filter((p) => p === pid).map((p) => ({ pid: p, ppid: 1, command: 'Memda' })); },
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
    const original = { log: console.log, error: console.error, warn: console.warn };
    console.log = () => {};
    console.error = () => {};
    console.warn = () => {};
    try {
      await fn();
    } finally {
      console.log = original.log;
      console.error = original.error;
      console.warn = original.warn;
    }
  };
}

test('a skewed respawn STILL spawns, writes exactly one pair_protocol_skew line, and reports it', withQuietLogs(async () => {
  const configDir = makeConfigDir('skew');
  const h = buildHarness({
    configDir,
    bootPairProtocol: BOOT_VERSION,
    readPairProtocol: () => ({ ok: true, version: DISK_VERSION }),
  });
  try {
    const pid = h.supervisor.spawnMemda('restart_api');
    assert.equal(h.calls.spawns.length, 1, 'the respawn must not be refused — a Memda outage is worse than the skew');
    assert.equal(pid, h.calls.spawns[0]);

    const skewRows = lifecycleRows(configDir).filter((row) => row.event === 'pair_protocol_skew');
    assert.equal(skewRows.length, 1, `exactly one pair_protocol_skew line per skewed spawn, got ${JSON.stringify(skewRows)}`);
    assert.equal(skewRows[0].ctm, BOOT_VERSION, 'the line names the CTM boot value');
    assert.equal(skewRows[0].memda, DISK_VERSION, 'and the on-disk value the respawn ran');

    const status = await h.supervisor.getStatus();
    assert.deepEqual(status.pair_protocol_skew, { ctm: BOOT_VERSION, memda: DISK_VERSION }, 'the status snapshot carries the skew');

    // A second skewed respawn journals its own line — one per spawn, never a silent repeat.
    h.supervisor.spawnMemda('mcp_readiness_recovery');
    assert.equal(
      lifecycleRows(configDir).filter((row) => row.event === 'pair_protocol_skew').length,
      2,
      'each skewed spawn journals its own line',
    );
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('an UNKNOWN boot value (0, i.e. the protocol file was unreadable at boot) is not a skew', withQuietLogs(async () => {
  const configDir = makeConfigDir('unknown');
  const h = buildHarness({
    configDir,
    bootPairProtocol: 0, // server/init/01.js's capture when the JSON cannot be read
    readPairProtocol: () => ({ ok: true, version: DISK_VERSION }),
  });
  try {
    h.supervisor.spawnMemda('restart_api');

    assert.equal(h.calls.spawns.length, 1, 'the respawn always happens');
    assert.deepEqual(
      lifecycleRows(configDir).filter((row) => row.event === 'pair_protocol_skew'),
      [],
      'an unknown pair protocol is not a skew — the check fails OPEN on a broken checkout',
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.pair_protocol_skew, null);
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('a respawn with an equal pair protocol writes no skew line and reports no skew', withQuietLogs(async () => {
  const configDir = makeConfigDir('equal');
  const h = buildHarness({
    configDir,
    bootPairProtocol: DISK_VERSION,
    readPairProtocol: () => ({ ok: true, version: DISK_VERSION }),
  });
  try {
    h.supervisor.spawnMemda('restart_api');

    assert.equal(h.calls.spawns.length, 1);
    assert.deepEqual(
      lifecycleRows(configDir).filter((row) => row.event === 'pair_protocol_skew'),
      [],
      'an equal pair protocol is the normal case: nothing to journal',
    );
    const status = await h.supervisor.getStatus();
    assert.equal(status.pair_protocol_skew, null, 'and the status field stays null');
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));

test('the initial boot spawn never journals a skew (the CTM boot is what converges the pair)', withQuietLogs(async () => {
  const configDir = makeConfigDir('boot');
  const h = buildHarness({
    configDir,
    bootPairProtocol: BOOT_VERSION,
    readPairProtocol: () => ({ ok: true, version: DISK_VERSION }),
  });
  try {
    h.supervisor.spawnMemda('boot');

    assert.equal(h.calls.spawns.length, 1, 'the boot spawn itself always runs');
    assert.deepEqual(
      lifecycleRows(configDir).filter((row) => row.event === 'pair_protocol_skew'),
      [],
      'source === boot is exempt: bootStart decides adopt-vs-replace by build hash',
    );
  } finally {
    h.supervisor.stopMcpReadinessMonitor();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}));
