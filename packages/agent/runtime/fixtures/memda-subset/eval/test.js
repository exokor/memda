'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { score, scoreFromTraits, clamp, DIMENSIONS } = require('./scorer');
const { detectTraits, loadBenchmarks, loadAll, TRAIT_MATCHERS } = require('./benchmarks');
const { Aggregator } = require('./aggregator');
const { runBenchmark, createSandbox, cleanSandbox } = require('./runner');

// ---- Scorer tests ----

describe('scorer', () => {
  it('should compute weighted composite correctly', () => {
    const result = score({ correctness: 1.0, efficiency: 1.0, quality: 1.0 });
    assert.equal(result.composite, 1.0);
  });

  it('should handle zero scores', () => {
    const result = score({ correctness: 0, efficiency: 0, quality: 0 });
    assert.equal(result.composite, 0);
  });

  it('should clamp values to 0-1 range', () => {
    const result = score({ correctness: 1.5, efficiency: -0.2, quality: 0.5 });
    assert.equal(result.correctness, 1.0);
    assert.equal(result.efficiency, 0);
    assert.equal(result.quality, 0.5);
  });

  it('should score from traits correctly', () => {
    const result = scoreFromTraits(
      ['has-function', 'has-error-handling'],
      ['has-function', 'has-error-handling']
    );
    assert.equal(result.correctness, 1.0);
    assert.ok(result.composite > 0.8);
  });

  it('should penalize missing traits', () => {
    const result = scoreFromTraits(
      ['has-function', 'has-error-handling', 'has-test'],
      ['has-function']
    );
    assert.ok(result.correctness < 0.5);
  });
});

// ---- Benchmarks tests ----

describe('benchmarks', () => {
  it('should detect traits in code text', () => {
    const code = `
      const add = (a, b) => a + b;
      try { add(1,2); } catch(e) {}
      for (const x of items) {}
    `;
    const traits = detectTraits(code);
    assert.ok(traits.includes('has-function'));
    assert.ok(traits.includes('has-error-handling'));
    assert.ok(traits.includes('has-loop'));
  });

  it('should load coding benchmarks from JSON', () => {
    const benchmarks = loadBenchmarks(path.join(__dirname, 'benchmarks', 'coding.json'));
    assert.ok(benchmarks.length >= 5);
    assert.ok(benchmarks[0].prompt);
    assert.ok(benchmarks[0].expectedTraits);
  });

  it('should load all benchmarks with category tags', () => {
    const all = loadAll(path.join(__dirname, 'benchmarks'));
    assert.ok(all.length >= 8);
    const categories = new Set(all.map(b => b.category));
    assert.ok(categories.has('coding'));
    assert.ok(categories.has('chat'));
  });
});

// ---- Aggregator tests ----

describe('aggregator', () => {
  it('should compute rolling average', () => {
    const agg = new Aggregator(10);
    agg.add({ model: 'test', scores: { composite: 0.8, correctness: 0.9, efficiency: 0.7, quality: 0.8 } });
    agg.add({ model: 'test', scores: { composite: 0.6, correctness: 0.7, efficiency: 0.5, quality: 0.6 } });
    const avg = agg.average('test');
    assert.equal(avg.count, 2);
    assert.equal(avg.avgComposite, 0.7);
  });

  it('should respect window size', () => {
    const agg = new Aggregator(3);
    for (let i = 0; i < 5; i++) {
      agg.add({ model: 'a', scores: { composite: i * 0.2 } });
    }
    assert.equal(agg.size, 3);
  });

  it('should compute trend', () => {
    const agg = new Aggregator(100);
    // First half: low scores
    for (let i = 0; i < 10; i++) {
      agg.add({ model: 'm', scores: { composite: 0.3 } });
    }
    // Second half: high scores
    for (let i = 0; i < 10; i++) {
      agg.add({ model: 'm', scores: { composite: 0.9 } });
    }
    const t = agg.trend('m');
    assert.ok(t > 0, 'trend should be positive (improving)');
  });
});

// ---- Runner tests ----

describe('runner', () => {
  it('should run a benchmark with a mock agent', async () => {
    const benchmark = {
      id: 'test-1',
      prompt: 'Write a function that adds two numbers',
      expectedTraits: ['has-function'],
    };

    const mockAgent = async (prompt) => {
      return 'function add(a, b) { return a + b; }';
    };

    const result = await runBenchmark(benchmark, mockAgent);
    assert.equal(result.benchmarkId, 'test-1');
    assert.ok(result.detectedTraits.includes('has-function'));
    assert.ok(result.scores.correctness > 0);
  });
});
