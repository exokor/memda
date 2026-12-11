'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// PLAN-TIME UNIQUE-KEY COLLISIONS (packages/installer/lib/migrate/key-collision.js).
//
// The brand maps are many-to-one, so two SOURCE rows that differ only in a brand spelling can land on
// ONE key of the TARGET build's schema. Today the rewrite discovers that mid-apply (`UNIQUE constraint
// failed`), and on a source whose own build never created the index the rewrite succeeds and the
// target's first boot silently deletes one row (packages/agent/brain.js `dedupeMemorySourceRows`). The plan
// now knows first: identical rows are dropped as one record, a per-origin CLOCK refuses by name, and
// anything else is set aside into `<target>/legacy-archive/collisions/...` (0600) and listed in the
// run's staging root.
//
// The keys come from the TARGET build (packages/installer/lib/migrate/unique-keys.json), never from the source
// -- that is what closes the no-index case (`memories` without `idx_memories_source_unique`).
//
// Everything here is synthetic and under os.tmpdir() (asserted before the first write); no service is
// started, no port is bound, no real home is read. The export brand pair is injected through
// `createMaps` (the technique migrate-cli.test.js uses), because in tools the real pair is the
// identity and no brand map would collapse anything.
//
// The first-boot dedupe (the rows the target build would delete) and the `superseded_by` pointer
// clears live in migrate-engine.test.js, and every fixture the two files share -- the manifest
// constants, the temp-home builder, the row builders -- is ./fixtures/key-collision-fixture.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { planDb, migrateDb, MigrateRefusal } = require('../lib/migrate/engine');
const { verifyDb } = require('../lib/migrate/verify');
const keyCollision = require('../lib/migrate/key-collision');
const { createMaps } = require('../lib/migrate/maps');
const { LEGACY } = require('../lib/brand');
const { stoppedCheckout } = require('./helpers');
const {
  fixture, memories, memoryRow, tagA, tagB, PLAIN, OTHER, tmpDir, createTable, insertRow,
  CLASSES, UNIQUE_KEYS, FILE_CLASSES, EXPORT_CURRENT, BRAND, asExport, BRAIN,
  planOf, applyOf, countRows, archiveOf,
} = require('./fixtures/key-collision-fixture');

// ---------------------------------------------------------------------------------------------
// The target key set is the one that counts
// ---------------------------------------------------------------------------------------------

test('the target key set is read from unique-keys.json, not from the source', (t) => {
  const f = fixture(t, () => {});
  const keys = keyCollision.targetKeysFor({
    uniqueKeys: UNIQUE_KEYS, dbFile: LEGACY.brainDbFile, mapName: f.maps.mapName,
    table: 'memories', columns: [{ name: 'source' }, { name: 'source_id' }, { name: 'content' }],
    isRewritten: (column) => column === 'source',
  });
  assert.deepEqual(keys.map((k) => k.key), ['source, source_id'], 'the memories key, in TARGET spelling');
  assert.deepEqual(keys[0].columns, ['source', 'source_id']);
  // A key with no column this run rewrites is not scanned at all.
  assert.deepEqual(keyCollision.targetKeysFor({
    uniqueKeys: UNIQUE_KEYS, dbFile: LEGACY.brainDbFile, mapName: f.maps.mapName,
    table: 'memories', columns: [{ name: 'source' }, { name: 'source_id' }],
    isRewritten: () => false,
  }), []);
  // A table/key the target list does not carry is never scanned.
  assert.deepEqual(keyCollision.targetKeysFor({
    uniqueKeys: UNIQUE_KEYS, dbFile: LEGACY.brainDbFile, mapName: f.maps.mapName,
    table: 'no_such_table', columns: [{ name: 'source' }], isRewritten: () => true,
  }), []);
});

// ---------------------------------------------------------------------------------------------
// A `memories` pair that differs only in tag spelling
// ---------------------------------------------------------------------------------------------

test('a memories pair with different content: set_aside=1, the loser is archived byte for byte (0600)', (t) => {
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the first memory'),
    memoryRow(OTHER, tagB(), 'a different memory'),
  ]));

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, [], 'nothing is refused');
  assert.equal(plan.uniqueKeyCollisions.setAside, 1);
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.equal(plan.uniqueKeyCollisions.refused, 0);
  assert.deepEqual(plan.uniqueKeyCollisions.tables, [{
    db: LEGACY.brainDbFile, table: 'memories', key: 'source, source_id', identical: 0, setAside: 1, preExisting: 0, pointerCleared: 0, kept: 1, mentions: 0,
  }]);
  // The operator's list names the database, the table, the key and the ADDRESS -- never a value.
  assert.deepEqual(plan.uniqueKeyCollisions.list, [`${LEGACY.brainDbFile}\tmemories\tsource, source_id\trowid=2`]);

  const result = applyOf(f);
  assert.equal(result.keySetAside.files, 1);
  assert.equal(result.keySetAside.rows, 1);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(countRows(f.dst), 1, 'only the kept row is carried');
  const kept = new DatabaseSync(f.dst, { readOnly: true });
  try {
    const row = kept.prepare('SELECT rowid AS r, id, source, content FROM memories').get();
    assert.equal(row.r, 1, 'the LOWEST rowid is the kept one');
    assert.equal(row.source, asExport(tagA()), 'the kept row is rewritten to the current spelling');
    assert.equal(row.content, 'the first memory');
  } finally { kept.close(); }

  // The set-aside row is archived with every column's ORIGINAL (pre-rewrite) value, rowid included.
  const file = archiveOf(f);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the archive is 0600');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'its directory is 0700');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const archived = JSON.parse(lines[0]);
  assert.equal(archived.id, OTHER);
  assert.equal(archived.rowid, 2);
  assert.equal(archived.source, tagB(), 'the ORIGINAL spelling, never the rewritten one');
  assert.equal(archived.content, 'a different memory');
  assert.equal(archived.source_id, 'sess-1');

  // And the independent verifier agrees: source − identical − set_aside is the target's row count, and
  // the archive holds exactly set_aside lines.
  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.mismatches.length, 0);
  assert.equal(verify.tables.memories.expectedRows, 1, 'the set-aside row is subtracted from the expectation');
  assert.equal(verify.tables.memories.actualRows, 1);
});

test('a memories pair with IDENTICAL content: identical=1, nothing archived', (t) => {
  // One record under two spellings: every non-key column is byte-equal after the rewrite, `id`
  // included, so dropping either copy loses nothing. Under the product's `id TEXT PRIMARY KEY` two rows
  // cannot share an `id` at all, so this shape is the looser one an older home can carry -- the
  // classification still has to hold for a table whose key is not its surrogate identity.
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the very same memory'),
    memoryRow(PLAIN, tagB(), 'the very same memory'),
  ], { productPk: false }));

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.identical, 1);
  assert.equal(plan.uniqueKeyCollisions.setAside, 0);

  const result = applyOf(f);
  assert.equal(result.keySetAside.identical, 1);
  assert.equal(result.keySetAside.setAside, 0);
  assert.equal(result.keySetAside.files, 0);
  assert.equal(fs.existsSync(archiveOf(f)), false, 'nothing is archived: the bytes are the kept row\'s');
  assert.equal(countRows(f.dst), 1);

  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 1);
});

test('a source WITHOUT the unique index takes the same path (the target key set is used)', (t) => {
  // No `idx_memories_source_unique` anywhere: this is the brain whose boot never created it, where
  // today's migrator carries BOTH rows and the target's first boot silently deletes one.
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the first memory'),
    memoryRow(OTHER, tagB(), 'a different memory'),
  ], { uniqueIndex: false }));
  const src = new DatabaseSync(f.src, { readOnly: true });
  const indexes = src.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'").all();
  src.close();
  assert.deepEqual(indexes, [], 'the fixture source really has no unique index');

  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1, 'the TARGET key set is what the plan reads');
  assert.deepEqual(plan.refusals, []);

  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(countRows(f.dst), 1, 'the silent-delete-at-first-boot case is closed at plan time');
});

test('a source that ALREADY carries the unique index behaves the same', (t) => {
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the first memory'),
    memoryRow(OTHER, tagB(), 'a different memory'),
  ], { uniqueIndex: true }));
  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1);
  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(countRows(f.dst), 1);
});

