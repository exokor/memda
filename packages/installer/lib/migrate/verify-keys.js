'use strict';

// The KEYED
// restriction the window's delta verify runs.
//
// verify-dbs streams every row of both sides ORDER BY primary key; that is too slow to run
// whole inside the window. The window still has to prove no data loss, but it may prove it over the DELTA:
// the caller passes, per changed table, the CANDIDATE SOURCE ROWIDS its page pass derived, and
// this module turns them into two SQL predicates -- one for the source scan, one for the migrated
// scan -- so the verifier's bucket/narrowing machinery compares only those rows and reports mismatches
// in the same `{table, pk, column, kind}` shape, never a cell value.
//
//   source side  `rowid IN (SELECT r FROM <temp table>)`
//     The candidate rowids are loaded into a TEMP TABLE (one INTEGER PRIMARY KEY row each) and the
//     source query is restricted by it -- never a giant literal `IN (...)` list. The temp
//     database is the "attached temp DB"; this Node's node:sqlite refuses a write to
//     `ATTACH ':memory:'` on a read-only handle ("attempt to write a readonly database") but allows
//     `CREATE TEMP TABLE`, which is the same temporary store, so that is what is used here.
//
//   target side  the table's VERIFIER KEY
//     scanTable already orders a table by its declared PRIMARY KEY columns, or by `rowid` when it
//     declares none -- that IS the verifier key. The target is restricted by it, using the PROJECTED
//     key values of the restricted SOURCE rows (the source is projected through its own value map, so
//     a mapped primary key -- a path or a kv key -- still addresses the migrated row). A candidate
//     rowid the source no longer holds is a DELETION: for a rowid-keyed table its rowid is the key, so
//     it is carried into the target restriction too, and a row the migration failed to delete reads as
//     `extra_row`. For a table with a declared key the deleted row's key lives only in the pre-window
//     snapshot (not in the source), so it is not addressable here and is proved by the page-scan count
//     proof (count-proof.js) instead -- see keyedRestrictions.
//
// This module is a LEAF sibling of verify.js (node:sqlite APIs only; it requires no migrator module),
// so verify.js keeps its independence from the migrator and stays inside the repository's file-size cap.

/** A SQL identifier, quoted. */
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// Temp-table names: one per (table, side), derived from the source table name. Two tables whose names
// sanitize alike are harmless -- a table's restriction is built and consumed synchronously inside one
// compareTable call, and each call DROPs first.
function tempName(srcTable, side) {
  return `k_${String(srcTable).replace(/[^A-Za-z0-9_]/g, '_')}_${side}`;
}

