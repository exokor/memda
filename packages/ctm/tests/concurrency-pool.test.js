'use strict';

// The standup snapshot rebuild bounds
// its per-session timeline-summary lookups to a small worker pool with a per-session timeout
// that degrades to null (mergeTimelineSummaries falls back to the raw stream summary) instead
// of blocking every other session behind one slow lookup, sequentially, one at a time.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { runWithConcurrency, withTimeout } = require('../lib/concurrency-pool');

function delay(ms, value) {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

describe('runWithConcurrency', () => {
  it('preserves result order regardless of completion order', async () => {
    const items = [
      { id: 'a', delayMs: 30 },
      { id: 'b', delayMs: 5 },
      { id: 'c', delayMs: 20 },
      { id: 'd', delayMs: 1 },
    ];
    const results = await runWithConcurrency(items, 4, async (item) => {
      await delay(item.delayMs);
      return item.id;
    });
    assert.deepEqual(results, ['a', 'b', 'c', 'd']);
  });

  it('never runs more than `limit` workers concurrently', async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let active = 0;
    let maxActive = 0;
    await runWithConcurrency(items, 3, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(5, null);
      active -= 1;
      return item;
    });
    assert.ok(maxActive <= 3, `expected at most 3 concurrent, saw ${maxActive}`);
    assert.equal(maxActive, 3, 'should actually reach the configured limit, not silently under-run it');
  });

  it('handles a limit larger than the item count without over-allocating runners', async () => {
    const items = [1, 2];
    let active = 0;
    let maxActive = 0;
    const results = await runWithConcurrency(items, 10, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(1, null);
      active -= 1;
      return item * 2;
    });
    assert.deepEqual(results, [2, 4]);
    assert.equal(maxActive, 2);
  });

  it('handles an empty item list without hanging or throwing', async () => {
    const results = await runWithConcurrency([], 4, async (x) => x);
    assert.deepEqual(results, []);
  });

  it('treats a non-positive or missing limit as 1 (fully sequential) rather than throwing', async () => {
    const order = [];
    await runWithConcurrency([1, 2, 3], 0, async (item) => {
      order.push(`start:${item}`);
      await delay(1, null);
      order.push(`end:${item}`);
      return item;
    });
    // Fully sequential: each item starts and ends before the next one starts.
    assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
  });

  it('propagates a worker rejection instead of swallowing it', async () => {
    await assert.rejects(
      () => runWithConcurrency([1, 2, 3], 2, async (item) => {
        if (item === 2) throw new Error('boom');
        return item;
      }),
      /boom/,
    );
  });
});

describe('withTimeout', () => {
  it('resolves with the underlying promise value when it settles before the timeout', async () => {
    const result = await withTimeout(delay(5, 'fast-value'), 100, 'fallback');
    assert.equal(result, 'fast-value');
  });

  it('degrades to the fallback value when the underlying promise is slower than the timeout', async () => {
    const result = await withTimeout(delay(100, 'too-slow'), 5, 'fallback');
    assert.equal(result, 'fallback');
  });

  it('passes through immediately when ms is 0/falsy (no timeout applied)', async () => {
    const result = await withTimeout(Promise.resolve('value'), 0, 'fallback');
    assert.equal(result, 'value');
  });

  it('still rejects (does not swallow) when the underlying promise rejects before the timeout', async () => {
    await assert.rejects(() => withTimeout(Promise.reject(new Error('nope')), 100, 'fallback'), /nope/);
  });
});

describe('integration shape: pooled + per-item timeout degrade', () => {
  it('a slow session degrades to null while others complete normally, all within the pool', async () => {
    const sessionIds = ['s1', 's2-slow', 's3', 's4'];
    const results = await runWithConcurrency(sessionIds, 4, async (id) => {
      const work = id.includes('slow') ? delay(50, `summary-for-${id}`) : delay(1, `summary-for-${id}`);
      return withTimeout(work, 10, null);
    });
    assert.deepEqual(results, ['summary-for-s1', null, 'summary-for-s3', 'summary-for-s4']);
  });
});
