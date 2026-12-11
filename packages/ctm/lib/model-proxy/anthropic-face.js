'use strict';

// Anthropic Messages client face: POST /r/<alias>/v1/messages (stream + non-stream)
// and POST /r/<alias>/v1/messages/count_tokens.
//
// routes.selectUpstream(route, 'anthropic') decides how a route is served here — mode
// 'passthrough' -> byte passthrough to <baseUrl>/messages[/count_tokens]; mode
// 'chat-translate' -> translation via chat-upstream.js; null -> the route's
// upstream_apis cannot be served from this face (no Anthropic<->Responses translator
// exists) -> 502 'route_not_servable' rather than silently mis-forwarding bytes.
//
// Every upstream call goes through lib/model-proxy/upstream-http.js
// (node:http/https, honours route.caPem) instead of global fetch.
// The built-in anthropic-oauth route (route.authMode === 'oauth') gets
// its Bearer token from the SAME resolver oauth-proxy.js's legacy path uses (threaded in
// via ctx.resolveOauthToken — no duplicate keychain logic here), plus the
// anthropic-beta oauth flag; a request is never forwarded unauthenticated.

const chatUpstream = require('./chat-upstream');
const { SseEventParser } = require('./sse-event-parser');
const { normalizeUpstreamOutcome, overflowNumbers, anthropicOverflowMessage } = require('./upstream-outcome');
const localTokenCount = require('./local-token-count');
const routes = require('./routes');
const { effectiveOutputCap } = require('./output-cap');
const { upstreamRequest, readBodyBuffer } = require('./upstream-http');
const { parseRetryAfterMs } = require('./retry-after');
const { AnthropicSseTelemetry } = require('./sse-telemetry');
const {
  mergeAnthropicBetas, reviewRequested, logReviewDiagnostic,
  BoundedJsonObservation, jsonObservationVerdict, reviewVerdictForStatus,
  trackDownstreamClose,
} = require('./auto-mode-review');

const HOP_BY_HOP = new Set(['content-encoding', 'transfer-encoding', 'content-length', 'connection']);
// The CALLER's own credential-bearing and CTM-internal headers are dropped before the
// route's configured provider headers are merged in — never after, so a configured
// `authorization`/`x-api-key` (the provider credential) survives while a caller-supplied one can never
// ride along to a provider that did not ask for it. `x-ctm-*` is CTM's own internal namespace and has
// no business leaving this process at all; the shared dialer strips it again after the merge, so this
// is the caller-side half of the same rule.
const CALLER_HEADER_DENYLIST = new Set([
  'host', 'authorization', 'x-api-key', 'cookie', 'proxy-authorization', 'referer',
  'connection', 'content-length',
]);
const OAUTH_BETA_HEADER = 'oauth-2025-04-20'; // must match oauth-proxy.js's OAUTH_BETA_HEADER
const TELEMETRY_EFFORT_VALUES = new Set(['low', 'medium', 'high', 'xhigh']);
const PROVIDER_EFFORT_VALUES = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'off', 'none']);

// The Claude CLI's byte watchdog (180-300 s) can treat a live
// upstream as dead when the relay stays byte-silent — gateway SSE comment lines
// unknown delta fields and empty deltas all produce NO client frame, so the CLI
// sees nothing for however long the upstream thinks in. Relay upstream liveness
// as a real Anthropic ping frame (`event: ping`) after LIVENESS_RELAY_MS of
// write silence, and ONLY after a chunk that itself produced no frame — never
// invent it: a chunk that produces frames already proves liveness, and if the
// upstream sends nothing at all the CLI must see nothing (its own watchdog owns
// the dead-upstream verdict; no timers here).
const PING_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n';
const LIVENESS_RELAY_MS = 15000;

function recordPassthroughEffort(telemetry, body) {
  if (!telemetry) return;
  const effort = body && body.output_config && body.output_config.effort;
  telemetry.effort = TELEMETRY_EFFORT_VALUES.has(effort) ? effort : '-';
  if (PROVIDER_EFFORT_VALUES.has(body && body.reasoning_effort)) telemetry.providerEffort = body.reasoning_effort;
}

