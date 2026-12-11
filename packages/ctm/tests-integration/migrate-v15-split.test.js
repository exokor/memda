'use strict';

// The keystone rename-at-flip migration of the CTM main-loop / DB-lock change.
//
// The ladder entry was provisionally named "migrateToV15"; v15-17
// were already claimed by unrelated migrations that shipped on main later, so
// the real ladder entry is db.js's migrateToV18 — this file keeps the earlier
// name for continuity.
//
// Every fixture here is either (a) a fully isolated `db.initDb()` against an
// mkdtemp'd temp dir (never the real DB path — project CLAUDE.md hard rule),
// used ONLY where exercising the REAL ~17k-line schema ladder end to end
// matters (flag-off no-op, boot-enroll wiring), or (b) a lean synthetic
// fixture built directly with plain better-sqlite3 + real TABLE_DOMAINS-
// classified table names, used for the engine-internals tests (copy/kill/
// resume, verify, flip, reclaim, rollback) where speed and precise control
// over row counts/kill points matter far more than exercising the full
// production schema.
//
// Groups:
//   A. Flag-OFF total no-op (real db.initDb(), real schema ladder).
//   B. Boot-enroll wiring on an EXISTING (non-empty) install (real
//      db.initDb()): enroll creates real-schema sibling files; schema_version
//      advances to 18; ctm_domain_split_state is 'enrolled', not 'flipped'.
//   C. Fresh-install fast-forward: an install with zero rows in a domain's
//      tables flips immediately at enroll time (real db.initDb()).
//   D. Engine internals (synthetic fixture): batched copy is resumable across
//      a simulated kill (reopened handles), verify passes only on full
//      coverage and fails loud on a mismatch, flip renames + sets the flag,
//      reclaim is grace-guarded and drops the retired tables (no VACUUM).
//   E. Gate 4 integration: the real post-flip fixture this migration produces
//      passes lib/domain-split-boot-assertion.js's checkDomainFileOwnership;
//      a flipped table left un-renamed in the base file FATALs; `settings`
//      remaining live in the base file post-flip is never a violation.
//   F. Routing flip-awareness: resolveDomainDbPath's new `flipped` option,
//      and the existing (unflipped-caller) contract is untouched.
//   G. Rollback: in-file rollbackFlip and whole-file restorePreSplitBackup.
//   H. Kill-mid-flip convergence: a re-run after a kill between rename and
//      flag-write (or vice versa within the same transaction) converges to
//      the same terminal state.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const domainSplitMigration = require('../lib/domain-split-migration');
const {
  ensureSplitStateSchema,
  getDomainSplitState,
  getAllDomainSplitStates,
  isDomainFlipped,
  extractableTablesForDomain,
  enrollOrFastForwardDomain,
  runBootEnroll,
  ensurePreSplitBackup,
  restorePreSplitBackup,
  preSplitBackupPath,
  copyDomainStep,
  runCopyToCompletion,
  verifyDomain,
  flipDomain,
  rollbackFlip,
  reclaimDomain,
  RETIRED_PREFIX,
  NEVER_SPLIT_TABLES,
} = domainSplitMigration;
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const {
  checkDomainFileOwnership,
  readDomainRoutingFlags,
  assertDomainFileOwnership,
  DomainSplitGate4Violation,
} = require('../lib/domain-split-boot-assertion');

const tmpDirs = [];
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

function openHandle(dbPath) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  return d;
}

async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function freshDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function closeFreshDb(db, dataDir, previousDataDir) {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = previousDataDir;
}

function readRawSetting(dbPath, key) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    const row = raw.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  } catch (err) {
    if (/no such table/.test(err.message)) return undefined;
    throw err;
  } finally {
    raw.close();
  }
}

function liveTableNames(dbPath) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  } finally {
    raw.close();
  }
}

// ---------------------------------------------------------------------------
// A. Flag-OFF total no-op
// ---------------------------------------------------------------------------

