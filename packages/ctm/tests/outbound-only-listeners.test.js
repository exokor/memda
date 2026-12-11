'use strict';

// The outbound-only listener policy — the primary-bind downgrade, the LAN pairing-window gate, the
// managed dev-tunnel refusal and the CTM_OUTBOUND_ONLY_POLICY kill switch.
//
//   The fact set + a tailnet-shaped CTM_HOST ⇒ the primary binds loopback and the downgrade
//          line names the address CLASS only (never the address).
//   Flipping the fact ON at runtime stops the LAN window within one reconcile; OFF restarts it.
//   A managed dev-tunnel start is refused 409 outbound_only_machine (and the desired-running
//          rule answers false).
//   CTM_OUTBOUND_ONLY_POLICY=0 restores today's binds exactly.
//   (moved to tests-integration/outbound-only-listeners-bind.test.js: it binds a real port,
//          which tools/classify-test-tier.js reports as integration work.)
//
// Everything is injected / stubbed — no port 3456, no real devtunnel, no DB. The two listener seams
// (currentLanListeners/startLanListeners) are stubbed exactly as packages/ctm/tests/lan-listener.test.js
// does, so no LAN port is ever bound.
//
// @test-inputs: ../lib/outbound-only.js ../lib/env-flags.js ../lib/machine-self.js ../lib/server-config.js ../lib/server-listeners.js ../lib/lan-pairing-window.js ../lib/lan-listener.js ../lib/microsoft-dev-tunnel-setup.js ../lib/microsoft-dev-tunnel-setup/part-01.js ../lib/api/setup-network.js ../lib/transport-security.js

const test = require('node:test');
const assert = require('node:assert/strict');

const serverConfig = require('../lib/server-config');
const { applyOutboundOnlyBindPolicy, bindHostClass } = serverConfig;
const { isLoopbackHost } = require('../lib/transport-security');
const { buildCtmListenerConfigs } = require('../lib/server-listeners');
const { outboundOnlyInForce } = require('../lib/outbound-only');
const machineSelf = require('../lib/machine-self');
const lanListener = require('../lib/lan-listener');
const lanWindow = require('../lib/lan-pairing-window');
const devtunnel = require('../lib/microsoft-dev-tunnel-setup');
const setupNetwork = require('../lib/api/setup-network');
const machinePoolApi = require('../lib/api/machine-pool');

const TAILNET = '100.101.102.103';
const LOOPBACK = '127.0.0.1';
const TUNNEL_START = '/api/setup/network/microsoft-dev-tunnel/start';

/** Run `fn` with `process.env[name]` temporarily set, restoring it (absent stays absent). */
function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

/** Make the machine-self cache answer `row`; returns a restore fn. */
function stubMachineSelf(row) {
  const real = machineSelf.current;
  machineSelf.current = () => row;
  return () => { machineSelf.current = real; };
}

/** Drain the microtask queue + one macrotask, enough for a queued reconcile to settle. */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function fakeRes() {
  const chunks = [];
  return {
    statusCode: null,
    writeHead(status) { this.statusCode = status; },
    end(payload) { chunks.push(payload == null ? '' : String(payload)); },
    json() { return JSON.parse(chunks.join('')); },
  };
}

// ── The primary bind is downgraded to loopback, and the class (never the address) is logged ──

test('a tailnet CTM_HOST is downgraded to loopback for an outbound-only machine, and the class is logged', () => {
  const lines = [];
  const decision = applyOutboundOnlyBindPolicy({
    host: TAILNET,
    outboundOnly: true,
    logger: { log: (message) => lines.push(String(message)) },
  });
  assert.deepEqual(decision, { host: LOOPBACK, downgraded: true, hostClass: 'tailnet' });
  assert.equal(lines.length, 1, 'exactly one downgrade line');
  assert.match(lines[0], /bind_downgraded_outbound_only host=tailnet$/);
  assert.ok(!lines[0].includes(TAILNET), 'the address itself never reaches the log');

  const configs = buildCtmListenerConfigs({ host: decision.host, port: 3456, tlsEnabled: false, outboundOnly: true });
  assert.deepEqual(configs.map((listener) => listener.id), ['primary'], 'no loopback-http companion — no duplicate bind');
  assert.equal(configs[0].host, LOOPBACK);
  assert.equal(configs[0].port, 3456);
});

