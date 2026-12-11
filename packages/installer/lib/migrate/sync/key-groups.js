'use strict';

// The GROUP-SCOPED
// "quiet" check for a unique-key set-aside table.
//
// WHY. `closure.js`'s static census marks a table `unique_key_set_aside` from the SCHEMA alone (a
// declared UNIQUE/PRIMARY key whose columns a value class rewrites), and copies such a table WHOLE
// into the delta so the run's cross-row step sees every group. On a large home that is what makes a
// window pass cost hours: one source table of ~1.2M rows (a UNIQUE key whose columns carry a
// `tag`-class cell) is re-rendered whole on EVERY pass while the page delta found a few thousand
// candidate rows.
//
// WHY A GROUP-SCOPED ANSWER IS EXACT (key-collision.js, THE RULE). A colliding group is a set of rows
// whose REWRITTEN key tuple is equal and which hold MORE THAN ONE distinct ORIGINAL tuple; the kept row
// is the group's lowest rowid, and every loser is classified only against its own group. The set-aside
// decision for a table is therefore a function of the groups its rows fall into and of nothing else in
// the table. A row that did not change (and did not appear or disappear) this window cannot change any
// group's classification, so a delta that carries only the CANDIDATE rows is sound exactly when every
// group a candidate row lands in holds at most one distinct ORIGINAL tuple, in BOTH snapshots.
//
// WHAT THIS MODULE ANSWERS. For one table and one moved key:
//   1. the TOUCHED rewritten tuples: the rewritten key tuple of every candidate row, read by rowid from
//      the NEW snapshot (`candNew`) and from the OLD base snapshot (`candOld`);
//   2. for each touched tuple, the DISTINCT ORIGINAL tuples that rewrite onto it, in the NEW snapshot
//      and in the OLD one. Each side is read DIRECTLY, by a key-columns-only pass over that snapshot
//      (which SQLite serves from the covering UNIQUE index when one exists), so the set is exactly the
//      rows of that snapshot -- nothing is derived from the other side;
//   3. the table is QUIET when every touched tuple has at most one distinct original tuple in BOTH
//      snapshots. A NULL-riddled tuple never collides (as in `scanKey`), so it is skipped.
//
// THE DEPENDENT GUARD. A quiet table keeps its candidate rows as plain deltas, so every table the WHOLE
// path would have dragged along (a declared FOREIGN KEY child, a declared SOFT REFERENCES reader) is
// read from its own candidates instead. A base run may already have set a loser aside and deleted its
// dependent rows; a dependent row that CHANGES this window would then be re-inserted beside a parent
// that is gone -- a divergence from a full render (silent where the reference is undeclared, an apply
// failure where it is a declared FOREIGN KEY). So a table whose closure holds a candidate-bearing
// dependent is NOT quiet: it keeps today's whole re-render. The closure is the same edge walk the whole
// path uses (`closure.closureOf`), never a second copy of the rule.
//
// COUNTS ONLY. This module reports counts and table names, never a cell value.

const keyCollision = require('../key-collision');
const closure = require('./closure');

// The bundled key list the run falls back to when its caller declares none -- the same fallback
// `closure.js`'s census and `engine.js`'s own scan take, so a table the census called
// `unique_key_set_aside` from that list is reachable here too (a null manifest must never silently
// disable this module: that would keep every pass whole with no evidence anywhere).
const DEFAULT_UNIQUE_KEYS = require('../unique-keys.json');

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const enc = keyCollision.enc;
const identity = (value) => value;
const EMPTY = new Set();

// engine.js VALUE_CLASSES: the classes whose cells the run REWRITES (a `json` column arrives as an
// object declaration and is handled beside them). The list is copied here the same way closure.js copies
// REWRITING_CLASSES/KEY_MOVING_CLASSES for its census; `leafMapFor` THROWS for a class it does not
// carry, so a class added upstream is loud here instead of being silently treated as the identity.
// `kv-key` is on the list because engine.js has it there, but `keySpecsFor` never asks for its map: a
// kv-key key belongs to the kv-store rule (see the exclusion there).
const VALUE_CLASSES = new Set(['tag', 'identity', 'path', 'json', 'legacy-default', 'legacy-title', 'slug-prefix', 'slug-label', 'kv-key', 'mcp-tokens']);