test('A. flag OFF: migrateToV18 is a total no-op — no sibling files, no renames, schema_version stays < 18, migration stays PENDING across repeated boots', () => {
  const dir = mkTmpDir('v18-flag-off-');
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  let db = freshDb(dir);
  try {
    // The split is default-ON, so "off" is the explicit kill switch now. Everything this test
    // asserts (no siblings, schema_version < 18, migration stays PENDING) is exactly the
    // property that makes flipping the default safe: the ladder never records v18 as done.
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    assert.equal(process.env.CTM_DB_DOMAIN_SPLIT, '0', 'sanity: flag genuinely off for this test');
    const dbPath = path.join(dir, 'task-manager.db');
    db.initDb(dbPath);

    const version1 = Number(readRawSetting(dbPath, 'schema_version') || 0);
    assert.ok(version1 < 18, `expected schema_version < 18 while flag is off, got ${version1}`);
    assert.equal(fs.existsSync(path.join(dir, 'core.db')), false, 'core.db must not be created while flag is off');
    assert.equal(fs.existsSync(path.join(dir, 'telemetry.db')), false, 'telemetry.db must not be created while flag is off');
    assert.ok(!liveTableNames(dbPath).includes('ctm_domain_split_state'), 'split-state table must not even be created while flag is off');

    // Re-close and reopen (simulates a second boot) — still pending, still a
    // total no-op, every single time, not just the first boot.
    db.closeDb({ checkpointMode: 'NONE' });
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    db.initDb(dbPath);
    const version2 = Number(readRawSetting(dbPath, 'schema_version') || 0);
    assert.equal(version2, version1, 'schema_version unchanged across a second flag-off boot');
    assert.equal(fs.existsSync(path.join(dir, 'core.db')), false);
    assert.equal(fs.existsSync(path.join(dir, 'telemetry.db')), false);
  } finally {
    if (previousSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousSplit;
    closeFreshDb(db, dir, previousDataDir);
  }
});

// ---------------------------------------------------------------------------
// B. Boot-enroll wiring on an EXISTING (non-empty) install
// ---------------------------------------------------------------------------

test('B. flag ON + existing install with data: ladder wiring enrolls (not flips) both domains, real schema is cloned onto real sibling files, schema_version advances through v19', async () => {
  const dir = mkTmpDir('v18-enroll-existing-');
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db = freshDb(dir);
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    // Boot once with the flag explicitly OFF to build the real schema, then seed a
    // little real data into one core table and one telemetry table so this
    // domain is NOT trivially empty (exercises the "existing install"
    // enroll path, not the fresh-install fast-forward). The kill switch is required
    // now that the split is default-ON: an unset var would enroll and flip here.
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    db.initDb(dbPath);
    db.getDb().prepare(
      "INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES ('s1','claude','/x','/x','t1',datetime('now'),datetime('now'))",
    ).run();
    // skill_usage (telemetry) has no FK dependency — a clean way to seed a
    // non-empty telemetry table without also needing a `prompts` row.
    db.getDb().prepare(
      "INSERT INTO skill_usage (skill_name, source) VALUES ('memda-test-skill','session')",
    ).run();
    db.closeDb({ checkpointMode: 'NONE' });
    delete require.cache[require.resolve('../db')];

    await withEnv('CTM_DB_DOMAIN_SPLIT', '1', () => {
      db = require('../db');
      db.initDb(dbPath);

      const version = Number(readRawSetting(dbPath, 'schema_version') || 0);
      // The real ladder keeps advancing past v19 as new migrations land (schema is at
      // v24 as of this writing) — `>= 19` (not `=== 19`) is the durable assertion:
      // boot-enroll (v18) must not halt or roll back the ladder at v19.
      assert.ok(version >= 19, `schema_version advances through v19 once boot-enroll succeeds (got ${version})`);
      assert.ok(fs.existsSync(path.join(dir, 'core.db')), 'core.db created');
      assert.ok(fs.existsSync(path.join(dir, 'telemetry.db')), 'telemetry.db created');

      const baseDb = db.getDb();
      const coreState = getDomainSplitState(baseDb, 'core');
      const teleState = getDomainSplitState(baseDb, 'telemetry');
      assert.equal(coreState.phase, 'enrolled', 'core has real data — enrolled, not fast-forwarded to flipped');
      assert.equal(teleState.phase, 'enrolled', 'telemetry has real data — enrolled, not fast-forwarded to flipped');
      assert.ok(coreState.table_list.includes('ctm_sessions'));
      assert.ok(teleState.table_list.includes('skill_usage'));
      assert.ok(!coreState.table_list.includes('settings'), 'settings is never enrolled/extracted — see module doc');

      // Real schema was cloned (not a placeholder) — the destination file
      // actually has ctm_sessions with the real column shape, and it can be
      // written the same way the base file's copy can.
      const coreDb = openHandle(path.join(dir, 'core.db'));
      try {
        const cols = coreDb.prepare('PRAGMA table_info(ctm_sessions)').all().map((c) => c.name);
        assert.ok(cols.includes('provider') && cols.includes('project_path') && cols.includes('title'), `expected real ctm_sessions columns, got: ${cols.join(',')}`);
        assert.equal(coreDb.prepare('SELECT COUNT(*) AS n FROM ctm_sessions').get().n, 0, 'no rows moved yet — enroll is schema-only');
      } finally {
        coreDb.close();
      }

      // No rename yet — the base file's real tables are still live and
      // authoritative (pre-flip).
      assert.ok(liveTableNames(dbPath).includes('ctm_sessions'));
      assert.equal(db.getDomainDb('core'), db.getDb(), 'getDomainDb stays on the base handle pre-flip');

      db.closeDb({ checkpointMode: 'NONE' });
      delete require.cache[require.resolve('../db')];
    });
  } finally {
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
  }
});

