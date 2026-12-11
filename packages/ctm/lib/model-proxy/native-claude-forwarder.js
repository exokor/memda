'use strict';

// The fixed-origin forwarding lane of a native Claude lead.
//
// What this module is: the ONE way an ordinary native request (and a native `last_lead_model`
// fallback) reaches Anthropic. The origin is a literal — `https://api.anthropic.com` — and there is
// no env override, no route lookup, no redirect and no shared-keychain resolver anywhere on the path.
// The caller's own OAuth Bearer, `anthropic-version`, `anthropic-beta`, `x-claude-code-*`/agent
// headers, method, raw body, API suffix and query string are forwarded verbatim, because native auth
// stays CLI-owned: the proxy is a transport here, not a credential source.
//
// What it deliberately is NOT:
//   * it never mints, heals or reconstructs an Authorization header. A caller that sent no credential
//     stays credential-less and gets the upstream's own 401 — an absent credential is an upstream
//     failure, never something this process repairs from the shared keychain (that substitution is the
//     exact failure this repair prevents).
//   * it never strips `content-encoding`. The response is relayed as raw bytes through
//     `stream.pipeline`, so a compressed upstream body keeps its own `content-encoding` and
//     `content-length` instead of arriving mislabelled (the failure mode the routed faces fix
//     differently, by forcing `accept-encoding: identity`, because those faces have to read the body).
//   * it never reads `x-ctm-*` from the caller. That namespace is CTM-internal; the shared dialer
//     strips it after the merge for every upstream call, and this module's own caller-header copy
//     excludes it too, so it can never be forwarded even if a caller supplies one.
//
// Disconnect contract: the caller owns one AbortController and one `onAbort` callback. This module
// wires cancellation to the upstream request and reports "the transfer ended early" through that
// single callback — once — whether the socket aborted, the response stream errored or the downstream
// client vanished mid-body.
//
// Fixed-origin failure handling:
//   * Every failed upstream attempt prints ONE bounded `[model-proxy] upstream_fail` line
//     (phase, error name/code/syscall, sub-errors as code@address, elapsed, reused, retried). Never a
//     header, a body, a message or a token. A successful relay records `ttfbMs` (dial start → response
//     headers) and `maxGapMs` (largest gap between response events: headers → first chunk → … → last
//     chunk) on the telemetry object, the data the stream-idle deadline is chosen from.
//   * The dial uses the dedicated native Agent (2 s family slot) and one same-origin
//     re-dial for a request that provably never reached Anthropic. Still the one fixed origin.

const { pipeline } = require('node:stream/promises');

const {
  upstreamRequest: defaultUpstreamRequest,
  nativeAgent,
} = require('./upstream-http');

// The fixed upstream origin. A literal, on purpose: no env var, no route row, no header can move it.
const NATIVE_UPSTREAM_ORIGIN = 'https://api.anthropic.com';

// Hop-by-hop / connection-management headers the proxy must not relay in either direction. Note what
// is absent: `content-encoding` and `content-length` are NOT here — this lane is a byte-exact relay,
// so compression metadata belongs to the client/upstream pair.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-connection',
]);
// Request-only exclusions, on top of the hop-by-hop set: the Host belongs to the origin we dial, the
// length is recomputed by Node from the buffer we actually write, and `x-ctm-*` is CTM-internal.
const REQUEST_ONLY = new Set(['host', 'content-length']);

const NATIVE_FORWARD_CODES = Object.freeze({
  PATH_INVALID: 'native_forward_path_invalid',
  UPSTREAM_UNREACHABLE: 'native_forward_upstream_unreachable',
});

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The names a `Connection:` header marks as connection-scoped. RFC 9110 section 7.6.1: a sender that lists a
// field in `Connection` is declaring that field belongs to THIS connection only and must not be forwarded
// by a proxy. Case-insensitive, whitespace-tolerant, and empty entries are ignored.
function connectionScopedHeaderNames(incoming) {
  const raw = incoming && incoming.connection;
  const names = new Set();
  for (const entry of String(raw === undefined || raw === null ? '' : raw).split(',')) {
    const name = entry.trim().toLowerCase();
    if (name) names.add(name);
  }
  return names;
}

/**
 * The caller's headers, minus everything that must not travel: hop-by-hop names, the fields named by the
 * caller's own `Connection` header, `Host`, the recomputed `Content-Length`, and CTM's own `x-ctm-*`
 * namespace. Values are copied verbatim — Authorization included — because native auth is caller-owned, so
 * an unlisted OAuth/beta/session/custom header reaches the origin untouched.
 * @param {object} incoming raw `req.headers`
 * @returns {object}
 */
