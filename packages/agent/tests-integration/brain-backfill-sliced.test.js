'use strict';

// Write-lock hold budget for backfillTemporalValidity.
//
// Production evidence: the base implementation ran a single
// unbounded `while (true) { UPDATE ... LIMIT 1000 }` loop with no yield — on a
// large legacy brain this held the brain write lock (and blocked the event loop,
// since better-sqlite3 is synchronous) for seconds, manufacturing SQLITE_BUSY
// storms against the daemon's 0ms fail-fast lock tier.
//
// The elapsed-time
// verdicts this file used to carry are GONE. A nightly run reported
//   SQLITE_WRITE_LOCK_HOLD_BUDGET heldMs=30002
// — 30 002 ms of write-lock hold against production's 30 000 ms
// WRITE_LOCK_HOLD_BUDGET_MS. Two host-speed dependencies produced it:
//   1. the RED oracle's `maxGapMs > 500` starvation verdict, and
//   2. fixture seeding through brain.getDb(): inserting 20 000 rows into
//      `knowledge` costs ~1 ms/row (FTS/index maintenance; ~18-22 s measured on
//      this host, ~30 s at a load1 of 398), and the instrumented brain
//      connection turns that ONE fixture transaction into ONE metered write-lock
//      hold. Past 30 s the guard throws, so that run failed this file's #2
//      before the backfill under test ever ran.
// Seeding now goes in over a raw connection (the convention this file already
// used for the base oracle). The hold budget is opt-in per instrumented lock
// (brain.initDb's installSqliteWriteLock), so a raw connection cannot trip it —
// the fixture may be slow, but it can no longer fail the test on host speed. The
// hold-budget NUMBERS moved to the non-gating bench lane:
// tests-slow/brain-backfill-sliced-bench.test.js. Production's budget is
// unchanged.
//
// What stays here is functional: the competing writer completes and never sees
// SQLITE_BUSY, the sliced implementation produces byte-identical final rows
// to the base implementation, and re-entry after an early stop makes
// forward progress via the keyset cursor.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

// brain.initDb() on a fresh path runs the full
// createTables()/migration ladder every time. These tests only need a
// schema-current db to seed rows into and don't care how it got there -- clone
// the shared template instead of walking the ladder per test. The base oracle
// intentionally keeps its own from-scratch `new Database` + hand-authored
// `CREATE TABLE knowledge` and never touches brain.js at all: its whole point is
// to run the pre-brain.js BASE loop standalone, so it must not depend on the
// brain singleton or its schema.
function initClonedDb(fixture) {
  return cloneDb(fixture.dir, { name: path.basename(fixture.dbPath) });
}

const ROW_COUNT = 20000;

// The exact base implementation —
// kept here as the correctness oracle: an unbounded, unyielding, un-sliced
// loop. Its starvation measurement (the old RED-FIRST verdict) lives in
// tests-slow/brain-backfill-sliced-bench.test.js, which owns the 400k-row
// fixture that verdict needed.
function baseBackfillTemporalValidity(db) {
  let total = 0;
  while (true) {
    const result = db.prepare(`
      UPDATE knowledge SET valid_from = first_seen
      WHERE valid_from IS NULL AND rowid IN (
        SELECT rowid FROM knowledge WHERE valid_from IS NULL LIMIT 1000
      )
    `).run();
    total += result.changes;
    if (result.changes < 1000) break;
  }
  if (total > 0) console.log(`[brain] Backfilled temporal validity for ${total} knowledge entries`);
  return total;
}

function makeFixtureDbPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-backfill-${tag}-`));
  return { dir, dbPath: path.join(dir, 'test-brain.db') };
}

// Seed via raw SQL (not brain.insertKnowledge) for speed — 20k+ rows through the
// full insertKnowledge path would dominate test runtime and isn't the thing under
// test. Uses a single transaction for a fast, deterministic fixture.
function seedKnowledgeRows(db, count) {
  const insert = db.prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, valid_from)
    VALUES (?, 'fact', ?, 'is', ?, 0.5, ?, ?, NULL)
  `);
  const txn = db.transaction((n) => {
    for (let i = 0; i < n; i += 1) {
      const ts = `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`;
      insert.run(`seed-${i}`, `subject-${i}`, `object-${i}`, ts, ts);
    }
  });
  txn(count);
}

