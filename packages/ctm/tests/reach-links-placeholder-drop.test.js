'use strict';

// @test-inputs: ../lib/reach-links.js ../lib/api/reach.js

// The coordinator drops the placeholder POOL link at load, and persists the drop.
//
// The drop now
// covers EVERY kind. It was once scoped to `kind === 'pool'` on the reading that a `grant` row's grantor is
// H's own reach identity, whatever it says; the census shows a `grant` row filed under the same
// fallback id is the same phantom — `ctm-unknown-host-<port>` names no machine, so nothing can attach
// to it and the page draws a duplicate row. The regex and its predicate are EXPORTED
// (`FALLBACK_INSTANCE_ID_RE`, `isPlaceholderInstanceId`) so the machine-registry row drop
// reuses this one spelling.
//
// The state this guards against: two rows for one machine — a member instance id
// (`ctm-box-3456-abcdef` here, health unknown, its history push failing) and a phantom
// `ctm-unknown-host-3456` pool link (live:false) left behind
// by the fallback identity a later fix removed. An earlier fix stopped NEW placeholder links being
// filed; nothing removed the one already on disk, so it survived every restart.
//
// At load, a record whose grantor matches the `ctm-unknown-host-<port>` fallback id is
// dropped, the drop is persisted through the store's ONE write path, and one line says what went.
// Everything else — a real-id pool record, and a grant record under a real id — is kept byte for byte.
//
// Tier: UNIT. One node:test process, no port, no child process, no clock: every store below is rooted
// in its own `fs.mkdtempSync` under os.tmpdir(), and the store's own hermeticity guard is
// armed by this being a `--test` child.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLinkStore, isPlaceholderInstanceId, FALLBACK_INSTANCE_ID_RE } = require('../lib/reach-links');
const { atomicWriteFileSync } = require('../atomic-write');

// The placeholder shape lib/api/reach.js `FALLBACK_INSTANCE_ID_RE` refuses to file, and the two
// ids the coordinator held: the phantom link's grantor, and the machine's own (fake) instance id. Both
// are stand-ins — nothing here is a real machine, host or user name.
const PLACEHOLDER_ID = 'ctm-unknown-host-3456';
const MEMBER_ID = 'ctm-box-3456-abcdef';
// A `ctmpool1_…` credential is what makes a row `kind: 'pool'` when it is read back. Built at runtime:
// a literal credential of any shape is a secret-shaped string nothing here needs.
const POOL_TOKEN = `ctmpool1_${crypto.randomBytes(8).toString('base64url')}.${crypto.randomBytes(16).toString('base64url')}`;

/**
 * A store over its own temp dir, with its data file pre-seeded exactly as a previous life wrote it.
 * `atomicWrite` is the store's ONE write path, wrapped in a recorder, so a case can assert whether the
 * load wrote at all instead of inferring it from file bytes the store would have re-serialised anyway.
 */
function seededStore(rows, { log } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-placeholder-'));
  fs.mkdirSync(path.join(dir, 'reach'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'reach', 'links.json'), `${JSON.stringify({ v: 1, links: rows }, null, 2)}\n`, { mode: 0o600 });
  const writes = [];
  const store = createLinkStore({
    dataDir: dir,
    log,
    atomicWrite: (file, data, options) => {
      writes.push({ file, data });
      atomicWriteFileSync(file, data, options);
    },
  });
  return { store, dir, writes, file: path.join(dir, 'reach', 'links.json') };
}

const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).links;
const ids = (rows) => rows.map((row) => row.linkId).sort();

/** A `grant` row (no pool credential) under `grantor`. */
const grantRow = (linkId, grantor, extra = {}) => ({
  linkId,
  kind: 'grant',
  grantorInstanceId: grantor,
  grantorName: 'H',
  attachHash: 'ab'.repeat(32),
  grantToken: '',
  egressPort: null,
  createdAt: 1,
  lastAttachedAt: null,
  ...extra,
});

// ---------------------------------------------------------------------------------------------
// The placeholder pool record is gone — from list() AND from the persisted file.
// ---------------------------------------------------------------------------------------------

