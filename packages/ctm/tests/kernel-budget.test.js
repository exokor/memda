'use strict';

// deriveInnerBudget canonizes the hand-derived fix —
// see server.js `_getHeadlessViewportRead`'s `queueWaitTimeoutMs: Math.max(50, Math.floor(timeoutMs * 0.6))`.
// This file is RED before lib/kernel/budget.js exists.

const assert = require('node:assert/strict');
const test = require('node:test');
const { deriveInnerBudget } = require('../lib/kernel');

test('deriveInnerBudget: throws TypeError on non-finite/non-positive callerMs', () => {
  for (const bad of [undefined, null, NaN, Infinity, -Infinity, 0, -5, 'x', {}]) {
    assert.throws(() => deriveInnerBudget(bad), TypeError, `callerMs=${bad} should throw`);
  }
});

test('deriveInnerBudget: property test — result < callerMs and >= min(floorMs, callerMs-1) for canonical inputs', () => {
  for (const callerMs of [51, 100, 900, 2000, 600000]) {
    const result = deriveInnerBudget(callerMs);
    assert.ok(Number.isInteger(result), `result must be an integer, got ${result}`);
    assert.ok(result < callerMs, `deriveInnerBudget(${callerMs}) = ${result} must be < callerMs`);
    assert.ok(
      result >= Math.min(50, callerMs - 1),
      `deriveInnerBudget(${callerMs}) = ${result} must be >= min(floorMs, callerMs-1)`
    );
  }
});

test('deriveInnerBudget: characterization — matches the pre-existing hand-derived formula at the server.js site', () => {
  // server.js: queueWaitTimeoutMs = Math.max(50, Math.floor(timeoutMs * 0.6))
  for (const timeoutMs of [51, 100, 900, 2000, 15000]) {
    const legacy = Math.max(50, Math.floor(timeoutMs * 0.6));
    assert.equal(deriveInnerBudget(timeoutMs), legacy, `mismatch at timeoutMs=${timeoutMs}`);
  }
});

test('deriveInnerBudget: respects a custom fraction/floorMs/reserveMs', () => {
  assert.equal(deriveInnerBudget(1000, { fraction: 0.5 }), 500);
  assert.equal(deriveInnerBudget(1000, { floorMs: 800 }), 800);
  assert.equal(deriveInnerBudget(1000, { reserveMs: 100 }), 600);
});

test('deriveInnerBudget: never returns callerMs or above even under a large floorMs', () => {
  const result = deriveInnerBudget(60, { floorMs: 10000 });
  assert.ok(result < 60, `result ${result} must be < 60`);
});

test('deriveInnerBudget: edge case callerMs=1 still returns strictly less than callerMs', () => {
  const result = deriveInnerBudget(1);
  assert.ok(result < 1, `result ${result} must be < 1`);
  assert.ok(result >= 0);
});
