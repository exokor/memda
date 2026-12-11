'use strict';

// A bundled-skill child
// cannot migrate the brain.
//
// The child is spawned with the REAL registry env (skills/internal-skill-registry.js
// buildBundledSkillEnv), so this exercises role authority and the
// readonly open mode (MEMDA_BRAIN_OPEN='readonly' from the spawner) exactly as production does:
//   - brain.initDb()   -> SQLITE_OWNER_VIOLATION / reason 'migration_authority'
//   - brain.ensureDb() -> readonly handle (PRAGMA query_only = 1), user_version unmoved
//
// Hermetic: a temp data dir with a hand-stamped DB at user_version 61 while the
// code target is 62. Never touches ~/.memda/live-data or ~/.memda/data — the
// child gets an explicit MEMDA_DATA_DIR and an explicit HOME.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { _test: { buildBundledSkillEnv } } = require('../skills/internal-skill-registry');

const MEMDA_ROOT = path.join(__dirname, '..');
const DB_VERSION = 61;

const tmpDirs = [];
function makeDataDir() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bundled-open-mode-'));
  tmpDirs.push(home);
  const dataDir = path.join(home, 'memda-fixture-data'); // not <home>/.memda/data: brain.js's dev guard refuses that path under any HOME
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'memda-brain.db');
  const d = new Database(dbPath);
  d.exec('CREATE TABLE IF NOT EXISTS marker (id INTEGER PRIMARY KEY)');
  d.pragma(`user_version = ${DB_VERSION}`);
  d.close();
  return { home, dataDir, dbPath };
}
after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  }
});

function runInSkillChild(script, { home, dataDir }) {
  const env = buildBundledSkillEnv('mcp-scan', {
    ...process.env,
    HOME: home,
    MEMDA_DATA_DIR: dataDir,
    MEMDA_DB_BACKEND: 'sqlite',
    MEMDA_DB_SHADOW_SAMPLE: '0',
    // The fixture is primary-SHAPED on purpose ($HOME/.memda/data under a tmp HOME). brain.js's
    // dev-context guard refuses that path from a linked git worktree -- every gate and
    // nightly run here is one -- before the role check this file exists to assert. Opt out of
    // that guard only, via its documented escape hatch; the migration-authority guard still runs.
    CTM_ALLOW_PRIMARY_DB: '1',
  });
  delete env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: MEMDA_ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  return result;
}

function readVersion(dbPath) {
  const d = new Database(dbPath, { readonly: true });
  try { return d.pragma('user_version', { simple: true }); } finally { d.close(); }
}

test('the registry env marks bundled-skill children read-only', () => {
  const env = buildBundledSkillEnv('mcp-scan', { ...process.env });
  assert.equal(env.MEMDA_BRAIN_OPEN, 'readonly');
  assert.equal(env.MEMDA_PROCESS_ROLE, 'memda-bundled-skill:mcp-scan');
});

test('a bundled-skill child calling initDb() is refused with migration_authority', () => {
  const dirs = makeDataDir();
  const script = `
    const brain = require(${JSON.stringify(path.join(MEMDA_ROOT, 'brain.js'))});
    try {
      brain.initDb();
      console.log(JSON.stringify({ opened: true }));
    } catch (error) {
      console.log(JSON.stringify({ code: error.code, reason: error.reason, role: error.role }));
    }
  `;
  const result = runInSkillChild(script, dirs);
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(out.code, 'SQLITE_OWNER_VIOLATION');
  assert.equal(out.reason, 'migration_authority');
  assert.equal(out.role, 'memda-bundled-skill:mcp-scan');
  assert.equal(readVersion(dirs.dbPath), DB_VERSION, 'a refused open must not migrate');
});

test('a bundled-skill child calling ensureDb() gets a query_only handle and never migrates', () => {
  const dirs = makeDataDir();
  const script = `
    const brain = require(${JSON.stringify(path.join(MEMDA_ROOT, 'brain.js'))});
    const db = brain.ensureDb();
    console.log(JSON.stringify({
      queryOnly: db.pragma('query_only', { simple: true }),
      readonly: db.readonly === true,
      userVersion: db.pragma('user_version', { simple: true }),
      schemaState: brain.getSchemaState(),
    }));
  `;
  const result = runInSkillChild(script, dirs);
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(out.queryOnly, 1, 'ensureDb() must hand a read-only handle to a non-owner role');
  assert.equal(out.readonly, true);
  assert.equal(out.userVersion, DB_VERSION);
  assert.equal(out.schemaState.version, DB_VERSION);
  assert.equal(out.schemaState.ahead, false);
  assert.equal(readVersion(dirs.dbPath), DB_VERSION, 'ensureDb() must not migrate');
});

