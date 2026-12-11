'use strict';

// The
// roster import stores a box under a DIALABLE address and a NAME.
//
//   A NON-self member's loopback URLs (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) are
//          not stored as its dial address — those are the HUB's own SSH forwards, meaningless off-hub.
//   Each member's advertised relay origins (`peer.relayOrigins`, https only) head the stored
//          URL list.
//   The member's `displayName` is stored, and an EMPTY incoming name never blanks a stored one
//          (the same rule db/parts/14-record-sync.js `upsertMachineRow` already had).
//   (the label ladder itself) is covered by tests/machine-row-names.test.js.
//
// Fixtures use invented ids and RFC 5737 documentation addresses only.
//
// @test-inputs: ../db/parts/14-record-sync.js ../lib/machine-registry-rotation.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));

const SELF_ID = 'ctm-self-3456';
const PEER_ID = 'ctm-box-a-3456';
const PEER_URL = 'https://192.0.2.10:3456';
const RELAY_ORIGIN = 'https://relay-a.example.test';
// A real ed25519 SPKI key: `_normalizeMemberKey` rejects anything that is not one, so a literal
// string would silently store '{}' and prove nothing.
const MEMBER_KEY = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

/** The stored row as the registry reads it. */
function stored(instanceId) {
  return db.listMachineRows().find((row) => row.instanceId === instanceId) || null;
}

/* ================================================================================================
 * A loopback URL is never a non-self row's dial address
 * ============================================================================================== */

test('every loopback shape is dropped from a non-self member, the dialable one survives', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{
        instanceId: PEER_ID,
        url: 'http://localhost:3456',
        urls: ['http://localhost:3456', 'http://box-a.localhost:3456', 'http://127.0.0.1:3456', 'http://127.9.9.9:3456', 'http://[::1]:3456', PEER_URL],
      }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    const row = stored(PEER_ID);
    assert.ok(row, 'the member is stored');
    assert.equal(row.url, PEER_URL, 'the loopback forward is not the stored dial address');
    assert.deepEqual(row.urls, [PEER_URL], 'and it is not in the dial list either');
  });
});

test('a member whose ONLY address is loopback keeps the ROW (the earlier dial behaviour)', async () => {
  await withClonedDb(async () => {
    // The deviation this pins: the entry is not the dial address *of choice* (nothing else was named),
    // and the ROW is not dropped. Dropping it was a regression — `lib/population-directory.js`
    // `pinnedRootBase`, `lib/population-configuration.js` `knownIds` and the catalog all read the row,
    // so a peer that advertised a loopback address stopped being dialable and stopped being a known
    // coordinator (tests-integration/machine-pool-pairing.test.js:389/620 caught exactly that).
    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, url: 'http://127.0.0.1:3456', urls: ['http://127.0.0.1:3456'] }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    const row = stored(PEER_ID);
    assert.ok(row, 'the member keeps a row: the identity is known even when the address is not usable here');
    assert.equal(row.url, 'http://127.0.0.1:3456', 'the only address it named is the last-resort dial address');
    assert.deepEqual(row.urls, ['http://127.0.0.1:3456']);
  });
});

test('loopback entries are demoted behind every dialable one (the dial address is never loopback)', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{
        instanceId: PEER_ID,
        url: 'http://box-a.localhost:3456',
        urls: ['http://box-a.localhost:3456', 'http://127.0.0.1:3456', PEER_URL],
      }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    const row = stored(PEER_ID);
    assert.equal(row.url, PEER_URL, 'the one address that works off-hub is the dial address');
    assert.deepEqual(row.urls, [PEER_URL], 'and the hub loopbacks are not offered beside it');
  });
});

test('a member naming NO address at all is still not a row', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, displayName: 'Box A' }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(stored(PEER_ID), null, 'the earlier rule: no address named ⇒ no row');
  });
});

test('a URL that does not parse is kept (its reachability is unknown, not false)', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, url: 'box-a:3456', urls: ['box-a:3456'] }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    const row = stored(PEER_ID);
    assert.ok(row, 'an unparseable entry is not known to be loopback');
    assert.equal(row.url, 'box-a:3456');
  });
});

/* ================================================================================================
 * The advertised relay origins come FIRST
 * ============================================================================================== */

test('the member\'s relay origins head the stored dial list, ahead of its direct URLs', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{
        instanceId: PEER_ID,
        url: PEER_URL,
        urls: [PEER_URL, 'http://127.0.0.1:3456'],
        peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
      }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    const row = stored(PEER_ID);
    assert.equal(row.url, RELAY_ORIGIN, 'the relay origin is the dial address a phone off-LAN can use');
    assert.deepEqual(row.urls, [RELAY_ORIGIN, PEER_URL], 'relay origins first, then the direct entries');
    assert.deepEqual(row.peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'and the block is persisted');
  });
});

test('a non-https or malformed origin is not a dial address', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{
        instanceId: PEER_ID,
        url: PEER_URL,
        urls: [PEER_URL],
        peer: { memberKey: MEMBER_KEY, relayOrigins: ['http://plain.example.test', `${RELAY_ORIGIN}/path`] },
      }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(stored(PEER_ID).url, PEER_URL, 'only an https ORIGIN is usable');
  });
});

/* ================================================================================================
 * The name rides the roster, and an empty name never blanks a stored one
 * ============================================================================================== */

