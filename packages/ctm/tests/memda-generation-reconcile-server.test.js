'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  ACTIVE_HEARTBEAT_DEADLINE,
  nextHeartbeatDeadline,
  shouldBroadcastHeartbeat,
} = require('../lib/memda-generation-reconcile');

test('running work keeps the authoritative heartbeat active', () => {
  assert.equal(nextHeartbeatDeadline({ running: true, now: 1_000 }), ACTIVE_HEARTBEAT_DEADLINE);
  assert.equal(shouldBroadcastHeartbeat({ running: true, deadline: 0, now: 100_000 }), true);
});

test('the first idle heartbeat starts a finite grace without extending it', () => {
  const firstIdle = nextHeartbeatDeadline({
    running: false,
    current: ACTIVE_HEARTBEAT_DEADLINE,
    now: 1_000,
    graceMs: 90_000,
    heartbeat: true,
  });
  assert.equal(firstIdle, 91_000);
  assert.equal(nextHeartbeatDeadline({
    running: false,
    current: firstIdle,
    now: 31_000,
    graceMs: 90_000,
    heartbeat: true,
  }), firstIdle, 'periodic zero-work heartbeats must not renew their own deadline');
  assert.equal(shouldBroadcastHeartbeat({ running: false, deadline: firstIdle, now: 91_000 }), true);
  assert.equal(shouldBroadcastHeartbeat({ running: false, deadline: firstIdle, now: 91_001 }), false);
});

test('a normal work-state update starts a fresh idle grace period', () => {
  assert.equal(nextHeartbeatDeadline({
    running: false,
    current: 5_000,
    now: 20_000,
    graceMs: 90_000,
    heartbeat: false,
  }), 110_000);
});
