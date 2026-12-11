'use strict';

// @test-inputs: ../lib/api/machine-directory-pairing.js ../lib/peer-transport.js ../lib/machine-pairing.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/native-lead-tls.js ../lib/loopback-dial.js ../lib/peer-transport/

// PINNED
// FIRST CONTACT — the member side of pairing.
//
//   A private-LAN `https` candidate whose pin matches completes the identity probe AND the join;
//   The same candidate with a WRONG pin fails `machine_tls_pin_mismatch` and the peer's request
//          handler is never invoked;
//   The same candidate with NO pin fails `machine_tls_pin_missing` and the injected fetch/adapter
//          records ZERO connections;
//   A non-LAN candidate (tailnet, public, loopback) is dialled through the platform fetch;
//   Every dial carries an `AbortSignal.timeout` deadline — a black-holed candidate yields a typed
//          failure when the deadline fires, never a hang;
//   `upsertMachineRow` carries `lanTls = {fingerprint, urls:[boxUrl]}` ONLY for a pinned LAN
//          winner — a non-LAN winner writes NO `lanTls` block (never an empty one);
//   A dial order of [un-pinnable LAN url, working tailnet url] still succeeds on the SECOND
//          candidate — an old dialer's degradation is preserved for a new one.
//
// Tier: unit. The LAN branch is reached through the module's own TEST SEAM (`_deps.isLanHost`, the
// lib/peer-transport.js precedent) plus the LAN listener (`lib/lan-listener.js` `startLanListeners`,
// exactly as tests/peer-transport.test.js does) — the LIB owns the bind, the leaf and the port, so no
// `.listen(` appears here (tools/tier-placement-lint.js's rule). The real-server technique is modelled on
// tests/peer-transport.test.js's "a WRONG pin fails machine_tls_pin_mismatch and the request
// handler never runs": a real self-signed leaf and a request counter that must stay 0. Every byte stays
// on this host; the listener binds loopback with an OS-assigned port read back from `server.address()`
// and no private IPv4 literal is dialled (the seam makes loopback stand in for one).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pairingApi = require('../lib/api/machine-directory-pairing');
const machinePairing = require('../lib/machine-pairing');
const lanListener = require('../lib/lan-listener');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const TAILNET = ip(100, 64, 0, 7);
const PUBLIC = ip(203, 0, 113, 9);
const WILDCARD_MASK = ip(255, 255, 255, 0);

const HUB_ID = 'hub-1';
const BOX_ID = 'box-1';
const CODE = 'WDJBMJHT';
const WRONG_PIN = '0'.repeat(64);

// The TEST SEAM: this fixture's listener answers on loopback, so the module is told that loopback IS
// the private-LAN address under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pair-dial-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  pairingApi._resetForTests();
  for (const entry of running) {
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * A REAL TLS listener (lib/lan-listener.js) that answers the two pre-auth pairing routes. `state.requests`
 * counts the requests that actually reached the handler — the counter the pin-mismatch cases turn on.
 */
async function startPairFixture() {
  const state = { requests: 0, paths: [] };
  const entry = { handle: null };
  running.push(entry);
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => {
      state.requests += 1;
      state.paths.push(req.url);
      if (req.url === '/api/machine-pairing/identity') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, instanceId: BOX_ID, displayName: 'Box One' }));
        return;
      }
      if (req.url === '/api/machine-pairing/join') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, instanceId: BOX_ID, displayName: 'Box One', urls: [] }));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { state, port: row.port, fingerprint: row.fingerprint, spki: row.spki, origin: `https://${LOOPBACK}:${row.port}` };
}

/** A directory double — the pair flow needs buildJoinMembers + the announcement seam, nothing else. */
function fakeDirectory() {
  return {
    POPULATION_PROTOCOL: 1,
    MAX_JOIN_MEMBERS: 3,
    configure() {},
    buildJoinMembers({ newTarget }) {
      return {
        ok: true,
        complete: true,
        missingRoots: [],
        members: [{ instanceId: newTarget.instanceId, urls: newTarget.urls, displayName: '' }],
      };
    },
    directoryState(state, code) { return { state: state || 'ok', code: code || '' }; },
    async announceMembership() { return { state: 'ok', code: '' }; },
  };
}

