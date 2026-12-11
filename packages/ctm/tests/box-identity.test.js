'use strict';

// The stable box identity, unit tier.
//
// This file drives lib/box-identity.js + lib/migrations/v102-box-identity.js over a SYNTHETIC in-memory
// `node:sqlite` handle built with the real DDL (machine_self from v56 + the v102 guarded ALTER;
// pool_box_ids from v102; machine_id_aliases from lib/migrations/hub-role.js; instance_lineage from
// db/parts/06-current-hosted.js incl. its `cross_host` ALTER). Nothing here touches a live home, a
// network, or a port: no `../db` require, so the runner classifies it unit and no DB is opened.
//
// Each behaviour names its own test:
//   alias chain  → 'every id in an alias chain resolves to one uuid'
//   unknown      → 'an unproven instance id resolves to "unknown"...'
//   cross-host   → 'a cross-host instance_lineage edge is never consulted'
//   mint-once    → 'the box uuid is minted exactly once...'
//   declaration  → 'a declaration is filed under the id it is GIVEN...'
//   the flag     → 'the declaration payload is empty when MEMDA_BOX_DB_REPLICA=0'

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const boxIdentity = require('../lib/box-identity');
const machineSelf = require('../lib/machine-self');
const v102 = require('../lib/migrations/v102-box-identity');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Synthetic ids (never a real machine id).
const LAPTOP_V1 = 'ctm-test-laptop-v1';
const LAPTOP_V2 = 'ctm-test-laptop-v2';
const LAPTOP_V0 = 'ctm-test-laptop-v0';
const BOX_B_V1 = 'ctm-test-box-b-v1';
const BOX_B_V2 = 'ctm-test-box-b-v2';
const BOX_A_V1 = 'ctm-test-box-a-v1';
const LAPTOP_UUID = '11111111-2222-4333-8444-555555555555';
const BOX_B_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const BOX_A_UUID = '99999999-8888-4777-8666-555555555555';

/** A core handle with exactly the DDL these modules read. */
function memDb({ withMachineSelf = true } = {}) {
  const db = new DatabaseSync(':memory:');
  if (withMachineSelf) {
    db.exec(`CREATE TABLE machine_self (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      display_name TEXT NOT NULL DEFAULT '',
      favorite INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0)`);
    db.exec(v102.MACHINE_SELF_BOX_UUID_DDL); // the v102 guarded ALTER, exactly as the boot runs it
  }
  db.exec(v102.POOL_BOX_IDS_DDL);
  db.exec(`CREATE TABLE machine_id_aliases (
    prior_id     TEXT PRIMARY KEY,
    successor_id TEXT NOT NULL,
    proof        TEXT NOT NULL CHECK (proof IN ('probe','receive','self','owner')),
    proven_at    INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE instance_lineage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prior_instance_id TEXT NOT NULL,
    new_instance_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    detected_at TEXT NOT NULL,
    cross_host INTEGER)`);
  return db;
}

function aliasRow(db, priorId, successorId) {
  db.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?, ?, ?, ?)')
    .run(priorId, successorId, 'receive', 1765000000000);
}

function poolRows(db) {
  return db.prepare('SELECT instance_id, box_uuid, source FROM pool_box_ids ORDER BY instance_id').all();
}

// --- alias chain ----------------------------------------------------------------------------------

test('every id in an alias chain resolves to one uuid', () => {
  const db = memDb();
  // Two boxes declare their own uuid (the authenticated member→coordinator declaration).
  boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
  boxIdentity.recordDeclaredBoxId(db, { instanceId: BOX_B_V1, boxUuid: BOX_B_UUID, nowMs: 2 });
  // Each box also has an older id in the alias graph, and the laptop has a transitive second hop.
  aliasRow(db, LAPTOP_V2, LAPTOP_V1);
  aliasRow(db, LAPTOP_V0, LAPTOP_V2);
  aliasRow(db, BOX_B_V2, BOX_B_V1);

  const propagated = boxIdentity.propagateAliasProofs(db, { nowMs: 3 });
  assert.equal(propagated.mapped, 3, 'all three alias rows gain a proof row');
  assert.deepEqual(propagated.conflicts, []);

  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V1), { boxUuid: LAPTOP_UUID, source: 'declared' });
  // Transitive: LAPTOP_V0 → LAPTOP_V2 → LAPTOP_V1, all one uuid, all 'alias_proof'.
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V2), { boxUuid: LAPTOP_UUID, source: 'alias_proof' });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V0), { boxUuid: LAPTOP_UUID, source: 'alias_proof' });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, BOX_B_V2), { boxUuid: BOX_B_UUID, source: 'alias_proof' });
  assert.notEqual(LAPTOP_UUID, BOX_B_UUID, 'two boxes never share a uuid');
});

