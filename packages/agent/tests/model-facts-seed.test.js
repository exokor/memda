'use strict';

// The checked-in seed (data/model-facts.seed.json) must resolve a positive
// context_window for every id in this list via the SAME resolver reads use
// (resolveModelFacts), driven off the raw seed rows rather than a live DB —
// this file has no DB dependency, and lets the seed regen script
// (tools/regen-model-facts-seed.js) stay the one place that touches the network.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const { resolveModelFacts, DEFAULT_SEED_PATH } = require('../lib/model-facts');

const REQUIRED_IDS = [
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-opus-4-8',
  'gpt-5.5',
  'gpt-5.4',
  'gemini-2.5-pro',
];

let seedRows;
let factsById;

test.before(() => {
  seedRows = JSON.parse(fs.readFileSync(DEFAULT_SEED_PATH, 'utf8'));
  factsById = new Map(seedRows.map((row) => [row.model_id, row]));
});

function fakeBrainFromSeed() {
  return {
    getModelRegistryEntry: () => null,
    getModelFacts: (id) => {
      const row = factsById.get(id);
      if (!row) return null;
      return {
        model_id: row.model_id,
        context_window: row.context_window,
        max_output_tokens: row.max_output_tokens,
        cost_per_1m_input: row.cost_per_1m_input,
        cost_per_1m_output: row.cost_per_1m_output,
        cost_per_1m_cache_read: row.cost_per_1m_cache_read,
        cost_per_1m_cache_write: row.cost_per_1m_cache_write,
        source: 'seed',
        fetched_at: 'seed',
      };
    },
  };
}

test('the checked-in seed has at least 300 rows', () => {
  assert.ok(seedRows.length >= 300, `expected >= 300 seed rows, got ${seedRows.length}`);
});

for (const id of REQUIRED_IDS) {
  test(`seed resolves a positive context_window for ${id}`, () => {
    const brain = fakeBrainFromSeed();
    const result = resolveModelFacts({ modelId: id, brain });
    assert.ok(
      Number.isFinite(result.contextWindow) && result.contextWindow > 0,
      `expected a positive context_window for ${id}, got ${result.contextWindow} — ` +
        'if this id is genuinely absent from LiteLLM, that is a concern to report, not to hand-add.'
    );
  });
}

test('claude-fable-5-1 resolves to exactly 1000000', () => {
  const brain = fakeBrainFromSeed();
  const result = resolveModelFacts({ modelId: 'claude-fable-5-1', brain });
  assert.equal(result.contextWindow, 1000000);
});

test('every numeric cost field in the seed is a canonical per-million rate', () => {
  const { canonicalRate } = require('@memda/shared/usage-pricing');
  let checked = 0;
  for (const row of seedRows) {
    for (const [k, v] of Object.entries(row)) {
      if (!k.startsWith('cost_') || typeof v !== 'number') continue;
      checked += 1;
      assert.equal(canonicalRate(v), String(v), `${row.model_id}.${k}=${v}`);
    }
  }
  assert.ok(checked > 0);
});

test('seed row count and pinned cache-read rates are exact', () => {
  assert.equal(seedRows.length, 561);
  assert.equal(factsById.get('claude-sonnet-5').cost_per_1m_cache_read, 0.2);
  assert.equal(factsById.get('gpt-5.6-terra').cost_per_1m_cache_read, 0.2);
  assert.equal(factsById.get('claude-haiku-4-5-20251001').cost_per_1m_cache_read, 0.1);
});
