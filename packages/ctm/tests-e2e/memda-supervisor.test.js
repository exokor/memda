'use strict';

const { waitFor: sharedWaitFor } = require('../../../tools/wait-for');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createMemdaSupervisor, classifyExit } = require('../lib/memda-supervisor');
const { writeShutdownReason } = require('@memda/agent/lib/shutdown-reason');
const layout = require('../../../tools/lib-repo-layout'); // the memda project dir is `packages/agent` in the OSS export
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

function inertProcessOps(alivePids = []) {
  const alive = new Set(alivePids);
  return {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() {
      return [];
    },
    async findListeningPidsByExactCommand() {
      return [];
    },
    async listPidsWithPpid() {
      return [];
    },
  };
}

// killAll()'s poll loop re-registers a fresh setTimeout each
// iteration (from inside an `await`), so a single big t.mock.timers.tick()
// call can race the mock timer's internal firing against the microtask that
// continues the loop. Ticking in small steps with a microtask flush between
// each keeps the chain moving reliably regardless of that ordering.
async function tickThrough(t, totalMs, stepMs = 100) {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    t.mock.timers.tick(step);
    remaining -= step;
    await Promise.resolve();
    await Promise.resolve();
  }
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

test('default MCP probe forwards resource-deferral text with a distinct code', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-probe-truth-'));
  const requestMcpJson = async (message) => {
    if (message.method === 'initialize') {
      return { result: { serverInfo: { name: 'memda' } } };
    }
    if (message.method === 'tools/list') {
      return { result: { tools: [{ name: 'memda_memory_status' }] } };
    }
    return {
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Error: Background work deferred by resource governor: rss-soft' }],
      },
    };
  };
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4911,
      requestMcpJson,
    });
    // The injected request answers immediately, so the probe's own deadline is never the
    // verdict here — the production default applies (lib/memda-supervisor.js:2755).
    const result = await supervisor.mcpReadyProbeOnce();
    assert.equal(result.ok, false);
    assert.equal(result.code, 'memda_mcp_tool_deferred');
    assert.match(result.message, /rss-soft/);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('default MCP probe enforces the injected whole-probe deadline', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-probe-deadline-'));
  let calls = 0;
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4912,
      requestMcpJson: async () => {
        calls += 1;
        return new Promise(() => {});
      },
    });
    // The injected request never settles, so the probe returning at all proves the deadline fired.
    /* timing-keep: the injected request never settles, so this deadline is the only event that can win — the probe timeout is this test's subject */
    const result = await supervisor.mcpReadyProbeOnce({ timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.match(result.message, /deadline|timed out/i);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('startup readiness preserves a resource-deferral verdict after its retry window', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-startup-deferral-'));
  const pid = 49122;
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      processOps: inertProcessOps([pid]),
      mcpReadyProbe: async () => {
        const error = new Error('Background work deferred by resource governor: rss-hard');
        error.code = 'memda_mcp_tool_deferred';
        throw error;
      },
    });
    const result = await supervisor.waitForMcpReady(pid, 'startup-pressure', {
      timeoutMs: 0,
      retryMs: 25,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'memda_mcp_tool_deferred');
    assert.match(result.message, /rss-hard/);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('MCP degraded transition logs and journals exactly once across repeated failures', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-probe-transition-'));
  const lifecyclePath = path.join(configDir, 'lifecycle.jsonl');
  const pid = 55123;
  fs.writeFileSync(path.join(configDir, 'memda.pid'), String(pid));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4913,
      processOps: inertProcessOps([pid]),
      mcpReadyProbe: async () => ({
        ok: false,
        code: 'memda_mcp_tool_deferred',
        message: 'rss-soft',
      }),
      mcpMonitorFailureThreshold: 1,
      mcpMonitorStartupGraceMs: 0,
      mcpMonitorIntervalMs: 0,
      readHeartbeat: () => ({ ok: true, ageMs: 1 }),
      checkForegroundLedger: async () => ({ ok: true, ledgerError: null }),
      lifecycleJournalPath: lifecyclePath,
    });
    for (let index = 0; index < 10; index += 1) {
      await supervisor.runMcpReadinessCheck({ pid });
    }
    const degradedWarnings = warnings.filter(line => line.includes('[memda-supervisor] mcp degraded:'));
    assert.equal(degradedWarnings.length, 1);
    const entries = fs.readFileSync(lifecyclePath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    assert.equal(entries.filter(entry => entry.event === 'degraded').length, 1);
    assert.equal(entries.find(entry => entry.event === 'degraded').probe_code, 'memda_mcp_tool_deferred');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// killAll() only signals pids it OWNS — its own child, its
// own pid file (if owned), and any same-title row whose ppid is either this
// supervisor's own pid or 1 (a reparented orphan). A same-title row with a
// DIFFERENT ppid (belonging to some other CTM instance — e.g. the exact
// scenario an untagged non-primary titled "Memda" creates against the real
// primary) must never be signalled, no matter how it was discovered (pid
// file, ps title scan, or port listener).
test('killAll sweeps only owned pids (own child + pid file + orphan), never a foreign same-title pid, and logs the skip once', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '2222');

  const alive = new Set([2222, 9001, 9002, 9003, 5555]);
  const signals = [];
  const myPid = 1111;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const processOps = {
    pid: myPid,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand(port, commandName) {
      assert.strictEqual(port, 4901);
      assert.ok(['Memda dev-4900', 'memda-dev-4900'].includes(commandName));
      // 5555 is a listener on our port with the right title, but a foreign
      // ppid — same rule applies to the lsof-derived listener path.
      return commandName === 'Memda dev-4900' ? [5555] : [];
    },
    async listPidsWithPpid() {
      return [
        // Own pid file's saved pid — owned (reparented-to-init orphan).
        { pid: 2222, ppid: 1, command: 'Memda dev-4900' },
        // Same title, FOREIGN ppid (some other CTM instance's own child) —
        // must never be signalled.
        { pid: 9001, ppid: 4242, command: 'Memda dev-4900' },
        // Same title, orphaned to init — ours to reap.
        { pid: 9002, ppid: 1, command: 'Memda dev-4900' },
        // Unrelated process, does not match our title at all.
        { pid: 9003, ppid: 1, command: 'some-other-process' },
        // The listener pid above, with a foreign ppid.
        { pid: 5555, ppid: 4242, command: 'Memda dev-4900' },
      ];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'dev-4900',
      processOps,
    });

    await supervisor.killAll();

    const termPids = signals
      .filter(([, signal]) => signal === 'SIGTERM')
      .map(([pid]) => pid)
      .sort((a, b) => a - b);

    assert.deepStrictEqual(termPids, [2222, 9002], 'only the own pid-file pid and the ppid==1 orphan are signalled');
    assert.ok(!termPids.includes(9001), 'a foreign-ppid same-title pid discovered via the ps title scan is never signalled');
    assert.ok(!termPids.includes(5555), 'a foreign-ppid same-title pid discovered via the port listener is never signalled');
    assert.ok(alive.has(9001), '9001 must still be alive — never touched');
    assert.ok(alive.has(5555), '5555 must still be alive — never touched');

    // Two distinct foreign pids -> two skip lines (deduped per-pid, but each
    // distinct foreign pid still gets logged once per pass).
    const skipLines = warnings.filter((w) => w.includes('kill-authority: skipped pid'));
    assert.equal(skipLines.length, 2, 'one skip line per distinct foreign pid');
    assert.ok(skipLines.some((w) => /skipped pid 9001 \(ppid 4242, "Memda dev-4900"\) — not ours/.test(w)));
    assert.ok(skipLines.some((w) => /skipped pid 5555 \(ppid 4242, "Memda dev-4900"\) — not ours/.test(w)));
  } finally {
    console.warn = originalWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// A pid-file pid whose row fails ownership (foreign ppid) is never
// signalled by killAll(), and getStatus() never adopts it either — the
// existing repair path (unconditional stale-pid-file removal once no owned
// candidate exists) still runs, exactly as it already does for any other
// unowned/dead saved pid.
test('a pid-file pid with a foreign ppid is never signalled by killAll(), and getStatus() treats it as stale (repaired via removal)', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-foreign-ppid-'));
  const pidPath = path.join(configDir, 'memda.pid');
  const foreignPid = 4242;
  fs.writeFileSync(pidPath, String(foreignPid));

  // The foreign pid IS alive (a real process — just not ours) — proving the
  // rejection is driven by ownership, not by liveness.
  const alive = new Set([foreignPid]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [{ pid: foreignPid, ppid: 6666, command: 'Memda' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
    });

    const status = await supervisor.getStatus();
    assert.equal(status.running, false, 'a foreign-ppid pid-file pid must never be adopted, even though it is alive');
    assert.notEqual(status.pidSource, 'pid_file');
    assert.equal(status.pidSource, 'stale_pid_file');
    assert.equal(status.stalePid, foreignPid);
    assert.equal(status.removedStalePidFile, true, 'the existing repair path removes the pid file once no owned candidate exists');
    assert.equal(fs.existsSync(pidPath), false);

    await supervisor.killAll();
    assert.deepStrictEqual(signals, [], 'the foreign pid-file pid must never be signalled');
    assert.ok(alive.has(foreignPid), 'the foreign pid-file pid must never be touched');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('stopForProcessExit marks Memda shutdown intentional before killing children', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '2222');

  const alive = new Set([2222]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() {
      return [];
    },
    async findListeningPidsByExactCommand() {
      return [];
    },
    async listPidsWithPpid() {
      return [{ pid: 2222, ppid: 1, command: 'Memda' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
    });

    assert.equal(supervisor.isIntentionallyStopped(), false);
    await supervisor.stopForProcessExit('test-shutdown');

    assert.equal(supervisor.isIntentionallyStopped(), true);
    assert.deepStrictEqual(signals, [[2222, 'SIGTERM']]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('childExitWaitMs defaults to 16000ms and clamps to [5000, 120000]', () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  try {
    const defaultSupervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
    });
    assert.equal(defaultSupervisor.childExitWaitMs, 16000);

    const clampedLow = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      childExitWaitMs: 100,
    });
    assert.equal(clampedLow.childExitWaitMs, 5000);

    const clampedHigh = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      childExitWaitMs: 999999,
    });
    assert.equal(clampedHigh.childExitWaitMs, 120000);

    const inRange = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      childExitWaitMs: 20000,
    });
    assert.equal(inRange.childExitWaitMs, 20000);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a child that never exits is SIGKILLed once childExitWaitMs elapses (clock seam)', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '2222');

  // Never clears on SIGTERM — the child pretends to ignore it for this whole
  // test, so the ONLY way stopForProcessExit() can finish is by exhausting
  // its wait budget and escalating to SIGKILL.
  const alive = new Set([2222]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return [{ pid: 2222, ppid: 1, command: 'Memda' }]; },
  };

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      childExitWaitMs: 16000,
    });
    assert.equal(supervisor.childExitWaitMs, 16000);

    const stopPromise = supervisor.stopForProcessExit('test-shutdown-slow-child');
    // Advance the virtual clock past the entire wait budget — killAll()'s
    // poll loop schedules its own setTimeouts in a chain (50ms, then 100ms
    // repeatedly), all of which fall inside this window. The extra margin
    // over the 16000ms budget absorbs the microtask hop collectManagedPids()
    // needs before the very first setTimeout is even registered.
    await tickThrough(t, 17000);
    await stopPromise;

    assert.deepStrictEqual(signals.filter(([, s]) => s === 'SIGTERM'), [[2222, 'SIGTERM']]);
    assert.deepStrictEqual(signals.filter(([, s]) => s === 'SIGKILL'), [[2222, 'SIGKILL']], 'a child that never exits must eventually be SIGKILLed at the childExitWaitMs deadline');
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a child that exits well after killAll()\'s old 2000ms admin-action default (but within childExitWaitMs) is resolved without SIGKILL', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '2222');

  const alive = new Set([2222]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      // Deliberately do NOT clear `alive` here — the test clears it directly
      // partway through, simulating the real process exiting some time after
      // the SIGTERM was delivered rather than synchronously with it.
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return [{ pid: 2222, ppid: 1, command: 'Memda' }]; },
  };

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      childExitWaitMs: 16000,
    });

    const stopPromise = supervisor.stopForProcessExit('test-shutdown-fast-child');
    // Advance past 3000ms of poll time — well beyond killAll()'s OLD flat
    // 2000ms admin-action default — with the child still "alive": if the old
    // short default were still wired through stopForProcessExit, it would
    // already have escalated to SIGKILL by now.
    await tickThrough(t, 3000);
    assert.deepStrictEqual(signals.filter(([, s]) => s === 'SIGKILL'), [], 'must not have escalated to SIGKILL yet at 3000ms under the new 16000ms budget');

    // Now the child actually exits (fake OS-level termination), well within
    // the remaining childExitWaitMs budget.
    alive.delete(2222);
    await tickThrough(t, 300);
    await stopPromise;

    assert.deepStrictEqual(signals, [[2222, 'SIGTERM']], 'a child that exits within childExitWaitMs must never be SIGKILLed');
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// Admin stop/restart of a HEALTHY child (apiStop /api/stop/memda,
// apiRestart, restartQuiet) must also honor the full graceful window — the
// daemon's staged drain can legitimately run up to ~15s, and killAll()'s old
// 2000ms default SIGKILLed it mid-write through exactly these everyday paths.
test('apiStop grants the full childExitWaitMs graceful window (no SIGKILL at 3000ms)', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '3333');

  const alive = new Set([3333]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return [{ pid: 3333, ppid: 1, command: 'Memda' }]; },
  };

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      childExitWaitMs: 16000,
    });

    const res = fakeResponse();
    supervisor.apiStop({}, res);
    // 3000ms in — past the old 2000ms admin default — the still-draining
    // child must not have been SIGKILLed.
    await tickThrough(t, 3000);
    assert.deepStrictEqual(signals.filter(([, s]) => s === 'SIGKILL'), [], 'apiStop must not SIGKILL a draining child at 3000ms');

    alive.delete(3333);
    // Drain the killAll poll + waitForPortFree + response chain: advance the
    // mocked clock AND yield real event-loop turns (setImmediate is not
    // mocked) so the port-probe socket I/O can complete, until the response
    // lands (bounded).
    for (let i = 0; i < 50 && res.statusCode == null; i += 1) {
      await tickThrough(t, 200);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepStrictEqual(signals, [[3333, 'SIGTERM']], 'graceful drain within the window ends without SIGKILL');
    assert.equal(res.statusCode, 200);
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('intentionallyStopped is set before the kill signal, so the spawned child\'s own exit event schedules no restart during a process-exit stop', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  const children = [];
  let nextPid = 30000;
  let spawnCount = 0;
  const alive = new Set();
  const processOps = {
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

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      mcpMonitorIntervalMs: 0,
      childExitWaitMs: 5000,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-process-exit-ordering');
    assert.equal(spawnCount, 1);

    const stopPromise = supervisor.stopForProcessExit('test-process-exit-ordering');
    // stopForProcessExit() sets intentionallyStopped synchronously, before
    // any await — this must already be true even before the promise settles.
    assert.equal(supervisor.isIntentionallyStopped(), true, 'intentionallyStopped must flip before the kill signal, not after stopForProcessExit() resolves');

    // Simulate the SIGTERM actually reaching the child and it exiting, the
    // way a real ChildProcess would fire 'exit' asynchronously.
    children[children.length - 1].emit('exit', null, 'SIGTERM');
    await stopPromise;

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'no restart may be scheduled for an exit caused by a process-exit stop');
    assert.equal(spawnCount, 1, 'no respawn may happen for an exit caused by a process-exit stop');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus repairs a stale pid file when Memda is discoverable', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  const pidPath = path.join(configDir, 'memda.pid');
  fs.writeFileSync(pidPath, '2222');

  const alive = new Set([3333]);
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
    },
    async findListeningPidsByExactCommand(port, commandName) {
      assert.strictEqual(port, 4901);
      assert.ok(['Memda', 'memda-primary'].includes(commandName));
      return [];
    },
    async getProcessUptime(pid) {
      assert.equal(pid, 3333);
      return 780;
    },
    // Discovery adoption now requires an ownership-passing ps row
    // (title match + ppid===1, a reparented orphan) — see
    // lib/memda-kill-authority.js.
    async listPidsWithPpid() {
      return [{ pid: 3333, ppid: 1, command: 'Memda' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
    });

    const status = await supervisor.getStatus();

    assert.equal(status.running, true);
    assert.equal(status.pid, 3333);
    assert.equal(status.pidSource, 'discovered');
    assert.equal(status.stalePid, 2222);
    assert.equal(status.repairedPidFile, true);
    assert.equal(status.uptime, 780);
    assert.ok(Number.isFinite(Date.parse(status.startedAt)));
    assert.equal(fs.readFileSync(pidPath, 'utf8'), '3333');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus removes a stale pid file when no Memda process is alive', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  const pidPath = path.join(configDir, 'memda.pid');
  fs.writeFileSync(pidPath, '2222');

  const processOps = {
    pid: 1111,
    kill() {
      throw new Error('ESRCH');
    },
    async findPidsByExactCommand() {
      return [];
    },
    async findListeningPidsByExactCommand() {
      return [];
    },
    async listPidsWithPpid() {
      return [];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
    });

    const status = await supervisor.getStatus();

    assert.equal(status.running, false);
    assert.equal(status.pid, null);
    assert.equal(status.pidSource, 'stale_pid_file');
    assert.equal(status.stalePid, 2222);
    assert.equal(status.removedStalePidFile, true);
    assert.equal(fs.existsSync(pidPath), false);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// getStatus()'s ps-title discovery adoption applies the exact same
// ownership rule as killAll() — a same-title pid with a foreign ppid is
// never adopted, and its pidSource is never 'discovered'.
test('getStatus() discovery never adopts a same-title pid with a foreign ppid', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-title-discovery-'));
  // No pid file at all — forces the getStatus() ps-title discovery branch.
  const alive = new Set([9001, 9002]);
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [
        // Foreign ppid — same title, but NOT ours. Must never be adopted.
        { pid: 9001, ppid: 4242, command: 'Memda' },
        // Reparented orphan — ours. Must be adopted.
        { pid: 9002, ppid: 1, command: 'Memda' },
      ];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
    });

    const status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.pid, 9002, 'only the ppid==1 orphan is adopted, never the foreign-ppid pid');
    assert.equal(status.pidSource, 'discovered');
    assert.notEqual(status.pid, 9001);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('kill-authority: a ps snapshot failure signals only the own child, with a single warning', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-ps-snapshot-fail-'));
  const alive = new Set();
  const signals = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { throw new Error('ps: exec failed'); },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      spawnProcess() {
        alive.add(8888);
        return fakeChild(8888);
      },
    });

    supervisor.spawnMemda('ps-fail-boot');
    await supervisor.killAll();

    assert.deepStrictEqual(signals.filter(([, s]) => s === 'SIGTERM'), [[8888, 'SIGTERM']]);
    assert.ok(warnings.some((w) => w.includes('kill-authority: ps snapshot failed — signalling own child only')));
  } finally {
    console.warn = originalWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// Meta-test: 200 killAll() passes against a fake table that
// recycles pids and flips ppids between the snapshot and the re-check —
// zero foreign signals, own child always signalled, across every pass.
test('kill-authority meta-test: 200 killAll() passes against a churning/recycled-pid table never signal a foreign pid', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-pid-churn-'));
  const FOREIGN_PID = 9001;
  const ORPHAN_PID = 9002;
  let pass = 0;
  let foreignSignalled = false;
  let ownChildSignalledCount = 0;

  for (pass = 0; pass < 200; pass += 1) {
    const childPidThisPass = 8000 + pass;
    const alive = new Set([childPidThisPass, FOREIGN_PID, ORPHAN_PID]);
    const processOps = {
      pid: 1111,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) {
          if (!alive.has(pid)) throw new Error('ESRCH');
          return;
        }
        if (pid === FOREIGN_PID) foreignSignalled = true;
        if (pid === childPidThisPass) ownChildSignalledCount += 1;
        if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() {
        // ppid flips on alternating passes — the ownership check must be
        // evaluated against ONE fixed snapshot per pass, and must never
        // let the foreign pid through regardless of which ppid it wears.
        const foreignPpid = pass % 2 === 0 ? 4242 : 5353;
        return [
          { pid: FOREIGN_PID, ppid: foreignPpid, command: 'Memda' },
          { pid: ORPHAN_PID, ppid: 1, command: 'Memda' },
          { pid: childPidThisPass, ppid: 1111, command: 'Memda' },
        ];
      },
    };

    // eslint-disable-next-line no-await-in-loop
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      spawnProcess() { return fakeChild(childPidThisPass); },
    });

    supervisor.spawnMemda(`churn-pass-${pass}`);
    // eslint-disable-next-line no-await-in-loop
    await supervisor.killAll();
  }

  fs.rmSync(configDir, { recursive: true, force: true });
  assert.equal(foreignSignalled, false, 'the foreign pid must never be signalled across any of the 200 passes');
  assert.equal(ownChildSignalledCount, 200, 'the own child must be signalled on every single pass');
});

