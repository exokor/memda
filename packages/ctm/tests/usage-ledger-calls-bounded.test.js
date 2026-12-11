'use strict';

// @test-inputs: ../lib/usage-ledger-calls-flight.js ../lib/program/park-wiring.js ../lib/program/program-spend.js ../lib/usage-ledger/reporting.js

// The caller-side coalescing of the `readUsageLedgerCalls` read-pool op
// (lib/usage-ledger-calls-flight.js), and its three production call sites. Tier: unit — a fake read
// pool, no port, no db, no process.env write.
//
// The failure this pins: the op's callers are periodic (the Stop hook's park read, the 60 s
// stop-compact sweep, the program-spend board, the report pager) and re-ask for the SAME page. Every
// re-ask was a fresh read-pool op, so a slow pool accumulated identical requests — each one a new
// occupancy that the pool then retires as a ghost retry. One identical request inside one short
// window must be ONE pool op answered once.
//
// Every fixture below is visibly synthetic (Examplecorp/Exampleville style placeholders).

const assert = require('node:assert/strict');
const test = require('node:test');

const flight = require('../lib/usage-ledger-calls-flight');
const park = require('../lib/program/park');
const wiring = require('../lib/program/park-wiring');
const spend = require('../lib/program/program-spend');

test.beforeEach(() => { flight._resetForTests(); park._resetForTests(); wiring._resetForTests(); });
test.after(() => { flight._resetForTests(); wiring._resetForTests(); });

const DB_PATH = '/tmp/exampleville-ledger/usage.db';
const SESSION = 'ctm-example-lane-1';

/** A read-pool fake that counts its ops and answers one page (or one failure). */
function poolOf({ page = { available: true, calls: [{ cache_read: 1000, ts: 1700000000000 }] }, fail = null } = {}) {
  const ops = [];
  return {
    ops,
    runReadPoolOp: async (op, payload, options) => {
      ops.push({ op, payload, options });
      if (fail) throw fail;
      return page;
    },
  };
}

// ── the module itself ───────────────────────────────────────────────────────────────────────────

test('identical requests inside one window are ONE pool op, and the answer is shared', async () => {
  const pool = poolOf();
  const payload = { dbPath: DB_PATH, ctmSessionId: SESSION, limit: 64, scopeRoles: ['self'], leadOnly: true, withFreshness: true };

  // Ten periodic callers, the way the sweep + the Stop hook + the board ask for one session.
  const answers = [];
  for (let i = 0; i < 10; i += 1) answers.push(await flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, { timeoutMs: 2000 }));

  assert.equal(pool.ops.length, 1, 'ten identical reads inside the window are ONE pool op');
  assert.equal(pool.ops[0].op, 'readUsageLedgerCalls');
  assert.deepEqual(pool.ops[0].options, { timeoutMs: 2000 });
  for (const answer of answers) assert.equal(answer, answers[0], 'every caller gets the one answer');
  assert.deepEqual(flight.stats(), { misses: 1, joins: 0, reuses: 9, failures: 0, evictions: 0, size: 1 });
});

test('concurrent identical callers JOIN the in-flight op instead of starting a second one', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ops = [];
  const runReadPoolOp = async (op, payload) => { ops.push({ op, payload }); await gate; return { available: true, calls: [] }; };
  const payload = { dbPath: DB_PATH, ctmSessionId: SESSION, limit: 1 };

  const first = flight.readUsageLedgerCallsCoalesced(runReadPoolOp, payload, { timeoutMs: 2000 });
  const second = flight.readUsageLedgerCallsCoalesced(runReadPoolOp, payload, { timeoutMs: 2000 });
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(ops.length, 1, 'the second caller joins the first op');
  assert.equal(a, b);
  assert.equal(flight.stats().joins, 1);
});

