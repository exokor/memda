'use strict';

// A primary never relays a member's OWN row back to that member.
//
// The defect: the assignment is `coordinatorIds: [P, S]` (primary P, standby S).
// The member S announces its own row to P; P applies it and then relayed the SAME row to its pinned
// standby — S itself. S refuses a row for itself (`directory_member_invalid`), so the relay state read
// `partial`, S never recorded an acknowledgement, and it re-announced every 30 s forever:
//   a "directory announce refused" log line every round.
//
// THE FIX (lib/api/population-directory.js `receiveMemberAnnouncement`): when the announcing member's id
// IS the pinned standby, skip the relay and report `directoryState: {state: 'ok'}`. Every other case —
// no standby, or a member other than the standby — is unchanged.
//
// WHY AN INTEGRATION TEST: the three boxes live IN THIS PROCESS and the code under test is the PRODUCTION
// code — `lib/api/population-directory.js` `receiveMemberAnnouncement` for the receiver, the real
// `lib/population-directory.js` policy (`validateMemberUpsert` / `applyMemberUpsert` / `announceMembership`)
// beneath it, and the canonical split-test fixtures
// (`tests-integration/population-directory.test/parts/01-make-rows`) for the row tables, the pool store
// and the recording transport. The ONLY fake is the socket: `postMember` routes a lane call to the box
// the dialled url names, over that box's REAL receiver, as the box that dialled (the identity the HTTP
// route reads from `req.ctmAuth.peerInstanceId`). No port is opened and no name is resolved.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fixtures = require('./population-directory.test/parts/01-make-rows');
const directory = require('../lib/population-directory');
const directoryApi = require('../lib/api/population-directory');

const P = 'root-0001'; // coordinatorIds[0] — the pinned PRIMARY
const S = 'root-0002'; // coordinatorIds[1] — the pinned STANDBY (and the self-announcing member in case 1)
const M = 'machine-0003'; // a THIRD member — the announcer in case 2
const P_URL = 'http://primary.example.test:3456';
const S_URL = 'http://standby.example.test:3456';
const M_URL = 'http://member.example.test:3466';
const POOL_TOKEN = 'ctmpool1_fixture.token';
// The poke-route fixtures — the receiver and its peers.
const POKE_SELF = 'poke-coord-fixture-3456-a';     // the receiver's pinned coordinatorIds[0]
const POKE_STANDBY = 'poke-coord-fixture-3456-b';  // ...and coordinatorIds[1]
const POKE_MEMBER_A = 'poke-member-fixture-3456-a'; // the RECEIVER itself — a member, never the root
const POKE_MEMBER_B = 'poke-member-fixture-3456-b'; // a member that is NOT a pinned coordinator
const POKE_PEER_CONTROL = 'peer-control';
const POKE_TOKEN = POOL_TOKEN;                  // the receiver's current pool bearer — this file's own fixture secret
const POKE_STALE_TOKEN = `${POOL_TOKEN}.stale`; // a bearer the configured pool store does not vouch for
const POKE_ASSIGNMENT = Object.freeze({
  poolId: 'poke-fixture-pool',
  authorityId: 'owner-fixture-1',
  revision: 5,
  coordinatorIds: [POKE_SELF, POKE_STANDBY],
});

beforeEach(() => {
  directory._resetForTests();
  directoryApi._resetForTests();
});

/**
 * A box: its OWN machine-row table and pool store, configured into the two real modules exactly as
 * `server/init/13.js` configures one box. The assignment every box reads is the one the owner pinned
 * (`[P, S]` — a primary with a standby, which is the shape the defect needs). The table holds PEERS only
 * (never the box itself), exactly as the real `machines` table does.
 */
