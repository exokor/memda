'use strict';

// PLAN-TIME UNIQUE-KEY COLLISIONS.
//
// WHY. Several column classes are re-written by a many-to-one map: `tag` (twelve legacy spellings of
// the brand collapse onto three), `identity`, `slug-prefix`, `slug-label` and `path` (see maps.js and
// packages/installer/tests/migrate-maps.test.js). Two SOURCE rows that differ only in a brand spelling can
// therefore land on ONE key of the TARGET build's schema. Today the `kv-key` class is the only one the
// PLAN reaches (engine.js's kv scan + kv-collision.js); every other key is discovered by the rewrite
// itself, mid-apply, as a `UNIQUE constraint failed` refusal — after earlier databases have already
// been renamed into place. Worse, when the SOURCE's build never created the index (an older brain
// without `idx_memories_source_unique`), the rewrite SUCCEEDS and the target build's first boot
// silently deletes one of the two rows (packages/agent/brain.js `dedupeMemorySourceRows`). The rule is no
// data loss, so the plan has to know before the first write.
//
// THE KEY SET IS THE TARGET'S, NEVER THE SOURCE'S. packages/installer/lib/migrate/unique-keys.json is a
// generated list of this build's UNIQUE indexes and PRIMARY KEYs (generator:
// packages/installer/bin/migrate-unique-keys.js). Reading the keys out of the SOURCE would miss exactly the
// no-index case above, and would invent keys a legacy source had and this build does not — a scan on
// such a key would set a live row aside for a collision the target never has. So: a table/key pair
// absent from the list is never scanned.
//
// WHAT IS IN SCOPE. Only rows the BRAND MAP moved ONTO EACH OTHER: a colliding group is one whose rows
// hold MORE THAN ONE distinct ORIGINAL key tuple, so the rewrite is what merged them. Testing "any key
// value CHANGED under the rewrite" instead is not enough and loses data: a set that ALREADY shared one
// key tuple before the rewrite (a pre-existing duplicate the source build admitted, e.g. six memories
// with one `(source, source_id)`) has every row's key re-spelled by a non-identity map, so it would be
// classified and set aside -- archived and deleted -- even though the map never merged anything. Such a
// set is left exactly as today's migrator leaves it: the target build's own dedupe
// (`dedupeMemorySourceRows`) is what owns it, and this scan must not change a home the rewrite did not
// touch. A NULL in the key is never a collision either: SQLite treats every NULL as different from
// every other value in a UNIQUE index, so two such rows are not one key.
//
// THE RULE, per colliding group (rows whose REWRITTEN key tuple is equal, after the run's own maps, and
// which hold more than one ORIGINAL tuple). The KEPT row is the group's lowest-rowid row. A LOSER whose
// ORIGINAL key tuple equals the KEPT row's ORIGINAL tuple already carried that key before the rewrite:
// it is a pre-existing duplicate the map did not create, so it is LEFT ALONE (carried, never archived,
// never deleted), exactly as today's migrator leaves it. Only a loser whose ORIGINAL tuple DIFFERS is a
// row the map MOVED onto the kept row's key, and only those losers are classified below:
//   * IDENTICAL — every non-key column is byte-equal after the rewrite: the rows are one record under
//     two spellings. Keep the lowest-rowid row, drop the rest, count them `identical`. Nothing is
//     archived: the bytes are already the kept row's.
//   * CLOCK — `brain_vv.origin_instance_id` / `brain_member_vv` (the per-origin clocks): REFUSE, by
//     name, at plan time, before any write. Rewriting one peer's origin onto another's would silently
//     fuse two peers' version vectors, and no automated pick can be right.
//   * OTHERWISE — keep the lowest-rowid row active (the product's own dedupe winner) and SET ASIDE
//     every other MOVED row of the group byte for byte, as a full row with every column's ORIGINAL
//     (pre-rewrite) value, rowid included. They are written to
//     `<target>/legacy-archive/collisions/<db file>/<table>.jsonl` (dir 0700, file 0600) and their
//     addresses are listed in `<staging>/key-collisions.txt` (0600, the writeClashList shape). The rows
//     are then NOT carried into the target (the target copy is the source, so they are deleted).
//
// OUTPUT NEVER CARRIES A VALUE. The report prints counts and names only. The archive is the one place a
// row's values go, and it is a 0600 file under the target.
//
// THE OWNER-READABLE LINE: one line per colliding table,
// `  <db>.<table>: N kept, M set aside (identical: K)`, where N is the rows the table CARRIES into the
// target (its own row count less the rows that left it). Children dragged along by a parent's set-aside
// row are counted on their own table's line. The always-printed summary line stays.
//
// WHAT THE FOREIGN KEY GRAPH DOES NOT SEE: a memory is referenced by tables
// with no `REFERENCES` clause at all -- the product's own `deleteMemory` has to delete `memory_index`
// rows by hand ("memory_index has no FK to memories so it must be cleaned explicitly") -- so the rule
// carries its own declared SOFT-REFERENCE table (SOFT_REFERENCES), checked against the product's
// schemas by a drift test (packages/installer/tests/migrate-column-classes.test.js). A `kind: 'row'` reference is
// a DEPENDENT row: set aside (archived under ITS OWN database's file name) and deleted with its parent.
// A `kind: 'mention'` reference only NAMES the memory (a JSON array of provenance ids, an ingest
// pointer): the row is kept, counted `mentions=<n>` and listed. A declared reference in ANOTHER database
// is resolved by `applyCrossDbSoftRefs`, which the run calls once every target database exists.
//
// The module owns no brand literal and requires no migrator module (the kv-collision.js precedent), so
// verify.js can read its result as DATA and re-derive the expectation itself.

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// The legacy-archive WRITER (`<target>/<archive dir>/collisions/<db file>/<table>.jsonl` beside
// `<table>.pointers.jsonl`) lives in collision-archive.js, split out because this file sits at its own
// file-size cap. The ARCHIVE directory's own name is still never spelled here: it belongs to files.js
// (the one module allowed to name it), and the caller hands it over.
const { COLLISIONS_DIR_NAME, archivePathFor, writeArchive, pointersByTable, writePointers } = require('./collision-archive');

// The per-origin clocks (`brain_sync`'s peer identity): a key holding `origin_instance_id` is a peer's
// version vector, never a record identity, so two rows that collapse onto one origin are two PEERS.
// Matched on the table name (brand-free) plus the key column, never on a db-file spelling.
const CLOCK_TABLES = Object.freeze(['brain_vv', 'brain_member_vv']);
const CLOCK_COLUMN = 'origin_instance_id';

// The one DECLARED self-reference a set-aside row's DELETE can orphan: `knowledge.superseded_by` points
// at the row's own successor (`packages/agent/brain/schema.js`), and the boot clears every such pointer in the
// same breath as its DELETE (`packages/agent/brain/memory-delete.js` `detachKnowledgeEvidence`). A row that
// leaves therefore takes its pointers with it; the run does the same, and NAMES every one it cleared
// (`clearedPointers`), so the reference is archived and the verifier expects NULL for exactly those
// cells. Column name only -- a brand-free name this module is allowed to spell.
const SUPERSEDED_BY = 'superseded_by';

// How deep the FK walk follows a child's own children. The cycle guard (a visited (table, rowid) set) is
// what really bounds it; this is the belt to that braces, so a schema with a pathological self-reference
// chain cannot turn one set-aside row into an unbounded walk.
const FK_MAX_DEPTH = 8;

// ---------------------------------------------------------------------------------------------
// The declared SOFT-REFERENCE table: columns that hold a memory id WITHOUT a FOREIGN KEY
// ---------------------------------------------------------------------------------------------
//
// `PRAGMA foreign_key_list` only finds a declared `REFERENCES`; many brain references to a memory are
// UNDECLARED, and the product's own code cleans them up by hand. The list below is therefore the rule's
// own, and it is CHECKED against the product rather than trusted: the drift test
// (packages/installer/tests/migrate-column-classes.test.js) re-derives every memory-id column of a fresh schema
// of this build (`packages/installer/bin/migrate-unique-keys.js` -> unique-keys.json `memoryRefColumns`) and
// fails when the product carries one this list does not name.
//
// Each entry: the PARENT table it belongs to and the parent column that names the memory (`parentId`),
// the table/column that holds the reference, the DATABASE it lives in (`db: null` = the memory's own
// database; a db FILE name = a cross-database reference, resolved once every target database exists),
// the KIND of reference, and the READER that proves it (so a reviewer can check the claim):
//
//   * `kind: 'row'` -- a DEPENDENT row: it exists only because the memory does, so it is set aside with
//     its parent and deleted from the target, archived under ITS OWN database's file name.
//   * `kind: 'mention'` -- the value NAMES the memory but the row is not a dependent record (a JSON
//     array of provenance ids, a pointer an ingest stored): the row is KEPT, counted `mentions=<n>` and
//     listed, never archived -- archiving it would destroy a record the product keeps.
//   * `kind: 'none'` -- the column the MECHANICAL enumeration finds (`packages/installer/bin/migrate-unique-keys.js`
//     `memoryRefColumnsOf`) but that holds something else: a session event, CTM's own sync entity. Declared
//     with the reader that proves it, so the drift test can see the enumeration was read and not skipped.
//
// `filter` narrows a table whose identity column carries more than one entity type (`embedding_map.
// entity_id` is a memory id only when `entity_type = 'memory'`). `columnPattern` is a brand-free regular
// expression over the column NAME, for the one column that spells the brand: this module owns no brand
// literal (brand.js is the one source of those), and a pattern keeps working in the OSS export, which
// renames the brand in the product AND here.
const SOFT_REFERENCE_READERS = Object.freeze({
  memoryIndex: 'packages/agent/brain.js:3510 insertMemoryIndex (DELETE + INSERT by memory_id) and :3543 getMemoryIndex; packages/agent/brain/memory-delete.js:82 -- its own comment: "memory_index has no FK to memories so it must be cleaned explicitly"',
  embeddingMap: 'packages/ctm/db/parts/12-run-migrations.js:863 CREATE TABLE embedding_map(rowid, entity_id, entity_type, model, UNIQUE(entity_id, model)) -- the CTM mirror of the brain\'s vector map (packages/shared/storage/pg-backend.js:6433 "The SQLite side keeps embedding_map(rowid,entity_id,entity_type,model)" and :6536 storeEmbedding forwards the BRAIN\'s rowid/entity_id/entity_type), so its entity ids are memory ids when entity_type = \'memory\'; it is the SECOND database\'s copy of the brain\'s embedding rows',
  embeddingRefs: 'packages/agent/embeddings/vector-store.js:181 (PRIMARY KEY entity_type, entity_id, model_key); packages/agent/brain/embedding-candidates.js listEmbedCandidates: r.entity_type = \'memory\' AND r.entity_id = m.id',
  embeddingWaits: 'packages/agent/brain/embedding-candidates.js listEmbedWaits (WHERE entity_type = ? AND model_key = ? AND entity_id IN ...) called with the memory ids listEmbedCandidates just read (m.id) via _tableFor("memory") -> memories; the table is the local-only deferral ledger (packages/agent/embeddings/backfill-embed-v2.js:24-41)',
  rowClock: 'packages/agent/brain/brain-sync-v2-schema.js:112 capture trigger VALUES(\'memories\', new.id / old.id); read back by packages/agent/brain/embedding-candidates.js readLegacyVector (brc.row_id = em.entity_id)',
  syncConflict: 'packages/agent/brain/brain-sync-v2.js:637 INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail) -- the same (table_name, row_id) pair as the clock it mirrors, so row_id is a memory id under table_name = \'memories\'',
  knowledgeSources: 'packages/agent/brain/memory-delete.js:25-52 (the id is filtered OUT of the array in place; the knowledge row stays); packages/agent/brain/brain-join.js:576; packages/agent/brain/agent-memory-audit.js:299',
  feedbackPointer: 'packages/ctm/lib/feedback-store/parts/01-functions.js:763 markMemdaResult stores the id and its status; no reader joins it to a memory and the product never deletes the feedback row with the memory (the feedback item is the memory\'s SOURCE, the memory is its dependent), so it is a KEPT cross-database reference: counted and listed, never archived',
  // The three columns the MECHANICAL enumeration finds (a `*_id` beside an `entity_type`) that are NOT
  // memory references. They are declared so the drift test can see the enumeration was read, not skipped.
  conversationEvents: 'packages/agent/conversation/prompt-purge.js:669/:674 delete conversation_events WHERE entity_type=\'attempt\' / \'turn\': every writer keys an EVENT of a session, and the table\'s own FK is to conversation_sessions(id) (packages/agent/brain/schema.js:845)',
  ctmSyncOutbox: 'packages/ctm/db/parts/06-current-hosted.js:299 CREATE TABLE sync_outbox(entity_type, entity_id, ...) with :953 entity_type = \'ctm_session\' and :990 folder/prompt/task; lib/sync-transcript-file.js:140 entityType = \'transcript_file\'. CTM\'s own entities: no CTM database carries a `memories` table at all (the brain\'s is the only one), and no reader joins this column to one',
  ctmSyncedEntities: 'packages/ctm/db/parts/06-current-hosted.js:462-476 CREATE TABLE synced_entities(entity_type, entity_id, origin_instance_id, ...) -- the sync id map for the same CTM entity types as sync_outbox (lib/instance-id-ownership-manifest.js:169), never a memory',
});

