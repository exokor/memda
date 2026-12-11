'use strict';
// @test-inputs: ../lib/review-registry-push.js ../lib/remote-machine-link.js ../lib/remote-machine-link/

//
// Two halves, one push:
//   * The COALESCER (lib/review-registry-push.js): per-machine trailing debounce, then one
//     desktop frame and one phone frame -- driven with fake timers, so nothing here touches the wall
//     clock and a burst is asserted, not waited for;
//   * The HUB INPUT (lib/remote-machine-link.js): an upstream `review-projects-updated` is
//     routed to the sink with the link's machine id instead of being reported unrouted and dropped,
//     and a (re)connect notes the machine once with `reconnect: true`.
//
// The hub half drives the REAL link through the same injected harness tests/remote-machine-link.test.js
// uses (tests/helpers/remote-machine-link-fixtures.js): a fake box socket, an injected timer harness,
// and a `warn` log that records what the relay said.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createReviewRegistryPush, MAX_MACHINE_ID, DEFAULT_MAX_WAIT_FACTOR } = require('../lib/review-registry-push');
const link = require('../lib/remote-machine-link');
const { BOX, FakeBoxSocket, makeDeps, readyLink } = require('./helpers/remote-machine-link-fixtures');

// ---------------------------------------------------------------------------------------------
// The per-machine trailing debounce and its two frames
// ---------------------------------------------------------------------------------------------

/** Deferred timers: nothing fires until the test says so, so 300 ms of notes costs no wall clock. */
function fakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    schedule(fn, ms) { const id = ++seq; pending.set(id, { fn, ms }); return id; },
    cancel(id) { pending.delete(id); },
    delays: () => [...pending.values()].map((entry) => entry.ms),
    count: () => pending.size,
    runPending() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, entry] of entries) entry.fn();
    },
  };
}

function harness(overrides = {}) {
  const timers = fakeTimers();
  const desktop = [];
  const mobile = [];
  const push = createReviewRegistryPush({
    broadcastDesktop: (frame) => desktop.push(frame),
    broadcastMobile: (frame) => mobile.push(frame),
    setTimeout: timers.schedule,
    clearTimeout: timers.cancel,
    debounceMs: 1000,
    ...overrides,
  });
  return { push, desktop, mobile, timers };
}

const byMachine = (frames) => [...frames].sort((a, b) => String(a.machine || a.id).localeCompare(String(b.machine || b.id)));

test('five notes for one machine inside 300 ms produce exactly one desktop frame and one phone frame', () => {
  const { push, desktop, mobile, timers } = harness();
  for (let index = 0; index < 5; index += 1) push.note('machine-B', { type: 'review-projects-updated', generatedAt: 1000 + index * 60 });
  assert.equal(timers.count(), 1, 'one trailing timer for the machine, not five');
  assert.deepEqual(timers.delays(), [1000], 'the trailing debounce is debounceMs');
  assert.deepEqual([desktop, mobile], [[], []], 'nothing is fanned out before the debounce expires');

  timers.runPending();
  assert.deepEqual(desktop, [{ type: 'review-projects-updated', machine: 'machine-B', generatedAt: 1240 }],
    'one desktop frame, carrying the MAX generatedAt seen in the burst');
  assert.deepEqual(mobile, [{ type: 'data-changed', resource: 'review-projects', id: 'machine-B' }],
    'one phone frame, of the type the phone already handles (the mobile diet is untouched)');
  assert.equal(timers.count(), 0, 'the burst is complete');
});

test('notes for two machines debounce independently -- one frame each', () => {
  const { push, desktop, mobile, timers } = harness();
  push.note('machine-B', { generatedAt: 10 });
  push.note('machine-C', { generatedAt: 20 });
  push.note('machine-B', { generatedAt: 30 });
  assert.equal(timers.count(), 2, 'B and C each hold their own pending burst');

  timers.runPending();
  assert.deepEqual(byMachine(desktop), [
    { type: 'review-projects-updated', machine: 'machine-B', generatedAt: 30 },
    { type: 'review-projects-updated', machine: 'machine-C', generatedAt: 20 },
  ]);
  assert.deepEqual(byMachine(mobile), [
    { type: 'data-changed', resource: 'review-projects', id: 'machine-B' },
    { type: 'data-changed', resource: 'review-projects', id: 'machine-C' },
  ]);
});

test('stop() cancels every pending burst', () => {
  const { push, desktop, mobile, timers } = harness();
  push.note('machine-B', { generatedAt: 10 });
  push.note('machine-C', { generatedAt: 20 });
  push.stop();
  assert.equal(timers.count(), 0, 'no timer is left behind');
  timers.runPending();
  assert.deepEqual([desktop, mobile], [[], []]);
  push.stop(); // idempotent
});