// initReadonlyDb opens with fileMustExist:true, so a non-owner role in a data
// dir that holds NO brain file used to get a bare SQLITE_CANTOPEN and no idea why.
test('a non-owner in a data dir with no brain gets MEMDA_NO_SERVED_BRAIN, not SQLITE_CANTOPEN', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-served-brain-'));
  tmpDirs.push(home);
  const dataDir = path.join(home, 'memda-fixture-data'); // not <home>/.memda/data: brain.js's dev guard refuses that path under any HOME
  fs.mkdirSync(dataDir, { recursive: true });
  const script = `
    const brain = require(${JSON.stringify(path.join(MEMDA_ROOT, 'brain.js'))});
    try {
      brain.ensureDb();
      console.log(JSON.stringify({ opened: true }));
    } catch (error) {
      console.log(JSON.stringify({ code: error.code, dbPath: error.dbPath, message: String(error.message) }));
    }
  `;
  const result = runInSkillChild(script, { home, dataDir });
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(out.code, 'MEMDA_NO_SERVED_BRAIN');
  assert.equal(out.dbPath, path.join(dataDir, 'memda-brain.db'));
  assert.match(out.message, /the daemon creates it/);
  assert.equal(fs.existsSync(path.join(dataDir, 'memda-brain.db')), false, 'a read-only opener must never create the file');
});

// A closed brain must not keep reporting the schema state of the handle it
// no longer holds, and the once-only ahead warning must re-arm for the next open.
test('closeDb clears the recorded schema state', () => {
  const dirs = makeDataDir();
  const script = `
    const brain = require(${JSON.stringify(path.join(MEMDA_ROOT, 'brain.js'))});
    brain.ensureDb();
    const open = brain.getSchemaState();
    brain.closeDb(true);
    console.log(JSON.stringify({ open, closed: brain.getSchemaState() }));
  `;
  const result = runInSkillChild(script, dirs);
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(out.open.version, DB_VERSION);
  assert.equal(out.closed, null, 'getSchemaState() must be null once the handle is closed');
});

// The ingest child must get its read-only mode from an explicit parameter, so
// reordering the caller's lines can never leave it with the journal child's owner grant.
test('buildJournalWriterEnv takes an explicit open mode (no overwrite-after-the-fact)', () => {
  const { buildJournalWriterEnv } = require('../lib/coding-journal-writer-child-client');
  const dbPath = path.join(os.tmpdir(), 'memda-open-mode-probe', 'memda-brain.db');
  const readonlyEnv = buildJournalWriterEnv(dbPath, process.env, { open: 'readonly' });
  assert.equal(readonlyEnv.MEMDA_BRAIN_OPEN, 'readonly');
  assert.equal(readonlyEnv.MEMDA_PARENT_SCHEMA_VERSION, undefined, 'a read-only child gets no owner grant');
  const ownerEnv = buildJournalWriterEnv(dbPath, process.env, { parentSchemaVersion: 62 });
  assert.equal(ownerEnv.MEMDA_BRAIN_OPEN, 'owner');
  assert.equal(ownerEnv.MEMDA_PARENT_SCHEMA_VERSION, '62');
});

test('hooks/session-memory spawns no ingest child (CTM change feed owns coding transcripts)', () => {
  const source = fs.readFileSync(path.join(MEMDA_ROOT, 'hooks', 'session-memory.js'), 'utf8');
  assert.doesNotMatch(source, /buildJournalWriterEnv|child_process|MEMDA_BRAIN_OPEN/);
});

test('a DB ahead of the code opens read-only with schemaState.ahead === true', () => {
  const dirs = makeDataDir();
  const d = new Database(dirs.dbPath);
  d.pragma('user_version = 9999');
  d.close();
  const script = `
    const brain = require(${JSON.stringify(path.join(MEMDA_ROOT, 'brain.js'))});
    const db = brain.ensureDb();
    console.log(JSON.stringify({ state: brain.getSchemaState(), queryOnly: db.pragma('query_only', { simple: true }) }));
  `;
  const result = runInSkillChild(script, dirs);
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  const out = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(out.queryOnly, 1);
  assert.equal(out.state.ahead, true);
  assert.equal(out.state.version, 9999);
  assert.ok(out.state.targetVersion < 9999);
  assert.match(result.stderr, /schema ahead of code/, 'the read-only open must log one warning line');
});