test('apiStart blocks Memda start when native dependencies cannot be repaired', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let spawned = 0;
  let checkCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      nativeDeps: {
        async check() {
          checkCount += 1;
          return {
            ok: false,
            code: 'native_dependency_abi_mismatch',
            message: 'better-sqlite3 was compiled against a different Node.js version',
          };
        },
        async rebuild() {
          return { ok: false, code: 'native_dependency_rebuild_failed', message: 'npm rebuild failed' };
        },
        shouldRebuild() {
          return true;
        },
      },
      spawnProcess() {
        spawned += 1;
        return fakeChild(9999);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    const body = res.json();

    assert.equal(res.statusCode, 503);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'native_dependency_abi_mismatch');
    assert.equal(body.nativeDependency.rebuild_attempted, true);
    assert.equal(body.nativeDependency.rebuild.ok, false);
    assert.equal(spawned, 0);
    assert.equal(checkCount, 2);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart rebuilds mismatched native dependencies before spawning Memda', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let spawned = 0;
  let checkCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      mcpReadyProbe: async () => ({ ok: true, toolCount: 12 }),
      nativeDeps: {
        async check() {
          checkCount += 1;
          if (checkCount === 1) {
            return {
              ok: false,
              code: 'native_dependency_abi_mismatch',
              message: 'better-sqlite3 was compiled against a different Node.js version',
            };
          }
          return { ok: true, code: 'ok', message: 'Memda native dependencies are loadable.' };
        },
        async rebuild() {
          return { ok: true, code: 'ok', message: 'rebuilt dependencies successfully' };
        },
        shouldRebuild() {
          return true;
        },
      },
      spawnProcess(file, args, options) {
        spawned += 1;
        assert.ok(file === process.execPath || path.basename(file) === 'Memda');
        assert.equal(path.basename(args[0]), 'agent.js');
        assert.equal(path.basename(options.cwd), path.basename(layout.projectDirs()[layout.NAME_TO_PROJECT.get('memda')])); // memda here, packages/agent in the OSS export
        assert.equal(options.argv0, 'Memda');
        return fakeChild(9999);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    const body = res.json();

    assert.equal(res.statusCode, 200);
    assert.equal(body.ok, true);
    assert.equal(body.pid, 9999);
    assert.equal(body.nativeDependency.ok, true);
    assert.equal(body.mcpReady.ok, true);
    assert.equal(spawned, 1);
    assert.equal(checkCount, 2);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// apiStart()'s own orphan-pid-
// file-kill path must apply the exact same ownership check as
// collectManagedPids()/getStatus() — a pid-file pid with a foreign ppid is
// NOT our orphan and must never be signalled from here either.
test('apiStart: a pid-file pid with a foreign ppid is never signalled — pid file is cleaned and a fresh spawn proceeds', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-apistart-foreign-'));
  const pidPath = path.join(configDir, 'memda.pid');
  const foreignPid = 6000;
  fs.writeFileSync(pidPath, String(foreignPid));

  const alive = new Set([foreignPid]);
  const signals = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let spawned = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [{ pid: foreignPid, ppid: 4242, command: 'Memda' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 12 }),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      spawnProcess() {
        spawned += 1;
        alive.add(7000);
        return fakeChild(7000);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    const body = res.json();

    assert.deepStrictEqual(signals, [], 'the foreign-ppid pid-file pid must never be signalled');
    assert.ok(alive.has(foreignPid), 'the foreign pid-file pid must never be touched');
    // The stale foreign pid file is removed as part of rejecting it as our
    // orphan; the fresh spawn below then (re)writes it to the real child's
    // pid, exactly as an ordinary fresh start always does.
    assert.equal(fs.readFileSync(pidPath, 'utf8'), '7000', 'the pid file must belong to the real, owned child, never the foreign pid');
    assert.equal(spawned, 1, 'a fresh spawn must proceed rather than waiting on a kill that never happens');
    assert.equal(res.statusCode, 200);
    assert.equal(body.pid, 7000);
    assert.ok(
      warnings.some((w) => /kill-authority: pid-file pid 6000 \(ppid 4242, "Memda"\) is not ours — ignoring stale pid file/.test(w)),
      'must log the ownership-rejection line',
    );
  } finally {
    console.warn = originalWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// NOTE: this test deliberately does NOT mock timers. apiStart()'s owned-
// orphan ladder uses real setTimeout-based sleep(3000)/sleep(2000) (see
// memda-supervisor.js), and t.mock.timers here interacts badly with the
// unrelated real port-probe/monitor timers apiStart's downstream calls
// start (observed hang) — real time (~5s) is simpler and reliable.
test('apiStart: a pid-file pid that IS ours (ppid==1, reparented orphan) is still SIGTERMed before a fresh spawn', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-apistart-owned-'));
  const pidPath = path.join(configDir, 'memda.pid');
  const orphanPid = 6001;
  fs.writeFileSync(pidPath, String(orphanPid));

  const alive = new Set([orphanPid]);
  const signals = [];
  let spawned = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      // The real orphan dies promptly on SIGTERM — matches the ladder's
      // "already gone by the liveness recheck" branch (no SIGKILL needed).
      if (signal === 'SIGTERM') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [{ pid: orphanPid, ppid: 1, command: 'Memda' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 12 }),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      // Isolate this test to apiStart()'s OWN orphan-kill ladder — the
      // separate boot-time orphan reap (spawnMemda's own reapOrphanMemdaProcesses
      // pass) would otherwise ALSO reap this same ppid==1 pid and double up
      // the SIGTERM count, which is real, harmless, pre-existing behavior
      // but irrelevant noise for what this test is pinning.
      orphanReapEnabled: () => false,
      spawnProcess() {
        spawned += 1;
        alive.add(7001);
        return fakeChild(7001);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    const body = res.json();

    assert.deepStrictEqual(signals, [[orphanPid, 'SIGTERM']], 'the owned orphan is SIGTERMed exactly as before — no SIGKILL needed once it dies promptly');
    assert.equal(spawned, 1);
    assert.equal(res.statusCode, 200);
    assert.equal(body.pid, 7001);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// memda.boot_failure passthrough — statusWithDiagnostics's
// bootFailureForStatus() surfaces the daemon's own boot-failure.json ONLY
// when it's fresh (<=10min) AND the daemon is not currently running/ready.
test('getStatus(): fresh boot-failure.json + daemon not running -> boot_failure populated', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-bootfail-'));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      readBootFailureFn: () => ({
        phase: 'verify',
        code: 76,
        cause: 'deps_incomplete',
        missing: [{ name: 'left-pad', wanted: '^1.0.0' }],
        invalid: [],
        at: new Date().toISOString(),
      }),
    });

    const status = await supervisor.getStatus();
    assert.equal(status.running, false);
    assert.ok(status.bootFailure, 'bootFailure must be populated');
    assert.equal(status.bootFailure.cause, 'deps_incomplete');
    assert.equal(status.bootFailure.code, 76);
    assert.deepEqual(status.bootFailure.missing, ['left-pad']);
    assert.ok(status.bootFailure.at);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus(): stale boot-failure.json (>10min old) -> boot_failure null', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-bootfail-stale-'));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      readBootFailureFn: () => ({
        phase: 'verify',
        code: 76,
        cause: 'deps_incomplete',
        missing: [{ name: 'left-pad' }],
        invalid: [],
        at: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
      }),
    });

    const status = await supervisor.getStatus();
    assert.equal(status.running, false);
    assert.equal(status.bootFailure, null);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus(): fresh boot-failure.json but daemon running+ready -> boot_failure null', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-bootfail-running-'));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      nativeDeps: fastNativeDeps,
      readBootFailureFn: () => ({
        phase: 'verify',
        code: 76,
        cause: 'deps_incomplete',
        missing: [{ name: 'left-pad' }],
        invalid: [],
        at: new Date().toISOString(),
      }),
      spawnProcess() {
        return fakeChild(9999);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);

    const status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.bootFailure, null, 'a running/ready daemon must never surface a stale boot-failure report');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart checks an already-running Memda with a one-shot MCP probe', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  const probeSources = [];
  let spawned = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      nativeDeps: {
        async check() {
          return { ok: true, code: 'ok', message: 'Memda native dependencies are loadable.' };
        },
        async rebuild() {
          return { ok: true };
        },
        shouldRebuild() {
          return false;
        },
      },
      spawnProcess() {
        spawned += 1;
        return fakeChild(9999);
      },
      mcpReadyProbe: async ({ source }) => {
        probeSources.push(source);
        return { ok: true, toolCount: 12 };
      },
    });

    const first = fakeResponse();
    await supervisor.apiStart(null, first);
    assert.equal(first.statusCode, 200);
    assert.equal(spawned, 1);

    const second = fakeResponse();
    await supervisor.apiStart(null, second);
    const body = second.json();
    assert.equal(second.statusCode, 200);
    assert.equal(body.ok, true);
    assert.equal(body.pid, 9999);
    assert.equal(body.mcpReady.source, 'start_api_existing');
    assert.equal(spawned, 1);
    assert.deepEqual(probeSources, ['start_api', 'start_api_existing']);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart reports spawned-but-not-ready when Memda never serves MCP', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let spawned = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      nativeDeps: {
        async check() {
          return { ok: true, code: 'ok', message: 'Memda native dependencies are loadable.' };
        },
        async rebuild() {
          return { ok: true };
        },
        shouldRebuild() {
          return false;
        },
      },
      spawnProcess() {
        spawned += 1;
        return fakeChild(9999);
      },
      mcpReadyProbe: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:4901');
      },
      // The probe always throws, so readiness can never win the race: the deadline is the only
      // event that can produce this verdict.
      /* timing-keep: the injected probe always rejects, so no competing event can beat this deadline — it is the verdict producer */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 5,
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    const body = res.json();

    assert.equal(res.statusCode, 503);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'memda_mcp_ready_timeout');
    assert.equal(body.pid, 9999);
    assert.equal(body.mcpReady.ok, false);
    assert.match(body.message, /did not become MCP-ready/);
    assert.equal(spawned, 1);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('successful one-shot MCP probe clears stale start timeout diagnostics', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let probeHealthy = false;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      nativeDeps: {
        async check() {
          return { ok: true, code: 'ok', message: 'Memda native dependencies are loadable.' };
        },
        async rebuild() {
          return { ok: true };
        },
        shouldRebuild() {
          return false;
        },
      },
      spawnProcess() {
        return fakeChild(9999);
      },
      mcpReadyProbe: async () => {
        if (!probeHealthy) throw new Error('connect ECONNREFUSED 127.0.0.1:4901');
        return { ok: true, toolCount: 12 };
      },
      /* timing-keep: probeHealthy only flips after apiStart returns, so the deadline is the only event that can produce the 503 verdict */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 5,
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, 'memda_mcp_ready_timeout');

    probeHealthy = true;
    const ready = await supervisor.mcpReadyProbeOnce();
    assert.equal(ready.ok, true);

    const status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.lastStartError, null);
    assert.equal(status.mcpReady.ok, true);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus auto-self-heals a stale MCP-not-ready verdict once the daemon serves', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let probeHealthy = false;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4902,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'Memda native dependencies are loadable.' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      spawnProcess() { return fakeChild(9999); },
      mcpReadyProbe: async () => {
        if (!probeHealthy) throw new Error('connect ECONNREFUSED 127.0.0.1:4902');
        return { ok: true, toolCount: 12 };
      },
      /* timing-keep: probeHealthy only flips after the apiStart assertion, so the deadline is the only event that can produce the stale 503 verdict */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 5,
      mcpReadySelfHealIntervalMs: 0, // no throttle in test
    });

    // Startup probe times out (slow brain boot) → sticky not-ready verdict.
    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    assert.equal(res.json().code, 'memda_mcp_ready_timeout');

    // Daemon finishes booting and now serves MCP — but NOBODY calls mcpReadyProbeOnce.
    probeHealthy = true;

    // A plain status poll must re-probe and clear the stale verdict on its own.
    const status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.mcpReady.ok, true, 'getStatus should self-heal the stale not-ready verdict');
    assert.equal(status.lastStartError, null);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus does NOT re-probe when the verdict is already healthy', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  let probeCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4903,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      spawnProcess() { return fakeChild(9999); },
      mcpReadyProbe: async () => { probeCount += 1; return { ok: true, toolCount: 5 }; },
      // Happy path: the probe answers at once, so the whole-probe deadline is never reached —
      // the production default (30000ms, lib/memda-supervisor.js:273) applies.
      mcpReadyRetryMs: 5,
      mcpReadySelfHealIntervalMs: 0,
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res); // healthy → lastMcpReady.ok = true
    const after = probeCount;
    await supervisor.getStatus();
    await supervisor.getStatus();
    assert.equal(probeCount, after, 'a healthy verdict must not trigger extra self-heal probes');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('waitForMcpReady treats explicit probe failures as not ready', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      mcpReadyProbe: async () => ({
        ok: false,
        code: 'memda_mcp_missing_tool',
        message: 'memda_memory_status was not listed',
      }),
      /* timing-keep: the injected probe always fails, so no competing event can beat this deadline — it alone produces the not-ready verdict */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 5,
    });

    const ready = await supervisor.waitForMcpReady(9999, 'unit_probe_failure');

    assert.equal(ready.ok, false);
    assert.equal(ready.code, 'memda_mcp_ready_timeout');
    assert.match(ready.message, /memda_memory_status was not listed/);
    assert.equal(ready.lastError.code, 'memda_mcp_missing_tool');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('waitForMcpReady verifies initialize, tools/list, and memory status tool call', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));
  const methods = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(raw);
      methods.push(msg.method);
      let result;
      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'memda', version: 'test' },
        };
      } else if (msg.method === 'tools/list') {
        result = { tools: [{ name: 'memda_memory_status', inputSchema: { type: 'object', properties: {} } }] };
      } else if (msg.method === 'tools/call' && msg.params?.name === 'memda_memory_status') {
        result = { structuredContent: { ok: true }, content: [{ type: 'text', text: '{"ok":true}' }] };
      } else {
        result = { isError: true, content: [{ type: 'text', text: 'unexpected method' }] };
      }
      const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.listen(0, '127.0.0.1', resolve);
      server.once('error', reject);
    });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: server.address().port,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      // Happy path against a real loopback server that answers at once: the production
      // whole-probe default (30000ms, lib/memda-supervisor.js:273) is the hang guard here.
      mcpReadyRetryMs: 10,
    });

    const ready = await supervisor.waitForMcpReady(9999, 'unit_default_probe');

    assert.equal(ready.ok, true);
    assert.equal(ready.memoryStatusOk, true);
    assert.deepEqual(methods, ['initialize', 'tools/list', 'tools/call']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('fresh heartbeat + failing probes past threshold degrades status but never kills', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-monitor-'));
  const alive = new Set();
  const probeSources = [];
  let nextPid = 9100;
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4991,
      instanceTag: 'monitor-test',
      processOps,
      // Heartbeat always fresh — the daemon's main thread is alive and ticking
      // even though every MCP tool-call probe below fails (e.g. busy with
      // initialIngest). The whole point: this must never get killed.
      readHeartbeat: () => ({ ok: true, ageMs: 50 }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpReadyProbe: async ({ source }) => {
        probeSources.push(source);
        throw Object.assign(new Error('daemon accepted TCP but did not answer MCP'), { code: 'ETIMEDOUT' });
      },
      mcpReadyTimeoutMs: 0,
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
      // getStatus() self-heals a sticky not-ready verdict by re-probing; since
      // this test never recovers, disable that so consecutive_failures below
      // reflects only the explicit runMcpReadinessCheck() calls.
      mcpReadySelfHealIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    supervisor.spawnMemda('unit-monitor');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1, 'MCP probe failures alone must never trigger a kill, no matter how many');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 0);
    assert.equal(status.mcpMonitor.consecutive_failures, 5);
    assert.equal(status.mcpMonitor.heartbeat_ms_ago, 50);
    assert.ok(status.mcpMonitor.degraded_since, 'degraded_since should be set once past the failure threshold');
    assert.equal(status.mcpMonitor.last_kill_reason, null);
    // Incident-worthy: memda-repair.js classifies off mcpReady.ok, which stays
    // false, so the failure remains user-visible without a kill.
    assert.equal(status.mcpReady.ok, false);
    assert.deepEqual(probeSources, [
      'continuous_watchdog',
      'continuous_watchdog',
      'continuous_watchdog',
      'continuous_watchdog',
      'continuous_watchdog',
    ]);
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// A read-only status poll (getStatus()'s self-heal re-probe of a
// sticky not-ready verdict) must NEVER mutate consecutiveMcpFailures/
// degradedSince — only the monitor loop's OWN scheduled tick
// (runMcpReadinessCheck() with default trackCounters) may. Before the fix,
// every getStatus() call while not-ready ran the exact same counter-mutating
// code as a real monitor tick, so a user refreshing /api/services/status
// repeatedly could push consecutive_failures toward the degraded threshold
// on its own.
test('status polls never mutate consecutiveMcpFailures/degradedSince — only the monitor tick does', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-statuspoll-'));
  const alive = new Set();
  let nextPid = 40000;
  let probeCalls = 0;
  const processOps = {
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

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4998,
      instanceTag: 'statuspoll-test',
      processOps,
      readHeartbeat: () => ({ ok: true, ageMs: 50 }), // fresh — never a liveness kill
      mcpReadyProbe: async () => { probeCalls += 1; throw new Error('not ready yet'); },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 0, // no automatic interval — drive ticks explicitly
      mcpMonitorFailureThreshold: 3,
      mcpMonitorStartupGraceMs: 0,
      mcpReadySelfHealIntervalMs: 0, // self-heal fires on every getStatus() call, no throttle
      // Avoid a real (if instantly-refused) loopback connect attempt on
      // every trackCounters:true tick — irrelevant to this test.
      checkForegroundLedger: async () => ({ ok: true, ledgerError: null }),
    });

    supervisor.spawnMemda('unit-statuspoll');

    // A user hammering the services page: 10 consecutive status polls while
    // the daemon is not yet MCP-ready. Each one runs the self-heal re-probe
    // (probeCalls advances), but must never move the shared counters.
    let status;
    for (let i = 0; i < 10; i += 1) {
      status = await supervisor.getStatus();
    }
    assert.ok(probeCalls >= 10, 'the self-heal probe itself still runs on every status poll');
    assert.equal(status.mcpMonitor.consecutive_failures, 0, 'status polls must never move consecutiveMcpFailures');
    assert.equal(status.mcpMonitor.degraded_since, null, 'status polls must never set degradedSince');
    assert.equal(status.mcpMonitor.checks, 0, 'status polls must never advance the monitor tick counter');

    // The monitor loop's OWN tick (what the setInterval actually calls) is
    // the only thing allowed to move these counters.
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.consecutive_failures, 3, 'a real monitor tick still counts as before');
    assert.equal(status.mcpMonitor.checks, 3);
    assert.ok(status.mcpMonitor.degraded_since, 'degraded_since should be set once past the failure threshold via real ticks');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// An ADOPTED daemon (already running at boot / discovered via