// The one memory-id column that spells the brand (`<brand>_memory_id`). Brand-free on purpose: see the
// block comment above.
const MEMORY_ID_COLUMN_PATTERN = '(?:^|_)memory_id$';

// The MEMORY-ID COLUMN PATTERN the drift test's own enumeration uses (`packages/installer/bin/migrate-unique-keys.js`
// `memoryRefColumnsOf`): a name, or one of the two entity-keyed shapes. Declared here as DATA so the test
// can assert the two sides agree without a second copy of the rule.
const MEMORY_REF_ENUMERATOR = Object.freeze({
  namePattern: '(?:^|_)memory_ids?$',
  entityKey: Object.freeze({ id: 'entity_id', type: 'entity_type' }),
  rowKey: Object.freeze({ id: 'row_id', type: 'table_name' }),
});

const SOFT_REFERENCES = Object.freeze([
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'memory_index', column: 'memory_id', kind: 'row',
    reader: SOFT_REFERENCE_READERS.memoryIndex,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'embedding_refs', column: 'entity_id', kind: 'row',
    filter: Object.freeze({ column: 'entity_type', value: 'memory' }),
    reader: SOFT_REFERENCE_READERS.embeddingRefs,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'embedding_waits', column: 'entity_id', kind: 'row',
    filter: Object.freeze({ column: 'entity_type', value: 'memory' }),
    reader: SOFT_REFERENCE_READERS.embeddingWaits,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'brain_row_clock', column: 'row_id', kind: 'row',
    filter: Object.freeze({ column: 'table_name', value: 'memories' }),
    reader: SOFT_REFERENCE_READERS.rowClock,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'brain_sync_conflicts', column: 'row_id', kind: 'row',
    filter: Object.freeze({ column: 'table_name', value: 'memories' }),
    reader: SOFT_REFERENCE_READERS.syncConflict,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'knowledge', column: 'source_memory_ids', kind: 'mention', json: true,
    reader: SOFT_REFERENCE_READERS.knowledgeSources,
  }),
  // The vector map lives in TWO databases: the brain's own (a legacy home's, which a fresh schema of this
  // build no longer creates -- column-classes.json still PLANS the table, so its rows are read here) and
  // CTM's mirror, which is the one CROSS-DATABASE child: its row is archived under THAT database's file
  // name, by `applyCrossDbSoftRefs`.
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'embedding_map', column: 'entity_id', kind: 'row',
    filter: Object.freeze({ column: 'entity_type', value: 'memory' }),
    reader: SOFT_REFERENCE_READERS.embeddingMap,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: 'task-manager.db', table: 'embedding_map', column: 'entity_id', kind: 'row',
    filter: Object.freeze({ column: 'entity_type', value: 'memory' }),
    reader: SOFT_REFERENCE_READERS.embeddingMap,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: 'task-manager.db', table: 'feedback_items', columnPattern: MEMORY_ID_COLUMN_PATTERN, kind: 'mention',
    reader: SOFT_REFERENCE_READERS.feedbackPointer,
  }),
  // Enumerated and DECLARED NOT A MEMORY REFERENCE (see the readers): the drift test needs them named so
  // a new `*_id beside entity_type` column cannot hide behind them.
  Object.freeze({
    parent: 'memories', parentId: 'id', db: null, table: 'conversation_events', column: 'entity_id', kind: 'none',
    reader: SOFT_REFERENCE_READERS.conversationEvents,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: 'core.db', table: 'sync_outbox', column: 'entity_id', kind: 'none',
    reader: SOFT_REFERENCE_READERS.ctmSyncOutbox,
  }),
  Object.freeze({
    parent: 'memories', parentId: 'id', db: 'core.db', table: 'synced_entities', column: 'entity_id', kind: 'none',
    reader: SOFT_REFERENCE_READERS.ctmSyncedEntities,
  }),
]);

// The resolution text the refusal carries: what the operator can actually do.
const CLOCK_RESOLUTION = 'these are two peers\' clocks, and fusing them would falsify both peers\' '
  + 'version vectors; boot the legacy build once so it settles its own identity, then rerun -- the '
  + 'migrator never reconciles two peers by itself';

/** The row bytes for a comparison: SQL NULL and `''` are different values, like engine.js `enc`. */
const enc = (value) => (value === null || value === undefined ? '\u0000null' : String(value));

/** One row's ORIGINAL (pre-rewrite) key tuple, as a map key that cannot be confused with another. */
const originalTupleId = (original, keyColumns) => JSON.stringify(keyColumns.map((column) => enc(original[column])));

/** Is this key a per-origin clock (see CLOCK_TABLES)? `table` is the CURRENT table name. */
function isClockKey(table, keyColumns) {
  return CLOCK_TABLES.includes(table) && keyColumns.includes(CLOCK_COLUMN);
}

/**
 * The TARGET keys of one source table, translated to the source's own column names.
 *
 * @param {{ uniqueKeys: object, dbFile: string, mapName: (name: string) => string, table: string, columns: Array<{name: string}>, isRewritten: (column: string) => boolean }} input
 * @returns {Array<{ key: string, columns: string[] }>} one entry per key that (a) this build has,
 *   (b) the source table carries, and (c) holds at least one column this run rewrites. `key` is the
 *   key's CURRENT spelling (what the report names); `columns` are the SOURCE column names to read.
 */
