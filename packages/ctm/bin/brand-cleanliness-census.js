#!/usr/bin/env node
'use strict';

// brand-cleanliness-census
//
// WHY. During a mixed-build period exactly one node translates brand spellings as rows cross it.
// Nothing may ever TRUST that translator: this tool is the INDEPENDENT proof, run
// out-of-band, on the theory that a proof which trusts the thing it is proving proves nothing.
// It counts rows whose brand-classed column holds a foreign spelling, per column — a COUNT, never a
// content equality. It is deliberately the WEAKER proof: its cheapness is
// what lets it run before, during and after a window. A count proves a row EXISTS; it never proves
// the row is right.
//
// TWO MODES, one file.
//
//   census (default)  Count foreign-spelling cells per brand-classed column of ONE database.
//       node bin/brand-cleanliness-census.js --db <path> --brand <literal> [--json] [--limit <n>]
//     --brand <literal> is the brand spelling being FENCED OUT of this node: the other build
//     family's literal. A cell counts when its text carries that brand token, compared
//     case-insensitively and ignoring `-`/`_`/`.` separators — so `memda`, `MEMDA` and `mem_da` are
//     one token, the same normalization bin/memory-brand-check.js#brandKey uses. Zero is the clean
//     verdict; any non-zero count is a FINDING (exit 3), never an error. The tool is told only the
//     literal it hunts, so it can report a finding on ANY node — including one whose own brand table
//     publishes a single family (this tree: LEGACY === CURRENT, packages/installer/lib/brand.js:106 vs :38),
//     where a "this node's own brand" comparison would be degenerate and could never fail.
//     The tool NEVER prints a value, id, path or hostname — counts only, safe to paste into a report.
//
//   keys  (--keys)  The schema-introspection probe: read the LIVE schema, not a grep.
//       node bin/brand-cleanliness-census.js --keys --db <path> [--db <path> ...] [--json]
//     Reads `sqlite_master` (tables + DDL) plus `PRAGMA index_list(<table>)` / `PRAGMA index_info`
//     and `PRAGMA table_info` (the inline PRIMARY KEY), intersects the result with the migrator's
//     class manifest, and prints every KEY that has a brand-classed column in it. This closes the
//     stated residual exposure: a key declared in a numbered migration or by a runtime
//     `CREATE UNIQUE INDEX` is invisible to a grep of a NAMED DDL-owner file list, and visible here.
//
// COLUMN SET — DERIVED, never hardcoded. Both modes read packages/installer/lib/migrate/column-classes.json
// (the migrator's own manifest, the one source of a column's class) and intersect it with the tables
// actually present in the given database. A column is brand-classed when the manifest gives it a
// class outside {semantic, plain, secret} — the rule is "every value not in {semantic, plain,
// secret}". A table whose manifest value is the string `derived` (the 45 FTS shadow tables) is
// NOT scanned by the census: that class means "derived, not copied", i.e. the shadow is
// regenerated from the content column this census already counts, so scanning it would double-count
// and can only add false positives from tokenized index blobs.
//
// READ-ONLY, BY CONSTRUCTION. Opened with `{ readOnly: true }`; nothing is ever written; no
// `journal_mode` pragma of ANY kind is issued (a journal_mode change on a read-only connection
// raises SQLITE_BUSY against a WAL database). A live node's database stays byte-identical.
//
// BOUNDED. `--limit <n>` is the row budget PER COLUMN (default 10000). A column that has more rows
// than the budget contributes `limit` scanned rows and sets `truncated: true` on the report — an
// honest prefix, never an unbounded scan.
//
// OUTPUT (census, one JSON object; `--json` prints it compact, otherwise it is pretty-printed):
//   { tool, brand, generatedAt, columns: [{table, column, klass, foreign, total}],
//     totals: {foreign, scanned}, truncated }
//
// OUTPUT (keys):
//   { tool, mode: 'keys', generatedAt, keys: [{db, table, column, klass, key}],
//     totals: {keys, brandColumns}, truncated: false }
//
// EXIT CODES. 0 = clean (census) / report produced (keys). 3 = foreign > 0 (a finding, NOT an
// error). 1 = usage or IO error, with the home part of a path hidden.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOOL = 'brand-cleanliness-census';
const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_FOREIGN = 3;
const DEFAULT_LIMIT = 10000;
// The rule, as a set: everything the manifest calls semantic/plain/secret is not brand-bearing. Any
// OTHER column class the manifest names is. `derived` is the table-level class above, never a column.
const NON_BRAND_CLASSES = Object.freeze(new Set(['semantic', 'plain', 'secret', 'derived']));