test('a proven source replaces a derived row (same uuid upgrades, a different uuid wins)', () => {
  const db = memDb();
  // The derived row lands first (an earlier propagate), the member's own declaration arrives second.
  boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
  aliasRow(db, LAPTOP_V2, LAPTOP_V1);
  boxIdentity.propagateAliasProofs(db, { nowMs: 2 });
  assert.equal(boxIdentity.resolveBoxUuid(db, LAPTOP_V2).source, 'alias_proof');
  // Same uuid: the row is still upgraded — a declaration outranks an alias proof as a provenance.
  const same = boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V2, boxUuid: LAPTOP_UUID, nowMs: 3 });
  assert.equal(same.recorded, true);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V2), { boxUuid: LAPTOP_UUID, source: 'declared' });
  // A repeat of the same declaration is a no-op, never a rewrite.
  assert.equal(boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V2, boxUuid: LAPTOP_UUID, nowMs: 4 }).recorded, false);
  // A derived row corrected by a DIFFERENT proven uuid: the proven value wins outright (no conflict —
  // only two PROVEN sources that disagree are a conflict).
  aliasRow(db, LAPTOP_V0, LAPTOP_V1);
  boxIdentity.propagateAliasProofs(db, { nowMs: 5 });
  assert.equal(boxIdentity.resolveBoxUuid(db, LAPTOP_V0).source, 'alias_proof');
  const corrected = boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V0, boxUuid: BOX_B_UUID, nowMs: 6 });
  assert.equal(corrected.recorded, true);
  assert.equal(corrected.conflict, undefined);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V0), { boxUuid: BOX_B_UUID, source: 'declared' });
});

// --- unknown --------------------------------------------------------------------------------------

test('an unproven instance id resolves to "unknown" until the owner links it', () => {
  const db = memDb();
  // Eleven synthetic BOX_B ids, none of them declared or proven.
  const unproven = Array.from({ length: 11 }, (_, i) => `ctm-test-box-b-v${i + 1}`);
  for (const id of unproven) {
    assert.deepEqual(boxIdentity.resolveBoxUuid(db, id), { boxUuid: '', source: 'unknown' }, `${id} must not resolve`);
  }
  // The owner links ONE of them: exactly that one resolves, with the 'owner' provenance.
  const linked = boxIdentity.recordOwnerBoxLink(db, { instanceId: unproven[3], boxUuid: BOX_B_UUID, nowMs: 5 });
  assert.equal(linked.recorded, true);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, unproven[3]), { boxUuid: BOX_B_UUID, source: 'owner' });
  for (const id of unproven.filter((x) => x !== unproven[3])) {
    assert.deepEqual(boxIdentity.resolveBoxUuid(db, id), { boxUuid: '', source: 'unknown' });
  }
  // …and an alias row pointing at the linked id now proves the alias without a second declaration.
  aliasRow(db, 'ctm-test-box-b-v4-prior', unproven[3]);
  boxIdentity.propagateAliasProofs(db, { nowMs: 6 });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, 'ctm-test-box-b-v4-prior'), { boxUuid: BOX_B_UUID, source: 'alias_proof' });
});

// --- cross-host -----------------------------------------------------------------------------------

