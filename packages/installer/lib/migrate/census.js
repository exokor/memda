'use strict';

/*
 * census.js — the migrator's closed-world census.
 * The plan step runs it over the source data dir: every column of every table gets exactly
 * one class in column-classes.json, and a brand-bearing cell in a column the maps do NOT cover
 * refuses the migration with the column named.
 *
 * Shipped beside the migrator, so it may require ONLY node: builtins, ../brand.js and sibling files
 * in packages/installer/lib/migrate. It deliberately does NOT require maps.js or engine.js (a bug in the
 * maps must not be reproduced here): the brand detector and the name map are written from
 * ../brand.js's LEGACY/CURRENT data directly.
 *
 * Every manifest is keyed by CURRENT names, and this module's input is a SOURCE tree, so a source
 * name is looked up as mapName(name) — `classes.dbs[mapName(dbFile)]`, and the same for tables and
 * columns. The caller passes the committed manifest as-is (no re-keying); in tools mapName is the
 * identity, in an export run it renames the LEGACY spelling the source still carries.
 *
 * Privacy: this module returns COUNTS ONLY. A cell value is never returned, printed or stored —
 * `brandCells` / `homePathCells` are integers, and no code path copies a value into the result.
 *
 * The source is never opened in place: each database is staged as a private 0700 copy (the db file
 * plus its -wal, never its -shm) and the copy is removed in a finally — see stageSource below. A caller
 * that already holds a PRIVATE snapshot of the source (`--sync`'s `base.next/`) names it
 * through `readSource`: the snapshot is opened read-only in place, so a live source is never
 * byte-copied by the census (a copy taken while the services write is torn).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LEGACY, CURRENT } = require('../brand');
// The one opener that turns "this is not a database" into a named refusal carrying
// the file's path. A leaf sibling (node: builtins + ../brand.js only), so this module still depends on
// neither engine.js nor maps.js. `UnreadableDatabaseError`/`isUnreadableDatabaseError` are the same
// class and predicate the opener uses: the row SCAN can fail after a clean open (a torn page), and that
// failure is named here with the source path too, never left as a bare SQLite message.
const { openReadOnly, useBigInts, UnreadableDatabaseError, isUnreadableDatabaseError } = require('./nested-sqlite');

const RETIRED_PREFIX = '_retired_split__';

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The manifest's top-level `ignoreTables` globs (`*` is the only metacharacter) over CURRENT table
// names — rollback leftovers the migrator carries over untouched. Written here rather than required
// from engine.js: this module may not depend on engine.js or maps.js (a bug in them must not be
// reproduced here). A manifest written before the key existed falls back to the literal prefix.
function globRe(glob) {
  const esc = String(glob).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${esc}$`);
}

function ignoredTables(classes, mapName) {
  const globs = [
    ...(Array.isArray(classes && classes.ignoreTables) ? classes.ignoreTables : []),
    // Always ignored, even from a manifest written before the key existed.
    `${RETIRED_PREFIX}*`,
  ];
  const res = globs.map(globRe);
  // The globs are CURRENT names too: a source table is tested under the name the manifest uses.
  return (name) => res.some((re) => re.test(mapName(name)));
}

// The RUNTIME table globs — tables created lazily at runtime per provider/model
// (the sqlite-vec `embedding_vec_*` / `embedding_cas_vec_*` families). A match is carried over by
// VACUUM INTO and never row-scanned: its rows are the store's own and can only be read with the
// extension loaded, so the census reports it (under `runtime`) instead of refusing it. The globs are
// CURRENT names, tested through mapName like every other manifest key.
function runtimeTables(classes, mapName) {
  const globs = Array.isArray(classes && classes.runtimeTables) ? classes.runtimeTables : [];
  const res = globs.map(globRe);
  return (name) => res.some((re) => re.test(mapName(name)));
}

// The per-database declarations for one manifest key: the residue TABLES (<name> -> reason) and
// residue COLUMNS ('<table>.<column>' -> reason). Both are CURRENT-keyed, like every other manifest
// key, and this input is a SOURCE tree, so lookups go through mapName.
function residueDeclarations(classes, key) {
  const tables = ((classes && classes.residueTables) || {})[key] || {};
  const columns = ((classes && classes.residueColumns) || {})[key] || {};
  return { tables, columns };
}

// PRAGMA table_list: SQLite's own description of every table — `type` ('table' | 'virtual' |
// 'shadow') and `wr` (1 = WITHOUT ROWID). Asking beats reading the DDL text, which misses the table
// options in any other order (`) WITHOUT ROWID, STRICT`).
function tableFacts(db) {
  const facts = new Map();
  for (const row of db.prepare('PRAGMA table_list').all()) {
    if (row.schema !== undefined && row.schema !== 'main') continue;
    facts.set(row.name, row);
  }
  return facts;
}

// A virtual or shadow table is never row-scanned: its rows are not the table's own (an fts5 shadow
// table holds the index, and a virtual table's rowid is not a stable address).
const rowScannable = (fact) => !fact || fact.type === 'table';

// The brand detector, built from the brand data this module is allowed to read. `spellings` is
// position-aligned between LEGACY and CURRENT, so the same detector works in tools and in the
// export (an imported source still spells the LEGACY brand in both).
function brandDetector(legacy) {
  const spellings = Array.isArray(legacy && legacy.spellings) ? legacy.spellings.filter(Boolean) : [];
  const re = spellings.length ? new RegExp(spellings.map(escapeRegExp).join('|')) : null;
  return (text) => (re ? re.test(text) : false);
}

// The name map, built the way the export renames text: the two `spellings` lists are position
// aligned (LEGACY.spellings[i] -> CURRENT.spellings[i]), so one pass over the source name yields the
// name the manifest uses. Written from ../brand.js rather than required from maps.js (this module
// may not depend on maps.js). In tools the pair is equal and this is the identity.
function makeNameMap(legacy, current) {
  const from = Array.isArray(legacy && legacy.spellings) ? legacy.spellings : [];
  const to = Array.isArray(current && current.spellings) ? current.spellings : [];
  const pairs = from
    .map((spelling, index) => [spelling, to[index]])
    .filter(([a, b]) => typeof a === 'string' && a && typeof b === 'string' && b && a !== b)
    // The export's own order is "the longer spelling of each case first"; longest-first is the same
    // rule for any pair list and is the only order that cannot lose a longer spelling to a shorter
    // one at the same position.
    .sort((a, b) => b[0].length - a[0].length);
  if (!pairs.length) return (name) => name;
  const re = new RegExp(pairs.map(([spelling]) => escapeRegExp(spelling)).join('|'), 'g');
  const repl = new Map(pairs);
  return (name) => (typeof name === 'string' ? name.replace(re, (match) => repl.get(match)) : name);
}

// A cell holding a path under the LEGACY home dir name (e.g. `~/.memda/...`, `/Users/example-alice/.memda/x`).
function homePathDetector(legacy) {
  const name = String((legacy && legacy.homeDirName) || '').replace(/^[.]+/, '');
  const re = name ? new RegExp(`(?:^|[/\\\\])[.]?${escapeRegExp(name)}(?:[/\\\\]|$)`) : null;
  return (text) => (re ? re.test(text) : false);
}

// A private 0700 copy of one source database: the db file plus its -wal (never its -shm — SQLite
// rebuilds the shared-memory index from the log). The source is never opened: SQLite creates
// `<db>-shm` beside a WAL database even for a read-only open, and the migrator never writes under
// --from. Deliberately a local copy of engine.js `stageSource` — this module may not depend on
// engine.js (a bug in it must not be reproduced here), and the census needs the same treatment.
// The files are 0600: `copyFileSync` keeps the SOURCE's mode, and a copy of the owner's database is
// not something to hand out on the strength of the source's own permissions (run-staging.js).
// COPYFILE_FICLONE (not _FORCE) reflinks the staged copy where the filesystem can (APFS/btrfs/XFS) and
// copies normally where it cannot -- the same optimisation engine.js/nested-sqlite.js `stageSource` uses.
function stageSource(srcPath, stagingDir) {
  const dir = stagingDir || fs.mkdtempSync(path.join(os.tmpdir(), 'memda-census-'));
  fs.rmSync(dir, { recursive: true, force: true }); // ours: start from an empty dir
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const copy = path.join(dir, path.basename(srcPath));
  fs.copyFileSync(srcPath, copy, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(copy, 0o600);
  const wal = `${srcPath}-wal`;
  if (fs.existsSync(wal)) {
    fs.copyFileSync(wal, `${copy}-wal`, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(`${copy}-wal`, 0o600);
  }
  return { dir, copy };
}

// Every row-scannable table of the main schema, minus SQLite's own and the ignored leftovers.
function scanTables(db, isIgnored) {
  const facts = tableFacts(db);
  return [...facts.values()]
    .filter((fact) => rowScannable(fact))
    .filter((fact) => !fact.name.startsWith('sqlite_'))
    .filter((fact) => !isIgnored(fact.name))
    .map((fact) => fact.name)
    .sort();
}

// Counting needs no order, but a WITHOUT ROWID table has no rowid to order by, so the scan asks
// SQLite (table_list `wr`) and orders by the primary key instead.
function scanQuery(db, table, column, wr) {
  const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
  const order = wr
    ? db.prepare(`SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk`).all(table)
      .map((row) => ident(row.name)).join(', ')
    : 'rowid';
  return `SELECT ${ident(column)} AS v FROM ${ident(table)}${order ? ` ORDER BY ${order}` : ''}`;
}

function columnNames(db, table) {
  return db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table)
    .map((row) => row.name)
    .filter((name) => name !== '');
}

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

// A source NEWER than this migrator's manifest is a refusal, naming the database and
// both numbers -- the closed world cannot catch a column a newer build REPURPOSED, so the database's
// own version marker is the guard. Two markers are read, both from the manifest's `generatedFrom`:
// `userVersion` (`PRAGMA user_version`, the brain's real marker) and, where the manifest names one,
// the `schemaVersion` cell (CTM keeps its real version in `settings.schema_version`). Equal or LOWER
// passes: an older source is exactly what the engine exists for. A cell that cannot be read (an older
// source without that table) is not a refusal.
function schemaAhead(db, dbFile, declared) {
  if (!declared) return { userVersion: null, ahead: [] };
  const ahead = [];
  let userVersion = null;
  try {
    userVersion = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
  } catch {
    // expected: a database whose header is unreadable is refused by openReadOnly, not here
  }
  const declaredUser = Number(declared.userVersion);
  if (Number.isFinite(userVersion) && Number.isFinite(declaredUser) && userVersion > declaredUser) {
    ahead.push(`refusing ${dbFile}: its user_version is ${userVersion}, this migrator's manifest was generated from ${declaredUser}`);
  }
  const spec = declared.schemaVersion;
  if (spec && typeof spec.table === 'string' && typeof spec.key === 'string') {
    let value = null;
    try {
      // The manifest's shape is `{ table, key, value }`: `table` is the settings-shaped table, `key`
      // the ROW key to read and `value` the number the generator recorded. Its two columns are the
      // ones the generator requires of such a table (`key`, `value`), so those are the identifiers,
      // never the row key itself.
      const row = useBigInts(db.prepare(`SELECT "value" AS v FROM ${ident(spec.table)} WHERE "key" = ?`)).get(spec.key);
      value = row ? Number(row.v) : null;
    } catch {
      // expected: an older source has no such table/row, so there is nothing to compare
      value = null;
    }
    const declaredValue = Number(spec.value);
    if (Number.isFinite(value) && Number.isFinite(declaredValue) && value > declaredValue) {
      ahead.push(`refusing ${dbFile}: its ${spec.table}.${spec.key} is ${value}, this migrator's manifest was generated from ${declaredValue}`);
    }
  }
  return { userVersion, ahead };
}

// The databases to census, as SOURCE names: the `*.db` files the data dir holds whose manifest entry
// is found as mapName(file) — a source that still spells the legacy brand resolves through the same
// manifest — plus every manifest entry with no such file, which is reported empty rather than
// refused (an older install simply lacks that database). A source database the manifest does not
// name is not censused: the file plan owns the data dir.
//
// The brain is an EXPLICIT file (layout-source resolved it): it may live outside the data
// dir (MEMDA_DATA_DIR=<home>/live-data), so it is added by path — and a candidate the layout
// reported as CARRIED (a 0-byte leftover, or the brain --brain-source did not pick) is not a database
// the run migrates, so it is not censused here either.
function sourceDatabases(dataDir, manifestDbs, mapName, brain = null, pinnedDirs = []) {
  // The PINNED dirs (`layout-source.js`'s dataDir/brainDir, the same list files.js plans
  // `db` entries from) are read BEFORE the default data dir, and a NAME seen in an earlier dir wins:
  // on a pinned install the pinned copy is the ACTIVE one (`pinned-dir-adopt.js` archives the
  // `<home>/data` twin of a divergent pair), so censusing the twin would both miss the copy the run
  // migrates and refuse over cells nothing will rewrite. A pinned dir that IS the default data dir
  // contributes nothing new (same listing).
  const dirs = [];
  for (const dir of [...(pinnedDirs || []), dataDir]) {
    if (!dir) continue;
    const resolved = path.resolve(String(dir));
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  // Every name any of those dirs holds: the "the source does not have it at all" test for the absent
  // list below counts a manifest entry as present wherever one of them holds it.
  const listing = dirs.flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []));
  const carried = new Set(((brain && brain.carried) || []).map((file) => path.resolve(file)));
  const entries = [];
  const seenEntryNames = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (seenEntryNames.has(name)) continue;
      if (!name.endsWith('.db') || manifestDbs[mapName(name)] === undefined) continue;
      seenEntryNames.add(name);
      const dbPath = path.join(dir, name);
      if (carried.has(path.resolve(dbPath))) continue;
      entries.push({ dbFile: name, key: mapName(name), dbPath });
    }
  }
  const covered = new Set(entries.map((entry) => entry.key));
  if (brain && brain.path) {
    const brainPath = path.resolve(brain.path);
    if (!entries.some((entry) => path.resolve(entry.dbPath) === brainPath)) {
      const dbFile = path.basename(brainPath);
      const key = mapName(dbFile);
      if (manifestDbs[key] !== undefined) {
        entries.push({ dbFile, key, dbPath: brainPath });
        covered.add(key);
      }
    }
  }
  const absent = Object.keys(manifestDbs)
    .filter((key) => !covered.has(key) && !listing.includes(key))
    .sort();
  return [
    ...entries,
    ...absent.map((key) => ({ dbFile: key, key, dbPath: path.join(dataDir, key) })),
  ];
}

// The per-column CELL SCANNER -- the ONE place the census reads a source cell. Held on
// an object property (`cellScan.countCells`) rather than a bare local so a caller can instrument it
// (`t.mock.method(cellScan, 'countCells')`) and PROVE a pass read no source cell (page-delta mode).
// Counts only: a cell value is never returned, printed or stored.
const cellScan = {
  countCells(db, table, column, wr, hasCell) {
    let brandCells = 0;
    let homePathCells = 0;
    // A cell can be an INTEGER above 2^53: read it as a bigint (or ERR_OUT_OF_RANGE kills the run) and
    // SKIP it -- a bigint is never a brand/home-path spelling, and no ordinary count changes.
    for (const row of useBigInts(db.prepare(scanQuery(db, table, column, wr))).iterate()) {
      if (row.v === null || row.v === undefined) continue;
      if (typeof row.v === 'bigint') continue; // an INTEGER cell is never a brand/path spelling
      const text = typeof row.v === 'string' ? row.v : String(row.v);
      if (hasCell.brand(text)) brandCells += 1;
      if (hasCell.homePath(text)) homePathCells += 1;
    }
    return { brandCells, homePathCells };
  },
};

// The STEP SHAPE of one database's census result, in BOTH modes. `cells` mirrors the mode: the full
// census scans every column (`cellsScanned: true`); the page-delta SCHEMA-level pass scans none
// (`cellsScanned: false`), and every counter it reports is `null` -- never 0 -- so no reader mistakes
// "not scanned" for "none found".
function emptyDbResult(dbFile, cells) {
  return { dbFile, tables: 0, columns: [], unclassified: [], uncovered: [], runtime: [], residue: [], schema: null, cellsScanned: cells };
}

// One OPEN database's classification + cell scan, shared by `censusDataDir` (every source database) and
// `censusDelta` (the delta database D only). `db` is an open connection: this stages, opens and closes
// nothing. `cells:false` is the page-delta SCHEMA-level pass -- the table_list/xinfo walk, the manifest
// classification, residue/runtime and unclassified are computed, but `cellScan.countCells` is never
// called (so an instrumented scanner reads 0). Every name lookup goes through `mapName`: the manifest is
// CURRENT-keyed while the input may still spell the LEGACY brand.
function censusDatabase({ db, dbFile, key, manifestEntry, declaredResidue, declaredGeneratedFrom, isIgnored, isRuntime, hasBrand, hasHomePath, mapName, cells = true }) {
  const manifestTables = (manifestEntry && manifestEntry.tables) || {};
  const facts = tableFacts(db);
  const result = emptyDbResult(dbFile, cells);
  // The schema-ahead guard runs before a row is read, so a source newer than this manifest
  // refuses with the database and both numbers named rather than migrating it partially.
  result.schema = schemaAhead(db, dbFile, declaredGeneratedFrom || null);
  // The runtime family is reported, never row-scanned or refused (VACUUM INTO carries
  // it and its columns are per-provider, so there is nothing to class here).
  result.runtime = [...facts.keys()]
    .filter((name) => !name.startsWith('sqlite_') && !isIgnored(name) && isRuntime(name))
    .sort();
  const residuePresent = new Set([...facts.keys()].filter((name) => declaredResidue.tables[mapName(name)] !== undefined));
  const tables = scanTables(db, isIgnored)
    .filter((name) => !isRuntime(name) && !residuePresent.has(name));
  result.tables = tables.length;

  // The one cell read: `cells:false` answers a null count and calls no scanner.
  const count = (table, column, wr) => (cells
    ? cellScan.countCells(db, table, column, wr, { brand: hasBrand, homePath: hasHomePath })
    : { brandCells: null, homePathCells: null });

  // A residue table's rows ride VACUUM INTO untouched, so nothing is refused for them
  // -- but its brand / home-path cells are COUNTED and reported, so the owner can rule on what travels.
  // A virtual/shadow table has no stable rows of its own, so its cells are null.
  for (const name of [...residuePresent].sort()) {
    const fact = facts.get(name);
    if (!rowScannable(fact)) { result.residue.push({ table: name, columns: null }); continue; }
    const columns = columnNames(db, name)
      .map((column) => ({ column, ...count(name, column, !!fact.wr) }));
    result.residue.push({ table: name, columns });
  }

  for (const table of tables) {
    // Names are reported as the SOURCE spells them (what a refusal is about); the manifest key is the
    // mapped name.
    const manifestTable = manifestTables[mapName(table)];
    const columns = columnNames(db, table);
    if (manifestTable === undefined) {
      // A whole TABLE the manifest does not class is schema-level: an exit-1 refusal naming every
      // column, reported in BOTH modes.
      for (const column of columns) result.unclassified.push({ table, column });
      continue;
    }
    if (manifestTable === 'derived') continue; // FTS/shadow: rebuilt, never read
    const wr = !!(facts.get(table) || {}).wr;
    for (const column of columns) {
      const declared = manifestTable[mapName(column)];
      if (declared === undefined) {
        // A declared residue COLUMN is carried by VACUUM INTO like any other cell --
        // but one carrying brand cells REFUSES with its name, so the rule refuses it.
        if (declaredResidue.columns[`${mapName(table)}.${mapName(column)}`] !== undefined) {
          const counts = count(table, column, wr);
          result.columns.push({ table, column, class: 'residue', ...counts });
          if (counts.brandCells > 0) result.uncovered.push({ table, column, class: 'residue', brandCells: counts.brandCells });
          continue;
        }
        result.unclassified.push({ table, column });
        continue;
      }
      const cls = typeof declared === 'string' ? declared : declared.class;
      const counts = count(table, column, wr);
      result.columns.push({ table, column, class: cls, ...counts });
      if (cls === 'plain' && counts.brandCells > 0) {
        result.uncovered.push({ table, column, class: 'plain', brandCells: counts.brandCells });
      }
    }
  }
  return result;
}

/**
 * Count brand / home-path cells per column of every database the manifest names. Counts only.
 *
 * The manifest is CURRENT-keyed and this input is a SOURCE tree, so every lookup goes through
 * mapName: `classes.dbs[mapName(dbFile)]`, then mapName(table) and mapName(column) inside it. A
 * source database the manifest does not name is not censused (the file plan owns the data dir);
 * a manifest entry the source does not have is reported empty, not refused.
 *
 * Each source db is staged as a private copy first (see stageSource); the source directory is never
 * written to. `stagingDir` is a test seam (same as engine.js `planDb`): when given, the copy is made
 * there and that directory is removed before the call returns.
 *
 * `readSource` is the CENSUS-SOURCE seam: a function `({ dbFile, key, dbPath }) -> path|null`.
 * When it names a path OTHER than `dbPath`, that file is read read-only IN PLACE (it is the caller's own
 * private snapshot — `--sync`'s `base.next/` — so a second copy would be another full-size write, and the
 * run's own resolver already took it consistently). When it returns `dbPath` itself (`--final`'s stopped
 * source, `--from-staged`) or nothing at all, the database is staged exactly as before, byte-identical.
 *
 * @param {{ dataDir: string, classes: object, brand?: { legacy: object, current: object }, stagingDir?: string,
 *   brain?: { path: string|null, carried?: string[] }, readSource?: ((entry: {dbFile: string, key: string, dbPath: string}) => string|null)|null, cells?: boolean }} opts `brain.path` is the EXPLICIT brain file the
 *   layout resolved (it need not be under dataDir); `brain.carried` are candidate files the layout
 *   reported as carried, not migrated — they are censused as files, never as databases. `cells:false`
 *   (page-delta mode) runs the SCHEMA-level walk only and reads no source cell.
 * @returns {{ dbs: Array<{dbFile: string, tables: number, columns: Array, unclassified: Array, uncovered: Array}>, ok: boolean }}
 */