// ---------------------------------------------------------------------------
// C. Fresh-install fast-forward
// ---------------------------------------------------------------------------

test('C. flag ON + fresh install (zero rows): boot-enroll flips both domains immediately, nothing to copy', async () => {
  const dir = mkTmpDir('v18-fresh-install-');
  const previousDataDir = process.env.CTM_DATA_DIR;
  const dbPath = path.join(dir, 'task-manager.db');
  let db;
  try {
    await withEnv('CTM_DB_DOMAIN_SPLIT', '1', () => {
      db = freshDb(dir);
      db.initDb(dbPath); // v1..v17 create the real (empty) schema, THEN v18 boot-enrolls

      const version = Number(readRawSetting(dbPath, 'schema_version') || 0);
      // See the identical `>= 19` note in test B above — the real ladder now runs to v24.
      assert.ok(version >= 19, `expected version >= 19, got ${version}`);
      const baseDb = db.getDb();
      const coreState = getDomainSplitState(baseDb, 'core');
      const teleState = getDomainSplitState(baseDb, 'telemetry');
      assert.equal(coreState.phase, 'flipped', 'empty domain fast-forwards straight to flipped');
      assert.equal(teleState.phase, 'flipped');
      assert.equal(isDomainFlipped(baseDb, 'core'), true);
      assert.equal(isDomainFlipped(baseDb, 'telemetry'), true);

      // Renamed away in the base file...
      const liveNow = liveTableNames(dbPath);
      assert.ok(!liveNow.includes('ctm_sessions'), 'ctm_sessions renamed away from the base file');
      assert.ok(liveNow.includes(`${RETIRED_PREFIX}ctm_sessions`), 'retired copy left behind for rollback/audit');
      // ...but settings (never extracted) is still there.
      assert.ok(liveNow.includes('settings'));

      // getDomainDb now resolves to the sibling for a flipped domain.
      assert.notEqual(db.getDomainDb('core'), db.getDb());
      assert.equal(db.getDomainDb('firehose'), db.getDb());

      db.closeDb({ checkpointMode: 'NONE' });
      delete require.cache[require.resolve('../db')];
    });
  } finally {
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
  }
});

// ---------------------------------------------------------------------------
// D. Engine internals — synthetic fixture (fast, precise control)
// ---------------------------------------------------------------------------

function buildSyntheticBase(dir, { rows = 25 } = {}) {
  const dbPath = path.join(dir, 'task-manager.db');
  const d = openHandle(dbPath);
  d.exec(`
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE chains (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);
    CREATE TABLE prompt_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt_id TEXT, session_id TEXT, result TEXT);
    CREATE TABLE session_diagnostics (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, event TEXT);
    CREATE TABLE transcript_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL);
  `);
  const insFolder = d.prepare('INSERT INTO folders (name) VALUES (?)');
  const insChain = d.prepare('INSERT INTO chains (label) VALUES (?)');
  // prompt_usage is core (FK -> prompts); session_diagnostics is the telemetry
  // representative (prompt_usage used to be it, before its telemetry->core FK fix).
  const insUsage = d.prepare('INSERT INTO prompt_usage (prompt_id, session_id, result) VALUES (?,?,?)');
  const insDiag = d.prepare('INSERT INTO session_diagnostics (session_id, event) VALUES (?,?)');
  const insFirehose = d.prepare('INSERT INTO transcript_events (ctm_session_id) VALUES (?)');
  for (let i = 0; i < rows; i++) {
    insFolder.run(`folder-${i}`);
    insChain.run(`chain-${i}`);
    insUsage.run(`p${i}`, `s${i}`, 'used');
    insDiag.run(`s${i}`, 'probe');
    insFirehose.run(`s${i}`);
  }
  return { dbPath, d };
}

