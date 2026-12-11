'use strict';

// SHARED SYNTHETIC FIXTURES for the plan-time unique-key collision tests
// (packages/installer/lib/migrate/key-collision.js). Required by migrate-key-collision.test.js and by
// migrate-engine.test.js, which carries the boot-dedupe and pointer-clear sections moved out of it when
// the export's file-size cap (1500 lines) caught the source file. Nothing here is a test: one
// definition of each fixture builder, one definition of each manifest the fixtures are built against.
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

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { planDb, migrateDb } = require('../../lib/migrate/engine');
const { verifyDb } = require('../../lib/migrate/verify');
const keyCollision = require('../../lib/migrate/key-collision');
const { createMaps } = require('../../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../../lib/brand');
const { tmpDir } = require('../helpers');

const MIGRATE_DIR = path.join(__dirname, '..', '..', 'lib', 'migrate');

// brand.js CURRENT as the oss export rewrites it: the injected pair of a memda -> memda run.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});
const BRAND = Object.freeze({ legacy: LEGACY, current: EXPORT_CURRENT });

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPELL_RE = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
const SPELL_MAP = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_CURRENT.spellings[i]]));
const asExport = (text) => text.replace(SPELL_RE, (m) => SPELL_MAP.get(m));

const committed = (file) => fs.readFileSync(path.join(MIGRATE_DIR, file), 'utf8');
// The manifests as the export leaves them (the run consumes them exactly as read).
const CLASSES = JSON.parse(asExport(committed('column-classes.json')));
// The target key list, export-spelled the same way (engine.js `uniqueKeys`).
const UNIQUE_KEYS = JSON.parse(asExport(committed('unique-keys.json')));
// The file manifest too: a `runMigrate` consumes both (index-options.js `readManifests`).
const FILE_CLASSES = JSON.parse(asExport(committed('file-classes.json')));

const BRAIN = EXPORT_CURRENT.brainDbFile;
const INTEGER_COLUMNS = new Set(['importance', 'access_count', 'embed_failed_count', 'occurred_at_ms', 'extraction_attempts', 'generation']);
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

// One manifest-classified table, with exactly the manifest's columns (so nothing is unclassified) plus
// the PRODUCT's own key shape: `pk` is the PRIMARY KEY column list and `extra` carries a FOREIGN KEY or
// anything else the real DDL has. A fixture without the product's PK is what let the verifier
// defect (a declared PRIMARY KEY turning the set-aside subtraction off) go unnoticed.
function createTable(db, table, { extra = [], without = [], dbFile = BRAIN, pk = [] } = {}) {
  const declared = CLASSES.dbs[dbFile].tables[table];
  const defs = Object.keys(declared)
    .filter((column) => !column.startsWith('$') && !without.includes(column))
    .map((column) => `${qi(column)} ${INTEGER_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}`);
  if (pk.length) defs.push(`PRIMARY KEY (${pk.map(qi).join(', ')})`);
  for (const column of extra) defs.push(column);
  db.exec(`CREATE TABLE ${qi(table)} (${defs.join(', ')})`);
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)} (${columns.map(qi).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map((c) => row[c]));
}

/**
 * A synthetic legacy brain (`<base>/alice/.memda/data/<legacy brain name>`) plus the target home.
 * `seed` fills it; every fixture id is invented.
 */
function fixture(t, seed) {
  const base = tmpDir(t, 'migrate-key-collision-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  const src = path.join(dataDir, LEGACY.brainDbFile);
  const db = new DatabaseSync(src);
  seed(db);
  db.close();
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome, toHome });
  const targetRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  const dst = path.join(targetRoot, 'data', EXPORT_CURRENT.brainDbFile);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  return { base, fromHome, toHome, sourceRoot, dataDir, src, maps, targetRoot, dst };
}

// The two source rows the whole file is about: the SAME `source_id`, two spellings of the same brand
// tag (`memda-coding` / `memda-coding`, which the export's tag map collapses onto one value), and
// different content.
const PLAIN = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = 'ffffffff-1111-2222-3333-444444444444';

function memories(db, rows, { uniqueIndex = false, productPk = true, sourceIds = null } = {}) {
  // The product's own shape: `id TEXT PRIMARY KEY` (packages/agent/brain/schema.js:24-25). A rowid table with a
  // declared PRIMARY KEY still has a rowid, which is the address the set-aside rule uses. `productPk:
  // false` builds the looser shape an older home can carry (no PK at all), which is the only way two
  // rows can share `id` -- see the IDENTICAL test.
  createTable(db, 'memories', { pk: productPk ? ['id'] : [] });
  rows.forEach((row, index) => {
    if (sourceIds) insertRow(db, 'memories', { ...row, source_id: sourceIds[index] });
    else insertRow(db, 'memories', row);
  });
  if (uniqueIndex) db.exec('CREATE UNIQUE INDEX idx_memories_source_unique ON memories(source, source_id) WHERE source_id IS NOT NULL');
}

const tagA = () => `${LEGACY.identityPrefix}coding`; // memda-coding
const tagB = () => asExport(`${LEGACY.identityPrefix}coding`); // the collapse partner, spelled by the export map

function memoryRow(id, source, content) {
  return { id, source, source_id: 'sess-1', memory_type: 'text', content, timestamp: '2026-01-01T00:00:00.000Z' };
}

