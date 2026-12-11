'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/native-lead-tls.js ../lib/instance-manifest.js ../lib/population-self-record.js ../lib/population-directory.js ../lib/api/machine-directory-pairing.js ../lib/machine-pairing.js ../db/parts/14-record-sync.js ../db.js helpers/temp-db.js ../lib/peer-transport/

// The LAN
// pin is the SPKI hash, with DUAL ACCEPT.
//
//   A row pinned by `spki` accepts a certificate RE-ISSUED ON THE SAME KEY (same `spki`, a new
//          `fingerprint`) on both the HTTP (`peerFetch`) and the WS (`peerWsOptions`) lane, and a
//          certificate on a DIFFERENT key fails `machine_tls_pin_mismatch` carrying the presented
//          SPKI — including when only the (stale) fingerprint would have matched.
//   A legacy row that carries only `fingerprint` behaves exactly as before: a match dials, a
//          mismatch is refused, and a row whose `spki` is malformed is treated as fingerprint-only.
//   The listener rows, the instance manifest, the self record (digest includes `spki`), the
//          pairing join record (`{fingerprint, spki, urls}` from the PROVEN probe), the machines row
//          validator and the directory's pin block all carry a valid `spki` and drop a malformed one;
//          `applyMemberUpsert` reports NO pin move for a same-key re-issue.
//   No certificate bytes change: a legacy peer that only knows fingerprints keeps working.
//
// Tier: unit. The two producers that need a live listener use lib/lan-listener.js (the LIB owns the
// bind, the leaf and the port), and the LAN branch is reached through the transport's own TEST SEAM
// (`isLanHost`) rather than by dialling a private literal — `packages/shared/network/external-network-guard.js`
// refuses any non-loopback dial in this tier. Addresses are assembled at runtime (privacy hook).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');
const { buildInstanceManifest } = require('../lib/instance-manifest');
const selfRecordModule = require('../lib/population-self-record');
const directory = require('../lib/population-directory');
const pairingApi = require('../lib/api/machine-directory-pairing');
const machinePairing = require('../lib/machine-pairing');
const { withClonedDb } = require('./helpers/temp-db');
const db = require(path.join(__dirname, '..', 'db.js'));

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const HOSTNAME = os.hostname();
const DAY_MS = 24 * 60 * 60 * 1000;
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const PIN_MISSING = 'machine_tls_pin_missing';
const WRONG_PIN = '0'.repeat(64);
const PEER_LAN_URL = `https://${ip(10, 1, 2, 3)}:3466`;
const PEER_URL = 'http://peer.example:3556';
const BOX_ID = 'box-1';
const HUB_ID = 'hub-1';
const CODE = 'WDJBMJHT';
const WS_DEADLINE_MS = 5000;

// The TEST SEAM: this fixture's listeners answer on loopback, so the transport is told lookup IS the
// private LAN address under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
const running = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-spki-pin-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  directory._resetForTests();
  pairingApi._resetForTests();
  await stopAll();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function stopAll() {
  while (running.length) {
    const entry = running.pop();
    try { if (entry.wss) entry.wss.close(); } catch { /* expected: a fixture server already closed */ }
    try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
  }
}

function mkTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-spki-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/** The default handler every fixture answers with; `state.requests` counts the bytes that reached it. */
function okJson(req, res, state) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, n: state.requests }));
}

/**
 * A REAL TLS listener (lib/lan-listener.js): loopback bind, OS-assigned port, the LAN leaf from
 * lib/lan-tls.js, and a request counter. `dir` lets a caller serve an already-renewed certificate.
 */
