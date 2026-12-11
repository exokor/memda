'use strict';

// The LAN listener is
// ADVERTISED. selfUrls() lists the LAN https url(s) first; the roster and the instance manifest carry
// `lanTls: { fingerprint, urls }`; a receiver persists that block on the member's machines row and
// reads it back; a write without it never erases a stored one.
//
// The peer identity rides the SAME three
// channels: the roster and the manifest carry `peer: { memberKey, relayOrigins }` (self live, a peer
// from its stored row), a receiver persists it in `machines.peer_json`, and a write without it never
// erases a stored one — with key pinning on top.
//
// The self-probe stamp
// `relayVerified` joins that SAME self block on both channels: present once a probe has landed, an absent
// KEY until then (and with no own origin, so is the probe itself).
//
// The LAN-first pin rides the OFFER:
// lib/api/machine-pairing.js's `handleOffers` reconciles the LAN pairing window BEFORE it reads
// selfUrls() — on an unpooled box the listener only exists while a code is showing — and stamps that
// listener's fingerprint into the pairing string as `f`, so the dial list it advertises is never a LAN
// address without its pin. The window itself (lib/lan-pairing-window.js) is stubbed here: its public
// shape is `{serving, urls, fingerprint}` from `reconcile()`/`state()`, and `reconcile()` is modelled
// as the act that brings the listener up, which is what makes the ordering observable.
//
// @test-inputs: ../lib/api/machine-pool.js ../lib/api/machine-pairing.js ../lib/machine-pairing.js ../lib/instance-manifest.js ../lib/lan-listener.js ../lib/peer-identity.js ../lib/peer-direct-flag.js ../lib/machine-access-status.js ../db/parts/06-current-hosted.js ../db/parts/14-record-sync.js ../db.js ../lib/api/machine-pool/

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const machinePoolApi = require('../lib/api/machine-pool');
// The offer handler under test, and the REAL container reader — the response is read back the
// way a joining member reads it, never by inspecting the payload's internals differently.
const pairingApi = require('../lib/api/machine-pairing');
const { decodePairingString, PAIRING_STRING_PREFIX } = require('../lib/machine-pairing');
const { buildInstanceManifest } = require('../lib/instance-manifest');
// The ensure-only migration now lives in the db part that already owns the `machines` CREATE
// (db/parts/06-current-hosted.js), so it can be reached without growing db.js's forward closure.
// Adds machines.peer_json the same way.
const { ensureMachineLanTls, ensureMachinePeer } = require('../db/parts/06-current-hosted.js');
// The refused-key-write counter lives in the writer part, like every other module counter
// in this family (db.js's own export list is db/init/02.js's business, not this file's).
const recordSync = require('../db/parts/14-record-sync.js');
const peerIdentity = require('../lib/peer-identity');
const accessStatus = require('../lib/machine-access-status');
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js) is driven in-process; the db.js
// specifier is built with path.join(__dirname, ...) — a planner-followable specifier — so this file
// never carries a bare heavy `require('../db')` (the same shape tests/notify-prefs-pool.test.js
// documents for a unit-tier file that drives real db.js).
const db = require(path.join(__dirname, '..', 'db.js'));

// Private LAN addresses are ASSEMBLED at run time, never written as literals (privacy lint), and no
// `.local` / loopback literal is used either.
const LAN_IP = ['192', '168', '0', '5'].join('.');
const PEER_LAN_IP = ['10', '1', '2', '3'].join('.');
const LAN_URL = `https://${LAN_IP}:3466`;
const PEER_LAN_URL = `https://${PEER_LAN_IP}:3466`;
const BOUND_URL = `http://${LAN_IP}:3556`;
// The execution-host public origin is advertised with an EXPLICIT scheme — a bare
// `host:port` value is no longer advertised AT ALL, so the ordering and
// de-dupe cases here name the scheme the way an operator is told to.
const ORIGIN = 'https://origin.example:9000';
const ORIGIN_URL = ORIGIN;
const FINGERPRINT = 'ab'.repeat(32); // 64 lowercase hex
// Relay origins (assembled, never a literal host this repo owns).
const RELAY_ORIGIN = 'https://relay.example.test';
const OTHER_RELAY_ORIGIN = 'https://relay2.example.test';
// The probe proves the manifest names THIS machine, so it needs a self id
// (injected below; the real identity module is never patched) and a manifest body.
const SELF_INSTANCE_ID = 'ctm-member-a-3456';
const FOREIGN_INSTANCE_ID = 'ctm-member-b-3456';

/** The 2xx manifest body the probe reads: the ONLY shape that can pass. */
function manifestResponse(instanceId) {
  return {
    status: 200,
    text: async () => JSON.stringify({
      schema: 3, instanceId, peer: { memberKey: '', relayOrigins: [] },
    }),
  };
}

// The two seams stubbed below, required with their own literal specifiers (the machine-pool and
// manifest readers require the SAME module instances, so patching an export here is what they see).
const lanListener = require('../lib/lan-listener');
const identityAccess = require('../lib/instance-identity-access');
const _realLanListeners = lanListener.currentLanListeners;
const _realIdentity = identityAccess.getInstanceIdentity;
const _realCollectStatus = accessStatus.collectStatus;
// Read (never written) at module load: the safety net `test.after` below restores exactly this.
const ENV_SNAPSHOT = { CTM_DATA_DIR: process.env.CTM_DATA_DIR, CTM_PEER_DIRECT: process.env.CTM_PEER_DIRECT };

