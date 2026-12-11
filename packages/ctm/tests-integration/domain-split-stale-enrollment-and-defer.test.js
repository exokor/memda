'use strict';

// Regression for two hazards of a domain flip caught mid-cutover on a busy instance:
//
//  1. STALE ENROLLMENT LANDMINE — enrollment computes table_list exactly once and never
//     re-syncs. A table later ADDED to BASE_RESIDENT_TABLES (control-plane: ctm_device_tokens,
//     ctm_auth_audit, ctm_push_*, ctm_remote_*) stays in a stale enrollment's table_list, and
//     flipDomain would rename it out of base → auth/device/push/remote outage. Fixed by
//     reconcileEnrolledDomain (prune from list + drop from sibling) + a flipDomain guard that
//     independently refuses to rename any base-resident table.
//
//  2. CONVERGENCE ON A BUSY INSTALL — the online INSERT-OR-IGNORE copy cannot reflect an
//     in-place UPDATE to an already-copied row, so the OLD digest-verify path never matched while
//     hot core tables were written (it deferred forever). The converging cutover
//     (finalizeConvergingCutover) reconciles that residual drift and flips atomically under the
//     base write lock, so a continuously-updated domain now CONVERGES and flips instead of
//     deferring. (The finalize fail-streak still defers a finalize that repeatedly THROWS — a
//     real bug — but normal live drift no longer blocks the flip.)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const mig = require('../lib/domain-split-migration');

// A control-plane table that IS classified core in TABLE_DOMAINS but IS base-resident — the
// class that makes an enrollment stale.
const BASE_RESIDENT_CORE = 'ctm_device_tokens';

function freshRequireDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}

