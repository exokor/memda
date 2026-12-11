'use strict';

// A MEMBER THAT HOLDS NO PIN FOR ITS COORDINATOR CAN STILL LEARN IT, OVER AN AUTHENTICATED LANE.
//
// THE THREE DEFECTS THIS FILE PINS:
//
//   A  the coordinator never PUBLISHED its own identity — `selfMember` listed `urls` only, so a
//        member reading the coordinator's own directory entry back could never learn the `lanTls` pin
//        (nor the `peer` block) it needs to dial the coordinator over the LAN.
//   B  an EQUAL revision was dropped even when it carried identity the stored row lacked: a row
//        stored at rev 2 from an earlier read (no pin, no key) refused the same rev 2 arriving WITH
//        them — as stale, forever.
//   C  no authenticated lane to a coordinator whose pin we do not hold: lane 2 of the directory
//        ladder stopped at `machine_tls_pin_missing` and never reached the coordinator. The
//        coordinator's relay origin / alias are WebPKI-certified https origins proven by
//        `verifyOriginIdentity` — the SSH `UpdateHostKeys` model, where keys are learned over an
//        already-authenticated session.
//
// THE TESTS. The first case drives the REAL `lib/api/machine-pool.js` `selfMember` seam through
// `localPage()` (only the LAN-listener / identity seams are stubbed, exactly as
// tests/lan-advertise.test.js does). Another drives `applyMemberUpsert` over a small in-memory row
// store. Two more drive the REAL ladder (`announceMembership` / `readDirectory`) and the shared
// helper with an INJECTED verifier and transport — never a socket. The last drives the REAL
// `lib/pool-uplink-boot.js` `_poolPlan` wiring with a fake dialer.
//
// Tier: UNIT. No port, no DB, nothing written inside the tree; the one identity key the first case mints
// lives under a private temp `CTM_DATA_DIR` (no `process.env` write at module top level).
//
// @test-inputs: ../lib/api/machine-pool.js ../lib/population-directory.js ../lib/population-directory-rows.js ../lib/verified-origin-identity.js ../lib/peer-identity.js ../lib/member-dial-candidates.js ../lib/pool-uplink-boot.js ../lib/pool-uplink.js ../lib/lan-listener.js ../lib/peer-path-boot.js ../lib/peer-path.js ../lib/link-quality.js ../../shared/platform/fs-replace.js ../lib/api/machine-pool/

const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../tools/wait-for');

const machinePoolApi = require('../lib/api/machine-pool');
const directoryModule = require('../lib/population-directory');
const rowsModule = require('../lib/population-directory-rows');
const verifiedOriginIdentity = require('../lib/verified-origin-identity');
const peerIdentity = require('../lib/peer-identity');
const lanListener = require('../lib/lan-listener');
const identityAccess = require('../lib/instance-identity-access');
const accessStatus = require('../lib/machine-access-status');
const { memberDialCandidates } = require('../lib/member-dial-candidates');
const { startPoolUplinkAtBoot, _resetOriginVerdictsForTests } = require('../lib/pool-uplink-boot');
const poolUplinkModule = require('../lib/pool-uplink');

// Neutral fixture identities only (the pre-commit privacy scan rejects real machine names/IPs).
const SELF = 'ctm-7-self-fixture';
const COORD = 'ctm-7-coord-fixture';
const MEMBER = 'ctm-7-member-fixture';
const POOL_ID = 'pool-fixture-lan-bootstrap';
const AUTHORITY = 'owner-fixture-7';
// RFC 5737 TEST-NET-1: documentation addresses that can never be dialled.
const COORD_URL = 'https://192.0.2.81:3466';
const MEMBER_URL = 'https://192.0.2.82:3466';
const LAN_URL = 'https://192.0.2.83:3466';
const BOUND_URL = 'http://192.0.2.84:3556';
const RELAY_ORIGIN = 'https://relay-a.7.example.test';
const FOREIGN_ORIGIN = 'https://relay-b.7.example.test';

const FINGERPRINT = 'a1'.repeat(32);
const SPKI = 'b2'.repeat(32);
const OTHER_FINGERPRINT = 'c3'.repeat(32);
const OTHER_SPKI = 'd4'.repeat(32);

/** base64 of an Ed25519 SPKI DER — the only shape the wire/store gate accepts. */
function memberKeyOf() {
  return crypto.generateKeyPairSync('ed25519').publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64');
}
const MEMBER_KEY = memberKeyOf();
const OTHER_KEY = memberKeyOf();

const GOOD_LAN_TLS = { fingerprint: FINGERPRINT, spki: SPKI, urls: [LAN_URL] };
const OTHER_LAN_TLS = { fingerprint: OTHER_FINGERPRINT, spki: OTHER_SPKI, urls: [COORD_URL] };
const GOOD_PEER = { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] };
const OTHER_PEER = { memberKey: OTHER_KEY, relayOrigins: [FOREIGN_ORIGIN] };

// ------------------------------------------------------------------------------------------------
// Seams the real modules read at CALL time (never a destructured binding): patched per test and
// restored in `after`, the same pattern tests/lan-advertise.test.js uses.
// ------------------------------------------------------------------------------------------------

const _realLanListeners = lanListener.currentLanListeners;
const _realGetInstanceIdentity = identityAccess.getInstanceIdentity;
const _realCollectStatus = accessStatus.collectStatus;
// Read (never written) at module load: the safety net `after` restores exactly this.
const ENV_SNAPSHOT = { CTM_DATA_DIR: process.env.CTM_DATA_DIR };

let dataDir = '';

before(() => {
  // Mints a REAL identity key (the production path): a top-level env write is forbidden, so the
  // private data dir is created here, not at module scope.
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-7-bootstrap-'));
  process.env.CTM_DATA_DIR = dataDir;
  peerIdentity._resetForTests();
});

after(() => {
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realGetInstanceIdentity;
  accessStatus.collectStatus = _realCollectStatus;
  directoryModule._resetForTests();
  machinePoolApi.configure({ db: null, pool: null, registry: null, listeners: () => [], publicOrigin: () => '' });
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._resetForTests();
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

beforeEach(() => {
  // Keep the own-origin self-probe off the real plugin host/network (never replace globalThis.fetch).
  accessStatus.collectStatus = async () => ({ methods: [] });
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  peerIdentity._resetForTests();
  _resetOriginVerdictsForTests();
});

afterEach(() => {
  directoryModule._resetForTests();
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realGetInstanceIdentity;
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._resetForTests();
});

/* ================================================================================================
 * The coordinator's OWN directory entry carries its identity facts
 * ============================================================================================== */

test('localPage() lists self with lanTls.spki and peer.memberKey, via the real selfMember seam', () => {
  lanListener.currentLanListeners = () => [{ ip: '192.0.2.83', port: 3466, url: LAN_URL, fingerprint: FINGERPRINT, spki: SPKI }];
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF });
  machinePoolApi.configure({
    db: null,
    pool: null,
    machineSelf: null,
    registry: { noteRegistryChanged() {} },
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: () => {},
    listeners: () => [{ host: '192.0.2.84', port: 3556, scheme: 'http' }],
    publicOrigin: () => '',
  });

  const page = directoryModule.localPage({ limit: 50, after: '', instanceId: '' });
  const own = page.rows.find((row) => row.instanceId === SELF) || null;
  assert.ok(own, `self is on its own page: ${JSON.stringify(page.rows)}`);
  assert.deepEqual(own.lanTls, { fingerprint: FINGERPRINT, spki: SPKI, urls: [LAN_URL] },
    'the coordinator publishes its LAN pin, spki included');
  assert.ok(own.peer && typeof own.peer.memberKey === 'string' && own.peer.memberKey.length > 0,
    'and its member key — the row that lets a member reach it over the signed lane');
  assert.ok(own.urls.includes(BOUND_URL), 'the urls are unchanged: LAN first, then the bound address');
});

