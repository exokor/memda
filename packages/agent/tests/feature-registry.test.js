'use strict';

// Covers
// tools/lib-feature-registry-core.js against a fresh instance (never the
// process-wide singleton exported by lib/feature-registry.js, which has
// already absorbed lib/feature-manifest.js's 400+ real declarations and
// would make id collisions/registration-order assertions unreliable). See
// packages/ctm/tests/feature-registry.test.js for the near-identical sibling.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createFeatureRegistry } = require('../../../tools/lib-feature-registry-core');

function registry(env = {}) {
  const warnings = [];
  const reg = createFeatureRegistry({ env, warn: (msg) => warnings.push(msg) });
  return { reg, warnings };
}

test('stable defaultOn:true resolves env !== \'0\' (unset -> true, "0" -> false, anything else -> true)', () => {
  const { reg } = registry({ CTM_TEST_STABLE_ON: undefined });
  reg.registerFeature({ id: 'stable_on', env: 'CTM_TEST_STABLE_ON', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg.feature('stable_on'), true, 'unset -> default true');

  const { reg: reg2 } = registry({ CTM_TEST_STABLE_ON: '0' });
  reg2.registerFeature({ id: 'stable_on', env: 'CTM_TEST_STABLE_ON', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg2.feature('stable_on'), false, '"0" opts out');

  const { reg: reg3 } = registry({ CTM_TEST_STABLE_ON: 'anything' });
  reg3.registerFeature({ id: 'stable_on', env: 'CTM_TEST_STABLE_ON', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg3.feature('stable_on'), true, 'any non-"0" value stays ON');
});

test('stable defaultOn:false (inverted-polarity ops-style gate) resolves env === \'1\'', () => {
  const { reg } = registry({ CTM_TEST_STABLE_OFF: undefined });
  reg.registerFeature({ id: 'stable_off', env: 'CTM_TEST_STABLE_OFF', stage: 'stable', defaultOn: false, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg.feature('stable_off'), false);

  const { reg: reg2 } = registry({ CTM_TEST_STABLE_OFF: '1' });
  reg2.registerFeature({ id: 'stable_off', env: 'CTM_TEST_STABLE_OFF', stage: 'stable', defaultOn: false, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg2.feature('stable_off'), true);
});

test('experimental resolves env === \'1\' and requires expires at registration', () => {
  const { reg } = registry({ CTM_TEST_EXP: '1' });
  reg.registerFeature({ id: 'exp_flag', env: 'CTM_TEST_EXP', stage: 'experimental', defaultOn: false, since: '2026-08-24', owner: 'test-owner', expires: '2026-09-30' });
  assert.equal(reg.feature('exp_flag'), true);

  const { reg: reg2 } = registry({});
  assert.throws(
    () => reg2.registerFeature({ id: 'exp_no_expiry', env: 'CTM_TEST_EXP2', stage: 'experimental', defaultOn: false, since: '2026-08-24', owner: 'test-owner' }),
    /expires is required/,
  );
});

test('ops stage requires a note at registration', () => {
  const { reg } = registry({});
  assert.throws(
    () => reg.registerFeature({ id: 'ops_no_note', env: 'CTM_TEST_OPS_NO_NOTE', stage: 'ops', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }),
    /note is required/,
  );
  assert.doesNotThrow(() => reg.registerFeature({ id: 'ops_with_note', env: 'CTM_TEST_OPS_NOTE', stage: 'ops', defaultOn: true, since: '2026-08-24', owner: 'test-owner', note: 'deliberate kill-switch' }));
});

test('removed stage always returns the burned-in defaultOn value and ignores env', () => {
  const { reg } = registry({ CTM_TEST_REMOVED: '1' });
  reg.registerFeature({ id: 'removed_flag', env: 'CTM_TEST_REMOVED', stage: 'removed', defaultOn: false, since: '2026-08-24', owner: 'test-owner' });
  assert.equal(reg.feature('removed_flag'), false, 'env=1 has no effect once removed');
});

test('removed stage warns exactly once via stderr when the env var is still set', () => {
  const { reg, warnings } = registry({ CTM_TEST_REMOVED_WARN: '1' });
  reg.registerFeature({ id: 'removed_warn', env: 'CTM_TEST_REMOVED_WARN', stage: 'removed', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  reg.feature('removed_warn');
  reg.feature('removed_warn');
  reg.feature('removed_warn');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CTM_TEST_REMOVED_WARN/);
  assert.match(warnings[0], /removed_warn/);
});

test('removed stage does NOT warn when the env var is unset', () => {
  const { reg, warnings } = registry({});
  reg.registerFeature({ id: 'removed_quiet', env: 'CTM_TEST_REMOVED_QUIET', stage: 'removed', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  reg.feature('removed_quiet');
  assert.equal(warnings.length, 0);
});

test('feature() throws on an unknown id', () => {
  const { reg } = registry({});
  assert.throws(() => reg.feature('does_not_exist'), /unknown feature id/);
});

test('featureValue() throws on an unknown id', () => {
  const { reg } = registry({});
  assert.throws(() => reg.featureValue('does_not_exist', 5), /unknown feature id/);
});

test('featureValue() delegates numeric tunables to intFlag semantics', () => {
  const { reg } = registry({ CTM_TEST_TUNABLE: '2500' });
  reg.registerFeature({ id: 'tunable_ms', env: 'CTM_TEST_TUNABLE', stage: 'ops', tunable: true, default: 1000, since: '2026-08-24', owner: 'test-owner', note: 'tunable' });
  assert.equal(reg.featureValue('tunable_ms'), 2500);

  const { reg: reg2 } = registry({});
  reg2.registerFeature({ id: 'tunable_ms', env: 'CTM_TEST_TUNABLE_UNSET', stage: 'ops', tunable: true, default: 1000, since: '2026-08-24', owner: 'test-owner', note: 'tunable' });
  assert.equal(reg2.featureValue('tunable_ms'), 1000, 'falls back to registered default when unset');
  assert.equal(reg2.featureValue('tunable_ms', 42), 42, 'explicit def overrides registered default');
});

test('featureSource: default | env | removed-noop for all three sources', () => {
  const { reg } = registry({ CTM_TEST_SRC_ENV: '0' });
  reg.registerFeature({ id: 'src_default', env: 'CTM_TEST_SRC_DEFAULT', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  reg.registerFeature({ id: 'src_env', env: 'CTM_TEST_SRC_ENV', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });
  reg.registerFeature({ id: 'src_removed', env: 'CTM_TEST_SRC_REMOVED', stage: 'removed', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });

  assert.equal(reg.featureSource('src_default'), 'default');
  assert.equal(reg.featureSource('src_env'), 'env');
  assert.equal(reg.featureSource('src_removed'), 'removed-noop');
});

test('registerFeature: id must be snake_case', () => {
  const { reg } = registry({});
  assert.throws(() => reg.registerFeature({ id: 'NotSnakeCase', env: 'CTM_TEST_BADID', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }), /snake_case/);
});

test('registerFeature: identical re-register is a no-op; conflicting re-register throws', () => {
  const { reg } = registry({});
  const spec = { id: 'dup_id', env: 'CTM_TEST_DUP', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' };
  reg.registerFeature(spec);
  assert.doesNotThrow(() => reg.registerFeature({ ...spec }));
  assert.throws(() => reg.registerFeature({ ...spec, defaultOn: false }), /conflicting re-register/);
});

test('listFeatures(): shape and per-stage filter', () => {
  const { reg } = registry({ CTM_TEST_LIST_A: '1' });
  reg.registerFeature({ id: 'list_a', env: 'CTM_TEST_LIST_A', stage: 'experimental', defaultOn: false, since: '2026-08-24', owner: 'test-owner', expires: '2026-09-30', doc: 'x' });
  reg.registerFeature({ id: 'list_b', env: 'CTM_TEST_LIST_B', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' });

  const all = reg.listFeatures();
  assert.equal(all.length, 2);
  const byId = Object.fromEntries(all.map((r) => [r.id, r]));
  assert.equal(byId.list_a.effective, true);
  assert.equal(byId.list_a.source, 'env');
  assert.equal(byId.list_b.effective, true);
  assert.equal(byId.list_b.source, 'default');

  const onlyStable = reg.listFeatures({ stage: 'stable' });
  assert.deepEqual(onlyStable.map((r) => r.id), ['list_b']);
});

test('expiredExperimentalEntries(): flags experimental entries past their expiry', () => {
  const { reg } = registry({});
  reg.registerFeature({ id: 'expired_one', env: 'CTM_TEST_EXPIRED', stage: 'experimental', defaultOn: false, since: '2026-01-01', owner: 'test-owner', expires: '2026-01-15' });
  reg.registerFeature({ id: 'not_expired', env: 'CTM_TEST_NOT_EXPIRED', stage: 'experimental', defaultOn: false, since: '2026-08-01', owner: 'test-owner', expires: '2099-01-01' });
  const expired = reg.expiredExperimentalEntries({ now: new Date('2026-08-24') });
  assert.deepEqual(expired, ['expired_one']);
});

test('the real memda registry (lib/feature-registry.js + lib/feature-manifest.js) loads without error and meets the scale bar', () => {
  const real = require('../lib/feature-registry');
  const list = real.listFeatures();
  // sanity bar that the real manifest loaded, not a ratchet — removing dead flags must never fail this test
  assert.ok(list.length >= 300, `expected >= 300 memda features, got ${list.length}`);
  const stages = new Set(list.map((f) => f.stage));
  for (const s of stages) assert.ok(['experimental', 'stable', 'ops', 'removed'].includes(s));
});
