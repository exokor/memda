'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { isInteractiveRun, resolveRunTimeoutMs } = require('../coding-orchestrator');

test('isInteractiveRun defaults to interactive when no flags are set (CTM default)', () => {
  assert.equal(isInteractiveRun({}), true);
});

test('isInteractiveRun is false for headless or benchmark runs', () => {
  assert.equal(isInteractiveRun({ headless: true }), false);
  assert.equal(isInteractiveRun({ benchmark: true }), false);
});

test('isInteractiveRun honors an explicit interactive flag over headless/benchmark', () => {
  assert.equal(isInteractiveRun({ interactive: true, headless: true }), true);
  assert.equal(isInteractiveRun({ interactive: false }), false);
});

test('resolveRunTimeoutMs stays consistent with the predicate', () => {
  assert.equal(resolveRunTimeoutMs({}), 0);                 // interactive → no deadline
  assert.equal(resolveRunTimeoutMs({ headless: true }), 300000); // headless → 300s cap
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 1234 }), 1234);  // explicit wins
});
