'use strict';

const assert = require('assert');
const { test } = require('node:test');
const { createArchiveByteBudget, createArchiveBacklogBudget } = require('../lib/bounded-archive-budget');

test('archive byte budget admits bounded jobs and releases reservations', () => {
  const budget = createArchiveByteBudget({ maxBytes: 100, maxJobs: 2, maxQueue: 1 });
  const first = budget.tryReserve(60, { priority: 'demand' });
  assert.ok(first);
  assert.strictEqual(budget.tryReserve(50, { priority: 'prefetch' }), null);
  assert.deepStrictEqual(budget.snapshot(), { maxBytes: 100, reservedBytes: 60, activeJobs: 1, maxJobs: 2, queuedJobs: 0, maxQueue: 1 });
  budget.release(first);
  assert.deepStrictEqual(budget.snapshot(), { maxBytes: 100, reservedBytes: 0, activeJobs: 0, maxJobs: 2, queuedJobs: 0, maxQueue: 1 });
});

test('archive byte budget rejects invalid and duplicate releases', () => {
  const budget = createArchiveByteBudget({ maxBytes: 10 });
  assert.strictEqual(budget.tryReserve(0), null);
  const token = budget.tryReserve(10);
  assert.ok(token);
  budget.release(token);
  budget.release(token);
  assert.strictEqual(budget.snapshot().reservedBytes, 0);
});

test('writer backlog budget accounts pending and in-flight bytes until release', () => {
  const budget = createArchiveBacklogBudget({ maxBytes: 100 });
  const token = budget.tryReserve(80);
  assert.ok(token);
  assert.strictEqual(budget.tryReserve(21), null);
  assert.deepStrictEqual(budget.snapshot(), { maxBytes: 100, reservedBytes: 80, availableBytes: 20 });
  budget.release(token);
  assert.strictEqual(budget.snapshot().reservedBytes, 0);
});
