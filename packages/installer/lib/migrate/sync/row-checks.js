'use strict';

// The delta apply's FOREIGN-KEY proof, row-scoped to the rows this pass wrote, plus the
// integrity check that LEFT the apply transaction.
//
// Scoped the proof to the WRITTEN TABLES, but `PRAGMA foreign_key_check(<table>)` still reads
// each of those tables IN FULL -- a large table the window never touched a row of was still read
// whole, and the read-only tail of the apply dominated the pass. This module keeps the same
// verdict at O(rows written) instead:
//
//   * CHILD side: for every changed table `c` (T's spelling is `c.target`), for every FOREIGN KEY it
//     declares, count the rows of T this apply wrote (their key is present in `d.<c.target>`, matched
//     exactly as the delete is, `deleteKeysSql`) whose FK columns are all NOT NULL and have no parent
//     row in `main.<parent>` on the referenced parent columns. A count past zero throws, as before.
//   * PARENT side: for every table `ch` in T whose FOREIGN KEY references `c.target`, take the OLD
//     parent keys (`od.<c.target>`'s referenced columns) that NO LONGER exist in `main.<c.target>` and
//     count the rows of `main.<ch>` whose FK columns equal one of them. A count past zero throws. A
//     parent delete or key change can orphan a child this pass never wrote, and only this side sees it.
//   * A WHOLE-REPLACED table (`c.replaced`: its D_old is empty, so its old parent keys are unknown)
//     keeps the TABLE-SCOPED `PRAGMA foreign_key_check(<child>)` for each of its FK children; its own
//     outgoing keys are still covered by the CHILD side over ALL of its rows. Such tables are named in
//     the result (`replacedFkTables`) so the cost they add is visible.
//
// An FK that names no parent columns (`PRAGMA foreign_key_list`'s `to` is NULL) refers to the parent's
// PRIMARY KEY; that is resolved here exactly as SQLite does, including the single-column INTEGER
// PRIMARY KEY's rowid alias (its declared name IS the rowid).
//
// The whole-database form is kept for the FK side ONLY when the written set is past half of T's tables,
// exactly as had it (its cost is proportional there anyway).
//
// `integrityCheck` runs the table-scoped `PRAGMA integrity_check(<table>)` (or the whole-database
// form when the list is past half of T's tables) OUTSIDE any transaction, after the apply has
// committed: it never throws on a FAILED CHECK, only on an open error, so the caller can report the
// problem and re-render the database whole instead of losing the pass to an error.

const { DatabaseSync } = require('node:sqlite');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The parent columns an FK group references: its named `to` columns, or (when the FK names none) the
// parent's PRIMARY KEY columns in declared order. A single-column INTEGER PRIMARY KEY is the rowid
// alias, so its declared column name addresses the rowid itself.
function parentKeyColumns(target, parentTable) {
  return target.prepare(`PRAGMA main.table_xinfo(${q(parentTable)})`).all()
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
}

// The FOREIGN KEYs of one table, grouped by their `id` and ordered by `seq`: `{ parent, from, to }`,
// where `from` are the child columns and `to` the parent columns (both in the connection's own
// spelling). `to` falls back to the parent's PRIMARY KEY when the FK names no columns.
function foreignKeyGroups(target, childTable) {
  const byId = new Map();
  for (const row of target.prepare(`PRAGMA main.foreign_key_list(${q(childTable)})`).all()) {
    if (!byId.has(row.id)) byId.set(row.id, []);
    byId.get(row.id).push(row);
  }
  const groups = [];
  for (const list of byId.values()) {
    list.sort((a, b) => Number(a.seq) - Number(b.seq));
    const named = list.every((r) => r.to !== null && r.to !== undefined);
    groups.push({
      parent: list[0].table,
      from: list.map((r) => r.from),
      to: named ? list.map((r) => r.to) : parentKeyColumns(target, list[0].table),
    });
  }
  return groups;
}

// Every FK in T, keyed by the PARENT table it references: `Map<parent, Array<{ child, group }>>`. One
// pass over the schema, so the parent side costs the number of tables, not the number of rows.
function fkChildrenByParent(target, tables) {
  const map = new Map();
  for (const name of tables) {
    // A failed FK-list read propagates: skipping the table would silently drop a check.
    for (const group of foreignKeyGroups(target, name)) {
      if (!map.has(group.parent)) map.set(group.parent, []);
      map.get(group.parent).push({ child: name, group });
    }
  }
  return map;
}

