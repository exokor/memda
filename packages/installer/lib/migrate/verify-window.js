'use strict';

// The WINDOW verify.
//
// A database the page delta migrated incrementally is NOT verified by streaming both sides whole -- on
// real data that stages a multi-GB copy of the database inside the window. It is verified
// over the DELTA instead, by two independent halves:
//
//   * the KEYED verify -- verify.js's own verifier, restricted per changed table to the CANDIDATE ROWIDS
//     the page pass derived, so it compares the values of exactly the rows the window touched;
//   * the COUNT proof -- `count_T(map(X)) === count_S(X) - planned(X)` over the page counts of both sides
//     (count-proof.js), which is what catches a missed DELETE: a row the migration failed to
//     remove can no longer be addressed from the source's candidate list, but it still changes a count.
//
// A count mismatch is a verify failure with the SAME refusal path as a value mismatch: it is appended to
// the verifier's own `mismatches` (counts and table names only, never a cell value) and `ok` goes false,
// so `result.verify.mismatches` and the run's exit-1 refusal read exactly as they do for a value.
//
// This module is the only place the wiring lives. index.js builds one verify item per database and, when
// an item carries a `page` block, calls `windowVerifyDb` in place of `verifyDb` (dbVerifyItems /
// verifyMigrated). Every other database keeps today's full verifier, unchanged.

const { DatabaseSync } = require('node:sqlite');
const { countProof } = require('./sync/count-proof');
const { immutableUri } = require('./verify-keys');
// The engine's own storefront tables and marker key, so the count proof's accounting cannot drift with
// the code that writes the row (verify-marker.js requires nothing, so this module stays a leaf).
const { MARKER_TABLES, MARKER_KEY } = require('./verify-marker');

/** A SQL identifier, quoted. */
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// The page-delta verify info for every database the run migrated through the page path, keyed by the
// SOURCE entry name (`entry.name`). A run that kept today's path (run 0, a base with no artifacts, a
// `--full-checks` pass, a full fallback) has no `page` on any database, so the map is empty and every
// item is verified full. The block is `{ keys, sourceCounts, inPlace }` (see run.js / from-staged.js).
function pageByEntry(result) {
  const out = new Map();
  for (const db of (result && result.dbs) || []) {
    if (db && db.page && db.page.keys) out.set(db.file, db.page);
  }
  return out;
}

// Attach the migrator's page block to the run's per-database result, NON-ENUMERABLY: the result object is
// also the `--json` payload (create-memda.js `JSON.stringify(result)`s it), and the block holds a Map of
// candidate ROWIDS (`BigInt64Array` values) that JSON.stringify cannot serialize and must never carry.
// The window verify reads it back through `pageByEntry`; nothing else sees it.
function attachPage(result, index, page) {
  if (!page || !result || !result.dbs || !result.dbs[index]) return;
  Object.defineProperty(result.dbs[index], 'page', { value: page, enumerable: false, configurable: true, writable: true });
}

// Open one file for the marker probe. `immutable` opens the STOPPED real source through the same
// `file:<path>?mode=ro&immutable=1` URI db-delta.js builds (read-only, no lock, no `-shm`/`-wal` beside
// it); otherwise a plain read-only open of this run's OWN private snapshot, which has no sidecar.
function openProbe(file, immutable) {
  return immutable ? new DatabaseSync(immutableUri(file), { readOnly: true }) : new DatabaseSync(file, { readOnly: true });
}

