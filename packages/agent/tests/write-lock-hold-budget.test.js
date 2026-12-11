'use strict';

// "a DB write lock has an identified, bounded holder"
// now also means BOUNDED IN TIME. The failure mode this covers: a Memda runtime
// db-process (role `memda-runtime-process`, argv0 `runtime-worker.js`, purpose
// `memda-brain-primary`) held the primary brain write lock for a long spell while the
// resource governor shed thousands of `db-heavy-capacity` requests.
//
// Two mechanisms are asserted here, both pure-wrapper (no file-backed `new
// Database(...)`, no non-tmpdir mkdtemp — this file must stay in the unit tier per
// tools/classify-test-tier.js, whose integration triggers are requires-heavy-module,
// file-backed-sqlite, uses-child-process and mkdtemp-fs-fixture; a bare
// `require('better-sqlite3')` used only to hand the lock its Database constructor, as
// Protocol 2 requires, is a reported signal but NOT a tier trigger):
//   1. createSqliteWriteLock enforces a per-HOLD budget. Every nested (depth > 0)
//      write inside an open hold re-checks the elapsed hold time; past the budget it
//      throws SQLITE_WRITE_LOCK_HOLD_BUDGET, which aborts the enclosing better-sqlite3
//      transaction (rollback) and releases the lock, and records ONE incident-log
//      record naming the holder — instead of silently starving every other writer.
//   2. runChunkedWriteTransaction (lib/bounded-write.js) turns an unbounded
//      "one transaction per N rows" write into ceil(N/chunkSize) transactions, so the
//      lock is released and re-acquired between chunks and the budget is never reached.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSqliteWriteLock,
  WRITE_LOCK_HOLD_BUDGET_MS,
  suspendWriteLockHoldBudget,
  closeSqliteWriteLocksForTests,
} = require('@memda/shared/sqlite-write-lock');
const { runChunkedWriteTransaction } = require('../lib/bounded-write');
// (protocol 2): the exclusion is a kernel `BEGIN EXCLUSIVE` on `<lockPath>.mutex`, so
// createSqliteWriteLock needs a Database constructor and the per-thread handles are released
// in the file-level after() below.
const Database = require('better-sqlite3');

const TMP_ROOT = path.join(os.tmpdir(), `memda-hold-budget-${process.pid}`);

function lockPathFor(name) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const p = path.join(TMP_ROOT, `${name}.write-lock`);
  try { fs.unlinkSync(p); } catch { /* expected: first run for this name — nothing to clear */ }
  return p;
}

function fakeClock(start = 1_000_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) { value += ms; },
  };
}

function collectingIncidentLog() {
  const records = [];
  return { records, record(rec) { records.push(rec); } };
}

test.after(() => {
  closeSqliteWriteLocksForTests();
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* expected: best-effort scratch cleanup; the dir is per-pid under os.tmpdir() */ }
});

test('the hold budget is a constant, not an env flag', () => {
  assert.equal(typeof WRITE_LOCK_HOLD_BUDGET_MS, 'number');
  assert.ok(WRITE_LOCK_HOLD_BUDGET_MS > 0);
});

test('the budget is per-lock opt-in: a lock that does not ask for one is never aborted', () => {
  // packages/shared/ is a package-neutral copy CTM's own databases use too. A module-level default here
  // would abort a long CTM migration — a working path — to fix a Memda brain problem.
  const clock = fakeClock();
  const withLock = createSqliteWriteLock(lockPathFor('no-budget'), { Database, now: clock.now });
  let writes = 0;
  withLock(() => {
    clock.advance(10 * 60 * 1000);
    withLock(() => { writes += 1; }, 'statement');
  }, 'transaction');
  assert.equal(writes, 1);
});