test('D1. extractableTablesForDomain: real TABLE_DOMAINS classification, live-in-this-install filtering, settings excluded', () => {
  const dir = mkTmpDir('v18-extractable-');
  const { dbPath, d } = buildSyntheticBase(dir, { rows: 1 });
  try {
    const coreTables = extractableTablesForDomain(d, 'core');
    // prompt_usage is core (FK -> prompts, reclassified telemetry->core).
    assert.deepEqual(coreTables, ['chains', 'folders', 'prompt_usage']);
    const teleTables = extractableTablesForDomain(d, 'telemetry');
    assert.deepEqual(teleTables, ['session_diagnostics']);
    assert.ok(!coreTables.includes('settings') && !teleTables.includes('settings'));
    assert.ok(NEVER_SPLIT_TABLES.has('settings'));
    // firehose's transcript_events is present but never a member of an
    // EXTRACTABLE domain's list (firehose never moves, by design).
    assert.ok(!coreTables.includes('transcript_events') && !teleTables.includes('transcript_events'));
    void dbPath;
  } finally {
    d.close();
  }
});

test('D2. copyDomainStep: batched, resumable across a simulated kill (handles closed + reopened between batches)', () => {
  const dir = mkTmpDir('v18-copy-resume-');
  const { dbPath } = buildSyntheticBase(dir, { rows: 37 });
  const coreDbPath = path.join(dir, 'core.db');

  let base = openHandle(dbPath);
  let coreDb = openHandle(coreDbPath);
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    let state = getDomainSplitState(base, 'core');
    assert.equal(state.phase, 'enrolled');

    // First batch — small, so we know it can't finish in one call.
    let result = copyDomainStep(base, coreDb, 'core', { batchSize: 10 });
    assert.equal(result.done, false);
    assert.equal(result.phase, 'copying');

    // "Kill" — close both handles, drop all JS references, reopen fresh
    // connections to the SAME files. The cursor must have survived on disk.
    base.close();
    coreDb.close();
    base = openHandle(dbPath);
    coreDb = openHandle(coreDbPath);

    state = getDomainSplitState(base, 'core');
    assert.equal(state.phase, 'copying');
    const persistedCursor = state.cursor;
    assert.ok(persistedCursor.folders > 0 || persistedCursor.chains > 0, 'cursor persisted across the simulated kill');

    // Drive to completion with a generous batch size.
    const final = runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    assert.equal(final.done, true);
    assert.equal(final.phase, 'copied');

    assert.equal(coreDb.prepare('SELECT COUNT(*) AS n FROM folders').get().n, 37);
    assert.equal(coreDb.prepare('SELECT COUNT(*) AS n FROM chains').get().n, 37);

    // Re-running copyDomainStep once already 'copied' is a safe no-op.
    const again = copyDomainStep(base, coreDb, 'core', { batchSize: 100 });
    assert.equal(again.done, true);
    assert.equal(again.copied, 0);
  } finally {
    base.close();
    coreDb.close();
  }
});

test('D3. copyDomainStep: re-running a batch never double-inserts (INSERT OR IGNORE + cursor together are idempotent)', () => {
  const dir = mkTmpDir('v18-copy-idempotent-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 12 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 5 });
    assert.equal(coreDb.prepare('SELECT COUNT(*) AS n FROM folders').get().n, 12);

    // Force a manual re-copy of a batch already covered by resetting the
    // cursor for one table, simulating a cursor that under-advanced — the
    // destination's PK + INSERT OR IGNORE must prevent duplicates.
    const state = getDomainSplitState(base, 'core');
    const rewound = { ...state.cursor, folders: 0, 'folders__done': false };
    domainSplitMigration.ensureSplitStateSchema(base);
    base.prepare('UPDATE ctm_domain_split_state SET phase = ?, cursor = ? WHERE domain = ?')
      .run('copying', JSON.stringify(rewound), 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 5 });
    assert.equal(coreDb.prepare('SELECT COUNT(*) AS n FROM folders').get().n, 12, 'no duplicates after a rewound re-copy');
  } finally {
    base.close();
    coreDb.close();
  }
});

