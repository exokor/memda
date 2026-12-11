'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDeadlineRegistry } = require('../lib/kernel');

function fakeClock(start = 0) {
  const state = { t: start };
  return { state, now: () => state.t, advance: (ms) => { state.t += ms; } };
}

test('deadline-registry: 7-minute deadline scenario advances via manual tick, fires once', () => {
  const clock = fakeClock();
  const registry = createDeadlineRegistry({ clock: clock.now });
  let fired = 0;
  registry.arm({ key: 'a', afterMs: 7 * 60 * 1000, onFire: () => { fired++; } });
  clock.advance(7 * 60 * 1000 - 1);
  registry.tick(clock.now());
  assert.equal(fired, 0, 'not yet due');
  clock.advance(1);
  registry.tick(clock.now());
  assert.equal(fired, 1);
  clock.advance(10_000);
  registry.tick(clock.now());
  assert.equal(fired, 1, 'fires exactly once, not repeatedly');
});

test('deadline-registry: arm/disarm/rearm', () => {
  const clock = fakeClock();
  const registry = createDeadlineRegistry({ clock: clock.now });
  let fired = [];
  registry.arm({ key: 'x', afterMs: 100, onFire: () => fired.push('first') });
  assert.deepEqual(registry.armed().map((r) => r.key), ['x']);
  assert.equal(registry.disarm('x'), true);
  assert.equal(registry.disarm('x'), false, 'already gone');
  clock.advance(200);
  registry.tick(clock.now());
  assert.deepEqual(fired, [], 'disarmed key never fires');

  // re-arming an existing key replaces it
  registry.arm({ key: 'y', afterMs: 100, onFire: () => fired.push('stale') });
  registry.arm({ key: 'y', afterMs: 500, onFire: () => fired.push('fresh'), rearm: true });
  clock.advance(200);
  registry.tick(clock.now());
  assert.deepEqual(fired, [], 'replaced deadline pushed the due time out');
  clock.advance(400);
  registry.tick(clock.now());
  assert.deepEqual(fired, ['fresh']);
});

test('deadline-registry: onFire throw is reported, not propagated, and does not block other deadlines', () => {
  const clock = fakeClock();
  const reported = [];
  const registry = createDeadlineRegistry({
    clock: clock.now,
    errorSink: { report: (scope, err) => reported.push({ scope, message: err.message }) },
  });
  let secondFired = false;
  registry.arm({ key: 'bad', afterMs: 10, onFire: () => { throw new Error('boom'); } });
  registry.arm({ key: 'good', afterMs: 10, onFire: () => { secondFired = true; } });
  clock.advance(10);
  assert.doesNotThrow(() => registry.tick(clock.now()));
  assert.equal(secondFired, true);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].message, 'boom');
});

test('deadline-registry: disarm-during-fire is safe (does not resurrect or double-fire)', () => {
  const clock = fakeClock();
  const registry = createDeadlineRegistry({ clock: clock.now });
  let bFired = 0;
  registry.arm({
    key: 'a',
    afterMs: 10,
    onFire: () => { registry.disarm('b'); },
  });
  registry.arm({ key: 'b', afterMs: 10, onFire: () => { bFired++; } });
  clock.advance(10);
  registry.tick(clock.now());
  assert.equal(bFired, 0, 'b was disarmed by a\'s onFire before b could fire in the same sweep');
});

test('deadline-registry: re-arm-during-fire (rescheduling self or another key mid-sweep) is honored', () => {
  const clock = fakeClock();
  const registry = createDeadlineRegistry({ clock: clock.now });
  const events = [];
  registry.arm({
    key: 'a',
    afterMs: 10,
    onFire: () => {
      events.push('a');
      registry.arm({ key: 'b', afterMs: 1000, onFire: () => events.push('b-late'), rearm: true });
    },
  });
  registry.arm({ key: 'b', afterMs: 10, onFire: () => events.push('b-orig') });
  clock.advance(10);
  registry.tick(clock.now());
  assert.deepEqual(events, ['a'], 'b was rearmed to a later time before its own original firing was reached');
  clock.advance(1000);
  registry.tick(clock.now());
  assert.deepEqual(events, ['a', 'b-late']);
});

test('deadline-registry: load test — 5,000 arms fire exactly once in order (CPU timing is diagnostic)', (t) => {
  const clock = fakeClock();
  const registry = createDeadlineRegistry({ clock: clock.now });
  const fireOrder = [];
  const N = 5000;
  for (let i = 0; i < N; i++) {
    registry.arm({ key: `k${i}`, afterMs: (i % 50) + 1, onFire: () => fireOrder.push(i) });
  }
  const cpuNow = typeof process.threadCpuUsage === 'function'
    ? process.threadCpuUsage.bind(process) : process.cpuUsage.bind(process);
  const startedAt = process.hrtime.bigint();
  const cpuStartedAt = cpuNow();
  clock.advance(1000);
  registry.tick(clock.now());
  const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const cpuElapsed = cpuNow(cpuStartedAt);
  const cpuMs = (cpuElapsed.user + cpuElapsed.system) / 1000;
  t.diagnostic(`deadline-registry tick timing: wall=${wallMs.toFixed(1)}ms cpu=${cpuMs.toFixed(1)}ms`);
  assert.equal(fireOrder.length, N, 'every arm fired exactly once');
  assert.equal(registry.size, 0, 'nothing left armed');
  // due-order (ascending afterMs) must be respected: within each afterMs bucket the relative
  // fire order should be non-decreasing in dueAt.
  let lastDue = -1;
  for (const i of fireOrder) {
    const due = (i % 50) + 1;
    assert.ok(due >= lastDue, 'fired in non-decreasing dueAt order');
    lastDue = due;
  }
  // CPU/wall time is diagnostic only: correctness (every arm fired exactly once, in
  // non-decreasing dueAt order) is asserted above; timing does not gate pass/fail.
  console.log(`[perf-diagnostic] deadline-registry tick CPU=${cpuMs.toFixed(1)}ms wall=${wallMs.toFixed(1)}ms`);
});

test('deadline-registry: start()/stop() use an unref()-able injected schedule and clear it on stop', () => {
  const clock = fakeClock();
  let scheduledCb = null;
  let cleared = 0;
  let unrefed = false;
  const fakeHandle = { unref: () => { unrefed = true; } };
  const registry = createDeadlineRegistry({
    clock: clock.now,
    tickMs: 50,
    schedule: (cb) => { scheduledCb = cb; return fakeHandle; },
    clear: () => { cleared++; },
  });
  registry.start();
  assert.equal(registry.running, true);
  assert.equal(typeof scheduledCb, 'function');
  assert.equal(unrefed, true, 'interval handle must be unref()\'d');
  let fired = 0;
  registry.arm({ key: 'a', afterMs: 0, onFire: () => fired++ });
  scheduledCb();
  assert.equal(fired, 1);
  registry.stop();
  assert.equal(registry.running, false);
  assert.equal(cleared, 1);
});

test('deadline-registry: throws on missing key/onFire', () => {
  const registry = createDeadlineRegistry();
  assert.throws(() => registry.arm({ afterMs: 10, onFire: () => {} }));
  assert.throws(() => registry.arm({ key: 'a', afterMs: 10 }));
});
