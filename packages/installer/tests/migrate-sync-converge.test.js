'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Convergence ("nothing to sync"), the `--until-idle` repeat loop,
// and resume after a crash between the per-database apply and the base promotion.
//
// A `--sync` pass has CONVERGED when it moved nothing: no changed page in any database, no row the
// migrators wrote, no file the applier wrote or deleted (`result.sync.delta`). A converged pass writes
// nothing to the target, promotes no new base and keeps the seal `state.json` recorded.
//
// A SYNTHETIC legacy home under os.tmpdir() (tests/fixtures/synthetic-home.js) with an injected
// `homedir`; every run writes ONLY under its own `--stage`. Three databases are migrated: `core.db`
// (created here), `usage.db` (created here; both are classified in lib/migrate/column-classes.json) and
// the fixture's brain. Counts, table names and digests only -- never a cell value.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const engine = require('../lib/migrate/engine');
const { vacuumInto } = require('../lib/migrate/backup');
const {
  buildTemplate, removeTemplate, copyHome, writeCoreDb, syncOpts, CURRENT, BRAIN_DB_FILE,
} = require('./fixtures/sync-run-helpers');

let template = null;

test.before(() => {
  template = buildTemplate();
});

test.after(() => {
  removeTemplate(template);
});

// ---- small helpers ---------------------------------------------------------------------------------

// A second source database the census migrates: `usage.db` (its columns are classified in
// lib/migrate/column-classes.json). Row contents are fake; only their count and order matter here.
function writeUsageDb(dataDir, callKeys) {
  const db = new DatabaseSync(path.join(dataDir, 'usage.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS usage_calls (call_key TEXT PRIMARY KEY, provider TEXT, session_id TEXT, model TEXT, input INTEGER, output INTEGER)');
    db.exec('DELETE FROM usage_calls');
    const ins = db.prepare('INSERT INTO usage_calls (call_key, provider, session_id, model, input, output) VALUES (?, ?, ?, ?, ?, ?)');
    for (const key of callKeys) ins.run(key, 'example-provider', 'session-1', 'example-model', 1, 2);
  } finally {
    db.close();
  }
}

// Add rows to the fixture's brain (a classified table), so the brain itself has a delta.
function addBrainMemories(dataDir, subjects) {
  const db = new DatabaseSync(path.join(dataDir, BRAIN_DB_FILE));
  try {
    const ins = db.prepare('INSERT INTO memories (source, subject, content, importance) VALUES (?, ?, ?, ?)');
    for (const subject of subjects) ins.run('example-source', subject, `note ${subject}`, 1);
  } finally {
    db.close();
  }
}

// sha256 of every file under `root`, keyed by its path relative to `root` the byte-identity it asserts.
function treeHashes(root) {
  const out = {};
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      out[path.relative(root, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(root);
  return out;
}

// Per-table row counts and an ordered per-table digest of ONE database file, computed here inside the
// test. The engine's brand stamp writes a run-record cell
// (`updated_at` on `brain_metadata`/`settings`) with a wall-clock value that is not source data, so the
// `updated_at` column is dropped from the projection -- the same cell run.js's own proof pins before it
// compares. Every other column is hashed, rows ordered by their projected text.
function tableDigest(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    const out = {};
    for (const name of names) {
      const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
      const keep = cols.filter((c) => c !== 'updated_at');
      if (!keep.length) continue;
      let rows;
      try { rows = db.prepare(`SELECT ${keep.map((c) => `"${c}"`).join(', ')} FROM "${name}"`).all(); } catch { continue; } // HANDLE: a table shape this build cannot project is left out of the digest
      const text = rows.map((r) => JSON.stringify(keep.map((c) => r[c]))).sort().join('\n');
      out[name] = { rows: rows.length, sha256: crypto.createHash('sha256').update(`${name}|${rows.length}|${text}`).digest('hex') };
    }
    return out;
  } finally {
    db.close();
  }
}

// The target home inside a stage.
function targetHome(stage) {
  return path.join(stage, 'target', CURRENT.homeDirName);
}

// ---- resume after a crash between the per-DB apply and the promote ---------------------------------

test('a run killed after DB 2 of 3 resumes to the same target as one uninterrupted run', async (t) => {
  const f = copyHome(template, t, 'converge-resume-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  writeUsageDb(f.dataDir, ['call-1']);
  addBrainMemories(f.dataDir, ['first']);

  // Run 0: no base yet, so the whole pipeline renders from scratch.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  // Mutate rows in ALL THREE databases: core.db, usage.db and the brain.
  writeCoreDb(f.dataDir, [
    { id: 1, cwd: path.join(f.srcRoot, 'mutated'), title: 'one-mutated' },
    { id: 2, cwd: f.srcRoot, title: 'two' },
  ]);
  writeUsageDb(f.dataDir, ['call-1', 'call-2']);
  addBrainMemories(f.dataDir, ['second']);

  // The simulated kill: the DB migrator seam applies the first two databases whole and then throws, so
  // the base is never promoted and the staged target holds a partial apply (DBs 1-2 at the new source,
  // DB 3 still at the old one).
  let calls = 0;
  const killed = await runMigrate(syncOpts(f, stage, {
    dbMigrator: (args) => {
      calls += 1;
      if (calls >= 3) throw new Error('injected kill after DB 2 of 3 applied');
      return engine.migrateDb({ ...args, privateSnapshot: true });
    },
  }));
  assert.notEqual(killed.exitCode, 0, `the injected kill fails the run (exit ${killed.exitCode})`);
  assert.ok(calls >= 3, `the seam reached the third database (calls ${calls})`);

  // The rerun, with no seam: it must replay from the base and end equal to a fresh uninterrupted run on
  // the same final source.
  const rerun = await runMigrate(syncOpts(f, stage));
  assert.equal(rerun.exitCode, 0, JSON.stringify(rerun.refusals));

  // A fresh, uninterrupted run on the same final source, in its own stage.
  const freshStage = path.join(f.base, 'stage-fresh');
  const fresh = await runMigrate(syncOpts(f, freshStage));
  assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.refusals));

  // Per-table row counts and an ordered per-table digest, computed inside the test: the resumed target
  // equals the fresh one, database by database.
  const resumed = targetHome(stage);
  const freshHome = targetHome(freshStage);
  let compared = 0;
  // The TARGET brain carries the CURRENT name (the source is written under LEGACY at line 57); the two
  // only coincide in a tree whose current brand is the legacy one, so read the target by CURRENT.
  for (const rel of ['data/core.db', 'data/usage.db', `data/${CURRENT.brainDbFile}`]) {
    const a = tableDigest(path.join(resumed, rel));
    const b = tableDigest(path.join(freshHome, rel));
    assert.deepEqual(a, b, `${rel}: the resumed target equals a fresh uninterrupted run`);
    compared += Object.keys(a).length;
  }
  assert.ok(compared > 5, `the digest covered more than a handful of tables (${compared})`);
  // And the mutated rows really are in the resumed target (the resume is not an empty target).
  assert.equal(tableDigest(path.join(resumed, 'data/core.db')).ctm_sessions.rows, 2);
  assert.equal(tableDigest(path.join(resumed, 'data/usage.db')).usage_calls.rows, 2);
});