test('a cross-host instance_lineage edge is never consulted', () => {
  const db = memDb();
  // A Box B id recorded as pointing AT the coordinator, cross_host = 1 — a false successor edge.
  db.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
    .run(BOX_B_V1, BOX_A_V1, 'receive', '2026-12-05T00:00:00.000Z', 1);
  // The coordinator declares its own uuid; the Box B declares nothing.
  boxIdentity.recordDeclaredBoxId(db, { instanceId: BOX_A_V1, boxUuid: BOX_A_UUID, nowMs: 1 });

  const propagated = boxIdentity.propagateAliasProofs(db, { nowMs: 2 });
  assert.equal(propagated.mapped, 0, 'instance_lineage seeds no proof (only machine_id_aliases does)');
  // The false edge is invisible: the Box B id is NOT box A's id.
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, BOX_B_V1), { boxUuid: '', source: 'unknown' });
  assert.notEqual(boxIdentity.resolveBoxUuid(db, BOX_B_V1).boxUuid, BOX_A_UUID);
  // Nothing was written for the Box B id at all.
  assert.equal(poolRows(db).some((row) => row.instance_id === BOX_B_V1), false);
  // Sanity: a machine_id_aliases row WOULD have proven it — so the difference is the table, not the walk.
  aliasRow(db, BOX_B_V1, BOX_A_V1);
  boxIdentity.propagateAliasProofs(db, { nowMs: 3 });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, BOX_B_V1), { boxUuid: BOX_A_UUID, source: 'alias_proof' });
});

// --- mint once -----------------------------------------------------------------------------------

test('the box uuid is minted exactly once and never re-minted', () => {
  const db = memDb();
  const first = boxIdentity.ensureBoxUuid(db);
  assert.match(first, UUID_RE);
  assert.equal(boxIdentity.ensureBoxUuid(db), first, 'a second ensure returns the same value');
  // Two boots (startBoxIdentity is the boot entry point) — same value, one row.
  const bootA = boxIdentity.startBoxIdentity({ db, machineSelfStore: { setBoxUuid: () => {} } });
  const bootB = boxIdentity.startBoxIdentity({ db, machineSelfStore: { setBoxUuid: () => {} } });
  assert.equal(bootA.boxUuid, first);
  assert.equal(bootB.boxUuid, first);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machine_self').get().n, 1);
  assert.equal(db.prepare('SELECT box_uuid FROM machine_self WHERE id = 1').get().box_uuid, first);
  // An existing non-empty value is returned byte-for-byte, never replaced.
  const other = memDb();
  other.prepare('INSERT INTO machine_self (id, box_uuid) VALUES (1, ?)').run(LAPTOP_UUID);
  assert.equal(boxIdentity.ensureBoxUuid(other), LAPTOP_UUID);
});

test('a pre-migration handle answers "" / "unknown" and never throws', () => {
  // No machine_self table: the box's own uuid can be neither read nor minted …
  const bare = memDb({ withMachineSelf: false });
  assert.equal(boxIdentity.ensureBoxUuid(bare), '');
  // … while the coordinator-side map is independent of it: a declaration is still recorded.
  assert.equal(boxIdentity.recordDeclaredBoxId(bare, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID }).recorded, true);
  assert.deepEqual(boxIdentity.resolveBoxUuid(bare, LAPTOP_V1), { boxUuid: LAPTOP_UUID, source: 'declared' });
  // A handle with NO tables at all: the module ensures its own table on first use (the migration
  // module's ensure path), so nothing throws and the map exists afterwards.
  const fresh = new DatabaseSync(':memory:');
  assert.deepEqual(boxIdentity.propagateAliasProofs(fresh), { mapped: 0, conflicts: [] });
  assert.ok(fresh.prepare("SELECT name FROM sqlite_master WHERE name = 'pool_box_ids'").get(), 'pool_box_ids created on first use');
  assert.equal(boxIdentity.recordDeclaredBoxId(fresh, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID }).recorded, true);
  // No handle at all (a unit-test store double): still '' / unknown, still no throw.
  for (const nothing of [null, undefined, {}]) {
    assert.equal(boxIdentity.ensureBoxUuid(nothing), '');
    assert.deepEqual(boxIdentity.resolveBoxUuid(nothing, LAPTOP_V1), { boxUuid: '', source: 'unknown' });
    assert.deepEqual(boxIdentity.propagateAliasProofs(nothing), { mapped: 0, conflicts: [] });
    assert.equal(boxIdentity.recordDeclaredBoxId(nothing, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID }).recorded, false);
  }
});

// --- precedence / conflicts / robustness -----------------------------------------------------------

test('two proven sources that disagree keep the stored row and report a conflict', () => {
  const db = memDb();
  boxIdentity.recordOwnerBoxLink(db, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
  const out = boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: BOX_B_UUID, nowMs: 2 });
  assert.equal(out.recorded, false);
  assert.equal(out.conflict, true);
  assert.deepEqual(out.kept, { boxUuid: LAPTOP_UUID, source: 'owner' });
  assert.equal(out.attempted.boxUuid, BOX_B_UUID);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V1), { boxUuid: LAPTOP_UUID, source: 'owner' });
});

