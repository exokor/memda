'use strict';

// The per-table cross-row POLICY and the CLOSURE of a table.
//
// The sync gained a per-table delta: `db-delta.js` moves only the rows that changed between two
// source snapshots. That is sound for a table whose rows are self-contained -- the engine rewrites a cell
// out of the row's own values, so a row can be moved on its own. It is NOT sound for a table the run
// treats CROSS-ROW (a `$regenerable` group, a unique-key set-aside, a kv-key collision, a
// history-fingerprint or sessions-consolidate touch, a declared soft reference), where the answer for one
// row depends on the rest of the database. This module answers the two questions the diff asks:
//
//   1. WHICH tables are cross-row (the census). Decided STATICALLY -- from the schema, the declared
//      classes and the declared table lists, never from a scan of the snapshot's cell values, so
//      the census costs O(schema) instead of O(database). A name the schema does not carry cannot make
//      this database fall back.
//   2. WHAT a cross-row table's CLOSURE is: the table itself, the same-database tables that
//      declare a FOREIGN KEY into it (transitively, depth-capped) and the same-database tables that hold
//      a declared SOFT REFERENCES reader of it. A closure table that changed is copied WHOLE into the
//      delta, so the run's cross-row steps see the whole group.
//
// TWO REASONS ARE NOT CROSS-ROW FOR THE SYNC:
//   * `identity_carry` -- the identity carry restamps those two rows AFTER transform-dbs on every run
//     that may boot the target: index.js's `runTransformDbsStep` calls
//     `carry.stampDatabaseRows().record(journal)` unconditionally (index.js:992), and `beginCarry`
//     (index.js:1286) passes `real: changesSystem && !sandbox`, where `changesSystem` is the
//     apply/rollback/finalize verbs (index.js:1058), and `--sync` drives its inner apply with NO verb at
//     all and `sandbox: true` (sync/run.js:693 and :842; `verb = options.verb || null`, index.js:1047).
//     So the write happens on a real `--apply` (the
//     `--apply --from-staged` switch included: from-staged.js:152 hands the SAME per-database migrator to
//     a non-sandbox apply) and is a no-op on `--sync`, whose inner apply is neither. That no-op is
//     CORRECT here, not a gap: a sandbox render copies the
//     source and never restamps, so T's identity rows are the source's, and this diff only moves rows
//     that CHANGED in the source between the two snapshots (never T against the source), so T lands on
//     the same two rows a full sandbox render of the same snapshots carries. No extra stamp belongs in
//     db-delta.js, and the rows travel as plain deltas.
//   * `trigger:<name>` -- a table whose non-FTS trigger writes ANOTHER table. The source already ran that
//     trigger, so the written table's changed rows are ordinary candidates, and the apply drops the
//     affected tables' triggers while it mutates T, so nothing fires twice.
// Their tables are still REPORTED (`out.crossRow`) -- the verdict is gone, the evidence is not.
//
// The identity tables are decided by the TABLE the schema carries (`kv_store`, `instance_identity`),
// never by the file name: on the split layout `instance_identity` lives in core.db, not in
// task-manager.db, so a file-name test misses it there and invents it here.

const historyFingerprints = require('../history-fingerprints');
const keyCollision = require('../key-collision');
// The trigger-write classification (`additiveCounters`) -- which of a trigger's non-FTS writes is
// an additive counter, so the census can mark only the counter table instead of the whole closure.
const triggerCounters = require('./trigger-counters');

const DEFAULT_UNIQUE_KEYS = require('../unique-keys.json');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The declared cross-row table lists (the same sources db-delta.js used before).
const HISTORY_FINGERPRINT_TABLES = Object.values(historyFingerprints.TABLES);
// The engine.js block (the transcript-path KEY tables sessions-consolidate.js indexes);
// sessions-consolidate.js exports no table list of its own.
const SESSIONS_CONSOLIDATE_TABLES = Object.freeze(['transcript_files', 'transcript_byte_backfill_ranges']);
const SOFT_REFERENCES = keyCollision.SOFT_REFERENCES;
// A `kind: 'none'` declaration is ENUMERATED ONLY (key-collision.js `softRefCrossDb`: "the column holds
// an id that is not a memory id ... and its rows are never moved"), so it is no cross-row reason here:
// the census must not mark its table, `softRefReaderTables` must not drag it in as a dependent reader,
// and `crossDbSetAsideParents` must not defer a per-database run for it. Every soft-reference rule in
// this module reads the MOVING list, never the raw manifest, so the three rules cannot drift apart.
const MOVING_SOFT_REFERENCES = Object.freeze(SOFT_REFERENCES.filter((ref) => ref.kind !== 'none'));
const SOFT_REF_TABLES = Object.freeze([...new Set(MOVING_SOFT_REFERENCES.map((ref) => ref.table))]);
const IDENTITY_TABLES = Object.freeze(['kv_store', 'instance_identity']);

