'use strict';

// OpenAI Responses client face.
// POST /r/<alias>/v1/responses (stream + non-stream), plus
// GET /r/<alias>/v1/models (Codex probes this before its first turn — coordinator
// note: cheap to answer locally, avoids a live-test surprise on a cold route).
//
// routes.selectUpstream(route, 'responses') decides how a route is served here:
// Mode
// 'passthrough' -> byte passthrough to <baseUrl>/responses; mode 'chat-translate' ->
// Translation via chat-upstream.js; null -> the route's upstream_apis cannot
// be served from this face (no Responses<->Anthropic translator exists) -> 502
// 'route_not_servable'.
//
// Every upstream call goes through lib/model-proxy/upstream-http.js
// (node:http/https, honours route.caPem) instead of global fetch.

const crypto = require('node:crypto');
const chatUpstream = require('./chat-upstream');
const routes = require('./routes');
const { dropHandedOffCompactions } = require('./collaboration-codec');
const { effectiveOutputCap } = require('./output-cap');
// Hold the MODULE, not a destructured snapshot of its exports. A test that
// installs its stub on the cached `upstream-http` exports (e.g.
// tests/model-proxy-handoff-compaction.test.js) must take effect no matter which
// co-member of a bundle required this module first; a destructuring `const {
// upstreamRequest } = ...` would freeze the REAL dialer at load time. `chatUpstream`
// below is already held as a module for the same reason.
const upstreamHttp = require('./upstream-http');
const { parseRetryAfterMs } = require('./retry-after');
const { ResponsesSseTelemetry, MAX_RESPONSE_BYTES } = require('./responses-sse-telemetry');
const { SseEventParser } = require('./sse-event-parser');
const { normalizeUpstreamOutcome } = require('./upstream-outcome');

const HOP_BY_HOP = new Set(['content-encoding', 'transfer-encoding', 'content-length', 'connection']);
// Identical boundary to lib/model-proxy/anthropic-face.js — the caller's own
// credential-bearing headers (`authorization`, `x-api-key`, `cookie`, `proxy-authorization`, `referer`)
// and CTM's internal `x-ctm-*` namespace are dropped BEFORE the route's configured provider headers are
// merged, so the configured credential survives and a caller-supplied one can never be forwarded.
const CALLER_HEADER_DENYLIST = new Set([
  'host', 'authorization', 'x-api-key', 'cookie', 'proxy-authorization', 'referer',
  'connection', 'content-length',
]);