// REGRESSION: every table in buildSyntheticBase uses `id INTEGER PRIMARY KEY AUTOINCREMENT`,
// which is an alias for rowid — so copying the id column happened to preserve the rowid and
// verify passed. Most REAL extractable tables (55 of them: ctm_sessions, agent_sessions, …)
// have a TEXT primary key, so SQLite assigns their rowids implicitly. Those were NOT carried
// over by the copy, which (a) silently decoupled external-content FTS (prompts_fts,
// session_analyses_fts index their content table BY rowid) and (b) made _hashTable's digest
// differ on identical data, so verifyDomain could never reach 'verified' and the sanctioned
// copy -> verify -> flip path was impossible on a real database. This fixture reproduces that
// shape, with a gap in the rowid sequence so naive re-insertion renumbers and is caught.
test('D3b. copyDomainStep preserves source rowids for a table with no INTEGER PK alias (external-content FTS linkage + verifyDomain both depend on it)', () => {
  const dir = mkTmpDir('v18-rowid-preserve-');
  const dbPath = path.join(dir, 'task-manager.db');
  const base = openHandle(dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    // ctm_sessions is classified core and its PK is TEXT — rowid is implicit.
    base.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
    const ins = base.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)');
    for (let i = 0; i < 5; i++) ins.run(`s${i}`, `title-${i}`);
    // Punch a hole so the rowid sequence is non-contiguous: a copy that re-inserts without
    // carrying rowid renumbers 1,3,4,5 -> 1,2,3,4 and fails the assertion below.
    base.prepare("DELETE FROM ctm_sessions WHERE id = 's1'").run();
    const srcRowids = base.prepare('SELECT rowid AS r FROM ctm_sessions ORDER BY r').all().map((x) => x.r);
    assert.deepStrictEqual(srcRowids, [1, 3, 4, 5], 'fixture sanity: source rowids must have a gap');

    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });

    const dstRowids = coreDb.prepare('SELECT rowid AS r FROM ctm_sessions ORDER BY r').all().map((x) => x.r);
    assert.deepStrictEqual(dstRowids, srcRowids, 'copy must carry the SOURCE rowid, not assign fresh ones');

    const v = verifyDomain(base, coreDb, 'core');
    assert.equal(v.ok, true, `verify must pass for a text-PK table; mismatches: ${JSON.stringify(v.mismatches)}`);
    assert.equal(getDomainSplitState(base, 'core').phase, 'verified');
  } finally {
    base.close();
    coreDb.close();
  }
});

test('D4. verifyDomain: fails (stays put) on incomplete coverage, passes once full, and is not retroactively fooled by a later divergence', () => {
  const dir = mkTmpDir('v18-verify-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 8 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');

    // Verify before any copy at all: source has rows, destination is empty —
    // must be "not copied yet", not silently ok.
    let v = verifyDomain(base, coreDb, 'core');
    assert.equal(v.ok, false);
    assert.match(v.reason, /not copied yet/);

    // Partial copy — still not 'copied' phase, verify still refuses.
    copyDomainStep(base, coreDb, 'core', { batchSize: 3 });
    v = verifyDomain(base, coreDb, 'core');
    assert.equal(v.ok, false);

    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    v = verifyDomain(base, coreDb, 'core');
    assert.equal(v.ok, true, `expected verify to pass once fully copied, got: ${JSON.stringify(v.mismatches)}`);
    assert.equal(getDomainSplitState(base, 'core').phase, 'verified');

    // Tamper with the destination AFTER a successful verify — verifyDomain
    // is idempotent (returns already:true) rather than silently re-checking
    // and passing over drift; this documents that behavior precisely.
    coreDb.prepare('DELETE FROM folders WHERE id = 1').run();
    const v2 = verifyDomain(base, coreDb, 'core');
    assert.equal(v2.ok, true);
    assert.equal(v2.already, true);
  } finally {
    base.close();
    coreDb.close();
  }
});