test('a non-colliding pair is untouched (the control)', (t) => {
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'one memory'),
    { ...memoryRow(OTHER, tagA(), 'another memory'), source_id: 'sess-2' },
  ]));
  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 0);
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.equal(plan.uniqueKeyCollisions.refused, 0);
  assert.deepEqual(plan.uniqueKeyCollisions.tables, []);
  assert.deepEqual(plan.uniqueKeyCollisions.list, []);
  assert.deepEqual(plan.refusals, []);
  const result = applyOf(f);
  assert.equal(result.keySetAside.rows, 0);
  assert.equal(countRows(f.dst), 2);
  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND, fromHome: f.fromHome, toHome: f.toHome,
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 2);
});

// ---------------------------------------------------------------------------------------------
// A collision is the rewrite MERGING distinct tuples -- never the rewrite merely RE-SPELLING one
// ---------------------------------------------------------------------------------------------
//
// The map is many-to-one, so it can put two source rows on one target key. It can also re-spell the
// key of rows that ALREADY shared it, without merging anything: a home whose source build admitted a
// duplicate set (e.g. several `memories` with one `(source, source_id)`) has every one of those keys
// re-spelled by a non-identity map. Testing "any key value CHANGED" caught both, and the second is
// data loss: rows that were already duplicates were archived and deleted. The scan now fires only when
// the group holds more than one DISTINCT ORIGINAL tuple, i.e. only when the rewrite is what merged
// them; a loser that already carried the kept row's ORIGINAL tuple is left by THIS rule exactly as
// today's migrator leaves it -- and then named by the boot dedupe instead (see the next section: the target
// build's own first-boot dedupe is what owns those rows, so the migrator names them itself).

test('rows that ALREADY shared the key tuple: the collision scan leaves them, the BOOT pass names them', (t) => {
  // Three rows, one `(source, source_id)` between them, all spelled the LEGACY way: the map re-spells
  // every one of them onto the export's `memda-coding` but merges nothing. The export still leaves them to the
  // target's own dedupe -- the collision scan counts NOTHING here (`setAside`/`identical` stay 0, no
  // `source, source_id` line) -- and on a brain WITHOUT `idx_memories_source_unique` that dedupe is the
  // target build's first boot, which deletes them unnamed. The boot pass names them instead: the two rows the
  // boot would delete are set aside under their OWN kind, so the count still adds up:
  // source rows (3) = target rows (1) + pre_existing_duplicate (2).
  const f = fixture(t, (db) => memories(db, [
    memoryRow(`${PLAIN.slice(0, -1)}1`, tagA(), 'first copy'),
    memoryRow(`${PLAIN.slice(0, -1)}2`, tagA(), 'second copy'),
    memoryRow(`${PLAIN.slice(0, -1)}3`, tagA(), 'third copy'),
  ], { sourceIds: ['sess-1', 'sess-1', 'sess-1'] }));
  assert.equal(tagA() === tagB(), false, 'the fixture needs a key the map really re-spells');
  assert.equal(fs.existsSync(path.join(f.dataDir, LEGACY.brainDbFile)), true);

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.setAside, 0, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.equal(plan.uniqueKeyCollisions.preExisting, 2, JSON.stringify(plan.uniqueKeyCollisions.tables));
  // The line names the new kind on its own, and the collision KEY it is NOT: this is not a
  // `(source, source_id)` collision, it is the boot's own dedupe.
  assert.deepEqual(plan.uniqueKeyCollisions.tables, [{
    db: LEGACY.brainDbFile, table: 'memories', key: 'pre_existing_duplicate',
    identical: 0, setAside: 0, preExisting: 2, pointerCleared: 0, kept: 1, mentions: 0,
  }]);
  assert.deepEqual(plan.uniqueKeyCollisions.list, [
    `${LEGACY.brainDbFile}\tmemories\tpre_existing_duplicate\trowid=2`,
    `${LEGACY.brainDbFile}\tmemories\tpre_existing_duplicate\trowid=3`,
  ]);

  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 0, 'never counted as a brand collision');
  assert.equal(result.keySetAside.identical, 0);
  assert.equal(result.keySetAside.preExisting, 2, 'its own count');
  assert.equal(result.keySetAside.files, 1);
  assert.equal(countRows(f.dst), 1, 'source rows (3) = target rows (1) + pre_existing_duplicate (2)');
  const kept = new DatabaseSync(f.dst, { readOnly: true });
  try {
    // The row the BOOT would keep is the one that stayed: MIN(rowid) of the group, re-spelled by the map.
    assert.deepEqual(kept.prepare('SELECT rowid AS r, source FROM memories ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ r: 1, source: tagB() }]);
  } finally { kept.close(); }

  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 1, 'the boot-deleted rows are subtracted from the expectation');
  assert.deepEqual(verify.keySetAside.map((entry) => [entry.table, entry.rows]), [['memories', 2]]);
});


test('a MIXED group (the boot dedupe ii): the moved row is set aside by the collision rule, one pre-existing copy by the boot pass, 1 kept', (t) => {
  // r1 and r2 already share the (source, source_id) tuple under the LEGACY spelling -- a duplicate set
  // the map did not create. r3 already carries the CURRENT spelling, so the map moves r1/r2 ONTO r3's
  // tuple and the group really does hold two DISTINCT ORIGINAL tuples. Two rules fire, in order:
  //   * the COLLISION rule sets r3 aside (its ORIGINAL tuple differs from the kept row r1's), exactly as
  //     it does today -- and because r3 is gone from the target, it is not in the boot's group either;
  //   * the BOOT pass then looks at the rows the run CARRIES (r1, r2) and names r2, which the target
  //     build's own first-boot dedupe would have deleted. 1 kept + 1 + 1: source rows (3) = target rows
  //     (1) + set_aside (1) + pre_existing_duplicate (1).
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'pre-existing copy one'),
    memoryRow(OTHER, tagA(), 'pre-existing copy two'),
    memoryRow(`${OTHER.slice(0, -1)}9`, tagB(), 'the row the current spelling already held'),
  ], { sourceIds: ['sess-1', 'sess-1', 'sess-1'] }));

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.preExisting, 1, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.deepEqual(plan.uniqueKeyCollisions.tables, [{
    db: LEGACY.brainDbFile, table: 'memories',
    key: 'pre_existing_duplicate; source, source_id', identical: 0, setAside: 1, preExisting: 1, pointerCleared: 0, kept: 1, mentions: 0,
  }]);
  // Two rows, two labels: r3 under the collision key, r2 under the boot pass's own name.
  assert.deepEqual(plan.uniqueKeyCollisions.list, [
    `${LEGACY.brainDbFile}\tmemories\tsource, source_id\trowid=3`,
    `${LEGACY.brainDbFile}\tmemories\tpre_existing_duplicate\trowid=2`,
  ]);

  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(result.keySetAside.preExisting, 1);
  assert.equal(result.keySetAside.files, 1, 'one file per table, both kinds in it');
  assert.equal(countRows(f.dst), 1, 'source rows (3) = target rows (1) + set_aside (1) + pre_existing_duplicate (1)');
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    assert.deepEqual(target.prepare('SELECT id, source FROM memories ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ id: PLAIN, source: tagB() }], 'the kept row is r1: the lowest rowid of the boot\'s group');
  } finally { target.close(); }
  const lines = fs.readFileSync(archiveOf(f), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const archived = lines.map((line) => JSON.parse(line));
  assert.deepEqual(archived.map((row) => row.rowid).sort(), [2, 3], 'r2 (boot) and r3 (collision)');
  const bootNamed = archived.find((row) => row.rowid === 2);
  assert.equal(bootNamed.id, OTHER, 'the row the boot would have deleted');
  assert.equal(bootNamed.source, tagA(), 'archived with its ORIGINAL value');
  assert.equal(archived.find((row) => row.rowid === 3).id, `${OTHER.slice(0, -1)}9`);

  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 1, 'both named rows are subtracted');
  assert.deepEqual(verify.keySetAside.map((entry) => [entry.table, entry.rows]), [['memories', 2]]);
});

