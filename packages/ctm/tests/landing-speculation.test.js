'use strict';
// Per-box speculative depth and its hit-rate bar.
//
//   with LAND_SPECULATIVE_DEPTH=0 (the source default) the depth is 0 — nothing speculative
//          runs, and the train's single-flight rule is exactly what it was;
//   a depth above 1 is FORCED to 1 while the box's measured hit rate is below the bar — and a
//          rate that could not be measured at all (`null`) is below the bar too;
//   the meta-test in tests-integration/landing-admission-load.test.js drives the limiter under a
//          50-job burst; here the limiter's own arithmetic is pinned.
//
// The hit rate is `1 - bystanders.extraStarts / startsPerLanded.n` over the last 24 h — the scorecard's
// own numbers instead of a second definition, so the two can never disagree.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const speculation = require('../lib/landing/speculation');
const trainAsync = require('../lib/landing/train-async');

const tmpDirs = [];

after(async () => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

function metricsRoot(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx7-speculation-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
  const at = rows.length ? rows[0].at : new Date().toISOString();
  const day = at.slice(0, 10);
  fs.writeFileSync(path.join(dir, 'metrics', `${day}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return dir;
}

// `n` landed jobs, one of which was started twice: extraStarts = 1, startsPerLanded.n = n, so the rate
// is exactly `1 - 1/n`.
function landedRows(n, at) {
  const rows = [];
  for (let index = 0; index < n; index += 1) {
    const jobId = `job${index}`;
    rows.push({ contract: 1, jobId, from: null, to: 'queued', at });
    rows.push({ contract: 1, jobId, from: 'queued', to: 'in_progress', at, seconds: null, gateSeconds: null });
    if (index === 0) rows.push({ contract: 1, jobId, from: 'queued', to: 'in_progress', at, seconds: null, gateSeconds: null });
    rows.push({ contract: 1, jobId, from: 'in_progress', to: 'landed', at, seconds: 1, gateSeconds: 1 });
  }
  return rows;
}

describe('the two flags and the source default', () => {
  test('LAND_SPECULATIVE_DEPTH is 0 (off) in source', () => {
    withEnv('LAND_SPECULATIVE_DEPTH', null, () => {
      assert.strictEqual(speculation.configuredDepth(), 0);
      assert.strictEqual(speculation.effectiveDepth({ depth: speculation.configuredDepth(), hitRate: 1, minHit: 0.8 }), 0, 'depth 0 runs nothing speculative');
    });
  });

  test('a usable depth is an integer >= 1; anything else reads as off', () => {
    withEnv('LAND_SPECULATIVE_DEPTH', '3', () => assert.strictEqual(speculation.configuredDepth(), 3));
    withEnv('LAND_SPECULATIVE_DEPTH', '0', () => assert.strictEqual(speculation.configuredDepth(), 0));
    withEnv('LAND_SPECULATIVE_DEPTH', '-4', () => assert.strictEqual(speculation.configuredDepth(), 0));
    withEnv('LAND_SPECULATIVE_DEPTH', 'nonsense', () => assert.strictEqual(speculation.configuredDepth(), 0));
  });

  test('the bar defaults to 0.8 and falls back to it when unusable', () => {
    withEnv('LAND_SPECULATION_MIN_HIT', null, () => assert.strictEqual(speculation.minHit(), 0.8));
    withEnv('LAND_SPECULATION_MIN_HIT', '0.5', () => assert.strictEqual(speculation.minHit(), 0.5));
    withEnv('LAND_SPECULATION_MIN_HIT', 'nonsense', () => assert.strictEqual(speculation.minHit(), 0.8));
    withEnv('LAND_SPECULATION_MIN_HIT', '7', () => assert.strictEqual(speculation.minHit(), 0.8, 'a bar above 1 is not a bar'));
  });
});

describe('the depth decision', () => {
  test('at or above the bar the configured depth stands', () => {
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, hitRate: 0.8, minHit: 0.8 }), 4, 'the bar is inclusive');
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, hitRate: 1, minHit: 0.8 }), 4);
  });

  test('below the bar — and when nothing could be measured — the depth is forced to 1', () => {
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, hitRate: 0.79, minHit: 0.8 }), 1);
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, hitRate: 0, minHit: 0.8 }), 1);
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, hitRate: null, minHit: 0.8 }), 1, 'unmeasured is below the bar, never above it');
    assert.strictEqual(speculation.effectiveDepth({ depth: 4, minHit: 0.8 }), 1);
    assert.strictEqual(speculation.effectiveDepth({ depth: 2, hitRate: Number.NaN, minHit: 0.8 }), 1);
  });

  test('depth 0 is 0 whatever the rate says', () => {
    assert.strictEqual(speculation.effectiveDepth({ depth: 0, hitRate: 1, minHit: 0.8 }), 0);
    assert.strictEqual(speculation.effectiveDepth({ depth: -1, hitRate: 1, minHit: 0.8 }), 0);
  });
});

describe('the hit rate is the scorecard\'s own number', () => {
  test('1 - extraStarts/n, and null when nothing landed', () => {
    assert.strictEqual(speculation.hitRate({ bystanders: { extraStarts: 1 }, startsPerLanded: { n: 5 } }), 0.8);
    assert.strictEqual(speculation.hitRate({ bystanders: { extraStarts: 0 }, startsPerLanded: { n: 4 } }), 1);
    assert.strictEqual(speculation.hitRate({ bystanders: { extraStarts: 0 }, startsPerLanded: { n: 0 } }), null);
    assert.strictEqual(speculation.hitRate({}), null);
    assert.strictEqual(speculation.hitRate(null), null);
  });

  test('measuredHitRate reads the metrics stream over the window', async () => {
    const now = Date.parse('2026-11-13T12:00:00.000Z');
    const at = new Date(now - 60 * 60 * 1000).toISOString();
    const root = metricsRoot(landedRows(5, at));
    assert.strictEqual(await speculation.measuredHitRate(root, { now }), 0.8);
    // The same rows, one window later: nothing landed in the last hour, so the rate is unmeasured.
    assert.strictEqual(await speculation.measuredHitRate(root, { now, windowMs: 30 * 60 * 1000 }), null);
    // An empty metrics dir is not a rate of 1.
    assert.strictEqual(await speculation.measuredHitRate(metricsRoot([]), { now }), null);
  });
});

describe('the limiter is the bound (\'s arithmetic)', () => {
  test('at most N holders, and a release can never take the count negative', () => {
    const limiter = speculation.createLimiter(2);
    assert.strictEqual(limiter.max, 2);
    const first = limiter.acquire();
    const second = limiter.acquire();
    assert.strictEqual(limiter.inFlight(), 2);
    assert.strictEqual(limiter.acquire(), null, 'the third gate waits — it is never queued a slot that is not free');
    first();
    assert.strictEqual(limiter.inFlight(), 1);
    const third = limiter.acquire();
    assert.strictEqual(limiter.inFlight(), 2);
    first();
    assert.strictEqual(limiter.inFlight(), 2, 'a second release of the same slot is a no-op');
    second();
    third();
    assert.strictEqual(limiter.inFlight(), 0);
  });

  test('an unusable limit is 1, never unbounded', () => {
    assert.strictEqual(speculation.createLimiter(0).max, 1);
    assert.strictEqual(speculation.createLimiter(-3).max, 1);
    assert.strictEqual(speculation.createLimiter(undefined).max, 1);
    assert.strictEqual(speculation.createLimiter(2.7).max, 2);
  });
});

describe('the train\'s single flight is bounded by the same rule', () => {
  test('without a chained-train seam the limit is 1, whatever the depth is configured to', () => {
    withEnv('LAND_SPECULATIVE_DEPTH', '4', () => {
      assert.strictEqual(trainAsync.trainLimit(), 1, 'no chaining seam — depth is not spendable');
      assert.strictEqual(trainAsync.trainLimit({ chained: true, depth: 0, hitRate: 1 }), 1, 'off is still one train at a time');
      assert.strictEqual(trainAsync.trainLimit({ chained: true, depth: 4, hitRate: 0.9 }), 4);
      assert.strictEqual(trainAsync.trainLimit({ chained: true, depth: 4, hitRate: 0.5 }), 1, 'inside the train seam too');
      assert.match(trainAsync.busyLine(['a', 'b']), /LAND_SPECULATIVE_DEPTH=4 is not spendable here/, 'the wait says WHY it is waiting');
    });
  });

  test('golden: one train at a time, and a second start is refused', async () => {
    await withEnv('LAND_SPECULATIVE_DEPTH', null, async () => {
      assert.strictEqual(trainAsync.busy(), false);
      const first = trainAsync.start({ trainId: 't1', jobIds: ['j1'], run: async () => 'ok' });
      assert.strictEqual(first, true);
      assert.strictEqual(trainAsync.busy(), true);
      assert.strictEqual(trainAsync.start({ trainId: 't2', jobIds: ['j2'], run: async () => 'ok' }), false, 'single flight, exactly as before');
      assert.deepStrictEqual(trainAsync.jobIds(), ['j1']);
      assert.match(trainAsync.busyLine(['j2']), /^a gate-first train is already in flight — 1 member\(s\) requeued$/);
      assert.strictEqual(await trainAsync.settled(), 'ok');
      assert.strictEqual(trainAsync.busy(), false);
    });
  });
});
