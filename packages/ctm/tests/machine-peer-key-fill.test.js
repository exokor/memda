'use strict';

// The ONE fill-empty-only rule every NON-manifest site shares, its unit surface, and
// the two store paths that consume it — the roster receiver (`db/parts/14-record-sync.js`
// `replaceRosterMachines`) and the pairing write (`db/parts/14-record-sync.js` `upsertMachineRow`).
//
// WHY THIS EXISTS AT ALL. A signed pool call is proven only when the receiver finds the caller's key on
// its registry row (`lib/peer-identity.js` `_rosterKeyFor`). On main ONLY the probe agent wrote that key,
// and only after a successful manifest probe — so a just-paired box, or one the probe has not reached,
// refused the caller's signed calls (`proven:false` -> `reach_link_peer_required` -> 502). The key was
// already ON THE WIRE (the pairing exchange, the coordinator's roster) and was simply not stored. This
// file pins the shared decision and the authority gate that decides who may store it.
//
// @test-inputs: ../lib/machine-peer-key-fill.js ../db/parts/14-record-sync.js ../lib/peer-identity.js ../db.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { peerKeyFill } = require('../lib/machine-peer-key-fill');
const recordSync = require('../db/parts/14-record-sync');
const { withClonedDb } = require('./helpers/temp-db');
// The db.js specifier is built with path.join(__dirname, ...) — a planner-followable specifier — so this
// file never carries a bare heavy `require('../db')` (the shape tests/lan-advertise.test.js documents).
const db = require(path.join(__dirname, '..', 'db.js'));

/** One real Ed25519 SPKI-DER member key, base64 — the exact spelling `peer.memberKey` is stored in. */
function memberKeyOf() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

const RELAY_ORIGIN = 'https://relay-one.example.test';
const OTHER_RELAY_ORIGIN = 'https://relay-two.example.test';

// =============================================================================================
// The shared decision, in isolation (pure, state-free, never throws)
// =============================================================================================

test('peerKeyFill fills an empty key, keeps the same key (so origins may refresh), refuses a different one', () => {
  const key = memberKeyOf();
  const block = { memberKey: key, relayOrigins: [RELAY_ORIGIN] };

  // No stored key (absent / '' / whitespace) -> the offered block may be stored.
  assert.equal(peerKeyFill(undefined, block), block);
  assert.equal(peerKeyFill(null, block), block);
  assert.equal(peerKeyFill('', block), block);
  assert.equal(peerKeyFill('   ', block), block);

  // The SAME key: allowed, so a same-identity block may refresh its relay origins.
  assert.equal(peerKeyFill(key, block), block);
  assert.equal(peerKeyFill(` ${key} `, block), block, 'the comparison trims, exactly as the stores do');

  // A DIFFERENT stored key: refused — no non-manifest channel may ever re-pin a row's identity.
  assert.equal(peerKeyFill(memberKeyOf(), block), null);
});

test('peerKeyFill refuses every unusable observation rather than half-storing one', () => {
  const key = memberKeyOf();
  // A non-object, an array, null/undefined, and a block with no usable key are all "no observation".
  for (const bad of [null, undefined, 'a-string', 42, [], ['x']]) {
    assert.equal(peerKeyFill('', bad), null, `nothing may be stored from ${JSON.stringify(bad)}`);
  }
  assert.equal(peerKeyFill('', { relayOrigins: [RELAY_ORIGIN] }), null, 'origins alone describe no peer lane');
  assert.equal(peerKeyFill('', { memberKey: '' }), null);
  assert.equal(peerKeyFill('', { memberKey: '   ' }), null);
  // The helper never throws on hostile input; it answers null.
  assert.doesNotThrow(() => peerKeyFill(key, Object.create(null)));
  assert.equal(peerKeyFill(key, Object.create(null)), null, 'a keyless bag is never a peer block');
});

// =============================================================================================
// The roster receiver's authority gate (db/parts/14-record-sync.js `replaceRosterMachines`)
//
// A roster key is stored ONLY when the push came from the CURRENT coordinator, or when the row IS the
// pushing instance's own row — the SAME gate `url` / `urls_json` / `lan_tls_json` already had. A push
// from any other peer stores NO key for a third-party row. Our own instance id is never written.
// =============================================================================================