test('a roster name is stored, and a later nameless push keeps it', async () => {
  await withClonedDb(async () => {
    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, displayName: 'Box A', url: PEER_URL, urls: [PEER_URL] }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(stored(PEER_ID).displayName, 'Box A');

    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, displayName: '', url: PEER_URL, urls: [PEER_URL] }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(stored(PEER_ID).displayName, 'Box A', 'an empty incoming name never blanks the stored one');

    db.replaceRosterMachines({
      members: [{ instanceId: PEER_ID, displayName: 'Box A renamed', url: PEER_URL, urls: [PEER_URL] }],
      selfInstanceId: SELF_ID,
      removable: [],
    });
    assert.equal(stored(PEER_ID).displayName, 'Box A renamed', 'a non-empty name still wins');
  });
});

/* ================================================================================================
 * The PULL leg (lib/machine-registry-rotation.js `rosterLeg`) — names and peer blocks survive it
 * ============================================================================================== */

const rotationAccess = require('../lib/machine-registry-rotation');

/** The rotation factory's deps, as lib/machine-registry.js wires them. */
function rotationDeps({ captured }) {
  const pool = {
    hasPool: () => true,
    isMember: () => true,
    isNewer: () => true,
    members: () => [],
    rosterVersion: () => 0,
    setRosterVersion: async () => {},
    setMembers: async () => {},
  };
  return {
    getJsonBox: async (url, pathname) => (pathname === '/api/pool/roster'
      ? {
        ok: true,
        status: 200,
        body: {
          version: { generation: 2 },
          members: [{
            instanceId: PEER_ID,
            displayName: 'Box A',
            url: PEER_URL,
            urls: [PEER_URL, 'http://127.0.0.1:3456'],
            peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
          }],
        },
      }
      : { ok: false, status: 404, body: null }),
    machinePoolOf: () => pool,
    selfInstanceId: () => SELF_ID,
    string: (value, max = 1000) => String(value == null ? '' : value).slice(0, max),
    trimUrl: (value) => String(value == null ? '' : value).trim().replace(/\/+$/, ''),
    dispatchOwnerMutation: async (handle, fn, args) => {
      captured.push({ fn, args });
      return handle[fn](...args);
    },
    noteRegistryChanged: () => {},
  };
}

test('the pull leg carries the member name and peer block into the roster import', async () => {
  await withClonedDb(async () => {
    const captured = [];
    const access = rotationAccess(rotationDeps({ captured }));
    const result = await access.rosterLeg({ instanceId: PEER_ID }, 'https://192.0.2.10:3456', { deps: { db }, adoptRoster: true });

    const member = captured[0].args[0].members[0];
    assert.equal(member.displayName, 'Box A', 'the name survives the pull leg');
    assert.deepEqual(member.peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'so does the peer block');
    assert.ok(result.members, 'the leg reports what it adopted');

    const row = stored(PEER_ID);
    assert.equal(row.displayName, 'Box A');
    assert.equal(row.url, RELAY_ORIGIN, 'the adopted row is dialable off-LAN (through the pull path)');
    assert.deepEqual(row.urls, [RELAY_ORIGIN, PEER_URL], 'and the loopback forward did not survive either');
  });
});

/* ================================================================================================
 * The JOIN leg (lib/pool-adopt.js `normalizeJoinMembers`) — a joined member arrives the SAME way
 * ==============================================================================================
 * A pool join (`POST /api/machine-pairing/join`, `POST /api/pool/adopt-invite`) installs the same
 * roster through `replaceRosterMachines` as a pull does, so the entry it hands over must carry the same
 * two facts. `normalizeJoinMembers` used to build `{instanceId, urls}` only, which is why a JOINED
 * member was nameless and undialable off-LAN while a pulled one was not. */

const poolAdopt = require('../lib/pool-adopt');

test('the join leg carries the member name and peer block into the roster import too', async () => {
  await withClonedDb(async () => {
    const adopted = [];
    const pool = { adopt: async (spec) => { adopted.push(spec); return spec; }, members: () => [] };

    const result = await poolAdopt.applyPoolJoin({
      token: 'ctmpool1_testpool.secret',
      version: { generation: 3 },
      members: [
        { instanceId: SELF_ID, urls: [PEER_URL] },
        {
          instanceId: PEER_ID,
          displayName: 'Box A',
          urls: [PEER_URL, 'http://127.0.0.1:3456'],
          peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
        },
      ],
    }, { pool, db, selfInstanceId: SELF_ID });

    const entry = result.entries[0];
    assert.equal(entry.instanceId, PEER_ID, 'self is still excluded from the entries');
    assert.equal(entry.displayName, 'Box A', 'the name survives the join leg');
    assert.deepEqual(entry.peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'so does the peer block');
    assert.deepEqual(adopted[0].members, [PEER_ID], 'the pool store still takes instance ids only');

    const row = stored(PEER_ID);
    assert.ok(row, 'the joined member is a registry row');
    assert.equal(row.displayName, 'Box A', 'and it is stored under its name');
    assert.equal(row.url, RELAY_ORIGIN, 'the relay origin is the dial address a phone off-LAN can use');
    assert.deepEqual(row.urls, [RELAY_ORIGIN, PEER_URL], 'relay origin first, the hub loopback forward dropped');
    assert.deepEqual(row.peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'the block is persisted');
  });
});
