'use strict';

// The
// reusable BYTE-FAITHFUL streaming peer forwarder.
//
// This is the streaming body of lib/remote-session-forward.js's `maybeForwardSessionRequest`,
// moved verbatim so a second caller (the lib/review-owner-route.js) can stream a box answer
// through the hub without re-implementing the abort/deadline/allowlist rules. The session
// forwarder keeps its signature, exports and observable behavior and is now a CALLER of
// `streamForward` with the SESSION_* header lists — its 18-member route set and its refusals are
// unchanged (see lib/remote-session-forward.js).
//
// The rules this module carries, moved with the code:
//
//   Outbound headers are the caller's peer credential plus an allowlist. The inbound `cookie`
//        and `authorization` are NEVER forwarded, and the hub's `token` query parameter is
//        stripped (the box's getAuthToken prefers `?token=` over the Bearer, so forwarding it
//        verbatim would both leak a hub credential and 401 the request).
//   Bytes stream both ways with NO hub-side cap: `Readable.toWeb(req)` + `duplex:'half'` out,
//        `pipeline(Readable.fromWeb(response.body), res)` back. The box's own 25 MiB limit
//        (api-prompts.js) is the only limit — an intermediate cap reproduces JupyterHub #2831.
//   Honest status: a connect error or the headers deadline → the caller's own refusal (the
//        session caller writes 503 `machine_unreachable` naming the machine, `Retry-After: 2`).
//        Any status the box answered (409/413/503 included) goes through VERBATIM.
//   The headers deadline is 30 s (= public/js/ctm-uploader.js's attemptTimeoutMs), so the hub
//        never outlives the browser's attempt; a client that goes away aborts the upstream fetch.
//   The hub never retries: a streamed body is single-use and the client uploader already owns
//        retry with an idempotent `request_id`.
//   An upstream response that
//        carried a non-identity `content-encoding` was DECODED by `fetch`, so its `content-length`
//        describes bytes the hub no longer holds — the copy drops it. Observable today only as a
//        latent bug; once the box compresses its JSON it would truncate every forwarded response.
//
// Dependency note: this module's only non-builtin require is the egress primitive
// (packages/shared/network/egress-proxy.js, itself builtins-only), so it stays a near-LEAF: both
// lib/remote-session-forward.js and lib/review-owner-route.js can depend on it with no cycle
// (the cycle warning in lib/remote-machine-proxy.js:30-33 is never in play here).

const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
// Low-connectivity: the idle budget
// follows the box's measured RTO. lib/link-quality-wiring.js is itself a leaf (env-flags, link-quality,
// relay-link-state), so this module stays near-leaf and acyclic.
const lqWiring = require('./link-quality-wiring');
// The default dial is `meshFetch` — the global `fetch` while no env proxy is
// active (byte-for-byte today's behaviour), `directFetch` once one is, so this box-to-box stream
// is never hairpinned through a user's proxy. An injected `fetchImpl` is untouched.
const { meshFetch } = require('@memda/shared/network/egress-proxy');

// One dial-failure line per
// (machine, detail) per 60 s. The line never carries a url, a query string, a header or a body — only
// the machine label and the failure's code — so a hub log is never a leak. State is module-level (a
// rolling window shared by every forward), bounded by DIAL_LOG_MAX_KEYS.
const DIAL_LOG_WINDOW_MS = 60_000;
const DIAL_LOG_MAX_KEYS = 500;
const _dialLogAt = new Map(); // `<machine>\u0000<detail>` -> last-logged epoch ms

/** Emit the one rate-limited dial-failure line (never throws back into the forward path). */
function _logDialFailure(machine, route, detail) {
  const key = `${machine}\u0000${detail}`; // per (machine, detail)
  const now = Date.now();
  const last = _dialLogAt.get(key);
  if (last !== undefined && now - last < DIAL_LOG_WINDOW_MS) return;
  if (!_dialLogAt.has(key) && _dialLogAt.size >= DIAL_LOG_MAX_KEYS) {
    const oldest = _dialLogAt.keys().next().value;
    if (oldest !== undefined) _dialLogAt.delete(oldest);
  }
  _dialLogAt.set(key, now);
  try {
    console.error(`[session-forward] dial failed machine=${machine} route=${route} detail=${detail}`);
  } catch { /* expected: a log sink that throws must never fail a forward */ }
}