test('the control: a real collision (distinct tuples moved onto each other) is still set aside and counted', (t) => {
  // Two rows that were ONE key apart before the rewrite and are ONE key after it: the map is what
  // merged them, so the loser must still be set aside and counted. This is the control the two tests
  // above need -- the fix must narrow the scan, never disable it.
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the kept memory'),
    memoryRow(OTHER, tagB(), 'the memory that is set aside'),
  ], { sourceIds: ['sess-1', 'sess-1'] }));

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1);
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.deepEqual(plan.uniqueKeyCollisions.list, [`${LEGACY.brainDbFile}\tmemories\tsource, source_id\trowid=2`]);

  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(countRows(f.dst), 1, 'source rows (2) = target rows (1) + the named set-aside (1)');
  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 1);
});

// ---------------------------------------------------------------------------------------------
// The subtraction must reach a table with a declared PRIMARY KEY
// ---------------------------------------------------------------------------------------------

test('the set-aside subtraction is load-bearing on a table with a declared PRIMARY KEY', (t) => {
  // The real `memories` shape (`id TEXT PRIMARY KEY`). The KEY the collision is found on is
  // `(source, source_id)`; the declared PK does not change the row ADDRESS the rule uses.
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the first memory'),
    memoryRow(OTHER, tagB(), 'a different memory'),
  ]));
  const src = new DatabaseSync(f.src, { readOnly: true });
  const pk = src.prepare('PRAGMA table_info(memories)').all().filter((c) => Number(c.pk) > 0).map((c) => c.name);
  src.close();
  assert.deepEqual(pk, ['id'], 'the fixture carries the product\'s PRIMARY KEY');

  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1);
  applyOf(f);

  const drops = keyCollision.dropsFor(plan.uniqueKeyCollisions);
  assert.deepEqual(drops.map((drop) => drop.rowids), [[2]], 'the lost row is addressed by its ROWID');
  const withDrops = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome, setAsideDrops: drops,
  });
  assert.equal(withDrops.ok, true, JSON.stringify(withDrops.mismatches));
  assert.equal(withDrops.tables.memories.expectedRows, 1);

  // The old behaviour -- the drops not applied, which is what happened whenever the source declared a
  // PRIMARY KEY -- is exactly the refusal this fix removes.
  const withoutDrops = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
  });
  assert.equal(withoutDrops.ok, false, 'unsSubtracted, the set-aside row is a missing_row mismatch');
  assert.equal(withoutDrops.mismatches.some((m) => m.kind === 'missing_row'), true, JSON.stringify(withoutDrops.mismatches));
});

// ---------------------------------------------------------------------------------------------
// One archive FILE, one expectation
// ---------------------------------------------------------------------------------------------

test('two colliding groups in ONE table give one file with two lines, not two mismatches', (t) => {
  const f = fixture(t, (db) => memories(db, [
    memoryRow(`${PLAIN.slice(0, -1)}1`, tagA(), 'first pair, kept'),
    memoryRow(`${PLAIN.slice(0, -1)}2`, tagB(), 'first pair, set aside'),
    memoryRow(`${OTHER.slice(0, -1)}1`, tagA(), 'second pair, kept'),
    memoryRow(`${OTHER.slice(0, -1)}2`, tagB(), 'second pair, set aside'),
  ], { sourceIds: ['sess-1', 'sess-1', 'sess-2', 'sess-2'] }));

  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 2, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { memories: 2 }, 'one file, two lines');
  const result = applyOf(f);
  assert.equal(result.keySetAside.files, 1);
  assert.equal(result.keySetAside.setAside, 2);
  assert.equal(countRows(f.dst), 2, 'one row kept per group');
  const lines = fs.readFileSync(archiveOf(f), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 2);
});

test('a child table with its OWN collision AND a parent\'s children counts each row once', (t) => {
  const f = fixture(t, () => {});
  const src = path.join(f.dataDir, 'task-manager.db');
  const db = new DatabaseSync(src);
  createTable(db, 'conversation_sources', { dbFile: 'task-manager.db', pk: ['source_id'] });
  createTable(db, 'conversation_source_members', {
    dbFile: 'task-manager.db',
    pk: ['source_id', 'member_id'],
    extra: ['FOREIGN KEY ("source_id") REFERENCES "conversation_sources"("source_id") ON DELETE CASCADE'],
  });
  const legacy = `${LEGACY.stateDirId}:s1`;
  const current = 'memda:s1';
  insertRow(db, 'conversation_sources', { source_id: legacy, provider: 'claude' });
  insertRow(db, 'conversation_sources', { source_id: current, provider: 'codex' });
  // m1/m2 are the SET-ASIDE parent's children; m3 exists under both spellings, so it is a collision of
  // the members table's own key as well -- and must be counted (and archived) once.
  insertRow(db, 'conversation_source_members', { source_id: current, member_id: 'm1', locator: 'a' });
  insertRow(db, 'conversation_source_members', { source_id: current, member_id: 'm2', locator: 'b' });
  insertRow(db, 'conversation_source_members', { source_id: legacy, member_id: 'm3', locator: 'legacy-locator' });
  insertRow(db, 'conversation_source_members', { source_id: current, member_id: 'm3', locator: 'current-locator' });
  db.close();

  const plan = planDb({
    srcPath: src, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps,
    stagingDir: path.join(f.base, 'plan-stage-3'), uniqueKeys: UNIQUE_KEYS,
  });
  assert.deepEqual(plan.refusals, []);
  const byTable = Object.fromEntries(plan.uniqueKeyCollisions.tables.map((t) => [t.table, t]));
  assert.equal(byTable.conversation_sources.setAside, 1);
  assert.equal(byTable.conversation_source_members.setAside, 3, JSON.stringify(byTable));
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { conversation_sources: 1, conversation_source_members: 3 });

  const dst = path.join(f.targetRoot, 'data', 'task-manager.db');
  const out = migrateDb({ srcPath: src, dstPath: dst, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps, uniqueKeys: UNIQUE_KEYS });
  assert.equal(out.keySetAside.setAside, 4);
  const target = new DatabaseSync(dst, { readOnly: true });
  try {
    assert.equal(target.prepare('SELECT count(*) AS n FROM conversation_sources').get().n, 1);
    // m3 is the kept row of the members' OWN collision (m1 and m2 are the set-aside parent's children).
    const members = target.prepare('SELECT source_id, member_id, locator FROM conversation_source_members').all()
      .map((row) => ({ ...row }));
    assert.deepEqual(members, [{ source_id: current, member_id: 'm3', locator: 'legacy-locator' }]);
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'nothing dangles');
  } finally { target.close(); }
  const memberArchive = path.join(f.targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'conversation_source_members.jsonl');
  assert.equal(fs.readFileSync(memberArchive, 'utf8').trim().split('\n').length, 3, 'each lost member row once');

  const verify = verifyDb({
    srcPath: src, dstPath: dst, dbFile: 'task-manager.db', classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: 'task-manager.db', targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.conversation_source_members.expectedRows, 1, 'the kept member row');
});

test('a row colliding under TWO keys of one table is counted and archived once', (t) => {
  // A synthetic table with two keys that share a loser: `UNIQUE(a)` and `UNIQUE(a, b)`. Both tuples
  // collide after the tag rewrite, so the per-key sum would be 2 while the table loses ONE row.
  const base = tmpDir(t, 'migrate-key-collision-two-keys-');
  const src = path.join(base, 'synthetic.db');
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, b TEXT)');
  const insert = db.prepare('INSERT INTO t (id, a, b) VALUES (?, ?, ?)');
  insert.run('r1', `${LEGACY.stateDirId}-x`, 'k');
  insert.run('r2', asExport(`${LEGACY.stateDirId}-x`), 'k');
  db.close();
  const classes = { schema: 1, dbs: { 'synthetic.db': { tables: { t: { id: 'plain', a: 'tag', b: 'plain' } } } } };
  const uniqueKeys = { dbs: { 'synthetic.db': { tables: { t: [['a'], ['a', 'b']] } } } };
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: base, toHome: base });

  const plan = planDb({ srcPath: src, dbFile: 'synthetic.db', classes, maps, stagingDir: path.join(base, 'stage'), uniqueKeys });
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.tables[0].key.split('; ').length, 2, 'both keys are reported');
  const dst = path.join(base, 'out.db');
  const out = migrateDb({ srcPath: src, dstPath: dst, dbFile: 'synthetic.db', classes, maps, uniqueKeys });
  assert.equal(out.keySetAside.setAside, 1);
  assert.equal(countRows(dst, 't'), 1);
});

