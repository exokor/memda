'use strict';

// @test-inputs: ../lib/peer-path.js ../lib/peer-path-boot.js ../lib/peer-transport.js ../lib/member-dial-candidates.js ../lib/hub-bridge-box.js ../lib/peer-tunnel.js ../lib/verified-origin-identity.js ../lib/link-quality.js ../lib/data-dir.js ../../shared/platform/fs-replace.js ../../shared/network/link-watch.js ../lib/peer-transport/

// The PATH LAYER under the one pinned dial.
//
//   - a direct connect that succeeds inside the head start opens NO tunnel (the tunnel factory is
//     never called) and the path table records `direct`.
//   - a black-holed direct connect: the first tunnel starts at ~`HEAD_START_MS` on the fake clock,
//     its pinned handshake wins, the direct attempt is destroyed, `callback` fires exactly ONCE and
//     the path table records `via:<id>`.
//   - the PIN IS ENFORCED ON THE TUNNEL PATH: a tunnel whose inner TLS presents a different key
//     fails `machine_tls_pin_mismatch` and never succeeds (the meta-test for the pin).
//   - the via order is (target's own relay) → (coordinator) → (another enabled member); unproven
//     origins are skipped; at most `MAX_VIAS`.
//   - `setTunnelDialer(null)` restores the direct-only dial (see tests/peer-transport.test.js,
//     which runs unchanged; the explicit null-dialer cases are pinned here too).
//
// Everything is a FAKE: `node:tls`'s `connect` is replaced for the duration of the file (peer-transport
// resolves `tls.connect` off the module object at call time), `ws` is never constructed, the clock is a
// fake, and the registry is a plain array — so the test binds nothing, dials nothing and sleeps nowhere.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const peerPath = require('../lib/peer-path');
const peerPathBoot = require('../lib/peer-path-boot');
const verifiedOriginIdentity = require('../lib/verified-origin-identity');
const peerTransport = require('../lib/peer-transport');
// The REAL wake / network-change monitor, driven by hand to pin the reset line's `changed=`/`gapMs=`,
// and its `interfaceFingerprint` too — the link-local skip the hub Mac's AWDL rotation needs.
const { createLinkWatch, interfaceFingerprint } = require('@memda/shared/network/link-watch');
// The status that must carry `paths`/`tunnels`, and the census it reads.
const box = require('../lib/hub-bridge-box');
const peerTunnel = require('../lib/peer-tunnel');

const LAN_URL = 'https://198.51.100.9:3466';
const ORIGIN = 'https://198.51.100.9:3466';
const PIN = 'ab'.repeat(32);
const WRONG_PIN = 'cd'.repeat(32);
const fingerprintOf = (hex) => (hex.match(/../g) || []).join(':').toUpperCase();
const TARGET = 'ctm-b-1';

// ------------------------------------------------------------------------------------------------
// fakes
// ------------------------------------------------------------------------------------------------

class FakeSocket extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.destroyCalls = 0;
    this.destroyed = false;
    this.cert = null;
    this.timeouts = [];
  }

  setTimeout(ms) {
    this.timeouts.push(ms);
    return this;
  }

  getPeerCertificate() {
    return this.cert;
  }

  destroy(error) {
    this.destroyCalls += 1;
    if (this.destroyed) return this;
    this.destroyed = true;
    if (error) this.emit('error', error);
    this.emit('close');
    return this;
  }
}

class FakeWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.terminated = false;
    tunnels.push(this);
    if (FakeWebSocket.autoOpen) setImmediate(() => this.emit('open'));
  }

  terminate() {
    this.terminated = true;
  }
}
FakeWebSocket.autoOpen = true;