// pid-file — never spawned by THIS process, so no child.on('exit') is
// possible for it) must still get restart-on-death supervision instead of
// silently vanishing. The interval monitor's own isAlive(adoptedPid) poll
// (kill(pid,0) each tick) is the only liveness signal available for it.
test('an adopted pid-file daemon that disappears is detected and scheduled for restart', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-adopt-'));
  const adoptedPid = 50123;
  fs.writeFileSync(path.join(configDir, 'memda.pid'), String(adoptedPid));
  const alive = new Set([adoptedPid]);
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return [{ pid: adoptedPid, ppid: 1, command: 'Memda adopt-test' }]; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4999,
      instanceTag: 'adopt-test',
      processOps,
      readHeartbeat: () => ({ ok: true, ageMs: 50 }),
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0, // drive ticks explicitly for a deterministic test
      mcpMonitorStartupGraceMs: 0,
      // Avoid a real (if instantly-refused) loopback connect attempt on
      // every trackCounters:true tick — irrelevant to this test.
      checkForegroundLedger: async () => ({ ok: true, ledgerError: null }),
    });

    // Nothing has been spawned by this process — getStatus() must discover
    // and ADOPT the pid-file daemon (no child.on('exit') watcher possible).
    let status = await supervisor.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.pid, adoptedPid);
    assert.equal(status.pidSource, 'pid_file');
    assert.equal(status.mcpMonitor.adopted_pid, adoptedPid);

    // A monitor tick while it's still alive: tracked, no restart scheduled.
    await supervisor.runMcpReadinessCheck();
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null);
    assert.equal(status.mcpMonitor.crash_streak, 0);

    // The adopted daemon vanishes (no exit event fires — we never forked it).
    alive.delete(adoptedPid);
    const result = await supervisor.runMcpReadinessCheck();
    assert.deepEqual(result, { ok: false, skipped: 'no_live_process' });

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'the ESRCH must be treated as an ordinary crash');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000, 'streak 1 -> base delay, same as a spawned child crash');
    assert.ok(status.mcpMonitor.next_restart_at, 'a retry timer must be pending, exactly like a spawned child exit');
    assert.equal(status.mcpMonitor.adopted_pid, null, 'adoption tracking is cleared once handled');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a present-but-stale heartbeat past grace triggers a recovery kill regardless of probe outcome', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-monitor-stale-'));
  const alive = new Set();
  let nextPid = 9500;
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4995,
      instanceTag: 'monitor-stale-test',
      processOps,
      // Heartbeat file exists but is way past the 10s stale threshold below —
      // the main thread is provably wedged. The probe SUCCEEDING must not
      // save it: a wedged event loop cannot truthfully answer MCP either way,
      // and a stale-but-present file kills unconditionally.
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 12, source }),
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

    supervisor.spawnMemda('unit-stale');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'a stale-but-present heartbeat file must trigger exactly one recovery kill');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 1);
    assert.equal(status.mcpMonitor.last_kill_reason, 'heartbeat_stale');
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a missing heartbeat past grace corroborated by a failing probe triggers a kill', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-monitor-missing-'));
  const alive = new Set();
  let nextPid = 9600;
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4996,
      instanceTag: 'monitor-missing-test',
      processOps,
      readHeartbeat: () => ({ ok: false, code: 'missing' }),
      mcpReadyProbe: async ({ source }) => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', source });
      },
      // The recovery respawn's own waitForMcpReady will never succeed (the
      // probe always throws) — keep its deadline short so the test doesn't
      // sit through the default 30s timeout.
      /* timing-keep: the probe always throws, so the recovery respawn's wait can never succeed — this deadline is the only event that ends it */
      mcpReadyTimeoutMs: 50,
      mcpReadyRetryMs: 10,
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
    });

    supervisor.spawnMemda('unit-missing');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'missing heartbeat corroborated by a failing probe must kill');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 1);
    assert.equal(status.mcpMonitor.last_kill_reason, 'heartbeat_missing_probe_failing');
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a missing heartbeat alongside a successful probe is a fail-safe no-kill', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-monitor-failsafe-'));
  const alive = new Set();
  let nextPid = 9700;
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4997,
      instanceTag: 'monitor-failsafe-test',
      processOps,
      readHeartbeat: () => ({ ok: false, code: 'missing' }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 12, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 1,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
    });

    supervisor.spawnMemda('unit-failsafe');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1, 'a healthy probe must save an ambiguous missing-heartbeat verdict (fail-safe toward availability)');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 0);
    assert.equal(status.mcpMonitor.heartbeat_ms_ago, null);
    assert.equal(status.mcpMonitor.last_kill_reason, null);
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// Sleep/wake guard. Both the monitor's own setInterval
// and Memda's heartbeat-writer interval stop firing during macOS sleep and
// are equally "overdue" on wake — a naive staleness check races the two and
// can SIGTERM a healthy daemon. These tests use the injectable `now` clock
// seam to simulate a large monitor tick gap (the wall clock jumping forward
// far more than the configured monitor interval) without any real sleep.
function wakeGuardProcessOps(alive) {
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
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
  };
}

