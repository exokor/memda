'use strict';

// @test-inputs: ../lib/peer-traffic-accounting.js ../lib/peer-transport.js ../lib/peer-transport/parts/01-note-socket.js ../lib/peer-tunnel.js ../lib/plugin-ingress.js ../lib/transport-security.js ../lib/lan-listener.js ../lib/lan-tls.js ../server/init/08.js

// The WIRING of the persisted per-peer × stream × direction byte ledger
// (lib/peer-traffic-accounting.js) into the three production byte sites:
//
//   A forwarded HTTP dial (lib/peer-transport `_pinnedFetch`) notes bytesIn/bytesOut under
//          `stream = the dial purpose`, with the SAME byte counts its `[peer-request]` line reports.
//   A peer tunnel close (lib/peer-tunnel `countBytes`) notes its bidirectional total under
//          `stream = 'tunnel'`, peerId = the signing caller.
//   An accepted relay-ingress socket (lib/plugin-ingress) notes `bytesRead`/`bytesWritten`
//          under `stream = 'ingress:<class>'`, peerId = the presented (or anonymous) peer.
//
// Every test installs a PRIVATE ledger through `_setPeerTrafficLedgerForTests`, so nothing here
// writes the real `<dataDir>/peer-traffic-ledger.json` and no timer is armed. Every peer id, host,
// port and path below is SYNTHETIC. Tier: unit — the one real listener binds loopback on an
// OS-assigned port and is stopped in `after`.

const { describe, test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Duplex } = require('node:stream');

const accounting = require('../lib/peer-traffic-accounting');
const peerTransport = require('../lib/peer-transport');
const peerTunnel = require('../lib/peer-tunnel');
const {
  attachIngressListener,
  configureIngressRequestClassify,
  resetIngressAdmissionForTests,
} = require('../lib/plugin-ingress');
const { classifyTunnelRequest } = require('../lib/transport-security');

// Synthetic fixed instants — never a real clock value.
const T0 = Date.UTC(2026, 0, 5, 7, 0, 0);
// The RFC 9421 Content-Digest of an EMPTY body (the tunnel upgrade carries no body).
const EMPTY_DIGEST = 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:';

const silent = { info() {}, warn() {}, error() {}, log() {} };
const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
// This fixture's listener answers on loopback, so the transport is told loopback IS the private LAN
// host under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

/** A private ledger with no file and no timer; the wiring's module-level `noteBytes` uses it. */
function privateLedger() {
  const ledger = accounting.createPeerTrafficLedger({ filePath: null, setIntervalFn: () => null, clearIntervalFn: () => {} });
  accounting._setPeerTrafficLedgerForTests(ledger);
  return ledger;
}

function rowsOf(ledger, by = ['peerId', 'stream', 'direction']) {
  return ledger.rollup({ by }).map((row) => ({ peerId: row.peerId, stream: row.stream, direction: row.direction, bytes: row.bytes }));
}

afterEach(() => {
  accounting._resetPeerTrafficLedgerForTests();
  peerTransport._setPeerRequestLogForTests(null);
  resetIngressAdmissionForTests();
  // The seam server/init/03.js installs at boot; dropped again so no other file's test sees it.
  configureIngressRequestClassify(null);
});

// ================================================================================================
// A forwarded HTTP dial notes the bytes its [peer-request] line reports
// ================================================================================================

describe('an HTTP dial notes its bytes under the dial purpose', () => {
  const dirs = [];
  const handles = [];
  let leaf = null;

  before(async () => {
    const lanTls = require('../lib/lan-tls');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ledger-wire-'));
    fs.chmodSync(dir, 0o700);
    dirs.push(dir);
    const material = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_TEN], hostname: 'synthetic-box' });
    leaf = { dir, fingerprint: material.fingerprint };
  });

  after(async () => {
    for (const handle of handles.splice(0)) await handle.stop();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function startServer() {
    const lanListener = require('../lib/lan-listener');
    const handle = await lanListener.startLanListeners({
      dataDir: leaf.dir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: { en0: [{ address: LAN_TEN, netmask: ip(255, 255, 255, 0), family: 'IPv4', internal: false }] },
      handler: (req, res) => {
        req.resume();
        req.on('end', () => {
          const body = JSON.stringify({ ok: true });
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
          res.end(body);
        });
      },
      hasPool: () => true,
      logger: silent,
    });
    handles.push(handle);
    const row = handle.listeners[0];
    assert.ok(row && row.port > 0, 'fixture: the listener bound an OS-assigned port');
    return `https://${LOOPBACK}:${row.port}`;
  }

  test('bytesIn equals the [peer-request] line\'s bytesIn, keyed by peerId and purpose', async () => {
    const ledger = privateLedger();
    const lines = [];
    peerTransport._setPeerRequestLogForTests((line) => lines.push(line));
    const origin = await startServer();
    const row = { instanceId: 'box-a', lanTls: { fingerprint: leaf.fingerprint, urls: [origin] } };

    const res = await peerTransport.peerFetch(`${origin}/api/synthetic-path?q=1`,
      { method: 'GET', purpose: 'sync-manifest' }, { row, isLanHost: LAN_SEAM });
    await res.json();
    await new Promise((resolve) => setImmediate(resolve));

    const line = lines.filter((entry) => entry.startsWith('[peer-request]')).pop();
    assert.ok(line, 'the dial wrote its [peer-request] line');
    assert.match(line, / purpose=sync-manifest /);
    const lineBytesIn = Number(/bytesIn=(\d+)/.exec(line)[1]);
    assert.ok(lineBytesIn > 0, 'fixture: the response carried bytes');

    const rows = rowsOf(ledger).filter((row2) => row2.direction === 'in' && row2.stream === 'sync-manifest');
    assert.equal(rows.length, 1, 'exactly one in-row for the purpose');
    assert.equal(rows[0].peerId, 'box-a');
    assert.equal(rows[0].bytes, lineBytesIn, 'the ledger bytesIn is the line bytesIn, byte for byte');
  });
});