test('the listener builder downgrades defensively even when handed the raw tailnet host', () => {
  const configs = buildCtmListenerConfigs({ host: TAILNET, port: 3456, tlsEnabled: true, outboundOnly: true });
  assert.deepEqual(configs.map((listener) => listener.id), ['primary']);
  assert.equal(configs[0].host, LOOPBACK);
  // TLS belonged to the tailnet address; the loopback clients (MCP tools, hooks, lanes)
  // speak plain HTTP to :port, as the `loopback-http` listener served them before the switch.
  assert.equal(configs[0].secure, false, 'the downgraded primary is plain HTTP, not TLS');
  assert.equal(configs[0].scheme, 'http');
  // Both live shapes: the host arrives ALREADY rewritten to loopback (server/init/06.js applies
  // the bind policy first), or there was never a CTM_HOST. With the switch on, both are plain HTTP.
  const rewritten = buildCtmListenerConfigs({ host: LOOPBACK, port: 3456, tlsEnabled: true, outboundOnly: true });
  assert.equal(rewritten[0].secure, false, 'a host already rewritten to loopback is still plain HTTP');
  assert.equal(rewritten[0].scheme, 'http');
  // Switch off: a loopback-configured TLS primary is not rewritten (today's behaviour).
  const plainOff = buildCtmListenerConfigs({ host: LOOPBACK, port: 3456, tlsEnabled: true, outboundOnly: false });
  assert.equal(plainOff[0].secure, true);
  // Switch off: today's pair (TLS on the tailnet address + plain loopback) is unchanged.
  const off = buildCtmListenerConfigs({ host: TAILNET, port: 3456, tlsEnabled: true, outboundOnly: false });
  assert.deepEqual(off.map((l) => [l.id, l.host, l.scheme]), [['primary', TAILNET, 'https'], ['loopback-http', LOOPBACK, 'http']]);
});

test('bindHostClass classifies loopback / tailnet / other without ever needing the address to log', () => {
  assert.equal(bindHostClass('127.0.0.1'), 'loopback');
  assert.equal(bindHostClass('::1'), 'loopback');
  assert.equal(bindHostClass(TAILNET), 'tailnet');
  assert.equal(bindHostClass('fd7a:115c:a1e0::1'), 'tailnet');
  assert.equal(bindHostClass('192.168.1.20'), 'other');
});

// ── The kill switch restores today's binds exactly ─────────────────────────────────────────

test('CTM_OUTBOUND_ONLY_POLICY=0 restores today\'s binds exactly', () => {
  const restore = stubMachineSelf({ outboundOnly: true });
  try {
    withEnv('CTM_OUTBOUND_ONLY_POLICY', '0', () => {
      assert.equal(outboundOnlyInForce(), false, 'the fact is present but the policy flag is off — inert');
      const lines = [];
      const decision = applyOutboundOnlyBindPolicy({
        host: TAILNET,
        outboundOnly: false,
        logger: { log: (message) => lines.push(String(message)) },
      });
      assert.deepEqual(decision, { host: TAILNET, downgraded: false, hostClass: 'tailnet' });
      assert.deepEqual(lines, [], 'no downgrade ran, so nothing was logged');
      const configs = buildCtmListenerConfigs({ host: TAILNET, port: 3456, tlsEnabled: true, outboundOnly: false });
      assert.deepEqual(configs.map((listener) => listener.id), ['primary', 'loopback-http'], 'the loopback companion is back');
      assert.equal(configs[0].host, TAILNET);
    });
  } finally {
    restore();
  }
});

test('the fact off (flag on) is also today\'s behaviour', () => {
  const restore = stubMachineSelf({ outboundOnly: false });
  try {
    assert.equal(outboundOnlyInForce(), false);
  } finally {
    restore();
  }
});

