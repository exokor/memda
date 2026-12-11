'use strict';

// A probe
// whose manifest read returns a 5xx writes NOTHING to the peer/origin state on the `machines` row.
//
// The guard this pins is `lib/machine-registry/parts/01-probe-agent.js:1067` — `observedPeer` and
// `observedLanTls` are both `probe.ok ? ... : null`, and the owner write at :1102 is only reached when
// `urlMoved` (itself `probe.ok && ...`) or a pin/peer diff fires. A 5xx therefore leaves the stored
// `peer_json` (memberKey + relayOrigins), `url` and `urls_json` byte-identical: the failure-class
// observation (a coordinator restarting, a relay hiccup) can never demote the one off-LAN origin.
// Only an identity answer (`origin_foreign`) demotes; a 5xx keeps the last-known-good.
//
// Tier: UNIT. A cloned temp DB and the registry's own injected-`fetchImpl` sweep seam — no port,
// no socket, no wall clock. The 5xx body path and the relay-relearn path are both covered.
//
// @test-inputs: ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-relay-relearn.js ../db/parts/14-record-sync.js ../db.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const registry = require('../lib/machine-registry');
const relayRelearn = require('../lib/machine-relay-relearn');
const db = require(path.join(__dirname, '..', 'db.js'));

const T0 = 1_700_000_000_000;
const MANIFEST_PATH = '/api/sync/manifest';
const PEER_ID = 'ctm-member-b';
const PEER_URL = 'https://box-b.lan.example.test:3656';
const RELAY_ORIGIN = 'https://member-b.r.example.test';
const SPKI = 'a'.repeat(64);
/** base64 of an Ed25519 SPKI DER — the only shape `_normalizeMemberKey` accepts. */
const MEMBER_KEY = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

/** The box-side fetch double: a 5xx on the manifest path (everything else 404s). */
function fetch5xx(status = 503) {
  return async (url) => {
    const { pathname } = new URL(url);
    await Promise.resolve();
    if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: false, status, json: async () => ({}) };
  };
}

/** One probe sweep on the injected hub clock; `deps` may add a verifier for the relearn leg. */
function sweep(fetchImpl, { at = T0, extraDeps = {} } = {}) {
  return registry.probeMachinesOnce(
    { fetchImpl },
    {
      db,
      now: () => at,
      awayPathProxyExists: false,
      machinePool: { hasPool: () => false },
      healthTransitions: { append: () => {} },
      ...extraDeps,
    },
  );
}

/** Count/inspect an owner `upsertMachineRow` while letting a real write still persist. */
async function withUpsertSpy(run) {
  const writes = [];
  const original = db.upsertMachineRow;
  db.upsertMachineRow = (row, opts) => {
    writes.push({ row: { ...row }, opts });
    return original.call(db, row, opts);
  };
  try {
    await run(writes);
  } finally {
    db.upsertMachineRow = original;
  }
  return writes;
}

const rawRow = () => db.listMachineRows().find((r) => (r.instanceId || r.instance_id) === PEER_ID) || null;

test.afterEach(() => {
  registry._resetMachineRegistryStateForTests();
  relayRelearn._resetForTests();
});

/* ================================================================================================
 * The 5xx pin — the direct manifest probe
 * ============================================================================================== */

test('a manifest probe whose fetch returns 503 calls no upsertMachineRow and leaves the peer/url bytes untouched', async () => {
  await withClonedDb(async () => {
    // A stored identity-proofed peer block whose relay origin is the member's only off-LAN dial.
    db.upsertMachineRow({ instanceId: PEER_ID, displayName: 'Member B', url: PEER_URL, urls: [PEER_URL], peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] } });
    const before = JSON.stringify(rawRow());

    const writes = await withUpsertSpy(async () => {
      await sweep(fetch5xx(503));
    });
    assert.deepEqual(writes, [], 'a 5xx offers nothing to write (probe.ok guard)');
    assert.equal(JSON.stringify(rawRow()), before, 'the stored peer_json/url/urls_json are byte-identical');
    assert.deepEqual(rawRow().peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'the off-LAN origin is kept');
  });
});

/* ================================================================================================
 * The 5xx pin — the relay re-learn leg (a different transport, the same "no write" rule)
 * ============================================================================================== */

test('a relay relearn that answers 503 calls no upsertMachineRow and leaves the row untouched', async () => {
  await withClonedDb(async () => {
    // A pinned row WITH a relay origin: the failed direct probe falls into the relay relearn, whose
    // own proof is stubbed to a 5xx code. The row must not move.
    db.upsertMachineRow({
      instanceId: PEER_ID,
      displayName: 'Member B',
      url: PEER_URL,
      urls: [PEER_URL],
      peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] },
      lanTls: { fingerprint: 'b'.repeat(64), spki: SPKI, urls: [PEER_URL] },
    });
    const before = JSON.stringify(rawRow());

    const writes = await withUpsertSpy(async () => {
      await sweep(fetch5xx(503), {
        extraDeps: { verifyOriginIdentity: async () => ({ ok: false, code: 'http_503' }) },
      });
    });
    assert.deepEqual(writes, [], 'a relay that answers 503 adopts nothing (relay_failed, no write)');
    assert.equal(JSON.stringify(rawRow()), before, 'the row is byte-identical after the 5xx relearn');
    assert.equal(relayRelearn.relearnRecordFor(PEER_ID).outcome, 'relay_failed', 'the relearn reached the relay_failed verdict');
  });
});

/* ================================================================================================
 * Positive control — a 200 manifest with a NEW origin DOES write (the pin is not "nothing ever writes")
 * ============================================================================================== */

test('control: a 200 manifest carrying the peer block still writes the row (the pin only blocks failures)', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: PEER_ID, displayName: 'Member B', url: PEER_URL, urls: [PEER_URL], peer: { memberKey: MEMBER_KEY } });
    const writes = await withUpsertSpy(async () => {
      await registry.probeMachinesOnce(
        { fetchImpl: async (url) => {
          const { pathname } = new URL(url);
          await Promise.resolve();
          if (pathname !== MANIFEST_PATH) return { ok: false, status: 404, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: PEER_ID, executionHost: { displayName: 'Member B' }, peer: { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] } } }) };
        } },
        { db, now: () => T0, awayPathProxyExists: false, machinePool: { hasPool: () => false }, healthTransitions: { append: () => {} } },
      );
    });
    assert.equal(writes.length, 1, 'the identity-proved manifest wrote its new relay origin');
    assert.deepEqual(rawRow().peer, { memberKey: MEMBER_KEY, relayOrigins: [RELAY_ORIGIN] }, 'the origin reached the row');
  });
});
