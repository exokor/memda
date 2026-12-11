'use strict';

// The 7 shipped-capability
// opt-in gates flip to default-ON stable. Each assertion below reads the
// gate through the REAL call-site code path (the exact function/expression
// that ships), not a re-derivation from raw env — so a regression that
// silently reverts the flip (e.g. a merge conflict resurrecting
// `=== '1'`) fails here.
//
// Three flags (MEMDA_CODING_REVIEW_THREAD, MEMDA_SKILL_SNAPSHOT_RESPONSIVE,
// MEMDA_OLLAMA_FULL_TOOL_CATALOG) have a small pure function extracted/
// exported specifically so this test can call the ACTUAL production
// function. Two others (MEMDA_CODING_ORACLE,
// MEMDA_MODEL_COMPLETION_AUTHORITY) are inline
// expressions inside large stateful methods (runAgentLoopInternal,
// the goal-controller transition evaluator) that are not
// practically unit-testable in isolation without a full agent/session
// harness — for those, the assertion exercises `boolFlag(name, true)`
// directly: this is not a simulation, it is the literal function call each
// site now makes (same module, same two arguments) in place of the old
// `process.env.NAME === '1'` literal.

const { test } = require('node:test');
const assert = require('node:assert/strict');

async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

const { boolFlag } = require('../lib/env-flags');

test('MEMDA_CODING_ORACLE: boolFlag(name, true) activates by default (unset -> true)', async () => {
  await withEnv('MEMDA_CODING_ORACLE', undefined, () => {
    assert.equal(boolFlag('MEMDA_CODING_ORACLE', true), true);
  });
  await withEnv('MEMDA_CODING_ORACLE', '0', () => {
    assert.equal(boolFlag('MEMDA_CODING_ORACLE', true), false, 'opt-out via "0" still works');
  });
});

test('MEMDA_CODING_REVIEW_THREAD: resolveReviewThreadEnabled(config) activates by default through the real shared resolver', async () => {
  const { resolveReviewThreadEnabled } = require('../coding/finalization-service');
  await withEnv('MEMDA_CODING_REVIEW_THREAD', undefined, () => {
    assert.equal(resolveReviewThreadEnabled({}), true, 'unset env, no config override -> default ON');
  });
  await withEnv('MEMDA_CODING_REVIEW_THREAD', '0', () => {
    assert.equal(resolveReviewThreadEnabled({}), false, 'opt-out via "0"');
    assert.equal(resolveReviewThreadEnabled({ review_thread: true }), true, 'explicit config override still wins');
  });
});

// MEMDA_GOAL_OBJECTIVE_APPEND is RETIRED (stage:'removed'), not flipped: its
// read was deleted because enabling it by default re-enabled
// the objective-accretion bug (coding/coding-run-controller.js
// _runDurableGoal — the objective is SET, never appended). The registry keeps
// the declaration at stage:'removed' with burned-in `false`; this pins that
// no env value can resurrect the appending behaviour.
test('MEMDA_GOAL_OBJECTIVE_APPEND: retired via the registry — stage removed, burned-in false, env has no effect', async () => {
  const registry = require('../lib/feature-registry');
  const [entry] = registry.listFeatures().filter((f) => f.env === 'MEMDA_GOAL_OBJECTIVE_APPEND');
  assert.ok(entry, 'retired flags stay DECLARED in lib/feature-manifest.js (removed via the registry, never just deleted)');
  assert.equal(entry.stage, 'removed');
  assert.equal(entry.defaultOn, false);
  await withEnv('MEMDA_GOAL_OBJECTIVE_APPEND', '1', () => {
    assert.equal(registry.feature(entry.id), false, 'MEMDA_GOAL_OBJECTIVE_APPEND=1 must not re-enable objective appending');
    assert.equal(registry.featureSource(entry.id), 'removed-noop');
  });
  await withEnv('MEMDA_GOAL_OBJECTIVE_APPEND', undefined, () => {
    assert.equal(registry.feature(entry.id), false);
  });
});

test('MEMDA_MODEL_COMPLETION_AUTHORITY: boolFlag(name, true) activates by default (unset -> true)', async () => {
  await withEnv('MEMDA_MODEL_COMPLETION_AUTHORITY', undefined, () => {
    assert.equal(boolFlag('MEMDA_MODEL_COMPLETION_AUTHORITY', true), true);
  });
  await withEnv('MEMDA_MODEL_COMPLETION_AUTHORITY', '0', () => {
    assert.equal(boolFlag('MEMDA_MODEL_COMPLETION_AUTHORITY', true), false);
  });
});

test('MEMDA_SKILL_SNAPSHOT_RESPONSIVE: the real _isResponsive() activates by default', async () => {
  const { _isResponsive } = require('../skills/skill-snapshot');
  await withEnv('MEMDA_SKILL_SNAPSHOT_RESPONSIVE', undefined, () => {
    assert.equal(_isResponsive(), true, 'unset env -> responsive mode ON by default');
  });
  await withEnv('MEMDA_SKILL_SNAPSHOT_RESPONSIVE', '0', () => {
    assert.equal(_isResponsive(), false, 'opt-out via "0" restores caching');
  });
});

test('MEMDA_OLLAMA_FULL_TOOL_CATALOG: the real compactToolsForGemma4Ollama() serves the full catalog by default', async () => {
  const { compactToolsForGemma4Ollama } = require('../tools/builtin-middleware');
  const tools = [
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'load_skill' },
    { name: 'unrelated_tool' },
  ];
  const ctx = { provider: 'ollama', model: 'gemma4:27b' };
  await withEnv('MEMDA_OLLAMA_FULL_TOOL_CATALOG', undefined, async () => {
    await withEnv('MEMDA_OLLAMA_COMPACT_TOOLS', undefined, () => {
      const result = compactToolsForGemma4Ollama(ctx, tools);
      assert.deepEqual(result, tools, 'unset env -> full catalog served by default, no compaction');
    });
  });
});

test('MEMDA_OLLAMA_FULL_TOOL_CATALOG opt-out ("0") restores gemma4 tool compaction', async () => {
  const { compactToolsForGemma4Ollama } = require('../tools/builtin-middleware');
  const tools = [
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'load_skill' },
    { name: 'unrelated_tool' },
  ];
  const ctx = { provider: 'ollama', model: 'gemma4:27b' };
  await withEnv('MEMDA_OLLAMA_FULL_TOOL_CATALOG', '0', () => {
    const result = compactToolsForGemma4Ollama(ctx, tools);
    assert.ok(result.length < tools.length, 'compaction still reachable via explicit opt-out');
  });
});

test('MEMDA_TELEMETRY_CLEANUP_ENABLED dedupe: isTelemetryCleanupLive() is the one shared resolver, NOT flipped (stays opt-in)', async () => {
  const { isTelemetryCleanupLive } = require('../api-memda');
  await withEnv('MEMDA_TELEMETRY_CLEANUP_ENABLED', undefined, () => {
    assert.equal(isTelemetryCleanupLive(), false, 'destructive cleanup stays opt-in by default');
  });
  await withEnv('MEMDA_TELEMETRY_CLEANUP_ENABLED', '1', () => {
    assert.equal(isTelemetryCleanupLive(), true);
  });
});