// ---------------------------------------------------------------------------------------------
// The per-origin clocks REFUSE by name
// ---------------------------------------------------------------------------------------------

test('a brain_vv origin collision refuses by name at plan time, before any write', (t) => {
  const f = fixture(t, (db) => {
    createTable(db, 'brain_vv');
    insertRow(db, 'brain_vv', { origin_instance_id: `${LEGACY.identityPrefix}alpha`, max_seq: 1 });
    insertRow(db, 'brain_vv', { origin_instance_id: asExport(`${LEGACY.identityPrefix}alpha`), max_seq: 2 });
    memories(db, [memoryRow(PLAIN, tagA(), 'a memory')]);
  });

  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.refused, 1);
  assert.equal(plan.uniqueKeyCollisions.setAside, 0);
  assert.equal(plan.refusals.length, 1);
  const line = plan.refusals[0];
  assert.match(line, /^brain_vv\(origin_instance_id\): 1 row group\(s\) collide after the brand rewrite; /);
  assert.match(line, /never reconciles two peers by itself/);
  // Never a value: no id, no seq, appears in the refusal.
  assert.equal(line.includes(`${LEGACY.identityPrefix}alpha`), false);

  assert.throws(() => applyOf(f), (error) => {
    assert.ok(error instanceof MigrateRefusal);
    assert.equal(error.code, 'key_collision');
    // The database is named by the run's own dbFile argument (never a literal: the export renames it).
    assert.equal(error.message.startsWith(`refusing ${LEGACY.brainDbFile}: brain_vv(origin_instance_id): 1 row group(s)`), true, error.message);
    return true;
  });
  // Nothing was written: the target database does not exist and no archive was made.
  assert.equal(fs.existsSync(f.dst), false);
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'legacy-archive')), false);
});

test('brain_member_vv with a colliding origin refuses too', (t) => {
  const f = fixture(t, (db) => {
    createTable(db, 'brain_member_vv');
    insertRow(db, 'brain_member_vv', { member_instance_id: 'm-1', origin_instance_id: `${LEGACY.identityPrefix}alpha`, max_seq: 1, reported_at: '2026-01-01T00:00:00.000Z' });
    insertRow(db, 'brain_member_vv', { member_instance_id: 'm-1', origin_instance_id: asExport(`${LEGACY.identityPrefix}alpha`), max_seq: 2, reported_at: '2026-01-02T00:00:00.000Z' });
  });
  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.refused, 1);
  assert.match(plan.refusals[0], /^brain_member_vv\(member_instance_id, origin_instance_id\): 1 row group\(s\)/);
});

// ---------------------------------------------------------------------------------------------
// A conversation_sources collision with FK children
// ---------------------------------------------------------------------------------------------

test('a conversation_sources collision sets its FK children aside with it, and foreign_key_check is clean', (t) => {
  const f = fixture(t, () => {});
  const src = path.join(f.dataDir, 'task-manager.db');
  const db = new DatabaseSync(src);
  // The CTM product's own shape (packages/ctm/lib/conversation-source-registry/parts/01-functions.js:
  // conversation_sources keys on source_id, conversation_source_members on (source_id, member_id) with a
  // cascading FK to the parent).
  createTable(db, 'conversation_sources', { dbFile: 'task-manager.db', pk: ['source_id'] });
  createTable(db, 'conversation_source_members', {
    dbFile: 'task-manager.db',
    pk: ['source_id', 'member_id'],
    extra: [`FOREIGN KEY (\"source_id\") REFERENCES \"conversation_sources\"(\"source_id\") ON DELETE CASCADE`],
  });
  // The legacy `memda:` id and its current spelling are one conversation. The member row names the
  // SET-ASIDE parent (the current spelling), so it would dangle once that parent is gone: it is set
  // aside with it, which is what keeps the target's `foreign_key_check` clean.
  insertRow(db, 'conversation_sources', { source_id: `${LEGACY.stateDirId}:sess-1`, provider: 'claude' });
  insertRow(db, 'conversation_sources', { source_id: `memda:sess-1`, provider: 'codex' });
  insertRow(db, 'conversation_source_members', { source_id: `memda:sess-1`, member_id: 'member-1' });
  db.close();

  const plan = planDb({
    srcPath: src, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps,
    stagingDir: path.join(f.base, 'plan-stage-2'), uniqueKeys: UNIQUE_KEYS,
  });
  assert.deepEqual(plan.refusals, []);
  // Two tables lose a row: the colliding source, and the member row it drags along. The per-table
  // counts are what the report prints, and each equals its own archive file's line count.
  assert.deepEqual(plan.uniqueKeyCollisions.tables.map((t) => `${t.table}:${t.setAside}`),
    ['conversation_source_members:1', 'conversation_sources:1']);
  assert.equal(plan.uniqueKeyCollisions.setAside, 2);
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { conversation_sources: 1, conversation_source_members: 1 });

  const dst = path.join(f.targetRoot, 'data', 'task-manager.db');
  const out = migrateDb({ srcPath: src, dstPath: dst, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps, uniqueKeys: UNIQUE_KEYS });
  // Two rows are set aside: the colliding source row and the member row that named it.
  assert.equal(out.keySetAside.setAside, 2);
  assert.equal(out.keySetAside.files, 2, 'one archive file per table');
  const target = new DatabaseSync(dst, { readOnly: true });
  try {
    assert.equal(target.prepare('SELECT count(*) AS n FROM conversation_sources').get().n, 1, 'only the kept source');
    assert.equal(target.prepare('SELECT count(*) AS n FROM conversation_source_members').get().n, 0, 'the child went with its parent');
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'nothing dangles');
  } finally { target.close(); }
  // Both rows are archived (the parent under its own table's file, the child under its own).
  assert.equal(fs.existsSync(path.join(f.targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'conversation_sources.jsonl')), true);
  const childArchive = path.join(f.targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'conversation_source_members.jsonl');
  assert.equal(fs.existsSync(childArchive), true, 'the FK child is archived with its parent');
  assert.equal(JSON.parse(fs.readFileSync(childArchive, 'utf8').trim()).source_id, 'memda:sess-1', 'the child keeps its ORIGINAL spelling');
});

// ---------------------------------------------------------------------------------------------
// The switch-gate proof: the KEPT row's key MOVES, and its own children must follow
// ---------------------------------------------------------------------------------------------
//
// The shape the first conversation test does NOT cover: the lowest-rowid row is the one spelled the
// LEGACY way, so the kept row's own key is the value the brand map rewrites. Its declared-FK children
// still name the spelling it is leaving, and nothing in the plan's own set-aside list re-points them
// (that list holds the LOSERS' children). The move therefore has to carry the kept row's children with
// it, inside the same `defer_foreign_keys` transaction.

