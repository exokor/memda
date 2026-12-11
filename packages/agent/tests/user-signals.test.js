'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { detectSignal, applySignalToScore, computeWordOverlap } = require('../evaluation/user-signals');

describe('detectSignal', () => {
  it('detects positive feedback', () => {
    const result = detectSignal("Thanks, that's perfect!", "How do I sort an array?");
    assert.deepStrictEqual(result, { type: 'positive', impact: 0.1 });
  });

  it('detects correction', () => {
    const result = detectSignal("No, I meant the other approach", "How do I sort?");
    assert.deepStrictEqual(result, { type: 'correction', impact: -0.2 });
  });

  it('detects new-task', () => {
    const result = detectSignal("Can you also add error handling?", "Write a sort function");
    assert.deepStrictEqual(result, { type: 'new-task', impact: 0.1 });
  });

  it('detects code-committed', () => {
    const result = detectSignal("I committed the code", "Write a sort function");
    assert.deepStrictEqual(result, { type: 'code-committed', impact: 0.15 });
  });

  it('detects follow-up-build', () => {
    const result = detectSignal("What about edge cases?", "How do I sort an array?");
    assert.deepStrictEqual(result, { type: 'follow-up-build', impact: 0.05 });
  });

  it('detects topic-change on low overlap with no correction', () => {
    const result = detectSignal("How is the weather today?", "How do I sort an array?");
    assert.deepStrictEqual(result, { type: 'topic-change', impact: 0.05 });
  });

  it('returns null for empty message', () => {
    const result = detectSignal("", "anything");
    assert.strictEqual(result, null);
  });

  it('returns null for very short message', () => {
    const result = detectSignal("hi", "anything");
    assert.strictEqual(result, null);
  });
});

describe('applySignalToScore', () => {
  it('adds impact to score', () => {
    assert.strictEqual(applySignalToScore(0.7, { type: 'positive', impact: 0.1 }), 0.8);
  });

  it('clamps to max 1.0', () => {
    assert.strictEqual(applySignalToScore(0.95, { type: 'positive', impact: 0.1 }), 1.0);
  });

  it('clamps to min 0', () => {
    assert.strictEqual(applySignalToScore(0.1, { type: 'correction', impact: -0.2 }), 0);
  });
});

describe('computeWordOverlap', () => {
  it('returns high overlap for similar sentences', () => {
    const overlap = computeWordOverlap("how do I sort an array", "how do I sort a list");
    assert.ok(overlap > 0.5, `Expected overlap > 0.5, got ${overlap}`);
  });

  it('returns low overlap for different sentences', () => {
    const overlap = computeWordOverlap("what is the weather", "how do I sort an array");
    assert.ok(overlap < 0.2, `Expected overlap < 0.2, got ${overlap}`);
  });
});
