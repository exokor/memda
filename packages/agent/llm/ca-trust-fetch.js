'use strict';

// A `fetch`-compatible
// function that trusts one extra CA (a `model_providers.ca_cert_pem` row) for
// an https:// endpoint with a private/self-signed cert — e.g. a private Linux box
// behind Caddy. Node's global fetch (undici) has no supported way to attach a
// custom CA to a single request without the `undici` package (not a project
// dependency), so this is a minimal fetch shim built on the core `https`/
// `http` modules. Only ever constructed for an https:// base URL — the
// caller MUST NOT invoke createCaTrustFetch for a non-https base URL (a CA
// has nothing to trust on a plaintext connection).
//
// The SAME shim
// now also enforces a CONNECT-PHASE bound. On a member whose VPN is stopped
// every model route points at a gateway whose TCP connect never completes;
// undici's 10s default connect timeout never fires before the caller's own
// abort (the memory planner's 3500ms budget), so the rejection is an AbortError,
// llm/health.js records no failure, and the provider circuit never opens — every
// turn pays the full budget again. `createProviderFetch` supersedes
// `createCaTrustFetch`: it is the fetch handed to the provider SDK clients
// (OpenAI via llm/openai.js, Anthropic via
// llm/anthropic/parts/02-create-anthropic.js) and to Ollama's own fetch helper
// (llm/ollama/parts/02-response-from.js). It is NEVER installed process-wide
// (`setGlobalDispatcher` is deliberately not used), so CTM-link, MCP and every
// other fetch keep undici's own defaults.
//
// The bound is armed at request creation and cleared the moment the socket
// connects, so a slow RESPONSE (headers or body — e.g. a model that thinks for
// 3s) is never failed by it; only the handshake is guarded. When it fires the
// rejection is a connect-phase error whose machine-readable `code` is
// UND_ERR_CONNECT_TIMEOUT, never an AbortError — so aborts stay uncounted
// (llm/default-fallback/parts/01-classify.js#isAbortError gates on
// opts.signal.aborted first, then name/code).
//
// ERROR IDENTITY, and why the message is worded the way it is (verified against
// openai@6.34.0, node_modules/openai/client.js:311-325): the SDK does NOT pass a
// fetch rejection through — it catches it and, when
// `/timed? ?out/i.test(String(response) + String(response.cause))` (its
// `isTimeout` sniff, a heuristic for undici's own wording) matches, REPLACES it
// with a bare `APIConnectionTimeoutError('Request timed out.')` that carries
// neither `code` nor `cause`. That would erase UND_ERR_CONNECT_TIMEOUT before
// llm/health.js#classifyError or llm/provider-error ever see it. So
// `connectTimeoutError` deliberately keeps BOTH its `name` and its `message`
// free of the substrings `timeout` / `time out` / `timed out`: the SDK's sniff
// then misses, and it wraps our error as `APIConnectionError({ cause })`
// instead — which preserves `cause.code === 'UND_ERR_CONNECT_TIMEOUT'` for both
// classifiers (llm/provider-error reads `err.cause.code` via collectStrings, so
// a dead gateway is reported as `network`, not as a generic `timeout`).
// The `code` field remains the identity; the prose is deliberately plain.
//
// Deliberately narrow: JSON/text request bodies (string/Buffer), no request
// streaming — every call site in this codebase (openai/anthropic SDK chat/
// messages JSON bodies, Ollama's fetchJson helper) sends a fully-buffered body.
// Response bodies ARE streamed back (Readable.toWeb) so SSE parsing upstream
// keeps working.

const https = require('node:https');
const http = require('node:http');
const { Readable } = require('node:stream');
const { providerConnectTimeoutMs } = require('../lib/env-flags');

// The exact code undici uses for "the TCP connect never completed", so
// llm/provider-error's CONNECT_PHASE_RE (`und_err_connect_timeout|...`) and
// llm/health.js#isConnectPhaseError both classify it as `network` — see the
// ERROR IDENTITY note above for how this survives the provider SDKs.
const CONNECT_TIMEOUT_CODE = 'UND_ERR_CONNECT_TIMEOUT';
const CONNECT_ERROR_NAME = 'ProviderConnectError';

function headersToPlainObject(initHeaders) {
  const out = {};
  if (!initHeaders) return out;
  if (typeof initHeaders.entries === 'function') {
    for (const [k, v] of initHeaders.entries()) out[k] = v;
    return out;
  }
  if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) out[k] = v;
    return out;
  }
  if (typeof initHeaders === 'object') {
    for (const k of Object.keys(initHeaders)) out[k] = initHeaders[k];
  }
  return out;
}

/** Build the connect-phase failure. `code` is UND_ERR_CONNECT_TIMEOUT (the
 *  identity llm/health.js#classifyError and llm/provider-error both read); the
 *  `name` and `message` are kept free of the substrings the OpenAI SDK's
 *  `isTimeout` sniff looks for, so the SDK preserves this error as `cause`
 *  instead of replacing it — see the ERROR IDENTITY note in the module header.
 *  Asserted by tests/provider-connect-timeout.test.js. */
function connectTimeoutError(connectTimeoutMs) {
  const err = new Error(
    `The provider TCP connect never completed within ${connectTimeoutMs}ms`,
  );
  err.name = CONNECT_ERROR_NAME;
  err.code = CONNECT_TIMEOUT_CODE;
  err.connectTimeoutMs = connectTimeoutMs;
  return err;
}

