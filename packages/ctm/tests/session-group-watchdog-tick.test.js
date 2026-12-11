'use strict';

// @test-inputs: ../lib/program/watchdog.js ../lib/program/watchdog-wiring.js ../lib/session-group-sync.js ../lib/program/peer-transport.js

// The session-group replicator rides the
// watchdog's EXISTING 60 s tick — the same tick that already drives the pool reconciler — so the
// replicator owns no timer of its own.
//
// Tier: unit. The watchdog is driven through its real entry point (`createWatchdog(...).tickOnce()`)
// over an in-memory SQLite handle with the real program store, exactly tests/program-watchdog.test.js's
// shape; the replicator is a fake with a counter. No port, no child process, no process.env write, no
// in-tree file, no real pool member — and no require of a production transport, so a unit process can
// never dial anything.
//
// What is pinned here:
//   * the tick calls `groupSync.tick()` exactly ONCE per tick, and reports its answer as `summary.groups`
//   * a THUNK dep (the production wiring's shape) is resolved per tick, not at construction
//   * a `tick()` that THROWS never escapes the tick: the summary keeps its shape (`groups: null`) and
//     the failure is REPORTED under the watchdog's own prefix
//   * an unwired process keeps the older summary byte for byte (no `groups` key at all)

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createWatchdog } = require('../lib/program/watchdog');
const { createProgramStore } = require('../lib/storage/program-store');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = Date.parse('2026-11-17T12:00:00.000Z');

/** The watchdog over an empty in-memory program store, with whatever extra deps a case needs. */
function makeWatchdog(extra = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const alerts = [];
  const watchdog = createWatchdog({
    db,
    store: (op, args) => store.mutate(op, args),
    router: { onWatchdogAlert: (alert) => alerts.push(alert) },
    now: () => T0,
    ...extra,
  });
  return { watchdog, alerts };
}

/** Run `fn` with console.error captured; returns the flattened argument lists. */
async function captureConsoleError(fn) {
  const real = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    return await fn(logged);
  } finally {
    console.error = real;
  }
}

test('the tick calls groupSync.tick() exactly once per tick and reports its summary as `groups`', async () => {
  let calls = 0;
  let seenNow = null;
  const answer = {
    enabled: true, members: 2, same: 1, pulled: 0, pushed: 1, unreachable: 0, failures: [], purged: { groups: 0, members: 0 },
  };
  const { watchdog } = makeWatchdog({
    groupSync: { tick: async () => { calls += 1; seenNow = T0; return answer; } },
  });

  const first = await watchdog.tickOnce();
  assert.equal(calls, 1, 'one tick() per tick');
  assert.deepEqual(first.groups, answer, 'the replicator\'s own summary is reported verbatim');

  const second = await watchdog.tickOnce();
  assert.equal(calls, 2, 'the next tick calls it again');
  assert.deepEqual(second.groups, answer);
  assert.equal(seenNow, T0, 'the dep is called on the tick, not at construction');

  // The older keys are untouched by the new participant.
  assert.deepEqual(Object.keys(second).sort(), ['alerts', 'batches', 'groups', 'lanes', 'programs']);
});

test('a THUNK dep (the production wiring\'s shape) is resolved at TICK time, not at construction', async () => {
  let resolved = 0;
  let calls = 0;
  const sync = { tick: async () => { calls += 1; return { enabled: true, members: 1 }; } };
  // server/init/13.js configures the process singleton, so the real wiring hands the core a thunk;
  // a wiring-time resolve would make the dep depend on boot order for no gain.
  const { watchdog } = makeWatchdog({ groupSync: () => { resolved += 1; return sync; } });

  const summary = await watchdog.tickOnce();
  assert.equal(resolved, 1, 'the thunk was resolved by the tick');
  assert.equal(calls, 1);
  assert.deepEqual(summary.groups, { enabled: true, members: 1 });

  // A thunk that answers null is "this CTM never wired a pool" — the tick must treat it as unwired
  // rather than calling into nothing.
  const { watchdog: unwired } = makeWatchdog({ groupSync: () => null });
  const empty = await unwired.tickOnce();
  assert.equal(Object.prototype.hasOwnProperty.call(empty, 'groups'), false, 'null = no replicator = no key');
});

test('a throwing tick() never escapes the tick — the summary keeps its shape and the failure is reported', async () => {
  const { watchdog } = makeWatchdog({
    groupSync: { tick: async () => { throw new Error('pool exploded'); } },
  });

  await captureConsoleError(async (logged) => {
    const summary = await watchdog.tickOnce();
    assert.equal(summary.groups, null, 'REPORT: the summary keeps its shape');
    assert.equal(summary.programs, 0);
    assert.equal(summary.lanes, 0);
    assert.equal(summary.alerts, 0);
    assert.equal(summary.batches, 0);
    const reported = logged.filter((args) => String(args[0]).startsWith('[program-watchdog] session-group tick failed:'));
    assert.equal(reported.length, 1, `exactly one report, got ${JSON.stringify(logged)}`);
    assert.equal(reported[0][1], 'pool exploded');
  });

  // A NON-Error throw (a bare string) is reported too — the same shape as the reconciler's branch.
  const { watchdog: bare } = makeWatchdog({ groupSync: { tick: async () => { throw 'nope'; } } });
  await captureConsoleError(async (logged) => {
    const summary = await bare.tickOnce();
    assert.equal(summary.groups, null);
    const reported = logged.filter((args) => String(args[0]).startsWith('[program-watchdog] session-group tick failed:'));
    assert.equal(reported.length, 1, `exactly one report, got ${JSON.stringify(logged)}`);
    assert.equal(reported[0][1], 'nope');
  });
});

test('an unwired process keeps the earlier summary byte for byte, and a dep with no tick() is ignored', async () => {
  const { watchdog } = makeWatchdog();
  assert.deepEqual(await watchdog.tickOnce(), { programs: 0, lanes: 0, alerts: 0, batches: 0 });

  // A dep that is not a replicator (no `tick`) must not be called and must not add a key.
  let called = false;
  const { watchdog: odd } = makeWatchdog({ groupSync: { pushRows: async () => { called = true; } } });
  const summary = await odd.tickOnce();
  assert.equal(called, false);
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'groups'), false);
});

test('the replicator runs beside the reconciler on the SAME tick — both are awaited, in that order', async () => {
  const order = [];
  const { watchdog } = makeWatchdog({
    reconcile: async () => { order.push('reconcile'); return { sent: 0 }; },
    groupSync: { tick: async () => { order.push('groups'); return { members: 0 }; } },
  });

  const summary = await watchdog.tickOnce();
  assert.deepEqual(order, ['reconcile', 'groups'], 'the reconciler first, then the replicator');
  assert.deepEqual(summary.reconcile, { sent: 0 });
  assert.deepEqual(summary.groups, { members: 0 });
});
