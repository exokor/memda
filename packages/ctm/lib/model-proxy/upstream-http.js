'use strict';

// The ONE place every upstream call in the model proxy dials out from. Built on
// node:http/node:https `request` (never global `fetch`, which has no per-call CA
// override) so a route's `caPem` (the `model_providers.ca_cert_pem`, e.g. an
// internal box behind a private Caddy CA) is honoured. No retry, no fallback — exactly
// one socket per call.
//
// Adds two
// things to this one dial path:
//   * an optional `rawPath` origin-form request target, so the native forwarder can preserve the
//     caller's exact API suffix and query string (including a trailing '?') instead of a
//     round-tripped `URL` normalization. Default behaviour — `parsed.pathname + parsed.search` — is
//     unchanged for every routed call, so no existing caller moves.
//   * an unconditional egress strip of every `x-ctm-*` header AFTER the caller's map has been merged
//     with configured provider credentials. This is the last hop before the socket, so it covers
//     every upstream request this process makes — both routed faces, the chat-translate path, the
//     reachability/generation probes and the native forwarder — rather than each call site
//     remembering. It strips CTM-internal headers only: credential headers the route CONFIGURED
//     (`authorization`, `x-api-key`, a provider's own beta header) are merged by the caller before
//     this point and are deliberately left alone.
//
// Off-LAN proxy 502s:
//   * Every failed attempt is tagged with `phase` ('connect' = before the socket carrying
//     the request finished its TLS secureConnect / TCP connect; 'headers' = connected, no response yet),
//     `reusedSocket`, `responseStarted` (any response byte read on the socket), `elapsedMs` (this
//     attempt) and `retried` (this attempt was the retry), so the caller can log the cause.
//   * `nativeAgent` is a dedicated keep-alive https.Agent whose Happy Eyeballs family slot
//     is 2000 ms (RFC 8305 section 5 upper bound) instead of Node's 500 ms default, which abandons a slow but
//     alive IPv6 connect. The process-wide default and `https.globalAgent` are left untouched; only a
//     caller that passes `agent: nativeAgent` (the native forwarder) gets it.
//   * With `retryUnsent: true` the call is re-dialled ONCE, to the same URL, only when the
//     request provably never reached the server (`classifyUnsent`). This is a same-route re-dial, not
//     a fallback, so the rule above still holds: no other route, no other origin, never after a response
//     byte, never on an AbortError.

const http = require('node:http');
const https = require('node:https');

// The native upstream's Happy Eyeballs slot (RFC 8305 section 5 caps the Connection Attempt Delay at 2 s).
const NATIVE_FAMILY_ATTEMPT_MS = 2000;

/**
 * The dedicated native-upstream Agent. Keep-alive pooling mirrors today's `https.globalAgent`
 * (keepAlive, lifo, 5000 ms free-socket timeout); the only intended difference is the family slot.
 * Egress proxy parity: `https.globalAgent` rides
 * HTTPS_PROXY/NO_PROXY only when NODE_USE_ENV_PROXY=1 was set at process start, so this Agent carries
 * `proxyEnv: process.env` in exactly that case and `{}` (direct) otherwise -- the same routing the
 * native lane had before it left the global agent.
 * `overrides` exists for tests that must inject a fake `lookup`; production uses `nativeAgent`.
 * @param {object} [overrides]
 * @param {Record<string, string|undefined>} [env]
 * @returns {import('https').Agent}
 */
function createNativeAgent(overrides = {}, env = process.env) {
  return new https.Agent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: 5000,
    autoSelectFamilyAttemptTimeout: NATIVE_FAMILY_ATTEMPT_MS,
    proxyEnv: env && env.NODE_USE_ENV_PROXY === '1' ? env : {},
    ...overrides,
  });
}

const nativeAgent = createNativeAgent();

// The reset shapes a stale keep-alive socket produces when the server closed it first.
// Node reports "socket hang up" as code ECONNRESET; the message check covers a code-less variant.
const STALE_SOCKET_RESET_CODES = new Set(['ECONNRESET', 'EPIPE']);