/** Load candidate rowids into a TEMP TABLE of one INTEGER PRIMARY KEY row each, and return its name. */
function putRowids(db, name, rowids) {
  db.exec(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
  db.exec(`CREATE TEMP TABLE ${quoteIdent(name)} (r INTEGER PRIMARY KEY)`);
  const ins = db.prepare(`INSERT OR IGNORE INTO ${quoteIdent(name)}(r) VALUES (?)`);
  for (const rowid of rowids) ins.run(rowid);
  return name;
}

/** Load key tuples (arrays of column values) into a TEMP TABLE of one column each, and return its name. */
function putTuples(db, name, arity, tuples) {
  db.exec(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
  const cols = Array.from({ length: arity }, (_, i) => `c${i}`).join(', ');
  db.exec(`CREATE TEMP TABLE ${quoteIdent(name)} (${cols})`);
  const placeholders = Array.from({ length: arity }, () => '?').join(', ');
  const ins = db.prepare(`INSERT INTO ${quoteIdent(name)} VALUES (${placeholders})`);
  for (const tuple of tuples) ins.run(...tuple);
  return name;
}

/**
 * The two restriction predicates for ONE compared table in a keys run.
 *
 * @param {object} o
 * @param {object} o.src          the open SOURCE database (a staged copy)
 * @param {object} o.dst          the open migrated database
 * @param {string} o.srcTable     the SOURCE table name
 * @param {string} o.dstTable     the migrated (CURRENT) table name
 * @param {string[]} o.srcCols    the source columns, in verifier order
 * @param {string[]} o.srcPkCols  the source's declared PRIMARY KEY columns ([] -> the rowid is the key)
 * @param {string[]} o.dstPkCols  srcPkCols mapped to CURRENT names (the target's key columns)
 * @param {Function[]} o.expecters  the per-column source value map, parallel to srcCols
 * @param {boolean} o.srcWr       the source table is WITHOUT ROWID
 * @param {{kind: string, rowids?: BigInt64Array|Array}} o.entry the caller's key entry for this table
 * @param {Array<Array>|null} [o.extraKeys]  target-side key tuples the EXPECTED scan adds on top of the
 *   restricted source rows -- the only such rows are the brand marker (`markerRow`, CURRENT names).
 *   The caller's expected side ALWAYS carries the marker, but the target restriction below is built from
 *   the SOURCE rows the restriction returns, so a table the migration STAMPED with a marker row the
 *   source never held (0 in the source, the source row absent from the candidate set) would restrict the
 *   target by a key set that omits `storage_brand`; the target's marker row is then never scanned,
 *   while the expected side still holds it, and the keyed path reports a `missing_row` the whole compare
 *   does not. Unioning the extras' keys into the target restriction closes exactly that gap -- and only
 *   ever ADDS target rows the whole compare would also scan, so it can neither hide nor invent a
 *   mismatch (see the caller in verify.js `compareTable`, which passes `[marker.pkValues]`).
 * @returns {{kind: string, srcRestrict: string|null, dstRestrict: string|null}}
 *   `srcRestrict` is a SQL predicate for the SOURCE scan; `dstRestrict` for the TARGET scan. Both null
 *   means a whole-table comparison (a `whole` entry, or a `rowid` entry against a WITHOUT ROWID table,
 *   which has no rowid to restrict by -- `kind` names which).
 */
function keyedRestrictions({ src, dst, srcTable, dstTable, srcCols, srcPkCols, dstPkCols, expecters, srcWr, entry, extraKeys = null }) {
  if (!entry || entry.kind !== 'rowid' || !entry.rowids) return { kind: 'whole', srcRestrict: null, dstRestrict: null };
  if (srcWr) return { kind: 'rowid_unavailable', srcRestrict: null, dstRestrict: null };
  const rowids = Array.from(entry.rowids);

  const srcTableName = putRowids(src, tempName(srcTable, 'src'), rowids);
  const srcRestrict = `rowid IN (SELECT r FROM ${quoteIdent(srcTableName)})`;

  if (!srcPkCols.length) {
    // The verifier key IS the rowid: restrict the target the same way, over ALL candidate rowids. A
    // candidate the source no longer holds is a deletion whose key is its rowid, so a row the migration
    // failed to delete is still in the restricted set and reads as `extra_row`.
    const dstTableName = putRowids(dst, tempName(dstTable, 'dst'), rowids);
    return { kind: 'rowid', srcRestrict, dstRestrict: `rowid IN (SELECT r FROM ${quoteIdent(dstTableName)})` };
  }

  // A declared PRIMARY KEY is the verifier key. Only the source rows the restriction RETURNS are
  // projected: a candidate rowid the source no longer holds has its key only in the pre-window
  // snapshot, so it is not addressable from here and is proved by the count proof.
  const pkIdx = srcPkCols.map((c) => srcCols.indexOf(c));
  const selected = srcPkCols.map(quoteIdent).join(', ');
  const present = src.prepare(`SELECT ${selected} FROM ${quoteIdent(srcTable)} WHERE ${srcRestrict}`).all();
  const tuples = present.map((row) => srcPkCols.map((col, i) => expecters[pkIdx[i]](row[col])));
  // The expected side's EXTRA rows (the brand marker) are not source rows, so the target must be
  // restricted by their keys too, or the target's own marker row falls outside the scan while the
  // expected side keeps it (the false `missing_row` this parameter removes). They are already in the
  // TARGET's key spelling (markerRow builds them from dstCols), so they need no mapping here. A `rowid`
  // entry cannot carry them: the marker only exists on a table with a one-column PRIMARY KEY named
  // `key` (markerRow), which is the declared-PRIMARY-KEY branch this sits in.
  if (Array.isArray(extraKeys)) for (const tuple of extraKeys) tuples.push(tuple);
  const dstTableName = putTuples(dst, tempName(dstTable, 'dst'), dstPkCols.length, tuples);
  const dstCols = dstPkCols.map((_, i) => `c${i}`).join(', ');
  const dstRestrict = `(${dstPkCols.map(quoteIdent).join(', ')}) IN (SELECT ${dstCols} FROM ${quoteIdent(dstTableName)})`;
  return { kind: 'rowid', srcRestrict, dstRestrict };
}

// The `file:<path>?mode=ro&immutable=1` URI db-delta.js `sourceUri` builds: a read-only, LOCK-FREE open
// that reads the database as it lies and writes no `-wal`/`-shm` beside it. The window verify opens a
// STOPPED real source (`--from-staged`) through this, never a plain open: a plain open of a WAL file
// creates a `-shm` next to the source, which the migration hard limits forbid.
function immutableUri(file) {
  const escaped = String(file).replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return `file:${escaped}?mode=ro&immutable=1`;
}

/**
 * The SOURCE stager `verifyDb` reads through (`staged` is verify.js's own `withStagedSource`, passed in
 * so this module stays a leaf -- it requires no migrator module). `inPlace` reads the caller's OWN
 * private snapshot as it lies; `immutable` opens the STOPPED real source through `immutableUri`; the
 * default stages a private copy, which is what the full verifier has always done.
 */
function sourceStager({ inPlace, immutable, staged }) {
  if (inPlace) return (file, dir, fn) => fn(file);
  if (immutable) return (file, dir, fn) => fn(immutableUri(file));
  return staged;
}

module.exports = { keyedRestrictions, immutableUri, sourceStager };