test('load drops the ctm-unknown-host pool link from list() and from the file, and logs it', async (t) => {
  const lines = [];
  const { store, dir, writes, file } = seededStore([
    {
      linkId: 'synthlink01',
      kind: 'pool',
      grantorInstanceId: PLACEHOLDER_ID,
      grantorName: 'Box Alpha',
      grantToken: POOL_TOKEN,
      egressPort: 33081,
      createdAt: 1700000000000,
      lastAttachedAt: null,
    },
    {
      linkId: 'keptpoolid01',
      kind: 'pool',
      grantorInstanceId: MEMBER_ID,
      grantorName: 'Box Alpha',
      grantToken: POOL_TOKEN,
      egressPort: 33082,
      createdAt: 1794945347240,
      lastAttachedAt: null,
    },
    {
      linkId: 'keptgrantid1',
      kind: 'grant',
      grantorInstanceId: 'ctm-box-3456-abcdef',
      grantorName: 'Box Alpha',
      attachHash: 'ab'.repeat(32),
      grantToken: '',
      egressPort: null,
      createdAt: 1794945347250,
      lastAttachedAt: null,
    },
  ], { log: (message) => lines.push(message) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await store.load();

  assert.equal(store.get('synthlink01'), null, 'the placeholder row is not addressable after load');
  assert.deepEqual(ids(store.list()), ['keptgrantid1', 'keptpoolid01'], 'list() keeps exactly the real rows');
  assert.equal(store.list().some((row) => row.grantorInstanceId === PLACEHOLDER_ID), false,
    'no row is filed under the fallback instance id');

  // Persisted through the store's own write path, so the drop survives the restart that read it.
  assert.equal(writes.length, 1, 'the drop went through the store’s ONE write path');
  assert.equal(writes[0].file, file, '…onto the links file itself');
  assert.deepEqual(ids(onDisk(file)), ['keptgrantid1', 'keptpoolid01'], 'the file no longer holds the placeholder');
  assert.equal(store.lastWriteError(), null, 'the persisted drop was a clean write');

  assert.equal(lines.length, 1, 'exactly one line is logged');
  assert.match(lines[0], /synthlink01|ctm-unknown-host-3456/, 'the line names what was dropped');

  // A SECOND store over the same dir agrees: the drop is durable, not a per-process view.
  const reopened = createLinkStore({ dataDir: dir, log: () => {} });
  await reopened.load();
  assert.deepEqual(ids(reopened.list()), ['keptgrantid1', 'keptpoolid01'], 'a fresh load sees the same rows');
});

test('a store with nothing to drop writes nothing and logs nothing', async (t) => {
  const lines = [];
  const { store, dir, writes } = seededStore([
    // Both REAL ids — a pool row under the member's own id, and a grant row under H's reach identity.
    // Neither matches the fallback spelling, so the load is a no-op (not every row is a
    // suspect: only the fallback id is).
    { linkId: 'keptgrantid1', kind: 'grant', grantorInstanceId: 'ctm-box-3456-abcdef', grantorName: 'H', attachHash: 'ab'.repeat(32), grantToken: '', egressPort: null, createdAt: 1, lastAttachedAt: null },
    { linkId: 'keptpoolid01', kind: 'pool', grantorInstanceId: MEMBER_ID, grantorName: 'Box Alpha', grantToken: POOL_TOKEN, egressPort: 33081, createdAt: 2, lastAttachedAt: null },
  ], { log: (message) => lines.push(message) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await store.load();

  assert.deepEqual(lines, [], 'a clean file logs no line at all');
  assert.deepEqual(writes, [], 'an untouched store is not rewritten');
  assert.deepEqual(ids(store.list()), ['keptgrantid1', 'keptpoolid01']);
});

// ---------------------------------------------------------------------------------------------
// The GRANT kind is dropped on the same id, which the earlier scoping missed.
// ---------------------------------------------------------------------------------------------

test('load drops a GRANT record filed under the fallback id, and keeps the real ones', async (t) => {
  const lines = [];
  const { store, dir, writes, file } = seededStore([
    grantRow('grantphantom', PLACEHOLDER_ID),
    // The same spelling with ANOTHER port — a second placeholder, dropped like the first.
    grantRow('grantphantom2', 'ctm-unknown-host-6600'),
    grantRow('keptgrantid1', 'ctm-box-3456-abcdef'),
    // A real id that merely STARTS with the fallback spelling: the pattern is anchored, so this is a
    // real link and is kept.
    grantRow('prefixedid', `${PLACEHOLDER_ID}-suffix`),
  ], { log: (message) => lines.push(message) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await store.load();

  assert.equal(store.get('grantphantom'), null, 'the phantom grant link is not addressable after load');
  assert.deepEqual(ids(store.list()), ['keptgrantid1', 'prefixedid'],
    'only the fallback-id grant rows went; every real row is kept');
  assert.deepEqual(ids(onDisk(file)), ['keptgrantid1', 'prefixedid'], 'the file agrees');
  assert.equal(writes.length, 1, 'the drop was persisted in ONE write');
  assert.equal(store.lastWriteError(), null, 'the persisted drop was a clean write');
  assert.equal(lines.length, 1, '…and one line says so');
  assert.match(lines[0], /^\[reach-links\] dropped 2 placeholder reach link\(s\) \(grantor ctm-unknown-host-3456, ctm-unknown-host-6600\)/,
    'the line counts what went and names each fallback id');

  // The kept rows are still fully usable, with their kind intact.
  assert.equal(store.get('keptgrantid1').kind, 'grant');
  assert.equal(store.get('keptgrantid1').grantorInstanceId, 'ctm-box-3456-abcdef');
});

// ---------------------------------------------------------------------------------------------
// Every other record is kept, whatever it is.
// ---------------------------------------------------------------------------------------------

test('a real-id pool record and a grant record with a real id are kept, alongside the drop', async (t) => {
  const rows = [
    // A pool record under the member's REAL id — the pool uplink's own link, and the one that must
    // keep working (it legitimately arrives before this hub holds a registry row for the member).
    { linkId: 'poolid01', kind: 'pool', grantorInstanceId: MEMBER_ID, grantorName: 'Box Alpha', grantToken: POOL_TOKEN, egressPort: 33081, createdAt: 7, lastAttachedAt: null },
    // A real id that merely STARTS with the fallback spelling: the pattern is anchored, so this is a
    // real link and is kept.
    { linkId: 'prefixedid', kind: 'pool', grantorInstanceId: `${PLACEHOLDER_ID}-suffix`, grantorName: 'Box Alpha', grantToken: POOL_TOKEN, egressPort: 1, createdAt: 8, lastAttachedAt: null },
    // A GRANT record whose grantor is the fallback id GOES TOO. The earlier scoping left it alone (see the file
    // header); the fallback id names no machine for either kind, and the row is the same phantom the
    // census found on the coordinator.
    { linkId: 'grantfallback', kind: 'grant', grantorInstanceId: PLACEHOLDER_ID, grantorName: 'H', attachHash: 'cd'.repeat(32), grantToken: '', egressPort: null, createdAt: 10, lastAttachedAt: null },
    // …and the same fallback with ANOTHER port — a second placeholder, dropped like the first (one
    // fallback spelling per listener port, which is how two members collided).
    { linkId: 'otherport001', kind: 'pool', grantorInstanceId: 'ctm-unknown-host-6600', grantorName: '', grantToken: POOL_TOKEN, egressPort: 2, createdAt: 9, lastAttachedAt: null },
  ];
  const lines = [];
  const { store, dir, writes, file } = seededStore(rows, { log: (message) => lines.push(message) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await store.load();

  assert.deepEqual(ids(store.list()), ['poolid01', 'prefixedid'],
    'both fallback-id rows went (pool and grant); every other record is kept');
  assert.deepEqual(ids(onDisk(file)), ['poolid01', 'prefixedid'],
    'the file still holds every kept row');
  assert.equal(writes.length, 1, 'the drop was persisted in ONE write');
  assert.equal(lines.length, 1, '…and one line says so');
  assert.match(lines[0], /^\[reach-links\] dropped 2 placeholder reach link\(s\).*ctm-unknown-host-6600/,
    'the line counts what went and names the fallback id');

  // The kept records are still fully usable: the pool row still resolves for its member (its exact
  // grantor id is what lib/reach-links.js `_verifyPoolAttach` matches on).
  assert.equal(store.get('poolid01').grantorInstanceId, MEMBER_ID);
  assert.equal(store.get('poolid01').kind, 'pool');
  assert.equal(store.get('prefixedid').grantorInstanceId, `${PLACEHOLDER_ID}-suffix`);
});

test('a pool record is recognised by its credential when the stored kind is absent', async (t) => {
  // Every links.json written by an older build has no `kind`; the kind is derived from the grant token. The
  // drop no longer reads the kind at all, but the credential derivation must still hold — a row written
  // by an older build has to be recognised (and dropped) exactly as it was.
  const { store, dir, file } = seededStore([
    { linkId: 'legacyplaceholder', grantorInstanceId: PLACEHOLDER_ID, grantorName: 'Box Alpha', grantToken: POOL_TOKEN, egressPort: 33081, createdAt: 11, lastAttachedAt: null },
    // …and a kind-less row with NO pool credential is a `grant` row, so it drops on the same id.
    { linkId: 'legacygrantph', grantorInstanceId: PLACEHOLDER_ID, grantorName: 'H', attachHash: 'ab'.repeat(32), egressPort: null, createdAt: 12, lastAttachedAt: null },
    { linkId: 'legacyid01', grantorInstanceId: MEMBER_ID, grantorName: 'Box Alpha', grantToken: POOL_TOKEN, egressPort: 33082, createdAt: 13, lastAttachedAt: null },
  ], { log: () => {} });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await store.load();

  assert.deepEqual(ids(store.list()), ['legacyid01'],
    'a kind-less placeholder row is dropped whatever credential it carries');
  assert.deepEqual(ids(onDisk(file)), ['legacyid01'], 'and the file agrees');
  assert.equal(store.get('legacyid01').kind, 'pool', 'the derived kind is still what the row means');
});

// ---------------------------------------------------------------------------------------------
// The ONE exported predicate — the machine-row worker reuses this spelling.
// ---------------------------------------------------------------------------------------------

test('isPlaceholderInstanceId pins the exported pattern for both call sites', () => {
  for (const id of [PLACEHOLDER_ID, 'ctm-unknown-host-6600', ` ${PLACEHOLDER_ID} `, 'ctm-unknown-host-0']) {
    assert.equal(isPlaceholderInstanceId(id), true, `${JSON.stringify(id)} is a fallback id`);
    assert.equal(FALLBACK_INSTANCE_ID_RE.test(String(id).trim()), true, `${JSON.stringify(id)} matches the regex too`);
  }
  for (const id of [MEMBER_ID, `${PLACEHOLDER_ID}-suffix`, 'ctm-unknown-host-', 'ctm-unknown-host-abc',
    'xctm-unknown-host-3456', '', null, undefined, 42]) {
    assert.equal(isPlaceholderInstanceId(id), false, `${JSON.stringify(id)} is NOT a fallback id`);
  }
});
