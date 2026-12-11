'use strict';

// The coordinator's alias anchor is only useful to a member if the ROSTER CHANNEL carries
// the peer's relay origins — a member that only ever learns the coordinator's loopback forward has
// nothing to dial off LAN. This file drives the REAL receive leg,
// `lib/api/machine-pool.js handleRosterPost` → `db.replaceRosterMachines`, against a cloned temp DB
// and asserts each pushed member's `peer.relayOrigins` survives to the stored row (and reads back
// through `listMachineRows()`), including the `relayVerified` stamp, the `relayForbidden`
// self-report, and the "absent peer never erases a stored one" rule.
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js) is driven in-process; the db.js
// specifier is built with path.join(__dirname, ...) — a planner-followable specifier — so this file
// never carries a bare heavy `require('../db')`. No port is bound and no process.env is written.
//
// @test-inputs: ../lib/api/machine-pool.js ../lib/machine-access-status.js ../db/parts/14-record-sync.js ../db.js ../lib/api/machine-pool/

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const machinePoolApi = require('../lib/api/machine-pool');
const machineAccessStatus = require('../lib/machine-access-status');
const db = require(path.join(__dirname, '..', 'db.js'));

const SELF = 'ctm-1gb-self';
const COORD = 'ctm-1gb-coord';
const COORD_ORIGIN = 'https://coord.r.example.test';
const MEMBER_ORIGIN = 'https://member-b.r.example.test';

/** base64 of an Ed25519 SPKI DER — the only shape `_normalizeMemberKey` accepts. */
function memberKeyOf() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** The pool surface `handleRosterPost` reads, in the smallest honest form. */
function fakePool({ revision = 1, token = 'ctmpool1_fixture.token' } = {}) {
  const state = { revision };
  return {
    poolId: () => 'fixturepool',
    isMember: () => true,
    members: () => [COORD],
    setMembers: async () => [],
    setRosterVersion: async (next) => { state.revision = Number(next && next.revision) || state.revision; return { revision: state.revision }; },
    rosterVersion: () => ({ revision: state.revision }),
    isNewer: (a, b) => Number(a && a.revision) > Number(b && b.revision),
    isCurrent: (bearer) => bearer === token,
  };
}

/**
 * One real `POST /api/pool/roster` push through the handler, over the real db. The body, the peer
 * bearer and the peer-control scope are the only things handed in — everything else is the module.
 */
async function pushRoster(body, { token = 'ctmpool1_fixture.token' } = {}) {
  const sent = [];
  machinePoolApi.configure({
    db,
    pool: fakePool({ token }),
    registry: { noteRegistryChanged: () => {} },
    readJsonRequestBody: async () => body,
    sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
  });
  await machinePoolApi.handleRosterPost({
    headers: { authorization: `Bearer ${token}` },
    ctmAuth: { scopes: new Set(['peer-control']) },
  }, {});
  assert.equal(sent.length, 1, 'the handler answered exactly once');
  return sent[0];
}

const rowOf = (id) => db.listMachineRows().find((r) => r.instanceId === id) || null;