function callerEgressHeaders(incoming) {
  const source = incoming || {};
  const connectionScoped = connectionScopedHeaderNames(source);
  const headers = {};
  for (const name of Object.keys(source)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || REQUEST_ONLY.has(key)) continue;
    // A field the caller named in `Connection` is connection-scoped by the caller's own
    // declaration, exactly as the response helper already treats the upstream's. Without this, a caller
    // could smuggle any header past the static list by declaring it connection-scoped.
    if (connectionScoped.has(key)) continue;
    if (key.startsWith('x-ctm-')) continue;
    const value = source[name];
    if (Array.isArray(value)) headers[key] = value.join(', ');
    else if (value !== undefined) headers[key] = String(value);
  }
  return headers;
}

// The response header set to relay: everything except hop-by-hop names and whatever the upstream's own
// `Connection` header named as connection-scoped. `content-encoding`/`content-length` survive, which is
// what makes the byte-exact relay honest.
function responseEgressHeaders(upstreamHeaders) {
  const source = _isPlainObject(upstreamHeaders) ? upstreamHeaders : {};
  const connectionScoped = new Set(String(source.connection || '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean));
  const headers = {};
  for (const name of Object.keys(source)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || connectionScoped.has(key)) continue;
    headers[key] = source[name];
  }
  return headers;
}

// bounds: tokens are restricted to a fixed alphabet and length, and at most this many sub-errors are
// printed, so a log line can never carry free text from an error message or grow without bound.
const LOG_TOKEN_MAX = 48;
const LOG_SUBS_MAX = 4;

function _logToken(value) {
  if (value === undefined || value === null || value === '') return '-';
  const token = String(value).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, LOG_TOKEN_MAX);
  return token || '-';
}

function _logInt(value) {
  return Number.isFinite(value) && value >= 0 ? String(Math.round(value)) : '-';
}

/**
 * The one bounded failure line. Built only from error identity fields and dial facts.
 * @param {Error & {phase?:string, code?:string, syscall?:string, errors?:Error[], elapsedMs?:number,
 *   reusedSocket?:boolean, retried?:boolean}} err
 * @param {{phase?:string, elapsedMs?:number, reused?:boolean, retried?:boolean}} [over] overrides for
 *   the body phase, where the facts come from the response rather than the error
 * @returns {string}
 */
function formatUpstreamFailLine(err, over = {}) {
  const source = err && typeof err === 'object' ? err : {};
  const subErrors = Array.isArray(source.errors) ? source.errors : [];
  const subs = subErrors.slice(0, LOG_SUBS_MAX)
    .map((sub) => `${_logToken(sub && sub.code)}@${_logToken(sub && sub.address)}`);
  if (subErrors.length > LOG_SUBS_MAX) subs.push(`+${subErrors.length - LOG_SUBS_MAX}`);
  const phase = over.phase !== undefined ? over.phase : source.phase;
  const elapsedMs = over.elapsedMs !== undefined ? over.elapsedMs : source.elapsedMs;
  const reused = over.reused !== undefined ? over.reused : source.reusedSocket;
  const retried = over.retried !== undefined ? over.retried : source.retried;
  return `[model-proxy] upstream_fail phase=${_logToken(phase)} name=${_logToken(source.name)}`
    + ` code=${_logToken(source.code)} syscall=${_logToken(source.syscall)}`
    + ` subs=${subs.length ? subs.join(',') : '-'} elapsedMs=${_logInt(elapsedMs)}`
    + ` reused=${reused === true ? 1 : 0} retried=${retried === true ? 1 : 0}`;
}

/**
 * The success-line suffix adds to `[model-proxy] req …` for a native relay: ` ttfbMs=<n> maxGapMs=<n>`,
 * or '' when the telemetry carries no native timing (routed lanes, a 400/502 before any response).
 * @param {object} telemetry
 * @returns {string}
 */
function formatUpstreamTimingSuffix(telemetry) {
  if (!telemetry || !Number.isFinite(telemetry.ttfbMs)) return '';
  return ` ttfbMs=${_logInt(telemetry.ttfbMs)} maxGapMs=${_logInt(telemetry.maxGapMs)}`;
}

function _defaultLog(line) {
  console.log(line);
}

function _writeJson(res, status, code, message) {
  if (res.writableEnded || res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: code, code, message } }));
}

/**
 * Forward one native request to the fixed Anthropic origin.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {object} opts
 * @param {string} opts.suffix the raw API suffix parsed from the request target (starts with '/')
 * @param {string} [opts.query] the raw query string INCLUDING its leading '?' when present
 * @param {Buffer} opts.rawBody the caller's exact request body bytes
 * @param {AbortSignal} [opts.signal] the caller's single abort signal
 * @param {Function} [opts.onAbort] called at most once when the transfer ends early
 * @param {object} [opts.telemetry] the shared request telemetry object
 * @param {Function} [opts.upstreamRequest] the shared dialer; injected ONLY by a host test fixture
 *   that asserts the input URL is the fixed origin and then redirects the transport to a local stub
 * @param {Function} [opts.log] line sink for the `upstream_fail` lines (default `console.log`)
 * @returns {Promise<{status:number, aborted:boolean}>}
 */