function mapNativeEffort(body, capability) {
  const mappings = capability && capability.effort_params;
  const effort = body && body.output_config && body.output_config.effort;
  if (!mappings || typeof effort !== 'string' || !Object.hasOwn(mappings, effort)) return body;
  const parameters = mappings[effort];
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    || Object.keys(parameters).some((key) => key !== 'reasoning_effort')) {
    throw new TypeError('unsupported native effort parameter mapping');
  }
  if (!Object.hasOwn(parameters, 'reasoning_effort')) return body;
  if (typeof parameters.reasoning_effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/i.test(parameters.reasoning_effort)) {
    throw new TypeError('unsupported native reasoning effort value');
  }
  return { ...body, reasoning_effort: parameters.reasoning_effort };
}

function errorEnvelope(type, message) {
  return { type: 'error', error: { type, message } };
}

function anthropicErrorType(kind) {
  if (kind === 'invalid_prompt' || kind === 'context_length_exceeded') return 'invalid_request_error';
  if (kind === 'rate_limit_exceeded') return 'rate_limit_error';
  if (kind === 'insufficient_quota') return 'billing_error';
  if (kind === 'server_is_overloaded') return 'overloaded_error';
  // The two truthful refusal classes carry their own HTTP status (400 / 403), so the type
  // must not collapse into api_error -- a permission denial is not an upstream fault.
  if (kind === 'model_not_invocable') return 'invalid_request_error';
  if (kind === 'model_access_denied') return 'permission_error';
  // `model_not_found` split out of `invalid_prompt`, and the HTTP status is
  // still the upstream one (404), so the client-visible envelope must be the one `invalid_prompt`
  // produced for that status -- type `invalid_request_error`, status 404.
  if (kind === 'model_not_found') return 'invalid_request_error';
  return 'api_error';
}

function requestIdHeaders(telemetry) {
  return telemetry && telemetry.requestId ? { 'request-id': telemetry.requestId, 'x-request-id': telemetry.requestId } : {};
}

function writeJson(res, status, obj, telemetry, headers) {
  res.writeHead(status, { 'content-type': 'application/json', ...requestIdHeaders(telemetry), ...(headers || {}) });
  res.end(JSON.stringify(obj));
}

function notFound(res, message, telemetry) {
  writeJson(res, 404, errorEnvelope('not_found_error', message || 'not found'), telemetry);
}

function _formatUpstreamError(err) {
  // Node TLS errors carry the useful signal in err.code (e.g.
  // UNABLE_TO_VERIFY_LEAF_SIGNATURE / SELF_SIGNED_CERT_IN_CHAIN /
  // DEPTH_ZERO_SELF_SIGNED_CERT), not always in err.message — surface both so
  // the caller can see why a private-CA upstream rejected the
  // handshake instead of a bare "fetch failed".
  return normalizeUpstreamOutcome({ interrupted: true }).message;
}

async function _resolveHeadersForOauth(headers, route, resolveOauthToken) {
  if (route.authMode !== 'oauth') return { ok: true, headers };
  const oauth = resolveOauthToken ? await resolveOauthToken() : null;
  if (!oauth || !oauth.token) return { ok: false };
  headers['authorization'] = `Bearer ${oauth.token}`;
  if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  // The OAuth flag is unioned through the same beta merge as every other source, so
  // an OAuth route keeps the caller's and the route's tokens (exact-token dedupe). `headers`
  // is named first on purpose: the tokens already on the wire keep their order and the flag
  // is appended last, exactly as this resolver has always ordered them.
  mergeAnthropicBetas(headers, headers, { 'anthropic-beta': OAUTH_BETA_HEADER });
  return { ok: true, headers };
}

/**
 * The native upstream URL preserves the CLIENT'S OWN query verbatim. The installed
 * Claude client sends `beta=true` there (and future extension parameters), and a relay that
 * dials route.baseUrl + endpoint alone answers without them. Only the query is taken from
 * the request: scheme, host and path still come from the configured route and this face's
 * own endpoint, so a client-controlled path can never redirect the dial.
 * @param {{baseUrl:string}} route
 * @param {string} endpoint
 * @param {string|undefined} reqUrl
 * @returns {string}
 */
function _nativeUpstreamUrl(route, endpoint, reqUrl) {
  const base = route.baseUrl.replace(/\/+$/, '') + endpoint;
  const raw = typeof reqUrl === 'string' ? reqUrl : '';
  const queryAt = raw.indexOf('?');
  // Sliced, not re-serialized: the client's exact bytes survive (`%2B` stays `%2B`).
  return queryAt === -1 ? base : base + raw.slice(queryAt);
}