function errorEnvelope(type, message) {
  return { error: { type: String(type), code: String(type), message: String(message) } };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function writeJson(res, status, obj, headers) {
  res.writeHead(status, { 'content-type': 'application/json', ...(headers || {}) });
  res.end(JSON.stringify(obj));
}

function notFound(res, message) {
  writeJson(res, 404, errorEnvelope('not_found_error', message || 'not found'));
}

function _formatUpstreamError(err) {
  return normalizeUpstreamOutcome({ interrupted: true }).message;
}

function _recordOutcome(telemetry, outcome) {
  if (!telemetry || !outcome) return;
  telemetry.upstreamOutcome = {
    kind: String(outcome.kind || 'server_error'),
    upstreamStatus: outcome.upstreamStatus,
    upstreamCode: outcome.upstreamCode,
    retryable: Boolean(outcome.retryable),
  };
}

function recordTranslatedNonstreamTelemetry(respJson, telemetry) {
  if (!telemetry) return;
  const output = respJson && Array.isArray(respJson.output) ? respJson.output : null;
  const validOutput = output && output.every((item) => item && typeof item === 'object'
    && (item.type !== 'message' || Array.isArray(item.content)));
  const status = respJson && respJson.status;
  const validStatus = ['completed', 'incomplete', 'failed'].includes(status);
  const valid = Boolean(respJson && validOutput && validStatus);
  const completedToolCalls = valid
    ? output.filter((item) => item.type === 'function_call' && item.status === 'completed').length
    : 0;
  const visibleTextBytes = valid ? output.reduce((total, item) => total + (item.type === 'message'
    ? item.content.reduce((bytes, part) => bytes + (part && part.type === 'output_text' && typeof part.text === 'string' ? Buffer.byteLength(part.text, 'utf8') : 0), 0)
    : 0), 0) : 0;
  const usage = respJson && respJson.usage;
  // respJson is Responses-API-shaped: usage.input_tokens INCLUDES cached tokens
  // (gross). The budget telemetry must be Anthropic-shaped and net, matching the
  // stream path exactly (ChatDeltaToResponsesSse.usage / chatUsageToAnthropic):
  // same fields, same values for the same upstream usage — including the
  // chat-translate cache-write tier's explicit 0.
  const grossInput = Number.isSafeInteger(usage?.input_tokens) ? usage.input_tokens : 0;
  const cached = Number.isSafeInteger(usage?.input_tokens_details?.cached_tokens) ? usage.input_tokens_details.cached_tokens : 0;
  telemetry.usage = {
    input_tokens: Math.max(0, grossInput - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: Number.isSafeInteger(usage?.output_tokens) ? usage.output_tokens : 0,
  };
  telemetry.stop = !valid ? 'stream_interrupted'
    : status === 'completed' ? (completedToolCalls > 0 ? 'tool_use' : 'end_turn')
      : status === 'incomplete' && respJson.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'stream_interrupted';
  telemetry.completedToolCalls = telemetry.stop === 'tool_use' ? completedToolCalls : 0;
  telemetry.visibleTextBytes = visibleTextBytes;
  telemetry.streamIntegrity = valid && status !== 'failed' ? 'complete' : (valid ? 'stream_interrupted' : 'invalid_response');
}

async function _passthrough(req, res, { route, rawBody, signal, onAbort, telemetry }) {
  // openai-responses-capable upstreams serve the endpoint at
  // <baseUrl>/responses (route.baseUrl already includes the /v1 segment
  // where relevant, matching the model_providers.*.base_url convention).
  const url = route.baseUrl.replace(/\/+$/, '') + '/responses';
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (CALLER_HEADER_DENYLIST.has(key) || key.startsWith('x-ctm-')) continue;
    if (Array.isArray(v)) headers[k] = v.join(', ');
    else if (v !== undefined) headers[k] = String(v);
  }
  Object.assign(headers, route.headers || {});
  // Identical to lib/model-proxy/anthropic-face.js — the proxy
  // relays the upstream body verbatim while HOP_BY_HOP strips `content-encoding`,
  // so a compressed upstream body would reach the client as raw compressed bytes.
  // Force an identity-encoded upstream body; no decompression here.
  headers['accept-encoding'] = 'identity';

  let upstreamResp;
  try {
    upstreamResp = await upstreamHttp.upstreamRequest({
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
      return;
    }
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('upstream_error', _formatUpstreamError(err)));
    return;
  }

  if (telemetry) telemetry.status = upstreamResp.status;

  if (telemetry && upstreamResp.status === 429) telemetry.retryAfterMs = parseRetryAfterMs(upstreamResp.headers['retry-after'], Date.now());
  const respHeaders = {};
  for (const [name, value] of Object.entries(upstreamResp.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    respHeaders[name] = value;
  }
  if (telemetry) {
    const name = Object.keys(respHeaders).find((key) => key.toLowerCase() === 'x-request-id' || key.toLowerCase() === 'request-id');
    if (name) telemetry.downstreamRequestId = String(respHeaders[name]);
  }
  res.writeHead(upstreamResp.status, respHeaders);
  const observer = new ResponsesSseTelemetry();
  const isSse = String(upstreamResp.headers['content-type'] || '').includes('text/event-stream');
  const observerDecoder = new TextDecoder();
  let raw = [];
  let rawBytes = 0;
  try {
    for await (const chunk of upstreamResp.body) {
      if (telemetry && !telemetry.firstByteAt) telemetry.firstByteAt = Date.now();
      if (isSse) observer.push(observerDecoder.decode(chunk, { stream: true }));
      else if (rawBytes + chunk.length <= MAX_RESPONSE_BYTES) { raw.push(chunk); rawBytes += chunk.length; }
      else rawBytes = MAX_RESPONSE_BYTES + 1;
      res.write(chunk);
    }
  } catch (err) {
    /* expected: client disconnected or upstream error mid-stream during passthrough relay; response is closed below regardless */
  }
  if (telemetry) {
    if (isSse) { observer.push(observerDecoder.decode()); observer.applyTo(telemetry); }
    else if (rawBytes > MAX_RESPONSE_BYTES) telemetry.streamIntegrity = 'response_too_large_to_observe';
    else if (raw.length) {
      try { observer.applyResponse(JSON.parse(Buffer.concat(raw).toString('utf8')), telemetry); }
      catch { telemetry.streamIntegrity = 'invalid_response'; }
    }
  }
  res.end();
}

async function _handleChatTranslate(req, res, { route, body, signal, onAbort, telemetry }) {
  const selected = routes.selectUpstream(route, 'responses', body && body.model);
  const capability = selected && selected.capability;
  const effectiveRoute = capability ? {
    ...route,
    maxOutputTokens: effectiveOutputCap({ capabilityMaxOutput: capability.max_output_tokens, factMaxOutput: route.maxOutputTokensFacts?.[body && body.model], routeConfiguredMaxOutput: route.maxOutputTokensConfigured }).cap,
    reasoningField: capability.reasoning_field,
    reasoningParams: capability.effort_params,
  } : route;
  const translated = chatUpstream.responsesToChat(body, effectiveRoute);
  if (translated.error) {
    if (telemetry) telemetry.status = translated.error.status;
    writeJson(res, translated.error.status, translated.error.body);
    return;
  }
  const { chatBody, toolNamespaceMap, toolWireNames, customToolNames, effortLevel } = translated;
  if (telemetry) {
    telemetry.tools = chatBody.tools?.length || body.tools?.length || 0;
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
    writeJson(res, 502, errorEnvelope('upstream_error', _formatUpstreamError(err)));
    return;
  }

  const ok = upstreamResp.status >= 200 && upstreamResp.status < 300;
  if (telemetry) {
    const headers = upstreamResp.headers || {};
    const name = Object.keys(headers).find((key) => key.toLowerCase() === 'x-request-id' || key.toLowerCase() === 'request-id');
    if (name) telemetry.downstreamRequestId = String(headers[name]);
  }
  if (!ok) {
    if (telemetry) telemetry.status = upstreamResp.status;
    // Relay the upstream Retry-After as integer seconds for a 429 OR a 503
    // (same rule as the Anthropic translate face: parsed locally; "parseable -> relay", so a literal 0
    // is relayed and the header is omitted only when parsing yields null).
    const relaysRetryAfter = upstreamResp.status === 429 || upstreamResp.status === 503;
    const retryAfterMs = relaysRetryAfter ? parseRetryAfterMs(upstreamResp.headers['retry-after'], Date.now()) : null;
    if (telemetry && upstreamResp.status === 429) telemetry.retryAfterMs = retryAfterMs;
    const relayHeaders = retryAfterMs !== null ? { 'retry-after': String(Math.ceil(retryAfterMs / 1000)) } : {};
    const raw = await upstreamHttp.readBodyBuffer(upstreamResp.body).catch(() => Buffer.alloc(0));
    let body = null;
    let invalidJson = false;
    try { body = JSON.parse(raw.toString('utf8')); } catch { invalidJson = true; }
    const outcome = normalizeUpstreamOutcome({ body, status: upstreamResp.status });
    _recordOutcome(telemetry, outcome);
    if (invalidJson && telemetry) telemetry.upstreamResponseParseError = 'invalid_json';
    writeJson(res, upstreamResp.status, errorEnvelope(outcome.error.type, outcome.message), relayHeaders);
    return;
  }

  if (!chatBody.stream) {
    if (telemetry) telemetry.firstByteAt = Date.now();
    const raw = await upstreamHttp.readBodyBuffer(upstreamResp.body);
    let chatJson;
    try { chatJson = JSON.parse(raw.toString('utf8')); }
    catch {
      const outcome = normalizeUpstreamOutcome({ interrupted: true });
      _recordOutcome(telemetry, outcome);
      const respJson = {
        id: `resp_${crypto.randomBytes(12).toString('hex')}`, object: 'response', status: 'failed', model: body.model,
        output: [], error: { ...outcome.error }, usage: { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 },
      };
      if (telemetry) { telemetry.status = 200; recordTranslatedNonstreamTelemetry(respJson, telemetry); }
      writeJson(res, 200, respJson);
      return;
    }
    // Pass effectiveRoute (the capability-merged route) so the
    // non-stream reader uses the same reasoning field / params the stream does.
    const respJson = chatUpstream.chatResponseToResponses(chatJson, { model: body.model, route: effectiveRoute, toolNamespaceMap, toolWireNames, customToolNames });
    if (telemetry) {
      if (typeof respJson.id === 'string') telemetry.downstreamResponseId = respJson.id;
      telemetry.status = 200;
      recordTranslatedNonstreamTelemetry(respJson, telemetry);
      // The raw upstream finish_reason for the log line.
      telemetry.finish = chatUpstream.choiceFinishReason(chatJson);
      if (respJson.status === 'failed') _recordOutcome(telemetry, normalizeUpstreamOutcome({ body: chatJson, interrupted: !chatJson.error }));
    }
    writeJson(res, 200, respJson);
    return;
  }

  if (telemetry) telemetry.status = 200;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const transformer = new chatUpstream.ChatDeltaToResponsesSse({ model: body.model, route: effectiveRoute, toolNamespaceMap, toolWireNames, customToolNames });
  if (telemetry && typeof transformer._respId === 'string') telemetry.downstreamResponseId = transformer._respId;
  const parser = new SseEventParser();
  const observer = new ResponsesSseTelemetry();
  let streamFailure = null;
  const consume = (event) => {
    if (!event) return;
    if (event.failure) {
      streamFailure = event.failure;
      _recordOutcome(telemetry, streamFailure);
      for (const frame of transformer.fail(streamFailure)) { observer.push(frame); res.write(frame); }
      return;
    }
    if (event.done || streamFailure) return;
    for (const frame of transformer.onChunk(event.data)) { observer.push(frame); res.write(frame); }
  };
  try {
    for await (const chunk of upstreamResp.body) {
      if (telemetry && !telemetry.firstByteAt) telemetry.firstByteAt = Date.now();
      for (const event of parser.push(chunk)) consume(event);
    }
  } catch (err) {
    if (!(err && err.name === 'AbortError')) {
      streamFailure = normalizeUpstreamOutcome({ interrupted: true });
      _recordOutcome(telemetry, streamFailure);
      for (const frame of transformer.fail(streamFailure)) { observer.push(frame); res.write(frame); }
    }
  }
  for (const event of parser.end()) consume(event);
  // end() emits response.completed exactly once -- call it on both the
  // clean-completion and the mid-stream-error path so a trailing usage-only
  // chunk that arrived just before the error is never lost.
  if (!res.writableEnded && !streamFailure) {
    for (const f of transformer.end()) { observer.push(f); res.write(f); }
  }
  if (telemetry) {
    // The observer parses the transformer's OWN emitted response.completed, whose
    // usage.input_tokens is now GROSS (OpenAI convention: cached tokens are a
    // subset, see chat-upstream.js responsesUsageFromNet) -- so its applyTo
    // netting (input_tokens - cached_tokens in responses-sse-telemetry.js)
    // is exactly right and yields the Anthropic NET figure. The following overlay
    // then replaces telemetry.usage with the transformer's authoritative
    // Anthropic-shaped NET usage anyway, so the budget telemetry values are
    // unchanged and stream and non-stream telemetry still match.
    observer.applyTo(telemetry);
    telemetry.usage = transformer.usage;
    if (transformer.usage?.output_tokens !== undefined) telemetry.usage = { ...(telemetry.usage || {}), output_tokens: transformer.usage.output_tokens };
    // The raw upstream finish_reason and the delta-key inventory, so the
    // one log line names the stop and the delta shape the Responses face saw.
    telemetry.finish = transformer.finishReason;
    telemetry.deltaKeys = transformer.deltaKeys;
  }
  res.end();
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {{route:object, pathSuffix:string, body:object|null, rawBody:Buffer, signal:AbortSignal, onAbort:Function}} ctx
 */
async function handle(req, res, ctx) {
  const { route, pathSuffix, telemetry } = ctx;

  if (pathSuffix === '/v1/models' && req.method === 'GET') {
    // Codex probes GET <base_url>/models before its first turn (seen in a
    // fixture run). Codex 0.155.1's models-manager wants
    // {"models":[...]}, not the OpenAI-list shape {"object":"list","data":[...]}
    // (which it can't decode: "missing field `models`") -- verified against a real
    // codex exec run, see tests/fixtures/model-proxy/README.md.
    if (telemetry) telemetry.status = 200;
    writeJson(res, 200, { models: Array.isArray(ctx.authorizedLeadModels) ? ctx.authorizedLeadModels : [] });
    return;
  }

  if (pathSuffix !== '/v1/responses' || req.method !== 'POST') {
    if (telemetry) telemetry.status = 404;
    return notFound(res, `unknown Responses face path: ${pathSuffix}`);
  }

  const exact = routes.workerCapabilityForModel(route, ctx.body && ctx.body.model, 'codex-cli');
  if (exact.invalid) {
    if (telemetry) telemetry.status = 502;
    return writeJson(res, 502, errorEnvelope('protocol_error', 'worker capability is invalid or expired for this model'));
  }
  const sel = routes.selectUpstream(route, 'responses', ctx.body && ctx.body.model);
  if (!sel) {
    if (telemetry) telemetry.status = 502;
    writeJson(res, 502, errorEnvelope('route_not_servable', `route "${route.alias}" (${route.upstreamApis.join(',')}) is not servable from the Responses face`));
    return;
  }
  // A `compaction`
  // item whose plaintext handoff replacement travels in the SAME request is omitted
  // -- the replacement IS the readable form of that turn, so both faces get the
  // rewritten body (chat-translate translates the summary; passthrough relays it).
  // An UNMATCHED compaction item is untouched, so chat-translate still refuses it
  // through the existing preflight and passthrough still forwards it verbatim.
  const handedOff = isPlainObject(ctx.body) ? dropHandedOffCompactions(ctx.body) : null;
  let requestCtx = ctx;
  if (handedOff && handedOff.droppedHandedOffCompactions > 0) {
    const body = handedOff.body;
    // Same tag/wording policy as chat-upstream.js's reasoning-ciphertext line: one
    // line, once per request, counts only -- never provider text.
    process.stderr.write(`[model-proxy] dropped ${handedOff.droppedHandedOffCompactions} handed-off compaction item(s)\n`);
    // ctx.body was JSON-parsed from the request, so it always serializes; passthrough sends
    // this buffer (the caller's content-length is in CALLER_HEADER_DENYLIST).
    requestCtx = { ...ctx, body, rawBody: Buffer.from(JSON.stringify(body)) };
  }
  if (sel.mode === 'passthrough') {
    return _passthrough(req, res, requestCtx);
  }
  return _handleChatTranslate(req, res, requestCtx);
}

module.exports = { handle, errorEnvelope, notFound, writeJson, recordTranslatedNonstreamTelemetry };
