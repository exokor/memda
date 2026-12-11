'use strict';

// The wiring surfaces that have no boot to run under in a unit test —
//   * the env flags,
//   * the local diagnostics route GET /api/diagnostics/self-restart, proved IN-PROCESS with a fake S
//     and a fake watchdog,
//   * the LAN listener's local-errno sink,
//   * the golden self-restart alarm input,
//   * the dev/test fault seam,
//   * the two STOP sites and the WATCH=0 gate in the boot wiring.
// Hermetic: temp dirs under os.tmpdir(), injected fs/timers, no socket, no listener, no real timer.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const envFlags = require('../lib/env-flags');
const diagnosticsApi = require('../lib/api/diagnostics');
const lanListener = require('../lib/lan-listener');
const perfTracker = require('../lib/perf-tracker');
const { armSelfRestartFault, FAULT_ROLES, FAULT_MODES, MARKER_NAME, TOP_UP_MS } = require('../lib/self-restart-fault');
const { createSelfRestartWatchdog } = require('../lib/self-restart-watchdog');
const policyModule = require('../lib/self-restart-policy');

const REPO_ROOT = path.join(__dirname, '..');
const FLAG_NAMES = [
  'CTM_SELF_RESTART_WATCH',
  'CTM_SELF_RESTART',
  'CTM_SELF_RESTART_DEV',
  'CTM_SELF_RESTART_PROBE_MS',
  'CTM_SELF_RESTART_BOOT_GRACE_MS',
  'CTM_SELF_RESTART_MIN_INTERVAL_MS',
  'CTM_SELF_RESTART_FAULT',
];

/** Run `fn` with the named flags set, restoring every one afterwards. */
function withEnv(vars, fn) {
  const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** A temp dir that is removed on exit; the caller writes only inside it. */
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-self-restart-'));
  after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ } });
  return dir;
}

after(() => {
  for (const name of FLAG_NAMES) delete process.env[name];
});

// ---------------------------------------------------------------------------------------------
// Flags (first half)
// ---------------------------------------------------------------------------------------------

describe('self-restart flags', () => {
  test('the declared defaults match the policy (WATCH/self-restart ON, dev OFF, tunables at the policy defaults)', () => {
    withEnv(Object.fromEntries(FLAG_NAMES.map((n) => [n, undefined])), () => {
      assert.equal(envFlags.selfRestartWatchEnabled(), true);
      assert.equal(envFlags.selfRestartEnabled(), true);
      assert.equal(envFlags.selfRestartDevEnabled(), false);
      assert.equal(envFlags.selfRestartProbeMs(), 30000);
      assert.equal(envFlags.selfRestartBootGraceMs(), 600000);
      assert.equal(envFlags.selfRestartMinIntervalMs(), 1800000);
      assert.equal(envFlags.selfRestartFault(), '');
    });
  });

  test('each flag parses its own token (and an int falls back on garbage)', () => {
    withEnv({ CTM_SELF_RESTART_WATCH: '0' }, () => assert.equal(envFlags.selfRestartWatchEnabled(), false));
    withEnv({ CTM_SELF_RESTART_WATCH: 'off' }, () => assert.equal(envFlags.selfRestartWatchEnabled(), false));
    withEnv({ CTM_SELF_RESTART: '0' }, () => assert.equal(envFlags.selfRestartEnabled(), false));
    withEnv({ CTM_SELF_RESTART_DEV: '1' }, () => assert.equal(envFlags.selfRestartDevEnabled(), true));
    withEnv({ CTM_SELF_RESTART_PROBE_MS: '5000' }, () => assert.equal(envFlags.selfRestartProbeMs(), 5000));
    withEnv({ CTM_SELF_RESTART_PROBE_MS: 'nope' }, () => assert.equal(envFlags.selfRestartProbeMs(), 30000, 'a non-numeric int falls back'));
    withEnv({ CTM_SELF_RESTART_BOOT_GRACE_MS: '30000' }, () => assert.equal(envFlags.selfRestartBootGraceMs(), 30000));
    withEnv({ CTM_SELF_RESTART_MIN_INTERVAL_MS: '60000' }, () => assert.equal(envFlags.selfRestartMinIntervalMs(), 60000));
    withEnv({ CTM_SELF_RESTART_FAULT: 'emfile-once' }, () => assert.equal(envFlags.selfRestartFault(), 'emfile-once'));
    withEnv({ CTM_SELF_RESTART_FAULT: 'emfile-always' }, () => assert.equal(envFlags.selfRestartFault(), 'emfile-always'));
  });
});

// ---------------------------------------------------------------------------------------------
// The watchdog mode the wiring's flags produce (second half)
// ---------------------------------------------------------------------------------------------

describe('watchdog flags → snapshot mode', () => {
  function watchdog(flags) {
    return createSelfRestartWatchdog({
      flags, dataDir: null, now: () => 1_700_000_000_000,
      fdEvidence: { openReserve() {}, releaseReserve() {}, isLocalErrno: () => false, noteError() {}, recentErrors: () => [], limit: () => ({ soft: 100, hard: 200 }), count: () => ({ count: 1 }), breakdown: () => ({}), capture: () => ({}) },
      supervisor: () => 'dev-loop',
    });
  }

  test('WATCH off reads mode "off"; CTM_SELF_RESTART=0 reads mode "detect_only"; both on reads "restart"', () => {
    assert.equal(watchdog({ enabled: false, restartEnabled: true }).snapshot().mode, 'off');
    assert.equal(watchdog({ enabled: true, restartEnabled: false }).snapshot().mode, 'detect_only');
    assert.equal(watchdog({ enabled: true, restartEnabled: true }).snapshot().mode, 'restart');
  });
});

// ---------------------------------------------------------------------------------------------
// GET /api/diagnostics/self-restart (proved in-process with a fake S + fake watchdog)
// ---------------------------------------------------------------------------------------------

/** A minimal res double capturing the status and the body. */
function resDouble() {
  const out = { statusCode: null, body: null, headers: null };
  return {
    out,
    writeHead(code, headers) { out.statusCode = code; out.headers = headers || null; },
    end(chunk) { out.body = chunk == null ? '' : String(chunk); },
  };
}

async function callSelfRestart(urlString) {
  const res = resDouble();
  await diagnosticsApi.apiDiagnosticsSelfRestart({ method: 'GET' }, res, new URL(urlString));
  return res.out;
}

