'use strict';

// The composer-freeze guards. Pure/no-timers proofs:
//   1. classifyInteractionTiming's default incident floor dropped 500ms -> 200ms (the
//      "red at base" half was a `git show HEAD:` proof that could only ever
//      skip once the fix was committed; deleted, as the red proof is preserved in the
//      commit message, and a permanently-skipping test is a hidden failure).
//   2. createLoafBurstTracker (new in client-health-core.js): 3x150ms entries in
//      one 5s window fire once; the cooldown then suppresses a same-window repeat; 2
//      entries alone never fire.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyInteractionTiming,
  createLoafBurstTracker,
} = require('../public/js/client-health-core');

test('green: the patched module opens an incident at 300ms and not at 150ms', () => {
  const opened = classifyInteractionTiming({ type: 'keydown', duration: 300, visibility: 'visible' });
  assert.equal(opened.action, 'open');
  assert.equal(opened.kind, 'interaction_stall');

  const notOpened = classifyInteractionTiming({ type: 'keydown', duration: 150, visibility: 'visible' });
  assert.notEqual(notOpened.action, 'open');
});

test('3x150ms LoAF entries inside 5s fire exactly one burst', () => {
  const tracker = createLoafBurstTracker();
  let now = 1_000_000;
  assert.equal(tracker.record({ duration: 150, scripts: [{ fn: 'a', source: 'x.js' }] }, now), null);
  now += 1000;
  assert.equal(tracker.record({ duration: 150, scripts: [{ fn: 'b', source: 'y.js' }] }, now), null);
  now += 1000;
  const burst = tracker.record({ duration: 150, scripts: [{ fn: 'c', source: 'z.js' }] }, now);
  assert.ok(burst, 'the 3rd entry inside the 5s window must fire the burst');
  assert.equal(burst.entries.length, 3);
  assert.deepEqual(burst.entries.map(e => e.fn), ['a', 'b', 'c']);
});

test('steady-state (2 entries) never fires', () => {
  const tracker = createLoafBurstTracker();
  let now = 2_000_000;
  assert.equal(tracker.record({ duration: 150, scripts: [{ fn: 'a', source: 'x.js' }] }, now), null);
  now += 1000;
  assert.equal(tracker.record({ duration: 150, scripts: [{ fn: 'b', source: 'y.js' }] }, now), null);
  now += 3900; // still inside the 5s window
  // a third entry too small to count (<=100ms) must not push the count over the bar
  assert.equal(tracker.record({ duration: 90, scripts: [{ fn: 'c', source: 'z.js' }] }, now), null);
});

test('the 30s cooldown suppresses a same-window repeat burst', () => {
  const tracker = createLoafBurstTracker();
  let now = 3_000_000;
  tracker.record({ duration: 150 }, now);
  now += 100;
  tracker.record({ duration: 150 }, now);
  now += 100;
  const first = tracker.record({ duration: 150 }, now);
  assert.ok(first, 'expected the first burst to fire');

  now += 200; // still well inside the cooldown
  const suppressed = tracker.record({ duration: 150 }, now);
  assert.equal(suppressed, null, 'a 4th qualifying entry inside the cooldown must not re-fire');

  now += 30_000; // cooldown elapsed; the 5s window has also aged out every prior candidate
  tracker.record({ duration: 150 }, now);
  now += 100;
  tracker.record({ duration: 150 }, now);
  now += 100;
  const refired = tracker.record({ duration: 150 }, now);
  assert.ok(refired, 'a fresh 3-entry burst after the cooldown elapses must fire again');
});

test('entries outside the rolling window age out and do not count toward the burst', () => {
  const tracker = createLoafBurstTracker();
  let now = 4_000_000;
  tracker.record({ duration: 150 }, now);
  now += 6000; // outside the 5s window — the first entry must have aged out
  tracker.record({ duration: 150 }, now);
  now += 100;
  const burst = tracker.record({ duration: 150 }, now);
  assert.equal(burst, null, 'only 2 entries are inside the current 5s window, must not fire');
});