/**
 * A
 * review-requested generation is POST /v1/messages carrying the client's own top-level
 * `safeguards` field. `count_tokens` is never a review request, and no other exit from
 * this relay exists, so `review.log` is the ONE place a diagnostic is emitted -- the
 * once-guard inside it, not its call sites, is what makes that exactly-once.
 *
 * The relay body is wrapped so that EVERY exit finalizes: a rejected `resolveOauthToken`
 * a throwing `onAbort` callback or any other failure inside the relay still logs one
 * unobserved diagnostic and then rethrows the ORIGINAL error untouched -- this never
 * swallows or rewrites an auth/budget failure, and no error text reaches the line.
 */
async function _passthrough(req, res, { endpoint, body, ...rest }) {
  const review = {
    requested: endpoint === '/messages' && reviewRequested(body),
    logged: false,
    status: 0,
    downstream: trackDownstreamClose(req, res),
    log(status, results, completion) {
      if (this.logged || !this.requested) return;
      this.logged = true;
      logReviewDiagnostic({ pathKind: 'routed', transport: 'native', status, results, completion });
    },
  };
  try {
    await _relayNative(req, res, { endpoint, body, ...rest }, review);
  } catch (err) {
    review.log(review.status, 'unobserved', 'unobserved');
    throw err;
  } finally {
    review.downstream.stop();
  }
}