describe('GET /api/diagnostics/self-restart', () => {
  const dataDir = tempDir();
  const evidenceDir = path.join(dataDir, 'self-restart');

  afterEach(() => { diagnosticsApi.configure({}); });

  test('with no ?evidence= it returns the watchdog snapshot() plus the agent snapshot as JSON', async () => {
    const snapshot = { enabled: true, mode: 'restart', supervisor: 'dev-loop', state: 'watching' };
    // The agent escalation rows must be reachable from this route, so a run can read each
    // launch's model/routeId/pickSource and the `agent_suppressed` reason.
    const agentSnapshot = {
      enabled: true, hub: false,
      agent: {
        launches: [{ model: 'stored-model', routeId: '', pickSource: 'default' }],
        suppressed: [{ reason: 'per_key' }],
      },
    };
    diagnosticsApi.configure({
      getSelfRestartWatchdog: () => ({ snapshot: () => snapshot }),
      getSelfRestartAgent: () => ({ snapshot: () => agentSnapshot }),
      getDataDir: () => dataDir,
    });
    const out = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart');
    assert.equal(out.statusCode, 200);
    const body = JSON.parse(out.body);
    assert.deepEqual(body, { ...snapshot, agent: agentSnapshot });
    assert.equal(body.agent.agent.launches[0].pickSource, 'default', 'reads pickSource here');
    assert.equal(body.agent.agent.launches[0].model, 'stored-model');
    assert.equal(body.agent.agent.launches[0].routeId, '');
    assert.equal(body.agent.agent.suppressed[0].reason, 'per_key', 'reads the suppression reason here');
  });

  test('with no agent built the route still answers a null agent field', async () => {
    diagnosticsApi.configure({
      getSelfRestartWatchdog: () => ({ snapshot: () => ({ enabled: true, mode: 'restart' }) }),
      getSelfRestartAgent: () => null,
      getDataDir: () => dataDir,
    });
    const out = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart');
    assert.equal(out.statusCode, 200);
    assert.deepEqual(JSON.parse(out.body), { enabled: true, mode: 'restart', agent: null });
  });

  test('with no watchdog wired it answers {enabled:false, mode:\'off\', agent:null}', async () => {
    diagnosticsApi.configure({ getSelfRestartWatchdog: () => null, getSelfRestartAgent: () => null, getDataDir: () => dataDir });
    const out = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart');
    assert.equal(out.statusCode, 200);
    assert.deepEqual(JSON.parse(out.body), { enabled: false, mode: 'off', agent: null });
  });

  test('?evidence=<id> returns that evidence file, and never a path from the query', async () => {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'evidence-2026-11-23T00-00-00-000Z-1.json'), JSON.stringify({ evidenceId: 'evidence-2026-11-23T00-00-00-000Z-1', ok: true }));
    diagnosticsApi.configure({ getSelfRestartWatchdog: () => null, getDataDir: () => dataDir });

    const ok = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart?evidence=evidence-2026-11-23T00-00-00-000Z-1');
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(JSON.parse(ok.body), { evidenceId: 'evidence-2026-11-23T00-00-00-000Z-1', ok: true });

    for (const bad of ['../../etc/passwd', '../etc/passwd', '/etc/passwd', 'evidence-x/../y', 'nope']) {
      const out = await callSelfRestart(`http://127.0.0.1/api/diagnostics/self-restart?evidence=${encodeURIComponent(bad)}`);
      assert.equal(out.statusCode, 400, `a traversal / malformed id (${bad}) is a 400, never a read`);
      assert.deepEqual(JSON.parse(out.body), { ok: false, error: 'invalid_evidence_id' });
    }

    const missing = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart?evidence=evidence-missing-9');
    assert.equal(missing.statusCode, 404);
    assert.equal(JSON.parse(missing.body).error, 'evidence_not_found');
  });

  test('an evidence file over 64 KiB (or a directory) is refused, not streamed', async () => {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'evidence-big-1.json'), 'x'.repeat(70 * 1024));
    fs.mkdirSync(path.join(evidenceDir, 'evidence-dir-1.json'), { recursive: true });
    diagnosticsApi.configure({ getSelfRestartWatchdog: () => null, getDataDir: () => dataDir });

    const big = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart?evidence=evidence-big-1');
    assert.equal(big.statusCode, 400);
    assert.equal(JSON.parse(big.body).error, 'evidence_unavailable');

    const dir = await callSelfRestart('http://127.0.0.1/api/diagnostics/self-restart?evidence=evidence-dir-1');
    assert.equal(dir.statusCode, 400);
    assert.equal(JSON.parse(dir.body).error, 'evidence_unavailable');
  });
});

// ---------------------------------------------------------------------------------------------
// LAN listener local-errno sink
// ---------------------------------------------------------------------------------------------