/** Stub the LAN listener seam (the module's own `currentLanListeners()` export) for one test. */
function stubLanListeners(rows) {
  lanListener.currentLanListeners = () => rows;
}
function stubSelfId(instanceId) {
  identityAccess.getInstanceIdentity = () => ({ instanceId });
}

/** A real Ed25519 SPKI public key, base64 — generated per use so no test key is a checked-in literal. */
function memberKeyOf() {
  return crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

/** One microtask/macrotask yield: `ownRelayOrigins()`'s async refresh lands on the NEXT read (no
 *  timing assert, just a yield — the value asserted is the cache, never an elapsed duration). */
function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Run one peer case against a PRIVATE CTM_DATA_DIR (the environment is never written at module
 * top level, and this file's other cases must not inherit a data dir they did not ask for). The
 * module's per-dataDir caches are dropped on both sides, and the dir is removed afterwards.
 */
async function withPeerDataDir(fn) {
  const previous = process.env.CTM_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-advertise-'));
  process.env.CTM_DATA_DIR = dir;
  peerIdentity._resetForTests();
  try {
    return await fn(dir);
  } finally {
    peerIdentity._resetForTests();
    if (previous === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Run `fn` with one process env var set to `value` (undefined = unset), restored afterwards. */
async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test.after(() => {
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realIdentity;
  accessStatus.collectStatus = _realCollectStatus;
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._setProbeSelfInstanceIdForTests(null);
  peerIdentity._resetForTests();
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test.beforeEach(() => {
  stubLanListeners([]);
  stubSelfId('self-1');
  // `ownRelayOrigins()` kicks one refresh per window; keep it off the real plugin host here.
  accessStatus.collectStatus = async () => ({ methods: [] });
  // The own-origin self-probe is INJECTED for the whole file (no test replaces
  // globalThis.fetch), so no case here can open a socket; a case that cares overrides it.
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  // The boot-minted instance id the probe must match (never the real module).
  peerIdentity._setProbeSelfInstanceIdForTests(() => SELF_INSTANCE_ID);
});

// --- selfUrls: LAN-first ------------------------------------------------------------------------

test('selfUrls() lists the LAN https urls first, then the bound address, then the origin', () => {
  machinePoolApi.configure({
    listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }],
    publicOrigin: () => ORIGIN,
  });
  stubLanListeners([{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }]);

  assert.deepEqual(machinePoolApi.selfUrls(), [LAN_URL, BOUND_URL, ORIGIN_URL]);
});

test('with no LAN listener selfUrls() is the unchanged bound-plus-origin output', () => {
  machinePoolApi.configure({
    listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }],
    publicOrigin: () => ORIGIN,
  });
  stubLanListeners([]);

  assert.deepEqual(machinePoolApi.selfUrls(), [BOUND_URL, ORIGIN_URL]);
});

test('selfUrls() de-dupes a LAN url that repeats the bound address, order preserved', () => {
  machinePoolApi.configure({
    listeners: () => [{ host: LAN_IP, port: 3466, scheme: 'https', secure: true }],
    publicOrigin: () => ORIGIN,
  });
  stubLanListeners([{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }]);

  assert.deepEqual(machinePoolApi.selfUrls(), [LAN_URL, ORIGIN_URL]);
});

// Which public origin may be advertised ------------------------------------------------

/**
 * Run `fn` with console.warn captured (the console is restored in `finally`, and no global
 * fetch is ever replaced). Returns the captured lines — the "why, and how to fix it" line is
 * part of the contract, so it is asserted rather than tolerated.
 */
function captureWarnings(fn) {
  const saved = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.warn = saved;
  }
  return lines;
}

test('a BARE public origin is not advertised at all, and one line says why', () => {
  machinePoolApi.configure({ listeners: () => [], publicOrigin: () => 'origin.example:9000' });
  stubLanListeners([]);

  let urls = null;
  const warned = captureWarnings(() => {
    urls = machinePoolApi.selfUrls();
    machinePoolApi.selfUrls(); // read on every offer/roster build: still ONE line per process
  });
  assert.deepEqual(urls, [], 'a bare origin names no scheme, so it is not invented into one');
  assert.equal(warned.length, 1, 'exactly one line, not one per call site');
  assert.match(warned[0], /origin\.example:9000/, 'the line names the value that was dropped');
  assert.match(warned[0], /https:\/\//, 'the line says how to fix it');
});

test('an explicit http origin is advertised only to a loopback host or a tailnet address', () => {
  const tailnetUrl = `http://${['100', '101', '102', '103'].join('.')}:9000`;
  const loopbackUrl = `http://${['127', '0', '0', '1'].join('.')}:9000`;

  machinePoolApi.configure({ listeners: () => [], publicOrigin: () => tailnetUrl });
  stubLanListeners([]);
  assert.deepEqual(machinePoolApi.selfUrls(), [tailnetUrl], 'plaintext to a tailnet address is kept');

  machinePoolApi.configure({ listeners: () => [], publicOrigin: () => loopbackUrl });
  assert.deepEqual(machinePoolApi.selfUrls(), [loopbackUrl], 'a loopback dial never leaves this host');

  const refused = [
    `http://${['203', '0', '113', '7'].join('.')}:9000`,
    'http://box-a.example.ts.net:9000',
    `http://${['192', '168', '1', '5'].join('.')}:9000`,
  ];
  for (const origin of refused) {
    machinePoolApi.configure({ listeners: () => [], publicOrigin: () => origin });
    let urls = null;
    const warned = captureWarnings(() => { urls = machinePoolApi.selfUrls(); });
    assert.deepEqual(urls, [], `${origin} is a row the dial rule refuses, so it is not advertised`);
    assert.equal(warned.length, 1);
  }
});

test('an explicit https origin is advertised exactly as given', () => {
  machinePoolApi.configure({ listeners: () => [], publicOrigin: () => 'https://origin.example:9000' });
  stubLanListeners([]);
  assert.deepEqual(machinePoolApi.selfUrls(), ['https://origin.example:9000']);
});

// --- rosterMembers: lanTls for self and for stored members --------------------------------------

test('rosterMembers() gives self lanTls from the listeners and a peer its stored block', () => {
  machinePoolApi.configure({
    db: { listMachineRows: () => ([{ instanceId: 'peer-1', url: 'http://peer.example:3556', urls: ['http://peer.example:3556'], lanTls: { fingerprint: FINGERPRINT, urls: [PEER_LAN_URL] } }]) },
    pool: { isMember: (id) => id === 'peer-1', members: () => ['peer-1'] },
    listeners: () => [],
    publicOrigin: () => '',
  });
  stubLanListeners([{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }]);

  const members = machinePoolApi.rosterMembers();
  const peer = members.find((m) => m.instanceId === 'peer-1');
  const self = members.find((m) => m.instanceId === 'self-1');
  assert.deepEqual(peer.lanTls, { fingerprint: FINGERPRINT, urls: [PEER_LAN_URL] });
  assert.deepEqual(self.lanTls, { fingerprint: FINGERPRINT, urls: [LAN_URL] });
  assert.deepEqual(self.urls, [LAN_URL]);
});

test('safety: rosterMembers() gives self an explicit non-LAN dial url while urls stay LAN-first', () => {
  machinePoolApi.configure({
    db: { listMachineRows: () => ([{ instanceId: 'peer-1', url: 'http://peer.example:3556', urls: [PEER_LAN_URL, 'http://peer.example:3556'] }]) },
    pool: { isMember: (id) => id === 'peer-1', members: () => ['peer-1'] },
    listeners: () => [],
    publicOrigin: () => 'https://self.example',
  });
  stubLanListeners([{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }]);
  const members = machinePoolApi.rosterMembers();
  const self = members.find((m) => m.instanceId === 'self-1');
  const peer = members.find((m) => m.instanceId === 'peer-1');
  // The receiver stores `url = member.url || urls[0]`; an explicit url keeps a peer's row.url dialable by the
  // unpinned fetch callers instead of the self-signed LAN https address.
  assert.equal(self.urls[0], LAN_URL, 'urls stay LAN-first');
  assert.equal(self.url, 'https://self.example', 'the explicit dial url is the first non-LAN address');
  assert.equal(peer.url, 'http://peer.example:3556', "a stored member keeps its stored dial url, not urls[0]");
});

test('rosterMembers() omits lanTls for self when no LAN listener is live', () => {
  machinePoolApi.configure({
    db: { listMachineRows: () => [] },
    pool: { isMember: () => false, members: () => [] },
    listeners: () => [],
    publicOrigin: () => '',
  });
  stubLanListeners([]);

  const self = machinePoolApi.rosterMembers().find((m) => m.instanceId === 'self-1');
  assert.equal('lanTls' in self, false);
});

// --- persistence: the machines row --------------------------------------------------------------

test('a roster push persists lanTls, a later push without it keeps it, and bad blocks store {}', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'], lanTls: { fingerprint: FINGERPRINT, urls: [PEER_LAN_URL] } }],
      selfInstanceId: 'self-1',
      removable: [],
    });
    let row = db.listMachineRows().find((r) => r.instanceId === 'peer-1');
    assert.deepEqual(row.lanTls, { fingerprint: FINGERPRINT, urls: [PEER_LAN_URL] }, 'a valid block reads back');

    // A later push of the SAME member that carries no lanTls must NOT erase the stored one.
    db.replaceRosterMachines({
      members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'] }],
      selfInstanceId: 'self-1',
      removable: [],
    });
    row = db.listMachineRows().find((r) => r.instanceId === 'peer-1');
    assert.deepEqual(row.lanTls, { fingerprint: FINGERPRINT, urls: [PEER_LAN_URL] }, 'an absent block keeps the stored pin');

    // An invalid fingerprint is dropped.
    db.upsertMachineRow({ instanceId: 'peer-2', url: 'http://peer2.example:3556', lanTls: { fingerprint: 'NOT_HEX', urls: [PEER_LAN_URL] } });
    assert.equal(db.listMachineRows().find((r) => r.instanceId === 'peer-2').lanTls, null);

    // An http (plaintext) url is dropped.
    db.upsertMachineRow({ instanceId: 'peer-3', url: 'http://peer3.example:3556', lanTls: { fingerprint: FINGERPRINT, urls: ['http://plain.example:3556'] } });
    assert.equal(db.listMachineRows().find((r) => r.instanceId === 'peer-3').lanTls, null);
  });
});