test('a machine id that is not a non-empty string within 160 chars is ignored', () => {
  assert.equal(MAX_MACHINE_ID, 160);
  const { push, desktop, mobile, timers } = harness();
  for (const machine of ['', null, undefined, 42, {}, ['machine-B'], 'x'.repeat(MAX_MACHINE_ID + 1)]) push.note(machine, { generatedAt: 1 });
  assert.equal(timers.count(), 0, 'no timer is armed for a note that names no machine');
  timers.runPending();
  assert.deepEqual([desktop, mobile], [[], []]);
  push.note('x'.repeat(MAX_MACHINE_ID), { generatedAt: 1 }); // the boundary itself is valid
  assert.equal(timers.count(), 1);
});

test('the reconnect note fans out like any other, with a numeric generatedAt', () => {
  const { push, desktop, mobile, timers } = harness();
  push.note('machine-B', { type: 'review-projects-updated', generatedAt: Date.now(), reconnect: true });
  timers.runPending();
  assert.equal(desktop.length, 1);
  assert.equal(desktop[0].machine, 'machine-B');
  assert.equal(Number.isFinite(desktop[0].generatedAt), true, 'a frame with no usable stamp still names a time');
  assert.deepEqual(mobile, [{ type: 'data-changed', resource: 'review-projects', id: 'machine-B' }]);
});

test('a failing desktop fan-out never suppresses the phone frame or the next burst', () => {
  const { push, mobile, timers } = harness({ broadcastDesktop: () => { throw new Error('desktop lane down'); } });
  push.note('machine-B', { generatedAt: 1 });
  timers.runPending();
  assert.equal(mobile.length, 1, 'the phone lane is independent of the desktop lane');
  push.note('machine-B', { generatedAt: 2 });
  timers.runPending();
  assert.equal(mobile.length, 2, 'a failed burst does not poison the next one');
});

test('a half-wired push (no timers) is a no-op, never a throw', () => {
  const desktop = [];
  const push = createReviewRegistryPush({ broadcastDesktop: (frame) => desktop.push(frame) });
  push.note('machine-B', { generatedAt: 1 });
  push.stop();
  assert.deepEqual(desktop, []);
});

// ---------------------------------------------------------------------------------------------
// The burst MAX-WAIT. A trailing debounce alone postpones the fan-out forever when a
// box's registry churns faster than `delay`; the max-wait is what bounds it. Driven by a fake CLOCK
// (`now`), so a 20 s burst is asserted in zero wall-clock milliseconds.
// ---------------------------------------------------------------------------------------------

/**
 * A fake clock: `schedule` arms a deferred timer at `now + ms`, `advanceTo(t)` moves the clock and
 * runs every timer that comes due, in time order. Nothing here touches the real clock or the event
 * loop, so a 20 s burst costs nothing.
 */
function fakeClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    schedule(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) }); return id; },
    cancel(id) { timers.delete(id); },
    pending: () => timers.size,
    advanceTo(t) {
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, entry]) => entry.at <= t)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = Math.max(now, t);
    },
  };
}

function clockHarness(overrides = {}) {
  const clock = fakeClock();
  const fires = [];
  const push = createReviewRegistryPush({
    broadcastDesktop: (frame) => fires.push({ at: clock.now(), ...frame }),
    setTimeout: clock.schedule,
    clearTimeout: clock.cancel,
    debounceMs: 1000,
    now: clock.now,
    ...overrides,
  });
  return { push, fires, clock };
}

test('DEFAULT_MAX_WAIT_FACTOR is 5, so the default max-wait is debounceMs * 5', () => {
  assert.equal(DEFAULT_MAX_WAIT_FACTOR, 5);
});

test('notes every 500 ms for 20 s fire at least once every <= 5 s (bounded postponement)', () => {
  const { push, fires, clock } = clockHarness();
  for (let t = 0; t <= 20_000; t += 500) {
    clock.advanceTo(t);
    push.note('machine-B', { generatedAt: t });
  }
  clock.advanceTo(30_000); // drain whatever is left
  assert.ok(fires.length >= 4, `a 20 s burst fans out repeatedly, not once: ${JSON.stringify(fires.map((f) => f.at))}`);
  let previous = 0;
  for (const fire of fires) {
    assert.ok(fire.at - previous <= 5000, `fan-out gap ${fire.at - previous} ms exceeds the 5000 ms max-wait (at ${fire.at})`);
    previous = fire.at;
  }
  // The burst's last frame is still the MAX generatedAt of the burst that produced it, not the
  // first — the "MAX seen" rule is unchanged by the max-wait.
  const last = fires[fires.length - 1];
  assert.ok(last.generatedAt >= 19_500 && last.generatedAt <= 20_000, `generatedAt is the burst max: ${last.generatedAt}`);
});

test('a SINGLE note still fires exactly once, at debounceMs (behaviour unchanged)', () => {
  const { push, fires, clock } = clockHarness();
  push.note('machine-B', { generatedAt: 42 });
  clock.advanceTo(999);
  assert.equal(fires.length, 0, 'nothing fires before the debounce elapses');
  clock.advanceTo(1000);
  assert.equal(fires.length, 1, 'exactly one frame at debounceMs');
  assert.equal(fires[0].generatedAt, 42);
  assert.equal(clock.pending(), 0, 'the burst is complete');
});

