'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { waitFor } = require('../../../tools/wait-for.js');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

function deferred() {
  let resolve;
  const promise = new Promise((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

test('getStatus awaits its asynchronous pid-file read before adopting the saved process', async () => {
  const pidRead = deferred();
  let asyncPidReadCalls = 0;
  const originalReadFile = fs.promises.readFile;
  fs.promises.readFile = async (filePath, encoding) => {
    asyncPidReadCalls += 1;
    assert.equal(filePath, '/nonexistent/memda-supervisor-async-pid-read/memda.pid');
    assert.equal(encoding, 'utf8');
    return pidRead.promise;
  };
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir: '/nonexistent/memda-supervisor-async-pid-read',
    memdaPort: 49991,
    mcpMonitorIntervalMs: 0,
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        if (signal === 0 && pid === 4242) return;
        throw new Error('ESRCH');
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      // Adoption now requires an ownership-passing ps row (ppid===1,
      // reparented-to-init) for the saved pid — a bare isAlive() is no longer
      // sufficient. See lib/memda-kill-authority.js.
      async listPidsWithPpid() { return [{ pid: 4242, ppid: 1, command: 'Memda' }]; },
      // The pid-file branch proves ownership with one row.
      async listPidRow(pid) { return [{ pid, ppid: 1, command: 'Memda' }]; },
    },
  });

  try {
    let settled = false;
    const statusPromise = supervisor.getStatus().then((status) => {
      settled = true;
      return status;
    });
    await Promise.resolve();

    assert.equal(asyncPidReadCalls, 1, 'status must begin the async PID read');
    assert.equal(settled, false, 'status must not use a synchronous fallback while the PID read is pending');

    pidRead.resolve('4242\n');
    const status = await statusPromise;
    assert.equal(status.running, true);
    assert.equal(status.pid, 4242);
    assert.equal(status.pidSource, 'pid_file');
  } finally {
    fs.promises.readFile = originalReadFile;
  }
});

for (const [label, read] of [
  ['missing', async () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }],
  ['malformed', async () => 'not-a-pid\n'],
  ['rejected', async () => { throw new Error('EACCES'); }],
]) {
  test(`getStatus preserves no-saved-process semantics for ${label} async pid reads`, async () => {
    const originalReadFile = fs.promises.readFile;
    fs.promises.readFile = read;
    try {
      const supervisor = createMemdaSupervisor({
        ctmDir: __dirname, configDir: '/nonexistent/memda-supervisor-async-pid-read',
        memdaPort: 49992, mcpMonitorIntervalMs: 0,
        processOps: { pid: 1000, kill() { throw new Error('ESRCH'); }, async findPidsByExactCommand() { return []; }, async findListeningPidsByExactCommand() { return []; }, async listPidsWithPpid() { return []; } },
      });
      const status = await supervisor.getStatus();
      assert.equal(status.running, false);
      assert.equal(status.pidSource, 'none');
    } finally { fs.promises.readFile = originalReadFile; }
  });
}

