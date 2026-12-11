'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalSnapshotBudget } = require('../lib/terminal-snapshot-budget');

test('terminal snapshot budget evicts LRU unprotected sessions by bytes', () => {
  const evicted = [];
  const budget = createTerminalSnapshotBudget({
    maxBytes: 8,
    maxEntryBytes: 6,
    onEvict: (id, reason) => evicted.push([id, reason]),
  });
  assert.equal(budget.admit('a', 5), true);
  assert.equal(budget.admit('b', 4), true);
  assert.deepEqual(evicted, [['a', 'byte-budget']]);
  assert.equal(budget.has('a'), false);
  assert.equal(budget.has('b'), true);
  assert.equal(budget.status().bytes, 4);
});

test('visible or resumable snapshots are protected while alternatives exist', () => {
  const evicted = [];
  const budget = createTerminalSnapshotBudget({ maxBytes: 8, maxEntryBytes: 6, onEvict: (id) => evicted.push(id) });
  budget.admit('visible', 4, { protected: true });
  budget.admit('idle', 4);
  budget.admit('next', 4);
  assert.deepEqual(evicted, ['idle']);
  assert.equal(budget.has('visible'), true);
  assert.equal(budget.has('next'), true);
});

test('oversized terminal snapshots are rejected and observable', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 8, maxEntryBytes: 4 });
  assert.equal(budget.admit('giant', 5), false);
  assert.deepEqual(budget.status(), {
    entries: 0,
    bytes: 0,
    highWaterBytes: 0,
    maxBytes: 8,
    maxEntryBytes: 4,
    evictions: 0,
    oversizedRejections: 1,
    rejectedEntryBytes: 5,
    protectedBytes: 0,
    pressureEvictions: 0,
    // Protected-set eviction telemetry. An oversized entry is refused by the
    // maxEntryBytes gate before the protected path is reached, so both stay 0 here.
    protectedRejections: 0,
    protectedEvictions: 0,
  });
});

test('capacity-pressure shrink preserves protected snapshots and evicts idle bytes', () => {
  const evicted = [];
  const budget = createTerminalSnapshotBudget({
    maxBytes: 16,
    maxEntryBytes: 8,
    onEvict: (id, reason) => evicted.push([id, reason]),
  });
  budget.admit('active', 6, { protected: true });
  budget.admit('idle-a', 4);
  budget.admit('idle-b', 4);
  assert.deepEqual(budget.shrinkToBytes(7), { beforeBytes: 14, afterBytes: 6, evicted: 2 });
  assert.deepEqual(evicted, [['idle-a', 'capacity-pressure'], ['idle-b', 'capacity-pressure']]);
  assert.equal(budget.status().pressureEvictions, 2);
});

// IncludeProtected behavior table. Default/warn-tier callers never pass
// includeProtected, so protected entries stay untouchable exactly as they always have (the
// test above already covers that). This table exercises the NEW critical-tier fallback.
test('shrinkToBytes without includeProtected (warn tier) leaves protected entries fully immune even when they are the only bytes left', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 100, maxEntryBytes: 20 });
  budget.admit('p1', 6, { protected: true });
  budget.admit('p2', 6, { protected: true });
  const result = budget.shrinkToBytes(0);
  assert.deepEqual(result, { beforeBytes: 12, afterBytes: 12, evicted: 0 }, 'protected-only budget must not move at all without includeProtected');
  assert.equal(budget.has('p1'), true);
  assert.equal(budget.has('p2'), true);
});

test('shrinkToBytes({includeProtected:true}) (critical tier) falls back to oldest-protected-first once unprotected entries are exhausted', () => {
  const evicted = [];
  const budget = createTerminalSnapshotBudget({
    maxBytes: 100,
    maxEntryBytes: 20,
    onEvict: (id, reason) => evicted.push([id, reason]),
  });
  budget.admit('idle', 4); // unprotected, admitted first
  budget.admit('p-old', 6, { protected: true }); // protected, oldest
  budget.admit('p-new', 6, { protected: true }); // protected, newest -- must survive longest

  // Target so low that even after the one unprotected entry is gone, bytes are still over
  // target -- only reachable by falling into the protected set. 6 is exactly bytes-after-
  // evicting-idle-and-p-old, so the loop stops there instead of also taking p-new.
  const result = budget.shrinkToBytes(6, { includeProtected: true });
  assert.equal(result.beforeBytes, 16);
  assert.equal(result.afterBytes, 6, 'stops once at/under target: unprotected (4) + oldest protected (6) evicted, newest protected (6) survives');
  assert.equal(result.evicted, 2);
  assert.deepEqual(evicted, [['idle', 'capacity-pressure'], ['p-old', 'capacity-pressure']], 'unprotected evicted first, then protected oldest-first -- newest protected never touched');
  assert.equal(budget.has('idle'), false);
  assert.equal(budget.has('p-old'), false);
  assert.equal(budget.has('p-new'), true, 'the newest protected entry survives even a critical-tier shrink once the target is met');
  assert.equal(budget.status().protectedEvictions, 1);
});

test('includeProtected:true can drain everything, including every protected entry, when the target demands it', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 100, maxEntryBytes: 20 });
  budget.admit('p1', 6, { protected: true });
  budget.admit('p2', 6, { protected: true });
  const result = budget.shrinkToBytes(0, { includeProtected: true });
  assert.deepEqual(result, { beforeBytes: 12, afterBytes: 0, evicted: 2 });
  assert.equal(budget.has('p1'), false);
  assert.equal(budget.has('p2'), false);
});
