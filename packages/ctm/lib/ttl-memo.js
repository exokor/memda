'use strict';

// Tiny single-value-per-key TTL memo with bounded LRU eviction.
//
// WHY: several hot read paths (e.g. the per-poll /api/session/prompts freshness
// probe and the per-miss codex-source probe) run a synchronous SQLite read on the
// MAIN event loop on every call. Under many sessions polling concurrently those
// reads stack into multi-hundred-ms event-loop blocks (observed up to 790ms on a
// dev storm, multi-second on the primary with cold pages). The values they read
// change rarely (a user-prompt count, a session's codex-ness), so collapsing
// repeated identical reads behind a short TTL removes the main-thread work without
// changing the answer beyond a sub-second/short staleness window — strictly cheaper.
//
// compute() runs only on a miss or after the TTL expires. now() is injectable so
// the behavior is deterministically unit-testable. ttlMs<=0 disables caching
// entirely (every get() recomputes) so the cache can be turned off via env.
//
// The former lib/cache-ttl.js (an env-string TTL parser +
// freshness predicate) folded in here as the `ttlRaw` parse option — pass the raw env value and
// `{ defaultMs, minPositiveMs }` instead of pre-parsing. parseCacheTtl/isCacheFresh stay exported
// unchanged for callers that keep their own `cachedAt` (server.js's recent-sessions cache).

// Parse a raw env-string TTL: '' / null / non-numeric / negative -> defaultMs; 0 -> 0 (cache
// off); any positive value is floored at minPositiveMs so a typo can't turn the cache into a
// per-call recompute.
function parseCacheTtl(raw, options = {}) {
  const defaultMs = Math.max(0, Number(options.defaultMs) || 0);
  const minPositiveMs = Math.max(1, Number(options.minPositiveMs) || 1);
  if (raw == null || raw === '') return defaultMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return defaultMs;
  if (parsed === 0) return 0;
  return Math.max(minPositiveMs, parsed);
}

function isCacheFresh({ cachedAt, now = Date.now(), ttlMs }) {
  const ttl = Math.max(0, Number(ttlMs) || 0);
  return ttl > 0 && (Number(now) - Number(cachedAt || 0)) < ttl;
}

function createTtlMemo(options = {}) {
  const { ttlMs, max = 512, now = Date.now } = options;
  const store = new Map(); // key -> { value, at }
  // `ttlRaw` present (even as undefined — an unset env var) selects the parse path.
  const ttl = 'ttlRaw' in options
    ? parseCacheTtl(options.ttlRaw, { defaultMs: options.defaultMs, minPositiveMs: options.minPositiveMs })
    : (Number(ttlMs) || 0);
  const cap = Math.max(1, Number(max) || 512);

  // Return the cached value for `key` if still fresh, else run compute(), store the
  // result (unless cacheIf(value) === false), and return it. cacheIf lets callers
  // skip caching sentinel/error values (e.g. a null "do-not-trust" freshness key)
  // so a transient failure isn't pinned for the whole TTL.
  function get(key, compute, cacheIf) {
    const t = now();
    if (ttl > 0) {
      const hit = store.get(key);
      if (hit && (t - hit.at) < ttl) return hit.value;
    }
    const value = compute();
    if (ttl > 0 && (typeof cacheIf !== 'function' || cacheIf(value))) {
      set(key, value, t);
    }
    return value;
  }

  function set(key, value, at) {
    if (ttl <= 0) return value;
    store.delete(key); // refresh LRU recency
    store.set(key, { value, at: at == null ? now() : at });
    while (store.size > cap) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    return value;
  }

  return {
    get,
    set,
    delete: (key) => store.delete(key),
    clear: () => store.clear(),
    get size() { return store.size; },
  };
}

module.exports = { createTtlMemo, parseCacheTtl, isCacheFresh };
