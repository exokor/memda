'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `migrate readopt` -- the IN-PLACE re-adoption of an ALREADY-migrated data directory.
//
//   * the shape it exists for: a home an OLDER migrator converted (this build's file, table and column
//     names) but did not BRAND-CONVERT -- the enum cells still hold the legacy token and the schema SQL
//     still spells it inside a quoted literal, so the current build refuses the home's first boot at
//     SQLITE_CONSTRAINT_CHECK.
//   * what it must do: rewrite those cells and those DDL literals in place, with the engine and the
//     verifier the migrator itself uses, keeping `<db>.pre-readopt-<stamp>` as the rollback copy.
//   * what it must NOT do: touch a database that needs no change (a second run rewrites NOTHING), touch
//     identity/fingerprints (the copy stays a clone), or spawn a child process.
//
// Driven the way tests/migrate-brand-enums.test.js drives the engine: a real `readoptDataDir` over a
// SYNTHETIC directory, with the NON-identity brand pair the oss export produces (legacy != current) and
// the committed column manifest renamed the way the export renames it. In tools the pair is the identity
// and the whole step is a no-op, so the non-identity pair is the only thing that proves it.
//
// Every value and name is DERIVED from ../lib/brand.js (LEGACY.spellings, renameSpelling) or read from
// the manifest, so no tools-tree brand literal is pinned here and the export's renamed twin runs the
// same assertions.
//
// Safety: the fixture is SYNTHETIC, built under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda,
// ~/.cache/ctm-memda*), no service manager, no port and no network is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { readoptDataDir, formatReadopt, ROLLBACK_INFIX } = require('../lib/migrate/readopt');
// The provider-key half of readopt (the in-place repair of an already-migrated copy).
const { sealLabel, sealValue, openValue, providerKeyPath } = require('../lib/migrate/provider-keys');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');

// The NON-identity brand pair (the export's, built as tests/migrate-env-adoption.test.js:234 builds it).
const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  spellings: EXPORT_SPELLINGS,
  // The export renames the brain file too; the fixture must carry the CURRENT name, or readopt would
  // (correctly) refuse it as a directory that has not been migrated yet.
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// 'memda' and 'memda' -- two DIFFERENT legacy spellings that both map to the current brand, so the
// fixture proves the map is the pair's, not a single literal's.
const BARE = LEGACY.spellings[11];
const DASHED = LEGACY.spellings[8];
const CURRENT_TOKEN = exportSpelling(BARE);
assert.equal(exportSpelling(DASHED), CURRENT_TOKEN, 'the fixture assumes both legacy spellings map to one current token');

const BRAIN_FILE = EXPORT_CURRENT.brainDbFile;

// The host identity file a migrated copy carries: readopt must leave it byte-identical.
const IDENTITY_JSON = JSON.stringify({ instanceId: `${EXPORT_CURRENT.identityPrefix}example-box-0001`, createdAt: '2026-01-01T00:00:00Z' });

// The manifest as the EXPORT leaves it: the committed file's TEXT renamed through the brand pair. The
// committed manifest is keyed by CURRENT names -- exactly the names an already-migrated directory holds.
function exportColumns() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return JSON.parse(COLUMNS_TEXT.replace(re, (m) => map.get(m)));
}

// The free text every fixture DB carries: owner prose that CONTAINS the legacy word (never an exact
// token), so a byte-identical assertion is meaningful.
const FREE_TEXT = `owner prose mentioning ${BARE} and ${DASHED}, which is not a token`;

// The brain's brand-COMPOSITE schema literals -- the shape a real migrated home REFUSED on. The
// product spells the brand inside its own composite literals (`'<brand>-coding'` in a partial index
// predicate, the dotted `'<brand>.chat'` as a DEFAULT) and boots with `CREATE INDEX IF NOT EXISTS`,
// so a migrated index whose predicate kept the legacy token would survive boot and index nothing this
// build writes. Both legacy spellings are used, so the fixture proves the map is the pair's.
const CODING_SOURCE = `${BARE}-coding`;
const DIARY_SOURCE = `${DASHED}-diary`;
const CHAT_SOURCE = `${DASHED}.chat`;
// BARE and DASHED map to one current token, so both composites land on the same current spelling.
const CURRENT_CODING = `${CURRENT_TOKEN}-coding`;
const CURRENT_DIARY = `${CURRENT_TOKEN}-diary`;
const CURRENT_CHAT = `${CURRENT_TOKEN}.chat`;

// The manifest as the export leaves it, parsed once: constants and DDL below are built from it.
const EXPORT_MANIFEST = exportColumns();