describe('lan-listener local-errno sink', () => {
  const { EventEmitter } = require('node:events');

  afterEach(() => { lanListener.setLocalErrnoSink(null); });

  function fakeServer() {
    const server = new EventEmitter();
    const destroyed = [];
    server.destroyed = destroyed;
    lanListener._attachLocalErrnoReporting(server);
    return { server, destroyed };
  }

  test('a tlsClientError with a LOCAL errno calls the sink once and destroys the socket; ECONNRESET does not', () => {
    const calls = [];
    lanListener.setLocalErrnoSink((code, site) => calls.push({ code, site }));
    const { server, destroyed } = fakeServer();

    const socket = { destroy() { destroyed.push('tls'); } };
    server.emit('tlsClientError', Object.assign(new Error('too many open files'), { code: 'EMFILE' }), socket);
    assert.deepEqual(calls, [{ code: 'EMFILE', site: 'lan-listener:tlsClientError' }]);
    assert.deepEqual(destroyed, ['tls'], 'the unusable handshake socket is always destroyed');

    // A reset is the network's fault, not a local descriptor shortage — never reported.
    server.emit('tlsClientError', Object.assign(new Error('reset'), { code: 'ECONNRESET' }), { destroy() { destroyed.push('reset'); } });
    assert.equal(calls.length, 1, 'ECONNRESET never reaches the fd-evidence sink');
    assert.deepEqual(destroyed, ['tls', 'reset']);
  });

  test('a server "error" carrying a local errno is reported but stays absorbed (no throw)', () => {
    const calls = [];
    lanListener.setLocalErrnoSink((code, site) => calls.push({ code, site }));
    const { server } = fakeServer();

    assert.doesNotThrow(() => server.emit('error', Object.assign(new Error('no buffers'), { code: 'ENOBUFS' })));
    assert.deepEqual(calls, [{ code: 'ENOBUFS', site: 'lan-listener:error' }]);

    assert.doesNotThrow(() => server.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
    assert.equal(calls.length, 1, 'a non-local errno is absorbed and not reported');
  });

  test('a throwing sink can never escape into the accept path', () => {
    lanListener.setLocalErrnoSink(() => { throw new Error('sink exploded'); });
    const { server, destroyed } = fakeServer();
    assert.doesNotThrow(() => server.emit('tlsClientError', Object.assign(new Error('x'), { code: 'EMFILE' }), { destroy() { destroyed.push('ok'); } }));
    assert.deepEqual(destroyed, ['ok'], 'the socket is still destroyed even when the sink throws');
  });

  test('the exported LOCAL_ERRNOS set is exactly the four local errnos', () => {
    assert.deepEqual([...lanListener.LOCAL_ERRNOS].sort(), ['EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);
  });
});

// ---------------------------------------------------------------------------------------------
// The fault seam
// ---------------------------------------------------------------------------------------------

/** A fake fs recording opens/writes; openSync throws EMFILE after `failAfter` successes. */
function fakeFs({ failAfter = 3, markerPresent = false } = {}) {
  const state = { opens: [], writes: [], mkdirs: [], closed: [], exists: [] };
  return {
    state,
    existsSync(p) { state.exists.push(p); return markerPresent && String(p).endsWith(MARKER_NAME); },
    mkdirSync(p) { state.mkdirs.push(p); },
    writeFileSync(p, data) { state.writes.push({ p, data }); },
    openSync(p) {
      if (state.opens.length >= failAfter) {
        const err = new Error('too many open files');
        err.code = 'EMFILE';
        throw err;
      }
      state.opens.push(p);
      return 100 + state.opens.length;
    },
    closeSync(fd) { state.closed.push(fd); },
  };
}

/** A captured (never-firing) timer. */
function fakeTimer() {
  const timers = [];
  return {
    timers,
    setTimeout: (cb, ms) => { const t = { cb, ms, unref() {} }; timers.push(t); return t; },
    fire() { const t = timers.shift(); if (t) t.cb(); return !!t; },
  };
}

/**
 * An fs whose openSync throws EMFILE once `cap` descriptors are live, so a test can model a REAL
 * process freeing descriptors: `free(n)` drops the live count without the fault module knowing.
 */
function faultFs({ cap = 3 } = {}) {
  const state = { opens: [], closed: [], live: 0 };
  return {
    state,
    existsSync: () => false,
    mkdirSync() {},
    writeFileSync() {},
    openSync(p) {
      if (state.live >= cap) {
        const err = new Error('too many open files');
        err.code = 'EMFILE';
        throw err;
      }
      state.live += 1;
      state.opens.push(p);
      return 1000 + state.opens.length;
    },
    closeSync(fd) { state.closed.push(fd); if (state.live > 0) state.live -= 1; },
    /** The live process frees `n` descriptors the fault module never opened. */
    free(n) { state.live = Math.max(0, state.live - n); },
  };
}

/** A captured interval, so a test fires the top-up pass on demand and observes clearInterval. */
function fakeInterval() {
  const handles = [];
  return {
    handles,
    setInterval: (cb, ms) => { const h = { cb, ms, cleared: false, unref() {} }; handles.push(h); return h; },
    clearInterval: (h) => { if (h) h.cleared = true; },
    fireAll() { for (const h of handles.slice()) if (!h.cleared) h.cb(); },
  };
}

describe('self-restart fault seam', () => {
  test('the exported modes/roles are fixed, and the marker name is fault-fired', () => {
    assert.deepEqual([...FAULT_MODES], ['emfile-once', 'emfile-always']);
    assert.deepEqual([...FAULT_ROLES], ['dev', 'test']);
    assert.equal(MARKER_NAME, 'fault-fired');
  });

  test('role primary / installed logs a refusal and opens NO descriptors', () => {
    for (const role of ['primary', 'installed']) {
      const logs = [];
      const fake = fakeFs();
      const out = armSelfRestartFault({
        mode: 'emfile-always', role, dataDir: '/nonexistent', fs: fake,
        setTimeout: () => { throw new Error('the fault timer must never be armed on a real role'); },
        log: (event, meta) => logs.push({ event, meta }),
      });
      assert.equal(out.armed, false);
      assert.equal(out.reason, 'role');
      assert.deepEqual(fake.state.opens, [], 'no descriptors opened on a real role');
      assert.equal(logs.length, 1);
      assert.equal(logs[0].event, 'self-restart.fault-refused');
      assert.equal(logs[0].meta.level, 'warn');
      assert.equal(logs[0].meta.role, role);
    }
  });

  test('an unknown mode on a dev/test role is refused for the mode, opening nothing', () => {
    const fake = fakeFs();
    const logs = [];
    const out = armSelfRestartFault({ mode: 'bogus', role: 'test', fs: fake, setTimeout: () => {}, log: (e, m) => logs.push({ e, m }) });
    assert.equal(out.armed, false);
    assert.equal(out.reason, 'mode');
    assert.deepEqual(fake.state.opens, []);
  });

  test('role test + emfile-once opens until EMFILE, holds them, and writes the fault-fired marker', () => {
    const fake = fakeFs({ failAfter: 3 });
    const clock = fakeTimer();
    const logs = [];
    const out = armSelfRestartFault({
      mode: 'emfile-once', role: 'test', dataDir: '/data', bootGraceMs: 30000,
      fs: fake, setTimeout: clock.setTimeout, log: (event, meta) => logs.push({ event, meta }),
    });
    assert.equal(out.armed, true);
    assert.equal(out.reason, 'armed');
    assert.equal(clock.timers.length, 1, 'the fault is scheduled, not immediate');
    assert.equal(clock.timers[0].ms, 30000);
    assert.deepEqual(fake.state.opens, [], 'nothing opens before the grace elapses');

    assert.equal(clock.fire(), true);
    assert.equal(fake.state.opens.length, 3, 'opens /dev/null until the OS answers EMFILE');
    assert.ok(fake.state.opens.every((p) => p === '/dev/null'));
    assert.deepEqual(fake.state.mkdirs, [path.join('/data', 'self-restart')]);
    assert.equal(fake.state.writes.length, 1);
    assert.equal(fake.state.writes[0].p, path.join('/data', 'self-restart', MARKER_NAME));
    assert.ok(logs.some((entry) => entry.event === 'self-restart.fault-fired'));

    // stop() releases every held descriptor.
    out.stop();
    assert.equal(fake.state.closed.length, 3);
  });

  test('a second emfile-once arm with the marker present does nothing', () => {
    const fake = fakeFs({ markerPresent: true });
    const clock = fakeTimer();
    const out = armSelfRestartFault({
      mode: 'emfile-once', role: 'test', dataDir: '/data', fs: fake,
      setTimeout: clock.setTimeout, log: () => {},
    });
    assert.equal(out.armed, false);
    assert.equal(out.reason, 'marker');
    assert.equal(clock.timers.length, 0, 'a latched fault is never re-armed');
    assert.deepEqual(fake.state.opens, []);
  });

  test('emfile-always ignores the marker (it re-injects on every boot)', () => {
    const fake = fakeFs({ markerPresent: true, failAfter: 1 });
    const clock = fakeTimer();
    const out = armSelfRestartFault({
      mode: 'emfile-always', role: 'dev', dataDir: '/data', fs: fake,
      setTimeout: clock.setTimeout, log: () => {},
    });
    assert.equal(out.armed, true);
    clock.fire();
    assert.equal(fake.state.opens.length, 1);
    assert.deepEqual(fake.state.writes, [], 'emfile-always writes no marker');
  });
});

// ---------------------------------------------------------------------------------------------
// The fault seam's top-up / halt
//
// A one-shot fill can leave a live process with free headroom (fds freed by background churn), so
// every tick stays healthy. A real leak keeps absorbing freed fds; the seam now does too.
// ---------------------------------------------------------------------------------------------

describe('self-restart fault top-up', () => {
  const ARMED = {
    mode: 'emfile-always', role: 'test', dataDir: null, bootGraceMs: 0, log: () => {},
  };

  test('the top-up cadence is the exported constant (a leak re-takes freed fds far faster than a probe)', () => {
    assert.equal(TOP_UP_MS, 50);
  });

  test('topUp() re-takes a descriptor a live process freed', () => {
    const fake = faultFs({ cap: 3 });
    const clock = fakeTimer();
    const iv = fakeInterval();
    const out = armSelfRestartFault({ ...ARMED, fs: fake, setTimeout: clock.setTimeout, setInterval: iv.setInterval, clearInterval: iv.clearInterval });

    assert.equal(out.armed, true);
    assert.equal(fake.state.live, 0, 'nothing opens before the boot grace elapses');
    clock.fire();
    assert.equal(fake.state.live, 3, 'the first fill goes to EMFILE and holds every fd');

    fake.free(1);                        // the live process frees one fd
    assert.equal(out.topUp(), 1, 'topUp() re-takes exactly the freed fd');
    assert.equal(fake.state.live, 3, 'the process is exhausted again');
    assert.equal(out.topUp(), 0, 'nothing more is free, so the next pass opens nothing');

    out.stop();
  });

  test('the top-up INTERVAL re-takes freed fds without a tick calling topUp()', () => {
    const fake = faultFs({ cap: 4 });
    const clock = fakeTimer();
    const iv = fakeInterval();
    const out = armSelfRestartFault({ ...ARMED, fs: fake, setTimeout: clock.setTimeout, setInterval: iv.setInterval, clearInterval: iv.clearInterval });

    clock.fire();
    assert.equal(fake.state.live, 4);
    assert.equal(iv.handles.length, 1, 'the top-up interval is armed after the first fill');
    assert.equal(iv.handles[0].ms, TOP_UP_MS);

    fake.free(2);                        // two fds freed between probes
    iv.fireAll();                        // the interval fires on its own cadence
    assert.equal(fake.state.live, 4, 'the interval re-exhausted the process');

    out.stop();
  });

  test('halt() stops topping up but KEEPS the held fds; stop() releases them', () => {
    const fake = faultFs({ cap: 3 });
    const clock = fakeTimer();
    const iv = fakeInterval();
    const out = armSelfRestartFault({ ...ARMED, fs: fake, setTimeout: clock.setTimeout, setInterval: iv.setInterval, clearInterval: iv.clearInterval });

    clock.fire();
    assert.equal(fake.state.live, 3);

    out.halt();
    assert.equal(iv.handles[0].cleared, true, 'halt() stops the top-up interval');
    assert.equal(fake.state.closed.length, 0, 'halt() keeps the held descriptors (teardown keeps them)');

    fake.free(2);
    iv.fireAll();
    assert.equal(fake.state.live, 1, 'a cleared interval no longer tops up');
    assert.equal(out.topUp(), 0, 'and an explicit topUp() is a no-op after halt()');
    assert.equal(fake.state.live, 1, 'the post-halt fds stay freed for the teardown');

    out.stop();
    assert.equal(fake.state.closed.length, 3, 'stop() releases everything the seam still held');
  });
});

// ---------------------------------------------------------------------------------------------
// deps.beforeProbe — the seam runs before the probes, and cannot fail the tick
// ---------------------------------------------------------------------------------------------

describe('watchdog deps.beforeProbe', () => {
  const FD_EVIDENCE = {
    openReserve() {}, releaseReserve() {}, isLocalErrno: () => false, noteError() {},
    recentErrors: () => [], limit: () => ({ soft: 100, hard: 200 }), count: () => ({ count: 1 }),
    breakdown: () => ({}), capture: () => ({}),
  };

  function watchdogWith(deps) {
    return createSelfRestartWatchdog({
      flags: { enabled: true, restartEnabled: true },
      dataDir: null,
      now: () => 1_700_000_000_000,
      fdEvidence: FD_EVIDENCE,
      supervisor: () => 'dev-loop',
      probeMain: async () => ({ ok: true }),
      probeLan: async () => [],
      outboundRows: () => [],
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      ...deps,
    });
  }

  test('beforeProbe runs BEFORE the fd probe on the tick', async () => {
    const order = [];
    const wd = watchdogWith({
      beforeProbe: () => { order.push('beforeProbe'); },
      probeFd: async () => { order.push('probeFd'); return { ok: true, code: null }; },
    });
    await wd._tickForTest();
    assert.deepEqual(order, ['beforeProbe', 'probeFd'], 'the top-up runs at the start of collectProbes');
  });

  test('a throwing beforeProbe is REPORTED and does not fail the tick', async () => {
    const logs = [];
    const wd = watchdogWith({
      beforeProbe: () => { throw new Error('top-up exploded'); },
      probeFd: async () => ({ ok: true, code: null }),
      log: (event, meta) => logs.push({ event, meta }),
    });
    const tick = await wd._tickForTest();
    assert.ok(tick, 'the tick still completes');
    assert.equal(tick.kind, 'healthy', 'classification is unaffected by the seam throwing');
    assert.ok(logs.some((entry) => entry.event === 'self-restart.before-probe-failed'),
      'the throw is reported through the watchdog log');
    assert.equal(logs.find((entry) => entry.event === 'self-restart.before-probe-failed').meta.level, 'warn');
  });

  test('with no beforeProbe dep the tick is byte-for-byte the same (a no-op on a box with no seam)', async () => {
    const wd = watchdogWith({ probeFd: async () => ({ ok: true, code: null }) });
    const tick = await wd._tickForTest();
    assert.equal(tick.kind, 'healthy');
  });
});

// ---------------------------------------------------------------------------------------------
// Boot wiring pins (gate stop sites)
// ---------------------------------------------------------------------------------------------

describe('server/init/06.js + parts wiring pins', () => {
  const boot = fs.readFileSync(path.join(REPO_ROOT, 'server', 'init', '06.js'), 'utf8');

  test('the watchdog is gated by WATCH (and by CTM_SELF_RESTART_DEV on dev/test), and its timer is a NAMED interval', () => {
    assert.match(boot, /const _selfRestartShouldRun = _selfRestartEnv\.selfRestartWatchEnabled\(\)/,
      'WATCH is the master switch');
    assert.match(boot, /_selfRestartIsDevOrTest \|\| _selfRestartEnv\.selfRestartDevEnabled\(\)/,
      'dev/test run only under CTM_SELF_RESTART_DEV');
    assert.match(boot, /if \(_selfRestartShouldRun\) \{/, 'the watchdog is built inside the gate');
    assert.match(boot, /namedInterval\('timer:self-restart-probe'/, 'the probe timer is a named interval (listNamedIntervals)');
    assert.match(boot, /S\._fdEvidence = _fdEvidence/, 'the shared fd-evidence instance is exposed on S');
    assert.match(boot, /setLocalErrnoSink\(/, 'the LAN listener sink is pointed at the fd-evidence ring');
    assert.match(boot, /createSelfRestartWatchdog\(/, 'the watchdog is created here');
    assert.match(boot, /\.once\('listening', _startSelfRestartWatchdog\)/, 'it starts on the first non-ingress listener');
  });

  test('the dev/test compression is built from the three env tunables and only on the dev/test role', () => {
    assert.match(boot, /const _selfRestartPolicy = _selfRestartIsDevOrTest/,
      'a box can never be talked into a compressed probe');
    for (const line of [
      'PROBE_INTERVAL_MS: _selfRestartEnv.selfRestartProbeMs()',
      'BOOT_GRACE_MS: _selfRestartEnv.selfRestartBootGraceMs()',
      'MIN_INTERVAL_MS: _selfRestartEnv.selfRestartMinIntervalMs()',
    ]) {
      assert.ok(boot.includes(line), `${line} must be fed into deps.policy`);
    }
    assert.match(boot, /policy: _selfRestartPolicy,/, 'and the merged document is handed to the watchdog');
  });

  test('the fault seam is armed only when CTM_SELF_RESTART_FAULT is set, and only inside the gate', () => {
    const gateAt = boot.indexOf('if (_selfRestartShouldRun) {');
    const faultAt = boot.indexOf('armSelfRestartFault(');
    assert.ok(gateAt >= 0 && faultAt > gateAt, 'the fault seam is armed inside the watchdog gate');
    assert.match(boot, /const _selfRestartFaultMode = _selfRestartEnv\.selfRestartFault\(\);/);
    assert.match(boot, /if \(_selfRestartFaultMode\) \{/);
  });

  test('the watchdog is stopped in restartCtmInProcess and in the signal shutdown path', () => {
    // The guard (`typeof S._selfRestartWatchdog !== 'undefined'`) is what the other conditionally-set
    // S state in this tree uses: a boot that never ran the watchdog leaves the property unset, and the
    // reference must not be able to throw out of an exit path.
    const guardThenStop = /typeof S\._selfRestartWatchdog !== 'undefined'\) S\._selfRestartWatchdog\.stop\?\.\(\)/;
    const restartGuard = fs.readFileSync(path.join(REPO_ROOT, 'server', 'parts', '52-restart-guard.js'), 'utf8');
    assert.match(restartGuard, guardThenStop, 'restartCtmInProcess stops the watchdog before teardown');
    const refresh = fs.readFileSync(path.join(REPO_ROOT, 'server', 'parts', '47-refresh-session.js'), 'utf8');
    assert.match(refresh, guardThenStop, 'the signal shutdown path stops the watchdog');
  });

  test('the diagnostics reader in server/init/13.js answers the snapshot() plus the agent snapshot', () => {
    const init13 = fs.readFileSync(path.join(REPO_ROOT, 'server', 'init', '13.js'), 'utf8');
    assert.match(init13, /selfRestart: \(\) => \(S\._selfRestartWatchdog[\s\S]{0,200}?\{\s*\.\.\.S\._selfRestartWatchdog\.snapshot\(\), agent: S\._selfRestartAgent \? S\._selfRestartAgent\.snapshot\(\) : null \}/,
      'the self-restart block carries the agent snapshot');
    assert.match(init13, /getSelfRestartAgent: \(\) => S\._selfRestartAgent \|\| null,/,
      'the diagnostics API is configured with a live agent getter');
  });

  test('the watchdog/fault role is resolved through selfRestartRoleOf so a dev.sh instance is `dev`', () => {
    // Source pin, in the same style as the rest of this block: the init file must go THROUGH the
    // helper (which honours CTM_DEV_INSTANCE=1 only where the shared role is `unknown`) rather than
    // reading resolveInstanceRole(...).role directly, which reads `unknown` on every launcher-started
    // dev instance and made the fault seam refuse with reason 'role'.
    assert.match(boot, /require\('\.\.\/\.\.\/lib\/self-restart-policy'\)\.selfRestartRoleOf\(\{/,
      'the role comes from the pure helper');
    assert.match(boot, /resolveInstanceRole: require\('\.\.\/\.\.\/lib\/instance-role'\)\.resolveInstanceRole/,
      'the shared resolver is injected, never required by the policy module');
    assert.ok(!/resolveInstanceRole\(\{ configDir: S\.CONFIG_DIR \}\)\.role/.test(boot),
      'the raw resolveInstanceRole(...).role read is gone');
    assert.match(boot, /role: _selfRestartRole,/, 'the fault seam arms with the resolved role');
  });

  test('the services-status golden-signals caller feeds the snapshot in', () => {
    // Without this caller both self-restart alarms are permanently false: computeGoldenSignals' only
    // production caller passed no selfRestart. Same typeof guard as every other conditionally-set S
    // reference, so a boot that never ran the watchdog keeps the poll working with two false alarms.
    const gateway = fs.readFileSync(path.join(REPO_ROOT, 'server', 'parts', '49-mcp-gateway.js'), 'utf8');
    assert.match(gateway, /const selfRestart = \(typeof S\._selfRestartWatchdog !== 'undefined' && S\._selfRestartWatchdog\)/,
      'the caller reads the watchdog through a typeof guard');
    assert.match(gateway, /S\._selfRestartWatchdog\.snapshot\(\)/, 'and takes its snapshot()');
    const call = gateway.slice(gateway.indexOf('computeGoldenSignals({'));
    assert.match(call, /\n\s+selfRestart,/, 'the snapshot is passed into computeGoldenSignals');
  });
});

// ---------------------------------------------------------------------------------------------
// selfRestartRoleOf — the pure role helper the init file now goes through
// ---------------------------------------------------------------------------------------------

describe('selfRestartRoleOf', () => {
  const { selfRestartRoleOf } = policyModule;
  /** A resolver reporting one fixed shared role, the way lib/instance-role.js would. */
  const resolveAs = (role) => () => ({ role, reason: 'stub' });

  test('unknown + CTM_DEV_INSTANCE=1 → dev (the dev.sh marker the shared resolver does not read)', () => {
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '1' }, resolveInstanceRole: resolveAs('unknown') }), 'dev');
  });

  test('the dev mark never changes a primary role', () => {
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '1' }, resolveInstanceRole: resolveAs('primary') }), 'primary');
  });

  test('installed + marker → installed', () => {
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '1' }, resolveInstanceRole: resolveAs('installed') }), 'installed');
  });

  test('test stays test, even with the marker set', () => {
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '1' }, resolveInstanceRole: resolveAs('test') }), 'test');
  });

  test('unknown without the marker stays unknown', () => {
    assert.equal(selfRestartRoleOf({ env: {}, resolveInstanceRole: resolveAs('unknown') }), 'unknown');
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '0' }, resolveInstanceRole: resolveAs('unknown') }), 'unknown');
  });

  test('a dev role from the shared resolver passes through untouched (DEV_CTM_PORT path)', () => {
    assert.equal(selfRestartRoleOf({ env: { DEV_CTM_PORT: '4184' }, resolveInstanceRole: resolveAs('dev') }), 'dev');
  });

  test('configDir is forwarded to the shared resolver, and a missing resolver degrades to unknown', () => {
    const seen = [];
    const spy = ({ configDir }) => { seen.push(configDir); return { role: 'primary' }; };
    assert.equal(selfRestartRoleOf({ env: {}, configDir: '/tmp/ctm-cfg', resolveInstanceRole: spy }), 'primary');
    assert.deepEqual(seen, ['/tmp/ctm-cfg']);
    assert.equal(selfRestartRoleOf({ env: { CTM_DEV_INSTANCE: '1' } }), 'dev', 'no resolver: marker alone decides');
    assert.equal(selfRestartRoleOf({ env: {} }), 'unknown', 'no resolver, no marker → unknown');
  });
});

