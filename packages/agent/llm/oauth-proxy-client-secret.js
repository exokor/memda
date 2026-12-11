'use strict';

// The ONE reader every
// legacy OAuth-relay client uses.
//
// The CTM model proxy (`packages/ctm/oauth-proxy.js`) forwards every request that is not under
// `/r/<alias>/...` or `/_admin/...` to api.anthropic.com with the user's claude.ai OAuth Bearer
// attached. Everything about the caller used to be unauthenticated: any local process -- or any page a
// browser could be made to fetch to loopback -- got that credential attached to its request. The relay
// now requires a per-spawn client secret (packages/ctm/lib/model-proxy/legacy-relay.js), written
// by CTM to `<dataDir>/oauth-proxy/client-secret` 0600 before the proxy child exists.
//
// This module is the client half of that contract:
//   * the secret is read PER REQUEST (never captured at client construction -- these clients are
//     built once and cached for the life of the daemon);
//   * the read is stat-cached on mtime+ino, so a rotation (an atomic rename by CTM's next spawn) is
//     picked up on the very next request and a reader never sees a partial value;
//   * a missing/unreadable/empty file is a NAMED error (`OAUTH_PROXY_SECRET_UNAVAILABLE`), never a
//     placeholder and never a fallback -- a client that cannot read the file is not a legacy client;
//   * a 401 from the relay forces one re-read and one retry, which is what closes the rotation window
//     for a client that was already running when CTM spawned a new proxy. There is no other retry.
//
// The transport seam (`fetchImpl`) is how the secret reaches the SDK: the Anthropic SDK has no
// per-request api-key hook in the version this repo pins, so the client is built with an inert sentinel
// key and every request goes through a fetch that REPLACES it with the current secret.

const fs = require('node:fs');
const path = require('node:path');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');

const OAUTH_PROXY_DIR = 'oauth-proxy';
const CLIENT_SECRET_FILE = 'client-secret';
/** Named refusal for "this process cannot read the proxy's client secret". */
const OAUTH_PROXY_SECRET_UNAVAILABLE = 'OAUTH_PROXY_SECRET_UNAVAILABLE';
/**
 * The key the SDK is constructed with. The SDK refuses to build a request with no credential at all,
 * so this non-empty sentinel keeps its own header validation satisfied -- and `createOauthProxyFetch`
 * then OVERWRITES `x-api-key` on every request with the real secret, so the sentinel is never a
 * credential and never reaches the proxy as one.
 */
const OAUTH_PROXY_KEY_SENTINEL = 'oauth-proxy-client';
const DEFAULT_OAUTH_PROXY_PORT = '3459';

class OauthProxySecretUnavailableError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'OauthProxySecretUnavailableError';
    this.code = OAUTH_PROXY_SECRET_UNAVAILABLE;
    if (cause !== undefined) this.cause = cause;
  }
}

/** The file CTM writes before each fresh proxy spawn; the same path lib/ctm-data-dir.js resolves for CTM. */
function clientSecretPath({ dataDir } = {}) {
  return path.join(String(dataDir || resolveCtmDataDir()), OAUTH_PROXY_DIR, CLIENT_SECRET_FILE);
}

/** The loopback authority of the legacy relay, spelled exactly as CTM's own env spells it. */
function oauthProxyBaseUrl({ port } = {}) {
  const resolved = port === undefined || port === null || port === '' ? DEFAULT_OAUTH_PROXY_PORT : String(port);
  return `http://127.0.0.1:${resolved}`;
}

// stat cache, keyed on the resolved path and invalidated by a change of EITHER mtime or inode (an
// atomic rename changes the inode even when the timestamp resolution would not notice).
let _cache = null;
// Test-only transport override; production never sets it (see `_setFetchImplForTests`).
let _fetchImplOverride = null;

/**
 * Read the current secret. Throws `OauthProxySecretUnavailableError` when it cannot be read: there is
 * deliberately no fallback value.
 * @param {{dataDir?:string, force?:boolean}} [options] `force` bypasses the stat cache (used after a 401)
 * @returns {string} the secret
 */
function readClientSecret({ dataDir, force = false } = {}) {
  const file = clientSecretPath({ dataDir });
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    _cache = null;
    throw new OauthProxySecretUnavailableError(`oauth-proxy client secret is not readable at ${file}`, err);
  }
  if (!force && _cache && _cache.file === file && _cache.mtimeMs === stat.mtimeMs && _cache.ino === stat.ino) {
    return _cache.value;
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    _cache = null;
    throw new OauthProxySecretUnavailableError(`oauth-proxy client secret is not readable at ${file}`, err);
  }
  const value = raw.trim();
  if (!value) {
    _cache = null;
    throw new OauthProxySecretUnavailableError(`oauth-proxy client secret at ${file} is empty`);
  }
  _cache = { file, mtimeMs: stat.mtimeMs, ino: stat.ino, value };
  return value;
}

/** Forget the stat cache (a rotation that reused the same inode+mtime within one request, and tests). */
function _resetClientSecretCache() {
  _cache = null;
}