// --- manifest -----------------------------------------------------------------------------------

test('the instance manifest carries lanTls when listeners exist and omits it otherwise', () => {
  stubLanListeners([{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }]);
  const withListeners = buildInstanceManifest({});
  assert.deepEqual(withListeners.lanTls, { fingerprint: FINGERPRINT, urls: [LAN_URL] });

  stubLanListeners([]);
  const withoutListeners = buildInstanceManifest({});
  assert.equal('lanTls' in withoutListeners, false);
});

// --- ensure-only migration ----------------------------------------------------------------------

test('a fresh database already carries machines.lan_tls_json and the ensure is idempotent', async () => {
  await withClonedDb(async () => {
    const core = db.getDomainDb('core');
    const columns = () => core.prepare('PRAGMA table_info(machines)').all().map((c) => c.name);
    assert.ok(columns().includes('lan_tls_json'), 'the fresh CREATE carries the column');
    assert.equal(ensureMachineLanTls(core), 0, 'a column already present needs no alter');
    assert.equal(ensureMachineLanTls(core), 0, 'the ensure is idempotent');
    assert.equal(columns().filter((n) => n === 'lan_tls_json').length, 1, 'the column is never added twice');
  });
});

test('the ensure adds machines.lan_tls_json to a table that lacks it, exactly once', async () => {
  await withClonedDb(async () => {
    const core = db.getDomainDb('core');
    const columns = () => core.prepare('PRAGMA table_info(machines)').all().map((c) => c.name);
    core.exec('ALTER TABLE machines DROP COLUMN lan_tls_json');
    assert.equal(columns().includes('lan_tls_json'), false, 'the table is back to its pre-migration shape');
    assert.equal(ensureMachineLanTls(core), 1, 'the missing column is added');
    assert.equal(ensureMachineLanTls(core), 0, 'the second ensure writes nothing');
    assert.equal(columns().filter((n) => n === 'lan_tls_json').length, 1, 'the column is never added twice');
  });
});

