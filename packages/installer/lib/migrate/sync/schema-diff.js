'use strict';

// An ADDITIVE schema change travels as a DELTA, not as a full render.
//
// Two gates used to treat ANY sqlite_master difference as fatal: the page delta
// (page-delta-child.js `changedOp`) and `syncDb`'s schema gate (db-delta.js). Both compare a sha256
// over `sqlite_master (type, name, tbl_name, sql)`, so a change that only ADDS an index -- two new
// indexes on one table, say, nothing else changed -- fell back to a full
// render of the whole database. This module answers the narrower question the callers actually need:
// is this difference ADDITIVE, i.e. can the target keep every object and row it already has, with the
// added objects replayed on top?
//
// `schemaDiff(oldFile, newFile, immutable)` reads `sqlite_master (type, name, tbl_name, sql, rootpage)`
// of both files and returns the object inventory of the difference plus one verdict. ADDITIVE holds
// only when ALL of these do:
//   * every object present on BOTH sides has byte-identical `sql`;
//   * every TABLE and INDEX present on both sides keeps its `rootpage` (the page delta compares page
//     OWNERSHIP by rootpage, so a moved rootpage makes the two snapshots incomparable);
//   * no table was dropped;
//   * an added table is an ordinary one: not virtual, not an FTS shadow, and not WITHOUT ROWID (whose
//     whole-table fill this build does not prove here);
//   * no `sqlite_autoindex_*` object appears or disappears, except one belonging to an added table.
// Anything else is `additive: false` with the most specific reason, and the caller keeps today's
// `schema_changed` fallback.
//
// WHICH REASON. The checks run most-specific-first, so the verdict names the property a reader can act
// on: `table_dropped`, `table_added_unsupported`, `rootpage_moved`, and `schema_changed` for every
// other difference (a changed `sql`, or an unexplained autoindex).
//
// A schema change confined to ONE table travels as a WHOLE-TABLE REBUILD, not a full render.
// A table present on BOTH sides whose `sql` differs (e.g. an `ALTER TABLE ... ADD COLUMN`)
// is REPLACEABLE -- reported in `tablesReplaced` -- when ALL hold:
//   * it is an ordinary rowid table: not virtual, not an FTS/vec shadow, not the `content=` table of any
//     virtual table, and not WITHOUT ROWID (the same refusals `addedTableUnsupported` makes);
//   * every index/trigger whose `tbl_name` is that table is byte-identical in `sql`, or added/dropped
//     (the existing lists), so the caller's replay of added/dropped objects stays faithful;
//   * no OTHER shared object's `sql` differs except other replaceable tables (a changed index/trigger/
//     view, or a non-replaceable changed table, keeps today's `schema_changed`).
// A replaced table is rebuilt whole by the caller (DROP + CREATE from the new DDL + refill), so its
// `rootpage` -- and its indexes' -- is NOT compared: both are re-created from scratch. A replaced table
// makes the verdict `additive: true` with `same: false`. Every other verdict keeps today's spelling and
// most-specific-first order.
//
// READ-ONLY. Both files are opened `mode=ro` and, when the caller declares them stopped,
// `immutable=1`, so no lock is taken and no `-wal`/`-shm` appears beside a real source. `sqlite_%`
// objects other than `sqlite_autoindex_*` (e.g. `sqlite_sequence`) are implementation state SQLite
// manages itself: they never make a change non-additive, and they are never replayed by the caller.

const { openReadOnly } = require('../nested-sqlite');

// The same escaping db-delta.js:sourceUri uses, so a `%`/`?`/`#` in a path is never read as URI syntax.
function fileUri(file, immutable) {
  const escaped = String(file).replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `file:${escaped}?mode=ro${immutable ? '&immutable=1' : ''}`;
}

const isAutoIndex = (name) => String(name).startsWith('sqlite_autoindex_');
// An SQLite-managed object (`sqlite_sequence`, `sqlite_stat1`, ...). `sqlite_autoindex_*` is handled on
// its own below, because an autoindex IS a real index whose rootpage has to travel with its table.
const isManaged = (name) => String(name).startsWith('sqlite_') && !isAutoIndex(name);
// The compare key of one sqlite_master row: the object IDENTITY, never its position.
const keyOf = (row) => `${row.type}\u0000${row.name}`;

