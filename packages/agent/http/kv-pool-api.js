'use strict';

// The four Memda brain-`kv_store` routes the CTM pool's new `memdaKv` adapter
// (packages/ctm/lib/pool-config-adapters.js) dials through `memdaOwnerWrite`, so a pool-scoped
// kv row is shared across the pool:
//
//   GET    /api/memda/kv/:key        -> { key, value }        (value = the stored string, or null)
//   PUT    /api/memda/kv/:key        { value }                -> { ok: true, key }
//   DELETE /api/memda/kv/:key        -> { ok: true, key }
//   GET    /api/memda/kv?scope=pool  -> { keys: string[] }
//
// SCOPE. Every key route refuses, with 403 { code: 'kv_not_pool_scope' }, any key whose
// scopeOf('memda.kv.' + key) is not 'pool' — a machine fact (a cursor, an install fact, a health
// stamp) or a credential never crosses the pool boundary. `list` returns only the pool-scoped keys,
// filtered with the SAME scope table the CTM pool uses (packages/shared/config-scope.js), so the two sides
// cannot drift.
//
// AUTH ("owner-loopback only"). A request is served only when it is a loopback request that
// carries the CTM owner token `memdaOwnerWrite` sends — the exact check the on-box leaves already use
// (api-memda.js's /api/memda/internal/brain-op guard, http/model-proxy-providers.js). It is never
// enough to hold the token: CTM's generic proxy attaches that bearer for remote callers, so the
// loopback peer is what confines this surface to the host. Every other caller gets 403
// { code: 'kv_loopback_only' }.
//
// STORAGE. Values are read and written verbatim through the brain's own getKv / setKv / deleteKv; the
// kv_store format is unchanged (a non-string value is JSON-serialised so the column stays TEXT).

const { jsonResponse, readBody } = require('./api-utils');
const { scopeOf } = require('@memda/shared/config-scope');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
const { strFlag } = require('../lib/env-flags');

const KV_PREFIX = '/api/memda/kv';
const KV_SCOPE_FAMILY = 'memda.kv';

// The Memda service token these routes prove against. Injected by a test; in a real run it is the
// same MEMDA_API_TOKEN `memdaOwnerWrite` carries. An EMPTY token means no proof can ever match, so the
// gate below refuses (fail-closed) — exactly as the sibling on-box leaves do.
function _memdaToken(token) {
  return typeof token === 'string' ? token : strFlag('MEMDA_API_TOKEN', '');
}

function _scopeOfKey(key) {
  return scopeOf(`${KV_SCOPE_FAMILY}.${key}`);
}

// The raw kv key from a `/api/memda/kv/<key>` path, or null when the path is not a single-key route.
function _keyFromPath(pathname) {
  if (!pathname.startsWith(`${KV_PREFIX}/`)) return null;
  const raw = pathname.slice(KV_PREFIX.length + 1);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null; // expected: a malformed percent-escape is not a key
  }
}

function _refuse(res, code) {
  // Both spellings: the canonical name is `code`; the repo's on-box leaves name `error`.
  jsonResponse(res, { error: code, code }, 403);
  return true;
}

/** The pool-scoped `kv_store` keys, read through the SAME scope table the CTM pool uses. */
function _listPoolKeys(brainApi) {
  const db = typeof brainApi.getDb === 'function' ? brainApi.getDb() : null;
  if (!db || typeof db.prepare !== 'function') return null; // the store could not be read
  const rows = db.prepare('SELECT key FROM kv_store').all() || [];
  return rows
    .map((row) => row && row.key)
    .filter((key) => typeof key === 'string' && key.length > 0 && _scopeOfKey(key) === 'pool');
}

function handleKvPoolApi(req, res, url, { isLoopbackRequest, brainApi, token } = {}) {
  const pathname = url.pathname;
  const isCollection = pathname === KV_PREFIX;
  const key = isCollection ? null : _keyFromPath(pathname);
  if (!isCollection && key === null) return false; // not this family
  const method = req.method;
  // Only GET is defined on the collection; the single-key routes are GET/PUT/DELETE. Anything else
  // under the prefix is not claimed here (the frozen dispatcher falls through).
  if (isCollection ? method !== 'GET' : !['GET', 'PUT', 'DELETE'].includes(method)) return false;

  // Owner loopback only.
  if (typeof isLoopbackRequest !== 'function' || !isLoopbackRequest(req)) return _refuse(res, 'kv_loopback_only');
  if (!hasInternalCallerProof(req, _memdaToken(token))) return _refuse(res, 'kv_loopback_only');

  const api = brainApi || require('../brain');

  if (isCollection) {
    const keys = _listPoolKeys(api);
    if (keys === null) return jsonResponse(res, { error: 'kv_store_unavailable' }, 503), true;
    return jsonResponse(res, { keys }, 200), true;
  }

  // A machine fact, a credential or a family key is never reachable here.
  if (_scopeOfKey(key) !== 'pool') return _refuse(res, 'kv_not_pool_scope');

  if (method === 'GET') {
    const value = typeof api.getKv === 'function' ? api.getKv(key) : null;
    return jsonResponse(res, { key, value: value === undefined ? null : value }, 200), true;
  }
  if (method === 'DELETE') {
    api.deleteKv(key);
    return jsonResponse(res, { ok: true, key }, 200), true;
  }
  // PUT: store the value verbatim (a non-string is JSON-serialised so kv_store stays TEXT).
  readBody(req, { maxBytes: 64 * 1024 })
    .then((body) => {
      const hasValue = body && Object.prototype.hasOwnProperty.call(body, 'value');
      const value = hasValue ? body.value : undefined;
      if (!hasValue || value === null || value === undefined) return jsonResponse(res, { error: 'kv_value_required' }, 400);
      api.setKv(key, typeof value === 'string' ? value : JSON.stringify(value));
      return jsonResponse(res, { ok: true, key }, 200);
    })
    .catch(() => jsonResponse(res, { error: 'invalid_json' }, 400));
  return true;
}

module.exports = { handleKvPoolApi, KV_PREFIX };
