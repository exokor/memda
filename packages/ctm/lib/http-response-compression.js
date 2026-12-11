'use strict';

// One gzip, at the listener
// boundary, for single-shot responses.
//
// Why a boundary module: the census counted 609 `writeHead` sites and ≥12 JSON helper dialects with
// no common helper (decision table), so a per-route edit is not a change anyone can review. This
// module is installed once per request, in `server/init/06.js`'s `_ledgeredHttpHandler`, after the
// origin check and before dispatch, and covers every route at once.
//
// The contract:
//   * `writeHead` is BUFFERED until `end()`; the decision is made there, once, on the final headers
//     (a handler that only calls `setHeader` and then `end()` is handled too — `getHeaders()` is the
//     fallback source).
//   * `end()` with a string/Buffer body, a compressible type, ≥ `minBytes`, a status outside
//     {HEAD, <200, 204, 304}, no `Content-Encoding`, no `Cache-Control: no-transform`, and a request
//     that accepts gzip → async `zlib.gzip(body, { level })` (default level 1).
//   * Everything else is byte-identical to the un-installed response, including any handler that
//     calls `write()`/`flushHeaders()` before `end()`: the deferred head is flushed first and the
//     response then streams untouched (SSE, pipes, upstream relays).
//   * A gzip failure is never a broken response: the original bytes go out and `errors` counts it.
//
// (RFC 9110): the compressed response drops `Content-Length`, sets
// `Content-Encoding: gzip`, merges `Vary: Accept-Encoding`, and moves a strong ETag `"x"` to
// `"x-gzip"` (weak `W/"x"` → `W/"x-gzip"`) — a content-coded representation needs its own validator.
//
// Compression is level 1 on purpose: a large latency win for a small ratio loss,
// where level 6 buys modestly fewer bytes for several times the CPU. The bytes are the point; the
// milliseconds matter more once every response pays them.
//
// No env flag gates any of this: compatibility comes from `Accept-Encoding` negotiation
// alone, so a client that does not ask for gzip gets exactly today's bytes.

const zlibDefault = require('node:zlib');

const DEFAULT_LEVEL = 1;
const DEFAULT_MIN_BYTES = 1024;

// Process-lifetime counters (`compressionStats()`). They cover the responses this
// installer actually EVALUATED: an early bail-out (HEAD, or a request that does not accept gzip)
// returns before any of this, so `compressed + passthrough` is "responses decided on", not
// "requests seen". `bytesIn` is the body as the handler produced it, `bytesOut` the bytes actually
// written (the gzip length when compressed, the original length otherwise).
const _stats = { compressed: 0, passthrough: 0, bytesIn: 0, bytesOut: 0, errors: 0 };

/**
 * RFC 9110 parse of one `Accept-Encoding` field value.
 *
 * `gzip`/`x-gzip` with weight > 0 accepts; an explicit `gzip;q=0` refuses even when `*` is present
 * (an explicit coding beats the wildcard); `*` with weight > 0 accepts anything unlisted. A missing
 * or empty field means "no coding requested" — the caller keeps today's bytes.
 *
 * @param {string|string[]|undefined} acceptEncoding
 * @returns {boolean}
 */
function acceptsGzip(acceptEncoding) {
  if (acceptEncoding === undefined || acceptEncoding === null) return false;
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding);
  if (!raw.trim()) return false;
  let gzipQ = null;
  let starQ = null;
  for (const entry of raw.split(',')) {
    const token = entry.trim();
    if (!token) continue;
    const parts = token.split(';');
    const name = String(parts[0] || '').trim().toLowerCase();
    if (name !== 'gzip' && name !== 'x-gzip' && name !== '*') continue;
    let q = 1;
    for (let i = 1; i < parts.length; i += 1) {
      const match = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(parts[i]);
      if (!match) continue;
      const parsed = Number(match[1]);
      q = Number.isFinite(parsed) ? parsed : 0;
    }
    if (name === '*') starQ = starQ === null ? q : Math.max(starQ, q);
    else gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
  }
  if (gzipQ !== null) return gzipQ > 0;
  if (starQ !== null) return starQ > 0;
  return false;
}

/**
 * The content-coded validator. `'"x"'` → `'"x-gzip"'`; `'W/"x"'` → `'W/"x-gzip"'` (weakness is
 * preserved). An unquoted value is suffixed as-is rather than silently dropped.
 *
 * @param {string} etag
 * @param {string} coding
 * @returns {string}
 */
function suffixEtag(etag, coding) {
  const raw = String(etag === undefined || etag === null ? '' : etag);
  if (!raw) return raw;
  const weak = raw.slice(0, 2).toUpperCase() === 'W/';
  const core = weak ? raw.slice(2).trim() : raw;
  if (core.length >= 2 && core.startsWith('"') && core.endsWith('"')) {
    return `${weak ? 'W/' : ''}"${core.slice(1, -1)}-${coding}"`;
  }
  return `${raw}-${coding}`;
}