test('D4b. verifyDomain: a genuine row-content mismatch is caught (row counts equal, content differs)', () => {
  const dir = mkTmpDir('v18-verify-mismatch-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 5 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    // Sneak in a content divergence without changing row count.
    coreDb.prepare("UPDATE folders SET name = 'TAMPERED' WHERE id = 1").run();
    const v = verifyDomain(base, coreDb, 'core');
    assert.equal(v.ok, false);
    assert.ok(v.mismatches.some((m) => m.table === 'folders'));
    assert.equal(getDomainSplitState(base, 'core').phase, 'copied', 'stays at copied — no partial credit for a failed verify');
  } finally {
    base.close();
    coreDb.close();
  }
});

test('D5. flipDomain: requires verified, renames every extracted table to _retired_split__*, sets the routing flag in the same transaction, is idempotent', () => {
  const dir = mkTmpDir('v18-flip-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 6 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');

    assert.throws(() => flipDomain(base, 'core'), /must be "verified"/, 'cannot flip before verified');

    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');

    const before = base.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(before.includes('folders') && before.includes('chains'));

    flipDomain(base, 'core');

    const after = base.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(!after.includes('folders') && !after.includes('chains'), 'live names gone from the base file');
    assert.ok(after.includes(`${RETIRED_PREFIX}folders`) && after.includes(`${RETIRED_PREFIX}chains`));
    assert.equal(isDomainFlipped(base, 'core'), true);
    assert.equal(getDomainSplitState(base, 'core').phase, 'flipped');

    // Idempotent — a second call (e.g. after a kill right after the first
    // completed) is a safe no-op, not an error.
    const again = flipDomain(base, 'core');
    assert.equal(again.already, true);
  } finally {
    base.close();
    coreDb.close();
  }
});

test('D6. reclaimDomain: grace-guarded, drops retired tables with no VACUUM, idempotent', () => {
  const dir = mkTmpDir('v18-reclaim-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 4 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core');

    const tooSoon = reclaimDomain(base, 'core', { graceMs: 10_000, now: Date.now() });
    assert.equal(tooSoon.reclaimed, false);
    assert.match(tooSoon.reason, /grace window/);
    assert.ok(base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`${RETIRED_PREFIX}folders`));

    const flippedAt = getDomainSplitState(base, 'core').flipped_at;
    const later = reclaimDomain(base, 'core', { graceMs: 10_000, now: flippedAt + 20_000 });
    assert.equal(later.reclaimed, true);
    assert.equal(later.phase, 'reclaimed');
    assert.ok(!base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`${RETIRED_PREFIX}folders`));

    const again = reclaimDomain(base, 'core', { graceMs: 0 });
    assert.equal(again.already, true);
  } finally {
    base.close();
    coreDb.close();
  }
});

// ---------------------------------------------------------------------------
// E. Gate 4 integration
// ---------------------------------------------------------------------------

test('E1. Gate 4 passes on the real post-flip fixture this migration produces (core flipped, telemetry pre-flip)', () => {
  const dir = mkTmpDir('v18-gate4-ok-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 5 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  const teleDb = openHandle(path.join(dir, 'telemetry.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    for (const t of extractableTablesForDomain(base, 'telemetry')) domainSplitMigration.cloneTableSchema(base, teleDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    enrollOrFastForwardDomain(base, teleDb, 'telemetry');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core');
    // telemetry left pre-flip on purpose — a legitimately in-progress
    // migration is expected, not a violation.

    const routingFlags = readDomainRoutingFlags(base);
    assert.deepEqual(routingFlags, { core: 'flipped' });

    const result = checkDomainFileOwnership({ core: coreDb, firehose: base, telemetry: teleDb, routingFlags });
    assert.equal(result.ok, true, `expected Gate 4 to pass, got: ${JSON.stringify(result.violations)}`);
    assert.doesNotThrow(() => assertDomainFileOwnership({ core: coreDb, firehose: base, telemetry: teleDb, routingFlags }));
  } finally {
    base.close();
    coreDb.close();
    teleDb.close();
  }
});

test('E2. Gate 4 FATALs if a flipped table is left un-renamed in the base file (dual-write hazard)', () => {
  const dir = mkTmpDir('v18-gate4-hazard-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 3 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core');

    // Simulate exactly the hazard this whole design exists to prevent: a
    // stale writer resurrects the live table name in the base file after the
    // flip (or the rename half of a transaction failed to persist somehow).
    base.exec(`ALTER TABLE "${RETIRED_PREFIX}folders" RENAME TO "folders"`);

    const routingFlags = readDomainRoutingFlags(base);
    const result = checkDomainFileOwnership({ core: coreDb, firehose: base, routingFlags });
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((v) => v.table === 'folders' && /dual-write hazard/.test(v.reason)));
    assert.throws(() => assertDomainFileOwnership({ core: coreDb, firehose: base, routingFlags }), DomainSplitGate4Violation);
  } finally {
    base.close();
    coreDb.close();
  }
});