test('a loopback CTM_HOST is never "downgraded" and logs nothing', () => {
  const lines = [];
  const decision = applyOutboundOnlyBindPolicy({
    host: LOOPBACK,
    outboundOnly: true,
    logger: { log: (message) => lines.push(String(message)) },
  });
  assert.deepEqual(decision, { host: LOOPBACK, downgraded: false, hostClass: 'loopback' });
  assert.deepEqual(lines, []);
});

// ── The LAN window stops and restarts live ─────────────────────────────────────────

test('flipping the fact ON stops the LAN window within one reconcile, OFF restarts it', async () => {
  const rows = [{
    ip: LOOPBACK,
    port: 34567,
    url: `https://${LOOPBACK}:34567`,
    fingerprint: 'a'.repeat(64),
    spki: 'b'.repeat(64),
  }];
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  let live = [];
  lanListener.currentLanListeners = () => live;
  lanListener.startLanListeners = async () => {
    live = rows;
    return { stop: async () => { live = []; } };
  };
  let inForce = false;
  let notify = () => {};
  const window = lanWindow.createLanPairingWindow({
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    offersLive: () => false,
    outboundOnly: () => inForce,
    subscribeOutboundOnly: (fn) => { notify = fn; return () => { notify = () => {}; }; },
  });
  try {
    assert.equal((await window.reconcile()).serving, true, 'a pooled machine serves while the fact is off');

    inForce = true;
    notify();
    await flush();
    assert.equal(window.state().serving, false, 'the fact flipping ON stops the listener within one reconcile');
    assert.equal(lanListener.currentLanListeners().length, 0, 'nothing is left advertised (mDNS follows the window)');

    inForce = false;
    notify();
    await flush();
    assert.equal(window.state().serving, true, 'the fact flipping OFF restarts it');
  } finally {
    await window.close();
    lanListener.currentLanListeners = realCurrent;
    lanListener.startLanListeners = realStart;
  }
});

test('an outbound-only machine never opens the LAN window, even to a live pairing offer', async () => {
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  let started = 0;
  lanListener.currentLanListeners = () => [];
  lanListener.startLanListeners = async () => { started += 1; return { stop: async () => {} }; };
  const window = lanWindow.createLanPairingWindow({
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    offersLive: () => true,
    outboundOnly: () => true,
    subscribeOutboundOnly: () => () => {},
  });
  try {
    assert.equal((await window.reconcile()).serving, false);
    assert.equal(started, 0, 'the listener was never started');
  } finally {
    await window.close();
    lanListener.currentLanListeners = realCurrent;
    lanListener.startLanListeners = realStart;
  }
});

test('a policy reader that throws reads "not in force" — the window still serves', async () => {
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  let live = [];
  lanListener.currentLanListeners = () => live;
  lanListener.startLanListeners = async () => {
    live = [{ ip: LOOPBACK, port: 34567, url: `https://${LOOPBACK}:34567`, fingerprint: 'a'.repeat(64), spki: 'b'.repeat(64) }];
    return { stop: async () => { live = []; } };
  };
  const window = lanWindow.createLanPairingWindow({
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => true,
    outboundOnly: () => { throw new Error('policy read failed'); },
    subscribeOutboundOnly: () => () => {},
  });
  try {
    assert.equal((await window.reconcile()).serving, true);
  } finally {
    await window.close();
    lanListener.currentLanListeners = realCurrent;
    lanListener.startLanListeners = realStart;
  }
});

// ── The managed dev tunnel is refused ─────────────────────────────────────────────────────

test('managedTunnelDesiredRunning is false when in force, and today\'s rule otherwise', () => {
  const on = stubMachineSelf({ outboundOnly: true });
  try {
    assert.equal(devtunnel.managedTunnelDesiredRunning({ desired_running: true }), false);
    assert.equal(devtunnel.managedTunnelDesiredRunning({ tunnel_id: 't', origin: 'https://x.devtunnels.ms' }), false);
    assert.equal(devtunnel.managedTunnelDesiredRunning({}), false);
  } finally {
    on();
  }
  const off = stubMachineSelf({ outboundOnly: false });
  try {
    assert.equal(devtunnel.managedTunnelDesiredRunning({ desired_running: true }), true, 'today\'s rule');
    assert.equal(devtunnel.managedTunnelDesiredRunning({ stopped_at: 1 }), false);
    assert.equal(devtunnel.managedTunnelDesiredRunning({ tunnel_id: 't', origin: 'o' }), true);
  } finally {
    off();
  }
});