// The predicate that a row of `main.<table>` (aliased) was WATCHED BY THIS APPLY, i.e. its key is
// present in the delta `d.<table>`. The key shape is the one the apply itself deletes by
// (db-delta.js deleteKeysSql): rowid, a WITHOUT ROWID primary key, or the declared key/UNIQUE on a
// rowid table. `mapName` maps a source column name to its target spelling (writeSchema renamed T).
function writtenPredicate({ key, wr = false, mapName, alias, deltaTable }) {
  const t = q(deltaTable);
  if (key.kind === 'rowid') return `${alias}.rowid IN (SELECT rowid FROM d.${t})`;
  const cols = key.columns.map(mapName);
  const list = cols.map(q).join(', ');
  if (wr) return `(${list}) IN (SELECT ${list} FROM d.${t})`;
  const on = cols.map((c) => `k.${q(c)} IS t2.${q(c)}`).join(' AND ');
  return `${alias}.rowid IN (SELECT t2.rowid FROM (SELECT ${list} FROM d.${t}) k CROSS JOIN main.${t} t2 ON ${on})`;
}

// The count of rows THIS APPLY WROTE into `childTable` that dangle: their FK columns are all NOT NULL
// (a NULL child key is exempt, MATCH SIMPLE) and no parent row matches the referenced columns. A
// whole-replaced table wrote every row it holds, so its written predicate is `1=1`.
function childSideSql({ child, group, key, wr, mapName, replaced }) {
  const written = replaced ? '1=1' : writtenPredicate({ key, wr, mapName, alias: 'c', deltaTable: child });
  const notNull = group.from.map((col) => `c.${q(col)} IS NOT NULL`).join(' AND ');
  const match = group.to.map((pcol, i) => `p.${q(pcol)} = c.${q(group.from[i])}`).join(' AND ');
  return `SELECT count(*) AS n FROM main.${q(child)} AS c`
    + ` WHERE ${written} AND ${notNull}`
    + ` AND NOT EXISTS (SELECT 1 FROM main.${q(group.parent)} AS p WHERE ${match})`;
}

// The count of rows in `child` (a table whose FK references `parent`) orphaned by THIS PASS: the child
// row is non-NULL on every FK column and matches an OLD parent key (`od.<parent>`) that no longer
// exists in `main.<parent>`. A parent key that still exists (an updated row whose key did not move)
// contributes nothing, so only genuine removals count.
// The query is DRIVEN FROM `od` (the delta's old rows, O(delta)): each removed old key is looked up in
// the child, never the reverse. Driving it from `main.<child>` would scan the whole child table, the
// O(table) cost this module exists to remove. The child lookup uses the child's own index on its FK
// columns when it has one (a child without one pays a scan per removed key, as SQLite's own check would).
function parentOrphanSql({ parent, child, group }) {
  const oldNotNull = group.to.map((pcol) => `o.${q(pcol)} IS NOT NULL`).join(' AND ');
  const stillThere = group.to.map((pcol) => `p.${q(pcol)} = o.${q(pcol)}`).join(' AND ');
  const matchOld = group.from.map((col, i) => `c.${q(col)} = o.${q(group.to[i])}`).join(' AND ');
  return `SELECT count(*) AS n FROM od.${q(parent)} AS o`
    + ` WHERE ${oldNotNull}`
    + ` AND NOT EXISTS (SELECT 1 FROM main.${q(parent)} AS p WHERE ${stillThere})`
    + ` AND EXISTS (SELECT 1 FROM main.${q(child)} AS c WHERE ${matchOld})`;
}

// T's own tables (ordinary plus shadow), never `sqlite_%`: the denominator of the "past half of T"
// fallback, read on the SAME main-qualified connection the apply uses (the deltas are attached).
function mainTables(target) {
  return [...target.prepare('PRAGMA main.table_list').all()]
    .filter((r) => (r.type === 'table' || r.type === 'shadow') && !r.name.startsWith('sqlite_'))
    .map((r) => r.name);
}

/**
 * The apply's row-scoped FOREIGN-KEY verdict, run INSIDE its transaction (so a failure ROLLS BACK).
 * Throws with the SAME `<db> (<table>)` message the scoped check used, naming the written child
 * that dangles (CHILD side) or the child the pass orphaned (PARENT side).
 *
 * @param {{ target: object, targetDb: string, changed: Array<object>, maps: object, written: Set<string> }} input
 *   `target` is the OPEN apply connection (with `d` / `od` attached), `changed` the per-table op list
 *   `applyDelta` holds, `maps` the brand maps, and `written` the written-table set.
 * @returns {{ scope: 'rows'|'whole', fkMs: number, fkRows: number|null, replacedFkTables: string[] }}
 *   `scope` is `whole` when the written set was past half of T's tables (the whole-database form ran);
 *   `fkRows` is the number of delta rows the row-scoped proof examined (`null` under `scope: whole`);
 *   `replacedFkTables` names the whole-replaced tables whose parent side took a table-scoped child check.
 */