// One manifest-declared brain table as fixture DDL: `id` is the primary key (verify reads rows by it)
// and every other column is TEXT -- the manifest CLASS is what the run reads, not a column type.
// `defaults` names the columns that must carry a DDL literal.
function manifestTableSql(table, defaults = {}) {
  const columns = Object.keys(EXPORT_MANIFEST.dbs[BRAIN_FILE].tables[table]);
  const rest = columns.filter((name) => name !== 'id');
  const decls = rest.map((name) => (defaults[name] === undefined ? `${name} TEXT` : `${name} TEXT NOT NULL DEFAULT '${defaults[name]}'`));
  return `CREATE TABLE ${table} (id TEXT PRIMARY KEY, ${decls.join(', ')})`;
}

// Insert rows by column NAME (the manifest tables have too many columns for a positional list).
function insertNamed(db, table, rows) {
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((c) => row[c]));
  }
}

// One migrated-shape source DB per fixture file: CURRENT names, LEGACY cells, LEGACY DDL literals.
function buildTables(dataDir) {
  const made = {};
  const open = (file) => {
    const db = new DatabaseSync(path.join(dataDir, file));
    made[file] = db;
    return db;
  };

  const brain = open(BRAIN_FILE);
  brain.exec(`CREATE TABLE conversation_projection_v2 (
    stable_key TEXT PRIMARY KEY, text TEXT DEFAULT '', provider TEXT NOT NULL DEFAULT '')`);
  brain.exec(`CREATE TABLE conversation_projection_origins_v2 (
    stable_key TEXT PRIMARY KEY,
    origin TEXT NOT NULL CHECK (origin IN ('ctm','${BARE}','${DASHED}'))
  ) WITHOUT ROWID`);
  brain.exec(`CREATE TABLE routing_workflow_nodes (
    workflow_id TEXT NOT NULL, node_id TEXT NOT NULL, runner TEXT DEFAULT '${BARE}',
    PRIMARY KEY (workflow_id, node_id)
  )`);
  const insertProjection = brain.prepare('INSERT INTO conversation_projection_v2 (stable_key, text, provider) VALUES (?,?,?)');
  insertProjection.run('k1', FREE_TEXT, BARE);
  insertProjection.run('k2', 'plain prose', 'claude');
  insertProjection.run('k3', 'third prose', DASHED);
  insertProjection.run('k4', 'fourth prose', '');
  const insertOrigin = brain.prepare('INSERT INTO conversation_projection_origins_v2 (stable_key, origin) VALUES (?,?)');
  insertOrigin.run('k1', BARE);
  insertOrigin.run('k2', 'ctm');
  insertOrigin.run('k3', DASHED);
  brain.prepare('INSERT INTO routing_workflow_nodes (workflow_id, node_id, runner) VALUES (?,?,?)').run('w1', 'n1', BARE);

  // The brand-COMPOSITE shape: two manifest-declared tables whose DDL/comments spell the brand inside a
  // literal -- `memories`' partial index predicates and the ledger's DEFAULT source -- with CELLS that
  // hold the same composite values, so a schema/cell disagreement is visible.
  brain.exec(manifestTableSql('memories'));
  brain.exec(manifestTableSql('model_usage_ledger', { source: CHAT_SOURCE }));
  brain.exec(`CREATE INDEX idx_memories_project_journal ON memories(source_channel, timestamp DESC)
    WHERE archived_at IS NULL AND source = '${CODING_SOURCE}' AND memory_type = 'coding_journal'`);
  brain.exec(`CREATE INDEX idx_memories_stale_unrecalled ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
    WHERE archived_at IS NULL
      AND ((source = '${CODING_SOURCE}' AND memory_type = 'coding_journal')
        OR (source = '${DIARY_SOURCE}' AND memory_type = 'agent_diary'))`);
  insertNamed(brain, 'memories', [
    { id: 'm1', source: CODING_SOURCE, source_channel: 'coding', memory_type: 'coding_journal', timestamp: 1, content: FREE_TEXT },
    { id: 'm2', source: DIARY_SOURCE, memory_type: 'agent_diary', timestamp: 2, content: 'diary text' },
    { id: 'm3', source: 'claude-code-jsonl', memory_type: 'coding_session_exchange', timestamp: 3, content: 'retired source' },
  ]);
  insertNamed(brain, 'model_usage_ledger', [
    { id: 'r1', source: CHAT_SOURCE, request_id: 'req-1' },
    { id: 'r2', source: CHAT_SOURCE, request_id: 'req-2' },
  ]);

  const core = open('core.db');
  core.exec(`CREATE TABLE session_model_preferences (
    ctm_session_id TEXT PRIMARY KEY, agent_type TEXT NOT NULL DEFAULT '${BARE}')`);
  core.prepare('INSERT INTO session_model_preferences (ctm_session_id, agent_type) VALUES (?,?)').run('s1', BARE);
  core.prepare('INSERT INTO session_model_preferences (ctm_session_id, agent_type) VALUES (?,?)').run('s2', 'codex');

  const taskManager = open('task-manager.db');
  taskManager.exec(`CREATE TABLE conversation_text_items_v2 (
    item_id TEXT PRIMARY KEY, text TEXT DEFAULT '', provider TEXT NOT NULL DEFAULT '')`);
  taskManager.exec(`CREATE TABLE source_archive_manifest (
    source_path TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK (provider IN ('claude','codex','${BARE}')))`);
  taskManager.prepare('INSERT INTO conversation_text_items_v2 (item_id, text, provider) VALUES (?,?,?)').run('i1', FREE_TEXT, BARE);
  taskManager.prepare('INSERT INTO conversation_text_items_v2 (item_id, text, provider) VALUES (?,?,?)').run('i2', 'plain owner text', 'codex');
  taskManager.prepare('INSERT INTO source_archive_manifest (source_path, provider) VALUES (?,?)').run('/example/transcripts/a.jsonl', BARE);

  for (const db of Object.values(made)) db.close();
}