test('with no listener and no key the own entry is omitted-block, never an empty {}', () => {
  lanListener.currentLanListeners = () => [];
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF });
  machinePoolApi.configure({
    db: null, pool: null, machineSelf: null, registry: { noteRegistryChanged() {} },
    readJsonRequestBody: async () => ({}), sendJsonResponse: () => {},
    listeners: () => [{ host: '192.0.2.84', port: 3556, scheme: 'http' }],
    publicOrigin: () => '',
  });

  const own = directoryModule.localPage({ limit: 50, after: '', instanceId: '' })
    .rows.find((row) => row.instanceId === SELF);
  assert.ok(own);
  assert.equal('lanTls' in own, false, 'no pin ⇒ NO lanTls key (never an empty block a receiver could read as "erase")');
  // The member key is minted into the temp data dir, so `peer` may be present here; the rule under
  // test is only that an ABSENT pin is omitted rather than encoded as `{}`.
  assert.notDeepEqual(own.lanTls, {}, 'an empty pin block is never published');
});

/* ================================================================================================
 * An equal revision that FILLS identity is not stale; a CHANGED pin/key still is
 * ============================================================================================== */

/** A minimal machine-row table + pool surface, the two writes `applyMemberUpsert` performs. */
function makeRows(initial = []) {
  const rows = initial.map((row) => ({ ...row, urls: [...(row.urls || [])] }));
  return {
    rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, health: 'unknown', lastSeenAt: 0, enabled: 1 };
      target.displayName = row.displayName;
      target.url = row.url;
      target.urls = [...row.urls];
      // The same "a write without it keeps the stored value" guard the real CASE columns apply.
      if (row.lanTls !== undefined) target.lanTls = row.lanTls;
      if (row.peer !== undefined) target.peer = row.peer;
      if (Number.isSafeInteger(row.recordRev) && row.recordRev > 0) target.recordRev = row.recordRev;
      if (!found) rows.push(target);
      return 1;
    },
  };
}

function makePool() {
  const members = [];
  return {
    poolId: () => POOL_ID,
    isMember: (id) => members.includes(String(id)),
    members: () => [...members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !members.includes(wanted)) members.push(wanted); return [...members]; },
    bumpRoster: async () => ({ revision: 2, updatedAt: 10, by: SELF }),
    rosterVersion: () => ({ revision: 1 }),
    isCurrent: () => true,
    token: () => 'ctmpool1_fixture.token',
  };
}

function configureDirectory({ rows = [] } = {}) {
  directoryModule.configure({
    configuration: () => ({
      configured: true, revision: 1, updatedAt: 1,
      assignment: { poolId: POOL_ID, authorityId: AUTHORITY, revision: 1, coordinatorIds: [COORD] },
    }),
    listRows: () => rows,
    isPoolMember: () => true,
    selfInstanceId: () => SELF,
  });
}

test('an equal rev that FILLS a missing pin and key is applied, and record_rev is unchanged', async () => {
  const db = makeRows([{ instanceId: MEMBER, displayName: 'member-fixture', url: MEMBER_URL, urls: [MEMBER_URL], recordRev: 2, enabled: 1 }]);
  configureDirectory({ rows: db.rows });

  const result = await directoryModule.applyMemberUpsert({
    member: {
      instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], rev: 2,
      lanTls: GOOD_LAN_TLS, peer: GOOD_PEER,
    },
    db, pool: makePool(),
  });

  assert.deepEqual(result, { applied: true, replayed: false }, `the fill-in is applied (${JSON.stringify(result)})`);
  assert.deepEqual(db.rows[0].lanTls, GOOD_LAN_TLS, 'the missing pin was written');
  assert.deepEqual(db.rows[0].peer, GOOD_PEER, 'and the missing member key');
  assert.equal(db.rows[0].recordRev, 2, 'record_rev is unchanged by a fill-in');
});

test('an equal rev that CHANGES an existing pin or key stays stale (a re-pin owns the key)', async () => {
  const pinned = makeRows([{
    instanceId: MEMBER, displayName: 'member-fixture', url: MEMBER_URL, urls: [MEMBER_URL], recordRev: 2, enabled: 1,
    lanTls: GOOD_LAN_TLS, peer: GOOD_PEER,
  }]);
  configureDirectory({ rows: pinned.rows });

  const changedPin = await directoryModule.applyMemberUpsert({
    member: { instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], rev: 2, lanTls: OTHER_LAN_TLS },
    db: pinned, pool: makePool(),
  });
  assert.deepEqual(changedPin, { applied: false, replayed: false, stale: true }, 'a moved pin at an equal rev is stale');
  assert.deepEqual(pinned.rows[0].lanTls, GOOD_LAN_TLS, 'the stored pin is untouched');

  const changedKey = await directoryModule.applyMemberUpsert({
    member: { instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], rev: 2, peer: OTHER_PEER },
    db: pinned, pool: makePool(),
  });
  assert.deepEqual(changedKey, { applied: false, replayed: false, stale: true }, 'a moved member key at an equal rev is stale');
  assert.deepEqual(pinned.rows[0].peer, GOOD_PEER, 'the stored key is untouched');
});

test('rev < storedRev stays stale, as before', async () => {
  const db = makeRows([{
    instanceId: MEMBER, displayName: 'member-fixture', url: MEMBER_URL, urls: [MEMBER_URL], recordRev: 3, enabled: 1,
  }]);
  configureDirectory({ rows: db.rows });

  const result = await directoryModule.applyMemberUpsert({
    member: { instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], rev: 2, lanTls: GOOD_LAN_TLS, peer: GOOD_PEER },
    db, pool: makePool(),
  });
  assert.deepEqual(result, { applied: false, replayed: false, stale: true }, 'an older revision is still dropped');
  assert.equal(db.rows[0].lanTls, undefined, 'nothing was written');
});

/* ================================================================================================
 * A pin-less member reaches its coordinator over a WebPKI-verified origin, in ONE ladder call
 * ============================================================================================== */

