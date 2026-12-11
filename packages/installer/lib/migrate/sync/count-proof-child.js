'use strict';

// The child half of `pageCounts` (./count-proof.js): the per-table ROW COUNT read from a quiescent
// database's PAGES.
//
// verify.js streams every row of both sides to prove no data loss; the window instead proves the SAME
// thing with counts: source rows (read from the source's page pass) minus the plan's intentional drops
// must equal the target's rows, counted the same way. `scanPages` runs on worker threads and is
// ASYNC, while every caller in this migrator is synchronous, so the pass runs HERE, in a child the
// parent waits on with `execFileSync` -- exactly the `backupInto` pattern (../backup.js).
//
// argv: <this file> <file>. The database is opened read-only through a `file:` URI with `immutable=1`,
// so nothing is written beside it (a plain read-only open of a WAL database still creates a
// `-wal`/`-shm`); `scanPages` itself REFUSES a non-empty `-wal`, so a database with pending frames is
// a named refusal, never a silently stale count. A failure is the child's own message on stderr and a
// non-zero exit; the parent re-throws it.
//
// Counts: the owner of every page is the root page of the b-tree that reaches it (page-map
// `pageOwners`), so a table's leaves are exactly the pages whose owner is its own root page. A table
// leaf carries one row per cell -- type 13 for a rowid table, type 10 for a WITHOUT ROWID table, whose
// b-tree IS an index -- so the table's row count is the sum of `ncell` over its table-leaf pages. An
// index b-tree's pages are owned by the index's own root, never the table's, so they are never
// counted. Counts only: no cell, rowid or value is ever read into the result.

const { DatabaseSync } = require('node:sqlite');
const { scanPages, pageOwners } = require('./page-map');

// The read-only URI (db-delta.js's rule): a plain path is escaped so `%`, `?` and `#` stay literal,
// and `immutable=1` keeps SQLite from creating a `-wal`/`-shm` beside a file we only read.
function sourceUri(file) {
  const escaped = String(file).replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `file:${escaped}?mode=ro&immutable=1`;
}

// Every REAL table's root page (a virtual table has rootpage 0, and a shadow table is a real table
// like any other), with whether it is WITHOUT ROWID: the two facts pageOwners and the leaf-type rule
// need.
function tableRoots(db) {
  const wr = new Map(db.prepare('PRAGMA table_list').all()
    .filter((row) => row.schema === 'main')
    .map((row) => [row.name, Number(row.wr) === 1]));
  return db.prepare("SELECT name, rootpage FROM sqlite_master WHERE type = 'table' AND rootpage > 0 AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map((row) => ({ name: row.name, rootpage: Number(row.rootpage), withoutRowid: wr.get(row.name) === true }));
}

async function main() {
  const [, , file] = process.argv;
  if (!file) throw new Error('usage: count-proof-child.js <file>');
  const db = new DatabaseSync(sourceUri(file), { readOnly: true });
  let roots;
  try {
    roots = tableRoots(db);
  } finally {
    db.close();
  }

  const scan = await scanPages(file, { refuseWal: true });
  const owners = pageOwners(scan, roots);
  const tables = {};
  for (const root of roots) {
    let rows = 0;
    for (let page = 1; page <= scan.pageCount; page += 1) {
      if (owners[page] !== root.rootpage) continue;
      const type = scan.types[page - 1];
      // A rowid table holds rows in its leaves (13) only; a WITHOUT ROWID table is an index b-tree, whose
      // INTERIOR cells (2) hold entries too (leaf cells alone undercount).
      if (type === 13 || type === 10 || type === 2) rows += scan.ncell[page - 1];
    }
    tables[root.name] = rows;
  }
  process.stdout.write(JSON.stringify({ pageSize: scan.pageSize, pageCount: scan.pageCount, tables }));
}

main().catch((error) => {
  // REPORT: the child's whole output is this one line on stderr plus a non-zero exit; the parent
  // (count-proof.js) re-throws it as its own failure naming the file.
  process.stderr.write(`${(error && error.message) || String(error)}\n`);
  process.exitCode = 1;
});
