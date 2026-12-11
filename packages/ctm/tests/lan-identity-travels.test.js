'use strict';

// A BOX'S LAN PIN, MEMBER KEY AND RELAY ORIGINS TRAVEL WITH THE
// ROSTER TO EVERY MEMBER.
//
// THE DEFECT THIS PINS. The pin a box publishes for its own LAN leaf (`lanTls`, its `spki`
// included) and the `peer` block (`memberKey` + `relayOrigins`) were served by SOME lanes and silently
// dropped by others: the directory PAGE row, the member LOOKUP answer and the roster-sync READ-BACK
// each carried a member's address facts but not its identity facts, so a hub that learned a peer from
// one of those lanes could never pin a dial to it (a member stayed
// unreachable through the hub that held its row). And the roster PUSH receiver wrote whatever a
// pushing member claimed for a THIRD party's pin, so any pool member could rewrite the fleet's view of
// another machine's leaf.
//
// THE LANES THIS FILE HOLDS TO ONE CONTRACT. Every lane below is fed the SAME member row
// `{lanTls:{fingerprint, spki, urls}, peer:{memberKey, relayOrigins}}` and must hand it back
// UNCHANGED: the closed wire projection, the directory page row, the pinned lookup answer, the roster
// read, the store, the roster-sync read-back and the roster-push receiver. A malformed `spki` or
// `memberKey` is dropped on every one of them, never stored. The lanes are a TABLE — adding a lane
// that drops a field (or invents one) fails the table, which is the point.
//
// The sender-authentication fact is recorded, not assumed. The
// receiver CAN know the authenticated source of a roster push: `lib/auth-context.js` `resolveAuth`
// mints `req.ctmAuth.peerInstanceId` from the pool secret / env bearer the sender presents
// (`X-CTM-Sync-Peer`, `buildPeerControlHeaders`), never from a body, a header or a query — so the
// roster CASE is bound with it and nothing here had to stop. A push with NO authenticated source (a
// bare harness, or a direct `db.replaceRosterMachines` caller such as `lib/pool-adopt.js` /
// `lib/machine-registry-rotation.js`) keeps the pre-change permissive rule, which is what those
// callers' own tests assert (`tests/lan-advertise.test.js`).
//
// Tier: unit. A real cloned temp DB (tests/helpers/temp-db.js) is driven in-process — the db.js
// specifier is built with path.join(__dirname, ...) so this file never carries a bare heavy
// `require('../db')`. No port is bound, no name is resolved and no private literal is written
// (addresses are assembled at runtime, RFC 5737 TEST-NET-1).
//
// @test-inputs: ../lib/api/machine-pool.js ../lib/population-directory.js ../lib/population-directory-rows.js ../lib/population-roster-sync.js ../lib/population-self-record.js ../lib/peer-transport.js ../db/parts/14-record-sync.js ../db.js helpers/temp-db.js ../lib/api/machine-pool/ ../lib/peer-transport/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const machinePoolApi = require('../lib/api/machine-pool');
const directoryModule = require('../lib/population-directory');
const rowsModule = require('../lib/population-directory-rows');
const rosterSyncModule = require('../lib/population-roster-sync');
const selfRecordModule = require('../lib/population-self-record');
const peerTransport = require('../lib/peer-transport');
const recordSync = require('../db/parts/14-record-sync');
const db = require(path.join(__dirname, '..', 'db.js'));

// Neutral fixture identities only: the pre-commit privacy scan rejects real machine names and IPs.
const SELF = 'ctm-2b-self-fixture';
const COORD = 'ctm-2b-coord-fixture';
const MEMBER = 'ctm-2b-member-fixture';
const THIRD = 'ctm-2b-third-fixture';
const POOL_ID = 'pool-fixture-lan-identity';
const AUTHORITY = 'owner-fixture-1';
// RFC 5737 TEST-NET-1: documentation addresses that can never be dialled.
const COORD_URL = 'https://192.0.2.70:3466';
const MEMBER_URL = 'https://192.0.2.71:3466';
const THIRD_URL = 'https://192.0.2.72:3466';
const MEMBER_LAN_URL = 'https://192.0.2.73:3466';
const OTHER_LAN_URL = 'https://192.0.2.74:3466';
const RELAY_ORIGIN = 'https://relay-a.2b.example.test';
const OTHER_ORIGIN = 'https://relay-b.2b.example.test';
const FINGERPRINT = 'a1'.repeat(32);
const OTHER_FINGERPRINT = 'c3'.repeat(32);
const SPKI = 'b2'.repeat(32);
const OTHER_SPKI = 'd4'.repeat(32);
const CURRENT_TOKEN = 'ctmpool1_2b.token';

/** base64 of an Ed25519 SPKI DER — the only shape `_normalizeMemberKey`/`_isEd25519MemberKey` accept. */
function memberKeyOf() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}
const MEMBER_KEY = memberKeyOf();
const OTHER_KEY = memberKeyOf();