/** The target row a pin-less member holds: a coordinator URL, its relay origin, and NO pin. */
const PINLESS_COORD_ROW = {
  instanceId: COORD, displayName: 'coord-fixture', url: COORD_URL, urls: [COORD_URL], enabled: 1,
  peer: { memberKey: '', relayOrigins: [RELAY_ORIGIN] },
};

/** The manifest a verified origin serves: the coordinator's pin and its member key. */
const COORD_MANIFEST = {
  ok: true, code: 'ok', instanceId: COORD,
  peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
  lanTls: { fingerprint: FINGERPRINT, spki: SPKI, urls: [LAN_URL] },
};

/**
 * A transport that refuses lane 2 ONCE with `machine_tls_pin_missing`, then answers — plus a recording
 * verifier and row writer. `verdict` decides what the proof learns (a foreign manifest learns nothing).
 */
function ladderTransport({ verdict = COORD_MANIFEST, announcOk = true, pageOk = true } = {}) {
  const calls = { postMember: 0, getDirectory: 0, verify: [], upserts: [] };
  const rows = [{ ...PINLESS_COORD_ROW, peer: { ...PINLESS_COORD_ROW.peer } }];
  return {
    calls,
    rows,
    transport: {
      postMember: async () => {
        calls.postMember += 1;
        if (calls.postMember === 1) return { ok: false, status: 0, body: null, code: 'directory_transport_failed', cause: 'machine_tls_pin_missing' };
        return announcOk ? { ok: true, status: 200, body: { ok: true, directoryState: { state: 'ok' } } } : { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
      },
      getDirectory: async () => {
        calls.getDirectory += 1;
        if (calls.getDirectory === 1) return { ok: false, status: 0, body: null, code: 'directory_transport_failed', cause: 'machine_tls_pin_missing' };
        return pageOk
          ? { ok: true, status: 200, etag: '"pd-7"', body: { members: [{ instanceId: COORD, urls: [COORD_URL] }], nextCursor: '' } }
          : { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
      },
      verifyOriginIdentity: async (origin, expectedId) => {
        calls.verify.push({ origin, expectedId });
        return verdict;
      },
      upsertMachineRow: async (row, opts) => {
        calls.upserts.push({ row, opts });
        // The store's OWN keep-stored guard: an absent block never erases one already held.
        const found = rows.find((entry) => entry.instanceId === row.instanceId);
        if (found) {
          if (row.lanTls !== undefined) found.lanTls = row.lanTls;
          if (row.peer !== undefined) found.peer = row.peer;
        }
        return 1;
      },
    },
  };
}

test('the announce learns the pin over a verified relay origin and succeeds in ONE ladder call', async () => {
  const rig = ladderTransport();
  configureDirectory({ rows: rig.rows });

  const result = await directoryModule.announceMembership({
    member: { instanceId: MEMBER, urls: [MEMBER_URL] },
    transport: rig.transport,
  });

  assert.equal(result.state, 'ok', `the announce succeeded after the fill-in retry (${JSON.stringify(result)})`);
  assert.equal(rig.calls.postMember, 2, 'lane 2 was dialled once, refused, then retried ONCE');
  assert.equal(rig.calls.getDirectory, 0, 'no read happened for an announce');
  assert.ok(rig.calls.verify.length >= 1, 'the relay origin was proven');
  assert.equal(rig.calls.upserts.length, 1, 'the manifest’s identity was stored exactly once');
  const write = rig.calls.upserts[0];
  assert.equal(write.row.instanceId, COORD);
  assert.deepEqual(write.row.lanTls, COORD_MANIFEST.lanTls, 'the row ends with the manifest’s lanTls');
  assert.deepEqual(write.row.peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'and the manifest’s peer block');
  assert.equal(write.opts.peerSource, 'manifest', 'written as the member speaking for itself');
});

test('the directory read learns the pin the same way and completes in ONE ladder call', async () => {
  const rig = ladderTransport();
  configureDirectory({ rows: rig.rows });

  const result = await directoryModule.readDirectory({ transport: rig.transport });

  assert.equal(result.status, 200, `the read completed after the fill-in retry (${JSON.stringify(result)})`);
  assert.deepEqual(result.rows.map((row) => row.instanceId), [COORD]);
  assert.equal(rig.calls.getDirectory, 2, 'the read was dialled once, refused, then retried ONCE');
  assert.equal(rig.calls.upserts.length, 1, 'the pin was learned once');
  assert.deepEqual(rig.rows[0].lanTls, COORD_MANIFEST.lanTls, 'the target row now holds the pin');
});

test('a FOREIGN origin learns nothing and the ladder falls through (no pin, no retry)', async () => {
  const rig = ladderTransport({ verdict: { ok: false, code: 'origin_foreign', instanceId: 'ctm-someone-else-7' } });
  configureDirectory({ rows: rig.rows });

  const result = await directoryModule.announceMembership({
    member: { instanceId: MEMBER, urls: [MEMBER_URL] },
    transport: rig.transport,
  });

  assert.equal(result.code, 'directory_transport_failed', `the direct refusal is the honest answer (${JSON.stringify(result)})`);
  assert.equal(result.cause, 'machine_tls_pin_missing', 'the underlying cause rides out unchanged');
  assert.equal(rig.calls.postMember, 1, 'no retry: nothing was learned, so lane 2 is not redialled');
  assert.equal(rig.calls.upserts.length, 0, 'a foreign manifest pins no key and stores no origin');
  assert.deepEqual(rig.rows[0].lanTls, undefined, 'the row keeps no pin');
});

/* ================================================================================================
 * A target row that already holds a pin is NEVER overwritten by the helper
 * ============================================================================================== */

test('the helper leaves an existing pin byte-for-byte alone, even when the manifest names another spki', async () => {
  const upserts = [];
  // The stored row already holds a pin (GOOD_LAN_TLS) and a key; the manifest claims a DIFFERENT leaf.
  const stored = { instanceId: COORD, url: COORD_URL, urls: [COORD_URL], displayName: 'coord-fixture', lanTls: GOOD_LAN_TLS, peer: GOOD_PEER };

  const verdict = await verifiedOriginIdentity.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], {
    verifyOriginIdentity: async () => ({
      ok: true, code: 'ok', instanceId: COORD,
      peer: { memberKey: OTHER_KEY, relayOrigins: [RELAY_ORIGIN] },
      lanTls: OTHER_LAN_TLS, // a DIFFERENT spki — the manifest claims to have moved its leaf
    }),
    upsertMachineRow: async (row, opts) => {
      upserts.push({ row, opts });
      // The store's own guard: a write that carries no `lanTls` can never replace the pin it holds.
      if (row.lanTls !== undefined) stored.lanTls = row.lanTls;
      if (row.peer !== undefined) stored.peer = row.peer;
      return 1;
    },
    rowFor: () => stored,
  });

  assert.equal(verdict.ok, true, 'the origin still proves');
  assert.equal(verdict.learned.lanTls, false, 'an existing pin is never replaced (fill-in only)');
  assert.equal(stored.lanTls, GOOD_LAN_TLS, 'the stored pin is byte-for-byte what it was');
  assert.equal('lanTls' in upserts[0].row, false, 'the write carries no lanTls — the pin is never even offered');
  // The member KEY is a different matter: a manifest read over a proven origin is the member speaking
  // for itself, so it rides the `manifest` source (the one channel allowed to re-pin a key).
  assert.equal(verdict.learned.peer, true, 'the proven manifest key is written');
  assert.equal(upserts[0].row.peer.memberKey, OTHER_KEY);
  assert.equal(upserts[0].opts.peerSource, 'manifest');
});