// ================================================================================================
// A peer tunnel close notes its total under stream 'tunnel'
// ================================================================================================

describe('a peer tunnel close records its bytes under stream "tunnel"', () => {
  // A Duplex is all lib/peer-tunnel's `pipeline(tcp, wsStream)` needs; the test drives 'connect',
  // 'data' and 'close' itself, so the byte total is exactly what it emits.
  function fakeDuplex() {
    return new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
  }

  const depsFor = (tcp, wsStream, ws, seen) => ({
    proofForRequest: () => ({ ok: true, keyid: 'ctm-box-a' }),
    selfInstanceId: 'ctm-self',
    lanListeners: () => [{ ip: LOOPBACK, port: 3466 }],
    netConnect: () => tcp,
    connectDeadlineMs: 1000,
    wss: { handleUpgrade: (_req, _socket, _head, cb) => cb(ws) },
    createWebSocketStream: () => wsStream,
    countBytes: (callerId, bytes) => {
      seen.push([callerId, bytes]);
      // The production binding is lib/peer-tunnel's `countBytes` -> the same call init/08.js installs.
      accounting.noteBytes({ peerId: callerId, stream: 'tunnel', direction: 'in', bytes });
    },
    logger: silent,
    now: () => T0,
  });

  test('a close after 4096 bytes records one tunnel/in row for the signing caller', () => {
    const ledger = privateLedger();
    const seen = [];
    const tcp = fakeDuplex();
    const wsStream = fakeDuplex();
    const ws = new EventEmitter();
    ws.ping = () => {};
    ws.terminate = () => {};
    ws.destroy = () => {};
    const socket = new EventEmitter();
    socket.end = () => {};
    socket.destroy = () => {};

    const req = { url: `${peerTunnel.TUNNEL_PATH}?target=ctm-self`, method: 'GET', headers: { 'content-digest': EMPTY_DIGEST } };
    try {
      assert.equal(peerTunnel.handleTunnelUpgrade(req, socket, Buffer.alloc(0), depsFor(tcp, wsStream, ws, seen)), true,
        'the tunnel route claims the upgrade');
      tcp.emit('connect');
      tcp.emit('data', Buffer.alloc(4096, 7));
      tcp.emit('close');
      assert.deepEqual(seen, [['ctm-box-a', 4096]], 'countBytes saw caller and byte total once');
      assert.deepEqual(rowsOf(ledger), [{ peerId: 'ctm-box-a', stream: 'tunnel', direction: 'in', bytes: 4096 }]);
    } finally {
      peerTunnel._resetForTests();
    }
  });

  test('the production boot wiring installs that same countBytes binding on both upgrade wrappers', () => {
    const init08 = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '08.js'), 'utf8');
    assert.match(init08, /stream: 'tunnel', direction: 'in'/, 'the binding notes tunnel/in');
    assert.match(init08, /countBytes: noteTunnelBytes/, 'both wrappers pass the binding (the primary and the LAN listener)');
  });
});

// ================================================================================================
// An accepted ingress socket records bytesRead/bytesWritten under 'ingress:<class>'
// ================================================================================================

describe('an ingress socket records its bytes under ingress:<class>', () => {
  const REACH_MARK = Symbol.for('ctm.ingress.reach');

  function fakeServer() {
    return new EventEmitter();
  }

  function fakeSocket() {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    return socket;
  }

  function attach(server) {
    // The boot seam (server/init/03.js) installs the real classifier; the test installs the SAME
    // reader so a request's class is decided exactly as production decides it.
    configureIngressRequestClassify(classifyTunnelRequest);
    attachIngressListener({ server, path: '/synthetic-data/ingress.sock' },
      { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
  }

  test('a plain request-class socket notes bytesRead (in) and bytesWritten (out) for the presented peer', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    // The reach-link mark makes classifyTunnelRequest() answer kind 'tunnel' with no plugin loaded.
    socket[REACH_MARK] = { linkId: 'synthetic-link' };
    socket.bytesRead = 1234;
    socket.bytesWritten = 567;
    server.emit('request', { socket, headers: { 'signature-input': 'sig1=("@method");created=1;keyid="ctm-box-b"' } });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'ctm-box-b', stream: 'ingress:ingress-other', direction: 'in', bytes: 1234 },
      { peerId: 'ctm-box-b', stream: 'ingress:ingress-other', direction: 'out', bytes: 567 },
    ]);
  });

  test('an upgrade on the socket is labelled ingress:viewer-ws, and an unsigned caller is relay:anonymous', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 88;
    socket.bytesWritten = 0;
    server.emit('upgrade', { headers: {} }, socket);
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'relay:anonymous', stream: 'ingress:viewer-ws', direction: 'in', bytes: 88 },
      { peerId: 'relay:anonymous', stream: 'ingress:viewer-ws', direction: 'out', bytes: 0 },
    ]);
  });

  test('a socket that never reported byte counters records zeros rather than NaN', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket(); // bytesRead / bytesWritten are simply absent
    attach(server);
    server.emit('connection', socket);
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'in', bytes: 0 },
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'out', bytes: 0 },
    ]);
  });

  test('a socket that served no labelled request still records under the ingress:local default', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 5;
    socket.bytesWritten = 6;
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'in', bytes: 5 },
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'out', bytes: 6 },
    ]);
  });
});
