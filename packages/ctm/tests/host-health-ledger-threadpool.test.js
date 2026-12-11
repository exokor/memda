'use strict';

// recordThreadpool
// turns the pool host's own report-only threadpool stall into a verdict --
// 'evacuate' exactly ONCE per stall episode, either because an op is already
// past THREADPOOL_EVACUATE_MS (30 000 ms) or because the host has been
// continuously stalled for that long with no 'ok' frame in between.
//
// Clock-free by construction: `now`, `setTimer` and `clearTimer` are all
// injected, so no test here sleeps and no assertion depends on wall-clock ms.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createHostHealthLedger, THREADPOOL_EVACUATE_MS } = require('../lib/host-health-ledger');

// A minimal injected clock + timer registry that mirrors the ONE semantic the
// ledger depends on: a timer that was cleared never fires (and a timer that
// was not cleared fires when its deadline is reached). `cancelledFns` also
// keeps the cleared callbacks so a test can prove the ledger is safe even if a
// timer implementation *did* fire after clear.
function makeClock({ start = 1000 } = {}) {
  let now = start;
  let seq = 0;
  const timers = new Map(); // handle -> { fn, at }
  const cancelledFns = [];
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
    setTimer: (fn, ms) => {
      const handle = { id: ++seq, delayMs: ms };
      timers.set(handle, { fn, at: now + ms, delayMs: ms });
      return handle;
    },
    clearTimer: (handle) => {
      const t = handle && timers.get(handle);
      if (!t) return;
      timers.delete(handle);
      cancelledFns.push(t.fn);
    },
    pending: () => [...timers.values()],
    nextAt: () => Math.min(...[...timers.values()].map((t) => t.at)),
    // Fire every registered timer whose deadline has been reached.
    fireDue: () => {
      let fired = 0;
      for (const [handle, t] of [...timers]) {
        if (t.at > now) continue;
        timers.delete(handle);
        t.fn();
        fired += 1;
      }
      return fired;
    },
    fireAll: () => {
      let fired = 0;
      for (const [handle, t] of [...timers]) { timers.delete(handle); t.fn(); fired += 1; }
      return fired;
    },
    cancelledFns,
  };
}

function makeLedger(clock, extra = {}) {
  const evacuations = [];
  const logs = [];
  const ledger = createHostHealthLedger({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvacuate: (result) => evacuations.push(result),
    log: (line) => logs.push(line),
    ...extra,
  });
  return { ledger, evacuations, logs };
}