test('a pin-less row still learns the manifest key, but the write carries NO lanTls when the manifest has none', async () => {
  const upserts = [];
  const stored = { instanceId: COORD, url: COORD_URL, urls: [COORD_URL], displayName: 'coord-fixture' };

  const verdict = await verifiedOriginIdentity.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], {
    verifyOriginIdentity: async () => ({ ok: true, code: 'ok', instanceId: COORD, peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] } }),
    upsertMachineRow: async (row, opts) => { upserts.push({ row, opts }); return 1; },
    rowFor: () => stored,
  });

  assert.equal(verdict.learned.peer, true, 'the missing key is filled in');
  assert.equal(verdict.learned.lanTls, false, 'no pin was published, so none is written');
  assert.equal(upserts.length, 1);
  assert.equal('lanTls' in upserts[0].row, false, 'an absent pin is OMITTED, never sent as {} (the store’s CASE guard keeps what it holds)');
  assert.equal(upserts[0].opts.peerSource, 'manifest');
});

/* ================================================================================================
 * _originVerified stores lanTls (fill-in); the next _poolPlan has a `lan` candidate
 * ============================================================================================== */

/**
 * Boot the REAL `startPoolUplinkAtBoot` wiring with a fake dialer and capture the readers it hands
 * `uplink.start`. The registry behind it is a mutable list the injected row writer mutates, so the
 * `lan` candidate the plan gains is the pin the proof really stored.
 */
function planRig() {
  const realStart = poolUplinkModule.start;
  const captured = [];
  poolUplinkModule.start = (deps) => { captured.push(deps); return true; };
  const rows = [{ instanceId: COORD, displayName: 'coord-fixture', url: COORD_URL, urls: [COORD_URL], peer: { memberKey: '', relayOrigins: [RELAY_ORIGIN] } }];
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: POOL_ID, coordinatorIds: [COORD] } }),
      activePoolId: () => POOL_ID,
    },
    machineRegistry: { listMachines: () => ({ machines: rows }) },
    dbModule: {},
    populationSelfInstanceId: () => MEMBER,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  const upserts = [];
  startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
    dialer: { start: () => 1, stop: () => {}, isLive: () => true, status: () => [] },
    logger: null,
    verifyOriginIdentity: async () => COORD_MANIFEST,
    upsertMachineRow: async (row, opts) => {
      upserts.push({ row, opts });
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      if (found) {
        if (row.lanTls !== undefined) found.lanTls = row.lanTls;
        if (row.peer !== undefined) found.peer = row.peer;
      }
      return 1;
    },
  });
  return {
    readers: captured[0],
    rows,
    upserts,
    restore: () => { poolUplinkModule.start = realStart; },
  };
}

test('`lan` is absent on the first plan, present after the proof stores the pin', async () => {
  const rig = planRig();
  const realLog = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    // First plan: the relay/alias candidate is unproven (the proof is off-tick), so only the row dials.
    // The row's own url is neither a LAN address nor a relay origin, so the classifier reports it
    // as `other` (the `row` kind is gone).
    const first = rig.readers.candidateKinds();
    assert.deepEqual(first, ['other'], `the unproven relay/alias is filtered out (${JSON.stringify(first)})`);
    assert.ok(!rig.readers.assignment().urls.includes(LAN_URL), 'no LAN url is dialled before the pin is known');

    // The proof lands (it runs off the tick): the manifest’s pin and key are stored. The shared
    // waitFor's OWN hang guard is the deadline — no shorter, hand-rolled one.
    await waitFor(() => rig.upserts.length >= 1, { label: 'the origin proof stores the manifest identity' });
    assert.deepEqual(rig.rows[0].lanTls, COORD_MANIFEST.lanTls, 'the pin the manifest published is now on the row');

    // Second plan: the row now carries a pin, so the dial list gains the `lan` candidate.
    const second = rig.readers.candidateKinds();
    assert.ok(second.includes('lan'), `the next plan dials the LAN address under the learned pin (${JSON.stringify(second)})`);
    assert.ok(second.includes('other'), 'and the row address is still there');

    // The instrumentation: ONE line per verdict CHANGE per key, and it names a kind, never a url.
    const proof = lines.filter((line) => line.startsWith('[pool-uplink] origin proof '));
    assert.ok(proof.length >= 1, `the verdict change was logged (${JSON.stringify(lines)})`);
    assert.equal(new Set(proof).size, proof.length, 'each change is logged ONCE (a repeat tick adds nothing)');
    for (const line of proof) {
      assert.match(line, /^\[pool-uplink\] origin proof kind=(alias|relay) ok=(true|false) code=\S+$/, `the line is exactly the contract: ${line}`);
      assert.ok(!line.includes('http'), 'and it carries no url and no token');
    }

    // A third plan with the verdicts cached adds NO line: the log is per change, not per tick.
    rig.readers.candidateKinds();
    assert.equal(lines.filter((line) => line.startsWith('[pool-uplink] origin proof ')).length, proof.length,
      'a cached verdict is not re-logged');
  } finally {
    console.log = realLog;
    rig.restore();
  }
});

/* ================================================================================================
 * the shared helper and the planner agree about a pinned row (a small guard against drift)
 * ============================================================================================== */

test('the planner only offers a `lan` candidate alongside a pin, and the helper is the only writer', () => {
  const pinned = memberDialCandidates({ instanceId: COORD, url: COORD_URL, urls: [COORD_URL], lanTls: GOOD_LAN_TLS }, {});
  assert.deepEqual(pinned.filter((c) => c.kind === 'lan').map((c) => c.url), [LAN_URL]);
  const unpinned = memberDialCandidates({ instanceId: COORD, url: COORD_URL, urls: [COORD_URL] }, {});
  assert.deepEqual(unpinned.filter((c) => c.kind === 'lan'), [], 'no pin ⇒ no lan candidate');
  // normalizeLanTlsBlock is the one gate both the wire and the helper use (no second rule).
  assert.equal(rowsModule.normalizeLanTlsBlock(GOOD_LAN_TLS).spki, SPKI);
  assert.equal(rowsModule.normalizeLanTlsBlock({ fingerprint: FINGERPRINT, spki: 'not-hex', urls: [LAN_URL] }).spki, undefined,
    'a malformed spki is dropped, keeping the legacy block');
});