function fakeClock() {
  let now = 0;
  let seq = 0;
  const queue = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      queue.set(id, { fn, at: now + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      queue.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        let bestId = null;
        let best = null;
        for (const [id, entry] of queue) {
          if (entry.at <= target && (best === null || entry.at < best.at)) {
            best = entry;
            bestId = id;
          }
        }
        if (!best) break;
        queue.delete(bestId);
        now = best.at;
        best.fn();
      }
      now = target;
    },
    pending: () => queue.size,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// ------------------------------------------------------------------------------------------------
// harness
// ------------------------------------------------------------------------------------------------

const realTlsConnect = tls.connect;
let sockets = []; // every fake tls.connect socket, in creation order
let tunnels = []; // every fake WebSocket the tunnel factory opened
let clock = null;

function rowFor({ instanceId = TARGET, relayOrigins = [], lanTls = { fingerprint: PIN, urls: [LAN_URL] } } = {}) {
  return { instanceId, enabled: true, url: LAN_URL, lanTls, peer: { relayOrigins } };
}

function installPath(config = {}) {
  return peerPath.install({
    rowForOrigin: peerTransport.rowForOrigin,
    rows: typeof config.rows === 'function' ? config.rows : () => config.rows || [],
    coordinatorId: config.coordinatorId || '',
    isOriginProven: config.isOriginProven || (() => true),
    signRequest: config.signRequest || (() => ({ 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' })),
    selfInstanceId: () => 'ctm-self-1',
    // A fake watch: the real one starts a 5 s interval this unit test must not own.
    linkWatch: { stop() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
    ...config.extra,
  });
}

/** Dial ONCE through the pinned factory and resolve `{error, socket, counter}` at its FIRST settle. */
function dial(createConnection, options = {}) {
  const counter = { calls: 0 };
  const promise = new Promise((resolve) => {
    createConnection({ host: '198.51.100.9', port: 3466, servername: 'peer', ...options }, (error, socket) => {
      counter.calls += 1;
      if (counter.calls === 1) resolve({ error, socket, counter });
    });
  });
  return promise;
}

/** The tunnel socket for the i-th attempt (valid only after its tls.connect ran). */
function pinSocket(index, fingerprint = PIN) {
  const socket = sockets[index];
  socket.cert = { fingerprint256: fingerprintOf(fingerprint) };
  return socket;
}

// installPeerPath reads/writes the proof store under the data dir — never the owner's live one.
let proofHome = null;
let priorDataDir;

before(() => {
  proofHome = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-path-proofs-'));
  priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = proofHome;
  // The dial tests need a connect that never touches a network: peer-transport resolves `tls.connect`
  // off the module object at call time, so replacing it here IS the fake transport.
  tls.connect = function fakeConnect(options = {}) {
    const socket = new FakeSocket(options);
    sockets.push(socket);
    return socket;
  };
});

after(() => {
  tls.connect = realTlsConnect;
  peerPath._resetForTests();
  if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = priorDataDir;
  if (proofHome) fs.rmSync(proofHome, { recursive: true, force: true });
});

beforeEach(() => {
  clock = fakeClock();
  sockets = [];
  tunnels = [];
  FakeWebSocket.autoOpen = true;
  peerPath._resetForTests();
  peerPathBoot._resetForTests();
});

// ------------------------------------------------------------------------------------------------
// Via order (pure)
// ------------------------------------------------------------------------------------------------

test('viasFor orders the coordinator, then another enabled member, for a target with no relay', () => {
  const target = rowFor({ instanceId: 'ctm-contoso', relayOrigins: [] });
  const coordinator = { instanceId: 'ctm-box-a', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://box-a.relay.example.test'] } };
  const other = { instanceId: 'ctm-x9', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://x9.r.memda.sh'] } };
  const vias = peerPath.viasFor(target, { rows: [target, coordinator, other], coordinatorId: 'ctm-box-a', isOriginProven: () => true });
  assert.equal(vias.length, 2, 'at most MAX_VIAS(2)');
  assert.deepEqual(vias.map((v) => v.origin), ['https://box-a.relay.example.test', 'https://x9.r.memda.sh']);
  assert.deepEqual(vias.map((v) => v.viaId), ['ctm-box-a', 'ctm-x9']);
  assert.equal(vias[0].targetId, 'ctm-contoso', 'the tunnel target is the row that owns the dialled origin');
  assert.equal(vias[0].path, 'via:ctm-box-a');
});

test('the target\'s OWN proven relay origin is the first via', () => {
  const target = rowFor({ instanceId: TARGET, relayOrigins: ['https://b.r.memda.sh', 'https://b2.r.memda.sh'] });
  const coordinator = { instanceId: 'ctm-box-a', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://box-a.relay.example.test'] } };
  const vias = peerPath.viasFor(target, { rows: [target, coordinator], coordinatorId: 'ctm-box-a', isOriginProven: () => true });
  assert.deepEqual(vias.map((v) => v.origin), ['https://b.r.memda.sh', 'https://b2.r.memda.sh']);
  assert.deepEqual(vias.map((v) => v.viaId), [TARGET, TARGET]);
});

test('an unproven origin is skipped, never dialled', () => {
  const target = rowFor({ instanceId: 'ctm-contoso', relayOrigins: ['https://unproven.r.memda.sh'] });
  const coordinator = { instanceId: 'ctm-box-a', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://box-a.relay.example.test'] } };
  const proven = (origin, id) => id === 'ctm-box-a' && origin === 'https://box-a.relay.example.test';
  const vias = peerPath.viasFor(target, { rows: [target, coordinator], coordinatorId: 'ctm-box-a', isOriginProven: proven });
  assert.deepEqual(vias.map((v) => v.origin), ['https://box-a.relay.example.test']);
});

test('the coordinator alias origin is a via only when proven, and carries the coordinator id', () => {
  const target = rowFor({ instanceId: 'ctm-contoso', relayOrigins: [] });
  const coordinator = { instanceId: 'ctm-box-a', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://box-a.relay.example.test'] } };
  const vias = peerPath.viasFor(target, {
    rows: [target, coordinator],
    coordinatorId: 'ctm-box-a',
    aliasOrigin: 'https://box-b.relay.example.test',
    isOriginProven: (origin) => origin === 'https://box-b.relay.example.test',
  });
  assert.deepEqual(vias.map((v) => v.origin), ['https://box-b.relay.example.test']);
  assert.equal(vias[0].viaId, 'ctm-box-a');
});

test('a disabled member contributes no via; a non-https origin never does', () => {
  const target = rowFor({ instanceId: 'ctm-contoso', relayOrigins: [] });
  const disabled = { instanceId: 'ctm-off', enabled: false, url: LAN_URL, peer: { relayOrigins: ['https://off.r.memda.sh'] } };
  const plaintext = { instanceId: 'ctm-http', enabled: true, url: LAN_URL, peer: { relayOrigins: ['http://http.r.memda.sh'] } };
  assert.deepEqual(peerPath.viasFor(target, { rows: [target, disabled, plaintext], coordinatorId: '', isOriginProven: () => true }), []);
});

// ------------------------------------------------------------------------------------------------
// A direct win inside the head start opens no tunnel
// ------------------------------------------------------------------------------------------------

test('a direct connect that wins inside the head start opens NO tunnel and records direct', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  // The direct socket proves the pin immediately — well inside the 300 ms head start.
  sockets[0].cert = { fingerprint256: fingerprintOf(PIN) };
  sockets[0].emit('secureConnect');
  const { error, socket, counter } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[0]);
  assert.equal(counter.calls, 1, 'finish() is called exactly once');
  assert.equal(tunnels.length, 0, 'the tunnel factory is never called');
  clock.advance(5000);
  await tick();
  assert.equal(tunnels.length, 0, 'the staggered start was disposed, not merely delayed');
  assert.deepEqual(peerPath.status().map((e) => [e.origin, e.path, e.reason]), [[ORIGIN, 'direct', 'direct']]);
  assert.equal(peerPath.lastPath(ORIGIN).targetId, TARGET);
});

test('with setTunnelDialer(null) the pinned dial is one attempt and no plan', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  peerTransport.setTunnelDialer(null);
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true });
  const pending = dial(dialOptions.createConnection);
  assert.equal(sockets.length, 1, 'exactly one tls.connect');
  sockets[0].cert = { fingerprint256: fingerprintOf(PIN) };
  sockets[0].emit('secureConnect');
  const { error, counter } = await pending;
  assert.equal(error, null);
  assert.equal(counter.calls, 1);
  clock.advance(5000);
  await tick();
  assert.equal(tunnels.length, 0);
  assert.equal(peerPath.status().length, 0, 'no dialer ⇒ no path bookkeeping at all');
});

// ------------------------------------------------------------------------------------------------
// The CREATE-CONNECTION SEAM. The same race the direct-win and black-hole cases reach
// through `pinnedDialOptions(...).createConnection`, driven here by the exported factory itself:
// `peerTransport._pinnedCreateConnection(identity, budgetMs, origin)`. Nothing below touches
// `peerFetch` / `_pinnedFetch`, so the CONNECT-phase race — the head start, the tunnel hand-off and
// the `setTunnelDialer(null)` fallback — is pinned at the level it happens, not through a fetch that
// observes it. (Before the export landed, `_pinnedCreateConnection` was `undefined` and the first case
// below failed with `TypeError: peerTransport._pinnedCreateConnection is not a function`.)
// ------------------------------------------------------------------------------------------------

/** The dial identity in the shape production's `pinnedDialOptions` builds: no SPKI ⇒ the fingerprint
 *  is the whole rule, exactly as `_pinFields`/`_pinMatches` read it. */
const SEAM_IDENTITY = { fingerprint: PIN, spki: '' };

test('the seam races direct against the tunnel and the tunnel wins at HEAD_START_MS', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const pending = dial(peerTransport._pinnedCreateConnection(SEAM_IDENTITY, 3000, ORIGIN));
  const direct = sockets[0]; // BLACK-HOLED: no secureConnect, no error, ever
  clock.advance(peerPath.HEAD_START_MS - 1);
  await tick();
  assert.equal(tunnels.length, 0, 'nothing is opened before the head start');
  clock.advance(1);
  await tick();
  assert.equal(tunnels.length, 1, 'the first tunnel starts at HEAD_START_MS');
  // The tunnel's own TLS handshake proves the SAME pin, and hands the connection to the callback.
  pinSocket(1).emit('secureConnect');
  const { error, socket, counter } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[1], 'the connection the callback receives comes from the tunnel');
  assert.equal(counter.calls, 1, 'the callback fires exactly once');
  assert.equal(direct.destroyCalls >= 1, true, 'the black-holed direct attempt is destroyed');
  assert.deepEqual(peerPath.status().map((e) => [e.path, e.reason]), [['via:ctm-b-1', 'tunnel']]);
});

test('when the direct connect answers, the seam takes it and dials no tunnel', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const pending = dial(peerTransport._pinnedCreateConnection(SEAM_IDENTITY, 3000, ORIGIN));
  sockets[0].cert = { fingerprint256: fingerprintOf(PIN) };
  sockets[0].emit('secureConnect');
  const { error, socket, counter } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[0], 'the direct socket wins');
  assert.equal(counter.calls, 1);
  clock.advance(5000);
  await tick();
  assert.equal(tunnels.length, 0, 'no tunnel dial is made once direct has won');
  assert.deepEqual(peerPath.status().map((e) => [e.path, e.reason]), [['direct', 'direct']]);
});

test('setTunnelDialer(null) leaves the seam dial direct-only — one attempt, no plan', async () => {
  peerTransport.setTunnelDialer(null);
  const pending = dial(peerTransport._pinnedCreateConnection(SEAM_IDENTITY, 3000, ORIGIN));
  assert.equal(sockets.length, 1, 'exactly one tls.connect — the direct attempt, and no other');
  sockets[0].cert = { fingerprint256: fingerprintOf(PIN) };
  sockets[0].emit('secureConnect');
  const { error, socket, counter } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[0]);
  assert.equal(counter.calls, 1);
  clock.advance(5000);
  await tick();
  assert.equal(tunnels.length, 0, 'no dialer ⇒ no tunnel attempt is made');
  assert.equal(peerPath.status().length, 0, 'no plan ⇒ no path bookkeeping at all');
});

test('the export IS the production factory — one closure body, no second implementation', () => {
  const rows = [rowFor({ relayOrigins: [] })];
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  assert.equal(typeof dialOptions.createConnection, 'function', 'the pin still rides the request options');
  // Same source text ⇒ the production site (:704) and the exposed seam return closures of the one
  // factory, so the seam cannot drift from what the dial actually runs.
  assert.equal(dialOptions.createConnection.toString(),
    peerTransport._pinnedCreateConnection(SEAM_IDENTITY, 3000, ORIGIN).toString(),
    'pinnedDialOptions wires exactly the exported factory');
});

// ------------------------------------------------------------------------------------------------
// A black-holed direct connect hands the dial to the tunnel at HEAD_START_MS
// ------------------------------------------------------------------------------------------------