/** The one block every lane must carry: a pin WITH its key hash, and a peer block with its origins. */
const GOOD_LAN_TLS = { fingerprint: FINGERPRINT, spki: SPKI, urls: [MEMBER_LAN_URL] };
const GOOD_PEER = { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] };
const OTHER_LAN_TLS = { fingerprint: OTHER_FINGERPRINT, spki: OTHER_SPKI, urls: [OTHER_LAN_URL] };
const OTHER_PEER = { memberKey: OTHER_KEY, relayOrigins: [OTHER_ORIGIN] };
/** The malformed shapes: a spki that is not 64-hex, a memberKey that is not an Ed25519 SPKI DER. */
const BAD_LAN_TLS = { fingerprint: FINGERPRINT, spki: 'NOT-A-SPKI', urls: [MEMBER_LAN_URL] };
const BAD_PEER = { memberKey: 'not-a-member-key', relayOrigins: [RELAY_ORIGIN] };

/** The member row the table feeds every lane: identity/reach facts plus the three closed fields. */
function inputRow({ lanTls = GOOD_LAN_TLS, peer = GOOD_PEER } = {}) {
  return { instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], lanTls, peer };
}

/** The two blocks a lane's answer carries — a missing block is `null`, never a shape the lane invented. */
function blocksOf(value) {
  const source = value && typeof value === 'object' ? value : {};
  return { lanTls: source.lanTls || null, peer: source.peer || null };
}

function assertCarried(value, label) {
  const { lanTls, peer } = blocksOf(value);
  assert.deepEqual(lanTls, { fingerprint: FINGERPRINT, spki: SPKI, urls: [MEMBER_LAN_URL] },
    `${label}: the pin (with its spki) travels unchanged`);
  assert.deepEqual(peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
    `${label}: the peer block (memberKey + relay origins) travels unchanged`);
}

