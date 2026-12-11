'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { planActivations, listManifestReasons } = require('../plugins/activation-planner');

// Synthetic candidate fixtures — match the shape that channel/provider/
// adapter/skill registries return.
const skillsFixture = [
  {
    id: 'morning-briefing',
    name: 'morning-briefing',
    manifest: { id: 'morning-briefing', kind: 'skill', pluginApi: '0.1.0' },
    trigger: { type: 'cron', cron: '0 8 * * *' },
    source: 'bundled',
  },
  {
    id: 'reflect',
    name: 'reflect',
    manifest: { id: 'reflect', kind: 'skill', pluginApi: '0.1.0' },
    trigger: { type: 'cron', cron: '0 */1 * * *' },
    source: 'bundled',
  },
  {
    id: 'chat-router',
    name: 'chat-router',
    manifest: { id: 'chat-router', kind: 'skill', pluginApi: '0.1.0' },
    trigger: { type: 'chat' },
    source: 'bundled',
  },
  {
    id: 'manual-skill',
    name: 'manual-skill',
    manifest: { id: 'manual-skill', kind: 'skill', pluginApi: '0.1.0' },
    trigger: { type: 'manual' },
    source: 'bundled',
  },
];

const providersFixture = [
  {
    id: 'anthropic',
    manifest: { id: 'anthropic', kind: 'provider', pluginApi: '0.1.0' },
    source: 'bundled',
  },
  {
    id: 'openai',
    manifest: { id: 'openai', kind: 'provider', pluginApi: '0.1.0' },
    source: 'bundled',
  },
];

const channelsFixture = [
  {
    id: 'telegram',
    manifest: { id: 'telegram', kind: 'channel', pluginApi: '0.1.0', configKey: 'telegram', capabilities: { markdownCapable: true } },
    source: 'bundled',
  },
  {
    id: 'imessage',
    manifest: { id: 'imessage', kind: 'channel', pluginApi: '0.1.0', configKey: 'imessage', capabilities: { markdownCapable: false } },
    source: 'bundled',
  },
];

test('planActivations: cron trigger picks only cron skills', () => {
  const plan = planActivations({ kind: 'cron' }, skillsFixture);
  assert.deepStrictEqual(plan.pluginIds.sort(), ['morning-briefing', 'reflect']);
  for (const e of plan.entries) {
    assert.ok(e.reasons.includes('manifest-trigger-cron'));
  }
});

test('planActivations: chat trigger picks only chat skills', () => {
  const plan = planActivations({ kind: 'chat' }, skillsFixture);
  assert.deepStrictEqual(plan.pluginIds, ['chat-router']);
  assert.ok(plan.entries[0].reasons.includes('manifest-trigger-chat'));
});

test('planActivations: manual trigger with skillId hint matches by id', () => {
  const plan = planActivations(
    { kind: 'manual', skillId: 'morning-briefing' },
    skillsFixture
  );
  // morning-briefing's trigger.type is 'cron', not 'manual' — but the hint
  // id-match still picks it. manual-skill is also in (manual trigger type).
  const ids = plan.pluginIds.sort();
  assert.ok(ids.includes('morning-briefing'));
  assert.ok(ids.includes('manual-skill'));
  // morning-briefing should have hint-id-match
  const mb = plan.entries.find((e) => e.pluginId === 'morning-briefing');
  assert.ok(mb.reasons.includes('hint-id-match'));
});

test('planActivations: provider trigger picks the matching provider plugin', () => {
  const plan = planActivations(
    { kind: 'provider', provider: 'anthropic' },
    providersFixture
  );
  assert.deepStrictEqual(plan.pluginIds, ['anthropic']);
  assert.ok(plan.entries[0].reasons.includes('manifest-provider-owner'));
});

test('planActivations: provider trigger excludes other providers', () => {
  const plan = planActivations(
    { kind: 'provider', provider: 'anthropic' },
    providersFixture
  );
  assert.ok(!plan.pluginIds.includes('openai'));
});