test('E3. settings remaining live in the base file post-flip is never a Gate 4 violation', () => {
  const dir = mkTmpDir('v18-gate4-settings-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 2 });
  const base = openHandle(_dbPath);
  base.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core');

    const routingFlags = readDomainRoutingFlags(base);
    const result = checkDomainFileOwnership({ core: coreDb, firehose: base, routingFlags });
    assert.equal(result.ok, true, `settings must never trip Gate 4, got: ${JSON.stringify(result.violations)}`);
  } finally {
    base.close();
    coreDb.close();
  }
});

// ---------------------------------------------------------------------------
// F. Routing flip-awareness
// ---------------------------------------------------------------------------

test('F1. resolveDomainDbPath: new `flipped` option — flipped:false forces base even with splitEnabled:true; omitted/true preserve the original behavior', () => {
  const base = '/some/dir/task-manager.db';
  assert.equal(resolveDomainDbPath('core', base, { splitEnabled: true, flipped: false }), base);
  assert.equal(resolveDomainDbPath('telemetry', base, { splitEnabled: true, flipped: false }), base);
  // Omitted `flipped` — byte-identical to the original db-domain-split.test.js contract.
  assert.equal(resolveDomainDbPath('core', base, { splitEnabled: true }), path.join('/some/dir', 'core.db'));
  assert.equal(resolveDomainDbPath('core', base, { splitEnabled: true, flipped: true }), path.join('/some/dir', 'core.db'));
  // Flag off always wins regardless of flipped.
  assert.equal(resolveDomainDbPath('core', base, { splitEnabled: false, flipped: true }), base);
});

test('F2. db.getDomainDb: end-to-end pre-flip -> flipped transition via the real migration engine', () => {
  const dir = mkTmpDir('v18-routing-e2e-');
  const previousDataDir = process.env.CTM_DATA_DIR;
  const dbPath = path.join(dir, 'task-manager.db');
  let db = freshDb(dir);
  try {
    db.initDb(dbPath); // flag off — real schema, schema_version < 18
    db.getDb().prepare(
      "INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES ('s1','claude','/x','/x','t1',datetime('now'),datetime('now'))",
    ).run();

    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    try {
      assert.equal(db.getDomainDb('core'), db.getDb(), 'pre-flip: base is authoritative even with the flag on');

      const coreDb = openHandle(path.join(dir, 'core.db'));
      try {
        for (const t of extractableTablesForDomain(db.getDb(), 'core')) domainSplitMigration.cloneTableSchema(db.getDb(), coreDb, t);
        enrollOrFastForwardDomain(db.getDb(), coreDb, 'core');
        runCopyToCompletion(db.getDb(), coreDb, 'core', { batchSize: 100 });
        verifyDomain(db.getDb(), coreDb, 'core');
        flipDomain(db.getDb(), 'core');
      } finally {
        coreDb.close();
      }

      const routed = db.getDomainDb('core');
      assert.notEqual(routed, db.getDb(), 'post-flip: getDomainDb now resolves to the sibling file');
      assert.equal(routed.prepare('SELECT COUNT(*) AS n FROM ctm_sessions').get().n, 1, 'the real row made it across');
    } finally {
      delete process.env.CTM_DB_DOMAIN_SPLIT;
    }
  } finally {
    closeFreshDb(db, dir, previousDataDir);
  }
});

// ---------------------------------------------------------------------------
// G. Rollback
// ---------------------------------------------------------------------------

test('G1. rollbackFlip: in-file rollback renames _retired_split__* back and clears the routing flag; a re-flip afterward is safe', () => {
  const dir = mkTmpDir('v18-rollback-flip-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 4 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core');
    assert.equal(isDomainFlipped(base, 'core'), true);

    rollbackFlip(base, 'core');
    assert.equal(isDomainFlipped(base, 'core'), false);
    const live = base.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(live.includes('folders') && live.includes('chains'), 'live names restored in the base file');
    assert.equal(getDomainSplitState(base, 'core').phase, 'verified');

    // Re-flip is safe (destination data untouched by rollback).
    flipDomain(base, 'core');
    assert.equal(isDomainFlipped(base, 'core'), true);
  } finally {
    base.close();
    coreDb.close();
  }
});