// How many `storage_brand` marker rows the table holds: a COUNT with a literal key, never a value read.
// 0 when the table (or its `key` column) is absent -- a table that is not a storefront table holds none.
function markerRowsIn(open, file, table) {
  let db = null;
  try {
    db = open(file);
    return Number(db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)} WHERE ${quoteIdent('key')} = ?`).get(MARKER_KEY).n);
  } catch {
    return 0; // HANDLE: no such table/column, or an unreadable file, reads as "no marker row"
  } finally {
    if (db) { try { db.close(); } catch { /* expected: a handle whose probe failed may already be unusable */ } }
  }
}

// The NET planned row delta the count proof must expect beyond the set-aside/kv drops: the engine upserts
// ONE `storage_brand` row into every storefront table (`settings`, `brain_metadata`) of a migrated
// database, whatever the source held (engine.js `stampBrandMarker` / verify-marker.js). A storefront table
// the SOURCE left without that row therefore holds one MORE row in the target, so its planned count is
// NEGATIVE and `count_T === count_S - planned` still balances. Nothing but a count is read.
function markerAdjustments({ sourceCounts, maps, srcPath, dstPath, immutable }) {
  const out = {};
  for (const sourceTable of Object.keys(sourceCounts || {})) {
    const current = maps.mapName(sourceTable);
    if (!MARKER_TABLES.includes(current)) continue;
    const inSource = markerRowsIn((file) => openProbe(file, immutable), srcPath, sourceTable);
    const inTarget = markerRowsIn((file) => openProbe(file, false), dstPath, current);
    const added = inTarget - inSource;
    if (added) out[sourceTable] = -added;
  }
  return out;
}

// The rows the plan INTENTIONALLY removed, per SOURCE table -- what the count proof subtracts. They come
// off the database's own two drop records: the unique-key set-aside rows (`item.setAsideDrops`, keyed by
// the table's CURRENT spelling) and the kv-key resolutions (`item.kvResolutions`, keyed by the SOURCE
// spelling). Both are count-free of values: a resolution drops exactly one row. A net value may be
// negative, for the storefront tables the migration ADDS a brand-marker row to.
function plannedDrops({ item, sourceCounts, maps, srcPath = null, dstPath = null, immutable = false }) {
  const drops = {};
  const setAside = Array.isArray(item.setAsideDrops) ? item.setAsideDrops : [];
  const kv = Array.isArray(item.kvResolutions) ? item.kvResolutions : [];
  for (const sourceTable of Object.keys(sourceCounts || {})) {
    const current = maps.mapName(sourceTable);
    let n = 0;
    for (const drop of setAside) if (drop.table === current) n += Number(drop.count) || 0;
    for (const resolution of kv) if (resolution.table === sourceTable) n += 1;
    drops[sourceTable] = n;
  }
  if (srcPath && dstPath) {
    const added = markerAdjustments({ sourceCounts, maps, srcPath, dstPath, immutable });
    for (const [table, n] of Object.entries(added)) drops[table] = (drops[table] || 0) + n;
  }
  return drops;
}

/**
 * One database's window verify. `args` is verifyMigrated's own verifyDb argument object (srcPath,
 * dstPath, dbFile, classes, brand, fromHome, toHome, ...); `page` is the migrator's `{ keys,
 * sourceCounts, inPlace }` block. Returns the verifier's own result with a `counts` block added and any
 * count mismatch appended to `mismatches`.
 *
 * `inPlace` is true only for `--sync`, whose source is this run's OWN private snapshot (read as it lies);
 * otherwise the source is the STOPPED real home (`--from-staged`), opened read-only and lock-free, never a
 * plain open (a plain open of a WAL file writes a `-shm` beside the real source, which the limits forbid).
 *
 * @param {{ item: object, page: object, maps: object, args: object, verifyDb: Function }} o
 */
function windowVerifyDb({ item, page, maps, args, verifyDb }) {
  const immutable = page.inPlace !== true;
  const result = verifyDb({ ...args, keys: page.keys, inPlace: page.inPlace === true, immutable });
  const drops = plannedDrops({ item, sourceCounts: page.sourceCounts, maps, srcPath: args.srcPath, dstPath: args.dstPath, immutable });
  const counts = countProof({ sourceCounts: page.sourceCounts, targetFile: args.dstPath, maps, drops });
  result.counts = { ok: counts.ok, tables: counts.tables };
  for (const table of counts.tables) {
    if (table.ok) continue;
    // Counts and table names only: the same `{table, pk, column, kind}` shape a value mismatch uses, with
    // the counts in the count's own fields. Never a cell value.
    result.mismatches.push({ table: table.table, pk: null, column: null, kind: 'count', source: table.source, drops: table.drops, target: table.target });
  }
  if (!counts.ok) result.ok = false;
  return result;
}

module.exports = { pageByEntry, attachPage, windowVerifyDb, plannedDrops, markerAdjustments };
