'use strict';

// Merged: approval-obs-prune.test.js +
// approval-ai-refinement-prune.test.js shared one isolated temp DB via cloneDb (the two
// original files each paid their own cloneDb/before/after for two independent, unrelated
// tables in the SAME template DB). All assertions below are unchanged from the originals.
//
// Verifies pruneApprovalObservations batches its DELETEs so each statement holds the
// SQLite write lock briefly (one acquire per batch) instead of one unbounded multi-second
// DELETE, and pruneApprovalAiRefinementRules:
//   1. is SCOPED to status='failed' — never touches active/candidate rows;
//   2. age-prunes failed rows older than retentionDays;
//   3. row-caps failed rows to maxRows (keeping the newest by updated_at);
//   4. batches its DELETEs (one lock acquire per batch, not one giant hold).
// Runs against an isolated temp DB — never the live/primary database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-prune-'));
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  tempDb.cloneDb(dir, { name: "prune.db", dbModule: db });
  // Hard guard against the live-DB incident: refuse to run if we somehow connected
  // to anything outside the temp dir.
  assert.ok(db.getDbPath().startsWith(dir), `expected isolated DB, got ${db.getDbPath()}`);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

// ── approval_observations (formerly approval-obs-prune.test.js) ─────────────────────────

function seedObs(n, { ageDays = 0 } = {}) {
  const d = db.getDb();
  const insert = db.dbFor('approval_observations').prepare(
    "INSERT INTO approval_observations (session_id, screen_fingerprint, created_at) VALUES (?, ?, datetime('now', ?))"
  );
  const txn = d.transaction(() => {
    for (let i = 0; i < n; i += 1) insert.run('s', `fixture-${ageDays}-${i}`, `-${ageDays} days`);
  });
  txn();
}

test('row-cap prune batches DELETEs and keeps exactly maxRows newest rows', () => {
  db.dbFor('approval_observations').exec('DELETE FROM approval_observations');
  seedObs(1200); // fresh rows
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 1200);

  db.resetWriteLockStats();
  const { deleted } = db.pruneApprovalObservations({ retentionDays: 9999, maxRows: 1000, batchSize: 200 });

  assert.equal(deleted, 200, 'drops the 200 oldest, keeps the 1000 newest');
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 1000);

  // 200 deleted at batchSize 200 → 1 full batch (200) + 1 short batch (0) terminates the
  // loop. Each batch is its own statement = its own lock acquire, so the lock is released
  // between batches rather than held for the whole delete.
  const stats = db.getWriteLockStats();
  const byLabel = Object.fromEntries(stats.topLabelsByHold.map((l) => [l.label, l]));
  assert.ok(byLabel.statement, 'prune ran DELETEs as discrete lock-acquiring statements');
  assert.ok(byLabel.statement.acquires >= 2, 'at least two batched DELETE acquires (not one giant hold)');
});

test('age prune deletes only rows older than retention, in batches', () => {
  db.dbFor('approval_observations').exec('DELETE FROM approval_observations');
  seedObs(450, { ageDays: 30 }); // stale
  seedObs(120, { ageDays: 0 });  // fresh
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 570);

  const { deleted } = db.pruneApprovalObservations({ retentionDays: 7, maxRows: 100000, batchSize: 100 });

  assert.equal(deleted, 450, 'all 450 stale rows pruned');
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 120, 'fresh rows survive');
});

test('combined: row cap runs first (bounding the age scan), final = newest maxRows AND within retention', () => {
  db.dbFor('approval_observations').exec('DELETE FROM approval_observations');
  // Old rows get the LOW ids (seeded first), fresh rows the HIGH ids.
  seedObs(400, { ageDays: 30 }); // ids 1..400  (stale)
  seedObs(400, { ageDays: 0 });  // ids 401..800 (fresh)
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 800);

  // Cap to 500 (drops 300 oldest by id) THEN age-prune (drops the remaining stale within the cap).
  const { deleted } = db.pruneApprovalObservations({ retentionDays: 7, maxRows: 500, batchSize: 100 });

  // 300 dropped by the cap + 100 stale survivors dropped by age = 400; the 400 fresh rows remain.
  assert.equal(deleted, 400);
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 400, 'only the fresh rows remain');
  const staleLeft = db.dbFor('approval_observations').prepare("SELECT COUNT(*) c FROM approval_observations WHERE created_at < datetime('now','-7 days')").get().c;
  assert.equal(staleLeft, 0, 'no rows older than retention survive');
});

test('adaptive batching deletes every eligible row and terminates (tiny start batch)', () => {
  // A fixed 500-row batch held the write lock 8–14s on the cold primary DB; the batch is
  // now adaptive. A tiny start batch forces many adaptive iterations — the loop must still
  // converge and delete exactly the eligible rows (no leak, no infinite loop).
  db.dbFor('approval_observations').exec('DELETE FROM approval_observations');
  seedObs(1000, { ageDays: 30 }); // stale
  seedObs(50, { ageDays: 0 });    // fresh
  db.resetWriteLockStats();
  const { deleted } = db.pruneApprovalObservations({ retentionDays: 7, maxRows: 100000, batchSize: 20 });
  assert.equal(deleted, 1000, 'all stale rows deleted regardless of the (small) start batch size');
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 50, 'fresh rows survive');
  const stats = db.getWriteLockStats();
  const byLabel = Object.fromEntries(stats.topLabelsByHold.map((l) => [l.label, l]));
  assert.ok(byLabel.statement && byLabel.statement.acquires >= 2, 'ran as multiple batched lock acquires, not one giant hold');
});

