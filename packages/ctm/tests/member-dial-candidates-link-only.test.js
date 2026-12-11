'use strict';

// A LINK-ONLY
// member advertises NO inbound address, and every dial list for it is EMPTY until a link it opened is
// standing — a refusal named `member_link_only_unlinked`, not a bare "not reachable directly".
//
// What this file pins:
//   M's manifest carries `executionHost.reach: 'link-only'`; `selfUrls()` is []; the peer
//          advertisement names `relayOrigins: []`; and the manifest carries NO `lanTls` pin — even
//          though a LAN listener IS running (so the block is dropped by the fact, not by absence).
//   With no link standing, EVERY dial list for M is empty (member/application/bearer), and
//          `peerCall` fails `member_link_only_unlinked` with ZERO network attempts.
//   `reachReport()` reads `outbound_only_machine` for M — and does so BEFORE the
//          relay-forbidden branch, which a link-only member otherwise trips (it self-reports
//          `relayForbidden: true`).
//   fact off  every one of those readers is byte-for-byte today's: `reach` absent, `lanTls` back,
//          the dial lists populated again.
//
// The fact is read through `lib/outbound-only.js` (`machine_self.outbound_only = 1` AND
// `CTM_OUTBOUND_ONLY_POLICY !== '0'`), primed here from its OWN cache seam — never a real DB.
//
// @test-inputs: ../lib/member-dial-candidates.js ../lib/instance-manifest.js ../lib/peer-identity.js ../lib/machine-access-status.js ../lib/hub-bridge-peer.js ../lib/api/machine-pool.js ../lib/machine-self.js ../lib/outbound-only.js ../lib/lan-listener.js ../lib/instance-identity-access.js ../lib/machine-manifest-blocks.js ../lib/population-directory-rows.js ../db.js ./helpers/temp-db.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const dial = require('../lib/member-dial-candidates');
const manifestBlocks = require('../lib/machine-manifest-blocks');
const directoryRows = require('../lib/population-directory-rows');
const tempDb = require('./helpers/temp-db');
// A planner-followable specifier for the heavy real db.js (tests/population-readthrough-registry-rows.test.js
// shape), so the round-trip below drives the REAL store rather than a hand-built row.
const dbModule = require(path.join(__dirname, '..', 'db.js'));
const { buildInstanceManifest } = require('../lib/instance-manifest');
const peerIdentity = require('../lib/peer-identity');
const accessStatus = require('../lib/machine-access-status');
const hubBridgePeer = require('../lib/hub-bridge-peer');
const machinePoolApi = require('../lib/api/machine-pool');
const machineSelf = require('../lib/machine-self');
const identityAccess = require('../lib/instance-identity-access');
const lanListener = require('../lib/lan-listener');

const FP = 'a'.repeat(64);
const LAN_URL = 'https://192.0.2.5:3556';
const ORIGIN = 'https://m.example.test';
const SELF_ID = 'ctm-m-1';

const _realLanListeners = lanListener.currentLanListeners;
const _realIdentity = identityAccess.getInstanceIdentity;
// Read (never written) at load: the safety net below restores exactly this.
const ENV_SNAPSHOT = { CTM_OUTBOUND_ONLY_POLICY: process.env.CTM_OUTBOUND_ONLY_POLICY, CTM_PEER_DIRECT: process.env.CTM_PEER_DIRECT };

/** An env for `buildInstanceManifest` — explicit, so no ambient CTM_* can change the assertion. */
function manifestEnv() {
  return { HOSTNAME: 'm.example.test', CTM_HOST: '127.0.0.1', CTM_PORT: '3999', CTM_INSTANCE_TAG: SELF_ID, CTM_PEER_DIRECT: '0' };
}

/**
 * Run `fn` with the outbound-only fact IN FORCE: the real machine-self cache reports
 * `outbound_only = 1`, and the policy flag is cleared (its default is ON).
 */
async function withFactOn(fn) {
  const saved = process.env.CTM_OUTBOUND_ONLY_POLICY;
  delete process.env.CTM_OUTBOUND_ONLY_POLICY;
  try {
    machineSelf._resetForTests();
    machineSelf.configure({ db: { getMachineSelf: async () => ({ outbound_only: 1 }), setMachineSelf: async () => {} } });
    await machineSelf.load();
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_OUTBOUND_ONLY_POLICY;
    else process.env.CTM_OUTBOUND_ONLY_POLICY = saved;
    machineSelf._resetForTests();
  }
}

