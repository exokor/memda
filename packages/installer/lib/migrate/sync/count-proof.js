'use strict';

// The per-table ROW-COUNT proof the window's verify runs beside the keyed verify.
//
// Source rows are read from the source's page pass (`pageCounts` over the new source), target rows from
// the same pass over the migrated T, and the proof is, per table:
//
//     count_T(map(X)) === count_S(X) - planned_drops(X)
//
// with `drops` the rows the plan INTENTIONALLY removed (kv drops, set-asides, regenerated, folded --
// the caller takes them off its own plan). COUNT S only: no cell value is read, returned or printed.
//
// Why counts can prove no data loss: the page pass counts every row of both sides (a missed insert or
// delete changes a count), so a table whose counts agree has lost nothing; the keyed verify
// (verify.js `verifyDb({keys})`) then proves the CHANGED rows' VALUES, which a count cannot.
//
// Both halves run the reader in a child process (`count-proof-child.js`), because `scanPages` is async
// and every caller here is synchronous -- the `backupInto` pattern (../backup.js).

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { immutableUri } = require('../verify-keys');

const CHILD = path.join(__dirname, 'count-proof-child.js');

// FTS5 keeps its index in two STRUCTURAL shadow tables beside one row per document (`_docsize`) and
// one row per indexed value (`_content`): `<fts>_data` holds b-tree segments and `<fts>_idx` holds
// segment-index entries. Their row counts follow the WRITE AND MERGE HISTORY, not the indexed
// documents, so two fts5 indexes holding exactly the same documents can hold a different number of
// them (so the counts differ side to side even with no row change).
// These two suffixes are the ones the count proof must not compare; every other shadow table is a
// stable count and stays compared.
const FTS5_STRUCTURE_SUFFIXES = ['_data', '_idx'];

// Every fts5 VIRTUAL table declared in `file`, by name: the same detection check-equal.js uses
// (`isVirtualSql` + `/USING\s+fts5\b/i`), read from sqlite_master so an ordinary table whose name
// happens to end in `_data`/`_idx` is never mistaken for fts5 structure.
function fts5VirtualTables(file) {
  const db = new DatabaseSync(immutableUri(file), { readOnly: true });
  try {
    const names = new Set();
    for (const row of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()) {
      if (typeof row.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql) && /USING\s+fts5\b/i.test(row.sql)) names.add(row.name);
    }
    return names;
  } finally {
    db.close();
  }
}

// The fts5 virtual table a shadow table name belongs to, or null. Detection is by the DECLARED fts5
// table (`fts5.has`), never by the suffix alone: `x_data` for an ordinary `x` is not fts5 structure.
function fts5StructureOwner(table, fts5) {
  for (const suffix of FTS5_STRUCTURE_SUFFIXES) {
    if (table.endsWith(suffix) && fts5.has(table.slice(0, -suffix.length))) return table.slice(0, -suffix.length);
  }
  return null;
}

/**
 * Per-table row counts of one QUIESCENT database, read from its pages: `{ [tableName]: rows }`.
 * Throws when the file is not a readable SQLite file, is corrupt, or has a non-empty `-wal` (a page
 * count of a database with pending WAL frames would be stale): the child's own message is the error.
 *
 * @param {string} file the database (no `-wal` beside it)
 * @returns {Object<string, number>}
 */
function pageCounts(file) {
  let stdout;
  try {
    stdout = execFileSync(process.execPath, ['--no-warnings', CHILD, String(file)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    // RETHROW: the child's own stderr is this module's failure, named with the file it could not read.
    const message = String((error && error.stderr) || (error && error.message) || error).trim() || `page count of ${file} failed`;
    const failure = new Error(message);
    failure.file = file;
    throw failure;
  }
  const parsed = JSON.parse(stdout.toString('utf8'));
  return parsed.tables;
}

/**
 * The proof: for every table the caller names, `target === source - drops`.
 *
 * A table whose name starts with `sqlite_` is SKIPPED: the source's counts come from a page walk that
 * takes every table with a root page, SQLite's own bookkeeping included (`sqlite_sequence`,
 * `sqlite_stat1`, ...), while the target's walk skips them (count-proof-child.js:42) because they are
 * not rows the migrator writes. Comparing the two would fail on every source that holds a sequence
 * counter (the symptom: `sqlite_sequence` present on the source, null on the target).
 *
 * An fts5 STRUCTURAL shadow table (`<fts>_data`, `<fts>_idx`, see FTS5_STRUCTURE_SUFFIXES) is SKIPPED
 * too, reported `skipped: 'fts5_structure'`: its rows are b-tree segments and segment-index entries,
 * whose count follows the write/merge history, not the indexed documents, so two identical indexes can
 * hold different numbers of them. Detection is by the DECLARED fts5 table in the TARGET (`mapName`
 * maps the source spelling), never by the suffix alone; `_docsize`, `_content` and `_config` are
 * ordinary counts and stay compared.
 *
 * @param {object} o
 * @param {Object<string, number>} o.sourceCounts  rows per SOURCE table (the source's page pass)
 * @param {string} o.targetFile                    the migrated database
 * @param {{mapName: Function}} o.maps             names source tables their CURRENT spelling
 * @param {Object<string, number>} [o.drops]       rows the plan intentionally removed, per SOURCE table
 * @returns {{ok: boolean, tables: Array<{table: string, sourceTable: string, target: number|null, source: number, drops: number, ok: boolean, skipped?: string}>}}
 */
function countProof({ sourceCounts, targetFile, maps, drops = null }) {
  const target = pageCounts(targetFile);
  const fts5 = fts5VirtualTables(targetFile);
  const mapName = maps && typeof maps.mapName === 'function' ? maps.mapName : (name) => name;
  const tables = [];
  let ok = true;
  for (const sourceTable of Object.keys(sourceCounts || {}).sort()) {
    if (sourceTable.startsWith('sqlite_')) continue; // SQLite's own bookkeeping: not a migratable table
    const table = mapName(sourceTable);
    const source = Number(sourceCounts[sourceTable]);
    const planned = Number((drops && drops[sourceTable]) || 0);
    const targetRows = Object.prototype.hasOwnProperty.call(target, table) ? target[table] : null;
    if (fts5StructureOwner(table, fts5) !== null) {
      // Reported on purpose: a reader sees the table was skipped, and a skip never makes `ok` false.
      tables.push({ table, sourceTable, source, drops: planned, target: targetRows, ok: true, skipped: 'fts5_structure' });
      continue;
    }
    const matches = targetRows === source - planned;
    if (!matches) ok = false;
    tables.push({ table, sourceTable, source, drops: planned, target: targetRows, ok: matches });
  }
  return { ok, tables };
}

module.exports = { countProof, pageCounts };
