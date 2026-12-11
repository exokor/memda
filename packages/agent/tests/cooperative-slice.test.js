'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { runSliced, defaultYield } = require('../lib/cooperative-slice');

describe('lib/cooperative-slice runSliced', () => {
  it('yields between slices (not after the final one)', async () => {
    let yields = 0;
    let calls = 0;
    const result = await runSliced(
      { sliceBudgetMs: 10, yieldFn: () => { yields += 1; return Promise.resolve(); } },
      () => {
        calls += 1;
        return { done: calls >= 4, processed: 1 };
      },
    );
    assert.equal(calls, 4, 'sliceFn should run until done:true');
    assert.equal(yields, 3, 'should yield between slices, but not after the last one');
    assert.equal(result.slices, 4);
    assert.equal(result.processed, 4);
    assert.equal(result.done, true);
  });

  it('honors maxSlices and never throws on exhaustion', async () => {
    let yields = 0;
    let calls = 0;
    const result = await runSliced(
      { sliceBudgetMs: 10, maxSlices: 3, yieldFn: () => { yields += 1; return Promise.resolve(); } },
      () => {
        calls += 1;
        return { done: false, processed: 1 }; // sliceFn never reports done
      },
    );
    assert.equal(calls, 3, 'should stop at maxSlices even though sliceFn never reports done');
    assert.equal(yields, 2, 'yields between slices, none after the maxSlices cutoff');
    assert.equal(result.slices, 3);
    assert.equal(result.processed, 3);
    assert.equal(result.done, false, 'exhaustion is a normal outcome, not an error — done stays false');
  });

  it('propagates processed counts and supports async sliceFn', async () => {
    const seen = [];
    const result = await runSliced({ sliceBudgetMs: 5 }, async ({ deadlineAt }) => {
      seen.push(typeof deadlineAt);
      await Promise.resolve();
      return { done: seen.length >= 2, processed: 10 };
    });
    assert.deepEqual(seen, ['number', 'number']);
    assert.equal(result.processed, 20);
    assert.equal(result.done, true);
  });

  it('defaults to zero maxSlices meaning "run until done" with a real setImmediate yield', async () => {
    let calls = 0;
    const result = await runSliced({}, () => {
      calls += 1;
      return { done: calls >= 2, processed: 0 };
    });
    assert.equal(result.slices, 2);
    assert.equal(result.done, true);
  });

  it('never throws when sliceFn immediately reports done with no work (empty input)', async () => {
    const result = await runSliced({ maxSlices: 5 }, () => ({ done: true, processed: 0 }));
    assert.equal(result.slices, 1);
    assert.equal(result.processed, 0);
    assert.equal(result.done, true);
  });

  it('defaultYield resolves via setImmediate without throwing', async () => {
    await assert.doesNotReject(() => defaultYield());
  });

  it('rejects a non-function sliceFn synchronously (programmer error, not budget exhaustion)', async () => {
    await assert.rejects(() => runSliced({}, null), TypeError);
  });
});