test('a different page is a different key: cursor, limit, window, model and roles never collide', async () => {
  const base = { dbPath: DB_PATH, ctmSessionId: SESSION, limit: 500, scopeRoles: ['self'], fromTs: 1, toTs: 2 };
  const variants = [
    { ...base, beforeTs: 10, beforeKey: 'a' },
    { ...base, beforeTs: 10, beforeKey: 'b' },
    { ...base, beforeTs: 11, beforeKey: 'a' },
    { ...base, limit: 499 },
    { ...base, fromTs: 5 },
    { ...base, model: 'example-model-1' },
    { ...base, scopeRoles: ['self', 'worker'] },
    { ...base, leadOnly: true },
    { ...base, withFreshness: true },
    { ...base, dbPath: '/tmp/exampleville-ledger/other.db' },
    { ...base, ctmSessionId: 'ctm-example-lane-2' },
  ];
  const run = async () => ({ available: true, calls: [] });
  for (const payload of variants) {
    await flight.readUsageLedgerCallsCoalesced(run, payload, {});
  }
  assert.equal(flight.stats().misses, variants.length, 'every distinct request is its own op');
  assert.equal(flight.stats().reuses, 0);
  // Property ORDER is not identity: the same request written in another order reuses its answer
  // (variants[0]'s cursor, keys written back-to-front).
  const reordered = { beforeKey: 'a', beforeTs: 10, scopeRoles: ['self'], toTs: 2, fromTs: 1, limit: 500, ctmSessionId: SESSION, dbPath: DB_PATH };
  await flight.readUsageLedgerCallsCoalesced(run, reordered, {});
  assert.equal(flight.stats().reuses, 1);
  assert.equal(flight.flightKey('readUsageLedgerCalls', reordered, run), flight.flightKey('readUsageLedgerCalls', variants[0], run));
  // A different TRANSPORT is a different key: the window never crosses readers.
  await flight.readUsageLedgerCallsCoalesced(async () => ({ available: true, calls: [] }), variants[0], {});
  assert.equal(flight.stats().reuses, 1, 'another transport is read, not reused');
  assert.equal(flight.stats().misses, variants.length + 1);
});

test('an expired window re-reads; ttlMs 0 keeps single-flight and nothing else', async () => {
  let clock = 1000;
  const pool = poolOf();
  const payload = { dbPath: DB_PATH, ctmSessionId: SESSION, limit: 1 };
  const deps = { ttlMs: 1000, now: () => clock };

  await flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, {}, deps);
  clock = 1999;
  await flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, {}, deps);
  assert.equal(pool.ops.length, 1, 'inside the window: no second op');
  clock = 2000;
  await flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, {}, deps);
  assert.equal(pool.ops.length, 2, 'at/after the window the read is fresh');

  const noCache = poolOf();
  await flight.readUsageLedgerCallsCoalesced(noCache.runReadPoolOp, payload, {}, { ttlMs: 0 });
  await flight.readUsageLedgerCallsCoalesced(noCache.runReadPoolOp, payload, {}, { ttlMs: 0 });
  assert.equal(noCache.ops.length, 2, 'ttlMs 0 disables the window (single-flight only)');
});

test('a failed read rejects every caller in its window and is never swallowed or cached as success', async () => {
  const failure = Object.assign(new Error('read-pool request timed out: readUsageLedgerCalls'), { code: 'CTM_READ_POOL_TIMEOUT' });
  const pool = poolOf({ fail: failure });
  const payload = { dbPath: DB_PATH, ctmSessionId: SESSION, limit: 1 };

  await assert.rejects(() => flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, {}), (error) => error === failure);
  // Inside the error window: the same rejection, no second op stacked behind the one still occupying
  // the worker. The error object the pool produced is the one the caller sees.
  await assert.rejects(() => flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, payload, {}), (error) => error === failure);
  assert.equal(pool.ops.length, 1, 'the error window does not stack an identical retry');
  assert.equal(flight.stats().failures, 1);

  // Past the error window the read is retried — a transient failure never becomes a permanent one.
  const retry = poolOf({ page: { available: true, calls: [] } });
  const retryKey = { ...payload, dbPath: `${DB_PATH}#retry` };
  await assert.rejects(() => flight.readUsageLedgerCallsCoalesced(pool.runReadPoolOp, retryKey, {}, { errorTtlMs: 0 }));
  await flight.readUsageLedgerCallsCoalesced(retry.runReadPoolOp, retryKey, {}, { errorTtlMs: 0 });
  assert.equal(retry.ops.length, 1, 'past the error window the read is retried');
});

test('a synchronous throw from the pool, and a missing pool, are both handled (never a hang)', async () => {
  const sync = () => { throw new Error('pool down'); };
  await assert.rejects(() => flight.readUsageLedgerCallsCoalesced(sync, { dbPath: DB_PATH, ctmSessionId: SESSION }, {}), /pool down/);
  await assert.rejects(() => flight.readUsageLedgerCallsCoalesced(null, {}, {}), (error) => error.code === 'CTM_READ_POOL_INACTIVE');
  assert.equal(flight.stats().size, 1, 'only the reachable request is remembered');
});