/** The five sqlite_master fields this module reasons about, normalised to plain JS values. */
function masterRows(file, immutable) {
  const db = openReadOnly(fileUri(file, immutable), { file });
  try {
    return db.prepare('SELECT type, name, tbl_name, sql, rootpage FROM sqlite_master ORDER BY type, name').all()
      .map((row) => ({
        type: String(row.type),
        name: String(row.name),
        tbl_name: row.tbl_name === null || row.tbl_name === undefined ? null : String(row.tbl_name),
        sql: row.sql === null || row.sql === undefined ? null : String(row.sql),
        rootpage: Number(row.rootpage),
      }));
  } finally {
    db.close();
  }
}

// Why an ADDED table is not carried by this path (the `table_added_unsupported`). A virtual table's
// rows belong to its module, so it can never be copied; an FTS/vec shadow table is the module's own
// storage; a WITHOUT ROWID table has no physical rowid, and this build proves the whole-table fill for
// an ordinary rowid table only.
function addedTableUnsupported(row, virtualTables) {
  const sql = row.sql || '';
  if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql)) return true;
  if (/\bWITHOUT\s+ROWID\b/i.test(sql)) return true;
  for (const name of virtualTables) if (row.name.startsWith(`${name}_`)) return true;
  return false;
}

// A TABLE or INDEX whose rootpage must be comparable between the two snapshots: an ordinary table, or
// any real index (an autoindex included). An SQLite-managed object is skipped.
function rootpageComparable(row) {
  if (row.type === 'table') return !isManaged(row.name);
  if (row.type === 'index') return !isManaged(row.name);
  return false;
}

// The `content=` table of a virtual table's DDL (fts3/4/5 spell it `content='x'`), or null. The same
// parse as `sync/closure.js:ftsContentTable`, mirrored here because this module is a leaf (it requires
// only nested-sqlite).
function ftsContentTable(sql) {
  const m = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)")/i.exec(sql || '');
  return m ? (m[1] !== undefined ? m[1] : m[2]) : null;
}

const isVirtualSql = (sql) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql || '');

// The index/trigger rows whose `tbl_name` is `name`: the objects a whole-table rebuild has to carry.
function objectsOn(rows, name) {
  return rows.filter((row) => (row.type === 'index' || row.type === 'trigger') && row.tbl_name === name);
}

// Can this shared table (its `sql` differs) be REPLACED WHOLE -- DROP + CREATE from the new DDL,
// refill -- rather than falling back? An ordinary rowid table only (a virtual table, an FTS/vec shadow, a
// `content=` table and a WITHOUT ROWID table are refused, the same refusals an added table gets), and
// every index/trigger on it must be byte-identical in `sql` or added/dropped (a delta replays only
// those). `virtualAll` is the union of both snapshots' virtual tables.
function replaceableTable(row, oldRow, virtualAll, contentTables, oldRows, newRows, oldByKey, newByKey) {
  if (addedTableUnsupported(row, virtualAll)) return false;
  if (addedTableUnsupported(oldRow, virtualAll)) return false;
  if (contentTables.has(row.name)) return false;
  for (const [rows, other] of [[newRows, oldByKey], [oldRows, newByKey]]) {
    for (const obj of objectsOn(rows, row.name)) {
      const twin = other.get(keyOf(obj));
      if (twin && (twin.sql || '') !== (obj.sql || '')) return false;
    }
  }
  return true;
}

/**
 * Is the schema difference between two snapshots ADDITIVE (a delta can carry it) or not?
 *
 * @param {string} oldFile the base snapshot
 * @param {string} newFile the new snapshot
 * @param {boolean} [immutable] both snapshots are STOPPED: open `immutable=1`, so no sidecar appears
 * @returns {{ same: boolean, additive: boolean, reason: string|null,
 *   indexesAdded: Array<{name: string, tbl_name: string|null, sql: string|null}>, indexesDropped: string[],
 *   triggersAdded: Array<{name: string, tbl_name: string|null, sql: string|null}>, triggersDropped: string[],
 *   viewsAdded: Array<{name: string, tbl_name: string|null, sql: string|null}>, viewsDropped: string[],
 *   tablesAdded: Array<{name: string, sql: string|null}>,
 *   tablesReplaced: Array<{name: string, sql: string|null}> }}
 */
