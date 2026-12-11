'use strict';

// ActivationGate.run() gained an `origin`
// param so a user-click activation can jump the queue ahead of already-queued
// background activations. See also tests/session-lifecycle.test.js for the
// pre-existing single-lane FIFO/throttle/prewarm coverage, which must remain
// unchanged (an omitted origin is 'user-click', i.e. every call in one lane —
// the tests there never mix origins, so they degrade to the old plain-FIFO
// gate exactly).

const test = require('node:test');
const assert = require('node:assert/strict');
const { ActivationGate } = require('../lib/session-lifecycle');

test('a user-click run() jumps ahead of already-queued background runs', async () => {
  const gate = new ActivationGate({ maxConcurrent: 1, throttleMs: 0 });
  const started = [];
  const releases = [];
  const job = (id) => () => new Promise((resolve) => {
    started.push(id);
    releases.push(resolve);
  });

  // Occupy the single slot so everything below queues.
  const holder = gate.run('holder', job('holder'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder']);

  const bg1 = gate.run('bg-1', job('bg-1'), { origin: 'background' });
  const bg2 = gate.run('bg-2', job('bg-2'), { origin: 'background' });
  const fg1 = gate.run('fg-1', job('fg-1'), { origin: 'user-click' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder'], 'nothing new starts until the slot frees');

  releases.shift()(); // free the slot held by 'holder'
  await holder;
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(started, ['holder', 'fg-1'], 'the interactive job must start before either queued background job');

  releases.shift()();
  await fg1;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder', 'fg-1', 'bg-1']);

  releases.shift()();
  await bg1;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder', 'fg-1', 'bg-1', 'bg-2']);
  releases.shift()();
  await bg2;
});

test('multiple background runs preserve their own arrival order', async () => {
  const gate = new ActivationGate({ maxConcurrent: 1, throttleMs: 0 });
  const started = [];
  const releases = [];
  const job = (id) => () => new Promise((resolve) => { started.push(id); releases.push(resolve); });

  const holder = gate.run('holder', job('holder'));
  await new Promise((resolve) => setImmediate(resolve));
  gate.run('bg-x', job('bg-x'), { origin: 'background' });
  gate.run('bg-y', job('bg-y'), { origin: 'background' });
  gate.run('bg-z', job('bg-z'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));

  releases.shift()();
  await holder;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder', 'bg-x']);
});

test('an unrecognized origin is treated as user-click (never silently deprioritized)', async () => {
  const gate = new ActivationGate({ maxConcurrent: 1, throttleMs: 0 });
  const started = [];
  const releases = [];
  const job = (id) => () => new Promise((resolve) => { started.push(id); releases.push(resolve); });

  const holder = gate.run('holder', job('holder'));
  await new Promise((resolve) => setImmediate(resolve));
  gate.run('bg', job('bg'), { origin: 'background' });
  gate.run('weird', job('weird'), { origin: 'not-a-real-origin' });
  await new Promise((resolve) => setImmediate(resolve));

  releases.shift()();
  await holder;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['holder', 'weird'], 'an unrecognized origin must land in the interactive lane, ahead of background');
});

test('snapshot().queued reflects both lanes combined', async () => {
  const gate = new ActivationGate({ maxConcurrent: 1, throttleMs: 0 });
  let release;
  gate.run('holder', () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setImmediate(resolve));
  gate.run('bg-1', async () => 'bg-1', { origin: 'background' });
  gate.run('fg-1', async () => 'fg-1', { origin: 'user-click' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.snapshot().queued, 2);
  release();
});

// ("background may starve; the click may
// not"): a click must never wait behind a running background activation.
// interactiveReserved (default 1) lets exactly one interactive task run one
// slot beyond maxConcurrent, but ONLY when every base slot is background-held.

test('an interactive run() admits immediately over the reserved slot when both base slots are background-held', async () => {
  const gate = new ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const started = [];
  const releases = [];
  const hold = (id) => () => new Promise((resolve) => { started.push(id); releases.push(resolve); });

  gate.run('bg-1', hold('bg-1'), { origin: 'background' });
  gate.run('bg-2', hold('bg-2'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['bg-1', 'bg-2'], 'both base slots are background-held');

  const fg = gate.run('fg-1', hold('fg-1'), { origin: 'user-click' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['bg-1', 'bg-2', 'fg-1'], 'the click must admit immediately, not queue behind running background work');
  assert.equal(gate.snapshot().active, 3, 'total running reaches maxConcurrent + 1 for this one interactive overflow');

  releases.forEach((r) => r());
  await fg;
});

test('a second background run() still queues when both base slots are background-held (no background overflow)', async () => {
  const gate = new ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const started = [];
  const releases = [];
  const hold = (id) => () => new Promise((resolve) => { started.push(id); releases.push(resolve); });

  gate.run('bg-1', hold('bg-1'), { origin: 'background' });
  gate.run('bg-2', hold('bg-2'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));

  gate.run('bg-3', hold('bg-3'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['bg-1', 'bg-2'], 'background never gets the +1 overflow slot');
  assert.equal(gate.snapshot().active, 2);

  releases.forEach((r) => r());
});

test('a queued interactive task claims a freed slot before a newly-arriving background task', async () => {
  const gate = new ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const started = [];
  const releases = [];
  const hold = (id) => () => new Promise((resolve) => { started.push(id); releases.push(resolve); });

  gate.run('int-holder', hold('int-holder'), { origin: 'user-click' });
  gate.run('bg-holder', hold('bg-holder'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['int-holder', 'bg-holder']);

  // active === maxConcurrent and background-held count (1) < maxConcurrent
  // (2), so fg-2 is NOT overflow-eligible yet — it queues normally.
  gate.run('fg-2', hold('fg-2'), { origin: 'user-click' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['int-holder', 'bg-holder'], 'fg-2 queues, it is not yet overflow-eligible');

  releases.shift()(); // free the background-held slot (1 free slot now)
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['int-holder', 'bg-holder', 'fg-2'], 'the freed slot must go to the queued interactive task');

  // A background arrival now must not steal the remaining slot ahead of
  // nothing (queue is empty of interactive work), but it also must not run
  // until a slot is actually free — both int-holder and fg-2 are active.
  gate.run('bg-late', hold('bg-late'), { origin: 'background' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['int-holder', 'bg-holder', 'fg-2'], 'bg-late must queue — it did not take the slot fg-2 claimed');

  releases.forEach((r) => r());
});

test('total running never exceeds maxConcurrent + interactiveReserved, and the overflow is always interactive', async () => {
  const gate = new ActivationGate({ maxConcurrent: 2, throttleMs: 0 });
  const releases = [];
  const hold = (id) => () => new Promise((resolve) => { releases.push(resolve); });
  const peak = { active: 0, activeBackground: 0, activeInteractive: 0 };
  const track = () => {
    peak.active = Math.max(peak.active, gate.active);
    peak.activeBackground = Math.max(peak.activeBackground, gate.activeBackground);
    peak.activeInteractive = Math.max(peak.activeInteractive, gate.activeInteractive);
  };

  gate.run('bg-1', hold('bg-1'), { origin: 'background' });
  gate.run('bg-2', hold('bg-2'), { origin: 'background' });
  gate.run('bg-3', hold('bg-3'), { origin: 'background' });
  gate.run('fg-1', hold('fg-1'), { origin: 'user-click' });
  await new Promise((resolve) => setImmediate(resolve));
  track();

  assert.ok(peak.active <= 3, `active ${peak.active} must never exceed maxConcurrent(2) + interactiveReserved(1)`);
  assert.equal(peak.active, 3);
  assert.equal(peak.activeBackground, 2, 'background stays capped at maxConcurrent');
  assert.equal(peak.activeInteractive, 1, 'the +1 overflow slot is the interactive task, never a second background one');

  releases.forEach((r) => r());
});

test('an interactive run() bypasses the per-id throttle entirely', async () => {
  let now = 1_000;
  const gate = new ActivationGate({
    maxConcurrent: 1,
    throttleMs: 500,
    now: () => now,
    setTimer: () => { throw new Error('interactive re-admission must never schedule a throttle timer'); },
  });
  assert.equal(await gate.run('s1', async () => 'first', { origin: 'user-click' }), 'first');
  // Immediately re-click the same id, well inside the 500ms throttle window.
  const result = await gate.run('s1', async () => 'second', { origin: 'user-click' });
  assert.equal(result, 'second', 'a second click on the same id must not be delayed by the throttle');
});

test('a background re-activation is still throttled (unchanged)', async () => {
  let now = 1_000;
  let scheduled = null;
  let scheduledAfterMs = 0;
  const gate = new ActivationGate({
    maxConcurrent: 1,
    throttleMs: 500,
    now: () => now,
    setTimer: (fn, delayMs) => { scheduled = fn; scheduledAfterMs = delayMs; return { unref() {} }; },
  });
  assert.equal(await gate.run('s1', async () => 'first', { origin: 'background' }), 'first');
  const second = gate.run('s1', async () => 'second', { origin: 'background' });
  assert.equal(scheduledAfterMs, 500, 'background re-admission still schedules the throttle delay');
  now += scheduledAfterMs;
  scheduled();
  assert.equal(await second, 'second');
});
