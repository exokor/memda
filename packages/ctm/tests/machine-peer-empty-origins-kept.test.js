'use strict';

// A peer that advertises an EMPTY `relayOrigins` never erases the non-empty list a row already holds
// (lib/machine-peer-key-fill.js keepStoredRelayOrigins, applied in db/parts/14-record-sync.js
// `_peerWriteValue`) — whatever `memberKey` it arrives over. Observed off-LAN: a
// coordinator that advertised [] while its relay refresh failed left the member's coordinator row with
// no origin, so the uplink plan named only the dead LAN address.
//
// Tier: UNIT. A real cloned temp DB; the stored value is re-read through `listMachineRows()` from
// the database file (the same read a restarted process makes), and the dial plan is computed from it.

// @test-inputs: ../lib/machine-peer-key-fill.js ../db/parts/14-record-sync.js ../db.js ../lib/member-dial-candidates.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const { keepStoredRelayOrigins } = require('../lib/machine-peer-key-fill');
const dial = require('../lib/member-dial-candidates');
const db = require(path.join(__dirname, '..', 'db.js'));

const ID = 'ctm-empty-origins-coord';
const ORIGIN = 'https://c.r.example.test';

function memberKeyOf() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

const rowOf = () => db.listMachineRows().find((r) => r.instanceId === ID || r.instance_id === ID);
const write = (peer, opts) => db.upsertMachineRow({ instanceId: ID, url: 'https://192.0.2.1:3466', enabled: 1, peer }, opts);

test('keepStoredRelayOrigins: any empty incoming keeps the stored list, whatever the key', () => {
  const stored = { memberKey: 'k', relayOrigins: [ORIGIN] };
  assert.deepEqual(keepStoredRelayOrigins({ memberKey: 'k', relayOrigins: [] }, stored).relayOrigins, [ORIGIN]);
  // The key-equality condition is GONE — a new key no longer disarms the guard.
  assert.deepEqual(keepStoredRelayOrigins({ memberKey: 'other', relayOrigins: [] }, stored).relayOrigins, [ORIGIN],
    'an empty list never erases the stored origins, even over a different key');
  assert.equal(keepStoredRelayOrigins({ memberKey: 'k', relayOrigins: ['https://n.r.example.test'] }, stored), null);
  assert.equal(keepStoredRelayOrigins({ memberKey: 'k', relayOrigins: [] }, { memberKey: 'k', relayOrigins: [] }), null);
  assert.equal(keepStoredRelayOrigins({ memberKey: 'k', relayOrigins: [] }, null), null);
});

test('a manifest advertising [] does not erase the stored relay origin, and the plan still offers it after a re-read', async () => {
  await withClonedDb(async () => {
    const memberKey = memberKeyOf();
    write({ memberKey, relayOrigins: [ORIGIN] }, { peerSource: 'manifest' });
    assert.deepEqual(rowOf().peer.relayOrigins, [ORIGIN], 'the origin is stored');

    write({ memberKey, relayOrigins: [] }, { peerSource: 'manifest' }); // the empty advertisement
    write({ memberKey, relayOrigins: [] }); // and the roster channel's empty copy

    // "Restart": the row is read back from the database file, not from any in-memory copy.
    const reread = rowOf();
    assert.deepEqual(reread.peer.relayOrigins, [ORIGIN], 'the stored origin survived the empty advertisements');
    const kinds = dial.applicationDialCandidates(reread, { aliasOrigin: '', bootstrap: true, keepRelayWhenPinned: true }).map((c) => c.kind);
    assert.ok(kinds.includes('relay'), `the plan still offers the relay candidate (kinds: ${kinds.join(',')})`);
  });
});

test('an empty relayOrigins manifest over a DIFFERENT memberKey stores the new key and keeps the stored origin', async () => {
  await withClonedDb(async () => {
    const memberKey = memberKeyOf();
    write({ memberKey, relayOrigins: [ORIGIN] }, { peerSource: 'manifest' });
    assert.deepEqual(rowOf().peer.relayOrigins, [ORIGIN], 'the origin is stored');
    // A manifest re-pins a NEW memberKey and advertises []. The old origin must survive.
    const rekey = memberKeyOf();
    write({ memberKey: rekey, relayOrigins: [] }, { peerSource: 'manifest' });
    assert.equal(rowOf().peer.memberKey, rekey, 'a manifest may re-pin the key');
    assert.deepEqual(rowOf().peer.relayOrigins, [ORIGIN], 'the re-pin keeps the stored origin');
    const kinds = dial.applicationDialCandidates(rowOf(), { aliasOrigin: '', bootstrap: true, keepRelayWhenPinned: true }).map((c) => c.kind);
    assert.ok(kinds.includes('relay'), `the plan still offers the relay candidate (kinds: ${kinds.join(',')})`);
  });
});

test('a non-empty advertisement still replaces the list', async () => {
  await withClonedDb(async () => {
    const memberKey = memberKeyOf();
    write({ memberKey, relayOrigins: [ORIGIN] }, { peerSource: 'manifest' });
    write({ memberKey, relayOrigins: ['https://n.r.example.test'] }, { peerSource: 'manifest' });
    assert.deepEqual(rowOf().peer.relayOrigins, ['https://n.r.example.test']);
  });
});