describe('host-health-ledger recordThreadpool', () => {
  it('an op already past 30 000 ms evacuates once, and a second identical frame returns null', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    const first = ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: THREADPOOL_EVACUATE_MS });
    assert.deepEqual(first, { action: 'evacuate', hostId: 'pool-1', oldestPendingMs: 30000, stalledForMs: 0 });
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 30000 }), null, 'one episode evacuates exactly once');
    assert.equal(clock.pending().length, 0, 'an immediate verdict never arms a timer');
    assert.deepEqual(evacuations, [], 'the synchronous verdict is returned to the caller, not re-announced through onEvacuate');
  });

  it('29 999 ms then an ok frame at +5 s re-arms nothing and never evacuates', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 29999 }), null);
    assert.equal(clock.pending().length, 1, 'a below-threshold stall arms the episode timer');
    assert.equal(clock.nextAt(), clock.now() + THREADPOOL_EVACUATE_MS, 'the timer targets the 30 s episode deadline');

    clock.advance(5000);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'ok' }), null);
    assert.equal(clock.pending().length, 0, 'an ok frame cancels the armed timer');
    assert.equal(clock.fireAll(), 0);
    assert.deepEqual(evacuations, [], 'a recovered stall must never evacuate');

    // ...and the episode is genuinely over: the snapshot shows a cleared episode.
    assert.deepEqual(ledger.snapshot().hosts['pool-1'], {
      misses: 0, lastMissAt: 0, lastReplyAt: 0, verdict: 'ok', cappedUntil: 0,
      threadpoolStalledSince: 0, evacuateFired: false, degraded: false,
    });
  });

  it('small oldestPendingMs frames for 30 s fire the armed timer exactly once, with stalledForMs >= 30000', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 }), null);
    let elapsed = 0;
    for (const step of [10000, 10000, 9000]) {
      clock.advance(step);
      elapsed += step;
      assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 }), null, `no verdict at +${elapsed} ms`);
      assert.equal(clock.pending().length, 1, 'timers never stack across frames');
    }
    assert.equal(clock.fireDue(), 0, 'nothing is due before the 30 s episode deadline');

    clock.advance(clock.nextAt() - clock.now());
    assert.equal(clock.fireDue(), 1, 'the armed timer fires at the episode deadline');
    assert.equal(evacuations.length, 1);
    assert.equal(evacuations[0].hostId, 'pool-1');
    assert.equal(evacuations[0].oldestPendingMs, 1000);
    assert.ok(evacuations[0].stalledForMs >= THREADPOOL_EVACUATE_MS, `stalledForMs ${evacuations[0].stalledForMs} must be >= ${THREADPOOL_EVACUATE_MS}`);

    // The timer fires once; later stalled frames of the same episode stay null.
    assert.equal(clock.fireAll(), 0);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 }), null);
    assert.equal(evacuations.length, 1);
    assert.equal(ledger.snapshot().hosts['pool-1'].evacuateFired, true);
  });

  it('forgetHost cancels the timer and onEvacuate is never called', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    assert.equal(clock.pending().length, 1);
    ledger.forgetHost('pool-1');
    assert.equal(clock.pending().length, 0, 'forgetHost cancels the episode timer');
    for (const fn of clock.cancelledFns) fn(); // even a timer implementation that fires after clear must be a no-op
    assert.deepEqual(evacuations, []);
    assert.equal(ledger.snapshot().hosts['pool-1'], undefined, 'the entry is gone');
  });

  it('moveHost cancels the timer and resets the episode, keeping miss history', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    assert.equal(ledger.recordMiss('pool-1', { sessionId: 's1', kind: 'hard', deadlineMs: 60000 }), null);
    ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    assert.equal(clock.pending().length, 1);

    clock.advance(1000);
    ledger.moveHost('pool-1', 'pool-2');
    assert.equal(clock.pending().length, 0, 'the successor must not inherit the predecessor\'s armed timer');
    for (const fn of clock.cancelledFns) fn();
    assert.deepEqual(evacuations, [], 'a cancelled timer must never fire for the moved entry');

    const moved = ledger.snapshot().hosts['pool-2'];
    assert.ok(moved, 'the moved entry is registered under the successor id');
    assert.equal(ledger.snapshot().hosts['pool-1'], undefined, 'the old id is dropped');
    assert.equal(moved.misses, 1, 'miss history is carried over (semantics unchanged)');
    assert.equal(moved.threadpoolStalledSince, 0, 'the successor is a fresh process with a fresh pool');
    assert.equal(moved.evacuateFired, false);
  });

  it('resetThreadpoolEpisode lets the next stalled frame evacuate again', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    clock.advance(THREADPOOL_EVACUATE_MS);
    clock.fireDue();
    assert.equal(evacuations.length, 1);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 }), null, 'still the same (fired) episode');

    ledger.resetThreadpoolEpisode('pool-1');
    assert.equal(ledger.snapshot().hosts['pool-1'].evacuateFired, false, 'reset clears only the fired flag');
    assert.equal(ledger.snapshot().hosts['pool-1'].threadpoolStalledSince, 1000, 'the episode start is KEPT, so re-evaluation is immediate');
    const again = ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    assert.equal(again?.action, 'evacuate', 'a deferred evacuation re-decides on the next stalled frame');
    assert.equal(ledger.snapshot().hosts['pool-1'].evacuateFired, true);
  });

  it('snapshot() reports the new per-host fields', () => {
    const clock = makeClock();
    const { ledger } = makeLedger(clock);
    ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    assert.equal(ledger.snapshot().hosts['pool-1'].threadpoolStalledSince, clock.now());
    assert.equal(ledger.snapshot().hosts['pool-1'].evacuateFired, false);
  });

  it('an onEvacuate that throws does not escape the timer (reported through log)', () => {
    const clock = makeClock();
    const logs = [];
    const ledger = createHostHealthLedger({
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: (line) => logs.push(line),
      onEvacuate: () => { throw new Error('action exploded'); },
    });
    ledger.recordThreadpool('pool-1', { state: 'stalled', oldestPendingMs: 1000 });
    clock.advance(THREADPOOL_EVACUATE_MS);
    assert.doesNotThrow(() => clock.fireDue(), 'a throwing action must not escape the timer callback');
    assert.equal(logs.length, 1, 'the failure is REPORTED, not swallowed');
    assert.match(logs[0], /onEvacuate threw: action exploded/);
    assert.equal(ledger.snapshot().hosts['pool-1'].evacuateFired, true, 'the episode is still marked fired');
  });

  it('malformed input changes nothing', () => {
    const clock = makeClock();
    const { ledger, evacuations } = makeLedger(clock);
    assert.equal(ledger.recordThreadpool('', { state: 'stalled', oldestPendingMs: 99999 }), null);
    assert.equal(ledger.recordThreadpool(null, { state: 'stalled', oldestPendingMs: 99999 }), null);
    assert.equal(ledger.recordThreadpool('pool-1', { state: 'weird', oldestPendingMs: 99999 }), null);
    assert.equal(ledger.recordThreadpool('pool-1', null), null);
    assert.equal(ledger.recordThreadpool('pool-1', undefined), null);
    assert.equal(clock.pending().length, 0);
    assert.deepEqual(evacuations, []);
    assert.deepEqual(ledger.snapshot().hosts, {}, 'no entry is created for unknown-shaped frames');
  });
});