test('a black-holed direct connect loses to a tunnel that starts at HEAD_START_MS', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  const direct = sockets[0]; // BLACK-HOLED: no secureConnect, no error, ever
  clock.advance(299);
  await tick();
  assert.equal(tunnels.length, 0, 'nothing is opened before the head start');
  clock.advance(1);
  await tick();
  assert.equal(tunnels.length, 1, 'the first tunnel starts at HEAD_START_MS');
  assert.equal(tunnels[0].url, `https://b.r.memda.sh/api/hub-bridge/tunnel?target=${encodeURIComponent(TARGET)}`);
  // The tunnel's own TLS handshake proves the SAME pin.
  pinSocket(1).emit('secureConnect');
  const { error, socket, counter } = await pending;
  assert.equal(error, null);
  assert.equal(socket, sockets[1]);
  assert.equal(counter.calls, 1, 'finish() is called exactly once');
  assert.equal(direct.destroyCalls >= 1, true, 'the losing direct attempt is destroyed');
  assert.deepEqual(peerPath.status().map((e) => [e.path, e.reason]), [['via:ctm-b-1', 'tunnel']]);
});

test('only TWO vias are raced, one head start apart, and the later one wins', async () => {
  const target = rowFor({ instanceId: 'ctm-contoso', relayOrigins: [] });
  const coordinator = { instanceId: 'ctm-box-a', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://box-a.relay.example.test'] } };
  const other = { instanceId: 'ctm-x9', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://x9.r.memda.sh'] } };
  const third = { instanceId: 'ctm-dev', enabled: true, url: LAN_URL, peer: { relayOrigins: ['https://dev.r.memda.sh'] } };
  installPath({ rows: [target, coordinator, other, third], coordinatorId: 'ctm-box-a' });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, target, { isLanHost: () => true, remainingMs: 5000 });
  const pending = dial(dialOptions.createConnection);
  clock.advance(300);
  await tick();
  assert.equal(tunnels.length, 1, 'the coordinator is the first via');
  clock.advance(300);
  await tick();
  assert.equal(tunnels.length, 2, 'the second via follows one head start later — and no third is raced');
  assert.equal(tunnels[1].url, `https://x9.r.memda.sh/api/hub-bridge/tunnel?target=${encodeURIComponent('ctm-contoso')}`);
  pinSocket(2).emit('secureConnect');
  const { error, counter } = await pending;
  assert.equal(error, null);
  assert.equal(counter.calls, 1);
  assert.equal(sockets[0].destroyCalls >= 1, true, 'the black-holed direct attempt is destroyed');
  assert.deepEqual(peerPath.status().map((e) => e.path), ['via:ctm-x9']);
});

test('a direct failure starts the next tunnel at once (the "or failed" start)', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  sockets[0].emit('error', Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }));
  await tick();
  assert.equal(tunnels.length, 1, 'the failure, not the timer, started the tunnel');
  pinSocket(1).emit('secureConnect');
  const { error, counter } = await pending;
  assert.equal(error, null);
  assert.equal(counter.calls, 1);
});

test('a remembered tunnel win (PATH_TTL_MS) starts the tunnel at t=0 beside direct', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  peerPath.recordWin(ORIGIN, 'via:ctm-b-1', 'tunnel');
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  await tick();
  assert.equal(tunnels.length, 1, 'the remembered win starts the tunnel with no delay');
  pinSocket(1).emit('secureConnect');
  const { error } = await pending;
  assert.equal(error, null);
});

// ------------------------------------------------------------------------------------------------
// The pin is enforced on the TUNNEL path exactly as on the direct one
// ------------------------------------------------------------------------------------------------

test('a tunnel whose inner TLS presents a different key fails machine_tls_pin_mismatch', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  // The direct connect is black-holed, so the tunnel is the only attempt that answers — with a WRONG key.
  clock.advance(300);
  await tick();
  assert.equal(tunnels.length, 1);
  const tunnelSocket = pinSocket(1, WRONG_PIN);
  tunnelSocket.emit('secureConnect');
  // The black-holed direct attempt then reports its idle handshake timeout, so the dial settles — and
  // the mismatch, not the timeout, is the verdict it reports (pin mismatch outranks it).
  sockets[0].destroy(Object.assign(new Error('machine_tls_handshake_timeout'), { code: 'machine_tls_handshake_timeout' }));
  const { error, socket } = await pending;
  assert.equal(socket, undefined, 'a mismatched tunnel NEVER succeeds');
  assert.equal(error.code, 'machine_tls_pin_mismatch');
  assert.equal(error.presentedFingerprint, WRONG_PIN);
  assert.equal(tunnelSocket.destroyCalls >= 1, true, 'the mismatched tunnel socket is destroyed');
});

test('when every path fails the most specific code wins (pin mismatch > connect deadline)', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  clock.advance(300);
  await tick();
  pinSocket(1, WRONG_PIN).emit('secureConnect');
  // ...and now the black-holed direct attempt reports the caller's budget deadline.
  sockets[0].destroy(Object.assign(new Error('machine_connect_deadline'), { code: 'machine_connect_deadline' }));
  const { error } = await pending;
  assert.equal(error.code, 'machine_tls_pin_mismatch', 'identity is the more specific verdict');
});

test('a refusal before the upgrade is a pre-wire failure; the dial then reports the direct error', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection);
  // Hold the fake upgrade open: the refusal must arrive BEFORE the `open` the fake would otherwise
  // emit on the next immediate.
  FakeWebSocket.autoOpen = false;
  clock.advance(300);
  assert.equal(tunnels.length, 1);
  const ws = tunnels[0];
  ws.emit('unexpected-response', {}, { statusCode: 502 });
  assert.equal(ws.terminated, true, 'the refused upgrade socket is terminated');
  sockets[0].destroy(Object.assign(new Error('machine_connect_deadline'), { code: 'machine_connect_deadline' }));
  const { error, counter } = await pending;
  assert.equal(error.code, 'machine_connect_deadline', 'the only error left is the direct one');
  assert.equal(counter.calls, 1);
});

// ------------------------------------------------------------------------------------------------
// openTunnel — the signed upgrade itself
// ------------------------------------------------------------------------------------------------

test('openTunnel signs the exact path+query, dials the via origin and resolves the wrapped stream', async () => {
  const seen = [];
  const pending = peerPath.openTunnel(
    { origin: 'https://b.r.memda.sh/', viaId: TARGET, targetId: TARGET, path: `via:${TARGET}` },
    {
      signRequest: (input) => {
        seen.push(input);
        return { 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' };
      },
      selfInstanceId: () => 'ctm-self-1',
      WebSocketImpl: FakeWebSocket,
      createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
      deadlineMs: 200,
    },
  );
  const duplex = await pending;
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0].url, `https://b.r.memda.sh/api/hub-bridge/tunnel?target=${encodeURIComponent(TARGET)}`);
  assert.deepEqual(seen, [{ method: 'GET', path: `/api/hub-bridge/tunnel?target=${TARGET}`, body: '', keyid: 'ctm-self-1' }]);
  assert.equal(duplex.wrapped, tunnels[0]);
  assert.equal(tunnels[0].options.headers['signature-input'], 'sig1=()', 'the signature headers ride the upgrade');
});

test('openTunnel refuses to dial without a signer or a target', async () => {
  await assert.rejects(
    () => peerPath.openTunnel({ origin: 'https://b.r.memda.sh', targetId: '' }, { signRequest: () => ({}) }),
    (error) => error.code === 'peer_tunnel_unavailable',
  );
  assert.equal(tunnels.length, 0);
});

// The upgrade's key id is our own instance id and it is REQUIRED. A missing/empty selfInstanceId refuses with the named
// UNAVAILABLE code and no dial, rather than passing an empty key id to signRequest (which now throws).
test('openTunnel refuses when selfInstanceId is absent or empty', async () => {
  let signed = 0;
  for (const deps of [
    { signRequest: () => { signed += 1; return {}; } },
    { signRequest: () => { signed += 1; return {}; }, selfInstanceId: () => '' },
    { signRequest: () => { signed += 1; return {}; }, selfInstanceId: () => null },
  ]) {
    await assert.rejects(
      () => peerPath.openTunnel({ origin: 'https://b.r.memda.sh', targetId: TARGET }, deps),
      (error) => error.code === 'peer_tunnel_unavailable',
    );
  }
  assert.equal(signed, 0, 'an unsigned upgrade is never sent in place of an identity');
  assert.equal(tunnels.length, 0, 'and no socket is opened');
});

// ------------------------------------------------------------------------------------------------
// The path table
// ------------------------------------------------------------------------------------------------