async function _relayNative(req, res, { route, endpoint, rawBody, signal, onAbort, resolveOauthToken, telemetry, body }, review) {
  const url = _nativeUpstreamUrl(route, endpoint, req.url);
  const callerHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (CALLER_HEADER_DENYLIST.has(key) || key.startsWith('x-ctm-')) continue;
    if (Array.isArray(v)) callerHeaders[key] = v.join(', ');
    else if (v !== undefined) callerHeaders[key] = String(v);
  }
  const headers = { ...callerHeaders };
  Object.assign(headers, route.headers || {});
  // Object.assign above lets a configured route header replace the caller's copy
  // the beta union must not be one of them (a route-configured beta silently dropped the
  // client's dangerous-tool-use/future extension tokens). The caller map is passed first so
  // the caller's token order is preserved even when its copy is the one Object.assign just
  // replaced. Other headers keep their configured precedence.
  mergeAnthropicBetas(headers, callerHeaders, route.headers || {});
  // Bug B: the client's `accept-encoding` (e.g. `gzip, deflate, br`) must
  // NOT reach the upstream. The proxy reads the upstream body (usage accumulation
  // SSE telemetry) and relays it verbatim — but HOP_BY_HOP below strips the
  // upstream's `content-encoding`, so a compressed body would reach the client as
  // raw compressed bytes mislabelled by its original `content-type`. Force an
  // identity-encoded upstream body instead; no decompression here.
  headers['accept-encoding'] = 'identity';

  const oauthResolved = await _resolveHeadersForOauth(headers, route, resolveOauthToken);
  if (!oauthResolved.ok) {
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('oauth_token_unavailable', 'no OAuth token available (run `claude auth login`, or set ANTHROPIC_API_KEY to a sk-ant-oat… token)'), telemetry);
    // No response was ever observed: presence and completion both stay unobserved.
    review.log(502, 'unobserved', 'unobserved');
    return;
  }

  recordPassthroughEffort(telemetry, body);
  let upstreamResp;
  try {
    upstreamResp = await upstreamRequest({
      url,
      method: req.method,
      headers,
      body: rawBody.length > 0 ? rawBody : undefined,
      signal,
      caPem: route.caPem,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (onAbort) onAbort();
      review.log(0, 'unobserved', 'unobserved');
      return;
    }
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('upstream_error', _formatUpstreamError(err)), telemetry);
    review.log(502, 'unobserved', 'unobserved');
    return;
  }

  if (telemetry) telemetry.status = upstreamResp.status;
  // How a later failure is reported: once a response exists, its status is the honest one.
  review.status = upstreamResp.status;

  if (telemetry && upstreamResp.status === 429) telemetry.retryAfterMs = parseRetryAfterMs(upstreamResp.headers['retry-after'], Date.now());
  const respHeaders = {};
  for (const [name, value] of Object.entries(upstreamResp.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    respHeaders[name] = value;
  }
  // The upstream's own request-id wins; a translated or id-less upstream gets CTM's, so the Claude CLI
  // stores a requestId the usage ledger can admit.
  const hasUpstreamRequestId = Object.keys(respHeaders).some((name) => name.toLowerCase() === 'request-id');
  if (telemetry) {
    const name = Object.keys(respHeaders).find((key) => key.toLowerCase() === 'request-id');
    telemetry.downstreamRequestId = name ? String(respHeaders[name]) : telemetry.requestId;
  }
  if (!hasUpstreamRequestId) Object.assign(respHeaders, requestIdHeaders(telemetry));
  res.writeHead(upstreamResp.status, respHeaders);
  const observeSse = /text\/event-stream/i.test(String(upstreamResp.headers['content-type'] || ''));
  const observer = observeSse ? new AnthropicSseTelemetry() : null;
  const decoder = observer ? new TextDecoder() : null;
  // Non-SSE (plain JSON) bodies are accumulated only to read usage for the
  // request budget and to observe review-result presence; the client still receives
  // the raw chunks untouched. One bounded buffer, and its cap is checked BEFORE retaining
  // a chunk -- a crossing chunk is never held and clears what was held.
  const accumulateJson = !observeSse && Boolean(telemetry || review.requested);
  const jsonObservation = accumulateJson ? new BoundedJsonObservation() : null;
  // A relay/observer failure must never break or alter the forwarded bytes, and a failed
  // observation may not claim complete/absent.
  let relayFailed = false;
  let observationFailed = false;
  try {
    for await (const chunk of upstreamResp.body) {
      if (telemetry && !telemetry.firstByteAt) telemetry.firstByteAt = Date.now();
      if (observer) {
        try { observer.push(decoder.decode(chunk, { stream: true })); } catch (err) { observationFailed = true; }
      }
      if (jsonObservation) {
        try { jsonObservation.push(chunk); } catch (err) { observationFailed = true; }
      }
      // A client that is already gone cannot receive bytes, and `res.write` on a
      // destroyed response is not guaranteed to throw -- so the relay checks rather than
      // hoping. The observation keeps running to the upstream's own EOF either way.
      if (!review.downstream.interrupted()) res.write(chunk);
    }
  } catch (err) {
    /* expected: client disconnected or upstream error mid-stream during passthrough relay; response is closed below regardless */
    relayFailed = true;
  }
  // Telemetry accounting is finished from the frames actually relayed, before the
  // observation-only decoder flush below (which never changes forwarded bytes).
  if (observer) observer.applyTo(telemetry);
  let jsonParsed;
  let jsonParseFailed = false;
  if (jsonObservation && !jsonObservation.overflow) {
    try {
      jsonParsed = JSON.parse(jsonObservation.buffer().toString('utf8'));
      if (jsonParsed && (jsonParsed.type === 'error' || jsonParsed.error)) {
        const outcome = normalizeUpstreamOutcome({ body: jsonParsed, status: upstreamResp.status });
        if (telemetry) {
          telemetry.upstreamOutcome = { kind: outcome.kind, upstreamStatus: outcome.upstreamStatus, upstreamCode: outcome.upstreamCode, retryable: outcome.retryable };
          telemetry.stop = 'stream_interrupted';
          telemetry.streamIntegrity = 'stream_interrupted';
        }
      }
      if (telemetry && typeof jsonParsed?.id === 'string') telemetry.downstreamResponseId = jsonParsed.id;
      const usage = jsonParsed && typeof jsonParsed === 'object' ? jsonParsed.usage : null;
      if (usage && typeof usage === 'object') {
        const finiteNonNegativeInteger = (value) => {
          const n = Number(value);
          return Number.isFinite(n) && n >= 0 && Number.isInteger(n) ? n : undefined;
        };
        if (telemetry) {
          telemetry.usage = {
            ...(telemetry.usage || {}),
            input_tokens: finiteNonNegativeInteger(usage.input_tokens),
            output_tokens: finiteNonNegativeInteger(usage.output_tokens),
            cache_read_input_tokens: finiteNonNegativeInteger(usage.cache_read_input_tokens),
            cache_creation_input_tokens: finiteNonNegativeInteger(usage.cache_creation_input_tokens),
          };
        }
      }
    } catch (err) {
      // Expected for a truncated or non-JSON response: retain a bounded
      // classification without logging or exposing provider body text.
      jsonParseFailed = true;
      const outcome = normalizeUpstreamOutcome({ interrupted: true, status: upstreamResp.status });
      if (telemetry) {
        telemetry.upstreamOutcome = { kind: outcome.kind, upstreamStatus: outcome.upstreamStatus, upstreamCode: outcome.upstreamCode, retryable: outcome.retryable };
        telemetry.stop = 'stream_interrupted';
        telemetry.streamIntegrity = 'invalid_response';
      }
    }
  }
  let verdict = null;
  if (review.requested) {
    // An interrupted relay, a failed observation, a client that left early or an
    // aborted request all leave the observation incomplete -- an upstream that reached its
    // own normal EOF does not launder any of them into complete/present/absent. Read at the
    // moment of finalization, so the decoder-flush failure below is part of the same state.
    const observationInterrupted = () => relayFailed || observationFailed
      || review.downstream.interrupted() || Boolean(signal && signal.aborted);
    if (observer) {
      let flush = '';
      try { flush = decoder.decode(); } catch (err) { observationFailed = true; }
      if (flush) {
        try { observer.push(flush); } catch (err) { observationFailed = true; }
      }
      verdict = reviewVerdictForStatus(
        observer.finishObservation({ interrupted: observationInterrupted() }),
        upstreamResp.status,
      );
    } else {
      verdict = reviewVerdictForStatus(jsonObservationVerdict({
        sawBytes: Boolean(jsonObservation && jsonObservation.sawBytes),
        overflow: Boolean(jsonObservation && jsonObservation.overflow),
        interrupted: observationInterrupted(),
        parseFailed: jsonParseFailed || observationFailed,
        parsed: jsonParsed,
      }), upstreamResp.status);
    }
  }
  if (!review.downstream.interrupted()) res.end();
  // The verdict is published LAST: an `end` that throws must fall through to the wrapper's
  // fixed unobserved fallback instead of leaving a complete claim on the record for a
  // response the client never received.
  if (verdict) review.log(upstreamResp.status, verdict.results, verdict.completion);
}