test('a roster push persists every member’s peer.relayOrigins', async () => {
  await withClonedDb(async () => {
    const coordKey = memberKeyOf();
    const memberKey = memberKeyOf();
    const res = await pushRoster({
      version: { revision: 2 },
      members: [
        { instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] } },
        { instanceId: 'ctm-1gb-b', urls: ['https://box-b.lan.example.test:3656'], peer: { memberKey: memberKey, relayOrigins: [MEMBER_ORIGIN] } },
      ],
    });
    assert.equal(res.status, 200, `the push applied: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.applied, true);
    assert.deepEqual(rowOf(COORD).peer, { memberKey: coordKey, relayOrigins: [COORD_ORIGIN] },
      'the coordinator row keeps the relay origin the member must dial off LAN');
    assert.deepEqual(rowOf('ctm-1gb-b').peer, { memberKey: memberKey, relayOrigins: [MEMBER_ORIGIN] });
  });
});

test('the relay origins survive a re-read and a later push without a peer block', async () => {
  await withClonedDb(async () => {
    const key = memberKeyOf();
    await pushRoster({ version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: key, relayOrigins: [COORD_ORIGIN] } }] });
    // A later push of the SAME member carrying no peer must not erase the stored origins.
    await pushRoster({ version: { revision: 3 }, members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'] }] });
    assert.deepEqual(rowOf(COORD).peer, { memberKey: key, relayOrigins: [COORD_ORIGIN] }, 'an absent peer keeps the stored one');
  });
});

test('relay origins alone are never stored — a memberKey is required', async () => {
  await withClonedDb(async () => {
    await pushRoster({ version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { relayOrigins: [COORD_ORIGIN] } }] });
    assert.equal(rowOf(COORD).peer, null, 'no key ⇒ no peer lane ⇒ no stored block');
  });
});

test('a non-https / path-bearing origin is dropped, the https origin kept', async () => {
  await withClonedDb(async () => {
    const key = memberKeyOf();
    await pushRoster({
      version: { revision: 2 },
      members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: key, relayOrigins: ['http://plain.example.test', `${COORD_ORIGIN}/path`, COORD_ORIGIN] } }],
    });
    assert.deepEqual(rowOf(COORD).peer, { memberKey: key, relayOrigins: [COORD_ORIGIN] });
  });
});

test('the self-probe stamp relayVerified rides the persisted block', async () => {
  await withClonedDb(async () => {
    const key = memberKeyOf();
    await pushRoster({
      version: { revision: 2 },
      members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: key, relayOrigins: [COORD_ORIGIN], relayVerified: { ok: true, at: 1_700_000_000_000, code: 'ok' } } }],
    });
    assert.deepEqual(rowOf(COORD).peer, { memberKey: key, relayOrigins: [COORD_ORIGIN], relayVerified: { ok: true, at: 1_700_000_000_000, code: 'ok' } });
  });
});

test('the relayForbidden self-report rides the persisted block, and is absent otherwise', async () => {
  await withClonedDb(async () => {
    const forbiddenKey = memberKeyOf();
    const plainKey = memberKeyOf();
    const stamp = { ok: true, at: 1_700_000_000_000, code: 'ok' };
    await pushRoster({
      version: { revision: 2 },
      members: [
        // The company laptop: LAN-only by policy, so it self-reports the refusal and advertises
        // no off-LAN origin; its own row is where every reader takes the fact from.
        { instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: forbiddenKey, relayOrigins: [], relayVerified: stamp, relayForbidden: true } },
        // A member that does NOT self-report — the additive key must be absent, not `false`.
        { instanceId: 'ctm-1gb-plain', urls: ['https://box-b.lan.example.test:3656'], peer: { memberKey: plainKey, relayOrigins: [MEMBER_ORIGIN] } },
      ],
    });
    // Writer (`_peerJsonOf`) + reader (`_machinePeer`): the self-report survives the peer_json hop.
    assert.deepEqual(rowOf(COORD).peer, { memberKey: forbiddenKey, relayOrigins: [], relayVerified: stamp, relayForbidden: true },
      'the machine’s own refusal self-report persists, beside the stamp it already carried');
    assert.equal('relayForbidden' in rowOf('ctm-1gb-plain').peer, false, 'a non-forbidden member keeps today’s bytes exactly');
    assert.deepEqual(rowOf('ctm-1gb-plain').peer, { memberKey: plainKey, relayOrigins: [MEMBER_ORIGIN] });
    // …and the STORED row is what the reach report reads: forbidden with NO reader-side env set.
    const members = machineAccessStatus.reachReport({ rows: db.listMachineRows(), forbiddenInstances: [] }).members;
    const byId = new Map(members.map((member) => [member.instanceId, member]));
    assert.equal(byId.get(COORD).reason, 'relay_forbidden_by_policy', 'the self-report alone names the refusal');
    assert.equal(byId.get(COORD).fix, machineAccessStatus.REACH_FIX_FORBIDDEN, 'with the ONE notice sentence');
    assert.doesNotMatch(byId.get(COORD).fix, /\.sh\b|enroll/, 'the notice names no runnable script and no enroll verb');
    assert.notEqual(byId.get('ctm-1gb-plain').reason, 'relay_forbidden_by_policy', 'a non-forbidden member is not labelled by it');
  });
});

test('a non-peer principal is refused before any row is written', async () => {
  await withClonedDb(async () => {
    const key = memberKeyOf();
    const sent = [];
    machinePoolApi.configure({
      db,
      pool: fakePool(),
      registry: { noteRegistryChanged: () => {} },
      readJsonRequestBody: async () => ({ version: { revision: 2 }, members: [{ instanceId: COORD, urls: ['http://box-a.localhost:3556'], peer: { memberKey: key, relayOrigins: [COORD_ORIGIN] } }] }),
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
    });
    await machinePoolApi.handleRosterPost({ headers: { authorization: 'Bearer ctmpool1_fixture.token' }, ctmAuth: { scopes: new Set(['read']) } }, {});
    assert.equal(sent[0].status, 403);
    assert.equal(sent[0].payload.error, 'peer_only');
    assert.equal(rowOf(COORD), null, 'a refused push writes nothing');
  });
});