// ── the class manifest ───────────────────────────────────────────────────────────────────────────

/** The migrator's committed class manifest; throws MODULE_NOT_FOUND when this tree has none. */
function loadManifest() {
  // eslint-disable-next-line global-require
  return require('create-memda/lib/migrate/column-classes.json');
}

/**
 * A column entry's class label, or null when the value is table-level metadata rather than a column
 * class (the manifest's `$regenerable` object: {groupBy, regeneratedBy} — a key
 * source, not a class).
 */
function classLabel(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.class === 'string') return value.class;
  return null;
}

/** True for a column class that carries a brand spelling (anything but semantic/plain/secret/derived). */
function isBrandClass(label) {
  return typeof label === 'string' && label !== '' && !NON_BRAND_CLASSES.has(label);
}

/**
 * The manifest as: db file name -> table -> column -> class label, plus a table-name union for a file
 * this manifest does not name (a domain-split sibling, a copy under another name). Column classes are
 * identical for a table that appears in two databases (the migrator's mirror tables), so the union
 * keeps the first assignment and the per-file map is the precise one when it exists.
 */
function indexManifest(manifest) {
  const byDb = new Map();
  const byTable = new Map();
  const dbs = (manifest && manifest.dbs) || {};
  for (const [dbFile, entry] of Object.entries(dbs)) {
    const tables = new Map();
    byDb.set(dbFile, tables);
    for (const [table, value] of Object.entries((entry && entry.tables) || {})) {
      if (typeof value === 'string') continue; // the table-level `derived` class: no column entries
      const columns = new Map();
      for (const [column, spec] of Object.entries(value)) {
        const label = classLabel(spec);
        if (label !== null) columns.set(column, label);
      }
      tables.set(table, columns);
      if (!byTable.has(table)) byTable.set(table, columns);
    }
  }
  return { byDb, byTable };
}

/** table -> column -> class label for one database file (by basename), the union as a fallback. */
function classesForFile(index, dbFile) {
  const own = index.byDb.get(path.basename(dbFile));
  const out = new Map();
  for (const [table, columns] of index.byTable) {
    out.set(table, own && own.has(table) ? own.get(table) : columns);
  }
  return out;
}

// ── the brand token ──────────────────────────────────────────────────────────────────────────────

/** The brand token a text carries: case-folded, every non-alphanumeric character stripped. */
function brandKey(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/** True when a cell's text carries the fenced-out brand token. Never returns or logs the value. */
function carriesBrand(value, token) {
  if (value === undefined || value === null) return false;
  if (token === '') return false;
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return false;
  return brandKey(text).includes(token);
}

// ── sqlite ───────────────────────────────────────────────────────────────────────────────────────

function openReadOnly(dbPath) {
  // Required lazily so `--help` and a usage error never pay for the driver.
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true, fileMustExist: true });
}

function sqlIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function tableNames(handle) {
  return handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all().map((row) => String(row.name));
}

function columnNames(handle, table) {
  return handle.prepare(`PRAGMA table_info(${sqlIdent(table)})`).all().map((row) => String(row.name));
}

// ── mode: census ─────────────────────────────────────────────────────────────────────────────────

/**
 * Count, for one brand-classed column, how many of the first `limit` rows carry the brand token and
 * how many rows were scanned. Reads `limit + 1` so "there were more" is observed without a COUNT(*)
 * over a live table.
 */
function scanColumn(handle, table, column, token, limit) {
  const statement = handle.prepare(`SELECT ${sqlIdent(column)} AS value FROM ${sqlIdent(table)} LIMIT ?`);
  const rows = statement.all(limit + 1);
  const truncated = rows.length > limit;
  const scanned = truncated ? limit : rows.length;
  let foreign = 0;
  for (let i = 0; i < scanned; i += 1) if (carriesBrand(rows[i].value, token)) foreign += 1;
  return { foreign, total: scanned, truncated };
}