/** @returns {{compressed:number, passthrough:number, bytesIn:number, bytesOut:number, errors:number}} */
function compressionStats() {
  return { ..._stats };
}

/** The compressible set, media type only (`; charset=` ignored). */
function _isCompressibleType(contentType) {
  const mediaType = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!mediaType) return false;
  // SSE is `text/*` on paper but a long-lived stream in practice — never coded.
  if (mediaType === 'text/event-stream') return false;
  if (mediaType.startsWith('text/')) return true;
  if (mediaType === 'application/json') return true;
  if (mediaType === 'application/javascript') return true;
  if (mediaType === 'image/svg+xml') return true;
  const slash = mediaType.indexOf('/');
  return slash > 0 && mediaType.slice(slash + 1).endsWith('+json');
}

/** Append `Accept-Encoding` to an existing `Vary` without losing what it already carried. */
function _mergeVary(existing) {
  const value = String(existing === undefined || existing === null ? '' : existing).trim();
  if (!value) return 'Accept-Encoding';
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.some((part) => part === '*' || part.toLowerCase() === 'accept-encoding')) return value;
  return `${value}, Accept-Encoding`;
}

/** Case-insensitive lookup over a header bag (values may be numbers or arrays). */
function _headerValue(headers, name) {
  const wanted = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

/** `writeHead`'s last argument is either a plain object or a flat `[name, value, ...]` array. */
function _headerEntries(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    const out = [];
    for (let i = 0; i + 1 < headers.length; i += 2) out.push([headers[i], headers[i + 1]]);
    return out;
  }
  if (typeof headers === 'object') return Object.entries(headers);
  return [];
}

/**
 * The headers the response WOULD carry: `setHeader` values first, then the buffered `writeHead`
 * argument merged on top (Node's own order — `writeHead` wins on a case-insensitive name clash).
 */
function _effectiveHeaders(res, pending) {
  const out = {};
  if (typeof res.getHeaders === 'function') {
    for (const [name, value] of Object.entries(res.getHeaders())) out[name] = value;
  }
  for (const [name, value] of _headerEntries(pending && pending.headers)) {
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === String(name).toLowerCase()) delete out[existing];
    }
    out[name] = value;
  }
  return out;
}

/** Only a string or a Buffer is a single-shot compressible body; anything else passes through. */
function _toBuffer(body, encoding) {
  if (typeof body === 'string') return Buffer.from(body, encoding || 'utf8');
  if (Buffer.isBuffer(body)) return body;
  return null;
}

/** Reproduce `writeHead`'s own arity — `writeHead(code, undefined, headers)` is NOT the 3-arg form. */
function _callWriteHead(writeHeadFn, res, statusCode, statusMessage, headers) {
  if (statusMessage !== undefined) return writeHeadFn.call(res, statusCode, statusMessage, headers);
  if (headers !== undefined) return writeHeadFn.call(res, statusCode, headers);
  return writeHeadFn.call(res, statusCode);
}

/**
 * Install single-shot gzip on one response. Call once per request, before routing. Never throws and
 * never changes a response it does not compress.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{ level?: number, minBytes?: number, zlib?: object }} [opts]
 * @returns {void}
 */
