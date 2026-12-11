'use strict';

/**
 * Legacy OAuth passthrough relay, extracted verbatim out of oauth-proxy.js.
 *
 * This is the byte-for-byte legacy lane: a request that is NOT under /r/<alias>/... and NOT under
 * /_admin/... is forwarded verbatim to api.anthropic.com with the caller's OAuth Bearer and the
 * oauth beta flag installed. Nothing here is a second implementation of anything -- the bodies below
 * are the ones oauth-proxy.js has always run, moved so that file stays under its size ceiling.
 *
 * The seams this cluster needs from its host (the OAuth resolver, the request-body reader, the route
 * count and the process-wide aborted-stream counter) are passed IN by createLegacyRelay(), so this
 * module never requires oauth-proxy.js back -- there is no cycle.
 */

const crypto = require('node:crypto');
const {
  mergeAnthropicBetas, reviewRequested, logReviewDiagnostic,
  BoundedJsonObservation, jsonObservationVerdict, reviewVerdictForStatus, trackDownstreamClose,
} = require('./auto-mode-review');
// The legacy relay observes a review-requested stream through the SAME bounded
// observer the routed native face uses -- never a second SSE parser.
const { AnthropicSseTelemetry } = require('./sse-telemetry');

const API_BASE = 'https://api.anthropic.com';
const OAUTH_BETA_HEADER = 'oauth-2025-04-20';

// SEC: this lane dials the FIXED upstream with the user's claude.ai OAuth Bearer attached, so it must
// never follow a redirect. `fetch`'s default (`redirect: 'follow'`) would re-send that Authorization
// header to whatever host a 3xx response names — a hijacked DNS answer, a captive portal or a broken
// upstream would silently hand the credential to a third party. `redirect: 'manual'` makes the runtime
// refuse to follow, and _relayLegacyObserved turns the resulting 3xx into a clear local error instead of
// passing a Location back. Every other request in lib/model-proxy/ dials through upstream-http.js
// (node:http/node:https `request`, which never follows redirects), so this is the only fetch on the path.
const UPSTREAM_REDIRECT = 'manual';

function _buildUpstreamUrl(reqUrl) {
  // reqUrl is the path component, e.g. "/v1/messages" or "/v1/messages?…".
  // We forward verbatim under api.anthropic.com.
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/')) return null;
  return API_BASE + reqUrl;
}

// The caller-header copy the LEGACY passthrough performs before it installs the OAuth
// Bearer. It is a named function rather than an inline loop for one reason: this lane dials through
// global `fetch` (it is the byte-for-byte legacy path, and `fetch` has no per-call CA override), so it
// bypasses lib/model-proxy/upstream-http.js and therefore bypasses the shared `x-ctm-*` egress strip.
// Naming the rule here is what lets a unit test assert the very function production calls, instead of a
// copy of it.
//
// Dropped: `host` (the origin we dial owns it), the caller's own credentials (`authorization`,
// `x-api-key`) because this lane installs the proxy's OAuth instead, `connection`/`content-length`
// because the runtime frames the forwarded request, and every CTM-internal `x-ctm-*` header — that
// namespace exists only between CTM and its own child processes and must never reach a third-party
// origin.
function legacyCallerEgressHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const key = name.toLowerCase();
    if (key === 'host' || key === 'authorization' || key === 'x-api-key' || key === 'connection' || key === 'content-length') continue;
    if (key.startsWith('x-ctm-')) continue;
    if (Array.isArray(value)) out[name] = value.join(', ');
    else if (value !== undefined) out[name] = String(value);
  }
  return out;
}

// ────────────────────
//
// This lane used to be gated by NOTHING but the 127.0.0.1 bind: every local process -- and, through a
// DNS-rebinding page or a loopback fetch, any script a browser ran -- had the user's claude.ai OAuth
// Bearer attached to its request. Two cheap, independent facts about the caller are now required, and
// the caller must also prove it can READ a file only this user can read:
//
//   1. Host is this proxy's own loopback authority (`127.0.0.1:<port>` / `localhost:<port>`), so a
//      rebound DNS name or an absolute-form target for another host is refused;
//   2. Origin is absent or loopback, so a page served from anywhere else cannot drive the lane;
//   3. `x-api-key` (or `Authorization: Bearer <v>`) equals the per-spawn client secret, compared with
//      `crypto.timingSafeEqual` on equal-length buffers.
//
// `/_health` and `/_status` are exempt from (3) -- they are the supervisor's liveness probes and carry
// no caller credential by design -- but NOT from (1)/(2): the exemption is about what the response
// reveals, never about who may ask. The `/_admin/...` channel keeps its own `x-ctm-proxy-admin` check
// (oauth-proxy.js `_handleAdmin`), which is a different secret with a different reader.
//
// A refusal happens BEFORE any credential is read: neither `readOauthToken` nor `getOauthToken` runs
// and no upstream dial is made, so a rejected caller can never turn the answer (or its timing) into an
// oracle for the user's OAuth credential.
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** The port the Host header must name: this server's own bound port. */
function _listeningPort(req, context) {
  const bound = context && context.boundPort;
  if (Number.isSafeInteger(bound) && bound > 0) return bound;
  const local = req && req.socket && req.socket.localPort;
  return Number.isSafeInteger(local) && local > 0 ? local : null;
}