function censusDataDir({ dataDir, classes, brand = { legacy: LEGACY, current: CURRENT }, stagingDir, brain = null, pinnedDirs = null, readSource = null, cells = true } = {}) {
  if (!dataDir) throw new TypeError('censusDataDir: dataDir is required');
  const hasBrand = brandDetector(brand.legacy);
  const hasHomePath = homePathDetector(brand.legacy);
  const mapName = makeNameMap(brand.legacy, brand.current);
  const manifestDbs = (classes && classes.dbs) || {};
  const isIgnored = ignoredTables(classes, mapName);
  const isRuntime = runtimeTables(classes, mapName);
  const generatedFrom = (classes && classes.generatedFrom) || {};

  const dbs = [];
  let ok = true;
  // The PINNED dirs of this run: the caller may name them (index.js passes the layout's), else the dir
  // the resolved brain sits in is the one pin the census can always see -- which is exactly the shape
  // the pin exists for (`<home>/live-data` with no env variable naming it).
  const censusDirs = pinnedDirs || (brain && brain.path ? [path.dirname(path.resolve(brain.path))] : []);
  for (const { dbFile, key, dbPath } of sourceDatabases(dataDir, manifestDbs, mapName, brain, censusDirs)) {
    if (!fs.existsSync(dbPath)) { dbs.push(emptyDbResult(dbFile, cells)); continue; }
    // The caller may name the file to READ for this database -- a private snapshot it already
    // took (the run's own resolver), so the census and the rest of the run read the same bytes and a
    // live source is never byte-copied here (the copy would be torn). A path equal to
    // the source itself (a non-sync run, or `--final`'s stopped source) or no answer at all keeps the
    // long-standing private copy, so a non-sync run is byte-identical.
    const readPath = typeof readSource === 'function' ? readSource({ dbFile, key, dbPath }) : null;
    const direct = typeof readPath === 'string' && path.resolve(readPath) !== path.resolve(dbPath);
    const staged = direct ? { dir: null, copy: readPath } : stageSource(dbPath, stagingDir);
    let db;
    try {
      // Opening through this module's opener is what turns "file is not a database" into the
      // exit-1 refusal naming `dbPath`, instead of an exit-3 crash out of node:sqlite.
      db = openReadOnly(staged.copy, { file: dbPath });
      const result = censusDatabase({
        db, dbFile, key,
        manifestEntry: manifestDbs[key] || {},
        declaredResidue: residueDeclarations(classes, key),
        declaredGeneratedFrom: generatedFrom[key],
        isIgnored, isRuntime, hasBrand, hasHomePath, mapName, cells,
      });
      if (result.unclassified.length || result.uncovered.length || result.schema.ahead.length) ok = false;
      dbs.push(result);
    } catch (error) {
      // node:sqlite defers the header read, so a database whose header is fine but whose PAGES
      // are torn (a half-written block, a zeroed page) opens cleanly and fails on the first row read --
      // a bare `database disk image is malformed` with no file named, exactly the shape that made a torn
      // source unreadable. That is the same corruption class openReadOnly names, so it is named here too:
      // the SOURCE path and the `census` operation, so the refusal (index.js's catch) says which
      // database is unreadable. The database is never skipped -- the throw travels, so the run refuses.
      if (error instanceof UnreadableDatabaseError) throw error; // HANDLE: openReadOnly already named it
      if (!isUnreadableDatabaseError(error)) throw error; // RETHROW: anything else keeps today's behaviour
      throw new UnreadableDatabaseError(dbPath, error, { operation: 'census' });
    } finally {
      if (db) db.close();
      // A caller-owned snapshot is opened in place and never removed here; only this module's
      // own staged copy is.
      if (staged.dir) fs.rmSync(staged.dir, { recursive: true, force: true }); // however the call ends
    }
  }
  return { dbs, ok };
}

