'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const brain = require('../brain.js');

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-buckets-test-'));
  brain.initDb(path.join(testDir, 'brain.db'));
}

function teardownTestDb() {
  try { brain.closeDb(true); } catch {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

// A small mixed dataset spanning two processes (memda.chat vs ctm), several CTM
// features, and two days — enough to exercise every bucket dimension.
function seedMixedUsage() {
  const rows = [
    { source: 'memda.chat', feature: 'chat', model: 'deepseek-chat', day: '2026-06-01T10:00:00.000Z', in: 1000, out: 200 },
    { source: 'memda.chat', feature: 'chat', model: 'deepseek-chat', day: '2026-06-02T10:00:00.000Z', in: 500, out: 100 },
    { source: 'memda.coding', feature: 'coding_turn', model: 'gpt-5.5', day: '2026-06-01T11:00:00.000Z', in: 60000, out: 300 },
    { source: 'ctm', feature: 'session-summary', model: 'claude-haiku', day: '2026-06-01T12:00:00.000Z', in: 300, out: 30 },
    { source: 'ctm', feature: 'session-summary', model: 'claude-haiku', day: '2026-06-02T12:00:00.000Z', in: 250, out: 25 },
    { source: 'ctm', feature: 'session-title', model: 'claude-haiku', day: '2026-06-02T13:00:00.000Z', in: 400, out: 40 },
    { source: 'ctm', feature: 'approval-rescue', model: 'claude-haiku', day: '2026-06-02T14:00:00.000Z', in: 600, out: 60 },
  ];
  rows.forEach((r, i) => {
    brain.recordModelUsage({
      source: r.source,
      feature: r.feature,
      occurredAt: r.day,
      sessionId: `sess-${i % 3}`,
      providerType: 'anthropic',
      modelId: r.model,
      requestId: `req_${i}`,
      usage: { input_tokens: r.in, output_tokens: r.out },
    });
  });
}

describe('model usage buckets + totals + retention', () => {
  beforeEach(setupTestDb);
  afterEach(teardownTestDb);

  it('buckets by source (process separation)', () => {
    seedMixedUsage();
    const rows = brain.summarizeModelUsageBuckets({}, { groupBy: ['source'] });
    const bySource = Object.fromEntries(rows.map((r) => [r.source, r]));
    assert.ok(bySource['memda.chat']);
    assert.ok(bySource['memda.coding']);
    assert.ok(bySource['ctm']);
    assert.equal(bySource['memda.chat'].calls, 2);
    assert.equal(bySource['memda.chat'].input_tokens, 1500);
    assert.equal(bySource['ctm'].calls, 4);
    assert.equal(bySource['ctm'].input_tokens, 300 + 250 + 400 + 600);
  });

  it('buckets by feature (task separation)', () => {
    seedMixedUsage();
    const rows = brain.summarizeModelUsageBuckets({ source: 'ctm' }, { groupBy: ['feature'] });
    const byFeature = Object.fromEntries(rows.map((r) => [r.feature, r]));
    assert.equal(byFeature['session-summary'].calls, 2);
    assert.equal(byFeature['session-summary'].input_tokens, 550);
    assert.equal(byFeature['session-title'].calls, 1);
    assert.equal(byFeature['approval-rescue'].calls, 1);
  });

  it('buckets by multiple keys (source + feature)', () => {
    seedMixedUsage();
    const rows = brain.summarizeModelUsageBuckets({}, { groupBy: ['source', 'feature'] });
    const key = (r) => `${r.source}|${r.feature}`;
    const map = Object.fromEntries(rows.map((r) => [key(r), r]));
    assert.ok(map['ctm|session-summary']);
    assert.ok(map['memda.chat|chat']);
    assert.equal(map['ctm|session-summary'].calls, 2);
  });

  it('buckets by source, provider, model, route label, and cost source', () => {
    brain.recordModelUsage({
      source: 'memda.coding',
      feature: 'coding_turn',
      providerType: 'openai',
      modelId: 'gpt-5.5',
      routeLabel: 'coding-default',
      requestId: 'route_1',
      usage: { input_tokens: 100, output_tokens: 20 },
      costUsd: 0.42,
      costSource: 'explicit',
    });
    const rows = brain.summarizeModelUsageBuckets({}, {
      groupBy: ['source', 'provider_type', 'model_id', 'route_label', 'cost_source'],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'memda.coding');
    assert.equal(rows[0].provider_type, 'openai');
    assert.equal(rows[0].model_id, 'gpt-5.5');
    assert.equal(rows[0].route_label, 'coding-default');
    assert.equal(rows[0].cost_source, 'explicit');
    assert.equal(rows[0].total_tokens, 120);
    assert.equal(rows[0].missing_cost_rows, 0);
  });

  it('buckets by day (per-day trend)', () => {
    seedMixedUsage();
    const rows = brain.summarizeModelUsageBuckets({}, { groupBy: ['day'] });
    const byDay = Object.fromEntries(rows.map((r) => [r.day, r]));
    assert.ok(byDay['2026-06-01']);
    assert.ok(byDay['2026-06-02']);
    // day 1: chat 1000 + coding 60000 + summary 300 = 61300 input
    assert.equal(byDay['2026-06-01'].input_tokens, 1000 + 60000 + 300);
  });

  it('defaults to source grouping and ignores unknown keys', () => {
    seedMixedUsage();
    const dflt = brain.summarizeModelUsageBuckets({}, { groupBy: [] });
    assert.ok(dflt.every((r) => 'source' in r));
    const junk = brain.summarizeModelUsageBuckets({}, { groupBy: ['nonsense', 'source'] });
    assert.ok(junk.every((r) => 'source' in r && !('nonsense' in r)));
    // Comma-string form works too.
    const str = brain.summarizeModelUsageBuckets({}, { groupBy: 'source,feature' });
    assert.ok(str.every((r) => 'source' in r && 'feature' in r));
  });

  it('totalModelUsage sums the window and returns zeros when empty', () => {
    const empty = brain.totalModelUsage({});
    assert.equal(empty.calls, 0);
    assert.equal(empty.total_tokens, 0);
    seedMixedUsage();
    const totals = brain.totalModelUsage({});
    assert.equal(totals.calls, 7);
    const expectedInput = 1000 + 500 + 60000 + 300 + 250 + 400 + 600;
    assert.equal(totals.input_tokens, expectedInput);
  });

  it('respects since/until filters in buckets', () => {
    seedMixedUsage();
    const day2 = brain.summarizeModelUsageBuckets({ since: '2026-06-02', until: '2026-06-03' }, { groupBy: ['source'] });
    const bySource = Object.fromEntries(day2.map((r) => [r.source, r]));
    assert.equal(bySource['memda.chat'].calls, 1); // only the 06-02 chat row
    assert.ok(!bySource['memda.coding']); // coding was only on 06-01
  });

  it('prunes ledger rows older than the age cutoff', () => {
    const oldIso = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    const newIso = new Date().toISOString();
    brain.recordModelUsage({ source: 'ctm', occurredAt: oldIso, modelId: 'm', requestId: 'old_1', usage: { input_tokens: 1, output_tokens: 1 } });
    brain.recordModelUsage({ source: 'ctm', occurredAt: newIso, modelId: 'm', requestId: 'new_1', usage: { input_tokens: 1, output_tokens: 1 } });
    const res = brain.pruneModelUsageLedger({ retentionDays: 90, maxRows: 1000000 });
    assert.equal(res.byAge, 1);
    const remaining = brain.listModelUsageLedger({ source: 'ctm' });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].request_id, 'new_1');
  });

  it('records raw Ollama-shaped usage (prompt_eval_count / eval_count)', () => {
    const row = brain.recordModelUsage({
      source: 'ctm',
      feature: 'session-summary',
      modelId: 'ollama:gemma4:e4b',
      requestId: 'ollama-raw-1',
      usage: { prompt_eval_count: 600, eval_count: 60 },
    });
    assert.equal(row.input_tokens, 600);
    assert.equal(row.output_tokens, 60);
    assert.equal(row.total_tokens, 660);
  });

  it('caps the ledger at maxRows, deleting the oldest', () => {
    for (let i = 0; i < 5; i += 1) {
      brain.recordModelUsage({
        source: 'ctm',
        occurredAt: `2026-06-0${i + 1}T10:00:00.000Z`,
        modelId: 'm',
        requestId: `cap_${i}`,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    const res = brain.pruneModelUsageLedger({ retentionDays: 100000, maxRows: 2 });
    assert.equal(res.byCount, 3);
    const remaining = brain.listModelUsageLedger({ source: 'ctm' });
    assert.equal(remaining.length, 2);
    // The two most-recent rows survive (cap_3, cap_4).
    const ids = remaining.map((r) => r.request_id).sort();
    assert.deepEqual(ids, ['cap_3', 'cap_4']);
  });
});