test('the ensure is a no-op (never a throw) when the machines table does not exist yet', () => {
  const noTable = { prepare: () => ({ get: () => undefined, all: () => [] }), exec: () => { throw new Error('must not alter a missing table'); } };
  assert.equal(ensureMachineLanTls(noTable), 0);
});

// The peer identity rides the same channels ---------------------------

test('the manifest carries peer.memberKey and its relay origins, and nothing when CTM_PEER_DIRECT=0', async () => {
  await withPeerDataDir(async () => {
    // The origins come from this machine's own access snapshots, cached for 60 s: the FIRST read
    // returns the last cache and kicks one refresh, the next read sees it.
    accessStatus.collectStatus = async () => ({ methods: [{ origin: RELAY_ORIGIN, providerOrigin: RELAY_ORIGIN }] });
    peerIdentity.ownRelayOrigins();
    await flushAsync();

    const manifest = buildInstanceManifest({});
    assert.equal(manifest.peer.memberKey, peerIdentity.selfMemberKey(), 'the live member key is advertised');
    assert.equal(peerIdentity.isEd25519MemberKey(manifest.peer.memberKey), true);
    assert.deepEqual(manifest.peer.relayOrigins, [RELAY_ORIGIN]);

    // The flag removes the whole block — not just its origins.
    const off = buildInstanceManifest({ env: { ...process.env, CTM_PEER_DIRECT: '0' } });
    assert.equal('peer' in off, false, 'CTM_PEER_DIRECT=0 publishes no peer block');
  });
});

test('the manifest carries no peer block when there is no usable key (never a throw)', async () => {
  // A data dir that cannot hold a key (a regular file in its place) is "no identity", not a failure.
  const blocked = path.join(os.tmpdir(), `ctm-peer-blocked-${process.pid}`);
  fs.writeFileSync(blocked, 'not a directory');
  try {
    await withEnv('CTM_DATA_DIR', blocked, async () => {
      peerIdentity._resetForTests();
      assert.equal('peer' in buildInstanceManifest({}), false);
    });
  } finally {
    fs.rmSync(blocked, { force: true });
  }
});

test('rosterMembers() gives self the live peer and a peer member its stored one', async () => {
  await withPeerDataDir(async () => {
    const identity = peerIdentity.loadMemberIdentity();
    const peerKey = memberKeyOf();
    machinePoolApi.configure({
      db: { listMachineRows: () => ([{ instanceId: 'peer-1', url: 'http://peer.example:3556', urls: ['http://peer.example:3556'], peer: { memberKey: peerKey, relayOrigins: [OTHER_RELAY_ORIGIN] } }]) },
      pool: { isMember: (id) => id === 'peer-1', members: () => ['peer-1'] },
      listeners: () => [],
      publicOrigin: () => '',
    });

    const members = machinePoolApi.rosterMembers();
    const self = members.find((m) => m.instanceId === 'self-1');
    const peer = members.find((m) => m.instanceId === 'peer-1');
    const { encKey, encKeySig, ...selfPeer } = self.peer;
    assert.deepEqual(selfPeer, { memberKey: identity.memberKey, relayOrigins: [] }, 'self carries its OWN live key');
    // Self also advertises its X25519 encKey, bound to the memberKey.
    assert.equal(require('../lib/pool-credential-crypto').verifyEncKey({ instanceId: 'self-1', encKey, encKeySig, memberKey: identity.memberKey }), true);
    assert.deepEqual(peer.peer, { memberKey: peerKey, relayOrigins: [OTHER_RELAY_ORIGIN] }, "a peer carries its stored row's peer");
  });
});

test('rosterMembers() omits self peer when CTM_PEER_DIRECT=0', async () => {
  await withPeerDataDir(async () => {
    machinePoolApi.configure({
      db: { listMachineRows: () => [] },
      pool: { isMember: () => false, members: () => [] },
      listeners: () => [],
      publicOrigin: () => '',
    });
    await withEnv('CTM_PEER_DIRECT', '0', async () => {
      const self = machinePoolApi.rosterMembers().find((m) => m.instanceId === 'self-1');
      assert.equal('peer' in self, false, 'the flag removes self peer from the roster');
    });
  });
});

test('a roster push persists peer, a later push without it keeps it, and an invalid key stores {}', async () => {
  await withPeerDataDir(async () => {
    await withClonedDb(async () => {
      const peerKey = memberKeyOf();
      const row = (id) => db.listMachineRows().find((r) => r.instanceId === id);
      db.replaceRosterMachines({
        members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'], peer: { memberKey: peerKey, relayOrigins: [RELAY_ORIGIN] } }],
        selfInstanceId: 'self-1',
        removable: [],
      });
      assert.deepEqual(row('peer-1').peer, { memberKey: peerKey, relayOrigins: [RELAY_ORIGIN] }, 'a valid peer reads back');

      // A later push of the SAME member that carries no peer must NOT erase the stored one.
      db.replaceRosterMachines({ members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'] }], selfInstanceId: 'self-1', removable: [] });
      assert.deepEqual(row('peer-1').peer, { memberKey: peerKey, relayOrigins: [RELAY_ORIGIN] }, 'an absent peer keeps the stored one');

      // An invalid member key stores '{}' — origins alone are never an advertisement.
      db.upsertMachineRow({ instanceId: 'peer-2', url: 'http://peer2.example:3556', peer: { memberKey: 'not-a-key', relayOrigins: [RELAY_ORIGIN] } });
      assert.equal(row('peer-2').peer, null);
      const core = db.getDomainDb('core');
      assert.equal(core.prepare('SELECT peer_json FROM machines WHERE instance_id = ?').get('peer-2').peer_json, '{}');

      // A non-https / non-origin relay URL is dropped from an otherwise valid block.
      db.upsertMachineRow({ instanceId: 'peer-3', url: 'http://peer3.example:3556', peer: { memberKey: peerKey, relayOrigins: ['http://plain.example.test', RELAY_ORIGIN] } });
      assert.deepEqual(row('peer-3').peer, { memberKey: peerKey, relayOrigins: [RELAY_ORIGIN] });
    });
  });
});

test('a different key on a roster write is refused and counted; a manifest-sourced write replaces it', async () => {
  await withPeerDataDir(async () => {
    await withClonedDb(async () => {
      const firstKey = memberKeyOf();
      const secondKey = memberKeyOf();
      const row = (id) => db.listMachineRows().find((r) => r.instanceId === id);
      db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: firstKey, relayOrigins: [RELAY_ORIGIN] } });
      const before = recordSync.peerKeyConflictCount();

      // A roster push naming a DIFFERENT key keeps the stored one and counts the conflict.
      db.replaceRosterMachines({
        members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'], peer: { memberKey: secondKey, relayOrigins: [OTHER_RELAY_ORIGIN] } }],
        selfInstanceId: 'self-1',
        removable: [],
      });
      assert.equal(row('peer-1').peer.memberKey, firstKey, 'the stored key survives a roster push');
      assert.deepEqual(row('peer-1').peer.relayOrigins, [RELAY_ORIGIN], 'the refused block did not replace the origins either');
      assert.equal(recordSync.peerKeyConflictCount(), before + 1);

      // The SAME key may always refresh its relay origins, and that is not a conflict.
      db.replaceRosterMachines({
        members: [{ instanceId: 'peer-1', urls: ['http://peer.example:3556'], peer: { memberKey: firstKey, relayOrigins: [OTHER_RELAY_ORIGIN] } }],
        selfInstanceId: 'self-1',
        removable: [],
      });
      assert.deepEqual(row('peer-1').peer, { memberKey: firstKey, relayOrigins: [OTHER_RELAY_ORIGIN] });
      assert.equal(recordSync.peerKeyConflictCount(), before + 1, 'a same-key refresh is never a conflict');

      // A plain upsert (no peerSource) is held to the same pin rule...
      db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: secondKey, relayOrigins: [] } });
      assert.equal(row('peer-1').peer.memberKey, firstKey, 'an unsourced write cannot re-pin either');
      assert.equal(recordSync.peerKeyConflictCount(), before + 2);

      // ...while the member's OWN manifest may re-pin.
      db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: secondKey, relayOrigins: [] } }, { peerSource: 'manifest' });
      // The re-pin keeps the last-known-good relay origin — an empty list never erases it.
      assert.deepEqual(row('peer-1').peer, { memberKey: secondKey, relayOrigins: [OTHER_RELAY_ORIGIN] }, "the member's own manifest re-pins the key and keeps the stored origin");
      assert.equal(recordSync.peerKeyConflictCount(), before + 2, 'a manifest write is never a conflict');
    });
  });
});

test('a fresh database already carries machines.peer_json and the ensure is idempotent', async () => {
  await withClonedDb(async () => {
    const core = db.getDomainDb('core');
    const columns = () => core.prepare('PRAGMA table_info(machines)').all().map((c) => c.name);
    assert.ok(columns().includes('peer_json'), 'the fresh CREATE carries the column');
    assert.equal(ensureMachinePeer(core), 0, 'a column already present needs no alter');
    assert.equal(ensureMachinePeer(core), 0, 'the ensure is idempotent');
    assert.equal(columns().filter((n) => n === 'peer_json').length, 1, 'the column is never added twice');
  });
});

test('the ensure adds machines.peer_json to a table that lacks it, exactly once, beside lan_tls_json', async () => {
  await withClonedDb(async () => {
    const core = db.getDomainDb('core');
    const columns = () => core.prepare('PRAGMA table_info(machines)').all().map((c) => c.name);
    core.exec('ALTER TABLE machines DROP COLUMN peer_json');
    assert.equal(columns().includes('peer_json'), false, 'the table is back to its pre-migration shape');
    assert.equal(ensureMachinePeer(core), 1, 'the missing column is added');
    assert.equal(ensureMachinePeer(core), 0, 'the second ensure writes nothing');
    assert.equal(columns().filter((n) => n === 'peer_json').length, 1, 'the column is never added twice');
    // The two ensures memoize INDEPENDENTLY: adding one column never short-circuits the other.
    assert.equal(columns().includes('lan_tls_json'), true, 'the peer ensure did not disturb its sibling');
  });
});

test('the ensure is a no-op (never a throw) when the machines table does not exist yet', () => {
  const noTable = { prepare: () => ({ get: () => undefined, all: () => [] }), exec: () => { throw new Error('must not alter a missing table'); } };
  assert.equal(ensureMachinePeer(noTable), 0);
});

// The advertised relayVerified stamp ------------------------
// Both channels are built by peer-identity's ONE `ownPeerAdvertisement()`, so these cases drive the
// real builder through the manifest and the roster — the probe's fetch is the file-level injection.

/** A pool whose only member is this machine: enough for the roster's self block. */
function configureSelfOnlyPool() {
  machinePoolApi.configure({
    db: { listMachineRows: () => [] },
    pool: { isMember: () => false, members: () => [] },
    listeners: () => [],
    publicOrigin: () => '',
  });
}

function selfRosterBlock() {
  return machinePoolApi.rosterMembers().find((m) => m.instanceId === 'self-1');
}

test('never-block: a probe that NEVER resolves cannot stall ownOriginVerified() or a manifest build', async () => {
  await withPeerDataDir(async () => {
    accessStatus.collectStatus = async () => ({ methods: [{ origin: RELAY_ORIGIN }] });
    peerIdentity.ownRelayOrigins();
    await flushAsync(); // the boot window is over: this machine has its own origin
    let dials = 0;
    peerIdentity._setProbeFetchForTests(() => { dials += 1; return new Promise(() => {}); });

    // SYNC BY CONTRACT: the read fires the probe and RETURNS. Were it ever awaited, nothing below
    // would run — this test would hang for ever and the file deadline would fail it.
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict, null, 'null until the first probe lands — and nothing was awaited');
    assert.equal(typeof (verdict || {}).then, 'undefined', 'a sync read never returns a promise');
    assert.equal(dials, 1, 'the probe was fired (it simply never answers)');

    const manifest = buildInstanceManifest({});
    assert.equal(manifest.ok, true, 'the manifest still builds');
    assert.deepEqual(manifest.peer.relayOrigins, [RELAY_ORIGIN], 'the advertised origins are unaffected');
    assert.equal('relayVerified' in manifest.peer, false, 'a probe still in flight advertises no stamp');
    assert.equal(JSON.stringify(manifest).includes('relayVerified'), false);

    configureSelfOnlyPool();
    assert.equal('relayVerified' in selfRosterBlock().peer, false, 'nor does the roster self block');
    assert.equal(peerIdentity.ownOriginVerified(), null, 'a later read is still immediate');
    assert.equal(dials, 1, 'the hung probe is joined, never doubled');
  });
});

test('the manifest and the roster self block both carry the probe verdict, one dial', async () => {
  await withPeerDataDir(async () => {
    accessStatus.collectStatus = async () => ({ methods: [{ origin: RELAY_ORIGIN }] });
    let dials = 0;
    peerIdentity._setProbeFetchForTests(() => { dials += 1; return Promise.resolve(manifestResponse(SELF_INSTANCE_ID)); });
    peerIdentity.ownRelayOrigins();
    await flushAsync();
    peerIdentity.ownOriginVerified(); // the read that dials
    await flushAsync();               // the verdict lands

    configureSelfOnlyPool();
    const manifest = buildInstanceManifest({});
    const self = selfRosterBlock();
    for (const block of [manifest.peer, self.peer]) {
      assert.equal(block.relayVerified.ok, true, 'a manifest naming this machine verifies, on this channel');
      assert.equal(block.relayVerified.code, 'ok');
      assert.equal(typeof block.relayVerified.at, 'number');
      assert.deepEqual(block.relayOrigins, [RELAY_ORIGIN], 'advertised and verified stay two fields');
    }
    assert.equal(dials, 1, 'one probe per window, however many readers there are');
  });
});

test('a 401 on this box\'s own origin is NOT a pass, and the stamp still rides both channels', async () => {
  await withPeerDataDir(async () => {
    accessStatus.collectStatus = async () => ({ methods: [{ origin: RELAY_ORIGIN }] });
    let dials = 0;
    peerIdentity._setProbeFetchForTests(() => { dials += 1; return Promise.resolve({ status: 401 }); });
    peerIdentity.ownRelayOrigins();
    await flushAsync();
    peerIdentity.ownOriginVerified();
    await flushAsync();

    configureSelfOnlyPool();
    for (const block of [buildInstanceManifest({}).peer, selfRosterBlock().peer]) {
      assert.equal(block.relayVerified.ok, false, 'the relay refused the name — a refusal, never a pass');
      assert.equal(block.relayVerified.code, 'http_401');
    }
    assert.equal(dials, 1, 'one dial, whatever the verdict');
  });
});

test('a manifest naming ANOTHER instance is origin_foreign on both channels', async () => {
  await withPeerDataDir(async () => {
    accessStatus.collectStatus = async () => ({ methods: [{ origin: RELAY_ORIGIN }] });
    let dials = 0;
    peerIdentity._setProbeFetchForTests(() => { dials += 1; return Promise.resolve(manifestResponse(FOREIGN_INSTANCE_ID)); });
    peerIdentity.ownRelayOrigins();
    await flushAsync();
    peerIdentity.ownOriginVerified();
    await flushAsync();

    configureSelfOnlyPool();
    for (const block of [buildInstanceManifest({}).peer, selfRosterBlock().peer]) {
      assert.equal(block.relayVerified.ok, false, 'the alias answering is not proof this box serves it');
      assert.equal(block.relayVerified.code, 'origin_foreign');
    }
    assert.equal(dials, 1);
  });
});