// ---- two no-change passes write nothing to the target and promote no new base ----------------------

test('two no-change passes report nothing to sync, write nothing and promote no new base', async (t) => {
  const f = copyHome(template, t, 'converge-idle-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  writeUsageDb(f.dataDir, ['call-1']);

  // Run 0 renders everything and establishes the base.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  const targetDir = path.join(stage, 'target');
  const baseDir = path.join(stage, 'base');
  const before = {
    tree: treeHashes(targetDir),
    baseMtime: fs.statSync(baseDir).mtimeMs,
    baseId: fs.readFileSync(path.join(baseDir, '.base-id'), 'utf8'),
  };

  // Two passes with no source change at all: both must converge.
  const r1 = await runMigrate(syncOpts(f, stage));
  const r2 = await runMigrate(syncOpts(f, stage));
  for (const [name, r] of [['run 1', r1], ['run 2', r2]]) {
    assert.equal(r.exitCode, 0, `${name}: ${JSON.stringify(r.refusals)}`);
    assert.equal(r.sync.nothingToSync, true, `${name} reports nothing to sync`);
    assert.deepEqual(r.sync.delta, { pages: 0, rows: 0, files: 0 }, `${name} delta`);
  }
  // The base did not move: same directory mtime, same `.base-id`.
  assert.equal(fs.statSync(baseDir).mtimeMs, before.baseMtime, 'the base directory did not move');
  assert.equal(fs.readFileSync(path.join(baseDir, '.base-id'), 'utf8'), before.baseId, '.base-id is unchanged');
  // The target tree is byte-identical to what run 0 left.
  assert.deepEqual(treeHashes(targetDir), before.tree, 'the target tree is byte-identical');
  assert.ok(Object.keys(before.tree).length > 5, 'the target tree has real content');
});

// ---- the --until-idle repeat loop -----------------------------------------------------------------

test('--until-idle runs until two passes in a row are idle, and exits 0', async (t) => {
  const f = copyHome(template, t, 'converge-loop-');
  const stage = path.join(f.base, 'stage');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);

  // Run 0: the baseline the loop diffs against.
  const r0 = await runMigrate(syncOpts(f, stage));
  assert.equal(r0.exitCode, 0, JSON.stringify(r0.refusals));

  // The seam mutates the source ONCE, during the loop's FIRST pass and before that pass snapshots the
  // database, so pass 1 sees the change and passes 2 and 3 see none: change, idle, idle.
  let mutated = false;
  const sleeps = [];
  const r = await runMigrate(syncOpts(f, stage, {
    untilIdle: true,
    intervalS: 0,
    sleep: async (ms) => { sleeps.push(ms); },
    snapshotVacuum: (src, dest) => {
      if (!mutated) {
        mutated = true;
        writeCoreDb(f.dataDir, [
          { id: 1, cwd: f.srcRoot, title: 'one' },
          { id: 2, cwd: f.srcRoot, title: 'two' },
        ]);
      }
      return vacuumInto(src, dest);
    },
  }));
  assert.equal(r.exitCode, 0, JSON.stringify(r.refusals));
  assert.equal(r.sync.loop.passes, 3, `exactly three passes, got ${JSON.stringify(r.sync.loop)}`);
  assert.equal(r.sync.loop.stopped, 'idle', JSON.stringify(r.sync.loop));
  assert.equal(r.sync.nothingToSync, true, 'the last pass converged');
  // Each pass wrote its own receipt: run 0 plus the loop's three passes.
  assert.equal(fs.readdirSync(path.join(stage, 'runs')).length, 4, 'each pass writes its own receipt');
  assert.deepEqual(sleeps, [], '--interval-s 0 waits for nothing');
  // The change the first pass carried is in the target.
  assert.equal(tableDigest(path.join(targetHome(stage), 'data/core.db')).ctm_sessions.rows, 2);
});