test('a KEPT source row whose key moves takes its own FK children along, and foreign_key_check is clean', (t) => {
  const f = fixture(t, () => {});
  const src = path.join(f.dataDir, 'task-manager.db');
  const legacyKey = `${LEGACY.stateDirId}:sess-1`; // the KEPT row starts under the legacy spelling
  const keptKey = asExport(legacyKey); // ... and has to end under the current one
  const db = new DatabaseSync(src);
  // The CTM product's own shape (see the test above).
  createTable(db, 'conversation_sources', { dbFile: 'task-manager.db', pk: ['source_id'] });
  createTable(db, 'conversation_source_members', {
    dbFile: 'task-manager.db',
    pk: ['source_id', 'member_id'],
    extra: [`FOREIGN KEY (\"source_id\") REFERENCES \"conversation_sources\"(\"source_id\") ON DELETE CASCADE`],
  });
  // The LEGACY-spelled source is the lowest rowid, so it is the KEPT row and ITS key is the one that
  // moves; the current-spelled row is the one set aside.
  insertRow(db, 'conversation_sources', { source_id: legacyKey, provider: 'claude' });
  insertRow(db, 'conversation_sources', { source_id: keptKey, provider: 'codex' });
  // The kept row's own member: it names the key the kept row is LEAVING.
  insertRow(db, 'conversation_source_members', { source_id: legacyKey, member_id: 'kept-member' });
  // The set-aside row's member: it travels with its parent (the covered case).
  insertRow(db, 'conversation_source_members', { source_id: keptKey, member_id: 'lost-member' });
  db.close();

  const plan = planDb({
    srcPath: src, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps,
    stagingDir: path.join(f.base, 'plan-stage-kept'), uniqueKeys: UNIQUE_KEYS,
  });
  assert.deepEqual(plan.refusals, []);
  // Only the SET-ASIDE row's child is planned: the kept row's child is nobody's set-aside.
  assert.deepEqual(plan.uniqueKeyCollisions.tables.map((x) => `${x.table}:${x.setAside}`),
    ['conversation_source_members:1', 'conversation_sources:1']);
  assert.equal(plan.uniqueKeyCollisions.setAside, 2);

  const dst = path.join(f.targetRoot, 'data', 'task-manager.db');
  // The regression this pins: before the fix this threw `FOREIGN KEY constraint failed` from the
  // set-aside transaction's COMMIT, because the kept row moved off its key while its own child still
  // named it (`key-collision.js` `dst.exec('COMMIT')`).
  const out = migrateDb({ srcPath: src, dstPath: dst, dbFile: 'task-manager.db', classes: CLASSES, maps: f.maps, uniqueKeys: UNIQUE_KEYS });
  assert.equal(out.keySetAside.setAside, 2);
  // The move itself, and the one child it carried: the kept row's member was re-pointed in the same
  // transaction, and the loser's member was gone before that (nothing else was touched).
  assert.equal(out.keySetAside.keysMoved, 1);
  assert.equal(out.keySetAside.childrenMoved, 1);
  const target = new DatabaseSync(dst, { readOnly: true });
  try {
    assert.deepEqual(target.prepare('SELECT source_id FROM conversation_sources').all().map((row) => row.source_id),
      [keptKey], 'the kept source row holds the current spelling');
    // The kept row's child followed the move; the loser's child is gone with its parent.
    assert.deepEqual(target.prepare('SELECT source_id, member_id FROM conversation_source_members').all().map((row) => ({ ...row })),
      [{ source_id: keptKey, member_id: 'kept-member' }]);
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'nothing dangles');
  } finally { target.close(); }
  const memberArchive = path.join(f.targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'conversation_source_members.jsonl');
  assert.equal(JSON.parse(fs.readFileSync(memberArchive, 'utf8').trim()).member_id, 'lost-member', 'only the loser\'s child is archived');

  const verify = verifyDb({
    srcPath: src, dstPath: dst, dbFile: 'task-manager.db', classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: 'task-manager.db', targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.conversation_source_members.expectedRows, 1, 'the kept member row');
  // The verifier re-derives the child's cells from the source with its OWN copy of the maps and compares
  // them one by one, so a cell the carried UPDATE had written twice (the map applied over an already
  // rewritten value) would show up here as a mismatch, not as a silent pass.
  assert.equal(verify.tables.conversation_source_members.bucketsCompared > 0, true, JSON.stringify(verify.tables.conversation_source_members));
});

test('the same walk reaches a GRANDCHILD of the kept row (a declared two-level FK chain)', (t) => {
  // A synthetic chain, because the product's own schema has no grandchild under a moved key: the class
  // manifest is injected (the technique every synthetic test here uses), so a child's child is a real
  // declared FOREIGN KEY this run rewrites.
  const base = tmpDir(t, 'migrate-key-collision-grandchild-');
  const src = path.join(base, 'synthetic.db');
  const legacyKey = `${LEGACY.stateDirId}:sess-1`;
  const keptKey = asExport(legacyKey);
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE conv (source_id TEXT PRIMARY KEY, provider TEXT)');
  db.exec('CREATE TABLE conv_members (source_id TEXT, member_id TEXT, PRIMARY KEY (source_id, member_id),'
    + ' FOREIGN KEY (source_id) REFERENCES conv(source_id))');
  db.exec('CREATE TABLE conv_parts (source_id TEXT, member_id TEXT, part_id TEXT, PRIMARY KEY (source_id, member_id, part_id),'
    + ' FOREIGN KEY (source_id, member_id) REFERENCES conv_members(source_id, member_id))');
  const insert = db.prepare('INSERT INTO conv (source_id, provider) VALUES (?, ?)');
  insert.run(legacyKey, 'claude'); // rowid 1: KEPT, and its key moves
  insert.run(keptKey, 'codex'); // rowid 2: set aside
  const member = db.prepare('INSERT INTO conv_members (source_id, member_id) VALUES (?, ?)');
  member.run(legacyKey, 'm-kept'); // the kept row's child
  member.run(keptKey, 'm-lost'); // the set-aside row's child
  const part = db.prepare('INSERT INTO conv_parts (source_id, member_id, part_id) VALUES (?, ?, ?)');
  part.run(legacyKey, 'm-kept', 'p-kept'); // the kept CHILD's own child
  part.run(keptKey, 'm-lost', 'p-lost');
  db.close();

  const classes = {
    schema: 1,
    dbs: {
      'synthetic.db': {
        tables: {
          conv: { source_id: 'slug-prefix', provider: 'plain' },
          conv_members: { source_id: 'slug-prefix', member_id: 'plain' },
          conv_parts: { source_id: 'slug-prefix', member_id: 'plain', part_id: 'plain' },
        },
      },
    },
  };
  const uniqueKeys = {
    dbs: {
      'synthetic.db': {
        tables: { conv: [['source_id']], conv_members: [['source_id', 'member_id']], conv_parts: [['source_id', 'member_id', 'part_id']] },
      },
    },
  };
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: base, toHome: base });
  const plan = planDb({ srcPath: src, dbFile: 'synthetic.db', classes, maps, stagingDir: path.join(base, 'stage'), uniqueKeys });
  assert.deepEqual(plan.refusals, []);
  // The set-aside row drags its member; that member drags its own part (the plan's own recursive walk).
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { conv: 1, conv_members: 1, conv_parts: 1 });

  const dst = path.join(base, 'out.db');
  const out = migrateDb({ srcPath: src, dstPath: dst, dbFile: 'synthetic.db', classes, maps, uniqueKeys });
  assert.equal(out.keySetAside.setAside, 3);
  // The kept row's child, and that child's own child: the walk is recursive.
  assert.equal(out.keySetAside.childrenMoved, 2);
  const target = new DatabaseSync(dst, { readOnly: true });
  try {
    assert.deepEqual(target.prepare('SELECT source_id FROM conv').all().map((row) => row.source_id), [keptKey]);
    assert.deepEqual(target.prepare('SELECT source_id, member_id FROM conv_members').all().map((row) => ({ ...row })),
      [{ source_id: keptKey, member_id: 'm-kept' }], 'the kept row\'s child followed the move');
    assert.deepEqual(target.prepare('SELECT source_id, member_id, part_id FROM conv_parts').all().map((row) => ({ ...row })),
      [{ source_id: keptKey, member_id: 'm-kept', part_id: 'p-kept' }], 'and so did its grandchild');
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'nothing dangles');
  } finally { target.close(); }
});

// ---------------------------------------------------------------------------------------------
// The same rule through the run entry point
// ---------------------------------------------------------------------------------------------

// A real `--apply`/`--dry-run` through `runMigrate` with every system seam injected: the
// supervisor probe reads DOWN, so the quiesce step passes without spawning anything, and no service is
// ever started. `uniqueKeys` and `manifests` are the seams the run normally reads from disk; a
// collision is only observable with the export brand pair, whose key list is export-spelled.
const runOptions = (f, stagingDir, extra = {}) => ({
  from: f.sourceRoot,
  home: f.toHome,
  verb: 'apply',
  homedir: f.toHome,
  platform: 'linux',
  port: 4599,
  brand: BRAND,
  manifests: { columns: CLASSES, files: FILE_CLASSES },
  uniqueKeys: UNIQUE_KEYS,
  stagingDir,
  integrations: {
    planIntegrations: () => ({ items: [], refusals: [] }),
    applyIntegrations: () => ({ applied: [], backedUp: [] }),
    finalizeIntegrations: () => ({ removed: [] }),
    rollbackIntegrations: () => ({ restored: [] }),
  },
  service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
  exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
  log: () => {},
  ...stoppedCheckout(path.dirname(f.toHome)),
  ...extra,
});

