'use strict';

// chat.js's search_memories tool handler recomputed the query
// embedding on every call, even for an identical repeated query. Wraps
// embeddings.computeEmbedding() in a small TTL'd LRU keyed by the exact
// query string, gated by MEMDA_QUERY_EMBED_CACHE (default on). This only
// touches the chat.js call site — embeddings.js itself is untouched.

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const previousEmbedCacheFlag = process.env.MEMDA_QUERY_EMBED_CACHE;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-query-embed-cache-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

let brain;
let chatModule;
let embeddings;
let dbDir;
let previousDisableOllama;

before(() => {
  // The cache key carries the active model, and in auto mode that model follows an async
  // probe of the host's Ollama: on a machine running one, the key flips mid-test from "no local
  // model" to nomic-embed-text and a repeated query misses. This test is about caching, not
  // model detection, so it pins detection off.
  previousDisableOllama = process.env.MEMDA_DISABLE_OLLAMA;
  process.env.MEMDA_DISABLE_OLLAMA = '1';
  dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  brain = require('../brain');
  brain.initDb(path.join(dbDir, 'brain.db'));
  chatModule = require('../chat');
  embeddings = require('../embeddings');
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousDataDir;
  if (previousSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousSessionDir;
  if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  if (previousEmbedCacheFlag === undefined) delete process.env.MEMDA_QUERY_EMBED_CACHE;
  else process.env.MEMDA_QUERY_EMBED_CACHE = previousEmbedCacheFlag;
  if (previousDisableOllama === undefined) delete process.env.MEMDA_DISABLE_OLLAMA;
  else process.env.MEMDA_DISABLE_OLLAMA = previousDisableOllama;
});

function stubEmbeddings() {
  const originalIsAvailable = embeddings.isAvailable;
  const originalComputeEmbedding = embeddings.computeEmbedding;
  const calls = [];
  embeddings.isAvailable = () => true;
  embeddings.computeEmbedding = async (query) => {
    calls.push(query);
    return [0.1, 0.2, 0.3, 0.4];
  };
  return {
    calls,
    restore() {
      embeddings.isAvailable = originalIsAvailable;
      embeddings.computeEmbedding = originalComputeEmbedding;
    },
  };
}

// Drives one chat() turn whose stub provider immediately calls
// search_memories with `query`, then returns a final text reply.
async function runSearchTurn(sessionId, query) {
  let searched = false;
  let offeredTools = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat(params) {
      if (!searched) {
        offeredTools = (params.tools || []).map((tool) => tool.name);
        searched = true;
        return {
          content: '',
          toolCalls: [{ id: `search-${Date.now()}-${Math.random()}`, name: 'search_memories', input: { query } }],
          stopReason: 'tool_use',
          usage: { input: 1, output: 1 },
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      }
      return {
        content: 'Here is what I found.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });
  try {
    await chatModule.chat(`search for ${query}`, {
      session_id: sessionId,
      channel: 'memda',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      allowedTools: ['search_memories'],
      contextTokenBudget: 100_000,
    });
  } finally {
    chatModule._setClient(null);
  }
  return offeredTools;
}

test('an identical repeated query computes the embedding exactly once', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
  const spy = stubEmbeddings();
  const sessionId = `query-embed-cache-hit-${Date.now()}`;
  try {
    const firstOffer = await runSearchTurn(sessionId, 'graphite telemetry queue');
    const secondOffer = await runSearchTurn(sessionId, 'graphite telemetry queue');
    assert.ok(firstOffer.includes('search_memories'));
    assert.ok(secondOffer.includes('search_memories'));
  } finally {
    spy.restore();
  }
  // Embeds the user message for the knowledge facts beside the tool's own query embedding,
  // so two distinct strings per turn is expected; each must be computed exactly once.
  assert.deepEqual([...spy.calls].sort(), [...new Set(spy.calls)].sort(), 'a repeated turn must hit the cache for every string it embeds, not recompute');
  assert.ok(spy.calls.includes('graphite telemetry queue'));
});

test('distinct queries each compute their own embedding (no cross-key hits)', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
  const spy = stubEmbeddings();
  const sessionId = `query-embed-cache-distinct-${Date.now()}`;
  try {
    const firstOffer = await runSearchTurn(sessionId, 'first distinct query');
    const secondOffer = await runSearchTurn(sessionId, 'second distinct query');
    assert.ok(firstOffer.includes('search_memories'));
    assert.ok(secondOffer.includes('search_memories'));
  } finally {
    spy.restore();
  }
  // Each distinct string (the tool query and the user message) is computed once, under its own key.
  assert.deepEqual([...spy.calls].sort(), [...new Set(spy.calls)].sort());
  assert.ok(spy.calls.includes('first distinct query') && spy.calls.includes('second distinct query'));
});

// The flake this file was quarantined for: embeddings.getEmbeddingModel() is resolved
// lazily (in auto mode it follows an async /api/tags probe of the host's Ollama, and an
// embedding_map census), so the first turn of a session can compute the query embedding while
// the name is still unknown and the second turn can look it up once the name exists. The two
// turns then disagree about the cache key and the identical query is computed twice. Rather
// than depend on host timing, pin the interleaving: turn 1 resolves no model, the probe lands
// between the turns, turn 2 resolves nomic-embed-text.
function stubEmbeddingModel() {
  const original = embeddings.getEmbeddingModel;
  let modelName = null;
  embeddings.getEmbeddingModel = () => modelName;
  return {
    resolveTo(name) { modelName = name; },
    restore() { embeddings.getEmbeddingModel = original; },
  };
}

test('a model name that resolves between two turns cannot make the repeated query recompute', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
  const model = stubEmbeddingModel();
  const spy = stubEmbeddings();
  const sessionId = `query-embed-cache-model-late-${Date.now()}`;
  try {
    const firstOffer = await runSearchTurn(sessionId, 'late model query');
    model.resolveTo('nomic-embed-text'); // the async probe settles between the two turns
    const secondOffer = await runSearchTurn(sessionId, 'late model query');
    assert.ok(firstOffer.includes('search_memories'));
    assert.ok(secondOffer.includes('search_memories'));
  } finally {
    spy.restore();
    model.restore();
  }
  assert.deepEqual([...spy.calls].sort(), [...new Set(spy.calls)].sort(), 'a name that resolves mid-process must not turn a cache hit into a recompute');
  assert.ok(spy.calls.includes('late model query'));
});

test('a model name that lands while the first compute runs still caches under that name', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
  const qec = require('../lib/query-embed-cache');
  qec._clearForTests();
  let reads = 0;
  let computes = 0;
  const fake = {
    // null on the lookup read, the resolved name on the read that follows the compute
    getEmbeddingModel: () => (++reads === 1 ? null : 'nomic-embed-text'),
    async computeEmbedding() { computes += 1; return [0.5, 0.5]; },
  };
  try {
    const first = await qec.cachedComputeEmbedding(fake, 'store-side model query');
    const second = await qec.cachedComputeEmbedding(fake, 'store-side model query');
    assert.deepEqual(first, [0.5, 0.5]);
    assert.deepEqual(second, [0.5, 0.5]);
    assert.equal(computes, 1, 'the vector must be filed under the model name the compute used, not the name the lookup lacked');
  } finally {
    qec._clearForTests();
  }
});