// A migrated-shape data directory under os.tmpdir(): `<base>/example-user/<current home>/data`.
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-readopt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const home = path.join(base, 'example-user');
  const dataDir = path.join(home, CURRENT.homeDirName, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  buildTables(dataDir);
  // The host identity file: readopt must never read, write or rename it, so the copy stays a clone.
  fs.writeFileSync(path.join(dataDir, EXPORT_CURRENT.brainIdentityFile), `${IDENTITY_JSON}\n`);
  return { base, home, dataDir };
}

// ---- read-only inspectors -----------------------------------------------------------------------

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const rowsOf = (dbPath, sql, ...args) => withDb(dbPath, (db) => db.prepare(sql).all(...args));

const objectSql = (dbPath, type, name) => withDb(dbPath, (db) => {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name);
  return row ? row.sql : null;
});

function tableCounts(dbPath) {
  return withDb(dbPath, (db) => {
    const out = {};
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const { name } of tables) out[name] = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n;
    return out;
  });
}

// Every file under `dir`, with its size, mtime and sha256: "wrote nothing" is a bytes-level claim.
function treeState(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    if (!stat.isFile()) { out[name] = { dir: true }; continue; }
    out[name] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    };
  }
  return out;
}

const rollbackFiles = (dataDir) => fs.readdirSync(dataDir).filter((name) => name.includes(ROLLBACK_INFIX)).sort();

const readopt = (f, extra = {}) => readoptDataDir({
  dataDir: f.dataDir, classes: exportColumns(), brand: BRAND, homedir: f.home, log: () => {}, ...extra,
});

// Same two calls, with the caller's own log captured (the CLI's contract: every line goes to `log`).
function readoptWithLog(f, extra = {}) {
  const lines = [];
  return readoptDataDir({
    dataDir: f.dataDir, classes: exportColumns(), brand: BRAND, homedir: f.home,
    log: (line) => lines.push(line), ...extra,
  }).then((result) => ({ result, lines }));
}

// ---- tests ---------------------------------------------------------------------------------------