test('reset clears the table and emits path-reset once; a change emits path-changed', () => {
  const events = [];
  const off = peerPath.onChange((event, payload) => events.push([event, payload.reason, payload.cleared]));
  peerPath.recordWin(ORIGIN, 'direct', 'direct'); // the FIRST win for an origin is logged, never a transition
  assert.equal(events.filter(([event]) => event === 'path-changed').length, 0);
  peerPath.recordWin(ORIGIN, 'direct', 'direct'); // unchanged ⇒ no event either
  assert.equal(events.filter(([event]) => event === 'path-changed').length, 0);
  peerPath.recordWin(ORIGIN, 'via:ctm-b-1', 'tunnel');
  assert.equal(events.filter(([event]) => event === 'path-changed').length, 1);
  assert.equal(peerPath.remembersTunnel(ORIGIN), true);
  assert.equal(peerPath.remembersTunnel('https://198.51.100.8:3466'), false);
  const cleared = peerPath.reset('network_change');
  assert.equal(cleared, 1);
  assert.deepEqual(events.filter(([event]) => event === 'path-reset'), [['path-reset', 'network_change', 1]]);
  assert.deepEqual(peerPath.status(), []);
  assert.equal(peerPath.remembersTunnel(ORIGIN), false);
  off();
  peerPath.recordWin(ORIGIN, 'direct', 'direct');
  assert.equal(events.length, 2, 'the unsubscribed listener hears nothing more');
});

test('a suspect clears the table but the next win re-measuring the SAME path emits no path-changed', () => {
  const events = [];
  const off = peerPath.onChange((event, payload) => events.push([event, payload]));
  try {
    peerPath.recordWin(ORIGIN, 'direct', 'direct');
    peerPath.reset('network_change'); // the false suspect: the table is cleared, the PATH did not move
    peerPath.recordWin(ORIGIN, 'direct', 'direct'); // the next dial re-measures `direct`
    assert.equal(events.filter(([event]) => event === 'path-changed').length, 0, 'a dry suspect must not recycle every healthy link a second time');
    assert.equal(events.filter(([event]) => event === 'path-reset').length, 1);
    assert.equal(peerPath.lastPath(ORIGIN).path, 'direct', 'the table is repopulated — only the EVENT is withheld');
  } finally {
    off();
  }
});

test('via:x -> reset -> direct still emits path-changed (the LAN re-promotion is kept)', () => {
  const events = [];
  const off = peerPath.onChange((event, payload) => events.push([event, payload]));
  try {
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    peerPath.reset('wake');
    peerPath.recordWin(ORIGIN, 'direct', 'promoted');
    const changed = events.filter(([event]) => event === 'path-changed');
    assert.equal(changed.length, 1, 'a real path move is still a change');
    assert.equal(changed[0][1].reason, 'promoted');
    assert.equal(changed[0][1].path, 'direct');
  } finally {
    off();
  }
});

test('onSuspect from the owned link watch resets the table', () => {
  let suspect = null;
  let stopped = 0;
  // No `linkWatch` here: `install` creates ONE through the injected factory, exactly as production
  // creates the shared 5 s monitor.
  const handle = peerPath.install({
    rowForOrigin: peerTransport.rowForOrigin,
    rows: () => [],
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ destroy() {} }),
    createLinkWatch: (options) => {
      suspect = options.onSuspect;
      return { stop() { stopped += 1; } };
    },
  });
  assert.equal(typeof suspect, 'function');
  peerPath.recordWin(ORIGIN, 'via:ctm-b-1', 'tunnel');
  assert.equal(peerPath.status().length, 1);
  suspect('network_change');
  assert.deepEqual(peerPath.status(), []);
  handle.stop();
  assert.equal(stopped, 1);
});

test('one log line per path CHANGE, naming the origin and never a credential', () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    peerPath.recordWin(ORIGIN, 'via:ctm-b-1', 'tunnel');
    peerPath.recordWin(ORIGIN, 'via:ctm-b-1', 'tunnel');
    peerPath.recordWin(ORIGIN, 'direct', 'direct');
  } finally {
    console.log = original;
  }
  assert.deepEqual(lines, [
    `[peer-path] origin=${ORIGIN} path=via:ctm-b-1 reason=tunnel`,
    `[peer-path] origin=${ORIGIN} path=direct reason=direct`,
  ]);
});

test('reset logs one line naming the reason and the suspect detail (changed= / gapMs=)', () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    peerPath.reset('network_change', {
      added: ['en0|198.51.100.7|4', 'en1|2001:db8::1|6'],
      removed: ['en0|192.0.2.10|4'],
    });
    peerPath.reset('wake', { gapMs: 16_000 });
    peerPath.reset('manual'); // a one-argument caller: no suffix, exactly as before the detail argument
    peerPath.reset('manual', { added: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], removed: [] });
  } finally {
    console.log = original;
  }
  assert.deepEqual(lines, [
    `[peer-path] origin=${ORIGIN} path=via:${TARGET} reason=tunnel`,
    '[peer-path] reset reason=network_change cleared=1 changed=en0,en1 added=en0|198.51.100.7|4,en1|2001:db8::1|6 removed=en0|192.0.2.10|4',
    '[peer-path] reset reason=wake cleared=0 gapMs=16000',
    '[peer-path] reset reason=manual cleared=0',
    '[peer-path] reset reason=manual cleared=0 changed=a,b,c,d,e,f,g,h added=a,b,c,d,e,f,g,h',
  ], 'interface names are deduped and capped at 8; the moved entries are named too, each list capped; a bare caller adds nothing');
});

test('the shared link watch hands reset the fingerprint delta and the wake gap', () => {
  // The REAL `packages/shared/network/link-watch.js`, driven by hand — this pins the second `onSuspect`
  // argument to the line the hub log shows, end to end through `reset`.
  let t = 1_000_000;
  let map = { en0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] };
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  let watch = null;
  try {
    watch = createLinkWatch({
      onSuspect: (reason, detail) => peerPath.reset(reason, detail),
      now: () => t,
      interfaces: () => map,
      setIntervalImpl: () => ({ unref() {} }),
      clearIntervalImpl: () => {},
    });
    peerPath.recordWin(ORIGIN, 'direct', 'direct');
    map = { en0: [{ address: '198.51.100.7', family: 'IPv4', internal: false }] }; // same instant, new address
    assert.equal(watch.tick(), 'network_change');
    t += 20_000; // the process did not run for 20 s: a wake
    assert.equal(watch.tick(), 'wake');
  } finally {
    console.log = original;
    if (watch) watch.stop();
  }
  assert.deepEqual(lines, [
    `[peer-path] origin=${ORIGIN} path=direct reason=direct`,
    '[peer-path] reset reason=network_change cleared=1 changed=en0 added=en0|198.51.100.7|4 removed=en0|192.0.2.10|4',
    '[peer-path] reset reason=wake cleared=0 gapMs=20000',
  ]);
});

test('an interface change at en0 logs the moved ENTRIES (an IPv6 temporary-address rotation is visible)', () => {
  // A reset line that names only the interface would make a temporary-address rotation read the same
  // as a real roam. The fingerprint entry is `iface|address|family`; the same interface with two
  // addresses added/removed must show BOTH.
  let t = 5_000_000;
  const LAN = { en0: [{ address: '203.0.113.20', family: 'IPv4', internal: false }] };
  const ROTATED = {
    en0: [
      { address: '203.0.113.20', family: 'IPv4', internal: false },
      { address: '2001:db8:1:2:3:4:5:6', family: 'IPv6', internal: false },
    ],
  };
  let map = LAN;
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  let watch = null;
  try {
    watch = createLinkWatch({ onSuspect: (reason, detail) => peerPath.reset(reason, detail), now: () => t, interfaces: () => map, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
    map = ROTATED;
    assert.equal(watch.tick(), 'network_change');
    map = LAN; // the temporary address is withdrawn again
    t += 1; // a plain tick, not a wake
    assert.equal(watch.tick(), 'network_change');
  } finally {
    console.log = original;
    if (watch) watch.stop();
  }
  assert.deepEqual(lines, [
    '[peer-path] reset reason=network_change cleared=0 changed=en0 added=en0|2001:db8:1:2:3:4:5:6|6',
    '[peer-path] reset reason=network_change cleared=0 changed=en0 removed=en0|2001:db8:1:2:3:4:5:6|6',
  ]);
});

test('an over-long fingerprint entry is truncated so the reset line stays bounded', () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    peerPath.reset('network_change', { added: [`en0|${'f'.repeat(120)}|6`], removed: [] });
  } finally {
    console.log = original;
  }
  const line = lines[0];
  const entry = line.slice(line.indexOf('added=') + 'added='.length);
  assert.equal(entry.length, 64, 'the entry is capped at 64 chars');
  assert.equal(entry, `${'en0|'}${'f'.repeat(60)}`, 'the leading iface| is kept and the tail is cut');
});