test('with no own origin no probe is fired and relayVerified is absent from both channels', async () => {
  await withPeerDataDir(async () => {
    let dials = 0;
    peerIdentity._setProbeFetchForTests(() => { dials += 1; return Promise.resolve({ status: 401 }); });
    // The provider origin is the relay's control plane: it names no box, so it is never probed.
    accessStatus.collectStatus = async () => ({ methods: [{ origin: null, providerOrigin: RELAY_ORIGIN }] });
    peerIdentity.ownRelayOrigins();
    await flushAsync();

    configureSelfOnlyPool();
    const manifest = buildInstanceManifest({});
    const self = selfRosterBlock();
    assert.equal(dials, 0, 'no own origin ⇒ no probe is fired at all');
    assert.deepEqual(manifest.peer.relayOrigins, []);
    assert.equal('relayVerified' in manifest.peer, false, 'no verdict ⇒ no relayVerified key');
    assert.equal('relayVerified' in self.peer, false);
    assert.equal(peerIdentity.ownOriginVerified(), null);
  });
});

// The OFFER reconciles first, then advertises LAN + pin ---
// Driven through the REAL `handleOffers` with every collaborator injected (the same idiom
// tests/machine-pairing.test.js's case uses) and read back with the real decoder.

const OFFER_CODE = 'BCDF-GHJK';
const OFFER_EXPIRES_AT = 1_760_000_600_000;
/** The rows a live LAN listener reports: the box's LAN https url and the leaf's SHA-256. */
const LAN_ROWS = [{ ip: LAN_IP, port: 3466, url: LAN_URL, fingerprint: FINGERPRINT }];

/** The raw JSON container — the ONLY way to prove a key is ABSENT rather than merely falsy. */
function rawContainer(pairingString) {
  return JSON.parse(Buffer.from(String(pairingString).slice(PAIRING_STRING_PREFIX.length), 'base64url').toString('utf8'));
}

/**
 * A stand-in for lib/lan-pairing-window.js, in its documented public shape (`reconcile` and
 * `state()` both answer `{serving, urls, fingerprint}`). `reconcile()` is the act that brings the
 * listener up, so the stub OPENS the file-level listener seam exactly as the real window does — that
 * is what makes the reconcile-before-selfUrls ordering observable instead of inferred.
 */
function fakeWindow({ bind = [], calls = [] } = {}) {
  const snapshot = () => {
    const rows = lanListener.currentLanListeners();
    return {
      serving: rows.length > 0,
      urls: rows.map((row) => row.url),
      fingerprint: rows.length ? String(rows[0].fingerprint || '') : '',
    };
  };
  return {
    reconcile: async () => { calls.push('reconcile'); stubLanListeners(bind); return snapshot(); },
    state: snapshot,
  };
}

/**
 * Drive the REAL offer handler once. `urlSource` is wrapped so a test can assert the ORDER in which
 * the handler read the dial list relative to the window it reconciled.
 */
async function offerOnce({ pool = { hasPool: () => false, members: () => [] }, urlSource, window = null, calls = [] } = {}) {
  const sent = [];
  pairingApi.configure({
    pool,
    pairing: { createOffer: async () => ({ ok: true, code: OFFER_CODE, expiresAt: OFFER_EXPIRES_AT }) },
    machineSelf: { current: () => ({ displayName: 'lan-box' }) },
    selfUrls: () => { calls.push('selfUrls'); return urlSource(); },
    lanPairingWindow: window,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await pairingApi.handleOffers({}, {});
  assert.equal(sent.length, 1, 'the offer handler answers exactly once');
  return sent[0];
}

/**
 * The invariant, written down once and asserted (never assumed): every LAN listener url a pairing
 * string advertises is accompanied by that listener's pin. This closes that hole, so it is
 * checked on the raw container rather than through `decodePairingString`'s forgiving view.
 */
function assertLanUrlsCarryTheirPin(pairingString, listenerRows) {
  const raw = rawContainer(pairingString);
  const urls = new Set((listenerRows || []).map((row) => String(row.url || '')));
  const advertised = (Array.isArray(raw.u) ? raw.u : []).filter((url) => urls.has(String(url)));
  for (const row of listenerRows || []) {
    if (!advertised.includes(String(row.url))) continue;
    assert.equal(raw.f, String(row.fingerprint), `${row.url} is advertised, so its pin rides the same string`);
  }
}

test('the offer reconciles the window BEFORE it reads selfUrls(), so the listener is up when the dial list is built', async () => {
  const calls = [];
  stubLanListeners([]); // nothing bound yet: reconcile is the only thing that can bring it up
  machinePoolApi.configure({ listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }], publicOrigin: () => ORIGIN });
  const window = fakeWindow({ bind: LAN_ROWS, calls });

  const { status, payload } = await offerOnce({ urlSource: machinePoolApi.selfUrls, window, calls });

  assert.equal(status, 201);
  assert.deepEqual(calls, ['reconcile', 'selfUrls'], 'the window is reconciled first, and the url read happens strictly after it');
  assert.deepEqual(payload.candidates, [LAN_URL, BOUND_URL, ORIGIN_URL], 'and that read really did see the just-bound listener');
});

