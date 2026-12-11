'use strict';

const { boolFlag } = require('../lib/env-flags');

// Ollama reachability for embeddings (moved out of embeddings.js, which is at its file-size freeze).
// isAvailable() is a 60 s snapshot read: foreground callers never block on the network, and a
// stale snapshot starts one background refresh. refresh() is the awaited form (create-memda fleet fixes):
// provider selection awaits refresh() once before choosing a model, or a fresh auto
// install with Ollama running reports "no provider" forever.
// A fresh process starts with
// { value: null, ts: 0 } — null means "never probed", which cachedReachability() reports as null so
// the embedding_status ping says state:'probing' instead of a stale provider_unreachable.
// isAvailable() and refresh() keep their boolean contract (null reads as false there).

const SNAPSHOT_TTL_MS = 60000;
const PROBE_TIMEOUT_MS = 1500;

function createOllamaReachability(metrics = { hits: 0, misses: 0 }) {
  let cache = { value: null, ts: 0 };
  let inFlight = null;

  function isAvailable() {
    // Allow tests to disable Ollama detection
    if (boolFlag('MEMDA_DISABLE_OLLAMA', false)) return false;
    if (Date.now() - cache.ts < SNAPSHOT_TTL_MS) {
      metrics.hits += 1;
      return cache.value === true;
    }
    metrics.misses += 1;
    if (!inFlight) {
      inFlight = fetch(`${process.env.OLLAMA_BASE_URL || 'http://localhost:11434'}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
        .then((response) => { cache = { value: response.ok, ts: Date.now() }; })
        .catch(() => { cache = { value: false, ts: Date.now() }; })
        .finally(() => { inFlight = null; });
    }
    return cache.value === true;
  }

  // Never rejects: a probe failure means unreachable.
  async function refresh() {
    if (boolFlag('MEMDA_DISABLE_OLLAMA', false)) return false;
    try {
      if (!inFlight) isAvailable();
      if (inFlight) await inFlight;
    } catch { /* expected: a probe failure means Ollama is unreachable — report false, never reject into the caller */ return false; }
    return cache.value === true;
  }

  // The last probe result without starting one — true|false, or null when never probed.
  // MEMDA_DISABLE_OLLAMA is a definite "unreachable", never "probing".
  function cachedReachability() {
    if (boolFlag('MEMDA_DISABLE_OLLAMA', false)) return false;
    return cache.value;
  }

  function snapshot() { return cache; }
  function reset() { cache = { value: null, ts: 0 }; inFlight = null; }

  return { isAvailable, refresh, cachedReachability, snapshot, reset };
}

module.exports = { createOllamaReachability, SNAPSHOT_TTL_MS, PROBE_TIMEOUT_MS };