// The declared cross-row tables that are NOT the unique-key rule's: a table on one of these lists keeps
// today's whole re-render whatever its census reason says. The census records ONE reason per table (the
// first found), so a table that is BOTH a moved-unique-key table and, say, a declared soft-reference
// reader would otherwise be judged here on the key rule alone. The lists are closure.js's own, so this
// module spells no second copy of them.
const OTHER_CROSS_ROW = new Set([
  ...closure.HISTORY_FINGERPRINT_TABLES,
  ...closure.SESSIONS_CONSOLIDATE_TABLES,
  ...closure.SOFT_REF_TABLES,
  ...closure.IDENTITY_TABLES,
]);

/** One declaration's class: a bare string, or an object's `class` field. */
function classOf(value) {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' ? value.class : undefined;
}

/** The value map of one column class (engine.js `leafMap`; the maps object owns every spelling). */
function leafMapFor(maps, cls) {
  if (cls === 'tag') return maps.mapValue;
  if (cls === 'identity') return maps.mapIdentity;
  if (cls === 'legacy-default') return maps.mapLegacyDefault;
  if (cls === 'legacy-title') return maps.mapLegacyTitle;
  if (cls === 'slug-prefix') return maps.mapSlugPrefix;
  if (cls === 'slug-label') return maps.mapSlugLabel;
  if (cls === 'kv-key') return maps.mapKvKey;
  if (cls === 'mcp-tokens') return maps.mapMcpTokens;
  if (cls === 'path') {
    if (!maps.mapPath) throw new Error('key-groups: maps.mapPath is missing: createMaps needs fromHome and toHome for a path column');
    return maps.mapPath;
  }
  throw new Error(`key-groups: no leaf map for class ${cls}`);
}

/** The rewrite of one declared column, or `null` when this run copies the column verbatim. */
function columnRewrite(declaration, maps) {
  if (typeof declaration === 'string') return VALUE_CLASSES.has(declaration) ? leafMapFor(maps, declaration) : null;
  if (declaration && typeof declaration === 'object' && declaration.class === 'json') return maps.makeJsonMap(declaration.paths || {});
  return null;
}