test('G2. restorePreSplitBackup: whole-file rollback restores the pre-split snapshot', () => {
  const dir = mkTmpDir('v18-rollback-wholefile-');
  const { dbPath: _dbPath, d } = buildSyntheticBase(dir, { rows: 3 });
  try {
    const { created } = ensurePreSplitBackup(d, _dbPath);
    assert.equal(created, true);
    assert.ok(fs.existsSync(preSplitBackupPath(_dbPath)));

    // Mutate the live file after the backup was taken.
    d.prepare("DELETE FROM folders").run();
    d.close();
    assert.equal(new Database(_dbPath, { readonly: true }).prepare('SELECT COUNT(*) AS n FROM folders').get().n, 0);

    restorePreSplitBackup(_dbPath);
    const restored = new Database(_dbPath, { readonly: true });
    try {
      assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM folders').get().n, 3, 'pre-split row count restored');
    } finally {
      restored.close();
    }
  } finally {
    try { d.close(); } catch {}
  }
});

test('G3. restorePreSplitBackup throws a clear error when no backup exists', () => {
  const dir = mkTmpDir('v18-rollback-missing-');
  assert.throws(() => restorePreSplitBackup(path.join(dir, 'task-manager.db')), /no pre-split backup found/);
});

// ---------------------------------------------------------------------------
// H. Kill-mid-flip convergence
// ---------------------------------------------------------------------------

test('H1. kill-mid-flip convergence: a re-run after the flip transaction already committed converges to the same terminal state (idempotent, not a double-rename error)', () => {
  const dir = mkTmpDir('v18-kill-mid-flip-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 5 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    for (const t of extractableTablesForDomain(base, 'core')) domainSplitMigration.cloneTableSchema(base, coreDb, t);
    enrollOrFastForwardDomain(base, coreDb, 'core');
    runCopyToCompletion(base, coreDb, 'core', { batchSize: 100 });
    verifyDomain(base, coreDb, 'core');
    flipDomain(base, 'core'); // "the process is killed right after this returns"

    // A fresh process re-opens the same base file and, not yet knowing the
    // flip already committed, calls flipDomain() again — must converge, not
    // throw "no such table" trying to rename an already-renamed table.
    base.close();
    const reopened = openHandle(_dbPath);
    try {
      assert.doesNotThrow(() => flipDomain(reopened, 'core'));
      assert.equal(isDomainFlipped(reopened, 'core'), true);
      const live = reopened.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      assert.ok(live.includes(`${RETIRED_PREFIX}folders`));
      assert.ok(!live.includes('folders'));
    } finally {
      reopened.close();
    }
  } finally {
    try { base.close(); } catch {}
    coreDb.close();
  }
});

test('H2. runBootEnroll: partial failure (one domain has no destination handle) leaves ok:false and the other domain still enrolled', () => {
  const dir = mkTmpDir('v18-boot-enroll-partial-');
  const { dbPath: _dbPath } = buildSyntheticBase(dir, { rows: 2 });
  const base = openHandle(_dbPath);
  const coreDb = openHandle(path.join(dir, 'core.db'));
  try {
    const result = runBootEnroll(base, { core: coreDb, telemetry: null });
    assert.equal(result.ok, false);
    assert.equal(result.domains.core.phase, 'enrolled');
    assert.ok(result.domains.telemetry.error);

    // A subsequent call with BOTH handles present picks up telemetry (core
    // short-circuits since it's already enrolled) — resumable at the
    // boot-enroll granularity too.
    const teleDb = openHandle(path.join(dir, 'telemetry.db'));
    try {
      const result2 = runBootEnroll(base, { core: coreDb, telemetry: teleDb });
      assert.equal(result2.ok, true);
      assert.equal(getAllDomainSplitStates(base).core.phase, 'enrolled');
      assert.ok(['enrolled', 'flipped'].includes(getAllDomainSplitStates(base).telemetry.phase));
    } finally {
      teleDb.close();
    }
  } finally {
    base.close();
    coreDb.close();
  }
});