test('a runMigrate dry run prints the count lines and an apply writes key-collisions.txt (0600)', async (t) => {
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the kept memory'),
    memoryRow(OTHER, tagB(), 'the memory that is set aside'),
  ]));
  // The legacy `.env` states both default-changed settings, so a real --apply is a reading and not an
  // assumed default.
  fs.writeFileSync(path.join(f.dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  const staging = path.join(f.base, 'run-staging');
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 }); // a caller-named staging dir must exist
  // The fixture pre-creates the target data dir for the engine-level tests; a real run refuses a
  // non-empty target without --set-aside-existing-target, so this test starts from a fresh home.
  fs.rmSync(f.targetRoot, { recursive: true, force: true });
  const options = runOptions(f, staging);

  const dry = await runMigrate({ ...options, dryRun: true });
  const printed = formatMigrate(dry);
  assert.equal(dry.exitCode, 0, dry.refusals.join('; '));
  assert.equal(printed.includes(`  ${LEGACY.brainDbFile}.memories: 1 kept, 1 set aside (identical: 0, pre-existing duplicate: 0, pointer cleared: 0)`), true, printed);
  assert.equal(printed.includes('  key collisions: tables=1 identical=0 set_aside=1 pre_existing_duplicate=0 pointer_cleared=0 mentions=0 refused=0'), true, printed);
  assert.equal(fs.existsSync(path.join(staging, 'key-collisions.txt')), false, 'a dry run writes no list');

  const applied = await runMigrate(options);
  assert.equal(applied.exitCode, 0, applied.refusals.join('; '));
  const list = path.join(staging, 'key-collisions.txt');
  assert.equal(fs.existsSync(list), true, `the list is in the run's staging root: ${staging}`);
  assert.equal(fs.statSync(list).mode & 0o777, 0o600, 'the list is 0600');
  const lines = fs.readFileSync(list, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'one line per set-aside row');
  // Database, table, key columns, row address -- and nothing else: no cell value appears in the list.
  assert.deepEqual(lines[0].split('\t'), [LEGACY.brainDbFile, 'memories', 'source, source_id', 'rowid=2']);
  assert.equal(lines[0].includes(tagA()), false, 'never a value');
  assert.equal(lines[0].includes(tagB()), false, 'never a value');
});

// ---------------------------------------------------------------------------------------------
// The report shapes
// ---------------------------------------------------------------------------------------------

test('the count lines are the documented shapes, and the summary line is always printable', () => {
  const empty = keyCollision.summarize([null, { tables: [], identical: 0, setAside: 0, mentions: 0, refused: 0 }]);
  assert.deepEqual(keyCollision.formatTableLines(empty), []);
  assert.equal(keyCollision.formatSummary(empty), '  key collisions: tables=0 identical=0 set_aside=0 pre_existing_duplicate=0 pointer_cleared=0 mentions=0 refused=0');
  assert.deepEqual(keyCollision.formatDerived(empty), [], 'a run with no derived rows prints no derived line');
  const summary = keyCollision.summarize([{
    tables: [{ db: 'x.db', table: 't', key: 'a, b', identical: 2, setAside: 3, preExisting: 4, pointerCleared: 5, kept: 7, mentions: 1 }],
    identical: 2, setAside: 3, preExisting: 4, pointerCleared: 5, mentions: 1, refused: 0,
    derived: [{ db: 'x.db', table: 't_fts', rows: 4, reason: 'a derived index' }],
  }]);
  assert.deepEqual(keyCollision.formatTableLines(summary), ['  x.db.t: 7 kept, 3 set aside (identical: 2, pre-existing duplicate: 4, pointer cleared: 5)']);
  assert.equal(keyCollision.formatSummary(summary), '  key collisions: tables=1 identical=2 set_aside=3 pre_existing_duplicate=4 pointer_cleared=5 mentions=1 refused=0');
  assert.deepEqual(keyCollision.formatDerived(summary), ['  derived x.db.t_fts: 4 row(s) -- a derived index']);
  assert.equal(keyCollision.formatSummary(null), '  key collisions: tables=0 identical=0 set_aside=0 pre_existing_duplicate=0 pointer_cleared=0 mentions=0 refused=0');
});

// ---------------------------------------------------------------------------------------------
// the UNDECLARED children (no FOREIGN KEY to memories at all)
// ---------------------------------------------------------------------------------------------