test('the window map is bounded: it can never grow with every page ever read', async () => {
  const runReadPoolOp = async () => ({ available: true, calls: [] });
  for (let i = 0; i < flight.MAX_ENTRIES + 40; i += 1) {
    await flight.readUsageLedgerCallsCoalesced(runReadPoolOp, { dbPath: DB_PATH, ctmSessionId: `${SESSION}-${i}` }, {});
  }
  const stats = flight.stats();
  assert.equal(stats.size, flight.MAX_ENTRIES, 'the map holds at most MAX_ENTRIES entries');
  assert.equal(stats.evictions, 40);
});

// ── the production call sites ───────────────────────────────────────────────────────────────────

test('the Stop-hook park read asks ONE pool op for the same lane, however often it is asked', async () => {
  const pool = poolOf({ page: { available: true, calls: [{ cache_read: 312000, ts: 1700000002000 }] } });
  const deps = wiring.buildProgramParkDeps({
    dbModule: { getDbPath: () => DB_PATH },
    getSession: () => null,
    _statusLedgerVerdict: () => ({ status: 'idle' }),
    remoteSessionsApi: {},
  }, { runReadPoolOp: pool.runReadPoolOp });

  const first = await deps.lastParkedCacheRead(SESSION);
  const reads = [];
  for (let i = 0; i < 5; i += 1) reads.push(await deps.lastParkedCacheRead(SESSION));

  assert.deepEqual(first, { cacheRead: 312000, ts: 1700000002000 });
  for (const reading of reads) assert.deepEqual(reading, first);
  assert.equal(pool.ops.length, 1, 'six Stop-hook reads of one lane are ONE pool op');
  assert.equal(pool.ops[0].payload.limit, 1);
  assert.equal(pool.ops[0].options.timeoutMs, wiring.LEDGER_READ_TIMEOUT_MS);
});

test('the stop-compact sweep\'s ctxOf asks ONE pool op for one session across the pass', async () => {
  const pool = poolOf({ page: { available: true, calls: [{ cache_read: 210000, ts: 1700000000000 }], freshness: { behind: false } } });
  const deps = wiring.buildStopCompactDeps({
    dbModule: { getDbPath: () => DB_PATH },
    getSession: () => null,
    _statusLedgerVerdict: () => ({ status: 'idle' }),
    ownerHold: null,
    remoteSessionsApi: {},
  }, { runReadPoolOp: pool.runReadPoolOp });

  await deps.ctxOf(SESSION);
  await deps.ctxOf(SESSION);
  await deps.ctxOf(SESSION);

  assert.equal(pool.ops.length, 1, 'the sweep\'s repeated ctxOf for one session is ONE pool op');
  assert.equal(pool.ops[0].payload.limit, 64);
  assert.equal(pool.ops[0].payload.withFreshness, true);
});

test('the program-spend board page is one op per page and never a repeat of the same page', async () => {
  const pages = [
    { available: true, calls: [{ ts: 5, cost_micros: 10 }], next: { before_ts: 5, before_key: 'k1' } },
    { available: true, calls: [{ ts: 4, cost_micros: 20 }] },
  ];
  let index = 0;
  const ops = [];
  const runReadPoolOp = async (op, payload, options) => { ops.push({ op, payload, options }); return pages[Math.min(index++, pages.length - 1)]; };

  const args = { dbPath: DB_PATH, ctmSessionId: SESSION, sinceMs: 1, nowMs: 100, timeoutMs: 4000 };
  const first = await spend.readSessionSpend(runReadPoolOp, args);
  assert.equal(ops.length, 2, 'two pages, two ops');
  assert.equal(first.calls, 2);
  assert.equal(first.newest_ts, 5);
  assert.deepEqual(ops[0].payload.scopeRoles, ['self']);
  assert.equal(ops[0].options.timeoutMs, 4000);
  // The reader's own page request is stable: the same exhausted page set cannot re-ask page 2.
  const before = ops.length;
  await spend.readSessionSpend(runReadPoolOp, args);
  assert.equal(ops.length, before, 'the identical re-read is served from the window');
});

test('a caller reads a fresh page when it asks with a different cursor (the window is per page)', async () => {
  const ops = [];
  const runReadPoolOp = async (op, payload) => { ops.push(payload); return { available: true, calls: [] }; };
  const args = { dbPath: DB_PATH, ctmSessionId: SESSION, sinceMs: 1, nowMs: 100, timeoutMs: 4000 };
  await spend.readSessionSpend(runReadPoolOp, args);
  await spend.readSessionSpend(runReadPoolOp, { ...args, sinceMs: 2 });
  assert.equal(ops.length, 2, 'a different window is a different request and is read, not reused');
  assert.notEqual(flight.flightKey('readUsageLedgerCalls', ops[0]), flight.flightKey('readUsageLedgerCalls', ops[1]));
});
