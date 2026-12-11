'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Split out of migrate-engine.test.js (it had reached the 1500-line file cap in the export): the
// superseded_by pointer-clear section. Its fixtures come from
// ./fixtures/key-collision-fixture.js; only EXPORT_CURRENT and the requires are repeated here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { planDb, migrateDb } = require('../lib/migrate/engine');
const { verifyDb } = require('../lib/migrate/verify');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it (positionally aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// ---------------------------------------------------------------------------------------------
// The rows the target build's first boot would delete, and the `superseded_by` POINTER
// CLEARS -- moved out of migrate-key-collision.test.js, which the export's file-size cap
// (1500 lines) caught. Same test names, same bodies, same assertions: only the require lines differ.
// The fixtures both files share -- the manifest constants, the temp-home builder, the row builders,
// the boot statements, the pointer-clear helpers -- are ./fixtures/key-collision-fixture.js.
// ---------------------------------------------------------------------------------------------
const keyCollision = require('../lib/migrate/key-collision');
const preExistingDups = require('../lib/migrate/pre-existing-dups');
const { runMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const {
  fixture, memories, memoryRow, tagA, tagB, PLAIN, OTHER, qi, createTable, insertRow,
  CLASSES, BRAND, CURRENT, LEGACY, asExport, planOf, applyOf, countRows, archiveOf,
  pointerArchiveOf, cascadeWithPointer, verifyOf, bootWouldDelete, bootIndexBuilds,
} = require('./fixtures/key-collision-fixture');

// ---------------------------------------------------------------------------------------------
// The rows the target build's FIRST BOOT would delete are named by the migrator instead
// ---------------------------------------------------------------------------------------------
//
// `packages/agent/brain.js` `ensureMemorySourceUniqueIndexOnly` runs on EVERY boot. With
// `idx_memories_source_unique` absent and `user_version >= 32` the bare `CREATE UNIQUE INDEX` throws
// and the catch calls `dedupeMemorySourceRows`, which keeps `MIN(rowid)` per `(source, source_id)`
// `WHERE source_id IS NOT NULL` and deletes the rest (memories, the FTS shadow, memory_index, the
// knowledge rows it empties) plus their embeddings; below 32, migration 32 calls the same function
// before it builds the index. So a migrated `memories` table without the index and with such
// duplicates is a table the boot silently shrinks -- unnamed, unlogged, unarchived.
//
// The migrator now names those rows itself. The pass lives in `engine.js`
// (`preExistingDuplicatesForTable`), because it is a SCAN on the source copy -- the same place the
// unique-key collision scan runs -- and it runs AFTER that scan, on the rows the scan LEAVES: a row a
// brand collision already set aside is not in the target the boot dedupes. The RULE (what a group is,
// which row is kept, what the boot deletes) is `key-collision.js`'s, in its own section, because every
// mechanism it needs -- the rewrite, the archive tree, the operator list, the apply transaction -- is
// that module's.
//
// In every test below, S = T + set_aside + identical + pre_existing_duplicate holds per table.

test('the boot dedupe (i): six rows on one legacy-spelled key, no index -- 1 carried, 5 named pre_existing_duplicate', (t) => {
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((suffix, index) => memoryRow(`${PLAIN.slice(0, -1)}${index + 1}`, tagA(), `copy ${suffix}`));
  const f = fixture(t, (db) => memories(db, six, { sourceIds: six.map(() => 'sess-1') }));
  const src = new DatabaseSync(f.src, { readOnly: true });
  try {
    assert.equal(src.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'").get().n, 0, 'the fixture source has no unique index');
    assert.equal(src.prepare('SELECT count(*) AS n FROM memories').get().n, 6);
  } finally { src.close(); }
  assert.deepEqual(bootWouldDelete(f.src), [2, 3, 4, 5, 6].map((rowid) => ({ rowid, id: `${PLAIN.slice(0, -1)}${rowid}` })),
    'the source is the shape the boot would shrink: MIN(rowid) 1 survives, 2..6 would go');

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, [], 'naming them is not a refusal');
  assert.equal(plan.uniqueKeyCollisions.setAside, 0, 'not a brand collision: the map merged nothing');
  assert.equal(plan.uniqueKeyCollisions.identical, 0);
  assert.equal(plan.uniqueKeyCollisions.preExisting, 5, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.deepEqual(plan.uniqueKeyCollisions.tables, [{
    db: LEGACY.brainDbFile, table: 'memories', key: 'pre_existing_duplicate',
    identical: 0, setAside: 0, preExisting: 5, pointerCleared: 0, kept: 1, mentions: 0,
  }]);
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { memories: 5 }, 'one file, five lines');
  assert.deepEqual(plan.uniqueKeyCollisions.list.map((line) => line.split('\t')[3]), ['rowid=2', 'rowid=3', 'rowid=4', 'rowid=5', 'rowid=6']);
  assert.equal(plan.uniqueKeyCollisions.list.every((line) => line.split('\t')[2] === 'pre_existing_duplicate'), true);
  // The dry run reports the count too (the summary and the per-table line both carry it).
  const summary = keyCollision.summarize([plan.uniqueKeyCollisions]);
  assert.equal(keyCollision.formatSummary(summary), `  key collisions: tables=1 identical=0 set_aside=0 pre_existing_duplicate=5 pointer_cleared=0 mentions=0 refused=0`);
  assert.deepEqual(keyCollision.formatTableLines(summary), [`  ${LEGACY.brainDbFile}.memories: 1 kept, 0 set aside (identical: 0, pre-existing duplicate: 5, pointer cleared: 0)`]);

  const result = applyOf(f);
  assert.equal(result.keySetAside.preExisting, 5);
  assert.equal(result.keySetAside.setAside, 0);
  assert.equal(result.keySetAside.identical, 0);
  assert.equal(result.keySetAside.files, 1);
  assert.equal(result.keySetAside.rows, 5, 'five rows left the target');
  assert.equal(countRows(f.dst), 1, 'source rows (6) = target rows (1) + pre_existing_duplicate (5)');
  const kept = new DatabaseSync(f.dst, { readOnly: true });
  try {
    const row = kept.prepare('SELECT rowid AS r, id, source FROM memories').get();
    assert.equal(row.r, 1, 'the boot\'s own MIN(rowid) winner is the row that stayed');
    assert.equal(row.id, `${PLAIN.slice(0, -1)}1`);
    assert.equal(row.source, tagB(), 're-spelled by the map, as every carried row is');
  } finally { kept.close(); }

  // Archived BYTE IDENTICAL to the source rows: every column's ORIGINAL value plus the rowid address.
  const file = archiveOf(f);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, '0600 inside the same 0700 tree');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const archived = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(archived.length, 5);
  const source = new DatabaseSync(f.src, { readOnly: true });
  try {
    for (const row of archived) {
      const original = { ...source.prepare('SELECT * FROM memories WHERE rowid = ?').get(row.rowid) };
      assert.deepEqual(row, { ...original, rowid: row.rowid }, `rowid ${row.rowid} is archived byte for byte`);
      assert.equal(row.source, tagA(), 'the ORIGINAL spelling, never the rewritten one');
    }
  } finally { source.close(); }

  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.equal(verify.tables.memories.expectedRows, 1);
  assert.deepEqual(verify.keySetAside.map((entry) => [entry.table, entry.rows]), [['memories', 5]]);
});

test('the boot dedupe (iii): a brain that ALREADY carries the index has nothing of the new kind (the pass is a no-op)', (t) => {
  // The index forbids the shape the pass names, so a normal brain cannot hold it: the pass asks the
  // migration-time question the boot asks (`sqlite_master ... name = 'idx_memories_source_unique'`) and
  // answers "nothing to do". The row it DOES still handle is the brand collision, which is a different
  // rule and stays counted as `set_aside`.
  const f = fixture(t, (db) => memories(db, [
    memoryRow(PLAIN, tagA(), 'the first memory'),
    memoryRow(OTHER, tagB(), 'a different memory'),
  ], { uniqueIndex: true }));
  const src = new DatabaseSync(f.src, { readOnly: true });
  try {
    assert.equal(src.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'").get().n, 1, 'the fixture really carries the index');
    assert.equal(preExistingDups.memorySourceIndexPresent(src, 'memories'), true, 'the boot\'s own check answers yes');
  } finally { src.close(); }

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.preExisting, 0, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.setAside, 1, 'the brand collision is unchanged');
  assert.deepEqual(plan.uniqueKeyCollisions.tables, [{
    db: LEGACY.brainDbFile, table: 'memories', key: 'source, source_id', identical: 0, setAside: 1, preExisting: 0, pointerCleared: 0, kept: 1, mentions: 0,
  }]);
  assert.equal(plan.uniqueKeyCollisions.list.every((line) => line.split('\t')[2] !== 'pre_existing_duplicate'), true, plan.uniqueKeyCollisions.list.join('\n'));
  assert.deepEqual(plan.uniqueKeyCollisions.derived, [], 'nothing of the new kind, not even a derived line');

  const result = applyOf(f);
  assert.equal(result.keySetAside.preExisting, 0);
  assert.equal(result.keySetAside.setAside, 1);
  assert.equal(countRows(f.dst), 1, 'source rows (2) = target rows (1) + set_aside (1) + pre_existing_duplicate (0)');

  // And the boot has nothing to do either: the target still carries the index, so its own CREATE is the
  // no-op branch (`indexExists` -> return).
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try { assert.equal(target.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_memories_source_unique'").get().n, 1); } finally { target.close(); }
});

test('the boot dedupe (iv): a named duplicate carries its dependants exactly as the boot would (knowledge, memory_index, FTS)', (t) => {
  // The boot's delete for a duplicate memory id removes: the memories row, its FTS shadow row, its
  // `memory_index` row, and every `knowledge` row whose `source_memory_ids` array it empties -- then its
  // embeddings. Each is either set aside under the same named kind or shown to be derived.
  const f = fixture(t, (db) => {
    memories(db, [
      memoryRow(`${PLAIN.slice(0, -1)}1`, tagA(), 'copy one'),
      memoryRow(`${PLAIN.slice(0, -1)}2`, tagA(), 'copy two'),
    ], { sourceIds: ['sess-1', 'sess-1'] });
    // The derived index over the content table (the product's own `memories_fts` shape).
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid')");
    db.exec("INSERT INTO memories_fts(rowid, content) VALUES (1,'copy one'),(2,'copy two')");
    // The undeclared child (no FOREIGN KEY to memories at all).
    createTable(db, 'memory_index', {});
    insertRow(db, 'memory_index', { id: 'ix-1', memory_id: `${PLAIN.slice(0, -1)}1`, summary: 'kept summary' });
    insertRow(db, 'memory_index', { id: 'ix-2', memory_id: `${PLAIN.slice(0, -1)}2`, summary: 'named summary' });
    // A knowledge row citing ONLY the named memory (the boot deletes it) and one citing both (the boot
    // strips the gone id and KEEPS it).
    createTable(db, 'knowledge', {});
    insertRow(db, 'knowledge', { id: 'k1', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: JSON.stringify([`${PLAIN.slice(0, -1)}2`]) });
    insertRow(db, 'knowledge', { id: 'k2', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: JSON.stringify([`${PLAIN.slice(0, -1)}1`, `${PLAIN.slice(0, -1)}2`]) });
  });

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, [], JSON.stringify(plan.refusals));
  const byTable = Object.fromEntries(plan.uniqueKeyCollisions.tables.map((table) => [table.table, table]));
  assert.equal(byTable.memories.preExisting, 1, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(byTable.memories.kept, 1);
  assert.equal(byTable.memory_index.preExisting, 1, 'the undeclared child leaves with the row the boot deletes');
  assert.equal(byTable.memory_index.kept, 1);
  assert.equal(byTable.knowledge.preExisting, 1, 'the knowledge row the boot\'s DELETE empties');
  assert.equal(byTable.knowledge.kept, 1, 'the row that still cites a kept memory stays');
  assert.equal(plan.uniqueKeyCollisions.mentions, 2, 'both citations are NAMED as mentions, counts only');
  // The derived table is REPORTED, never archived: an external-content FTS shadow is an index over its
  // content table, rebuilt by the migrator's own derived pass and maintained by the product's triggers.
  assert.deepEqual(plan.uniqueKeyCollisions.derived.map((item) => [item.db, item.table, item.rows]),
    [[LEGACY.brainDbFile, 'memories_fts', 1]], 'the shadow row of the named address');
  assert.deepEqual(keyCollision.formatDerived(keyCollision.summarize([plan.uniqueKeyCollisions])),
    [`  derived ${LEGACY.brainDbFile}.memories_fts: 1 row(s) -- ${plan.uniqueKeyCollisions.derived[0].reason}`]);
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { memories: 1, memory_index: 1, knowledge: 1 });
  const labels = plan.uniqueKeyCollisions.list.map((line) => line.split('\t').slice(1, 3).join('\t'));
  assert.ok(labels.includes(`memory_index\tsoft:memories`), plan.uniqueKeyCollisions.list.join('\n'));
  assert.ok(labels.includes(`knowledge\tpre_existing_duplicate:memories`), plan.uniqueKeyCollisions.list.join('\n'));

  const result = applyOf(f);
  assert.equal(result.keySetAside.preExisting, 3, 'the memory, its index row and the emptied knowledge row');
  assert.equal(result.keySetAside.setAside, 0);
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    assert.equal(target.prepare('SELECT count(*) AS n FROM memories').get().n, 1, 'source rows (2) = target rows (1) + pre_existing_duplicate (1)');
    assert.deepEqual(target.prepare('SELECT memory_id FROM memory_index').all().map((row) => row.memory_id), [`${PLAIN.slice(0, -1)}1`]);
    assert.deepEqual(target.prepare('SELECT id FROM knowledge ORDER BY id').all().map((row) => row.id), ['k2'], 'k1 went with the evidence it cited');
    assert.deepEqual(JSON.parse(target.prepare('SELECT source_memory_ids FROM knowledge WHERE id = ?').get('k2').source_memory_ids),
      [`${PLAIN.slice(0, -1)}1`, `${PLAIN.slice(0, -1)}2`], 'k2 is CARRIED untouched: the boot\'s own strip is the boot\'s business, and a carried row is never rewritten');
    // The FTS shadow is DERIVED: the migrator rebuilds it (its content table changed), so the row for
    // the named address is gone -- not carried stale.
    assert.deepEqual(target.prepare('SELECT rowid FROM memories_fts').all().map((row) => row.rowid), [1]);
  } finally { target.close(); }
  const archived = fs.readFileSync(archiveOf(f, 'knowledge'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(archived.map((row) => row.id), ['k1']);
  assert.equal(archived[0].source_memory_ids, JSON.stringify([`${PLAIN.slice(0, -1)}2`]), 'byte identical to the source row');

  const verify = verifyDb({
    srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.deepEqual(verify.tables.memories.expectedRows, 1);
  assert.deepEqual(verify.tables.knowledge.expectedRows, 1);
});

test('the boot dedupe (v): the boot\'s own dedupe deletes NOTHING from the migrated target', (t) => {
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((suffix, index) => memoryRow(`${PLAIN.slice(0, -1)}${index + 1}`, tagA(), `copy ${suffix}`));
  const f = fixture(t, (db) => memories(db, six, { sourceIds: six.map(() => 'sess-1') }));
  const plan = planOf(f);
  assert.equal(plan.uniqueKeyCollisions.preExisting, 5);
  applyOf(f);

  // GREEN: on the migrated target the boot's own SELECT finds nothing, and its own CREATE succeeds.
  assert.deepEqual(bootWouldDelete(f.dst), [], 'the boot finds no row to delete');
  const green = path.join(f.base, 'boot-check.db');
  fs.copyFileSync(f.dst, green);
  assert.equal(bootIndexBuilds(green), true, 'the boot\'s own CREATE UNIQUE INDEX succeeds on the migrated target');

  // RED, on a SECOND copy (the one above now carries the index the boot just built): put the five named
  // rows back -- as a migrator that CARRIED them would have written them, i.e. through the run's own map,
  // so the key cell holds the CURRENT spelling -- and the boot's own SELECT names all five, its own
  // statement throws, and its catch would delete them unnamed. That is the silent deletion this pass
  // removes, and it is why these five rows are the ones set aside.
  const red = path.join(f.base, 'boot-would-delete.db');
  fs.copyFileSync(f.dst, red);
  const restitched = new DatabaseSync(red);
  try {
    const columns = restitched.prepare('PRAGMA table_info(memories)').all().map((column) => column.name);
    const insert = restitched.prepare(`INSERT INTO memories (${columns.map(qi).join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
    for (const line of fs.readFileSync(archiveOf(f), 'utf8').trim().split('\n')) {
      const row = JSON.parse(line);
      insert.run(...columns.map((column) => (column === 'source' ? asExport(row[column]) : row[column])));
    }
    assert.equal(restitched.prepare('SELECT count(*) AS n FROM memories').get().n, 6);
  } finally { restitched.close(); }
  assert.deepEqual(bootWouldDelete(red).map((row) => row.rowid), [2, 3, 4, 5, 6], 'the boot names exactly the five rows this run set aside');
  assert.equal(bootIndexBuilds(red), false, 'and its own statement is what would have deleted them');
});

// ---------------------------------------------------------------------------------------------
// `superseded_by`: a row that LEAVES takes every pointer that named it with it
// ---------------------------------------------------------------------------------------------
//
// `knowledge.superseded_by` is a DECLARED self-reference (`packages/agent/brain/schema.js:63`:
// `superseded_by TEXT REFERENCES knowledge(id)`), and it is the one reference the two set-aside walks
// above cannot reach: both walk the CHILDREN of a row that leaves (what REFERENCES the departing row),
// and the row that has to move is the row that POINTS AT it -- a row the run CARRIES. With the parent
// gone the carried pointer names nothing, so the set-aside transaction's COMMIT (defer_foreign_keys
// checks once, at the end) fails with `FOREIGN KEY constraint failed` and the whole apply exits 3
// mid-transform.
//
// The product's own delete does the same thing in a different place: `packages/agent/brain/memory-delete.js:55`
// clears the pointers that named a memory it is removing, in the same breath as the DELETE. A row that
// leaves takes every pointer that named it with it, whether or not the pointer is a declared FK.
//
// So the run NAMES the clear, exactly as it names a set-aside row: the ORIGINAL pointer value is
// archived (`<table>.pointers.jsonl`, beside the rows' own archive), the cell is counted
// (`pointer_cleared` in the count line, the summary and the per-table line), it rides the operator's
// list and the journal, and `dropsFor` hands the same list to the verifier, which then expects NULL for
// exactly those (row, column) cells -- and for nothing else.

test('a named duplicate\'s cascaded knowledge row is the superseded_by target of a carried row: cleared, archived, counted, nothing dangles', (t) => {
  const f = fixture(t, (db) => cascadeWithPointer(db));
  const src = new DatabaseSync(f.src, { readOnly: true });
  try {
    // What the SOURCE holds: k2 names k1, and k1 is the row the boot's own dedupe removes.
    assert.deepEqual(src.prepare('SELECT rowid AS r, id, superseded_by FROM knowledge ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ r: 1, id: 'k1', superseded_by: null }, { r: 2, id: 'k2', superseded_by: 'k1' }]);
    assert.equal(src.prepare('PRAGMA foreign_key_list(knowledge)').all().length, 1, 'the fixture carries the product\'s declared self-reference');
  } finally { src.close(); }

  const plan = planOf(f);
  assert.deepEqual(plan.refusals, [], JSON.stringify(plan.refusals));
  // The rows: one memory and one knowledge row leave as `pre_existing_duplicate` (the boot's own rule).
  assert.equal(plan.uniqueKeyCollisions.preExisting, 2, JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.deepEqual(plan.uniqueKeyCollisions.archive, { memories: 1, knowledge: 1 });
  // The CLEAR: one cell, named as its own kind, with the ORIGINAL value kept for the archive.
  assert.equal(plan.uniqueKeyCollisions.pointerCleared, 1);
  assert.deepEqual(plan.uniqueKeyCollisions.pointers, [{ table: 'knowledge', column: 'superseded_by', original: 'k1', rowid: 2, pk: ['k2'] }]);
  const byTable = Object.fromEntries(plan.uniqueKeyCollisions.tables.map((table) => [table.table, table]));
  assert.equal(byTable.knowledge.preExisting, 1);
  assert.equal(byTable.knowledge.pointerCleared, 1, 'the cleared cell is counted on its own table');
  assert.equal(byTable.knowledge.kept, 1, 'k2 is carried');
  assert.equal(byTable.memories.pointerCleared, 0);
  // The operator's list names it like any other named change: database, table, kind, ADDRESS -- never a value.
  const labels = plan.uniqueKeyCollisions.list.map((line) => line.split('\t').slice(1).join('\t'));
  assert.ok(labels.includes('knowledge\tpointer_cleared\trowid=2'), plan.uniqueKeyCollisions.list.join('\n'));
  assert.equal(plan.uniqueKeyCollisions.list.some((line) => line.includes('k1')), false, 'never a value');
  // Both count lines carry it.
  const summary = keyCollision.summarize([plan.uniqueKeyCollisions]);
  assert.equal(keyCollision.formatSummary(summary), '  key collisions: tables=2 identical=0 set_aside=0 pre_existing_duplicate=2 pointer_cleared=1 mentions=2 refused=0');
  assert.equal(plan.uniqueKeyCollisions.mentions, 2, 'both citations are NAMED as mentions, counts only');
  assert.deepEqual(keyCollision.formatTableLines(summary), [
    `  ${LEGACY.brainDbFile}.knowledge: 1 kept, 0 set aside (identical: 0, pre-existing duplicate: 1, pointer cleared: 1)`,
    `  ${LEGACY.brainDbFile}.memories: 1 kept, 0 set aside (identical: 0, pre-existing duplicate: 1, pointer cleared: 0)`,
  ]);

  // The apply: one transaction, so the COMMIT is where an orphan would be caught. Before this run
  // cleared the pointer the same fixture threw `FOREIGN KEY constraint failed` here (exit 3).
  const result = applyOf(f);
  assert.equal(result.keySetAside.preExisting, 2);
  assert.equal(result.keySetAside.setAside, 0);
  assert.equal(result.keySetAside.rows, 2);
  assert.equal(result.keySetAside.pointerCleared, 1);
  assert.equal(result.keySetAside.files, 3, 'one file per table that lost rows, plus the pointer archive');
  assert.deepEqual(result.keySetAside.archived.map((file) => [path.basename(file.file), file.lines]).sort(),
    [['knowledge.jsonl', 1], ['knowledge.pointers.jsonl', 1], ['memories.jsonl', 1]], 'permuted by basename, so sorted');

  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    // S = T + named: 2 source memories = 1 target + 1 named; 2 source knowledge rows = 1 target + 1 named.
    assert.equal(target.prepare('SELECT count(*) AS n FROM memories').get().n, 1);
    assert.deepEqual(target.prepare('SELECT rowid AS r, id, superseded_by FROM knowledge ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ r: 2, id: 'k2', superseded_by: null }], 'k1 left with the memory it cited, and k2\'s pointer was cleared');
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'nothing dangles');
  } finally { target.close(); }

  // The ORIGINAL value is archived, so the reference the boot would have dropped is never lost.
  const file = pointerArchiveOf(f);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the pointer archive is 0600 inside the same 0700 tree');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    [{ table: 'knowledge', column: 'superseded_by', original: 'k1', rowid: 2, pk: ['k2'] }]);
  // And the rows archive is unchanged by all this: k1, byte identical to the source row.
  assert.deepEqual(fs.readFileSync(archiveOf(f, 'knowledge'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).id), ['k1']);

  const verify = verifyOf(f, plan);
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.deepEqual(verify.mismatches, []);
  assert.deepEqual(verify.pointerCleared, [{ table: 'knowledge', rows: 1, columns: ['superseded_by'] }]);
  assert.equal(verify.tables.knowledge.expectedRows, 1, 'the carried row');
  assert.equal(verify.tables.memories.expectedRows, 1);
  assert.deepEqual(verify.keySetAside.map((entry) => [entry.table, entry.rows]), [['knowledge', 1], ['memories', 1]]);
});

test('the brand-collision path cannot orphan a knowledge pointer at all, and its own FK walk always drags the pointing row', (t) => {
  // WHY THIS TEST EXISTS: `fix 3` asks whether a `knowledge` row set aside by the ORIGINAL collision rule
  // (a brand collision) could reach the same FK failure. It cannot, and this pins WHY:
  //   * `knowledge`'s only unique key is `["id"]`, and `id`'s class is `semantic`, which is NOT one of
  //     engine.js's `VALUE_CLASSES` -- so the brand map never rewrites a knowledge id and two rows whose
  //     ids differ only by brand spelling are two DISTINCT rows the collision scan never groups;
  //   * where the collision path DOES set a row aside, it walks that row's declared FK children
  //     (`foreignKeyChildren`) and carries them along, so a row pointing at a departing row leaves with
  //     it and no pointer is left to dangle.
  // The boot-dedupe cascade rows are the exception that motivated the fix: they are built directly by
  // `knowledgeRowsDeleted`, with no child walk, which is what let the pointer survive the DELETE.
  const f = fixture(t, (db) => {
    createTable(db, 'knowledge', { pk: ['id'], extra: ['FOREIGN KEY ("superseded_by") REFERENCES "knowledge"("id")'] });
    // Two ids that differ only by brand spelling, one pointing at the other through the declared FK.
    insertRow(db, 'knowledge', { id: `${LEGACY.stateDirId}:k`, category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: '[]' });
    insertRow(db, 'knowledge', { id: asExport(`${LEGACY.stateDirId}:k`), category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, superseded_by: `${LEGACY.stateDirId}:k`, source_memory_ids: '[]' });
  });
  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.deepEqual(plan.uniqueKeyCollisions.tables.filter((table) => table.table === 'knowledge'), [], JSON.stringify(plan.uniqueKeyCollisions.tables));
  assert.equal(plan.uniqueKeyCollisions.setAside, 0, 'a knowledge id is never rewritten, so nothing collides');
  assert.equal(plan.uniqueKeyCollisions.pointerCleared, 0, 'nothing leaves, so nothing is cleared');

  const result = applyOf(f);
  assert.equal(result.keySetAside.rows, 0);
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    // Both rows carried, and the pointer still names the row that survived it.
    assert.deepEqual(target.prepare('SELECT id, superseded_by FROM knowledge ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ id: `${LEGACY.stateDirId}:k`, superseded_by: null }, { id: asExport(`${LEGACY.stateDirId}:k`), superseded_by: `${LEGACY.stateDirId}:k` }]);
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), [], 'the pointer names a row that is still there');
  } finally { target.close(); }

  // The other half: on a table whose key IS rewritten (class `tag`, so the brand map collapses two
  // spellings onto one value), the collision walk carries the POINTING row along with the row it names,
  // so the pointer leaves the target in the same change -- `clearedPointers` then has nothing to clear
  // (the row is gone, and a row that leaves needs no clear).
  const base = tmpDir(t, 'migrate-key-collision-pointer-walk-');
  const src = path.join(base, 'notes.db');
  const db = new DatabaseSync(src);
  db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, superseded_by TEXT, body TEXT, FOREIGN KEY ("superseded_by") REFERENCES "notes"("id"))');
  const insert = db.prepare('INSERT INTO notes (id, superseded_by, body) VALUES (?, ?, ?)');
  insert.run(tagA(), null, 'the kept note'); // rowid 1: lowest, kept, its key moves to the current spelling
  insert.run(tagB(), null, 'the note set aside'); // rowid 2: the loser
  insert.run('n3', tagB(), 'a carried note pointing at the loser'); // rowid 3: dragged by the walk
  db.close();
  const classes = { schema: 1, dbs: { 'notes.db': { tables: { notes: { id: 'tag', superseded_by: 'tag', body: 'plain' } } } } };
  const uniqueKeys = { dbs: { 'notes.db': { tables: { notes: [['id']] } } } };
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: base, toHome: base });
  const walked = planDb({ srcPath: src, dbFile: 'notes.db', classes, maps, stagingDir: path.join(base, 'stage'), uniqueKeys });
  assert.deepEqual(walked.refusals, []);
  assert.equal(walked.uniqueKeyCollisions.setAside, 2, JSON.stringify(walked.uniqueKeyCollisions.tables));
  assert.equal(walked.uniqueKeyCollisions.pointerCleared, 0, 'the pointing row leaves with the row it named');
  const out = migrateDb({ srcPath: src, dstPath: path.join(base, 'out.db'), dbFile: 'notes.db', classes, maps, uniqueKeys });
  assert.equal(out.keySetAside.pointerCleared, 0);
  const walkedTarget = new DatabaseSync(path.join(base, 'out.db'), { readOnly: true });
  try {
    assert.deepEqual(walkedTarget.prepare('SELECT id FROM notes').all().map((row) => row.id), [asExport(tagA())], 'only the kept note');
    assert.deepEqual(walkedTarget.prepare('PRAGMA foreign_key_check').all(), [], 'the pointing row went with the row it named');
  } finally { walkedTarget.close(); }
});

test('the control: a superseded_by naming a SURVIVING row is untouched and the verifier still compares that cell', (t) => {
  // The fix must blank exactly the cells the run cleared and no others. k3 names k2 -- a row the run
  // CARRIES -- so it is not in the plan's pointer list at all, and a target whose k3 pointer went missing
  // must still read as a mismatch (a fix that blanked every `superseded_by` cell would hide that).
  const f = fixture(t, (db) => cascadeWithPointer(db, {
    extraKnowledge: {
      id: 'k3', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5,
      superseded_by: 'k2', source_memory_ids: '[]',
    },
  }));
  const plan = planOf(f);
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.uniqueKeyCollisions.pointerCleared, 1);
  assert.deepEqual(plan.uniqueKeyCollisions.pointers.map((pointer) => [pointer.pk[0], pointer.original]), [['k2', 'k1']], 'only the pointer that named the departing row');

  const result = applyOf(f);
  assert.equal(result.keySetAside.pointerCleared, 1);
  const target = new DatabaseSync(f.dst, { readOnly: true });
  try {
    assert.deepEqual(target.prepare('SELECT id, superseded_by FROM knowledge ORDER BY id').all().map((row) => ({ ...row })),
      [{ id: 'k2', superseded_by: null }, { id: 'k3', superseded_by: 'k2' }], 'k3 is untouched');
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { target.close(); }

  const verify = verifyOf(f, plan);
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.deepEqual(verify.pointerCleared, [{ table: 'knowledge', rows: 1, columns: ['superseded_by'] }]);

  // RED: a target copy whose k3 pointer was lost reads as a `value` mismatch on that column -- so the
  // comparison really is still on for the cell the run did NOT clear.
  const red = path.join(f.base, 'pointer-red.db');
  fs.copyFileSync(f.dst, red);
  const broken = new DatabaseSync(red);
  try { broken.prepare("UPDATE knowledge SET superseded_by = NULL WHERE id = 'k3'").run(); } finally { broken.close(); }
  const redVerify = verifyDb({
    srcPath: f.src, dstPath: red, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
    fromHome: f.fromHome, toHome: f.toHome,
    setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
  });
  assert.equal(redVerify.ok, false);
  const mismatch = redVerify.mismatches.find((entry) => entry.table === 'knowledge' && entry.column === 'superseded_by');
  assert.ok(mismatch, JSON.stringify(redVerify.mismatches));
  assert.equal(mismatch.kind, 'value');
  assert.equal(JSON.stringify(mismatch).includes('k3'), true, JSON.stringify(mismatch));
});

test('the same clear through --rehearse: the inner apply goes green, the journal carries the pointer and the verify agrees', async (t) => {
  // The rehearsal never holds a plan: its verifier re-reads the migrated COPY from the journal's own
  // `keyDrops`, so a clear that is not recorded there would refuse a run the real apply calls green.
  // Driven the way tests/migrate-rehearse.test.js drives it: no manifest seam (the run reads the
  // committed ones), the fixture in the tools spelling, a scratch dir beside the source home.
  const f = fixture(t, (db) => cascadeWithPointer(db));
  fs.writeFileSync(path.join(f.dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');
  const scratch = path.join(f.base, 'rehearse-scratch');

  const result = await runMigrate({
    verb: 'rehearse',
    from: f.sourceRoot,
    scratch,
    keep: true,
    homedir: f.toHome, // the "real HOME" this run must never write to (a temp dir, never the user's)
    platform: 'linux',
    port: 4599,
    log: () => {},
  });

  // RED before the fix: the inner apply's set-aside transaction refused at COMMIT
  // (`FOREIGN KEY constraint failed`), so this was exit 3 with `apply.ok` false.
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.rehearse.apply.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.rehearse.verify, { ok: true, mismatches: 0, dbs: 1 });

  const targetRoot = path.join(scratch, 'home', CURRENT.homeDirName);
  const journal = JSON.parse(fs.readFileSync(path.join(targetRoot, 'migrate', 'journal.json'), 'utf8'));
  const brain = journal.dbs.find((db) => (db.keyDrops || []).length);
  assert.ok(brain, `the journal names what left: ${JSON.stringify(journal.dbs)}`);
  const drop = brain.keyDrops.find((entry) => entry.table === 'knowledge');
  assert.ok(drop, JSON.stringify(brain.keyDrops));
  assert.deepEqual(drop.pointers, [{ table: 'knowledge', column: 'superseded_by', original: 'k1', rowid: 2, pk: ['k2'] }]);
  assert.deepEqual(drop.rowids, [1], 'and the row that left beside it');

  const target = new DatabaseSync(path.join(targetRoot, 'data', CURRENT.brainDbFile), { readOnly: true });
  try {
    assert.deepEqual(target.prepare('SELECT id, superseded_by FROM knowledge ORDER BY rowid').all().map((row) => ({ ...row })),
      [{ id: 'k2', superseded_by: null }]);
    assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { target.close(); }
  const pointerArchive = path.join(targetRoot, 'legacy-archive', 'collisions', CURRENT.brainDbFile, 'knowledge.pointers.jsonl');
  assert.equal(fs.existsSync(pointerArchive), true, 'the pointer archive is written inside the scratch home');
  assert.deepEqual(fs.readFileSync(pointerArchive, 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
    [{ table: 'knowledge', column: 'superseded_by', original: 'k1', rowid: 2, pk: ['k2'] }]);
});
