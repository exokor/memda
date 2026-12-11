'use strict';

// The stat-keyed cache shared by the resume preflight and the launch planner:
// transcriptHasConversation (resume-preflight.js) and the codex rollout stat
// (launch-plan-worker.js) both re-run their fs work on EVERY activation of the
// same session, even though the underlying file is almost always unchanged
// between one activation and the next.
//
// The cache key folds the file's (mtimeMs, size) into the key itself, so the
// cache never needs an expiry: a modified file naturally produces a new key
// (miss then recompute), while re-activating an unmodified file always reuses
// the previously computed key (hit then skip the read entirely). This is why
// the TTL is effectively "infinite" -- staleness is impossible by
// construction, not because entries are assumed to live forever.
//
// Built on the existing bounded-cache primitive (lib/ttl-memo.js) rather than
// a new eviction implementation -- ttlMs: Infinity turns its TTL check into a
// no-op. get() additionally refreshes recency on a cache HIT (ttl-memo's own
// get() only touches the backing Map on a miss), so eviction is true
// least-recently-USED, not merely least-recently-inserted.

const { createTtlMemo } = require('./ttl-memo');

const DEFAULT_MAX_ENTRIES = 1000;
const KEY_SEP = String.fromCharCode(31); // ASCII unit separator: never appears in a real fs path

function statCacheKey(resolvedPath, mtimeMs, size) {
  const parts = [String(resolvedPath), String(Number(mtimeMs) || 0), String(Number(size) || 0)];
  return parts.join(KEY_SEP);
}

function createStatKeyedCache(options) {
  const opts = options || {};
  const max = opts.max || DEFAULT_MAX_ENTRIES;
  const memo = createTtlMemo({ ttlMs: Infinity, max });

  // Returns the cached value for (resolvedPath, mtimeMs, size) if present;
  // otherwise runs compute() and stores the result (unless cacheIf(value)
  // says not to -- e.g. an "unreadable, treat conservatively" sentinel that a
  // caller doesn't want pinned under a key that a later, readable stat would
  // want to recompute).
  function get(resolvedPath, mtimeMs, size, compute, cacheIf) {
    const key = statCacheKey(resolvedPath, mtimeMs, size);
    let computed = false;
    const value = memo.get(key, function () {
      computed = true;
      return compute();
    }, cacheIf);
    if (!computed) {
      // Cache hit: ttl-memo's own get() returns the stored value without
      // touching the Map, so bump recency here to make eviction real LRU.
      memo.set(key, value);
    }
    return value;
  }

  return {
    get: get,
    delete: function (resolvedPath, mtimeMs, size) {
      return memo.delete(statCacheKey(resolvedPath, mtimeMs, size));
    },
    clear: function () { memo.clear(); },
    get size() { return memo.size; },
  };
}

module.exports = { createStatKeyedCache: createStatKeyedCache, statCacheKey: statCacheKey, DEFAULT_MAX_ENTRIES: DEFAULT_MAX_ENTRIES };