async function startFixture({ dir = dataDir, onUpgrade = false, handler = null } = {}) {
  const state = { requests: 0, upgrades: 0 };
  const entry = { wss: null, handle: null };
  running.push(entry);
  const wss = onUpgrade ? new WebSocketServer({ noServer: true }) : null;
  if (wss) {
    entry.wss = wss;
    wss.on('connection', (socket) => { state.upgrades += 1; socket.send('hello'); });
  }
  entry.handle = await lanListener.startLanListeners({
    dataDir: dir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => { state.requests += 1; (handler || okJson)(req, res, state); },
    ...(wss ? { upgradeHandler: (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)) } : {}),
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const row = entry.handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  assert.match(String(row.spki || ''), /^[0-9a-f]{64}$/, 'fixture: the listener row carries the leaf SPKI');
  return { state, port: row.port, fingerprint: row.fingerprint, spki: row.spki, advertised: row.url, origin: `https://${LOOPBACK}:${row.port}` };
}

/**
 * A listener whose certificate was RE-ISSUED ON THE SAME KEY (the renewal window, `now` in the
 * future — the lib/lan-tls.js technique): `renewed.spki === first.spki`, the fingerprints
 * differ, and the listener serves the RENEWED leaf.
 */
async function startRenewedFixture() {
  const dir = mkTmpDir();
  const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_TEN], hostname: HOSTNAME });
  const renewed = await lanTls.ensureLanTlsMaterial({
    dataDir: dir, ips: [LAN_TEN], hostname: HOSTNAME, now: Date.now() + 800 * DAY_MS,
  });
  assert.equal(renewed.keyReused, true, 'fixture: the renewal kept the key');
  assert.equal(renewed.spki, first.spki, 'fixture: a same-key re-issue keeps the SPKI');
  assert.notEqual(renewed.fingerprint, first.fingerprint, 'fixture: a re-issue changes the fingerprint');
  const fixture = await startFixture({ dir });
  assert.equal(fixture.fingerprint, renewed.fingerprint, 'fixture: the listener serves the renewed leaf');
  assert.equal(fixture.spki, first.spki);
  return { ...fixture, first };
}

/** Open one `wss` dial: `{opened: true}` or `{opened: false, error}` — a race, so the guard is a deadline. */
function dialWs(url, headers, options) {
  const opened = new Promise((resolve) => {
    const ws = new WebSocket(url, { headers, ...options });
    ws.on('open', () => resolve({ opened: true, ws }));
    ws.on('error', (error) => resolve({ opened: false, error, ws }));
  });
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ opened: false, error: new Error('fixture_deadline') }), WS_DEADLINE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([opened, deadline]).then((result) => {
    try { if (result.ws) result.ws.terminate(); } catch { /* expected: the socket may already be gone */ }
    return result;
  });
}

const caught = (promise) => promise.then(() => null, (error) => error);

// =============================================================================================
// The SPKI pin survives a same-key re-issue, and a different key never passes
// =============================================================================================