test("a roster key is stored only from the coordinator or the row's own instance; a third party stores nothing", async () => {
  await withClonedDb(async () => {
    const firstKey = memberKeyOf();
    const secondKey = memberKeyOf();
    const row = (id) => db.listMachineRows().find((r) => r.instanceId === id);
    const COORD = 'coord-1';
    const PUSHER = 'pusher-9';
    const member = (id, key) => ({
      instanceId: id,
      urls: [`http://${id}.example:3556`],
      ...(key ? { peer: { memberKey: key, relayOrigins: [RELAY_ORIGIN] } } : {}),
    });

    // (1) A NON-coordinator's push of a THIRD-PARTY row's key stores nothing. The ROW is written (it
    //     names a dial address), but its key column stays '{}': the fill is refused.
    db.replaceRosterMachines({
      members: [member('peer-1', firstKey)],
      selfInstanceId: 'self-1',
      removable: [],
      sourceInstanceId: PUSHER,
      coordinatorId: COORD,
    });
    assert.equal(row('peer-1').peer, null, 'a non-coordinator cannot pin a third party');

    // (2) The CURRENT coordinator fills the EMPTY key.
    db.replaceRosterMachines({
      members: [member('peer-1', firstKey)],
      selfInstanceId: 'self-1',
      removable: [],
      sourceInstanceId: COORD,
      coordinatorId: COORD,
    });
    assert.equal(row('peer-1').peer.memberKey, firstKey, 'the coordinator fills the empty key');

    // (3) Even the coordinator may not REPLACE a different stored key: fill-empty-only outranks
    //     the authority, so the offered different key is refused and counted as a conflict.
    const before = recordSync.peerKeyConflictCount();
    db.replaceRosterMachines({
      members: [member('peer-1', secondKey)],
      selfInstanceId: 'self-1',
      removable: [],
      sourceInstanceId: COORD,
      coordinatorId: COORD,
    });
    assert.equal(row('peer-1').peer.memberKey, firstKey, 'a stored key survives a coordinator push offering another');
    assert.equal(recordSync.peerKeyConflictCount(), before + 1);

    // (4) A member always owns its OWN row, coordinator or not — the same gate url/lanTls share.
    db.replaceRosterMachines({
      members: [member(PUSHER, secondKey)],
      selfInstanceId: 'self-1',
      removable: [],
      sourceInstanceId: PUSHER,
      coordinatorId: COORD,
    });
    assert.equal(row(PUSHER).peer.memberKey, secondKey, 'a member may pin its own row');

    // (5) Our OWN instance id is never written, whatever the push claims.
    db.replaceRosterMachines({
      members: [member('self-1', secondKey)],
      selfInstanceId: 'self-1',
      removable: [],
      sourceInstanceId: 'self-1',
      coordinatorId: 'self-1',
    });
    assert.equal(row('self-1'), undefined, 'a push never writes the self row');

    // (6) A source-less push (a local owner / adopt call: sourceInstanceId '' — lib/pool-adopt.js,
    //     lib/machine-registry-rotation.js) keeps the earlier behaviour and may fill a third-party key.
    db.replaceRosterMachines({
      members: [member('peer-7', secondKey)],
      selfInstanceId: 'self-1',
      removable: [],
    });
    assert.equal(row('peer-7').peer.memberKey, secondKey, 'a source-less local push may fill');
  });
});

// =============================================================================================
// The pairing write (db/parts/14-record-sync.js `upsertMachineRow`, no `peerSource`)
// =============================================================================================

test('a pairing-sourced write (no peerSource) fills an empty key and never replaces a stored one', async () => {
  await withClonedDb(async () => {
    const firstKey = memberKeyOf();
    const secondKey = memberKeyOf();
    const row = (id) => db.listMachineRows().find((r) => r.instanceId === id);
    // lib/api/machine-directory-pairing.js stores the box's own `peer` block through this call with no
    // `peerSource`, so the ONE fill-empty-only rule applies — the same rule the probe agent uses.
    db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: firstKey, relayOrigins: [RELAY_ORIGIN] } });
    assert.equal(row('peer-1').peer.memberKey, firstKey, 'the pairing fills the empty key');
    // A re-pair offering a DIFFERENT key is refused, never re-pinned (only the manifest may re-pin).
    db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: secondKey, relayOrigins: [OTHER_RELAY_ORIGIN] } });
    assert.equal(row('peer-1').peer.memberKey, firstKey, 'a re-pair never replaces the stored key');
    assert.deepEqual(row('peer-1').peer.relayOrigins, [RELAY_ORIGIN], 'and never replaces its relay origins either');
  });
});

test('an absent peer block on a pairing write keeps whatever the row already holds', async () => {
  await withClonedDb(async () => {
    const key = memberKeyOf();
    const row = (id) => db.listMachineRows().find((r) => r.instanceId === id);
    db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556', peer: { memberKey: key, relayOrigins: [RELAY_ORIGIN] } });
    // A join response that carries no `peer` at all (an old box) writes '{}', and the CASE keeps the
    // stored value — the same rule the roster push relies on.
    db.upsertMachineRow({ instanceId: 'peer-1', url: 'http://peer.example:3556' });
    assert.deepEqual(row('peer-1').peer, { memberKey: key, relayOrigins: [RELAY_ORIGIN] }, 'no block never erases one');
  });
});

test('a block with origins but NO key stores nothing — there is no peer lane to describe', async () => {
  await withClonedDb(async () => {
    // The store normalizes first (`_normalizePeer`), so a keyless block is '{}' and the row keeps
    // whatever it held; the shared rule refuses the same block a second time for any caller that
    // reaches it with an already-normalized value.
    db.upsertMachineRow({ instanceId: 'peer-2', url: 'http://peer.example:3556', peer: { relayOrigins: [RELAY_ORIGIN] } });
    const row = db.listMachineRows().find((r) => r.instanceId === 'peer-2');
    assert.equal(row.peer, null, 'origins alone are never stored as a peer block');
    assert.equal(peerKeyFill('', { relayOrigins: [RELAY_ORIGIN] }), null, 'and the shared rule says the same thing');
  });
});