// ------------------------------------------------------------------------------------------------
// A link-local address is not a route to a peer (the hub's AWDL/LLW rotation)
// ------------------------------------------------------------------------------------------------

/** The hub's interface shape: a routable LAN address beside the two Apple link-local interfaces. */
const HUB_INTERFACES = (awdl, llw) => ({
  en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  awdl0: [{ address: awdl, family: 'IPv6', internal: false }],
  llw0: [{ address: llw, family: 'IPv6', internal: false }],
});

test('an awdl0/llw0 fe80:: rotation alone does not change the fingerprint', () => {
  // A link-local rotation alone — one fe80:: address to another — raised `path-reset` for a path that
  // never moved.
  const before = interfaceFingerprint(HUB_INTERFACES('fe80::1111:2222:3333:4444', 'fe80::5555:6666:7777:8888'));
  const after = interfaceFingerprint(HUB_INTERFACES('fe80::9999:aaaa:bbbb:cccc', 'fe80::dddd:eeee:1234:5678'));
  assert.equal(after, before, 'a link-local IPv6 rotation is not a network change');
  assert.equal(before, 'en0|192.168.1.20|4', 'only the routable address is fingerprinted');
  // The /10 boundary is exact: fe80..febf is link-local, fec0 (site-local, deprecated but routable
  // in the old sense) and fe00 are not.
  assert.equal(interfaceFingerprint({ awdl0: [{ address: 'fe80::1', family: 'IPv6', internal: false }] }), '');
  assert.equal(interfaceFingerprint({ awdl0: [{ address: 'febf::1', family: 'IPv6', internal: false }] }), '');
  assert.notEqual(interfaceFingerprint({ awdl0: [{ address: 'fec0::1', family: 'IPv6', internal: false }] }), '');
  assert.equal(
    interfaceFingerprint({ awdl0: [{ address: 'fe80::1%awdl0', family: 6, internal: false }] }),
    '',
    'a zone suffix (and the numeric family spelling) does not defeat the skip',
  );
});

test('an APIPA 169.254.x.x rotation alone does not change the fingerprint', () => {
  const before = interfaceFingerprint({ en7: [{ address: '169.254.10.20', family: 'IPv4', internal: false }] });
  const after = interfaceFingerprint({ en7: [{ address: '169.254.99.101', family: 'IPv4', internal: false }] });
  assert.equal(before, after);
  assert.equal(before, '', 'an IPv4 link-local address is never a route to a peer');
  assert.notEqual(
    interfaceFingerprint({ en7: [{ address: '169.253.10.20', family: 'IPv4', internal: false }] }),
    '',
    'the /16 boundary is exact — 169.253 is an ordinary routable address',
  );
});

test('a change in a global/ULA IPv6 or a private IPv4 address still differs', () => {
  assert.notEqual(
    interfaceFingerprint({ utun4: [{ address: 'fd7f:8a1b::5', family: 'IPv6', internal: false }] }),
    interfaceFingerprint({ utun4: [{ address: 'fd7f:8a1b::6', family: 'IPv6', internal: false }] }),
    'a ULA address is routable — a change is a change',
  );
  assert.notEqual(
    interfaceFingerprint({ en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }] }),
    interfaceFingerprint({ en0: [{ address: '192.168.1.21', family: 'IPv4', internal: false }] }),
    'a private IPv4 address is routable — a change is a change',
  );
});

test('a watch fed only rotating Apple link-local addresses never raises a suspect', () => {
  let t = 2_000_000;
  let rotate = 0;
  const seen = [];
  const watch = createLinkWatch({
    onSuspect: (reason, detail) => seen.push([reason, detail]),
    now: () => t,
    interfaces: () => HUB_INTERFACES(
      `fe80::${(0x1b6a + rotate).toString(16)}`,
      `fe80::${(0x9110 + rotate * 7).toString(16)}`,
    ),
    setIntervalImpl: () => ({ unref() {} }),
    clearIntervalImpl: () => {},
  });
  try {
    for (let i = 0; i < 8; i += 1) {
      rotate += 1;
      t += 5_000; // ticks 5 s apart — never a wake, and the fingerprint never actually moves
      assert.equal(watch.tick(), null);
    }
  } finally {
    watch.stop();
  }
  assert.deepEqual(seen, [], 'four resets in twenty minutes of AWDL rotation is what the link-local skip removes');
});

// ------------------------------------------------------------------------------------------------
// Dialer guards
// ------------------------------------------------------------------------------------------------

test('the dialer returns null for an unknown origin and for a target with no proven via', () => {
  const rows = [rowFor({ relayOrigins: [] })];
  const handle = installPath({ rows, isOriginProven: () => false });
  assert.equal(handle.dialer('https://198.51.100.99:3466', {}), null, 'no row for this origin');
  assert.equal(handle.dialer(ORIGIN, {}), null, 'a target with no proven via races nothing');
});

test('a throwing rows() or proof reader never breaks the dial', () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const handle = installPath({ rows, isOriginProven: () => { throw new Error('proof reader down'); } });
  assert.equal(handle.dialer(ORIGIN, {}), null);
  const throwing = installPath({ rows: () => { throw new Error('registry down'); } });
  assert.equal(throwing.dialer(ORIGIN, {}), null);
});

test('an aborted caller signal reaches the tunnel dial and settles the dial once', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  installPath({ rows });
  const controller = new AbortController();
  const dialOptions = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pending = dial(dialOptions.createConnection, { signal: controller.signal });
  controller.abort(Object.assign(new Error('caller deadline'), { code: 'machine_connect_deadline' }));
  clock.advance(300);
  await tick();
  assert.equal(tunnels.length, 1, 'the attempt still starts — then it is aborted, never hung');
  assert.equal(tunnels[0].terminated, true, 'the aborted upgrade socket is terminated');
  sockets[0].destroy(Object.assign(new Error('machine_connect_deadline'), { code: 'machine_connect_deadline' }));
  const { error, counter } = await pending;
  assert.equal(counter.calls, 1);
  assert.equal(error.code, 'machine_connect_deadline');
});

// ------------------------------------------------------------------------------------------------
// lib/peer-path-boot.js — the ONE composition point, and its SYNC origin-proof cache
// ------------------------------------------------------------------------------------------------

test('the origin-proof cache is a SYNC read whose proof runs off the dial path (60 s TTL)', async () => {
  let probes = 0;
  let stamp = 1000;
  const deps = {
    learnIdentity: async () => { probes += 1; return { ok: true }; },
    now: () => stamp,
  };
  assert.equal(peerPathBoot._isOriginProven('https://b.r.memda.sh', TARGET, deps), false, 'no verdict yet — never a wait');
  peerPathBoot._isOriginProven('https://b.r.memda.sh', TARGET, deps);
  peerPathBoot._isOriginProven('https://b.r.memda.sh', TARGET, deps);
  assert.equal(probes, 0, 'the proof is queued OFF the dial path — this dial, and the two repeats, never wait on it');
  await tick();
  assert.equal(probes, 1, 'exactly one probe per key: the repeats while it was in flight did not re-kick it');
  assert.equal(peerPathBoot._isOriginProven('https://b.r.memda.sh', TARGET, deps), true, 'the landed verdict is served synchronously');
  assert.equal(probes, 1, 'and not re-probed inside the TTL');
  stamp += peerPathBoot.ORIGIN_PROOF_TTL_MS + 1;
  assert.equal(peerPathBoot._isOriginProven('https://b.r.memda.sh', TARGET, deps), true, 'the stale verdict still answers this dial');
  await tick();
  assert.equal(probes, 2, 'and a fresh probe was fired for the next one');
  // A proof that never lands leaves no verdict — and never throws into a dial.
  let failing = 0;
  const bad = { learnIdentity: async () => { failing += 1; throw new Error('probe down'); }, now: () => 5000 };
  assert.equal(peerPathBoot._isOriginProven('https://x.r.memda.sh', 'ctm-x', bad), false);
  await tick();
  assert.equal(failing, 1);
  assert.equal(peerPathBoot._isOriginProven('https://x.r.memda.sh', 'ctm-x', bad), false);
});

// ------------------------------------------------------------------------------------------------
// A FAILED proof must not hold the
// tunnel shut for the whole pass window — off-LAN, every dial in those 60 s rides the dead LAN
// (~10 s `machine_tls_handshake_timeout` each) and Box A reads unreachable. SYNTHETIC origins only.
// ------------------------------------------------------------------------------------------------

