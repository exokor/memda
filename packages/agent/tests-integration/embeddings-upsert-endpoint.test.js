'use strict';

// Unit tests for the generalized embedding-upsert helper backing
// POST /api/memda/embeddings/upsert (and now shared with
// prompt-embeddings/upsert). Route-handler extraction from api-memda.js's
// single dispatcher function is impractical (see api-memda-embeddings-init-memo
// test's header comment for precedent), but `_upsertEmbeddingForEntity` is a
// standalone top-level function exported for tests, so we call it directly
// with the embeddings module stubbed — same monkeypatch-the-require-cache-
// singleton pattern backfill.test.js uses.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const embeddings = require('../embeddings');
const apiMemda = require('../api-memda');

describe('_upsertEmbeddingForEntity', () => {
  let originalInit;
  let originalIsAvailable;
  let originalComputeEmbedding;
  let originalStoreEmbedding;
  let storeEmbeddingCalls;

  before(() => {
    originalInit = embeddings.init;
    originalIsAvailable = embeddings.isAvailable;
    originalComputeEmbedding = embeddings.computeEmbedding;
    originalStoreEmbedding = embeddings.storeEmbedding;

    embeddings.init = () => true;
    embeddings.isAvailable = () => true;
    embeddings.computeEmbedding = async (text) => (text ? [0.1, 0.2, 0.3] : null);
    storeEmbeddingCalls = [];
    embeddings.storeEmbedding = (entityId, entityType, vector) => {
      storeEmbeddingCalls.push({ entityId, entityType, vector });
    };
  });

  after(() => {
    embeddings.init = originalInit;
    embeddings.isAvailable = originalIsAvailable;
    embeddings.computeEmbedding = originalComputeEmbedding;
    embeddings.storeEmbedding = originalStoreEmbedding;
  });

  it('allowlists entityType: session_analysis is accepted', async () => {
    storeEmbeddingCalls.length = 0;
    const result = await apiMemda._upsertEmbeddingForEntity('sess-123', 'session_analysis', 'analysis text here');
    assert.equal(result.ok, true);
    assert.equal(result.stored, true);
    assert.equal(storeEmbeddingCalls.length, 1);
    assert.equal(storeEmbeddingCalls[0].entityId, 'sess-123');
    assert.equal(storeEmbeddingCalls[0].entityType, 'session_analysis');
  });

  it('allowlists entityType: prompt is accepted', async () => {
    storeEmbeddingCalls.length = 0;
    const result = await apiMemda._upsertEmbeddingForEntity('prompt-1', 'prompt', 'prompt text');
    assert.equal(result.ok, true);
    assert.equal(result.stored, true);
    assert.equal(storeEmbeddingCalls[0].entityType, 'prompt');
  });

  it('rejects a non-allowlisted entityType (memory) with a 400-shaped result', async () => {
    storeEmbeddingCalls.length = 0;
    const result = await apiMemda._upsertEmbeddingForEntity('mem-1', 'memory', 'some memory text');
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.error, /entityType must be one of/);
    assert.equal(storeEmbeddingCalls.length, 0, 'must not store an embedding for a rejected entityType');
  });

  it('exposes the allowlist consumers can rely on', () => {
    assert.deepEqual(
      [...apiMemda.EMBEDDINGS_UPSERT_ENTITY_TYPES].sort(),
      ['prompt', 'session_analysis'],
    );
  });

  it('skips storage (but still ok:true) when embeddings are unavailable', async () => {
    storeEmbeddingCalls.length = 0;
    const wasAvailable = embeddings.isAvailable;
    embeddings.isAvailable = () => false;
    try {
      const result = await apiMemda._upsertEmbeddingForEntity('sess-999', 'session_analysis', 'text');
      assert.equal(result.ok, true);
      assert.equal(result.skipped, true);
      assert.equal(result.reason, 'embeddings-unavailable');
      assert.equal(storeEmbeddingCalls.length, 0);
    } finally {
      embeddings.isAvailable = wasAvailable;
    }
  });

  it('clips text to 2000 chars before computing the embedding', async () => {
    let seenText = null;
    const wasCompute = embeddings.computeEmbedding;
    embeddings.computeEmbedding = async (text) => {
      seenText = text;
      return [0.1];
    };
    try {
      const longText = 'x'.repeat(3000);
      await apiMemda._upsertEmbeddingForEntity('sess-long', 'session_analysis', longText);
      assert.equal(seenText.length, 2000);
    } finally {
      embeddings.computeEmbedding = wasCompute;
    }
  });
});