/** Run `fn` with the fact OFF via the policy flag — the machine from before the fact existed. */
async function withFactOff(fn) {
  const saved = process.env.CTM_OUTBOUND_ONLY_POLICY;
  process.env.CTM_OUTBOUND_ONLY_POLICY = '0';
  try {
    machineSelf._resetForTests();
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_OUTBOUND_ONLY_POLICY;
    else process.env.CTM_OUTBOUND_ONLY_POLICY = saved;
    machineSelf._resetForTests();
  }
}

test.after(() => {
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realIdentity;
  machineSelf._resetForTests();
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._setProbeSelfInstanceIdForTests(null);
  peerIdentity._resetForTests();
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test.beforeEach(() => {
  // A LAN listener IS running in every case: the `lanTls` block the fact must drop is therefore
  // available to be published, never merely absent.
  lanListener.currentLanListeners = () => [{ ip: '192.0.2.5', port: 3556, url: LAN_URL, fingerprint: FP }];
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF_ID });
  // The own-origin self-probe is injected, so no case here can open a socket.
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  peerIdentity._setProbeSelfInstanceIdForTests(() => SELF_ID);
  peerIdentity._resetForTests();
  // The pool part reads the fact through S._deps.machineSelf — injected per case, never the cache.
  machinePoolApi.configure({
    listeners: () => [],
    publicOrigin: () => ORIGIN,
    machineSelf: { current: () => ({ outboundOnly: false }) },
  });
});

// =================================================================================================
// linkOnlyRow — the ONE spelling of the mark (reads every shape the fact can arrive in)
// =================================================================================================

test('linkOnlyRow reads the mark from the row, the manifest executionHost and the peer block', () => {
  assert.equal(dial.linkOnlyRow({ reach: 'link-only' }), true, 'the stored row’s own reach');
  assert.equal(dial.linkOnlyRow({ executionHost: { reach: 'link-only' } }), true, 'the manifest’s executionHost.reach');
  assert.equal(dial.linkOnlyRow({ peer: { reach: 'link-only' } }), true, 'the peer block that rides peer_json');
  assert.equal(dial.linkOnlyRow({ reach: 'link-only', executionHost: { reach: 'link-only' }, peer: { reach: 'link-only' } }), true);
  // Every other value is NOT the mark — a typo must never silently empty a dial list.
  assert.equal(dial.linkOnlyRow({ reach: 'lan' }), false);
  assert.equal(dial.linkOnlyRow({ reach: 'LINK-ONLY' }), false, 'the mark is the exact lowercase literal');
  assert.equal(dial.linkOnlyRow({ reach: 'link-only ' }), true, 'trimmed like every other bounded read');
  assert.equal(dial.linkOnlyRow({}), false);
  assert.equal(dial.linkOnlyRow({ executionHost: 'not-an-object' }), false);
  assert.equal(dial.linkOnlyRow({ peer: null }), false);
});

test('linkOnlyRow never throws on a malformed row (a reader fault is not the mark)', () => {
  for (const value of [null, undefined, 0, 1, 'link-only', true, [], { reach: 123 }, { executionHost: [] }, { peer: 5 }]) {
    assert.equal(dial.linkOnlyRow(value), false, `linkOnlyRow(${JSON.stringify(value)})`);
  }
});

// =================================================================================================
// The link-only member's ADVERTISEMENT
// =================================================================================================

test('with the fact in force the manifest marks executionHost.reach and publishes NO lanTls pin', async () => {
  await withFactOn(() => {
    const manifest = buildInstanceManifest({ env: manifestEnv(), machineSelf: { outboundOnly: true } });
    assert.equal(manifest.executionHost.reach, 'link-only', 'the manifest names the reach mark');
    assert.equal(manifest.executionHost.outboundOnly, true, 'the pre-existing explicit fact is unchanged');
    assert.equal('lanTls' in manifest, false, 'a link-only machine publishes no LAN pin — despite the live listener');
  });
  // Control: the SAME build with the fact off publishes the pin and no reach mark.
  await withFactOff(() => {
    const manifest = buildInstanceManifest({ env: manifestEnv() });
    assert.equal('reach' in manifest.executionHost, false, 'fact off ⇒ the mark is absent, never null');
    assert.deepEqual(manifest.lanTls, { fingerprint: FP, urls: [LAN_URL] }, 'fact off ⇒ today’s pin block');
  });
});