function assertMalformedDropped(value, label) {
  const { lanTls, peer } = blocksOf(value);
  assert.equal(peer, null, `${label}: a malformed memberKey is dropped, never stored`);
  assert.ok(!lanTls || lanTls.spki === undefined,
    `${label}: a malformed spki is dropped, never stored (got ${JSON.stringify(lanTls)})`);
  if (lanTls) {
    assert.deepEqual(lanTls, { fingerprint: FINGERPRINT, urls: [MEMBER_LAN_URL] },
      `${label}: the legacy fingerprint+urls block is what remains`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * The wiring each lane needs — the REAL modules over a REAL cloned temp DB.
 * ---------------------------------------------------------------------------------------------- */

/** A pool surface with the membership/roster writes `applyMemberUpsert` and the push receiver make. */
function memberPool() {
  const members = [];
  return {
    poolId: () => POOL_ID,
    isMember: (id) => members.includes(String(id)),
    members: () => [...members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !members.includes(wanted)) members.push(wanted); return [...members]; },
    removeMember: async () => [...members],
    setMembers: async () => [...members],
    setRosterVersion: async (version) => version,
    rosterVersion: () => ({ revision: 1 }),
    bumpRoster: async () => ({ revision: 2, updatedAt: 10, by: SELF }),
    isNewer: () => true,
    isCurrent: (bearer) => bearer === CURRENT_TOKEN,
    token: () => CURRENT_TOKEN,
  };
}

/** The pool the roster READ is filtered by: this fixture machine is one of its members. */
function rosterPool() {
  return { ...memberPool(), isMember: () => true, members: () => [MEMBER, COORD] };
}

/** The directory core, wired the way server/init/13.js wires it (the live assignment + a row store). */
function configureDirectory({ coordinator = COORD, rows = () => [] } = {}) {
  directoryModule.configure({
    configuration: () => ({
      configured: true, revision: 1, updatedAt: 1,
      assignment: { poolId: POOL_ID, authorityId: AUTHORITY, revision: 1, coordinatorIds: [coordinator] },
    }),
    listRows: typeof rows === 'function' ? rows : () => rows,
    isPoolMember: () => true,
    selfInstanceId: () => SELF,
    fetchImpl: null,
  });
}

/** The pool API surface, wired with the real db and the smallest honest pool. */
function configurePoolApi({ pool = null } = {}) {
  machinePoolApi.configure({
    db,
    pool: pool || memberPool(),
    machineSelf: null,
    registry: { noteRegistryChanged: () => {} },
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: () => {},
    listeners: () => [],
    publicOrigin: () => '',
  });
}

/** The store's own write, exactly as a receiver performs it. */
function writeRow({ lanTls, peer }) {
  db.upsertMachineRow({
    instanceId: MEMBER, url: MEMBER_URL, urls: [MEMBER_URL], displayName: 'member-fixture', lanTls, peer,
  });
}

const storedRow = (id) => db.listMachineRows().find((row) => row.instanceId === id) || null;

/** One real `POST /api/pool/roster` push through the handler, over the real db. */
async function pushRoster(body, { auth = null, token = CURRENT_TOKEN, pool = null } = {}) {
  const sent = [];
  machinePoolApi.configure({
    db,
    pool: pool || memberPool(),
    machineSelf: null,
    registry: { noteRegistryChanged: () => {} },
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    listeners: () => [],
    publicOrigin: () => '',
  });
  await machinePoolApi.handleRosterPost({
    headers: { authorization: `Bearer ${token}` },
    // The wall's verdict: `authenticated` is what `_authenticatedSourceId` reads, never the mere
    // presence of the field (see the "no authenticated source" cases below).
    ctmAuth: auth || { scopes: new Set(['peer-control']) },
  }, {});
  assert.equal(sent.length, 1, 'the handler answered exactly once');
  return sent[0];
}

/** The principal the LAN sync lane presents: the peer-control scope PLUS the wall's authenticated id. */
const authenticatedAs = (instanceId) => ({
  scopes: new Set(['peer-control']), authenticated: true, peerInstanceId: instanceId,
});

/* ================================================================================================
 * THE PROJECTION PARITY TABLE
 * ============================================================================================== */

test('lib/population-directory.js re-exports the row module verbatim (the cap-driven split moved code, not rules)', () => {
  // lib/population-directory.js was 1549 lines when a change pushed it past its 1500-line cap; the row
  // gates moved into lib/population-directory-rows.js. The directory's exports are unchanged apart
  // from the peer wire gate it now re-exports for the roster-sync read-back, and every re-export must
  // be the SAME function — no caller can ever see two versions of the pin/peer rule.
  for (const name of ['isStrictId', 'normalizeMemberUrls', 'normalizeLanTlsBlock', 'normalizeMember', 'projectRow']) {
    assert.equal(directoryModule[name], rowsModule[name], `${name} is the row module's own function`);
  }
  assert.equal(directoryModule.normalizePeerBlock, rowsModule.normalizePeerPinBlock,
    'the peer wire gate is re-exported under its historical name and is the row module function');
  for (const name of ['MAX_MEMBER_URLS', 'MAX_URL_LENGTH']) {
    assert.equal(directoryModule[name], rowsModule[name], `${name} is the row module's own constant`);
  }
  // Nothing was lost in the move: every helper the split took out lives in the new module.
  for (const name of [
    'MAX_DISPLAY_NAME_LENGTH', 'MAX_LAN_TLS_URLS', 'LAN_TLS_FINGERPRINT_RE', 'STRICT_ID_RE',
    '_pinComparable', '_dialUrlsFor', '_cachedFacts', 'attestedMember', 'normalizePeerPinBlock',
  ]) {
    assert.ok(rowsModule[name] !== undefined, `${name} lives in lib/population-directory-rows.js`);
  }
});

/** Every lane: a member row in, a value carrying `lanTls`/`peer` out. */
const LANES = [
  {
    name: 'the closed wire projection (normalizeMember)',
    run: async (row) => directoryModule.normalizeMember(row),
  },
  {
    name: 'the directory page row (projectRow)',
    run: async (row) => directoryModule.projectRow(row),
  },
  {
    name: 'the pinned lookup answer (lookupMember)',
    run: async (row) => {
      configureDirectory({ rows: () => [{ instanceId: COORD, url: COORD_URL, urls: [COORD_URL], enabled: 1 }] });
      // The answer crosses the wire: the row is what JSON put back together on this side.
      const wireRow = JSON.parse(JSON.stringify(row));
      const answer = await directoryModule.lookupMember(MEMBER, {
        transport: { getDirectory: async () => ({ ok: true, status: 200, body: { members: [wireRow] } }) },
      });
      assert.equal(answer.ok, true, `lookupMember answered ${JSON.stringify(answer)}`);
      return answer.member;
    },
  },
  {
    name: 'the roster read (rosterMembers)',
    run: async (row) => {
      writeRow(row);
      configurePoolApi({ pool: rosterPool() });
      const members = machinePoolApi.rosterMembers();
      return members.find((member) => member.instanceId === MEMBER) || null;
    },
  },
  {
    name: 'the store (upsertMachineRow + listMachineRows)',
    run: async (row) => {
      writeRow(row);
      return storedRow(MEMBER);
    },
  },
  {
    name: 'the roster-sync read-back (_applyLearnedRows)',
    run: async (row) => {
      configureDirectory({ rows: () => db.listMachineRows() });
      const pool = memberPool();
      const pageRow = { instanceId: MEMBER, displayName: 'member-fixture', urls: [MEMBER_URL], rev: 3, lanTls: row.lanTls, peer: row.peer };
      const sync = rosterSyncModule.createRosterSync({
        configuration: () => ({
          configured: true, revision: 1, updatedAt: 1,
          assignment: { poolId: POOL_ID, authorityId: AUTHORITY, revision: 1, coordinatorIds: [COORD] },
        }),
        selfInstanceId: () => SELF,
        selfRecord: () => ({ instanceId: SELF, urls: [COORD_URL], rev: 1 }),
        peerHeaders: () => ({}),
        announceToPrimary: async () => ({ state: 'ok', code: 'directory_member_applied', sent: 1 }),
        readDirectory: async () => ({ status: 200, rows: [pageRow], etag: '"pd-2b"' }),
        now: () => 1000,
      });
      sync.configure({ db, pool });
      const tick = await sync.tick();
      assert.equal(tick.applied, 1, `the read-back applied the row (${JSON.stringify(tick)})`);
      return storedRow(MEMBER);
    },
  },
  {
    name: 'the roster push receiver (replaceRosterMachines)',
    run: async (row) => {
      configureDirectory();
      const res = await pushRoster({
        version: { revision: 2 },
        members: [{
          instanceId: MEMBER, displayName: 'member-fixture', url: MEMBER_URL, urls: [MEMBER_URL],
          lanTls: row.lanTls, peer: row.peer,
        }],
      }, { auth: authenticatedAs(MEMBER) });
      assert.equal(res.status, 200, `the push applied: ${JSON.stringify(res.payload)}`);
      assert.equal(res.payload.applied, true, JSON.stringify(res.payload));
      return storedRow(MEMBER);
    },
  },
];

for (const lane of LANES) {
  test(`${lane.name} carries the member's pin and its peer block`, async () => {
    await withClonedDb(async () => {
      assertCarried(await lane.run(inputRow()), lane.name);
    });
  });

  test(`${lane.name} drops a malformed spki / memberKey`, async () => {
    await withClonedDb(async () => {
      assertMalformedDropped(await lane.run(inputRow({ lanTls: BAD_LAN_TLS, peer: BAD_PEER })), lane.name);
    });
  });
}

test('the roster SELF row is the record the machine mints for itself, block for block', async () => {
  // The self row's `lanTls`/`peer` come from `selfRecordNow()` — the ONE function that owns this
  // machine's own facts — so the row and the record can never disagree. The live half (a REAL
  // listener's fingerprint + spki reaching the record) is pinned by tests/lan-spki-pin.test.js
  // and tests/lan-advertise.test.js; here the record's own seam is fed directly.
  const record = selfRecordModule.selfRecord({
    instanceId: () => MEMBER,
    displayName: () => 'member-fixture',
    selfUrls: () => [MEMBER_LAN_URL],
    lanTls: () => GOOD_LAN_TLS,
    peerBlock: () => GOOD_PEER,
    revStore: null,
  });
  assertCarried(record, 'the self record');

  // A malformed spki is dropped by the record's own gate. A malformed memberKey is NOT: the record's
  // `normalizePeerBlock` checks the shape (present, bounded) and the Ed25519 crypto check is the WIRE
  // and STORE rule — `normalizePeerBlock` (below) and `db/parts/14-record-sync.js` `_normalizeMemberKey`
  // — so the record is what carries it and the store is what refuses to keep it.
  const dropped = selfRecordModule.selfRecord({
    instanceId: () => MEMBER,
    displayName: () => 'member-fixture',
    selfUrls: () => [MEMBER_LAN_URL],
    lanTls: () => BAD_LAN_TLS,
    peerBlock: () => BAD_PEER,
    revStore: null,
  });
  assert.deepEqual(dropped.lanTls, { fingerprint: FINGERPRINT, urls: [MEMBER_LAN_URL] },
    'the self record drops a malformed spki, keeping the legacy block');
  assert.equal(directoryModule.normalizePeerBlock(BAD_PEER), null,
    'the wire gate the record’s peer block must pass drops a malformed memberKey');

  // …and the roster's own self row is that record, copied: no lane re-derives or trims the block.
  await withClonedDb(async () => {
    configurePoolApi({ pool: rosterPool() });
    const self = machinePoolApi.selfRecordNow();
    const selfRow = machinePoolApi.rosterMembers().find((member) => member.instanceId === self.instanceId) || null;
    if (selfRow) {
      assert.deepEqual(selfRow.lanTls || null, self.lanTls || null, 'the roster self row carries the record’s pin');
      assert.deepEqual(selfRow.peer || null, self.peer || null, 'the roster self row carries the record’s peer block');
    }
  });
});

/* ================================================================================================
 * WHO MAY REPLACE A STORED THIRD-PARTY PIN
 * ============================================================================================== */

/** Store a row holding pin A / key A, so a push of block B is a visible replacement. */
function seedThirdParty({ lanTls = GOOD_LAN_TLS, peer = GOOD_PEER } = {}) {
  db.upsertMachineRow({ instanceId: THIRD, url: THIRD_URL, urls: [THIRD_URL], displayName: 'third-fixture', lanTls, peer });
}

const pushForThird = (lanTls = OTHER_LAN_TLS) => ({
  version: { revision: 2 },
  members: [{ instanceId: THIRD, displayName: 'third-fixture', url: THIRD_URL, urls: [THIRD_URL], lanTls }],
});

test('another pool member’s push leaves a stored THIRD PARTY pin in place', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();
    const before = recordSync.peerKeyConflictCount();

    const res = await pushRoster(pushForThird(), { auth: authenticatedAs(MEMBER) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, GOOD_LAN_TLS, 'a non-coordinator never rewrites a third party’s pin');
    assert.deepEqual(storedRow(THIRD).peer, GOOD_PEER, 'and never rewrites its peer block either');
    assert.equal(recordSync.peerKeyConflictCount(), before, 'the peer CASE is guarded, not counted here');
  });
});

