'use strict';

const upstreamHttp = require('./upstream-http');
const { classifyFailure } = require('../worker-failure-classify');
// A probe that
// names the wire by its own preference can contradict the wire the CALLER's harness will actually
// use (`selectUpstream(route, face, model)`), so a face-carrying probe asks the route table the
// same question the live request path does. `./routes` requires nothing from this module, so this
// stays a one-way edge.
const { selectUpstream } = require('./routes');
// The probe's own
// verdict has to speak the proxy's classification, because that is the vocabulary that names a
// route/model pair as unable to run (`model_not_invocable` / `model_access_denied`). The worker
// taxonomy (`classifyFailure` above) is kept as-is for its existing consumers.
const { normalizeUpstreamOutcome } = require('./upstream-outcome');

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const PROBE_PROMPT = 'Reply OK.';

// The two lead faces. Any other value, `undefined` included, keeps the legacy
// preference order below, so every existing caller dials exactly what it dials today.
const FACED_WIRES = new Set(['anthropic', 'responses']);

function _wireFor(route, face, model) {
  if (FACED_WIRES.has(face)) {
    // The face's own wire, chosen by the SAME function the request path uses. A route that cannot
    // serve this face at all answers null, which the caller turns into `probe_unsupported_wire`
    // (http_status null) rather than guessing at another wire.
    const upstream = selectUpstream(route, face, String(model).trim());
    return upstream && upstream.api ? upstream.api : null;
  }
  const apis = route && route.upstreamApis || [];
  if (apis.includes('openai-chat')) return 'openai-chat';
  if (apis.includes('anthropic-messages')) return 'anthropic-messages';
  if (apis.includes('openai-responses')) return 'openai-responses';
  return null;
}

function _validResponse(wire, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error != null) return false;
  if (wire === 'openai-chat') {
    const choice = value.choices?.[0];
    const message = choice?.message;
    if (!message || typeof message !== 'object' || message.role !== 'assistant') return false;
    if (typeof message.content === 'string') return true;
    const hasReasoning = [message.reasoning_content, message.reasoning]
      .some((reasoning) => typeof reasoning === 'string' && reasoning.length > 0);
    return message.content === null && (hasReasoning || ['length', 'stop'].includes(choice.finish_reason));
  }
  if (wire === 'anthropic-messages') {
    return value.type === 'message' && value.role === 'assistant' && Array.isArray(value.content) && value.content.length > 0;
  }
  if (wire === 'openai-responses') {
    return value.object === 'response' && ['completed', 'incomplete'].includes(value.status) && Array.isArray(value.output);
  }
  return false;
}

// The proxy's own classification for one probe response, reduced to the four fields a caller may
// act on. Provider prose (`message`/`error`) is deliberately NOT copied: `normalizeUpstreamOutcome`
// already redacts it, and this narrowing keeps that guarantee at the seam.
function _outcomeOf(status, value) {
  const outcome = normalizeUpstreamOutcome({ body: value == null ? null : value, status });
  return {
    kind: outcome.kind,
    upstreamStatus: outcome.upstreamStatus,
    upstreamCode: outcome.upstreamCode,
    retryable: outcome.retryable,
  };
}

function _failure(status, observedText, fallbackCode = 'probe_failed', now = Date.now, value = null) {
  const classified = classifyFailure({ http_status: status, message: observedText, now });
  const failure = {
    class: classified.class,
    code: classified.code || fallbackCode,
    http_status: status == null ? null : status,
    retry_after_ms: classified.retry_after_ms,
    message: 'Generation probe failed',
  };
  // A failure with an actual HTTP response carries the proxy's classification of it. A transport,
  // timeout or unknown-wire failure (`http_status: null`) has no upstream outcome at all.
  if (Number.isInteger(status)) failure.upstream_outcome = _outcomeOf(status, value);
  return failure;
}

async function _readBodyBufferBounded(readable) {
  const chunks = [];
  let total = 0;
  for await (const chunk of readable) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_RESPONSE_BYTES) {
      const err = new Error('probe response exceeded limit');
      err.code = 'probe_response_too_large';
      readable.destroy();
      throw err;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function _requestFor(wire, model) {
  const messages = [{ role: 'user', content: PROBE_PROMPT }];
  if (wire === 'openai-chat') {
    return { suffix: '/chat/completions', body: { model, messages, max_tokens: 16, stream: false } };
  }
  if (wire === 'anthropic-messages') {
    return { suffix: '/messages', body: { model, max_tokens: 16, messages, stream: false } };
  }
  return { suffix: '/responses', body: { model, input: PROBE_PROMPT, max_output_tokens: 16, stream: false } };
}

async function probeGeneration(route, { model, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now, face } = {}) {
  const wire = _wireFor(route, face, model);
  // Both facts are needed on EVERY result, success or failure: which wire this verdict is about,
  // and how many wires the route offers (a verdict is only reportable when the route offers one).
  const routeWireCount = route && Array.isArray(route.upstreamApis) ? route.upstreamApis.length : 0;
  const withWire = (result) => ({ ...result, probe_wire: wire, route_wire_count: routeWireCount });
  if (!wire) {
    return withWire({
      generation_succeeded: false,
      http_status: null,
      failure: {
        class: 'terminal',
        code: 'probe_unsupported_wire',
        http_status: null,
        retry_after_ms: null,
        message: 'Generation probe failed',
      },
    });
  }
  const timeout = Math.max(1, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
  const request = _requestFor(wire, String(model).trim());
  const headers = { ...(route.headers || {}) };
  if (wire === 'anthropic-messages' && !Object.keys(headers).some((name) => name.toLowerCase() === 'anthropic-version')) {
    headers['anthropic-version'] = '2023-06-01';
  }
  headers['content-type'] = 'application/json';
  let resp;
  try {
    resp = await upstreamHttp.upstreamRequest({
      url: route.baseUrl.replace(/\/+$/, '') + request.suffix,
      method: 'POST',
      headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(timeout),
      caPem: route.caPem,
    });
  } catch {
    return withWire({
      generation_succeeded: false,
      http_status: null,
      failure: _failure(null, '', 'probe_failed', now),
    });
  }

  let raw;
  try {
    raw = (await _readBodyBufferBounded(resp.body)).toString('utf8');
  } catch (err) {
    const tooLarge = err && err.code === 'probe_response_too_large';
    return withWire({
      generation_succeeded: false,
      http_status: resp.status,
      failure: _failure(resp.status, '', tooLarge ? 'probe_response_too_large' : 'probe_failed', now),
    });
  }
  try {
    let value = null;
    try { value = raw ? JSON.parse(raw) : null; } catch { /* expected: invalid provider response */ }
    const okStatus = resp.status >= 200 && resp.status < 300;
    if (okStatus && _validResponse(wire, value)) {
      const result = { generation_succeeded: true, http_status: resp.status };
      if (typeof value.model === 'string' && value.model) result.upstream_model = value.model;
      return withWire(result);
    }
    return withWire({
      generation_succeeded: false,
      http_status: resp.status,
      failure: _failure(resp.status, raw, okStatus ? 'probe_invalid_response' : 'probe_failed', now, value),
    });
  } catch {
    return withWire({
      generation_succeeded: false,
      http_status: null,
      failure: _failure(null, '', 'probe_failed', now),
    });
  }
}

module.exports = { probeGeneration, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS };
