'use strict';

// @test-inputs: ../lib/plugin-ingress.js ../lib/peer-traffic-accounting.js ../lib/auth-context.js ../server/init/03.js
//
// A relay-ingress span is labelled with the FEATURE that
// owns its route (`ingress:box-replica`, `ingress:memory-sync`, `ingress:viewer-ws`, else
// `ingress:ingress-other`) and its bytes are recorded `via:'relay'`.
//
// The fixture is a plain EventEmitter standing in for the http server, so no socket is bound and no
// port is touched; the ledger is PRIVATE (`_setPeerTrafficLedgerForTests`), so nothing writes the
// real data dir and no timer is armed. Every host, path, peer id and plugin id below is SYNTHETIC.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const accounting = require('../lib/peer-traffic-accounting');
const { createRelayBudget, _setRelayBudgetForTests } = require('../lib/relay-budget');
const {
  attachIngressListener, resetIngressAdmissionForTests, featureForIngressRoute,
  configureIngressClaimedPeerReader, _claimedPeerId,
} = require('../lib/plugin-ingress');
// The reader itself lives in the auth wall — the ONE module bin/header-identity-lint.js lets READ the
// self-declared header — so the label is asserted at its source as well as through the ingress span.
const { claimedPeerIdFromRequest } = require('../lib/auth-context');

const silent = { info() {}, warn() {}, error() {}, log() {} };
const REACH_MARK = Symbol.for('ctm.ingress.reach');

function privateLedger() {
  const ledger = accounting.createPeerTrafficLedger({ filePath: null, setIntervalFn: () => null, clearIntervalFn: () => {} });
  accounting._setPeerTrafficLedgerForTests(ledger);
  return ledger;
}

function rowsOf(ledger) {
  return ledger.rollup({ by: ['peerId', 'stream', 'direction', 'via'] })
    .map((row) => ({ peerId: row.peerId, stream: row.stream, direction: row.direction, via: row.via, bytes: row.bytes }));
}

function fakeServer() {
  return new EventEmitter();
}

function fakeSocket() {
  const socket = new EventEmitter();
  socket.destroy = () => {};
  socket[REACH_MARK] = { linkId: 'synthetic-link' };
  return socket;
}

function attach(server) {
  // The boot seam server/init/03.js installs (lib/auth-context.js `claimedPeerIdFromRequest`), so the
  // CLAIMED label is derived exactly as production derives it.
  configureIngressClaimedPeerReader(claimedPeerIdFromRequest);
  attachIngressListener({ server, path: '/synthetic-data/ingress.sock' },
    { pluginId: 'fixture-edge', listenerId: 'edge', dataDir: '/synthetic-data', logger: silent });
}

afterEach(() => {
  _setRelayBudgetForTests(null);
  accounting._resetPeerTrafficLedgerForTests();
  resetIngressAdmissionForTests();
  configureIngressClaimedPeerReader(null);
});

beforeEach(() => {
  // The RECEIVER guard is switched OFF here: these tests assert the LABELLING pass only, and a
  // refusal would answer (and stop) the emitted request. The guard's own behaviour is covered by
  // tests/relay-budget-enforcement.test.js.
  _setRelayBudgetForTests(createRelayBudget({ log: () => {}, enabled: () => false }));
});

describe('the ingress route table (plugin-ingress.js featureForIngressRoute)', () => {
  test('each named row resolves to its feature, class and relay policy', () => {
    assert.deepEqual(featureForIngressRoute('POST', '/api/pool/replica/v1/pages'),
      { feature: 'box-replica', class: 'bulk', relay: 'never' });
    assert.deepEqual(featureForIngressRoute('POST', '/api/pool/replica/v1/begin'),
      { feature: 'box-replica', class: 'bulk', relay: 'never' });
    assert.deepEqual(featureForIngressRoute('POST', '/api/sync/brain/v2/changes'),
      { feature: 'memory-sync', class: 'background', relay: 'budget' });
    assert.deepEqual(featureForIngressRoute('GET', '/api/sync/brain/v2/digest'),
      { feature: 'memory-sync', class: 'background', relay: 'budget' });
    assert.deepEqual(featureForIngressRoute('GET', '/socket', true),
      { feature: 'viewer-ws', class: 'interactive', relay: 'allow' });
  });

  test('the catch-all answers ingress-other, and a query string never changes the row', () => {
    assert.equal(featureForIngressRoute('GET', '/api/machine/manifest').feature, 'ingress-other');
    assert.equal(featureForIngressRoute('GET', '/api/sync/brain/v2/vector?table=synthetic').feature, 'memory-sync');
    assert.equal(featureForIngressRoute(undefined, undefined).feature, 'ingress-other');
    assert.equal(featureForIngressRoute('GET', true).feature, 'ingress-other');
  });

  test('names the join family: it is memory-join (bulk/never), never memory-sync', () => {
    assert.deepEqual(featureForIngressRoute('POST', '/api/sync/brain/v2/join/chunk'),
      { feature: 'memory-join', class: 'bulk', relay: 'never' });
    assert.equal(featureForIngressRoute('POST', '/api/memda/sync/v2/join/snapshot').feature, 'memory-join');
  });
});