/**
 * The DELTA census -- the same cell counters as `censusDataDir`, over the delta database
 * D only (the new/changed rows `syncDb` built, its schema replayed from the source).
 *
 * D is an ALREADY-PRIVATE SQLite file (the run's own `work/<db>.d`), so it is opened read-only IN PLACE:
 * this stages no copy and never removes the caller's asset. `dbFile` is the database's own file name
 * (what a refusal names); `classes` is the committed manifest (CURRENT-keyed) and `maps` its name map
 * (`maps.mapName`), so a source name resolves exactly as it does in the full census. Counts only: a cell
 * value is never returned, printed or stored.
 *
 * @param {string} dPath the delta database D (a private file)
 * @param {{ dbFile: string, classes: object, maps?: { mapName: (name: string) => string } }} opts
 * @returns {{ dbFile: string, tables: number, columns: Array, unclassified: Array, uncovered: Array, runtime: Array, residue: Array, schema: object, cellsScanned: boolean }}
 */
function censusDelta(dPath, { dbFile, classes, maps } = {}) {
  if (!dPath) throw new TypeError('censusDelta: dPath is required');
  // The delta carries SOURCE spellings (buildDelta copies rows from the source snapshots), so the brand
  // detector and the name map are built the same way the full census builds them from this build's pair.
  const hasBrand = brandDetector(LEGACY);
  const hasHomePath = homePathDetector(LEGACY);
  const mapName = maps && typeof maps.mapName === 'function' ? maps.mapName : (name) => name;
  const manifestDbs = (classes && classes.dbs) || {};
  const generatedFrom = (classes && classes.generatedFrom) || {};
  const key = mapName(dbFile);
  const db = openReadOnly(dPath, { file: dPath });
  try {
    return censusDatabase({
      db, dbFile, key,
      manifestEntry: manifestDbs[key] || {},
      declaredResidue: residueDeclarations(classes, key),
      declaredGeneratedFrom: generatedFrom[key],
      isIgnored: ignoredTables(classes, mapName),
      isRuntime: runtimeTables(classes, mapName),
      hasBrand, hasHomePath, mapName, cells: true,
    });
  } finally {
    db.close();
  }
}

module.exports = { censusDataDir, censusDelta, cellScan, brandDetector, homePathDetector, makeNameMap, tableFacts, rowScannable, ignoredTables, runtimeTables, residueDeclarations, sourceDatabases };