/** (1) Host is exactly this proxy's loopback authority. The bare form is NOT accepted: every client of
 *  this lane (Memda's provider config, the supervisor's probes) spells the port, and accepting
 *  `Host: localhost` would let a request for another service be answered here. */
function _loopbackHostOk(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim() || !Number.isSafeInteger(port)) return false;
  const host = hostHeader.trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/** (2) Origin is absent (a non-browser client) or loopback (a page served from this host). */
function _loopbackOriginOk(origin) {
  if (origin === undefined || origin === null || origin === '') return true;
  if (typeof origin !== 'string') return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    // expected: an unparseable Origin is not evidence of a loopback caller -- refuse it
    return false;
  }
}

/** (3) The caller's secret, from `x-api-key` or `Authorization: Bearer <v>`. */
function _suppliedLegacySecret(req) {
  const headers = (req && req.headers) || {};
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  const authorization = headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim());
    if (match) return match[1];
  }
  return null;
}

/** Equal-length buffers only: `timingSafeEqual` throws on a length mismatch, and a length check is not
 *  a secret-dependent branch the caller can use (it is already public through the response). An unset or
 *  empty proxy-side secret refuses EVERY caller -- there is no missing-token fallback. */
function _legacySecretMatches(supplied, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof supplied !== 'string' || supplied.length === 0) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * The authority gate every legacy request passes first.
 * @returns {{status:number, error:string}|null} the refusal to answer with, or null when the caller is
 *   this proxy's own loopback client holding the current client secret.
 */
function legacyAuthorityRefusal(req, context) {
  if (!_loopbackHostOk(req && req.headers && req.headers.host, _listeningPort(req, context))) {
    return { status: 403, error: 'legacy_relay_host_forbidden' };
  }
  if (!_loopbackOriginOk(req && req.headers && req.headers.origin)) {
    return { status: 403, error: 'legacy_relay_origin_forbidden' };
  }
  return null;
}

// Exactly one
// bounded presence-only diagnostic for a review-requested generation on the legacy relay.
// Nothing here touches the forwarded bytes: the observation is a side copy that is only
// ever read, and a malformed/oversized/truncated one stays "unobserved" -- it can never
// become a claim of complete/absent. The caller-known interruption is the relay's own
// read failure.
function _logLegacyReview({ status, observer, decoder, json, relayFailed, observationFailed }) {
  if (observer) {
    let flush = '';
    try { flush = decoder.decode(); } catch (err) { observationFailed = true; }
    if (flush) {
      try { observer.push(flush); } catch (err) { observationFailed = true; }
    }
    const verdict = reviewVerdictForStatus(
      observer.finishObservation({ interrupted: relayFailed || observationFailed }),
      status,
    );
    logReviewDiagnostic({ pathKind: 'legacy', transport: 'native', status, results: verdict.results, completion: verdict.completion });
    return;
  }
  let parsed;
  let parseFailed = observationFailed;
  const overflow = Boolean(json && json.overflow);
  if (json && !overflow) {
    try { parsed = JSON.parse(json.buffer().toString('utf8')); } catch (err) { parseFailed = true; }
  }
  const verdict = reviewVerdictForStatus(jsonObservationVerdict({
    sawBytes: Boolean(json && json.sawBytes),
    overflow,
    interrupted: relayFailed,
    parseFailed,
    parsed,
  }), status);
  logReviewDiagnostic({ pathKind: 'legacy', transport: 'native', status, results: verdict.results, completion: verdict.completion });
}

/**
 * The legacy relay's POST-BODY lifecycle, owned in one place.
 *
 * Once the request body has been read, review presence is KNOWN, so every exit from here --
 * including a throw from `res.writeHead`, `getReader()` or `res.end()` -- must finalize exactly
 * once and release the downstream watcher. A normal finish publishes the observed verdict; any
 * escaping error publishes the fixed unobserved fallback and then propagates the ORIGINAL error
 * unchanged (never swallowed, never rewritten, no raw text in the line).
 *
 * A failure BEFORE the body belongs to the caller and still emits nothing: presence was never
 * established there, so there is nothing honest to report.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{upstreamUrl:string, fetchOpts:object, reviewRequestedHere:boolean, fetchImpl?:Function}} options
 */