test('an unpooled box with a live offer decodes to a LAN-first `u` list whose `f` is the listener fingerprint', async () => {
  stubLanListeners([]);
  machinePoolApi.configure({ listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }], publicOrigin: () => ORIGIN });

  const { payload } = await offerOnce({ urlSource: machinePoolApi.selfUrls, window: fakeWindow({ bind: LAN_ROWS }) });

  const decoded = decodePairingString(payload.pairingString);
  assert.equal(decoded.instanceId, 'self-1', 'the string is this box\'s own (the injected identity seam)');
  assert.equal(decoded.urls[0], LAN_URL, 'the LAN https url leads the dial list');
  assert.deepEqual(decoded.urls, [LAN_URL, BOUND_URL, ORIGIN_URL]);
  assert.equal(decoded.fingerprint, FINGERPRINT, 'the pin is the leaf of the listener that was just bound');
  assert.equal(rawContainer(payload.pairingString).f, FINGERPRINT, 'written in the canonical 64-lowercase-hex form');
  assertLanUrlsCarryTheirPin(payload.pairingString, LAN_ROWS);
});

test('with no LAN listener bound the offer advertises no LAN url and omits `f` entirely', async () => {
  stubLanListeners([]);
  machinePoolApi.configure({ listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }], publicOrigin: () => ORIGIN });
  // reconcile ran and bound nothing (no private address, or no TLS material): the window's honest
  // empty answer — an empty string, NEVER a placeholder.
  const { payload } = await offerOnce({ urlSource: machinePoolApi.selfUrls, window: fakeWindow({ bind: [] }) });

  assert.deepEqual(payload.candidates, [BOUND_URL, ORIGIN_URL], 'no listener ⇒ the LAN url is not a candidate either');
  assert.equal(payload.candidates.includes(LAN_URL), false);
  const raw = rawContainer(payload.pairingString);
  assert.equal('f' in raw, false, "the KEY is absent — never `f: \"\"`, which a reader could mistake for a pin");
  assert.equal(raw.u.includes(LAN_URL), false, 'and no LAN url rides the string it was omitted from');
  assert.equal(decodePairingString(payload.pairingString).fingerprint, '');
  assertLanUrlsCarryTheirPin(payload.pairingString, []);

  // The same box with the seam UNWIRED (a bare harness, or a boot that never assigned the window) is
  // held to the same rule: nothing reconciles, so nothing is claimed.
  const bare = await offerOnce({ urlSource: machinePoolApi.selfUrls });
  assert.equal('f' in rawContainer(bare.payload.pairingString), false, 'no window ⇒ no pin to write');
});

test('reach.reason still reports honestly — bound_listener / no_bound_listener / loopback_only — window or not', async () => {
  const cases = [
    {
      label: 'bound_listener',
      listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }],
      candidates: [BOUND_URL],
      reason: 'bound_listener',
      state: 'candidate_available',
    },
    {
      label: 'no_bound_listener',
      listeners: () => [],
      candidates: [],
      reason: 'no_bound_listener',
      state: 'setup_required',
    },
    {
      label: 'loopback_only',
      listeners: () => [{ host: ['127', '0', '0', '1'].join('.'), port: 3456, scheme: 'http' }],
      candidates: [],
      reason: 'loopback_only',
      state: 'setup_required',
    },
  ];
  for (const item of cases) {
    machinePoolApi.configure({ listeners: item.listeners, publicOrigin: () => '' });
    stubLanListeners([]);
    // With a window that reconciled to nothing, and with no window seam at all: the reason is the
    // listener read's own answer, never something this file re-derives.
    for (const window of [fakeWindow({ bind: [] }), null]) {
      const { payload } = await offerOnce({ urlSource: machinePoolApi.selfUrls, window });
      assert.deepEqual(payload.candidates, item.candidates, `${item.label}: candidates unchanged`);
      assert.deepEqual(payload.reach, { state: item.state, reason: item.reason }, `${item.label}: reason unchanged`);
      if (item.candidates.length) {
        assert.equal(String(payload.pairingString).startsWith(PAIRING_STRING_PREFIX), true, `${item.label}: a dialable box still mints the string`);
      } else {
        assert.equal(payload.pairingString, '', `${item.label}: no candidates ⇒ no copyable string`);
      }
    }
  }
});

test('a pooled machine\'s offer is unchanged apart from carrying `f`', async () => {
  // On a pooled box the listener is already up at boot, so its urls are advertised either way.
  stubLanListeners(LAN_ROWS);
  machinePoolApi.configure({ listeners: () => [{ host: LAN_IP, port: 3556, scheme: 'http' }], publicOrigin: () => ORIGIN });
  const pool = { hasPool: () => true, members: () => [] };

  const withPin = await offerOnce({ pool, urlSource: machinePoolApi.selfUrls, window: fakeWindow({ bind: LAN_ROWS }) });
  const withoutPin = await offerOnce({ pool, urlSource: machinePoolApi.selfUrls });

  assert.equal(withPin.status, 201);
  assert.deepEqual(withPin.payload.candidates, withoutPin.payload.candidates, 'the dial list is the unpinned one');
  assert.deepEqual(withPin.payload.reach, withoutPin.payload.reach);
  assert.equal(withPin.payload.code, withoutPin.payload.code);
  assert.equal(withPin.payload.expiresAt, withoutPin.payload.expiresAt);

  const before = rawContainer(withoutPin.payload.pairingString);
  const after = rawContainer(withPin.payload.pairingString);
  assert.deepEqual(Object.keys(after).sort(), ['c', 'f', 'i', 'n', 'u', 'v'], 'the pinned string adds exactly one key');
  assert.equal('f' in before, false, 'and the unpinned string had none');
  const { f, ...rest } = after;
  assert.equal(f, FINGERPRINT);
  assert.deepEqual(rest, before, 'every other field is byte-for-byte what the pooled offer always carried');
  assertLanUrlsCarryTheirPin(withPin.payload.pairingString, LAN_ROWS);
});
