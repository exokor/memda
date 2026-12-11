'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const ClientHealth = require('../public/js/client-health-main');

test('client health retains bounded atomic handoff counters without terminal payloads', () => {
  const sessionId = `lease-metrics-${Date.now()}`;
  ClientHealth.recordStateSync({
    sessionId,
    clientId: 'client',
    socketGeneration: 2,
    stage: 'state_sync_atomic_handoff_started',
    seq: 7,
    atomicLeaseAgeMs: 12,
  });
  ClientHealth.recordStateSync({
    sessionId,
    clientId: 'client',
    socketGeneration: 2,
    stage: 'state_sync_atomic_handoff_closed',
    seq: 8,
    atomicLeaseAgeMs: 19,
  });
  const row = ClientHealth._stateSyncSnapshot().find(value => value.sessionId === sessionId);
  assert.equal(row.atomicHandoffStarted, 1);
  assert.equal(row.atomicHandoffClosed, 1);
  assert.equal(row.atomicOrphanDetected, 0);
  assert.equal(row.atomicLeaseAgeMs, 19);
  assert.equal(Object.hasOwn(row, 'ansiPatch'), false);
});
