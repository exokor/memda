'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  ROUTING_REASONS,
  ALL_REASONS,
  isValidReason,
  buildRoutingDecision,
} = require('../skills/routing-reason-codes');

test('ROUTING_REASONS: frozen object', () => {
  assert.throws(() => { ROUTING_REASONS.NEW_REASON = 'new'; }, TypeError);
  assert.ok(Object.isFrozen(ROUTING_REASONS));
});

test('ROUTING_REASONS: contains canonical 9 codes', () => {
  // 9 reason codes — keep stable; bumping plugin API on add.
  assert.strictEqual(Object.keys(ROUTING_REASONS).length, 9);
  for (const expected of [
    'PINNED', 'CRON_OVERRIDE', 'SKILL_MANIFEST', 'FALLBACK',
    'AUTO_PROVIDER_DEFAULT', 'AUTO_TIER', 'AUTO_SCORECARD',
    'ENV_OVERRIDE', 'DB_DEFAULT',
  ]) {
    assert.ok(expected in ROUTING_REASONS, `missing reason: ${expected}`);
  }
});

test('isValidReason: accepts all canonical values', () => {
  for (const r of ALL_REASONS) {
    assert.strictEqual(isValidReason(r), true);
  }
});

test('isValidReason: rejects unknown strings + non-strings', () => {
  assert.strictEqual(isValidReason('unknown'), false);
  assert.strictEqual(isValidReason(''), false);
  assert.strictEqual(isValidReason(null), false);
  assert.strictEqual(isValidReason(123), false);
  assert.strictEqual(isValidReason({}), false);
});

test('buildRoutingDecision: shapes payload + drops invalid reason', () => {
  const r = buildRoutingDecision({
    model: 'claude-haiku',
    provider: 'anthropic',
    reason: ROUTING_REASONS.AUTO_TIER,
    durationMs: 1234,
    cost: 0.0012,
  });
  assert.strictEqual(r.model, 'claude-haiku');
  assert.strictEqual(r.provider, 'anthropic');
  assert.strictEqual(r.reason, 'auto_tier');
  assert.strictEqual(r.durationMs, 1234);
  assert.strictEqual(r.cost, 0.0012);
});

test('buildRoutingDecision: invalid reason becomes null', () => {
  const r = buildRoutingDecision({ model: 'x', provider: 'y', reason: 'made_up_reason' });
  assert.strictEqual(r.reason, null);
});

test('buildRoutingDecision: missing fields default to null', () => {
  const r = buildRoutingDecision({});
  assert.strictEqual(r.model, null);
  assert.strictEqual(r.provider, null);
  assert.strictEqual(r.reason, null);
  assert.strictEqual(r.fallbackOf, null);
  assert.strictEqual(r.attempt, null);
  assert.strictEqual(r.durationMs, null);
  assert.strictEqual(r.cost, null);
});

test('skill-harness-registry: returns ROUTING_REASONS values for selectedReason', () => {
  // Verify the harness registry adopts the new enum
  const reg = require('../skills/skill-harness-registry');
  reg.clearSkillHarnessRegistry();
  const claudeToolUse = {
    id: 'test-claude-tool-use',
    label: 'Test claude-tool-use',
    supports: () => ({ supported: true, priority: 0 }),
    runAttempt: async () => ({ success: true }),
  };
  reg.registerSkillHarness(claudeToolUse);

  // Auto path
  const autoSel = reg.selectSkillHarness({ name: 'foo' });
  assert.ok(isValidReason(autoSel.selectedReason));
  assert.strictEqual(autoSel.selectedReason, ROUTING_REASONS.AUTO_PROVIDER_DEFAULT);

  // Pinned path
  const pinnedSel = reg.selectSkillHarness({ name: 'foo' }, { harnessId: 'test-claude-tool-use' });
  assert.strictEqual(pinnedSel.selectedReason, ROUTING_REASONS.PINNED);

  reg.clearSkillHarnessRegistry();
});
