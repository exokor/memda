'use strict';
//
//
// Before this module, the public/ response path (server.js ~14218) sent the blanket
// `no-cache, no-store, must-revalidate` trio on EVERY static asset — correct against
// staleness (nothing is ever stored) but it forces a full re-download of every asset
// on every load and provides no validator at all. This module gives NON-HTML assets
// (js/css/fonts/images — pure boot-snapshot bytes) a validator keyed to the boot
// asset-tree identity so revalidation is epoch-coherent. Templated HTML (index.html's
// per-request __CTM_*__ env-flag substitution, /m/'s per-request CSP nonce) is
// EXCLUDED at the server.js wiring site and keeps the legacy no-store trio — a
// tree-identity ETag cannot represent per-request substitution, and no-store is also
// the stronger guarantee the stale-client reload nudge relies on for the document.
// A client still holding an earlier boot's assets is why the ETag must track the boot asset tree.
//
// key the ETag to the boot asset-tree identity (`_bootStaticAssets.identity`
// lib/boot-static-assets.js's whole-tree sha256) rather than any per-file hash. One
// identity for the whole tree is CORRECT here — the goal is epoch coherence (this
// boot's assets vs a stale client's assets), not per-file caching granularity. Every
// asset from every boot shares one ETag; the ETag changes only when the boot's asset
// tree changes, so a `location.reload()` performed against a NEW boot always MISSES
// the old validator and pulls fresh bytes, while a reload against the SAME boot can
// cheaply 304.
//
// Kept as a pure, dependency-free module so the header/304 decision is unit-testable
// without booting server.js's HTTP listeners.

/**
 * Builds the strong, quoted ETag for the given boot asset-tree identity.
 * Returns null if identity is falsy/empty (caller should skip ETag/304 handling
 * entirely rather than emit a bogus `""` validator).
 */
function computeStaticAssetETag(bootIdentity) {
  const identity = String(bootIdentity || '');
  if (!identity) return null;
  return `"${identity}"`;
}

/**
 * Returns true when the request's `If-None-Match` header exactly matches the
 * strong ETag this boot would serve. Deliberately simple exact-string comparison —
 * one whole-tree identity means there is only ever one valid current ETag value, so
 * there is no need for the multi-value / weak-comparison logic a per-resource ETag
 * scheme would require.
 */
function ifNoneMatchHits(ifNoneMatchHeader, etag) {
  if (!etag) return false;
  const raw = String(ifNoneMatchHeader || '').trim();
  if (!raw) return false;
  return raw === etag;
}

/**
 * Pure decision: given the boot identity and the request's If-None-Match header,
 * decide whether to answer 304 (no body) or 200 (fresh bytes), and the exact
 * headers to send in either case. Callers own writing the response; this function
 * never touches `req`/`res` so it can be exercised as a plain unit test.
 */
function decideStaticAssetCacheResponse(bootIdentity, ifNoneMatchHeader) {
  const etag = computeStaticAssetETag(bootIdentity);
  if (!etag) {
    return { status: 200, headers: {}, etag: null };
  }
  if (ifNoneMatchHits(ifNoneMatchHeader, etag)) {
    return { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-cache' }, etag };
  }
  return { status: 200, headers: { ETag: etag, 'Cache-Control': 'no-cache' }, etag };
}

/**
 * Full response-head decision for the static-serving site in server.js, including the
 * HTML exclusion. Templated HTML (index.html's per-request __CTM_*__ env-flag
 * substitution, /m/'s per-request CSP nonce) is NEVER validator-cached: a tree-identity
 * ETag cannot represent per-request substitution, so a restart with the same asset tree
 * but changed env flags would 304 a client into stale flag values. HTML therefore keeps
 * the legacy no-store trio — which is also the stronger guarantee the stale-client
 * reload nudge relies on for the document itself. Non-HTML assets are pure boot bytes
 * and get the epoch-keyed validator (same boot → cheap 304, new boot → fresh 200).
 * Positional args so the server.js call site stays a single line inside the
 * frozen-function budget of _handleHttpRequest.
 *
 * Static assets now have TWO representations
 * per boot — identity bytes and gzip bytes — each with its own ETag ("<id>" vs
 * "<id>-gz"). 304 handling must be per representation so a gzip client never 304s
 * against the identity validator or vice versa. The optional 5th arg selects which
 * representation the request is negotiating; it defaults to 'identity' so every
 * pre-existing caller is unchanged. Vary: Accept-Encoding is NOT emitted here —
 * whether a response varies by encoding depends on type/size eligibility, which the
 * static.js call site owns (staticEncodingFor).
 */
function gzipStaticAssetETag(bootIdentity) {
  const etag = computeStaticAssetETag(bootIdentity);
  if (!etag) return null;
  return `${etag.slice(0, -1)}-gz"`;
}

// A static asset requested with THIS
// boot's `?v=<staticIdentity>` is a pure boot-snapshot URL — the query token names
// the exact byte-set, so the response can never go stale for that URL and the client
// may keep it for a year without revalidating over the relay. Callers must pass
// `immutable: true` ONLY when the URL really carries this boot's identity: never for
// templated HTML (/m/'s per-request CSP nonce, index.html's __CTM_*__ substitution),
// never under live reload (`staticLiveReload` changes bytes under the same identity),
// and never for a `?v=` that names a different boot (a stale client must still
// revalidate). Absent/false keeps the pre-existing `no-cache` + ETag head byte-for-byte.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function resolveStaticResponseHead(bootIdentity, ifNoneMatchHeader, ext, contentType, options) {
  if (String(ext) === '.html') {
    return {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
      },
    };
  }
  const opts = options && typeof options === 'object' ? options : null;
  const encoding = opts ? opts.encoding : options;
  const cacheControl = opts && opts.immutable === true ? IMMUTABLE_CACHE_CONTROL : 'no-cache';
  const etag = encoding === 'gzip'
    ? gzipStaticAssetETag(bootIdentity)
    : computeStaticAssetETag(bootIdentity);
  if (!etag) {
    return { status: 200, headers: { 'Content-Type': contentType, 'Cache-Control': cacheControl }, etag: null };
  }
  const status = ifNoneMatchHits(ifNoneMatchHeader, etag) ? 304 : 200;
  return {
    status,
    headers: { 'Content-Type': contentType, 'Cache-Control': cacheControl, ETag: etag },
    etag,
  };
}

module.exports = {
  computeStaticAssetETag, gzipStaticAssetETag, ifNoneMatchHits,
  decideStaticAssetCacheResponse, resolveStaticResponseHead,
  IMMUTABLE_CACHE_CONTROL,
};
