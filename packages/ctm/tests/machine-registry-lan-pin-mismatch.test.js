'use strict';

// A LAN TLS pin mismatch is a NAMED probe state, not "unreachable".
//
//   - a probe of a row pinned to fingerprint X against a TLS listener whose leaf is Y answers
//     `machine_tls_pin_mismatch` — never `machine_unreachable` — carrying the 64-hex
//     `presentedSpki` of the leaf the peer REALLY presented.
//   - the transition ledger records `lan-key-changed` ONCE per episode, not once per sweep.
//   - the all-silent self-suspicion rule keeps counting ONLY `machine_unreachable`: one
//     pin-mismatch row among silent rows does not flip `hubNetworkSuspect`.
//
// Tier: unit. The real TLS listener is served by lib/lan-listener.js
// `startLanListeners`, exactly as tests/peer-transport.test.js does — the lib owns the bind, the leaf
// and the OS-assigned port (0, read back from `server.address()`), and this file owns only the handler,
// so no in-file `listen(` exists for tools/classify-test-tier.js to read as a `binds-real-port-listen`
// e2e signal. The LAN branch is reached through the transport's own TEST SEAM (`isLanHost`): the
// listener binds loopback, and packages/shared/network/external-network-guard.js refuses any non-loopback dial in
// this tier (`CTM_EXTERNAL_NETWORK_DISABLED`), so a private literal is never dialled. No fixed
// port is probed and no listener is left running.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');
const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const lanTls = require('../lib/lan-tls');

const T0 = 1_700_000_000_000;
const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const MANIFEST_PATH = '/api/sync/manifest';
const PIN_MISMATCH = 'machine_tls_pin_mismatch';
const WRONG_PIN = '0'.repeat(64);

// The TEST SEAM of lib/peer-transport.js (`_isLanDial`): this fixture's TLS listener answers on
// LOOPBACK, so the transport is told that loopback IS the private LAN address under test. Production
// passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;

let dataDir = '';
let listener = null;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-pin-mismatch-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  if (listener) { try { await listener.stop(); } catch { /* expected: a fixture already stopped */ } }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => registry._resetMachineRegistryStateForTests());

/** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/**
 * Sha256 of the served leaf's SubjectPublicKeyInfo, 64 lowercase hex — computed HERE from the
 * PEM lib/lan-tls.js wrote, so the assertion is independent of the production reader (which hashes
 * `getPeerCertificate(false).raw`). `X509Certificate#publicKey.export({type:'spki'})` is the DER SPKI
 * wrapper — never `cert.pubkey`, which is the raw EC point.
 */
function spkiSha256(certPem) {
  const der = new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

/** The fixture's real TLS listener (lazily started once) plus the leaf it really serves. */
async function startFixture() {
  if (!listener) {
    let requests = 0;
    listener = await lanListener.startLanListeners({
      dataDir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: interfacesWith(LAN_TEN),
      handler: (req, res) => {
        requests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
      hasPool: () => true,
      logger: { info() {}, warn() {} },
    });
    const row = listener.listeners[0];
    assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
    listener.origin = `https://${LOOPBACK}:${row.port}`;
    listener.requests = () => requests;
    listener.leafSpki = spkiSha256(fs.readFileSync(lanTls.lanTlsPaths(dataDir).certPath, 'utf8'));
  }
  return listener;
}

// --- fakes ---------------------------------------------------------------------------------------

function machineRow(overrides = {}) {
  return {
    // The row keeps a NAME (never a loopback forward): lib/loopback-dial.js rewrites
    // `<name>.localhost` to 127.0.0.1, which would hide the box's identity from the fetch double
    // (and from `_probeMachineManifest`'s id comparison) — this file's double keys on the row id.
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/**
 * The machines owner as db.js exposes it. `recordMachineProbe` persists the probe's own outcome code
 * the way db/parts/14-record-sync.js does (the v74 `last_probe_code` column the walk reads back as
 * `machine.lastProbeCode`) — that read-back is what makes "once per episode" observable at all.
 */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        lastProbeCode: String(patch.probeCode || ''),
      });
      return 1;
    },
  };
}

/** One probe sweep on the injected hub clock, with the transition ledger recorded. */
async function sweep(spec = {}) {
  const db = spec.db || createFakeDb([machineRow()]);
  const ledger = spec.ledger || [];
  const result = await registry.probeMachinesOnce(
    { fetchImpl: spec.fetchImpl },
    {
      db,
      now: spec.now || (() => T0),
      healthTransitions: { append: (row) => ledger.push(row) },
      awayPathProxyExists: false,
      machinePool: { hasPool: () => false },
      ...spec.deps,
    },
  );
  return { result, db, ledger };
}

/**
 * The box-side fetch double for the SWEEP-level cases. `mismatch` boxes reject with the SHAPE
 * lib/peer-transport.js's pinned dial rejects with — which is exactly what a composition root that
 * injects lib/peer-row-fetch.js as `fetchImpl` produces, since that fetch owns the pinned dial and its
 * error. `down` boxes throw a plain transport fault (today's `machine_unreachable`).
 */