/**
 * True iff the failed attempt provably never reached the server, so a single same-origin re-dial
 * cannot duplicate work: (a) it failed before the socket carrying it finished connecting (TLS
 * secureConnect for https), or (b) it rode a reused keep-alive socket that reset before any response
 * byte arrived. An AbortError (the caller gave up) is never retryable.
 * @param {Error & {phase?:string, reusedSocket?:boolean, responseStarted?:boolean}} err
 * @returns {boolean}
 */
function classifyUnsent(err) {
  if (!err || err.name === 'AbortError') return false;
  if (err.responseStarted === true) return false;
  if (err.phase === 'connect') return true;
  if (err.reusedSocket !== true || err.phase !== 'headers') return false;
  return STALE_SOCKET_RESET_CODES.has(err.code) || err.message === 'socket hang up';
}

// The one CTM-internal header namespace. Never a provider credential, never something an upstream
// can act on -- it exists only between CTM and its own proxy/child processes.
const INTERNAL_HEADER_PREFIX = 'x-ctm-';

/**
 * Drop every `x-ctm-*` header from an egress header map. Case-insensitive, and it never inspects a
 * value (no header content reaches a log or an error from here).
 * @param {object} headers
 * @returns {object} a new map with the internal namespace removed
 */
function stripInternalEgressHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (name.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Origin-form validation for `rawPath`. A single leading '/', no empty first segment (so `//host`
 * can never form an authority), no control byte and no backslash. The native endpoint parser already
 * validated the suffix grammar; this is the same rule re-proved at the seam that actually builds the
 * request target, so a caller cannot hand this module an authority or a header-splitting value.
 * @param {unknown} rawPath
 * @returns {boolean}
 */
function isOriginFormPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length < 2 || rawPath[0] !== '/') return false;
  if (rawPath[1] === '/') return false;
  if (rawPath.includes('\\')) return false;
  for (let index = 0; index < rawPath.length; index += 1) {
    const code = rawPath.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

function _abortError() {
  const abortErr = new Error('The operation was aborted');
  abortErr.name = 'AbortError';
  return abortErr;
}

/**
 * One dial. Rejects with the error tagged (phase, reusedSocket, responseStarted, elapsedMs);
 * resolves with the response plus the socket facts the caller logs.
 */
function _attemptOnce({ transport, isHttps, requestOptions, body, signal }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let connected = false;
    let reused = false;
    let responseStarted = false;
    let settled = false;
    let watchedSocket = null;
    const onSocketData = () => { responseStarted = true; };
    const unwatch = () => {
      if (watchedSocket) watchedSocket.removeListener('data', onSocketData);
      watchedSocket = null;
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      unwatch();
      const tagged = err instanceof Error ? err : new Error(String(err));
      tagged.phase = connected ? 'headers' : 'connect';
      tagged.reusedSocket = reused;
      tagged.responseStarted = responseStarted;
      tagged.elapsedMs = Date.now() - startedAt;
      reject(tagged);
    };

    let req;
    try {
      req = transport.request(requestOptions, (res) => {
        if (settled) { res.resume(); return; }
        settled = true;
        unwatch();
        const respHeaders = {};
        for (const [name, value] of Object.entries(res.headers || {})) {
          respHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
        }
        resolve({
          status: res.statusCode,
          headers: respHeaders,
          body: res,
          reusedSocket: reused,
          elapsedMs: Date.now() - startedAt,
        });
      });
    } catch (err) {
      // A synchronous throw (invalid header, bad option) is a caller error: tagged, never re-dialled.
      const tagged = err instanceof Error ? err : new Error(String(err));
      tagged.syncThrow = true;
      fail(tagged);
      return;
    }

    req.on('socket', (socket) => {
      reused = req.reusedSocket === true;
      // A reused keep-alive socket finished its handshake on an earlier request; a fresh one is
      // 'connected' only once TLS secureConnect (https) / TCP connect (http) has fired.
      if (reused) {
        connected = true;
      } else {
        socket.once(isHttps ? 'secureConnect' : 'connect', () => { connected = true; });
      }
      // Any byte read on this socket while it carries this request means the server answered: from
      // that point the request is never classified as unsent, whatever error follows.
      watchedSocket = socket;
      socket.on('data', onSocketData);
    });
    req.once('close', unwatch);

    req.on('error', fail);

    if (signal) {
      const onAbort = () => { req.destroy(_abortError()); };
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => signal.removeEventListener('abort', onAbort));
    }

    if (body && body.length > 0) req.end(body);
    else req.end();
  });
}