test('with the fact in force selfUrls() is empty and the peer advertisement names no relay origin', async () => {
  await withFactOn(async () => {
    machinePoolApi.configure({
      listeners: () => [],
      publicOrigin: () => ORIGIN,
      machineSelf: { current: () => ({ outboundOnly: true }) },
    });
    assert.deepEqual(machinePoolApi.selfUrls(), [], 'a link-only machine names NO dial address');
    const ad = peerIdentity.ownPeerAdvertisement({ now: 1_000 });
    assert.deepEqual(ad.relayOrigins, [], 'no relay origin is advertised');
    assert.equal('relayVerified' in ad, false, 'no probe landed ⇒ the stamp key is absent, not null');
  });
  // Control: the same readers with the fact off are today's.
  await withFactOff(() => {
    assert.deepEqual(machinePoolApi.selfUrls(), [LAN_URL, ORIGIN], 'fact off ⇒ the LAN url + origin are published again');
    const ad = peerIdentity.ownPeerAdvertisement({ now: 1_000 });
    assert.ok(Array.isArray(ad.relayOrigins), 'fact off ⇒ relayOrigins is the normal (possibly empty) list');
  });
});

test('the SELF roster row carries reach: link-only and names no url', async () => {
  const configureSelfRow = () => machinePoolApi.configure({
    db: { listMachineRows: () => [] },
    pool: { isMember: () => true, selfRecordStore: () => null },
    listeners: () => [],
    publicOrigin: () => ORIGIN,
    machineSelf: { current: () => ({ outboundOnly: true }) },
  });
  await withFactOn(() => {
    configureSelfRow();
    const rows = machinePoolApi.rosterMembers();
    const self = rows.find((row) => row.instanceId === SELF_ID);
    assert.ok(self, `the roster row list carries self: ${JSON.stringify(rows)}`);
    assert.equal(self.reach, 'link-only', 'the self roster record carries the reach mark');
    assert.deepEqual(self.urls, [], 'and names no address');
    assert.equal('url' in self, false, 'url is omitted when the record names none');
    assert.equal('lanTls' in self, false, 'no pin either');
  });
  await withFactOff(() => {
    machinePoolApi.configure({
      db: { listMachineRows: () => [] },
      pool: { isMember: () => true, selfRecordStore: () => null },
      listeners: () => [],
      publicOrigin: () => ORIGIN,
      machineSelf: { current: () => ({ outboundOnly: false }) },
    });
    const self = machinePoolApi.rosterMembers().find((row) => row.instanceId === SELF_ID);
    assert.ok(self, 'the roster row list carries self');
    assert.equal('reach' in self, false, 'fact off ⇒ no mark');
    assert.ok(self.urls.includes(LAN_URL), `fact off ⇒ today’s urls: ${JSON.stringify(self.urls)}`);
  });
});

test('a FOREIGN row’s stored reach mark is forwarded by rosterMembers() (the re-push channel)', async () => {
  await withFactOff(() => {
    machinePoolApi.configure({
      db: {
        listMachineRows: () => ([
          { instanceId: 'ctm-peer-9', displayName: 'peer 9', url: '', urls: [], reach: 'link-only' },
          { instanceId: 'ctm-peer-8', displayName: 'peer 8', url: 'http://192.0.2.8:3999', urls: [] },
        ]),
      },
      pool: { isMember: () => true, selfRecordStore: () => null },
      listeners: () => [],
      publicOrigin: () => ORIGIN,
      machineSelf: { current: () => ({ outboundOnly: false }) },
    });
    const rows = machinePoolApi.rosterMembers();
    const marked = rows.find((row) => row.instanceId === 'ctm-peer-9');
    const plain = rows.find((row) => row.instanceId === 'ctm-peer-8');
    assert.equal(marked.reach, 'link-only', 'a stored mark rides a re-push');
    assert.equal('reach' in plain, false, 'a row without the mark is byte-for-byte today’s');
  });
});