test('POST microsoft-dev-tunnel/start is refused 409 outbound_only_machine', async () => {
  const on = stubMachineSelf({ outboundOnly: true });
  try {
    setupNetwork.configure({
      CONFIG_DIR: '/tmp/ctm-outbound-only-listeners-test',
      PORT: 3456,
      _readSetupJsonBody: async () => ({}),
    });
    const res = fakeRes();
    const handled = await setupNetwork.dispatchSetupNetwork(
      { method: 'POST', url: TUNNEL_START },
      res,
      new URL(`http://localhost${TUNNEL_START}`),
    );
    assert.equal(handled, true, 'the start route handled the request');
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: 'outbound_only_machine' });
  } finally {
    on();
  }
});

// ── Item 3: GET /api/machine-self reports the pending restart ───────────────────────────────

/** Drive handleMachineSelfGet through its own configure() seam and return the captured response. */
async function readMachineSelf() {
  const captured = [];
  machinePoolApi.configure({
    machineSelf,
    sendJsonResponse: (_res, status, payload) => { captured.push({ status, payload }); },
  });
  await machinePoolApi.handleMachineSelfGet({ method: 'GET' }, null);
  assert.equal(captured.length, 1, 'exactly one response');
  return captured[0];
}

/** Forget the boot-recorded bind decision (BOOT_BIND is the boot's own record, below). */
function forgetBootBind() {
  serverConfig.noteOutboundOnlyBind(null);
}

test('the fact flipping ON at runtime while bound non-loopback reports restart_required', async () => {
  const restore = stubMachineSelf({ outboundOnly: true });
  try {
    serverConfig.noteOutboundOnlyBind({ host: TAILNET, downgraded: false });
    const response = await readMachineSelf();
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.restart_required, true);
    assert.equal(response.payload.reason, 'outbound_only_pending_restart');
    assert.deepEqual(response.payload.self, { outboundOnly: true }, 'the self row is unchanged');
  } finally {
    forgetBootBind();
    restore();
  }
});

test('a boot-time downgrade (the bound host is loopback) reports restart_required:false', async () => {
  const restore = stubMachineSelf({ outboundOnly: true });
  try {
    serverConfig.noteOutboundOnlyBind({ host: LOOPBACK, downgraded: true });
    const response = await readMachineSelf();
    assert.equal(response.payload.restart_required, false);
    assert.equal(response.payload.reason, undefined, 'no reason without a pending restart');
    // The fact OFF against a non-loopback bind is today's behaviour: nothing pending either.
    restore();
    const off = stubMachineSelf({ outboundOnly: false });
    try {
      serverConfig.noteOutboundOnlyBind({ host: TAILNET, downgraded: false });
      const second = await readMachineSelf();
      assert.equal(second.payload.restart_required, false);
    } finally {
      off();
    }
  } finally {
    forgetBootBind();
    restore();
  }
});

test('with no boot record the resolved HOST answers, and CTM_OUTBOUND_ONLY_POLICY=0 is inert', async () => {
  const restore = stubMachineSelf({ outboundOnly: true });
  try {
    forgetBootBind();
    // The documented fallback: a process whose boot never recorded a decision is a process that
    // never overrode its HOST, so the require-time resolution is the honest answer.
    const response = await readMachineSelf();
    assert.equal(
      response.payload.restart_required,
      !isLoopbackHost(serverConfig.HOST),
      'the fallback mirrors the bind this process resolved at load',
    );
    withEnv('CTM_OUTBOUND_ONLY_POLICY', '0', () => {
      assert.equal(outboundOnlyInForce(), false, 'the kill switch wins');
    });
  } finally {
    forgetBootBind();
    restore();
  }
});
