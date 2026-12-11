'use strict';

// A stalled query embedder for MCP lookup tests: isAvailable() says yes, computeEmbedding()
// never settles, and the lookup deadline is 30 ms, so the vector half must time out.
// The query-embedding cache is switched off too: on a host with a live embedder an earlier test
// can leave a real vector for the same query in the shared
// cache, and a cache hit never reaches the stalled computeEmbedding (a prior landing).
// Everything is restored when fn settles.
const STALL_ENV = Object.freeze({
  MEMDA_MCP_LOOKUP_EMBEDDING_TIMEOUT_MS: '30',
  MEMDA_QUERY_EMBED_CACHE: '0',
});

async function withStalledEmbedder(embeddings, fn) {
  const saved = { isAvailable: embeddings.isAvailable, computeEmbedding: embeddings.computeEmbedding };
  const savedEnv = {};
  for (const key of Object.keys(STALL_ENV)) savedEnv[key] = process.env[key];
  embeddings.isAvailable = () => true;
  embeddings.computeEmbedding = () => new Promise(() => {});
  Object.assign(process.env, STALL_ENV);
  try {
    return await fn();
  } finally {
    Object.assign(embeddings, saved);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

module.exports = { withStalledEmbedder };