// Equal to public/js/ctm-uploader.js's attemptTimeoutMs — hub and browser agree on how long a
// single forward attempt may live before the headers must be on the wire.
const FORWARD_DEADLINE_MS = 30_000;
// Low-connectivity: the forward deadline is IDLE-based — it fires only when no byte moved in
// either direction for linkBudgetMs(machine, FORWARD_IDLE_FLOOR_MS, {rtts: 8, ceilingMs: 120 000}), so a
// slow upload that keeps moving finishes and a stalled one (request body, headers or response body)
// still aborts. FORWARD_DEADLINE_MS is kept as the exported name of the same 30 s floor.
const FORWARD_IDLE_FLOOR_MS = FORWARD_DEADLINE_MS;
const FORWARD_IDLE_BUDGET = Object.freeze({ rtts: 8, ceilingMs: 120_000 });
const FORWARD_ABSOLUTE_CAP_MS = 600_000;

let _forwardLog = (line) => console.log(line);

/** Test seam: capture the [session-forward] completion lines. A non-function restores console.log. */
function _setForwardLogForTests(fn) {
  _forwardLog = typeof fn === 'function' ? fn : (line) => console.log(line);
}

/**
 * The route key a forwarded path is logged and `purpose`-tagged under — its fixed words
 * only (`/api/sessions/<id>/images` -> `images`, `/api/session/<id>/history-window` ->
 * `history-window`), so no session id, file name or query ever reaches a log line.
 */
function routeKeyOf(pathname) {
  const parts = String(pathname == null ? '' : pathname).split('/').filter(Boolean);
  if (parts[0] === 'api') parts.shift();
  if ((parts[0] === 'sessions' || parts[0] === 'session') && parts.length > 2) parts.splice(0, 2);
  const words = parts.filter((part) => /^[a-z][a-z-]{0,39}$/.test(part));
  return words.join('-').slice(0, 60) || 'unknown';
}

// The hub's own device token and the picker's routing param belong to the FIRST hop. Everything
// else in the query is the box's business (`provider`, `ordinal`, `request_id`, `filename`, `mode`,
// `v`, the content route's cache buster).
const STRIPPED_QUERY_PARAMS = Object.freeze(['token', 'machine']);

// Request headers copied from the browser — never `cookie`, never the inbound `authorization`.
// The SESSION_ prefix marks the allowlist the session forwarder passes; a second caller brings its
// own list (the same names, unless it has a reason to differ).
const SESSION_REQUEST_HEADERS = Object.freeze(['content-type', 'content-length', 'if-match', 'x-ctm-upload-request-id']);