const BOOT_ORIGIN = 'https://relay-a.6.example.test';
const BOOT_ORIGIN_B = 'https://relay-b.6.example.test';
const BOOT_ORIGIN_C = 'https://relay-c.6.example.test';
/** Let every microtask of a proof chain (learnIdentity → _verdictFor → _storeProvenIdentity) drain. */
const settleProof = async () => { await tick(); await tick(); };

test('a failed proof is re-fired 2 s later, never 60 s (the boot cache)', async () => {
  peerPathBoot._resetForTests();
  let probes = 0;
  let stamp = 1_000_000;
  const deps = {
    learnIdentity: async () => { probes += 1; return probes === 1 ? { ok: false, code: 'probe_failed' } : { ok: true, code: 'ok' }; },
    now: () => stamp,
  };
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), false, 'no verdict yet — never a wait');
  await settleProof();
  assert.equal(probes, 1, 'the first proof ran and FAILED');
  stamp += 1_999;
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), false, 'inside the 2 s window the failure still answers this dial');
  assert.equal(probes, 1, 'and nothing re-probed');
  stamp += 1; // exactly 2 000 ms after the failure landed
  peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps);
  await settleProof();
  assert.equal(probes, 2, 'the failure expired at 2 s, so the very next dial re-probes');
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), true, 'the second proof PASSED and is now served synchronously');
});

test('consecutive failures hold 2,4,8,16,32,60,60 s; a pass resets the count (the boot cache)', async () => {
  peerPathBoot._resetForTests();
  let probes = 0;
  let stamp = 500_000;
  const failProof = async () => { probes += 1; return { ok: false, code: 'probe_failed' }; };
  const deps = { learnIdentity: failProof, now: () => stamp };
  const holds = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
  peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps);
  await settleProof();
  assert.equal(probes, 1, 'failure #1 landed');
  for (let n = 0; n < holds.length; n += 1) {
    stamp += holds[n] - 1;
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), false, `failure #${n + 1} still holds at ${holds[n] - 1} ms`);
    assert.equal(probes, n + 1, 'no re-probe inside the hold');
    stamp += 1;
    peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps);
    await settleProof();
    assert.equal(probes, n + 2, `failure #${n + 1} expired at ${holds[n]} ms ⇒ re-probed`);
  }
  // A PASS holds the full window and resets the escalation.
  let passProbes = 0;
  deps.learnIdentity = async () => { probes += 1; passProbes += 1; return { ok: true, code: 'ok' }; };
  stamp += 60_000;
  peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps);
  await settleProof();
  assert.equal(passProbes, 1, 'the pass landed');
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), true, 'a pass is served');
  stamp += 59_999;
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), true, 'the pass holds the FULL 60 s window');
  assert.equal(passProbes, 1, 'no re-probe inside the pass window');
  // The count is back to zero: the next failure holds only 2 s. After a pass only a DEFINITIVE
  // failure leaves the key unproven (an indeterminate one is served stale), so this one is a 404.
  stamp += 1;
  deps.learnIdentity = async () => { probes += 1; return { ok: false, code: 'http_404' }; };
  peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps);
  await settleProof();
  assert.equal(probes, holds.length + 3, 'the pass expiry re-probed');
  stamp += 1_999;
  assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps), false, 'the post-pass failure holds only 2 s (count reset)');
  assert.equal(probes, holds.length + 3, 'no re-probe yet');
});

test('a path-reset forgets failures in BOTH caches; a pass stays cached; stop() unsubscribes', async () => {
  peerPathBoot._resetForTests();
  verifiedOriginIdentity._resetForTests();
  let probes = 0;
  let stamp = 900_000;
  const rows = [rowFor({ relayOrigins: [BOOT_ORIGIN] })];
  // The REAL helper, with an injected verifier: one call proves BOTH caches (the boot cache gates the
  // probe, the helper's own verdict cache gates whether the verifier is reached at all).
  const verifyOriginIdentity = async (origin) => { probes += 1; return origin === BOOT_ORIGIN_B ? { ok: true, code: 'ok' } : { ok: false, code: 'probe_failed' }; };
  const proofDeps = {
    learnIdentity: verifiedOriginIdentity.learnIdentityFromVerifiedOrigin,
    verifyOriginIdentity,
    now: () => stamp,
  };
  const handle = peerPathBoot.installPeerPath({}, {
    rows: () => rows,
    coordinatorId: '',
    selfInstanceId: () => 'ctm-self-1',
    learnIdentity: verifiedOriginIdentity.learnIdentityFromVerifiedOrigin,
    verifyOriginIdentity,
    links: false,
    linkWatch: { stop() {} },
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ destroy() {} }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  try {
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, proofDeps), false, 'no verdict yet');
    await settleProof();
    assert.equal(probes, 1, 'the proof ran and failed');
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, proofDeps), false, 'the failure is cached');
    assert.equal(probes, 1, 'inside the failure hold nothing re-probes');
    // A NETWORK CHANGE (lib/peer-path.js `reset()` on wake / interface change) forgets the failure.
    peerPath.reset('network_change');
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, proofDeps), false, 'still unproven — but the very next dial re-probes');
    await settleProof();
    assert.equal(probes, 2, 'BOTH caches were cleared: the re-probe reached the injected verifier');
    // A PASSING key is NOT forgotten.
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN_B, TARGET, proofDeps), false, 'no verdict yet for the passing key');
    await settleProof();
    assert.equal(probes, 3, 'the passing proof ran');
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN_B, TARGET, proofDeps), true, 'it passed');
    peerPath.reset('network_change');
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN_B, TARGET, proofDeps), true, 'a pass survives the reset');
    assert.equal(probes, 3, 'and is never re-probed by it');
    // stop() releases the subscription.
    handle.stop();
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN_C, TARGET, proofDeps), false, 'a third key starts unproven');
    await settleProof();
    const afterStop = probes;
    peerPath.reset('network_change');
    assert.equal(peerPathBoot._isOriginProven(BOOT_ORIGIN_C, TARGET, proofDeps), false, 'the failure still answers this dial');
    assert.equal(probes, afterStop, 'the released subscription no longer forgets anything');
  } finally {
    handle.stop();
  }
});

test('the proof line prints once per verdict CHANGE — first failure, then recovery', async () => {
  peerPathBoot._resetForTests();
  let probes = 0;
  let stamp = 7_000_000;
  const deps = {
    learnIdentity: async () => { probes += 1; return probes < 3 ? { ok: false, code: 'probe_failed' } : { ok: true, code: 'ok' }; },
    now: () => stamp,
  };
  const realLog = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps); // proof #1 FAILS ⇒ first verdict ⇒ ONE line
    await settleProof();
    assert.equal(probes, 1);
    const afterFirst = lines.filter((line) => line.startsWith('[peer-path] proof '));
    assert.deepEqual(afterFirst, [`[peer-path] proof id=${TARGET} origin=${BOOT_ORIGIN} ok=0 code=probe_failed retryMs=2000`]);
    // A REPEAT failure with the same `ok` prints NOTHING.
    stamp += 2_000;
    peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps); // proof #2 fails
    await settleProof();
    assert.equal(probes, 2);
    assert.equal(lines.filter((line) => line.startsWith('[peer-path] proof ')).length, 1, 'a repeat failure is silent');
    // RECOVERY (ok flips to 1) prints exactly one more line.
    stamp += 4_000;
    peerPathBoot._isOriginProven(BOOT_ORIGIN, TARGET, deps); // proof #3 passes
    await settleProof();
    assert.equal(probes, 3);
    const proofLines = lines.filter((line) => line.startsWith('[peer-path] proof '));
    assert.deepEqual(proofLines, [
      `[peer-path] proof id=${TARGET} origin=${BOOT_ORIGIN} ok=0 code=probe_failed retryMs=2000`,
      `[peer-path] proof id=${TARGET} origin=${BOOT_ORIGIN} ok=1 code=ok retryMs=60000`,
    ]);
    for (const line of proofLines) {
      assert.match(line, /^\[peer-path\] proof id=\S+ origin=https:\/\/[^/\s]+ ok=[01] code=\S+ retryMs=\d+$/,
        `origin only — never a path, query or credential: ${line}`);
    }
  } finally {
    console.log = realLog;
  }
});