test('readopt rewrites the brand enum cells and the brand-token DDL of a migrated dir, keeping a rollback copy', async (t) => {
  const f = fixture(t);
  const beforeCounts = {
    [BRAIN_FILE]: tableCounts(path.join(f.dataDir, BRAIN_FILE)),
    'core.db': tableCounts(path.join(f.dataDir, 'core.db')),
    'task-manager.db': tableCounts(path.join(f.dataDir, 'task-manager.db')),
  };

  const result = await readopt(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.ok, true);
  assert.deepEqual(result.dbs.map((db) => db.file), ['core.db', BRAIN_FILE, 'task-manager.db']);

  // (a) the BRAIN: every tag cell is current, and the free text is byte-identical.
  const providers = new Map(rowsOf(path.join(f.dataDir, BRAIN_FILE), 'SELECT stable_key, provider FROM conversation_projection_v2')
    .map((row) => [row.stable_key, row.provider]));
  assert.deepEqual(providers, new Map([['k1', CURRENT_TOKEN], ['k2', 'claude'], ['k3', CURRENT_TOKEN], ['k4', '']]), 'the brain provider cells');
  const origins = new Map(rowsOf(path.join(f.dataDir, BRAIN_FILE), 'SELECT stable_key, origin FROM conversation_projection_origins_v2')
    .map((row) => [row.stable_key, row.origin]));
  assert.deepEqual(origins, new Map([['k1', CURRENT_TOKEN], ['k2', 'ctm'], ['k3', CURRENT_TOKEN]]), 'the brain origin cells');
  assert.deepEqual(
    rowsOf(path.join(f.dataDir, BRAIN_FILE), 'SELECT workflow_id, runner FROM routing_workflow_nodes').map((row) => ({ ...row })),
    [{ workflow_id: 'w1', runner: CURRENT_TOKEN }],
  );
  // The free text is NOT a token: byte-identical, legacy word and all.
  for (const row of rowsOf(path.join(f.dataDir, BRAIN_FILE), 'SELECT stable_key, text FROM conversation_projection_v2')) {
    const expected = { k1: FREE_TEXT, k2: 'plain prose', k3: 'third prose', k4: 'fourth prose' }[row.stable_key];
    assert.equal(row.text, expected, `free text ${row.stable_key} was rewritten`);
  }

  // (b) the brain's CHECK and DEFAULT carry the current token, and the legacy one is gone.
  const originSql = objectSql(path.join(f.dataDir, BRAIN_FILE), 'table', 'conversation_projection_origins_v2');
  assert.ok(originSql.includes(`'${CURRENT_TOKEN}'`), `the CHECK must name the current token:\n${originSql}`);
  assert.ok(!originSql.includes(`'${BARE}'`) && !originSql.includes(`'${DASHED}'`), `the CHECK still names a legacy token:\n${originSql}`);
  assert.match(originSql, /WITHOUT ROWID/, 'the table options survived the rebuild');
  const nodeSql = objectSql(path.join(f.dataDir, BRAIN_FILE), 'table', 'routing_workflow_nodes');
  assert.ok(nodeSql.includes(`DEFAULT '${CURRENT_TOKEN}'`), `the runner DEFAULT must be current:\n${nodeSql}`);
  const prefsSql = objectSql(path.join(f.dataDir, 'core.db'), 'table', 'session_model_preferences');
  assert.ok(prefsSql.includes(`DEFAULT '${CURRENT_TOKEN}'`), `the agent_type DEFAULT must be current:\n${prefsSql}`);
  const manifestSql = objectSql(path.join(f.dataDir, 'task-manager.db'), 'table', 'source_archive_manifest');
  assert.ok(manifestSql.includes(`'${CURRENT_TOKEN}'`) && !manifestSql.includes(`'${BARE}'`), `the provider CHECK must be current:\n${manifestSql}`);

  // The migrated CHECK is a live constraint: it takes the current token and refuses the legacy one.
  const live = new DatabaseSync(path.join(f.dataDir, 'task-manager.db'));
  try {
    live.prepare('INSERT INTO source_archive_manifest (source_path, provider) VALUES (?,?)').run('/example/transcripts/b.jsonl', CURRENT_TOKEN);
    assert.throws(
      () => live.prepare('INSERT INTO source_archive_manifest (source_path, provider) VALUES (?,?)').run('/example/transcripts/c.jsonl', BARE),
      /constraint failed/i,
      'the migrated CHECK must refuse the legacy token',
    );
    live.prepare('DELETE FROM source_archive_manifest WHERE source_path = ?').run('/example/transcripts/b.jsonl');
  } finally {
    live.close();
  }

  // (c) the other two databases: the tag cell is current, the free text untouched.
  assert.deepEqual(
    rowsOf(path.join(f.dataDir, 'core.db'), 'SELECT ctm_session_id, agent_type FROM session_model_preferences').map((row) => ({ ...row })),
    [{ ctm_session_id: 's1', agent_type: CURRENT_TOKEN }, { ctm_session_id: 's2', agent_type: 'codex' }],
  );
  assert.deepEqual(
    rowsOf(path.join(f.dataDir, 'task-manager.db'), 'SELECT item_id, text, provider FROM conversation_text_items_v2').map((row) => ({ ...row })),
    [{ item_id: 'i1', text: FREE_TEXT, provider: CURRENT_TOKEN }, { item_id: 'i2', text: 'plain owner text', provider: 'codex' }],
  );

  // (d) per-table row counts are unchanged, and the rollback copies hold the OLD data.
  const rolls = rollbackFiles(f.dataDir);
  assert.equal(rolls.length, 3, `one rollback copy per re-adopted DB: ${JSON.stringify(rolls)}`);
  for (const db of result.dbs) {
    assert.equal(db.verify, 'ok', `${db.file}: verify`);
    assert.equal(db.unchanged, false, `${db.file}: a file with a plan is re-adopted`);
    assert.ok(Number.isInteger(db.ms) && db.ms >= 0, `${db.file}: ms`);
    assert.ok(db.rollback.startsWith(path.join(f.dataDir, `${db.file}${ROLLBACK_INFIX}`)), `${db.file}: rollback path ${db.rollback}`);
    assert.ok(fs.existsSync(db.rollback), `${db.file}: the rollback copy exists`);
    assert.deepEqual(tableCounts(path.join(f.dataDir, db.file)), beforeCounts[db.file], `${db.file}: row counts`);
    assert.deepEqual(tableCounts(db.rollback), beforeCounts[db.file], `${db.file}: the rollback copy keeps the old counts`);
  }
  // The rollback copy is the ORIGINAL bytes: it still holds the legacy token the new file no longer has.
  const brain = result.dbs.find((db) => db.file === BRAIN_FILE);
  assert.equal(rowsOf(brain.rollback, 'SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key = ?', 'k1')[0].origin, BARE);

  // (e) the plan the run reports is counts and names only.
  assert.deepEqual(brain.cellsByColumn, {
    'conversation_projection_origins_v2.origin': 2,
    'conversation_projection_v2.provider': 2,
    'routing_workflow_nodes.runner': 1,
    'memories.source': 2,
    'model_usage_ledger.source': 2,
  });
  assert.equal(brain.cells, 9);
  assert.deepEqual(brain.ddl.map((o) => `${o.type}:${o.name}`).sort(), [
    'index:idx_memories_project_journal',
    'index:idx_memories_stale_unrecalled',
    'table:conversation_projection_origins_v2',
    'table:model_usage_ledger',
    'table:routing_workflow_nodes',
  ].sort());
  assert.equal(result.dbs.find((db) => db.file === 'core.db').cells, 1, 'core.db: one agent_type cell');
  assert.equal(result.dbs.find((db) => db.file === 'task-manager.db').cells, 2, 'task-manager.db: two provider cells');
  // Nothing in the result (or in the human summary) is a cell VALUE.
  const rendered = `${JSON.stringify(result)}\n${formatReadopt(result)}`;
  assert.equal(rendered.includes(FREE_TEXT), false, 'no free text may reach the result');

  // (f) identity is NOT touched: the host identity file is byte-identical (no fingerprint re-stamp),
  // and it is not reported as a database.
  assert.equal(fs.readFileSync(path.join(f.dataDir, EXPORT_CURRENT.brainIdentityFile), 'utf8'), `${IDENTITY_JSON}\n`);
  assert.equal(result.dbs.some((db) => db.file === EXPORT_CURRENT.brainIdentityFile), false);
});

