'use strict';

// The PRE-EXISTING duplicates the TARGET's first boot would delete, named by the migrator.
//
// Lifted OUT OF key-collision.js, verbatim, when that file reached its 1500-line cap -- the
// index-format.js precedent: one self-contained slice of one feature in its own module, so this rule
// never competes with the collision rule for the file-size budget. Nothing here changed on the way out.
//
// The dependency runs ONE WAY. This module requires key-collision.js for the primitives both halves
// share (`cursorFor` reads a table in the boot's own rowid order, and `enc` / `quoteIdent` / `addressId`
// are the archive half's); key-collision.js does not require this module back, so there is no require
// cycle. What stayed there is the machinery that is not about the SCAN: the plan entry (`planEntry`),
// the address list (`dropsFor`), the archive tree (`writeArchive`) and the delete/apply pass
// (`applySetAside`) -- and, with them, the named kind this scan's groups are stamped with
// (`PRE_EXISTING_KIND`), which is why that label is read from there and not spelled twice.
//
// ---- the rule, in full -----------------------------------------------------------------
//
// The collision scan (key-collision.js `scanKey`) fires only when the brand map MERGED two distinct
// ORIGINAL key tuples. A home whose
// source build never created `idx_memories_source_unique` can ALSO carry rows that already shared one
// `(source, source_id)` tuple -- duplicates no brand spelling created. Today's migrator carries them,
// and the target build's first boot deletes every one of them but the group's `MIN(rowid)`, UNNAMED: no
// archive, no list, no count. `packages/agent/brain.js` `ensureMemorySourceUniqueIndexOnly` runs on every boot;
// with the index absent and `user_version >= 32` the bare `CREATE UNIQUE INDEX` throws and the catch
// calls `dedupeMemorySourceRows` (`:938-957`), which keeps `MIN(rowid)` per `(source, source_id)` with
// `source_id IS NOT NULL` and deletes the rest through `memoryDelete.deleteMemoryRowsSync` plus
// `deleteEmbeddingsForEntitiesSync`. Below `user_version` 32 migration 32 calls
// `ensureMemorySourceUniqueIndex` (`:959`), which dedupes the same way. Either way the boot deletes
// exactly those rows.
//
// The migrator names them. When the TARGET `memories` table lacks that index and holds
// duplicate `(source, source_id)` with `source_id NOT NULL`, the run sets aside EXACTLY the rows the
// boot would delete -- every row but the group's lowest ADDRESS, addressed by the rowids the target
// carries -- under the named kind `pre_existing_duplicate`, archives them byte for byte beside the
// collision set-asides, lists and counts them, and carries their dependants the way the boot's own
// delete does.
//
// WHY THIS PASS SHARES THE COLLISION RULE'S MACHINERY, AND RUNS AFTER ITS SCAN. It shares everything
// with the collision rule: the archive tree (`writeArchive`), the address list (`key-collisions.txt`),
// the dependant walk (`softRefsForRow` / `foreignKeyChildren`), the delete-and-transaction half
// (`applySetAside`), and the plan entry's counts. It must run AFTER the collision scan, because the
// rows that scan sets aside are NOT in the target the boot dedupes: a group can hold two pre-existing
// copies AND a row the map moved onto them, and only the copies the run actually CARRIES can be
// boot-duplicates. The `exclude` set is exactly those rows.
//
// Why the pass is gated on the INDEX and not on "does a duplicate exist": both are equivalent for a
// home this build wrote (the index forbids the shape), but the gate is what the boot itself checks
// (`sqlite_master WHERE name = 'idx_memories_source_unique'`), so a home that already carries the
// index is provably a no-op here. The index is not brand-spelled, so it is the same string in both
// layouts; the SHAPE check beside it keeps a differently-named equivalent from being deduped twice.
// A `memories` table that does not even carry both key columns is the third no-op: no such index can
// exist there, and the boot's own dedupe query fails on that table too, so there is no boot-side
// deletion to name (the caller's guard, mirroring `targetKeysFor`'s "a key this source lacks" rule).
//
// The rows travel with the run the same way a collision's do: `planEntry` puts their addresses in the
// plan's `dropped` (so the run's own verifier subtracts them, `dropsFor`), the archive tree holds them
// byte for byte, and the journal records them per database (`keyDrops`, index.js `runTransformDbsStep`)
// so a verb that verifies the migrated COPY from the journal alone (`--rehearse`) subtracts them too.

const { cursorFor, enc, quoteIdent, addressId } = require('./key-collision');

const DEDUPE_TABLE = 'memories';
const DEDUPE_INDEX = 'idx_memories_source_unique';
const DEDUPE_KEY_COLUMNS = Object.freeze(['source', 'source_id']);

/**
 * Does the table carry the build's `(source, source_id)` UNIQUE index? Checked by NAME (exactly what
 * the boot checks) and, belt and braces, by SHAPE (a unique index whose column list is exactly
 * `(source, source_id)`), so a differently-named equivalent protects the rows the same way. With the
 * index present the duplicate shape cannot exist, so the pass is a no-op.
 */