test('a pin is never learned over a plain-http origin; the member key still is', async () => {
  const vo = require('../lib/verified-origin-identity');
  vo._resetForTests();
  const writes = [];
  const result = await vo.learnIdentityFromVerifiedOrigin('ctm-coord-pin-http', ['http://198.51.100.7:3466'], {
    verifyOriginIdentity: async () => ({
      ok: true,
      code: 'ok',
      instanceId: 'ctm-coord-pin-http',
      lanTls: { fingerprint: 'a'.repeat(64), spki: 'b'.repeat(64), urls: ['https://198.51.100.7:3466'] },
      peer: { memberKey: require('node:crypto').generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), relayOrigins: [] },
    }),
    upsertMachineRow: async (row) => { writes.push(row); },
    rowFor: () => ({ instanceId: 'ctm-coord-pin-http', url: 'https://198.51.100.7:3466', urls: ['https://198.51.100.7:3466'] }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.learned.lanTls, false, 'no pin over http');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].lanTls, undefined, 'the write carries no lanTls');
  vo._resetForTests();
});

/* ================================================================================================
 * A FAILED verdict must not hold the tunnel shut for the full pass window
 * ============================================================================================== */

test('proofVerdictTtlMs holds 2,4,8,16,32,60,60 s for failures and the full window for a pass', () => {
  const holds = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
  holds.forEach((ms, index) => {
    assert.equal(verifiedOriginIdentity.proofVerdictTtlMs(false, index + 1), ms, `failure #${index + 1} holds ${ms} ms`);
  });
  assert.equal(verifiedOriginIdentity.proofVerdictTtlMs(false, 0), 2_000, 'a missing/silly count is treated as the first failure');
  assert.equal(verifiedOriginIdentity.proofVerdictTtlMs(true, 0), 60_000, 'a pass always holds the pass window');
  assert.equal(verifiedOriginIdentity.proofVerdictTtlMs(true, 9), 60_000, '...and ignores the failure count');
  assert.equal(verifiedOriginIdentity.PROOF_RETRY.maxMs, verifiedOriginIdentity.VERDICT_TTL_MS,
    'the failure ceiling IS the pass window — one number, one place');
  assert.equal(Object.isFrozen(verifiedOriginIdentity.PROOF_RETRY), true, 'frozen: one rule, in one place');
});

test('a failed verdict holds 2 s then 4 s (escalating); a pass holds the full window and resets', async () => {
  const vo = verifiedOriginIdentity;
  vo._resetForTests();
  let verifyCalls = 0;
  let now = 3_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  const deps = {
    verifyOriginIdentity: async () => { verifyCalls += 1; return { ok: false, code: 'probe_failed' }; },
    upsertMachineRow: async () => 1,
    rowFor: () => null,
  };
  try {
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 1, 'failure #1 ran');
    now += 1_999;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 1, 'inside 2 s the failed verdict is served from cache');
    now += 1;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 2, 'at 2 s the failed verdict is stale ⇒ re-probed');
    now += 3_999;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 2, 'failure #2 holds 4 s — still cached at 3 999 ms (the escalation is real)');
    now += 1;
    deps.verifyOriginIdentity = async () => { verifyCalls += 1; return { ok: true, code: 'ok' }; };
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 3, 'at 4 s the second failure expired ⇒ re-probed, and this one PASSES');
    now += 59_999;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 3, 'a pass holds the FULL 60 s window');
    now += 1;
    deps.verifyOriginIdentity = async () => { verifyCalls += 1; return { ok: false, code: 'probe_failed' }; };
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 4, 'the pass expired ⇒ re-probed');
    now += 1_999;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 4, 'the pass RESET the count: this failure holds only 2 s again');
    now += 1;
    await vo.learnIdentityFromVerifiedOrigin(COORD, [RELAY_ORIGIN], deps);
    assert.equal(verifyCalls, 5, 'at 2 s it probed again');
  } finally {
    Date.now = realNow;
    vo._resetForTests();
  }
});

test('forgetFailedVerdicts drops failed keys and keeps passing ones', async () => {
  const vo = verifiedOriginIdentity;
  vo._resetForTests();
  let verifyCalls = 0;
  const depsFor = (ok) => ({
    verifyOriginIdentity: async () => { verifyCalls += 1; return { ok, code: ok ? 'ok' : 'probe_failed' }; },
    upsertMachineRow: async () => 1,
    rowFor: () => null,
  });
  try {
    await vo.learnIdentityFromVerifiedOrigin('box-a', ['https://relay-a.6.example.test'], depsFor(false));
    await vo.learnIdentityFromVerifiedOrigin('box-b', ['https://relay-b.6.example.test'], depsFor(true));
    assert.equal(verifyCalls, 2, 'one failing and one passing proof ran');
    assert.equal(vo.forgetFailedVerdicts(), 1, 'exactly the one failed key was dropped');
    assert.equal(vo.forgetFailedVerdicts(), 0, 'a second call drops nothing (the pass is kept)');
    await vo.learnIdentityFromVerifiedOrigin('box-a', ['https://relay-a.6.example.test'], depsFor(false));
    assert.equal(verifyCalls, 3, 'the forgotten failure was re-probed');
    await vo.learnIdentityFromVerifiedOrigin('box-b', ['https://relay-b.6.example.test'], depsFor(true));
    assert.equal(verifyCalls, 3, 'the passing key stayed cached');
  } finally {
    vo._resetForTests();
  }
});

test('pinnedRootBase prefers the dial url the row pin covers over a stale unpinned first url', () => {
  const pinnedUrl = 'https://198.51.100.74:3466';
  const staleUrl = 'https://203.0.113.1:3466';
  configureDirectory({
    rows: [{
      instanceId: COORD, displayName: 'coord-fixture', url: pinnedUrl, urls: [staleUrl, pinnedUrl], enabled: 1,
      lanTls: { fingerprint: 'c'.repeat(64), spki: 'd'.repeat(64), urls: [pinnedUrl] },
    }],
  });
  assert.equal(directoryModule.pinnedRootBase(COORD), pinnedUrl, 'the pinned url wins over the stale first url');
  configureDirectory({
    rows: [{ instanceId: COORD, displayName: 'coord-fixture', url: staleUrl, urls: [staleUrl, pinnedUrl], enabled: 1 }],
  });
  assert.equal(directoryModule.pinnedRootBase(COORD), staleUrl, 'a row with no pin keeps urls[0]');
});

// The proof-cache cases live here (tests/peer-path.test.js is at its file-size limit).
const peerPath = require('../lib/peer-path');
const peerPathBoot = require('../lib/peer-path-boot');

// ------------------------------------------------------------------------------------------------
// RFC 8767 serve-stale: a recheck
// that fails INDETERMINATELY keeps a recently proven origin proven, the last pass survives a restart,
// and a path-reset starts a new link-estimator epoch. SYNTHETIC origins/ids only.
// ------------------------------------------------------------------------------------------------

const STALE_ORIGIN = 'https://relay-x.example.test';
const STALE_ID = 'box-a';

/** A fresh temp dir per test, removed by the test itself. */
function proofStoreDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'peer-proof-store-'));
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Let every microtask of a proof chain drain. */
const settleProof = async () => { await tick(); await tick(); };