test('another pool member’s push cannot SET a pin on a third party’s row that has none', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    db.upsertMachineRow({ instanceId: THIRD, url: THIRD_URL, urls: [THIRD_URL], displayName: 'third-fixture' });

    const res = await pushRoster(pushForThird(), { auth: authenticatedAs(MEMBER) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.equal(storedRow(THIRD).lanTls, null, 'a peer’s claim about ANOTHER machine’s leaf is never adopted');
  });
});

test('the COORDINATOR’s push replaces a stored third-party pin (the roster authority)', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();

    const res = await pushRoster(pushForThird(), { auth: authenticatedAs(COORD) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, OTHER_LAN_TLS, 'the roster authority may re-publish a member’s pin');
  });
});

test('a push of the row’s OWN instance replaces its own pin', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();

    const res = await pushRoster(pushForThird(), { auth: authenticatedAs(THIRD) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, OTHER_LAN_TLS, 'a machine may always re-publish its own leaf');
  });
});

test('the coordinator’s own live self block still lands — the lane that heals a moved box', async () => {
  await withClonedDb(async () => {
    configureDirectory();

    const res = await pushRoster({
      version: { revision: 2 },
      members: [{ instanceId: COORD, displayName: 'coord-fixture', url: COORD_URL, urls: [COORD_URL], lanTls: OTHER_LAN_TLS, peer: OTHER_PEER }],
    }, { auth: authenticatedAs(COORD) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(COORD).lanTls, OTHER_LAN_TLS, 'a pin on a row that had none is written');
    assert.deepEqual(storedRow(COORD).peer, OTHER_PEER);
  });
});

test('a push carrying NO lanTls never erases the stored one (the {} sentinel)', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();

    const res = await pushRoster({
      version: { revision: 2 },
      members: [{ instanceId: THIRD, displayName: 'third-fixture', url: THIRD_URL, urls: [THIRD_URL] }],
    }, { auth: authenticatedAs(COORD) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, GOOD_LAN_TLS, 'an absent block keeps the stored pin');
  });
});

