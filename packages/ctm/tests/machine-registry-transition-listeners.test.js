'use strict';

// The registry's
// HEALTH-TRANSITION LISTENERS — the push side of a verdict change.
//
// The bug: a transition written by the probe sweep only bumped the snapshot revision
// (lib/machine-registry/parts/01-probe-agent.js's walk), so a browser that had drawn "box-a: unknown"
// kept box-a's sessions parked as "remote-mirror" rows until some UNRELATED trigger re-broadcast the
// session list. The listener set is emitted at EVERY place a ledger row is written (the probe walk,
// `noteLinkHello`, and — through the emitter injected into it — lib/machine-planned-restart.js's three
// sites), and lib/remote-machine-catalog.js subscribes once so a transition re-broadcasts the list.
//
// A sweep flipping unknown -> reachable calls each listener ONCE with
// `{instanceId, from, to, cause:'probe', at}`.
// A sweep with no transition calls no listener.
// The catalog subscription calls its injected onChange (broadcast) once per transition.
// A listener that throws is REPORTed, and the sweep and the other listeners carry on.
//
// No wall clock and no real sleep anywhere (tools/test-timing-lint.js TM-2): the sweep clock and the
// hold's grace timer are injected, and the catalog's 250 ms coalescing fan-out is driven by
// node:test's mock timers (`t.mock.timers.enable/tick/reset`), never a real timer.
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-registry/parts/01-probe-agent.js ../lib/machine-planned-restart.js ../lib/remote-machine-catalog.js ../lib/remote-machine-catalog/

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../lib/machine-registry');
const plannedRestart = require('../lib/machine-planned-restart');
const catalog = require('../lib/remote-machine-catalog');

const BOX = 'box-1';
const BOX_URL = 'http://box-1:3556';
const T0 = 1_794_491_679_600;
const MANIFEST_PATH = '/api/sync/manifest';

/** In-memory stand-in for db.js's machine owner functions (writes go through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    upsertMachineRow(row) {
      rows.set(row.instanceId, { ...row });
      return 1;
    },
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: BOX, displayName: 'box', url: BOX_URL, memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/** A manifest probe that answers for one box and 404s everything else (no news, no verdict).*/
function probeFetch(spec = {}) {
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    if (pathname === MANIFEST_PATH && !spec.down) {
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function sweepDeps(overrides = {}) {
  return {
    db: overrides.db || createFakeDb([machineRow({ health: 'unknown', lastSeenAt: 0 })]),
    now: () => T0,
    lastResumeAt: () => 0,
    healthTransitions: { append: () => {} },
    awayPathProxyExists: false, // never touch the real away-path proxy file
    ...overrides,
  };
}

/** A listener that records every event it is handed. */
function recorder() {
  const events = [];
  const listener = (event) => { events.push(event); };
  listener.events = events;
  return listener;
}

test.afterEach(() => {
  catalog._resetForTests();
  plannedRestart._resetPlannedRestartsForTests();
  registry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// — the sweep emits on a real verdict change, and only then
// ---------------------------------------------------------------------------------------------

test('a sweep flipping unknown -> reachable calls each listener once with the full event', async () => {
  const db = createFakeDb([machineRow({ health: 'unknown', lastSeenAt: 0 })]);
  const first = recorder();
  const second = recorder();
  const offFirst = registry.onHealthTransition(first);
  const offSecond = registry.onHealthTransition(second);

  const result = await registry.probeMachinesOnce({ fetchImpl: probeFetch() }, sweepDeps({ db }));

  assert.equal(result.ok, true);
  assert.equal(result.reachable, 1, 'precondition: the sweep really flipped the machine');
  assert.deepEqual(first.events, [{ instanceId: BOX, from: 'unknown', to: 'reachable', cause: 'probe', at: T0 }]);
  assert.deepEqual(second.events, first.events, 'EVERY listener is called, not just the first');
  offFirst();
  offSecond();
});

test('the unsubscribe function stops the listener at once', async () => {
  const db = createFakeDb([machineRow({ health: 'unknown', lastSeenAt: 0 })]);
  const listener = recorder();
  const off = registry.onHealthTransition(listener);
  assert.equal(typeof off, 'function');
  off();
  off(); // idempotent: a double unsubscribe is not a fault

  await registry.probeMachinesOnce({ fetchImpl: probeFetch() }, sweepDeps({ db }));
  assert.deepEqual(listener.events, []);
});

test('a sweep with no transition calls no listener (a sample is not a verdict)', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 - 1_000 })]);
  const listener = recorder();
  const off = registry.onHealthTransition(listener);

  const result = await registry.probeMachinesOnce({ fetchImpl: probeFetch() }, sweepDeps({ db }));

  assert.equal(result.reachable, 1);
  assert.equal(db.rows.get(BOX).lastSeenAt, T0, 'the observation landed (the sample write happened)');
  assert.deepEqual(listener.events, [], 'but no verdict moved, so nothing is broadcast');
  off();
});

test('a non-function listener is refused, not thrown at (an absent optional sink)', () => {
  const off = registry.onHealthTransition(null);
  assert.equal(typeof off, 'function');
  off();
});

// ---------------------------------------------------------------------------------------------
// — a listener fault is reported, never allowed to stop the sweep or its peers
// ---------------------------------------------------------------------------------------------