// bootStart() adopts a Memda daemon left running by the previous CTM when its
// /healthz code.buildHash equals the on-disk tree, replaces it exactly once (reason build-changed)
// when it differs, and keeps today's kill+spawn when /healthz is unreachable.
function bootAdoptionHarness({ health, diskHash, label }) {
  const os = require('node:os');
  const path = require('node:path');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-boot-adopt-${label}-`));
  fs.writeFileSync(path.join(configDir, 'memda.pid'), '4242\n');
  const alive = new Set([4242]);
  const kills = [];
  const spawns = [];
  const sleeps = [];
  let nextPid = 52000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: 49993,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    nativeDeps: { async check() { return { ok: true, code: 'ok', message: 'ok' }; }, async rebuild() { return { ok: true }; }, shouldRebuild() { return false; } },
    mcpReadyProbe: async () => ({ ok: true }),
    checkForegroundLedger: async () => (Array.isArray(health) ? (health.length > 1 ? health.shift() : health[0]) : health),
    computeLocalBuildHash: async () => diskHash,
    bootAdoptionSleep: async (ms) => { sleeps.push(ms); },
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) { if (!alive.has(pid)) throw new Error('ESRCH'); return; }
        kills.push([pid, signal]);
        alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return alive.has(4242) ? [{ pid: 4242, ppid: 1, command: 'Memda' }] : []; },
    },
    spawnProcess() {
      const pid = nextPid++;
      alive.add(pid);
      spawns.push(pid);
      const child = new (require('node:events').EventEmitter)();
      child.pid = pid;
      child.unref = () => {};
      return child;
    },
  });
  const journal = () => {
    try { return fs.readFileSync(path.join(configDir, 'lifecycle.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch { /* expected: no lifecycle journal written yet means no rows */ return []; }
  };
  return { supervisor, configDir, kills, spawns, sleeps, journal };
}

test('bootStart adopts a running daemon whose /healthz build equals the disk tree: no kill, no spawn, pid retained', async () => {
  const h = bootAdoptionHarness({ label: 'equal', health: { ok: true, code: { buildHash: 'a'.repeat(64) } }, diskHash: 'a'.repeat(64) });
  try {
    const pid = await h.supervisor.bootStart();
    assert.equal(pid, 4242);
    assert.deepEqual(h.kills, []);
    assert.deepEqual(h.spawns, []);
    const status = await h.supervisor.getStatus();
    assert.equal(status.pid, 4242);
    assert.equal(status.last_boot_adoption.decision, 'adopted');
  } finally { h.supervisor.stopMcpReadinessMonitor(); fs.rmSync(h.configDir, { recursive: true, force: true }); }
});

for (const [label, daemonBuild] of [['different', 'b'.repeat(64)], ['unreported', undefined]]) {
  test(`bootStart replaces a ${label}-build daemon exactly once with reason build-changed`, async () => {
    const h = bootAdoptionHarness({ label, health: { ok: true, code: daemonBuild ? { buildHash: daemonBuild } : {} }, diskHash: 'a'.repeat(64) });
    try {
      const pid = await h.supervisor.bootStart();
      assert.equal(h.spawns.length, 1);
      assert.equal(pid, h.spawns[0]);
      assert.ok(h.kills.some(([p]) => p === 4242), 'the stale-build daemon is signalled');
      const rows = h.journal().filter((r) => r.trigger === 'build-changed');
      assert.equal(rows.length, 1);
      const status = await h.supervisor.getStatus();
      assert.equal(status.last_boot_adoption.reason, 'build-changed');
      assert.ok(!h.journal().some((r) => r.event === 'exit' && r.trigger === 'adopted_exit'), 'a deliberate replacement is not an adopted-daemon crash');
    } finally { h.supervisor.stopMcpReadinessMonitor(); fs.rmSync(h.configDir, { recursive: true, force: true }); }
  });
}

test('bootStart keeps today\'s kill + spawn when the running daemon\'s /healthz is unreachable', async () => {
  const h = bootAdoptionHarness({ label: 'unreachable', health: { ok: false, code: 'ECONNREFUSED' }, diskHash: 'a'.repeat(64) });
  try {
    const pid = await h.supervisor.bootStart();
    assert.equal(h.spawns.length, 1);
    assert.equal(pid, h.spawns[0]);
    assert.ok(h.kills.some(([p]) => p === 4242));
    assert.equal(h.journal().filter((r) => r.trigger === 'build-changed').length, 0);
  } finally { h.supervisor.stopMcpReadinessMonitor(); fs.rmSync(h.configDir, { recursive: true, force: true }); }
});

test('the Memda build hash computed by CTM equals the one the daemon reports (same file walk, same format)', async () => {
  const path = require('node:path');
  const os = require('node:os');
  const { computeMemdaBuildHash } = require('../lib/memda-build-identity');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-build-parity-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'));
    fs.mkdirSync(path.join(root, 'tests'));
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'agent.js'), 'a');
    fs.writeFileSync(path.join(root, 'lib', 'x.js'), 'b');
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(path.join(root, 'tests', 'skip.js'), 'skipped');
    fs.writeFileSync(path.join(root, 'node_modules', 'skip.js'), 'skipped');
    fs.writeFileSync(path.join(root, 'notes.md'), 'skipped');
    const ctmSide = await computeMemdaBuildHash(root);
    const memdaSide = await require('@memda/agent/lib/build-identity').computeMemdaBuildHash(root);
    assert.match(ctmSide, /^[0-9a-f]{64}$/);
    assert.equal(memdaSide, ctmSide);
    fs.writeFileSync(path.join(root, 'lib', 'x.js'), 'changed');
    assert.notEqual(await computeMemdaBuildHash(root), ctmSide);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('bootStart re-probes once when /healthz has no buildHash yet and adopts if the daemon then reports the matching build', async () => {
  const hash = 'c'.repeat(64);
  const h = bootAdoptionHarness({ label: 'rehash', health: [{ ok: true, code: { buildHash: null } }, { ok: true, code: { buildHash: hash } }], diskHash: hash });
  try {
    assert.equal(await h.supervisor.bootStart(), 4242);
    assert.deepEqual(h.sleeps, [2000]);
    assert.deepEqual(h.kills, []);
    assert.deepEqual(h.spawns, []);
  } finally { h.supervisor.stopMcpReadinessMonitor(); fs.rmSync(h.configDir, { recursive: true, force: true }); }
});

// whenRestartSettled: a provider save waits for the config-change restart chain.
function restartSupervisor(nativeDeps) {
  return createMemdaSupervisor({
    ctmDir: __dirname, configDir: '/nonexistent/memda-supervisor-restart-settled',
    memdaPort: 49993, mcpMonitorIntervalMs: 0, nativeDeps,
    processOps: { pid: 1000, kill() { throw new Error('ESRCH'); }, async findPidsByExactCommand() { return []; }, async findListeningPidsByExactCommand() { return []; }, async listPidsWithPpid() { return []; } },
  });
}
const BLOCKED = { ok: false, code: 'blocked', message: 'blocked for test' };

test('whenRestartSettled resolves at once when no restart is in flight', async () => {
  const supervisor = restartSupervisor({ check: async () => ({ ok: true }), rebuild: async () => ({}), shouldRebuild: () => false });
  assert.deepEqual(await supervisor.whenRestartSettled(), { waited: false, timedOut: false });
});

for (const [label, makeDeps] of [
  ['a blocked (not-ready) result', (gate) => ({ check: async () => { await gate.promise; return BLOCKED; }, rebuild: async () => ({}), shouldRebuild: () => false })],
  ['a rejected chain', (gate) => ({ check: async () => { await gate.promise; return BLOCKED; }, rebuild: async () => ({}), shouldRebuild: () => { throw new Error('boom'); } })],
]) {
  test(`whenRestartSettled stays pending until the restart chain settles: ${label}`, async () => {
    const gate = deferred();
    const supervisor = restartSupervisor(makeDeps(gate));
    const origError = console.error;
    console.error = () => {};
    try {
      supervisor.restartQuiet();
      let settled = false;
      const waiter = supervisor.whenRestartSettled().then((r) => { settled = true; return r; });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      assert.equal(settled, false, 'must stay pending while the chain is pending');
      gate.resolve();
      assert.deepEqual(await waiter, { waited: true, timedOut: false });
      assert.deepEqual(await supervisor.whenRestartSettled(), { waited: false, timedOut: false });
    } finally { console.error = origError; }
  });
}

test('whenRestartSettled gives up after maxWaitMs when the chain never settles', async () => {
  const supervisor = restartSupervisor({ check: () => new Promise(() => {}), rebuild: async () => ({}), shouldRebuild: () => false });
  supervisor.restartQuiet();
  assert.deepEqual(await supervisor.whenRestartSettled(50), { waited: true, timedOut: true });
});

// withRestartSettled against a fake supervisor whose restartQuiet chain the test controls.
const { withRestartSettled } = require('../lib/memda-restart-settled');
function fakeRestartSupervisor() {
  const chains = [];
  const supervisor = withRestartSettled({ restartQuiet() { const d = deferred(); chains.push(d); return d.promise; } });
  return { supervisor, chains };
}
const tick = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

test('withRestartSettled: nothing in flight resolves at once; ready chain releases the waiter', async () => {
  const { supervisor, chains } = fakeRestartSupervisor();
  assert.deepEqual(await supervisor.whenRestartSettled(), { waited: false, timedOut: false });
  supervisor.restartQuiet();
  let settled = false;
  const waiter = supervisor.whenRestartSettled().then((r) => { settled = true; return r; });
  await tick();
  assert.equal(settled, false);
  chains[0].resolve(4321); // a ready restart resolves with the new pid
  assert.deepEqual(await waiter, { waited: true, timedOut: false });
  assert.deepEqual(await supervisor.whenRestartSettled(), { waited: false, timedOut: false });
});

test('withRestartSettled: a rejected chain still resolves the waiter', async () => {
  const supervisor = withRestartSettled({ restartQuiet() { return Promise.reject(new Error('boom')); } });
  supervisor.restartQuiet().catch(() => { /* expected: the test only needs the wrapper to survive a rejected chain */ });
  assert.deepEqual(await supervisor.whenRestartSettled(), { waited: true, timedOut: false });
});

test('withRestartSettled: a never-settling chain times out', async () => {
  const { supervisor } = fakeRestartSupervisor();
  supervisor.restartQuiet();
  assert.deepEqual(await supervisor.whenRestartSettled(20), { waited: true, timedOut: true });
});

test('withRestartSettled: a second restartQuiet while the first is pending waits for the latest', async () => {
  const { supervisor, chains } = fakeRestartSupervisor();
  supervisor.restartQuiet();
  supervisor.restartQuiet();
  let settled = false;
  const waiter = supervisor.whenRestartSettled().then((r) => { settled = true; return r; });
  chains[0].resolve(1);
  await tick();
  assert.equal(settled, false, 'first chain settling must not release a waiter on the latest chain');
  chains[1].resolve(2);
  assert.deepEqual(await waiter, { waited: true, timedOut: false });
});

// onChildReady() is a
// one-per-edge TRIGGER with no bearing on readiness. Two public paths reach markChildReady():
// waitForMcpReady() (its success branch) and mcpReadyProbeOnce(); spawnMemda() clears the
// `childBecameReadyAt` latch, which is what makes a later success a NEW edge. A falsy pid skips the
// isAlive() check, and the injected mcpReadyProbe answers ok, so no port and no real process is used.
function readyEdgeHarness() {
  const alive = new Set();
  let nextPid = 61000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir: '/nonexistent/memda-supervisor-ready-edge',
    memdaPort: 49994,
    mcpMonitorIntervalMs: 0,
    mcpReadyProbe: async () => ({ ok: true }),
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) { if (!alive.has(pid)) throw new Error('ESRCH'); return; }
        alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
    },
    spawnProcess() {
      const pid = nextPid++;
      alive.add(pid);
      const child = new (require('node:events').EventEmitter)();
      child.pid = pid;
      child.unref = () => {};
      return child;
    },
  });
  return { supervisor };
}

test('onChildReady fires once per !ready->ready edge, isolates a throwing listener from readiness, and unsubscribes', async () => {
  const { supervisor } = readyEdgeHarness();
  const calls = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    // The throwing listener is registered FIRST, so "the later listener still ran" is what proves
    // one bad subscriber cannot starve the others (or readiness).
    supervisor.onChildReady(() => { calls.push('boom'); throw new Error('listener exploded'); });
    const unsubscribe = supervisor.onChildReady(() => { calls.push('good'); });

    const first = await supervisor.waitForMcpReady(null, 'test', { timeoutMs: 0 });
    assert.equal(first.ok, true, 'the readiness probe itself still succeeds');
    assert.deepEqual(calls, ['boom', 'good'], 'both listeners ran on the edge, in registration order');

    // Reaching markChildReady again WITHOUT a new spawn is not an edge: the latch is still set,
    // so the listeners are not re-notified (this is the "exactly once per edge" contract).
    const second = await supervisor.mcpReadyProbeOnce({ pid: null, source: 'test', timeoutMs: 0 });
    assert.equal(second.ok, true);
    assert.deepEqual(calls, ['boom', 'good'], 'a repeated reach of markChildReady is not a new edge');

    // A real new edge: spawnMemda() clears the ready latch, and the next successful wait re-fires.
    supervisor.spawnMemda('test');
    await supervisor.waitForMcpReady(null, 'test', { timeoutMs: 0 });
    assert.deepEqual(calls, ['boom', 'good', 'boom', 'good'], 'the next !ready->ready edge fires the listeners again');

    // Unsubscribe stops later calls to THAT listener only.
    unsubscribe();
    supervisor.spawnMemda('test');
    await supervisor.waitForMcpReady(null, 'test', { timeoutMs: 0 });
    assert.deepEqual(calls, ['boom', 'good', 'boom', 'good', 'boom'], 'an unsubscribed listener is never called again');

    assert.ok(errors.some((line) => line.includes('[memda-supervisor] onChildReady listener failed: listener exploded')),
      'the throwing listener is REPORTed on stderr');

    const status = await supervisor.getStatus();
    assert.equal(status.running, true, 'a throwing listener never affects the running verdict');
    assert.equal(status.mcpReady && status.mcpReady.ok, true, 'a throwing listener never affects readiness');
  } finally {
    console.error = originalError;
    supervisor.stopMcpReadinessMonitor();
  }
});

// Memda's /healthz readiness.brain_query block rides the same opportunistic
// foreground-ledger tick as code/schema (lib/memda-foreground-ledger-probe.js) and is surfaced on
// mcpMonitorSnapshot() as `brain_query` — reached here through getStatus().mcpMonitor, the only
// accessor the supervisor exports (mcpMonitorSnapshot() itself is closure-private; the existing
// code/schema fields are read the same way).
test('mcpMonitor.brain_query mirrors the ledger tick and survives a later tick that omits it', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const { EventEmitter } = require('node:events');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-brain-query-'));
  const alive = new Set([4242]);
  let ledger = { ok: true, brainQuery: { ready: false, retry_after_ms: 1200 } };
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: 49994,
    mcpMonitorIntervalMs: 0,
    mcpMonitorStartupGraceMs: 0,
    mcpReadyProbe: async () => ({ ok: true, toolCount: 1 }),
    checkForegroundLedger: async () => ledger,
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) { if (!alive.has(pid)) throw new Error('ESRCH'); return; }
        alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
    },
    spawnProcess() {
      const child = new EventEmitter();
      child.pid = 4242;
      child.unref = () => {};
      return child;
    },
  });

  try {
    supervisor.spawnMemda('unit-brain-query');
    await supervisor.runMcpReadinessCheck();
    assert.deepEqual((await supervisor.getStatus()).mcpMonitor.brain_query, { ready: false, retry_after_ms: 1200 });

    // An older memda build (or an older /healthz) omits readiness.brain_query: the cached
    // reading must survive rather than being blanked to null.
    ledger = { ok: true };
    await supervisor.runMcpReadinessCheck();
    assert.deepEqual((await supervisor.getStatus()).mcpMonitor.brain_query, { ready: false, retry_after_ms: 1200 });
  } finally {
    await supervisor.stopForProcessExit('test-cleanup');
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The supervisor's ACTUAL readiness request options. This drives the real
// `defaultMcpReadyProbe` through the real `requestMcpJson` closure over a MOCKED `http.request`, so
// the fixed supervisor/health telemetry labels and the unchanged auth/method/path/target are asserted
// on the options production actually sends. No server, socket, bind, subprocess or network is used;
// the stubbed upstream answers 503 so the probe is allowed to fail without a full MCP handshake.
test('the supervisor readiness probe tags its real http.request options', async (t) => {
  const http = require('node:http');
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const os = require('node:os');
  const path = require('node:path');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-telemetry-'));
  const captured = [];

  t.mock.method(http, 'request', (options, callback) => {
    captured.push(options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const res = new Readable({ read() {} });
        res.statusCode = 503;
        callback(res);
        res.push(Buffer.from('memda upstream unavailable', 'utf8'));
        res.push(null);
      });
    };
    return req;
  });

  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: 1, // mock-only: nothing binds, and http.request never leaves the stub above
    memdaToken: 'unit-supervisor-token',
    mcpMonitorIntervalMs: 0,
  });

  try {
    const result = await supervisor.mcpReadyProbeOnce({ pid: null });
    assert.equal(result.ok, false, 'a 503 upstream is not ready — the probe is allowed to fail');
    assert.equal(captured.length, 1, 'exactly one real request reached the mocked http.request');
    const options = captured[0];
    assert.equal(options.method, 'POST');
    assert.equal(options.path, '/mcp');
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 1);
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers['MCP-Protocol-Version'], '2025-06-18');
    assert.equal(options.headers.Authorization, 'Bearer unit-supervisor-token', 'auth is unchanged');
    assert.equal(options.headers['X-Memda-Memory-Client'], 'supervisor');
    assert.equal(options.headers['X-Memda-Memory-Surface'], 'health');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The readiness probe CARRIES the child's loaded-capability report.
// This drives the real `defaultMcpReadyProbe` through the real `requestMcpJson` closure over a MOCKED
// `http.request` (no server, socket, bind or subprocess), answering the three-call MCP handshake so
// the success path is the one under test. The report is normalized by the shared comparison
// normalizer; a MISSING report stays `null` and never rejects a healthy older daemon, and the
// permissionAuthority pairing and liveness semantics are untouched.
function handshakeMock(t, response) {
  const http = require('node:http');
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const seen = [];
  t.mock.method(http, 'request', (options, callback) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      const message = JSON.parse(body);
      seen.push(message);
      // Dispatch on the PARSED request method — never on the position in `seen`: this one mock serves
      // several daemons in one test, so a second `initialize` is already the FOURTH request overall and a
      // positional dispatch would answer it with the tools/call payload (that silently turned a healthy
      // older daemon into "not ready"). The id is echoed exactly as the request carried it, so no
      // handshake can be answered under another handshake's id.
      const payload = message.method === 'initialize'
        ? { jsonrpc: '2.0', id: message.id, result: { serverInfo: { name: NAME_TO_PROJECT.get('@memda/agent') } } }
        : message.method === 'tools/list'
          ? { jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'memda_memory_status' }] } }
          : message.method === 'tools/call'
            ? { jsonrpc: '2.0', id: message.id, result: { isError: false, structuredContent: response.structured } }
            // Any other method is answered EMPTY rather than with a remembered payload: an unexpected
            // request then fails the probe loudly instead of being silently mis-answered.
            : { jsonrpc: '2.0', id: message.id, result: {} };
      queueMicrotask(() => {
        const res = new Readable({ read() {} });
        res.statusCode = 200;
        callback(res);
        res.push(Buffer.from(JSON.stringify(payload), 'utf8'));
        res.push(null);
      });
    };
    return req;
  });
  return seen;
}

test('the readiness probe carries the daemon\'s normalized loaded-capability report', async (t) => {
  const { MEMDA_CAPABILITY_KEYS } = require('@memda/shared/agent-memory-compatibility');
  const os = require('node:os');
  const path = require('node:path');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-memory-'));
  const loaded = {
    schema: 1,
    pid: 4242,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: 'a'.repeat(40),
    capabilities: {
      capture_policy: 3, recall_policy: 3, usage_schema: 2, context_state_policy: 2, query_context_policy: 1,
    },
  };
  // ONE mock, three daemons: the response is swapped between probes instead of re-mocking http.request.
  const response = { structured: { ok: true, permissionAuthority: { pid: 4242 }, memory: loaded } };
  const seen = handshakeMock(t, response);
  const supervisor = createMemdaSupervisor({ ctmDir: __dirname, configDir, memdaPort: 1, mcpMonitorIntervalMs: 0 });
  try {
    const result = await supervisor.mcpReadyProbeOnce({ pid: null });
    assert.equal(result.ok, true, 'a healthy daemon is ready');
    assert.equal(seen.length, 3, 'initialize + tools/list + tools/call');
    assert.deepEqual(result.memory, loaded, 'the report is carried, normalized, unchanged');
    assert.deepEqual(Object.keys(result.memory.capabilities), [...MEMDA_CAPABILITY_KEYS]);
    assert.equal(result.permissionAuthority.pid, 4242, 'the permissionAuthority pairing field is preserved');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }

  // An OLDER daemon that reports no memory at all is still READY: the absent report is null.
  response.structured = { ok: true, permissionAuthority: null };
  const absentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-absent-'));
  const absentSupervisor = createMemdaSupervisor({ ctmDir: __dirname, configDir: absentDir, memdaPort: 1, mcpMonitorIntervalMs: 0 });
  try {
    const result = await absentSupervisor.mcpReadyProbeOnce({ pid: null });
    assert.equal(result.ok, true, 'a missing report never fails a healthy daemon');
    assert.equal(result.memory, null);
  } finally {
    fs.rmSync(absentDir, { recursive: true, force: true });
  }

  // A MALFORMED report (unknown container schema) normalizes to null too — never to a fabricated one.
  response.structured = { ok: true, memory: { ...loaded, schema: 99 } };
  const malformedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-supervisor-malformed-'));
  const malformedSupervisor = createMemdaSupervisor({ ctmDir: __dirname, configDir: malformedDir, memdaPort: 1, mcpMonitorIntervalMs: 0 });
  try {
    const result = await malformedSupervisor.mcpReadyProbeOnce({ pid: null });
    assert.equal(result.ok, true);
    assert.equal(result.memory, null, 'a future/unknown container is unknown, never parsed as compatible');
  } finally {
    fs.rmSync(malformedDir, { recursive: true, force: true });
  }

  // Every daemon ran the WHOLE handshake, in order, under its own request ids: three daemons, three
  // requests each. Without this the absent/malformed cases could "pass" on a mock that never let them
  // reach real readiness success (the previous positional dispatch did exactly that).
  const HANDSHAKE = ['initialize', 'tools/list', 'tools/call'];
  assert.equal(seen.length, 9, 'three daemons, three requests each');
  for (let daemon = 0; daemon < 3; daemon += 1) {
    const handshake = seen.slice(daemon * 3, daemon * 3 + 3);
    assert.deepEqual(handshake.map((message) => message.method), HANDSHAKE,
      `daemon ${daemon + 1} ran the full handshake in order`);
    assert.deepEqual(handshake.map((message) => message.id), [1, 2, 3],
      `daemon ${daemon + 1} kept its own request ids`);
  }
});

// Native-Windows boot readiness: ~40s measured from spawn to binding 5699 on win32
// (module load + agent boot), so the POSIX-sized 30s deadline false-failed every Windows boot. The
// deadline is now platform-aware and a timed-out-but-recovering boot logs ONE recovery line, while a
// daemon that never binds or exits is still reported as failed. bootStart()'s watch is fire-and-forget
// (it returns the pid at once), so these tests observe its console lines; `bySource` counts probes per
// wait so a test can prove the bounded follow-up actually ran.
function bootReadinessHarness({ probe = async () => ({ ok: true }), platform, spawnAlive = true, extra = {} } = {}) {
  const alive = new Set();
  const bySource = { boot: 0, boot_recovery: 0 };
  let nextPid = 63000;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir: '/nonexistent/memda-supervisor-boot-readiness',
    memdaPort: 49995,
    mcpMonitorIntervalMs: 0,
    mcpReadyProbe: async (context) => { bySource[context.source] = (bySource[context.source] || 0) + 1; return probe(context); },
    nativeDeps: { async check() { return { ok: true, code: 'ok', message: 'ok' }; }, async rebuild() { return { ok: true }; }, shouldRebuild() { return false; } },
    processOps: {
      pid: 1000,
      ...(platform ? { platform } : {}),
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) { if (!alive.has(pid)) throw new Error('ESRCH'); return; }
        alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
      async listPidRow() { return null; },
    },
    spawnProcess() {
      const pid = nextPid++;
      if (spawnAlive) alive.add(pid);
      const child = new (require('node:events').EventEmitter)();
      child.pid = pid;
      child.unref = () => {};
      return child;
    },
    ...extra,
  });
  return { supervisor, bySource };
}

async function withCapturedBootLogs(run) {
  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(args.join(' '));
  try { return await run(logs); } finally { console.log = originalLog; console.error = originalError; }
}

test('the readiness deadline is platform-aware (win32 ~40s boot vs the POSIX 30s)', async () => {
  const win32 = bootReadinessHarness({ platform: 'win32' });
  const posix = bootReadinessHarness({ platform: 'linux' });
  try {
    assert.equal((await win32.supervisor.getStatus()).mcpMonitor.startup_grace_ms, 90000, 'win32 gets the ~2.3x measured worst case');
    assert.equal((await posix.supervisor.getStatus()).mcpMonitor.startup_grace_ms, 30000, 'POSIX is unchanged');
  } finally {
    win32.supervisor.stopMcpReadinessMonitor();
    posix.supervisor.stopMcpReadinessMonitor();
  }
});

test('a slow-but-healthy boot that times out logs the failure and then ONE recovery line', async () => {
  const h = bootReadinessHarness({
    probe: async ({ source }) => {
      if (source === 'boot_recovery') return { ok: true };
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5699'), { code: 'ECONNREFUSED' });
    },
    extra: { mcpReadyTimeoutMs: 40, mcpReadyRetryMs: 20 },
  });
  try {
    await withCapturedBootLogs(async (logs) => {
      await h.supervisor.bootStart();
      await waitFor(() => logs.some((line) => /MCP ready after \d+ms \(boot\)/.test(line)), { label: 'boot recovery line' });
      assert.equal(logs.filter((line) => line.includes('Boot start MCP readiness failed')).length, 1, 'the timeout is reported');
      assert.equal(logs.filter((line) => /MCP ready after \d+ms \(boot\)/.test(line)).length, 1, 'exactly one recovery line');
    });
    assert.equal(h.bySource.boot_recovery, 1, 'the bounded follow-up probed again');
  } finally { h.supervisor.stopMcpReadinessMonitor(); }
});

test('a daemon that never binds is still reported as failed', async () => {
  const h = bootReadinessHarness({
    probe: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5699'), { code: 'ECONNREFUSED' }); },
    extra: { mcpReadyTimeoutMs: 40, mcpReadyRetryMs: 20 },
  });
  try {
    await withCapturedBootLogs(async (logs) => {
      await h.supervisor.bootStart();
      await waitFor(() => h.bySource.boot_recovery >= 1, { label: 'recovery probe ran' });
      await waitFor(() => logs.some((line) => line.includes('Boot start MCP readiness failed')), { label: 'boot failure line' });
      assert.equal(logs.filter((line) => line.includes('Boot start MCP readiness failed')).length, 1);
      assert.equal(logs.filter((line) => /MCP ready after/.test(line)).length, 0, 'a never-ready daemon logs no recovery');
    });
  } finally { h.supervisor.stopMcpReadinessMonitor(); }
});

test('a daemon that exits before binding is still reported as failed', async () => {
  const h = bootReadinessHarness({ probe: async () => ({ ok: true }), spawnAlive: false });
  try {
    await withCapturedBootLogs(async (logs) => {
      await h.supervisor.bootStart();
      await waitFor(() => logs.some((line) => line.includes('exited before MCP became ready')), { label: 'exited-before-ready line' });
      assert.equal(logs.filter((line) => /exited before MCP became ready/.test(line)).length, 1);
      assert.equal(logs.filter((line) => /MCP ready after/.test(line)).length, 0, 'a dead daemon is not recovered');
    });
    assert.equal(h.bySource.boot, 0, 'a daemon already gone is never probed');
    assert.equal(h.bySource.boot_recovery, 0, 'no follow-up probe for a daemon that already exited');
  } finally { h.supervisor.stopMcpReadinessMonitor(); }
});

// bootStart() and a native-dependency preflight that TIMES OUT. On a loaded machine the preflight child
// can miss its deadline while the modules are fine; boot must retry it (with backoff) and start Memda,
// not leave CTM running with no daemon until someone calls POST /api/start/memda. A real failure (an
// ABI mismatch) still blocks the boot without retries. Fake processOps, a fake spawn, a stubbed native
// check and a recording sleep: no real Memda starts, and the port is never 3456/3457.
const NATIVE_TIMEOUT = { ok: false, code: 'native_dependency_check_timeout', message: 'Native dependency check timed out after 30000ms.' };
const NATIVE_ABI = { ok: false, code: 'native_dependency_abi_mismatch', message: 'compiled against a different Node.js version' };
const NATIVE_OK = { ok: true, code: 'ok', message: 'ok' };

function nativeRetryHarness(t, checks, { delaysMs = [10, 20, 30], disableAfterSleep = false } = {}) {
  const os = require('node:os');
  const path = require('node:path');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-boot-native-retry-'));
  const spawns = [];
  const sleeps = [];
  let checkCalls = 0;
  let disabled = false;
  const supervisor = createMemdaSupervisor({
    ctmDir: path.join(__dirname, '..'),
    configDir,
    memdaPort: 49994,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    isDisabled: () => disabled,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    nativeDeps: {
      async check() { checkCalls += 1; return checks.length > 1 ? checks.shift() : checks[0]; },
      async rebuild() { throw new Error('a timed-out or ABI preflight in this file is never rebuilt'); },
      shouldRebuild() { return false; },
    },
    bootNativeRetryDelaysMs: delaysMs,
    bootNativeRetrySleep: async (ms) => { sleeps.push(ms); if (disableAfterSleep) disabled = true; },
    mcpReadyProbe: async () => ({ ok: true }),
    processOps: {
      pid: 1000,
      kill(pid, signal) { if (signal === 0 || signal === undefined) throw new Error('ESRCH'); },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
    },
    spawnProcess() {
      const child = new (require('node:events').EventEmitter)();
      child.pid = 52000 + spawns.length;
      child.unref = () => {};
      spawns.push(child.pid);
      return child;
    },
  });
  t.after(() => { supervisor.stopMcpReadinessMonitor(); fs.rmSync(configDir, { recursive: true, force: true }); });
  return { supervisor, spawns, sleeps, checks: () => checkCalls };
}

test('a timed-out boot preflight is retried with backoff and Memda then starts', async (t) => {
  const h = nativeRetryHarness(t, [NATIVE_TIMEOUT, NATIVE_TIMEOUT, NATIVE_OK]);
  const pid = await h.supervisor.bootStart();
  assert.equal(h.spawns.length, 1, 'the daemon was spawned without manual action');
  assert.equal(pid, h.spawns[0]);
  assert.deepEqual(h.sleeps, [10, 20], 'one backoff wait per timed-out attempt');
  assert.equal(h.checks(), 3);
});

test('a preflight that keeps timing out blocks the boot after the bounded retries, naming the code', async (t) => {
  const h = nativeRetryHarness(t, [NATIVE_TIMEOUT]);
  const errors = [];
  t.mock.method(console, 'error', (line) => errors.push(String(line)));
  assert.equal(await h.supervisor.bootStart(), null);
  assert.equal(h.spawns.length, 0);
  assert.deepEqual(h.sleeps, [10, 20, 30]);
  assert.ok(errors.some((line) => line.includes('native_dependency_check_timeout')), errors.join('\n'));
});

test('an ABI mismatch is not retried', async (t) => {
  const h = nativeRetryHarness(t, [NATIVE_ABI]);
  t.mock.method(console, 'error', () => {});
  assert.equal(await h.supervisor.bootStart(), null);
  assert.equal(h.spawns.length, 0);
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.checks(), 1);
});

test('a boot disabled during the backoff wait does not spawn', async (t) => {
  const h = nativeRetryHarness(t, [NATIVE_TIMEOUT, NATIVE_OK], { disableAfterSleep: true });
  assert.equal(await h.supervisor.bootStart(), null);
  assert.equal(h.spawns.length, 0);
  assert.equal(h.checks(), 1);
});
