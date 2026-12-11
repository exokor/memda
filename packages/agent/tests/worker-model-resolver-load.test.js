'use strict';

// A live-shaped load fixture proves resolveWorkerModel() stays correct at scale
// -- 4,000 registry rows across 40 routes, 8 candidates per ambiguous phrase
// (never more, never fewer than the truth). Wall-clock deltas are
// measured and printed as evidence only -- this repo
// bans asserting on a Date.now()/performance.now() delta (host-load flaky) --
// never gate correctness on elapsed time.

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveWorkerModel } = require('../llm/worker-model-resolver');

const ROUTE_COUNT = 40;
const MODELS_PER_ROUTE = 100; // 40 * 100 = 4,000 registry rows total.

function buildFixture() {
  const routes = [];
  const registryModels = [];
  for (let r = 0; r < ROUTE_COUNT; r += 1) {
    const routeId = `route-${r}`;
    const models = [];
    for (let m = 0; m < MODELS_PER_ROUTE; m += 1) {
      // Every route's model #0 is named "glm-5.2" -- ambiguous across all 40
      // routes on a family match, capped at 8 candidates by the resolver.
      const modelId = m === 0 ? 'glm-5.2' : `route-${r}-model-${m}`;
      models.push(modelId);
      registryModels.push({
        id: `${routeId}:${modelId}`,
        provider_id: routeId,
        model_id: modelId,
        display_name: modelId,
        enabled: true,
      });
    }
    routes.push({ route: routeId, models, agents: ['claude'], type: 'zai' });
  }
  return { routes, registryModels };
}

const { routes, registryModels } = buildFixture();

test('200 sequential resolutions of an ambiguous phrase over a 4,000-row/40-route fixture stay correct and fast', () => {
  const start = performance.now();
  for (let i = 0; i < 200; i += 1) {
    const result = resolveWorkerModel('glm-5.2', { routes, registryModels });
    assert.equal(result.ok, false, `iteration ${i}`);
    assert.equal(result.code, 'model_ambiguous', `iteration ${i}`);
    assert.equal(result.candidates.length, 8, `iteration ${i}: candidates capped at 8`);
  }
  const elapsedMs = performance.now() - start;
  // Evidence only: never assert on a wall-clock delta.
  console.log(`200 sequential model_ambiguous resolutions over 4,000 rows: ${elapsedMs.toFixed(2)}ms`);
});

test('a single unambiguous phrase over the same fixture resolves well under budget', () => {
  const start = performance.now();
  const result = resolveWorkerModel('route-7-model-42', { routes, registryModels });
  const elapsedMs = performance.now() - start;
  // Evidence only: never assert on a wall-clock delta.
  console.log(`single unambiguous resolution over 4,000 rows: ${elapsedMs.toFixed(2)}ms`);
  assert.equal(result.ok, true);
  assert.equal(result.route, 'route-7');
  assert.equal(result.model, 'route-7-model-42');
});