async function _handleCountTokens(req, res, ctx) {
  const { route, body } = ctx;
  const exact = routes.workerCapabilityForModel(route, body && body.model, 'claude-code');
  if (exact.invalid) {
    if (ctx.telemetry) ctx.telemetry.status = 502;
    return writeJson(res, 502, errorEnvelope('protocol_error', 'worker capability is invalid or expired for this model'), ctx.telemetry);
  }
  const sel = routes.selectUpstream(route, 'anthropic', body && body.model);
  if (sel && sel.capability) {
    if (sel.capability.count_tokens_mode === 'unsupported') {
      if (ctx.telemetry) ctx.telemetry.status = 501;
      return writeJson(res, 501, errorEnvelope('protocol_error', 'count_tokens is unsupported for this model'), ctx.telemetry);
    }
    if (sel.capability.count_tokens_mode === 'local-estimate') {
      if (sel.capability.count_tokenizer) {
        try {
          const result = await localTokenCount.count(body, sel.capability, ctx.rawBody && ctx.rawBody.length);
          if (ctx.telemetry) ctx.telemetry.status = 200;
          return writeJson(res, 200, result, ctx.telemetry);
        } catch (error) {
          const status = error.status === 400 ? 400 : error.status === 503 ? 503 : 502;
          if (ctx.telemetry) ctx.telemetry.status = status;
          const type = status === 400 ? 'invalid_request_error' : status === 503 ? 'service_unavailable_error' : 'tokenizer_error';
          return writeJson(res, status, errorEnvelope(type, status === 400
            ? 'request exceeds the configured token-count domain'
            : 'configured token counter is unavailable'), ctx.telemetry);
        }
      }
      if (ctx.telemetry) ctx.telemetry.status = 200;
      return writeJson(res, 200, chatUpstream.anthropicCountTokens(body), ctx.telemetry);
    }
    return _passthrough(req, res, { ...ctx, endpoint: '/messages/count_tokens', rawBody: Buffer.from(JSON.stringify(body || {})), signal: undefined });
  }
  if (sel && sel.mode === 'passthrough') {
    // Let the real upstream compute it (today's contract for anthropic-oauth).
    return _passthrough(req, res, {
      ...ctx,
      endpoint: '/messages/count_tokens',
      rawBody: Buffer.from(JSON.stringify(body || {})),
      signal: undefined,
    });
  }
  // Local estimate for chat-translate/non-servable routes (no upstream call).
  if (ctx.telemetry) ctx.telemetry.status = 200;
  writeJson(res, 200, chatUpstream.anthropicCountTokens(body), ctx.telemetry);
}