// =================================================================================================
// Every dial list is empty, and the refusal is NAMED
// =================================================================================================

/** The link-only row P holds for M: a pinned key, stale addresses, NO live link. */
function linkOnlyRow(extra = {}) {
  return {
    instanceId: 'ctm-m-1',
    displayName: 'outbound-only M',
    reach: 'link-only',
    url: 'https://192.0.2.5:3556',
    urls: ['https://192.0.2.5:3556'],
    lanTls: { fingerprint: FP, urls: [LAN_URL] },
    peer: { memberKey: 'k-m', relayOrigins: [ORIGIN] },
    ...extra,
  };
}

test('with no link standing, every dial list for a link-only row is empty', () => {
  const row = linkOnlyRow();
  assert.deepEqual(dial.memberDialCandidates(row), [], 'memberDialCandidates');
  assert.deepEqual(dial.dialUrlsOf(row), [], 'dialUrlsOf');
  assert.deepEqual(dial.applicationDialCandidates(row, { bootstrap: true }), [], 'applicationDialCandidates');
  assert.deepEqual(dial.applicationDialUrlsOf(row, { bootstrap: true }), [], 'applicationDialUrlsOf');
  assert.deepEqual(dial.bearerDialCandidates(row), [], 'bearerDialCandidates');
  assert.deepEqual(hubBridgePeer.peerCandidates(row), [], 'the peer lane');
  // The mark read from the MANIFEST shape alone empties the lists too (the store may drop `row.reach`).
  const viaManifest = { instanceId: 'ctm-m-1', executionHost: { reach: 'link-only' }, url: 'https://192.0.2.5:3556' };
  assert.deepEqual(dial.memberDialCandidates(viaManifest), []);
  assert.deepEqual(dial.applicationDialCandidates(viaManifest, { bootstrap: true }), []);
});

test('a LINKED link-only row is NOT emptied — the guard is a no-op on it', () => {
  // The link overlays the row — `transport` + the egress as url/urls. The guard must NOT
  // empty it: the link is exactly how a peer reaches M, so its egress is the dial target.
  const linked = linkOnlyRow({ transport: 'reach', url: 'http://127.0.0.1:3999', urls: ['http://127.0.0.1:3999'] });
  const unmarked = { ...linked };
  delete unmarked.reach;
  assert.equal(dial.linkedRow(linked), true, 'the overlay marks the row');
  // The bearer lane applies `linkDialRow` itself, so the stale `peer`/`lanTls` pins are dropped
  // and the link egress is the ONLY candidate.
  assert.deepEqual(dial.bearerDialCandidates(linked).map((c) => c.url), ['http://127.0.0.1:3999']);
  assert.deepEqual(dial.bearerDialCandidates(linked).map((c) => c.kind), ['loopback']);
  // The other lanes keep their full order (the identity probe must still dial an origin
  // directly, and the caller applies `linkDialRow` — lib/machine-registry-reach.js, lib/fleet-session-lists.js).
  // The ONE thing the guard must not do here is change their output: the mark makes no difference to a linked row.
  assert.deepEqual(dial.memberDialCandidates(linked), dial.memberDialCandidates(unmarked), 'memberDialCandidates');
  assert.deepEqual(dial.applicationDialCandidates(linked, { bootstrap: true }),
    dial.applicationDialCandidates(unmarked, { bootstrap: true }), 'applicationDialCandidates');
  assert.deepEqual(hubBridgePeer.peerCandidates(linked), hubBridgePeer.peerCandidates(unmarked), 'peerCandidates');
  assert.ok(dial.memberDialCandidates(linked).length > 0, 'and the list is not empty');
});

