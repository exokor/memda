'use strict';

// The full
// roster replace must not be able to DELETE a coordinator row, and an EMPTY full replace must be
// refused before any write.
//
// The defect: `db/parts/14-record-sync.js replaceRosterMachines` deletes
// every id in `removable` the pushed `members` does not name, and `removable` is the member's OWN
// previous `pool.members()` — which contains the coordinator. A push that leaves the coordinator out
// (or carries `members: []`) therefore deleted the coordinator's `machines` row, taking the member's
// only off-LAN dial record with it. The fixes:
//   The delete loop never removes self, the authenticated sender, this receiver's assigned
//          coordinator(s), or any `protectIds` id.
//   `members: []` is refused 400 `roster_members_empty` before the version / rows / members
//          writes.
//   The ONE-id delta removal naming the coordinator still deletes it (explicit removal kept).
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js) driven through the REAL receive
// leg `lib/api/machine-pool.js handleRosterPost` → `db.replaceRosterMachines`; no port, no process.env.
//
// @test-inputs: ../lib/api/machine-pool.js ../db/parts/14-record-sync.js ../lib/population-directory.js ../db.js ../lib/api/machine-pool/

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const machinePoolApi = require('../lib/api/machine-pool');
const populationDirectory = require('../lib/population-directory');
const db = require(path.join(__dirname, '..', 'db.js'));

const COORD = 'ctm-coord-a';
const OTHER = 'ctm-member-b';
const COORD_ORIGIN = 'https://coord.r.example.test';
const TOKEN = 'ctmpool1_fixture.token';

/** base64 of an Ed25519 SPKI DER — the only shape `_normalizeMemberKey` accepts. */
function memberKeyOf() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** The pool surface `handleRosterPost` reads, in the smallest honest form. Tracks writes. */
function fakePool({ revision = 1, members = [COORD] } = {}) {
  const state = { revision, members: [...members], setMembersCalls: 0, setVersionCalls: 0 };
  return {
    state,
    poolId: () => 'fixturepool',
    isMember: (id) => state.members.includes(id),
    members: () => [...state.members],
    removeMember: async (id) => { state.members = state.members.filter((m) => m !== id); },
    setMembers: async (ids) => { state.setMembersCalls += 1; state.members = [...ids]; return ids; },
    setRosterVersion: async (next) => { state.setVersionCalls += 1; state.revision = Number(next && next.revision) || state.revision; return { revision: state.revision }; },
    rosterVersion: () => ({ revision: state.revision }),
    isNewer: (a, b) => Number(a && a.revision) > Number(b && b.revision),
    isCurrent: (bearer) => bearer === TOKEN,
  };
}