/**
 * The chat-translate SSE read loop, extracted so it is directly
 * testable with an injected clock (`now`, ms) and a fake upstream body (any
 * async iterable of Buffers/strings). Behaviour is identical to the former
 * inline loop apart from the ping relay: after ONE upstream chunk that produced
 * no client frame, once the transformer has already started (message_start sent)
 * and LIVENESS_RELAY_MS of write silence has elapsed, one Anthropic ping frame
 * is written. No timers: silence on the wire is preserved — the CLI's own
 * watchdog detects a dead upstream.
 *
 * @param {{body:AsyncIterable<Buffer|string>, transformer:object, res:object, now?:Function, onFirstByte?:Function}} args
 * @returns {{sawDone:boolean, streamError:boolean}}
 */
async function relayChatStream({ body, transformer, res, now = Date.now, onFirstByte }) {
  const parser = new SseEventParser();
  let sawDone = false;
  let streamError = false;
  let streamFailure = null;
  let lastWriteAt = now();
  const consume = (event) => {
    if (!event) return false;
    if (event.failure) {
      streamError = true;
      streamFailure = event.failure;
      for (const frame of transformer.fail(event.failure)) res.write(frame);
      return true;
    }
    if (event.done) { sawDone = true; return false; }
    const frames = transformer.onChunk(event.data);
    for (const frame of frames) res.write(frame);
    return frames.length > 0;
  };
  try {
    for await (const chunk of body) {
      if (onFirstByte) onFirstByte();
      let wroteFrame = false;
      for (const event of parser.push(chunk)) wroteFrame = consume(event) || wroteFrame;
      if (streamError) break;
      if (wroteFrame) {
        lastWriteAt = now();
        continue;
      }
      // This chunk produced no client frame (SSE comment line, unknown delta
      // field, empty delta). If the message has started and the client has seen
      // no bytes for LIVENESS_RELAY_MS, relay upstream liveness as one ping.
      if (transformer.started && now() - lastWriteAt >= LIVENESS_RELAY_MS) {
        res.write(PING_FRAME);
        lastWriteAt = now();
      }
    }
  } catch (err) {
    streamError = true;
    if (!(err && err.name === 'AbortError')) {
      streamFailure = normalizeUpstreamOutcome({ interrupted: true });
      for (const frame of transformer.fail(streamFailure)) res.write(frame);
    }
  }
  if (!streamError) for (const event of parser.end()) consume(event);
  return streamFailure ? { sawDone, streamError, streamFailure } : { sawDone, streamError };
}

