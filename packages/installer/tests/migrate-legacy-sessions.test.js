'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The LEGACY kind (tools/migrate-column-classes.js LEGACY_TABLES): core.db's legacy `sessions` table.
// Current
// code creates it ONLY on an install that predates `ctm_sessions`
// (packages/ctm/db/parts/12-run-migrations.js:897, an inline ensureTableSchema whose guard
// needs neither table to exist yet), so this build's own fresh schema never has it and the manifest's
// fresh-schema pass cannot see it — while current code still reads and deletes its rows
// (packages/ctm/lib/session-file-resolver.js, lib/ghost-reaper-query.js,
// lib/session-identity-guard.js). Left unclassed, the migrator's census refuses the whole install.
//
// This test proves the migrator actually runs on a home that holds the table: the census reports 0
// unclassified AND 0 uncovered, the run succeeds, and the row's legacy-home path cells arrive in the
// target core.db rewritten under the new home (the `path` class — brand home map + --path-alias —
// never a byte copy).
//
// Safety: the fixture is built under fs.mkdtempSync(os.tmpdir()) and asserts that before its first
// write. No real data home (~/.memda, ~/.memda, ~/.local/state/ctm-memda, ~/.cache/ctm-memda*), no
// service and no network is touched. The legacy home directory name comes from LEGACY.homeDirName, so
// the export's renamed twin exercises the same code without a literal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { censusDataDir } = require('../lib/migrate/census');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const BRAND = { legacy: LEGACY, current: CURRENT };

// The legacy `sessions` DDL as its creator writes it (packages/ctm/db/parts/12-run-migrations.js:897),
// table statement only. A copy by necessity — the installer publishes on its own and cannot read the
// tools-side source tree — so the manifest-agreement assertion below keeps the two in step: a column
// this fixture has and the manifest does not is a census refusal, and vice versa is a manifest entry
// for a column no install has.
const SESSIONS_DDL = `CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent_session_id TEXT DEFAULT '',
  provider TEXT DEFAULT '',
  project_entry TEXT DEFAULT '',
  project_path TEXT DEFAULT '',
  cwd TEXT DEFAULT '',
  title TEXT DEFAULT '',
  user_renamed INTEGER DEFAULT 0,
  first_message TEXT DEFAULT '',
  starred INTEGER DEFAULT 0,
  jsonl_path TEXT DEFAULT '',
  file_size INTEGER DEFAULT 0,
  modified_at TEXT DEFAULT '',
  hostname TEXT DEFAULT '',
  model TEXT DEFAULT '',
  git_branch TEXT DEFAULT '',
  user_msg_count INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`;

// The legacy install and the target HOME:
//   <base>/example-home/<LEGACY.homeDirName>          the legacy home (--from), fromHome = its parent
//   <base>/example-home/<LEGACY.homeDirName>/data     the legacy data dir (core.db)
//   <base>/example-target                             the new HOME (--home)
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-legacy-sessions-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);

  const machineHome = path.join(base, 'example-home');
  const legacyHome = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(legacyHome, 'data');
  const toHome = path.join(base, 'example-target');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  // Every path cell sits UNDER the legacy home, which is what the `path` class rewrites.
  const row = {
    id: 'legacy-session-1',
    agent_session_id: 'agent-session-1',
    project_entry: 'example-project',
    project_path: path.join(legacyHome, 'projects', 'example-project'),
    cwd: path.join(legacyHome, 'projects', 'example-project', 'worktree'),
    title: 'a legacy session',
    first_message: 'hello',
    jsonl_path: path.join(legacyHome, 'transcripts', 'legacy-session-1.jsonl'),
    file_size: 4096,
    modified_at: '2026-01-02T03:04:05Z',
    hostname: 'example-host',
    model: 'example-model',
    git_branch: 'example/branch',
    user_msg_count: 3,
  };

  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  db.exec(SESSIONS_DDL);
  db.prepare(`INSERT INTO sessions
      (id, agent_session_id, project_entry, project_path, cwd, title, first_message, jsonl_path,
       file_size, modified_at, hostname, model, git_branch, user_msg_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.agent_session_id, row.project_entry, row.project_path, row.cwd, row.title,
    row.first_message, row.jsonl_path, row.file_size, row.modified_at, row.hostname, row.model,
    row.git_branch, row.user_msg_count);
  db.close();

  return { base, machineHome, legacyHome, dataDir, toHome, row };
}

// The target of a migrated database: the CURRENT name under <home>/<current home dir>/data.
const targetDb = (toHome, name) => path.join(toHome, CURRENT.homeDirName, 'data', createMaps().mapName(name));

function columnsOf(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT name FROM pragma_table_xinfo(?)').all('sessions').map((r) => r.name);
  } finally {
    db.close();
  }
}

function sessionsRow(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT project_path, cwd, jsonl_path, project_entry, agent_session_id
      FROM sessions WHERE id = 'legacy-session-1'`).get();
  } finally {
    db.close();
  }
}