test('a spki-pinned row dials a same-key re-issued certificate (HTTP)', async () => {
  const fx = await startRenewedFixture();
  const url = `${fx.origin}/api/sync/manifest`;
  // The row holds the STALE certificate fingerprint beside the KEY pin — exactly an un-refreshed row.
  const row = { instanceId: 'box-a', lanTls: { spki: fx.first.spki, fingerprint: fx.first.fingerprint, urls: [fx.origin] } };

  const res = await peerTransport.peerFetch(url, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
  assert.equal(res.ok, true, 'a same-key re-issue passes');
  assert.equal(res.status, 200);
  assert.equal(await res.json().then((body) => body.ok), true);
  assert.equal(fx.state.requests, 1, 'the dial reached the listener');

  // The leaf the handshake PROVED is the renewed certificate: same SPKI hash, different fingerprint.
  const cert = res.peerCertificate;
  assert.equal(peerTransport.presentedSpki(cert), fx.first.spki, 'the presented SPKI hash equals the pin');
  assert.notEqual(fx.first.fingerprint, fx.fingerprint, 'the row fingerprint really was stale');
});

test('a DIFFERENT key fails machine_tls_pin_mismatch even when the fingerprint would match', async () => {
  const stale = await startRenewedFixture(); // key A (the pin the row holds)
  const other = await startFixture();        // key B (a fresh data dir)
  assert.notEqual(other.spki, stale.first.spki, 'fixture: the two listeners minted different keys');
  const url = `${other.origin}/api/sync/manifest`;
  // spki = key A, fingerprint = key B's own: the fingerprint check WOULD pass. An spki pin is
  // authoritative, so this must still be refused (never accept on fingerprint when the spki
  // pin mismatches).
  const row = { instanceId: 'box-b', lanTls: { spki: stale.first.spki, fingerprint: other.fingerprint, urls: [other.origin] } };

  const error = await caught(peerTransport.peerFetch(url, { method: 'GET' }, { row, isLanHost: LAN_SEAM }));
  assert.ok(error, 'the dial rejected');
  assert.equal(error.code, PIN_MISMATCH, 'the fixed refusal code is unchanged');
  assert.equal(error.message, PIN_MISMATCH);
  assert.equal(error.presentedSpki, other.spki, 'the refusal names the presented (different) key');
  assert.equal(error.presentedFingerprint, other.fingerprint);
  assert.equal(other.state.requests, 0, 'not one HTTP request byte reached the listener');
});

test('the WS lane accepts a same-key re-issue and refuses a different key', async () => {
  const fx = await startRenewedFixture();
  const fixture = await startFixture({ onUpgrade: true });
  const headers = { authorization: 'Bearer ctmpool1_fixture', 'x-ctm-sync-peer': 'hub-1' };
  const wsUrl = `wss://${LOOPBACK}:${fixture.port}/ws`;

  // (1) same key, stale fingerprint -> the pin follows the KEY and the upgrade opens.
  const reused = { lanTls: { spki: fixture.spki, fingerprint: WRONG_PIN, urls: [fixture.origin] } };
  const opened = await dialWs(wsUrl, headers, peerTransport.peerWsOptions(wsUrl, reused, { isLanHost: LAN_SEAM }));
  assert.equal(opened.opened, true, 'a same-key re-issue opens the upgrade');
  assert.equal(fixture.state.upgrades, 1);

  // (2) a different key -> the shared connection factory refuses and names the presented leaf.
  const wrongKey = { lanTls: { spki: fx.first.spki, fingerprint: fixture.fingerprint, urls: [fixture.origin] } };
  const refused = await dialWs(wsUrl, headers, peerTransport.peerWsOptions(wsUrl, wrongKey, { isLanHost: LAN_SEAM }));
  assert.equal(refused.opened, false, 'a different key never opens');
  assert.equal(refused.error.code, PIN_MISMATCH);
  assert.equal(refused.error.presentedSpki, fixture.spki, 'the WS refusal carries the presented SPKI too');
  assert.equal(fixture.state.upgrades, 1, 'the refused upgrade never reached the server handler');
});

// =============================================================================================
// A legacy fingerprint-only row is unchanged (dual accept)
// =============================================================================================

test('a legacy fingerprint-only row matches, mismatches and ignores a malformed spki', async () => {
  const fx = await startFixture();
  const url = `${fx.origin}/api/sync/manifest`;

  const okRow = { instanceId: 'box-a', lanTls: { fingerprint: fx.fingerprint, urls: [fx.origin] } };
  const ok = await peerTransport.peerFetch(url, { method: 'GET' }, { row: okRow, isLanHost: LAN_SEAM });
  assert.equal(ok.ok, true, 'a fingerprint-only row still dials on a match');
  // Read every body: a pinned dial rides a keep-alive agent (4 sockets per
  // origin), and an unread success body holds its pooled socket until the 60 s idle close.
  await ok.text();

  const badRow = { instanceId: 'box-a', lanTls: { fingerprint: WRONG_PIN, urls: [fx.origin] } };
  const error = await caught(peerTransport.peerFetch(url, { method: 'GET' }, { row: badRow, isLanHost: LAN_SEAM }));
  assert.equal(error && error.code, PIN_MISMATCH, 'a fingerprint-only mismatch is refused');

  for (const malformed of ['xyz', 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), 42, null, undefined, {}]) {
    const row = { instanceId: 'box-a', lanTls: { spki: malformed, fingerprint: fx.fingerprint, urls: [fx.origin] } };
    const res = await peerTransport.peerFetch(url, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
    assert.equal(res.ok, true, `a malformed spki (${JSON.stringify(malformed)}) is treated as fingerprint-only`);
    await res.text();
  }

  // A malformed spki is not a pin at all: without a fingerprint there is nothing to dial under.
  const spkiOnly = { instanceId: 'box-a', lanTls: { spki: 'xyz', urls: [fx.origin] } };
  const missing = await caught(peerTransport.peerFetch(url, { method: 'GET' }, { row: spkiOnly, isLanHost: LAN_SEAM }));
  assert.equal(missing && missing.code, PIN_MISSING, 'a malformed spki pins nothing');
});

// (merged pin shape — the main branch's names win, ONE shape each): `pinFor` keeps its
// historical contract and answers the FINGERPRINT STRING (never an object), and the KEY pin is asked
// separately through `spkiPinFor`, which scopes by origin exactly the same way.
test('pinFor answers the fingerprint string, spkiPinFor the key, both scoped to the origin', () => {
  const fingerprint = 'ab'.repeat(32);
  const spki = 'cd'.repeat(32);
  const origin = `https://${LAN_TEN}:3466`;
  assert.equal(peerTransport.pinFor(`${origin}/x`, { lanTls: { fingerprint, spki, urls: [origin] } }), fingerprint,
    'pinFor is unchanged: the fingerprint string');
  assert.equal(peerTransport.pinFor(`${origin}/x`, { lanTls: { fingerprint, urls: [origin] } }), fingerprint);
  assert.equal(peerTransport.pinFor(`${origin}/x`, { lanTls: { spki, urls: [origin] } }), '',
    'an spki-only row pins no fingerprint (the key rides spkiPinFor)');
  assert.equal(peerTransport.spkiPinFor(`${origin}/x`, { lanTls: { fingerprint, spki, urls: [origin] } }), spki,
    'spkiPinFor answers the key');
  assert.equal(peerTransport.spkiPinFor(`${origin}/x`, { lanTls: { fingerprint, urls: [origin] } }), '',
    'a legacy row pins no key');
  assert.equal(peerTransport.pinFor(`${origin}/x`, { lanTls: { fingerprint, spki, urls: [`https://${LAN_TEN}:9999`] } }), '',
    'another port is not the published origin');
});

// =============================================================================================
// Every producer carries the SPKI pin
// =============================================================================================

test('the instance manifest carries the listener row spki', async () => {
  await stopAll(); // the manifest reads the process-wide live snapshot — keep it to this fixture
  const fx = await startFixture();
  const manifest = buildInstanceManifest({});
  assert.equal(manifest.lanTls.fingerprint, fx.fingerprint);
  assert.equal(manifest.lanTls.spki, fx.spki, 'the manifest carries the key pin');
  assert.deepEqual(manifest.lanTls.urls, [fx.advertised], 'the row publishes its own advertised url');
});

test('the self record carries spki, and a changed spki is a changed digest', () => {
  const fingerprint = 'ab'.repeat(32);
  const spkiA = 'aa'.repeat(32);
  const spkiB = 'bb'.repeat(32);
  const make = (spki) => {
    const store = new Map();
    return selfRecordModule.selfRecord({
      instanceId: () => 'self-1',
      displayName: () => 'Self',
      selfUrls: () => ['http://self.example:3556'],
      lanTls: () => ({ fingerprint, spki, urls: [PEER_LAN_URL] }),
      revStore: { get: () => store.get('rev') || null, set: (entry) => store.set('rev', entry) },
    });
  };
  const a = make(spkiA);
  const b = make(spkiB);
  assert.equal(a.lanTls.spki, spkiA, 'the self record carries the key pin');
  assert.notEqual(selfRecordModule.recordDigest(a), selfRecordModule.recordDigest(b),
    'a changed spki is a changed record digest');
  assert.equal(selfRecordModule.recordDigest(a), selfRecordModule.recordDigest(make(spkiA)),
    'the same spki reads the same digest');
});

test('normalizeLanTlsBlock keeps a valid spki and drops a malformed one', () => {
  const fingerprint = 'ab'.repeat(32);
  const spki = 'cd'.repeat(32);
  assert.deepEqual(directory.normalizeLanTlsBlock({ fingerprint, spki, urls: [PEER_LAN_URL] }),
    { fingerprint, spki, urls: [PEER_LAN_URL] });
  for (const malformed of ['xyz', 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), 'z'.repeat(64), 42, null]) {
    assert.deepEqual(directory.normalizeLanTlsBlock({ fingerprint, spki: malformed, urls: [PEER_LAN_URL] }),
      { fingerprint, urls: [PEER_LAN_URL] }, `${JSON.stringify(malformed)} is dropped`);
  }
});

