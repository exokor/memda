'use strict';

// computeDeliveryBudget()'s invariants hold for
// all constant combinations — the binding acceptance criterion is
// invariant-shaped ("a unit test asserts leaseTtlMs ≥ deadlineMs and that
// attempts samples fit"), not a hard-coded magic number (see
// lib/approval-budget.js's own header comment for why this suite does not
// assert the illustrative "4600/6100" figures verbatim).

const test = require('node:test');
const assert = require('node:assert/strict');

const { computeDeliveryBudget } = require('../lib/approval-budget');

test('defaults: leaseTtlMs >= deadlineMs, and attempts TWO-SAMPLE attempts fit inside deadlineMs', () => {
  const budget = computeDeliveryBudget();
  assert.ok(budget.leaseTtlMs >= budget.deadlineMs, `leaseTtlMs(${budget.leaseTtlMs}) must be >= deadlineMs(${budget.deadlineMs})`);
  // The unit that must fit is a whole ATTEMPT (two samples + the
  // stability gap), not a single sample — that mis-pricing is what made
  // attempt 2 unable to finish inside the old 4350ms deadline.
  assert.equal(budget.samplesPerAttempt, 2);
  assert.equal(budget.stabilityGapMs, 150);
  assert.equal(budget.attemptCostMs, (2 * 1000) + 150);
  assert.ok(budget.attempts * budget.attemptCostMs <= budget.deadlineMs,
    'the default 3 two-sample attempts must fit inside the deadline');
  assert.equal(budget.attempts, 3);
  assert.deepEqual(budget.retryDelaysMs, [250, 750]);
});

// The formula now prices the TWO-SAMPLE stability
// protocol actually runs. Pinned here so a future accidental
// formula change is caught immediately. (Pre-fix: 4350/5850, which could not
// fit its own attempt 2 at 1000ms samples; the earlier
// "(= 4600)"/"(= 6100)" illustration was a separate arithmetic slip, now
// corrected to these numbers.)
test('defaults are pinned exactly: deadlineMs=7800, leaseTtlMs=9300', () => {
  const budget = computeDeliveryBudget();
  assert.equal(budget.deadlineMs, 7800);
  assert.equal(budget.leaseTtlMs, 9300);
});

test('deadlineMs formula: attempts*(samplesPerAttempt*sampleTimeoutMs + stabilityGapMs) + sum(retryDelaysMs) + approveDelayMs + marginMs', () => {
  const budget = computeDeliveryBudget({
    attempts: 3, sampleTimeoutMs: 1000, samplesPerAttempt: 2, stabilityGapMs: 150,
    retryDelaysMs: [250, 750], approveDelayMs: 100, verifyWindowMs: 500, marginMs: 250,
  });
  assert.equal(budget.deadlineMs, (3 * ((2 * 1000) + 150)) + (250 + 750) + 100 + 250);
});

test('regression: the DEFAULT budget fits two 1200ms samples on attempt 2 without any scheduleTimeoutMs override', () => {
  const budget = computeDeliveryBudget({ sampleTimeoutMs: 1200 });
  // Attempt 2 must be able to START and FINISH inside the deadline.
  assert.ok(2 * budget.attemptCostMs <= budget.deadlineMs,
    `two full attempts (${2 * budget.attemptCostMs}ms) must fit inside deadlineMs(${budget.deadlineMs})`);
});

test('leaseTtlMs formula: deadlineMs + verifyWindowMs + sampleTimeoutMs', () => {
  const budget = computeDeliveryBudget({
    attempts: 3, sampleTimeoutMs: 1000, samplesPerAttempt: 2, stabilityGapMs: 150,
    retryDelaysMs: [250, 750],
    approveDelayMs: 100, verifyWindowMs: 500, marginMs: 250,
  });
  assert.equal(budget.leaseTtlMs, budget.deadlineMs + 500 + 1000);
});

const table = [
  { attempts: 1, sampleTimeoutMs: 500, retryDelaysMs: [], approveDelayMs: 50, verifyWindowMs: 200, marginMs: 50 },
  { attempts: 5, sampleTimeoutMs: 800, retryDelaysMs: [100, 200, 300, 400], approveDelayMs: 0, verifyWindowMs: 1000, marginMs: 0 },
  { attempts: 2, sampleTimeoutMs: 1500, retryDelaysMs: [500], approveDelayMs: 100, verifyWindowMs: 500, marginMs: 250 },
  {}, // pure defaults
];

test('invariants hold across a table of constant combinations', () => {
  for (const overrides of table) {
    const budget = computeDeliveryBudget(overrides);
    assert.ok(Number.isFinite(budget.deadlineMs) && budget.deadlineMs > 0);
    assert.ok(Number.isFinite(budget.leaseTtlMs) && budget.leaseTtlMs > 0);
    assert.ok(budget.leaseTtlMs >= budget.deadlineMs, `leaseTtlMs must be >= deadlineMs for ${JSON.stringify(overrides)}`);
    assert.ok(
      budget.attempts * budget.attemptCostMs <= budget.deadlineMs,
      `attempts*attemptCostMs must fit inside deadlineMs for ${JSON.stringify(overrides)}`,
    );
  }
});

test('never a hard-coded 2000ms literal — overriding every input changes both outputs', () => {
  const defaults = computeDeliveryBudget();
  const overridden = computeDeliveryBudget({ attempts: 10, sampleTimeoutMs: 2000 });
  assert.notEqual(overridden.deadlineMs, defaults.deadlineMs);
  assert.notEqual(overridden.leaseTtlMs, defaults.leaseTtlMs);
});

test('degenerate/garbage inputs are clamped, never NaN or negative', () => {
  const budget = computeDeliveryBudget({
    attempts: 0, sampleTimeoutMs: -5, samplesPerAttempt: -3, stabilityGapMs: NaN,
    retryDelaysMs: 'not-an-array',
    approveDelayMs: NaN, verifyWindowMs: -1, marginMs: undefined,
  });
  assert.ok(budget.samplesPerAttempt >= 1);
  assert.ok(budget.stabilityGapMs >= 0);
  assert.ok(Number.isFinite(budget.deadlineMs) && budget.deadlineMs >= 0);
  assert.ok(Number.isFinite(budget.leaseTtlMs) && budget.leaseTtlMs >= 0);
  assert.ok(budget.attempts >= 1);
  assert.deepEqual(budget.retryDelaysMs, []);
});

test('the returned object is frozen (no accidental mutation of a shared default)', () => {
  const budget = computeDeliveryBudget();
  assert.ok(Object.isFrozen(budget));
  assert.ok(Object.isFrozen(budget.retryDelaysMs));
});
