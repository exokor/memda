'use strict';

// The named fallback:
// what the delta path may do with a virtual table and the SHADOW tables its rows actually live in.
//
// The full render never writes either: the whole file is copied by `VACUUM INTO` (engine.js:1373), and
// `PRAGMA table_list`'s `type` -- 'virtual' for the table itself, 'shadow' for the tables a module
// creates to hold its rows (engine.js:179-189) -- turns into "never row-scanned" (`rowScannable`,
// engine.js:189), which `writeValues` honours (engine.js:1194) and `collectBrandTokenDdl` reports
// instead of rewriting (engine.js:618). A virtual table and its shadow tables therefore reach the
// target byte for byte; the only module with a REBUILD rule is fts5 (`rebuildDerived`, engine.js:1289),
// whose index is derived from a content table the engine rewrites.
//
// A module this build cannot load is no different from one it can: its rows are its shadow tables' too.
// So the delta path carries a non-fts5 virtual table the same way the full render does -- skip the
// virtual table itself (its rows are not its own) and diff its shadow tables as ordinary rowid /
// WITHOUT ROWID tables. Two conditions keep that sound, and both are answered from the SCHEMA alone
// (no cell is read): the module is one this build can vouch for, and its shadow tables can be FOUND. A
// virtual table that fails either has no row set this build can diff, and the whole database then falls
// back to `full` with reason `virtual_unsupported:<table>` -- the named fallback keeps.
//
// The shadow tables are found by NAME (`<virtual>_<suffix>`), the same shape `ftsTables` uses in
// db-delta.js, rather than by `PRAGMA table_list`'s 'shadow' tag alone: a module's shadow tables are
// tagged 'shadow' only while the module is loaded in the connection that reads the schema, and the
// delta path reads SQLite's own answer for a table this build never opens through its module.

// The virtual-table MODULES whose shadow-table row set this build carries as a delta. `vec0` is the
// sqlite-vec family the real databases hold (`embedding_vec_<key>`, packages/agent/embeddings.js:1284), and its
// shadow tables are the documented, stable `<name>_chunks` / `<name>_rowids` / `<name>_info` /
// `<name>_vector_chunksNN` set (embeddings.js:1337-1343). Any OTHER non-fts5 module keeps the named
// fallback: this build cannot say what rows the module holds, and tests/migrate-sync-db.test.js pins
// `USING rtree` to `virtual_unsupported:<table>`.
const CARRYABLE_MODULES = new Set(['vec0']);

// The module a virtual table's DDL names (`USING <module>`, quoted or bare).
function moduleOf(sql) {
  const m = /\bUSING\s+(?:"([^"]+)"|'([^']+)'|\[([^\]]+)\]|([A-Za-z_][\w$]*))/i.exec(sql || '');
  return ((m && (m[1] || m[2] || m[3] || m[4])) || '').toLowerCase();
}

// The shadow table names of ONE virtual table: every table named `<virtual>_<suffix>`.
function shadowNames(db, name) {
  const out = [];
  for (const row of db.prepare('PRAGMA table_list').all()) {
    if (row.name === name || row.name.startsWith('sqlite_')) continue;
    if (row.name.startsWith(`${name}_`)) out.push(row.name);
  }
  return out;
}

/**
 * Every virtual table in the snapshot, in sqlite_master order, with the module its DDL names and the
 * shadow tables it owns. The module is what decides whether this build can reproduce the table's state
 * at all (see the header).
 *
 * @param {import('node:sqlite').DatabaseSync} db a connection to the snapshot
 * @returns {Array<{name: string, module: string, shadow: string[]}>}
 */
function virtualTables(db) {
  const out = [];
  for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql LIKE '%VIRTUAL TABLE%'").all()) {
    out.push({ name: row.name, module: moduleOf(row.sql), shadow: shadowNames(db, row.name) });
  }
  return out;
}

/**
 * The FIRST virtual table the delta path cannot carry, or `null` when it can carry every one of them.
 *
 * A table is carryable when its module is one whose shadow-table row set this build can vouch for
 * (`CARRYABLE_MODULES`) AND its shadow tables were found. fts5 is decided by its own rule in
 * db-delta.js (`ftsShadowSkip`), never here: its shadow tables are either rebuilt on the target from
 * the target's own content table or travel as an exact row delta, and neither is this module's business.
 *
 * @param {Array<{name: string, module: string, shadow: string[]}>} tables `virtualTables(db)`
 * @returns {string|null}
 */
function uncarryable(tables) {
  for (const table of tables) {
    if (table.module === 'fts5') continue;
    // An unknown module: this build cannot say what rows the module holds or where it keeps them, so
    // the whole database falls back to a full render (the `virtual_unsupported:<table>`).
    if (!CARRYABLE_MODULES.has(table.module)) return table.name;
    // A carryable module with no shadow tables to diff has no row set here either: same fallback.
    if (!table.shadow.length) return table.name;
  }
  return null;
}

module.exports = { virtualTables, uncarryable, moduleOf, CARRYABLE_MODULES };