async function _handleChatTranslate(req, res, { route, body, signal, onAbort, telemetry }) {
  const selected = routes.selectUpstream(route, 'anthropic', body && body.model);
  const capability = selected && selected.capability;
  const effectiveRoute = capability ? {
    ...route,
    maxOutputTokens: effectiveOutputCap({ capabilityMaxOutput: capability.max_output_tokens, factMaxOutput: route.maxOutputTokensFacts?.[body && body.model], routeConfiguredMaxOutput: route.maxOutputTokensConfigured }).cap,
    reasoningField: capability.reasoning_field,
    reasoningReplay: capability.reasoning_replay ?? null,
    reasoningParams: capability.effort_params,
  } : route;
  const translated = chatUpstream.anthropicMessagesToChat(body, effectiveRoute);
  if (translated.error) {
    if (telemetry) telemetry.status = translated.error.status;
    writeJson(res, translated.error.status, translated.error.body, telemetry);
    return;
  }
  const { chatBody, effortLevel } = translated;
  if (telemetry) {
    telemetry.tools = chatBody.tools?.length || 0;
    telemetry.effort = effortLevel || '-';
    telemetry.stream = chatBody.stream ? 1 : 0;
  }
  let upstreamResp;
  try {
    upstreamResp = await chatUpstream.callChatUpstream(effectiveRoute, chatBody, { signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (onAbort) onAbort();
      return;
    }
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('upstream_error', _formatUpstreamError(err)), telemetry);
    return;
  }

  const ok = upstreamResp.status >= 200 && upstreamResp.status < 300;
  if (telemetry) telemetry.downstreamRequestId = telemetry.requestId;
  if (!ok) {
    // Relay the upstream Retry-After as integer seconds for a 429 OR a 503.
    // Parsed locally from the upstream header (not from telemetry, which only carries it when a
    // telemetry object exists). says "parseable -> relay", so ANY parseable value -- including a
    // literal 0 (or a past HTTP-date, which parses to 0) -- is relayed; the header is omitted only
    // when parsing yields null (absent / unparseable). Integer seconds via Math.ceil. Translate faces
    // only: _relayNative/_passthrough already pass headers through verbatim.
    const relaysRetryAfter = upstreamResp.status === 429 || upstreamResp.status === 503;
    const retryAfterMs = relaysRetryAfter ? parseRetryAfterMs(upstreamResp.headers['retry-after'], Date.now()) : null;
    if (telemetry && upstreamResp.status === 429) telemetry.retryAfterMs = retryAfterMs;
    const relayHeaders = retryAfterMs !== null ? { 'retry-after': String(Math.ceil(retryAfterMs / 1000)) } : {};
    const raw = await readBodyBuffer(upstreamResp.body).catch(() => Buffer.alloc(0));
    let upstreamBody = null;
    let invalidJson = false;
    try { upstreamBody = JSON.parse(raw.toString('utf8')); } catch { invalidJson = true; }
    const outcome = normalizeUpstreamOutcome({ body: upstreamBody, status: upstreamResp.status });
    // (1): an overflow reaches the client as HTTP 400 with the CLI's own sentence even when
    // the provider answered 413/422; every other kind keeps the upstream status and sentence. the
    // forced 400 applies only to a non-5xx status, so a 5xx that happens to match overflow prose keeps
    // its upstream status instead of claiming the client sent a bad request.
    const overflowed = outcome.kind === 'context_length_exceeded' && upstreamResp.status < 500;
    const status = overflowed ? 400 : upstreamResp.status;
    const message = overflowed ? anthropicOverflowMessage(overflowNumbers(upstreamBody)) : outcome.message;
    if (telemetry) {
      telemetry.status = status;
      telemetry.upstreamOutcome = { kind: outcome.kind, upstreamStatus: outcome.upstreamStatus, upstreamCode: outcome.upstreamCode, retryable: outcome.retryable };
      if (invalidJson) telemetry.upstreamResponseParseError = 'invalid_json';
    }
    writeJson(res, status, errorEnvelope(anthropicErrorType(outcome.kind), message), telemetry, relayHeaders);
    return;
  }

  if (!chatBody.stream) {
    if (telemetry) telemetry.firstByteAt = Date.now();
    const raw = await readBodyBuffer(upstreamResp.body);
    let chatJson;
    try { chatJson = JSON.parse(raw.toString('utf8')); }
    catch { chatJson = { error: { code: 'malformed_provider_response' } }; }
    const anthropicMsg = chatUpstream.chatResponseToAnthropic(chatJson, { model: body.model, route: effectiveRoute });
    if (telemetry) {
      if (typeof anthropicMsg.id === 'string') telemetry.downstreamResponseId = anthropicMsg.id;
      telemetry.status = 200;
      telemetry.usage = anthropicMsg.usage;
      telemetry.stop = anthropicMsg.stop_reason;
      // The raw upstream finish_reason, so the one log line names the stop on
      // the Anthropic face too -- mirrors responses-face.js.
      telemetry.finish = chatUpstream.choiceFinishReason(chatJson);
      if (anthropicMsg.type === 'error') {
        const outcome = normalizeUpstreamOutcome({ body: chatJson, interrupted: !chatJson.error });
        telemetry.stop = 'stream_interrupted';
        telemetry.streamIntegrity = 'stream_interrupted';
        telemetry.upstreamOutcome = { kind: outcome.kind, upstreamStatus: outcome.upstreamStatus, upstreamCode: outcome.upstreamCode, retryable: outcome.retryable };
      }
    }
    writeJson(res, 200, anthropicMsg, telemetry);
    return;
  }

  // Streaming: flush per upstream chunk.
  if (telemetry) telemetry.status = 200;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...requestIdHeaders(telemetry),
  });
  const transformer = new chatUpstream.ChatDeltaToAnthropicSse({ model: body.model, route: effectiveRoute });
  if (telemetry && typeof transformer._msgId === 'string') telemetry.downstreamResponseId = transformer._msgId;
  const { sawDone, streamError, streamFailure } = await relayChatStream({
    body: upstreamResp.body,
    transformer,
    res,
    onFirstByte: telemetry ? () => { if (!telemetry.firstByteAt) telemetry.firstByteAt = Date.now(); } : undefined, // called per chunk; only the first stamps ttft
  });
  // End emits the terminal message_delta+message_stop pair exactly
  // once -- call it on both the clean-completion and the mid-stream-error path
  // so a trailing usage-only chunk that arrived just before the error is never
  // lost, and the client always gets a well-formed terminal frame pair.
  if (!res.writableEnded) {
    const complete = sawDone && transformer.terminalValid && !streamError;
    for (const f of transformer.end({ interrupted: !complete, outcome: streamFailure })) res.write(f);
  }
  if (telemetry) {
    telemetry.usage = transformer.usage;
    const complete = sawDone && transformer.terminalValid && !streamError;
    telemetry.stop = complete ? transformer.stopReason : 'stream_interrupted';
    telemetry.streamIntegrity = complete ? 'complete' : 'stream_interrupted';
    telemetry.completedToolCalls = transformer.completedToolCalls;
    telemetry.visibleTextBytes = transformer.visibleTextBytes;
    telemetry.deltaKeys = transformer.deltaKeys;
    // The raw upstream finish_reason, mirroring responses-face.js.
    telemetry.finish = transformer.finishReason;
    if (streamFailure) telemetry.upstreamOutcome = {
      kind: String(streamFailure.kind || streamFailure.failure?.kind || 'server_error'),
      upstreamStatus: streamFailure.upstreamStatus ?? streamFailure.failure?.upstreamStatus ?? null,
      upstreamCode: streamFailure.upstreamCode ?? streamFailure.failure?.upstreamCode ?? null,
      retryable: Boolean(streamFailure.retryable ?? streamFailure.failure?.retryable),
    };
  }
  res.end();
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{route:object, pathSuffix:string, body:object|null, rawBody:Buffer, signal:AbortSignal, onAbort:Function, resolveOauthToken?:Function}} ctx
 */