function boxFor({ id, url, rows, members }) {
  const table = fixtures.makeRows(rows);
  const pool = fixtures.makePool({ members: [id, ...members] });
  return {
    id,
    url,
    table,
    pool,
    directory: {
      configuration: () => ({ configured: true, revision: 1, assignment: fixtures.assignmentOf([P, S]), updatedAt: 1 }),
      listRows: () => table.rows,
      isPoolMember: (memberId) => pool.isMember(memberId),
      selfInstanceId: () => id,
      selfMember: () => ({ instanceId: id, urls: [url] }),
      fetchImpl: null, // the recording transport below is the only lane; nothing here dials a global fetch
    },
    api: {
      pool,
      db: table,
      registry: { noteRegistryChanged() {} },
      peerHeaders: () => ({ Authorization: `Bearer ${POOL_TOKEN}` }),
      selfMember: () => ({ instanceId: id, urls: [url] }),
      transport: null, // wired by `relayWorld` below
    },
  };
}

/**
 * The three boxes and the ONE recording transport that stands in for the socket. `postMember` routes a
 * relay/announce lane call to the box the dialled url names and runs that box's REAL receiver as the
 * caller — so a relay P→S reaches S's genuine `receiveMemberAnnouncement`, and a reverted fix really
 * dials S.
 */
function relayWorld() {
  const dials = [];
  const urlIndex = new Map([[P_URL, P], [S_URL, S], [M_URL, M]]);
  let activeBox = null;

  function applyBox(id) {
    directory.configure(boxes[id].directory);
    directoryApi.configure(boxes[id].api);
    activeBox = id;
  }

  /** Run one lane call AS `id`: that box's real configuration is installed, the caller's restored after. */
  async function asBox(id, fn) {
    const previous = activeBox;
    applyBox(id);
    try {
      return await fn();
    } finally {
      if (previous) applyBox(previous);
    }
  }

  const transport = {
    async postMember({ baseUrl, body }) {
      const caller = activeBox;
      const target = urlIndex.get(baseUrl) || '';
      dials.push({ lane: 'announce', from: caller, target, baseUrl, body });
      if (!target) return { ok: false, status: 0, body: null, code: 'directory_transport_failed' };
      return asBox(target, async () => {
        const answer = await directoryApi.receiveMemberAnnouncement(caller, body, {});
        return answer.ok === true
          ? { ok: true, status: 200, body: { ok: true, code: answer.code, directoryState: answer.directoryState } }
          : { ok: false, status: 400, body: { ok: false, code: answer.code }, code: answer.code };
      });
    },
  };

  // P holds S + M; S holds P + M; M holds only the two coordinators it was pinned to. Every box is a
  // pool member, and P's stored copy of S's row is STALE (an older name), so S's own announcement is a
  // genuine material write at P rather than a byte-identical replay.
  const boxes = {
    [P]: boxFor({ id: P, url: P_URL, members: [S, M], rows: [
      { instanceId: S, displayName: 'standby-stale', urls: [S_URL], enabled: 1 },
      { instanceId: M, displayName: 'third-stale', urls: [M_URL], enabled: 1 },
    ] }),
    [S]: boxFor({ id: S, url: S_URL, members: [P, M], rows: [
      { instanceId: P, displayName: 'primary', urls: [P_URL], enabled: 1 },
      { instanceId: M, displayName: 'third-stale', urls: [M_URL], enabled: 1 },
    ] }),
    [M]: boxFor({ id: M, url: M_URL, members: [P, S], rows: [
      { instanceId: P, displayName: 'primary', urls: [P_URL], enabled: 1 },
      { instanceId: S, displayName: 'standby', urls: [S_URL], enabled: 1 },
    ] }),
  };
  for (const id of Object.keys(boxes)) boxes[id].api.transport = transport;

  return {
    boxes,
    dials,
    applyBox,
    /** `announce p->s` — the lane, the speaker and the box it reached. */
    lanes: () => dials.map((dial) => `${dial.lane} ${dial.from}->${dial.target}`),
  };
}

/** The exact bounded body the announcing member's own `buildAnnouncement` produces for the target P. */
function announceBody(member) {
  return directory.buildAnnouncement({ assignment: fixtures.assignmentOf([P, S]), targetInstanceId: P, member });
}