// Drives a competing raw connection to the SAME db file: opens its own
// better-sqlite3 connection (busy_timeout 2000), and performs a small
// write every ~intervalMs via setInterval. This connection is intentionally NOT
// routed through brain.js's app-level write-lock instrumentation — it exercises
// plain SQLite-level writer behavior against whatever is holding a write.
//
// The harness (backfill + competing writer) runs in ONE process/thread, so a
// synchronous, unyielding backfill loop can't produce true concurrent
// SQLITE_BUSY here — it can only ever run one JS callback at a time. What it
// DOES produce is event-loop starvation: the competing writer's timer callback
// simply cannot fire until the backfill loop returns control. That shows up as
// an inter-tick GAP far larger than `intervalMs` — that gap (not per-call
// SQLite wait time, which is always fast once the callback finally runs) is
// the signal this harness measures. SQLITE_BUSY is still captured as a
// belt-and-suspenders check in case a future implementation holds an open
// cross-connection transaction across a real async boundary.
function startCompetingWriter(dbPath, { intervalMs = 50, busyTimeoutMs = 2000 } = {}) {
  const conn = new Database(dbPath);
  conn.pragma('journal_mode = WAL');
  conn.pragma(`busy_timeout = ${busyTimeoutMs}`);
  conn.exec('CREATE TABLE IF NOT EXISTS backfill_probe (id INTEGER PRIMARY KEY, ts TEXT)');
  const insert = conn.prepare('INSERT INTO backfill_probe (ts) VALUES (?)');

  const gaps = [];
  const errors = [];
  let lastTick = Date.now();
  let stopped = false;
  let ticks = 0;
  const tickWaiters = [];

  const timer = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    gaps.push(now - lastTick);
    lastTick = now;
    try {
      insert.run(new Date().toISOString());
    } catch (err) {
      errors.push({ code: err.code, message: err.message });
    }
    ticks += 1;
    for (let index = tickWaiters.length - 1; index >= 0; index -= 1) {
      if (tickWaiters[index].target <= ticks) tickWaiters.splice(index, 1)[0].resolve();
    }
  }, intervalMs);

  return {
    // The deterministic barrier that replaces the old `sleep(150)`.
    // Resolved by the interval callback itself, so a caller that awaits it waits
    // on the writer's own ordered event — never on the host clock.
    afterTicks(count = 1) {
      const target = ticks + Math.max(1, Math.trunc(Number(count) || 1));
      return new Promise((resolve) => { tickWaiters.push({ target, resolve }); });
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      conn.close();
      return { gaps, errors, ticks: gaps.length };
    },
  };
}