test('the machines row validator keeps a valid spki and drops a malformed one', async () => {
  await withClonedDb(async () => {
    // `_normalizeLanTls` is not exported (14-record-sync.js keeps it private), so the write normaliser is
    // read through the stored column itself — `db.listMachineRows()` re-normalises via a DIFFERENT reader
    // (`_machineLanTls`, db/parts/08-migrate-to-2.js) that is outside this change.
    const core = db.getDomainDb('core');
    const stored = (id) => {
      const row = core.prepare('SELECT lan_tls_json FROM machines WHERE instance_id = ?').get(id);
      return row ? JSON.parse(row.lan_tls_json) : null;
    };
    const fingerprint = 'ab'.repeat(32);
    const spki = 'cd'.repeat(32);

    db.upsertMachineRow({ instanceId: 'peer-1', url: PEER_URL, lanTls: { fingerprint, spki, urls: [PEER_LAN_URL] } });
    assert.deepEqual(stored('peer-1'), { fingerprint, spki, urls: [PEER_LAN_URL] }, 'a valid spki is stored');

    for (const malformed of ['xyz', 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), 'z'.repeat(64), 42, null]) {
      db.upsertMachineRow({ instanceId: 'peer-bad', url: PEER_URL, lanTls: { fingerprint, spki: malformed, urls: [PEER_LAN_URL] } });
      assert.deepEqual(stored('peer-bad'), { fingerprint, urls: [PEER_LAN_URL] }, `${JSON.stringify(malformed)} is dropped`);
    }

    // An uppercase-but-otherwise-valid spki is lowercased, never dropped (the wire is lowercase hex).
    db.upsertMachineRow({ instanceId: 'peer-upper', url: PEER_URL, lanTls: { fingerprint, spki: spki.toUpperCase(), urls: [PEER_LAN_URL] } });
    assert.deepEqual(stored('peer-upper'), { fingerprint, spki, urls: [PEER_LAN_URL] }, 'an uppercase spki is normalized, not dropped');
  });
});