/** installPeerPath with fakes only — no links, no sockets, no timers; returns the handle. */
function installForProofs(extra = {}) {
  return peerPathBoot.installPeerPath({}, {
    rows: () => [],
    coordinatorId: '',
    selfInstanceId: () => 'ctm-self-1',
    links: false,
    linkWatch: { stop() {} },
    WebSocketImpl: function NoSocket() { throw new Error('no dial in a proof test'); },
    createWebSocketStream: () => ({ destroy() {} }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    linkQuality: { resetEpoch() { return 0; } },
    ...extra,
  });
}

test('a passed key that rechecks with probe_failed stays proven; the next recheck waits 30 s', async () => {
  peerPathBoot._resetForTests();
  let probes = 0;
  let stamp = 2_000_000;
  const deps = {
    learnIdentity: async () => { probes += 1; return probes === 1 ? { ok: true, code: 'ok' } : { ok: false, code: 'probe_failed' }; },
    now: () => stamp,
  };
  peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
  await settleProof();
  assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true, 'the first proof passed');
  stamp += peerPathBoot.ORIGIN_PROOF_TTL_MS;
  peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps); // the pass expired ⇒ recheck fires
  await settleProof();
  assert.equal(probes, 2, 'the recheck ran and failed (probe_failed)');
  assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true, 'an indeterminate failure after a pass is served STALE');
  stamp += peerPathBoot.STALE_RECHECK_MS - 1;
  assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true, 'still proven inside the stale window');
  await settleProof();
  assert.equal(probes, 2, 'no recheck sooner than 30 s');
  stamp += 1;
  assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true);
  await settleProof();
  assert.equal(probes, 3, 'the stale entry rechecks at 30 s');
});

test('origin_foreign or http_404 after a pass ⇒ unproven at once; http_503 ⇒ still proven (stale)', async () => {
  assert.equal(peerPathBoot._isDefinitiveFailure('origin_foreign'), true);
  assert.equal(peerPathBoot._isDefinitiveFailure('http_404'), true);
  assert.equal(peerPathBoot._isDefinitiveFailure('http_408'), false);
  assert.equal(peerPathBoot._isDefinitiveFailure('http_429'), false);
  assert.equal(peerPathBoot._isDefinitiveFailure('http_503'), false);
  assert.equal(peerPathBoot._isDefinitiveFailure('probe_failed'), false);
  for (const [code, expected] of [['origin_foreign', false], ['http_404', false], ['http_503', true]]) {
    peerPathBoot._resetForTests();
    let probes = 0;
    let stamp = 3_000_000;
    const deps = {
      learnIdentity: async () => { probes += 1; return probes === 1 ? { ok: true, code: 'ok' } : { ok: false, code }; },
      now: () => stamp,
    };
    peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
    await settleProof();
    stamp += peerPathBoot.ORIGIN_PROOF_TTL_MS;
    peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
    await settleProof();
    assert.equal(probes, 2, `${code}: the recheck ran`);
    assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), expected, `${code} after a pass ⇒ proven=${expected}`);
  }
});

test('a pass older than 24 h is not served stale', async () => {
  peerPathBoot._resetForTests();
  let probes = 0;
  let stamp = 4_000_000;
  const deps = {
    learnIdentity: async () => { probes += 1; return probes === 1 ? { ok: true, code: 'ok' } : { ok: false, code: 'probe_failed' }; },
    now: () => stamp,
  };
  peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
  await settleProof();
  stamp += peerPathBoot.PROOF_MAX_STALE_MS + 1;
  peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
  await settleProof();
  assert.equal(probes, 2);
  assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), false, 'a 24 h + 1 ms old pass is not served stale');
});

test('a stored pass 1 h old makes the first dial after install race the tunnel and recheck once', async () => {
  peerPathBoot._resetForTests();
  const dir = proofStoreDir();
  try {
    const file = path.join(dir, peerPathBoot.PROOF_STORE_FILE);
    let stamp = 10_000_000_000;
    fs.writeFileSync(file, JSON.stringify({ version: 1, proofs: { [`${STALE_ID}|${STALE_ORIGIN}`]: { lastPassAt: stamp - 3_600_000 } } }));
    let probes = 0;
    const learnIdentity = async () => { probes += 1; return { ok: true, code: 'ok' }; };
    const handle = installForProofs({ proofStorePath: file, now: () => stamp, learnIdentity });
    try {
      await handle.proofsReady;
      const deps = { learnIdentity, now: () => stamp };
      assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true, 'the persisted pass answers the first dial');
      assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps), true);
      await settleProof();
      assert.equal(probes, 1, 'exactly one recheck was fired');
    } finally {
      handle.stop();
    }
    // With no file, nothing is seeded.
    peerPathBoot._resetForTests();
    const handle2 = installForProofs({ proofStorePath: path.join(dir, 'absent.json'), now: () => stamp, learnIdentity });
    try {
      await handle2.proofsReady;
      assert.equal(peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, { learnIdentity, now: () => stamp }), false, 'no store ⇒ unproven');
      await settleProof();
    } finally {
      handle2.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pass writes the store via tmp+rename at most once per 10 min; invalid JSON is one error line', async () => {
  peerPathBoot._resetForTests();
  const dir = proofStoreDir();
  const realError = console.error;
  const errors = [];
  try {
    const file = path.join(dir, peerPathBoot.PROOF_STORE_FILE);
    let stamp = 20_000_000;
    const learnIdentity = async () => ({ ok: true, code: 'ok' });
    const key = `${STALE_ID}|${STALE_ORIGIN}`;
    const storedPassAt = () => JSON.parse(fs.readFileSync(file, 'utf8')).proofs[key].lastPassAt;
    const handle = installForProofs({ proofStorePath: file, now: () => stamp, learnIdentity });
    try {
      await handle.proofsReady;
      const deps = { learnIdentity, now: () => stamp };
      peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
      await settleProof();
      await peerPathBoot._proofStoreWritesForTests();
      const firstPassAt = stamp;
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, proofs: { [key]: { lastPassAt: firstPassAt } } }, 'key + timestamp only');
      assert.deepEqual(fs.readdirSync(dir), [peerPathBoot.PROOF_STORE_FILE], 'the temp file was renamed into place');
      for (let n = 0; n < 9; n += 1) { // nine more passes, one per minute: no rewrite
        stamp += 60_000;
        peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
        await settleProof();
      }
      await peerPathBoot._proofStoreWritesForTests();
      assert.equal(storedPassAt(), firstPassAt, 'passes inside 10 min never rewrite the store');
      stamp += 60_000; // 10 min after the stored pass
      peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, deps);
      await settleProof();
      await peerPathBoot._proofStoreWritesForTests();
      assert.equal(storedPassAt(), stamp, 'a pass 10 min after the stored one rewrites it');
    } finally {
      handle.stop();
    }
    // An INVALID file: ignored, exactly one error line, no throw.
    peerPathBoot._resetForTests();
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    console.error = (...args) => { errors.push(args.join(' ')); };
    const handle2 = installForProofs({ proofStorePath: bad, now: () => stamp, learnIdentity });
    await handle2.proofsReady;
    handle2.stop();
    peerPathBoot._isOriginProven(STALE_ORIGIN, STALE_ID, { learnIdentity, now: () => stamp }); // not seeded
    await settleProof();
    const storeLines = errors.filter((line) => line.startsWith('[peer-path] proof store '));
    assert.equal(storeLines.length, 1, `one REPORT line: ${JSON.stringify(errors)}`);
  } finally {
    console.error = realError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a path-reset calls the injected linkQuality.resetEpoch exactly once with the reason', () => {
  peerPathBoot._resetForTests();
  const calls = [];
  const handle = installForProofs({ proofStorePath: path.join(os.tmpdir(), `peer-proof-reset-${process.pid}-absent.json`), linkQuality: { resetEpoch: (reason) => { calls.push(reason); return 1; } } });
  try {
    peerPath.reset('wake');
    assert.deepEqual(calls, ['wake']);
  } finally {
    handle.stop();
  }
  peerPath.reset('network_change');
  assert.deepEqual(calls, ['wake'], 'stop() released the subscription');
});