describe('an ingress socket records its feature and via:relay', () => {
  test('POST /api/pool/replica/v1/pages records stream ingress:box-replica, via relay', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 4096;
    socket.bytesWritten = 128;
    server.emit('request', {
      socket,
      method: 'POST',
      url: '/api/pool/replica/v1/pages?peer=synthetic',
      headers: { 'signature-input': 'sig1=("@method");created=1;keyid="ctm-box-b"' },
    });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'ctm-box-b', stream: 'ingress:box-replica', direction: 'in', via: 'relay', bytes: 4096 },
      { peerId: 'ctm-box-b', stream: 'ingress:box-replica', direction: 'out', via: 'relay', bytes: 128 },
    ]);
  });

  test('a memory-sync route records ingress:memory-sync', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 10;
    server.emit('request', { socket, method: 'POST', url: '/api/sync/brain/v2/apply', headers: {} });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger).map((row) => row.stream), ['ingress:memory-sync', 'ingress:memory-sync']);
    assert.deepEqual(rowsOf(ledger).map((row) => row.via), ['relay', 'relay']);
  });

  test('an upgrade records ingress:viewer-ws (the old ingress:ws semantic, renamed)', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 88;
    server.emit('upgrade', { headers: {} }, socket);
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'relay:anonymous', stream: 'ingress:viewer-ws', direction: 'in', via: 'relay', bytes: 88 },
      { peerId: 'relay:anonymous', stream: 'ingress:viewer-ws', direction: 'out', via: 'relay', bytes: 0 },
    ]);
  });

  test('an unnamed route records ingress:ingress-other', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 7;
    server.emit('request', { socket, method: 'GET', url: '/api/machine/manifest', headers: {} });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger).map((row) => row.stream), ['ingress:ingress-other', 'ingress:ingress-other']);
  });

  test('only the FIRST request labels the socket: a later request on keep-alive changes nothing', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 1;
    server.emit('request', { socket, method: 'POST', url: '/api/pool/replica/v1/begin', headers: {} });
    server.emit('request', { socket, method: 'GET', url: '/api/machine/manifest', headers: {} });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger).map((row) => row.stream), ['ingress:box-replica', 'ingress:box-replica']);
  });

  test('a socket that never served a labelled request still records via relay under the local default', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 5;
    socket.bytesWritten = 6;
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'in', via: 'relay', bytes: 5 },
      { peerId: 'relay:anonymous', stream: 'ingress:local', direction: 'out', via: 'relay', bytes: 6 },
    ]);
  });
});

// ================================================================================================
// follow-up: a caller that presented no signature keyid is labelled by the CLAIMED peer it
// named in `x-ctm-sync-peer`; only when it names neither is the span `relay:anonymous`.
// ================================================================================================

