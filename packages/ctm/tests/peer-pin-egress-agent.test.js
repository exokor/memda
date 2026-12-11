'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/remote-machine-create.js ../lib/lan-listener.js ../../shared/network/egress-proxy.js ../lib/remote-machine-create/ ../lib/peer-transport/

// Under an ACTIVE egress env proxy (`NODE_USE_ENV_PROXY=1` + a proxy url), a pinned LAN dial must still verify
// its pin. The bug: both pinned dial surfaces spread the egress bypass's DIRECT `agent` beside the pinned
// `createConnection` —
//   lib/peer-transport.js `_pinnedFetch`: `...(egressProxyActive() ? { agent: directAgent('https:', opts) } : {})`
//   lib/remote-machine-create.js `sendRemoteCreate`: `{ ...dial.wsOptions, ...wsDirectAgentOption(url) }`
// — and node:http prefers an explicit `agent`'s own connection over
// `options.createConnection`, while the pinned options carry `rejectUnauthorized:false`, under which a
// self-signed leaf never reaches `checkServerIdentity`. The measured consequence is a dial that
// silently accepts ANY leaf while the proxy switch is on, so the pin is worth nothing on the one
// process shape (an environment proxy active) a peer dial most needs it.
//
// The fix: an agent never rides BESIDE a pin.
//   * the WS surface (lib/remote-machine-create.js `sendRemoteCreate`) drops the agent outright on a
//     pinned dial — its connection factory is a raw `tls.connect`, which the env proxy never sees,
//     so the agent buys nothing there;
//   * the fetch surface (lib/peer-transport.js `_pinnedFetch`) keeps the direct agent the egress bypass requires
//     (tests/peer-transport.test.js asserts one rides a pinned dial), but hands THAT agent the pinned
//     factory as its own `createConnection` (`_pinnedDirectAgent`) — so the agent dials through the pin
//     instead of around it;
//   * the non-pinned dial keeps its direct agent unchanged (proxyEnv:{}).
// Test 1/2 below are the substance: under an active proxy a wrong pin is REFUSED and the right pin
// still connects, through the real handshake.
//
// Tier: unit. The real TLS listeners bind loopback (the peer-transport `isLanHost` seam makes 127.0.0.1
// count as the private LAN address under test); the option-shape case never dials (a scripted
// WebSocket), and the private literal it uses is assembled, never written out. The proxy env
// is set and restored around each case, never at module load.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');

const peerTransport = require('../lib/peer-transport');
const remoteMachineCreate = require('../lib/remote-machine-create');
const lanListener = require('../lib/lan-listener');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const WRONG_PIN = '0'.repeat(64);
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const CREATE_ID = 'create-fixture-1';

// The TEST SEAM (the same predicate tests/peer-transport.test.js uses): this fixture listens on
// loopback, so the transport is told that loopback IS the private LAN address under test.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

// The 7 env-proxy keys, and the exact shape of an active proxy (the switch AND a proxy url).
const PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    HTTP_PROXY: `http://${LOOPBACK}:${proxyPort}`,
    NO_PROXY: '',
  };
}

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map(PROXY_KEYS.map((key) => [key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null]));
  try {
    for (const key of PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-egress-agent-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const entry of running) {
    try { entry.wss.close(); } catch { /* expected: a fixture server already closed */ }
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * A REAL self-signed-TLS HTTPS + WebSocket listener (lib/lan-listener.js mints the leaf). `state`
 * counts what reached the handler and the upgrade router — the counter these cases turn on: a refused dial
 * must leave both at 0. `onUpgrade` (when given) routes the WebSocket upgrade; the router answers every
 * connection with the `created` frame so a lane that (wrongly) connected would settle immediately.
 */
async function startFixture({ onUpgrade = false } = {}) {
  const state = { requests: 0, upgrades: 0 };
  const entry = { wss: null, handle: null };
  running.push(entry);
  const wss = onUpgrade ? new WebSocketServer({ noServer: true }) : null;
  if (wss) {
    entry.wss = wss;
    wss.on('connection', (socket) => {
      state.upgrades += 1;
      socket.send(JSON.stringify({ type: 'created', id: CREATE_ID }));
    });
  }
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => { state.requests += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); },
    ...(wss ? { upgradeHandler: (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)) } : {}),
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: row.port, fingerprint: row.fingerprint, origin: `https://${LOOPBACK}:${row.port}` };
}

