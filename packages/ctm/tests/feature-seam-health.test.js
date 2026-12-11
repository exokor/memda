'use strict';

// Meta-test for lib/feature-seam-health.js: the
// honest flag-registry-seam health metric (distinct raw-read flag names that are also
// mediated by lib/server-config.js's seam, over the total distinct raw-read flag names in
// lint/flag-read-baseline.json). Proves the number is computed from the two real inputs
// (not hand-waved) and moves when a fixture's raw-baseline gains a seam-mediated name.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeSeamHealthPercent } = require('../lib/feature-seam-health');

test('computeSeamHealthPercent: 0% when no raw-read name is also seam-mediated', () => {
  const result = computeSeamHealthPercent({
    rawBaselineFiles: { 'a.js': ['CTM_FOO', 'CTM_BAR'], 'b.js': ['CTM_BAZ'] },
    seamNames: ['CTM_QUUX'],
  });
  assert.equal(result.totalRawNames, 3);
  assert.equal(result.seamMediatedCount, 0);
  assert.equal(result.healthPercent, 0);
});

test('computeSeamHealthPercent: moves when a fixture raw-baseline gains a seam-mediated name', () => {
  const seamNames = ['CTM_FOO', 'CTM_QUUX'];
  const before = computeSeamHealthPercent({
    rawBaselineFiles: { 'a.js': ['CTM_BAR'], 'b.js': ['CTM_BAZ'] },
    seamNames,
  });
  assert.equal(before.healthPercent, 0);

  // Simulate the raw-read baseline picking up a name that IS mediated by the
  // seam (server-config.js) — the real-world case a call site starts reading
  // via the seam somewhere while a raw read of the same name still exists
  // elsewhere too.
  const after = computeSeamHealthPercent({
    rawBaselineFiles: { 'a.js': ['CTM_BAR', 'CTM_FOO'], 'b.js': ['CTM_BAZ'] },
    seamNames,
  });
  assert.equal(after.totalRawNames, 3);
  assert.equal(after.seamMediatedCount, 1);
  assert.deepEqual(after.seamMediatedNames, ['CTM_FOO']);
  assert.ok(after.healthPercent > before.healthPercent, 'healthPercent must rise when a raw-baselined name becomes seam-mediated');
  assert.ok(Math.abs(after.healthPercent - 100 / 3) < 1e-9);
});

test('computeSeamHealthPercent: an empty raw baseline is 0% (not a divide-by-zero crash), never falsely 100%', () => {
  const result = computeSeamHealthPercent({ rawBaselineFiles: {}, seamNames: ['CTM_FOO'] });
  assert.equal(result.totalRawNames, 0);
  assert.equal(result.healthPercent, 0);
});

test('computeSeamHealthPercent: throws (never silently returns) on malformed inputs', () => {
  assert.throws(() => computeSeamHealthPercent({ rawBaselineFiles: null, seamNames: [] }));
  assert.throws(() => computeSeamHealthPercent({ rawBaselineFiles: {}, seamNames: null }));
});

test('feature-seam-health-lint: the real repo measures a small, non-zero, non-100 percentage from the two real inputs', () => {
  // Not a fixture — this is the real repo measurement: the registry
  // currently reports 100% while call-site migration onto the seam sits at ~1-2%.
  // eslint-disable-next-line global-require -- exercising the real CLI's measure()
  const { measure } = require('../bin/feature-seam-health-lint.js');
  const result = measure();
  assert.ok(result.totalRawNames > 0, 'the real flag-read-baseline.json must not be empty');
  assert.ok(result.healthPercent > 0, 'the real seam must mediate at least one raw-baselined name');
  assert.ok(result.healthPercent < 50, 'call-site migration onto the seam has not remotely happened yet');
});