describe('the x-ctm-sync-peer CLAIMED label', () => {
  test('the seam is inert until the boot reader is installed, and never throws', () => {
    configureIngressClaimedPeerReader(null);
    assert.equal(_claimedPeerId({ headers: { 'x-ctm-sync-peer': 'box-b' } }), '',
      'with no reader installed nothing is claimed — the boot seam is what turns the header into a label');
    configureIngressClaimedPeerReader('not-a-function');
    assert.equal(_claimedPeerId({ headers: { 'x-ctm-sync-peer': 'box-b' } }), '', 'a non-function reader is ignored');
    configureIngressClaimedPeerReader(() => { throw new Error('reader fault'); });
    assert.equal(_claimedPeerId({ headers: { 'x-ctm-sync-peer': 'box-b' } }), '',
      'a reader fault labels the span anonymous rather than breaking the request path');
    configureIngressClaimedPeerReader(claimedPeerIdFromRequest);
    assert.equal(_claimedPeerId({ headers: { 'x-ctm-sync-peer': 'box-b' } }), 'claimed:box-b',
      'the wall reader, installed as production installs it, derives the label');
    configureIngressClaimedPeerReader(() => null);
    assert.equal(_claimedPeerId({ headers: { 'x-ctm-sync-peer': 'box-b' } }), '', 'a null answer claims nothing');
  });

  test('the wall reader strips control characters, caps at 120 and never throws', () => {
    for (const req of [undefined, null, {}, { headers: {} }, { headers: null }, 42, 'box-b', []]) {
      assert.equal(claimedPeerIdFromRequest(req), '', `a non-request shape claims nothing: ${JSON.stringify(req)}`);
    }
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': '' } }), '');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': '   ' } }), '', 'whitespace alone claims nothing');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': 'box-b' } }), 'claimed:box-b');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': '  box-b  ' } }), 'claimed:box-b');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': 'bo\u0000x\u007f\u001f-b' } }), 'claimed:box-b',
      'a control character cannot forge or split a ledger key');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': '\u0000\u0007\r\n' } }), '',
      'a claim that is ONLY control characters is no claim at all');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': 'p'.repeat(200) } }), `claimed:${'p'.repeat(120)}`);
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': 1234 } }), 'claimed:1234',
      'a non-string claim stringifies rather than throwing');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': ['box-b', 'box-c'] } }), 'claimed:box-b,box-c',
      'a repeated header joins rather than throwing');
  });

  test('the sibling `x-ctm-peer-id` spelling the wall already trusts labels the same way', () => {
    // The wall reads both spellings through ONE reader (`peerIdFromRequest`), so the ledger label can
    // never disagree with the claim the wall records; a caller that used only the sibling spelling is
    // attributed to itself instead of falling to `relay:anonymous`.
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-peer-id': 'box-d' } }), 'claimed:box-d');
    assert.equal(claimedPeerIdFromRequest({ headers: { 'x-ctm-sync-peer': 'box-b', 'x-ctm-peer-id': 'box-c' } }),
      'claimed:box-b', 'the primary spelling wins, as peerIdFromRequest resolves it');
  });

  test('a presented signature keyid still WINS over the claimed header', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 11;
    server.emit('request', {
      socket,
      method: 'GET',
      url: '/api/machine/manifest',
      headers: { 'signature-input': 'sig1=("@method");created=1;keyid="ctm-box-b"', 'x-ctm-sync-peer': 'box-c' },
    });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger).map((row) => row.peerId), ['ctm-box-b', 'ctm-box-b']);
  });

  test('an unsigned caller that names a claimed peer is labelled claimed:<value>', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 12;
    socket.bytesWritten = 1;
    server.emit('request', { socket, method: 'GET', url: '/api/machine/manifest', headers: { 'x-ctm-sync-peer': 'box-c' } });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger), [
      { peerId: 'claimed:box-c', stream: 'ingress:ingress-other', direction: 'in', via: 'relay', bytes: 12 },
      { peerId: 'claimed:box-c', stream: 'ingress:ingress-other', direction: 'out', via: 'relay', bytes: 1 },
    ]);
  });

  test('the boot wiring installs the wall reader on the ingress seam', () => {
    const init03 = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '03.js'), 'utf8');
    assert.match(init03, /configureIngressClaimedPeerReader\(/, 'boot installs the CLAIMED-label seam');
    assert.match(init03, /claimedPeerIdFromRequest/, 'and the reader it installs is the auth wall\'s own');
  });

  test('a caller that names neither the keyid nor the claimed header is still relay:anonymous', () => {
    const ledger = privateLedger();
    const server = fakeServer();
    const socket = fakeSocket();
    attach(server);
    server.emit('connection', socket);
    socket.bytesRead = 13;
    server.emit('request', { socket, method: 'GET', url: '/api/machine/manifest', headers: { 'x-ctm-sync-peer': '\u0000\u0007' } });
    socket.emit('close');

    assert.deepEqual(rowsOf(ledger).map((row) => row.peerId), ['relay:anonymous', 'relay:anonymous']);
  });
});