test('a set-aside memory carries its undeclared children (memory_index, the embeddings rows, the clock) into the archive', (t) => {
  // The product's own brain: `memory_index` has NO foreign key to memories (packages/agent/brain/memory-delete.js
  // says so in its own comment), the embeddings rows are keyed by (entity_type, entity_id), and the clock
  // is keyed by (table_name, row_id). PRAGMA foreign_key_list sees none of them; the rule's own declared
  // SOFT_REFERENCES does, and this is what proves it end to end.
  const f = fixture(t, (db) => {
    memories(db, [
      memoryRow(PLAIN, tagA(), 'the kept memory'),
      memoryRow(OTHER, tagB(), 'the memory that is set aside'),
    ]);
    // One index row per memory: the kept one stays, the set-aside one travels.
    createTable(db, 'memory_index', {});
    insertRow(db, 'memory_index', { id: 'ix-1', memory_id: PLAIN, summary: 'kept summary' });
    insertRow(db, 'memory_index', { id: 'ix-2', memory_id: OTHER, summary: 'set-aside summary' });
    // The embeddings rows: identity columns, so the filter is what makes them memory references.
    createTable(db, 'embedding_refs', {});
    insertRow(db, 'embedding_refs', { entity_type: 'memory', entity_id: PLAIN, model_key: 'm1', text_hash: 'h1' });
    insertRow(db, 'embedding_refs', { entity_type: 'memory', entity_id: OTHER, model_key: 'm1', text_hash: 'h2' });
    insertRow(db, 'embedding_refs', { entity_type: 'knowledge', entity_id: OTHER, model_key: 'm1', text_hash: 'h3' });
    createTable(db, 'embedding_waits', {});
    insertRow(db, 'embedding_waits', { entity_type: 'memory', entity_id: OTHER, model_key: 'm1', first_seen_at: '2026-01-01' });
    // The v2 clock: (table_name, row_id), where row_id is `memories.id` (brain-sync-v2-schema.js:112).
    createTable(db, 'brain_row_clock', {});
    insertRow(db, 'brain_row_clock', { table_name: 'memories', row_id: OTHER, updated_at: '2026-01-01', origin_instance_id: 'o1', origin_seq: 3, deleted: 0 });
    insertRow(db, 'brain_row_clock', { table_name: 'knowledge', row_id: OTHER, updated_at: '2026-01-01', origin_instance_id: 'o1', origin_seq: 4, deleted: 0 });
    // A MENTION: the knowledge row NAMES the memory in a JSON array and the product KEEPS it (its own
    // delete rule filters the id out of the array in place).
    createTable(db, 'knowledge', {});
    insertRow(db, 'knowledge', { id: 'k1', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: JSON.stringify([OTHER, 'not-a-memory']) });
  });

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, [], JSON.stringify(plan.refusals));
  const byTable = Object.fromEntries(plan.uniqueKeyCollisions.tables.map((table) => [table.table, table]));
  // Counts are per table, children on their own line, and the tables that CARRIED the rows say so.
  assert.equal(byTable.memories.setAside, 1, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(byTable.memories.kept, 1);
  assert.equal(byTable.memory_index.setAside, 1, 'the undeclared index child travels');
  assert.equal(byTable.memory_index.kept, 1);
  assert.equal(byTable.embedding_refs.setAside, 1, 'only the memory-keyed row');
  assert.equal(byTable.embedding_refs.kept, 2, 'the knowledge-keyed row and the kept memory\'s row stay');
  assert.equal(byTable.embedding_waits.setAside, 1);
  assert.equal(byTable.brain_row_clock.setAside, 1, 'only the memories row of the clock');
  assert.equal(byTable.brain_row_clock.kept, 1, 'the knowledge clock row stays');
  // A table that only MENTIONS the memory has no collision line at all: nothing of it leaves the target.
  // Its count rides the summary, and its address is in the list under a `mention:` label.
  assert.equal(byTable.knowledge, undefined, 'a mention is never a collision');
  assert.equal(plan.uniqueKeyCollisions.mentions, 1, 'the mentioning row is counted');
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { memories: 1, memory_index: 1, embedding_refs: 1, embedding_waits: 1, brain_row_clock: 1 });
  // The list names every address, including the mentions -- whose label says it is one.
  const labels = plan.uniqueKeyCollisions.list.map((line) => line.split('\t').slice(1, 3).join('\t'));
  assert.ok(labels.includes(`memory_index\tsoft:memories`), plan.uniqueKeyCollisions.list.join('\n'));
  assert.ok(labels.includes(`embedding_refs\tsoft:memories`), plan.uniqueKeyCollisions.list.join('\n'));
  assert.ok(labels.includes(`brain_row_clock\tsoft:memories`), plan.uniqueKeyCollisions.list.join('\n'));
  assert.ok(labels.includes(`knowledge\tmention:memories.source_memory_ids`), plan.uniqueKeyCollisions.list.join('\n'));
  assert.equal(plan.uniqueKeyCollisions.list.some((line) => line.includes('kept summary')), false, 'never a value');

  const result = applyOf(f);
  assert.equal(result.keySetAside.setAside, 5, 'the memory, its two index/embeddings rows, the wait and the clock');
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    assert.equal(target.prepare('SELECT count(*) AS n FROM memories').get().n, 1, 'the kept memory stayed');
    // EVERY child of the set-aside memory is gone; the kept memory's own rows are untouched.
    assert.deepEqual(target.prepare('SELECT memory_id FROM memory_index').all().map((row) => row.memory_id), [PLAIN]);
    assert.deepEqual(target.prepare('SELECT entity_id FROM embedding_refs WHERE entity_type = ?').all('memory').map((row) => row.entity_id), [PLAIN]);
    assert.equal(target.prepare('SELECT count(*) AS n FROM embedding_waits').get().n, 0, 'the wait row went with its memory');
    assert.deepEqual(target.prepare("SELECT table_name FROM brain_row_clock ORDER BY table_name").all().map((row) => row.table_name), ['knowledge']);
    // The MENTION is kept, byte for byte: archiving it would destroy a record the product keeps.
    assert.deepEqual(JSON.parse(target.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get('k1').source_memory_ids), [OTHER, 'not-a-memory']);
  } finally { target.close(); }

  // The children are archived byte for byte, each in its own table's file, under the same 0700/0600 tree.
  const childArchive = (table) => path.join(f.targetRoot, 'legacy-archive', 'collisions', EXPORT_CURRENT.brainDbFile, `${table}.jsonl`);
  assert.equal(fs.statSync(childArchive('memory_index')).mode & 0o777, 0o600);
  const archivedIndex = JSON.parse(fs.readFileSync(childArchive('memory_index'), 'utf8').trim());
  assert.deepEqual(archivedIndex, { id: 'ix-2', memory_id: OTHER, summary: 'set-aside summary', key_entities: null, key_topics: null, domain: null, topic: null, timestamp: null, created_at: null, rowid: 2 });
  assert.equal(JSON.parse(fs.readFileSync(childArchive('embedding_waits'), 'utf8').trim()).entity_id, OTHER);
  assert.equal(JSON.parse(fs.readFileSync(childArchive('brain_row_clock'), 'utf8').trim()).row_id, OTHER);
  assert.equal(fs.existsSync(childArchive('knowledge')), false, 'a mention leaves no archive file');

  // And the verifier accounts for every one: source rows minus the archived children, per table.
  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  // Every set-aside row is accounted for by the verifier, per table: the memory itself, its two index
  // rows (kept memory's row + the set-aside one), the wait, and the memories row of the clock. The
  // knowledge row is NOT here: it was kept, only its mention was counted.
  assert.deepEqual(
    verify.keySetAside.map((entry) => [entry.table, entry.rows]).sort(),
    [['brain_row_clock', 1], ['embedding_refs', 1], ['embedding_waits', 1], ['memories', 1], ['memory_index', 1]],
  );
  assert.deepEqual(
    ['memories', 'memory_index', 'embedding_refs', 'embedding_waits', 'brain_row_clock', 'knowledge'].map((table) => [table, verify.tables[table].expectedRows]),
    [['memories', 1], ['memory_index', 1], ['embedding_refs', 2], ['embedding_waits', 0], ['brain_row_clock', 1], ['knowledge', 1]],
  );
});

// ---------------------------------------------------------------------------------------------
// a child in ANOTHER database (CTM's mirrored vector map)
// ---------------------------------------------------------------------------------------------

test('a cross-database child is archived under ITS OWN database file, and a declared non-reference is left alone', (t) => {
  const base = tmpDir(t, 'migrate-key-collision-xdb-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const targetRoot = base;
  const brainFile = path.join(base, EXPORT_CURRENT.brainDbFile);
  const taskFile = path.join(base, 'task-manager.db');
  const coreFile = path.join(base, 'core.db');

  // CTM's mirror of the brain's vector map. It has NO foreign key to the brain -- the coupling is a
  // convention (`entity_type = 'memory'`), which is exactly what the declared rule is for.
  const task = new DatabaseSync(taskFile);
  task.exec('CREATE TABLE embedding_map (entity_id TEXT, entity_type TEXT, model TEXT)');
  task.exec('CREATE TABLE feedback_items (memda_memory_id TEXT, status TEXT)');
  insertRow(task, 'embedding_map', { entity_id: OTHER, entity_type: 'memory', model: 'm1' });
  insertRow(task, 'embedding_map', { entity_id: OTHER, entity_type: 'knowledge', model: 'm1' });
  insertRow(task, 'feedback_items', { memda_memory_id: OTHER, status: 'open' });
  task.close();

  // A declared NON-reference (`kind: 'none'`): the column is enumerated so a new column cannot hide
  // behind it, but its value is not a memory id and its rows must never move.
  const core = new DatabaseSync(coreFile);
  core.exec('CREATE TABLE sync_outbox (entity_type TEXT, entity_id TEXT)');
  insertRow(core, 'sync_outbox', { entity_type: 'memory', entity_id: OTHER });
  core.close();

  const files = { [EXPORT_CURRENT.brainDbFile]: brainFile, 'task-manager.db': taskFile, 'core.db': coreFile };
  const refs = keyCollision.crossDbRefsOf([{ crossDb: keyCollision.softRefCrossDb({ table: 'memories', id: OTHER }) }]);
  // Two declared cross-database references for a memory id: the vector-map ROW and the feedback MENTION.
  // The `kind: 'none'` entries (core.db's two) are enumerated but are not references at all.
  assert.deepEqual(refs.map((ref) => `${ref.db}.${ref.table}.${ref.column || ref.columnPattern}:${ref.kind}`).sort(),
    ['task-manager.db.embedding_map.entity_id:row', 'task-manager.db.feedback_items.(?:^|_)memory_id$:mention']);

  const report = keyCollision.applyCrossDbSoftRefs({
    refs, targetRoot, archiveDir: 'legacy-archive', dbPathFor: (file) => files[file] || null,
  });
  assert.equal(report.rows, 1, 'the one memory-keyed vector row');
  assert.equal(report.mentions, 1, 'the feedback pointer is only counted');
  assert.equal(report.files, 1);

  // The archive sits under the OTHER database's own file name, byte for byte, 0600.
  const archived = path.join(targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'embedding_map.jsonl');
  assert.equal(fs.statSync(archived).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(archived, 'utf8').trim()), { entity_id: OTHER, entity_type: 'memory', model: 'm1', rowid: 1 });
  assert.equal(fs.existsSync(path.join(targetRoot, 'legacy-archive', 'collisions', 'task-manager.db', 'feedback_items.jsonl')), false);
  assert.equal(fs.existsSync(path.join(targetRoot, 'legacy-archive', 'collisions', 'core.db')), false, 'a non-reference is never archived');

  const after = new DatabaseSync(taskFile, { readOnly: true });
  try {
    assert.deepEqual(after.prepare('SELECT entity_id, entity_type FROM embedding_map').all().map((row) => ({ ...row })), [{ entity_id: OTHER, entity_type: 'knowledge' }], 'only the memory-keyed row left');
    assert.equal(after.prepare('SELECT count(*) AS n FROM feedback_items').get().n, 1, 'the mentioning row is kept');
  } finally { after.close(); }
  const coreAfter = new DatabaseSync(coreFile, { readOnly: true });
  try { assert.equal(coreAfter.prepare('SELECT count(*) AS n FROM sync_outbox').get().n, 1, 'a declared non-reference keeps its row'); } finally { coreAfter.close(); }

  // The verifier's own shape for the database that HELD the rows.
  const drops = keyCollision.crossDbDropsFor(report, { dbFile: 'task-manager.db', targetRoot, archiveDir: 'legacy-archive' });
  assert.deepEqual(drops, [{ table: 'embedding_map', keys: ['memories.entity_id'], rowids: [1], count: 1, file: archived, lines: 1 }]);
  assert.deepEqual(keyCollision.crossDbDropsFor(report, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot, archiveDir: 'legacy-archive' }), []);
});

