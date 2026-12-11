'use strict';

// @test-inputs: ../lib/peer-transport.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/instance-manifest.js ../lib/api/machine-pool.js ../lib/population-directory.js ../lib/machine-observed-identity.js ../lib/machine-registry/parts/01-probe-agent.js ../db/parts/14-record-sync.js ../db/parts/08-migrate-to-2.js helpers/temp-db.js ../lib/api/machine-pool/ ../lib/peer-transport/

// The
// LAN pin travels as the key's SPKI, with the certificate fingerprint kept as a legacy fallback for
// one release.
//
//   A row pinned `{ fingerprint: <old cert>, spki: <key spki>, urls }` still dials a RE-ISSUED
//          certificate over the SAME key (the key is kept across a re-issue; the re-issue is
//          forced through the RENEWAL window, never by a SAN change) — the dial succeeds; the same spki
//          against a listener on a DIFFERENT key fails `machine_tls_pin_mismatch`.
//   A legacy row with only `fingerprint` behaves exactly as today (match → ok, mismatch →
//          mismatch) — the fallback is never removed here.
//   The manifest `_lanTlsBlock`, the pool roster self entry, `normalizeLanTlsBlock`,
//          `_normalizeLanTls` (write) and `_machineLanTls` (read) all round-trip `spki`; a malformed
//          spki is DROPPED and the fingerprint block survives untouched.
//   The probe write-back predicate treats a newly-present spki as a difference (so a legacy row
//          is filled under the existing throttle), and identical blocks as no difference.
//   `pinFor` still returns the fingerprint string, unchanged, for every existing caller.
//
// Tier: unit. Every TLS listener is served by the LIB (lib/lan-listener.js `startLanListeners`,
// exactly as tests/peer-transport.test.js and tests/machine-registry-lan-pin-mismatch.test.js do): the
// lib owns the bind, the leaf and the OS-assigned port (0, read back from `server.address()`), and this
// file owns only the handler — so no in-file `.listen(` exists for tools/tier-placement-lint.js to read
// as a `binds-real-port-listen` e2e signal. The LAN branch is reached through the transport's own TEST
// SEAM (`isLanHost`, the `_isLanDial` override): the listener binds loopback, and
// packages/shared/network/external-network-guard.js refuses any non-loopback dial in this tier
// (`CTM_EXTERNAL_NETWORK_DISABLED`). No fixed port is probed and every listener is stopped.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');
const instanceManifest = require('../lib/instance-manifest');
const machinePoolApi = require('../lib/api/machine-pool');
// test-reach: require the declaring module, not lib/population-directory.js, which re-exports
// normalizeLanTlsBlock from ./population-directory-rows (:58-65 destructure, :1442 re-export).
const populationDirectory = require('../lib/population-directory-rows');
const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');
const identityAccess = require('../lib/instance-identity-access');
const db = require(path.join(__dirname, '..', 'db.js'));

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const LAN_172 = ip(172, 20, 3, 8);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const WRONG_PIN = '0'.repeat(64);
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const SPKI_RE = /^[0-9a-f]{64}$/;

const LAN_SEAM = (hostname) => hostname === LOOPBACK;

const dataDirs = [];
const started = [];

after(async () => {
  for (const entry of started) { try { await entry.handle.stop(); } catch { /* expected: a fixture already stopped */ } }
  for (const dir of dataDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a dir already removed */ } }
});

function newDataDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-lan-spki-${tag}-`));
  fs.chmodSync(dir, 0o700);
  dataDirs.push(dir);
  return dir;
}

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/** sha256 of the served leaf's DER SubjectPublicKeyInfo, computed HERE from the PEM lan-tls.js wrote. */
function spkiSha256(certPem) {
  const der = new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * A REAL TLS listener for `dir`, minting its leaf for `address` and answering `{"ok":true}` on every
 * request. Returns the listener row (port/fingerprint/spki), the origin, and the leaf's SPKI computed
 * independently from the certificate file.
 */
async function startListener(dir, address) {
  const state = { requests: 0 };
  const handle = await lanListener.startLanListeners({
    dataDir: dir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(address),
    handler: (req, res) => {
      state.requests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  started.push({ handle });
  const row = handle.listeners[0];
  assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  const certPem = fs.readFileSync(lanTls.lanTlsPaths(dir).certPath, 'utf8');
  return {
    state,
    port: row.port,
    fingerprint: row.fingerprint,
    spki: row.spki,
    leafSpki: spkiSha256(certPem),
    origin: `https://${LOOPBACK}:${row.port}`,
  };
}

function lanRow({ fingerprint, spki, origin }) {
  return {
    instanceId: 'box-a',
    url: `http://box-a:3556`,
    lanTls: {
      fingerprint,
      ...(spki === undefined ? {} : { spki }),
      urls: [origin],
    },
  };
}

