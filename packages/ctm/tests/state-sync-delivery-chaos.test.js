'use strict';
// The JUDGE for the
// delivery-path reset. It drives the real lib/state-sync/frame-emitter.js and the real
// public/js/state-sync-client.js applyFrame through seeded fault schedules
// (tests/helpers/delivery-chaos-harness.js) and pins the exact set of seeds that fail to converge.
// The set may only shrink: regenerate the fixture as each layer is replaced, and the reset
// is done when it is empty. A new failing seed, or an unexplained improvement, fails this test.

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createChaosWorld, runSchedule } = require('./helpers/delivery-chaos-harness');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'delivery-chaos-today.json');
const SEED_COUNT = 500;

function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try { return fn(); } finally { console.error = original; }
}

test('delivery-chaos harness: the same seed produces an identical result twice', () => {
  quietly(() => {
    for (const seed of [0, 1, 7, 52, 218, 223]) {
      const a = runSchedule(createChaosWorld({ seed }), 400);
      const b = runSchedule(createChaosWorld({ seed }), 400);
      assert.deepStrictEqual(a.violations, b.violations, `seed ${seed} violations differ across runs`);
      assert.deepStrictEqual(a.stats, b.stats, `seed ${seed} stats differ across runs`);
    }
  });
});

test('delivery-chaos harness: a fault-free schedule always converges', () => {
  for (let seed = 0; seed < 100; seed += 1) {
    const result = runSchedule(createChaosWorld({ seed }), 400, { faultRate: 0 });
    assert.equal(result.converged, true, `seed ${seed}: ${JSON.stringify(result.violations)}`);
  }
});

test('delivery-chaos: the failing-seed set equals the checked-in fixture', () => {
  const failures = quietly(() => {
    const out = [];
    for (let seed = 0; seed < SEED_COUNT; seed += 1) {
      const result = runSchedule(createChaosWorld({ seed }), 400);
      if (!result.converged) out.push({ seed, kinds: Array.from(new Set(result.violations.map((v) => v.kind))).sort() });
    }
    return out;
  });
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  assert.equal(fixture.seedCount, SEED_COUNT);
  assert.deepStrictEqual(failures, fixture.failures,
    'failing-seed set drifted from tests/fixtures/delivery-chaos-today.json; it may only shrink, and only by regenerating the fixture in the commit that fixes the seeds');
});