test('packages/agent/brain.js opts the PRIMARY brain lock in, and exempts the migration ladder', () => {
  const brainSrc = fs.readFileSync(path.resolve(__dirname, '..', 'brain.js'), 'utf8');
  // The lock install for the primary brain DB carries the budget...
  assert.match(brainSrc, /purpose: 'memda-brain-primary'[\s\S]{0,200}?holdBudgetMs: WRITE_LOCK_HOLD_BUDGET_MS/);
  // ...and the one legitimately unbounded write, the migration ladder, is suspended.
  assert.match(brainSrc, /suspendWriteLockHoldBudget\(\(\) => runner\.apply/);
});

test('a write inside a hold that has run past the budget throws and records the incident', () => {
  const clock = fakeClock();
  const incidentLog = collectingIncidentLog();
  const withLock = createSqliteWriteLock(lockPathFor('over-budget'), {
    Database,
    label: 'memda-brain',
    purpose: 'memda-brain-primary',
    role: 'memda-runtime-process',
    argv0: 'runtime-worker.js',
    holdBudgetMs: 50,
    now: clock.now,
    incidentLog,
  });

  let statementsRun = 0;
  assert.throws(
    () => withLock(() => {
      // Statement 1 — inside budget.
      withLock(() => { statementsRun += 1; }, 'statement');
      clock.advance(90_000); // a 90s hold, in fake time
      // Statement 2 — the hold has blown its budget; this must not run.
      withLock(() => { statementsRun += 1; }, 'statement');
    }, 'transaction:immediate'),
    (err) => {
      assert.equal(err.code, 'SQLITE_WRITE_LOCK_HOLD_BUDGET');
      assert.match(err.message, /90000/);
      return true;
    },
  );
  assert.equal(statementsRun, 1, 'the write past the budget must never execute');

  const records = incidentLog.records.filter((r) => r.kind === 'write-lock-hold-budget');
  assert.equal(records.length, 1, 'exactly one incident per blown hold');
  assert.equal(records[0].role, 'memda-runtime-process');
  assert.equal(records[0].argv0, 'runtime-worker.js');
  assert.equal(records[0].purpose, 'memda-brain-primary');
  assert.equal(records[0].budgetMs, 50);
  assert.ok(records[0].heldMs >= 90_000);
});

test('the lock is released after a budget abort, so the next writer wins immediately', () => {
  const clock = fakeClock();
  const lockPath = lockPathFor('released');
  const events = [];
  const opts = { holdBudgetMs: 50, now: clock.now, timeoutMs: 0, onEvent: (event) => events.push(event) };
  const withLock = createSqliteWriteLock(lockPath, { ...opts, Database });

  assert.throws(() => withLock(() => {
    clock.advance(60);
    withLock(() => {}, 'statement');
  }, 'transaction'), (err) => err.code === 'SQLITE_WRITE_LOCK_HOLD_BUDGET');

  // The identity record deliberately outlives its hold, so "the lock file is gone" is no
  // longer a release check — the kernel lock is. What proves release in-process is that the next
  // call goes through a REAL acquire (one emitted event) instead of the reentrancy branch a
  // leaked globalState.locks entry would have taken.
  events.length = 0;
  let ran = false;
  withLock(() => { ran = true; }, 'statement');
  assert.equal(ran, true);
  assert.equal(events.length, 1, 'the next writer must re-acquire, not re-enter a leaked hold');
  assert.equal(events[0].contended, false, 'the aborted hold must have released the kernel lock');
});

test('a hold well inside the budget is untouched', () => {
  const clock = fakeClock();
  const withLock = createSqliteWriteLock(lockPathFor('in-budget'), {
    Database,
    holdBudgetMs: 30_000,
    now: clock.now,
  });
  let writes = 0;
  withLock(() => {
    for (let i = 0; i < 50; i += 1) {
      clock.advance(10);
      withLock(() => { writes += 1; }, 'statement');
    }
  }, 'transaction');
  assert.equal(writes, 50);
});

test('suspendWriteLockHoldBudget exempts the migration ladder, and re-arms after', () => {
  const clock = fakeClock();
  const withLock = createSqliteWriteLock(lockPathFor('suspended'), {
    Database,
    holdBudgetMs: 50,
    now: clock.now,
  });

  const result = suspendWriteLockHoldBudget(() => withLock(() => {
    clock.advance(90_000);
    withLock(() => {}, 'statement');
    return 'migrated';
  }, 'transaction'));
  assert.equal(result, 'migrated');

  // Suspension is scoped to the callback — the very next hold is budgeted again.
  assert.throws(() => withLock(() => {
    clock.advance(90_000);
    withLock(() => {}, 'statement');
  }, 'transaction'), (err) => err.code === 'SQLITE_WRITE_LOCK_HOLD_BUDGET');
});

test('suspendWriteLockHoldBudget re-arms even when the callback throws', () => {
  const clock = fakeClock();
  const withLock = createSqliteWriteLock(lockPathFor('suspended-throw'), {
    Database,
    holdBudgetMs: 50,
    now: clock.now,
  });
  assert.throws(() => suspendWriteLockHoldBudget(() => { throw new Error('migration blew up'); }), /migration blew up/);
  assert.throws(() => withLock(() => {
    clock.advance(90_000);
    withLock(() => {}, 'statement');
  }, 'transaction'), (err) => err.code === 'SQLITE_WRITE_LOCK_HOLD_BUDGET');
});

// --- 2. the chunked writer: the same work, bounded ------------------------------

function fakeDb() {
  const transactions = [];
  return {
    transactions,
    transaction(fn) {
      return (...args) => {
        transactions.push([]);
        return fn(...args);
      };
    },
    note(item) { transactions[transactions.length - 1].push(item); },
  };
}

test('runChunkedWriteTransaction splits one unbounded write into bounded transactions', () => {
  const db = fakeDb();
  const items = Array.from({ length: 1000 }, (_, i) => i);
  const result = runChunkedWriteTransaction(db, items, (item) => db.note(item), { chunkSize: 200 });
  assert.equal(result.processed, 1000);
  assert.equal(result.chunks, 5);
  assert.equal(db.transactions.length, 5);
  for (const txn of db.transactions) assert.equal(txn.length, 200);
});

test('runChunkedWriteTransaction keeps every hold inside the budget for a batch that would blow it', () => {
  const clock = fakeClock();
  const lockPath = lockPathFor('chunked');
  const withLock = createSqliteWriteLock(lockPath, { Database, holdBudgetMs: 1000, now: clock.now });
  // Each simulated row write costs 10ms: 1,000 rows in ONE transaction = 10s, well past
  // the budget; chunked at 50 rows it is 500ms per hold.
  const db = {
    transaction(fn) { return (...args) => withLock(() => fn(...args), 'transaction'); },
  };
  const items = Array.from({ length: 1000 }, (_, i) => i);
  let written = 0;
  const result = runChunkedWriteTransaction(db, items, () => {
    clock.advance(10);
    withLock(() => { written += 1; }, 'statement');
  }, { chunkSize: 50 });
  assert.equal(written, 1000);
  assert.equal(result.chunks, 20);
});

test('runChunkedWriteTransaction with the same items in one transaction DOES blow the budget', () => {
  const clock = fakeClock();
  const withLock = createSqliteWriteLock(lockPathFor('chunked-control'), { Database, holdBudgetMs: 1000, now: clock.now });
  const db = {
    transaction(fn) { return (...args) => withLock(() => fn(...args), 'transaction'); },
  };
  const items = Array.from({ length: 1000 }, (_, i) => i);
  assert.throws(() => runChunkedWriteTransaction(db, items, () => {
    clock.advance(10);
    withLock(() => {}, 'statement');
  }, { chunkSize: 1000 }), (err) => err.code === 'SQLITE_WRITE_LOCK_HOLD_BUDGET');
});

test('runChunkedWriteTransaction rejects a non-positive chunk size instead of looping forever', () => {
  const db = fakeDb();
  assert.throws(() => runChunkedWriteTransaction(db, [1, 2, 3], () => {}, { chunkSize: 0 }), /chunkSize/);
});

// --- 3. the call sites that structurally could reach the budget ------------------

// rebuildSourceIndex takes its brain by parameter, so the whole write path can be
// driven with a counting fake — no better-sqlite3, no data dir. This is the site
// with the largest structural hold: `limit` defaults to 10,000 and clamps at 50,000.
test('rebuildSourceIndex commits in bounded chunks, not one transaction for 10k rows', () => {
  const { rebuildSourceIndex } = require('../memory/source-indexer');
  const rows = Array.from({ length: 1200 }, (_, i) => ({
    id: `m${i}`,
    content: `a memory long enough to be indexed, number ${i}, with some words in it`,
    metadata: null,
    timestamp: new Date(1_700_000_000_000 + i).toISOString(),
  }));
  const transactionCalls = [];
  const fake = {
    getDb: () => ({
      prepare: () => ({ all: () => rows }),
      transaction(fn) {
        return (...args) => {
          const before = indexed.length;
          const out = fn(...args);
          transactionCalls.push(indexed.length - before);
          return out;
        };
      },
    }),
    insertMemoryIndex: (entry) => { indexed.push(entry); },
  };
  const indexed = [];

  const result = rebuildSourceIndex({ brain: fake, limit: 1200 });
  assert.equal(result.scanned, 1200);
  assert.ok(transactionCalls.length > 1, `expected multiple bounded commits, got ${transactionCalls.length}`);
  assert.ok(
    Math.max(...transactionCalls) <= 250,
    `no single transaction may carry more than the chunk size (max was ${Math.max(...transactionCalls)})`,
  );
});
