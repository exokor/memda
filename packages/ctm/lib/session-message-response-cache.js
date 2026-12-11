'use strict';

// Serialized-response cache for the session-messages handler.
//
// The conversation PARSE is already memoized (and offloaded to the read pool),
// but every poll of /api/session/messages still re-runs the per-poll pipeline
// on the main thread: stream-tail merge -> exclusions (with a fresh DB read) ->
// image-ref attach -> chronological sort -> JSON.stringify of the full visible
// array (perf op `apiSessionMessages:serializeResponse`, observed to run into seconds
// under load). Because the endpoint is POLLED and most sessions are
// idle between turns, the cheapest large win is to cache the finished response
// BYTES keyed on a pure function of the output, so a steady-state poll becomes a
// Map lookup + res.end(buffer) with zero parse/merge/sort/stringify.
//
// The cache stores the DURABLE BASE response (no live stream tail). The caller
// layers the cheap live tail on top when present (added > 0) and only then
// rebuilds; a clean hit (added === 0) serves the cached buffer verbatim.
//
// Invalidation is automatic by construction: the key embeds a source-version
// token (row count + extracted length, or blob size + length), an exclusions
// version, and an image-refs version, so any change that alters the output bytes
// produces a different key. Bump RESPONSE_CACHE_SCHEMA_VERSION whenever the
// response SHAPE changes so old cached bytes can never be served post-deploy.

const RESPONSE_CACHE_SCHEMA_VERSION = 2;

function _norm(v) {
  // Normalize undefined/null/'' to a single sentinel so optional inputs collapse
  // consistently (e.g. an omitted offset and offset:0 share a key).
  if (v === undefined || v === null || v === '') return '0';
  return String(v);
}

// Build the cache key from the components that fully determine the response bytes.
// The live stream tail is intentionally EXCLUDED — it is layered on the main
// thread per-poll and never part of the cached base.
function buildResponseCacheKey(parts = {}) {
  return [
    'v', RESPONSE_CACHE_SCHEMA_VERSION,
    _norm(parts.sessionId),
    _norm(parts.sourceVersion),
    _norm(parts.exclusionsVersion),
    _norm(parts.imageRefsVersion),
    _norm(parts.offset),
    _norm(parts.limit),
    _norm(parts.mode),
  ].join('|');
}

// Bounded LRU keyed by string, mirroring the conversation parse-cache discipline:
// delete-then-set to refresh recency, evict the oldest (first Map key) on overflow.
function createResponseCache(opts = {}) {
  const maxEntries = Number.isFinite(opts.maxEntries) && opts.maxEntries > 0
    ? Math.floor(opts.maxEntries)
    : 64;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.floor(opts.maxBytes)
    : Infinity;
  const maxEntryBytes = Number.isFinite(opts.maxEntryBytes) && opts.maxEntryBytes > 0
    ? Math.floor(opts.maxEntryBytes)
    : maxBytes;
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
    ? Math.floor(opts.ttlMs)
    : 15 * 60 * 1000;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const map = new Map();
  let retainedBytes = 0;
  let highWaterBytes = 0;
  let evictions = 0;
  let pressureEvictions = 0;
  let oversizedRejections = 0;
  let rejectedEntryBytes = 0;

  function entryBytes(entry) {
    return Buffer.isBuffer(entry?.buffer) ? entry.buffer.length : 0;
  }

  function remove(key) {
    if (!map.has(key)) return false;
    retainedBytes -= entryBytes(map.get(key));
    return map.delete(key);
  }

  function get(key) {
    if (!map.has(key)) return undefined;
    const entry = map.get(key);
    const insertedAtMs = Number(entry?.insertedAtMs || 0);
    if (insertedAtMs > 0 && now() - insertedAtMs > ttlMs) {
      remove(key);
      return undefined;
    }
    // Refresh recency: re-insert at the tail.
    map.delete(key);
    map.set(key, entry);
    return entry;
  }

  function set(key, entry, setOpts = {}) {
    remove(key);
    if (setOpts.skip === true) return entry;
    if (entry && typeof entry === 'object' && !Number.isFinite(entry.insertedAtMs)) {
      entry.insertedAtMs = now();
    }
    const bytes = entryBytes(entry);
    if (bytes > maxEntryBytes || bytes > maxBytes) {
      oversizedRejections += 1;
      rejectedEntryBytes += bytes;
      return entry;
    }
    map.set(key, entry);
    retainedBytes += bytes;
    while (map.size > maxEntries || retainedBytes > maxBytes) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
      evictions += 1;
    }
    highWaterBytes = Math.max(highWaterBytes, retainedBytes);
    return entry;
  }

  function del(key) { return remove(key); }
  function deleteBySession(sessionId) {
    const sid = _norm(sessionId);
    const prefix = `v|${RESPONSE_CACHE_SCHEMA_VERSION}|${sid}|`;
    let removed = 0;
    for (const key of Array.from(map.keys())) {
      if (!String(key).startsWith(prefix)) continue;
      if (remove(key)) removed += 1;
    }
    return removed;
  }
  function clear() { map.clear(); retainedBytes = 0; }
  function shrinkToBytes(targetBytes) {
    const target = Math.max(0, Math.floor(Number(targetBytes) || 0));
    const beforeBytes = retainedBytes;
    let evicted = 0;
    while (retainedBytes > target && map.size > 0) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
      evictions += 1;
      pressureEvictions += 1;
      evicted += 1;
    }
    return { beforeBytes, afterBytes: retainedBytes, evicted };
  }
  function size() { return map.size; }
  function bytes() { return retainedBytes; }
  function status() {
    return {
      entries: map.size,
      bytes: retainedBytes,
      highWaterBytes,
      maxEntries,
      maxBytes,
      maxEntryBytes,
      evictions,
      oversizedRejections,
      rejectedEntryBytes,
      pressureEvictions,
    };
  }

  return { get, set, delete: del, deleteBySession, clear, shrinkToBytes, size, bytes, status };
}

module.exports = {
  RESPONSE_CACHE_SCHEMA_VERSION,
  buildResponseCacheKey,
  createResponseCache,
};