test('a throwing listener is REPORTed and the remaining listeners still run', async () => {
  const db = createFakeDb([machineRow({ health: 'unknown', lastSeenAt: 0 })]);
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (line) => { warnings.push(String(line)); };
  const after = recorder();
  const offThrow = registry.onHealthTransition(() => { throw new Error('listener exploded'); });
  const offAfter = registry.onHealthTransition(after);

  let result;
  try {
    result = await registry.probeMachinesOnce({ fetchImpl: probeFetch() }, sweepDeps({ db }));
  } finally {
    console.warn = realWarn;
    offThrow();
    offAfter();
  }

  assert.equal(result.ok, true, 'the sweep completed: a broadcast fault is not a probe fault');
  assert.equal(result.reachable, 1);
  assert.equal(db.rows.get(BOX).health, 'reachable', 'and the verdict it wrote stands');
  assert.deepEqual(after.events.map((event) => [event.from, event.to, event.cause]), [['unknown', 'reachable', 'probe']],
    'a faulting listener never robs the listeners behind it');
  assert.equal(warnings.filter((line) => /health-transition-listener/.test(line)).length, 1,
    `exactly one report through the registry's error sink: ${JSON.stringify(warnings)}`);
  assert.match(warnings.join('\n'), /\[error-sink:machine-registry\] health-transition-listener: listener exploded/);
});

// ---------------------------------------------------------------------------------------------
// — every OTHER ledger-row site emits too
// ---------------------------------------------------------------------------------------------

test('the planned-restart hold emits its own rows — start, expiry and the hello that ends it', async () => {
  const db = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const timers = [];
  const deps = sweepDeps({ db, setTimeoutFn: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; }, clearTimeoutFn: () => {} });
  const listener = recorder();
  const off = registry.onHealthTransition(listener);

  await registry.notePlannedRestart(BOX, { source: 'frame' }, deps);
  assert.deepEqual(listener.events.map((event) => [event.from, event.to, event.cause]),
    [['reachable', 'restarting', 'planned-restart']]);

  // Its own timer: the grace elapses with no sweep at all.
  assert.equal(timers.length, 1, 'one hold, one grace timer');
  await timers[0].fn();
  assert.deepEqual(listener.events.map((event) => [event.from, event.to, event.cause]),
    [['reachable', 'restarting', 'planned-restart'], ['restarting', 'unknown', 'grace-expired']]);

  // …and the box's `hello` on the link: its end path.
  await registry.notePlannedRestart(BOX, { source: 'frame' }, deps);
  await registry.notePlannedRestartEnded(BOX, {}, deps);
  assert.deepEqual(listener.events.map((event) => [event.from, event.to, event.cause]), [
    ['reachable', 'restarting', 'planned-restart'],
    ['restarting', 'unknown', 'grace-expired'],
    ['unknown', 'restarting', 'planned-restart'],
    ['restarting', 'reachable', 'link-hello'],
  ], 'each ledger row is broadcast exactly once, in write order');
  assert.equal(listener.events.every((event) => event.instanceId === BOX && event.at === T0), true);
  off();
});

// ---------------------------------------------------------------------------------------------
// — the catalog subscribes once and re-broadcasts the session list
// ---------------------------------------------------------------------------------------------

test('the catalog subscription calls its injected onChange once per transition', (t) => {
  // The fan-out is COALESCED into one 250 ms timer, so it is never synchronous. Drive that
  // timer deterministically with node:test's mock timers — no real sleep (tools/test-timing-lint.js TM-2).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const listeners = [];
    const unsubscribed = [];
    const fakeRegistry = {
      listMachines: () => ({ machines: [] }),
      registryRevision: () => 0,
      onHealthTransition: (listener) => { listeners.push(listener); return () => { unsubscribed.push(listener); }; },
    };
    const broadcasts = [];
    catalog.configure({ registry: fakeRegistry });
    catalog.configureProduction({ onChange: () => { broadcasts.push(1); } });

    catalog.hasEnabledMachines({}); // the first call wires the subscription
    assert.equal(listeners.length, 1, 'ONE subscription, however many catalog calls follow');
    catalog.hasEnabledMachines({});
    catalog.catalogPendingCount({});
    assert.equal(listeners.length, 1, 'a hot path must not re-subscribe');

    listeners[0]();
    listeners[0]();
    assert.equal(broadcasts.length, 0, 'the fan-out is deferred until its 250 ms window elapses');
    t.mock.timers.tick(250);
    assert.equal(broadcasts.length, 1, 'two transitions inside one window coalesce to ONE broadcast');
    listeners[0]();
    t.mock.timers.tick(250);
    assert.equal(broadcasts.length, 2, 'one broadcast per transition');

    catalog._resetForTests();
    assert.deepEqual(unsubscribed, [listeners[0]], 'a reset harness drops the subscription it made');
  } finally {
    t.mock.timers.reset();
  }
});

test('with the REAL registry wired, a `noteLinkHello` transition re-broadcasts the list', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const db = createFakeDb([machineRow({ health: 'unknown', lastSeenAt: 0 })]);
    const broadcasts = [];
    catalog.configure({ db });
    catalog.configureProduction({ onChange: () => { broadcasts.push(1); } });

    catalog.hasEnabledMachines({}); // wires the subscription against the real registry

    await registry.noteLinkHello(BOX, {}, { db, now: () => T0 });
    assert.equal(broadcasts.length, 0, 'the transition only arms the coalescing timer');
    t.mock.timers.tick(250);
    assert.equal(broadcasts.length, 1, 'the box saying hello is news the session list must carry');

    await registry.noteLinkHello(BOX, {}, { db, now: () => T0 });
    t.mock.timers.tick(250);
    assert.equal(broadcasts.length, 1, 'a repeat hello moves lastSeenAt only — no second broadcast');

    catalog._resetForTests();
    await registry.noteLinkHello('box-2', {}, { db, now: () => T0 });
    t.mock.timers.tick(250);
    assert.equal(broadcasts.length, 1, 'after the reset nothing is subscribed any more');
  } finally {
    t.mock.timers.reset();
  }
});