// ---------------------------------------------------------------------------------------------
// The REAL seam under ulimit is a scratch script, NOT a test here: a
// child process makes this file classify as the integration tier (tools/classify-test-tier.js
// flags `uses-child-process`), which `tools/tier-placement-lint.js` rejects for a tests/ file.
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// The named interval is what listNamedIntervals() would report (first half in-process)
// ---------------------------------------------------------------------------------------------

describe('the probe interval name is observable to listNamedIntervals()', () => {
  test('wiring the watchdog exactly as 06.js does registers timer:self-restart-probe', () => {
    const dataDir = tempDir();
    const wd = createSelfRestartWatchdog({
      flags: { enabled: true, restartEnabled: true },
      dataDir,
      now: () => 1_700_000_000_000,
      fdEvidence: { openReserve() {}, releaseReserve() {}, isLocalErrno: () => false, noteError() {}, recentErrors: () => [], limit: () => ({ soft: 100, hard: 200 }), count: () => ({ count: 1 }), breakdown: () => ({}), capture: () => ({}) },
      supervisor: () => 'dev-loop',
      probeMain: async () => ({ ok: true }),
      probeLan: async () => [],
      probeFd: async () => ({ count: 1, limit: 100 }),
      outboundRows: () => [],
      setInterval: (fn, ms) => perfTracker.namedInterval('timer:self-restart-probe', fn, ms),
      clearInterval: (timer) => clearInterval(timer),
    });
    wd.start();
    try {
      assert.ok(perfTracker.listNamedIntervals().some((row) => row.name === 'timer:self-restart-probe'),
        'the probe timer is registered under its named key');
    } finally {
      wd.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The dev/test tunable compression is real, not decorative
// ---------------------------------------------------------------------------------------------

describe('the dev/test tunable compression', () => {
  const T0 = 1_800_000_000_000;
  const { classifyTick, step, initialState } = policyModule;

  /** Probes that classify `healthy` once exclusions are past. */
  const HEALTHY_PROBES = { fd: { ok: true, count: 1, limit: 100 }, main: { ok: true }, lan: [], outbound: [] };

  const FD_EVIDENCE = {
    openReserve() {}, releaseReserve() {}, isLocalErrno: () => false, noteError() {},
    recentErrors: () => [], limit: () => ({ soft: 100, hard: 200 }), count: () => ({ count: 1 }),
    breakdown: () => ({}), capture: () => ({}),
  };

  test('ctx.policy.BOOT_GRACE_MS replaces the shipped boot grace in classifyTick()', () => {
    const ctx = { now: T0, bootAt: T0 - 5_000 };
    assert.equal(classifyTick(HEALTHY_PROBES, ctx).reason, 'boot_grace',
      'with DEFAULTS (600 s) a 5 s-old boot is still inside the grace');
    const compressed = classifyTick(HEALTHY_PROBES, { ...ctx, policy: { BOOT_GRACE_MS: 1_000 } });
    assert.equal(compressed.kind, 'healthy', 'with BOOT_GRACE_MS=1000 the same tick classifies for real');
    assert.equal(compressed.reason, null);
  });

  test('ctx.policy.MIN_INTERVAL_MS replaces the shipped min interval in step() (defer vs restart)', () => {
    // An open, already-captured verdict 30 s after a previous restart: DEFAULTS (30 min) defer it, a
    // compressed 5 s interval lets the very same tick restart.
    function openState(now) {
      const s = initialState(now);
      s.streak = { count: 6, firstAt: now - 200_000, lastAt: now, causes: { fd_exhausted: 6 }, lastCause: 'fd_exhausted' };
      s.verdict = {
        id: `${now - 200_000}:fd_exhausted`, cause: 'fd_exhausted', causes: { fd_exhausted: 6 },
        firstAt: now - 200_000, verdictAt: now - 10_000, lastAt: now, ticks: 6, captured: true,
        evidenceId: null, peerAskedAt: now, leaseAskedAt: now, heldSince: null, peer: null,
      };
      s.restarts = [{ at: now - 30_000, restartId: null, cause: 'fd_exhausted', evidenceId: null }];
      return s;
    }
    const ctx = {
      now: T0, roleClass: 'box', restartEnabled: true, supervisor: 'dev-loop',
      peer: { verdict: 'confirmed', at: T0 }, lease: { verdict: 'granted', at: T0 },
      guardBlockingCount: 0, fd: { pct: 0.1 },
    };
    const tick = { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' };

    const shipped = step(openState(T0), tick, ctx).action;
    assert.equal(shipped.type, 'defer', 'with DEFAULTS a restart 30 s ago defers');
    assert.equal(shipped.reason, 'min_interval');
    assert.equal(shipped.until, T0 - 30_000 + 1_800_000, 'until = last restart + MIN_INTERVAL_MS');

    const compressed = step(openState(T0), tick, { ...ctx, policy: { MIN_INTERVAL_MS: 5_000 } }).action;
    assert.equal(compressed.type, 'restart', 'MIN_INTERVAL_MS=5000 lets the same verdict through');
  });

  test('a watchdog built with deps.policy registers its probe interval at the compressed cadence', () => {
    const delays = [];
    function watchdogWith(policyDoc) {
      return createSelfRestartWatchdog({
        flags: { enabled: true, restartEnabled: true },
        dataDir: null,
        now: () => T0,
        policy: policyDoc,
        fdEvidence: FD_EVIDENCE,
        supervisor: () => 'dev-loop',
        probeMain: async () => ({ ok: true }),
        probeLan: async () => [],
        probeFd: async () => ({ count: 1, limit: 100 }),
        outboundRows: () => [],
        setInterval: (fn, ms) => { delays.push(ms); return { unref() {} }; },
        clearInterval: () => {},
      });
    }

    const compressed = watchdogWith({ PROBE_INTERVAL_MS: 2_000 });
    compressed.start();
    try {
      assert.deepEqual(delays, [2_000], 'PROBE_INTERVAL_MS=2000 is the registered delay');
    } finally {
      compressed.stop();
    }

    const garbage = watchdogWith({ PROBE_INTERVAL_MS: 'nope' });
    garbage.start();
    try {
      assert.deepEqual(delays, [2_000, 30_000], 'a non-finite value falls back to the shipped default');
    } finally {
      garbage.stop();
    }
  });

  test('the compressed policy reaches the ctx the watchdog hands to the policy (boot grace)', async () => {
    function watchdogWith(policyDoc) {
      return createSelfRestartWatchdog({
        flags: { enabled: true, restartEnabled: true },
        dataDir: null,
        now: () => T0,
        bootAt: T0 - 5_000,
        policy: policyDoc,
        fdEvidence: FD_EVIDENCE,
        supervisor: () => 'dev-loop',
        probeMain: async () => ({ ok: true }),
        probeLan: async () => [],
        probeFd: async () => ({ count: 1, limit: 100 }),
        outboundRows: () => [],
        setInterval: () => ({ unref() {} }),
        clearInterval: () => {},
      });
    }

    const shipped = await watchdogWith(undefined)._tickForTest();
    assert.equal(shipped.kind, 'inconclusive');
    assert.equal(shipped.reason, 'boot_grace', 'with no deps.policy the shipped grace still applies');

    const compressed = await watchdogWith({ BOOT_GRACE_MS: 1_000 })._tickForTest();
    assert.equal(compressed.kind, 'healthy', 'deps.policy.BOOT_GRACE_MS is what the tick classifies with');
    assert.equal(compressed.reason, null);
  });
});

// ---------------------------------------------------------------------------------------------
// EMFILE survivability: the load-pressure timer's rss
// read degrades instead of killing the process, so the self-restart watchdog gets its 6-tick / 150 s
// verdict window.
// ---------------------------------------------------------------------------------------------

describe('the load-pressure rss sample survives fd exhaustion (EMFILE)', () => {
  const INIT_05 = path.join(REPO_ROOT, 'server', 'init', '05.js');
  const init05Source = fs.readFileSync(INIT_05, 'utf8');

  /**
   * The production guard, read out of `server/init/05.js` and EVALUATED here. The boot module cannot
   * be imported by a unit test (one top-level side effect after another), so the real text between
   * the `let _pressureRssBytes = null;` declaration and the `_loadPressure.sample(...)` call is taken
   * from source and executed with an injected `process`/`S` — a copy of the guard would have passed
   * before the fix, which is the bug under test.
   */
  function loadPressureRssGuard() {
    const start = init05Source.indexOf('let _pressureRssBytes = null;');
    assert.ok(start >= 0, 'server/init/05.js must declare the guarded rss sample');
    const end = init05Source.indexOf('const state = S._loadPressure.sample({', start);
    assert.ok(end > start, 'the guard must sit immediately before the load-pressure sample');
    const block = init05Source.slice(start, end);
    return new Function('process', 'S', `${block}\nreturn _pressureRssBytes;`);
  }

  /** A `process` whose memoryUsage() throws `err` — the shape uv_resident_set_memory fails with. */
  const throwingProcess = (err) => ({ memoryUsage: () => { throw err; } });
  /** A `S` whose fd-evidence ring records every noteError(code, site) it is handed. */
  function recordingS(notes) {
    return { _fdEvidence: { noteError: (code, site) => notes.push([code, site]) } };
  }
  const emfileLike = (code, syscall) => Object.assign(
    new Error(`${code}: too many open files, ${syscall}`), { code, syscall },
  );

  test('EMFILE degrades this one sample to null and notes the errno — no throw escapes the timer', () => {
    const notes = [];
    const value = loadPressureRssGuard()(throwingProcess(emfileLike('EMFILE', 'uv_resident_set_memory')), recordingS(notes));
    assert.equal(value, null, 'the rss sample degrades to null rather than throwing');
    assert.deepEqual(notes, [['EMFILE', 'load-pressure-rss']], 'the errno is recorded for the evidence ring');
  });

  test('ENFILE degrades the rss sample the same way (the narrow pair)', () => {
    const notes = [];
    const value = loadPressureRssGuard()(throwingProcess(emfileLike('ENFILE', 'open')), recordingS(notes));
    assert.equal(value, null);
    assert.deepEqual(notes, [['ENFILE', 'load-pressure-rss']]);
  });

  test('a non-EMFILE/ENFILE error is rethrown UNCHANGED (crash policy untouched)', () => {
    const original = emfileLike('EACCES', 'uv_resident_set_memory');
    assert.throws(() => loadPressureRssGuard()(throwingProcess(original), recordingS([])),
      (err) => err === original, 'the identical error object propagates');
  });

  test('an error with no code is also rethrown (never swallowed)', () => {
    const original = new Error('boom');
    assert.throws(() => loadPressureRssGuard()(throwingProcess(original), recordingS([])), /boom/);
  });

  test('a healthy process.memoryUsage() passes the rss through untouched', () => {
    const value = loadPressureRssGuard()({ memoryUsage: () => ({ rss: 4096, heapUsed: 1 }) }, recordingS([]));
    assert.equal(value, 4096);
  });

  test('a boot with no fd-evidence ring still degrades cleanly (S._fdEvidence absent)', () => {
    const value = loadPressureRssGuard()(throwingProcess(emfileLike('EMFILE', 'uv_resident_set_memory')), {});
    assert.equal(value, null);
  });

  test('source pin: the guard is narrow, notes the ring, and skips the rss step-sample for a degraded tick', () => {
    assert.match(init05Source, /err\.code === 'EMFILE' \|\| err\.code === 'ENFILE'/,
      'only the two local fd-exhaustion errnos are caught');
    assert.match(init05Source, /S\._fdEvidence\) S\._fdEvidence\.noteError\(err\.code, 'load-pressure-rss'\)/,
      'the errno is noted on the shared ring at a named site');
    assert.match(init05Source, /HANDLE: skip\/degrade this one sample/,
      'the catch carries its HANDLE disposition');
    assert.match(init05Source, /if \(_pressureRssBytes != null\) \{[\s\S]{0,120}?sampleIfStep\(/,
      'a degraded (null) rss skips the rss step-sample rather than sampling 0 MB');
  });
});

// ---------------------------------------------------------------------------------------------
// The read-pool worker's post-op telemetry (EM-approved): same narrow rule, but a worker
// thread has no `S`, so there is no fd-evidence ring to note the errno on — it just degrades.
// ---------------------------------------------------------------------------------------------

describe('the read-pool worker telemetry survives fd exhaustion (EMFILE)', () => {
  const WORKER_PART = path.join(REPO_ROOT, 'workers', 'read-pool-worker', 'parts', '03-scoped-row.js');
  const workerSource = fs.readFileSync(WORKER_PART, 'utf8');

  /**
   * The production guard, read out of the worker part and EVALUATED here. The worker entry
   * cannot be imported by a unit test (it is a worker_threads bootstrap), and the guard's only global
   * is `process` (the worker has no `S`), so the text between `let memory = null;` and the `return {`
   * of `_telemetry()` is taken from source and executed with an injected `process`.
   */
  function readPoolTelemetryGuard() {
    const start = workerSource.indexOf('let memory = null;');
    assert.ok(start >= 0, 'workers/read-pool-worker/parts/03-scoped-row.js must declare the guarded memory sample');
    const end = workerSource.indexOf('return {', start);
    assert.ok(end > start, 'the guard must sit immediately before the telemetry return');
    const block = workerSource.slice(start, end);
    return new Function('process', `${block}\nreturn memory;`);
  }

  const emfileLike = (code) => Object.assign(new Error(`${code}: too many open files, uv_resident_set_memory`), { code });

  test('EMFILE degrades this sample to null — no throw escapes the post-op telemetry', () => {
    const value = readPoolTelemetryGuard()({ memoryUsage: () => { throw emfileLike('EMFILE'); } });
    assert.equal(value, null, 'the memory sample degrades to null rather than throwing');
  });

  test('ENFILE degrades the same way (the narrow pair)', () => {
    assert.equal(readPoolTelemetryGuard()({ memoryUsage: () => { throw emfileLike('ENFILE'); } }), null);
  });

  test('a non-EMFILE/ENFILE error is rethrown UNCHANGED', () => {
    const original = emfileLike('EACCES');
    assert.throws(() => readPoolTelemetryGuard()({ memoryUsage: () => { throw original; } }),
      (err) => err === original, 'the identical error object propagates');
  });

  test('an error with no code is also rethrown', () => {
    assert.throws(() => readPoolTelemetryGuard()({ memoryUsage: () => { throw new Error('boom'); } }), /boom/);
  });

  test('a healthy process.memoryUsage() passes through untouched', () => {
    const mem = { heapUsed: 1, heapTotal: 2, external: 3, arrayBuffers: 4, rss: 5 };
    assert.equal(readPoolTelemetryGuard()({ memoryUsage: () => mem }), mem);
  });

  test('source pin: the guard is narrow and the memory fields read as null when it degrades', () => {
    assert.match(workerSource, /err\.code !== 'EMFILE' && err\.code !== 'ENFILE'/,
      'only the two local fd-exhaustion errnos are caught');
    assert.match(workerSource, /memory\?\.rss \?\? null/, 'the degraded fields are null, not undefined');
    assert.match(workerSource, /HANDLE: skip\/degrade this one sample/, 'the catch carries its HANDLE disposition');
    // The worker has no `S`, so there is deliberately no noteError here.
    assert.ok(!/noteError\(/.test(workerSource), 'a worker thread has no fd-evidence ring to note on');
  });
});