function memorySourceIndexPresent(db, table = DEDUPE_TABLE, quote = quoteIdent) {
  let indexes;
  try {
    indexes = db.prepare(`PRAGMA index_list(${quote(table)})`).all();
  } catch {
    return false; // HANDLE: no such table here -> no index, and the pass finds no rows either
  }
  for (const index of indexes) {
    if (!index.unique) continue;
    if (index.name === DEDUPE_INDEX) return true;
    let columns;
    try {
      columns = db.prepare(`PRAGMA index_info(${quote(index.name)})`).all();
    } catch {
      continue; // HANDLE: an unreadable index proves nothing about the key
    }
    const names = columns.sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((column) => column.name);
    if (names.length === DEDUPE_KEY_COLUMNS.length && DEDUPE_KEY_COLUMNS.every((column) => names.includes(column))) return true;
  }
  return false;
}

/**
 * The duplicate `(source, source_id)` groups of the TARGET `memories` table, restricted to the rows
 * the run CARRIES (`exclude` holds the addresses an earlier pass already removed -- see the block
 * comment above). Each group's `rows` is address-ascending, so `rows[0]` is the row the boot keeps
 * (`MIN(rowid)`): the boot keeps the lowest rowid, and this module's cursor reads in that order.
 *
 * Two passes, exactly like `scanKey`: the first reads only the key columns and counts rows per
 * REWRITTEN tuple (so a table with no duplicates buffers no rows at all), the second reads a FULL row
 * only for a tuple that collided. A NULL in the key is never a duplicate -- SQLite treats every NULL
 * as different from every other value in a UNIQUE index, which is also why the boot's own scan filters
 * `source_id IS NOT NULL`.
 *
 * @param {{ db: object, table: string, columns: Array<{name: string}>, keyColumns: string[], rewriteOf: (row: object, column: string) => *, wr?: boolean, pkColumns?: string[], exclude?: Set<string>|null }} input
 * @returns {Array<{ tuple: Array<*>, rows: Array<{ address: Array<*>, original: object }> }>}
 */