// engine.js VALUE_CLASSES: the classes whose cells the run REWRITES (the other written classes --
// `semantic`, `secret`, `plain` -- are carried as they stand, so a column with one of those is not a
// rewrite target and its table is not cross-row).
const REWRITING_CLASSES = new Set(['tag', 'identity', 'path', 'json', 'legacy-default', 'legacy-title', 'slug-prefix', 'slug-label', 'kv-key', 'mcp-tokens']);
// A unique KEY can only be MOVED by a rewrite of one of its columns, and the kv-key rule moves keys
// through its own resolution step (see the census), so it is not counted here.
const KEY_MOVING_CLASSES = new Set([...REWRITING_CLASSES].filter((cls) => cls !== 'kv-key'));

const FTS_CREATE = /^CREATE\s+VIRTUAL\s+TABLE/i;

/** The `content=` table of one virtual table's DDL, or null. */
function ftsContentTable(sql) {
  const m = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)")/i.exec(sql || '');
  return m ? (m[1] !== undefined ? m[1] : m[2]) : null;
}

/**
 * Is this census reason a CLOSURE reason? The reasons that travel as plain deltas are not:
 * `identity_carry` (see the header), `trigger:<name>` (the written table's changes are ordinary
 * candidates) and the `trigger_counter:<name>` (the counter table travels by the additive delta
 * rule, `db-delta.js`; the trigger table itself is an ordinary delta table).
 */
function isClosureReason(reason) {
  if (!reason) return false;
  if (reason === 'identity_carry') return false;
  const text = String(reason);
  return !text.startsWith('trigger:') && !text.startsWith('trigger_counter:');
}

// ------------------------------------------------------------------------------------------------
// declared classes / manifests (static reads only)
// ------------------------------------------------------------------------------------------------

/** One class's name for a declared column: the manifest writes a bare string or `{ class, ... }`. */
function classOf(value) {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' ? value.class : undefined;
}

/** The declared tables of one database, keyed by CURRENT table name. */
function declaredTables({ classes, maps, dbFile }) {
  const entry = (((classes || {}).dbs) || {})[maps.mapName(dbFile)] || {};
  return entry.tables || {};
}

/** Does this table declaration class any column in `wanted`? (`$`-keys are declarations, not columns.) */
function declaresAny(decl, wanted) {
  for (const [column, value] of Object.entries(decl || {})) {
    if (column.startsWith('$')) continue;
    if (wanted.has(classOf(value))) return true;
  }
  return false;
}

