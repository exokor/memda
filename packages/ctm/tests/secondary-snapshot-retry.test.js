'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { reduceSecondarySnapshotRetry: reduceRetry } = require('../lib/secondary-snapshot-retry');

function reduceSecondarySnapshotRetry(previous, input = {}) {
  return reduceRetry(previous, {
    currentDirtyGeneration: input.dirtyGeneration,
    ...input,
  });
}

test('secondary snapshot retries are monotonic and one-shot within a dirty generation', () => {
  const first = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 7, attempt: 1, now: 1_000,
  });
  assert.equal(first.accepted, true);

  const repeated = reduceSecondarySnapshotRetry(first.state, {
    dirtyGeneration: 7, attempt: 1, now: 2_100,
  });
  assert.deepEqual(repeated, { accepted: false, reason: 'attempt-not-increasing', state: first.state });

  const second = reduceSecondarySnapshotRetry(first.state, {
    dirtyGeneration: 7, attempt: 2, now: 4_000,
  });
  assert.equal(second.accepted, true);

  const outOfOrder = reduceSecondarySnapshotRetry(second.state, {
    dirtyGeneration: 7, attempt: 1, now: 7_000,
  });
  assert.equal(outOfOrder.accepted, false);
  assert.equal(outOfOrder.reason, 'attempt-not-increasing');

  const third = reduceSecondarySnapshotRetry(second.state, {
    dirtyGeneration: 7, attempt: 3, now: 7_000,
  });
  assert.equal(third.accepted, true);
  assert.equal(reduceSecondarySnapshotRetry(third.state, {
    dirtyGeneration: 7, attempt: 3, now: 10_000,
  }).accepted, false, 'attempt three cannot be replayed indefinitely');
});

test('secondary snapshot retry validation rejects invalid attempts and rate bursts', () => {
  for (const attempt of [0, 4, 100, 1.5, Number.NaN]) {
    const decision = reduceSecondarySnapshotRetry(null, {
      dirtyGeneration: 1, attempt, now: 1_000,
    });
    assert.equal(decision.accepted, false);
    assert.equal(decision.reason, 'attempt-invalid');
  }

  const first = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 1, attempt: 1, now: 1_000,
  });
  const burst = reduceSecondarySnapshotRetry(first.state, {
    dirtyGeneration: 1, attempt: 2, now: 1_500, minIntervalMs: 1_000,
  });
  assert.equal(burst.accepted, false);
  assert.equal(burst.reason, 'rate-limited');
});

test('a greater dirty generation resets the finite retry sequence', () => {
  const old = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 7, attempt: 3, now: 1_000,
  });
  assert.equal(old.accepted, true);

  const stale = reduceSecondarySnapshotRetry(old.state, {
    dirtyGeneration: 6, attempt: 1, now: 4_000,
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'dirty-generation-stale');

  const reset = reduceSecondarySnapshotRetry(old.state, {
    dirtyGeneration: 8, attempt: 1, now: 4_000,
  });
  assert.equal(reset.accepted, true);
  assert.deepEqual(reset.state, {
    dirtyGeneration: 8,
    lastAttempt: 1,
    lastAt: 4_000,
  });
});

test('a greater dirty generation cannot bypass the per-session rate limit', () => {
  const first = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 1, attempt: 1, now: 1_000,
  });
  assert.equal(first.accepted, true);
  const burst = reduceSecondarySnapshotRetry(first.state, {
    dirtyGeneration: 2, attempt: 1, now: 1_500, minIntervalMs: 1_000,
  });
  assert.equal(burst.accepted, false);
  assert.equal(burst.reason, 'rate-limited');
  const later = reduceSecondarySnapshotRetry(first.state, {
    dirtyGeneration: 2, attempt: 1, now: 2_000, minIntervalMs: 1_000,
  });
  assert.equal(later.accepted, true);
  assert.equal(later.reason, 'generation-reset');
});

test('only the server current dirty generation can consume retry budget', () => {
  const prior = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 7, attempt: 1, now: 1_000,
  });
  assert.equal(prior.accepted, true);

  const historicalWalk = reduceRetry(prior.state, {
    dirtyGeneration: 8,
    currentDirtyGeneration: 10,
    attempt: 1,
    now: 2_100,
  });
  assert.equal(historicalWalk.accepted, false);
  assert.equal(historicalWalk.reason, 'dirty-generation-not-current');

  const current = reduceRetry(prior.state, {
    dirtyGeneration: 10,
    currentDirtyGeneration: 10,
    attempt: 1,
    now: 2_100,
  });
  assert.equal(current.accepted, true);
  assert.equal(current.reason, 'generation-reset');
});

test('a full retry ledger rejects new lineages instead of evicting replay tombstones', () => {
  const states = new Map();
  for (let index = 0; index < 64; index += 1) {
    const id = `session-${index}`;
    const decision = reduceSecondarySnapshotRetry(null, {
      dirtyGeneration: 1,
      attempt: 1,
      now: 1_000,
      capacityAvailable: states.size < 64,
    });
    assert.equal(decision.accepted, true);
    states.set(id, decision.state);
  }
  const overflow = reduceSecondarySnapshotRetry(null, {
    dirtyGeneration: 1,
    attempt: 1,
    now: 2_100,
    capacityAvailable: states.size < 64,
  });
  assert.equal(overflow.accepted, false);
  assert.equal(overflow.reason, 'ledger-capacity');

  const replay = reduceSecondarySnapshotRetry(states.get('session-0'), {
    dirtyGeneration: 1,
    attempt: 1,
    now: 2_100,
    capacityAvailable: false,
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.reason, 'attempt-not-increasing');
});