test('a push with NO authenticated source keeps the pre-change permissive rule', async () => {
  // The direct `db.replaceRosterMachines` callers (lib/pool-adopt.js:113, lib/machine-registry-rotation.js:131)
  // and the LAN sync harnesses pass no `ctmAuth` at all: their rows are the LOCAL owner's own store, not
  // a third party's claim, so the receiver keeps writing what it is handed (tests/lan-advertise.test.js
  // asserts exactly that). This is unreachable through `POST /api/pool/roster`: a request whose
  // `ctmAuth` carried no peer-control scope is refused 403 before the CASE is ever bound.
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();

    const res = await pushRoster(pushForThird(), { auth: { scopes: new Set(['peer-control']) } });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, OTHER_LAN_TLS, 'no authenticated source ⇒ the pre-change write');
  });
});

test('a mismatching ctmAuth is never a source — the wall’s verdict is what `authenticated` names', async () => {
  // `peerInstanceId` without `authenticated === true` is NOT an authenticated source: an unauthenticated
  // request cannot claim a machine identity by filling the field in. The route refuses such a request
  // before this handler runs (no peer-control scope ⇒ 403 peer_only), which the sibling case above pins.
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();

    const res = await pushRoster(pushForThird(), {
      auth: { scopes: new Set(['peer-control']), authenticated: false, peerInstanceId: MEMBER },
    });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).lanTls, OTHER_LAN_TLS, 'an unauthenticated field is not a source');
  });
});

test('the peer block is pinned — even the coordinator’s push cannot replace a stored key', async () => {
  await withClonedDb(async () => {
    configureDirectory();
    seedThirdParty();
    const before = recordSync.peerKeyConflictCount();

    const res = await pushRoster({
      version: { revision: 2 },
      members: [{ instanceId: THIRD, displayName: 'third-fixture', url: THIRD_URL, urls: [THIRD_URL], peer: OTHER_PEER }],
    }, { auth: authenticatedAs(COORD) });

    assert.equal(res.status, 200, JSON.stringify(res.payload));
    assert.deepEqual(storedRow(THIRD).peer, GOOD_PEER, 'a roster push is not a re-pin channel');
    assert.equal(recordSync.peerKeyConflictCount(), before + 1, 'the refused write is counted, not silently ignored');
  });
});

