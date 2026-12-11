'use strict';

// Pure control-flow tests for
// public/js/core/sweep-registry.js — no DOM/browser required (register/unregister/inventory,
// pin/unpin, throwing-observer isolation, and the abuse test).

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSweepRegistry } = require('../public/js/core/sweep-registry');

function fakeClock() {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms) => { now += ms; return now; },
  };
}

function manualScheduler() {
  const scheduled = [];
  return {
    scheduleTick: (fn) => { const handle = { fn, cancelled: false }; scheduled.push(handle); return handle; },
    clearScheduledTick: (handle) => { handle.cancelled = true; },
    fireAll: () => { for (const handle of scheduled) if (!handle.cancelled) handle.fn(); },
    activeCount: () => scheduled.filter(h => !h.cancelled).length,
  };
}

test('register does NOT auto-start the shared tick (lazy-start is preserved); ensureTick() starts it, and an observer returning keepRunning:false unpins and stops the tick when nothing else pins', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  let calls = 0;
  registry.register('one-shot', { run: () => { calls += 1; return { keepRunning: false }; } });
  assert.equal(registry.isTicking(), false, 'registering alone must not start the shared tick');

  registry.ensureTick();
  assert.equal(registry.isTicking(), true);

  registry.runTick();
  assert.equal(calls, 1);
  assert.equal(registry.isTicking(), false, 'no observer pinned -> tick stops');
});

test('an observer that never returns keepRunning:false keeps the tick alive indefinitely', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  registry.register('forever', { run: () => ({ keepRunning: true }) });
  registry.ensureTick();
  for (let i = 0; i < 5; i += 1) {
    clock.advance(1000);
    registry.runTick();
  }
  assert.equal(registry.isTicking(), true);
});

test('an observer that omits keepRunning defaults to pinned (fail-safe-on)', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  registry.register('silent', { run: () => {} });
  registry.ensureTick();
  registry.runTick();
  assert.equal(registry.isTicking(), true);
});

test('an unpinned observer does not rerun just because another observer keeps the tick alive', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });
  let dormantCalls = 0;
  let activeCalls = 0;
  registry.register('dormant', { run: () => { dormantCalls += 1; return { keepRunning: false }; } });
  registry.register('active', { run: () => { activeCalls += 1; return { keepRunning: true }; } });
  registry.ensureTick();
  registry.runTick();
  clock.advance(1000);
  registry.runTick();
  assert.equal(dormantCalls, 1);
  assert.equal(activeCalls, 2);
  registry.ensureTick();
  registry.runTick();
  assert.equal(dormantCalls, 2, 'a new event explicitly re-pins dormant observers');
});

test('everyMs throttles an observer to its own cadence within the shared 1s tick', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  let calls = 0;
  registry.register('throttled', { everyMs: 5000, run: () => { calls += 1; return { keepRunning: true }; } });

  registry.runTick(); // t=1_000_000, first run always fires
  assert.equal(calls, 1);
  clock.advance(1000);
  registry.runTick(); // 1s later, still inside the 5s window
  assert.equal(calls, 1);
  clock.advance(4000);
  registry.runTick(); // 5s since last run -> fires again
  assert.equal(calls, 2);
});

test('a throwing observer is reported via onObserverError and unregistered, never kills the tick', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const errors = [];
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onObserverError: (name, error) => errors.push({ name, message: error.message }),
  });

  let survivorCalls = 0;
  registry.register('broken', { run: () => { throw new Error('boom'); } });
  registry.register('survivor', { run: () => { survivorCalls += 1; return { keepRunning: true }; } });
  registry.ensureTick();

  registry.runTick();
  assert.deepEqual(errors, [{ name: 'broken', message: 'boom' }]);
  assert.equal(survivorCalls, 1);
  assert.equal(registry.inventory().some(o => o.name === 'broken'), false);
  assert.equal(registry.inventory().some(o => o.name === 'survivor'), true);
  assert.equal(registry.isTicking(), true, 'the surviving observer keeps the tick alive');
});

test('a diag reporter that itself throws cannot take the tick down either', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onObserverError: () => { throw new Error('diag reporter is also broken'); },
  });

  let survivorCalls = 0;
  registry.register('broken', { run: () => { throw new Error('boom'); } });
  registry.register('survivor', { run: () => { survivorCalls += 1; return { keepRunning: true }; } });

  assert.doesNotThrow(() => registry.runTick());
  assert.equal(survivorCalls, 1);
});

test('until() auto-unregisters a one-shot observer after it fires true', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  let done = false;
  registry.register('expiring', {
    run: () => ({ keepRunning: true }),
    until: () => done,
  });
  registry.runTick();
  assert.equal(registry.inventory().some(o => o.name === 'expiring'), true);

  done = true;
  registry.runTick();
  assert.equal(registry.inventory().some(o => o.name === 'expiring'), false);
});

test('unregister removes an observer immediately regardless of pin state', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  registry.register('a', { run: () => ({ keepRunning: true }) });
  registry.unregister('a');
  assert.equal(registry.inventory().length, 0);
});