const planOf = (f, extra = {}) => planDb({
  srcPath: f.src, dbFile: LEGACY.brainDbFile, classes: CLASSES, maps: f.maps,
  stagingDir: path.join(f.base, 'plan-stage'), uniqueKeys: UNIQUE_KEYS, ...extra,
});
const applyOf = (f, extra = {}) => migrateDb({
  srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, maps: f.maps,
  uniqueKeys: UNIQUE_KEYS, ...extra,
});

const countRows = (file, table = 'memories') => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(`SELECT count(*) AS n FROM ${qi(table)}`).get().n; } finally { db.close(); }
};

// The archive path the engine writes: <target>/legacy-archive/collisions/<db file>/<table>.jsonl.
const archiveOf = (f, table = 'memories') => path.join(f.targetRoot, 'legacy-archive', 'collisions', EXPORT_CURRENT.brainDbFile, `${table}.jsonl`);

// The boot's own dedupe, replicated VERBATIM (packages/agent/brain.js:939-949 and :1003-1007). The installer is
// exported WITHOUT the product, so this test cannot require `packages/agent/brain.js`; the SQL below is a copy
// of the two statements the boot runs, character for character, and the tests say what each proves.
const BOOT_DUPLICATE_SELECT = `
    SELECT rowid, id
      FROM memories
     WHERE source_id IS NOT NULL
       AND rowid NOT IN (
         SELECT MIN(rowid)
           FROM memories
          WHERE source_id IS NOT NULL
          GROUP BY source, source_id
       )
  `;
const BOOT_CREATE_INDEX = `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_unique
      ON memories(source, source_id)
      WHERE source_id IS NOT NULL
  `;
// What the boot does when the bare CREATE throws: keep MIN(rowid) per group, delete the rest. The
// DELETE half only needs the ids the SELECT returns (`dedupeMemorySourceRows` short-circuits on an empty
// list), so the SELECT is the whole deletion decision.
const bootWouldDelete = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(BOOT_DUPLICATE_SELECT).all().map((row) => ({ ...row })); } finally { db.close(); }
};
const bootIndexBuilds = (file) => {
  const db = new DatabaseSync(file);
  try { db.exec(BOOT_CREATE_INDEX); return true; } catch { return false; } finally { db.close(); }
};

// The pointer archive a clear writes, beside the set-aside rows' own `<table>.jsonl`.
const pointerArchiveOf = (f, table = 'knowledge') => path.join(f.targetRoot, 'legacy-archive', 'collisions', EXPORT_CURRENT.brainDbFile, `${table}.pointers.jsonl`);

// The shape the whole section is about, seeded from the manifest (so nothing is unclassified):
//   * two memories on ONE `(source, source_id)` tuple and no unique index -- the shape the target
//     build's own first boot shrinks (`the boot dedupe (i)` above): the LOWEST rowid is carried, the other is
//     named `pre_existing_duplicate`;
//   * `k1`, a knowledge row citing ONLY the memory that leaves, so the boot's own delete removes it (the
//     `cascade` rule);
//   * `k2`, a knowledge row that CITES the surviving memory (so it is carried) and points at `k1`
//     through the declared `superseded_by` FK -- the pointer the DELETE orphanates.
function cascadeWithPointer(db, { pointer = 'k1', extraKnowledge = null } = {}) {
  const first = `${PLAIN.slice(0, -1)}1`;
  const second = `${PLAIN.slice(0, -1)}2`;
  memories(db, [
    memoryRow(first, tagA(), 'copy one'),
    memoryRow(second, tagA(), 'copy two'),
  ], { sourceIds: ['sess-1', 'sess-1'] });
  createTable(db, 'knowledge', { pk: ['id'], extra: ['FOREIGN KEY ("superseded_by") REFERENCES "knowledge"("id")'] });
  insertRow(db, 'knowledge', { id: 'k1', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, source_memory_ids: JSON.stringify([second]) });
  insertRow(db, 'knowledge', { id: 'k2', category: 'fact', subject: 's', predicate: 'p', object: 'o', confidence: 0.5, superseded_by: pointer, source_memory_ids: JSON.stringify([first, second]) });
  if (extraKnowledge) insertRow(db, 'knowledge', extraKnowledge);
}

// The independent verifier, told exactly what the run's own plan said (the run's own contract).
const verifyOf = (f, plan) => verifyDb({
  srcPath: f.src, dstPath: f.dst, dbFile: LEGACY.brainDbFile, classes: CLASSES, brand: BRAND,
  fromHome: f.fromHome, toHome: f.toHome,
  setAsideDrops: keyCollision.dropsFor(plan.uniqueKeyCollisions, { dbFile: EXPORT_CURRENT.brainDbFile, targetRoot: f.targetRoot, archiveDir: 'legacy-archive' }),
});

module.exports = {
  // the export-spelled manifests and the brand pair the fixtures are built against
  CLASSES, UNIQUE_KEYS, FILE_CLASSES, EXPORT_CURRENT, BRAND, CURRENT, LEGACY, asExport, BRAIN,
  // fixture builders
  tmpDir, qi, createTable, insertRow, fixture, memories, memoryRow, tagA, tagB, PLAIN, OTHER,
  planOf, applyOf, countRows, archiveOf,
  // the boot-dedupe statements and the pointer-clear helpers
  bootWouldDelete, bootIndexBuilds, pointerArchiveOf, cascadeWithPointer, verifyOf,
};
