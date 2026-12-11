'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CanonicalMaterializationMetrics,
  canonicalMaterializationEnabled,
  canonicalPrewarmEnabled,
  createIdleConversationPrewarmer,
  coverageStatusForEnvelope,
} = require('../lib/memda-canonical-rollout');
const { withTranscriptMutation } = require('../lib/memda-transcript-mutation');

function envelope() {
  return {
    source: {
      identity_digest: 'digest', row_count: 12, prompt_count: 3,
      projection_epoch: 7,
    },
  };
}

test('feature flags provide a safe rollback while keeping on-demand enrollment enabled by default', () => {
  assert.equal(canonicalMaterializationEnabled({}), true);
  assert.equal(canonicalMaterializationEnabled({ CTM_MEMDA_CANONICAL_MATERIALIZATION: '0' }), false);
  assert.equal(canonicalMaterializationEnabled({ CTM_MEMDA_CANONICAL_MATERIALIZATION: 'false' }), false);
  assert.equal(canonicalPrewarmEnabled({}), false);
  assert.equal(canonicalPrewarmEnabled({ CTM_MEMDA_CANONICAL_PREWARM: '1' }), true);
  assert.equal(canonicalPrewarmEnabled({
    CTM_MEMDA_CANONICAL_MATERIALIZATION: '0', CTM_MEMDA_CANONICAL_PREWARM: '1',
  }), false);
});

test('shadow audit classifies exact, partial, missing, conflict, and unaddressable coverage', () => {
  assert.equal(coverageStatusForEnvelope(envelope(), null), 'missing');
  assert.equal(coverageStatusForEnvelope(envelope(), {
    status: 'complete', source_identity_digest: 'digest', source_row_count: 12,
    source_prompt_count: 3, source_projection_epoch: 7,
  }), 'complete');
  assert.equal(coverageStatusForEnvelope(envelope(), {
    status: 'complete', source_identity_digest: 'old', source_row_count: 10,
  }), 'partial');
  assert.equal(coverageStatusForEnvelope(envelope(), { status: 'conflict' }), 'conflict');
  assert.equal(coverageStatusForEnvelope({ error: { code: 'canonical_source_identity_missing' } }, null), 'unaddressable');
});

test('rollout metrics publish bounded labels and duration row observations', () => {
  const metrics = new CanonicalMaterializationMetrics();
  metrics.recordCoverage('complete');
  metrics.recordCoverage('unknown-value');
  metrics.recordMaterialization({ durationMs: 42, rows: 12 });
  metrics.recordMaterialization({ durationMs: 84, rows: 8 });
  metrics.recordConflict('canonical_source_identity_conflict');
  metrics.recordDeleteResolution('newly_materialized');
  metrics.recordSourceProjectionChanged();
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.memda_canonical_coverage_total.complete, 1);
  assert.equal(snapshot.memda_canonical_coverage_total.unknown, 1);
  assert.deepEqual(snapshot.memda_materialization_duration_ms, {
    count: 2, sum: 126, max: 84, rows_sum: 20,
    p50: 42, p95: 84, sample_count: 2,
  });
  assert.equal(snapshot.memda_materialization_conflicts_total.canonical_source_identity_conflict, 1);
  assert.equal(snapshot.memda_delete_resolution_total.newly_materialized, 1);
  assert.equal(snapshot.memda_source_projection_changed_total, 1);
});

test('idle prewarmer processes only bounded inactive legacy sessions and never overlaps ticks', async () => {
  let release;
  const first = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const sources = [
    { type: 'memda', chatSessionId: 'busy', jsonlPath: '/busy', abortController: {} },
    { type: 'claude', chatSessionId: 'wrong', jsonlPath: '/wrong' },
    { type: 'memda', chatSessionId: 'one', jsonlPath: '/one' },
    { type: 'memda', chatSessionId: 'two', jsonlPath: '/two' },
    { type: 'memda', chatSessionId: 'three', jsonlPath: '/three' },
  ];
  const prewarmer = createIdleConversationPrewarmer({
    listSources: () => sources,
    batchSize: 2,
    materialize: async (source) => {
      calls.push(source.chatSessionId);
      if (source.chatSessionId === 'one') await first;
      return { coverage: { status: 'complete' } };
    },
  });
  const running = prewarmer.tick();
  assert.deepEqual(calls, ['one']);
  assert.deepEqual(await prewarmer.tick(), { skipped: true, reason: 'tick-in-progress' });
  release();
  const result = await running;
  assert.equal(result.processed, 2);
  assert.deepEqual(calls, ['one', 'two']);
  await prewarmer.tick();
  assert.deepEqual(calls, ['one', 'two', 'three']);
});

test('idle prewarmer excludes sources held by another transcript mutation lease', async () => {
  const source = { type: 'memda', chatSessionId: 'leased', jsonlPath: '/leased' };
  const calls = [];
  const prewarmer = createIdleConversationPrewarmer({
    listSources: () => [source],
    materialize: async (candidate) => calls.push(candidate.chatSessionId),
  });
  await withTranscriptMutation(source, 'send', async () => {
    assert.deepEqual(await prewarmer.tick(), { processed: 0, failed: 0, remaining: 0 });
  });
  assert.deepEqual(calls, []);
  await prewarmer.tick();
  assert.deepEqual(calls, ['leased']);
});

test('server wires audit, metrics, prewarming, and hard purge before the generic proxy', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'memda-bridge.js'), 'utf8');
  const purgeRoute = bridge.indexOf('handleMemdaPromptPurgePreflightApi');
  const retiredRoute = bridge.indexOf('handleObsoleteMemdaPromptDeleteApi');
  const proxy = bridge.indexOf("prefix: '/api/memda/'", purgeRoute);
  assert.ok(purgeRoute > 0 && purgeRoute < proxy, 'hard purge routes must not fall through to the proxy');
  assert.ok(retiredRoute > purgeRoute && retiredRoute < proxy, 'retired reversible routes must return 410 before the proxy');
  assert.match(bridge.slice(purgeRoute, proxy), /handleMemdaPromptPurgeDeleteApi/);
  assert.match(server, /createIdleConversationPrewarmer/);
  assert.match(server, /canonicalPrewarmEnabled\(process\.env\)/);
  assert.match(server, /_auditMemdaCanonicalCoverage/);
  assert.match(bridge, /canonical-materialization\\\/\(audit\|metrics\)/);
});