async function forwardNativeClaudeRequest(req, res, {
  suffix, query = '', rawBody, signal, onAbort, telemetry, upstreamRequest = defaultUpstreamRequest,
  log = _defaultLog,
} = {}) {
  let aborted = false;
  const notifyAbort = () => {
    if (aborted) return;
    aborted = true;
    if (typeof onAbort === 'function') onAbort();
  };

  // Origin-form re-proof at the seam that builds the request target. The native endpoint parser already
  // validated this grammar; this is the same rule stated where the value is actually consumed, so a
  // future caller cannot hand this module an authority, a backslash or a control byte.
  const rawPath = `${typeof suffix === 'string' ? suffix : ''}${typeof query === 'string' ? query : ''}`;
  if (!/^\/[^/\\][^\u0000-\u001f\u007f\\]*$/.test(rawPath)) {
    _writeJson(res, 400, NATIVE_FORWARD_CODES.PATH_INVALID, 'native request target is not an origin-form API path');
    if (telemetry) telemetry.status = 400;
    return { status: 400, aborted: false };
  }

  const headers = callerEgressHeaders(req && req.headers);

  // One line per failed attempt. The dialer reports each attempt (including one a retry recovers
  // from) through `onAttemptError`; an injected dialer that does not, gets its final error logged in the
  // catch below. The set keeps an error from ever being printed twice.
  const loggedErrors = new WeakSet();
  const logFailure = (err) => {
    if (!err || typeof err !== 'object' || err.name === 'AbortError' || loggedErrors.has(err)) return;
    loggedErrors.add(err);
    log(formatUpstreamFailLine(err));
  };

  const dialStartedAt = Date.now();
  let upstreamResp;
  try {
    upstreamResp = await upstreamRequest({
      url: NATIVE_UPSTREAM_ORIGIN,
      rawPath,
      method: req && req.method ? req.method : 'POST',
      headers,
      body: rawBody && rawBody.length > 0 ? rawBody : undefined,
      signal,
      agent: nativeAgent,
      retryUnsent: true,
      onAttemptError: logFailure,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // The client went away, or the caller's own budget/GraceBound aborted: owned work is cancelled
      // and the abort is reported exactly once. Nothing is written to a response nobody is reading.
      notifyAbort();
      return { status: 0, aborted: true };
    }
    logFailure(err);
    if (telemetry) telemetry.status = 502;
    _writeJson(res, 502, NATIVE_FORWARD_CODES.UPSTREAM_UNREACHABLE, 'native upstream request failed');
    return { status: 502, aborted: false };
  }

  // timing: headers are the first response event; every body chunk after them is timed against the
  // previous event. Observed with a passive 'data' listener attached in the same tick as the pipeline,
  // so the relay itself stays the byte-exact `stream.pipeline` it was.
  const headersAt = Date.now();
  let lastEventAt = headersAt;
  let maxGapMs = 0;
  const onChunk = () => {
    const now = Date.now();
    if (now - lastEventAt > maxGapMs) maxGapMs = now - lastEventAt;
    lastEventAt = now;
  };
  if (telemetry) {
    telemetry.status = upstreamResp.status;
    telemetry.ttfbMs = headersAt - dialStartedAt;
    telemetry.maxGapMs = 0;
  }
  if (res.writableEnded || res.headersSent) return { status: upstreamResp.status, aborted: false };
  res.writeHead(upstreamResp.status, responseEgressHeaders(upstreamResp.headers));

  const body = upstreamResp.body;
  const observeChunks = body && typeof body.on === 'function';
  if (observeChunks) body.on('data', onChunk);
  try {
    await pipeline(body, res);
  } catch (err) {
    // Either the upstream stream failed mid-body or the downstream socket died. Both are the same
    // contract: the transfer ended early, reported once. The response is destroyed rather than
    // ended, so a half-relayed body is never presented as a complete one.
    if (telemetry) telemetry.maxGapMs = maxGapMs;
    // Phase=body: logged unless the client itself went away (an abort is not an upstream failure).
    if (!(signal && signal.aborted) && !(err && err.name === 'AbortError')) {
      log(formatUpstreamFailLine(err, {
        phase: 'body',
        elapsedMs: Date.now() - dialStartedAt,
        reused: upstreamResp.reusedSocket,
        retried: upstreamResp.retried,
      }));
    }
    notifyAbort();
    try { res.destroy(); } catch { /* expected: the response is already unusable; nothing left to release. */ }
    return { status: upstreamResp.status, aborted: true };
  } finally {
    if (observeChunks) body.removeListener('data', onChunk);
  }
  if (telemetry) telemetry.maxGapMs = maxGapMs;
  return { status: upstreamResp.status, aborted: false };
}

module.exports = {
  NATIVE_UPSTREAM_ORIGIN,
  NATIVE_FORWARD_CODES,
  forwardNativeClaudeRequest,
  formatUpstreamFailLine,
  formatUpstreamTimingSuffix,
  callerEgressHeaders,
  connectionScopedHeaderNames,
  responseEgressHeaders,
};