test('planActivations: channel trigger matches by id or configKey', () => {
  const planById = planActivations(
    { kind: 'channel', channel: 'telegram' },
    channelsFixture
  );
  assert.deepStrictEqual(planById.pluginIds, ['telegram']);

  // The telegram manifest has configKey === id so this is just a sanity test
  const planByConfigKey = planActivations(
    { kind: 'channel', channel: 'imessage' },
    channelsFixture
  );
  assert.deepStrictEqual(planByConfigKey.pluginIds, ['imessage']);
});

test('planActivations: capability trigger picks plugins declaring the capability', () => {
  const plan = planActivations(
    { kind: 'capability', capability: 'markdownCapable' },
    channelsFixture
  );
  assert.deepStrictEqual(plan.pluginIds, ['telegram']); // imessage's markdownCapable=false
  assert.ok(plan.entries[0].reasons.includes('manifest-capability-match'));
});

test('planActivations: capability trigger with memoryType filters correctly', () => {
  const candidates = [
    {
      id: 'ctm',
      manifest: { id: 'ctm', kind: 'adapter', pluginApi: '0.1.0', capabilities: { memoryTypes: ['chat', 'code'] } },
    },
    {
      id: 'plaintext',
      manifest: { id: 'plaintext', kind: 'adapter', pluginApi: '0.1.0', capabilities: { memoryTypes: ['doc', 'note'] } },
    },
  ];
  const plan = planActivations({ kind: 'capability', memoryType: 'chat' }, candidates);
  assert.deepStrictEqual(plan.pluginIds, ['ctm']);
  assert.ok(plan.entries[0].reasons.includes('manifest-memory-type-match'));
});

test('planActivations: unknown trigger kind returns error diagnostic + empty plan', () => {
  const plan = planActivations({ kind: 'mystery' }, skillsFixture);
  assert.deepStrictEqual(plan.entries, []);
  assert.strictEqual(plan.diagnostics.length, 1);
  assert.strictEqual(plan.diagnostics[0].level, 'error');
  assert.match(plan.diagnostics[0].message, /unknown trigger kind/);
});

test('planActivations: empty candidates returns empty plan', () => {
  const plan = planActivations({ kind: 'cron' }, []);
  assert.deepStrictEqual(plan.entries, []);
  assert.deepStrictEqual(plan.pluginIds, []);
});

test('planActivations: dedups by pluginId in case of double-match', () => {
  // A manual trigger with skillId='manual-skill' will match BOTH the
  // trigger.type=manual rule AND the hint-id-match rule. Both reasons
  // should appear on a single entry; pluginIds list should not have
  // duplicates.
  const plan = planActivations(
    { kind: 'manual', skillId: 'manual-skill' },
    skillsFixture
  );
  const ms = plan.entries.find((e) => e.pluginId === 'manual-skill');
  assert.ok(ms);
  assert.ok(ms.reasons.includes('manifest-trigger-manual'));
  assert.ok(ms.reasons.includes('hint-id-match'));
  // pluginIds appears once
  const occurrences = plan.pluginIds.filter((id) => id === 'manual-skill').length;
  assert.strictEqual(occurrences, 1);
});

test('listManifestReasons: returns empty when nothing matches', () => {
  const reasons = listManifestReasons(
    { manifest: { id: 'x', kind: 'skill', pluginApi: '0.1.0' }, trigger: { type: 'manual' } },
    { kind: 'cron' }
  );
  assert.deepStrictEqual(reasons, []);
});

test('planActivations: entries carry kind for UI rendering', () => {
  const plan = planActivations({ kind: 'channel', channel: 'telegram' }, channelsFixture);
  assert.strictEqual(plan.entries[0].kind, 'channel');
  assert.strictEqual(plan.entries[0].origin, 'bundled');
});