test('a dry run plans every database and writes nothing at all', async (t) => {
  const f = fixture(t);
  const before = treeState(f.dataDir);
  const { result, lines } = await readoptWithLog(f, { dryRun: true });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.dryRun, true);
  assert.deepEqual(treeState(f.dataDir), before, 'a dry run writes nothing');
  assert.deepEqual(rollbackFiles(f.dataDir), [], 'a dry run renames nothing');
  // The plan is the answer: per column cell counts, and the DDL objects that would be rebuilt.
  const brain = result.dbs.find((db) => db.file === BRAIN_FILE);
  assert.equal(brain.cells, 9);
  assert.deepEqual(brain.ddl.map((o) => `${o.type}:${o.name}`).sort(), [
    'index:idx_memories_project_journal',
    'index:idx_memories_stale_unrecalled',
    'table:conversation_projection_origins_v2',
    'table:model_usage_ledger',
    'table:routing_workflow_nodes',
  ].sort());
  for (const db of result.dbs) {
    assert.equal(db.verify, null, `${db.file}: a dry run verifies nothing`);
    assert.equal(db.rollback, null, `${db.file}: a dry run renames nothing`);
  }
  assert.match(lines.join('\n'), /dry run ok/);
});

test('a second run plans nothing, reports unchanged, and rewrites no file', async (t) => {
  const f = fixture(t);
  const first = await readopt(f);
  assert.equal(first.exitCode, 0, JSON.stringify(first.refusals));
  const afterFirst = treeState(f.dataDir);

  const second = await readopt(f);
  assert.equal(second.exitCode, 0, JSON.stringify(second.refusals));
  assert.equal(second.ok, true);
  for (const db of second.dbs) {
    assert.equal(db.unchanged, true, `${db.file}: nothing to do`);
    assert.equal(db.cells, 0, `${db.file}: 0 cells`);
    assert.deepEqual(db.ddl, [], `${db.file}: 0 DDL objects`);
    assert.equal(db.rollback, null, `${db.file}: an unchanged DB is never renamed`);
  }
  assert.deepEqual(treeState(f.dataDir), afterFirst, 'the second run must not write a byte (mtimes included)');
  assert.equal(rollbackFiles(f.dataDir).length, 3, 'the first run\'s rollback copies are still there');
});