/** The census report for one database. Counts only: no value, id, path or hostname is copied out. */
function censusReport({ dbPath, brand, limit }) {
  const token = brandKey(brand);
  const index = indexManifest(loadManifest());
  const classes = classesForFile(index, dbPath);
  const handle = openReadOnly(dbPath);
  const columns = [];
  let foreign = 0;
  let scanned = 0;
  let truncated = false;
  try {
    const present = new Set(tableNames(handle));
    for (const [table, columnClasses] of classes) {
      if (!present.has(table)) continue;
      const actual = new Set(columnNames(handle, table));
      for (const [column, klass] of columnClasses) {
        if (!isBrandClass(klass)) continue;
        if (!actual.has(column)) continue;
        const result = scanColumn(handle, table, column, token, limit);
        columns.push({ table, column, klass, foreign: result.foreign, total: result.total });
        foreign += result.foreign;
        scanned += result.total;
        if (result.truncated) truncated = true;
      }
    }
  } finally {
    handle.close();
  }
  columns.sort((a, b) => (a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table)));
  return {
    tool: TOOL,
    brand: String(brand),
    generatedAt: new Date().toISOString(),
    columns,
    totals: { foreign, scanned },
    truncated,
  };
}

// ── mode: keys ───────────────────────────────────────────────────────────────────────────────────