function schemaDiff(oldFile, newFile, immutable = false) {
  const oldRows = masterRows(oldFile, immutable);
  const newRows = masterRows(newFile, immutable);
  const oldByKey = new Map(oldRows.map((row) => [keyOf(row), row]));
  const newByKey = new Map(newRows.map((row) => [keyOf(row), row]));

  const indexesAdded = [];
  const indexesDropped = [];
  const triggersAdded = [];
  const triggersDropped = [];
  const viewsAdded = [];
  const viewsDropped = [];
  const tablesAdded = [];
  const tablesDropped = [];
  const tablesReplaced = [];
  const addedTables = new Set();
  const droppedTables = new Set();
  const replacedTables = new Set();
  const virtualTables = newRows
    .filter((row) => row.type === 'table' && isVirtualSql(row.sql))
    .map((row) => row.name);
  // The union over BOTH snapshots, so a shadow/content table is refused whichever side declares
  // the virtual table it belongs to.
  const virtualAll = [...new Set([...virtualTables,
    ...oldRows.filter((row) => row.type === 'table' && isVirtualSql(row.sql)).map((row) => row.name)])];
  const contentTables = new Set();
  for (const row of [...oldRows, ...newRows]) {
    if (row.type !== 'table' || !isVirtualSql(row.sql)) continue;
    const content = ftsContentTable(row.sql);
    if (content) contentTables.add(content);
  }

  for (const [key, row] of oldByKey) {
    if (newByKey.has(key)) continue;
    if (row.type === 'table' && !isManaged(row.name)) { tablesDropped.push(row.name); droppedTables.add(row.name); } else if (row.type === 'index' && !isAutoIndex(row.name)) indexesDropped.push(row.name); else if (row.type === 'trigger') triggersDropped.push(row.name); else if (row.type === 'view') viewsDropped.push(row.name);
  }
  for (const [key, row] of newByKey) {
    if (oldByKey.has(key)) continue;
    if (row.type === 'table' && !isManaged(row.name)) { tablesAdded.push({ name: row.name, sql: row.sql }); addedTables.add(row.name); } else if (row.type === 'index' && !isAutoIndex(row.name)) indexesAdded.push({ name: row.name, tbl_name: row.tbl_name, sql: row.sql }); else if (row.type === 'trigger') triggersAdded.push({ name: row.name, tbl_name: row.tbl_name, sql: row.sql }); else if (row.type === 'view') viewsAdded.push({ name: row.name, tbl_name: row.tbl_name, sql: row.sql });
  }

  // The shared objects whose `sql` differs, and the shared TABLES among them this path can
  // REPLACE WHOLE. Every differing object that is not such a table keeps the generic `schema_changed`.
  const differing = [];
  for (const [key, row] of newByKey) {
    const old = oldByKey.get(key);
    if (!old) continue;
    if ((row.sql || '') !== (old.sql || '')) differing.push({ row, old });
  }
  for (const d of differing) {
    if (d.row.type !== 'table' || isManaged(d.row.name)) continue;
    if (!replaceableTable(d.row, d.old, virtualAll, contentTables, oldRows, newRows, oldByKey, newByKey)) continue;
    replacedTables.add(d.row.name);
    tablesReplaced.push({ name: d.row.name, sql: d.row.sql });
  }

  const inventory = {
    same: false, additive: false, reason: null,
    indexesAdded, indexesDropped, triggersAdded, triggersDropped, viewsAdded, viewsDropped, tablesAdded, tablesReplaced,
  };

  // Most specific first: a dropped table is its own verdict; so is an added table this path cannot
  // carry; then a moved rootpage. Every other difference is the generic `schema_changed`.
  if (tablesDropped.length) return { ...inventory, reason: 'table_dropped' };
  const unsupported = tablesAdded.find((row) => addedTableUnsupported(row, virtualTables));
  if (unsupported) return { ...inventory, reason: 'table_added_unsupported' };

  let rootpageMoved = false;
  let sqlDiffers = false;
  for (const [key, row] of newByKey) {
    const old = oldByKey.get(key);
    if (!old) continue;
    if ((row.sql || '') !== (old.sql || '')) sqlDiffers = true;
    // A replaced table and its indexes are rebuilt whole (DROP + CREATE), so their rootpage is
    // not compared -- both sides' rootpages are meaningless once the object is re-created.
    if (row.type === 'table' && replacedTables.has(row.name)) continue;
    if (row.type === 'index' && replacedTables.has(row.tbl_name)) continue;
    if (rootpageComparable(row) && row.rootpage !== old.rootpage) rootpageMoved = true;
  }
  if (rootpageMoved) return { ...inventory, reason: 'rootpage_moved' };

  // An autoindex only ever belongs to a table, so one that appears or disappears without its table
  // being added/dropped is an unexplained schema change (the table's own `sql` almost always differs
  // too, which `sqlDiffers` already catches; this keeps the rule explicit).
  let autoindexUnexplained = false;
  for (const [key, row] of newByKey) {
    if (row.type !== 'index' || !isAutoIndex(row.name) || oldByKey.has(key)) continue;
    if (!addedTables.has(row.tbl_name) && !replacedTables.has(row.tbl_name)) autoindexUnexplained = true;
  }
  for (const [key, row] of oldByKey) {
    if (row.type !== 'index' || !isAutoIndex(row.name) || newByKey.has(key)) continue;
    if (!droppedTables.has(row.tbl_name) && !replacedTables.has(row.tbl_name)) autoindexUnexplained = true;
  }
  // A differing object that is not a replaceable TABLE (a changed index/trigger/view, or a changed
  // table this path cannot carry) is the generic `schema_changed`.
  const unreplaced = differing.some((d) => !(d.row.type === 'table' && replacedTables.has(d.row.name)));
  if (sqlDiffers && unreplaced) return { ...inventory, reason: 'schema_changed' };
  if (autoindexUnexplained) return { ...inventory, reason: 'schema_changed' };

  const same = !(indexesAdded.length || indexesDropped.length || triggersAdded.length || triggersDropped.length
    || viewsAdded.length || viewsDropped.length || tablesAdded.length || tablesReplaced.length);
  return { ...inventory, same, additive: true, reason: null };
}

