'use strict';

/**
 * Root test runner — loads all test files.
 * Run with: node test.js
 *
 * Uses Node's built-in test runner (node:test).
 */

// Load all test suites
require('./eval/test');
require('./llm/test');

// Brain tests inline
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Brain } = require('./brain');

describe('Brain', () => {
  it('should insert and query results', () => {
    const brain = new Brain();
    brain.insert({ benchmarkId: 'b1', model: 'test-model', scores: { composite: 0.8 } });
    brain.insert({ benchmarkId: 'b2', model: 'test-model', scores: { composite: 0.6 } });
    brain.insert({ benchmarkId: 'b1', model: 'other-model', scores: { composite: 0.9 } });

    const results = brain.query({ model: 'test-model' });
    assert.equal(results.length, 2);
  });

  it('should filter by benchmarkId', () => {
    const brain = new Brain();
    brain.insert({ benchmarkId: 'b1', model: 'a', scores: { composite: 0.5 } });
    brain.insert({ benchmarkId: 'b2', model: 'a', scores: { composite: 0.7 } });

    const results = brain.query({ benchmarkId: 'b1' });
    assert.equal(results.length, 1);
    assert.equal(results[0].benchmarkId, 'b1');
  });

  it('should filter by minScore', () => {
    const brain = new Brain();
    brain.insert({ benchmarkId: 'b1', model: 'a', scores: { composite: 0.3 } });
    brain.insert({ benchmarkId: 'b2', model: 'a', scores: { composite: 0.8 } });

    const results = brain.query({ minScore: 0.5 });
    assert.equal(results.length, 1);
    assert.equal(results[0].scores.composite, 0.8);
  });

  it('should compute stats for a model', () => {
    const brain = new Brain();
    brain.insert({ benchmarkId: 'b1', model: 'm1', scores: { composite: 0.6 } });
    brain.insert({ benchmarkId: 'b2', model: 'm1', scores: { composite: 0.8 } });

    const stats = brain.stats('m1');
    assert.equal(stats.count, 2);
    assert.equal(stats.avgComposite, 0.7);
    assert.equal(stats.best, 0.8);
    assert.equal(stats.worst, 0.6);
  });

  it('should handle metadata', () => {
    const brain = new Brain();
    brain.setMeta('version', '1.0');
    assert.equal(brain.getMeta('version'), '1.0');
    assert.equal(brain.getMeta('missing'), undefined);
  });

  it('should clear all data', () => {
    const brain = new Brain();
    brain.insert({ benchmarkId: 'b1', model: 'a', scores: { composite: 0.5 } });
    brain.setMeta('k', 'v');
    brain.clear();
    assert.equal(brain.query().length, 0);
    assert.equal(brain.getMeta('k'), undefined);
  });

  it('should respect limit in query', () => {
    const brain = new Brain();
    for (let i = 0; i < 10; i++) {
      brain.insert({ benchmarkId: `b${i}`, model: 'a', scores: { composite: i * 0.1 } });
    }
    const results = brain.query({ limit: 3 });
    assert.equal(results.length, 3);
  });
});