/** One real `POST /api/pool/roster` push through the handler, over the real db. */
async function pushRoster(body, { pool = fakePool(), auth = { authenticated: true, provenInstanceId: COORD, peerInstanceId: COORD } } = {}) {
  const sent = [];
  machinePoolApi.configure({
    db,
    pool,
    registry: { noteRegistryChanged: () => {} },
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await machinePoolApi.handleRosterPost({ headers: { authorization: `Bearer ${TOKEN}` }, ctmAuth: { scopes: new Set(['peer-control']), ...auth } }, {});
  assert.equal(sent.length, 1, 'the handler answered exactly once');
  return sent[0];
}

/** Pin this receiver's population assignment to `COORD` (the reader `_rosterCoordinatorId` uses). */
function assignCoordinator(ids) {
  populationDirectory.configure({ configuration: () => ({ configured: true, revision: 1, assignment: { coordinatorIds: ids } }) });
}

const rowOf = (id) => db.listMachineRows().find((r) => r.instanceId === id) || null;
const rowBytes = (id) => JSON.stringify(rowOf(id));

test.afterEach(() => populationDirectory._resetForTests());

/* ================================================================================================
 * A full replace that leaves out the coordinator keeps its row byte-identical
 * ============================================================================================== */

test('a full replace omitting the assigned coordinator (a different sender) keeps the coordinator row byte-identical', async () => {
  await withClonedDb(async () => {
    assignCoordinator([COORD]);
    const coordKey = memberKeyOf();
    const otherKey = memberKeyOf();
    const pool = fakePool({ revision: 1, members: [COORD, OTHER] });
    // The roster as the coordinator pushed it: both rows exist here.
    await pushRoster({
      version: { revision: 2 },
      members: [
        { instanceId: COORD, urls: ['https://box-a.lan.example.test:3556'], peer: { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] } },
        { instanceId: OTHER, urls: ['https://box-b.lan.example.test:3656'], peer: { memberKey: otherKey } },
      ],
    }, { pool });
    assert.ok(rowOf(COORD), 'the coordinator row exists before the bad push');
    const before = rowBytes(COORD);

    // A later replace that OMITS the coordinator, sent by a DIFFERENT member. Without protection the
    // delete loop removes COORD (it is in `removable` = the member's previous pool.members()).
    const res = await pushRoster(
      { version: { revision: 3 }, members: [{ instanceId: OTHER, urls: ['https://box-b.lan.example.test:3656'], peer: { memberKey: otherKey } }] },
      { pool, auth: { authenticated: true, provenInstanceId: OTHER, peerInstanceId: OTHER } },
    );
    assert.equal(res.status, 200, `the push applied: ${JSON.stringify(res.payload)}`);
    assert.ok(rowOf(COORD), 'the omitted coordinator row SURVIVES the full replace');
    assert.equal(rowBytes(COORD), before, 'and the coordinator row is byte-identical');
  });
});

test('the authenticated SENDER is never deleted by a full replace it sends', async () => {
  await withClonedDb(async () => {
    // No assignment configured here: only the sender-protection rule can save the row.
    const coordKey = memberKeyOf();
    const pool = fakePool({ revision: 1, members: [COORD] });
    await pushRoster(
      { version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['https://box-a.lan.example.test:3556'], peer: { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] } }] },
      { pool },
    );
    const before = rowBytes(COORD);
    // The coordinator pushes a roster that omits itself (a buggy sender). It must not delete itself.
    const res = await pushRoster({ version: { revision: 3 }, members: [{ instanceId: OTHER, urls: ['https://box-b.lan.example.test:3656'] }] }, { pool });
    assert.equal(res.status, 200, `the push applied: ${JSON.stringify(res.payload)}`);
    assert.ok(rowOf(COORD), 'the authenticated sender row SURVIVES');
    assert.equal(rowBytes(COORD), before, 'and it is byte-identical');
  });
});

/* ================================================================================================
 * An empty full replace is refused before any write
 * ============================================================================================== */

test('members:[] returns 400 roster_members_empty with version, pool members and rows unchanged', async () => {
  await withClonedDb(async () => {
    assignCoordinator([COORD]);
    const coordKey = memberKeyOf();
    const pool = fakePool({ revision: 1, members: [COORD] });
    await pushRoster({ version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['https://box-a.lan.example.test:3556'], peer: { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] } }] }, { pool });
    const before = rowBytes(COORD);
    const versionCallsBefore = pool.state.setVersionCalls;
    const membersCallsBefore = pool.state.setMembersCalls;

    const res = await pushRoster({ version: { revision: 3 }, members: [] }, { pool });
    assert.equal(res.status, 400, `refused: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.error, 'roster_members_empty');
    assert.equal(pool.rosterVersion().revision, 2, 'the roster version is unchanged');
    assert.equal(pool.state.setVersionCalls, versionCallsBefore, 'setRosterVersion was never called');
    assert.equal(pool.state.setMembersCalls, membersCallsBefore, 'setMembers was never called');
    assert.ok(rowOf(COORD), 'no row was deleted');
    assert.equal(rowBytes(COORD), before, 'and the coordinator row is byte-identical');
  });
});

/* ================================================================================================
 * The one-id delta removal still deletes the coordinator (explicit removal kept)
 * ============================================================================================== */

test('a delta removal naming the coordinator still deletes it', async () => {
  await withClonedDb(async () => {
    assignCoordinator([COORD]);
    const coordKey = memberKeyOf();
    const pool = fakePool({ revision: 1, members: [COORD] });
    await pushRoster({ version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['https://box-a.lan.example.test:3556'], peer: { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] } }] }, { pool });
    assert.ok(rowOf(COORD), 'the coordinator row exists before the explicit removal');

    const res = await pushRoster({ version: { revision: 3 }, mode: 'delta', removed: [COORD], upsert: [] }, { pool });
    assert.equal(res.status, 200, `the delta applied: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.mode, 'delta');
    assert.equal(rowOf(COORD), null, 'an explicit removal still deletes the coordinator row');
  });
});
