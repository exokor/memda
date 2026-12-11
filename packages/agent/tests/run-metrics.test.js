'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  RunMetrics,
  aggregateCache,
  normalizeUsageTokens,
} = require('../coding/run-metrics');

test('normalizeUsageTokens handles Anthropic and OpenAI cache fields', () => {
  // Anthropic's native `input_tokens` already EXCLUDES cached tokens (it's
  // the count of "new" tokens for this request) — `input_tokens`
  // itself IS the uncached count, so no subtraction happens here.
  assert.deepEqual(
    normalizeUsageTokens({
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
    }),
    {
      uncachedInputTokens: 100,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 10,
      outputTokens: 20,
    },
  );

  assert.equal(
    normalizeUsageTokens({
      prompt_tokens: 100,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 25 },
    }).uncachedInputTokens,
    75,
  );
});

test('aggregateCache returns null hit rate when provider omits cache fields and input', () => {
  assert.equal(aggregateCache([]).hitRate, null);
});

test('RunMetrics computes cache, edit, timing, and doom-loop metrics from events', () => {
  const emitter = new EventEmitter();
  const records = [];
  const events = {
    on: (name, handler) => emitter.on(name, handler),
    off: (name, handler) => emitter.off(name, handler),
    emit: (name, payload) => emitter.emit(name, payload),
  };
  const metrics = new RunMetrics({
    sessionId: 's1',
    provider: 'fake',
    model: 'fake-1',
    events,
    transcript: { appendPart: (record) => records.push(record) },
    now: () => '2026-07-08T00:00:00.000Z',
  });

  metrics.recordUsage({
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10,
  }, { turnIndex: 0 });
  events.emit('runtime.event', {
    type: 'tool_started',
    timestamp: '2026-07-08T00:00:00.000Z',
    payload: { toolCallId: 't1', name: 'edit_file' },
  });
  events.emit('runtime.event', {
    type: 'tool_finished',
    timestamp: '2026-07-08T00:00:00.025Z',
    payload: { toolCallId: 't1', name: 'edit_file', result: { replacerUsed: 'LineTrimmedReplacer' } },
  });
  events.emit('runtime.event', {
    type: 'tool_failed',
    timestamp: '2026-07-08T00:00:00.030Z',
    payload: { toolCallId: 't2', name: 'apply_patch' },
  });
  events.emit('no_progress.detected', { tool: 'read_file' });

  const flushed = metrics.flush({ outcome: 'success' });

  // uncachedInputTokens is now 100 (input_tokens as-is, see above), so the
  // denominator is 100 + 40 (cacheRead) + 10 (cacheCreation) = 150.
  assert.equal(flushed.kvCacheHitRate, 40 / 150);
  assert.equal(flushed.editAttempts, 2);
  assert.equal(flushed.editFailures, 1);
  assert.equal(flushed.editApplyFailureRate, 0.5);
  assert.equal(flushed.fuzzyEditMatchRate, 0.5);
  assert.equal(flushed.perTool.edit_file.totalMs, 25);
  assert.equal(flushed.doomLoopDetections, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].partType, 'run_metrics');
  assert.equal(records[0].data.sessionId, 's1');
});

test('RunMetrics counts reasoning visibility by provider without recording reasoning text', () => {
  const metrics = new RunMetrics({
    sessionId: 'reasoning-metrics',
    provider: 'anthropic',
    model: 'test-model',
  });

  metrics.recordReasoningVisibilityCounts('anthropic', { raw: 2, redacted: 1 });
  metrics.recordReasoningVisibilityCounts('deepseek', { raw: 1, omitted: 1 });
  const snapshot = metrics.snapshot();

  assert.deepEqual(snapshot.reasoningVisibilityCounts, {
    anthropic: { raw: 2, redacted: 1 },
    deepseek: { raw: 1, omitted: 1 },
  });
  assert.equal(JSON.stringify(snapshot).includes('reasoning text'), false);
});