test('the standby S announcing its OWN row to the primary P is applied with state ok and relays NOTHING', async () => {
  const world = relayWorld();
  world.applyBox(P);

  // S announces ITS OWN row, addressed to P — the live shape: the assignment is [P, S] and S is the
  // standby while P is the primary. Before the fix P then relayed this same row to its standby, i.e. to S.
  const answer = await directoryApi.receiveMemberAnnouncement(S, announceBody({ instanceId: S, urls: [S_URL], displayName: 'standby-fresh' }), {});

  assert.deepEqual(answer, {
    ok: true,
    code: 'directory_member_applied',
    directoryState: { state: 'ok' },
  });
  assert.deepEqual(world.lanes(), [], 'P dialled NOBODY: its standby IS the announcing member, so the relay would be a row for S sent to S');
  // The local write itself really landed at P — that is what S acknowledges and what stops the 30 s loop.
  assert.equal(world.boxes[P].table.rows.find((row) => row.instanceId === S).displayName, 'standby-fresh');
});

test('REGRESSION CONTROL: the relay the fix suppresses is a dial to S that S itself refuses (state partial)', async () => {
  const world = relayWorld();
  world.applyBox(P);

  // This is EXACTLY the call the PRE-FIX branch made whenever a primary received an announcement — with
  // no carve-out for the case where the announcing member IS the pinned standby. It is the production
  // relay (`lib/population-directory.js` `announceMembership` → `relayToStandby`) over the production
  // standby receiver, so it is what Test 1's case did before the fix: ONE dial, and a `partial` state.
  const relay = await directory.announceMembership({
    member: { instanceId: S, urls: [S_URL], displayName: 'standby-fresh' },
    headers: {},
    transport: world.boxes[P].api.transport,
  });

  assert.deepEqual(relay, { state: 'partial', code: 'directory_member_invalid', sent: 1 });
  assert.deepEqual(world.lanes(), [`announce ${P}->${S}`], 'pre-fix, P dials the member its own row');
  // Test 1's two load-bearing assertions — `directoryState: {state: 'ok'}` and ZERO dials — are exactly
  // what this call would break, so Test 1 genuinely fails on the pre-fix code.
  assert.notEqual(relay.state, 'ok');
  assert.notEqual(world.dials.length, 0);
});

test('a third member M announcing to P still relays the SAME one row to S exactly once', async () => {
  const world = relayWorld();
  world.applyBox(P);

  const answer = await directoryApi.receiveMemberAnnouncement(M, announceBody({ instanceId: M, urls: [M_URL], displayName: 'third-fresh' }), {});

  assert.equal(answer.ok, true);
  assert.equal(answer.code, 'directory_member_applied');
  // The relayed lane's own outcome word rides out with the code the standby answered (unchanged behaviour).
  assert.deepEqual(answer.directoryState, { state: 'ok', code: 'directory_member_applied' }, 'the pinned standby took the one relay');
  assert.deepEqual(world.lanes(), [`announce ${P}->${S}`], 'exactly ONE relay dial, to the pinned standby S');
  assert.equal(world.dials[0].body.member.instanceId, M, "the relayed row is M's own, never the primary's");
  assert.equal(world.dials[0].body.targetInstanceId, S);
  assert.equal(world.dials[0].baseUrl, S_URL);
  // …and S really holds M's row now — the whole point of the relay, unchanged for every other member.
  assert.equal(world.boxes[S].table.rows.find((row) => row.instanceId === M).displayName, 'third-fresh');
  // P applied the row locally too.
  assert.equal(world.boxes[P].table.rows.find((row) => row.instanceId === M).displayName, 'third-fresh');
});

/* ------------------------------------------------------------------------------------------------
 * The poke ROUTE's guards
 * (`POST /api/pool/directory/changed`), driven through the REAL handler. Moved WHOLE here from
 * tests/population-interest-relay.test.js: the subject is this file's own — the receiver's peer and
 * credential wall in `lib/api/population-directory.js`. Every assertion is the one it carried there.
 * ---------------------------------------------------------------------------------------------- */