test('wake-guard(a): a large monitor tick gap suppresses a simultaneous stale-heartbeat kill', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-wake-a-'));
  const alive = new Set();
  let nextPid = 9800;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;
  let heartbeatAgeMs = 100; // fresh, pre-sleep

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5001,
      instanceTag: 'wake-guard-a-test',
      processOps: wakeGuardProcessOps(alive),
      now: () => currentNow,
      readHeartbeat: () => ({ ok: true, ageMs: heartbeatAgeMs }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 5000,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-wake-a');
    assert.equal(spawnCount, 1);

    // Tick 1: baseline — fresh heartbeat, no prior tick to compare against yet.
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1);
    assert.equal((await supervisor.getStatus()).mcpMonitor.liveness_wake_grace_until, null);

    // Simulate sleep: the wall clock jumps 10 minutes forward. The heartbeat
    // file's mtime is unchanged (its writer was asleep too), so it now reads
    // as very stale relative to the jumped clock.
    currentNow += 10 * 60 * 1000;
    heartbeatAgeMs = 10 * 60 * 1000 + 5000;

    // Tick 2: the monitor's OWN tick gap (600000ms >> max(3*5000,30000)=30000)
    // must be detected and must suppress the kill despite the stale heartbeat.
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1, 'a detected sleep/wake gap must suppress the simultaneous stale-heartbeat kill');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 0);
    assert.equal(status.mcpMonitor.last_kill_reason, null);
    assert.equal(status.mcpMonitor.liveness_wake_grace_until, new Date(currentNow + 10_000).toISOString());
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('wake-guard(b): once the wake grace expires, a still-stale heartbeat kills', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-wake-b-'));
  const alive = new Set();
  let nextPid = 9900;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;
  let heartbeatAgeMs = 100;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5002,
      instanceTag: 'wake-guard-b-test',
      processOps: wakeGuardProcessOps(alive),
      now: () => currentNow,
      readHeartbeat: () => ({ ok: true, ageMs: heartbeatAgeMs }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 5000,
      mcpMonitorRestartCooldownMs: 0,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-wake-b');

    // Tick 1: baseline.
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1);

    // Tick 2: sleep/wake gap detected, stale heartbeat, kill suppressed —
    // grace now runs until currentNow + livenessStaleMs.
    currentNow += 10 * 60 * 1000;
    heartbeatAgeMs = 10 * 60 * 1000 + 5000;
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1, 'still within grace — must not kill yet');

    // Tick 3: advance past the grace deadline. The heartbeat is STILL stale
    // (the writer really is wedged, not just asleep) — now the kill proceeds.
    currentNow += 11_000; // > livenessStaleMs (10s) past the grace was set
    heartbeatAgeMs += 11_000;
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'once the wake grace has expired, a still-stale heartbeat must kill');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 1);
    assert.equal(status.mcpMonitor.last_kill_reason, 'heartbeat_stale');
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('wake-guard(c): a fresh heartbeat during the wake grace is never killed regardless of the grace', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-wake-c-'));
  const alive = new Set();
  let nextPid = 10000;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;
  let heartbeatAgeMs = 100;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5003,
      instanceTag: 'wake-guard-c-test',
      processOps: wakeGuardProcessOps(alive),
      now: () => currentNow,
      readHeartbeat: () => ({ ok: true, ageMs: heartbeatAgeMs }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 5000,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-wake-c');

    // Tick 1: baseline.
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1);

    // Tick 2: gap detected, heartbeat stale, kill suppressed — grace set.
    currentNow += 10 * 60 * 1000;
    heartbeatAgeMs = 10 * 60 * 1000 + 5000;
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1);
    const graceUntil = (await supervisor.getStatus()).mcpMonitor.liveness_wake_grace_until;
    assert.ok(graceUntil);

    // Tick 3: still inside the grace window, but the heartbeat writer has now
    // caught up (fresh heartbeat) — must never kill, grace or not.
    currentNow += 2000;
    heartbeatAgeMs = 50;
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 1, 'a fresh heartbeat must never be killed, independent of the wake-grace window');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.recoveries, 0);
    assert.equal(status.mcpMonitor.last_kill_reason, null);
    // Grace bookkeeping is untouched by a non-stale tick — still the same deadline.
    assert.equal(status.mcpMonitor.liveness_wake_grace_until, graceUntil);
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('continuous MCP readiness does not restart a live daemon during startup grace (heartbeat file missing is fine)', async (t) => {
  // The grace check reads Date.now() against the spawn instant
  // (lib/memda-supervisor.js:1183, :2138). Freezing Date makes spawn and check the same
  // instant, so the production default grace (30000 ms, :362) applies at any host speed.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-grace-'));
  const alive = new Set();
  let probes = 0;
  let heartbeatReads = 0;
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4993,
      instanceTag: 'monitor-grace-test',
      processOps: {
        pid: 1111,
        kill(pid, signal) {
          if (signal === 0 || signal === undefined) {
            if (!alive.has(pid)) throw new Error('ESRCH');
            return;
          }
          alive.delete(pid);
        },
        async findPidsByExactCommand() { return []; },
        async listPidsWithPpid() { return []; },
        async findListeningPidsByExactCommand() { return []; },
      },
      spawnProcess() {
        alive.add(9200);
        return fakeChild(9200);
      },
      mcpReadyProbe: async () => { probes += 1; throw new Error('not ready'); },
      // Missing heartbeat file during grace must be a complete no-op
      // — the check should short-circuit before it is ever consulted.
      readHeartbeat: () => { heartbeatReads += 1; return { ok: false, code: 'missing' }; },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 1,
    });
    supervisor.spawnMemda('unit-grace');
    const result = await supervisor.runMcpReadinessCheck();
    assert.deepEqual(result, { ok: false, skipped: 'startup_grace' });
    assert.equal(probes, 0);
    assert.equal(heartbeatReads, 0, 'a missing heartbeat file during startup grace must not even be consulted');
    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.last_outcome, 'startup_grace');
    assert.equal(status.mcpMonitor.consecutive_failures, 0);
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('continuous MCP readiness replaces malformed numeric settings with bounded defaults', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-config-'));
  const alive = new Set();
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4994,
      instanceTag: 'monitor-config-test',
      processOps: {
        pid: 1111,
        kill(pid, signal) {
          if (signal === 0 || signal === undefined) {
            if (!alive.has(pid)) throw new Error('ESRCH');
            return;
          }
          alive.delete(pid);
        },
        async findPidsByExactCommand() { return []; },
        async listPidsWithPpid() { return []; },
        async findListeningPidsByExactCommand() { return []; },
      },
      spawnProcess() {
        alive.add(9300);
        return fakeChild(9300);
      },
      mcpMonitorIntervalMs: Number.NaN,
      mcpMonitorProbeTimeoutMs: Number.POSITIVE_INFINITY,
      mcpMonitorFailureThreshold: Number.NaN,
      mcpMonitorRestartCooldownMs: Number.NaN,
      mcpMonitorStartupGraceMs: Number.NaN,
      // Not a deadline this test waits on: the value is echoed back as the startup grace
      // (asserted at monitor.startup_grace_ms below), so the literal IS the assertion subject.
      /* timing-keep: the literal is the assertion subject (monitor.startup_grace_ms), not a timer anyone waits on — no competing event exists */
      mcpReadyTimeoutMs: 12_345,
      livenessStaleMs: Number.NaN,
    });
    supervisor.spawnMemda('unit-config');

    const monitor = (await supervisor.getStatus()).mcpMonitor;
    assert.equal(monitor.interval_ms, 5000);
    // Raised 2000 -> 8000, above the 5000ms MCP tool budget the probe
    // exercises.
    assert.equal(monitor.probe_timeout_ms, 8000);
    assert.equal(monitor.failure_threshold, 3);
    assert.equal(monitor.restart_cooldown_ms, 60_000);
    assert.equal(monitor.startup_grace_ms, 12_345);
    assert.equal(monitor.liveness_stale_ms, 90_000);
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('liveness stale threshold clamps into [10s, 1h] and honors MEMDA_LIVENESS_STALE_MS', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-liveness-clamp-'));
  const origEnv = process.env.MEMDA_LIVENESS_STALE_MS;
  const cheapNativeDeps = {
    async check() { return { ok: true, code: 'ok', message: 'ok' }; },
    async rebuild() { return { ok: true }; },
    shouldRebuild() { return false; },
  };
  try {
    delete process.env.MEMDA_LIVENESS_STALE_MS;
    const tooLow = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4998,
      instanceTag: 'liveness-clamp-low',
      processOps: inertProcessOps(),
      nativeDeps: cheapNativeDeps,
      livenessStaleMs: 1,
    });
    assert.equal((await tooLow.getStatus()).mcpMonitor.liveness_stale_ms, 10_000);

    const tooHigh = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4999,
      instanceTag: 'liveness-clamp-high',
      processOps: inertProcessOps(),
      nativeDeps: cheapNativeDeps,
      livenessStaleMs: 999_999_999,
    });
    assert.equal((await tooHigh.getStatus()).mcpMonitor.liveness_stale_ms, 3_600_000);

    process.env.MEMDA_LIVENESS_STALE_MS = '45000';
    const fromEnv = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5000,
      instanceTag: 'liveness-clamp-env',
      processOps: inertProcessOps(),
      nativeDeps: cheapNativeDeps,
    });
    assert.equal((await fromEnv.getStatus()).mcpMonitor.liveness_stale_ms, 45_000);
  } finally {
    if (origEnv === undefined) delete process.env.MEMDA_LIVENESS_STALE_MS;
    else process.env.MEMDA_LIVENESS_STALE_MS = origEnv;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('startup per-request MCP timeout is raised from 1000ms to 5000ms', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-request-timeout-'));
  const methods = [];
  // The per-request budget the probe hands to the transport IS the property this test
  // names, so it is asserted structurally (a recorded argument) rather than by making a
  // slow server beat a 1000ms clock: the old proof was a wall-clock race.
  const requestTimeouts = [];
  const requestMcpJson = async (message, opts = {}) => {
    requestTimeouts.push(opts.timeoutMs);
    methods.push(message.method);
    if (message.method === 'initialize') {
      return {
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'memda', version: 'test' },
        },
      };
    }
    if (message.method === 'tools/list') {
      return { result: { tools: [{ name: 'memda_memory_status', inputSchema: { type: 'object', properties: {} } }] } };
    }
    return { result: { structuredContent: { ok: true }, content: [{ type: 'text', text: '{"ok":true}' }] } };
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4904,
      instanceTag: 'primary',
      processOps: inertProcessOps([9999]),
      requestMcpJson,
      mcpReadyRetryMs: 10,
    });

    const ready = await supervisor.waitForMcpReady(9999, 'request_timeout_default');
    assert.equal(ready.ok, true, JSON.stringify(ready));
    assert.equal(ready.attempts, 1);
    assert.deepEqual(methods, ['initialize', 'tools/list', 'tools/call']);
    assert.deepEqual(
      requestTimeouts,
      [5000, 5000, 5000],
      'every per-request MCP call must carry the raised 5000ms budget, not the old 1000ms one',
    );
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('concurrent readiness checks coalesce and intentionally stopped state blocks recovery', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-coalesce-'));
  const alive = new Set();
  let nextPid = 9200;
  let spawnCount = 0;
  let watchdogProbes = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4992,
      instanceTag: 'coalesce-test',
      processOps,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpReadyProbe: async ({ source }) => {
        if (source === 'mcp_readiness_recovery') return { ok: true, toolCount: 34 };
        watchdogProbes += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw Object.assign(new Error('readiness timeout'), { code: 'ETIMEDOUT' });
      },
      mcpReadyTimeoutMs: 0,
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 1,
      mcpMonitorRestartCooldownMs: 60_000,
      mcpMonitorStartupGraceMs: 0,
    });

    supervisor.spawnMemda('unit-coalesce');
    await Promise.all(Array.from({ length: 20 }, () => supervisor.runMcpReadinessCheck()));
    assert.equal(watchdogProbes, 1, 'concurrent checks must share one readiness probe');
    assert.equal(spawnCount, 2, 'concurrent failures must cause one restart');

    await supervisor.stopForProcessExit('intentional-stop');
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'an intentionally stopped supervisor must not recover');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// backoff-forever restart policy. Replaces the old "5 restarts in
// 300s -> intentionallyStopped=true forever" latch with capped, jittered,
// EXPONENTIAL backoff that retries FOREVER. These tests use `t.mock.timers`
// (Node's built-in timer mock, node:test) to fast-forward through backoff
// delays up to the 300s cap without any real wall-clock wait — but ONLY in
// tests that never exercise killAll()/waitForPortFree() (those use real
// sockets/timers internally and are exercised elsewhere in this file with
// tiny real millisecond delays, matching the existing supervisor test style).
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
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
  };
}

// Fast, synchronous native-dependency check for tests that use `t.mock.timers`
// — the real default (checkMemdaNativeDeps) shells out via execFile(), and
// execFile's own timeout enforcement relies on the SAME global setTimeout
// these tests mock, so it can hang instead of ever resolving.
const fastNativeDeps = {
  async check() { return { ok: true, code: 'ok', message: 'ok' }; },
  async rebuild() { return { ok: true }; },
  shouldRebuild() { return false; },
};