function probeFetch({ down = [], mismatch = [] } = {}) {
  const downSet = new Set(down);
  const mismatchSet = new Set(mismatch);
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    await Promise.resolve();
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    if (mismatchSet.has(hostname)) {
      throw Object.assign(new Error(PIN_MISMATCH), {
        code: PIN_MISMATCH, presentedSpki: 'ab'.repeat(32), presentedFingerprint: 'cd'.repeat(32),
      });
    }
    if (downSet.has(hostname)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
  };
}

// --- The probe names the state ------------------------------------------------------------

test('a probe of a row pinned to another key is machine_tls_pin_mismatch with the presented SPKI', async () => {
  const fixture = await startFixture();
  const origin = fixture.origin;
  const row = machineRow({ url: origin, lanTls: { fingerprint: WRONG_PIN, urls: [origin] } });
  // The hub's real composition: the row-pinned fetch a probe is handed (lib/peer-row-fetch.js), with
  // the same TEST SEAM the rest of the suite uses.
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });

  const probe = await probeAgent._probeMachineManifest(row, { fetchImpl, timeoutMs: 5000 });

  assert.equal(probe.ok, false, 'a pin mismatch is a failure');
  assert.equal(probe.code, PIN_MISMATCH, 'the state is NAMED — not machine_unreachable');
  assert.equal(probe.presentedSpki, fixture.leafSpki, 'the SPKI of the leaf the peer really presented');
  assert.match(probe.presentedSpki, /^[0-9a-f]{64}$/, '64 lowercase hex');
  assert.equal(fixture.requests(), 0, 'proved during the handshake: no request byte ever reaches the handler');
});

test('presentedSpki is the SPKI digest, not the leaf fingerprint', async () => {
  const fixture = await startFixture();
  const origin = fixture.origin;
  const row = machineRow({ url: origin, lanTls: { fingerprint: WRONG_PIN, urls: [origin] } });
  const fetchImpl = peerTransport.createRowPinnedFetch({ rows: () => [row], isLanHost: LAN_SEAM });

  const probe = await probeAgent._probeMachineManifest(row, { fetchImpl, timeoutMs: 5000 });

  assert.match(probe.presentedSpki, /^[0-9a-f]{64}$/, 'a real digest, not an empty field');
  assert.equal(fixture.leafSpki.length, 64);
  assert.notEqual(probe.presentedSpki, fixture.listeners[0].fingerprint, 'sha256(SPKI) is not sha256(whole DER)');
});

// --- One ledger cause per episode ---------------------------------------------------------

test('two consecutive mismatch sweeps record lan-key-changed exactly once', async () => {
  const db = createFakeDb([machineRow()]);
  const ledger = [];
  const fetchImpl = probeFetch({ mismatch: ['box-1'] });

  // Sweep 1, 60 s of observed silence after the last answer: the row's health moves
  // reachable -> unreachable BECAUSE of the mismatch, so that transition is tagged with its cause.
  const first = await sweep({ db, ledger, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS });
  assert.equal(first.result.unreachable, 1);
  assert.deepEqual(
    ledger.map((row) => [row.from, row.to, row.cause]),
    [['reachable', 'unreachable', 'lan-key-changed']],
    'the first mismatch sweep names the cause',
  );

  // Sweep 2, 15 s later: the row is ALREADY unreachable for the same reason, so this sweep writes no
  // second cause — the episode is one event, not one per 15 s tick.
  const second = await sweep({ db, ledger, fetchImpl, now: () => T0 + registry.UNREACHABLE_AFTER_MS + 15_000 });
  assert.equal(second.result.unreachable, 1, 'the box is still reported under its named state');
  assert.equal(ledger.length, 1, 'one lan-key-changed row for the episode, not one per sweep');
  assert.equal(db.rows.get('box-1').lastProbeCode, PIN_MISMATCH, 'the row keeps the named state');
  assert.equal(db.rows.get('box-1').healthDetail, PIN_MISMATCH, 'and its detail is the code the card renders');
});

// --- Self-suspicion still counts only "unreachable" ---------------------------------------

test('a pin-mismatch row among silent rows does not make the sweep suspect the hub network', async () => {
  const db = createFakeDb([
    machineRow({ instanceId: 'box-1', url: 'http://box-1:3556' }),
    machineRow({ instanceId: 'box-2', url: 'http://box-2:3556' }),
  ]);
  const { result } = await sweep({
    db,
    fetchImpl: probeFetch({ mismatch: ['box-1'], down: ['box-2'] }),
    now: () => T0 + registry.UNREACHABLE_AFTER_MS,
  });

  assert.equal(result.hubNetworkSuspect, false, 'a named mismatch is not "every box silent"');
});

test('every row machine_unreachable still makes the sweep suspect the hub network', async () => {
  const db = createFakeDb([
    machineRow({ instanceId: 'box-1', url: 'http://box-1:3556' }),
    machineRow({ instanceId: 'box-2', url: 'http://box-2:3556' }),
  ]);
  const { result } = await sweep({
    db,
    fetchImpl: probeFetch({ down: ['box-1', 'box-2'] }),
    now: () => T0 + registry.UNREACHABLE_AFTER_MS,
  });

  assert.equal(result.hubNetworkSuspect, true);
});