async function handle(req, res, ctx) {
  const { route, pathSuffix, telemetry, body } = ctx;

  if (req.method !== 'POST') {
    if (telemetry) telemetry.status = 404;
    return notFound(res, `method ${req.method} not supported on the Anthropic Messages face`, telemetry);
  }

  if (pathSuffix === '/v1/messages/count_tokens') {
    const exact = routes.workerCapabilityForModel(route, body && body.model, 'claude-code');
    if (exact.invalid) {
      if (telemetry) telemetry.status = 502;
      return writeJson(res, 502, errorEnvelope('protocol_error', 'worker capability is invalid or expired for this model'), telemetry);
    }
    return _handleCountTokens(req, res, ctx);
  }
  if (pathSuffix !== '/v1/messages') {
    if (telemetry) telemetry.status = 404;
    return notFound(res, `unknown Anthropic face path: ${pathSuffix}`, telemetry);
  }

  const sel = routes.selectUpstream(route, 'anthropic', body && body.model);
  const exact = routes.workerCapabilityForModel(route, body && body.model, 'claude-code');
  if (exact.invalid) {
    if (telemetry) telemetry.status = 502;
    return writeJson(res, 502, errorEnvelope('protocol_error', 'worker capability is invalid or expired for this model'), telemetry);
  }
  if (!sel) {
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('route_not_servable', `route "${route.alias}" (${route.upstreamApis.join(',')}) is not servable from the Anthropic Messages face`), telemetry);
    return;
  }
  if (sel.mode === 'passthrough') {
    let mappedBody;
    try { mappedBody = mapNativeEffort(body, sel.capability); }
    catch (error) {
      if (telemetry) telemetry.status = 502;
      return writeJson(res, 502, errorEnvelope('protocol_error', error.message), telemetry);
    }
    const rawBody = mappedBody === body ? ctx.rawBody : Buffer.from(JSON.stringify(mappedBody));
    return _passthrough(req, res, { ...ctx, body: mappedBody, rawBody, endpoint: '/messages' });
  }
  return _handleChatTranslate(req, res, ctx);
}

module.exports = { handle, requestIdHeaders, errorEnvelope, notFound, writeJson, recordPassthroughEffort, mapNativeEffort, relayChatStream, PING_FRAME, LIVENESS_RELAY_MS };
