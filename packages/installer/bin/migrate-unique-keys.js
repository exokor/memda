#!/usr/bin/env node
'use strict';

/*
 * migrate-unique-keys.js — the dev tool behind packages/installer/lib/migrate/unique-keys.json.
 *
 * WHY THE MIGRATOR NEEDS A TARGET KEY LIST. The brand maps are many-to-one (see
 * packages/installer/lib/migrate/maps.js): several legacy spellings collapse onto one current spelling, so two
 * SOURCE rows that differ only in brand spelling can land on ONE key of the TARGET build's schema. The
 * `kv-key` class already has a rule for its own key (kv-collision.js); every other key is discovered
 * by the rewrite itself, i.e. mid-apply, as a `UNIQUE constraint failed` refusal (engine.js
 * `constraintRefusal`) — or, on a source whose build never created the index, not at all (the target's
 * first boot then silently deletes one row: packages/agent/brain.js `dedupeMemorySourceRows`).
 *
 * The plan-time scan (key-collision.js) needs the TARGET's key set, not the source's: a legacy brain
 * without `idx_memories_source_unique` carries no unique index on `memories(source, source_id)` at all,
 * while the target build's first boot creates one. This tool generates that key list from a FRESH
 * schema of THIS build, the same way tools/migrate-column-classes.js generates column-classes.json — it
 * mirrors that tool's technique:
 *
 *   * the CTM databases are built by this repo's OWN init code in a throwaway temp HOME, in a CHILD
 *     process (packages/ctm/db.js `initDb`, plus the ensure-only modules and the usage ledger),
 *     so nothing it does can reach a real home;
 *   * the brain database is built in a CHILD process too, from packages/agent/brain/schema.js — the product's
 *     own DDL module — driven by a `node:sqlite` handle (see BRAIN_CHILD). The brain's runtime
 *     (packages/agent/brain.js) needs better-sqlite3, which the installer must never vendor; the DDL module is
 *     pure SQL and needs no runtime, so the generator builds the schema without it. The one index the
 *     product creates conditionally at boot (`idx_memories_source_unique`, packages/agent/brain.js
 *     `ensureMemorySourceUniqueIndexOnly`) is applied here explicitly, because that index is exactly
 *     the key this list exists to report.
 *
 * Both halves are PROBES: the product module paths arrive as arguments and are required INSIDE the
 * probe script, never by this file. That is the same technique tools/migrate-column-classes.js uses
 * (its CTM_CHILD / MEMDA_CHILD / OPENCODE_CHILD probes), and it is what keeps this tool from naming a
 * product module in its own require graph: the installer resolves the layouts itself, and in the OSS
 * export nothing here has to know which package the product lives in.
 *
 * This is a tools-tree dev tool (like tools/migrate-column-classes.js): it resolves the repository root by
 * marker probe, and refuses cleanly when it is run from a tree that does not carry the product sources.
 * It writes packages/installer/lib/migrate/unique-keys.json.
 *
 * Usage:
 *   node packages/installer/bin/migrate-unique-keys.js            # regenerate the key list
 *   node packages/installer/bin/migrate-unique-keys.js --check    # exit 1 if the committed list is stale
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

const INSTALLER_DIR = path.resolve(__dirname, '..');
const OUT_PATH = path.join(INSTALLER_DIR, 'lib/migrate/unique-keys.json');
const PROBE_SCRIPT = 'bounded.js';
const MARKER_KEYS = ['memdaRuntime', 'memdaRuntime'];

// The database files the migrator plans, by their CURRENT names.
const CTM_DB_FILE = 'task-manager.db';
const BRAIN_DB_FILE = 'memda-brain.db';

// ---------------------------------------------------------------------------------------------
// Repository root (marker probe, the same rule bin/run-tools.js uses)
// ---------------------------------------------------------------------------------------------

// resolveRepoRoot walks up from `start` looking for a directory whose package.json carries this tree's
// runtime-marker property. It works in both layouts (the tools checkout and the OSS export).
function resolveRepoRoot(start) {
  let dir = start;
  for (;;) {
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      parsed = null; // expected: no package.json here, unreadable, or invalid JSON — keep walking up
    }
    if (parsed && typeof parsed === 'object' && MARKER_KEYS.some((key) => Object.prototype.hasOwnProperty.call(parsed, key))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The tools directory (this tree's `bin/`, the export's `tools/`), or null.
function resolveToolsDir(root) {
  if (!root) return null;
  for (const name of ['bin', 'tools']) {
    if (fs.existsSync(path.join(root, name, PROBE_SCRIPT))) return path.join(root, name);
  }
  return null;
}

// The product sources this generator reads, by PROJECT ID through the layout table
// (tools/lib-repo-layout.js `projectDirs`, the same table the lints and the planner read): the tools
// checkout and the export name the CTM and agent projects differently, so a literal segment here
// would be right in exactly one of the two trees. A tree that carries neither still gets a clean
// refusal (null) instead of a guessed name.
function resolveProductDirs(root) {
  if (!root) return null;
  const dirs = projectDirs(root);
  if (!dirs.ctm || !dirs['memda']) return null;
  const ctmDir = path.join(root, dirs.ctm);
  const memdaDir = path.join(root, dirs['memda']);
  if (!fs.existsSync(path.join(ctmDir, 'db.js'))) return null;
  if (!fs.existsSync(path.join(memdaDir, 'brain/schema.js'))) return null;
  return { ctmDir, memdaDir };
}

// ---------------------------------------------------------------------------------------------
// The CTM databases: this repo's own init code, in a child process, under a throwaway HOME
// ---------------------------------------------------------------------------------------------

// The ensure-only modules a live install runs on first use (mirrors
// tools/migrate-column-classes.js CTM_FRESH_BUILD_ARGS): the tables they create are part of a real
// install's schema, so their keys belong in this list.
const CTM_ENSURE_SPECS = [
  'lib/migrations/v63-machine-self-outbound-only.js#ensureMachineSelfOutboundOnly@core',
  'lib/migrations/v62-session-edit-paths.js#ensureSessionEditPathsSchema:getDb@core',
  'lib/migrations/v64-program-store.js#ensureProgramStoreSchema:getDb@core',
];

const CTM_CHILD = `
'use strict';
const path = require('node:path');
const db = require(process.argv[2]);
const ctmDir = path.dirname(process.argv[2]);
const dataDir = process.env.CTM_DATA_DIR;
const handle = db.initDb(path.join(dataDir, 'task-manager.db'));
for (const spec of process.argv.slice(3)) {
  const [modSpec, domain] = spec.split('@');
  const [fnSpec, argStyle] = modSpec.split(':');
  const [modPath, fnName] = fnSpec.split('#');
  const store = require(path.join(ctmDir, modPath));
  const name = fnName || Object.keys(store).find((k) => /^ensure[A-Za-z]*Schema$/.test(k));
  if (!name || typeof store[name] !== 'function') continue;
  const target = domain ? db.getDomainDb(domain) : handle;
  if (argStyle === 'getDb') store[name]({ getDb: () => target });
  else store[name](target);
}
db.closeDb();
require(path.join(ctmDir, 'lib/usage-ledger/store.js')).openUsageLedger(path.join(dataDir, 'usage.db')).close();
process.stdout.write('ok\\n');
`;

function runChild(label, scriptPath, scriptBody, env, args) {
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o600 });
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: env.CWD || process.cwd(),
    env: { HOME: env.HOME, PATH: process.env.PATH || '', ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${label} init failed (exit ${res.status})\n${(res.stderr || '').split('\n').slice(-20).join('\n')}`);
  }
  return res;
}

function buildCtmDbs(root, ctmDir) {
  const home = path.join(root, 'home');
  const ctmData = path.join(root, 'ctm-data');
  fs.mkdirSync(ctmData, { recursive: true });
  runChild('ctm', path.join(root, 'ctm-init.js'), CTM_CHILD, { HOME: home, CTM_DATA_DIR: ctmData, CTM_TEST_TMP_ROOT: root, CWD: ctmDir }, [path.join(ctmDir, 'db.js'), ...CTM_ENSURE_SPECS]);
  return ctmData;
}

// ---------------------------------------------------------------------------------------------
// The brain database: the product's own DDL module, in a child process, from argv
// ---------------------------------------------------------------------------------------------

// The probe: its product module paths arrive as ARGUMENTS, so this file never requires one itself (the
// same rule the CTM probe above follows, and tools/migrate-column-classes.js
// memda probe with it). A better-sqlite3-shaped handle over node:sqlite is enough — the DDL module
// execs SQL and calls `prepare().run()`; nothing here is a runtime path.
const BRAIN_CHILD = `
'use strict';
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [memdaDir, repoRoot, dbFile] = process.argv.slice(2);
const db = new DatabaseSync(dbFile);
const handle = {
  exec: (sql) => db.exec(sql),
  prepare: (sql) => db.prepare(sql),
  pragma: (name, opts) => (opts && opts.simple
    ? Object.values(db.prepare('PRAGMA ' + name).get() || {})[0]
    : db.prepare('PRAGMA ' + name).all()),
  close: () => db.close(),
};
const columnExists = (table, column) => handle
  .prepare('SELECT 1 AS x FROM pragma_table_info(?) WHERE name = ?')
  .get(String(table), String(column)) !== undefined;
const { createTables } = require(path.join(memdaDir, 'brain/schema.js'))({
  getDb: () => handle,
  _columnExists: columnExists,
  createTaskLedgerTables: () => {}, // turn_* tables carry no brand-classed key
  // The one index the product creates lazily at boot (packages/agent/brain.js
  // ensureMemorySourceUniqueIndexOnly): the key this list exists to report.
  ensureMemorySourceUniqueIndexOnly: (d) => d.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_unique ON memories(source, source_id) WHERE source_id IS NOT NULL',
  ),
});
createTables();
// The boot's own ensure list (packages/agent/brain/schema-ensures.js): a brand-new database runs
// \`baseline + stamp\` and never replays a migration body, so a lazily-created store
// (usage_observations and friends) is created by an entry here. Its three injected
// dependencies are the ones brain.js itself passes.
const { brainSchemaEnsures } = require(path.join(memdaDir, 'brain/schema-ensures.js'));
const ensures = brainSchemaEnsures({
  conversationProjectionV2: require(path.join(memdaDir, 'memory/conversation-projection-v2.js')),
  // The model-facts SEED only inserts rows: the model_facts DDL is createTables()' own
  // (packages/agent/brain/schema.js:501), so those rows add no key this list does not already carry.
  ensureModelFactsSeeded: () => {},
  ensureUsageSchema: require(path.join(repoRoot, 'packages/shared/usage-store.js')).ensureUsageSchema,
});
const skipped = [];
for (const entry of ensures) {
  try {
    entry.run(handle);
  } catch (error) {
    // REPORT, never swallow: an ensure this tree cannot run (a missing optional dependency of a
    // skill loader, say) may leave a target key out of the list, so its LABEL is published in the
    // manifest's own counts.skippedEnsures for a reviewer to read. The alternative — refusing —
    // would make the list ungeneratable on any tree that lacks one optional module.
    skipped.push(entry.label + ': ' + (error && error.message ? String(error.message).split('\\n')[0] : error));
  }
}
db.close();
process.stdout.write(JSON.stringify({ skipped }) + '\\n');
`;

function buildBrainDb(root, memdaDir) {
  const repoRoot = resolveRepoRoot(INSTALLER_DIR);
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'memda-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, BRAIN_DB_FILE);
  const res = runChild('memda', path.join(root, 'memda-init.js'), BRAIN_CHILD,
    { HOME: home, CWD: repoRoot }, [memdaDir, repoRoot, file]);
  // RETHROW, never a silent []: the probe prints exactly one report line, so an unreadable one is a
  // broken run and must not publish an empty (i.e. falsely clean) `skippedEnsures`.
  let skipped;
  try {
    skipped = JSON.parse(String(res.stdout || '').trim().split('\n').pop()).skipped;
  } catch (error) {
    throw new Error(`memda init produced no report (${error.message})`);
  }
  if (!Array.isArray(skipped)) throw new Error('memda init report carried no skipped list');
  return { dataDir, skipped };
}

// ---------------------------------------------------------------------------------------------
// Key read
// ---------------------------------------------------------------------------------------------

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The manifest's own ignore globs (`column-classes.json` `ignoreTables`, `*` the only metacharacter):
// the tables the migrator never plans. The key list covers exactly what the manifest covers, so a scan
// can never be driven by a table the engine would not read.
function ignoreMatchers(classes) {
  return (classes.ignoreTables || []).map((glob) => new RegExp(`^${String(glob).split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^]*')}$`));
}

const SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];
const VEC0_SHADOW_RE = /_(?:chunks|info|rowids|vector_chunks\d+)$/;

// The tables the migrator PLANS: every real table of one database, without the virtual tables' shadow
// families (a virtual table's PRAGMA throws without its module loaded, and its rows belong to its shadow
// tables, which are never row-scanned) and without the manifest's own ignore globs.
function rowTables(db, { classes = null } = {}) {
  const ignored = ignoreMatchers(classes || {});
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  const derived = new Set();
  for (const row of tables) {
    if (!/USING\s+(fts[45]|vec0)/i.test(row.sql || '')) continue;
    derived.add(row.name);
    for (const suffix of SHADOW_SUFFIXES) derived.add(`${row.name}${suffix}`);
  }
  return tables.filter((row) => !derived.has(row.name) && !VEC0_SHADOW_RE.test(row.name) && !ignored.some((re) => re.test(row.name)));
}

// Columns that HOLD A MEMORY ID without a declared FOREIGN KEY (the migrator's own soft references,
// key-collision.js SOFT_REFERENCES, are CHECKED against this list by its drift test). Three mechanical
// shapes, no table-name list: the name itself (`memory_id`, `<brand>_memory_id`, `source_memory_ids`);
// an entity-keyed row store (`entity_id` beside `entity_type`); a generic row clock (`row_id` beside
// `table_name`, which names a row of another table). A column the product adds under one of these shapes
// shows up here, so the drift test fails until the rule names it.
const MEMORY_ID_NAME_RE = /(?:^|_)memory_id$/;
const MEMORY_IDS_NAME_RE = /(?:^|_)memory_ids$/;

function memoryRefColumnsOf(db, { classes = null } = {}) {
  const out = [];
  for (const row of rowTables(db, { classes })) {
    const columns = db.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all().map((c) => c.name);
    for (const column of columns) {
      const byName = MEMORY_ID_NAME_RE.test(column) || MEMORY_IDS_NAME_RE.test(column);
      const byShape = (column === 'entity_id' && columns.includes('entity_type'))
        || (column === 'row_id' && columns.includes('table_name'));
      if (byName || byShape) out.push({ table: row.name, column });
    }
  }
  return out.sort((a, b) => (a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table)));
}

// Every UNIQUE index and PRIMARY KEY of one database, as an array of column-name arrays. A partial
// index (a WHERE clause) still constrains its rows, so it is included: `idx_memories_source_unique`
// is exactly that shape. A key whose columns cannot be read is skipped by name (an expression index
// has no column list), never guessed at.
function keysOf(db, { classes = null } = {}) {
  const keys = new Map(); // table -> array of column arrays
  const add = (table, columns) => {
    if (!columns.length) return;
    const list = keys.get(table) || [];
    if (!list.some((existing) => existing.length === columns.length && existing.every((c, i) => c === columns[i]))) list.push(columns);
    keys.set(table, list);
  };
  for (const row of rowTables(db, { classes })) {
    const pk = db.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all()
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => c.name);
    // An INTEGER PRIMARY KEY is the rowid alias: it carries no brand value and can never collide.
    const realPk = pk.length === 1 && /INTEGER/i.test(String(db.prepare(`PRAGMA table_info(${quoteIdent(row.name)})`).all().find((c) => c.name === pk[0]).type));
    if (pk.length && !realPk) add(row.name, pk);
    for (const index of db.prepare(`PRAGMA index_list(${quoteIdent(row.name)})`).all()) {
      if (!Number(index.unique)) continue;
      const columns = db.prepare(`PRAGMA index_info(${quoteIdent(index.name)})`).all()
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map((c) => c.name)
        .filter((name) => name !== null && name !== undefined); // an expression index reports null
      if (columns.length !== db.prepare(`PRAGMA index_info(${quoteIdent(index.name)})`).all().length) continue;
      add(row.name, columns);
    }
  }
  const out = {};
  for (const table of [...keys.keys()].sort()) {
    out[table] = keys.get(table).sort((a, b) => a.join(',').localeCompare(b.join(',')));
  }
  return out;
}

function buildKeyList({ root }) {
  const dirs = resolveProductDirs(root);
  if (!dirs) throw new Error(`refusing: no product sources under ${root} (looked for packages/ctm/db.js and packages/agent/brain/schema.js)`);
  const classes = JSON.parse(fs.readFileSync(path.join(INSTALLER_DIR, 'lib/migrate/column-classes.json'), 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-unique-keys-'));
  try {
    const ctmData = buildCtmDbs(tmp, dirs.ctmDir);
    const { dataDir: memdaData, skipped } = buildBrainDb(tmp, dirs.memdaDir);
    const dbs = {};
    const memoryRefs = {};
    for (const name of fs.readdirSync(ctmData).sort()) {
      if (!name.endsWith('.db')) continue;
      const db = new DatabaseSync(path.join(ctmData, name), { readOnly: true });
      try {
        dbs[name] = { tables: keysOf(db, { classes }) };
        memoryRefs[name] = memoryRefColumnsOf(db, { classes });
      } finally { db.close(); }
    }
    const brain = new DatabaseSync(path.join(memdaData, BRAIN_DB_FILE), { readOnly: true });
    try {
      dbs[BRAIN_DB_FILE] = { tables: keysOf(brain, { classes }) };
      memoryRefs[BRAIN_DB_FILE] = memoryRefColumnsOf(brain, { classes });
    } finally { brain.close(); }
    return { dbs, memoryRefs, skippedEnsures: skipped };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The committed file: the key sets plus the provenance a reviewer needs (counts, never a value).
function buildManifest({ dbs, memoryRefs = {}, skippedEnsures = [] }) {
  let tables = 0;
  let keys = 0;
  let refs = 0;
  for (const entry of Object.values(dbs)) {
    for (const list of Object.values(entry.tables)) { tables += 1; keys += list.length; }
  }
  for (const list of Object.values(memoryRefs)) refs += list.length;
  return {
    // How to read this file: `<db file>` -> `<table>` -> one array per key (its column names, in
    // key order). A partial UNIQUE index is included: it constrains the rows it selects.
    note: 'generated by packages/installer/bin/migrate-unique-keys.js from a fresh schema of this build',
    counts: { dbs: Object.keys(dbs).length, tables, keys, refs, skippedEnsures },
    dbs,
    // `memoryRefs`: `<db file>` -> every column of that database that HOLDS A MEMORY ID without a
    // declared FOREIGN KEY (`{table, column}`), by name or by the two entity/keyed shapes. The
    // migrator's own soft-reference rule (key-collision.js SOFT_REFERENCES) is CHECKED against this
    // list by packages/installer/tests/migrate-column-classes.test.js, so a product schema that grows one shows
    // up as a stale file here and as a failed drift test there.
    memoryRefs,
  };
}

function diffManifest(fresh, committed) {
  const problems = [];
  const freshDbs = (fresh && fresh.dbs) || {};
  const dbs = new Set([...Object.keys(freshDbs), ...Object.keys(committed.dbs || {})]);
  for (const db of [...dbs].sort()) {
    const a = freshDbs[db] ? freshDbs[db].tables : {};
    const b = (committed.dbs && committed.dbs[db] && committed.dbs[db].tables) || {};
    for (const table of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const left = (a[table] || []).map((k) => k.join(','));
      const right = (b[table] || []).map((k) => k.join(','));
      for (const key of left) if (!right.includes(key)) problems.push(`${db}.${table}: ${key} is missing`);
      for (const key of right) if (!left.includes(key)) problems.push(`${db}.${table}: ${key} is no longer a key`);
    }
  }
  const refDbs = new Set([...Object.keys(fresh.memoryRefs || {}), ...Object.keys(committed.memoryRefs || {})]);
  for (const db of [...refDbs].sort()) {
    const left = ((fresh.memoryRefs || {})[db] || []).map((ref) => `${ref.table}.${ref.column}`);
    const right = (((committed.memoryRefs || {})[db]) || []).map((ref) => `${ref.table}.${ref.column}`);
    for (const ref of left) if (!right.includes(ref)) problems.push(`${db}.${ref}: a memory-id column the committed list does not name`);
    for (const ref of right) if (!left.includes(ref)) problems.push(`${db}.${ref}: no longer a memory-id column`);
  }
  return problems;
}

function main(argv = process.argv.slice(2)) {
  const check = argv.includes('--check');
  const root = resolveRepoRoot(INSTALLER_DIR);
  const tools = resolveToolsDir(root);
  if (!tools) {
    process.stderr.write('refusing: this tree has no tools directory (tools/bounded.js)\n');
    return 1;
  }
  let fresh;
  try {
    fresh = buildKeyList({ root });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const manifest = buildManifest(fresh);
  if (!check) {
    fs.writeFileSync(OUT_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`wrote ${path.relative(root, OUT_PATH)}\n`);
    return 0;
  }
  let committed;
  try {
    committed = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`--check: no key list at ${OUT_PATH} (run the generator first)`);
    throw error;
  }
  const problems = diffManifest(fresh, committed);
  if (problems.length) {
    process.stderr.write(`unique-keys.json is out of step (${problems.length}):\n`);
    for (const problem of problems) process.stderr.write(`  ${problem}\n`);
    return 1;
  }
  process.stdout.write('unique-keys.json is in step\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { buildKeyList, buildManifest, diffManifest, ignoreMatchers, keysOf, memoryRefColumnsOf, resolveRepoRoot, rowTables, OUT_PATH };