// The regression: the engine's DDL literal rule used to rewrite a literal only when it was EXACTLY a
// legacy spelling, while the verifier mapped every literal through the value rule. A home whose
// `memories` partial indexes predicate on `source = '<legacy>-coding'` (and whose ledger DEFAULT is
// the dotted '<legacy>.chat') kept the legacy token -- the index matched nothing this build writes --
// and readopt REFUSED it with "0 mismatch(es)", naming nothing.
test('readopt rewrites the brand-COMPOSITE DDL literals in place, and their cells with them', async (t) => {
  const f = fixture(t);

  const result = await readopt(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));

  const brain = path.join(f.dataDir, BRAIN_FILE);
  // (a) the schema: every composite literal is the CURRENT spelling, and no legacy one survived.
  const journal = objectSql(brain, 'index', 'idx_memories_project_journal');
  assert.ok(journal.includes(`'${CURRENT_CODING}'`), `the index must predicate on the current token:\n${journal}`);
  assert.ok(!journal.includes(`'${CODING_SOURCE}'`), `the index still names the legacy token:\n${journal}`);
  const stale = objectSql(brain, 'index', 'idx_memories_stale_unrecalled');
  assert.ok(stale.includes(`'${CURRENT_CODING}'`) && stale.includes(`'${CURRENT_DIARY}'`), `both composites must be current:\n${stale}`);
  const ledger = objectSql(brain, 'table', 'model_usage_ledger');
  assert.ok(ledger.includes(`DEFAULT '${CURRENT_CHAT}'`), `the ledger DEFAULT must be current:\n${ledger}`);
  assert.ok(!ledger.includes(`'${CHAT_SOURCE}'`), `the ledger DEFAULT still names the legacy token:\n${ledger}`);
  const legacyLeft = withDb(brain, (db) => db.prepare('SELECT type, name, sql FROM sqlite_master').all()
    .filter((row) => row.sql && row.sql.includes(`'${BARE}-`)).map((row) => `${row.type}:${row.name}`));
  assert.deepEqual(legacyLeft, [], 'the re-adopted schema still carries a legacy composite literal');

  // (b) the cells moved with the predicates (the `tag` class), so the index matches the rows it names.
  assert.deepEqual(
    rowsOf(brain, 'SELECT id, source FROM memories ORDER BY id').map((row) => ({ ...row })),
    [
      { id: 'm1', source: CURRENT_CODING },
      { id: 'm2', source: CURRENT_DIARY },
      { id: 'm3', source: 'claude-code-jsonl' },
    ],
  );
  assert.deepEqual(
    rowsOf(brain, 'SELECT id, source FROM model_usage_ledger ORDER BY id').map((row) => ({ ...row })),
    [{ id: 'r1', source: CURRENT_CHAT }, { id: 'r2', source: CURRENT_CHAT }],
  );
  // INDEXED BY is the proof predicate and index agree: SQLite refuses a partial index the query's
  // WHERE does not imply, so the CURRENT predicate is servable and the LEGACY one is not.
  const query = (source) => `SELECT id FROM memories INDEXED BY idx_memories_project_journal
    WHERE archived_at IS NULL AND source = '${source}' AND memory_type = 'coding_journal'`;
  assert.deepEqual(withDb(brain, (db) => db.prepare(query(CURRENT_CODING)).all().map((row) => row.id)), ['m1']);
  assert.throws(() => withDb(brain, (db) => db.prepare(query(CODING_SOURCE)).all()), /query solution/i);

  // (c) the verifier passed -- the DDL half included -- and the rollback copy is the OLD schema.
  const block = result.dbs.find((db) => db.file === BRAIN_FILE);
  assert.equal(block.verify, 'ok');
  assert.ok(objectSql(block.rollback, 'index', 'idx_memories_project_journal').includes(`'${CODING_SOURCE}'`), 'the rollback copy keeps the legacy predicate');
  assert.equal(rowsOf(block.rollback, 'SELECT source FROM model_usage_ledger WHERE id = ?', 'r1')[0].source, CHAT_SOURCE);
  // Owner text is still byte-identical, brand word and all.
  assert.equal(rowsOf(brain, 'SELECT content FROM memories WHERE id = ?', 'm1')[0].content, FREE_TEXT);
});

test('a verify refusal names the DDL object and kind, not just the row count', async (t) => {
  const f = fixture(t);
  const before = treeState(f.dataDir);
  // The seam this exercises: a clean row half ("0 mismatch(es)") with a failing DDL half. The
  // injected verifier fails ONLY the brain, so the refusal is the one this fixture's own DDL produces
  // (the earlier files were already re-adopted, and keep their own rollback copies).
  const verify = (options) => (options.dbFile === BRAIN_FILE
    ? {
      ok: false,
      mismatches: [],
      ddl: { checked: true, ok: false, objects: [], mismatches: [{ type: 'index', name: 'idx_memories_project_journal', kind: 'ddl_literal_mismatch' }] },
      schema: { checked: false, ok: true, diff: [] },
    }
    : { ok: true, mismatches: [], ddl: { checked: true, ok: true, objects: [], mismatches: [] }, schema: { checked: false, ok: true, diff: [] } });

  const result = await readopt(f, { verify });
  assert.equal(result.exitCode, 1);
  const text = result.refusals.join('\n');
  assert.match(text, /verify /);
  assert.match(text, /0 mismatch\(es\)/, `the row count is still reported:\n${text}`);
  assert.match(text, /ddl 1 mismatch\(es\)/, `the DDL half is reported by count:\n${text}`);
  assert.match(text, /ddl_literal_mismatch/, `the kind is named:\n${text}`);
  assert.match(text, /idx_memories_project_journal/, `the OBJECT is named (the defect this fixes):\n${text}`);
  assert.match(text, /schema not checked/, `the schema half reports what it was:\n${text}`);
  assert.match(text, /put back/, `the rollback promise is still stated:\n${text}`);
  // The refused database is byte-identical again (its own move was undone), and no rollback copy of it
  // is left behind.
  assert.deepEqual(treeState(f.dataDir)[BRAIN_FILE], before[BRAIN_FILE], 'the refused database is byte-identical again');
  assert.equal(rollbackFiles(f.dataDir).some((name) => name.startsWith(`${BRAIN_FILE}${ROLLBACK_INFIX}`)), false, 'the rolled-back copy was renamed back, not left behind');

  // A verifier that reports nothing at all still produces a readable refusal (defensive shape).
  const terse = await readopt(f, { verify: () => ({ ok: false }) });
  assert.equal(terse.exitCode, 1);
  assert.match(terse.refusals.join('\n'), /0 mismatch\(es\), ddl ok, schema not checked/);
});