async function _relayLegacyObserved(req, res, { upstreamUrl, fetchOpts, reviewRequestedHere, fetchImpl = null }) {
  const downstream = reviewRequestedHere ? trackDownstreamClose(req, res) : null;
  const downstreamGone = () => Boolean(downstream && downstream.interrupted());
  let reviewLogged = false;
  let reviewStatus = 0;
  let reviewObserver = null;
  let reviewDecoder = null;
  let reviewJson = null;
  let relayFailed = false;
  let observationFailed = false;
  const logReview = () => {
    if (reviewLogged || !reviewRequestedHere) return;
    reviewLogged = true;
    _logLegacyReview({
      status: reviewStatus,
      observer: reviewObserver,
      decoder: reviewDecoder,
      json: reviewJson,
      relayFailed: relayFailed || downstreamGone(),
      observationFailed,
    });
  };
  // A failure is never evidence of presence or absence: fixed labels only.
  const logUnobserved = () => {
    if (reviewLogged || !reviewRequestedHere) return;
    reviewLogged = true;
    logReviewDiagnostic({ pathKind: 'legacy', transport: 'native', status: reviewStatus, results: 'unobserved', completion: 'unobserved' });
  };
  try {
    let upstreamResp;
    try {
      upstreamResp = await (fetchImpl || fetch)(upstreamUrl, fetchOpts);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'oauth_proxy_error', message: 'upstream fetch failed: ' + err.message } }));
      // The request body was already read and did ask for review, but no upstream response was
      // ever observed -- unobserved, never a fabricated complete/absent.
      reviewStatus = 502;
      logReview();
      return;
    }

    // SEC: with `redirect: 'manual'` the runtime does not chase a 3xx, but the caller must never be
    // handed a Location either — a client that followed it would re-send its own request (and any
    // credential it attaches) to the named host. Refuse it locally with a clear, fixed error instead,
    // and never read or echo the redirect target.
    if (upstreamResp.status >= 300 && upstreamResp.status < 400) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'oauth_proxy_error', message: 'upstream returned a redirect; refusing to follow it with credentials attached' } }));
      reviewStatus = 502;
      logReview();
      return;
    }

    // Stream response back. Anthropic SSE responses use chunked transfer encoding.
    const respHeaders = {};
    for (const [name, value] of upstreamResp.headers.entries()) {
      const k = name.toLowerCase();
      if (k === 'content-encoding' || k === 'transfer-encoding' || k === 'content-length' || k === 'connection') continue;
      respHeaders[name] = value;
    }
    res.writeHead(upstreamResp.status, respHeaders);
    // From here the status is on the wire, so a later failure can report it honestly; a
    // failure BEFORE this point produced no response and stays status=0.
    reviewStatus = upstreamResp.status;
    const legacyObserveSse = /text\/event-stream/i.test(String(upstreamResp.headers.get('content-type') || ''));
    // Legacy presence-only mode: neither tool indices nor provider usage keys are retained
    // so an unmatched tool start or an arbitrary upstream-controlled usage object
    // cannot accumulate in this process. The routed budget observer keeps both defaults; no
    // second buffer is retained for a non-review request either way.
    reviewObserver = reviewRequestedHere && legacyObserveSse
      ? new AnthropicSseTelemetry({ trackToolState: false, trackUsage: false })
      : null;
    reviewDecoder = reviewObserver ? new TextDecoder() : null;
    reviewJson = reviewRequestedHere && !legacyObserveSse ? new BoundedJsonObservation() : null;
    if (upstreamResp.body) {
      const reader = upstreamResp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          if (reviewObserver) {
            try { reviewObserver.push(reviewDecoder.decode(chunk, { stream: true })); } catch (err) { observationFailed = true; }
          } else if (reviewJson) {
            try { reviewJson.push(chunk); } catch (err) { observationFailed = true; }
          }
          if (!downstreamGone()) res.write(chunk);
        }
      } catch (err) {
        // Client disconnected or upstream error mid-stream — close gracefully.
        relayFailed = true;
      }
    }
    if (!downstreamGone()) res.end();
    // Published LAST: an `end` that throws falls through to the fixed unobserved fallback below
    // rather than leaving a verdict on the record for a response that never finished.
    logReview();
  } catch (err) {
    logUnobserved();
    throw err;
  } finally {
    if (downstream) downstream.stop();
  }
}

/**
 * Build the legacy relay handler with its host-supplied seams injected (never reached by a require
 * back into oauth-proxy.js). Called once, at module load, by oauth-proxy.js.
 *
 * @param {object} deps
 * @param {() => Promise<{token:string, source:string}|null>} deps.readOauthToken
 * @param {() => Promise<{token:string, source:string}>} deps.getOauthToken
 * @param {(req: import('node:http').IncomingMessage) => Promise<Buffer>} deps.readRequestBody
 * @param {() => number} deps.routeCount
 * @param {() => number} deps.abortedStreams
 */
