'use strict';

// ctm-db-worker OOM containment. lib/db-owner-oom-backoff.js tracks consecutive
// memory-limit-shaped worker deaths and halves tracked batch sizes (harvestMaxFiles,
// pendingUpdatesLimit) on the SECOND consecutive death — floored, and never auto-restored by a
// later success (only a fresh backoff instance, i.e. a restart, resets it).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDbOwnerOomBackoff } = require('../lib/db-owner-oom-backoff');

test('first death does not halve; second consecutive death halves once', () => {
  const logs = [];
  const backoff = createDbOwnerOomBackoff({ logger: { error: (...a) => logs.push(a.join(' ')) } });
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 2);

  backoff.recordDeath();
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 2, 'one death must not halve yet');

  backoff.recordDeath();
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 1, 'second consecutive death halves 2 -> 1');
  assert.ok(logs.some((l) => l.includes('OOM x2') && l.includes('halving batch')),
    `expected an OOM x2 halving log line, got: ${JSON.stringify(logs)}`);
});

test('halving floors at the given minimum and never goes to zero', () => {
  const backoff = createDbOwnerOomBackoff({ logger: { error: () => {} } });
  backoff.recordDeath();
  backoff.recordDeath(); // halving #1: 100 -> 50
  backoff.recordDeath();
  backoff.recordDeath(); // halving #2: 50 -> 25
  backoff.recordDeath();
  backoff.recordDeath(); // halving #3: 25 -> 12
  for (let i = 0; i < 20; i++) backoff.recordDeath(); // many more halvings
  assert.equal(backoff.getBatchSize('pendingUpdatesLimit', 100, 10), 10,
    'must never shrink below the floor');
});

test('two independently-registered batch names both shrink from the same OOM streak', () => {
  const backoff = createDbOwnerOomBackoff({ logger: { error: () => {} } });
  backoff.recordDeath();
  backoff.recordDeath();
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 1);
  assert.equal(backoff.getBatchSize('pendingUpdatesLimit', 100, 10), 50);
});

test('a recovered streak (recordSuccess) does not undo an already-applied halving', () => {
  const backoff = createDbOwnerOomBackoff({ logger: { error: () => {} } });
  backoff.recordDeath();
  backoff.recordDeath(); // halving #1 applied
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 1);

  backoff.recordSuccess(); // worker recovered — breaks the CONSECUTIVE streak
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 1,
    'a recovery must not restore the halved batch size — only a restart does');

  // A single, isolated death after recovery must not immediately re-halve (streak reset to 1).
  backoff.recordDeath();
  assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 1);
});

test('disabled via CTM_DBWORKER_OOM_BACKOFF=0 never halves', () => {
  const prev = process.env.CTM_DBWORKER_OOM_BACKOFF;
  process.env.CTM_DBWORKER_OOM_BACKOFF = '0';
  try {
    const backoff = createDbOwnerOomBackoff({ logger: { error: () => {} } });
    for (let i = 0; i < 10; i++) backoff.recordDeath();
    assert.equal(backoff.getBatchSize('harvestMaxFiles', 2, 1), 2);
    assert.equal(backoff.getStatus().enabled, false);
  } finally {
    if (prev === undefined) delete process.env.CTM_DBWORKER_OOM_BACKOFF;
    else process.env.CTM_DBWORKER_OOM_BACKOFF = prev;
  }
});

test('getStatus reports consecutiveDeaths and halvings', () => {
  const backoff = createDbOwnerOomBackoff({ logger: { error: () => {} } });
  backoff.recordDeath();
  assert.deepEqual(backoff.getStatus(), { enabled: true, consecutiveDeaths: 1, halvings: 0, threshold: 2 });
  backoff.recordDeath();
  assert.deepEqual(backoff.getStatus(), { enabled: true, consecutiveDeaths: 2, halvings: 1, threshold: 2 });
});