function scanPreExistingDuplicates({ db, table, columns, keyColumns, rewriteOf, wr = false, pkColumns = [], exclude = null }) {
  const names = columns.map((column) => column.name);
  // A table that does not carry the key columns cannot hold the tuple: no UNIQUE index over them can
  // exist, and the boot's own dedupe query (`GROUP BY source, source_id`) fails there too, so there is
  // no boot-side deletion to name. Reported as no rows rather than a throw (the caller guards too).
  if (keyColumns.some((column) => !names.includes(column))) return [];
  const tupleOf = (row) => keyColumns.map((column) => rewriteOf(row, column));
  const riddled = (tuple) => tuple.some((value) => value === null || value === undefined);
  const counts = new Map(); // rewritten tuple -> row count, among the rows the run CARRIES
  const pass1 = cursorFor(db, table, keyColumns, wr, pkColumns);
  for (let after; ;) {
    const batch = pass1.all(after);
    if (!batch.length) break;
    for (const row of batch) {
      const tuple = tupleOf(row);
      if (riddled(tuple)) continue;
      if (exclude && exclude.has(addressId(pass1.addressOf(row)))) continue;
      const id = JSON.stringify(tuple.map(enc));
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    after = pass1.addressOf(batch[batch.length - 1]);
  }
  const duplicates = new Set([...counts].filter(([, n]) => n > 1).map(([id]) => id));
  if (!duplicates.size) return [];
  const groups = new Map();
  const pass2 = cursorFor(db, table, names, wr, pkColumns);
  for (let after; ;) {
    const batch = pass2.all(after);
    if (!batch.length) break;
    for (const row of batch) {
      const tuple = tupleOf(row);
      if (riddled(tuple)) continue;
      const id = JSON.stringify(tuple.map(enc));
      if (!duplicates.has(id)) continue;
      const address = pass2.addressOf(row);
      if (exclude && exclude.has(addressId(address))) continue;
      if (!groups.has(id)) groups.set(id, { tuple, rows: [] });
      const original = {};
      for (const name of names) original[name] = row[name];
      groups.get(id).rows.push({ address, original });
    }
    after = pass2.addressOf(batch[batch.length - 1]);
  }
  // A group of ONE is not a duplicate: pass 2 can only see the rows that are still carried, and a row
  // removed between the two passes is reported as no duplicate rather than as data to move aside.
  return [...groups.values()].filter((group) => group.rows.length > 1);
}

/**
 * The `knowledge` rows the boot's own delete would REMOVE for `goneIds` (mirrors
 * `packages/agent/brain/memory-delete.js` `detachKnowledgeEvidence`, which the boot's
 * `dedupeMemorySourceRows` calls through `deleteMemoryRowsSync`): a row is deleted when EVERY id in
 * its `source_memory_ids` array is gone and it carries no `evidence_purged` marker. A row that still
 * cites a surviving memory is KEPT -- the boot only strips the gone ids from it -- which is why this is
 * a different rule from the `mention` declaration (`SOFT_REFERENCES`): a mention is kept, a cascade row
 * is a row the boot deletes. The row is returned with every column, so it can be archived byte for
 * byte.
 */
function knowledgeRowsDeleted({ db, goneIds, quote = quoteIdent }) {
  const gone = new Set([...goneIds].map(String));
  if (!gone.size) return [];
  let rows;
  try {
    rows = db.prepare(`SELECT rowid AS __rid, * FROM ${quote('knowledge')}`).all();
  } catch {
    return []; // HANDLE: a home without `knowledge` has nothing to cascade
  }
  const out = [];
  for (const row of rows) {
    let ids;
    try {
      ids = JSON.parse(row.source_memory_ids);
    } catch {
      continue; // expected: an unparseable array is left to utils/repair.js, exactly as the boot leaves it
    }
    if (!Array.isArray(ids) || !ids.length) continue;
    if (!ids.every((entry) => gone.has(String(entry)))) continue;
    let purged = false;
    try {
      purged = !!JSON.parse(row.metadata_json || '{}')?.evidence_purged;
    } catch { /* expected: unparseable metadata_json carries no evidence_purged marker */ }
    if (purged) continue;
    const original = {};
    for (const column of Object.keys(row)) if (column !== '__rid') original[column] = row[column];
    out.push({ address: [row.__rid], original });
  }
  return out;
}

/**
 * The `id` values the target still HOLDS after this run's removals, in the run's own REWRITTEN frame: one
 * `rowid, id` scan of the source copy, skipping every row this run removes (`removed`), each surviving id
 * put through the same cell map the run applies to that column. This is what answers the boot's own
 * question for a knowledge row -- "is any row still here under this id" -- so an id a CARRIED row also
 * holds is never treated as gone. (The boot deletes a memory row by ID, so only ids matter here, never
 * rowids.) A table with no `id` column yields null: nothing to subtract.
 *
 * @returns {Set<string>|null}
 */
function carriedMemoryIds({ db, table, columns, rewriteOf, removed = null, idColumn = 'id' }) {
  const names = columns.map((column) => column.name);
  if (!names.includes(idColumn)) return null;
  const out = new Set();
  const cursor = cursorFor(db, table, [idColumn], false, []);
  for (let after; ;) {
    const batch = cursor.all(after);
    if (!batch.length) break;
    for (const row of batch) {
      const address = cursor.addressOf(row);
      if (removed && removed.has(addressId(address))) continue;
      const value = rewriteOf(row, idColumn);
      if (value === null || value === undefined || value === '') continue; // the boot's own `.filter(Boolean)`
      out.add(String(value));
    }
    after = cursor.addressOf(batch[batch.length - 1]);
  }
  return out;
}

/** An FTS5 virtual table's `content=` reference, or null when it is contentless (engine.js's own rule). */
function ftsContentTable(sql) {
  const match = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)")/i.exec(sql || '');
  if (!match) return null;
  return match[1] !== undefined ? match[1] : match[2];
}

/**
 * The DERIVED index tables whose rows the boot's FTS maintenance removes for the set-aside ids. They
 * are not archived: an external-content FTS5 shadow is an index over its content table, rebuilt by the
 * migrator (engine.js `rebuildDerived`) and maintained by the product's own triggers, so its rows are
 * re-derived rather than carried. Reported by name with the number of affected rows, so a reviewer can
 * see the row count the boot's own maintenance moves is accounted for and not silently dropped.
 */
function derivedFtsTables({ db, table = DEDUPE_TABLE, rowids, quote = quoteIdent }) {
  const out = [];
  if (!Array.isArray(rowids) || !rowids.length) return out;
  let masters;
  try {
    masters = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
  } catch {
    return out; // HANDLE: an unreadable catalog proves nothing about the derived tables
  }
  const marks = rowids.map(() => '?').join(',');
  for (const master of masters) {
    if (!/\bfts5\b/i.test(master.sql || '')) continue;
    if (ftsContentTable(master.sql) !== table) continue;
    let rows = rowids.length;
    try {
      rows = Number(db.prepare(`SELECT count(*) AS n FROM ${quote(master.name)} WHERE rowid IN (${marks})`).get(...rowids).n);
    } catch { /* expected: a virtual table SQLite cannot count keeps the address count, which is the upper bound */ }
    out.push({ table: master.name, rows, content: table, reason: 'external-content FTS index over `memories`: rebuilt by the migrator (engine.js rebuildDerived) and maintained by the product\'s own triggers' });
  }
  return out;
}

module.exports = {
  DEDUPE_INDEX,
  DEDUPE_KEY_COLUMNS,
  DEDUPE_TABLE,
  carriedMemoryIds,
  derivedFtsTables,
  knowledgeRowsDeleted,
  memorySourceIndexPresent,
  scanPreExistingDuplicates,
};
