'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createInteractionConvergenceBudget } = require('../lib/interaction-convergence-budget');

test('fingerprint changes do not reset an interaction attempt budget', () => {
  const budget = createInteractionConvergenceBudget({ maxAttempts: 3 });
  assert.equal(budget.claim('card-1', 'fp-a').allowed, true);
  assert.equal(budget.claim('card-1', 'fp-b').allowed, true);
  assert.equal(budget.claim('card-1', 'fp-c').allowed, true);
  const exhausted = budget.claim('card-1', 'fp-d');
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.attempts, 3);
});
test('a new interaction receives a fresh independent budget', () => {
  const budget = createInteractionConvergenceBudget({ maxAttempts: 1 });
  assert.equal(budget.claim('card-1', 'fp-a').allowed, true);
  assert.equal(budget.claim('card-1', 'fp-b').allowed, false);
  assert.equal(budget.claim('card-2', 'fp-a').allowed, true);
});