test('rapid crashes back off exponentially forever (rng=1) and never latch — a retry timer is always pending while dead', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-backoff-'));
  const alive = new Set();
  const children = [];
  let nextPid = 20000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5101,
      instanceTag: 'backoff-test',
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

    supervisor.spawnMemda('unit-backoff');
    assert.equal(spawnCount, 1);

    // 5s,10s,20s,40s,80s,160s,300s,300s… — full jitter with rng() pinned to 1
    // returns the range ceiling exactly (see computeBackoffDelayMs()).
    const expectedDelays = [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const current = children[children.length - 1];
      current.emit('exit', 1, null);

      const status = await supervisor.getStatus();
      assert.equal(status.mcpMonitor.crash_streak, i + 1, `streak after crash ${i + 1}`);
      assert.equal(status.mcpMonitor.restart_backoff_ms, expectedDelays[i], `backoff after crash ${i + 1}`);
      assert.ok(status.mcpMonitor.next_restart_at, 'a retry timer must always be pending while dead');
      assert.equal(supervisor.isIntentionallyStopped(), false, 'must never latch dead, no matter how many crashes');

      t.mock.timers.tick(expectedDelays[i]);
      assert.equal(spawnCount, i + 2, `respawned after crash ${i + 1}`);
    }

    // Restore real timers before cleanup — killAll()'s own poll loop uses a
    // real setTimeout internally, which would otherwise hang waiting on a
    // mock timer nothing ever ticks again.
    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('once the child has been ready for the streak-reset window, the next crash starts a fresh streak at the base delay', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-streak-reset-'));
  const alive = new Set();
  const children = [];
  let nextPid = 21000;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5102,
      instanceTag: 'streak-reset-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      now: () => currentNow,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-streak-reset');
    assert.equal(spawnCount, 1);

    // First crash: streak 1, base delay.
    children[0].emit('exit', 1, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000);

    t.mock.timers.tick(5000);
    currentNow += 5000;
    assert.equal(spawnCount, 2);

    // The new child becomes MCP-ready and stays up for >= the streak-reset
    // window (default 600000ms) before crashing again.
    const ready = await supervisor.mcpReadyProbeOnce({ pid: children[1].pid });
    assert.equal(ready.ok, true);
    currentNow += 600_000 + 1000;

    children[1].emit('exit', 1, null);
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'streak must reset after a long healthy run');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000, 'a reset streak restarts at the base delay again');

    t.mock.timers.tick(5000);
    assert.equal(spawnCount, 3);

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('exit codes 75 and 9 restart WITHOUT bumping crashStreak but WITH their own growing exemptStreak backoff, and are counted for visibility', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-exempt-exit-'));
  const alive = new Set();
  const children = [];
  let nextPid = 23000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5104,
      instanceTag: 'exempt-exit-test',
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

    supervisor.spawnMemda('unit-exempt');
    assert.equal(spawnCount, 1);

    children[0].emit('exit', 75, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'exit code 75 (storage migration) must not count as a crash');
    assert.equal(status.mcpMonitor.exempt_exit_count, 1);
    assert.equal(status.mcpMonitor.exempt_streak, 1);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000, 'first exempt exit of a streak still restarts at the base delay');

    t.mock.timers.tick(5000);
    assert.equal(spawnCount, 2);

    children[1].emit('exit', 9, null);
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'exit code 9 (self-detected wedge) must not count as a crash');
    assert.equal(status.mcpMonitor.exempt_exit_count, 2);
    assert.equal(status.mcpMonitor.exempt_streak, 2);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 10000, 'a SECOND consecutive exempt exit backs off further instead of staying flat');

    t.mock.timers.tick(10000);
    assert.equal(spawnCount, 3);

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('recovery kills (and their own expected exit) never bump crashStreak; the 4th recovery within 30 minutes shifts to the backoff schedule', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-recovery-budget-'));
  const alive = new Set();
  const childrenByPid = new Map();
  let nextPid = 22000;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if ((signal === 'SIGTERM' || signal === 'SIGKILL') && alive.has(pid)) {
        alive.delete(pid);
        // Simulate a real child_process: the 'exit' event fires asynchronously
        // after the kill, so the exit handler's recoveryExitPid guard is
        // actually exercised (not just assumed).
        const c = childrenByPid.get(pid);
        if (c) queueMicrotask(() => c.emit('exit', null, signal));
      }
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5103,
      instanceTag: 'recovery-budget-test',
      processOps,
      now: () => currentNow,
      // Heartbeat always stale -> every check wants a recovery kill.
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }),
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      restartRng: () => 1,
      // Generous enough that the real (unmocked) scheduled restart doesn't fire out
      // from under the "still pending" assertions below before the next getStatus()
      // await chain resolves. This gap is real wall-clock (scheduleRestart() has no
      // injectable clock, unlike `now` above), so under host scheduling contention the
      // JS turn between the 4th recovery's scheduleRestart() call and this test's own
      // getStatus() a few lines later can itself burn real milliseconds -- 500ms left
      // no margin. Widened via this existing option (never a product default: the
      // module default is 5000ms already; this only raises what the FIXTURE injects).
      restartBackoffBaseMs: 6000,
      restartBackoffCapMs: 30000,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        childrenByPid.set(pid, c);
        return c;
      },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 0,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-recovery-budget');
    assert.equal(spawnCount, 1);

    for (let i = 1; i <= 3; i += 1) {
      currentNow += 1000;
      await supervisor.runMcpReadinessCheck();
      assert.equal(spawnCount, i + 1, `legitimate recovery #${i} respawns immediately`);
    }

    const statusAfterThree = await supervisor.getStatus();
    assert.equal(statusAfterThree.mcpMonitor.crash_streak, 0, 'ordinary recoveries (and their own expected exits) never bump crashStreak');
    assert.equal(statusAfterThree.mcpMonitor.recoveries, 3);
    assert.equal(statusAfterThree.mcpMonitor.recovery_count_window, 3);

    // 4th recovery inside the 30-minute window: the kill still happens (the
    // daemon really is wedged) but the respawn shifts to the backoff
    // schedule instead of an immediate kill+respawn.
    currentNow += 1000;
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 4, 'the kill still happens but the respawn is deferred, not immediate');

    const statusAfterFour = await supervisor.getStatus();
    assert.equal(statusAfterFour.mcpMonitor.crash_streak, 1, 'past the recovery budget, the situation folds into the crash backoff streak');
    assert.equal(statusAfterFour.mcpMonitor.restart_backoff_ms, 6000);
    assert.ok(statusAfterFour.mcpMonitor.next_restart_at, 'a retry timer must be pending — never a latched dead state');

    // Wait on the EVENT (the 5th spawn) rather than sleeping a fixed window past the
    // backoff -- scheduleRestart() runs on a real timer, so a fixed sleep is a race against
    // host scheduling; the wait itself is bounded only by the tier hang guard.
    await sharedWaitFor(() => spawnCount === 5, { intervalMs: 50, label: 'deferred respawn' });
    assert.equal(spawnCount, 5, 'the deferred respawn eventually happens');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the recovery cooldown skip leaves the supervisor armed — never the old silent-disarm latch', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-rate-limit-armed-'));
  const alive = new Set();
  let nextPid = 24000;
  let spawnCount = 0;
  let currentNow = 1_700_000_000_000;
  const processOps = backoffProcessOps(alive);

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5105,
      instanceTag: 'rate-limit-armed-test',
      processOps,
      now: () => currentNow,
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

    supervisor.spawnMemda('unit-rate-limit-armed');
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'first stale-heartbeat tick recovers');

    // Still within the 60s cooldown between recoveries.
    currentNow += 1000;
    const result = await supervisor.runMcpReadinessCheck();
    assert.deepEqual(result, { ok: false, skipped: 'restart_cooldown' });

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.last_outcome, 'restart_cooldown');
    assert.equal(supervisor.isIntentionallyStopped(), false, 'the cooldown skip must never disarm the supervisor');

    // Not a permanent latch: once the cooldown elapses, the monitor keeps
    // retrying on its own — this is the replacement for the old
    // `memda_mcp_recovery_rate_limited` branch that silently set
    // intentionallyStopped=true with nothing left to bring it back. Advance
    // the clock in steps under the sleep/wake guard's own gap threshold
    // (>30s between ticks looks like the machine slept — see
    // runMcpReadinessCheck) so this deliberate fast-forward isn't itself
    // mistaken for a sleep/wake gap and doesn't suppress the very kill this
    // test is trying to observe.
    for (let i = 0; i < 3; i += 1) {
      currentNow += 25_000;
      await supervisor.runMcpReadinessCheck();
    }
    assert.equal(spawnCount, 3, 'once the cooldown elapses the supervisor keeps retrying — never permanently disarmed');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiRestart resets crashStreak and recovery history to a clean slate', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-apirestart-reset-'));
  const alive = new Set();
  const children = [];
  let nextPid = 25000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5106,
      instanceTag: 'primary',
      processOps: backoffProcessOps(alive),
      restartRng: () => 1,
      // Below 100ms, restartBackoffBaseMs clamps up to its 100ms floor — use
      // values that survive the clamp so the assertions below are exact.
      restartBackoffBaseMs: 100,
      restartBackoffCapMs: 1000,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-apirestart-reset');
    children[0].emit('exit', 1, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 100);

    await sharedWaitFor(() => spawnCount === 2, { label: 'first crash-backoff respawn' });
    assert.equal(spawnCount, 2);

    children[1].emit('exit', 1, null);
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 2);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 200);

    await sharedWaitFor(() => spawnCount === 3, { label: 'second crash-backoff respawn' });
    assert.equal(spawnCount, 3);

    const res = fakeResponse();
    await supervisor.apiRestart(null, res);
    assert.equal(res.statusCode, 200);
    assert.equal(spawnCount, 4);

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'apiRestart clears the crash streak');
    assert.equal(status.mcpMonitor.recovery_count_window, 0);

    const currentChild = children[children.length - 1];
    currentChild.emit('exit', 1, null);
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'streak restarts from 1 after apiRestart');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 100);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('invariant: a dead child that is not intentionally stopped always has a restart timer pending', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-invariant-'));
  const alive = new Set();
  const children = [];
  let nextPid = 26000;
  let spawnCount = 0;
  let supervisor;

  async function assertInvariant(label) {
    const status = await supervisor.getStatus();
    if (!status.running && !supervisor.isIntentionallyStopped()) {
      assert.ok(status.mcpMonitor.next_restart_at, `${label}: dead + armed must have a pending restart timer`);
    }
    return status;
  }

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5107,
      instanceTag: 'invariant-test',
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

    supervisor.spawnMemda('unit-invariant');
    await assertInvariant('after spawn (running)');

    children[0].emit('exit', 1, null);
    await assertInvariant('after ordinary crash');
    t.mock.timers.tick(5000);
    await assertInvariant('after respawn from crash');
    assert.equal(spawnCount, 2);

    children[1].emit('exit', 75, null);
    await assertInvariant('after exempt-code crash');
    t.mock.timers.tick(5000);
    await assertInvariant('after respawn from exempt exit');
    assert.equal(spawnCount, 3);

    children[2].emit('exit', 1, null);
    await assertInvariant('after another ordinary crash');
    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 2, 'the exempt exit in between must not have advanced the streak');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
    const stoppedStatus = await supervisor.getStatus();
    assert.equal(stoppedStatus.running, false);
    assert.equal(supervisor.isIntentionallyStopped(), true, 'an intentional stop is exempt from the invariant by design');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the old crash-loop giveup message no longer exists in the supervisor', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-supervisor.js'), 'utf8');
  assert.ok(!/stopped retrying/i.test(src), 'the old "stopped retrying" giveup message must be fully removed');
});

// ---------------------------------------------------------------------------
//
// Critical: spawnMemda() failing — either a synchronous throw or an
// async `error` event — used to leave Memda dead forever with no retry
// timer pending, at three distinct call sites: the exit-handler's scheduled
// respawn (via scheduleRestart's timer), the recovery flow's direct
// respawn, and (new) an entirely unhandled `error` event on the child that
// could crash CTM itself via Node's default "throw on unhandled error event"
// behavior.
// ---------------------------------------------------------------------------

test('a synchronous spawnProcess throw during the crash-exit reschedule bumps the streak and reschedules instead of escaping', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-a1-'));
  const alive = new Set();
  const children = [];
  let nextPid = 30000;
  let spawnCount = 0;
  let throwOnNextSpawn = false;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5110,
      instanceTag: 'a1-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        if (throwOnNextSpawn) {
          throwOnNextSpawn = false;
          throw new Error('spawn EPERM');
        }
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-a1');
    assert.equal(spawnCount, 1);

    alive.delete(children[0].pid);
    children[0].emit('exit', 1, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000);

    // The scheduled respawn attempt itself throws synchronously.
    throwOnNextSpawn = true;
    t.mock.timers.tick(5000);
    assert.equal(spawnCount, 1, 'the failed spawn attempt must not count as a successful spawn');

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 2, 'a failed respawn attempt bumps the streak like an ordinary crash');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 10000, 'backoff grows on the failure — never hot-loops');
    assert.ok(status.mcpMonitor.next_restart_at, 'a retry timer must still be pending after the failed spawn attempt');
    assert.equal(supervisor.isIntentionallyStopped(), false);

    // The rescheduled attempt succeeds normally.
    t.mock.timers.tick(10000);
    assert.equal(spawnCount, 2, 'the rescheduled attempt eventually succeeds');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('an async spawn `error` event during the exempt-exit reschedule bumps the streak and keeps retrying', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-a2-'));
  const alive = new Set();
  const children = [];
  let nextPid = 31000;
  let spawnCount = 0;
  let nextSpawnErrors = false;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5111,
      instanceTag: 'a2-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        if (nextSpawnErrors) {
          nextSpawnErrors = false;
          // Simulate Node's real behavior: spawn() returns a child object
          // synchronously, then the underlying OS spawn failure (e.g.
          // ENOENT) surfaces asynchronously as an `error` event. The process
          // never really came up, so it's never added to `alive`.
          queueMicrotask(() => c.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        } else {
          alive.add(pid);
        }
        return c;
      },
    });

    supervisor.spawnMemda('unit-a2');
    assert.equal(spawnCount, 1);

    // Exempt exit code -> restart at base delay, streak untouched.
    alive.delete(children[0].pid);
    children[0].emit('exit', 75, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0);
    assert.equal(status.mcpMonitor.exempt_exit_count, 1);

    // The exempt restart's own respawn attempt fails asynchronously via
    // `error` — before this fix, NOTHING listened for it.
    nextSpawnErrors = true;
    t.mock.timers.tick(5000);
    // Let the queued microtask (the async `error` event) actually run.
    await new Promise((resolve) => setImmediate(resolve));

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'a failed respawn attempt is a real crash, even right after an exempt exit');
    assert.ok(status.mcpMonitor.next_restart_at, 'a retry timer must be pending after the async spawn error');
    assert.equal(supervisor.isIntentionallyStopped(), false, 'the async error event must never take the whole process down');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a synchronous spawnProcess throw during the recovery respawn bumps the streak instead of leaving Memda dead forever', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-a3-'));
  const alive = new Set();
  const children = [];
  let nextPid = 32000;
  let spawnCount = 0;
  let throwOnNextSpawn = false;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5112,
      instanceTag: 'a3-test',
      processOps: backoffProcessOps(alive),
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }), // always stale -> always wants recovery
      mcpReadyProbe: async () => ({ ok: false, code: 'ECONNREFUSED', message: 'no daemon' }),
      restartRng: () => 1,
      restartBackoffBaseMs: 3000,
      restartBackoffCapMs: 3000,
      spawnProcess() {
        if (throwOnNextSpawn) {
          throwOnNextSpawn = false;
          throw new Error('spawn failed');
        }
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 0,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-a3');
    assert.equal(spawnCount, 1);

    throwOnNextSpawn = true;
    const result = await supervisor.runMcpReadinessCheck();
    assert.equal(result.skipped, 'recovery_spawn_failed');
    assert.equal(spawnCount, 1, 'the failed spawn attempt must not count as a successful respawn');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'a failed recovery respawn bumps the streak like an ordinary crash');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 3000);
    assert.ok(status.mcpMonitor.next_restart_at, 'a retry timer must be pending — Memda must never be left dead with no timer');

    await sharedWaitFor(() => spawnCount === 2, { label: 'rescheduled recovery spawn' });
    assert.equal(spawnCount, 2, 'the rescheduled attempt eventually succeeds');
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('once the backoff delay reaches the incident threshold, status.code flows through as memda_restart_backoff end-to-end', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-i2-'));
  const alive = new Set();
  const children = [];
  let nextPid = 33000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5113,
      instanceTag: 'i2-test',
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

    supervisor.spawnMemda('unit-i2');

    // Drive the streak to 5 (delay 80000ms >= the 60000ms incident
    // threshold, with rng()=1 for exact values: 5s,10s,20s,40s,then the 5th
    // crash computes 80s without needing a 5th tick).
    for (const delayMs of [5000, 10000, 20000, 40000]) {
      alive.delete(children[children.length - 1].pid);
      children[children.length - 1].emit('exit', 1, null);
      await supervisor.getStatus(); // drain async dependency evidence classification before advancing the restart timer
      t.mock.timers.tick(delayMs);
    }
    alive.delete(children[children.length - 1].pid);
    children[children.length - 1].emit('exit', 1, null);

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 5);
    assert.equal(status.mcpMonitor.restart_backoff_ms, 80000);
    assert.equal(status.code, 'memda_restart_backoff', 'statusWithDiagnostics must surface the incident code end-to-end');
    assert.equal(status.lastStartError.code, 'memda_restart_backoff');
    assert.match(status.error, /crash-looping/);

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStop cancels a pending restart timer — no respawn fires after the timer would have elapsed', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-i3-'));
  const alive = new Set();
  const children = [];
  let nextPid = 34000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5114,
      instanceTag: 'i3-test',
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

    supervisor.spawnMemda('unit-i3');
    alive.delete(children[0].pid);
    children[0].emit('exit', 1, null);

    let status = await supervisor.getStatus();
    assert.ok(status.mcpMonitor.next_restart_at, 'a restart must be scheduled after the crash');

    // apiStop()'s own killAll() uses real timers internally — restore them
    // before calling it so that doesn't hang under the mock.
    t.mock.timers.reset();
    const res = fakeResponse();
    // apiStop() is fire-and-forget (no returned promise, unlike apiStart/
    // apiRestart) — its response is written asynchronously off the tail of
    // its own killAll(). Poll for it instead of awaiting a non-existent
    // promise.
    supervisor.apiStop(null, res);
    for (let i = 0; i < 50 && res.statusCode == null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(res.statusCode, 200);

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.next_restart_at, null, 'apiStop must cancel the pending restart timer');
    assert.equal(status.mcpMonitor.restart_backoff_ms, null);
    assert.equal(supervisor.isIntentionallyStopped(), true);

    // Even though the original delay would have elapsed by now, nothing
    // must have respawned.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(spawnCount, 1, 'no respawn must fire after apiStop cancels the pending timer');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart resets crashStreak and recovery history to a clean slate', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-i4a-'));
  const alive = new Set();
  const children = [];
  let nextPid = 35000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5115,
      instanceTag: 'primary',
      processOps: backoffProcessOps(alive),
      restartRng: () => 1,
      restartBackoffBaseMs: 100,
      restartBackoffCapMs: 1000,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      nativeDeps: fastNativeDeps,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-i4a');
    alive.delete(children[0].pid);
    children[0].emit('exit', 1, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);

    await sharedWaitFor(() => spawnCount === 2, { label: 'respawn after the crash' });
    assert.equal(spawnCount, 2, 'respawned after the crash');

    const res = fakeResponse();
    await supervisor.apiStart(null, res);
    assert.equal(res.statusCode, 200);
    assert.equal(spawnCount, 2, 'apiStart on an already-running, MCP-ready Memda does not respawn');

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'apiStart clears the crash streak');
    assert.equal(status.mcpMonitor.recovery_count_window, 0);
    assert.equal(status.mcpMonitor.next_restart_at, null);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('restartQuiet resets crashStreak and recovery history to a clean slate', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-i4b-'));
  const alive = new Set();
  const children = [];
  let nextPid = 36000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5116,
      instanceTag: 'primary',
      processOps: backoffProcessOps(alive),
      restartRng: () => 1,
      restartBackoffBaseMs: 100,
      restartBackoffCapMs: 1000,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      nativeDeps: fastNativeDeps,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-i4b');
    alive.delete(children[0].pid);
    children[0].emit('exit', 1, null);
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1);

    await sharedWaitFor(() => spawnCount === 2, { label: 'pre-restartQuiet respawn' });
    assert.equal(spawnCount, 2);

    // restartQuiet() is fire-and-forget (no returned promise) and internally holds a
    // settle delay between kill and respawn — wait on the respawn event itself.
    supervisor.restartQuiet();
    await sharedWaitFor(() => spawnCount === 3, { label: 'restartQuiet respawn' });
    assert.equal(spawnCount, 3, 'restartQuiet respawned');

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'restartQuiet clears the crash streak');
    assert.equal(status.mcpMonitor.recovery_count_window, 0);
    assert.equal(status.mcpMonitor.next_restart_at, null);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a concurrent apiStop during a recovery kill wins — no respawn', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-m6-'));
  const alive = new Set();
  let nextPid = 37000;
  let spawnCount = 0;
  const gateRef = { promise: null };
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if ((signal === 'SIGTERM' || signal === 'SIGKILL') && alive.has(pid)) alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() {
      if (gateRef.promise) await gateRef.promise;
      return [];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5118,
      instanceTag: 'm6-test',
      processOps,
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }), // always stale -> wants recovery
      mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        return fakeChild(pid);
      },
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 0,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
    });

    supervisor.spawnMemda('unit-m6');
    assert.equal(spawnCount, 1);

    // Arm the gate so recovery's OWN killAll() blocks inside
    // collectManagedPids() — giving us a window to run apiStop() while
    // recovery is mid-kill, exactly the race this test pins.
    let releaseGate;
    gateRef.promise = new Promise((resolve) => { releaseGate = resolve; });

    const recoveryResultPromise = supervisor.runMcpReadinessCheck();

    // Let recovery's async chain progress up to (and block inside) killAll().
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    // A human clicks "Stop" while recovery is still killing.
    const stopRes = fakeResponse();
    supervisor.apiStop(null, stopRes);

    // Release the gate so both killAll() calls (recovery's and apiStop's)
    // can finish.
    releaseGate();

    const recoveryResult = await recoveryResultPromise;
    assert.equal(recoveryResult.skipped, 'stopped_during_recovery', 'recovery must recognize the concurrent stop and bail out');
    assert.equal(spawnCount, 1, 'no respawn must happen once an explicit stop wins the race');
    assert.equal(supervisor.isIntentionallyStopped(), true, 'the explicit stop must stick');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('exempt-code restarts never raise the memda_restart_backoff incident, regardless of delay', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-m1-'));
  const alive = new Set();
  const children = [];
  let nextPid = 38000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5119,
      instanceTag: 'm1-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      // At the incident threshold itself — proves the exemption is by
      // source, not by delay.
      restartBackoffBaseMs: 60000,
      restartBackoffCapMs: 60000,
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

    supervisor.spawnMemda('unit-m1');
    alive.delete(children[0].pid);
    children[0].emit('exit', 75, null);

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restart_backoff_ms, 60000, 'exempt restarts still use the base delay, even at the incident threshold');
    assert.notEqual(status.code, 'memda_restart_backoff', 'exempt restarts must never raise the crash-loop incident');
    assert.equal(status.mcpMonitor.exempt_exit_count, 1);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus exposes stopped Memda native dependency diagnostics', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-'));

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'primary',
      processOps: inertProcessOps(),
      nativeDeps: {
        async check() {
          return {
            ok: false,
            code: 'native_dependency_missing',
            message: 'Cannot find module better-sqlite3',
          };
        },
        async rebuild() {
          return { ok: false };
        },
        shouldRebuild() {
          return true;
        },
      },
    });

    const status = await supervisor.getStatus();

    assert.equal(status.running, false);
    assert.equal(status.code, 'native_dependency_missing');
    assert.equal(status.error, 'Cannot find module better-sqlite3');
    assert.equal(status.nativeDependency.code, 'native_dependency_missing');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The 503 body of apiRestart/apiStart (MCP-not-ready, native deps otherwise fine)
