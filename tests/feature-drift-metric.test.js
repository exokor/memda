'use strict';

// The registry's drift counter
// and health%/potentially-stale derivations, against a fresh instance (never
// the process-wide singleton — see feature-registry.test.js for why).
//
// The CTM and Memda copies of this file both
// required the SAME root tools/lib-feature-registry-core.js and
// tools/lib-feature-drift-sink.js (via a two-levels-up path) and differed only
// by a comment — running either copy exercised the identical shared module,
// so they were a true duplicate rather than a per-project test. One copy
// lives here now; both project copies were deleted.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createFeatureRegistry } = require('../tools/lib-feature-registry-core');
const { driftReporter, getDriftRecords, __clearDriftRecords } = require('../tools/lib-feature-drift-sink');

function registry(env = {}) {
  return createFeatureRegistry({ env, warn: () => {} });
}

test('driftEntries: empty when every non-removed flag resolves to its declared default', () => {
  const reg = registry({});
  reg.registerFeature({
    id: 'stable_on', env: 'CTM_TEST_DRIFT_STABLE', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  reg.registerFeature({
    id: 'tunable', env: 'CTM_TEST_DRIFT_TUNABLE', stage: 'ops', tunable: true, default: 10, since: '2020-01-01', owner: 'test-owner', note: 'tunable',
  });
  assert.deepEqual(reg.driftEntries(), []);
});

test('driftEntries: a stable flag flipped OFF via env is drift; a removed flag never counts', () => {
  const reg = registry({ CTM_TEST_DRIFT_STABLE: '0', CTM_TEST_DRIFT_REMOVED: '1' });
  reg.registerFeature({
    id: 'stable_on', env: 'CTM_TEST_DRIFT_STABLE', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  reg.registerFeature({
    id: 'removed_flag', env: 'CTM_TEST_DRIFT_REMOVED', stage: 'removed', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  const drifted = reg.driftEntries();
  assert.equal(drifted.length, 1);
  assert.equal(drifted[0].id, 'stable_on');
  assert.equal(drifted[0].value, false);
  assert.equal(drifted[0].defaultValue, true);
});

test('emitDrift(reporter) calls reporter.count("feature.drift", {env, value}) once per drifted entry', () => {
  const reg = registry({ CTM_TEST_DRIFT_A: '0', CTM_TEST_DRIFT_B: '0' });
  reg.registerFeature({
    id: 'a', env: 'CTM_TEST_DRIFT_A', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  reg.registerFeature({
    id: 'b', env: 'CTM_TEST_DRIFT_B', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  const calls = [];
  reg.emitDrift({ count: (name, fields) => calls.push({ name, fields }) });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, 'feature.drift');
  assert.deepEqual(new Set(calls.map((c) => c.fields.env)), new Set(['CTM_TEST_DRIFT_A', 'CTM_TEST_DRIFT_B']));
});

test('the shared drift sink (tools/lib-feature-drift-sink.js) records shape {env, value, ts} and is readable via getDriftRecords', () => {
  __clearDriftRecords();
  const reg = registry({ CTM_TEST_DRIFT_SINK: '0' });
  reg.registerFeature({
    id: 'sink_flag', env: 'CTM_TEST_DRIFT_SINK', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  reg.emitDrift(driftReporter);
  const records = getDriftRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0].env, 'CTM_TEST_DRIFT_SINK');
  assert.equal(records[0].value, false);
  assert.equal(typeof records[0].ts, 'number');
  __clearDriftRecords();
});

test('potentiallyStaleEntries: only counts non-removed entries whose expires date has passed; healthPercent derives from it', () => {
  const reg = registry({});
  reg.registerFeature({
    id: 'fresh', env: 'CTM_TEST_HEALTH_FRESH', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  reg.registerFeature({
    id: 'lapsed', env: 'CTM_TEST_HEALTH_LAPSED', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner', expires: '2020-02-01',
  });
  reg.registerFeature({
    id: 'lapsed_removed', env: 'CTM_TEST_HEALTH_LAPSED_REMOVED', stage: 'removed', defaultOn: true, since: '2020-01-01', owner: 'test-owner', expires: '2020-02-01',
  });
  const stale = reg.potentiallyStaleEntries();
  assert.deepEqual(stale, ['lapsed']);
  assert.equal(reg.healthPercent(), (3 - 1) / 3 * 100);
});

test('registering a fixture flag past expires with stage stable (not experimental) does NOT throw at registration, but lowers health%', () => {
  const reg = registry({});
  reg.registerFeature({
    id: 'ok', env: 'CTM_TEST_AC4A_OK', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner',
  });
  assert.equal(reg.healthPercent(), 100);
  reg.registerFeature({
    id: 'past_expiry', env: 'CTM_TEST_AC4A_EXPIRED', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner', expires: '2020-02-01',
  });
  assert.ok(reg.healthPercent() < 100, 'health% must drop once a non-removed entry has a lapsed expires');
  assert.deepEqual(reg.potentiallyStaleEntries(), ['past_expiry']);
});