// ------------------------------------------------------------------------------------------------
// The apply half: turning an ADDITIVE verdict into the DDL the apply runs on T.
// ------------------------------------------------------------------------------------------------

const quoteName = (name) => `"${String(name).replace(/"/g, '""')}"`;

// How many objects an additive change replays, in `schemaDiff`'s own spelling. `total === 0` means the
// pass carries no schema work at all (the signatures matched, or `schemaDiff` is absent): the caller keeps
// its fast path.
function schemaAppliedCounts(schema) {
  const counts = {
    tablesAdded: schema ? schema.tablesAdded.length : 0,
    tablesReplaced: schema && schema.tablesReplaced ? schema.tablesReplaced.length : 0,
    indexesAdded: schema ? schema.indexesAdded.length : 0,
    indexesDropped: schema ? schema.indexesDropped.length : 0,
    triggersAdded: schema ? schema.triggersAdded.length : 0,
    triggersDropped: schema ? schema.triggersDropped.length : 0,
    viewsAdded: schema ? schema.viewsAdded.length : 0,
    viewsDropped: schema ? schema.viewsDropped.length : 0,
  };
  return { counts, total: Object.values(counts).reduce((n, value) => n + value, 0) };
}

// The NAMES of the tables a schema change REPLACED WHOLE (`schemaDiff`'s `tablesReplaced`). The
// caller's receipt carries these beside the counts -- names, never a cell value.
function replacedTableNames(schema) {
  return ((schema && schema.tablesReplaced) || []).map((row) => row.name);
}