// must carry an additive snake_case `native_dependency` echo and, when a fresh
// boot-failure.json is on disk, `boot_failure` too — so a caller reading the
// restart/start response directly learns WHY without a second /healthz call.
test('apiRestart 503 (MCP not ready) carries native_dependency + boot_failure additive fields', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-restart503-'));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4902,
      instanceTag: 'restart503-test',
      processOps: inertProcessOps(),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      mcpReadyProbe: async () => ({ ok: false, code: 'ECONNREFUSED', message: 'no daemon' }),
      /* timing-keep: the injected probe always reports not-ready, so nothing can beat this deadline — it alone produces the 503 verdict */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 25,
      readBootFailureFn: () => ({
        phase: 'verify',
        code: 76,
        cause: 'deps_incomplete',
        missing: [{ name: 'left-pad', wanted: '^1.0.0' }],
        invalid: [],
        at: new Date().toISOString(),
      }),
      spawnProcess() {
        return fakeChild(31337);
      },
    });

    const res = fakeResponse();
    await supervisor.apiRestart(null, res);

    assert.equal(res.statusCode, 503);
    const body = res.json();
    // Pre-existing camelCase field stays intact (additive, not a rename).
    assert.equal(body.nativeDependency.code, 'ok');
    // New additive snake_case fields.
    assert.ok(body.native_dependency, 'native_dependency must be present');
    assert.equal(body.native_dependency.code, 'ok');
    assert.ok(body.boot_failure, 'a fresh boot-failure.json must surface as boot_failure');
    assert.equal(body.boot_failure.cause, 'deps_incomplete');
    assert.equal(body.boot_failure.code, 76);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStart 503 (MCP not ready, fresh spawn) carries native_dependency additive field; no stale boot_failure once running', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-start503-'));
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4903,
      instanceTag: 'start503-test',
      processOps: inertProcessOps(),
      nativeDeps: {
        async check() { return { ok: true, code: 'ok', message: 'ok' }; },
        async rebuild() { return { ok: true }; },
        shouldRebuild() { return false; },
      },
      mcpReadyProbe: async () => ({ ok: false, code: 'ECONNREFUSED', message: 'no daemon' }),
      /* timing-keep: the injected probe always reports not-ready, so nothing can beat this deadline — it alone produces the 503 verdict */
      mcpReadyTimeoutMs: 20,
      mcpReadyRetryMs: 25,
      spawnProcess() {
        return fakeChild(31338);
      },
    });

    const res = fakeResponse();
    await supervisor.apiStart(null, res);

    assert.equal(res.statusCode, 503);
    const body = res.json();
    assert.ok(body.native_dependency, 'native_dependency must be present');
    assert.equal(body.native_dependency.code, 'ok');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// boot-time orphan reap ------------------------------------------

// This instance's resolved memda root path — reapOrphanMemdaProcesses()
// scopes its path-based signature to exactly this string, mirroring what
// memdaDir() resolves to for a supervisor built with ctmDir=path.join(__dirname, '..').
const ORPHAN_ROOT_MARKER = path.resolve(__dirname, '..', '..', 'agent');

// The orphan
// reap must NOT sweep the surviving mcp-gateway worker (it deliberately outlives
// its parent for adoption under MEMDA_MCP_GATEWAY_SURVIVE, default ON) — observed
// live: the reap SIGTERM'd the gateway before the new daemon's adopt probe ran.
// Flag OFF pins today's behavior: the gateway worker is reaped like any orphan.
test('reapOrphans spares a surviving mcp-gateway worker by default, and reaps it when MEMDA_MCP_GATEWAY_SURVIVE=0', async (t) => {
  const prevSurvive = process.env.MEMDA_MCP_GATEWAY_SURVIVE;
  t.after(() => {
    if (prevSurvive === undefined) delete process.env.MEMDA_MCP_GATEWAY_SURVIVE;
    else process.env.MEMDA_MCP_GATEWAY_SURVIVE = prevSurvive;
  });
  for (const [surviveEnv, expectReaped] of [[undefined, false], ['0', true]]) {
    if (surviveEnv === undefined) delete process.env.MEMDA_MCP_GATEWAY_SURVIVE;
    else process.env.MEMDA_MCP_GATEWAY_SURVIVE = surviveEnv;
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-gw-'));
    const signals = [];
    const processOps = {
      pid: 1111,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) throw new Error('ESRCH');
        signals.push([pid, signal]);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() {
        return [
          // surviving gateway worker, reparented to init — the adopt target.
          { pid: 7101, ppid: 1, command: `${ORPHAN_ROOT_MARKER}/../bundle/Memda ${ORPHAN_ROOT_MARKER}/workers/mcp-gateway-process.js` },
          // ordinary same-instance orphan worker — ALWAYS reaped (control).
          { pid: 7102, ppid: 1, command: `/opt/homebrew/bin/node ${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` },
        ];
      },
    };
    try {
      const supervisor = createMemdaSupervisor({
        ctmDir: path.join(__dirname, '..'),
        configDir,
        memdaPort: 4902,
        instanceTag: 'orphan-gw-test',
        processOps,
        // Pinned so the faked tick below is exact; the reap grace is production's own
        // timer and is driven by the faked clock, never waited out.
        orphanReapGraceMs: 20,
        orphanReapEnabled: () => true,
        mcpMonitorIntervalMs: 0,
        mcpReadySelfHealIntervalMs: Number.MAX_SAFE_INTEGER,
        spawnProcess() { return fakeChild(8899); },
      });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let result;
      try {
        const reapPromise = supervisor.reapOrphans('unit-test');
        // Flush the ps-snapshot await (a real microtask) before advancing the faked clock.
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(20);
        result = await reapPromise;
      } finally {
        t.mock.timers.reset();
      }
      assert.equal(result.ok, true);
      const termPids = signals.filter(([, sig]) => sig === 'SIGTERM').map(([pid]) => pid).sort();
      if (expectReaped) {
        assert.deepStrictEqual(termPids, [7101, 7102], 'flag OFF: gateway worker reaped like any orphan');
      } else {
        assert.deepStrictEqual(termPids, [7102], 'default ON: gateway worker spared for adoption; control orphan still reaped');
      }
      await supervisor.stopForProcessExit('test-cleanup');
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }
});