test('a non-empty -wal beside a database refuses, and nothing is touched', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dataDir, `${BRAIN_FILE}-wal`), 'un-checkpointed write\n');
  const before = treeState(f.dataDir);

  const result = await readopt(f);
  assert.equal(result.exitCode, 1, 'a WAL still holding bytes is a running instance');
  assert.match(result.refusals.join('\n'), /-wal is non-empty/);
  assert.deepEqual(treeState(f.dataDir), before, 'a refusal writes nothing');
});

test('a live pid file refuses, and an empty -wal does not', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dataDir, `${BRAIN_FILE}-wal`), '');
  const runDir = path.join(f.dataDir, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'ctm.pid'), `${process.pid}\n`);

  const result = await readopt(f);
  assert.equal(result.exitCode, 1);
  assert.match(result.refusals.join('\n'), new RegExp(`names the live pid ${process.pid}`));
  assert.equal(rollbackFiles(f.dataDir).length, 0);

  // The same directory, with the holder gone: an empty -wal is not a running instance.
  fs.rmSync(path.join(runDir, 'ctm.pid'));
  const ok = await readopt(f, { isAlive: () => false });
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.refusals));
});

test('a verify failure puts the original file back and leaves no half-adopted database', async (t) => {
  const f = fixture(t);
  const before = treeState(f.dataDir);

  // The verifier seam: one injected failure, for the docstring's "a verify failure restores the
  // original file" promise.
  const result = await readopt(f, { verify: () => ({ ok: false, mismatches: [{ table: 'conversation_projection_v2', kind: 'cell' }] }) });
  assert.equal(result.exitCode, 1);
  assert.match(result.refusals.join('\n'), /verify/);
  assert.match(result.refusals.join('\n'), /put back/);
  assert.deepEqual(treeState(f.dataDir), before, 'the refused database is byte-identical again');
  assert.deepEqual(rollbackFiles(f.dataDir), [], 'the rollback copy was renamed back, not left behind');
  assert.equal(fs.existsSync(`${path.join(f.dataDir, BRAIN_FILE)}.partial`), false, 'no partial target is left');
});

test('readopt never spawns a child process', async (t) => {
  const f = fixture(t);
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); return { status: 0, stdout: '', stderr: '' }; };
  const originals = {};
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    originals[name] = childProcess[name];
    childProcess[name] = record(name);
  }
  t.after(() => { for (const name of Object.keys(originals)) childProcess[name] = originals[name]; });

  const result = await readopt(f);
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(calls, [], 'readopt is a data-dir-only operation: it runs no system command');
});

test('a directory that has NOT been migrated is refused, and so is a usage problem', async (t) => {
  const f = fixture(t);
  // The legacy brain name is the explicit "this is not a migrated directory" marker.
  fs.renameSync(path.join(f.dataDir, BRAIN_FILE), path.join(f.dataDir, LEGACY.brainDbFile));
  const before = treeState(f.dataDir);
  const notMigrated = await readopt(f);
  assert.equal(notMigrated.exitCode, 1);
  assert.match(notMigrated.refusals.join('\n'), new RegExp(LEGACY.brainDbFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(treeState(f.dataDir), before, 'a refusal writes nothing');

  // A missing/empty --data is a usage problem (exit 2), and so is a directory with no known database.
  assert.equal((await readoptDataDir({ classes: exportColumns(), brand: BRAND, log: () => {} })).exitCode, 2);
  assert.equal((await readoptDataDir({ dataDir: path.join(f.base, 'nope'), classes: exportColumns(), brand: BRAND, log: () => {} })).exitCode, 2);
  const empty = path.join(f.base, 'empty-data');
  fs.mkdirSync(empty, { recursive: true });
  const none = await readoptDataDir({ dataDir: empty, classes: exportColumns(), brand: BRAND, log: () => {} });
  assert.equal(none.exitCode, 1);
  assert.match(none.refusals.join('\n'), /holds no current-brand database/);
});

// ---- The provider key and the sealed provider credentials ---------------------------------
//
// An already-migrated copy an OLDER migrator produced holds `model_providers` rows sealed under the
// LEGACY label and no `<data>/keys/provider.key` at all (the file step never walked the dir the real
// key lives in). readopt is the in-place repair: carry the key from `--key-from` (or the home the
// migration journal records) and re-seal under THIS build's label, so the copy boots.

// One `model_providers` table, built from the export-shaped manifest so no column is unclassified,
// with `rows` inserted by column name.
function providerRows(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, BRAIN_FILE));
  db.exec(manifestTableSql('model_providers'));
  insertNamed(db, 'model_providers', rows.map((row) => ({ name: row.id, type: 'anthropic', ...row })));
  db.close();
}

