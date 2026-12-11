'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createVisibleRevisionMarginalCoalescer,
  MARGINAL_MISS_THRESHOLD_MS,
} = require('../lib/visible-revision-marginal-coalescer');
const { routeVisibleRevisionIncident } = require('../lib/visible-revision-marginal-router');

function createFakeClock() {
  let currentMs = 0;
  const timers = [];
  return {
    now: () => currentMs,
    setTimer: (cb, ms) => {
      const handle = { at: currentMs + ms, cb, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => { if (handle) handle.cleared = true; },
    advance(ms) {
      currentMs += ms;
      for (const handle of timers.slice()) {
        if (!handle.cleared && handle.at <= currentMs) {
          handle.cleared = true;
          handle.cb();
        }
      }
    },
  };
}

test('3 marginal misses in 60s coalesce into 1 row with {count:3}', () => {
  const clock = createFakeClock();
  const emitted = [];
  const coalescer = createVisibleRevisionMarginalCoalescer({
    emit: (sessionId, details) => emitted.push({ sessionId, details }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  coalescer.recordMarginal('s1', 60);
  clock.advance(10_000);
  coalescer.recordMarginal('s1', 90);
  clock.advance(10_000);
  coalescer.recordMarginal('s1', 40);
  assert.equal(emitted.length, 0);

  clock.advance(60_000);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].sessionId, 's1');
  assert.equal(emitted[0].details.count, 3);
  assert.equal(emitted[0].details.maxAgeMs, 90);
});

test('a 200ms miss (>= threshold) still gets an immediate row, not coalesced', () => {
  const clock = createFakeClock();
  const coalescer = createVisibleRevisionMarginalCoalescer({
    emit: () => { throw new Error('should not coalesce a genuine miss'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeVisibleRevisionIncident({
    incident: { sessionId: 's1', boundaryAgeMs: 200 },
    coalesceEnabled: true,
    marginalMissThresholdMs: MARGINAL_MISS_THRESHOLD_MS,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    coalescer,
  });
  assert.equal(result, 'immediate');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].event, 'visible-revision-stall');
  assert.equal(coalescer.pendingCount(), 0);
});

test('a marginal miss (< threshold) is coalesced, not recorded immediately', () => {
  const clock = createFakeClock();
  const coalescer = createVisibleRevisionMarginalCoalescer({
    emit: () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeVisibleRevisionIncident({
    incident: { sessionId: 's1', boundaryAgeMs: 90 },
    coalesceEnabled: true,
    marginalMissThresholdMs: MARGINAL_MISS_THRESHOLD_MS,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    coalescer,
  });
  assert.equal(result, 'coalesced');
  assert.equal(recorded.length, 0);
  assert.equal(coalescer.pendingCount(), 1);
});

test('flag off (coalesceEnabled=false) restores an immediate row for every incident, marginal or not', () => {
  const clock = createFakeClock();
  const coalescer = createVisibleRevisionMarginalCoalescer({
    emit: () => { throw new Error('should not be reached with coalescing disabled'); },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const recorded = [];
  const result = routeVisibleRevisionIncident({
    incident: { sessionId: 's1', boundaryAgeMs: 40 },
    coalesceEnabled: false,
    marginalMissThresholdMs: MARGINAL_MISS_THRESHOLD_MS,
    recordDiagnostic: (sessionId, event, details) => recorded.push({ sessionId, event, details }),
    coalescer,
  });
  assert.equal(result, 'immediate');
  assert.equal(recorded.length, 1);
  assert.equal(coalescer.pendingCount(), 0);
});

test('flushAll drains an open window without dropping the count', () => {
  const clock = createFakeClock();
  const emitted = [];
  const coalescer = createVisibleRevisionMarginalCoalescer({
    emit: (sessionId, details) => emitted.push({ sessionId, details }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  coalescer.recordMarginal('s1', 10);
  coalescer.recordMarginal('s2', 20);
  coalescer.flushAll();
  assert.equal(emitted.length, 2);
  assert.equal(coalescer.pendingCount(), 0);
});
