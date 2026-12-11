'use strict';

// "a repeat peer read whose content has not changed
// transfers no body". This is the ONE in-memory revalidating cache the peer pollers share — the
// generalisation of the low-connectivity original in lib/pool-config.js `_revalidated` (:573),
// which folds one member GET through its validator. Nothing here reads the network: a caller asks
// `validatorFor(key)` for the held tag, dials with `If-None-Match`, then hands the answer to
// `settle(key, response)`, which turns a 304 back into a 200 carrying the body we already held.
//
// The cache is deliberately SHAPE-AGNOSTIC: the two peer dialers return different response shapes —
// `forwardMachineHttp` (lib/remote-machine-proxy.js) resolves `{ok, status, text, etag, contentType}`
// with `text` a STRING, while `peerFetch` (lib/peer-transport.js) resolves a fetch-like Response
// (`headers.get('etag')`, `text()` async). `settle` reads whichever it is handed and returns a fresh
// response OF THE SAME SHAPE, so a caller keeps its own parsing unchanged.

const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The held Etag of a response, whichever of the two peer shapes it is. '' when it carries none. */
function _etagOf(response) {
  if (!response || typeof response !== 'object') return '';
  const headers = response.headers;
  if (headers && typeof headers.get === 'function') {
    const value = headers.get('etag');
    return value == null ? '' : String(value);
  }
  if (headers && typeof headers === 'object' && headers.etag) return String(headers.etag);
  return typeof response.etag === 'string' ? response.etag : '';
}

/** The content-type of a response, whichever shape. '' when it carries none. */
function _contentTypeOf(response) {
  if (!response || typeof response !== 'object') return '';
  const headers = response.headers;
  if (headers && typeof headers.get === 'function') {
    const value = headers.get('content-type');
    return value == null ? '' : String(value);
  }
  if (headers && typeof headers === 'object' && headers['content-type']) return String(headers['content-type']);
  return typeof response.contentType === 'string' ? response.contentType : '';
}

/**
 * Read the response body as a string. A fetch-like `text()` is awaited; an already-buffered
 * `text` string (the `forwardMachineHttp` shape) is returned as is. Never throws — a body that
 * cannot be read is '' (the entry is then simply not worth holding).
 */
async function _textOf(response) {
  if (!response || typeof response !== 'object') return '';
  if (typeof response.text === 'function') {
    try {
      return String(await response.text());
    } catch {
      // expected: an unreadable/torn body is no body to hold — the caller keeps its own response
      return '';
    }
  }
  return response.text == null ? '' : String(response.text);
}

/** Is this the fetch-like shape (a `text()` function) rather than `forwardMachineHttp`'s plain object? */
function _isFetchLike(response) {
  return !!response && typeof response === 'object' && typeof response.text === 'function';
}

/** A fresh fetch-like Response carrying `text`, so a fetch caller keeps `ok/status/headers/text()/json()`. */
function _fetchLikeResponse(status, etag, contentType, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get(name) {
        const key = String(name == null ? '' : name).toLowerCase();
        if (key === 'etag') return etag || null;
        if (key === 'content-type') return contentType || null;
        return null;
      },
    },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/**
 * Rebuild the caller's own response shape around `{status, etag, contentType, text}`. A fetch-like
 * input yields a fetch-like output; the `forwardMachineHttp` plain object keeps its extra fields
 * (`contentType`, …) and its string `text`.
 */
function _equivalentResponse(template, status, etag, contentType, text) {
  if (_isFetchLike(template)) return _fetchLikeResponse(status, etag, contentType, text);
  const ok = status >= 200 && status < 300;
  return {
    ...(template && typeof template === 'object' ? template : {}),
    ok,
    status,
    text,
    ...(etag ? { etag } : {}),
    ...(contentType ? { contentType } : {}),
  };
}

/**
 * One LRU cache of last-seen bodies, keyed by the caller's own string
 * (`${instanceId} ${method} ${pathname}${search}`).
 *
 * @param {{maxEntries?:number, maxBodyBytes?:number}} [options]
 * @returns {{
 *   validatorFor(key:string): string|undefined,
 *   settle(key:string, response:object): Promise<object>,
 *   stats(): {hits:number, misses:number, stored:number, evicted:number},
 *   reset(): void,
 *   key(instanceId:string, method:string, pathname:string, search?:string): string,
 * }}
 */
function createRevalidatingCache({ maxEntries = DEFAULT_MAX_ENTRIES, maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  const entryCap = Math.max(0, Number(maxEntries) || 0);
  const bodyCap = Math.max(0, Number(maxBodyBytes) || 0);
  /** insertion-ordered = LRU: a touched key is re-inserted at the tail. */
  const store = new Map();
  let hits = 0;
  let misses = 0;
  let evicted = 0;

  function touch(key, entry) {
    store.delete(key);
    store.set(key, entry);
  }

  function drop(key) {
    if (store.delete(key)) evicted += 1;
  }

  function validatorFor(key) {
    const k = String(key == null ? '' : key);
    const entry = store.get(k);
    if (!entry) {
      misses += 1;
      return undefined;
    }
    touch(k, entry); // LRU: a read counts as a use
    return entry.etag;
  }

  function key(instanceId, method, pathname, search = '') {
    return `${String(instanceId == null ? '' : instanceId)} ${String(method || 'GET').toUpperCase()} ${String(pathname == null ? '' : pathname)}${String(search == null ? '' : search)}`;
  }

  async function settle(key0, response) {
    if (!response || typeof response !== 'object') return response;
    const k = String(key0 == null ? '' : key0);
    const status = Number(response.status) || 0;
    if (status === 304) {
      const held = store.get(k);
      if (!held) {
        // A 304 we never asked to be answered from memory: report the same `502` the pool-config
        // original does, never a silent empty body.
        misses += 1;
        return _equivalentResponse(response, 502, '', '', '');
      }
      touch(k, held);
      hits += 1;
      return _equivalentResponse(response, 200, held.etag, held.contentType, held.text);
    }
    if (status === 200) {
      const etag = _etagOf(response);
      if (!etag) {
        // A 200 with no validator can never be revalidated — forget whatever we held for the key.
        store.delete(k);
        return response;
      }
      const text = await _textOf(response);
      const contentType = _contentTypeOf(response);
      if (text.length > bodyCap) {
        // Over the byte budget: never held (an entry that big would defeat the point of the cache).
        drop(k);
        return response;
      }
      if (entryCap <= 0) {
        drop(k);
        return response;
      }
      store.set(k, { etag, status: 200, text, contentType });
      while (store.size > entryCap) drop(store.keys().next().value);
      return _equivalentResponse(response, 200, etag, contentType, text);
    }
    // Any other status (404/409/5xx, a transport-shaped `ok:false`): pass it through and keep the
    // held entry — a transient non-200 is not evidence the content changed.
    return response;
  }

  return {
    validatorFor,
    settle,
    key,
    stats: () => ({ hits, misses, stored: store.size, evicted }),
    reset: () => {
      store.clear();
      hits = 0;
      misses = 0;
      evicted = 0;
    },
  };
}

module.exports = { createRevalidatingCache, _internal: { _etagOf, _textOf, _isFetchLike } };