test('installPeerPath skips an unproven via, then races it once the proof has landed', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  let probes = 0;
  const handle = peerPathBoot.installPeerPath({}, {
    rows: () => rows,
    coordinatorId: 'ctm-box-a',
    selfInstanceId: () => 'ctm-self-1',
    signRequest: () => ({ 'signature-input': 'sig1=()' }),
    learnIdentity: async () => { probes += 1; return { ok: true }; },
    linkWatch: { stop() {} },
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ destroy() {} }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(typeof handle.dialer, 'function');
  // Dial 1: the origin is not proven yet ⇒ the via is SKIPPED and the dial is today's single pinned one.
  const first = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pendingFirst = dial(first.createConnection);
  sockets[0].cert = { fingerprint256: fingerprintOf(PIN) };
  sockets[0].emit('secureConnect');
  const firstResult = await pendingFirst;
  assert.equal(firstResult.error, null);
  assert.equal(tunnels.length, 0, 'an unproven origin is never dialled');
  assert.equal(probes, 1, '...but the proof was kicked off the dial path');
  await tick();
  // Dial 2: the verdict landed, so the very same dial now races the tunnel.
  const second = peerTransport.pinnedDialOptions(LAN_URL, rows[0], { isLanHost: () => true, remainingMs: 3000 });
  const pendingSecond = dial(second.createConnection);
  clock.advance(300);
  await tick();
  assert.equal(tunnels.length, 1, 'a proven via starts the tunnel at HEAD_START_MS');
  // sockets[1] is dial 2's DIRECT attempt (black-holed — it never handshakes); sockets[2] is the tunnel
  // attempt's inner pinned handshake, which is the one that wins.
  pinSocket(2).emit('secureConnect');
  const secondResult = await pendingSecond;
  assert.equal(secondResult.error, null);
  assert.equal(sockets[1].destroyed, true, 'the losing direct attempt is destroyed on the tunnel win');
  assert.deepEqual(peerPath.status().map((e) => e.path), ['via:ctm-b-1']);
  assert.equal(probes, 1, 'a cached proof is not re-fetched');
});

test('installPeerPath derives its readers from the boot state, and never throws on a broken one', () => {
  const rows = [rowFor({ relayOrigins: [] })];
  const S = {
    dbModule: { listMachineRows: () => rows },
    populationConfiguration: { currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: ['ctm-box-a'] } }) },
    populationSelfInstanceId: () => 'ctm-self-1',
  };
  const handle = peerPathBoot.installPeerPath(S, { linkWatch: { stop() {} } });
  assert.equal(typeof handle.dialer, 'function');
  assert.equal(handle.dialer('https://198.51.100.99:3466', {}), null, 'an origin no row owns dials direct');
  // A boot state that throws everywhere (an early/copied DB) is still a safe install.
  const broken = { dbModule: { listMachineRows: () => { throw new Error('db down'); } }, populationConfiguration: { currentPopulationConfiguration: () => { throw new Error('no config'); } }, populationSelfInstanceId: () => { throw new Error('no id'); } };
  const brokenHandle = peerPathBoot.installPeerPath(broken, { linkWatch: { stop() {} } });
  assert.equal(brokenHandle.dialer(ORIGIN, {}), null);
});

// ------------------------------------------------------------------------------------------------
// Re-promotion to the LAN: the slow sweep, its direct-only probe, and its event
// ------------------------------------------------------------------------------------------------

/** The fake intervals `install()` asks for, so a test drives the sweep by hand (never a real clock). */
function fakeIntervals() {
  const state = { sweep: null, ms: 0, unrefs: 0, cleared: 0 };
  return {
    state,
    setInterval(fn, ms) {
      state.sweep = fn;
      state.ms = ms;
      return { unref() { state.unrefs += 1; } };
    },
    clearInterval() { state.cleared += 1; },
  };
}

test('the re-promotion constants are the documented ones (one 60 s sweep, a 3 s probe budget)', () => {
  assert.equal(peerPath.PROMOTE_INTERVAL_MS, 60_000);
  assert.equal(peerPath.PROMOTE_PROBE_BUDGET_MS, 3_000);
});

test('the sweep promotes a remembered tunnel back to direct once the LAN answers', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  const probes = [];
  const handle = installPath({
    rows,
    extra: {
      probeDirect: (origin, row, opts) => { probes.push({ origin, row, opts }); return Promise.resolve(true); },
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
    },
  });
  const events = [];
  const off = peerPath.onChange((event, payload) => events.push([event, payload]));
  try {
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    assert.equal(peerPath.remembersTunnel(ORIGIN), true);
    assert.equal(intervals.state.ms, peerPath.PROMOTE_INTERVAL_MS, 'the sweep is wired at PROMOTE_INTERVAL_MS');
    assert.equal(intervals.state.unrefs, 1, 'the slow sweep is unref\'d — it never holds the process open');

    intervals.state.sweep();
    await tick();

    assert.equal(probes.length, 1, 'one probe, for the one origin on a tunnel');
    assert.equal(probes[0].origin, ORIGIN);
    assert.equal(probes[0].row.instanceId, TARGET, 'the probe is handed the row that owns the origin');
    assert.equal(probes[0].opts.budgetMs, peerPath.PROMOTE_PROBE_BUDGET_MS, '…with the bounded probe budget');
    assert.deepEqual(peerPath.status().map((e) => [e.origin, e.path, e.reason]), [[ORIGIN, 'direct', 'promoted']]);
    assert.equal(peerPath.remembersTunnel(ORIGIN), false, 'the LAN path is remembered again');
    const promoted = events.filter(([event, payload]) => event === 'path-changed' && payload.reason === 'promoted');
    assert.equal(promoted.length, 1, 'exactly one change event — the lane lib/peer-path-links.js reacts to');
    assert.equal(promoted[0][1].origin, ORIGIN);
    assert.equal(promoted[0][1].targetId, TARGET, 'the event names the machine whose link must be recycled');
  } finally {
    off();
    handle.stop();
  }
});

test('a probe that fails leaves the tunnel in place, and a direct origin is never probed', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  let calls = 0;
  installPath({
    rows,
    extra: {
      probeDirect: () => { calls += 1; return Promise.resolve(false); },
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
    },
  });
  peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
  peerPath.recordWin('https://198.51.100.8:3466', 'direct', 'direct');

  intervals.state.sweep();
  await tick();
  intervals.state.sweep();
  await tick();

  assert.equal(calls, 2, 'only the tunnel path is re-tested twice — a direct path is never probed');
  assert.deepEqual(peerPath.status().map((e) => [e.path, e.reason]),
    [['direct', 'direct'], [`via:${TARGET}`, 'tunnel']], 'the un-promoted origin still rides its tunnel');
  assert.equal(peerPath.remembersTunnel(ORIGIN), true);
});

test('the sweep\'s probe dials DIRECT-only — the tunnel dialer yields no plan while a probe is in flight', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  let handle = null;
  let duringProbe = 'unset';
  const settle = {};
  handle = installPath({
    rows,
    extra: {
      probeDirect: (origin) => {
        // Sampled INSIDE the probe's window: this is the dial the probe's own fetch would consult.
        duringProbe = handle.dialer(origin, {});
        return new Promise((resolve) => { settle.resolve = resolve; });
      },
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
    },
  });
  peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');

  intervals.state.sweep();
  await tick();
  assert.equal(duringProbe, null, 'a probing origin gets NO tunnel plan — the probe can never win through the tunnel it tests');
  assert.deepEqual(peerPath.status().map((e) => e.path), [`via:${TARGET}`], 'nothing is promoted until the probe answers');

  settle.resolve(true);
  await tick();
  assert.deepEqual(peerPath.status().map((e) => e.path), ['direct'], '...and a probe win flips the remembered path to direct');
  assert.notEqual(handle.dialer(ORIGIN, {}), null, 'the direct-only window closes with the probe');
  handle.stop();
});

test('an origin-less probe is false and dials nothing, never a throw', async () => {
  assert.equal(await peerPath._defaultProbeDirect('', rowFor(), {}), false);
  assert.equal(await peerPath._defaultProbeDirect(null, rowFor(), {}), false);
  assert.equal(await peerPath._defaultProbeDirect(undefined, rowFor(), { budgetMs: 0 }), false);
  assert.equal(sockets.length, 0, 'a probe without an origin dials nothing');
});

// ------------------------------------------------------------------------------------------------
// The re-promotion probe must validate the LAN PATH, never a pooled keep-alive socket.
//
// The flap: the transport pools one keep-alive agent per (origin, pin)
// (lib/peer-transport.js:919) and its FREE socket may be a TUNNEL socket. A probe that rides it is
// answered at once — while the LAN address is a black hole — so the sweep promotes a path that
// never crossed the LAN. `init.reuse === false` is the ONE switch that keeps the probe unpooled
// (lib/peer-transport.js `_pinnedFetch`), so `_defaultProbeDirect` must pass it.
// ------------------------------------------------------------------------------------------------