// ------------------------------------------------------------------------------------------------
// RFC 8305: a proof that
// passes MID-DIAL joins that dial — ONE gated late racer — and the boot seed / passing verdict wake it.
// SYNTHETIC ids/origins and RFC 5737 addresses only.
// ------------------------------------------------------------------------------------------------

const { EventEmitter } = require('node:events');
const peerTransport = require('../lib/peer-transport');

const GATED_LAN_URL = 'https://192.0.2.90:3466'; // RFC 5737 TEST-NET-1
const GATED_RELAY_ORIGIN = 'https://relay-x.example.test';
const GATED_INSTANCE_ID = 'box-a';

/** A fake clock: setTimeout/clearTimeout over a virtual now, advanced by hand. */
function gatedClock() {
  let now = 0;
  let seq = 0;
  const queue = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      queue.set(id, { fn, at: now + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) { queue.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        let bestId = null;
        let best = null;
        for (const [id, entry] of queue) {
          if (entry.at <= target && (best === null || entry.at < best.at)) { best = entry; bestId = id; }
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

/** The one gated row: a pinned LAN url plus ONE relay origin candidate. */
function gatedRow({ relayOrigins = [GATED_RELAY_ORIGIN] } = {}) {
  return {
    instanceId: GATED_INSTANCE_ID,
    enabled: true,
    url: GATED_LAN_URL,
    lanTls: { fingerprint: 'ab'.repeat(32), urls: [GATED_LAN_URL] },
    peer: { relayOrigins },
  };
}

/** A fake `ws` client: every construction is recorded in `opened`, and it opens on the next tick. */
function gatedWsClass(opened) {
  return class FakeTunnelSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.terminated = false;
      opened.push(this);
      setImmediate(() => this.emit('open'));
    }
    terminate() { this.terminated = true; }
  };
}

/** install() with fakes only: fake clock, a fake ws recording every tunnel opened, no real dial. */
function installGated({ rows, isOriginProven, clock, opened }) {
  return peerPath.install({
    rowForOrigin: peerTransport.rowForOrigin,
    rows: () => rows,
    coordinatorId: '',
    isOriginProven,
    signRequest: () => ({ 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' }),
    selfInstanceId: () => 'ctm-self-1',
    linkWatch: { stop() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    WebSocketImpl: gatedWsClass(opened),
    createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
  });
}

/** installPeerPath with fakes only: the REAL proof cache, a fake clock and a fake ws. */
function installBootGated({ rows, clock, opened, proofStorePath, learnIdentity }) {
  return peerPathBoot.installPeerPath({}, {
    rows: () => rows,
    coordinatorId: '',
    selfInstanceId: () => 'ctm-self-1',
    links: false,
    linkWatch: { stop() {} },
    proofStorePath,
    learnIdentity,
    signRequest: () => ({ 'signature-input': 'sig1=()', signature: 'sig1=::', 'content-digest': 'sha-256=::' }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    WebSocketImpl: gatedWsClass(opened),
    createWebSocketStream: (ws) => ({ wrapped: ws, destroy() {} }),
    linkQuality: { resetEpoch() { return 0; } },
  });
}

test('a candidate relay origin returns a GATED plan; a mid-dial proof opens exactly one tunnel', async () => {
  peerPath._resetForTests();
  const clock = gatedClock();
  const opened = [];
  let proven = false;
  const handle = installGated({ rows: [gatedRow()], isOriginProven: () => proven, clock, opened });
  try {
    const plan = handle.dialer(GATED_LAN_URL, {});
    assert.notEqual(plan, null, 'base returns null here: a candidate relay origin exists');
    assert.equal(plan.attempts.length, 1, 'exactly one gated attempt');
    assert.equal(plan.omitDirect, false, 'the direct attempt still runs');
    clock.advance(peerPath.HEAD_START_MS); // the head-start re-check fires; the origin is STILL unproven
    await tick();
    assert.equal(opened.length, 0, 'an unproven origin is never dialled');
    proven = true;
    peerPath.notifyProofPassed(GATED_RELAY_ORIGIN);
    await tick();
    assert.equal(opened.length, 1, 'the late proof opens exactly one tunnel attempt');
    assert.equal(opened[0].url, `${GATED_RELAY_ORIGIN}/api/hub-bridge/tunnel?target=${encodeURIComponent(GATED_INSTANCE_ID)}`);
    const duplex = await plan.attempts[0];
    assert.equal(duplex.wrapped, opened[0], 'the attempt resolves the tunnel duplex');
  } finally {
    handle.stop();
    peerPath._resetForTests();
  }
});

test('a proof that lands before HEAD_START_MS opens the attempt from the re-check, with no notify', async () => {
  peerPath._resetForTests();
  const clock = gatedClock();
  const opened = [];
  let proven = false;
  const handle = installGated({ rows: [gatedRow()], isOriginProven: () => proven, clock, opened });
  try {
    const plan = handle.dialer(GATED_LAN_URL, {});
    assert.equal(plan.attempts.length, 1);
    proven = true; // the proof lands DURING the head start
    clock.advance(peerPath.HEAD_START_MS); // the re-check sees it — no notify is needed
    await tick();
    assert.equal(opened.length, 1, 'the head-start re-check opens the attempt');
    assert.equal(clock.pending(), 0, 'no timer is left behind once the gate opens');
    const duplex = await plan.attempts[0];
    assert.equal(duplex.wrapped, opened[0], 'the attempt resolves the tunnel duplex');
  } finally {
    handle.stop();
    peerPath._resetForTests();
  }
});

test('the gated attempt rejects — timer and waiter gone — on noteDirectFailed, on signal, and on dispose', async () => {
  peerPath._resetForTests();
  // (1) a direct failure while the gate is waiting: reject at once, and a later proof opens nothing.
  {
    const clock = gatedClock();
    const opened = [];
    let proven = false;
    const handle = installGated({ rows: [gatedRow()], isOriginProven: () => proven, clock, opened });
    try {
      const plan = handle.dialer(GATED_LAN_URL, {});
      clock.advance(peerPath.HEAD_START_MS); // the head-start timer fired; the gate now waits on a notify
      await tick();
      assert.equal(clock.pending(), 0, 'the head-start timer is spent');
      plan.noteDirectFailed(Object.assign(new Error('direct down'), { code: 'ECONNREFUSED' }));
      await assert.rejects(plan.attempts[0], 'the gated attempt rejects, it never hangs');
      proven = true;
      peerPath.notifyProofPassed(GATED_RELAY_ORIGIN);
      await tick();
      assert.equal(opened.length, 0, 'a notify after the rejection opens nothing (the waiter is gone)');
    } finally {
      handle.stop();
    }
  }
  // (2) the caller's signal: reject with the caller's own reason, and leave no timer.
  {
    const clock = gatedClock();
    const opened = [];
    let proven = false;
    const handle = installGated({ rows: [gatedRow()], isOriginProven: () => proven, clock, opened });
    const controller = new AbortController();
    try {
      const plan = handle.dialer(GATED_LAN_URL, { signal: controller.signal });
      controller.abort(Object.assign(new Error('caller deadline'), { code: 'machine_connect_deadline' }));
      await assert.rejects(plan.attempts[0], /caller deadline/);
      assert.equal(clock.pending(), 0, 'the head-start timer was cleared on abort');
      proven = true;
      peerPath.notifyProofPassed(GATED_RELAY_ORIGIN);
      await tick();
      assert.equal(opened.length, 0, 'an aborted gate opens nothing');
    } finally {
      handle.stop();
    }
  }
  // (3) dispose: reject, clear the timer and the waiter.
  {
    const clock = gatedClock();
    const opened = [];
    let proven = false;
    const handle = installGated({ rows: [gatedRow()], isOriginProven: () => proven, clock, opened });
    try {
      const plan = handle.dialer(GATED_LAN_URL, {});
      plan.dispose();
      await assert.rejects(plan.attempts[0], 'dispose rejects the gated attempt');
      assert.equal(clock.pending(), 0, 'dispose cleared the head-start timer');
      proven = true;
      peerPath.notifyProofPassed(GATED_RELAY_ORIGIN);
      await tick();
      assert.equal(opened.length, 0, 'a notify after dispose opens nothing');
    } finally {
      handle.stop();
    }
  }
});

test('a never-proven origin never opens; a row with no candidate relay still dials null', async () => {
  peerPath._resetForTests();
  const clock = gatedClock();
  const opened = [];
  const handle = installGated({ rows: [gatedRow()], isOriginProven: () => false, clock, opened });
  try {
    const plan = handle.dialer(GATED_LAN_URL, {});
    assert.notEqual(plan, null, 'a candidate exists ⇒ the gated plan');
    clock.advance(peerPath.HEAD_START_MS);
    await tick();
    clock.advance(60_000); // a long time passes with nothing proven
    peerPath.notifyProofPassed('https://other.example.test'); // a DIFFERENT origin's proof
    await tick();
    assert.equal(opened.length, 0, 'a never-proven origin is never dialled');
    // (b) no candidate relay origin at all ⇒ today's single pinned dial.
    const bare = installGated({ rows: [gatedRow({ relayOrigins: [] })], isOriginProven: () => false, clock, opened });
    try {
      assert.equal(bare.dialer(GATED_LAN_URL, {}), null, 'no candidate via ⇒ null');
    } finally {
      bare.stop();
    }
  } finally {
    handle.stop();
    peerPath._resetForTests();
  }
});

test('a boot dial that beats the proof seed opens its tunnel once the seed lands; a pass notifies once', async () => {
  peerPathBoot._resetForTests();
  peerPath._resetForTests();
  const realNotify = peerPath.notifyProofPassed;
  const notified = [];
  peerPath.notifyProofPassed = (origin) => { notified.push(origin); return realNotify(origin); };
  try {
    // (1) seed: a 1 h old pass in the store wakes the dial that started before proofsReady settled.
    const dir = proofStoreDir();
    try {
      const file = path.join(dir, peerPathBoot.PROOF_STORE_FILE);
      fs.writeFileSync(file, JSON.stringify({ version: 1, proofs: { [`${GATED_INSTANCE_ID}|${GATED_RELAY_ORIGIN}`]: { lastPassAt: Date.now() - 3_600_000 } } }));
      const clock = gatedClock();
      const opened = [];
      const handle = installBootGated({
        rows: [gatedRow()],
        clock,
        opened,
        proofStorePath: file,
        // A probe that never lands: the SEED is the only proof this test lets in, so the notify it fires
        // is the one thing that can open the gate.
        learnIdentity: () => new Promise(() => {}),
      });
      try {
        const plan = handle.dialer(GATED_LAN_URL, {}); // started BEFORE proofsReady settles: nothing is seeded yet
        assert.notEqual(plan, null, 'a candidate exists ⇒ the gated plan even before the seed');
        clock.advance(peerPath.HEAD_START_MS); // the head start elapses: the gate registers its waiter
        assert.equal(opened.length, 0, 'nothing is open while only the never-landing probe is pending');
        await handle.proofsReady; // the seed lands — and notifies
        await tick();
        assert.equal(notified.filter((o) => o === GATED_RELAY_ORIGIN).length, 1, 'the seed notifies exactly once for that origin');
        assert.equal(opened.length, 1, 'the seed wakes the waiting gate — exactly one tunnel attempt opens');
      } finally {
        handle.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // (2) verdict: a passing proof verdict calls notifyProofPassed exactly once for that origin.
    peerPathBoot._resetForTests();
    peerPath._resetForTests();
    notified.length = 0;
    const clock = gatedClock();
    const opened = [];
    const handle = installBootGated({
      rows: [gatedRow()],
      clock,
      opened,
      proofStorePath: path.join(os.tmpdir(), `peer-proof-gated-${process.pid}-absent.json`),
      learnIdentity: async () => ({ ok: true, code: 'ok' }),
    });
    try {
      const plan = handle.dialer(GATED_LAN_URL, {}); // unproven at dial start ⇒ the gated plan, and a probe fires
      assert.notEqual(plan, null);
      clock.advance(peerPath.HEAD_START_MS); // the head start elapses: the gate registers its waiter
      await settleProof(); // the probe lands and PASSES
      await tick();
      assert.equal(opened.length, 1, 'the passing verdict opens the gated attempt');
      assert.equal(notified.filter((o) => o === GATED_RELAY_ORIGIN).length, 1, 'exactly one notify for the pass');
    } finally {
      handle.stop();
    }
  } finally {
    peerPath.notifyProofPassed = realNotify;
    peerPathBoot._resetForTests();
    peerPath._resetForTests();
  }
});