/** The machine row shape: the LAN dial origin plus the LAN TLS advertisement the pin lives in. */
function lanRow(origin, fingerprint) {
  return { instanceId: 'ctm-egress-1', url: origin, urls: [origin], lanTls: { fingerprint, urls: [origin] } };
}

/** Open one real `wss` dial with `options`: `{opened: true}` or `{opened: false, error}`. */
function dialWs(url, options) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    ws.on('open', () => resolve({ opened: true, ws }));
    ws.on('error', (error) => resolve({ opened: false, error, ws }));
  });
}

// =============================================================================================
// (1) peerFetch: a wrong pin under an active env proxy must still refuse, and name it.
// =============================================================================================

test('under an active egress env proxy a WRONG pin through peerFetch fails machine_tls_pin_mismatch', async () => {
  const fixture = await startFixture();
  const url = `${fixture.origin}/api/sync/manifest`;

  await withEgressEnv(activeEgressEnv(9995), async () => {
    const caught = await peerTransport.peerFetch(url, { method: 'GET' }, {
      row: lanRow(fixture.origin, WRONG_PIN), isLanHost: LAN_SEAM,
    }).then(() => null, (error) => error);

    assert.ok(caught, 'the wrong-pin dial rejects under an active proxy (TODAY it silently connects)');
    assert.equal(caught.code, PIN_MISMATCH, 'and the refusal is the pin mismatch');
    assert.equal(caught.message, PIN_MISMATCH);
  });
  assert.equal(fixture.state.requests, 0, 'not one HTTP request byte reached the listener');
});

test('under an active egress env proxy a RIGHT pin through peerFetch still connects', async () => {
  const fixture = await startFixture();
  const url = `${fixture.origin}/api/sync/manifest`;

  await withEgressEnv(activeEgressEnv(9996), async () => {
    const res = await peerTransport.peerFetch(url, { method: 'GET' }, {
      row: lanRow(fixture.origin, fixture.fingerprint), isLanHost: LAN_SEAM,
    });
    assert.equal(res.ok, true, 'the correct pin still dials through');
    assert.equal(res.status, 200);
  });
  assert.equal(fixture.state.requests, 1, 'exactly one request reached the listener');
});

// =============================================================================================
// (2) remote-machine-create's WS options: a pinned dial carries no agent; a non-pinned dial
// keeps its direct agent.
// =============================================================================================
// (The fetch surface's own agent — the one the egress bypass requires — is covered by test 1/2 above: the pin runs
// through an ACTIVE proxy, which it could not do if the agent dialled around it.)

/**
 * A scripted WebSocket that RECORDS what `sendRemoteCreate` constructs it with and never dials: the
 * option shape is the subject here, exactly as tests/reach-dialer-pin.test.js does for the reach
 * dialer. It is also the timer seam — the pending dial promise is never awaited and nothing is armed.
 */
class SpyWebSocket {
  static instances = [];
  constructor(url, options) {
    this.url = url;
    this.options = options;
    SpyWebSocket.instances.push(this);
  }
  on() { return this; }
  send() {}
  once() { return this; }
  close() {}
  terminate() {}
}
SpyWebSocket.instances = [];

/** The dial deps `sendRemoteCreate` needs, with a scripted socket and a capture-only timer harness. */
function spyDeps(row) {
  return {
    row,
    authHeaders: () => ({ authorization: 'Bearer ctmattach1_fixtureid0001.xxxxxxxxxxxx', 'x-ctm-sync-peer': 'hub-fixture' }),
    WebSocket: SpyWebSocket,
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
  };
}

/** The LAN origin a pinned ws dial is built from — a private literal, ASSEMBLED, never dialled here. */
const SPY_ORIGIN = `https://${LAN_TEN}:4443`;
/** A NON-LAN origin (a name, so no pin): the dial keeps its direct agent, and is never dialled either. */
const SPY_PUBLIC_ORIGIN = 'https://box-fixture.example.test:4443';

