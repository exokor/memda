'use strict';

// The `?waitMs=` hold is owned by lib/worktree-job-waiters.js, so it is testable with NO server
// boot: the timers are injected (fake ones below, so nothing depends on wall-clock), and the
// only real platform object is AbortController (the client-disconnect release).
//
// What must hold, for both the create path's latency and the machine being sane:
//   `wait` settles as 'woken' on `wake(id)`, 'timeout' at `waitMs`, 'aborted' on abort --
//         and every one of those paths leaves `size()` at 0 (no entry, no timer survives).
//   20 concurrent waiters on ONE job all resolve on a single `wake`, and the injected
//         timer queue is empty afterwards (the old bug class: a released waiter whose timer
//         still fires, or an entry that leaks and keeps a later `wake` returning non-zero).

const assert = require('node:assert');
const test = require('node:test');

const { createWorktreeJobWaiters, clampWaitMs, MAX_WAIT_MS } = require('../lib/worktree-job-waiters');

// Injected timers: `scheduled` records every delay asked for, `fireDue` runs the ones due.
function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  const scheduled = [];
  return {
    scheduled,
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, ms });
      scheduled.push({ id, ms });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    fireDue(upToMs) {
      for (const [id, timer] of [...pending]) {
        if (timer.ms <= upToMs) { pending.delete(id); timer.fn(); }
      }
    },
    pendingCount() { return pending.size; },
  };
}

test('wait resolves "woken" on wake(id) and leaves no entry or timer behind', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  const held = waiters.wait('job-1', 5000);
  assert.equal(waiters.size(), 1, 'the waiter is registered while it is held');
  assert.equal(timers.pendingCount(), 1, 'exactly one timer is armed');

  let settled = null;
  held.then((outcome) => { settled = outcome; });
  await Promise.resolve();
  assert.equal(settled, null, 'nothing settles the hold before the job writes');

  assert.equal(waiters.wake('job-1'), 1, 'one waiter is released');
  // wake() resolves synchronously: no timer, no tick of its own.
  assert.equal(await held, 'woken');
  assert.equal(waiters.size(), 0, 'no entry survives a settle');
  assert.equal(timers.pendingCount(), 0, 'no timer survives a settle');
});

test('wait resolves "timeout" at waitMs, and only at waitMs', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  const held = waiters.wait('job-2', 400);
  assert.equal(timers.scheduled[0].ms, 400, 'the hold is armed for exactly waitMs');

  timers.fireDue(399);
  assert.equal(waiters.size(), 1, 'still held just before waitMs');

  timers.fireDue(400);
  assert.equal(await held, 'timeout');
  assert.equal(waiters.size(), 0);
  assert.equal(timers.pendingCount(), 0);
});

test('wait resolves "aborted" when the caller goes away', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  const controller = new AbortController();
  const held = waiters.wait('job-3', 5000, { signal: controller.signal });
  assert.equal(waiters.size(), 1);

  controller.abort();
  assert.equal(await held, 'aborted');
  assert.equal(waiters.size(), 0, 'the disconnect releases the registry entry');
  assert.equal(timers.pendingCount(), 0, 'and its timer');

  // An already-aborted caller never registers at all.
  const dead = new AbortController();
  dead.abort();
  assert.equal(await waiters.wait('job-3', 5000, { signal: dead.signal }), 'aborted');
  assert.equal(waiters.size(), 0);
  assert.equal(timers.pendingCount(), 0);
});

test('waitMs <= 0 is today\'s immediate answer (no entry, no timer)', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  assert.equal(await waiters.wait('job-4', 0), 'timeout');
  assert.equal(await waiters.wait('job-4', -5), 'timeout');
  assert.equal(waiters.size(), 0);
  assert.equal(timers.pendingCount(), 0, 'no timer is armed for a zero hold');
});

test('clampWaitMs clamps to [0, MAX_WAIT_MS] and rejects non-numbers', () => {
  assert.equal(MAX_WAIT_MS, 8000);
  assert.equal(clampWaitMs('9000'), 8000);
  assert.equal(clampWaitMs(-5), 0);
  assert.equal(clampWaitMs('x'), 0);
  assert.equal(clampWaitMs('250'), 250);
  // What the handler actually passes: a query-string value, absent or blank.
  assert.equal(clampWaitMs(null), 0);
  assert.equal(clampWaitMs(undefined), 0);
  assert.equal(clampWaitMs(''), 0);
  assert.equal(clampWaitMs('   '), 0);
});

test('20 concurrent waiters on one job all resolve on ONE wake, with no timer left', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  const held = [];
  for (let i = 0; i < 20; i += 1) held.push(waiters.wait('job-shared', 8000));
  assert.equal(waiters.size(), 20);
  assert.equal(timers.pendingCount(), 20);

  assert.equal(waiters.wake('job-shared'), 20, 'one write releases every waiter on the job');
  assert.deepEqual(await Promise.all(held), Array(20).fill('woken'));
  assert.equal(waiters.size(), 0);
  assert.equal(timers.pendingCount(), 0, 'the fake-timer queue is empty');

  // A second wake for the same job is a no-op, never a double-release.
  assert.equal(waiters.wake('job-shared'), 0);
  assert.equal(waiters.wake('job-never-waited'), 0);
});

// Asks for "a waiting GET answers within 50 ms of the progress write". That is a causal
// claim, not a clock one: the wake resolves the hold on the microtask queue the write schedules,
// so the response never waits for the 8 000 ms timer. Asserted that way -- no time budget, no
// delay, nothing that can flake on a loaded box (tools/test-timing-lint.js TM-2).
test('the wake answers the hold on its own microtask, with no timer left', async () => {
  const timers = fakeTimers();
  const waiters = createWorktreeJobWaiters(timers);

  const held = waiters.wait('job-fast', 8000);
  assert.equal(timers.scheduled.length, 1, 'only the 8 000 ms hold timer is ever armed');
  assert.equal(timers.pendingCount(), 1);

  assert.equal(waiters.wake('job-fast'), 1);
  assert.equal(await held, 'woken', 'the job write answers the held request');
  assert.equal(timers.pendingCount(), 0, 'the answer never waits for the clock');
  assert.equal(timers.scheduled.length, 1, 'and no second timer was armed to notice it');
  assert.equal(waiters.size(), 0);
});
