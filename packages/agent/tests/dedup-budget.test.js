'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { _internals } = require('../utils/dedup');

describe('dedup embedding budgets', () => {
  it('computes embeddings in bounded batches', async () => {
    const calls = [];
    const fakeEmbeddings = {
      batchComputeEmbeddings: async (texts) => {
        calls.push([...texts]);
        return texts.map((_, index) => [calls.length, index]);
      },
    };

    const result = await _internals.computeEmbeddingsInBatches(
      ['a', 'b', 'c', 'd', 'e'],
      { embeddingsModule: fakeEmbeddings, embeddingBatchSize: 2, maxEmbeddingRuntimeMs: 5000 }
    );

    assert.equal(result.reason, null);
    assert.equal(result.truncated, false);
    assert.equal(result.batches, 3);
    assert.deepEqual(calls.map((call) => call.length), [2, 2, 1]);
    assert.equal(result.vectors.length, 5);
  });

  it('returns a fallback reason instead of partial vectors when a batch fails', async () => {
    const fakeEmbeddings = {
      batchComputeEmbeddings: async (texts) => (texts.length === 2 ? null : texts.map(() => [1])),
    };

    const result = await _internals.computeEmbeddingsInBatches(
      ['a', 'b', 'c'],
      { embeddingsModule: fakeEmbeddings, embeddingBatchSize: 2, maxEmbeddingRuntimeMs: 5000 }
    );

    assert.equal(result.vectors, null);
    assert.equal(result.batches, 1);
    assert.equal(result.reason, 'embedding-provider-failed');
  });
});
