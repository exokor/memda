'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPendingClientRegistry } = require('../lib/state-sync/pending-client-registry');

test('pending registry expires ghost sessions and recovers all capacity', () => {
  let now = 1000;
  const registry = createPendingClientRegistry({
    now: () => now,
    ttlMs: 30000,
    maxSessions: 512,
    maxClientsPerSession: 32,
  });
  for (let index = 0; index < 512; index += 1) {
    assert.equal(registry.remember({
      sessionId: `ghost-${index}`, clientId: `client-${index}`, socketGeneration: 1,
    }).accepted, true);
  }
  assert.equal(registry.remember({
    sessionId: 'legitimate', clientId: 'focused', socketGeneration: 1,
  }).reason, 'pending-session-capacity');
  now += 30001;
  assert.equal(registry.remember({
    sessionId: 'legitimate', clientId: 'focused', socketGeneration: 1,
  }).accepted, true);
  const snapshot = registry.snapshot();
  assert.equal(snapshot.sessions, 1);
  assert.equal(snapshot.clients, 1);
  assert.equal(snapshot.oldestAgeMs, 0);
  assert.equal(snapshot.counters.expired, 512);
});

test('pending registry never attaches expired ownership and replaces older generations', () => {
  let now = 10;
  const registry = createPendingClientRegistry({ now: () => now, ttlMs: 30 });
  registry.remember({ sessionId: 's', clientId: 'c', socketGeneration: 1 });
  registry.remember({ sessionId: 's', clientId: 'c', socketGeneration: 2 });
  assert.deepEqual(registry.take('s'), [{ clientId: 'c', socketGeneration: 2 }]);

  registry.remember({ sessionId: 'late', clientId: 'c', socketGeneration: 3 });
  now = 41;
  assert.deepEqual(registry.take('late'), []);
  assert.equal(registry.snapshot().sessions, 0);
});