test('peerCall fails member_link_only_unlinked with ZERO network attempts', async () => {
  const attempted = [];
  const res = await hubBridgePeer.peerCall(
    { op: 'ping', args: {}, targetRow: linkOnlyRow(), deadlineMs: 500 },
    { peerFetch: async (url) => { attempted.push(url); throw new Error('must not dial'); } },
  );
  assert.equal(res.ok, false, `the lane refused: ${JSON.stringify(res)}`);
  assert.equal(res.error.code, 'member_link_only_unlinked', 'the refusal is NAMED, not a bare unreachable');
  assert.equal(res.error.preWire, true, 'and it is pre-wire — nothing may have run');
  assert.deepEqual(res.error.candidates, [], 'no candidate was offered');
  assert.deepEqual(attempted, [], 'zero network attempts');
});

test('control: a non-link-only row with no candidate still fails peer_no_candidate', async () => {
  const res = await hubBridgePeer.peerCall(
    { op: 'ping', args: {}, targetRow: { instanceId: 'ctm-x-2', displayName: 'X', peer: { memberKey: 'k-x' } }, deadlineMs: 500 },
    { peerFetch: async () => { throw new Error('must not dial'); } },
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'peer_no_candidate', 'the pre-existing code is unchanged for every other row');
});

// =================================================================================================
// The access status names the real cause
// =================================================================================================

test('reachReport reads outbound_only_machine for a link-only member — before the branch', () => {
  const row = { instanceId: 'ctm-m-1', displayName: 'outbound-only M', reach: 'link-only', peer: { relayForbidden: true } };
  const report = accessStatus.reachReport({ rows: [row], peerStatus: [], forbiddenInstances: [] });
  assert.equal(report.members.length, 1);
  assert.equal(report.members[0].reason, accessStatus.REACH_REASON_OUTBOUND_ONLY, 'the link-only cause is named');
  assert.equal(report.members[0].fix, accessStatus.REACH_FIX_OUTBOUND_ONLY);
  // Control: WITHOUT the mark the SAME row (self-forbidden, no origin) reads the refusal — which
  // is exactly the misread the ordering above prevents.
  const control = accessStatus.reachReport({
    rows: [{ instanceId: 'ctm-m-1', displayName: 'M', peer: { relayForbidden: true } }],
    peerStatus: [],
    forbiddenInstances: [],
  });
  assert.equal(control.members[0].reason, accessStatus.REACH_REASON_RELAY_FORBIDDEN);
});

test('the mark read from the manifest shape names the same reason', () => {
  const report = accessStatus.reachReport({
    rows: [{ instanceId: 'ctm-m-1', displayName: 'M', executionHost: { reach: 'link-only' }, peer: { relayOrigins: [ORIGIN] } }],
    peerStatus: [],
    forbiddenInstances: [],
  });
  assert.equal(report.members[0].reason, accessStatus.REACH_REASON_OUTBOUND_ONLY);
});

test('fact off ⇒ the same rows read exactly today’s reasons', async () => {
  await withFactOff(() => {
    const report = accessStatus.reachReport({
      rows: [{ instanceId: 'ctm-plain-1', displayName: 'plain', url: 'https://192.0.2.7:3556', peer: { relayOrigins: [ORIGIN] } }],
      peerStatus: [],
      forbiddenInstances: [],
    });
    assert.notEqual(report.members[0].reason, accessStatus.REACH_REASON_OUTBOUND_ONLY, 'no link-only reason is invented');
  });
});

// =================================================================================================
// fact off — the byte-for-byte control for the dial lists themselves
// =================================================================================================

test('control: a row that names no mark dials exactly today’s line, fact on or off', async () => {
  // The dial lists key off the ROW's mark, never the process flag — so a today-shaped row is
  // byte-for-byte today's list whether the fact is on or off. (With the fact on, M writes the mark, so
  // no such row exists; with it off, no mark is ever written. Either way this row is unchanged.)
  const plain = () => ({
    instanceId: 'ctm-p-1',
    displayName: 'plain peer',
    url: 'http://192.0.2.7:3999',
    lanTls: { fingerprint: FP, urls: ['https://192.0.2.7:3556'] },
    peer: { memberKey: 'k-p', relayOrigins: [ORIGIN] },
  });
  const expected = () => dial.memberDialCandidates(plain()).map((c) => `${c.kind} ${c.url}`);
  assert.deepEqual(expected(), ['lan https://192.0.2.7:3556', 'row http://192.0.2.7:3999', 'relay https://m.example.test']);
  await withFactOn(() => {
    assert.deepEqual(dial.memberDialCandidates(plain()).map((c) => `${c.kind} ${c.url}`), expected());
    assert.ok(dial.applicationDialCandidates(plain(), { bootstrap: true }).length > 0);
    assert.ok(dial.bearerDialCandidates(plain()).length > 0);
    assert.ok(hubBridgePeer.peerCandidates(plain()).length > 0);
  });
  await withFactOff(() => {
    assert.deepEqual(dial.memberDialCandidates(plain()).map((c) => `${c.kind} ${c.url}`), expected());
    assert.ok(hubBridgePeer.peerCandidates(plain()).length > 0);
  });
});