/** One table's column names, or [] for a table this connection cannot describe. */
function columnsOf(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${q(table)})`).all().map((row) => row.name);
  } catch {
    return []; // HANDLE: an undescribable table has no key this module can check
  }
}

/**
 * The moved keys of one table, each with its per-column rewrite in KEY-COLUMN order.
 *
 * The key set is the TARGET's and the columns are the SOURCE's, exactly as the engine's own scan reads
 * them (`keyCollision.targetKeysFor`): a key this build has, whose source columns all exist, and which
 * holds at least one column this run rewrites.
 *
 * @returns {Array<{ key: string, columns: string[], rewrites: Function[] }>}
 */
function keySpecsFor({ uniqueKeys, dbFile, maps, table, columns, decl }) {
  const rewritten = new Map();
  for (const name of columns) {
    const cls = classOf((decl || {})[maps.mapName(name)]);
    // engine.js `keyCollisionsForTable` excludes `kv-key` from `isRewritten`, and this module must read
    // the SAME key set the full render scans: the kv-store rule (kv-collision.js) owns every kv key with
    // its own flags, refusal and journal, and a key it owns must never be claimed by this check too.
    if (cls === 'kv-key') continue;
    const fn = columnRewrite((decl || {})[maps.mapName(name)], maps);
    if (fn) rewritten.set(name, fn);
  }
  const specs = keyCollision.targetKeysFor({
    uniqueKeys: uniqueKeys || DEFAULT_UNIQUE_KEYS,
    dbFile,
    mapName: maps.mapName,
    table,
    columns: columns.map((name) => ({ name })),
    isRewritten: (column) => rewritten.has(column),
  });
  // A per-origin clock key (`keyCollision.CLOCK_TABLES`) is NEVER set aside: the run REFUSES its groups.
  // A table carrying one keeps today's whole re-render, so the refusal still happens where the plan
  // makes it today (the same `isClockKey` call engine.js's own scan makes, on the same key spelling).
  return specs
    .filter((spec) => !keyCollision.isClockKey(maps.mapName(table), spec.key.split(', ')))
    .map((spec) => ({ key: spec.key, columns: spec.columns, rewrites: spec.columns.map((column) => rewritten.get(column) || identity) }));
}

/** The rewritten-key tuple id of one read key row, or null when the tuple carries a NULL (never a collision). */
function tupleIdOf(row, rewrites) {
  const values = rewrites.map((fn, i) => fn(row[`__k${i}`]));
  if (values.some((value) => value === null || value === undefined)) return null;
  return JSON.stringify(values.map(enc));
}

/** The ORIGINAL-key tuple id of one read key row, for the distinct-original count of a group. */
function originalIdOf(row, keyColumns) {
  return JSON.stringify(keyColumns.map((column, i) => enc(row[`__k${i}`])));
}

const keySelect = (keyColumns) => keyColumns.map((column, i) => `${q(column)} AS __k${i}`).join(', ');

/** Every TOUCHED rewritten tuple of one side: the candidate rowids read by rowid through the table's key. */
function touchedTuples({ db, prefix, table, spec, rowids, batch }) {
  const out = new Set();
  if (!rowids || !rowids.length) return out;
  const select = keySelect(spec.columns);
  for (let i = 0; i < rowids.length; i += batch) {
    const slice = rowids.slice(i, i + batch);
    const holes = new Array(slice.length).fill('?').join(', ');
    const sql = `SELECT ${select} FROM ${prefix}${q(table)} WHERE rowid IN (${holes})`;
    for (const row of db.prepare(sql).all(...slice)) {
      const id = tupleIdOf(row, spec.rewrites);
      if (id !== null) out.add(id);
    }
  }
  return out;
}

/**
 * For every touched tuple of ONE side, the DISTINCT ORIGINAL tuples that rewrite onto it.
 *
 * A single key-columns-only pass over the snapshot (no rowid, so SQLite can serve it from a covering
 * UNIQUE index -- `SCAN <table> USING COVERING INDEX <the key>`): a row whose rewritten tuple is not
 * touched is dropped as soon as its tuple is built, so the memory is bounded by the touched tuples.
 */
function groupOriginals({ db, prefix, table, spec, touched }) {
  const groups = new Map();
  if (!touched.size) return groups;
  const stmt = db.prepare(`SELECT ${keySelect(spec.columns)} FROM ${prefix}${q(table)}`);
  for (const row of stmt.iterate()) {
    const id = tupleIdOf(row, spec.rewrites);
    if (id === null || !touched.has(id)) continue;
    let seen = groups.get(id);
    if (!seen) { seen = new Set(); groups.set(id, seen); }
    seen.add(originalIdOf(row, spec.columns));
  }
  return groups;
}

/**
 * The tables the WHOLE path would drag along with `table` (its closure) that carry page candidates this
 * window. A non-empty answer keeps the table whole (see THE DEPENDENT GUARD above).
 *
 * @returns {string[]} source table names, sorted.
 */
function candidateBearingClosure({ db, table, reason, candidates }) {
  if (!candidates || !candidates.size) return [];
  const out = [];
  for (const name of closure.closureOf({ db, seeds: new Map([[table, reason]]) }).keys()) {
    if (name === table) continue; // the table itself is the one under test
    if (candidates.has(name)) out.push(name);
  }
  return out.sort();
}

/**
 * The quiet verdict for ONE table and one moved key.
 *
 * @returns {{ quiet: boolean, touched: number, groups: number }} `groups` counts the touched tuples that
 *   hold more than one distinct ORIGINAL tuple in either snapshot (0 means quiet).
 */
function checkTable({ db, oldPrefix = 'o.', table, spec, candNew = [], candOld = [], batch = 2000 }) {
  const touched = new Set();
  for (const id of touchedTuples({ db, prefix: '', table, spec, rowids: candNew, batch })) touched.add(id);
  for (const id of touchedTuples({ db, prefix: oldPrefix, table, spec, rowids: candOld, batch })) touched.add(id);
  if (!touched.size) return { quiet: true, touched: 0, groups: 0 };
  const newGroups = groupOriginals({ db, prefix: '', table, spec, touched });
  const oldGroups = groupOriginals({ db, prefix: oldPrefix, table, spec, touched });
  let groups = 0;
  for (const id of touched) {
    if ((newGroups.get(id) || EMPTY).size > 1 || (oldGroups.get(id) || EMPTY).size > 1) groups += 1;
  }
  return { quiet: groups === 0, touched: touched.size, groups };
}

/**
 * Every table of this census whose ONLY cross-row reason is `unique_key_set_aside` and which may travel
 * as a plain delta this pass.
 *
 * A table with no page candidates, or a WITHOUT ROWID table (whose page delta carries the whole table
 * anyway), is not considered: there is nothing to save. A table with any OTHER census reason never
 * reaches the `unique_key_set_aside` filter (the census records one reason per table), and a table on
 * one of closure.js's declared cross-row lists is passed over as well, whatever its reason. A `null`
 * `uniqueKeys` falls back to the bundled manifest, exactly as the census and the engine's own scan do.
 *
 * @param {{ db: object, oldPrefix?: string, census: Array<{table: string, reason: string}>, classes: object,
 *   maps: object, dbFile: string, uniqueKeys?: object|null, candidates?: Map<string, object>|null,
 *   info?: Map<string, object>|null, batch?: number }} input `db` is one read-only connection on the NEW
 *   snapshot with the OLD one attached under `oldPrefix`; `candidates` is the page delta's per-table map.
 * @returns {Array<{ table: string, quiet: boolean, reason: string, candidates: number, groups: number, dependents?: string[] }>}
 */
function quietTables({ db, oldPrefix = 'o.', census, classes, maps, dbFile, uniqueKeys = null, candidates = null, info = null, batch = 2000 }) {
  const declared = closure.declaredTables({ classes, maps, dbFile });
  const out = [];
  for (const item of census || []) {
    if (!item || item.reason !== 'unique_key_set_aside') continue;
    const table = item.table;
    // A table with any OTHER declared cross-row trait as well is unchanged (whole): its rows are not the
    // key rule's to judge alone (see OTHER_CROSS_ROW).
    if (OTHER_CROSS_ROW.has(table)) continue;
    const cand = candidates ? candidates.get(table) : null;
    if (!cand || cand.kind !== 'rowid') continue; // no candidates, or a WITHOUT ROWID table (filled whole already)
    const entry = info ? info.get(table) : null;
    if (entry && entry.wr) continue; // a WITHOUT ROWID table has no rowid candidate to filter on
    const columns = columnsOf(db, table);
    if (!columns.length) continue;
    const specs = keySpecsFor({ uniqueKeys, dbFile, maps, table, columns, decl: declared[maps.mapName(table)] });
    if (!specs.length) continue;
    const dependents = candidateBearingClosure({ db, table, reason: item.reason, candidates });
    if (dependents.length) {
      out.push({ table, quiet: false, reason: 'unique_key_set_aside', candidates: (cand.candNew || []).length + (cand.candOld || []).length, groups: 0, dependents });
      continue;
    }
    let groups = 0;
    let touched = 0;
    for (const spec of specs) {
      const verdict = checkTable({ db, oldPrefix, table, spec, candNew: cand.candNew, candOld: cand.candOld, batch });
      groups += verdict.groups;
      touched += verdict.touched;
      if (!verdict.quiet) break; // one colliding key keeps the table whole; no other key can undo it
    }
    out.push({
      table,
      quiet: groups === 0,
      reason: groups === 0 ? 'unique_key_quiet' : 'unique_key_set_aside',
      candidates: (cand.candNew || []).length + (cand.candOld || []).length,
      groups,
      touched,
    });
  }
  return out;
}

module.exports = { quietTables, checkTable, keySpecsFor, candidateBearingClosure };