/* ================================================================================================
 * A REFUSAL NAMES ITS CAUSE (the ladder half; the store half lives in
 * tests/population-interest-relay.test.js, which landed)
 * ============================================================================================== */

test('the announce ladder carries the direct dial’s transport cause out of the refusal', async () => {
  configureDirectory({ rows: () => [{ instanceId: COORD, url: COORD_URL, urls: [COORD_URL], enabled: 1 }] });

  const result = await directoryModule.announceToPrimary({
    assignment: { poolId: POOL_ID, authorityId: AUTHORITY, revision: 1, coordinatorIds: [COORD] },
    member: { instanceId: MEMBER, urls: [MEMBER_URL] },
    transport: {
      postMember: async () => ({
        ok: false, status: 0, body: null, code: 'directory_transport_failed', cause: 'machine_tls_pin_mismatch',
      }),
    },
  });

  assert.equal(result.code, 'directory_transport_failed', `the collapse is unchanged (${JSON.stringify(result)})`);
  assert.equal(result.cause, 'machine_tls_pin_mismatch', 'the underlying transport code rides out with the refusal');
});

test('the directory read carries the cause too, and invents none when there is none', async () => {
  configureDirectory({ rows: () => [{ instanceId: COORD, url: COORD_URL, urls: [COORD_URL], enabled: 1 }] });

  const refused = await directoryModule.readDirectory({
    transport: { getDirectory: async () => ({ ok: false, status: 0, body: null, code: 'directory_transport_failed', cause: 'ECONNREFUSED' }) },
  });
  assert.equal(refused.status, 0);
  assert.equal(refused.code, 'directory_transport_failed');
  assert.equal(refused.cause, 'ECONNREFUSED', 'a pin mismatch and a refused socket are told apart');

  const bare = await directoryModule.readDirectory({
    transport: { getDirectory: async () => ({ ok: false, status: 0, body: null, code: 'directory_transport_failed' }) },
  });
  assert.equal(bare.code, 'directory_transport_failed');
  assert.equal('cause' in bare, false, 'nothing is invented for a fault that names no cause');
});

/* ================================================================================================
 * Follow-up: the wildcard-bind advertiser applies the LAN listener’s OWN interface
 * decision — dropping a non-hardware-backed bridge and ordering by rank — and keeps today’s raw
 * enumeration when no registry has been loaded.
 * ============================================================================================== */

/** The dialable IPv4s of the host’s own table, with the interface each came from (the module’s read). */
function hostAddressTable() {
  const owner = new Map(); // address -> interface name (first writer wins, as the module’s dedup does)
  for (const [name, entries] of Object.entries(os.networkInterfaces() || {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || entry.internal) continue;
      if (String(entry.family) !== 'IPv4' && String(entry.family) !== '4') continue;
      if (!entry.address || !machinePoolApi.isDialableIPv4(entry.address, entry.netmask)) continue;
      if (!owner.has(entry.address)) owner.set(entry.address, name);
    }
  }
  return owner;
}

test('_interfaceIps drops an interface the registry calls non-hardware-backed and orders by rank', () => {
  const raw = machinePoolApi._interfaceIps(null); // today’s behaviour: raw enumeration, address-sorted
  const owner = hostAddressTable();

  // 1. A registry that rejects every interface advertises nothing at all.
  assert.deepEqual(machinePoolApi._interfaceIps({ hardwareBacked: () => false, rank: () => 0 }), [],
    'a non-hardware-backed bridge (docker0, a VM bridge) is never advertised');

  // 2. A registry that accepts everything and ranks nothing is EXACTLY today’s list — no reordering,
  //    no drop, and no address invented.
  assert.deepEqual(machinePoolApi._interfaceIps({ hardwareBacked: () => true, rank: () => 0 }), raw,
    'a registry with no opinion changes nothing');

  // 3. Rank decides the order: the interface owning the LAST address of the raw list is ranked first,
  //    so its addresses lead (address-sorted within the group) and the rest follow.
  const tail = raw.length ? owner.get(raw[raw.length - 1]) : '';
  if (tail) {
    const leading = raw.filter((address) => owner.get(address) === tail).sort((a, b) => a.localeCompare(b));
    const rest = raw.filter((address) => owner.get(address) !== tail).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(
      machinePoolApi._interfaceIps({ hardwareBacked: () => true, rank: (name) => (name === tail ? 0 : 1) }),
      [...leading, ...rest],
      'the ranked interface comes first, and nothing is lost',
    );

    // 4. …and a non-hardware-backed interface is dropped from an otherwise complete list.
    assert.deepEqual(
      machinePoolApi._interfaceIps({ hardwareBacked: (name) => name !== tail, rank: () => 0 }),
      rest,
      'the rejected interface contributes no address',
    );
  }

  // 5. A `rank` that throws ranks nothing above anything: the address tiebreak decides, as with none.
  assert.deepEqual(
    machinePoolApi._interfaceIps({ hardwareBacked: () => true, rank: () => { throw new Error('no rank'); } }),
    raw,
    'a broken rank never reorders or drops an address',
  );

  // 6. Whatever registry this process has loaded (none, in this file), the default reader can only
  //    DROP: a filter never invents an address a wildcard bind was not actually serving.
  assert.ok(machinePoolApi._interfaceIps().length <= raw.length, 'the default reader is a filter, never a source');
});