const rejectsWith = (promise, code) => assert.rejects(promise, (error) => {
  assert.equal(error.code, code);
  return true;
}, `rejects ${code}`);

// ---------------------------------------------------------------------------------------------
// The pin is the key: a re-issued certificate over the same key still dials
// ---------------------------------------------------------------------------------------------

test('a row pinned by spki dials a RE-ISSUED certificate over the same key', async () => {
  const dir = newDataDir('reissue');
  const first = await startListener(dir, LAN_TEN);
  assert.equal(first.spki, first.leafSpki, 'the listener row publishes the leaf SPKI');
  assert.match(first.spki, SPKI_RE);

  // A different SAN set does NOT re-issue — no verifier in the fleet reads the SAN set,
  // so an address flap must never churn the certificate and move every peer's fingerprint. A re-issue
  // over the SAME stored key is therefore forced through the RENEWAL window (the other write path that
  // still exists): `now` inside LAN_TLS_RENEW_BEFORE_DAYS re-mints the certificate on the stored key,
  // which is exactly the state an SPKI pin has to survive. The listener then serves that renewed leaf.
  await started.pop().handle.stop();
  const renewed = await lanTls.ensureLanTlsMaterial({
    dataDir: dir, ips: [LAN_172], hostname: os.hostname(), now: Date.now() + 800 * 24 * 60 * 60 * 1000,
  });
  assert.equal(renewed.keyReused, true, 'fixture: the renewal kept the stored key');
  assert.notEqual(renewed.fingerprint, first.fingerprint, 'fixture: a renewal re-issues the certificate');
  const second = await startListener(dir, LAN_172);
  assert.equal(second.fingerprint, renewed.fingerprint, 'fixture: the listener serves the renewed leaf');
  assert.notEqual(second.fingerprint, first.fingerprint, 'the re-issue mints a new DER digest');
  assert.equal(second.spki, first.spki, '...but the key — and so the SPKI — is unchanged');

  // The peer pinned the OLD certificate, keyed by SPKI. Under the SPKI pin the dial succeeds.
  const row = lanRow({ fingerprint: first.fingerprint, spki: first.spki, origin: second.origin });
  const res = await peerTransport.peerFetch(`${second.origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM });
  assert.equal(res.ok, true, 'the spki pin dials the re-issued certificate');
  assert.equal(res.status, 200);
  assert.equal(second.state.requests, 1, 'the request reached the listener');
});

test('the same spki against a listener on a DIFFERENT key is machine_tls_pin_mismatch', async () => {
  const dirA = newDataDir('keyaddra');
  const dirB = newDataDir('keyaddr-b');
  const a = await startListener(dirA, LAN_TEN);
  const b = await startListener(dirB, LAN_172);
  assert.notEqual(a.spki, b.spki, 'two dataDirs mint two different keys');

  const row = lanRow({ fingerprint: a.fingerprint, spki: a.spki, origin: b.origin });
  await rejectsWith(
    peerTransport.peerFetch(`${b.origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM }),
    PIN_MISMATCH,
  );
  assert.equal(b.state.requests, 0, 'a mismatched dial writes no request byte');
});

// ---------------------------------------------------------------------------------------------
// Pairing (and any re-pin) proves ONLY what the offer proves: the fingerprint, never a stale
// stored row's SPKI
// ---------------------------------------------------------------------------------------------

test('a pairing-style fingerprint pin dials a box whose LAN key changed, even while a stale stored spki exists', async () => {
  const dirA = newDataDir('repair-key-a');
  const dirB = newDataDir('repair-key-b');
  const a = await startListener(dirA, LAN_TEN);
  const b = await startListener(dirB, LAN_172);
  assert.notEqual(a.spki, b.spki, 'the box rotated its LAN key');

  // The pairing offer carries ONLY the fingerprint of the key the box serves NOW (`f` in the
  // `ctmpair1:` container). `machine-directory-pairing.js` must dial under exactly that pin — no spki
  // sourced from a stale stored row — or the re-pair fallback would be refused against the old key.
  const pairingRow = { instanceId: 'box-b', lanTls: { fingerprint: b.fingerprint, urls: [b.origin] } };
  const res = await peerTransport.peerFetch(`${b.origin}/api/sync/manifest`, { method: 'GET' }, { row: pairingRow, isLanHost: LAN_SEAM });
  assert.equal(res.ok, true, 'the fingerprint-only pairing dial proves the box the offer named');
  assert.equal(res.status, 200);

  // The contrast that makes the rule load-bearing: the SAME dial carrying the stale stored spki (key A)
  // fails closed — which is exactly why pairing must not inject a stored row's spki into the probe pin.
  const stale = { instanceId: 'box-b', lanTls: { fingerprint: b.fingerprint, spki: a.spki, urls: [b.origin] } };
  await rejectsWith(
    peerTransport.peerFetch(`${b.origin}/api/sync/manifest`, { method: 'GET' }, { row: stale, isLanHost: LAN_SEAM }),
    PIN_MISMATCH,
  );
});