function runRowChecks({ target, targetDb, changed, maps, written }) {
  const started = Date.now();
  const mapName = (maps && maps.mapName) || ((name) => name);
  const all = mainTables(target);
  if (written.size * 2 > all.length) {
    if (target.prepare('PRAGMA main.foreign_key_check').all().length) throw new Error(`foreign_key_check failed on ${targetDb}`);
    return { scope: 'whole', fkMs: Date.now() - started, fkRows: null, replacedFkTables: [] };
  }
  const childrenOf = fkChildrenByParent(target, all);
  const replacedFkTables = [];
  let fkRows = 0;
  for (const c of changed) {
    // CHILD side: the rows this apply wrote into `c.target`, over each FK it declares.
    for (const group of foreignKeyGroups(target, c.target)) {
      const sql = childSideSql({ child: c.target, group, key: c.key, wr: c.wr, mapName, replaced: !!c.replaced });
      if (Number(target.prepare(sql).get().n) > 0) throw new Error(`foreign_key_check failed on ${targetDb} (${c.target})`);
    }
    // The rows this table contributed to the delta: the "cost visible" number, O(delta) to read.
    fkRows += Number(target.prepare(`SELECT count(*) AS n FROM d.${q(c.target)}`).get().n);
    // PARENT side: the children whose parent keys this apply removed.
    const children = childrenOf.get(c.target) || [];
    if (c.replaced) {
      if (children.length) {
        replacedFkTables.push(c.target);
        for (const { child } of children) {
          if (target.prepare(`PRAGMA main.foreign_key_check(${q(child)})`).all().length) throw new Error(`foreign_key_check failed on ${targetDb} (${child})`);
        }
      }
      continue;
    }
    for (const { child, group } of children) {
      if (Number(target.prepare(parentOrphanSql({ parent: c.target, child, group })).get().n) > 0) throw new Error(`foreign_key_check failed on ${targetDb} (${child})`);
    }
  }
  return { scope: 'rows', fkMs: Date.now() - started, fkRows, replacedFkTables: replacedFkTables.sort() };
}

/**
 * The table-scoped INTEGRITY check, run OUTSIDE the apply transaction (the apply has already
 * committed, so there is nothing to roll back; a failure is reported, never thrown). Opens T, then runs
 * `PRAGMA main.integrity_check(<table>)` for each listed table, or the whole-database form when the
 * list is past half of T's tables. A failed check, and a page so corrupt the PRAGMA
 * itself raises SQLITE_CORRUPT, are both reported in `failed`.
 *
 * @param {{ targetDb: string, tables: string[] }} input
 * @returns {{ ok: boolean, tables: number, ms: number, failed: Array<{table: string|null, problems: string[]}> }}
 *   `failed` is empty when every check returned `ok`; `table` is null for the whole-database form,
 *   which cannot attribute a page to one table.
 */
function integrityCheck({ targetDb, tables }) {
  const started = Date.now();
  // READ-ONLY on purpose: this is a proof, never a write, and a read-only open REFUSES a path that does
  // not exist (the default open would silently CREATE an empty database there and report it `ok`).
  const db = new DatabaseSync(targetDb, { readOnly: true }); // an OPEN error propagates: nothing to report from a T we cannot open
  try {
    const all = mainTables(db);
    const failed = [];
    if (tables.length * 2 > all.length) {
      let rows = null;
      try {
        rows = db.prepare('PRAGMA main.integrity_check').all();
      } catch (error) {
        // REPORT: the whole-database PRAGMA raising IS the failed check; `table` is null because the
        // page cannot be attributed to one table.
        failed.push({ table: null, problems: [String((error && error.message) || error)] });
      }
      if (rows && !(rows.length === 1 && rows[0].integrity_check === 'ok')) {
        failed.push({ table: null, problems: rows.map((r) => String(r.integrity_check)) });
      }
      return { ok: failed.length === 0, tables: all.length, ms: Date.now() - started, failed };
    }
    for (const name of tables) {
      let rows;
      try {
        rows = db.prepare(`PRAGMA main.integrity_check(${q(name)})`).all();
      } catch (error) {
        // REPORT: a page this corrupt makes the PRAGMA itself raise; that IS a failed check on `name`.
        failed.push({ table: name, problems: [String((error && error.message) || error)] });
        continue;
      }
      if (rows.length !== 1 || rows[0].integrity_check !== 'ok') failed.push({ table: name, problems: rows.map((r) => String(r.integrity_check)) });
    }
    return { ok: failed.length === 0, tables: tables.length, ms: Date.now() - started, failed };
  } finally {
    try { db.close(); } catch { /* expected: the read connection is done with */ }
  }
}

module.exports = { runRowChecks, integrityCheck };