test('an alias proof never downgrades a proven row and reports the disagreement', () => {
  const db = memDb();
  boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
  boxIdentity.recordDeclaredBoxId(db, { instanceId: BOX_B_V1, boxUuid: BOX_B_UUID, nowMs: 2 });
  aliasRow(db, LAPTOP_V1, BOX_B_V1); // a (false) alias claiming the laptop's id succeeded the box-b id
  const propagated = boxIdentity.propagateAliasProofs(db, { nowMs: 3 });
  assert.equal(propagated.mapped, 0);
  assert.equal(propagated.conflicts.length, 1);
  assert.equal(propagated.conflicts[0].instanceId, LAPTOP_V1);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V1), { boxUuid: LAPTOP_UUID, source: 'declared' }, 'never downgraded');
});

test('a cyclic alias graph terminates (bounded hops) instead of looping', () => {
  const db = memDb();
  boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: LAPTOP_UUID, nowMs: 1 });
  aliasRow(db, LAPTOP_V1, LAPTOP_V2); // v1 → v2 …
  aliasRow(db, LAPTOP_V2, LAPTOP_V1); // … and back
  const propagated = boxIdentity.propagateAliasProofs(db, { nowMs: 2 });
  // The walk stops at the repeated id; v2's terminal is v1 (its own successor chain), so v2 is proven.
  assert.equal(propagated.mapped, 1);
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V2), { boxUuid: LAPTOP_UUID, source: 'alias_proof' });
  assert.equal(boxIdentity.MAX_ALIAS_HOPS, 8);
});

test('malformed declarations are refused, never stored', () => {
  const db = memDb();
  assert.equal(boxIdentity.recordDeclaredBoxId(db, { instanceId: '', boxUuid: LAPTOP_UUID }).invalid, true);
  assert.equal(boxIdentity.recordDeclaredBoxId(db, { instanceId: LAPTOP_V1, boxUuid: '' }).invalid, true);
  assert.equal(boxIdentity.recordDeclaredBoxId(db, {}).invalid, true);
  assert.equal(boxIdentity.recordDeclaredBoxId(db, { instanceId: '  ', boxUuid: '  ' }).invalid, true);
  assert.equal(poolRows(db).length, 0, 'nothing malformed reaches the map');
  // Values are trimmed and capped, so a hostile body cannot store a novel.
  const long = 'x'.repeat(500);
  boxIdentity.recordDeclaredBoxId(db, { instanceId: ` ${LAPTOP_V1} `, boxUuid: `${LAPTOP_UUID}\n` });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, LAPTOP_V1), { boxUuid: LAPTOP_UUID, source: 'declared' });
  boxIdentity.recordDeclaredBoxId(db, { instanceId: long, boxUuid: 'y'.repeat(500) });
  const stored = poolRows(db).find((row) => row.instance_id.startsWith('xxx'));
  assert.equal(stored.instance_id.length, 160);
  assert.equal(stored.box_uuid.length, 128);
});

// --- the declaration is filed under the AUTHENTICATED id ------------------------------------------

test('a declaration is filed under the id it is GIVEN, never a body-named one', () => {
  const db = memDb();
  // The receiver's contract (lib/api/reach.js `recordPeerBoxDeclaration`, called by handleLinksCreate
  // with `peerInstanceId`): the AUTHENTICATED peer id is what gets filed, and a body that claims a
  // DIFFERENT instance id must not move the uuid to that id. The end-to-end form of this lives in
  // tests-integration/box-identity-declare.test.js; here it is pinned against the module directly.
  const bodyClaims = BOX_B_V1;
  const authenticated = LAPTOP_V1;
  boxIdentity.recordDeclaredBoxId(db, { instanceId: authenticated, boxUuid: LAPTOP_UUID, nowMs: 1 });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, authenticated), { boxUuid: LAPTOP_UUID, source: 'declared' });
  assert.deepEqual(boxIdentity.resolveBoxUuid(db, bodyClaims), { boxUuid: '', source: 'unknown' }, 'the body-named id stays unknown');
});