test('a vector filed before the name resolved is never served to another model', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '1';
  const qec = require('../lib/query-embed-cache');
  qec._clearForTests();
  let computes = 0;
  const fake = {
    getEmbeddingModel: () => null, // this process has not selected a model yet
    async computeEmbedding() { computes += 1; return [1, 0]; },
  };
  try {
    await qec.cachedComputeEmbedding(fake, 'pre-resolution query');
    assert.equal(computes, 1);
    // The name resolves: the same process, same query -> the warm-up entry is served and bound.
    assert.deepEqual(qec.getCachedQueryEmbedding('pre-resolution query', 'nomic-embed-text'), [1, 0]);
    // A different model is a different vector space: it must not receive that entry.
    assert.equal(qec.getCachedQueryEmbedding('pre-resolution query', 'voyage-3-lite'), null);
    assert.equal(qec.getCachedQueryEmbedding('pre-resolution query'), null);
  } finally {
    qec._clearForTests();
  }
});

test('MEMDA_QUERY_EMBED_CACHE=0 recomputes on every call (previous behaviour)', async () => {
  process.env.MEMDA_QUERY_EMBED_CACHE = '0';
  const spy = stubEmbeddings();
  const sessionId = `query-embed-cache-disabled-${Date.now()}`;
  let firstTurnCalls = 0;
  let firstTurnSet = [];
  try {
    const firstOffer = await runSearchTurn(sessionId, 'repeated query with cache off');
    firstTurnCalls = spy.calls.length;
    firstTurnSet = [...spy.calls].sort();
    const secondOffer = await runSearchTurn(sessionId, 'repeated query with cache off');
    assert.ok(firstOffer.includes('search_memories'));
    assert.ok(secondOffer.includes('search_memories'));
  } finally {
    spy.restore();
  }
  assert.ok(firstTurnCalls >= 1);
  assert.equal(spy.calls.length, 2 * firstTurnCalls, 'caching disabled must recompute every string on every turn');
  assert.deepEqual(spy.calls.slice(firstTurnCalls).sort(), firstTurnSet, 'the second turn recomputes exactly the first turn\'s strings');
});