test('applyMemberUpsert reports no pin move for the same spki with a new fingerprint', async () => {
  directory._resetForTests();
  const spki = 'cd'.repeat(32);
  const other = 'ee'.repeat(32);
  const before = {
    instanceId: 'peer-1', url: PEER_URL, urls: [PEER_URL], displayName: 'Peer',
    lanTls: { fingerprint: 'ab'.repeat(32), spki, urls: [PEER_LAN_URL] },
  };
  directory.configure({ listRows: () => [before], selfInstanceId: () => 'self-1' });
  const upserts = [];
  const dbDouble = { upsertMachineRow: async (row) => { upserts.push(row); return 1; } };
  const pool = { addMember: async () => {}, bumpRoster: async () => 1 };
  const member = (lanTls) => ({ instanceId: 'peer-1', urls: [PEER_URL], displayName: 'Peer', lanTls });

  // Same key, a NEW certificate fingerprint: not a moved pin, so nothing is written.
  const reissued = await directory.applyMemberUpsert({
    member: member({ fingerprint: 'ff'.repeat(32), spki, urls: [PEER_LAN_URL] }), db: dbDouble, pool,
  });
  assert.deepEqual(reissued, { applied: false, replayed: true }, 'a same-key re-issue is not a move');
  assert.equal(upserts.length, 0, 'and nothing is written');

  // A DIFFERENT key IS a move.
  const moved = await directory.applyMemberUpsert({
    member: member({ fingerprint: 'ff'.repeat(32), spki: other, urls: [PEER_LAN_URL] }), db: dbDouble, pool,
  });
  assert.equal(moved.applied, true, 'a different spki is a moved pin');
  assert.equal(upserts.length, 1);

  // A legacy row with no spki on either side keeps the fingerprint comparison (a new fingerprint moves).
  const legacyBefore = { ...before, lanTls: { fingerprint: 'ab'.repeat(32), urls: [PEER_LAN_URL] } };
  directory.configure({ listRows: () => [legacyBefore], selfInstanceId: () => 'self-1' });
  const legacy = await directory.applyMemberUpsert({
    member: member({ fingerprint: 'ff'.repeat(32), urls: [PEER_LAN_URL] }), db: dbDouble, pool,
  });
  assert.equal(legacy.applied, true, 'without spki the fingerprint comparison is unchanged');
  directory._resetForTests();
});