/** A `ctmpair1:` string for `urls`, carrying `fingerprint` as `f` when it is a real pin. */
function pairingFor({ urls, fingerprint = '' }) {
  return machinePairing.encodePairingString({ instanceId: BOX_ID, displayName: 'Box One', urls, code: CODE, fingerprint });
}

/**
 * A configured `_deps` bag with everything the pair flow reads, plus the two spies the tests assert on:
 * `calls` (the platform fetch — must stay empty for a LAN dial) and `upserts` (the row the join writes).
 * `_resetForTests()` first, so a predicate or fetch injected by one case never leaks into the next.
 */
function makeHarness({ pairingString = '', fetchImpl = null, isLanHost = null } = {}) {
  const sent = [];
  const calls = [];
  const upserts = [];
  const rows = [];
  const platformFetch = (url, init) => {
    calls.push({ url, init });
    if (typeof fetchImpl === 'function') return fetchImpl(url, init);
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
  pairingApi._resetForTests();
  pairingApi.configure({
    db: {
      listMachineRows: () => rows,
      upsertMachineRow: async (row) => { upserts.push(row); return 1; },
    },
    registry: { noteRegistryChanged() {} },
    pool: {
      hasPool: () => true,
      isMember: () => true,
      members: () => [],
      ensurePool: async () => 'ctmpool1_test.token',
      bumpRoster: async () => 3,
      addMember: async () => {},
    },
    readJsonRequestBody: async () => ({ pairingString }),
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    fetchImpl: platformFetch,
    // The announcement's per-target credential: injected empty so the run never reaches for the real
    // peer-credential reader (which wants an initialized DB). The pair flow's own dials carry no header.
    peerHeadersFor: () => ({}),
    instanceId: () => HUB_ID,
    selfMember: () => ({ instanceId: HUB_ID, urls: ['http://127.0.0.1:3456'] }),
    directory: fakeDirectory(),
    ...(isLanHost ? { isLanHost } : {}),
  });
  return { sent, calls, upserts, rows };
}

/** A platform-fetch double that answers the probe and the join for one box url. */
function identityAndJoin(instanceId = BOX_ID) {
  return (url) => {
    if (url.endsWith('/api/machine-pairing/identity')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, instanceId, displayName: 'Box' }) });
    }
    if (url.endsWith('/api/machine-pairing/join')) {
      return Promise.resolve({ ok: true, status: 201, json: async () => ({ ok: true, instanceId, displayName: 'Box', urls: [] }) });
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  };
}

// ---------------------------------------------------------------------------------------------
// A pinned LAN https dial completes the probe and the join
// ---------------------------------------------------------------------------------------------