function withEnv(fn) {
  const prevSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const prevDataDir = process.env.CTM_DATA_DIR;
  try { return fn(); }
  finally {
    if (prevSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = prevSplit;
    if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
  }
}

test('reconcileEnrolledDomain prunes a now-base-resident table from a stale core enrollment (list + sibling)', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stale-enroll-'));
    const dbPath = path.join(dir, 'task-manager.db');
    let db = null;
    let sib = null;
    try {
      // 1. Flag OFF, real schema, seed a couple core rows so enroll takes the copy path.
      process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      const base = db.getDb();
      base.prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run('s1', 't1');
      db.closeDb({ checkpointMode: 'TRUNCATE' });

      // 2. Flag ON: enroll (correct list — must EXCLUDE the base-resident control-plane table).
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      const baseDb = db.getDb();
      const enrolled = mig.getDomainSplitState(baseDb, 'core');
      assert.ok(enrolled, 'core enrolled');
      assert.ok(!enrolled.table_list.includes(BASE_RESIDENT_CORE),
        `fresh enrollment must exclude base-resident ${BASE_RESIDENT_CORE}`);

      // 3. Simulate a STALE enrollment created before the table was made base-resident:
      //    inject it into table_list AND clone it into the sibling. (Ensure the control-plane
      //    table exists in base first — it isn't created in every schema variant.)
      baseDb.exec(`CREATE TABLE IF NOT EXISTS "${BASE_RESIDENT_CORE}" (token TEXT PRIMARY KEY, created_at INTEGER)`);
      sib = new Database(resolveDomainDbPath('core', dbPath, { splitEnabled: true }));
      mig.cloneTableSchema(baseDb, sib, BASE_RESIDENT_CORE);
      assert.ok(sib.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(BASE_RESIDENT_CORE),
        'sibling has the stale control-plane table before reconcile');
      const stale = Array.from(new Set([...enrolled.table_list, BASE_RESIDENT_CORE]));
      // write the stale state directly through the migration engine's own upsert path
      baseDb.prepare(
        `UPDATE ${mig.SPLIT_STATE_TABLE}
         SET table_list=?, phase='copied', classification_hash='pre-base-resident'
         WHERE domain='core'`,
      ).run(JSON.stringify(stale));

      // 4. Reconcile (what boot enroll now does on an already-enrolled domain).
      const reconciled = mig.enrollOrFastForwardDomain(baseDb, sib, 'core');
      assert.ok(!reconciled.table_list.includes(BASE_RESIDENT_CORE),
        'reconcile prunes the base-resident table from table_list');
      assert.ok(!sib.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(BASE_RESIDENT_CORE),
        'reconcile drops the base-resident table from the sibling');
    } finally {
      try { if (sib) sib.close(); } catch { /* ignore */ }
      try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('flipDomain refuses to rename a base-resident table even if it is still in table_list', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flip-guard-'));
    const dbPath = path.join(dir, 'task-manager.db');
    let db = null;
    try {
      // Flag OFF so the real schema is created and NOTHING fast-forward-flips (an empty domain
      // flips at enroll under flag-on, which would retire ctm_sessions before we can test the guard).
      // flipDomain itself is flag-independent — it only needs live base tables + a forced state.
      process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      const baseDb = db.getDb();
      mig.ensureSplitStateSchema(baseDb);

      // Force a verified state whose table_list contains BOTH a real core table and the
      // base-resident one, both live in base. (The control-plane table isn't created in every
      // schema variant, so ensure it exists for a deterministic guard test.)
      const realCore = 'ctm_sessions';
      assert.ok(baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(realCore), 'ctm_sessions live');
      baseDb.exec(`CREATE TABLE IF NOT EXISTS "${BASE_RESIDENT_CORE}" (token TEXT PRIMARY KEY, created_at INTEGER)`);
      assert.ok(baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(BASE_RESIDENT_CORE), 'device_tokens live');
      baseDb.prepare(
        `INSERT OR REPLACE INTO ${mig.SPLIT_STATE_TABLE} (domain, phase, table_list, cursor, updated_at) VALUES ('core','verified',?, '{}', 1)`,
      ).run(JSON.stringify([realCore, BASE_RESIDENT_CORE]));

      mig.flipDomain(baseDb, 'core');

      // Real core table renamed away; base-resident one UNTOUCHED (still live in base).
      assert.ok(!baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(realCore),
        'real core table renamed to _retired_split__');
      assert.ok(baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(`${mig.RETIRED_PREFIX}${realCore}`),
        'real core table now exists under the retired prefix');
      assert.ok(baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(BASE_RESIDENT_CORE),
        'base-resident table is NEVER renamed — still live in base (auth/device stay readable)');
      assert.ok(!baseDb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(`${mig.RETIRED_PREFIX}${BASE_RESIDENT_CORE}`),
        'no retired copy of the base-resident table');
    } finally {
      try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('advanceDomainSplitMigration CONVERGES and flips a domain under continuous in-place updates (converging cutover)', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-converge-'));
    const dbPath = path.join(dir, 'task-manager.db');
    let db = null;
    try {
      // Flag OFF seed with a few rows.
      process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      const base = db.getDb();
      for (let i = 0; i < 8; i++) base.prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run(`s${i}`, `t${i}`);
      db.closeDb({ checkpointMode: 'TRUNCATE' });

      // Flag ON, enroll, then drive to completion while continuously UPDATING an already-copied
      // core row every tick. The old INSERT-OR-IGNORE verify path could never converge this (it
      // deferred forever); the converging cutover reconciles the drift under the frozen-source
      // transaction and flips. Assert it reaches done+flipped, and that the flipped sibling data
      // reflects the LATEST update (proving the reconcile propagated the in-place change).
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db = freshRequireDb(dir);
      db.initDb(dbPath);

      let everFlippedCore = false;
      let lastTitle = null;
      let ticks = 0;
      let result = { done: false };
      while (!result.done && !result.stop && ticks < 300) {
        result = db.advanceDomainSplitMigration({ batchSize: 100 });
        // Keep mutating a copied core row until core flips (pre-flip only — post-flip the base
        // table is retired). This is exactly what the online copy could not propagate.
        const st = mig.getDomainSplitState(db.getDb(), 'core');
        if (st && (st.phase === 'copied' || st.phase === 'verified')) {
          lastTitle = `t-${ticks}`;
          db.getDb().prepare('UPDATE ctm_sessions SET title = ? WHERE id = ?').run(lastTitle, 's0');
        }
        if (result.domain === 'core' && result.step === 'flip') everFlippedCore = true;
        ticks += 1;
      }
      assert.strictEqual(result.done, true, `driver must converge to done — got ${JSON.stringify(result)} after ${ticks} ticks`);
      assert.ok(everFlippedCore, 'core flipped via the converging cutover despite continuous in-place updates');
      const finalCore = mig.getDomainSplitState(db.getDb(), 'core');
      assert.strictEqual(finalCore.phase, 'flipped', 'core reached flipped');
      // The now-authoritative core sibling must carry the LAST pre-flip update (drift propagated).
      if (lastTitle) {
        const flippedTitle = db.getDomainDb('core').prepare('SELECT title FROM ctm_sessions WHERE id = ?').get('s0');
        assert.strictEqual(flippedTitle && flippedTitle.title, lastTitle, 'converging cutover propagated the in-place update to the flipped sibling');
      }
    } finally {
      try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