// =============================================================================================
// The pairing join record stores the PROVEN leaf's spki (never a field the peer sent)
// =============================================================================================

/** A REAL TLS listener answering the two pre-auth pairing routes. */
async function startPairFixture() {
  const state = { requests: 0, paths: [] };
  const entry = { wss: null, handle: null };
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
  return { state, port: row.port, fingerprint: row.fingerprint, spki: row.spki, advertised: row.url, origin: `https://${LOOPBACK}:${row.port}` };
}

/** A directory double — the pair flow needs buildJoinMembers + the announcement seam, nothing else. */
function fakeDirectory() {
  return {
    POPULATION_PROTOCOL: 1,
    MAX_JOIN_MEMBERS: 3,
    configure() {},
    buildJoinMembers({ newTarget }) {
      return { ok: true, complete: true, missingRoots: [], members: [{ instanceId: newTarget.instanceId, urls: newTarget.urls, displayName: '' }] };
    },
    directoryState(state, code) { return { state: state || 'ok', code: code || '' }; },
    async announceMembership() { return { state: 'ok', code: '' }; },
  };
}

function pairingFor({ urls, fingerprint = '' }) {
  return machinePairing.encodePairingString({ instanceId: BOX_ID, displayName: 'Box One', urls, code: CODE, fingerprint });
}

function makePairHarness({ pairingString, isLanHost = null }) {
  const sent = [];
  const upserts = [];
  const rows = [];
  pairingApi._resetForTests();
  pairingApi.configure({
    db: { listMachineRows: () => rows, upsertMachineRow: async (row) => { upserts.push(row); return 1; } },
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
    fetchImpl: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }),
    peerHeadersFor: () => ({}),
    instanceId: () => HUB_ID,
    selfMember: () => ({ instanceId: HUB_ID, urls: ['http://127.0.0.1:3456'] }),
    directory: fakeDirectory(),
    ...(isLanHost ? { isLanHost } : {}),
  });
  return { sent, upserts, rows };
}

test('the pairing join record stores the PROVEN leaf spki', async () => {
  const fixture = await startPairFixture();
  const h = makePairHarness({
    pairingString: pairingFor({ urls: [fixture.origin], fingerprint: fixture.fingerprint }),
    isLanHost: LAN_SEAM,
  });

  await pairingApi.handleMachinesPair({}, {});

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].status, 201, JSON.stringify(h.sent[0].payload));
  assert.equal(h.upserts.length, 1, 'the join wrote exactly one row');
  assert.deepEqual(h.upserts[0].lanTls,
    { fingerprint: fixture.fingerprint, spki: fixture.spki, urls: [fixture.origin] },
    'the stored pin carries the leaf SPKI the handshake proved');
  assert.deepEqual(fixture.state.paths, ['/api/machine-pairing/identity', '/api/machine-pairing/join']);
});