test('inventory() reports name/everyMs/sessionScoped/pinned for every registered observer', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  registry.register('scoped', { everyMs: 2000, sessionScoped: true, run: () => ({ keepRunning: true }) });
  const [entry] = registry.inventory();
  assert.equal(entry.name, 'scoped');
  assert.equal(entry.everyMs, 2000);
  assert.equal(entry.sessionScoped, true);
  assert.equal(entry.pinned, true);
});

test('register() validates name and run', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const registry = createSweepRegistry({ clock: clock.now, scheduleTick: scheduler.scheduleTick, clearScheduledTick: scheduler.clearScheduledTick });

  assert.throws(() => registry.register('', { run: () => {} }), TypeError);
  assert.throws(() => registry.register('x', {}), TypeError);
});

// A hidden document runs no observer at all, and the first tick after
// the page becomes visible reports one row per executed observer with perf-clock bounds.

test('a hidden document runs no observer and does NOT stop the shared timer', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const ticks = [];
  let hidden = true;
  let calls = 0;
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    isDocumentHidden: () => hidden,
    onTick: (payload) => ticks.push(payload),
  });

  registry.register('one-shot', { run: () => { calls += 1; return { keepRunning: false }; } });
  registry.ensureTick();

  registry.runTick();
  assert.equal(calls, 0, 'no observer may run while the document is hidden');
  assert.equal(ticks.length, 0, 'a skipped tick must not emit onTick at all');
  assert.equal(registry.isTicking(), true, 'the timer must survive a hidden tick');
  assert.equal(registry.inventory()[0].pinned, true, 'observers stay pinned while hidden');

  hidden = false;
  registry.runTick({ firstAfterVisible: true });
  assert.equal(calls, 1);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].firstAfterVisible, true);
  assert.deepEqual(ticks[0].observers.map((o) => o.name), ['one-shot']);
  assert.equal(typeof ticks[0].observers[0].ms, 'number');
  assert.equal(ticks[0].observers[0].keepRunning, false);
  assert.ok(ticks[0].startedAtPerf <= ticks[0].endedAtPerf, 'startedAtPerf must not exceed endedAtPerf');
  assert.ok(ticks[0].tickMs >= 0);
});

test('onTick reports one entry per EXECUTED observer, and a throwing observer appears with keepRunning:false', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const ticks = [];
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onObserverError: () => {},
    onTick: (payload) => ticks.push(payload),
  });

  registry.register('healthy', { run: () => ({ keepRunning: true }) });
  registry.register('broken', { run: () => { throw new Error('boom'); } });
  registry.ensureTick();

  registry.runTick({ firstAfterVisible: true });
  assert.equal(ticks.length, 1);
  assert.deepEqual(ticks[0].observers.map((o) => o.name), ['healthy', 'broken']);
  const broken = ticks[0].observers.find((o) => o.name === 'broken');
  assert.equal(broken.keepRunning, false);
  assert.equal(typeof broken.ms, 'number', 'a throwing observer still carries its measured ms');
  assert.equal(registry.inventory().some((o) => o.name === 'broken'), false, 'the throwing observer is still unregistered');
});

test('an onTick consumer that throws cannot take the shared tick down', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  let calls = 0;
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onTick: () => { throw new Error('wake reporter is broken'); },
  });

  registry.register('survivor', { run: () => { calls += 1; return { keepRunning: true }; } });
  assert.doesNotThrow(() => registry.runTick());
  assert.equal(calls, 1);
});

test('the interval-scheduled tick still calls runTick() with no arguments (firstAfterVisible false)', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const ticks = [];
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onTick: (payload) => ticks.push(payload),
  });

  registry.register('forever', { run: () => ({ keepRunning: true }) });
  registry.ensureTick();
  scheduler.fireAll();
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].firstAfterVisible, false);
});

// Abuse test: 50 observers registered, at least one of them throwing on every
// call, must all execute once per tick and the throwing one must
// be isolated (unregistered after its first throw) without breaking any of the other 49.
test('abuse: all 50 observers execute once and the throwing one is isolated', () => {
  const clock = fakeClock();
  const scheduler = manualScheduler();
  const errors = [];
  const registry = createSweepRegistry({
    clock: clock.now,
    scheduleTick: scheduler.scheduleTick,
    clearScheduledTick: scheduler.clearScheduledTick,
    onObserverError: (name, error) => errors.push(name),
  });

  const callCounts = new Map();
  for (let i = 0; i < 49; i += 1) {
    const name = `observer-${i}`;
    callCounts.set(name, 0);
    registry.register(name, {
      run: () => { callCounts.set(name, callCounts.get(name) + 1); return { keepRunning: true }; },
    });
  }
  registry.register('the-throwing-one', { run: () => { throw new Error('always throws'); } });

  registry.runTick();
  assert.deepEqual(errors, ['the-throwing-one']);
  for (const name of callCounts.keys()) {
    assert.equal(callCounts.get(name), 1, `${name} should have run exactly once`);
  }
  assert.equal(registry.inventory().length, 49, 'the throwing observer is gone; the other 49 survive');

  // A second tick proves the 49 survivors keep ticking normally with the broken one gone.
  clock.advance(1000);
  registry.runTick();
  for (const name of callCounts.keys()) {
    assert.equal(callCounts.get(name), 2);
  }
});