/** Copy request headers without turning an explicit `null`/`undefined` into the string "null". */
function _requestHeaders(initHeaders) {
  const out = new Headers();
  if (!initHeaders) return out;
  if (typeof initHeaders.forEach === 'function' && typeof initHeaders.get === 'function') {
    initHeaders.forEach((value, name) => {
      if (value !== null && value !== undefined) out.set(name, value);
    });
    return out;
  }
  const entries = Array.isArray(initHeaders) ? initHeaders : Object.entries(initHeaders);
  for (const [name, value] of entries) {
    if (name === undefined || name === null || value === null || value === undefined) continue;
    out.set(String(name), Array.isArray(value) ? value.join(', ') : String(value));
  }
  return out;
}

/**
 * A `fetch` that authenticates every request to the legacy relay with the CURRENT secret and retries
 * exactly once when the relay answers 401 (the rotation window: CTM spawned a fresh proxy between this
 * client's last request and this one).
 * @param {{fetchImpl?:Function, read?:Function, readOptions?:object, retries?:number}} [options]
 */
function createOauthProxyFetch({ fetchImpl = null, read = readClientSecret, readOptions = {}, retries = 1 } = {}) {
  const baseFetch = fetchImpl || _fetchImplOverride || globalThis.fetch;
  return async function oauthProxyFetch(url, init = {}) {
    let attempt = 0;
    for (;;) {
      // attempt > 0 forces the re-read: the value the stat cache held is exactly what the relay just
      // refused, so asking it again for the same answer would spend the one retry for nothing.
      const secret = read({ ...readOptions, force: attempt > 0 });
      const headers = _requestHeaders(init.headers);
      headers.set('x-api-key', secret);
      // The relay's gate reads x-api-key (or `Authorization: Bearer`) and strips BOTH before forwarding,
      // so a caller-side bearer is never a second, unchecked way in.
      headers.delete('authorization');
      const response = await baseFetch(url, { ...init, headers });
      if (attempt >= retries || !response || response.status !== 401) return response;
      attempt += 1;
    }
  };
}

/**
 * The Anthropic SDK client every legacy caller uses: the pinned SDK has no per-request api-key hook
 * (its `apiKey` option is read once, at construction), so the ONE place the current secret can be
 * installed per request is the transport. `createAnthropicProvider` accepts this object through its
 * existing `config._client` seam, so no provider code has to change.
 * @param {{baseUrl?:string, port?:string|number, dataDir?:string, maxRetries?:number}} [options]
 */
function createOauthProxyAnthropicClient({ baseUrl, port, dataDir, maxRetries = 0 } = {}) {
  // Required lazily: this module is also loaded by callers that never build a provider (and by the CTM
  // side of the contract, where the SDK is not installed at all).
  const Anthropic = require('@anthropic-ai/sdk');
  return new Anthropic({
    // Never a real credential: it exists so the SDK's own header validation is satisfied, and
    // `createOauthProxyFetch` overwrites `x-api-key` on every request.
    apiKey: OAUTH_PROXY_KEY_SENTINEL,
    baseURL: baseUrl || oauthProxyBaseUrl({ port }),
    // The legacy relay is one loopback hop from here, and this repo's rule is that the caller owns its
    // own retry policy -- the SDK must not multiply it. The ONLY retry is the single 401 re-read above.
    maxRetries,
    fetch: createOauthProxyFetch({ readOptions: dataDir ? { dataDir } : {} }),
  });
}

/**
 * The runtime config every legacy client passes to `createClient('anthropic', config)`.
 * @param {{port?:string|number, apiKey?:string, baseUrl?:string, dataDir?:string}} [options]
 * @returns {{apiKey:string, baseUrl:string, _client:object}}
 */
function oauthProxyClientConfig({ port, apiKey, baseUrl, dataDir } = {}) {
  const resolvedBaseUrl = baseUrl || oauthProxyBaseUrl({ port });
  const resolvedApiKey = apiKey || _secretOrSentinel(dataDir);
  return {
    // `chat`/`chatStream` never read this field: they go through `_client`, whose fetch stamps the
    // CURRENT secret per request. It is here for the one path with no per-request hook -- the provider's
    // own `listModels()` builds its own x-api-key from the config -- so the availability probe
    // authenticates with a value read through the same stat cache instead of a literal placeholder.
    apiKey: resolvedApiKey,
    baseUrl: resolvedBaseUrl,
    _client: createOauthProxyAnthropicClient({ baseUrl: resolvedBaseUrl, dataDir }),
  };
}

/** The secret for the construction-time apiKey above; an unreadable file is NOT fatal here, because the
 *  request path (the fetch) is what reports `OAUTH_PROXY_SECRET_UNAVAILABLE` by name. */
function _secretOrSentinel(dataDir) {
  try {
    return readClientSecret({ dataDir });
  } catch (err) {
    return OAUTH_PROXY_KEY_SENTINEL;
  }
}

/** Test seam (never set in production): the transport every adapter created afterwards uses. */
function _setFetchImplForTests(fetchImpl) {
  _fetchImplOverride = typeof fetchImpl === 'function' ? fetchImpl : null;
}

module.exports = {
  OAUTH_PROXY_SECRET_UNAVAILABLE,
  OAUTH_PROXY_KEY_SENTINEL,
  OauthProxySecretUnavailableError,
  clientSecretPath,
  oauthProxyBaseUrl,
  readClientSecret,
  createOauthProxyFetch,
  createOauthProxyAnthropicClient,
  oauthProxyClientConfig,
  _resetClientSecretCache,
  _setFetchImplForTests,
};