test('a PINNED ws dial carries no explicit agent under an active env proxy (the pin would be bypassed)', async () => {
  SpyWebSocket.instances = [];
  await withEgressEnv(activeEgressEnv(9997), async () => {
    // Fire and forget: the scripted socket never settles, so nothing is dialled and nothing waits.
    remoteMachineCreate.sendRemoteCreate({
      machineUrl: SPY_ORIGIN,
      payload: { id: CREATE_ID },
      deps: spyDeps(lanRow(SPY_ORIGIN, 'ab'.repeat(32))),
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(SpyWebSocket.instances.length, 1, 'one dial was constructed');
    const options = SpyWebSocket.instances[0].options;
    assert.equal(typeof options.createConnection, 'function', 'the pin factory rides the dial');
    assert.equal(typeof options.checkServerIdentity, 'function', 'alongside the pin comparator');
    assert.equal(options.rejectUnauthorized, false, 'the pin, not the trust store, is the subject');
    // node:http prefers an explicit `agent`'s own connection over
    // `options.createConnection`, so an agent here DISABLES the pin — and with rejectUnauthorized:false
    // the dial then accepts ANY leaf unverified. A pinned dial needs no agent: its factory is a raw
    // `tls.connect`, which the env proxy never sees (lib/reach-dialer.js says the same).
    assert.equal(Object.prototype.hasOwnProperty.call(options, 'agent'), false,
      'no agent rides a pinned dial: it would silently disable the pin');
  });
});

test('a NON-pinned ws dial keeps its direct agent while the proxy is active', async () => {
  SpyWebSocket.instances = [];
  await withEgressEnv(activeEgressEnv(9998), async () => {
    remoteMachineCreate.sendRemoteCreate({
      machineUrl: SPY_PUBLIC_ORIGIN,
      payload: { id: CREATE_ID },
      deps: spyDeps(null),
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(SpyWebSocket.instances.length, 1, 'one dial was constructed');
    const options = SpyWebSocket.instances[0].options;
    assert.equal(Object.prototype.hasOwnProperty.call(options, 'createConnection'), false, 'no pin on a row-less dial');
    assert.ok(options.agent instanceof https.Agent, 'the direct agent is unchanged');
    assert.deepEqual(options.agent.options.proxyEnv, {}, 'the agent is pinned direct (proxyEnv:{})');
  });
});

// =============================================================================================
// (3) the pinned WS rule over a REAL handshake, with the proxy env active: the pin is what
// fails the dial, so "no agent" in the options above is a pin that really runs.
// =============================================================================================

test('a pinned wss dial under an active env proxy refuses a wrong pin and opens a right one', async () => {
  const fixture = await startFixture({ onUpgrade: true });
  const url = `wss://${LOOPBACK}:${fixture.port}/ws`;
  const headers = { authorization: 'Bearer ctmattach1_fixtureid0001.xxxxxxxxxxxx', 'x-ctm-sync-peer': 'hub-fixture' };

  await withEgressEnv(activeEgressEnv(9999), async () => {
    const options = peerTransport.peerWsOptions(url, lanRow(fixture.origin, WRONG_PIN), { isLanHost: LAN_SEAM });
    const refused = await dialWs(url, { headers, ...options });
    try { if (refused.ws) refused.ws.terminate(); } catch { /* expected: the socket may already be gone */ }
    assert.equal(refused.opened, false, 'the wrong pin never opens under an active proxy');
    assert.equal(refused.error.code, PIN_MISMATCH);
    assert.equal(fixture.state.upgrades, 0, 'and the peer\'s upgrade router never ran');

    const right = peerTransport.peerWsOptions(url, lanRow(fixture.origin, fixture.fingerprint), { isLanHost: LAN_SEAM });
    const opened = await dialWs(url, { headers, ...right });
    try { if (opened.ws) opened.ws.terminate(); } catch { /* expected: the socket may already be gone */ }
    assert.equal(opened.opened, true, 'the correct pin still opens under an active proxy');
    assert.equal(fixture.state.upgrades, 1, 'the peer accepted exactly one upgrade');
  });
});