test('prune on an empty / under-cap table is a no-op', () => {
  db.dbFor('approval_observations').exec('DELETE FROM approval_observations');
  seedObs(10);
  const { deleted } = db.pruneApprovalObservations({ retentionDays: 9999, maxRows: 30000, batchSize: 500 });
  assert.equal(deleted, 0);
  assert.equal(db.dbFor('approval_observations').prepare('SELECT COUNT(*) c FROM approval_observations').get().c, 10);
});

// ── approval_ai_refinement_rules (formerly approval-ai-refinement-prune.test.js) ────────

let _fp = 0;
function seedRules(n, { status = 'failed', ageDays = 0 } = {}) {
  const d = db.getDb();
  const insert = db.dbFor('approval_ai_refinement_rules').prepare(
    "INSERT INTO approval_ai_refinement_rules (fingerprint, status, detector_pattern, updated_at) " +
    "VALUES (?, ?, 'x', datetime('now', ?))"
  );
  const txn = d.transaction(() => {
    for (let i = 0; i < n; i += 1) insert.run(`fp-${_fp++}`, status, `-${ageDays} days`);
  });
  txn();
}
function countWhere(status) {
  return db.dbFor('approval_ai_refinement_rules').prepare('SELECT COUNT(*) c FROM approval_ai_refinement_rules WHERE status = ?').get(status).c;
}

test('age prune deletes only OLD failed rows; active + candidate are never touched', () => {
  db.dbFor('approval_ai_refinement_rules').exec('DELETE FROM approval_ai_refinement_rules');
  seedRules(300, { status: 'failed', ageDays: 60 });   // stale failed
  seedRules(40, { status: 'failed', ageDays: 0 });      // fresh failed
  seedRules(15, { status: 'active', ageDays: 90 });     // OLD but active → keep
  seedRules(8, { status: 'candidate', ageDays: 90 });   // OLD but candidate → keep

  const { deleted } = db.pruneApprovalAiRefinementRules({ retentionDays: 30, maxRows: 100000, batchSize: 100 });

  assert.equal(deleted, 300, 'only the 300 stale failed rows pruned');
  assert.equal(countWhere('failed'), 40, '40 fresh failed rows kept');
  assert.equal(countWhere('active'), 15, 'active rows never pruned (even when old)');
  assert.equal(countWhere('candidate'), 8, 'candidate rows never pruned (even when old)');
});

test('row cap keeps the newest maxRows failed and batches the DELETEs', () => {
  db.dbFor('approval_ai_refinement_rules').exec('DELETE FROM approval_ai_refinement_rules');
  // 500 older failed (10d) + 200 newest failed (1d). All within retention → only the cap acts.
  seedRules(500, { status: 'failed', ageDays: 10 });
  seedRules(200, { status: 'failed', ageDays: 1 });
  assert.equal(countWhere('failed'), 700);

  db.resetWriteLockStats();
  const { deleted } = db.pruneApprovalAiRefinementRules({ retentionDays: 9999, maxRows: 200, batchSize: 100 });

  assert.equal(deleted, 500, 'drops the 500 oldest failed, keeps the 200 newest');
  assert.equal(countWhere('failed'), 200);

  // Batched: each batch is its own lock-acquiring statement (lock released between batches).
  const stats = db.getWriteLockStats();
  const byLabel = Object.fromEntries(stats.topLabelsByHold.map((l) => [l.label, l]));
  assert.ok(byLabel.statement, 'prune ran DELETEs as discrete lock-acquiring statements');
  assert.ok(byLabel.statement.acquires >= 2, 'at least two batched DELETE acquires (not one giant hold)');
});

test('maxPerRun bounds the work so one tick cannot monopolize the serial worker', () => {
  db.dbFor('approval_ai_refinement_rules').exec('DELETE FROM approval_ai_refinement_rules');
  seedRules(1200, { status: 'failed', ageDays: 60 }); // big stale backlog, all eligible

  // First tick: capped to exactly maxPerRun (the final batch is clamped, no overshoot).
  const first = db.pruneApprovalAiRefinementRules({ retentionDays: 30, maxRows: 0, batchSize: 100, maxPerRun: 400 });
  assert.equal(first.deleted, 400, 'first run drains exactly maxPerRun, no overshoot');
  assert.equal(first.hasMore, true, 'capped run advertises a continuation');
  const remaining = countWhere('failed');
  assert.equal(remaining, 800, '800 of the 1200 backlog left for later ticks');

  // Subsequent uncapped tick finishes the rest.
  const second = db.pruneApprovalAiRefinementRules({ retentionDays: 30, maxRows: 0, batchSize: 500, maxPerRun: 0 });
  assert.equal(second.deleted, remaining, 'remaining backlog drained when uncapped');
  assert.equal(second.hasMore, false, 'completed run does not request a continuation');
  assert.equal(countWhere('failed'), 0, 'all stale failed rows eventually pruned across ticks');
});

test('no-op when there are no failed rows to prune', () => {
  db.dbFor('approval_ai_refinement_rules').exec('DELETE FROM approval_ai_refinement_rules');
  seedRules(5, { status: 'active', ageDays: 365 });
  const { deleted } = db.pruneApprovalAiRefinementRules({ retentionDays: 1, maxRows: 1 });
  assert.equal(deleted, 0, 'nothing pruned when only active rows exist');
  assert.equal(countWhere('active'), 5);
});