/**
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.method]
 * @param {object} [opts.headers]
 * @param {Buffer|string} [opts.body]
 * @param {AbortSignal} [opts.signal]
 * @param {string|null} [opts.caPem] PEM CA bundle; only applied for https:// URLs.
 * @param {string} [opts.rawPath] explicit origin-form request target (path + query, verbatim);
 *   omit for the default `parsed.pathname + parsed.search`.
 * @param {import('http').Agent} [opts.agent] a dedicated Agent (the native forwarder passes
 *   `nativeAgent`); applied only when its protocol matches the URL. Omitted = Node's global agent.
 * @param {boolean} [opts.retryUnsent] re-dial once when `classifyUnsent` proves nothing was sent.
 * @param {Function} [opts.onAttemptError] called as `(err, {willRetry})` for EVERY failed attempt,
 *   including the one a retry recovers from; it must not throw (a throw is swallowed).
 * @returns {Promise<{status:number, headers:object, body:import('stream').Readable,
 *   reusedSocket:boolean, retried:boolean, elapsedMs:number}>}
 */
async function upstreamRequest({
  url, method = 'GET', headers = {}, body, signal, caPem, rawPath, agent, retryUnsent = false, onAttemptError,
} = {}) {
  const parsed = new URL(url);

  // Validated before the socket exists: a malformed origin target is a caller error, not a dial.
  if (rawPath !== undefined && rawPath !== null && !isOriginFormPath(rawPath)) {
    const err = new TypeError('upstreamRequest: rawPath must be a single-leading-slash origin-form request target');
    err.code = 'upstream_raw_path_invalid';
    throw err;
  }

  if (signal && signal.aborted) throw _abortError();

  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const requestOptions = {
    method,
    // The internal namespace never leaves this process, whatever the caller merged in.
    headers: stripInternalEgressHeaders(headers),
    hostname: parsed.hostname,
    port: parsed.port || (isHttps ? 443 : 80),
    path: rawPath === undefined || rawPath === null ? parsed.pathname + parsed.search : rawPath,
  };
  if (isHttps && caPem) requestOptions.ca = caPem;
  if (agent && agent.protocol === parsed.protocol) requestOptions.agent = agent;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const resp = await _attemptOnce({ transport, isHttps, requestOptions: { ...requestOptions }, body, signal });
      resp.retried = attempt > 0;
      return resp;
    } catch (err) {
      err.retried = attempt > 0;
      const willRetry = retryUnsent === true && attempt === 0 && !(signal && signal.aborted)
        && err.syncThrow !== true && classifyUnsent(err);
      if (typeof onAttemptError === 'function') {
        try { onAttemptError(err, { willRetry }); } catch { /* expected: a logging hook never changes the dial outcome. */ }
      }
      if (!willRetry) throw err;
    }
  }
}

/**
 * Buffers a Readable (as returned by upstreamRequest's `body`) into one Buffer.
 * @param {import('stream').Readable} readable
 * @returns {Promise<Buffer>}
 */
async function readBodyBuffer(readable) {
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

module.exports = {
  upstreamRequest,
  readBodyBuffer,
  isOriginFormPath,
  stripInternalEgressHeaders,
  classifyUnsent,
  createNativeAgent,
  nativeAgent,
  NATIVE_FAMILY_ATTEMPT_MS,
  INTERNAL_HEADER_PREFIX,
};