test('a burst that outlives debounceMs still reports the MAX generatedAt seen', () => {
  const { push, fires, clock } = clockHarness();
  push.note('machine-B', { generatedAt: 100 });
  clock.advanceTo(400);
  push.note('machine-B', { generatedAt: 200 });
  clock.advanceTo(2000);
  assert.deepEqual(fires.map((fire) => ({ machine: fire.machine, generatedAt: fire.generatedAt })),
    [{ machine: 'machine-B', generatedAt: 200 }], 'the burst max, not the first stamp');
});

test('maxWaitMs is honoured when given explicitly, and each machine gets its own burst window', () => {
  const { push, fires, clock } = clockHarness({ debounceMs: 1000, maxWaitMs: 2000 });
  for (let t = 0; t <= 6000; t += 250) {
    clock.advanceTo(t);
    push.note('machine-B', { generatedAt: t });
    push.note('machine-C', { generatedAt: t });
  }
  clock.advanceTo(9000);
  const gaps = (machine) => {
    const at = fires.filter((f) => f.machine === machine).map((f) => f.at);
    return at.map((value, index) => value - (index === 0 ? 0 : at[index - 1]));
  };
  for (const machine of ['machine-B', 'machine-C']) {
    assert.ok(gaps(machine).length >= 3, `${machine} fanned out repeatedly`);
    for (const gap of gaps(machine)) assert.ok(gap <= 2000, `${machine} gap ${gap} <= maxWaitMs 2000`);
  }
});

// ---------------------------------------------------------------------------------------------
// The hub input (lib/remote-machine-link.js)
// ---------------------------------------------------------------------------------------------

test.after(() => {
  link.setReviewProjectsSink(null);
  link._resetForTests();
  FakeBoxSocket.reset();
});

/** Open a handshaken link whose `warn` log records, with the sink capturing everything it is handed. */
function hubCase({ withSink = true } = {}) {
  link._resetForTests();
  FakeBoxSocket.reset();
  const warnings = [];
  const sink = [];
  link.setReviewProjectsSink(withSink ? (machine, frame) => sink.push({ machine, frame }) : null);
  const opened = readyLink(makeDeps({ log: { warn: (message) => warnings.push(String(message)) } }));
  return { ...opened, warnings, sink };
}

test('an upstream review-projects-updated reaches the sink with the link\'s machine id', () => {
  const hub = hubCase();
  hub.sink.length = 0; // the hello note is asserted by the next case
  hub.socket.frame({ type: 'review-projects-updated', generatedAt: 1_760_000_000_000, count: 50 });
  assert.deepEqual(hub.sink, [{ machine: BOX, frame: { type: 'review-projects-updated', generatedAt: 1_760_000_000_000, count: 50 } }]);
});

test('the routed frame never reaches _reportUnroutedOnce', () => {
  const hub = hubCase();
  hub.socket.frame({ type: 'review-projects-updated', generatedAt: 1, count: 0 });
  assert.deepEqual([...(hub.link._unroutedTypes || [])], [],
    'the frame is ROUTED, so it is not recorded as an unrouted type');
  assert.equal(hub.warnings.some((line) => line.includes('dropped upstream frame')), false,
    'and nothing is logged as dropped');
  // The control: a type the hub still does not route IS reported, once.
  hub.socket.frame({ type: 'session-activity' });
  assert.deepEqual([...(hub.link._unroutedTypes || [])], ['session-activity']);
  assert.equal(hub.warnings.filter((line) => line.includes('dropped upstream frame type=session-activity')).length, 1);
});

test('_onHello notes the machine once with reconnect: true', () => {
  const hub = hubCase();
  assert.equal(hub.sink.length, 1, 'exactly one invalidation per hello');
  assert.equal(hub.sink[0].machine, BOX);
  assert.equal(hub.sink[0].frame.type, 'review-projects-updated');
  assert.equal(hub.sink[0].frame.reconnect, true);
  assert.equal(Number.isFinite(hub.sink[0].frame.generatedAt), true);
});

test('a hub with no sink wired drops the frame silently instead of throwing', () => {
  const hub = hubCase({ withSink: false }); // readyLink's hello runs with no sink registered
  assert.deepEqual(hub.sink, [], 'a hub with no push wired notes nothing on hello');
  hub.socket.frame({ type: 'review-projects-updated', generatedAt: 1, count: 1 });
  assert.deepEqual([...(hub.link._unroutedTypes || [])], [], 'still routed, never unrouted');
});

test('a non-function clears the sink (the setDiagnosticsSink contract)', () => {
  const hub = hubCase({ withSink: false });
  link.setReviewProjectsSink('not-a-function');
  hub.socket.frame({ type: 'review-projects-updated', generatedAt: 1, count: 1 });
  assert.deepEqual(hub.sink, []);
  assert.deepEqual([...(hub.link._unroutedTypes || [])], []);
  link.setReviewProjectsSink(null);
});