/** The receiver is a MEMBER whose pinned coordinators are POKE_SELF + POKE_STANDBY. */
function pokeRouteHarness({ rosterReadNow } = {}) {
  directoryApi._resetForTests(); // also resets the core module's own deps and its poke ledger
  directory.configure({
    configuration: () => ({
      configured: true, revision: 5,
      assignment: POKE_ASSIGNMENT,
      updatedAt: 1,
    }),
    selfInstanceId: () => POKE_MEMBER_A,
  });
  const calls = [];
  directoryApi.configure({
    pool: { isCurrent: (bearer) => bearer === POKE_TOKEN },
    readJsonRequestBody: async (req) => (req && req.__body) || {},
    sendJsonResponse: (res, status, payload) => { res.seen = { status, payload }; },
    rosterSync: {
      readNow: (args) => {
        calls.push(args);
        return rosterReadNow ? rosterReadNow(args) : Promise.resolve({ ok: true });
      },
    },
  });
  return { calls };
}

/** One fabricated authenticated peer request, exactly as the router hands it to the handler. */
function pokeRequest({ peer, token = POKE_TOKEN, authenticated = true, scopes = ['sync', POKE_PEER_CONTROL], body = { rev: 3, assignmentRevision: 5 } } = {}) {
  const req = {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ctmAuth: { authenticated, peerInstanceId: peer, scopes: new Set(scopes) },
    __body: body,
  };
  const res = {};
  return { req, res };
}

test('a poke from the pinned coordinator (primary or standby) is accepted and schedules the read', async () => {
  for (const coordinator of [POKE_SELF, POKE_STANDBY]) {
    const h = pokeRouteHarness();
    const { req, res } = pokeRequest({ peer: coordinator });

    await directoryApi.handleDirectoryChangedPost(req, res);

    assert.equal(res.seen.status, 202, JSON.stringify(res.seen));
    assert.deepEqual(res.seen.payload, { ok: true, scheduled: true });
    assert.deepEqual(h.calls, [{ reason: 'poke', rev: 3 }], 'the read is scheduled, not run inline');
  }
});

test('a poke from a non-coordinator peer is 403 directory_poke_not_coordinator and schedules nothing', async () => {
  const h = pokeRouteHarness();
  const { req, res } = pokeRequest({ peer: POKE_MEMBER_B });

  await directoryApi.handleDirectoryChangedPost(req, res);

  assert.equal(res.seen.status, 403);
  assert.equal(res.seen.payload.code, 'directory_poke_not_coordinator');
  assert.deepEqual(h.calls, [], 'a refused poke never reaches the read');
});

test('a poke with a stale pool secret is refused exactly like the member POST', async () => {
  const h = pokeRouteHarness();
  const { req, res } = pokeRequest({ peer: POKE_SELF, token: POKE_STALE_TOKEN });

  await directoryApi.handleDirectoryChangedPost(req, res);

  assert.equal(res.seen.status, 403);
  assert.equal(res.seen.payload.code, 'directory_secret_stale');
  assert.deepEqual(h.calls, []);
});

test('a poke body that is not two non-negative safe ints is 400 bad_poke', async () => {
  for (const body of [{}, { rev: 3 }, { rev: 3, assignmentRevision: -1 }, { rev: '3', assignmentRevision: 5 }, { rev: 1.5, assignmentRevision: 5 }]) {
    const h = pokeRouteHarness();
    const { req, res } = pokeRequest({ peer: POKE_SELF, body });

    await directoryApi.handleDirectoryChangedPost(req, res);

    assert.equal(res.seen.status, 400, `body ${JSON.stringify(body)}`);
    assert.equal(res.seen.payload.code, 'bad_poke');
    assert.deepEqual(h.calls, []);
  }
});
