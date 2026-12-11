'use strict';

// Peer HTTP dials ask for gzip: the ONE decode for the two transports this repo builds on
// raw `http(s).request` — egress `directFetch()` (packages/shared/network/egress-proxy.js) and CTM's
// pinned peer dial (packages/ctm/lib/peer-transport.js `_pinnedFetch`). WHATWG `fetch` (undici)
// decodes a `content-encoding: gzip` body transparently; these two hand the caller the coded bytes
// unless they are told otherwise, so a dialer that advertises `Accept-Encoding: gzip` would
// otherwise parse gzip as JSON.
//
// The guard is a zlib-bomb cap, not a routing budget: a gzip body's WIRE length says nothing about
// its expanded size, so the DECODED length is counted as it streams and the body is refused once it
// passes `maxBytes`. `DEFAULT_MAX_DECODED_BYTES` mirrors the mesh dial response cap the CTM transport
// already uses (`packages/ctm/lib/population-history-transport.js` `DEFAULT_MAX_RESPONSE_BYTES`,
// 8 MiB) — every gzip-coded peer response today is a single-shot JSON document far below it.
//
// Scope: gzip only (`gzip`/`x-gzip`; the listener emits nothing else — lib/http-response-compression.js).
// A caller that never advertises gzip keeps today's bytes, and a body with no coding is passed
// through untouched.

const zlibDefault = require('node:zlib');
const { Transform } = require('node:stream');

const DEFAULT_MAX_DECODED_BYTES = 8 * 1024 * 1024;

/** The failure a decoded body raises when it passes the cap (or the coding is corrupt). */
class GzipResponseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GzipResponseError';
    this.code = code;
  }
}

/** Case-insensitive `content-encoding` read off a plain header bag. */
function _plainHeaderValue(headers, name) {
  const wanted = String(name).toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

/**
 * The `content-encoding` field of a header source — a WHATWG `Headers` (`get()`), a Node
 * `IncomingMessage.headers` bag, or an array of raw header values. `null` when absent.
 *
 * @param {{get?: Function}|object|null|undefined} headers
 * @returns {string|null}
 */
function contentEncodingOf(headers) {
  if (!headers) return null;
  let value;
  if (typeof headers.get === 'function') value = headers.get('content-encoding');
  else if (typeof headers._headers === 'object' && headers._headers !== null) value = headers._headers['content-encoding'];
  else value = _plainHeaderValue(headers, 'content-encoding');
  if (value === undefined || value === null) return null;
  const raw = Array.isArray(value) ? value.join(',') : String(value);
  return raw.trim() ? raw : null;
}

/**
 * True when the coding chain names gzip (`gzip` or its `x-gzip` alias) — the only coding the CTM
 * listener emits. Parameters (`;q=`-style, never sent on a response) are ignored.
 *
 * @param {{get?: Function}|object|null|undefined} headers
 * @returns {boolean}
 */
function isGzipCoded(headers) {
  const raw = contentEncodingOf(headers);
  if (!raw) return false;
  return raw.split(',').some((entry) => {
    const token = entry.split(';')[0].trim().toLowerCase();
    return token === 'gzip' || token === 'x-gzip';
  });
}

/**
 * Decode a raw gzip entity stream, enforcing `maxBytes` on the DECODED length.
 *
 * The returned `Transform` is the decoded body: it emits decoded chunks, ends when the coded source
 * ends, and emits an `error` — `GzipResponseError` `response_too_large` for an over-cap body, the
 * zlib error for a corrupt one — exactly once. Every failure tears the chain down, so the source
 * socket is released rather than left half-read.
 *
 * @param {import('node:stream').Readable} source the raw (coded) entity stream
 * @param {{maxBytes?: number, zlib?: object}} [options]
 * @returns {import('node:stream').Transform}
 */
function decodeGzipReadable(source, options = {}) {
  const zlib = options.zlib && typeof options.zlib.createGunzip === 'function' ? options.zlib : zlibDefault;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Number(options.maxBytes) : DEFAULT_MAX_DECODED_BYTES;
  const gunzip = zlib.createGunzip();
  let decoded = 0;
  let started = false;
  const cap = new Transform({
    transform(chunk, _encoding, callback) {
      decoded += chunk.length;
      if (decoded > maxBytes) {
        callback(new GzipResponseError('response_too_large', `decoded gzip body exceeds ${maxBytes} bytes`));
        return;
      }
      callback(null, chunk);
    },
  });
  const teardown = () => {
    try { gunzip.destroy(); } catch { /* expected: teardown of a stream that already failed */ }
    try { if (typeof source.destroy === 'function') source.destroy(); } catch { /* expected: same */ }
  };
  // The error listeners are attached EAGERLY — a listener does not put a stream into flowing mode —
  // so an unterminated dial still reports its failure instead of throwing an unhandled `error`.
  source.on('error', (error) => { teardown(); cap.destroy(error); });
  gunzip.on('error', (error) => { teardown(); cap.destroy(error); });
  cap.on('error', () => { teardown(); });
  // ...but the two `pipe()` calls are DEFERRED to the first read of `cap`: `pipe` resumes the source
  // immediately, so piping at construction would drain a response nobody ever read (a caller that
  // returns early on `!res.ok`) into `cap`'s buffer. The uncoded path is lazy too (a raw stream is
  // read only when asked), and this keeps the two transports' behaviour the same.
  cap._read = function _read(...args) {
    if (!started) {
      started = true;
      source.pipe(gunzip);
      gunzip.pipe(cap);
    }
    return Transform.prototype._read.apply(this, args);
  };
  return cap;
}

/**
 * A copy of a plain header bag (`IncomingMessage.headers`, or any object) with the coding-dependent
 * names removed — `content-encoding` (the bytes a caller sees are identity) and `content-length`
 * (the CODED length, which would truncate a read of the decoded bytes).
 *
 * @param {object} headers
 * @returns {object}
 */
function stripContentCodingHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (lower === 'content-encoding' || lower === 'content-length') continue;
    out[key] = value;
  }
  return out;
}

module.exports = {
  DEFAULT_MAX_DECODED_BYTES,
  GzipResponseError,
  contentEncodingOf,
  isGzipCoded,
  decodeGzipReadable,
  stripContentCodingHeaders,
};