test('a private-LAN https candidate with a matching pin completes the probe and the join', async () => {
  const fixture = await startPairFixture();
  const h = makeHarness({
    pairingString: pairingFor({ urls: [fixture.origin], fingerprint: fixture.fingerprint }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 201, JSON.stringify(h.sent[0].payload));
  assert.equal(h.sent[0].payload.ok, true);
  assert.equal(h.sent[0].payload.machine.instanceId, BOX_ID);
  assert.equal(h.sent[0].payload.machine.url, fixture.origin);
  assert.equal(fixture.state.requests, 2, 'the probe and the join both reached the pinned listener');
  assert.deepEqual(fixture.state.paths, ['/api/machine-pairing/identity', '/api/machine-pairing/join']);
  assert.deepEqual(h.calls, [], 'the platform fetch is never used for a pinned LAN dial');
});

// ---------------------------------------------------------------------------------------------
// A wrong pin is refused during the handshake; the peer handler never runs
// ---------------------------------------------------------------------------------------------

test('a private-LAN https candidate with a WRONG pin fails machine_tls_pin_mismatch and the peer handler never runs', async () => {
  const fixture = await startPairFixture();
  const h = makeHarness({
    pairingString: pairingFor({ urls: [fixture.origin], fingerprint: WRONG_PIN }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  // The listener is ALIVE on this port: a dial that reached the transport would hit the handler. The
  // socket is destroyed BEFORE the request is written, so not one HTTP request byte arrives.
  assert.equal(fixture.state.requests, 0, 'not one HTTP request byte reached the listener');
  assert.deepEqual(h.calls, [], 'the platform fetch was never used either');
  assert.equal(h.upserts.length, 0, 'no machine row was written for a refused dial');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 502);
  assert.equal(h.sent[0].payload.error, 'machine_tls_pin_mismatch');
});

// ---------------------------------------------------------------------------------------------
// No pin is a refusal with zero connections, not an unverified dial
// ---------------------------------------------------------------------------------------------

test('a private-LAN https candidate with NO pin fails machine_tls_pin_missing and records zero connections', async () => {
  const fixture = await startPairFixture();
  const h = makeHarness({
    pairingString: pairingFor({ urls: [fixture.origin], fingerprint: '' }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(fixture.state.requests, 0, 'the alive listener was never dialled');
  assert.deepEqual(h.calls, [], 'the injected fetch/adapter recorded zero connections');
  assert.equal(h.upserts.length, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 502);
  assert.equal(h.sent[0].payload.error, 'machine_tls_pin_missing');
});

// ---------------------------------------------------------------------------------------------
// A non-LAN candidate keeps the platform fetch, byte-for-byte
// ---------------------------------------------------------------------------------------------

test('a non-LAN candidate (tailnet, public, loopback) is dialled through the platform fetch', async () => {
  for (const url of [`https://${TAILNET}:9999`, `https://${PUBLIC}:9999`, `http://${LOOPBACK}:9999`, 'https://hub.example.com']) {
    // No seam: the real `isPrivateLanHost` classifies all four as non-LAN.
    const h = makeHarness({ pairingString: pairingFor({ urls: [url] }), fetchImpl: identityAndJoin() });

    await pairingApi.handleMachinesPair({}, {});

    assert.equal(h.sent[0].status, 201, url);
    assert.equal(h.sent[0].payload.machine.url, url);
    assert.equal(h.calls[0].url, `${url}/api/machine-pairing/identity`, `${url}: the probe used the platform fetch`);
    assert.equal(h.calls.length, 2, `${url}: probe + join both went out through the platform fetch`);
  }
});

// ---------------------------------------------------------------------------------------------
// Every dial is bounded by AbortSignal.timeout
// ---------------------------------------------------------------------------------------------

test('a black-holed candidate yields a typed failure when its dial deadline fires, never a hang', async (t) => {
  // "An injected abort": the dial builds its deadline with `AbortSignal.timeout(timeoutMs)`; this case
  // supplies a controller-backed signal in its place (fake timers do not drive the native timer) so the
  // deadline can be fired without really waiting PAIR_PROBE_TIMEOUT_MS, then restores the global.
  const original = AbortSignal.timeout;
  const controller = new AbortController();
  AbortSignal.timeout = () => controller.signal;
  t.after(() => { AbortSignal.timeout = original; });

  let markStarted = () => {};
  const started = new Promise((resolve) => { markStarted = resolve; });
  let captured = null;
  const h = makeHarness({
    pairingString: pairingFor({ urls: [`https://${TAILNET}:9`] }),
    fetchImpl: (url, init) => {
      captured = init.signal;
      markStarted();
      // A black hole: nothing ever answers; only the deadline can settle this dial.
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      });
    },
  });

  const pending = pairingApi.handleMachinesPair({}, {});
  await started;
  assert.ok(captured instanceof AbortSignal, 'the dial carried an AbortSignal deadline');
  assert.equal(captured.aborted, false, 'the deadline had not fired yet');

  controller.abort();

  await pending;
  assert.equal(h.sent.length, 1, 'the caller settled — it did not hang');
  assert.equal(h.sent[0].status, 502);
  assert.equal(h.sent[0].payload.error, 'machine_unreachable');
});

// ---------------------------------------------------------------------------------------------
// The row the join writes carries the pin only for a pinned LAN winner
// ---------------------------------------------------------------------------------------------

test('upsertMachineRow carries lanTls for a pinned LAN winner and NO lanTls block otherwise', async () => {
  // (1) a pinned LAN winner -> lanTls = {fingerprint, urls:[boxUrl]}
  const fixture = await startPairFixture();
  const pinned = makeHarness({
    pairingString: pairingFor({ urls: [fixture.origin], fingerprint: fixture.fingerprint }),
    isLanHost: LAN_SEAM,
  });
  await pairingApi.handleMachinesPair({}, {});
  assert.equal(pinned.sent[0].status, 201, JSON.stringify(pinned.sent[0].payload));
  assert.equal(pinned.upserts.length, 1);
  assert.deepEqual(pinned.upserts[0].lanTls, { fingerprint: fixture.fingerprint, spki: fixture.spki, urls: [fixture.origin] });
  assert.equal(pinned.upserts[0].url, fixture.origin);

  // (2) a non-LAN winner -> no lanTls key at all (never an empty block)
  const tailnet = `https://${TAILNET}:9999`;
  const plain = makeHarness({ pairingString: pairingFor({ urls: [tailnet] }), fetchImpl: identityAndJoin() });
  await pairingApi.handleMachinesPair({}, {});
  assert.equal(plain.sent[0].status, 201);
  assert.equal(Object.prototype.hasOwnProperty.call(plain.upserts[0], 'lanTls'), false, 'a non-LAN winner writes no lanTls block');
  assert.equal(plain.upserts[0].url, tailnet);
});

// ---------------------------------------------------------------------------------------------
// An un-pinnable LAN candidate is skipped, not fatal
// ---------------------------------------------------------------------------------------------

test('a dial order of [un-pinnable LAN url, working tailnet url] still succeeds on the second candidate', async () => {
  const fixture = await startPairFixture(); // the LAN listener is ALIVE: a dial here would reach it
  const tailnet = `https://${TAILNET}:9999`;
  const h = makeHarness({
    pairingString: pairingFor({ urls: [fixture.origin, tailnet] }), // no pin at all
    isLanHost: LAN_SEAM,
    fetchImpl: identityAndJoin(),
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 201, JSON.stringify(h.sent[0].payload));
  assert.equal(h.sent[0].payload.machine.url, tailnet, 'the second candidate won');
  assert.equal(fixture.state.requests, 0, 'the un-pinnable LAN candidate was never dialled');
  assert.deepEqual(h.calls.map((call) => call.url), [
    `${tailnet}/api/machine-pairing/identity`,
    `${tailnet}/api/machine-pairing/join`,
  ], 'only the tailnet candidate was dialled');
  assert.equal(Object.prototype.hasOwnProperty.call(h.upserts[0], 'lanTls'), false);
});

// ---------------------------------------------------------------------------------------------
// The hub's
// pair dial refuses a private-LAN `http:` candidate and names every candidate's failure.
//
//   A private-LAN `http:` candidate yields `machine_plaintext_refused` and the injected fetch
//          is NEVER called for it (no socket);
//   With [LAN http, working url] pairing succeeds via the second and the first is recorded
//          `machine_plaintext_refused` — the refusal is a skipped candidate, never fatal;
//   All candidates failing gives a 502 whose `failures` is `[{host, code}]` in dial order,
//          `host` = host:port only (no path/query), and `error`/`detail` keep their today shape.
//
// Candidates are built exactly as the LAN `https` ones — the fixture's own loopback origin with
// only the scheme changed — so no RFC 1918 literal is written here (../../tools/privacy/rules.js flags
// them). The seam (`isLanHost`) makes loopback stand in for the private-LAN host under test.
// ---------------------------------------------------------------------------------------------

/** The fixture's private-LAN origin with its scheme flipped to plaintext (the only change the plaintext case makes). */
function asLanHttp(origin) {
  return origin.replace(/^https:/, 'http:');
}

test('a private-LAN http candidate yields machine_plaintext_refused with zero connections', async () => {
  const fixture = await startPairFixture(); // ALIVE: a dial here would reach the handler
  const h = makeHarness({
    pairingString: pairingFor({ urls: [asLanHttp(fixture.origin)], fingerprint: fixture.fingerprint }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(fixture.state.requests, 0, 'the alive listener was never dialled — no socket was opened');
  assert.deepEqual(h.calls, [], 'the injected platform fetch recorded zero connections');
  assert.equal(h.upserts.length, 0, 'no machine row was written for a refused dial');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 502);
  assert.equal(h.sent[0].payload.error, 'machine_plaintext_refused');
});

test('[LAN http, working url] succeeds via the second and records the first machine_plaintext_refused', async () => {
  const fixture = await startPairFixture(); // ALIVE: a dial to it would reach the handler
  const lanHttp = asLanHttp(fixture.origin);
  const tailnet = `https://${TAILNET}:9999`;

  // (1) the refusal is a SKIPPED candidate, never fatal: the second candidate pairs.
  const ok = makeHarness({
    pairingString: pairingFor({ urls: [lanHttp, tailnet] }),
    isLanHost: LAN_SEAM,
    fetchImpl: identityAndJoin(),
  });
  await pairingApi.handleMachinesPair({}, {});
  assert.equal(ok.sent.length, 1);
  assert.equal(ok.sent[0].status, 201, JSON.stringify(ok.sent[0].payload));
  assert.equal(ok.sent[0].payload.machine.url, tailnet, 'the second candidate won');
  assert.equal(fixture.state.requests, 0, 'the plaintext LAN candidate was never dialled');
  assert.deepEqual(ok.calls.map((call) => call.url), [
    `${tailnet}/api/machine-pairing/identity`,
    `${tailnet}/api/machine-pairing/join`,
  ], 'only the tailnet candidate was dialled');

  // (2) the recorded code is observable: with the second candidate failing too, the 502 names the
  //     plaintext refusal FIRST (dial order), so the refusal really was recorded, not dropped.
  const mixed = makeHarness({
    pairingString: pairingFor({ urls: [lanHttp, tailnet] }),
    isLanHost: LAN_SEAM, // no fetchImpl: the platform double answers 404 -> machine_unreachable
  });
  await pairingApi.handleMachinesPair({}, {});
  assert.equal(mixed.sent[0].status, 502);
  assert.deepEqual(mixed.sent[0].payload.failures, [
    { host: `127.0.0.1:${fixture.port}`, code: 'machine_plaintext_refused' },
    { host: `${TAILNET}:9999`, code: 'machine_unreachable' },
  ], 'the first candidate is recorded machine_plaintext_refused, in dial order');
  // A plaintext refusal out-ranks a bare unreachable in the flattened `error`.
  assert.equal(mixed.sent[0].payload.error, 'machine_plaintext_refused');
});

test('all candidates failing gives failures in dial order, host:port only, error/detail shape kept', async () => {
  const fixture = await startPairFixture();
  const lanHttp = asLanHttp(fixture.origin);
  // A non-LAN candidate carrying a path AND a query: `_hostOf` must drop both.
  const tailnetPath = `https://${TAILNET}:9999/edge?x=1`;
  const pub = `https://${PUBLIC}:9999`;
  const h = makeHarness({
    pairingString: pairingFor({ urls: [lanHttp, tailnetPath, pub] }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 502);
  const body = h.sent[0].payload;
  assert.deepEqual(body.failures, [
    { host: `127.0.0.1:${fixture.port}`, code: 'machine_plaintext_refused' },
    { host: `${TAILNET}:9999`, code: 'machine_unreachable' },
    { host: `${PUBLIC}:9999`, code: 'machine_unreachable' },
  ], 'every candidate is named in dial order; host is host:port only');
  for (const failure of body.failures) {
    assert.equal(failure.host.includes('/'), false, `no path in host: ${failure.host}`);
    assert.equal(failure.host.includes('?'), false, `no query in host: ${failure.host}`);
  }
  // error/detail keep their today shape: the most specific code and the candidate count.
  assert.equal(body.error, 'machine_plaintext_refused');
  assert.equal(body.detail, '3 candidate(s) tried');

  // Ranking: a pin refusal still OUTRANKS the plaintext one.
  const pinned = await startPairFixture();
  const pinAndPlain = makeHarness({
    pairingString: pairingFor({ urls: [pinned.origin, asLanHttp(pinned.origin)], fingerprint: WRONG_PIN }),
    isLanHost: LAN_SEAM,
  });
  await pairingApi.handleMachinesPair({}, {});
  assert.equal(pinAndPlain.sent[0].status, 502);
  assert.equal(pinAndPlain.sent[0].payload.error, 'machine_tls_pin_mismatch', 'a pin code outranks plaintext');
  assert.deepEqual(pinAndPlain.sent[0].payload.failures.map((f) => f.code), [
    'machine_tls_pin_mismatch', 'machine_plaintext_refused',
  ]);
});