test('reapOrphans SIGTERMs only a same-instance ppid==1 orphan — a different instance\'s orphan, a non-orphan, CTM\'s own pid, and the current child are all untouched', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-'));
  const alive = new Set([8888]); // the eventual child, spawned below
  const signals = [];
  let listCalls = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      listCalls += 1;
      return [
        // (a) same-instance orphan — must be SIGTERM'd.
        { pid: 7001, ppid: 1, command: `/opt/homebrew/bin/node ${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` },
        // (b) a DIFFERENT memda install's orphan — must be untouched.
        { pid: 7002, ppid: 1, command: '/opt/homebrew/bin/node /Users/example-other/memda-dev/workers/brain-owner-worker.js' },
        // (c) same path but NOT orphaned (live, non-1 ppid) — must be untouched.
        { pid: 7003, ppid: 4242, command: `/opt/homebrew/bin/node ${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` },
        // (d) CTM's own pid (even though it matches signature+ppid) — must NEVER be targeted.
        { pid: 1111, ppid: 1, command: `/opt/homebrew/bin/node ${ORPHAN_ROOT_MARKER}/agent.js` },
        // (d) the currently-supervised child's pid — must NEVER be targeted.
        { pid: 8888, ppid: 1, command: `/opt/homebrew/bin/node ${ORPHAN_ROOT_MARKER}/agent.js` },
      ];
    },
  };

  let reapEnabled = false;
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-test',
      processOps,
      // Pinned so the faked tick below is exact; the reap grace is production's own
      // timer and is driven by the faked clock, never waited out.
      orphanReapGraceMs: 20,
      orphanReapEnabled: () => reapEnabled,
      mcpMonitorIntervalMs: 0,
      mcpReadySelfHealIntervalMs: Number.MAX_SAFE_INTEGER,
      spawnProcess() { return fakeChild(8888); },
    });

    // Establish childPid=8888 first, with reap disabled — otherwise spawnMemda()'s
    // own fire-and-forget reap pass would race the explicit call below over the
    // SAME candidate rows and double up on signals.
    supervisor.spawnMemda('setup');
    await new Promise((resolve) => setImmediate(resolve));
    reapEnabled = true;

    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    try {
      const reapPromise = supervisor.reapOrphans('unit-test');
      // Flush the ps-snapshot await (a real microtask) before advancing the faked clock.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(20);
      result = await reapPromise;
    } finally {
      t.mock.timers.reset();
    }

    assert.equal(result.ok, true);
    assert.deepStrictEqual(result.pids, [7001]);
    const termPids = signals.filter(([, sig]) => sig === 'SIGTERM').map(([pid]) => pid);
    assert.deepStrictEqual(termPids, [7001], 'only the same-instance ppid==1 orphan is signaled');
    assert.ok(listCalls >= 1);

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.orphans_reaped, 1);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// A bare `command.includes(rootMarker)` has no
// path-boundary check, so a sibling install whose path has this instance's
// root as a string PREFIX (`.../memda` vs `.../memda-canary`) would match
// and get killed. It also fires for any process that merely MENTIONS the
// path (e.g. `tail -f .../memda/logs/x.log`), not just memda's own script
// invocations. These two tests are the regressions for both holes.
test('a prefix-colliding sibling install path (root + "-canary") is untouched', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-prefix-'));
  const alive = new Set();
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [
        // `${ORPHAN_ROOT_MARKER}-canary` has ORPHAN_ROOT_MARKER as a string
        // PREFIX but is a completely different install — must be untouched.
        { pid: 7201, ppid: 1, command: `${ORPHAN_ROOT_MARKER}-canary/workers/brain-owner-worker.js` },
      ];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-prefix-test',
      processOps,
      // Zero candidates, so reapOrphans returns before it ever reaches the grace
      // timer (lib/memda-supervisor.js:1684) — the production default is unused here.
    });

    const result = await supervisor.reapOrphans('unit-test');
    assert.deepStrictEqual(result.pids, []);
    assert.deepStrictEqual(signals, [], 'a prefix-colliding sibling path must never be signaled');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a process that merely mentions this instance\'s path (tail -f a log file) is untouched', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-tail-'));
  const alive = new Set();
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [
        // Under the real root, ppid==1, but NOT a script invocation — a
        // log-tailer that happens to have the path in its arguments.
        { pid: 7202, ppid: 1, command: `/usr/bin/tail -f ${ORPHAN_ROOT_MARKER}/logs/memda.log` },
      ];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-tail-test',
      processOps,
      // Zero candidates, so reapOrphans returns before it ever reaches the grace
      // timer (lib/memda-supervisor.js:1684) — the production default is unused here.
    });

    const result = await supervisor.reapOrphans('unit-test');
    assert.deepStrictEqual(result.pids, []);
    assert.deepStrictEqual(signals, [], 'a non-script process that merely mentions the root path must never be signaled');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a bare instance-tag-scoped title (no path in the command at all) is reaped via the exact-title branch', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-title-'));
  const alive = new Set([7301]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      // The reparented main daemon on a platform where `ps command=` reports
      // ONLY the argv0-overridden title (no script path at all) — this row
      // has zero overlap with the path-based signature, so it exercises the
      // `titles.has(command)` branch in isolation.
      return [{ pid: 7301, ppid: 1, command: 'Memda orphan-title-test' }];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-title-test',
      processOps,
      // Pinned so the faked tick below is exact; the reap grace is production's own
      // timer and is driven by the faked clock, never waited out.
      orphanReapGraceMs: 10,
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    try {
      const reapPromise = supervisor.reapOrphans('unit-test');
      // Flush the ps-snapshot await (a real microtask) before advancing the faked clock.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(10);
      result = await reapPromise;
    } finally {
      t.mock.timers.reset();
    }
    assert.deepStrictEqual(result.pids, [7301]);
    assert.deepStrictEqual(signals.map(([pid, sig]) => [pid, sig]), [[7301, 'SIGTERM']]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('one garbage row mixed into an otherwise-valid ps array does not stop other candidates from being reaped', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-garbage-'));
  const alive = new Set([7401]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [
        // A row that throws when read (e.g. a hostile/corrupt ps parse
        // result) — must be skipped, never abort the whole pass.
        {
          get pid() { throw new Error('boom: cannot read pid'); },
          ppid: 1,
          command: 'garbage',
        },
        // A valid same-instance orphan alongside the garbage row above.
        { pid: 7401, ppid: 1, command: `${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` },
      ];
    },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-garbage-test',
      processOps,
      // Pinned so the faked tick below is exact; the reap grace is production's own
      // timer and is driven by the faked clock, never waited out.
      orphanReapGraceMs: 10,
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    try {
      const reapPromise = supervisor.reapOrphans('unit-test');
      // Flush the ps-snapshot await (a real microtask) before advancing the faked clock.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(10);
      result = await reapPromise;
    } finally {
      t.mock.timers.reset();
    }
    assert.deepStrictEqual(result.pids, [7401], 'the garbage row is skipped but the valid candidate is still reaped');
    assert.deepStrictEqual(signals, [[7401, 'SIGTERM']]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('reapOrphans escalates to SIGKILL after the grace period if the orphan ignores SIGTERM', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-grace-'));
  const alive = new Set([9001]);
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      // Simulate a stuck orphan: SIGTERM is ignored, only SIGKILL removes it.
      if (signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [{ pid: 9001, ppid: 1, command: `${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` }];
    },
  };

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-grace-test',
      processOps,
      orphanReapGraceMs: 3000,
    });

    const reapPromise = supervisor.reapOrphans('grace-test');
    // Flush the ps-snapshot await (a real microtask) before advancing the mocked clock.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(signals, [[9001, 'SIGTERM']], 'SIGTERM fires immediately, before the grace period');

    t.mock.timers.tick(3000);
    const result = await reapPromise;

    assert.deepStrictEqual(signals, [[9001, 'SIGTERM'], [9001, 'SIGKILL']]);
    assert.deepStrictEqual(result.pids, [9001]);
    assert.equal(alive.has(9001), false);
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// execFileText() resolves to '' when `ps` itself fails,
// which parses to a VALID EMPTY array — not a throw. Treating that empty
// re-snapshot as authoritative made every surviving pid look "vanished"
// (Map.get → undefined ≠ original command) and silently suppressed the
// SIGKILL rung exactly when the box is degraded. An empty re-snapshot must
// fall back to the plain liveness check, so a live stuck orphan still dies.
test('an empty post-grace re-snapshot (ps hiccup) does not suppress the SIGKILL escalation of a still-alive orphan', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-empty-resnap-'));
  const alive = new Set([9002]);
  const signals = [];
  let listCalls = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
      // Stuck orphan: ignores SIGTERM, only SIGKILL removes it.
      if (signal === 'SIGKILL') alive.delete(pid);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      listCalls += 1;
      if (listCalls === 1) {
        return [{ pid: 9002, ppid: 1, command: `${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` }];
      }
      return []; // transient ps failure surfaces as a successful-but-empty parse
    },
  };

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-empty-resnap-test',
      processOps,
      orphanReapGraceMs: 3000,
    });

    const reapPromise = supervisor.reapOrphans('empty-resnap-test');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(signals, [[9002, 'SIGTERM']]);

    t.mock.timers.tick(3000);
    const result = await reapPromise;

    assert.deepStrictEqual(
      signals,
      [[9002, 'SIGTERM'], [9002, 'SIGKILL']],
      'a still-alive orphan must be SIGKILLed even when the re-snapshot came back empty',
    );
    assert.deepStrictEqual(result.pids, [9002]);
    assert.equal(alive.has(9002), false);
    assert.ok(listCalls >= 2, 'the post-grace re-snapshot was actually attempted');
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('malformed/throwing ps output skips the reap pass with a warning and never blocks a real spawn', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-malformed-'));
  const alive = new Set();
  const signals = [];
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { throw new Error('ps: exec failed'); },
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-malformed-test',
      processOps,
      // Both passes here abort in the ps snapshot (throw / non-array), so the grace
      // timer is never reached (lib/memda-supervisor.js:1655,1660).
      spawnProcess() { spawnCount += 1; return fakeChild(9500 + spawnCount); },
    });

    const throwResult = await supervisor.reapOrphans('unit-test');
    assert.equal(throwResult.ok, false);
    assert.equal(throwResult.skipped, 'ps_failed');
    assert.deepStrictEqual(signals, []);
    assert.ok(warnings.some((w) => /ps snapshot failed/.test(w)), 'a warning must be logged for a throwing ps seam');

    // Now simulate malformed (non-array) output instead of a throw.
    processOps.listPidsWithPpid = async () => 'not-an-array';
    const malformedResult = await supervisor.reapOrphans('unit-test');
    assert.equal(malformedResult.ok, false);
    assert.equal(malformedResult.skipped, 'malformed');
    assert.deepStrictEqual(signals, []);
    assert.ok(warnings.some((w) => /malformed ps output/.test(w)), 'a warning must be logged for malformed ps output');

    // A real spawn must never be blocked by a broken reap pass — spawnMemda()
    // fires the reap off without awaiting it.
    const pid = supervisor.spawnMemda('post-malformed');
    assert.equal(typeof pid, 'number');
    assert.equal(spawnCount, 1);

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('MEMDA_ORPHAN_REAP=0 disables the reap pass entirely — no kills', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-orphan-disabled-'));
  const alive = new Set();
  const signals = [];
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      signals.push([pid, signal]);
    },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() {
      return [{ pid: 7101, ppid: 1, command: `${ORPHAN_ROOT_MARKER}/workers/brain-owner-worker.js` }];
    },
  };

  const previousEnv = process.env.MEMDA_ORPHAN_REAP;
  process.env.MEMDA_ORPHAN_REAP = '0';
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 4901,
      instanceTag: 'orphan-disabled-test',
      processOps,
      // MEMDA_ORPHAN_REAP=0 short-circuits the pass before the grace timer
      // (lib/memda-supervisor.js:1636), so the production default is unused here.
    });

    const result = await supervisor.reapOrphans('unit-test');
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'disabled');
    assert.deepStrictEqual(signals, []);
  } finally {
    if (previousEnv === undefined) delete process.env.MEMDA_ORPHAN_REAP;
    else process.env.MEMDA_ORPHAN_REAP = previousEnv;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('restarts_last_hour counts respawns (not the initial boot) and decays after the window', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-restarts-'));
  const alive = new Set();
  const children = [];
  let nextPid = 40000;
  let currentNow = 1_700_000_000_000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5201,
      instanceTag: 'restarts-last-hour-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      now: () => currentNow,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, 0, 'the initial boot spawn must not count as a restart');

    // Three crash -> auto-restart cycles, each an actual respawn.
    for (let i = 0; i < 3; i += 1) {
      const current = children[children.length - 1];
      current.emit('exit', 1, null);
      const delay = (await supervisor.getStatus()).mcpMonitor.restart_backoff_ms;
      t.mock.timers.tick(delay);
      currentNow += delay;
    }
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, 3);

    // Advance the clock past the 1-hour window — the count must decay back to 0.
    currentNow += 61 * 60 * 1000;
    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, 0, 'restarts older than 1h must age out');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('exempt-code (75/9) self-restarts do not inflate restarts_last_hour; real crash restarts still do', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-restarts-exempt-'));
  const alive = new Set();
  const children = [];
  let nextPid = 41000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5203,
      instanceTag: 'restarts-exempt-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');

    // Two deliberate exempt-code self-restarts (e.g. the zombie-heal
    // exit(9) rung) — correct self-healing, must NOT count toward
    // restarts_last_hour even though they are real respawns (each one
    // DOES back off further than the last via its own exemptStreak, so tick
    // the actual scheduled delay rather than a hardcoded 5000ms).
    children[children.length - 1].emit('exit', 75, null);
    t.mock.timers.tick((await supervisor.getStatus()).mcpMonitor.restart_backoff_ms);
    children[children.length - 1].emit('exit', 9, null);
    t.mock.timers.tick((await supervisor.getStatus()).mcpMonitor.restart_backoff_ms);

    let status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.exempt_exit_count, 2, 'sanity: both exempt exits were recorded');
    assert.equal(status.mcpMonitor.exempt_streak, 2, 'sanity: consecutive exempt exits grow their own streak');
    assert.equal(status.mcpMonitor.restarts_last_hour, 0, 'exempt self-restarts must not count as instability');
    assert.equal(status.mcpMonitor.exempt_restarts_last_hour, 2, 'exempt restarts ARE visible in their own rolling-window counter');

    // A genuine crash (non-exempt exit code) IS a real restart and must count.
    children[children.length - 1].emit('exit', 1, null);
    const delay = (await supervisor.getStatus()).mcpMonitor.restart_backoff_ms;
    t.mock.timers.tick(delay);

    status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.restarts_last_hour, 1, 'a real crash restart must still count');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('mcpMonitor surfaces wal_bytes + jobs_stale opportunistically cached off the existing /healthz tick', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-healthz-extras-'));
  const alive = new Set([50000]);
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5202,
      instanceTag: 'healthz-extras-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      checkForegroundLedger: async () => ({
        ok: true,
        ledgerError: null,
        wal: { bytes: 300 * 1024 * 1024, alarmBytes: 268435456, overThreshold: true },
        jobsStale: { count: 2, worst: { name: 'source-sync', age_ms: 9000, threshold_ms: 3000 } },
        governor: { level: 'hard', reason: 'host-hard', since_ms: 120000 },
        memdaEventLoopP99Ms: 42,
        code: { bootSha: 'aaaa1111', headSha: 'bbbb2222', stale: true },
        schema: { version: 62, targetVersion: 63, ahead: true },
      }),
      spawnProcess() { return fakeChild(50000); },
    });

    supervisor.spawnMemda('unit-healthz-extras');
    await supervisor.runMcpReadinessCheck({ pid: 50000, source: 'unit-test', ignoreStartupGrace: true });

    const status = await supervisor.getStatus();
    assert.deepStrictEqual(status.mcpMonitor.wal, { bytes: 300 * 1024 * 1024, alarmBytes: 268435456, overThreshold: true });
    assert.deepStrictEqual(status.mcpMonitor.jobs_stale, { count: 2, worst: { name: 'source-sync', age_ms: 9000, threshold_ms: 3000 } });
    assert.deepStrictEqual(status.mcpMonitor.governor, { level: 'hard', reason: 'host-hard', since_ms: 120000 });
    assert.equal(typeof status.mcpMonitor.wal_age_ms, 'number');
    assert.equal(typeof status.mcpMonitor.jobs_stale_age_ms, 'number');
    assert.equal(typeof status.mcpMonitor.governor_age_ms, 'number');
    assert.equal(status.mcpMonitor.memda_event_loop_p99_ms, 42);
    // Code/schema pass through verbatim, same opportunistic tick.
    assert.deepStrictEqual(status.mcpMonitor.code, { bootSha: 'aaaa1111', headSha: 'bbbb2222', stale: true });
    assert.deepStrictEqual(status.mcpMonitor.schema, { version: 62, targetVersion: 63, ahead: true });

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The daemon records which
// signal stopped it (packages/agent/lib/shutdown-reason.js); the supervisor
// classifies a signal-initiated clean exit as `external_signal` instead of
// a crash. Same processOps/fakeChild/nowFn harness as the exempt-accounting
// tests above.
function readJsonl(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('classifyExit: priority order across spawn_failed/exempt_restart/external_signal/crash', () => {
  const exemptExitCodes = new Set([9, 75]);
  const reason = { pid: 1, signal: 'SIGTERM', at: '2026-09-15T00:00:00.000Z' };

  // Code 0, signal null, a shutdownReason record present -> external_signal.
  assert.equal(classifyExit({ code: 0, signal: null, spawnError: null, shutdownReason: reason, exemptExitCodes }), 'external_signal');
  // Identical code/signal, no shutdownReason -> plain crash.
  assert.equal(classifyExit({ code: 0, signal: null, spawnError: null, shutdownReason: null, exemptExitCodes }), 'crash');
  // Node reported the signal directly -> external_signal, no reason file needed.
  assert.equal(classifyExit({ code: null, signal: 'SIGTERM', spawnError: null, shutdownReason: null, exemptExitCodes }), 'external_signal');
  assert.equal(classifyExit({ code: null, signal: 'SIGINT', spawnError: null, shutdownReason: null, exemptExitCodes }), 'external_signal');
  // Exempt code 9 wins over everything else, even with a shutdownReason present.
  assert.equal(classifyExit({ code: 9, signal: null, spawnError: null, shutdownReason: reason, exemptExitCodes }), 'exempt_restart');
  // spawnError wins over everything, even with a shutdownReason present.
  assert.equal(classifyExit({ code: 0, signal: null, spawnError: new Error('boom'), shutdownReason: reason, exemptExitCodes }), 'spawn_failed');
  // Plain crash: nonzero code, no signal, no shutdownReason.
  assert.equal(classifyExit({ code: 1, signal: null, spawnError: null, shutdownReason: null, exemptExitCodes }), 'crash');
});

test('a fake child exits 0 after a reason file naming its pid -> external_signal, crashStreak/lastStartError untouched, restart at base delay', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-reason-file-'));
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-reason-file-livedata-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  const children = [];
  let nextPid = 61000;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5501,
      instanceTag: 'external-signal-reason-file-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      lifecycleJournalPath: journalPath,
      liveDataDirPath: liveDataDir,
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
    const childPid = children[0].pid;

    writeShutdownReason({ pid: childPid, signal: 'SIGTERM', at: new Date().toISOString() }, liveDataDir);
    children[0].emit('exit', 0, null); // the macOS shape: process.exit(0) after the daemon's own handler ran

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'external_signal exit must never bump crashStreak');
    assert.equal(status.lastStartError, null, 'external_signal exit must never set lastStartError');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000, 'external_signal always restarts at the base delay, no streak growth');

    const lines = readJsonl(journalPath);
    const exitLine = lines.find((l) => l.event === 'exit');
    assert.ok(exitLine, JSON.stringify(lines));
    assert.equal(exitLine.exit_kind, 'external_signal');
    assert.equal(exitLine.signal_received, 'SIGTERM');
    assert.equal(exitLine.trigger, 'external_signal', 'the trigger field must match the other exit paths (crash/exempt_restart/deps_latch/...)');

    t.mock.timers.tick(5000);
    assert.equal(spawnCount, 2, 'an external_signal exit must still actually respawn');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('the identical exit(0) with no reason file is a plain crash (crashStreak bumps, exit_kind:crash)', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-no-reason-'));
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-no-reason-livedata-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  const children = [];
  let nextPid = 61100;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5504,
      instanceTag: 'external-signal-no-reason-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      lifecycleJournalPath: journalPath,
      liveDataDirPath: liveDataDir,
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
    // No writeShutdownReason() call here — the daemon never recorded a
    // reason (e.g. a bare crash, no signal involved at all).
    children[0].emit('exit', 0, null);

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'with no reason file this must be treated as an ordinary crash');
    assert.equal(status.mcpMonitor.restart_backoff_ms, 5000);

    const lines = readJsonl(journalPath);
    const exitLine = lines.find((l) => l.event === 'exit');
    assert.ok(exitLine);
    assert.equal(exitLine.exit_kind, 'crash');
    assert.equal(exitLine.trigger, 'crash');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});