function targetKeysFor({ uniqueKeys, dbFile, mapName, table, columns, isRewritten }) {
  const dbs = uniqueKeys && uniqueKeys.dbs ? uniqueKeys.dbs : {};
  const entry = dbs[mapName(dbFile)];
  if (!entry) return [];
  const keys = (entry.tables || {})[mapName(table)];
  if (!Array.isArray(keys) || !keys.length) return [];
  const sourceOf = new Map(columns.map((column) => [mapName(column.name), column.name]));
  const out = [];
  for (const key of keys) {
    if (!(key || []).length) continue;
    const translated = key.map((name) => sourceOf.get(name));
    // A key column this source lacks (an older table): the key does not exist here, so it cannot
    // collide here. Reported by omission, never guessed at.
    if (translated.some((name) => name === undefined)) continue;
    if (!translated.some((name) => isRewritten(name))) continue; // no rewritten column: the rewrite cannot move it
    out.push({ key: key.join(', '), columns: translated });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The declared soft references (SOFT_REFERENCES), resolved against one database
// ---------------------------------------------------------------------------------------------

/** The declared references whose PARENT is `table`. */
function softRefsFor(table, refs = SOFT_REFERENCES) {
  return refs.filter((ref) => ref.parent === table);
}

/** One table's column names, or [] for a table this connection cannot describe. */
function columnsOf(db, table, quote = quoteIdent) {
  try {
    return db.prepare(`PRAGMA table_info(${quote(table)})`).all().map((column) => column.name);
  } catch {
    return []; // HANDLE: an undescribable table has no column this module can name
  }
}

/** One table's declared PRIMARY KEY column names, in declaration order ([] when it has none). */
function pkNames(db, table, quote = quoteIdent) {
  try {
    return db
      .prepare(`PRAGMA table_info(${quote(table)})`)
      .all()
      .filter((column) => Number(column.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((column) => column.name);
  } catch {
    return []; // HANDLE: an undescribable table declares no key this module can name
  }
}

/**
 * The `superseded_by` pointers the set-aside DELETEs orphanate, as DATA -- the PLAN-side half of the
 * apply's own clear (a row that leaves takes every pointer that named it with it, exactly as the boot
 * does). One entry per CARRIED row whose pointer names a row in `doomed`:
 * `{ table, column, original, rowid, pk }` -- the ORIGINAL pointer value (what the archive keeps, so the
 * reference is never lost), the row's own address, and its declared primary key (null when the table
 * declares none). A row that leaves too needs no clear, so it is skipped here.
 *
 * Computed from the SOURCE, which is the state the apply's own UPDATE reads, so the plan, the archive,
 * the count line, the operator list, the journal and the verifier all read ONE list: `dropsFor` hands it
 * to the verifier (which expects NULL for exactly these cells) and `applySetAside` executes it.
 *
 * @param {{ db: object, doomed: Map<string, Array<{address: Array<*>, original: object}>>, quote?: Function }} input
 * @returns {Array<{ table: string, column: string, original: *, rowid: number|null, pk: Array<*>|null }>}
 */
function clearedPointers({ db, doomed, quote = quoteIdent }) {
  const out = [];
  for (const [table, rows] of doomed) {
    if (!columnsOf(db, table, quote).includes(SUPERSEDED_BY)) continue; // HANDLE: a table without the pointer has nothing to clear
    // The ids the DELETE removes -- the values a successor points at. Read off the plan's own rows
    // (`original` is the SOURCE row), the same values the apply reads out of the rows about to go.
    const ids = new Set();
    const gone = new Set();
    for (const row of rows) {
      if (row.address.length === 1 && typeof row.address[0] === 'number') gone.add(row.address[0]);
      const id = row.original ? row.original.id : null;
      if (id !== null && id !== undefined) ids.add(id);
    }
    if (!ids.size) continue;
    const pk = pkNames(db, table, quote);
    const values = [...ids];
    for (let i = 0; i < values.length; i += 250) {
      const batch = values.slice(i, i + 250);
      let found;
      try {
        found = db
          .prepare(`SELECT rowid AS __rid${pk.length ? `, ${pk.map(quote).join(', ')}` : ''}, ${quote(SUPERSEDED_BY)} AS __ptr FROM ${quote(table)} WHERE ${quote(SUPERSEDED_BY)} IN (${batch.map(() => '?').join(',')})`)
          .all(...batch);
      } catch {
        continue; // HANDLE: a WITHOUT ROWID table has no rowid to address; its rows are left to foreign_key_check
      }
      for (const hit of found) {
        if (gone.has(hit.__rid)) continue; // the row leaves too: its own DELETE takes the pointer with it
        out.push({
          table,
          column: SUPERSEDED_BY,
          original: hit.__ptr,
          rowid: hit.__rid,
          pk: pk.length ? pk.map((column) => hit[column]) : null,
        });
      }
    }
  }
  return out;
}

/** The column of `entry`'s table: its literal `column`, or the first column matching `columnPattern`. */
function softRefColumn(db, entry, quote = quoteIdent) {
  if (entry.column) return entry.column;
  if (!entry.columnPattern) return null;
  const re = new RegExp(entry.columnPattern);
  const names = db.prepare(`PRAGMA table_info(${quote(entry.table)})`).all().map((column) => column.name);
  return names.find((name) => re.test(name)) || null;
}

/** Does one column value name `id`? A JSON array (a provenance list) is parsed, never pattern-matched. */
function valueMentions(value, id, json = false) {
  if (value === null || value === undefined) return false;
  if (!json) return String(value) === String(id);
  let parsed;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    return false; // HANDLE: an unparsable provenance array cites no memory (the product's own rule)
  }
  return Array.isArray(parsed) && parsed.some((entry) => String(entry) === String(id));
}

/** The `SELECT rowid AS __rid, *` rows of one soft reference in the database `db` is open on. */
function softRefRowsIn(db, { table, column, id, filter }, quote = quoteIdent) {
  const where = [`${quote(column)} = ?`];
  const values = [id];
  if (filter) { where.push(`${quote(filter.column)} = ?`); values.push(filter.value); }
  let found;
  try {
    found = db.prepare(`SELECT rowid AS __rid, * FROM ${quote(table)} WHERE ${where.join(' AND ')}`).all(...values);
  } catch {
    return null; // HANDLE: no such table here (or a WITHOUT ROWID child, which has no rowid): the run's own foreign_key_check is the verdict
  }
  return found.map((row) => {
    const original = {};
    for (const name of Object.keys(row)) if (name !== '__rid') original[name] = row[name];
    return { address: [row.__rid], original };
  });
}

/**
 * The DEPENDENT rows (`kind: 'row'`) a set-aside parent row drags along in the SAME database: one entry
 * per declared reference that found something, `{ table, column, kind: 'soft', reader, rows }`.
 *
 * @param {{ db: object, table: string, id: *, refs?: Array<object>, quote?: Function }} input
 */
function softRefRows({ db, table, id, refs = SOFT_REFERENCES, quote = quoteIdent }) {
  const out = [];
  for (const entry of softRefsFor(table, refs)) {
    if (entry.kind !== 'row' || entry.db) continue; // a cross-database reference is resolved by applyCrossDbSoftRefs
    const column = softRefColumn(db, entry, quote);
    if (!column) continue;
    const rows = softRefRowsIn(db, { table: entry.table, column, id, filter: entry.filter }, quote);
    if (!rows || !rows.length) continue;
    out.push({ table: entry.table, column, kind: 'soft', reader: entry.reader, rows });
  }
  return out;
}

/**
 * The rows of the SAME database that MENTION a set-aside id (`kind: 'mention'`): the rows are kept, so
 * the rule only reports them -- `{ table, column, kind: 'mention', count, addresses, reader }`.
 */
function softRefMentions({ db, table, id, refs = SOFT_REFERENCES, quote = quoteIdent }) {
  const out = [];
  for (const entry of softRefsFor(table, refs)) {
    if (entry.kind !== 'mention' || entry.db) continue;
    const column = softRefColumn(db, entry, quote);
    if (!column) continue;
    let found;
    try {
      found = db.prepare(`SELECT rowid AS __rid, ${quote(column)} AS __val FROM ${quote(entry.table)} WHERE ${quote(column)} IS NOT NULL`).all();
    } catch {
      continue; // HANDLE: a table this home does not carry proves nothing about the memory
    }
    const addresses = found.filter((row) => valueMentions(row.__val, id, entry.json)).map((row) => [row.__rid]);
    if (!addresses.length) continue;
    out.push({ table: entry.table, column, kind: 'mention', count: addresses.length, addresses, reader: entry.reader });
  }
  return out;
}

/**
 * The declared CROSS-DATABASE references (`db` names another database) a set-aside parent row leaves. A
 * `kind: 'none'` declaration is ENUMERATED ONLY -- the column holds an id that is not a memory id (the
 * drift test names it so a new column cannot hide behind it), and its rows are never moved.
 */
function softRefCrossDb({ table, id, refs = SOFT_REFERENCES }) {
  return softRefsFor(table, refs).filter((entry) => entry.db && entry.kind !== 'none').map((entry) => ({
    from: table, fromDb: null, db: entry.db, table: entry.table, column: entry.column || null,
    columnPattern: entry.columnPattern || null, kind: entry.kind, json: !!entry.json,
    filter: entry.filter || null, id, reader: entry.reader,
  }));
}

/**
 * EVERYTHING one set-aside SOURCE row drags along or is named by, in one call, so the engine's scan loop
 * stays a loop: the dependent rows of this database (`children`, soft references), the rows that only
 * MENTION it (`mentions`, kept), and the references resolved once every target database exists
 * (`crossDb`). The id compared is the row's ORIGINAL value -- the archive is about pre-rewrite bytes.
 *
 * @param {{ db: object, table: string, row: object, refs?: Array<object>, quote?: Function }} input
 *   `table` is the row's CURRENT (post-brand-map) table name; `row` is its ORIGINAL column values.
 */
function softRefsForRow({ db, table, row, refs = SOFT_REFERENCES, quote = quoteIdent }) {
  const children = [];
  const mentions = [];
  const crossDb = [];
  for (const parentId of new Set(softRefsFor(table, refs).map((ref) => ref.parentId))) {
    const id = row[parentId];
    if (id === null || id === undefined) continue; // a parent with no id names nothing
    children.push(...softRefRows({ db, table, id, refs, quote }));
    mentions.push(...softRefMentions({ db, table, id, refs, quote }));
    crossDb.push(...softRefCrossDb({ table, id, refs }));
  }
  return { children, mentions, crossDb };
}

// ---------------------------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------------------------
const BATCH = 5000;
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

// A cursor over one table: rowid order, or primary-key order for a WITHOUT ROWID table (the engine's
// own rule, re-implemented here so this module never requires engine.js).
function cursorFor(db, table, selectColumns, wr, pkColumns) {
  const select = selectColumns.map(quoteIdent).join(', ');
  if (wr) {
    const order = pkColumns.map(quoteIdent).join(', ');
    const keyed = pkColumns.map(() => '?').join(', ');
    const read = [...new Set([...pkColumns, ...selectColumns])].map(quoteIdent).join(', ');
    const first = db.prepare(`SELECT ${read} FROM ${quoteIdent(table)} ORDER BY ${order} LIMIT ${BATCH}`);
    const later = db.prepare(`SELECT ${read} FROM ${quoteIdent(table)} WHERE (${order}) > (${keyed}) ORDER BY ${order} LIMIT ${BATCH}`);
    return { all: (after) => (after === undefined ? first.all() : later.all(...after)), addressOf: (row) => pkColumns.map((c) => row[c]) };
  }
  const first = db.prepare(`SELECT rowid AS __rid, ${select} FROM ${quoteIdent(table)} ORDER BY rowid LIMIT ${BATCH}`);
  const later = db.prepare(`SELECT rowid AS __rid, ${select} FROM ${quoteIdent(table)} WHERE rowid > ? ORDER BY rowid LIMIT ${BATCH}`);
  return { all: (after) => (after === undefined ? first.all() : later.all(...after)), addressOf: (row) => [row.__rid] };
}

/**
 * Every colliding group of one table: rows whose REWRITTEN key tuple is equal.
 *
 * Two passes. The first reads only the key columns and keeps one tuple string per distinct tuple (the
 * `kvSeen` cost in engine.js); the second re-reads the table's key columns and reads a FULL row only
 * for a row whose tuple collided, so a table with no collision costs one extra key-column scan and no
 * row buffering at all.
 *
 * @param {{ db: object, table: string, columns: Array<{name: string}>, keyColumns: string[], rewriteOf: (row: object, column: string) => *, wr?: boolean, pkColumns?: string[] }} input
 * @returns {Array<{ tuple: Array<*>, rows: Array<{ address: Array<*>, original: object }> }>} the
 *   colliding groups, in first-seen order; `rows` is address-ascending (the caller keeps the first).
 *   Every `original` is the SOURCE row with every column's pre-rewrite value.
 */
function scanKey({ db, table, columns, keyColumns, rewriteOf, wr = false, pkColumns = [] }) {
  const names = columns.map((column) => column.name);
  const tupleOf = (row) => keyColumns.map((column) => rewriteOf(row, column));
  // A NULL in the key can never collide: SQLite treats every NULL as different from every other value
  // in a UNIQUE index (and in a non-STRICT table's PRIMARY KEY), so two rows the product's own index
  // admits are not a collision here either.
  const riddled = (tuple) => tuple.some((value) => value === null || value === undefined);
  // `seen` counts the rows per rewritten tuple and keeps the DISTINCT ORIGINAL tuples that landed on
  // it. A group holding only ONE original tuple is a pre-existing duplicate set the brand map did not
  // create (every row was re-spelled onto the same value, but no two rows were merged): it is left
  // exactly as today's migrator leaves it (the target build's own dedupe is what owns it), because this
  // scan exists for rows a brand spelling MOVED ONTO EACH OTHER. Only two or more distinct ORIGINAL
  // tuples mean the rewrite is what merged them.
  const seen = new Map(); // rewritten tuple -> { count, sigs: Set<original tuple id> }
  const pass1 = cursorFor(db, table, keyColumns, wr, pkColumns);
  for (let after; ;) {
    const batch = pass1.all(after);
    if (!batch.length) break;
    for (const row of batch) {
      const tuple = tupleOf(row);
      if (riddled(tuple)) continue;
      const id = JSON.stringify(tuple.map(enc));
      const entry = seen.get(id) || { count: 0, sigs: new Set() };
      entry.count += 1;
      entry.sigs.add(JSON.stringify(keyColumns.map((column) => enc(row[column]))));
      seen.set(id, entry);
    }
    after = pass1.addressOf(batch[batch.length - 1]);
  }
  const colliding = new Set([...seen].filter(([, entry]) => entry.count > 1 && entry.sigs.size > 1).map(([id]) => id));
  if (!colliding.size) return [];
  const groups = new Map();
  const pass2 = cursorFor(db, table, names, wr, pkColumns);
  for (let after; ;) {
    const batch = pass2.all(after);
    if (!batch.length) break;
    for (const row of batch) {
      const tuple = tupleOf(row);
      if (riddled(tuple)) continue;
      const id = JSON.stringify(tuple.map(enc));
      if (!colliding.has(id)) continue;
      if (!groups.has(id)) groups.set(id, { tuple, rows: [] });
      const original = {};
      for (const name of names) original[name] = row[name];
      groups.get(id).rows.push({ address: pass2.addressOf(row), original });
    }
    after = pass2.addressOf(batch[batch.length - 1]);
  }
  // A group of ONE is not a collision: pass 2 can only see the rows that are still there, and a row
  // deleted between the two passes is reported as no collision rather than as data to move aside.
  return [...groups.values()].filter((group) => group.rows.length > 1);
}

// ---------------------------------------------------------------------------------------------
// The pre-existing duplicates the target's FIRST BOOT would delete
// ---------------------------------------------------------------------------------------------
//
// The SCAN, the knowledge cascade and the derived-FTS report for this pass live in
// `./pre-existing-dups.js` (lifted there verbatim when this file reached its 1500-line cap, the
// index-format.js precedent). What stayed here is the half that is not about the scan: the plan entry
// (`planEntry`), the address list (`dropsFor`), the archive tree (`writeArchive`) and the delete/apply
// pass (`applySetAside`) -- which is exactly why the two halves share one row shape, one cursor order
// and one named kind. The dependency runs one way: `pre-existing-dups.js` requires this module's
// primitives (`cursorFor`, `enc`, `quoteIdent`, `addressId`), never the other way round.
const PRE_EXISTING_KIND = 'pre_existing_duplicate';

// ---------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------

/**
 * Are two rows of one group the SAME record under two spellings? Every non-key column is compared
 * after the rewrite, and the key columns are equal by construction (that is what grouped them).
 *
 * @returns {boolean} true when every non-key column is byte-equal after the rewrite, so dropping the
 *   row loses nothing.
 */
function sameRowAfterRewrite({ a, b, columns, keyColumns, rewriteOf }) {
  for (const column of columns) {
    if (keyColumns.includes(column.name)) continue;
    if (enc(rewriteOf(a, column.name)) !== enc(rewriteOf(b, column.name))) return false;
  }
  return true;
}

/**
 * Classify every group of one table. The caller keeps the FIRST row of each group active (the scan
 * returns them address-ascending, which is the product's own `MIN(rowid)` winner), and every loser
 * that already carried the kept row's ORIGINAL key tuple is dropped from the group here (see the
 * comment in the loop): it is a pre-existing duplicate the map did not create.
 *
 * @returns {{ identical: Array<object>, setAside: Array<object>, clock: Array<object> }} the groups by
 *   outcome: `identical` (nothing archived), `clock` (refused by name), `setAside` (archived).
 */
function classifyGroups({ groups, clock = false, columns, keyColumns, rewriteOf }) {
  const identical = [];
  const setAside = [];
  const clocks = [];
  for (const group of groups) {
    if (clock) { clocks.push(group); continue; }
    const kept = group.rows[0];
    // A loser whose ORIGINAL key tuple equals the KEPT row's ORIGINAL tuple already carried that key
    // before the rewrite: the map re-spelled it but never merged it with anything, so it is a
    // pre-existing duplicate the map did not create and is LEFT ALONE -- carried, never archived,
    // never deleted -- exactly as today's migrator leaves it (the target build's own dedupe owns it).
    // Only a loser whose ORIGINAL tuple DIFFERS is a row the map MOVED onto the kept row's key, so the
    // group is narrowed to the kept row plus those moved losers before it is classified (and before
    // `planEntry` reads `group.rows` for the set-aside counts, the operator list and `applySetAside`).
    const keptSig = originalTupleId(kept.original, keyColumns);
    const moved = group.rows.slice(1).filter((row) => originalTupleId(row.original, keyColumns) !== keptSig);
    group.rows = [kept, ...moved];
    const allSame = moved.every((row) => sameRowAfterRewrite({ a: kept.original, b: row.original, columns, keyColumns, rewriteOf }));
    (allSame ? identical : setAside).push(group);
  }
  return { identical, setAside, clock: clocks };
}

// ---------------------------------------------------------------------------------------------
// The plan entry
// ---------------------------------------------------------------------------------------------

/**
 * The refusal line for one table's clock groups: the table, the key columns, the count and the
 * resolution, never a value. The caller prefixes the database (`<db>: ` for a plan line,
 * `refusing <db>: ` for the engine's own throw), so this line spells neither.
 */
function clockRefusal({ table, key, groups }) {
  return `${table}(${key}): ${groups.length} row group(s) collide after the brand rewrite; ${CLOCK_RESOLUTION}`;
}

/**
 * The plan-level result: the per-table counts, the refusals, and the rows the engine must archive and
 * delete at apply time. One object per database, riding the plan (`plan.uniqueKeyCollisions`).
 *
 * COUNTS ARE PER DISTINCT ROW, PER TABLE. A table may carry several keys, and one row can lose under two
 * of them (or be an FK child / soft-reference child of another table's set-aside row): every address is
 * counted once, in the table it belongs to, so `set_aside` for a table equals the number of lines its own
 * archive file holds. `dropped` is the same set as data for the verifier, and `archive` is the per-file
 * line count.
 *
 * @param {{ dbFile: string, tables: Array<object>, preExisting?: Array<object>, rowsOf?: (table: string) => number|null, db?: object|null }} input
 *   `tables` is one `keyCollisionsForTable` result per scanned key; `preExisting` is one
 *   `preExistingDuplicatesForTable` result per table whose first-boot dedupe the run now names (ruling
 *   B); `rowsOf` is the SOURCE row count of a table (the "N kept" of the owner-readable line is
 *   `rowsOf(table) - identical - setAside - preExisting`); `db` is the SOURCE connection the rows are
 *   read through, needed only to name the `superseded_by` pointers the deletes orphanate (a caller that
 *   passes none gets an empty pointer list, never a guess).
 * @returns {{ tables: Array<object>, identical: number, setAside: number, preExisting: number, pointerCleared: number, refused: number, mentions: number, refusals: string[], pending: Array<object>, dropped: Array<object>, pointers: Array<object>, archive: object, crossDb: Array<object>, list: string[], derived: Array<object> }}
 */
function planEntry({ dbFile, tables = [], preExisting = [], rowsOf = null, db = null }) {
  const refusals = [];
  const pending = [];
  const list = [];
  const crossDb = [];
  const derived = [];
  // table -> Map(addressId -> row), and table -> Set(key labels), so one address counts once however
  // many keys it collides under.
  const identicalRows = new Map();
  const setAsideRows = new Map();
  const preExistingRows = new Map();
  const mentionRows = new Map();
  const keysOf = new Map();
  const clocks = new Map();
  const groupsOf = new Map(); // table -> the colliding groups the rule KEPT one row out of
  const add = (map, table, row) => {
    if (!map.has(table)) map.set(table, new Map());
    map.get(table).set(addressId(row.address), row);
  };
  const noteKey = (table, key) => {
    if (!keysOf.has(table)) keysOf.set(table, new Set());
    keysOf.get(table).add(key);
  };
  let refused = 0;
  for (const table of tables) {
    for (const keyEntry of table.groups) {
      const { identical: same, setAside: moved, clock } = keyEntry.classification;
      if (clock.length) {
        refused += clock.length;
        clocks.set(table.table, (clocks.get(table.table) || 0) + clock.length);
        refusals.push(clockRefusal({ table: table.table, key: keyEntry.key, groups: clock }));
      }
      // Every row of a colliding group but the first (the kept one) leaves the target: an IDENTICAL
      // group loses nothing (its bytes are the kept row's) and is only counted; a SET-ASIDE group is
      // archived first, together with the FK / soft-reference children it drags along.
      const kept = same.length + moved.length;
      if (kept) groupsOf.set(table.table, (groupsOf.get(table.table) || 0) + kept);
      for (const group of same) {
        for (const row of group.rows.slice(1)) { add(identicalRows, table.table, row); noteKey(table.table, keyEntry.key); }
        pending.push({ table: table.table, key: keyEntry.key, keyColumns: table.currentColumns, tuple: group.tuple, kind: 'identical', rows: group.rows });
      }
      for (const group of moved) {
        const losers = group.rows.slice(1);
        for (const row of losers) {
          add(setAsideRows, table.table, row);
          noteKey(table.table, keyEntry.key);
          list.push([dbFile, table.table, keyEntry.key, addressLabel(row.address)].join('\t'));
        }
        // A declared reference in ANOTHER database is not resolvable here (this plan is one database); it
        // rides the entry for `applyCrossDbSoftRefs`, which runs once every target database exists.
        for (const ref of group.crossDb || []) crossDb.push({ ...ref, fromDb: dbFile });
        pending.push({ table: table.table, key: keyEntry.key, keyColumns: table.currentColumns, tuple: group.tuple, kind: 'set_aside', rows: group.rows });
        for (const child of group.children || []) {
          const label = `${child.kind === 'soft' ? 'soft' : 'fk'}:${table.table}`;
          for (const row of child.rows) {
            add(setAsideRows, child.table, row);
            noteKey(child.table, label);
            // A child's own address is what an operator has to look up; the label says whose row dragged
            // it along (and whether the schema declared the reference).
            list.push([dbFile, child.table, label, addressLabel(row.address)].join('\t'));
          }
          pending.push({ table: child.table, key: label, kind: 'fk_child', rows: child.rows });
        }
        // A MENTION is not a dependent row: the row is kept (so nothing is added to `setAsideRows`), and
        // only counted and listed.
        for (const mention of group.mentions || []) {
          const label = `mention:${table.table}.${mention.column}`;
          if (!mentionRows.has(mention.table)) mentionRows.set(mention.table, new Map());
          for (const address of mention.addresses) {
            mentionRows.get(mention.table).set(addressId(address), address);
            noteKey(mention.table, label);
            list.push([dbFile, mention.table, label, addressLabel(address)].join('\t'));
          }
        }
      }
    }
  }
  // The rows the target's FIRST BOOT would delete, named by the run itself. Same shape as a
  // set-aside group, a DIFFERENT count (`preExisting`, never `setAside`) and a different list label, so
  // `S = T + set_aside + identical + kv + pre_existing_duplicate` holds per table. The pass already
  // narrowed each group to the rows the run CARRIES (the collision scan's own losers are excluded), so
  // `rows[0]` is the row the boot would keep.
  for (const table of preExisting) {
    for (const group of table.groups) {
      for (const row of group.rows.slice(1)) {
        add(preExistingRows, table.table, row);
        noteKey(table.table, PRE_EXISTING_KIND);
        list.push([dbFile, table.table, PRE_EXISTING_KIND, addressLabel(row.address)].join('\t'));
      }
      for (const ref of group.crossDb || []) crossDb.push({ ...ref, fromDb: dbFile });
      pending.push({ table: table.table, key: PRE_EXISTING_KIND, keyColumns: table.currentColumns, tuple: group.tuple, kind: PRE_EXISTING_KIND, rows: group.rows });
      for (const child of group.children || []) {
        const label = `${child.kind === 'soft' ? 'soft' : 'fk'}:${table.table}`;
        for (const row of child.rows) {
          add(preExistingRows, child.table, row);
          noteKey(child.table, label);
          list.push([dbFile, child.table, label, addressLabel(row.address)].join('\t'));
        }
        pending.push({ table: child.table, key: label, kind: 'fk_child', origin: PRE_EXISTING_KIND, rows: child.rows });
      }
      for (const mention of group.mentions || []) {
        const label = `mention:${table.table}.${mention.column}`;
        if (!mentionRows.has(mention.table)) mentionRows.set(mention.table, new Map());
        for (const address of mention.addresses) {
          mentionRows.get(mention.table).set(addressId(address), address);
          noteKey(mention.table, label);
          list.push([dbFile, mention.table, label, addressLabel(address)].join('\t'));
        }
      }
    }
    // The DEPENDANTS the boot's own `DELETE FROM knowledge WHERE id = ...` would remove (every citing id
    // gone, no `evidence_purged` marker): a row the run CARRIES that the boot would delete unnamed, so
    // it is set aside under the same named kind. Resolved once per table, from the union of the ids the
    // run removes, because a knowledge row can cite several memories at once.
    for (const row of table.cascade || []) {
      add(preExistingRows, 'knowledge', row);
      noteKey('knowledge', `${PRE_EXISTING_KIND}:${table.table}`);
      list.push([dbFile, 'knowledge', `${PRE_EXISTING_KIND}:${table.table}`, addressLabel(row.address)].join('\t'));
      // `cascade` is its own kind: every row it carries IS a row the boot deletes (there is no kept first
      // row), so `applySetAside` must take the list whole rather than dropping its first entry.
      pending.push({ table: 'knowledge', key: `${PRE_EXISTING_KIND}:${table.table}`, kind: 'cascade', origin: PRE_EXISTING_KIND, rows: [row] });
    }
    for (const entry of table.derived || []) derived.push({ ...entry, db: dbFile });
  }
  // A row can lose under an IDENTICAL key AND be a child of a set-aside row (or lose under a second
  // key): it is SET ASIDE (archived) once, so it is counted there and not as `identical`.
  const identicalOnly = (table) => {
    const out = new Map();
    for (const [id, row] of (identicalRows.get(table) || new Map())) {
      if (!(setAsideRows.get(table) || new Map()).has(id)) out.set(id, row);
    }
    return out;
  };
  // The rows about to LEAVE, in `applySetAside`'s own shape (a `fk_child`/`cascade` item is already only
  // the rows a set-aside parent drags along; every other item arrives with the KEPT row first). One
  // reading, so the pointer list below is exactly the rows the DELETE removes.
  const doomed = new Map();
  for (const item of pending) {
    const whole = item.kind === 'fk_child' || item.kind === 'cascade';
    const losers = whole ? item.rows : item.rows.slice(1);
    if (!losers.length) continue;
    doomed.set(item.table, [...(doomed.get(item.table) || []), ...losers]);
  }
  // The `superseded_by` pointers those deletes orphanate: a NAMED change, counted and listed like a
  // set-aside row, with the ORIGINAL value archived beside the rows themselves (see `clearedPointers`).
  const pointers = db ? clearedPointers({ db, doomed }) : [];
  const pointerCount = new Map();
  for (const pointer of pointers) {
    pointerCount.set(pointer.table, (pointerCount.get(pointer.table) || 0) + 1);
    noteKey(pointer.table, 'pointer_cleared');
    list.push([dbFile, pointer.table, 'pointer_cleared', addressLabel(pointer.rowid === null ? pointer.pk || [] : [pointer.rowid])].join('\t'));
  }
  const tablesOut = [];
  const allTables = new Set([...identicalRows.keys(), ...setAsideRows.keys(), ...preExistingRows.keys(), ...clocks.keys(), ...pointerCount.keys()]);
  for (const table of [...allTables].sort()) {
    const identical = identicalOnly(table).size;
    const setAside = (setAsideRows.get(table) || new Map()).size;
    const bootCount = (preExistingRows.get(table) || new Map()).size;
    const clock = clocks.get(table) || 0;
    if (!identical && !setAside && !bootCount && !clock) continue;
    // `kept` is the rows this table CARRIES into the target: the source's own count less the rows that
    // leave it (an identical group's losers and the set-aside rows, its own and any dragged in as a
    // child -- which is why a child has a line of its own). `rowsOf` is the caller's `count(*)` on the
    // source; a caller that cannot supply one falls back to the kept rows of the colliding groups
    // themselves, a lower bound, never a fabricated 0. `pointerCleared` is the cells this run NULLs
    // (`superseded_by`), a change of its own beside the rows that leave.
    const total = rowsOf ? rowsOf(table) : null;
    tablesOut.push({
      db: dbFile,
      table,
      key: [...(keysOf.get(table) || [])].sort().join('; '),
      identical,
      setAside,
      preExisting: bootCount,
      pointerCleared: pointerCount.get(table) || 0,
      kept: total === null || total === undefined ? (groupsOf.get(table) || 0) : Math.max(0, total - identical - setAside - bootCount),
      mentions: (mentionRows.get(table) || new Map()).size,
    });
  }
  let identical = 0;
  let setAside = 0;
  let preExistingTotal = 0;
  let mentions = 0;
  for (const rows of mentionRows.values()) mentions += rows.size;
  const dropped = [];
  const archive = {};
  for (const table of [...new Set([...identicalRows.keys(), ...setAsideRows.keys(), ...preExistingRows.keys(), ...pointerCount.keys(), ...tables.map((t) => t.table)])].sort()) {
    const rowids = [];
    const keys = [...(keysOf.get(table) || [])].sort();
    for (const row of [...(identicalRows.get(table) || new Map()).values(), ...(setAsideRows.get(table) || new Map()).values(), ...(preExistingRows.get(table) || new Map()).values()]) {
      if (row.address.length === 1 && typeof row.address[0] === 'number') rowids.push(row.address[0]);
    }
    const moved = (setAsideRows.get(table) || new Map()).size;
    const boot = (preExistingRows.get(table) || new Map()).size;
    const same = identicalOnly(table).size;
    identical += same;
    setAside += moved;
    preExistingTotal += boot;
    if (rowids.length || moved || boot || (pointerCount.get(table) || 0)) dropped.push({ table, rowids: rowids.sort((a, b) => a - b), keys });
    if (moved || boot) archive[table] = moved + boot;
  }
  return { tables: tablesOut, identical, setAside, preExisting: preExistingTotal, pointerCleared: pointers.length, mentions, refused, refusals, pending, dropped, pointers, archive, crossDb, list, derived };
}

/**
 * The set-aside drops as DATA for the verifier: one entry per TABLE, with the source row addresses that
 * are NOT in the target, the archive file this run must have written for it, and that file's expected
 * line count. `key-collision.js` and verify.js share no code (the kv-collision.js precedent), so this is
 * the whole contract: verify re-derives the expectation (source rows minus these addresses) and checks
 * each archive file against its own count.
 */
function dropsFor(entry, { dbFile = null, targetRoot = null, archiveDir = null } = {}) {
  if (!entry || !Array.isArray(entry.dropped)) return [];
  const lines = entry.archive || {};
  const pointers = Array.isArray(entry.pointers) ? entry.pointers : [];
  return entry.dropped.map((drop) => ({
    table: drop.table,
    keys: drop.keys || [],
    rowids: drop.rowids || [],
    count: (drop.rowids || []).length,
    // The `superseded_by` POINTERS the run cleared for this table (a NAMED change, `clearedPointers`):
    // the verifier reads NULL for exactly these (row, column) cells, and the archive file beside the
    // set-aside rows holds each ORIGINAL value.
    pointers: pointers.filter((pointer) => pointer.table === drop.table),
    // The archive file the caller expects, resolved with the caller's own archive directory name.
    file: targetRoot && archiveDir && dbFile ? archivePathFor({ targetRoot, archiveDir, dbFile, table: drop.table }) : null,
    lines: lines[drop.table] || 0,
  }));
}

/** One address, as a map key that cannot be confused with another address. */
function addressId(address) {
  return (address || []).join('\u0000');
}

/** `rowid=<n>`, or the primary-key tuple for a WITHOUT ROWID table (never a value of the row). */
function addressLabel(address) {
  return address.length === 1 && typeof address[0] === 'number' ? `rowid=${address[0]}` : `key=${address.join(',')}`;
}

/** The run-level summary over every database's plan entry. `tables` is the count of tables with one. */
function summarize(entries) {
  const summary = { tables: 0, identical: 0, setAside: 0, preExisting: 0, pointerCleared: 0, mentions: 0, refused: 0, derived: [], perTable: [] };
  for (const entry of entries || []) {
    if (!entry) continue;
    summary.tables += entry.tables.length;
    summary.identical += entry.identical || 0;
    summary.setAside += entry.setAside || 0;
    summary.preExisting += entry.preExisting || 0;
    summary.pointerCleared += entry.pointerCleared || 0;
    summary.mentions += entry.mentions || 0;
    summary.refused += entry.refused || 0;
    for (const table of entry.tables) summary.perTable.push(table);
    for (const item of entry.derived || []) summary.derived.push(item);
  }
  return summary;
}

/**
 * One owner-readable line per colliding table:
 * `  <db>.<table>: N kept, M set aside (identical: K, pre-existing duplicate: P)`, N = the rows the
 * table carries into the target, M the rows a brand collision set aside, P the rows the target build's
 * own first-boot dedupe would otherwise have deleted. A child table dragged along by a
 * parent's set-aside row has its own line, in its own database.
 */
function formatTableLines(summary) {
  return (summary && summary.perTable ? summary.perTable : []).map(
    (table) => `  ${table.db}.${table.table}: ${table.kept} kept, ${table.setAside} set aside (identical: ${table.identical}, pre-existing duplicate: ${table.preExisting || 0}, pointer cleared: ${table.pointerCleared || 0})`,
  );
}

/** The summary line, ALWAYS printed (all zeros included): "not looked at" stays distinguishable. */
function formatSummary(summary) {
  const value = summary || { tables: 0, identical: 0, setAside: 0, preExisting: 0, pointerCleared: 0, mentions: 0, refused: 0 };
  return `  key collisions: tables=${value.tables} identical=${value.identical} set_aside=${value.setAside} pre_existing_duplicate=${value.preExisting || 0} pointer_cleared=${value.pointerCleared || 0} mentions=${value.mentions || 0} refused=${value.refused}`;
}

/**
 * The DERIVED tables the boot's own FTS maintenance touches for the set-aside rows: one
 * `  derived <db>.<table>: N row(s) -- <reason>` line each, so a reviewer can see those shadow rows are
 * re-derived rather than carried. Never a value and never a refusal.
 */
function formatDerived(summary) {
  return ((summary && summary.derived) || []).map(
    (item) => `  derived ${item.db}.${item.table}: ${item.rows} row(s) -- ${item.reason}`,
  );
}

// ---------------------------------------------------------------------------------------------
// The apply side: archive, then do not carry
// ---------------------------------------------------------------------------------------------

/** The `DELETE ... WHERE rowid = ?` (or the primary-key form) that removes one archived row. */
function deleteRow(db, table, address, { wr = false, pkColumns = [], quote = quoteIdent } = {}) {
  const where = wr ? pkColumns.map((c) => `${quote(c)} = ?`).join(' AND ') : 'rowid = ?';
  return Number(db.prepare(`DELETE FROM ${quote(table)} WHERE ${where}`).run(...address).changes);
}

/**
 * The FOREIGN-KEY children of one row, found from the schema itself (`PRAGMA foreign_key_list`, never
 * from a table-name list): a child row whose FK names the parent's key would dangle once the parent is
 * gone, and `PRAGMA foreign_key_check` would refuse the whole run.
 *
 * The child is set aside WITH its parent (that is the resolution this module documents): the child's
 * own key may be exactly the one that collided, so re-pointing it is not always legal, while archiving
 * it is always lossless.
 *
 * RECURSIVE (round 3, concern 4): a child may itself be a parent (`conversation_source_members` can
 * carry its own dependent), so the walk continues into every row it finds, and one memory's whole
 * dependent subtree is archived with it. `seen` is the cycle guard -- a table whose FK points at itself
 * (`knowledge.superseded_by`) or a two-table cycle is walked at most once per ROW, so a self-referential
 * chain terminates on the data and never on a depth guess.
 *
 * @param {{ db: object, parentTable: string, original: object, quote?: Function, seen?: Set<string>, length?: number }} input
 * @returns {Array<{ table: string, kind: 'fk', rows: Array<{ address: Array<*>, original: object }> }>}
 */
function foreignKeyChildren({ db, parentTable, original, quote = quoteIdent, seen = new Set(), length = 0 }) {
  const children = [];
  if (length > FK_MAX_DEPTH) return children; // HANDLE: a chain deeper than any schema this build ships is not followed
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const child = row.name;
    let fks;
    try {
      fks = db.prepare(`PRAGMA foreign_key_list(${quote(child)})`).all();
    } catch {
      continue; // HANDLE: a table whose FK list cannot be read proves nothing about the parent row
    }
    const byId = new Map();
    for (const fk of fks) {
      if (fk.table !== parentTable) continue;
      if (!byId.has(fk.id)) byId.set(fk.id, []);
      byId.get(fk.id).push(fk);
    }
    for (const fkRows of byId.values()) {
      fkRows.sort((a, b) => Number(a.seq) - Number(b.seq));
      const columns = fkRows.map((fk) => fk.from);
      const values = fkRows.map((fk) => (fk.to === null || fk.to === undefined ? null : original[fk.to]));
      // A FK this build cannot resolve to a value (a parent column the row does not carry) is not
      // guessed at: the row is left alone and the target's own foreign_key_check is the verdict.
      if (values.some((value) => value === null || value === undefined)) continue;
      let found;
      try {
        found = db.prepare(`SELECT rowid AS __rid, * FROM ${quote(child)} WHERE ${columns.map((c) => `${quote(c)} = ?`).join(' AND ')}`)
          .all(...values);
      } catch {
        continue; // HANDLE: a WITHOUT ROWID child has no rowid; its rows are left to foreign_key_check
      }
      const rows = [];
      for (const childRow of found) {
        const id = `${child}\u0000${childRow.__rid}`;
        if (seen.has(id)) continue; // the cycle guard: this row was already reached from another path
        seen.add(id);
        const copy = {};
        for (const column of Object.keys(childRow)) if (column !== '__rid') copy[column] = childRow[column];
        const entry = { address: [childRow.__rid], original: copy };
        rows.push(entry);
        // The grandchildren: a child row is itself a parent to whatever REFERENCES it.
        for (const grand of foreignKeyChildren({ db, parentTable: child, original: copy, quote, seen, length: length + 1 })) {
          grand.kind = 'fk';
          grand.via = child;
          children.push(grand);
        }
      }
      // `columns` is the child's own FK column list (the ones holding the parent's key values): carrying
      // a set-aside child is the plan's job, but CARRYING THE KEPT ROW'S OWN CHILDREN ACROSS A KEY MOVE
      // (applyKeptKey) is the apply's, and it has to know which cells name the parent.
      if (rows.length) children.push({ table: child, kind: 'fk', columns, rows });
    }
  }
  return children;
}

/**
 * Move the KEPT row's key columns to their rewritten values -- and carry the kept row's own declared-FK
 * children along with it -- inside the same write phase and BEFORE the per-table rewrite runs.
 *
 * WHY IT IS NEEDED: a child table whose name sorts before its parent (`conversation_source_members`
 * before `conversation_sources`) is rewritten first, and SQLite enforces a FOREIGN KEY immediately. The
 * child's own rewrite points its FK at the current spelling, while the parent row that held that
 * spelling has just been set aside and deleted -- the child's UPDATE would then fail with `FOREIGN KEY
 * constraint failed`, even though the final state is sound. Moving the kept row's key first makes the
 * parent exist under the colliding key by the child's turn. The values are the run's own rewritten
 * tuple, so the ordinary rewrite later finds nothing left to change (the maps are idempotent).
 *
 * WHY THE CHILDREN COME WITH IT (round 7, the switch-gate proof): the KEPT row is the lowest-rowid row
 * of its group, which is not always the one already spelled the new way. When it is the LEGACY-spelled
 * row, its key MOVES, and rows that reference IT -- not the set-aside row -- still name the spelling it
 * is leaving. Nothing in the plan's set-aside list re-points them (that list is the LOSERS' children),
 * and the ordinary per-table rewrite that would re-point them (writeValues) runs only after this
 * transaction commits, so the deferred FOREIGN KEY check at COMMIT sees a child naming a parent key
 * that no longer exists and refuses the whole run with `FOREIGN KEY constraint failed`. So the children
 * are re-pointed HERE, through the run's own column maps (`rewriteCell`, which is what writeValues will
 * apply later: the value is the one the rewrite itself would write, so that pass finds nothing left to
 * change and the maps' idempotence is what makes the two agree).
 *
 * The walk is `foreignKeyChildren`'s own (declared FOREIGN KEYs, recursive into a child's children, with
 * its cycle guard), started from the kept row's ORIGINAL values -- the ones its children still hold. A
 * column this run does not rewrite is LEFT ALONE (never guessed at): the target's own `PRAGMA
 * foreign_key_check` is then the verdict, exactly as `foreignKeyChildren` documents.
 *
 * @param {{ dst: object, item: object, info?: object, quote?: Function, rewriteCell?: Function, tables?: Map }} input
 *   `rewriteCell(table, column, value)` -> the run's rewritten value for that cell, or null when this run
 *   rewrites nothing in that column.
 * @returns {{ moved: number, carried: number }} the parent rows the key move updated, and the child rows
 *   re-pointed onto the new key.
 */
function applyKeptKey({ dst, item, info = { wr: false, pkColumns: [] }, quote = quoteIdent, rewriteCell = null, tables = new Map() }) {
  const result = { moved: 0, carried: 0 };
  if (!item || !Array.isArray(item.keyColumns) || !Array.isArray(item.tuple)) return result;
  const kept = (item.rows || [])[0];
  if (!kept || !Array.isArray(kept.address) || !kept.original) return result;
  const columns = item.keyColumns.filter((column, index) => kept.original[column] !== item.tuple[index]);
  if (!columns.length) return result; // the kept row already holds the colliding key: no move, no children to carry
  const sets = columns.map((column) => `${quote(column)} = ?`).join(', ');
  const values = columns.map((column) => item.tuple[item.keyColumns.indexOf(column)]);
  const where = info.wr ? info.pkColumns.map((c) => `${quote(c)} = ?`).join(' AND ') : 'rowid = ?';
  result.moved = Number(dst.prepare(`UPDATE ${quote(item.table)} SET ${sets} WHERE ${where}`).run(...values, ...kept.address).changes);
  result.carried = carryKeptChildren({ dst, parentTable: item.table, original: kept.original, rewriteCell, quote });
  return result;
}

/**
 * Re-point the kept row's declared-FK children onto its new key, recursively (the same walk the plan
 * uses to drag a set-aside row's children with it: `foreignKeyChildren`), in the caller's transaction.
 *
 * Each child's FK cells are matched against the parent's ORIGINAL values -- which is how the walk found
 * them -- and written through the run's own map for that cell, so the ordinary rewrite that follows
 * finds nothing left to change. A cell the run does not rewrite is left alone (the walk's own stance:
 * the target's `PRAGMA foreign_key_check` is the verdict). Every row the walk yields is addressed by its
 * ROWID -- a WITHOUT ROWID child has no rowid to address, so the walk never returns one (see its own
 * HANDLE), and the predicate here says the same thing rather than guessing a primary key.
 *
 * @returns {number} the child rows the re-point updated.
 */
function carryKeptChildren({ dst, parentTable, original, rewriteCell = null, quote = quoteIdent }) {
  if (typeof rewriteCell !== 'function' || !original) return 0;
  let carried = 0;
  const seen = new Set(); // one cycle guard for the whole walk, exactly as the plan's own pass does
  for (const child of foreignKeyChildren({ db: dst, parentTable, original, quote, seen })) {
    for (const row of child.rows) {
      const sets = [];
      const values = [];
      for (const column of child.columns || []) {
        if (!Object.prototype.hasOwnProperty.call(row.original, column)) continue;
        const next = rewriteCell(child.table, column, row.original[column]);
        // HANDLE: a column this run does not map is not guessed at -- the target's foreign_key_check is the verdict
        if (next === null || next === undefined || next === row.original[column]) continue;
        sets.push(`${quote(column)} = ?`);
        values.push(next);
      }
      if (!sets.length) continue;
      carried += Number(dst.prepare(`UPDATE ${quote(child.table)} SET ${sets.join(', ')} WHERE rowid = ?`).run(...values, ...row.address).changes);
    }
  }
  return carried;
}

/**
 * The tables to move, PARENTS FIRST, by their own FOREIGN KEY graph: a child's key move needs the
 * parent row it references to be under the colliding key already (SQLite enforces an FK immediately).
 * A cycle (which these schemas do not have) keeps the given order rather than dropping a table.
 */
function parentFirstOrder(dst, tables, quote = quoteIdent) {
  const names = [...tables];
  const parents = new Map(names.map((table) => [table, new Set()]));
  for (const table of names) {
    let fks;
    try {
      fks = dst.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all();
    } catch {
      continue; // HANDLE: an unreadable FK list leaves this table in the order it arrived
    }
    for (const fk of fks) if (parents.has(fk.table)) parents.get(table).add(fk.table);
  }
  const out = [];
  const done = new Set();
  for (let progress = true; progress && out.length < names.length;) {
    progress = false;
    for (const table of names) {
      if (done.has(table)) continue;
      if ([...parents.get(table)].every((parent) => done.has(parent))) { out.push(table); done.add(table); progress = true; }
    }
  }
  for (const table of names) if (!done.has(table)) out.push(table);
  return out;
}

/**
 * The apply half, on the target copy: archive every SET-ASIDE row's original bytes, then delete every
 * row of every colliding group but the kept first one (an identical group is deleted without being
 * archived -- its bytes are the kept row's). A set-aside row's FK children are archived and deleted
 * with it (see foreignKeyChildren), so nothing dangles.
 *
 * The deletes and the kept row's key move share ONE `defer_foreign_keys` transaction (see below): the
 * move also carries the KEPT row's own declared-FK children onto its new key, which is what a kept row
 * that has to move needs (round 7 -- see applyKeptKey).
 *
 * @param {{ dst: object, plan: object, dbFile: string, targetRoot: string, archiveDir: string, tables: Map<string, {wr: boolean, pkColumns: string[]}>, quote: Function, rewriteCell?: Function, fs?: object }} input
 *   `rewriteCell(table, column, value)` is the run's own per-cell rewrite (engine.js `cellRewriteFor`),
 *   used to re-point the kept row's children; a run that passes none leaves those cells alone.
 * @returns {{ files: number, rows: number, identical: number, setAside: number, preExisting: number, pointerCleared: number, keysMoved: number, childrenMoved: number, archived: Array<{file: string, lines: number}> }}
 */
function applySetAside({ dst, plan, dbFile, targetRoot, archiveDir, tables = new Map(), quote = quoteIdent, rewriteCell = null, fs: fsImpl = fs }) {
  const entry = plan && plan.uniqueKeyCollisions;
  const result = { files: 0, rows: 0, identical: 0, setAside: 0, preExisting: 0, pointerCleared: 0, keysMoved: 0, childrenMoved: 0, archived: [] };
  if (!entry || !Array.isArray(entry.pending) || !entry.pending.length) return result;
  const byTable = new Map(); // table -> { rows: the rows to archive in address order, boot: Set<addressId> }
  const doomed = new Map(); // table -> the addresses to delete
  const note = (map, table, rows) => map.set(table, [...(map.get(table) || []), ...rows]);
  const archiveRow = (table, row, boot) => {
    if (!byTable.has(table)) byTable.set(table, { rows: [], boot: new Set() });
    const bucket = byTable.get(table);
    bucket.rows.push(row);
    if (boot) bucket.boot.add(addressId(row.address));
  };
  // Every row of a colliding group but the kept first one is DROPPED first (archived when it is a
  // set-aside row), and only then is the kept row's key moved onto the freed value: doing it in the
  // other order would meet the very UNIQUE/PRIMARY KEY constraint this rule exists to avoid.
  for (const item of entry.pending) {
    // A `set_aside` or `identical` group's rows arrive with the KEPT row first; an `fk_child` or
    // `cascade` entry is already only the rows a set-aside parent drags along (found at plan time, from
    // the schema and from the boot's own delete rule) -- there is no kept row to drop.
    const whole = item.kind === 'fk_child' || item.kind === 'cascade';
    const losers = whole ? item.rows : item.rows.slice(1);
    if (!losers.length) continue;
    if (item.kind === 'identical') result.identical += losers.length;
    else {
      // A row the target build's FIRST BOOT would delete itself is counted as `preExisting`
      // (its own name, its own count), never as a brand-collision `setAside`. Its dependants carry
      // `origin` and are counted the same way: after the boot, nothing this run carried is deleted
      // unnamed, and the owner-readable line still adds up (S = T + set_aside + identical + kv +
      // pre_existing_duplicate).
      const boot = item.kind === PRE_EXISTING_KIND || item.origin === PRE_EXISTING_KIND;
      for (const row of losers) archiveRow(item.table, row, boot);
    }
    note(doomed, item.table, losers);
  }
  for (const [table, bucket] of byTable) {
    // A child table may already have its own collision file this run; the rows are all one table's
    // set-aside, so they are written once, deduplicated by address. The archives are FILES, written
    // before the transaction below opens: a rolled-back run leaves them (they name rows the source had,
    // and the caller deletes the half-written target anyway).
    const seen = new Set();
    const unique = bucket.rows.filter((row) => {
      const id = addressId(row.address);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    result.archived.push(writeArchive({ targetRoot, archiveDir, dbFile, table, rows: unique, fsImpl }));
    result.files += 1;
    const boot = unique.filter((row) => bucket.boot.has(addressId(row.address))).length;
    result.preExisting += boot;
    result.setAside += unique.length - boot;
    note(doomed, table, unique);
  }
  // The POINTERS those deletes orphanate (`superseded_by`), archived beside the rows themselves as
  // `<table>.pointers.jsonl`: one object per cleared cell, with the ORIGINAL value, so the reference the
  // boot would have dropped is never lost. A NAMED change of its own: counted (`pointerCleared`), listed
  // in the operator's list and carried to the verifier (`dropsFor`) so it expects NULL for exactly these
  // cells. Written BEFORE the transaction, exactly like the rows archive.
  const pointers = Array.isArray(entry.pointers) ? entry.pointers : [];
  for (const [table, cleared] of pointersByTable(pointers)) {
    result.archived.push(writePointers({ targetRoot, archiveDir, dbFile, table, pointers: cleared, fsImpl }));
    result.files += 1;
    result.pointerCleared += cleared.length;
  }
  const moves = entry.pending.filter((item) => item.kind !== 'fk_child' && item.kind !== 'cascade');
  if (!doomed.size && !moves.length) return result;
  // The DELETES and the KEY MOVE run in ONE transaction with `defer_foreign_keys`, so every FOREIGN KEY
  // is checked once, at COMMIT, against a state that is consistent as a whole. Neither half is orderable
  // on its own with SQLite's immediate FKs:
  //   * a set-aside row's children leave with it, but the parent's own DELETE would be refused while a
  //     child still names it -- the two statements are ONE change, not two;
  //   * a key move on a row other tables reference cannot be ordered at all: the parent cannot move
  //     while a child still names the old value, and the child cannot move before the parent row exists
  //     under the new one. PARENTS FIRST keeps what each statement leaves behind sound on its own, and
  //     the kept row's own children are re-pointed in the same transaction (see applyKeptKey), because
  //     the ordinary per-table rewrite that would otherwise re-point them runs only AFTER this commits.
  dst.exec('PRAGMA defer_foreign_keys = ON');
  dst.exec('BEGIN');
  try {
    // A deleted row can be the TARGET of a declared FOREIGN KEY that no child walk covers: `knowledge`
    // points at its own successor through `superseded_by`, and the boot's own `detachKnowledgeEvidence`
    // clears those pointers in the same breath as its DELETE, for the same reason -- with the parent gone
    // the pointer is an orphan, and the run's own verdict is `PRAGMA foreign_key_check` (engine.js). The
    // cells to clear are the PLAN's own list (`clearedPointers`, read off the rows about to go), so the
    // archive beside the set-aside rows, the count line, the operator list, the journal and the verifier
    // all read ONE list. Addressed by ROWID -- or by the declared PRIMARY KEY on a WITHOUT ROWID table --
    // and done BEFORE the deletes, so no statement ever leaves an orphan behind, not even mid-transaction.
    for (const pointer of pointers) {
      const info = tables.get(pointer.table) || { wr: false, pkColumns: [] };
      const address = info.wr ? pointer.pk || [] : [pointer.rowid];
      if (!address.length) continue; // HANDLE: no address this connection can name; foreign_key_check is the verdict
      const where = info.wr ? info.pkColumns.map((column) => `${quote(column)} = ?`).join(' AND ') : 'rowid = ?';
      dst.prepare(`UPDATE ${quote(pointer.table)} SET ${quote(SUPERSEDED_BY)} = NULL WHERE ${where}`).run(...address);
    }
    for (const [table, rows] of doomed) {
      const info = tables.get(table) || { wr: false, pkColumns: [] };
      const seen = new Set();
      for (const row of rows) {
        const id = addressId(row.address);
        if (seen.has(id)) continue;
        seen.add(id);
        result.rows += deleteRow(dst, table, row.address, { wr: info.wr, pkColumns: info.pkColumns, quote });
      }
    }
    for (const table of parentFirstOrder(dst, new Set(moves.map((item) => item.table)), quote)) {
      for (const item of moves) {
        if (item.table !== table) continue;
        const moved = applyKeptKey({ dst, item, info: tables.get(item.table) || { wr: false, pkColumns: [] }, quote, rewriteCell, tables });
        result.keysMoved += moved.moved;
        result.childrenMoved += moved.carried;
      }
    }
    dst.exec('COMMIT');
  } catch (error) {
    // HANDLE: release the transaction; the statement that failed was already rolled back by SQLite
    // and the original error is the one that travels.
    try { dst.exec('ROLLBACK'); } catch { /* expected: SQLite already ended the transaction */ }
    throw error;
  }
  return result;
}

/**
 * Every CROSS-DATABASE soft reference the plan entries declare, deduplicated
 * ("a child in another database is archived under that db's file name"). Each ref already names the
 * database it lives in (`db`, the target FILE name), the parent it belongs to (`from`/`fromDb`) and the
 * parent row's id, so the caller needs no second lookup table.
 */
function crossDbRefsOf(entries) {
  const out = [];
  const seen = new Set();
  for (const entry of entries || []) {
    for (const ref of (entry && entry.crossDb) || []) {
      if (!ref || !ref.db || ref.id === null || ref.id === undefined) continue;
      const id = [ref.db, ref.table, ref.column || ref.columnPattern, ref.id].join('\u0000');
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(ref);
    }
  }
  return out;
}

/**
 * Resolve the cross-database soft references on the TARGET copies: archive the dependent rows under the
 * file name of the database they live in (0600, the same tree), delete them, and report what was written
 * so the caller can log it and subtract it at verify time (`crossDbDropsFor`). A reference of
 * `kind: 'mention'` is KEPT and only counted.
 *
 * Runs once every target database exists (the caller's post-pass), which is why the rows cannot be found
 * at plan time: the plan is one database, and this one needs its siblings on disk.
 *
 * @param {{ refs: Array<object>, dbPathFor: (dbFile: string) => string|null, targetRoot: string, archiveDir: string, quote?: Function, fs?: object }} input
 * @returns {{ files: number, rows: number, mentions: number, archived: Array<{file: string, lines: number}>, byDb: object, children: Array<{db: string, table: string, rowids: Array<number>, keys: Array<string>}> }}
 */
function applyCrossDbSoftRefs({ refs, dbPathFor, targetRoot, archiveDir, quote = quoteIdent, fs: fsImpl = fs }) {
  const report = { files: 0, rows: 0, mentions: 0, archived: [], byDb: {}, children: [] };
  if (!Array.isArray(refs) || !refs.length || typeof dbPathFor !== 'function') return report;
  const handles = new Map();
  const pending = new Map(); // `${db}\u0000${table}` -> { db, table, rows }
  const refOf = (ref) => {
    const file = dbPathFor(ref.db);
    if (!file) return null; // HANDLE: a database this run did not lay down has no rows to move
    if (!handles.has(file)) {
      // This open is read-WRITE, on the run's OWN TARGET sibling (`<target>/data/<mapped name>`, the copy
      // the engine just wrote), never on a source: the migrator's read-write opens are registered, by name,
      // in tests/migrate-rehearse-readonly-source.test.js (b), and this one has to be added there.
      try {
        handles.set(file, new DatabaseSync(file));
      } catch {
        handles.set(file, null); // HANDLE: an unreadable sibling leaves its rows to its own foreign_key_check
        return null;
      }
    }
    const db = handles.get(file);
    if (!db) return null;
    const column = softRefColumn(db, ref, quote);
    if (!column) return null;
    const rows = softRefRowsIn(db, { table: ref.table, column, id: ref.id, filter: ref.filter }, quote);
    return rows && rows.length ? { db, rows } : null;
  };
  try {
    for (const ref of refs) {
      // A `kind: 'none'` declaration is enumerated only (`softRefCrossDb` drops it too): its column is
      // NOT a memory reference, so its rows stay put even if a caller hands them over.
      if (ref.kind === 'none') continue;
      const found = refOf(ref);
      if (!found) continue;
      if (ref.kind === 'mention') { report.mentions += found.rows.length; continue; }
      const id = `${ref.db}\u0000${ref.table}`;
      if (!pending.has(id)) pending.set(id, { db: ref.db, table: ref.table, keys: new Set(), rows: [] });
      const entry = pending.get(id);
      entry.keys.add(`${ref.from}.${ref.column || ref.columnPattern}`);
      entry.rows.push(...found.rows);
    }
    // ONE file per (database, table), appended to whatever this run already wrote for it, and one delete
    // per address: two set-aside parents can name the same child row, and the archive holds it once.
    for (const entry of pending.values()) {
      const seen = new Set();
      const rows = entry.rows.filter((row) => {
        const address = addressId(row.address);
        if (seen.has(address)) return false;
        seen.add(address);
        return true;
      });
      const written = writeArchive({ targetRoot, archiveDir, dbFile: entry.db, table: entry.table, rows, fsImpl, append: true });
      report.files += 1;
      report.rows += written.lines;
      report.archived.push(written);
      const byTable = report.byDb[entry.db] || (report.byDb[entry.db] = {});
      byTable[entry.table] = (byTable[entry.table] || 0) + rows.length;
      report.children.push({
        db: entry.db,
        table: entry.table,
        rowids: rows.filter((row) => row.address.length === 1 && typeof row.address[0] === 'number').map((row) => row.address[0]),
        keys: [...entry.keys].sort(),
      });
      const db = handles.get(dbPathFor(entry.db));
      // A cross-database child is read here as an ordinary rowid table: the declared reference is the
      // module's own, so there is no primary-key/WITHOUT-ROWID pair to consult.
      for (const row of rows) {
        try {
          deleteRow(db, entry.table, row.address, { wr: false, pkColumns: [], quote });
        } catch { /* expected: a row another pass already removed is already gone */ }
      }
    }
  } finally {
    for (const db of handles.values()) {
      if (!db) continue;
      try { db.close(); } catch { /* expected: the handle is the run's own, closed once */ }
    }
  }
  return report;
}

/**
 * The cross-database pass's drops in `dropsFor`'s own shape, for the verifier item of the database that
 * HOLDS the rows: `{ table, keys, rowids, count, file, lines }`, one entry per table, exactly what the
 * plan-side half produces for a collision in that same database.
 */
function crossDbDropsFor(report, { dbFile = null, targetRoot = null, archiveDir = null } = {}) {
  const children = report && Array.isArray(report.children) ? report.children : [];
  const byTable = new Map();
  for (const child of children) {
    if (child.db !== dbFile) continue;
    const entry = byTable.get(child.table) || { table: child.table, keys: new Set(), rowids: [] };
    for (const key of child.keys || []) entry.keys.add(key);
    entry.rowids.push(...(child.rowids || []));
    byTable.set(child.table, entry);
  }
  return [...byTable.values()].map((entry) => ({
    table: entry.table,
    keys: [...entry.keys].sort(),
    rowids: entry.rowids.sort((a, b) => a - b),
    count: entry.rowids.length,
    // The archive file this pass wrote, resolved with the caller's own archive directory name. `lines` is
    // every row this pass laid down in it, which is what the file holds (a primary-key-addressed child
    // has no rowid to subtract, and is REPORTED rather than dropped from the count).
    file: targetRoot && archiveDir && dbFile ? archivePathFor({ targetRoot, archiveDir, dbFile, table: entry.table }) : null,
    lines: ((report.byDb || {})[dbFile] || {})[entry.table] || 0,
  }));
}

module.exports = {
  COLLISIONS_DIR_NAME,
  CLOCK_TABLES,
  CLOCK_COLUMN,
  CLOCK_RESOLUTION,
  FK_MAX_DEPTH,
  MEMORY_REF_ENUMERATOR,
  PRE_EXISTING_KIND,
  SOFT_REFERENCES,
  SOFT_REFERENCE_READERS,
  addressId,
  applyCrossDbSoftRefs,
  archivePathFor,
  applyKeptKey,
  applySetAside,
  carryKeptChildren,
  classifyGroups,
  crossDbDropsFor,
  crossDbRefsOf,
  cursorFor,
  deleteRow,
  dropsFor,
  enc,
  foreignKeyChildren,
  formatDerived,
  isClockKey,
  parentFirstOrder,
  planEntry,
  quoteIdent,
  sameRowAfterRewrite,
  scanKey,
  softRefColumn,
  softRefCrossDb,
  softRefMentions,
  softRefRows,
  softRefRowsIn,
  softRefsFor,
  softRefsForRow,
  summarize,
  formatTableLines,
  formatSummary,
  targetKeysFor,
  valueMentions,
  writeArchive,
};