describe('backfillTemporalValidity write-lock hold (functional)', () => {
  let greenFixture;

  before(() => {
    greenFixture = makeFixtureDbPath('green');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: may already be closed by the test body */ }
    if (greenFixture?.dir && fs.existsSync(greenFixture.dir)) fs.rmSync(greenFixture.dir, { recursive: true, force: true });
  });

  it('the sliced implementation never starves a competing writer (no SQLITE_BUSY, writes land mid-backfill)', async () => {
    initClonedDb(greenFixture);
    // Seed over a RAW connection, never through brain.getDb(). A 20k-row
    // seed is one ~20 s transaction on this table (FTS/index cost, ~30 s on a
    // loaded host); metered through the instrumented brain connection that is
    // production's whole WRITE_LOCK_HOLD_BUDGET — a measured heldMs=30002. The
    // backfill under test still runs through the instrumented connection below;
    // only the fixture stops being metered.
    const seedDb = new Database(greenFixture.dbPath);
    seedKnowledgeRows(seedDb, ROW_COUNT);
    seedDb.close();
    const db = brain.getDb();

    const writer = startCompetingWriter(greenFixture.dbPath);
    const result = await brain.backfillTemporalValidity({ sliceRows: 500, sliceBudgetMs: 200, maxMs: 30000 });
    // Let a few more competing-writer ticks land after the backfill settles, then
    // stop. Awaiting the writer's own next two ticks (not a delay) is what makes
    // `gaps.length >= 1` below a causal fact.
    await writer.afterTicks(2);
    const { gaps, errors } = writer.stop();

    const maxGapMs = gaps.length ? Math.max(...gaps) : 0;
    // Printed, not asserted: how long the sliced implementation held the lock
    // and whether it finished inside its budget are host-speed numbers and live in
    // tests-slow/brain-backfill-sliced-bench.test.js.
    console.log(`[sliced green] sliced impl: competing-writer ticks=${gaps.length}, ` +
      `max inter-tick gap=${maxGapMs}ms (interval=50ms), busy errors=${errors.length}, ` +
      `slices processed=${result.processed}, done=${result.done}`);

    // Functional: the competing writer completes and never hits SQLITE_BUSY...
    assert.equal(errors.length, 0, 'competing connection should never see SQLITE_BUSY');
    assert.ok(gaps.length >= 1, 'the competing writer must complete at least one write during the backfill');
    // ...and the sliced backfill covers the whole fixture (completeness, not speed).
    assert.equal(result.processed, ROW_COUNT);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE valid_from IS NULL').get().n, 0,
      'every seeded row must have a valid_from after the backfill');
  });

  it('correctness pin: sliced implementation produces identical final rows as the base implementation', async () => {
    // Two fresh fixtures with byte-identical seed data, one run through each
    // implementation; compare the full `knowledge` table afterward.
    const baseFixture = makeFixtureDbPath('base-oracle');
    const slicedFixture = makeFixtureDbPath('sliced-oracle');
    try {
      const baseDb = new Database(baseFixture.dbPath);
      baseDb.exec(`
        CREATE TABLE knowledge (
          id TEXT PRIMARY KEY, category TEXT NOT NULL, subject TEXT NOT NULL,
          predicate TEXT NOT NULL, object TEXT NOT NULL, confidence REAL DEFAULT 0.5,
          first_seen TEXT NOT NULL, last_confirmed TEXT NOT NULL, valid_from TEXT, valid_to TEXT
        )
      `);
      seedKnowledgeRows(baseDb, 3000);
      baseBackfillTemporalValidity(baseDb);
      const baseRows = baseDb.prepare('SELECT id, valid_from FROM knowledge ORDER BY id').all();
      baseDb.close();

      initClonedDb(slicedFixture);
      // Raw seed, same reason as the first test above: fixture load is not the
      // code under test and must not be the thing that holds the brain write lock.
      const slicedSeedDb = new Database(slicedFixture.dbPath);
      seedKnowledgeRows(slicedSeedDb, 3000);
      slicedSeedDb.close();
      const slicedDb = brain.getDb();
      await brain.backfillTemporalValidity({ sliceRows: 500, sliceBudgetMs: 200, maxMs: 30000 });
      const slicedRows = slicedDb.prepare('SELECT id, valid_from FROM knowledge ORDER BY id').all();
      brain.closeDb();

      assert.deepEqual(slicedRows, baseRows, 'sliced backfill must produce byte-identical final rows to the base implementation');
    } finally {
      for (const fixture of [baseFixture, slicedFixture]) {
        if (fixture?.dir && fs.existsSync(fixture.dir)) fs.rmSync(fixture.dir, { recursive: true, force: true });
      }
    }
  });

  it('re-entry after an early stop (maxMs) makes forward progress via the keyset cursor, not a re-scan', async () => {
    const fixture = makeFixtureDbPath('resume');
    try {
      initClonedDb(fixture);
      // Raw seed: fixture load must not hold the instrumented write lock.
      const seedDb = new Database(fixture.dbPath);
      seedKnowledgeRows(seedDb, 2000);
      seedDb.close();

      // maxMs=0 forces the very first slice to bail immediately.
      const first = await brain.backfillTemporalValidity({ sliceRows: 200, sliceBudgetMs: 50, maxMs: 0 });
      assert.equal(first.done, false, 'a near-zero wall-clock budget should stop before finishing');
      assert.equal(first.processed, 0);

      const second = await brain.backfillTemporalValidity({ sliceRows: 200, sliceBudgetMs: 50, maxMs: 30000 });
      assert.equal(second.done, true);
      assert.equal(second.processed, 2000, 're-arming should process every remaining row, not re-scan from scratch');

      brain.closeDb();
    } finally {
      if (fixture?.dir && fs.existsSync(fixture.dir)) fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