test('the fixture declares exactly the manifest\'s sessions columns', (t) => {
  const f = fixture(t);
  const manifest = COLUMNS.dbs['core.db'].tables.sessions;
  assert.equal(typeof manifest, 'object', 'core.db/sessions must be a per-column manifest entry');
  // The manifest entry is generated from the creator's DDL, so this is the fixture's own check that
  // its copy of that DDL has not drifted from what the migrator classes.
  assert.deepEqual(columnsOf(path.join(f.dataDir, 'core.db')).sort(), Object.keys(manifest).sort());
});

test('the LEGACY kind: the census classes every column of a legacy sessions table (0 unclassified)', (t) => {
  const f = fixture(t);
  const census = censusDataDir({ dataDir: f.dataDir, classes: COLUMNS, brand: BRAND });
  assert.equal(census.ok, true, `census refused: ${JSON.stringify(census.dbs.map((d) => ({ db: d.dbFile, unclassified: d.unclassified, uncovered: d.uncovered })))}`);
  const core = census.dbs.find((d) => d.dbFile === 'core.db');
  assert.ok(core, 'core.db is censused');
  assert.deepEqual(core.unclassified, [], 'every sessions column is classed');
  assert.deepEqual(core.uncovered, [], 'no plain-classed column holds a brand/home-path cell');
  // The path columns are classed `path` (a byte copy would instead leave the legacy home in place).
  for (const column of ['project_path', 'cwd', 'jsonl_path']) {
    assert.equal(core.columns.find((c) => c.column === column).class, 'path', `${column} must be classed path`);
  }
  // project_entry is a single directory NAME, not a path: only the brand's project-entry label is rewritten.
  assert.equal(core.columns.find((c) => c.column === 'project_entry').class, 'slug-label', 'the dir KEY is the brand label');
});

test('the LEGACY kind: a run maps the legacy-home path cells into the target core.db', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({ from: f.legacyHome, home: f.toHome, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const dst = targetDb(f.toHome, 'core.db');
  assert.equal(fs.existsSync(dst), true, `core.db was not migrated to ${dst}`);
  const migrated = sessionsRow(dst);
  assert.ok(migrated, 'the legacy row arrived in the target');
  assert.equal(migrated.project_entry, f.row.project_entry, 'a dir KEY is not a path and is copied as is');
  assert.equal(migrated.agent_session_id, f.row.agent_session_id, 'a non-path cell is copied as is');

  const newHome = path.join(f.toHome, CURRENT.homeDirName);
  for (const column of ['project_path', 'cwd', 'jsonl_path']) {
    assert.equal(migrated[column], f.row[column].replace(f.legacyHome, newHome),
      `${column} must be rewritten under the new home`);
    assert.ok(migrated[column].startsWith(newHome + path.sep), `${column} still points outside the new home`);
  }
  assert.equal(fs.readFileSync(dst).includes(Buffer.from(f.legacyHome)), false,
    'no legacy-home path survives in the migrated database');
});