// =================================================================================================
// round-trip — the mark survives a PEER'S STORE (roster push and manifest-probe writers)
// =================================================================================================

// The store is where the gap closes on the READER side: M advertises `reach: 'link-only'`, and a peer
// that dropped it on the way into `machines` would dial M's stale pins the moment it restarted. These
// cases drive the REAL owner functions over a cloned temp DB (tests/helpers/temp-db.js — never a
// bare `db.initDb()`).

const M_STORE_ID = 'ctm-m-store-1';
const M_STORE_LAN = 'https://192.0.2.9:3556';
const M_STORE_URL = 'http://192.0.2.9:3999';

/** A real Ed25519 SPKI member key — `_machinePeer`/`_normalizeMemberKey` refuse anything else. */
function realMemberKey() {
  return crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

/** M's roster record exactly as `rosterMembers()` publishes it while the fact is in force. */
function mRosterRecord(extra = {}) {
  return {
    instanceId: M_STORE_ID,
    displayName: 'link-only M',
    url: M_STORE_URL,
    urls: [M_STORE_URL],
    lanTls: { fingerprint: FP, urls: [M_STORE_LAN] },
    peer: { memberKey: realMemberKey(), relayOrigins: [] },
    ...extra,
  };
}

test('round-trip: the roster PUSH stores M’s reach mark and every dial list reads empty', async () => {
  await tempDb.withClonedDb(async () => {
    assert.deepEqual(dbModule.replaceRosterMachines({ members: [mRosterRecord({ reach: 'link-only' })] }),
      { upserted: 1, deleted: 0 }, 'the roster push stored exactly M');
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.ok(row, 'M’s row was stored');
    assert.equal(row.reach, 'link-only', 'the mark survives the store (row shape)');
    assert.equal(row.peer && row.peer.reach, 'link-only', 'and rides the peer block it was written with');
    assert.equal(dial.linkOnlyRow(row), true, 'the ONE mark reader sees it');
    // The stale pin IS persisted — so the empty lists are the MARK’s doing, never an absent pin.
    assert.deepEqual(row.lanTls && row.lanTls.urls, [M_STORE_LAN]);
    assert.deepEqual(row.urls, [M_STORE_URL]);
    assert.deepEqual(dial.memberDialCandidates(row), [], 'memberDialCandidates');
    assert.deepEqual(dial.applicationDialCandidates(row, { bootstrap: true }), [], 'applicationDialCandidates');
    assert.deepEqual(dial.bearerDialCandidates(row), [], 'bearerDialCandidates');
    assert.deepEqual(dial.applicationDialUrlsOf(row, { bootstrap: true }), [], 'applicationDialUrlsOf');
  }, { dbModule });
});

test('round-trip: the manifest-probe STORE keeps the mark the manifest published', async () => {
  await tempDb.withClonedDb(async () => {
    // The manifest block a peer reads off M (`manifestHostBlock`), then the row write that follows it.
    const host = manifestBlocks.manifestHostBlock({ executionHost: { displayName: 'link-only M', reach: 'link-only' } });
    assert.equal(host.reach, 'link-only', 'the manifest reader keeps the mark');
    assert.equal(dbModule.upsertMachineRow({ ...mRosterRecord(), reach: host.reach }), 1);
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal(row.reach, 'link-only');
    assert.deepEqual(dial.memberDialCandidates(row), []);
    assert.deepEqual(dial.bearerDialCandidates(row), []);
  }, { dbModule });
});

test('round-trip: a row with NO mark (the fact-off shape) reads back byte-for-byte its old self', async () => {
  await tempDb.withClonedDb(async () => {
    assert.equal(dbModule.upsertMachineRow(mRosterRecord()), 1);
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal('reach' in row, false, 'no top-level mark on a row that carried none');
    assert.equal('reach' in row.peer, false, 'and none in the peer block');
    assert.deepEqual(Object.keys(row.peer).sort(), ['memberKey', 'relayOrigins'], 'the block is its old two fields');
    // …so today’s dial line is exactly today’s: the mark changes nothing for such a row.
    assert.deepEqual(dial.memberDialCandidates(row).map((c) => `${c.kind} ${c.url}`),
      [`lan ${M_STORE_LAN}`, `row ${M_STORE_URL}`]);
    assert.ok(dial.bearerDialCandidates(row).length > 0);
  }, { dbModule });
});

test('round-trip: only "link-only" is kept — any other value is dropped and dials resume', async () => {
  await tempDb.withClonedDb(async () => {
    for (const junk of ['lan', 'LINK-ONLY', 'link-only-x', 'reach', 7, true]) {
      assert.equal(dbModule.upsertMachineRow({ ...mRosterRecord(), reach: junk }), 1, `wrote reach=${String(junk)}`);
      const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
      assert.equal('reach' in row, false, `reach=${String(junk)} is not the mark and must not be echoed`);
      assert.equal('reach' in row.peer, false, `reach=${String(junk)} must not reach the peer block`);
      assert.ok(dial.memberDialCandidates(row).length > 0, `reach=${String(junk)} must not suppress a dial`);
    }
  }, { dbModule });
});

test('round-trip: a mark arriving only INSIDE the peer block is stored and honoured', async () => {
  await tempDb.withClonedDb(async () => {
    const record = mRosterRecord();
    record.peer = { ...record.peer, reach: 'link-only' };
    assert.equal('reach' in record, false, 'the roster RECORD carries no top-level mark in this shape');
    assert.equal(dbModule.upsertMachineRow(record), 1);
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal(row.peer.reach, 'link-only', 'the block spelling reached the column (`_normalizePeer`)');
    assert.equal(row.reach, 'link-only', 'and the row reader surfaces it for the dial guards');
    assert.deepEqual(dial.memberDialCandidates(row), [], 'every dial list stays empty for the marked row');
    assert.deepEqual(dial.bearerDialCandidates(row), []);
  }, { dbModule });
});

test('round-trip: a REFUSED key-changing write writes the mark back (the pin rule cannot drop it)', async () => {
  await tempDb.withClonedDb(async () => {
    const first = mRosterRecord({ reach: 'link-only' });
    assert.equal(dbModule.upsertMachineRow(first), 1);
    // A DIFFERENT memberKey from a non-manifest source keeps the stored row and writes its text
    // back byte-for-byte — that text is rebuilt by `_storedPeer`, so the mark must survive it.
    assert.equal(dbModule.upsertMachineRow({ ...mRosterRecord(), peer: { memberKey: realMemberKey(), relayOrigins: [] } }), 1);
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal(row.peer.memberKey, first.peer.memberKey, 'the key-changing write was refused');
    assert.equal(row.peer.reach, 'link-only', 'the write-back text carried the mark (`_storedPeer`)');
    assert.deepEqual(dial.memberDialCandidates(row), [], 'so the refused write cannot make the row dialable');
  }, { dbModule });
});

test('round-trip: an enc pair dropped by the rule rebuilds the text WITH the mark', async () => {
  await tempDb.withClonedDb(async () => {
    const record = mRosterRecord({ reach: 'link-only' });
    // A well-formed base64 pair (60/88 chars) whose signature does NOT verify against the memberKey.
    record.peer = {
      ...record.peer,
      encKey: Buffer.alloc(44, 7).toString('base64'),
      encKeySig: Buffer.alloc(64, 9).toString('base64'),
    };
    assert.equal(dbModule.upsertMachineRow(record), 1);
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal('encKey' in row.peer, false, 'an unverified pair is never pinned');
    assert.equal(row.peer.reach, 'link-only', 'the `_peerEncValue` rebuild kept the mark');
    assert.deepEqual(dial.memberDialCandidates(row), []);
  }, { dbModule });
});

test('round-trip: a third-party push cannot install a mark (only the coordinator/self may pin)', async () => {
  await tempDb.withClonedDb(async () => {
    // The roster push gate (`allowThirdPartyLanTls`) decides the WHOLE peer block, so a non-authoritative
    // source stores none — a hostile peer therefore cannot silence a row by pushing a reach mark onto it.
    assert.deepEqual(dbModule.replaceRosterMachines({
      members: [mRosterRecord({ reach: 'link-only' })],
      sourceInstanceId: 'ctm-not-the-coordinator',
      coordinatorId: 'ctm-the-coordinator',
    }), { upserted: 1, deleted: 0 });
    const row = dbModule.listMachineRows().find((r) => r.instanceId === M_STORE_ID);
    assert.equal(row.peer, null, 'the third-party push stored no peer block at all');
    assert.equal('reach' in row, false, 'and therefore no mark');
    assert.ok(dial.memberDialCandidates(row).length > 0, 'the row keeps dialling its own pins');
  }, { dbModule });
});

test('round-trip: the directory projection carries the mark to the page and the lookup answer', () => {
  const record = { ...mRosterRecord({ reach: 'link-only' }) };
  const stored = { instanceId: M_STORE_ID, displayName: record.displayName, urls: record.urls, lanTls: record.lanTls, peer: record.peer, reach: 'link-only' };
  assert.equal(directoryRows.normalizeMember(stored).reach, 'link-only', 'the wire gate keeps it');
  assert.equal(directoryRows.projectRow(stored).reach, 'link-only', 'the page carries it');
  assert.equal(directoryRows.attestedMember(stored, M_STORE_ID).reach, 'link-only', 'the lookup answer carries it');
  // The STORE's own spelling (the mark rides the peer block) is read by the two row readers, which ask
  // for either spelling; the WIRE gate `normalizeMember` reads the top-level field the announcement
  // carries, and a peer block on the wire can never smuggle a mark in (its own gate drops it).
  assert.equal(directoryRows.projectRow({ ...stored, reach: undefined, peer: { ...stored.peer, reach: 'link-only' } }).reach, 'link-only');
  assert.equal(directoryRows.attestedMember({ ...stored, reach: undefined, peer: { ...stored.peer, reach: 'link-only' } }, M_STORE_ID).reach, 'link-only');
  // Anything else is dropped, and a record with no mark is encoded exactly as before.
  assert.equal('reach' in directoryRows.normalizeMember({ ...stored, reach: 'lan' }), false);
  assert.equal('reach' in directoryRows.normalizeMember({ ...stored, reach: undefined, peer: { ...stored.peer, reach: 'link-only' } }), false, 'the peer block is not a wire carrier');
  assert.equal('reach' in directoryRows.projectRow({ ...stored, reach: '' }), false);
  assert.equal('reach' in directoryRows.attestedMember({ ...stored, reach: undefined }, M_STORE_ID), false);
});

// Found on real boxes: the manifest write-back (lib/machine-observed-identity.js) rebuilt the stored peer
// block from the manifest's `peer` and erased the link-only mark the row was registered with, so a peer
// then dialled the row's placeholder url. The mark rides the observed peer block now.
test('the observed-identity write-back carries the manifest link-only mark and compares like-for-like', () => {
  const observedIdentity = require('../lib/machine-observed-identity');
  const memberKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const marked = { instanceId: 'm-1', peer: { memberKey, relayOrigins: [] }, executionHost: { reach: 'link-only' } };
  const peer = observedIdentity._normalizeObservedPeer(observedIdentity._manifestPeer(marked));
  assert.equal(peer.reach, 'link-only');
  assert.equal(observedIdentity._observedDiffers(peer, peer, observedIdentity._normalizeObservedPeer), false, 'a stored mark is not a difference');
  const plain = { instanceId: 'm-2', peer: { memberKey, relayOrigins: [] }, executionHost: {} };
  assert.equal('reach' in observedIdentity._normalizeObservedPeer(observedIdentity._manifestPeer(plain)), false, 'no mark: today’s block, byte for byte');
  assert.equal(observedIdentity._manifestPeer({ instanceId: 'm-3', executionHost: { reach: 'link-only' } }), null, 'no peer block stays null');
});