/* ================================================================================================
 * A MEMBER'S MOVED ADDRESS REACHES ANOTHER MEMBER THROUGH THE COORDINATOR READ-BACK.
 *
 * THE GAP THIS COVERS. The `_applyLearnedRows` lane in the table above hands the read-back a pair of
 * rows it has never seen (a new id, then a malformed pin). None MOVES a row the machine ALREADY holds:
 * a peer that changed its dial address must be re-addressed in every member's store. There is no
 * second send site — the coordinator read-back IS the mechanism — so this pins that contract
 * in tests: C serves B at a NEW dial url with the pin moved to match, H runs the REAL
 * `_applyLearnedRows` → the REAL `applyMemberUpsert`, and the pin that travels with the address
 * (`lib/peer-transport.js pinFor`) is the one the moved row now carries.
 *
 * The store here is a FAKE that PERSISTS `lanTls` — unlike the fake in
 * tests/population-interest-relay.test.js, which drops it. Persisting the pin is exactly the fact this
 * case is about, and a fake that dropped it would make the pin assertions below vacuous.
 * ============================================================================================== */

const MOVED_SELF = 'ctm-moved-self-fixture-3456';
const MOVED_PRIMARY = 'ctm-moved-primary-fixture-3456';
const MOVED_B = 'ctm-moved-b-fixture-3456';
// RFC 5737 documentation addresses (TEST-NET-1 / TEST-NET-2): never dialled.
const MOVED_SELF_URL = 'https://192.0.2.80:3466';
const MOVED_OLD_ADDR = 'https://192.0.2.81:3466';
const MOVED_NEW_ADDR = 'https://198.51.100.81:3466';
// The pin is 64 lowercase hex (lib/population-directory-rows.js LAN_TLS_FINGERPRINT_RE).
const MOVED_PIN_F = 'a'.repeat(64);
const MOVED_PIN_SPKI = 'b'.repeat(64);

/**
 * H's store + sync: the REAL roster sync over the REAL directory core, with the page C serves injected.
 * `pageRow` is B's row AS C HOLDS IT; H's own row rides the same page, so the read-back must skip it.
 */
function movedRowHarness(pageRow) {
  const rows = [{
    instanceId: MOVED_B, displayName: 'b-fixture', url: MOVED_OLD_ADDR, urls: [MOVED_OLD_ADDR],
    lanTls: { fingerprint: MOVED_PIN_F, spki: MOVED_PIN_SPKI, urls: [MOVED_OLD_ADDR] }, recordRev: 4, enabled: 1,
  }];
  const oldRow = JSON.parse(JSON.stringify(rows[0]));
  const members = [MOVED_SELF, MOVED_PRIMARY, MOVED_B];
  const db = {
    listMachineRows: () => rows,
    upsertMachineRow: async (row) => {
      const found = rows.find((entry) => entry.instanceId === row.instanceId);
      const target = found || { instanceId: row.instanceId, enabled: 1 };
      target.displayName = row.displayName;
      target.url = row.url;
      target.urls = [...row.urls];
      // The pin MOVES with the address, so this fake STORES it (see the block comment).
      if (row.lanTls) target.lanTls = row.lanTls;
      if (row.peer) target.peer = row.peer;
      if (Number.isSafeInteger(row.recordRev) && row.recordRev > 0) target.recordRev = row.recordRev;
      if (!found) rows.push(target);
      return 1;
    },
  };
  const pool = {
    isMember: (id) => members.includes(String(id)),
    members: () => [...members],
    addMember: async (id) => { const wanted = String(id); if (wanted && !members.includes(wanted)) members.push(wanted); return [...members]; },
    bumpRoster: async () => ({ revision: 2, updatedAt: 10, by: MOVED_SELF }),
  };
  directoryModule.configure({ listRows: () => rows, isPoolMember: (id) => pool.isMember(id) });
  const sync = rosterSyncModule.createRosterSync({
    configuration: () => ({
      configured: true, revision: 1, updatedAt: 1,
      assignment: { poolId: POOL_ID, authorityId: AUTHORITY, revision: 4, coordinatorIds: [MOVED_PRIMARY] },
    }),
    selfInstanceId: () => MOVED_SELF,
    selfRecord: () => selfRecordModule.selfRecord({
      instanceId: () => MOVED_SELF,
      displayName: () => 'moved-self-fixture',
      selfUrls: () => [MOVED_SELF_URL],
      revStore: { get: () => null, set: () => {} },
    }),
    peerHeaders: () => ({ Authorization: `Bearer ${CURRENT_TOKEN}` }),
    announceToPrimary: async () => ({ state: 'ok', code: 'directory_member_applied', sent: 1 }),
    readDirectory: async () => ({
      status: 200,
      rows: [{ instanceId: MOVED_SELF, urls: [MOVED_SELF_URL], rev: 1 }, pageRow],
      etag: '"pd-moved"',
    }),
    now: () => 1000,
  });
  sync.configure({ db, pool });
  return { rows, oldRow, db, pool, sync, stored: () => rows.find((row) => row.instanceId === MOVED_B) };
}