/** One table's column names, or [] for a table this connection cannot describe. */
function columnsOf(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${q(table)})`).all().map((row) => row.name);
  } catch {
    return []; // HANDLE: an undescribable table declares no column this module can name
  }
}

/**
 * Does this table carry a KEY a per-row delta can be matched by? The additive-counter rule
 * (`db-delta.js`) pairs a counter row in D with the same row in D_old, so the table needs a declared
 * PRIMARY KEY or a non-partial UNIQUE index over NOT NULL columns. An implicit rowid is NOT enough:
 * VACUUM may renumber it between the snapshot and T (db-delta.js `tableKey` says the same).
 */
function hasDeclaredKey(db, table) {
  let cols;
  try {
    cols = db.prepare(`PRAGMA table_info(${q(table)})`).all();
  } catch {
    return false; // HANDLE: an undescribable table proves nothing about its key
  }
  if (cols.some((column) => column.pk > 0)) return true;
  const notNull = new Set(cols.filter((column) => column.notnull || column.pk > 0).map((column) => column.name));
  try {
    for (const idx of db.prepare(`PRAGMA index_list(${q(table)})`).all()) {
      if (!idx.unique || idx.partial) continue;
      const names = db.prepare(`PRAGMA index_info(${q(idx.name)})`).all().filter((row) => row.name !== null).map((row) => row.name);
      if (names.length && names.every((name) => notNull.has(name))) return true;
    }
  } catch {
    return false; // HANDLE: an unreadable index list proves nothing about the key
  }
  return false;
}

/**
 * Can a rewrite MOVE this table's declared key? The production rule is key-collision.js
 * `targetKeysFor`: a key counts only when every one of its columns exists on the table and at least one
 * of them is a rewritten cell. Both sides are read from the declared manifest, so the answer is static.
 */
function declaresMovedKey({ decl, keys, targetColumns, mapName }) {
  for (const key of keys || []) {
    if (!(key || []).length) continue;
    if (!key.every((column) => targetColumns.has(column))) continue;
    if (key.some((column) => KEY_MOVING_CLASSES.has(classOf((decl || {})[column])))) return true;
  }
  return false;
}

// ------------------------------------------------------------------------------------------------
// the census
// ------------------------------------------------------------------------------------------------

/**
 * Every cross-row table THIS snapshot carries, as `[{ table, reason }]` in SOURCE spelling.
 *
 * @param {{ db: object, classes: object, maps: object, dbFile: string, clash?: object|null,
 *   uniqueKeys?: object|null, ftsAll?: Set<string>, triggers?: Array<object> }} input `db` is a read
 *   connection on the snapshot (only `sqlite_master` and the PRAGMA schema readers are used).
 */
function staticCensus({ db, classes, maps, dbFile, clash = null, uniqueKeys = null, ftsAll = new Set(), triggers = null }) {
  const found = new Map(); // source table -> reason (the first reason found wins)
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const note = (table, reason) => {
    if (table && present.has(table) && !found.has(table)) found.set(table, reason);
  };
  const declared = declaredTables({ classes, maps, dbFile });
  const keys = ((uniqueKeys || DEFAULT_UNIQUE_KEYS).dbs || {})[maps.mapName(dbFile)] || {};
  const uniqueTables = keys.tables || {};
  for (const name of present) {
    const mapped = maps.mapName(name);
    const decl = declared[mapped];
    if (!decl || typeof decl !== 'object') continue;
    if (decl.$regenerable) { note(name, 'regenerable'); continue; }
    // A kv-key cell is renamed in place, and the rename can land on a key the table already holds: the
    // resolution deletes the row it would land on, so the table is cross-row by its own class.
    if (declaresAny(decl, new Set(['kv-key']))) { note(name, 'kv_resolution'); continue; }
    const cols = new Set(columnsOf(db, name).map((column) => maps.mapName(column)));
    if (declaresMovedKey({ decl, keys: uniqueTables[mapped], targetColumns: cols, mapName: maps.mapName })) note(name, 'unique_key_set_aside');
  }
  for (const name of HISTORY_FINGERPRINT_TABLES) note(name, 'history_fingerprints');
  for (const name of SESSIONS_CONSOLIDATE_TABLES) note(name, 'sessions_consolidate');
  for (const name of SOFT_REF_TABLES) note(name, 'cross_db_soft_ref');
  // By table, never by file name.
  for (const name of IDENTITY_TABLES) note(name, 'identity_carry');
  // The clash fold (engine.js): a group map exists only when sessions-consolidate.js
  // classified more than one copy of a transcript, so any non-empty map is cross-row.
  if (clash && clash.byOld && clash.byOld.size) {
    for (const name of SESSIONS_CONSOLIDATE_TABLES) note(name, 'clash_fold');
  }
  // A non-FTS trigger that writes ANOTHER real table is still REPORTED here (it is the evidence a
  // reviewer reads), but makes its table a plain delta table: see this module's header.
  // An UPDATE trigger on a table whose columns the run
  // itself REWRITES fires during the full render's rewrite, so its table and every table it writes are a
  // CLOSURE (`trigger_rewrite:<name>`): D holds them whole and the closure transform fires it the same way.
  // WHEN/OF clauses are not parsed (conservative). Any other trigger table stays a plain delta table.
  //
  // ONE exception inside that rule. When every non-FTS write of such a trigger is an ADDITIVE
  // COUNTER (a strict `SET col = col + <int>` with no `new.`/`old.`, trigger-counters.js), the
  // trigger's whole effect is ROW-LOCAL: the FTS writes are keyed by the fired row and the counter is
  // the sum over fired rows, so a delta reproduces both. Then only the COUNTER table is marked, with
  // its own reason (`trigger_counter:<name>`, applied by the additive delta rule in db-delta.js), the
  // trigger table stays an ordinary delta table, and its FK children are not dragged in. A counter
  // table without a declared key cannot be matched row-for-row across D and D_old, and a counter table
  // the census already called cross-row keeps that earlier verdict: both fall back to the whole closure.
  const writes = new Map();
  // The real tables a trigger writes besides its own (its `others`), and whether it is one of the
  // rewriting UPDATE triggers this rule is about. Both are factored out so the counter rule can
  // ask them about EVERY trigger: a counter decomposition is valid only when the trigger TABLE itself is
  // a plain per-row delta.
  const writtenTables = (trg) => trg.writes.filter((name) => name !== trg.table && !ftsAll.has(name) && present.has(name));
  const isClosureTrigger = (trg, others) => {
    const decl = declared[maps.mapName(trg.table)];
    return !!(others.length && trg.firesOnUpdate && present.has(trg.table)
      && decl && typeof decl === 'object' && declaresAny(decl, REWRITING_CLASSES));
  };
  // Would any OTHER trigger of this snapshot drag `table` into its closure? (Either as its own table, or
  // as one of the tables it writes -- the joinEdge both directions below is symmetric.) Such a table
  // travels WHOLE, so no counter rule may decompose a delta over it.
  const draggedByAnother = (self, table) => (triggers || []).some((other) => {
    if (other === self) return false;
    const others = writtenTables(other);
    return isClosureTrigger(other, others) && (other.table === table || others.includes(table));
  });
  for (const trg of triggers || []) {
    const others = writtenTables(trg);
    if (isClosureTrigger(trg, others)) {
      const counters = trg.sql
        ? triggerCounters.additiveCounters(trg.sql, ftsAll, present)
        : null;
      // A counter table is usable only when the census has said nothing else about it (a closure reason,
      // or any other report, wins: this pass then keeps the whole closure) and it carries a key the
      // additive delta can match D's rows to D_old's by.
      const counterUsable = (table) => {
        const reason = found.get(table);
        return (reason === undefined || String(reason).startsWith('trigger_counter:')) && hasDeclaredKey(db, table);
      };
      // And the TRIGGER table has to be a plain per-row delta itself. `T_prev + (D - D_old)` reads the
      // old total off D_old, so D_old must CARRY the trigger table's old rows: an op this pass REPLACES
      // (a keyless table, db-delta.js `tableKey` 'none') has an empty D_old, and a table another rule or
      // another trigger already called cross-row travels whole -- in both the subtraction has nothing to
      // subtract and the total would drift by the OLD render's own firing. Both fall back to today's
      // whole closure, which reproduces the render exactly. A mere REPORT on the trigger table (its
      // INSERT/DELETE trigger's `trigger:<name>`) is not a closure and does not stand in the way.
      const triggerIsDelta = !isClosureReason(found.get(trg.table))
        && !draggedByAnother(trg, trg.table) && hasDeclaredKey(db, trg.table);
      const countersIndependent = !!counters && counters.length > 0 && triggerIsDelta
        && counters.every((item) => item.table !== trg.table)
        && counters.every((item) => counterUsable(item.table));
      if (countersIndependent) {
        for (const item of counters) {
          if (!found.has(item.table)) found.set(item.table, `trigger_counter:${trg.name}`);
        }
        continue;
      }
      if (!found.has(trg.table) || !isClosureReason(found.get(trg.table))) found.set(trg.table, `trigger_rewrite:${trg.name}`);
      const reason = `trigger_rewrite:${trg.name}`;
      const joinEdge = (from, to) => writes.set(from, [...new Set([...(writes.get(from) || []), to])]);
      // Both directions: a change on EITHER side (the trigger table, or a written table whose rowids the
      // fired rows occupy in T) brings the whole group, so T never mixes fired and source rows.
      for (const name of others) {
        joinEdge(trg.table, name);
        joinEdge(name, trg.table);
        if (!found.has(name) || !isClosureReason(found.get(name))) found.set(name, reason);
      }
      continue;
    }
    if (others.length) note(trg.table, `trigger:${trg.name}`);
  }
  return [...found].map(([table, reason]) => (writes.has(table) ? { table, reason, writes: writes.get(table) } : { table, reason }));
}

// ------------------------------------------------------------------------------------------------
// the closure
// ------------------------------------------------------------------------------------------------

/** The same-database tables that declare a FOREIGN KEY into `parentTable` (by PRAGMA, never DDL text). */
function fkChildTables(db, parentTable, cache) {
  if (cache.has(parentTable)) return cache.get(parentTable);
  const out = new Set();
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    if (row.name === parentTable) continue; // a self-reference adds nothing to the closure
    let fks;
    try {
      fks = db.prepare(`PRAGMA foreign_key_list(${q(row.name)})`).all();
    } catch {
      continue; // HANDLE: a table whose FK list cannot be read proves nothing about the parent
    }
    if (fks.some((fk) => fk.table === parentTable)) out.add(row.name);
  }
  cache.set(parentTable, out);
  return out;
}

/** The tables holding a declared SOFT REFERENCES reader of `parentTable` (same database by definition). */
function softRefReaderTables(parentTable) {
  const out = new Set();
  for (const ref of MOVING_SOFT_REFERENCES) if (ref.parent === parentTable) out.add(ref.table);
  return out;
}

/**
 * The CLOSURE of a set of cross-row seeds: the seeds plus every same-database table reachable from them
 * through a declared FOREIGN KEY (transitively, stopping at `keyCollision.FK_MAX_DEPTH`) or a declared
 * SOFT REFERENCES reader. A table the schema does not carry is dropped.
 *
 * @param {{ db: object, seeds: Map<string, string>, depth?: number }} input `seeds` maps a SOURCE table
 *   name to the census reason that made it cross-row.
 * @returns {Map<string, {table: string, reason: string, via: string|null, kind: string|null}>}
 */
function closureOf({ db, seeds, depth = keyCollision.FK_MAX_DEPTH, edges = new Map() }) {
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const out = new Map();
  const queue = [];
  for (const [table, reason] of seeds) {
    if (!present.has(table)) continue; // a name the schema does not carry has no rows to carry
    out.set(table, { table, reason, via: null, kind: null });
    queue.push({ table, reason, depth: 0 });
  }
  const cache = new Map();
  while (queue.length) {
    const item = queue.shift();
    const reached = [];
    if (item.depth < depth) for (const name of fkChildTables(db, item.table, cache)) reached.push({ name, kind: 'fk' });
    for (const name of softRefReaderTables(item.table)) reached.push({ name, kind: 'soft_ref' });
    for (const name of edges.get(item.table) || []) reached.push({ name, kind: 'trigger' });
    for (const { name, kind } of reached) {
      if (out.has(name) || !present.has(name)) continue;
      out.set(name, { table: name, reason: item.reason, via: item.table, kind });
      queue.push({ table: name, reason: item.reason, depth: item.depth + 1 });
    }
  }
  return out;
}

/**
 * The subset of `tables` whose declared soft-reference READER lives in ANOTHER database file, so this
 * per-database run cannot move the dependent rows itself. The caller runs the full migration,
 * which finds every database on disk.
 */
function crossDbSetAsideParents({ tables, maps, dbFile }) {
  const own = maps.mapName(dbFile);
  const out = new Set();
  for (const ref of MOVING_SOFT_REFERENCES) {
    if (!ref.db || ref.db === own || ref.db === dbFile) continue;
    for (const table of tables) {
      if (maps.mapName(table) === maps.mapName(ref.parent)) out.add(table);
    }
  }
  return [...out];
}

// ------------------------------------------------------------------------------------------------
// the FTS shadow rule (a SCHEMA/CLASS determination, taken before the delta exists)
// ------------------------------------------------------------------------------------------------

/**
 * The FTS shadow tables the diff must NOT carry as plain row deltas, decided from the schema and the
 * declared classes alone: an fts5 table whose `content=` table declares at least one REWRITTEN class is
 * rebuilt from T's own content table by the apply, so a partial index copied off the source is
 * meaningless (a shadow row is the index's, not the row's). An fts5 table over a content table the run
 * never rewrites keeps the source's shadow rows verbatim, exactly as the full run leaves them.
 *
 * @returns {{ content: Set<string>, shadow: Set<string> }} `content` is the rewriting content tables in
 *   SOURCE spelling (what T's own DDL resolves `content=` to); `shadow` is the shadow tables to skip.
 */
function ftsShadowSkip({ db, classes, maps, dbFile }) {
  const declared = declaredTables({ classes, maps, dbFile });
  const content = new Set();
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const decl = declared[maps.mapName(row.name)];
    if (decl && typeof decl === 'object' && declaresAny(decl, REWRITING_CLASSES)) content.add(row.name);
  }
  const shadow = new Set();
  for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%VIRTUAL TABLE%'").all()) {
    if (!FTS_CREATE.test(row.sql || '')) continue;
    const parent = ftsContentTable(row.sql);
    if (!parent || !content.has(parent)) continue;
    for (const name of db.prepare('PRAGMA table_list').all()) {
      if (name.type === 'shadow' && name.name.startsWith(`${row.name}_`)) shadow.add(name.name);
    }
  }
  return { content, shadow };
}

module.exports = {
  isClosureReason,
  declaredTables,
  declaresMovedKey,
  staticCensus,
  closureOf,
  crossDbSetAsideParents,
  ftsShadowSkip,
  ftsContentTable,
  fkChildTables,
  HISTORY_FINGERPRINT_TABLES,
  SESSIONS_CONSOLIDATE_TABLES,
  SOFT_REF_TABLES,
  IDENTITY_TABLES,
};