function createLegacyRelay({ readOauthToken, getOauthToken, readRequestBody, routeCount, abortedStreams, fetchImpl = null }) {
  // Legacy OAuth passthrough — byte-for-byte unchanged from legacy
  // behaviour. Reached only for requests NOT under /r/<alias>/... and NOT under
  // /_admin/... (see dispatch() below).
  //
  // `context` is this SERVER's per-start context (the same object every other handler gets);
  // `context.clientSecret` is the per-spawn secret CTM wrote before the child existed. A caller that
  // reaches the handler with no context (the exported dispatcher's default context) has no secret, so
  // every non-health legacy request is refused.
  async function _legacyHandleRequest(req, res, context = null) {
    const refusal = legacyAuthorityRefusal(req, context);
    if (refusal) {
      console.log(`[oauth-proxy] refused status=${refusal.status} reason=${refusal.error}`);
      res.writeHead(refusal.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: refusal.error }));
      return;
    }
    // Simple status endpoint (loopback only — no caller secret needed; see the gate above for why the
    // Host and Origin checks still apply).
    if (req.url === '/_health' || req.url === '/_status') {
      const oauth = await readOauthToken();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        routes: routeCount(),
        oauth_token_present: !!oauth,
        oauth_source: oauth?.source || null,
        aborted_streams: abortedStreams(),
      }));
      return;
    }

    // The caller's authority proof. Reading the secret before the URL check would be equally
    // safe; it is read here, before ANY credential resolution, so a refused caller never reaches
    // getOauthToken()/readOauthToken() and never dials upstream.
    if (!_legacySecretMatches(_suppliedLegacySecret(req), context && context.clientSecret)) {
      console.log('[oauth-proxy] refused status=401 reason=legacy_client_unauthorized');
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'legacy_client_unauthorized' }));
      return;
    }

    const upstreamUrl = _buildUpstreamUrl(req.url);
    if (!upstreamUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad request URL' }));
      return;
    }

    let oauth;
    try {
      oauth = await getOauthToken();
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'oauth_proxy_error', message: err.message } }));
      return;
    }

    let body;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'oauth_proxy_error', message: err.message } }));
      return;
    }

    // Only a POST /v1/messages (generation) can be a server-review request, and only a
    // body we can parse can establish that the client asked for one. A malformed or
    // oversized body proceeds exactly as before with NO diagnostic -- presence was never
    // established, and this relay never guesses at raw bytes.
    const legacyPath = String(req.url || '').split('?')[0];
    let reviewRequestedHere = false;
    if (req.method === 'POST' && legacyPath === '/v1/messages' && body.length > 0) {
      try { reviewRequestedHere = reviewRequested(JSON.parse(body.toString('utf8'))); } catch (err) { reviewRequestedHere = false; }
    }
    // Build forwarded headers: copy non-auth client headers, replace auth with
    // the OAuth Bearer + the beta header that enables Bearer auth on api.anthropic.com.
    const fwdHeaders = legacyCallerEgressHeaders(req.headers);
    fwdHeaders['authorization'] = `Bearer ${oauth.token}`;
    if (!fwdHeaders['anthropic-version']) fwdHeaders['anthropic-version'] = '2023-06-01';
    // Merge any caller-provided anthropic-beta with our OAuth beta flag through the
    // same union the routed faces use: exact-token dedupe, one canonical key.
    // fwdHeaders is named first on purpose -- the caller's tokens keep their order and the
    // OAuth flag is appended last, exactly as this relay has always ordered them.
    mergeAnthropicBetas(fwdHeaders, fwdHeaders, { 'anthropic-beta': OAUTH_BETA_HEADER });

    const fetchOpts = {
      method: req.method,
      headers: fwdHeaders,
      // SEC: never follow a redirect. The forwarded request carries the user's OAuth Bearer, so a 3xx
      // must not be chased to its Location. _relayLegacyObserved refuses the 3xx with a clear error.
      redirect: UPSTREAM_REDIRECT,
    };
    if (body.length > 0) fetchOpts.body = body;

    // Presence is known from here on, so the whole post-body lifecycle (dial, relay,
    // diagnostic, watcher cleanup) belongs to ONE owner -- see _relayLegacyObserved. A throw from
    // writeHead/getReader/res.end still finalizes exactly once and still cleans up.
    await _relayLegacyObserved(req, res, { upstreamUrl, fetchOpts, reviewRequestedHere, fetchImpl });
  }
  return _legacyHandleRequest;
}

module.exports = {
  legacyCallerEgressHeaders,
  legacyAuthorityRefusal,
  _loopbackHostOk,
  _loopbackOriginOk,
  _suppliedLegacySecret,
  _legacySecretMatches,
  _listeningPort,
  _logLegacyReview,
  _relayLegacyObserved,
  _buildUpstreamUrl,
  createLegacyRelay,
};
