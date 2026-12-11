'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AgentHarnessRegistry,
  createDefaultHarnessRegistry,
  createHarnessFromRunner,
  harnessSupportsRequest,
  runSelectedHarness,
  scoreHarness,
  selectAgentHarness,
} = require('../agent-runtime');
const { selectBestAgentHarness } = require('../evaluation/agent-router');
const { ProviderAvailability } = require('../llm/provider-availability');

test('createHarnessFromRunner maps runner capabilities into harness metadata', () => {
  const harness = createHarnessFromRunner({
    id: 'codex',
    providerType: 'openai',
    kind: 'cli-agent',
    capabilities: { modes: ['build', 'review'], resume: true, streamJson: true },
    runTask: async () => ({ success: true }),
  });

  assert.equal(harness.id, 'codex');
  assert.equal(harness.runnerId, 'codex');
  assert.equal(harness.providerType, 'openai');
  assert.equal(harness.capabilities.persistentSessions, true);
  assert.equal(harness.capabilities.streaming, true);
  assert.equal(harnessSupportsRequest(harness, { mode: 'review' }), true);
  assert.equal(harnessSupportsRequest(harness, { mode: 'analysis' }), false);
});

test('AgentHarnessRegistry lists registered harnesses', () => {
  const registry = new AgentHarnessRegistry();
  registry.registerHarness({
    id: 'reviewer',
    runnerId: 'gemini',
    providerType: 'google',
    capabilities: { modes: ['review'], reviewOnly: true },
  });

  assert.equal(registry.getHarness('reviewer').runnerId, 'gemini');
  assert.deepEqual(registry.listHarnesses().map(h => h.id), ['reviewer']);
});

test('selectAgentHarness respects pinned harness and provider availability', () => {
  const availability = new ProviderAvailability();
  availability.registerProvider({ providerId: 'anthropic', providerType: 'anthropic' });
  availability.registerProvider({ providerId: 'openai', providerType: 'openai' });
  availability.recordFailure('anthropic', 'err1');
  availability.recordFailure('anthropic', 'err2');

  const selection = selectAgentHarness({ mode: 'build' }, [
    { id: 'claude-code', runnerId: 'claude-code', providerType: 'anthropic', priority: 20, capabilities: { modes: ['build'] } },
    { id: 'codex', runnerId: 'codex', providerType: 'openai', priority: 0, capabilities: { modes: ['build'] } },
  ], { providerAvailability: availability });

  assert.equal(selection.selected.id, 'codex');
  assert.equal(selection.reason, 'selected-highest-scoring-supported-harness');
});

test('scoreHarness rewards different-provider review when builder provider is known', () => {
  const same = scoreHarness({
    id: 'same',
    runnerId: 'claude-code',
    providerType: 'anthropic',
    capabilities: { modes: ['review'] },
  }, { mode: 'review', builderProviderType: 'anthropic' });
  const different = scoreHarness({
    id: 'different',
    runnerId: 'gemini',
    providerType: 'google',
    capabilities: { modes: ['review'] },
  }, { mode: 'review', builderProviderType: 'anthropic' });

  assert.ok(different > same);
});

test('runSelectedHarness executes the selected harness', async () => {
  const registry = new AgentHarnessRegistry();
  registry.registerHarness({
    id: 'mock',
    runnerId: 'mock-runner',
    providerType: 'test',
    capabilities: { modes: ['build'] },
    run: async request => ({ success: true, output: request.task, runnerId: request.runnerId }),
  });

  const result = await runSelectedHarness({ mode: 'build', task: 'ship it' }, { registry });
  assert.equal(result.success, true);
  assert.equal(result.output, 'ship it');
  assert.equal(result.harnessId, 'mock');
  assert.equal(result.selection.selected.id, 'mock');
});

test('default harness registry exposes built-in CLI runners', () => {
  const registry = createDefaultHarnessRegistry();
  const ids = registry.listHarnesses().map(h => h.id);
  assert.ok(ids.includes('claude-code'));
  assert.ok(ids.includes('codex'));
  assert.ok(ids.includes('gemini'));
});

test('agent router selects best harness using scorecards and mode support', () => {
  const brain = {
    getAgentRunnerScorecard(runnerId) {
      if (runnerId === 'codex') return { total_runs: 20, avg_quality: 0.9, pass_rate: 0.9, avg_latency_ms: 30000 };
      return { total_runs: 20, avg_quality: 0.4, pass_rate: 0.4, avg_latency_ms: 30000 };
    },
  };

  const selected = selectBestAgentHarness({ mode: 'build', taskType: 'coding:feature' }, [
    { id: 'claude-code', runnerId: 'claude-code', providerType: 'anthropic', capabilities: { modes: ['build'] } },
    { id: 'codex', runnerId: 'codex', providerType: 'openai', capabilities: { modes: ['build'] } },
  ], brain);

  assert.equal(selected.id, 'codex');
  assert.ok(selected.score > 0.5);
});