// Response headers copied from the box. `retry-after` is here because the box's own 503 must
// keep its own retry hint; everything else (set-cookie, server, date) stays at the hop that owns it.
const SESSION_RESPONSE_HEADERS = Object.freeze(['content-type', 'content-length', 'etag', 'cache-control', 'retry-after', 'x-content-type-options']);

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** An allowlist copy of `headers` (values verbatim; a repeated header is comma-joined). */
function _pickHeaders(headers, names) {
  const out = {};
  if (!headers) return out;
  for (const name of names) {
    const value = headers[name];
    if (value === undefined || value === null) continue;
    out[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/**
 * The same allowlist over a fetch `Headers` object (or a plain object, for an injected fetch).
 * `names` is the caller's response allowlist — `set-cookie` is never on it, so a box cookie can
 * never reach the client through this path.
 */
function _pickResponseHeaders(headers, names) {
  const out = {};
  if (!headers) return out;
  for (const name of names) {
    const value = typeof headers.get === 'function' ? headers.get(name) : headers[name];
    if (value === undefined || value === null || value === '') continue;
    out[name] = String(value);
  }
  return out;
}

/**
 * `override` (hub-owned headers) merged ON TOP of the allowlist copy: a same-name key — matched
 * case-insensitively, so `content-security-policy` replaces `Content-Security-Policy` — is replaced,
 * never duplicated. A name the allowlist did not copy is added.
 */
function _mergeResponseHeaders(copied, override) {
  const out = { ...copied };
  const existing = new Map(Object.keys(out).map((name) => [name.toLowerCase(), name]));
  for (const [name, value] of Object.entries(override)) {
    if (value === undefined || value === null) continue;
    const prior = existing.get(name.toLowerCase());
    if (prior !== undefined && prior !== name) delete out[prior];
    out[name] = String(value);
    existing.set(name.toLowerCase(), name);
  }
  return out;
}

/**
 * The same path and query, minus what belongs to the first hop. Callers build the target from
 * THIS helper so a malformed registry url is a refusal they own, not a throw.
 *
 * @param {string} machineUrl  the registered box base url (e.g. `http://127.0.0.1:3456`)
 * @param {URL} url            the inbound request url
 * @returns {URL|null} null when the base url is malformed (callers refuse with 'machine_url_invalid')
 */
function buildTargetUrl(machineUrl, url) {
  try {
    const target = new URL(`${(url && url.pathname) || ''}${(url && url.search) || ''}`, _string(machineUrl, 1000));
    for (const key of STRIPPED_QUERY_PARAMS) target.searchParams.delete(key);
    return target;
  } catch {
    return null; // expected: a malformed registry url is a refusal, not a throw
  }
}

/**
 * Stream one request to a peer machine and stream its answer back. Never throws; never retries.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{
 *   targetUrl: URL,                       // box base + same pathname + search, STRIPPED_QUERY_PARAMS removed
 *   peerHeaders: Record<string,string>,   // from buildPeerControlHeaders(env, { instanceId })
 *   requestHeaders: readonly string[],    // allowlist copied from req.headers
 *   responseHeaders: readonly string[],   // allowlist copied from the box response
 *   overrideResponseHeaders? (status:number, boxHeaders:Headers) => Record<string,string>, // hub-owned headers
 *   deadlineMs?: number,                  // default FORWARD_DEADLINE_MS = 30_000 (headers deadline)
 *   refuse: (detail: string) => true,     // writes the caller's own refusal body (503 shape)
 *   logLabel?,                            // the machine label for the one dial-failure log line; '' when the caller has none
 *   fetchImpl?, setTimeoutFn?, clearTimeoutFn?,
 * }} options
 * @returns {Promise<true>}
 */
async function streamForward(req, res, options = {}) {
  const {
    targetUrl,
    peerHeaders,
    requestHeaders,
    responseHeaders,
    overrideResponseHeaders,
    deadlineMs,
    refuse,
    logLabel,
    machineId,
    fetchImpl: fetchOption,
    setTimeoutFn: setTimeoutOption,
    clearTimeoutFn: clearTimeoutOption,
  } = options || {};

  // The refusal body is the caller's: this module never writes one itself, so a session
  // refusal and a review refusal keep their own shapes.
  const deny = typeof refuse === 'function' ? refuse : () => true;

  // One completion line per forward, success or failure (no rate limit for success).
  const startedAt = Date.now();
  const machine = _string(machineId || logLabel, 160);
  const routeKey = routeKeyOf(targetUrl && targetUrl.pathname);
  let ttfbMs = -1;
  let bytesUp = 0;
  let bytesDown = 0;
  let abortReason = 'none';
  let lineWritten = false;
  // The session the forwarded request is scoped to, as an 8-char prefix (never the full id —
  // a hub log is not a place to spill a session id). The request's own `?session=` value survives on the
  // forwarded target (`STRIPPED_QUERY_PARAMS` keeps only `token`/`machine`), so the target is where it is
  // read; `-` when the request names none, so the field is always present and a storm can be bucketed.
  const sid = _string(targetUrl && typeof targetUrl.searchParams?.get === 'function'
    ? targetUrl.searchParams.get('session') : '', 200).slice(0, 8) || '-';
  const writeLine = () => {
    if (lineWritten) return;
    lineWritten = true;
    try {
      _forwardLog(`[session-forward] route=${routeKey} machine=${machine || 'unknown'} status=${Number(res.statusCode) || 0}`
        + ` ttfbMs=${ttfbMs < 0 ? 0 : ttfbMs} totalMs=${Date.now() - startedAt} bytesUp=${bytesUp} bytesDown=${bytesDown} abort=${abortReason} sid=${sid}`);
    } catch { /* expected: a log sink that throws must never fail a forward */ }
  };
  const denyAndLog = (detail) => {
    const answered = deny(detail);
    writeLine();
    return answered;
  };

  // The abort path. Two independent signals, because Node emits the REQUEST's `close` on
  // natural completion too (a fully received POST body closes long before the box answers) — so the
  // request's own close only counts while the message is INCOMPLETE, and the response's close only
  // counts while nothing has been written yet. Between them, exactly one shape aborts: the client
  // went away with the answer still owed to it.
  const controller = new AbortController();
  let headersArrived = false;
  const abortIfClientGone = () => {
    if (!headersArrived && !res.writableEnded) {
      if (abortReason === 'none') abortReason = 'client';
      controller.abort();
    }
  };
  res.once('close', abortIfClientGone);
  req.once('close', () => { if (!req.complete) abortIfClientGone(); });

  const timeoutFn = typeof setTimeoutOption === 'function' ? setTimeoutOption : setTimeout;
  const clearFn = typeof clearTimeoutOption === 'function' ? clearTimeoutOption : clearTimeout;
  // ONE idle timer, re-armed on every request-body chunk read and every response chunk
  // written; it covers the response body too. An explicit `deadlineMs` is the caller's idle budget.
  const idleMs = Number(deadlineMs) > 0
    ? Number(deadlineMs)
    : lqWiring.linkBudgetMs(machine, FORWARD_IDLE_FLOOR_MS, FORWARD_IDLE_BUDGET);
  let timedOut = false;
  let idleTimer = null;
  let finished = false;
  const fire = (reason) => {
    if (finished) return;
    timedOut = true;
    if (abortReason === 'none') abortReason = reason;
    controller.abort();
  };
  const disarm = () => {
    finished = true;
    if (idleTimer) clearFn(idleTimer);
    idleTimer = null;
  };
  // ONE timer at a time: the idle budget, shortened to what is left of the absolute cap (a transfer
  // that trickles for ever still ends at FORWARD_ABSOLUTE_CAP_MS). The firing names which one expired.
  const arm = () => {
    if (finished) return;
    if (idleTimer) clearFn(idleTimer);
    const capLeftMs = FORWARD_ABSOLUTE_CAP_MS - (Date.now() - startedAt);
    idleTimer = timeoutFn(
      () => fire(Date.now() - startedAt >= FORWARD_ABSOLUTE_CAP_MS ? 'cap' : 'idle'),
      Math.max(1, Math.min(idleMs, capLeftMs)),
    );
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  arm();

  // PRODUCTION CALLERS INJECT A PINNED `fetchImpl`: lib/remote-session-forward.js (the session
  // forwarder) dials through the transport its composition root, lib/api/sessions/init/01.js,
  // installs with `remote-session-forward.configure()` — the row-pinned fetch — so the default
  // below (bare `meshFetch`) is reached only by a caller that pinned nothing.
  // The default is left as `meshFetch` on purpose; do not arm it here.
  const fetchImpl = typeof fetchOption === 'function'
    ? fetchOption
    : meshFetch;
  if (typeof fetchImpl !== 'function') {
    disarm();
    return denyAndLog('fetch_unavailable');
  }

  const method = _string(req.method, 12).toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  // Request-body bytes re-arm the idle timer as fetch pulls them (the upload is progress).
  const requestBody = hasBody
    ? Readable.toWeb(req).pipeThrough(new TransformStream({
      transform(chunk, streamController) {
        bytesUp += chunk && typeof chunk.byteLength === 'number' ? chunk.byteLength : 0;
        arm();
        streamController.enqueue(chunk);
      },
    }))
    : null;
  let response;
  try {
    response = await fetchImpl(targetUrl, {
      method,
      headers: { ...peerHeaders, ..._pickHeaders(req.headers, requestHeaders || []) },
      redirect: 'manual',
      signal: controller.signal,
      // The pinned transport's [peer-request] line names this forward's route.
      purpose: `session-forward:${routeKey}`,
      // The body streams through — no buffering, no hub-side cap, single use (never retry).
      ...(hasBody ? { body: requestBody, duplex: 'half' } : {}),
    });
  } catch (error) {
    disarm();
    // The response never started, so the honest answer is the caller's refusal. When the client
    // itself is gone this write is skipped (the socket is dead) — the caller's refusal owns that.
    // A platform `fetch` hides the real transport code behind `TypeError: fetch failed`, with the
    // code on `error.cause.code` (MEASURED `DEPTH_ZERO_SELF_SIGNED_CERT`) — read `cause.code` before
    // `name`, so the refusal names the real failure instead of "TypeError".
    const detail = timedOut ? 'timeout' : (_string((error && (error.code || (error.cause && error.cause.code) || error.name)) || error, 80) || 'fetch_failed');
    _logDialFailure(_string(logLabel, 160), method, detail);
    return denyAndLog(detail);
  }
  ttfbMs = Date.now() - startedAt;
  headersArrived = true;
  arm();

  if (!response) {
    disarm();
    return denyAndLog('empty_response');
  }

  // Status and the response allowlist go through verbatim — the box's own 4xx/5xx
  // included: the client parses the box's answer exactly as it parses a local one. An
  // `overrideResponseHeaders` result (hub-owned CSP/nosniff on the HUB's origin) is merged
  // after the copy and replaces a same-name box header case-insensitively.
  const status = Number(response.status) || 502;
  // `fetch` (undici) transparently DECODES a coded body but still exposes the
  // upstream `content-encoding`/`content-length`. Copying the coded `content-length` onto the decoded
  // bytes would truncate the client's read — harmless only while nothing was compressed, fatal once
  // the box gzips. The allowlist copies `content-length`; drop it whenever the upstream was
  // coded. `content-encoding` is not on the allowlist at all, so it never rides along.
  const upstreamEncoding = String(
    (response.headers && typeof response.headers.get === 'function' && response.headers.get('content-encoding')) || '',
  ).trim().toLowerCase();
  const upstreamCoded = upstreamEncoding !== '' && upstreamEncoding !== 'identity';
  const allowlist = Array.isArray(responseHeaders) ? responseHeaders : [];
  const copyNames = upstreamCoded
    ? allowlist.filter((name) => String(name).toLowerCase() !== 'content-length')
    : allowlist;
  try {
    const copied = _pickResponseHeaders(response.headers, copyNames);
    const overridden = typeof overrideResponseHeaders === 'function'
      ? (overrideResponseHeaders(status, response.headers) || {})
      : null;
    res.writeHead(status, overridden ? _mergeResponseHeaders(copied, overridden) : copied);
  } catch {
    // A header value the runtime refuses to write (a box bug, not a hub one) must still leave the
    // hook's "never throws" contract intact for its caller: refuse honestly instead of rejecting.
    disarm();
    return denyAndLog('invalid_response_headers'); // expected: an unwritable header from the box
  }

  // Stream the body back.
  if (!response.body) {
    disarm();
    res.end();
    writeLine();
    return true;
  }
  // Response chunks re-arm the same idle timer, so a body that stalls after its headers is
  // destroyed at the idle budget instead of hanging (today it had no timer at all).
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      bytesDown += chunk && typeof chunk.length === 'number' ? chunk.length : 0;
      arm();
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), counter, res, { signal: controller.signal });
  } catch (error) {
    // The headers are already on the wire, so there is no honest status left to send: destroy the
    // response (the client sees a truncated body and a network error) and let its uploader retry
    // with the same idempotent request_id.
    if (abortReason === 'none') abortReason = res.destroyed && !timedOut ? 'client' : abortReason;
    try { res.destroy(error); } catch { /* expected: a response that is already destroyed */ }
  }
  disarm();
  writeLine();
  return true;
}

module.exports = {
  streamForward,
  buildTargetUrl,
  routeKeyOf,
  FORWARD_IDLE_FLOOR_MS,
  FORWARD_ABSOLUTE_CAP_MS,
  _setForwardLogForTests,
  STRIPPED_QUERY_PARAMS,
  SESSION_REQUEST_HEADERS,
  SESSION_RESPONSE_HEADERS,
  FORWARD_DEADLINE_MS,
};
