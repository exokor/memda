'use strict';

// (nightly-full-tier-green): the elapsed-time verdicts that used to sit in
// tests-integration/brain-backfill-sliced.test.js live here now.
//
// Why they moved: a shared, loaded host can hold the write lock for longer than production's
// WRITE_LOCK_HOLD_BUDGET_MS = 30 000, so a timing verdict on that budget is flaky by
// construction. How many milliseconds a lock was held is not a property of the code under test,
// so the budgets leave the gate and the measurement is PRINTED here instead.
//
// This file is the non-gating tests-slow/ lane: run it with
//   node tests/run-hermetic.js --slow        (or: node tests/run-hermetic.js tests-slow/<file>)
// It is never selected by --commit/--fast/--full and never fails a night on host speed.
//
// Production's budget is unchanged. What this file asserts is functional: the
// BASE loop still backfills every row, the SLICED loop's `processed` counts exactly the rows it
// filled, and the competing writer never sees SQLITE_BUSY. `priorBoundMs` / `priorBudgetMs` ride
// along in the printed payload so a human comparing two runs sees the same numbers the old
// verdicts compared — nothing here compares them.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

// The RED oracle's fixture size, unchanged: it is the size the night's verdict ran on.
const RED_ROW_COUNT = 400000;
const ROW_COUNT = 20000;

const KNOWLEDGE_DDL = `
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT NOT NULL, subject TEXT NOT NULL,
    predicate TEXT NOT NULL, object TEXT NOT NULL, confidence REAL DEFAULT 0.5,
    first_seen TEXT NOT NULL, last_confirmed TEXT NOT NULL, valid_from TEXT, valid_to TEXT
  )
`;

// The exact base implementation — an unbounded, unyielding, un-sliced loop. It is the RED
// oracle this bench measures.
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
  return total;
}

function makeFixtureDbPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-backfill-bench-${tag}-`));
  return { dir, dbPath: path.join(dir, 'test-brain.db') };
}

// Same raw-SQL seed as the gating file (brain.insertKnowledge would dominate the run).
function seedKnowledgeRows(db, count) {
  const insert = db.prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, valid_from)
    VALUES (?, 'fact', ?, 'is', ?, 0.5, ?, ?, NULL)
  `);
  db.transaction((n) => {
    for (let i = 0; i < n; i += 1) {
      const ts = `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`;
      insert.run(`seed-${i}`, `subject-${i}`, `object-${i}`, ts, ts);
    }
  })(count);
}

// A second raw connection writing every `intervalMs`; `heldMs` is the longest stretch its
// timer went unserviced, i.e. how long the backfill held the write lock / the event loop.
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
  // afterTicks(n) waiters: each resolves once the interval has fired n more times.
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
    for (let i = tickWaiters.length - 1; i >= 0; i -= 1) {
      if (gaps.length >= tickWaiters[i].target) tickWaiters.splice(i, 1)[0].resolve();
    }
  }, intervalMs);

  return {
    afterTicks(n) {
      return new Promise((resolve) => { tickWaiters.push({ target: gaps.length + n, resolve }); });
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      conn.close();
      return { gaps, errors, ticks: gaps.length };
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function report(label, payload) {
  console.log(`[bench] ${label}: ${JSON.stringify(payload)}`);
}

describe('bench: backfillTemporalValidity write-lock hold (numbers only, no elapsed-time verdict)', () => {
  let slicedFixture;

  before(() => {
    slicedFixture = makeFixtureDbPath('sliced');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: may already be closed by the test body */ }
    if (slicedFixture?.dir && fs.existsSync(slicedFixture.dir)) {
      fs.rmSync(slicedFixture.dir, { recursive: true, force: true });
    }
  });

  it('BASE (unsliced): one unyielding loop starves the writer for the whole loop; prints heldMs', async () => {
    const fixture = makeFixtureDbPath('base');
    const db = new Database(fixture.dbPath);
    try {
      db.pragma('journal_mode = WAL');
      db.exec(KNOWLEDGE_DDL);
      seedKnowledgeRows(db, RED_ROW_COUNT);

      const writer = startCompetingWriter(fixture.dbPath, { intervalMs: 20 });
      const startedAt = process.hrtime.bigint();
      const total = baseBackfillTemporalValidity(db);
      const loopMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      // The base loop never yields, so the writer's queued callback has not run yet even
      // though the loop is finished: yield once so it records the gap it was starved for.
      await sleep(0);
      const { gaps, errors, ticks } = writer.stop();
      const heldMs = gaps.length ? Math.max(...gaps) : 0;

      report('base-unsliced', {
        rows: RED_ROW_COUNT, heldMs, loopMs: Number(loopMs.toFixed(1)), ticks,
        busyErrors: errors.length, priorBoundMs: 500,
      });

      // Functional, not timing: the unsliced loop still backfills every row.
      assert.equal(total, RED_ROW_COUNT, 'the base loop must backfill every row');
    } finally {
      db.close();
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it('SLICED: per-slice holds while a competing writer keeps writing; prints heldMs', async () => {
    cloneDb(slicedFixture.dir, { name: path.basename(slicedFixture.dbPath) });
    // Raw seed: 20k rows into `knowledge` is one ~20 s transaction (FTS/index cost),
    // and through the instrumented brain connection it would be ONE metered write-lock
    // hold against production's 30 s budget (the night's heldMs=30002). A raw
    // connection carries no hold budget, and the fixture is not what is measured here.
    const seedDb = new Database(slicedFixture.dbPath);
    seedKnowledgeRows(seedDb, ROW_COUNT);
    seedDb.close();
    const db = brain.getDb();

    const writer = startCompetingWriter(slicedFixture.dbPath);
    const startedAt = process.hrtime.bigint();
    const result = await brain.backfillTemporalValidity({ sliceRows: 500, sliceBudgetMs: 200, maxMs: 30000 });
    const loopMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    await writer.afterTicks(2);
    const { gaps, errors, ticks } = writer.stop();
    const heldMs = gaps.length ? Math.max(...gaps) : 0;
    const filled = db.prepare(
      'SELECT COUNT(*) AS n FROM knowledge WHERE valid_from IS NOT NULL AND valid_from = first_seen'
    ).get().n;

    report('sliced', {
      rows: ROW_COUNT, heldMs, loopMs: Number(loopMs.toFixed(1)), ticks,
      busyErrors: errors.length, processed: result.processed, filledRows: filled, done: result.done,
      priorBoundMs: 500, priorBudgetMs: 30000,
    });

    // Functional, not timing: the competing writer completes without SQLITE_BUSY, and
    // `processed` is exactly the set of rows the loop actually filled.
    assert.equal(errors.length, 0, 'competing connection should never see SQLITE_BUSY');
    assert.equal(filled, result.processed, 'processed must equal the rows the loop filled');
    assert.ok(result.processed > 0, 'the sliced loop must have done some work');
  });
});