/**
 * @param {object} [options]
 * @param {string|null} [options.caCertPem] PEM-encoded CA to trust IN ADDITION
 *   to Node's default trust store (https.Agent `ca` semantics). Only attached
 *   to an https:// request.
 * @param {number|null} [options.connectTimeoutMs] TCP connect bound in ms.
 *   Omitted ⇒ MEMDA_PROVIDER_CONNECT_TIMEOUT_MS (default 1500; see lib/env-flags).
 * @param {object|null} [options._transport] test seam: an object exposing
 *   `request(url, options, cb)` (defaults to node:https/http by protocol).
 * @returns {(input: string|URL, init?: object) => Promise<Response>}
 */
function createProviderFetch({ caCertPem = null, connectTimeoutMs = null, _transport = null } = {}) {
  if (caCertPem != null && (typeof caCertPem !== 'string' || !caCertPem.trim())) {
    throw new Error('createProviderFetch requires a PEM CA certificate string when caCertPem is set');
  }
  const resolvedConnectTimeoutMs = connectTimeoutMs == null
    ? providerConnectTimeoutMs()
    : Number(connectTimeoutMs);

  return function providerFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(typeof input === 'string' ? input : String(input.url || input));
      } catch (e) {
        reject(e);
        return;
      }
      const isHttps = url.protocol === 'https:';
      const transport = _transport || (isHttps ? https : http);
      const method = String(init.method || 'GET').toUpperCase();
      const headers = headersToPlainObject(init.headers);
      const options = {
        method,
        headers,
        // self-review rule: the CA is only ever attached to an https://
        // request. A non-https URL passed to this fetch (should not happen —
        // callers only build this fetch for an https base URL) gets no `ca`.
        ...(isHttps && caCertPem ? { ca: caCertPem } : {}),
      };

      let settled = false;
      let req = null;
      let connectTimer = null;
      const clearConnectTimer = () => {
        if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      };
      // The abort listener is a
      // NAMED function that reads the CURRENT `req` and skips a torn-down one. The
      // connect bound below sets `req = null`, so an anonymous
      // `() => req.destroy(...)` threw an uncaught TypeError when the caller's
      // signal aborted after the bound had fired.
      const signal = init.signal || null;
      const onAbort = () => {
        const current = req;
        const err = new Error('The operation was aborted');
        if (current) {
          try { current.destroy(err); } catch { /* expected: destroy on an already-torn-down request — fail() below still settles the promise with the abort error */ }
        }
        fail(err);
      };
      const detachAbort = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const fail = (err) => {
        detachAbort();
        if (settled) return;
        settled = true;
        clearConnectTimer();
        reject(err);
      };
      // The listener stays attached while the response BODY streams: aborting a
      // streaming completion must still tear the socket down (as undici's fetch
      // errors the body). It is removed once the body closes, or on failure.
      const succeed = (response, res) => {
        if (settled) { detachAbort(); return; }
        settled = true;
        clearConnectTimer();
        if (res && typeof res.once === 'function') res.once('close', detachAbort);
        else detachAbort();
        resolve(response);
      };

      const bound = Number(resolvedConnectTimeoutMs);
      if (Number.isFinite(bound) && bound > 0) {
        connectTimer = setTimeout(() => {
          const err = connectTimeoutError(Math.floor(bound));
          const pending = req;
          req = null;
          // Tear the socket down first so a late connect cannot leak a handle,
          // then reject regardless of whether the transport itself emits
          // 'error' (an injected transport in tests never does).
          try { pending?.destroy?.(err); } catch { /* expected: destroy on an already-torn-down request — the reject below still settles the promise with the connect-timeout error */ }
          fail(err);
        }, bound);
        // Deliberately NOT unref'd: an unref'd timer does not keep the event loop
        // alive, so a one-shot process (a CLI, a test) whose only pending work is
        // this bound would exit 0 with the fetch promise still unsettled — the
        // caller's await never resolves and the failure is never reported, which
        // is exactly the silent hang this guard exists to remove. It is cleared
        // on connect, on response and on error, so it only outlives the request
        // by the bound itself.
      }

      try {
        req = transport.request(url, options, (res) => {
          let bodyStream;
          try {
            bodyStream = Readable.toWeb(res);
          } catch (e) {
            fail(e);
            return;
          }
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers || {})) {
            if (v == null) continue;
            if (Array.isArray(v)) { for (const vv of v) responseHeaders.append(k, String(vv)); }
            else responseHeaders.set(k, String(v));
          }
          succeed(new Response(bodyStream, {
            status: res.statusCode,
            statusText: res.statusMessage || '',
            headers: responseHeaders,
          }), res);
        });
      } catch (e) {
        fail(e);
        return;
      }

      // The bound guards ONLY the handshake: clear it as soon as the socket is
      // connected. A pooled keep-alive socket is already connected, so it
      // clears immediately.
      req.on('socket', (socket) => {
        if (!socket || socket.connecting === false) { clearConnectTimer(); return; }
        socket.once('connect', clearConnectTimer);
        if (isHttps) socket.once('secureConnect', clearConnectTimer);
      });

      req.on('error', fail);

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const body = init.body;
      if (body == null) {
        req.end();
      } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
        req.end(body);
      } else {
        // Not expected on any current call site (see module header) — best
        // effort stringify rather than silently dropping the body.
        req.end(String(body));
      }
    });
  };
}

/**
 * @param {string} caCertPem - PEM-encoded CA certificate to trust in ADDITION
 *   to Node's default trust store (matches https.Agent `ca` semantics: an
 *   extra trust anchor, not a replacement for the system roots).
 * @returns {(input: string|URL, init?: object) => Promise<Response>}
 */
function createCaTrustFetch(caCertPem) {
  if (!caCertPem || typeof caCertPem !== 'string') {
    throw new Error('createCaTrustFetch requires a PEM CA certificate string');
  }
  return createProviderFetch({ caCertPem });
}

module.exports = { createCaTrustFetch, createProviderFetch, CONNECT_TIMEOUT_CODE, CONNECT_ERROR_NAME, connectTimeoutError };