test('Node reporting SIGTERM directly (no reason file) is external_signal, not a crash', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-direct-sigterm-'));
  const alive = new Set();
  const children = [];
  let nextPid = 61200;
  let spawnCount = 0;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5505,
      instanceTag: 'external-signal-direct-sigterm-test',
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
    // A 2-second-old child SIGTERM'd from outside CTM entirely — Node
    // itself reports the signal, no shutdown-reason file was ever written.
    children[0].emit('exit', null, 'SIGTERM');

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 0, 'a direct Node-reported SIGTERM must never bump crashStreak');
    assert.equal(status.lastStartError, null);

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the supervisor\'s own recovery kill still journals `kill` and no `exit` (unaffected by the classifyExit addition)', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-signal-recovery-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  const childrenByPid = new Map();
  let nextPid = 61300;
  let spawnCount = 0;
  const processOps = {
    pid: 1111,
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      if ((signal === 'SIGTERM' || signal === 'SIGKILL') && alive.has(pid)) {
        alive.delete(pid);
        // Mirrors the recovery-kill test above: the 'exit' event fires asynchronously
        // after the kill, so recoveryExitPid's guard is actually exercised.
        const c = childrenByPid.get(pid);
        if (c) queueMicrotask(() => c.emit('exit', null, signal));
      }
    },
    async findPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
    async findListeningPidsByExactCommand() { return []; },
  };

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5506,
      instanceTag: 'external-signal-recovery-test',
      processOps,
      lifecycleJournalPath: journalPath,
      readHeartbeat: () => ({ ok: true, ageMs: 999_000 }), // always stale -> wants a recovery kill
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      mcpMonitorIntervalMs: 0,
      mcpMonitorFailureThreshold: 3,
      mcpMonitorRestartCooldownMs: 0,
      mcpMonitorStartupGraceMs: 0,
      livenessStaleMs: 10_000,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        spawnCount += 1;
        const c = fakeChild(pid);
        childrenByPid.set(pid, c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-recovery');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'the stale heartbeat must trigger exactly one recovery kill + respawn');

    const lines = readJsonl(journalPath);
    const killLines = lines.filter((l) => l.event === 'kill');
    const exitLines = lines.filter((l) => l.event === 'exit');
    assert.equal(killLines.length, 1, JSON.stringify(lines, null, 2));
    assert.equal(killLines[0].trigger, 'recovery');
    assert.equal(exitLines.length, 0, 'a recovery kill\'s own expected exit must never journal an `exit` line');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('spawnMemda passes MEMDA_LIVE_DATA_DIR on the daemon env, matching memdaLiveDataDir(), unless already set', () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-live-data-env-'));
  let capturedEnv = null;
  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5507,
      instanceTag: 'live-data-env-test',
      processOps: backoffProcessOps(new Set()),
      spawnProcess(cmd, args, opts) {
        capturedEnv = opts.env;
        return fakeChild(61500);
      },
    });

    supervisor.spawnMemda('boot');
    assert.equal(
      capturedEnv.MEMDA_LIVE_DATA_DIR,
      path.join(configDir, 'live-data'),
      'must match this (non-primary test) instance\'s memdaLiveDataDir()',
    );

    // Never overrides an already-set value.
    const previous = process.env.MEMDA_LIVE_DATA_DIR;
    process.env.MEMDA_LIVE_DATA_DIR = '/tmp/pinned-live-data';
    try {
      supervisor.spawnMemda('boot');
      assert.equal(capturedEnv.MEMDA_LIVE_DATA_DIR, '/tmp/pinned-live-data');
    } finally {
      if (previous === undefined) delete process.env.MEMDA_LIVE_DATA_DIR;
      else process.env.MEMDA_LIVE_DATA_DIR = previous;
    }
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('getStatus().externalStops counts only external-signal exits within the last 30 minutes (nowFn-driven)', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-external-stops-window-'));
  const alive = new Set();
  const children = [];
  let nextPid = 61600;
  let currentNow = 1_700_000_000_000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5508,
      instanceTag: 'external-stops-window-test',
      processOps: backoffProcessOps(alive),
      nativeDeps: fastNativeDeps,
      now: () => currentNow,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('boot');
    let status = await supervisor.getStatus();
    assert.deepStrictEqual(status.externalStops, { windowCount30m: 0, lastSignal: null, lastAt: null, lastPid: null });

    // First external stop.
    children[children.length - 1].emit('exit', null, 'SIGTERM');
    status = await supervisor.getStatus();
    assert.equal(status.externalStops.windowCount30m, 1);
    assert.equal(status.externalStops.lastSignal, 'SIGTERM');

    // A fresh spawn + a second external stop 10 minutes later — both still
    // inside the 30-min window.
    supervisor.spawnMemda('external_signal');
    currentNow += 10 * 60 * 1000;
    children[children.length - 1].emit('exit', null, 'SIGINT');
    status = await supervisor.getStatus();
    assert.equal(status.externalStops.windowCount30m, 2);
    assert.equal(status.externalStops.lastSignal, 'SIGINT');

    // 25 minutes further (35 total since the first stop) — the first has
    // aged out of the 30-min window; only the second (25 min old) remains.
    currentNow += 25 * 60 * 1000;
    status = await supervisor.getStatus();
    assert.equal(status.externalStops.windowCount30m, 1, 'the first external stop must age out of the 30-min window');
    assert.equal(status.externalStops.lastSignal, 'SIGINT');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// -- merged from tests-integration/memda-supervisor-lifecycle-journal.test.js
// Integration tests:
// memda-supervisor.js appends one JSON line per child lifecycle transition
// to an instance-scoped journal, and writes its crash log to an
// instance-scoped, timestamped file. All paths are injected tmpdir seams
// (lifecycleJournalPath/crashLogPath) — never the real ~/.memda. Reuses
// this file's existing fakeChild/readJsonl
// helpers verbatim; inertProcessOpsAlwaysThrows() is a distinctly-named copy
// of the source file's own inertProcessOps() (unconditional-throw kill),
// kept separate from this file's own inertProcessOps(alivePids) — which
// takes an alive-set argument and has different kill semantics — to avoid
// silently changing the earlier tests above that already rely on it.

const LIFECYCLE_FIELDS = [
  'ts', 'event', 'pid', 'exit_code', 'signal', 'uptime_s',
  'restart_n', 'trigger', 'probe_state', 'heartbeat_age_ms',
];

function inertProcessOpsAlwaysThrows() {
  return {
    pid: 1111,
    kill() { throw new Error('ESRCH'); },
    async findPidsByExactCommand() { return []; },
    async findListeningPidsByExactCommand() { return []; },
    async listPidsWithPpid() { return []; },
  };
}

function assertFullShape(line) {
  for (const key of LIFECYCLE_FIELDS) {
    assert.ok(Object.prototype.hasOwnProperty.call(line, key), `line for event=${line.event} missing field "${key}"`);
  }
  assert.ok(!Number.isNaN(Date.parse(line.ts)), `ts "${line.ts}" must be a parseable ISO timestamp`);
}

test('spawn/ready/exit journal lines have the full field shape and matching trigger strings', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const children = [];
  let nextPid = 41000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5301,
      instanceTag: 'lifecycle-unit',
      processOps: inertProcessOpsAlwaysThrows(),
      lifecycleJournalPath: journalPath,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      spawnProcess() {
        const pid = nextPid++;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    const pid = supervisor.spawnMemda('unit-lifecycle');
    await supervisor.mcpReadyProbeOnce({ pid, source: 'unit-lifecycle' }); // -> markChildReady()
    children[0].emit('exit', 1, null); // ordinary crash
    await supervisor.getStatus(); // dependency evidence and exit journaling are asynchronous

    const lines = readJsonl(journalPath);
    assert.equal(lines.length, 3, JSON.stringify(lines, null, 2));

    const [spawnLine, readyLine, exitLine] = lines;
    for (const line of lines) assertFullShape(line);

    assert.equal(spawnLine.event, 'spawn');
    assert.equal(spawnLine.pid, pid);
    assert.equal(spawnLine.trigger, 'unit-lifecycle');

    assert.equal(readyLine.event, 'ready');
    assert.equal(readyLine.pid, pid);

    assert.equal(exitLine.event, 'exit');
    assert.equal(exitLine.pid, pid);
    assert.equal(exitLine.exit_code, 1);
    assert.equal(exitLine.signal, null);
    assert.equal(exitLine.trigger, 'crash');
    assert.equal(exitLine.restart_n, 1);
    assert.equal(typeof exitLine.uptime_s, 'number');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('exempt exit codes (75/9) journal with trigger=exempt_restart', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-exempt-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const children = [];
  let nextPid = 42000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5302,
      instanceTag: 'lifecycle-exempt',
      processOps: inertProcessOpsAlwaysThrows(),
      lifecycleJournalPath: journalPath,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    supervisor.spawnMemda('unit-exempt');
    children[0].emit('exit', 75, null);

    const lines = readJsonl(journalPath);
    const exitLine = lines.find((l) => l.event === 'exit');
    assert.ok(exitLine, JSON.stringify(lines, null, 2));
    assert.equal(exitLine.exit_code, 75);
    assert.equal(exitLine.trigger, 'exempt_restart');
    // exempt exits never bump crashStreak; the
    // journal's restart_n for an exempt line now reports the exempt lane's
    // OWN streak (exemptStreak, disjoint from crashStreak) instead of
    // always reading the (irrelevant, still-0) crashStreak — this is the
    // first exempt exit of a fresh streak, so exemptStreak === 1.
    assert.equal(exitLine.restart_n, 1);

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiRestart journals a kill (trigger=api_restart) followed by a spawn (trigger=restart_api)', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-restart-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 43000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5303,
      instanceTag: 'lifecycle-restart',
      lifecycleJournalPath: journalPath,
      mcpMonitorIntervalMs: 0,
      mcpReadyProbe: async ({ source }) => ({ ok: true, toolCount: 1, source }),
      nativeDeps: {
        check: async () => ({ ok: true, code: 'ok', message: 'ok' }),
        rebuild: async () => ({ ok: true }),
        shouldRebuild: () => false,
      },
      processOps: {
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
      },
      spawnProcess() {
        const pid = nextPid++;
        alive.add(pid);
        const c = fakeChild(pid);
        return c;
      },
    });

    const firstPid = supervisor.spawnMemda('unit-restart');
    alive.add(firstPid);

    const res = {
      statusCode: null,
      writeHead(code) { this.statusCode = code; },
      end() {},
    };
    await supervisor.apiRestart({}, res);

    const lines = readJsonl(journalPath);
    const killLine = lines.find((l) => l.event === 'kill');
    const spawnLines = lines.filter((l) => l.event === 'spawn');
    assert.ok(killLine, JSON.stringify(lines, null, 2));
    assert.equal(killLine.trigger, 'api_restart');
    assert.equal(spawnLines.length, 2);
    assert.equal(spawnLines[0].trigger, 'unit-restart');
    assert.equal(spawnLines[1].trigger, 'restart_api');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('apiStop journals api_stop with trigger=api_stop', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-stop-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5304,
      instanceTag: 'lifecycle-stop',
      lifecycleJournalPath: journalPath,
      mcpMonitorIntervalMs: 0,
      processOps: inertProcessOpsAlwaysThrows(),
    });

    const res = {
      statusCode: null,
      writeHead(code) { this.statusCode = code; },
      end() {},
    };
    supervisor.apiStop({}, res);
    await new Promise((resolve) => setImmediate(resolve));

    const lines = readJsonl(journalPath);
    const stopLine = lines.find((l) => l.event === 'api_stop');
    assert.ok(stopLine, JSON.stringify(lines, null, 2));
    assert.equal(stopLine.trigger, 'api_stop');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a lifecycle-journal write failure never throws out of a spawn/exit transition', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-writefail-'));
  // Point the journal at a path whose parent is a FILE, not a directory —
  // mkdirSync (recursive) will fail with ENOTDIR on every append attempt.
  const blocker = path.join(configDir, 'blocker-file');
  fs.writeFileSync(blocker, 'not a directory');
  const journalPath = path.join(blocker, 'memda-lifecycle-unit.jsonl');
  const children = [];
  let nextPid = 44000;

  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5305,
      instanceTag: 'lifecycle-writefail',
      processOps: inertProcessOpsAlwaysThrows(),
      lifecycleJournalPath: journalPath,
      restartRng: () => 1,
      mcpMonitorIntervalMs: 0,
      spawnProcess() {
        const pid = nextPid++;
        const c = fakeChild(pid);
        children.push(c);
        return c;
      },
    });

    assert.doesNotThrow(() => supervisor.spawnMemda('unit-writefail'));
    assert.doesNotThrow(() => children[0].emit('exit', 1, null));

    const status = await supervisor.getStatus();
    assert.equal(status.mcpMonitor.crash_streak, 1, 'crash bookkeeping still ran despite the journal write failing');

    t.mock.timers.reset();
    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('crash log is instance-scoped (crash-<tag>.log) and each spawn stamps an ISO-timestamp header', () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-crashlog-'));
  const crashLogPath = path.join(configDir, 'crash-crashlog-unit.log');
  let nextPid = 45000;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5306,
      instanceTag: 'crashlog-unit',
      crashLogPath,
      mcpMonitorIntervalMs: 0,
      processOps: inertProcessOpsAlwaysThrows(),
      spawnProcess() {
        const pid = nextPid++;
        return fakeChild(pid);
      },
    });

    const pid = supervisor.spawnMemda('unit-crashlog');
    assert.ok(fs.existsSync(crashLogPath));
    const contents = fs.readFileSync(crashLogPath, 'utf8');
    assert.match(contents, /^\n=== \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z pid=\d+ tag=crashlog-unit source=unit-crashlog ===\n$/);
    assert.match(contents, new RegExp(`pid=${pid}`));
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// A recovery kill — triggered by
// runMcpReadinessCheck() detecting a stale-but-present heartbeat, see
// recoverFromMcpReadinessFailure() — never gets a matching `exit` line (the
// supervisor's own intentionallyStopped flag suppresses handleChildFailure
// for that one expected exit). The `kill` line IS the only record of that
// shutdown, which is exactly why packages/agent/lib/lifecycle-journal.js treats
// `kill` as inherently non-clean for the boot-time breadcrumb. Mirrors the
// supervisor test's stale-heartbeat setup.
test('a recovery-triggered kill (stale heartbeat past grace) journals trigger=recovery', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-lifecycle-recovery-'));
  const journalPath = path.join(configDir, 'memda-lifecycle-unit.jsonl');
  const alive = new Set();
  let nextPid = 46000;
  let spawnCount = 0;

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir,
      memdaPort: 5307,
      instanceTag: 'lifecycle-recovery',
      lifecycleJournalPath: journalPath,
      processOps: {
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
      },
      // Heartbeat file exists but is way past the stale threshold below —
      // the main thread is provably wedged (a stale-but-present
      // file kills unconditionally, regardless of probe outcome).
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

    supervisor.spawnMemda('unit-recovery');
    assert.equal(spawnCount, 1);
    await supervisor.runMcpReadinessCheck();
    assert.equal(spawnCount, 2, 'the stale heartbeat must trigger exactly one recovery kill + respawn');

    const lines = readJsonl(journalPath);
    const killLine = lines.find((l) => l.event === 'kill');
    assert.ok(killLine, JSON.stringify(lines, null, 2));
    assert.equal(killLine.trigger, 'recovery');
    assertFullShape(killLine);
    // No `exit` line for the killed pid — the kill line IS the record.
    assert.equal(lines.filter((l) => l.event === 'exit').length, 0, 'the recovery-killed child must never also log an exit line');

    await supervisor.stopForProcessExit('test-cleanup');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