// ---------------------------------------------------------------------------------------------
// The fingerprint fallback is exactly today's behaviour
// ---------------------------------------------------------------------------------------------

test('a legacy row with only a fingerprint behaves as before (match ok, mismatch refused)', async () => {
  const dir = newDataDir('legacy');
  const s = await startListener(dir, LAN_TEN);
  const url = `${s.origin}/api/sync/manifest`;

  const ok = await peerTransport.peerFetch(url, { method: 'GET' }, {
    row: { instanceId: 'box-a', lanTls: { fingerprint: s.fingerprint, urls: [s.origin] } }, isLanHost: LAN_SEAM,
  });
  assert.equal(ok.ok, true, 'a matching fingerprint still dials');
  assert.equal(s.state.requests, 1);

  await rejectsWith(peerTransport.peerFetch(url, { method: 'GET' }, {
    row: { instanceId: 'box-a', lanTls: { fingerprint: WRONG_PIN, urls: [s.origin] } }, isLanHost: LAN_SEAM,
  }), PIN_MISMATCH);
  assert.equal(s.state.requests, 1, 'the refused dial never reached the listener');
});

test('fail-closed: a row WITH spki whose presented SPKI differs is a mismatch even if the fingerprint matches', async () => {
  const dir = newDataDir('failclosed');
  const s = await startListener(dir, LAN_TEN);
  // The fingerprint matches the served leaf, but the row also pins a DIFFERENT key's spki: fail closed.
  const row = lanRow({ fingerprint: s.fingerprint, spki: WRONG_PIN, origin: s.origin });
  await rejectsWith(
    peerTransport.peerFetch(`${s.origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM }),
    PIN_MISMATCH,
  );
  assert.equal(s.state.requests, 0);
});

// ---------------------------------------------------------------------------------------------
// pinFor unchanged; spkiPinFor scopes exactly like it
// ---------------------------------------------------------------------------------------------

test('pinFor returns the fingerprint string and spkiPinFor the key, both scoped to the origin', () => {
  const LANTEN = ip(10, 4, 0, 5);
  const fingerprint = 'ab'.repeat(32);
  const spki = 'cd'.repeat(32);
  const origin = `https://${LANTEN}:3466`;
  const row = { instanceId: 'box-a', lanTls: { fingerprint, spki, urls: [origin] } };

  assert.equal(peerTransport.pinFor(`${origin}/api/sync/manifest`, row), fingerprint, 'pinFor is unchanged: the fingerprint string');
  assert.equal(peerTransport.spkiPinFor(`${origin}/api/sync/manifest`, row), spki, 'spkiPinFor answers the key');
  assert.equal(peerTransport.spkiPinFor(`wss://${LANTEN}:3466/ws`, row), spki, 'the ws spelling is the same origin');
  assert.equal(peerTransport.spkiPinFor(`https://${LANTEN}:9999/api/sync/manifest`, row), '', 'another port is not the published origin');
  assert.equal(peerTransport.spkiPinFor(`${origin}/api/sync/manifest`, { lanTls: { fingerprint, urls: [origin] } }), '', 'a legacy row pins no key');
  assert.equal(peerTransport.spkiPinFor(`${origin}/api/sync/manifest`, null), '', 'no row, no key');
  assert.equal(peerTransport.spkiPinFor(`${origin}/api/sync/manifest`, { lanTls: { fingerprint, spki: 'nope', urls: [origin] } }), '', 'a malformed spki pins no key');
});

// ---------------------------------------------------------------------------------------------
// Every normalizer round-trips spki; a malformed spki is dropped
// ---------------------------------------------------------------------------------------------

test('normalizeLanTlsBlock carries spki and drops a malformed one', () => {
  const origin = `https://${LAN_TEN}:3466`;
  const fingerprint = 'ab'.repeat(32);
  const spki = 'ef'.repeat(32);
  assert.deepEqual(
    populationDirectory.normalizeLanTlsBlock({ fingerprint, spki, urls: [origin] }),
    { fingerprint, spki, urls: [origin] },
    'a valid block round-trips spki',
  );
  assert.deepEqual(
    populationDirectory.normalizeLanTlsBlock({ fingerprint, spki: 'NOT_HEX', urls: [origin] }),
    { fingerprint, urls: [origin] },
    'a malformed spki is dropped; the fingerprint block survives',
  );
  assert.equal(populationDirectory.normalizeLanTlsBlock({ fingerprint, spki, urls: ['http://plain.example:1'] }), null, 'the url rule is unchanged');
});

test('the instance manifest and the pool roster self entry carry spki from the listener', () => {
  const url = `https://${LAN_TEN}:3466`;
  const fingerprint = 'ab'.repeat(32);
  const spki = 'ef'.repeat(32);
  const listeners = (row) => () => ([row]);
  const goodRow = { ip: LAN_TEN, port: 3466, url, fingerprint, spki };
  const badRow = { ip: LAN_TEN, port: 3466, url, fingerprint, spki: 'NOT_HEX' };

  const prevListeners = lanListener.currentLanListeners;
  const prevIdentity = identityAccess.getInstanceIdentity;
  try {
    identityAccess.getInstanceIdentity = () => ({ instanceId: 'self-spki' });
    machinePoolApi.configure({
      db: { listMachineRows: () => [] },
      pool: { isMember: () => false, members: () => [] },
      publicOrigin: () => '',
    });

    lanListener.currentLanListeners = listeners(goodRow);
    assert.deepEqual(instanceManifest.buildInstanceManifest({}).lanTls, { fingerprint, spki, urls: [url] }, 'manifest carries spki');
    assert.deepEqual(
      machinePoolApi.rosterMembers().find((m) => m.instanceId === 'self-spki').lanTls,
      { fingerprint, spki, urls: [url] },
      'the roster self entry carries spki',
    );

    lanListener.currentLanListeners = listeners(badRow);
    assert.deepEqual(instanceManifest.buildInstanceManifest({}).lanTls, { fingerprint, urls: [url] }, 'manifest drops a malformed spki');
    assert.deepEqual(
      machinePoolApi.rosterMembers().find((m) => m.instanceId === 'self-spki').lanTls,
      { fingerprint, urls: [url] },
      'the roster self entry drops a malformed spki',
    );
  } finally {
    lanListener.currentLanListeners = prevListeners;
    identityAccess.getInstanceIdentity = prevIdentity;
  }
});

test('_normalizeLanTls (write) and _machineLanTls (read) round-trip spki through a cloned DB', async () => {
  await withClonedDb(async () => {
    const url = `https://${LAN_TEN}:3466`;
    const fingerprint = 'ab'.repeat(32);
    const spki = 'ef'.repeat(32);

    db.upsertMachineRow({ instanceId: 'peer-spki', url: `http://peer.example:3556`, lanTls: { fingerprint, spki, urls: [url] } });
    assert.deepEqual(db.listMachineRows().find((r) => r.instanceId === 'peer-spki').lanTls, { fingerprint, spki, urls: [url] }, 'spki round-trips');

    db.upsertMachineRow({ instanceId: 'peer-bad', url: `http://peer2.example:3556`, lanTls: { fingerprint, spki: 'NOT_HEX', urls: [url] } });
    assert.deepEqual(db.listMachineRows().find((r) => r.instanceId === 'peer-bad').lanTls, { fingerprint, urls: [url] }, 'a malformed spki is dropped on write, the fingerprint block survives');
  });
});

// ---------------------------------------------------------------------------------------------
// The write-back predicate counts a newly-present spki as a difference
// ---------------------------------------------------------------------------------------------

test('_lanPinDiffers is true when the observed block carries a new spki, false when identical', () => {
  const url = `https://${LAN_TEN}:3466`;
  const fingerprint = 'ab'.repeat(32);
  const spki = 'ef'.repeat(32);

  assert.deepEqual(probeAgent._normalizeObservedLanTls({ fingerprint, spki, urls: [url] }), { fingerprint, spki, urls: [url] }, 'the observed block carries spki');
  assert.deepEqual(probeAgent._normalizeObservedLanTls({ fingerprint, spki: 'NOT_HEX', urls: [url] }), { fingerprint, urls: [url] }, 'the observed block drops a malformed spki');

  assert.equal(
    probeAgent._lanPinDiffers({ fingerprint, spki, urls: [url] }, { fingerprint, urls: [url] }),
    true, 'a newly-present spki is a difference — the legacy row is filled',
  );
  assert.equal(
    probeAgent._lanPinDiffers({ fingerprint, spki, urls: [url] }, { fingerprint, spki, urls: [url] }),
    false, 'identical blocks are not a difference',
  );
  assert.equal(
    probeAgent._lanPinDiffers({ fingerprint, urls: [url] }, { fingerprint, urls: [url] }),
    false, 'a legacy observation of a legacy row is not a difference',
  );
});