/** Every database key of one table: the inline/table PRIMARY KEY, and every unique index. */
function tableKeys(handle, table) {
  const keys = [];
  const seen = new Set();
  const add = (columns, definition) => {
    if (!columns.length) return;
    if (seen.has(definition)) return;
    seen.add(definition);
    keys.push({ columns, definition });
  };
  const info = handle.prepare(`PRAGMA table_info(${sqlIdent(table)})`).all();
  const inlinePk = info.filter((row) => Number(row.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((row) => String(row.name));
  add(inlinePk, `PRIMARY KEY (${inlinePk.join(', ')})`);
  for (const entry of handle.prepare(`PRAGMA index_list(${sqlIdent(table)})`).all()) {
    if (!Number(entry.unique)) continue;
    // An expression index reports a NULL column name; this probe names columns only, so a key whose
    // definition this driver cannot name is skipped rather than guessed at.
    const columns = handle.prepare(`PRAGMA index_info(${sqlIdent(String(entry.name))})`).all()
      .map((row) => (row.name === null || row.name === undefined ? null : String(row.name)));
    if (columns.some((name) => name === null)) continue;
    // Named without the DDL verb: this is a REPORT of the key, not a statement, and the repository's
    // ddl-outside-runner ratchet counts `CREATE ... INDEX` inside any string literal.
    const definition = entry.origin === 'pk'
      ? `PRIMARY KEY (${columns.join(', ')})`
      : entry.origin === 'u'
        ? `UNIQUE (${columns.join(', ')})`
        : `UNIQUE INDEX ${String(entry.name)} (${columns.join(', ')})`;
    add(columns, definition);
  }
  return keys;
}

/** Every key of one database that has a brand-classed column in it. */
function keysForDb(index, dbPath) {
  const classes = classesForFile(index, dbPath);
  const db = path.basename(dbPath);
  const handle = openReadOnly(dbPath);
  const rows = [];
  try {
    for (const table of tableNames(handle)) {
      const columnClasses = classes.get(table);
      if (!columnClasses) continue;
      const actual = new Set(columnNames(handle, table));
      for (const key of tableKeys(handle, table)) {
        for (const column of key.columns) {
          if (!actual.has(column)) continue;
          const klass = columnClasses.get(column);
          if (!isBrandClass(klass)) continue;
          rows.push({ db, table, column, klass, key: key.definition });
        }
      }
    }
  } finally {
    handle.close();
  }
  rows.sort((a, b) => (a.table === b.table
    ? a.column.localeCompare(b.column) || a.key.localeCompare(b.key)
    : a.table.localeCompare(b.table)));
  return rows;
}

/** The schema-introspection report over every given database. */
function keysReport(dbPaths) {
  const index = indexManifest(loadManifest());
  const keys = [];
  const brandColumns = new Set();
  for (const dbPath of dbPaths) {
    for (const row of keysForDb(index, dbPath)) {
      keys.push(row);
      brandColumns.add(`${row.table}.${row.column}`);
    }
  }
  return {
    tool: TOOL,
    mode: 'keys',
    generatedAt: new Date().toISOString(),
    keys,
    totals: { keys: keys.length, brandColumns: brandColumns.size },
    truncated: false,
  };
}

// ── cli ──────────────────────────────────────────────────────────────────────────────────────────

const USAGE = [
  `usage: ${TOOL} --db <path> --brand <literal> [--json] [--limit <n>]`,
  `       ${TOOL} --keys --db <path> [--db <path> ...] [--json]`,
].join('\n');

function parseArgs(argv) {
  const options = { db: [], brand: '', json: false, keys: false, limit: DEFAULT_LIMIT, help: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item === '--json') { options.json = true; continue; }
    if (item === '--keys') { options.keys = true; continue; }
    if (item === '--help' || item === '-h') { options.help = true; continue; }
    if (item === '--db') { options.db.push(String(args[i + 1] || '')); i += 1; continue; }
    if (item.startsWith('--db=')) { options.db.push(item.slice('--db='.length)); continue; }
    if (item === '--brand') { options.brand = String(args[i + 1] || ''); i += 1; continue; }
    if (item.startsWith('--brand=')) { options.brand = item.slice('--brand='.length); continue; }
    if (item === '--limit') { options.limit = Number(args[i + 1]); i += 1; continue; }
    if (item.startsWith('--limit=')) { options.limit = Number(item.slice('--limit='.length)); continue; }
    throw new Error(`unknown argument ${item}`);
  }
  return options;
}

/** A path with its home part removed — the only form a refusal message may carry. */
function hideHome(value) {
  const home = os.homedir();
  const text = String(value === undefined || value === null ? '' : value);
  return home && text.startsWith(home) ? `~${text.slice(home.length)}` : text;
}

function writeCensusText(report, out) {
  out.write(`${report.tool} brand=${report.brand} generatedAt=${report.generatedAt}\n`);
  for (const entry of report.columns) {
    if (entry.foreign === 0) continue;
    out.write(`  ${entry.table}.${entry.column} klass=${entry.klass} foreign=${entry.foreign}/${entry.total}\n`);
  }
  out.write(`  foreign=${report.totals.foreign} scanned=${report.totals.scanned} truncated=${report.truncated}\n`);
}

function writeKeysText(report, out) {
  out.write(`${report.tool} mode=keys generatedAt=${report.generatedAt} keys=${report.totals.keys}\n`);
  for (const row of report.keys) {
    out.write(`  ${row.db} ${row.table}.${row.column} klass=${row.klass} key=${row.key}\n`);
  }
}

/** Exit code and streams this bin writes. Returns 0/1/3 — never throws. */
function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err.write(`${TOOL}: ${hideHome(error && error.message)}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (options.help) {
    out.write(`${USAGE}\n`);
    return EXIT_OK;
  }
  const dbPaths = options.db.filter((value) => value !== '');
  if (dbPaths.length === 0) {
    err.write(`${TOOL}: --db <path> is required\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (options.keys) {
    try {
      const report = keysReport(dbPaths);
      if (options.json) out.write(`${JSON.stringify(report)}\n`);
      else writeKeysText(report, out);
      return EXIT_OK;
    } catch (error) {
      err.write(`${TOOL}: ${hideHome((error && error.message) || error)}\n`);
      return EXIT_USAGE;
    }
  }
  if (options.brand === '') {
    err.write(`${TOOL}: --brand <literal> is required\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    err.write(`${TOOL}: --limit must be a positive integer\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  try {
    const report = censusReport({ dbPath: dbPaths[0], brand: options.brand, limit: options.limit });
    if (options.json) out.write(`${JSON.stringify(report)}\n`);
    else writeCensusText(report, out);
    return report.totals.foreign > 0 ? EXIT_FOREIGN : EXIT_OK;
  } catch (error) {
    err.write(`${TOOL}: ${hideHome((error && error.message) || error)}\n`);
    return EXIT_USAGE;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  main,
  censusReport,
  keysReport,
  classLabel,
  isBrandClass,
  brandKey,
  carriesBrand,
  classesForFile,
  indexManifest,
  tableKeys,
  parseArgs,
  EXIT_OK,
  EXIT_USAGE,
  EXIT_FOREIGN,
};