test('a MOVED address replaces H\'s stored row for B through the coordinator read-back, pin and all', async () => {
  const h = movedRowHarness({
    instanceId: MOVED_B, displayName: 'b-fixture', urls: [MOVED_NEW_ADDR], rev: 5,
    lanTls: { fingerprint: MOVED_PIN_F, spki: MOVED_PIN_SPKI, urls: [MOVED_NEW_ADDR] },
  });

  const tick = await h.sync.tick();

  // The read-back really ran, and B's row was applied — not skipped, not failed.
  assert.equal(tick.readStatus, 200, JSON.stringify(tick));
  assert.equal(tick.applied, 1, `B is applied (${JSON.stringify(tick)})`);
  assert.equal(tick.skipped, 0);
  assert.equal(tick.failed, 0);

  // H's stored row MOVED: url, urls, the pin list AND the revision.
  const stored = h.stored();
  assert.equal(stored.url, MOVED_NEW_ADDR, 'the stored row moved to the new dial url');
  assert.deepEqual(stored.urls, [MOVED_NEW_ADDR]);
  assert.deepEqual(stored.lanTls.urls, [MOVED_NEW_ADDR], 'the pin list moved with the address');
  assert.equal(stored.lanTls.fingerprint, MOVED_PIN_F, 'the fingerprint rides along');
  assert.equal(stored.lanTls.spki, MOVED_PIN_SPKI, 'the spki pin rides along');
  assert.equal(stored.recordRev, 5, 'the stored revision advanced to the one C serves');

  // The pin is scoped to the ADDRESS it was published for (lib/peer-transport.js pinFor): the new url is
  // pinned against the moved row, and carries nothing against the row H held before the move.
  assert.ok(peerTransport.pinFor(MOVED_NEW_ADDR, stored), 'the moved address carries the pin');
  assert.equal(peerTransport.pinFor(MOVED_NEW_ADDR, h.oldRow), '', 'a pin never blesses an address it was not published for');
});

test('(DOCUMENTS CURRENT BEHAVIOUR): a moved address at an UNCHANGED rev is refused as stale, and H keeps the address it holds', async () => {
  const h = movedRowHarness({
    instanceId: MOVED_B, displayName: 'b-fixture', urls: [MOVED_NEW_ADDR], rev: 4,
    lanTls: { fingerprint: MOVED_PIN_F, spki: MOVED_PIN_SPKI, urls: [MOVED_NEW_ADDR] },
  });

  const tick = await h.sync.tick();

  assert.equal(tick.readStatus, 200, JSON.stringify(tick));
  assert.equal(tick.applied, 0, 'the equal-rev move is NOT applied');
  assert.equal(tick.skipped, 1, 'it is skipped — not a failure');
  assert.equal(tick.failed, 0);

  // Today's behaviour, pinned: the stored row keeps the OLD address and the OLD revision.
  const stored = h.stored();
  assert.equal(stored.url, MOVED_OLD_ADDR);
  assert.deepEqual(stored.urls, [MOVED_OLD_ADDR]);
  assert.deepEqual(stored.lanTls.urls, [MOVED_OLD_ADDR], 'the pin list did not move either');
  assert.equal(stored.recordRev, 4);
  assert.equal(peerTransport.pinFor(MOVED_NEW_ADDR, stored), '', 'the new address is unpinned on the row H holds');

  // …and the rule the skip comes from NAMES it `stale` (lib/population-directory.js:1084). Surfaced
  // directly, because the tick result folds `stale` into `skipped` and never exposes the label.
  const verdict = await directoryModule.applyMemberUpsert({
    member: {
      instanceId: MOVED_B, displayName: 'b-fixture', urls: [MOVED_NEW_ADDR], rev: 4,
      lanTls: { fingerprint: MOVED_PIN_F, spki: MOVED_PIN_SPKI, urls: [MOVED_NEW_ADDR] },
    },
    db: h.db, pool: h.pool,
  });
  assert.deepEqual(verdict, { applied: false, replayed: false, stale: true });
});