// --- boot wiring + the flag ----------------------------------------------------------------------

test('boot: machine-self.load mints the box uuid and getBoxUuid answers it; "" before the load', async () => {
  machineSelf._resetForTests();
  assert.equal(machineSelf.getBoxUuid(), '', 'nothing before the cache loads');
  assert.equal(machineSelf.isLoaded(), false);

  const core = memDb();
  machineSelf.configure({ db: { dbFor: () => core, getMachineSelf: () => ({ displayName: 'Test Box' }) } });
  await machineSelf.load();
  const uuid = machineSelf.getBoxUuid();
  assert.match(uuid, UUID_RE);
  assert.equal(machineSelf.current().boxUuid, uuid);
  assert.equal(core.prepare('SELECT box_uuid FROM machine_self WHERE id = 1').get().box_uuid, uuid);
  // A later store read (a display-name write) must not clear the minted uuid.
  machineSelf.setBoxUuid(uuid);
  machineSelf._resetForTests();
  machineSelf.configure({ db: { dbFor: () => core, getMachineSelf: () => ({ displayName: 'Renamed' }) } });
  await machineSelf.load();
  assert.equal(machineSelf.getBoxUuid(), uuid, 'a re-read never re-mints or clears');

  machineSelf._resetForTests();
});

test('the declaration payload is empty when MEMDA_BOX_DB_REPLICA=0 (default ON)', async () => {
  const core = memDb();
  machineSelf._resetForTests();
  machineSelf.configure({ db: { dbFor: () => core, getMachineSelf: () => ({ displayName: 'Test Box' }) } });
  await machineSelf.load();
  const uuid = machineSelf.getBoxUuid();
  assert.match(uuid, UUID_RE);

  const saved = process.env.MEMDA_BOX_DB_REPLICA;
  try {
    delete process.env.MEMDA_BOX_DB_REPLICA;
    assert.equal(boxIdentity.boxDbReplicaEnabled(), true, 'default ON');
    assert.deepEqual(machineSelf.boxUuidDeclaration(), { boxUuid: uuid });
    process.env.MEMDA_BOX_DB_REPLICA = '0';
    assert.equal(boxIdentity.boxDbReplicaEnabled(), false);
    assert.deepEqual(machineSelf.boxUuidDeclaration(), {}, 'no declaration when the replica work is off');
  } finally {
    if (saved === undefined) delete process.env.MEMDA_BOX_DB_REPLICA;
    else process.env.MEMDA_BOX_DB_REPLICA = saved;
    machineSelf._resetForTests();
  }
  // A box that has not minted (cache not loaded) declares nothing even with the flag on.
  machineSelf._resetForTests();
  assert.deepEqual(machineSelf.boxUuidDeclaration(), {});
});

// --- the send/receive sites are wired ------------------------------------------------------------

test('the source carries the declaration sender and the ensure sites (guards the wiring this file proves)', () => {
  const pkg = path.resolve(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(pkg, rel), 'utf8');
  // The sender: the announce body carries the declaration, and the body is signed over its exact bytes.
  const uplink = read('lib/pool-uplink.js');
  assert.match(uplink, /boxUuidDeclaration\(\)/);
  // The boot/schema sites: both objects are ensured where a fresh initDb and the machine-self read reach.
  assert.match(read('db/parts/06-current-hosted.js'), /ensureBoxIdentitySchema\(\{ getDb: \(\) => target \}\)/);
  assert.match(read('db/parts/08-migrate-to-2.js'), /ensureMachineSelfBoxUuid\(d\)/);
  // The source-tree guard list names the migration module, and the domain map classes the table.
  assert.match(read('lib/db-schema-source-files.js'), /'lib\/migrations\/v102-box-identity\.js'/);
  assert.match(read('lib/db-domain-tables.js'), /pool_box_ids: 'core'/);
});

// --- privacy: the module names no real or doc-labelled machine -----------------------------------

test('the module source names no real or doc-labelled machine', () => {
  // The module carries no machine-label literal: role words only, in comments or any string of
  // lib/box-identity.js. Read the module, never itself. This file spells synthetic placeholders
  // only and never a real machine name.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'box-identity.js'), 'utf8');
  assert.doesNotMatch(source, /\b(MACHINE-A|MACHINE-B|MACHINE-C)(-v\d+)?\b/);
});