test('a probe whose request would ride a pooled tunnel socket does NOT promote — the LAN dial is a black hole', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  const realPeerFetch = peerTransport.peerFetch;
  const seen = [];
  // The pool holds a FREE keep-alive socket for ORIGIN and that socket is a TUNNEL socket: a request
  // that rides it is answered at once. A FRESH, unpooled LAN dial is a black hole — it never connects
  // inside the budget. Only a request with `init.reuse === false` reaches the black hole.
  peerTransport.peerFetch = (url, init) => {
    seen.push({ url, reuse: init && init.reuse, purpose: init && init.purpose });
    if (init && init.reuse === false) {
      return Promise.reject(Object.assign(new Error('machine_connect_deadline'), { code: 'machine_connect_deadline' }));
    }
    return Promise.resolve({ status: 200 }); // the pooled TUNNEL socket answered; no LAN connection was made
  };
  const handle = installPath({ rows, extra: { setInterval: intervals.setInterval, clearInterval: intervals.clearInterval } });
  try {
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    intervals.state.sweep();
    await tick();

    assert.deepEqual(peerPath.status().map((e) => [e.origin, e.path, e.reason]),
      [[ORIGIN, `via:${TARGET}`, 'tunnel']],
      'a probe answered by a pooled socket is NOT evidence the LAN is back — the tunnel stays');
    assert.equal(peerPath.remembersTunnel(ORIGIN), true, 'and the tunnel is still remembered');
    assert.equal(seen.length, 1, 'one probe, for the one origin remembered on a tunnel');
    assert.equal(seen[0].reuse, false, 'the probe asks for a fresh, UNPOOLED connection');
    assert.equal(seen[0].purpose, 'peer-path:promote-probe', 'and tags its purpose for the [peer-request] line');
  } finally {
    peerTransport.peerFetch = realPeerFetch;
    handle.stop();
  }
});

test('with the real probe, a LAN that really answers still promotes the tunnel back to direct', async () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  const realPeerFetch = peerTransport.peerFetch;
  const seen = [];
  peerTransport.peerFetch = (url, init) => {
    seen.push({ url, reuse: init && init.reuse, purpose: init && init.purpose });
    return Promise.resolve({ status: 200 }); // the unpooled direct dial really reached the LAN
  };
  const handle = installPath({ rows, extra: { setInterval: intervals.setInterval, clearInterval: intervals.clearInterval } });
  try {
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    intervals.state.sweep();
    await tick();
    assert.equal(seen[0].reuse, false, 'still the unpooled probe');
    assert.deepEqual(peerPath.status().map((e) => [e.path, e.reason]), [['direct', 'promoted']],
      'an unpooled direct dial that answered promotes the origin to the LAN');
  } finally {
    peerTransport.peerFetch = realPeerFetch;
    handle.stop();
  }
});

// ------------------------------------------------------------------------------------------------
// A path change flushes that origin's keep-alive pool
// ------------------------------------------------------------------------------------------------

test('a `path-changed` (promotion OR demotion) empties that origin\'s keep-alive agents; stop() unsubscribes', () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  const OTHER = 'https://198.51.100.44:3466';
  const pin = { fingerprint: PIN, spki: '' };
  // A pooled agent is created by `pinnedKeepAliveAgent` alone — no dial, no socket.
  const fakeDial = { createConnection: (options, cb) => cb(null, new FakeSocket(options)) };
  const handle = installPath({ rows, extra: { setInterval: intervals.setInterval, clearInterval: intervals.clearInterval } });
  try {
    peerTransport.pinnedKeepAliveAgent(ORIGIN, pin, fakeDial);
    peerTransport.pinnedKeepAliveAgent(OTHER, pin, fakeDial);
    assert.ok(peerTransport._keepAliveAgentForTests(ORIGIN, pin), 'fixture: ORIGIN has a pooled agent');
    assert.ok(peerTransport._keepAliveAgentForTests(OTHER, pin), 'fixture: OTHER has a pooled agent');

    peerPath.recordWin(ORIGIN, 'direct', 'direct');
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel'); // DEMOTION → path-changed
    assert.equal(peerTransport._keepAliveAgentForTests(ORIGIN, pin), null, 'the demoted origin\'s agents are gone');
    assert.ok(peerTransport._keepAliveAgentForTests(OTHER, pin), 'another origin\'s agents are untouched');

    peerTransport.pinnedKeepAliveAgent(ORIGIN, pin, fakeDial);
    peerPath.recordWin(ORIGIN, 'direct', 'promoted'); // PROMOTION → path-changed
    assert.equal(peerTransport._keepAliveAgentForTests(ORIGIN, pin), null, 'the promoted origin\'s agents are gone too');

    peerTransport.pinnedKeepAliveAgent(ORIGIN, pin, fakeDial);
    handle.stop();
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    assert.ok(peerTransport._keepAliveAgentForTests(ORIGIN, pin), 'after stop() a path change leaves the pool alone');
  } finally {
    peerTransport._resetKeepAliveForTests();
  }
});

test('install() subscribes exactly once — two installs drop the origin\'s pool once per path change', () => {
  const rows = [rowFor({ relayOrigins: ['https://b.r.memda.sh'] })];
  const intervals = fakeIntervals();
  const pin = { fingerprint: PIN, spki: '' };
  const fakeDial = { createConnection: (options, cb) => cb(null, new FakeSocket(options)) };
  const drops = [];
  const realDrop = peerTransport.dropKeepAliveAgentsForOrigin;
  peerTransport.dropKeepAliveAgentsForOrigin = (origin) => { drops.push(origin); return realDrop.call(peerTransport, origin); };
  let first = null;
  try {
    first = peerPath.install({
      rowForOrigin: peerTransport.rowForOrigin,
      rows: () => rows,
      coordinatorId: '',
      isOriginProven: () => true,
      linkWatch: { stop() {} },
      WebSocketImpl: FakeWebSocket,
      createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
    });
    peerPath.install({
      rowForOrigin: peerTransport.rowForOrigin,
      rows: () => rows,
      coordinatorId: '',
      isOriginProven: () => true,
      linkWatch: { stop() {} },
      WebSocketImpl: FakeWebSocket,
      createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
    });
    peerTransport.pinnedKeepAliveAgent(ORIGIN, pin, fakeDial);
    peerPath.recordWin(ORIGIN, 'direct', 'direct');
    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    assert.equal(drops.length, 1, 'ONE subscriber, however many installs — the pool is flushed once per change');
    assert.equal(peerTransport._keepAliveAgentForTests(ORIGIN, pin), null, 'and the origin\'s agents are gone');
  } finally {
    peerTransport.dropKeepAliveAgentsForOrigin = realDrop;
    peerTransport._resetKeepAliveForTests();
    if (first) first.stop();
  }
});

// ------------------------------------------------------------------------------------------------
// The path is VISIBLE: `paths`/`tunnels` on the box status
// ------------------------------------------------------------------------------------------------

test('the status carries `paths` while a path is remembered, and omits both fields when empty', async () => {
  const rows = [rowFor({ relayOrigins: [] })];
  const intervals = fakeIntervals();
  const handle = installPath({ rows, extra: { setInterval: intervals.setInterval, clearInterval: intervals.clearInterval } });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-path-status-'));
  try {
    box._resetForTests();
    box.configure({ dataDir, now: () => Date.now(), peerDirectEnabled: () => false, peerStatus: () => [] });
    peerTunnel._resetForTests();

    const empty = await box.status();
    assert.equal('paths' in empty, false, 'no remembered path ⇒ no key at all (additive: exact-body readers see what they always did)');
    assert.equal('tunnels' in empty, false, 'no open tunnel ⇒ no key at all');
    assert.deepEqual(peerTunnel.tunnelStatus(), { open: 0, byCaller: {} }, 'the census of an idle box');

    peerPath.recordWin(ORIGIN, `via:${TARGET}`, 'tunnel');
    const out = await box.status();
    assert.deepEqual(out.paths, peerPath.status(), 'the status carries the whole path table');
    assert.deepEqual(out.paths.map((entry) => [entry.origin, entry.targetId, entry.path, entry.reason]),
      [[ORIGIN, TARGET, `via:${TARGET}`, 'tunnel']]);
    assert.equal('tunnels' in out, false, 'zero open tunnels reads as ABSENT, never as {open:0}');
  } finally {
    box._resetForTests();
    handle.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
