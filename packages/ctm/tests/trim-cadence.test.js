'use strict';

// The trim cadence — pure unit tests over lib/trim-cadence.js
// with a fake clock. The cadence replaces the pressure timer's fixed 30 s
// _lastPressureWorkerRetireAt stamp: two callers inside one interval produce one
// trim, a non-reclaiming trim doubles the interval up to a 900 s cap, a reclaiming
// trim (or relief held one interval) resets it to 30 s.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTrimCadence } = require('../lib/trim-cadence');

function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => { now += ms; return now; },
    set: (ms) => { now = ms; return now; },
  };
}

test('two shouldRun() calls within 30 s produce exactly one run', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  const first = cadence.shouldRun();
  assert.equal(first.run, true, 'a cold cadence runs');
  assert.equal(first.intervalMs, 30_000);
  const second = cadence.shouldRun();
  assert.equal(second.run, false, 'a second call inside the interval is skipped');
  assert.equal(second.nextAt, first.nextAt, 'nextAt is stable across the skipped call');
  clock.advance(30_000);
  const third = cadence.shouldRun();
  assert.equal(third.run, true, 'the interval boundary re-arms the run');
  assert.equal(third.intervalMs, 30_000);
});

test('record({freedMB: 0}) doubles 30->60->120->240->480->900 and caps at 900 s', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  cadence.shouldRun();
  // The interval AFTER each no-reclaim trim: 30 doubles to 60, 120, 240, 480,
  // then 960 caps at the 900 s ceiling and stays there.
  const expected = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000];
  const previous = [];
  for (let i = 0; i < expected.length; i += 1) {
    const cad = cadence.record({ freedMB: 0 });
    previous.push(cad.previousIntervalMs);
    assert.equal(cad.intervalMs, expected[i], `interval after no-reclaim trim ${i + 1}`);
    assert.equal(cad.backedOff, cad.intervalMs > cad.previousIntervalMs, 'backedOff is set only when the interval grew');
  }
  // The chain each entry grew FROM, matching 30→60→120→240→480→900.
  assert.deepEqual(previous, [30_000, 60_000, 120_000, 240_000, 480_000, 900_000]);
});

test('record({freedMB: 20, retireNoReclaim: false}) resets the interval to 30 s', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  cadence.shouldRun();
  cadence.record({ freedMB: 0 });
  assert.equal(cadence.getStatus().intervalMs, 60_000);
  const cad = cadence.record({ freedMB: 20, retireNoReclaim: false });
  assert.equal(cad.intervalMs, 30_000, 'a reclaiming trim resets to the minimum');
  assert.equal(cad.backedOff, false);
  assert.equal(cad.previousIntervalMs, 60_000);
});

test('record({freedMB: 20, retireNoReclaim: true}) still backs off', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  cadence.shouldRun();
  const cad = cadence.record({ freedMB: 20, retireNoReclaim: true });
  assert.equal(cad.intervalMs, 60_000, 'retireNoReclaim backs off even when freedMB is above the floor');
  assert.equal(cad.backedOff, true);
});

test('relax resets the interval only after capacityConstrained has been false for >= intervalMs', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  cadence.shouldRun();
  cadence.record({ freedMB: 0 });
  cadence.record({ freedMB: 0 });
  assert.equal(cadence.getStatus().intervalMs, 120_000);

  // Constrained again: the first-false stamp clears, nothing resets.
  cadence.relax({ capacityConstrained: true });
  clock.advance(200_000);
  cadence.relax({ capacityConstrained: true });
  assert.equal(cadence.getStatus().intervalMs, 120_000, 'true never resets the back-off');

  // False for only 5 s of a 120 s interval: no reset yet.
  cadence.relax({ capacityConstrained: false });
  clock.advance(5_000);
  assert.equal(cadence.relax({ capacityConstrained: false }), 120_000, 'false for < intervalMs does not reset');

  // A flip back to true restarts the false-clock: 119 s of false is still not enough.
  cadence.relax({ capacityConstrained: true });
  cadence.relax({ capacityConstrained: false });
  clock.advance(119_000);
  assert.equal(cadence.getStatus().intervalMs, 120_000, 'a false->true->false flip restarts the persistence window');

  // One more second of false crosses the interval: reset to the minimum.
  clock.advance(1_000);
  assert.equal(cadence.relax({ capacityConstrained: false }), 30_000, 'false held >= intervalMs resets to 30 s');
  assert.equal(cadence.getStatus().intervalMs, 30_000);
});

test('force bypasses the interval', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  const first = cadence.shouldRun();
  assert.equal(first.run, true);
  const skipped = cadence.shouldRun();
  assert.equal(skipped.run, false);
  // Advance the fake clock WITHOUT crossing the interval, then force.
  clock.advance(5_000);
  const forced = cadence.shouldRun({ force: true });
  assert.equal(forced.run, true, 'force runs even inside the interval');
  assert.equal(forced.nextAt, clock.now() + 30_000, 'the forced run re-stamps lastAt at the forced time');
  // A plain call right after is inside the fresh interval again.
  assert.equal(cadence.shouldRun().run, false);
});

test('getStatus reports the cadence state for diagnostics', () => {
  const clock = fakeClock();
  const cadence = createTrimCadence({ now: clock.now });
  const cold = cadence.getStatus();
  assert.equal(cold.intervalMs, 30_000);
  assert.equal(cold.lastAt, 0);
  assert.equal(cold.nextAt, 0, 'a never-run cadence has no nextAt');
  cadence.shouldRun();
  const armed = cadence.getStatus();
  assert.equal(armed.lastAt, 1_000_000);
  assert.equal(armed.nextAt, 1_030_000);
  assert.equal(armed.minMs, 30_000);
  assert.equal(armed.maxMs, 900_000);
  assert.equal(armed.reclaimFloorMB, 8);
});