// The legacy home's key, in the split layout a real install has (beside the real brain, under
// live-data/): the directory a `--key-from` names.
function legacyKeyHome(base) {
  const dir = path.join(base, 'legacy-home', 'live-data');
  fs.mkdirSync(path.join(dir, 'keys'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(dir, 'keys'), 0o700);
  fs.writeFileSync(path.join(dir, 'keys', 'provider.key'), KEY, { mode: 0o600 });
  return dir;
}

const KEY = crypto.randomBytes(32);
// The export pair AS THE MIGRATOR SEES IT for the label: this file's own EXPORT_CURRENT leaves
// `stateDirId` at the tools value, which would collapse the two labels into one and make the re-seal
// unobservable. The exported build's slug is the export's own substitution of the tools one.
const PROVIDER_BRAND = { legacy: LEGACY, current: { ...EXPORT_CURRENT, stateDirId: exportSpelling(CURRENT.stateDirId) } };
assert.notEqual(sealLabel(PROVIDER_BRAND, 'legacy'), sealLabel(PROVIDER_BRAND, 'current'), 'the fixture assumes two different labels');
const PROVIDER_KEY_LABEL = sealLabel(PROVIDER_BRAND, 'current');

test('readopt carries the provider key and re-seals the sealed rows, then does nothing on a second run', async (t) => {
  const f = fixture(t);
  providerRows(f.dataDir, [
    { id: 'p1', api_key_encrypted: sealValue(sealLabel(PROVIDER_BRAND, 'legacy'), 'sk-example-readopt', KEY) },
    { id: 'p2', api_key_encrypted: 'sk-example-plain' },
  ]);
  const keyFrom = legacyKeyHome(f.base);

  const first = await readoptWithLog(f, { keyFrom, brand: PROVIDER_BRAND });
  assert.equal(first.result.exitCode, 0, JSON.stringify(first.result.refusals));
  assert.deepEqual(first.result.providerKeys, {
    ok: true, refusal: null, carried: 1, verified: true, sealed: 1, resealed: 1, alreadyCurrent: 0, failed: 0, plaintext: 1,
  });
  assert.match(first.lines.join('\n'), /provider_keys carried=1 verified=true sealed=1 resealed=1 alreadyCurrent=0 failed=0 plaintext=1/);

  // The key landed beside the copy's brain, 0600 in a 0700 dir, and the rows open under THIS build's
  // label (the legacy-sealed one changed; the legacy plaintext one rode through untouched).
  const carried = providerKeyPath(f.dataDir);
  assert.equal(fs.readFileSync(carried).equals(KEY), true);
  assert.equal(fs.statSync(carried).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(carried)).mode & 0o777, 0o700);
  const rows = withDb(path.join(f.dataDir, BRAIN_FILE), (db) => new Map(db.prepare('SELECT id, api_key_encrypted FROM model_providers').all().map((r) => [r.id, r.api_key_encrypted])));
  assert.equal(openValue(PROVIDER_KEY_LABEL, rows.get('p1'), KEY), 'sk-example-readopt');
  assert.equal(rows.get('p2'), 'sk-example-plain');

  const second = await readoptWithLog(f, { keyFrom, brand: PROVIDER_BRAND });
  assert.equal(second.result.exitCode, 0, JSON.stringify(second.result.refusals));
  assert.equal(second.result.providerKeys.carried, 0, 'the key is already there: nothing is carried again');
  assert.equal(second.result.providerKeys.alreadyCurrent, 1);
  assert.equal(second.result.providerKeys.resealed, 0);
});

test('readopt refuses a copy whose sealed rows have no key anywhere, and writes no key', async (t) => {
  const f = fixture(t);
  providerRows(f.dataDir, [{ id: 'p1', api_key_encrypted: sealValue(sealLabel(PROVIDER_BRAND, 'legacy'), 'sk-example-readopt', KEY) }]);
  // No --key-from and no migration journal beside the data dir: there is nowhere to read the key from.
  const result = await readoptWithLog(f, { brand: PROVIDER_BRAND });
  assert.equal(result.result.exitCode, 1);
  assert.equal(result.result.providerKeys.ok, false);
  assert.match(result.result.refusals.join('\n'), /provider_key_missing:/);
  assert.equal(fs.existsSync(providerKeyPath(f.dataDir)), false, 'a refusal writes no key file');
});