// The objects an ADDITIVE change replays onto T, split into what the apply runs BEFORE the row writes
// (the drops, then the added tables) and what it runs AFTER (the added indexes, triggers and views).
// A REPLACED table joins both halves -- a DROP TABLE IF EXISTS among the drops, its CREATE TABLE
// with the added tables, and its (non-auto) indexes with the added indexes -- so a schema change confined
// to one table is a whole-table rebuild, never a whole-database render.
// Names and DDL are in T's spelling:
//   * a DROP names the object the way T already spells it (`maps.mapName`), because T was rendered from
//     the OLD snapshot and `writeSchema` renamed it there;
//   * a CREATE takes the DDL straight out of D (the delta database, already transformed by the engine for
//     the NEW snapshot), so it is byte-for-byte the DDL a full render of the new snapshot would hold.
// `conn` is the apply connection with D attached as `d`. A missing DDL in D is a bug, not a fallback:
// `schemaDiff` only reports additive objects whose DDL D carries (a virtual table is refused as an added
// table, and an added FTS-writing or counter trigger is refused by the caller's probe), so the throw
// travels to the caller's own error handling.
function planSchemaObjects(conn, schema, maps) {
  const out = { drops: [], tables: [], indexes: [], triggers: [], views: [], touched: new Set() };
  if (!schema || !schema.additive) return out;
  const ddlOf = (type, name) => {
    const row = conn.prepare('SELECT sql FROM d.sqlite_master WHERE type = ? AND name = ?').get(type, name);
    if (!row || row.sql === null || row.sql === undefined) throw new Error(`additive schema: ${type} ${name} has no DDL in the delta`);
    return String(row.sql);
  };
  const added = (type, list, extraTouched = true) => list.map((item) => {
    const name = maps.mapName(item.name);
    if (type === 'table') out.touched.add(name);
    else if (extraTouched && item.tbl_name) out.touched.add(maps.mapName(item.tbl_name));
    return { type, name, sql: ddlOf(type, name) };
  });
  for (const name of schema.indexesDropped) out.drops.push({ type: 'index', name: maps.mapName(name) });
  for (const name of schema.triggersDropped) out.drops.push({ type: 'trigger', name: maps.mapName(name) });
  for (const name of schema.viewsDropped) out.drops.push({ type: 'view', name: maps.mapName(name) });
  out.tables = added('table', schema.tablesAdded, false);
  // A REPLACED table is rebuilt WHOLE -- DROP TABLE IF EXISTS (T's spelling) before the row
  // writes, CREATE TABLE from D's DDL, then every non-auto index on it re-created from D AFTER the rows
  // (the DROP took T's own copy of it). D's names are already in T's spelling, so the DDL is copied
  // verbatim -- the same source an added index/table is copied from.
  const replacedIndexes = [];
  for (const item of schema.tablesReplaced || []) {
    const name = maps.mapName(item.name);
    out.touched.add(name);
    out.drops.push({ type: 'table', name });
    out.tables.push({ type: 'table', name, sql: ddlOf('table', name) });
    for (const row of conn.prepare("SELECT name, sql FROM d.sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(name)) {
      replacedIndexes.push({ type: 'index', name: row.name, sql: row.sql });
    }
  }
  out.indexes = added('index', schema.indexesAdded);
  // An index on a replaced table that the new schema also ADDS is already in `added`; create it once.
  const seenIndexes = new Set(out.indexes.map((obj) => obj.name));
  for (const obj of replacedIndexes) if (!seenIndexes.has(obj.name)) { out.indexes.push(obj); seenIndexes.add(obj.name); }
  out.triggers = added('trigger', schema.triggersAdded);
  out.views = added('view', schema.viewsAdded);
  return out;
}

// DROP the objects the new schema no longer has, in T's spelling. IF EXISTS keeps a replayed apply
// idempotent (the second run finds them already gone).
function dropSchemaObjects(target, objects) {
  for (const obj of objects) target.exec(`DROP ${obj.type.toUpperCase()} IF EXISTS ${quoteName(obj.name)}`);
}

// CREATE the objects the new schema ADDS, in T's spelling, skipping any T already carries (the same
// idempotency: a replayed apply does not re-create what the first run left behind).
function createSchemaObjects(target, objects) {
  for (const obj of objects) {
    const present = target.prepare('SELECT 1 FROM main.sqlite_master WHERE type = ? AND name = ?').get(obj.type, obj.name);
    if (!present) target.exec(obj.sql);
  }
}

module.exports = { schemaDiff, schemaAppliedCounts, replacedTableNames, planSchemaObjects, dropSchemaObjects, createSchemaObjects };
