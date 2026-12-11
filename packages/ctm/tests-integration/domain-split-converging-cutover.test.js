'use strict';

// Regression coverage for the CONVERGING CUTOVER (lib/domain-split-migration.js
// finalizeConvergingCutover + syncTableDelta), exercised through synthetic migration cases.
// Two convergence hazards are pinned here:
//
//   A. FK-CASCADE CORRUPTION — finalize reconciles changed rows with INSERT OR REPLACE, which
//      is a DELETE+INSERT under the hood. With FK enforcement on, replacing a parent row fires
//      ON DELETE CASCADE and wipes its children in ANOTHER table. Finalize must reconcile with
//      FK OFF and validate integrity afterward — a parent-row UPDATE must NOT lose children.
//   B. FTS INDEX NOT COPIED — an FTS5 index can't be row-copied (protected shadow tables) and a
//      contentless index reads back blank, so finalize REBUILDS the index on the destination
//      from the copied content table. After a content edit, the flipped sibling's search must
//      reflect it.
//
// Plus the syncTableDelta merge-join primitive (insert/update/delete convergence) and the
// fast-cutover ATTACH gate (on/off must produce identical results).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const mig = require('../lib/domain-split-migration');

function freshRequireDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  return require('../db');
}
function withEnv(fn) {
  const prev = { s: process.env.CTM_DB_DOMAIN_SPLIT, d: process.env.CTM_DATA_DIR, g: process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER };
  try { return fn(); }
  finally {
    for (const [k, v] of [['CTM_DB_DOMAIN_SPLIT', prev.s], ['CTM_DATA_DIR', prev.d], ['CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER', prev.g]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}
// Drive the auto-driver until `core` is flipped (or a tick budget is hit), applying `onTick`
// each iteration so a test can mutate the live source between steps.
function driveCoreToFlip(db, onTick) {
  let ticks = 0;
  for (;;) {
    const st = mig.getDomainSplitState(db.getDb(), 'core');
    if (st && st.phase === 'flipped') return { flipped: true, ticks };
    if (ticks > 400) return { flipped: false, ticks };
    db.advanceDomainSplitMigration({ batchSize: 200 });
    if (onTick) onTick(mig.getDomainSplitState(db.getDb(), 'core'));
    ticks += 1;
  }
}

test('finalize does NOT cascade-delete children when reconciling parent-row updates (FK-cascade bug)', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cutover-cascade-'));
    const dbPath = path.join(dir, 'task-manager.db');
    let db = null;
    try {
      // Flag OFF: build real schema, seed ctm_sessions parents + agent_sessions children
      // (agent_sessions.ctm_session_id REFERENCES ctm_sessions(id) ON DELETE CASCADE).
      process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      let base = db.getDb();
      for (let i = 0; i < 12; i++) base.prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run(`sess-${i}`, `t${i}`);
      for (let i = 0; i < 12; i++) base.prepare('INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run(`agent-${i}`, `sess-${i}`);
      const childrenBefore = base.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c;
      assert.strictEqual(childrenBefore, 12, 'seeded 12 agent_sessions children');
      db.closeDb({ checkpointMode: 'TRUNCATE' });

      // Flag ON: enroll + copy, then UPDATE every parent (forces INSERT OR REPLACE of parents at
      // finalize — the operation the FK-off fix guards against).
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      let updatedParents = false;
      const res = driveCoreToFlip(db, (st) => {
        if (!updatedParents && st && st.phase === 'copied') {
          db.getDb().prepare("UPDATE ctm_sessions SET title = title || '-upd'").run(); // replace ALL parents
          updatedParents = true;
        }
      });
      assert.ok(res.flipped, `core flipped (ticks=${res.ticks})`);

      // The now-authoritative core sibling must still have ALL 12 children — none cascade-deleted.
      const coreDb = db.getDomainDb('core');
      assert.strictEqual(coreDb.prepare('SELECT COUNT(*) c FROM agent_sessions').get().c, 12,
        'all agent_sessions children survive the parent-row updates (no FK cascade during reconcile)');
      // And the parent update propagated.
      const t0 = coreDb.prepare("SELECT title FROM ctm_sessions WHERE id = 'sess-0'").get();
      assert.ok(t0 && /-upd$/.test(t0.title), 'parent-row update propagated to the flipped sibling');
    } finally {
      try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('finalize rebuilds the FTS index on the destination so an edited prompt is searchable post-flip', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cutover-fts-'));
    const dbPath = path.join(dir, 'task-manager.db');
    let db = null;
    try {
      process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      let base = db.getDb();
      const hasFts = base.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompts_fts'").get();
      if (!hasFts) { db.closeDb({ checkpointMode: 'TRUNCATE' }); return; } // schema variant w/o prompts_fts — skip
      // Seed prompts (folders parent may be required — create a folder if the FK exists).
      try { base.prepare("INSERT OR IGNORE INTO folders (id, name) VALUES ('f1','F1')").run(); } catch { /* no folders table */ }
      const ins = base.prepare('INSERT INTO prompts (title, content, tags) VALUES (?, ?, ?)');
      for (let i = 0; i < 6; i++) ins.run(`Title ${i}`, `body alpha ${i}`, '[]');
      const editId = base.prepare("SELECT id FROM prompts ORDER BY id LIMIT 1").get().id;
      db.closeDb({ checkpointMode: 'TRUNCATE' });

      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db = freshRequireDb(dir);
      db.initDb(dbPath);
      let edited = false;
      const res = driveCoreToFlip(db, (st) => {
        if (!edited && st && st.phase === 'copied') {
          db.getDb().prepare("UPDATE prompts SET content = content || ' zebraword' WHERE id = ?").run(editId);
          edited = true;
        }
      });
      assert.ok(res.flipped, `core flipped (ticks=${res.ticks})`);
      const coreDb = db.getDomainDb('core');
      // Index self-consistency: every prompt is indexed.
      assert.strictEqual(
        coreDb.prepare('SELECT COUNT(*) c FROM prompts_fts').get().c,
        coreDb.prepare('SELECT COUNT(*) c FROM prompts').get().c,
        'prompts_fts doc count matches prompts row count on the flipped sibling');
      // The edited token is searchable on the flipped sibling (index rebuilt from content).
      const hit = coreDb.prepare("SELECT rowid FROM prompts_fts WHERE prompts_fts MATCH 'zebraword'").all();
      assert.strictEqual(hit.length, 1, 'edited prompt is searchable on the flipped sibling FTS index');
    } finally {
      try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('syncTableDelta merge-join converges insert + in-place update + delete (fast gate off ⇒ same result)', () => {
  withEnv(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cutover-delta-'));
    let src = null; let dst = null;
    try {
      src = new Database(path.join(dir, 'src.db'));
      dst = new Database(path.join(dir, 'dst.db'));
      for (const d of [src, dst]) d.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      const sIns = src.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
      for (let i = 1; i <= 100; i++) sIns.run(i, `v${i}`);
      // dst starts as an old copy: identical for 1..90, missing 91..100 (appends), has stale 5..7.
      const dIns = dst.prepare('INSERT INTO t (id, v) VALUES (?, ?)');
      for (let i = 1; i <= 90; i++) dIns.run(i, `v${i}`);
      dst.prepare('UPDATE t SET v = ? WHERE id IN (5,6,7)').run('STALE');
      // also an orphan in dst that source no longer has:
      dIns.run(999, 'orphan');

      const r = mig.syncTableDelta(src, dst, 't');
      assert.strictEqual(r.inserted, 10, '10 appended rows inserted (91..100)');
      assert.strictEqual(r.replaced, 3, '3 stale rows updated in place (5,6,7)');
      assert.strictEqual(r.deleted, 1, '1 orphan deleted (999)');
      // Byte-identical afterward.
      const eq = (db) => db.prepare('SELECT id,v FROM t ORDER BY id').all().map((x) => `${x.id}:${x.v}`).join('|');
      assert.strictEqual(eq(dst), eq(src), 'dst converged byte-identical to src');
    } finally {
      try { if (src) src.close(); } catch { /* ignore */ }
      try { if (dst) dst.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('fast-cutover ATTACH gate ON and OFF produce identical converged siblings', () => {
  withEnv(() => {
    const results = {};
    for (const gate of ['1', '0']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-cutover-gate-${gate}-`));
      const dbPath = path.join(dir, 'task-manager.db');
      let db = null;
      try {
        process.env.CTM_DB_DOMAIN_SPLIT_FAST_CUTOVER = gate;
        process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
        db = freshRequireDb(dir);
        db.initDb(dbPath);
        for (let i = 0; i < 10; i++) db.getDb().prepare('INSERT OR IGNORE INTO ctm_sessions (id, title) VALUES (?, ?)').run(`s${i}`, `t${i}`);
        db.closeDb({ checkpointMode: 'TRUNCATE' });

        process.env.CTM_DB_DOMAIN_SPLIT = '1';
        db = freshRequireDb(dir);
        db.initDb(dbPath);
        let drifted = false;
        const res = driveCoreToFlip(db, (st) => {
          if (!drifted && st && st.phase === 'copied') {
            db.getDb().prepare("UPDATE ctm_sessions SET title = 'X' WHERE id = 's3'").run();
            db.getDb().prepare("INSERT INTO ctm_sessions (id, title) VALUES ('s-new','new')").run();
            drifted = true;
          }
        });
        assert.ok(res.flipped, `gate=${gate}: core flipped`);
        results[gate] = db.getDomainDb('core').prepare('SELECT id,title FROM ctm_sessions ORDER BY id').all().map((x) => `${x.id}:${x.title}`).join('|');
      } finally {
        try { if (db) db.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* ignore */ }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    assert.strictEqual(results['1'], results['0'], 'fast-cutover gate must not change the converged result');
    assert.ok(/s-new:new/.test(results['1']) && /s3:X/.test(results['1']), 'drift (insert + update) is present in both');
  });
});