// ---------------------------------------------------------------------------------------------
// The FOREIGN-KEY walk follows GRANDCHILDREN, and terminates on cycles
// ---------------------------------------------------------------------------------------------

test('foreignKeyChildren follows a child’s own children, and its cycle guard terminates a self-referential chain', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY)');
    // A child of memories ...
    db.exec('CREATE TABLE conversation_source_members (id TEXT PRIMARY KEY, source_id TEXT, member_id TEXT REFERENCES memories(id))');
    // ... whose own rows are parents to a grandchild.
    db.exec('CREATE TABLE conversation_source_parts (member_id TEXT REFERENCES conversation_source_members(id), part TEXT)');
    db.exec("INSERT INTO memories (id) VALUES ('m1'), ('m2')");
    db.exec("INSERT INTO conversation_source_members (id, source_id, member_id) VALUES ('cm1', 's1', 'm1'), ('cm2', 's2', 'm2')");
    db.exec("INSERT INTO conversation_source_parts (member_id, part) VALUES ('cm1', 'p1'), ('cm2', 'p2')");
    const found = keyCollision.foreignKeyChildren({ db, parentTable: 'memories', original: { id: 'm1' } });
    const byTable = Object.fromEntries(found.map((entry) => [entry.table, entry]));
    assert.deepEqual(Object.keys(byTable).sort(), ['conversation_source_members', 'conversation_source_parts']);
    assert.deepEqual(byTable.conversation_source_members.rows.map((row) => row.original.member_id), ['m1'], 'only the set-aside memory\'s child');
    assert.equal(byTable.conversation_source_parts.via, 'conversation_source_members', 'the grandchild says which child it came through');
    assert.deepEqual(byTable.conversation_source_parts.rows.map((row) => row.original.part), ['p1'], 'only the kept memory\'s grandchild');

    // A two-table cycle (a row referencing its own table's other row) terminates on the DATA: each row
    // is reached once, whatever the depth.
    db.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES nodes(id))');
    db.exec("INSERT INTO nodes (id, parent_id) VALUES ('a', NULL), ('b', 'a'), ('c', 'b')");
    const chain = keyCollision.foreignKeyChildren({ db, parentTable: 'nodes', original: { id: 'a' } });
    assert.deepEqual(chain.map((entry) => entry.rows.map((row) => row.original.id)).flat().sort(), ['b', 'c']);

    // A bare self-loop (`x`'s parent is `x`) reaches `x` ONCE and stops: the guard, not a depth guess.
    db.exec('DELETE FROM nodes');
    db.exec("INSERT INTO nodes (id, parent_id) VALUES ('x', 'x')");
    const loop = keyCollision.foreignKeyChildren({ db, parentTable: 'nodes', original: { id: 'x' } });
    assert.deepEqual(loop.map((entry) => entry.rows.map((row) => row.original.id)).flat(), ['x']);
  } finally { db.close(); }
});

test('a self-referential chain deeper than FK_MAX_DEPTH is cut at the declared depth, never run away', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES nodes(id))');
    const insert = db.prepare('INSERT INTO nodes (id, parent_id) VALUES (?, ?)');
    // n0 <- n1 <- ... <- n11: a chain far longer than any schema this build ships.
    for (let i = 0; i < 12; i += 1) insert.run(`n${i}`, i === 0 ? null : `n${i - 1}`);
    const found = keyCollision.foreignKeyChildren({ db, parentTable: 'nodes', original: { id: 'n0' } });
    const ids = found.map((entry) => entry.rows.map((row) => row.original.id)).flat();
    // The walk starts at n1 and stops one past the cap: FK_MAX_DEPTH rows below the parent, plus the row
    // at the cap itself. (The order is depth-last-first, so the SET is what is asserted.)
    assert.equal(ids.length, keyCollision.FK_MAX_DEPTH + 1);
    assert.deepEqual(ids.slice().sort(), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9']);
  } finally { db.close(); }
});

// ---------------------------------------------------------------------------------------------
// the archive is RE-IMPORTABLE
// ---------------------------------------------------------------------------------------------

test('a set-aside row can be re-imported into a fresh brain under a new source_id (the restore recipe)', (t) => {
  // The same collision the first test builds: two rows on one target key, the loser archived.
  const f = fixture(t, (db) => {
    memories(db, [
      memoryRow(PLAIN, tagA(), 'the kept memory'),
      memoryRow(OTHER, tagB(), 'the memory that is set aside'),
    ]);
  });
  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.setAside, 1);
  applyOf(f);

  const lines = fs.readFileSync(archiveOf(f, 'memories'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const archived = JSON.parse(lines[0]);
  // The archived object is the row's ORIGINAL bytes plus the address, and it names the loser.
  assert.equal(archived.id, OTHER);
  assert.equal(typeof archived.rowid, 'number');
  assert.equal(archived.source, tagB(), 'the row\'s own pre-rewrite value is what was archived');

  // A scratch brain with the product's own memories shape (`packages/agent/brain/schema.js`: `id TEXT PRIMARY
  // KEY`, the manifest's columns) and the target's unique index. The manifest's column set is GENERATED
  // from the product schema (packages/installer/bin/migrate-unique-keys.js), so the DDL here is the same table.
  const scratch = new DatabaseSync(path.join(f.base, 'scratch-brain.db'));
  try {
    createTable(scratch, 'memories', { dbFile: BRAIN, pk: ['id'] });
    scratch.exec('CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id) WHERE source_id IS NOT NULL');
    const columns = Object.keys(archived).filter((column) => column !== 'rowid');
    // Under a FRESH source_id: the original one may already be taken in the home being repaired (here it
    // is the kept row's), and a re-import is a deliberate second copy.
    insertRow(scratch, 'memories', { ...Object.fromEntries(columns.map((c) => [c, archived[c]])), source_id: 'restored-sess-1' });
    assert.equal(scratch.prepare('SELECT count(*) AS n FROM memories').get().n, 1, 'the archived row went back in');
    // The unique index is the target build's own, and it still bites: the same key again is refused.
    assert.throws(
      () => insertRow(scratch, 'memories', { ...Object.fromEntries(columns.map((c) => [c, archived[c]])), id: PLAIN, source_id: 'restored-sess-1' }),
      /UNIQUE constraint failed/,
    );
  } finally { scratch.close(); }
});

// ---------------------------------------------------------------------------------------------
// Moved out (the export's file-size cap): the boot dedupe and the `superseded_by` pointer clears now
// live in migrate-engine-boot-dedupe.test.js, on the fixtures both files share
// (./fixtures/key-collision-fixture.js). Moved verbatim: same test names, same bodies, same
// assertions -- only the require lines differ.
// ---------------------------------------------------------------------------------------------