function installResponseCompression(req, res, opts = {}) {
  const options = opts || {};
  const level = Number.isFinite(Number(options.level)) ? Number(options.level) : DEFAULT_LEVEL;
  const minBytes = Number.isFinite(Number(options.minBytes)) ? Number(options.minBytes) : DEFAULT_MIN_BYTES;
  const zlib = options.zlib && typeof options.zlib.gzip === 'function' ? options.zlib : zlibDefault;

  // A HEAD body does not exist, and a client that never asked for gzip keeps today's bytes.
  if (String((req && req.method) || '').toUpperCase() === 'HEAD') return;
  if (!acceptsGzip(req && req.headers ? req.headers['accept-encoding'] : undefined)) return;

  const originalWriteHead = res.writeHead;
  const originalWrite = res.write;
  const originalEnd = res.end;
  const originalFlushHeaders = typeof res.flushHeaders === 'function' ? res.flushHeaders : null;

  // The buffered `writeHead(status[, statusMessage][, headers])` call, or null when the handler never
  // made one (a `setHeader`-only handler).
  let deferred = null;
  // Set once anything has been written or the socket flushed: the response is a stream, not a
  // single-shot body, so it is passed through from that point on.
  let streaming = false;
  let restored = false;

  function restore() {
    if (restored) return;
    restored = true;
    res.writeHead = originalWriteHead;
    res.write = originalWrite;
    res.end = originalEnd;
    if (originalFlushHeaders) res.flushHeaders = originalFlushHeaders;
  }

  /** Write one buffered head out, exactly as the handler asked for it. */
  function writePending(pending) {
    if (!pending) return;
    _callWriteHead(originalWriteHead, res, pending.statusCode, pending.statusMessage, pending.headers);
  }

  function flushDeferredHead() {
    const pending = deferred;
    deferred = null;
    writePending(pending);
  }

  res.writeHead = function writeHead(statusCode, statusMessage, headers) {
    let message = statusMessage;
    let extra = headers;
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      extra = statusMessage;
      message = undefined;
    }
    deferred = { statusCode, statusMessage: message, headers: extra };
    return this;
  };

  res.write = function write(...args) {
    streaming = true;
    restore();
    flushDeferredHead();
    return originalWrite.apply(res, args);
  };

  if (originalFlushHeaders) {
    res.flushHeaders = function flushHeaders(...args) {
      streaming = true;
      restore();
      flushDeferredHead();
      return originalFlushHeaders.apply(res, args);
    };
  }

  res.end = function end(chunk, encoding, callback) {
    let body = chunk;
    let enc = encoding;
    let cb = callback;
    if (typeof body === 'function') {
      cb = body;
      body = undefined;
      enc = undefined;
    } else if (typeof enc === 'function') {
      cb = enc;
      enc = undefined;
    }

    // A stream already started (write/flushHeaders), or this response is already past its one `end`:
    // hand it back to Node untouched, with any buffered head written first.
    if (streaming || restored) {
      restore();
      flushDeferredHead();
      return originalEnd.call(res, body, enc, cb);
    }

    const pending = deferred;
    deferred = null;
    restore();

    const statusCode = Number(pending ? pending.statusCode : res.statusCode) || 200;
    const headers = _effectiveHeaders(res, pending);
    const contentEncoding = String(_headerValue(headers, 'content-encoding') || '').trim();
    const cacheControl = String(_headerValue(headers, 'cache-control') || '');
    const etag = _headerValue(headers, 'etag');
    const buffer = _toBuffer(body, enc);
    const size = buffer ? buffer.length : 0;

    const compressible = buffer !== null
      && size >= minBytes
      && statusCode >= 200
      && statusCode !== 204
      && statusCode !== 304
      && !contentEncoding
      && !/no-transform/i.test(cacheControl)
      && _isCompressibleType(_headerValue(headers, 'content-type'));

    if (!compressible) {
      // Byte-identical passthrough: the buffered head (if any) is written with the handler's own
      // headers, then the handler's own body.
      _stats.passthrough += 1;
      _stats.bytesIn += size;
      _stats.bytesOut += size;
      writePending(pending);
      return originalEnd.call(res, body, enc, cb);
    }

    _stats.bytesIn += size;
    zlib.gzip(buffer, { level }, (error, compressed) => {
      if (res.destroyed || res.writableEnded) {
        // REPORT: the client went away while zlib ran; the attempt is already counted above and
        // there is no socket left to write to.
        return;
      }
      if (error || !compressed) {
        // expected: a zlib failure degrades to today's bytes, never to a truncated or empty response.
        _stats.errors += 1;
        _stats.passthrough += 1;
        _stats.bytesOut += size;
        writePending(pending);
        originalEnd.call(res, body, enc, cb);
        return;
      }
      _stats.compressed += 1;
      _stats.bytesOut += compressed.length;
      // The coded representation gets its own headers. The four representation-dependent names
      // are dropped from BOTH sources (the `setHeader` store and the buffered `writeHead` object)
      // before the new ones are set.
      for (const name of ['content-length', 'content-encoding', 'vary', 'etag']) {
        if (typeof res.getHeader === 'function' && res.getHeader(name) !== undefined) res.removeHeader(name);
      }
      const coded = {};
      for (const [name, value] of Object.entries(headers)) {
        const lower = name.toLowerCase();
        if (lower === 'content-length' || lower === 'content-encoding' || lower === 'vary' || lower === 'etag') continue;
        coded[name] = value;
      }
      coded['Content-Encoding'] = 'gzip';
      coded.Vary = _mergeVary(_headerValue(headers, 'vary'));
      if (etag !== undefined && etag !== null && String(etag)) coded.ETag = suffixEtag(etag, 'gzip');
      const message = pending ? pending.statusMessage : undefined;
      _callWriteHead(originalWriteHead, res, statusCode, message, coded);
      originalEnd.call(res, compressed, cb);
    });

    return res;
  };
}

module.exports = {
  installResponseCompression,
  acceptsGzip,
  suffixEtag,
  compressionStats,
};
