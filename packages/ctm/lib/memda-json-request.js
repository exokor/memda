'use strict';

// "Broker": the authenticated
// JSON request/response transport, extracted verbatim out of lib/memda-client.js so the client stays
// the module that owns the port/token/causal-header SOURCES while this one owns the request mechanics.
//
// `createJsonRequest({ getPort, getToken, causalHeadersForRequest })` -> requestJson(pathname, options)
// is the seam: lib/memda-client.js instantiates it with its own getPort/getToken/causalHeadersForRequest,
// so every existing caller is byte-compatible, and a test can drive the transport with fakes.
//
// `maxResponseBytes` is OPTIONAL and additive. Existing callers omit it and keep the unbounded read
// they always had. When set, the response is counted as Buffer BYTES while it arrives and the request
// is destroyed/rejected the moment the cap is crossed, so a runaway payload is never fully buffered.
//
// Terminal paths are exhaustive on purpose:
//   * resolve  -> the response ended
//   * reject   -> transport error, abort, over-cap, or a response that was aborted/closed PREMATURELY
//                 (an aborted/closed response that never reached `end` must reject, never hang)
//   * every one of them removes the AbortSignal listener exactly once (settle() -> cleanup()), so a
//     long-lived signal cannot accumulate handlers across calls.

const http = require('http');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

function createJsonRequest({ getPort, getToken, causalHeadersForRequest } = {}) {
  if (typeof getPort !== 'function' || typeof getToken !== 'function' || typeof causalHeadersForRequest !== 'function') {
    throw new TypeError('createJsonRequest requires getPort, getToken and causalHeadersForRequest');
  }

  return function requestJson(pathname, {
    method = 'GET',
    body = null,
    port = getPort(),
    headers = {},
    token = getToken(),
    signal = null,
    maxResponseBytes = 0,
  } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body == null ? null : JSON.stringify(body);
      const byteLimit = Number.isFinite(maxResponseBytes) && maxResponseBytes > 0 ? maxResponseBytes : 0;
      let settled = false;
      const onAbort = () => { try { req.destroy(new Error('Cancelled')); } catch { /* expected: an already-destroyed request ignores a second destroy */ } };
      const cleanup = () => { if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort); };
      const settle = (fn, value) => { if (settled) return; settled = true; cleanup(); fn(value); };
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...(payload ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          } : {}),
          ...(token ? {
            authorization: `Bearer ${token}`,
            // Proof that this request is a DIRECT token-holder call, not one CTM's generic proxy
            // relayed: Memda's internal/* and sync/v2/* leaves demand it. Only a token holder
            // can compute it, and proxyHttp never adds it.
            [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token),
          } : {}),
          ...headers, ...causalHeadersForRequest(pathname),
        },
      }, (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          // Buffer.byteLength counts the BYTES a chunk occupies (a Buffer's `.length` already is
          // bytes); the previous `chunk.length` was only correct for Buffer chunks and silently
          // wrong for a string chunk.
          received += Buffer.byteLength(chunk);
          if (byteLimit && received > byteLimit) {
            const error = new Error(`Memda response exceeded ${byteLimit} bytes`);
            error.code = 'MEMDA_RESPONSE_TOO_LARGE';
            // Settle BEFORE the teardown: destroying the response emits `close`, and the premature
            // handlers below must not be able to win the race with the more specific cap error.
            settle(reject, error);
            try { res.destroy(); } catch { /* expected: a response already torn down by the peer ignores destroy */ }
            return;
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { /* expected: a non-JSON body leaves json null for the caller */ }
          settle(resolve, { status: res.statusCode || 0, headers: res.headers, body: raw, json });
        });
        // A response that is torn down before it ever reaches `end` has no other notification. All
        // three events are terminal rejections rather than a promise that never settles, and every
        // one of them classifies as MEMDA_RESPONSE_ABORTED: the response-level `error` (ECONNRESET
        // and friends) is a symptom of the same premature teardown, so it must not shadow the
        // classification the caller branches on. settle() is once-only, so whichever fires first
        // wins and the rest are no-ops — no double rejection, no raw transport error leaking out.
        const premature = (label) => {
          if (settled) return;
          const error = new Error(`Memda response ${label} before it completed`);
          error.code = 'MEMDA_RESPONSE_ABORTED';
          settle(reject, error);
          // Release our half of the connection: the peer is gone, and a half-closed socket left open
          // keeps the local (and test-fixture) event loop alive.
          try { req.destroy(); } catch { /* expected: an already-destroyed request ignores a second destroy */ }
        };
        res.on('aborted', () => premature('aborted'));
        res.on('error', () => premature('errored'));
        res.on('close', () => premature('closed'));
      });
      req.on('error', (error) => settle(reject, error));
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      if (payload) req.write(payload);
      req.end();
    });
  };
}

module.exports = { createJsonRequest };
