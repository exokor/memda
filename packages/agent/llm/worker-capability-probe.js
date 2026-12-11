'use strict';

const { buildWorkerRoute } = require('./worker-route');

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const PROTOCOLS = new Set(['anthropic-messages', 'openai-chat', 'openai-responses']);
const HARNESS_PROTOCOLS = Object.freeze({
  'claude-code': new Set(['anthropic-messages', 'openai-chat']),
  'codex-cli': new Set(['openai-responses', 'openai-chat']),
});

class ProbeError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ProbeError';
    this.status = status;
  }
}

function responseShape(protocol, payload) {
  if (protocol === 'anthropic-messages') {
    const content = payload && Array.isArray(payload.content) ? payload.content : null;
    return {
      valid: payload?.type === 'message' && typeof payload.id === 'string'
        && content?.some((item) => item && (
          (item.type === 'text' && typeof item.text === 'string')
          || (item.type === 'thinking' && typeof item.thinking === 'string')
        )) === true
        && sanitizeReason(payload.stop_reason) !== null,
      stop_reason: sanitizeReason(payload?.stop_reason),
      usage: sanitizeUsage(payload?.usage),
    };
  }
  if (protocol === 'openai-chat') {
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    const message = choice?.message;
    return {
      valid: typeof payload?.id === 'string' && !!choice && !!choice.message
        && message.role === 'assistant'
        && (typeof message.content === 'string' || typeof message.reasoning_content === 'string')
        && sanitizeReason(choice.finish_reason) !== null,
      stop_reason: sanitizeReason(choice?.finish_reason),
      usage: sanitizeUsage(payload?.usage),
    };
  }
  const output = Array.isArray(payload?.output) ? payload.output : null;
  return {
    valid: typeof payload?.id === 'string' && Array.isArray(output)
      && output.some((item) => item && item.type === 'message' && Array.isArray(item.content)
        && item.content.some((part) => part && part.type === 'output_text' && typeof part.text === 'string'))
      && payload.status === 'completed',
    stop_reason: sanitizeReason(payload?.status),
    usage: sanitizeUsage(payload?.usage),
  };
}

function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const allowed = ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  const clean = {};
  for (const key of allowed) {
    const value = usage[key];
    if (Number.isSafeInteger(value) && value >= 0) clean[key] = value;
  }
  return Object.keys(clean).length ? clean : null;
}

function sanitizeReason(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value) ? value : null;
}

async function readBoundedBody(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new ProbeError('Provider response exceeded 64 KiB', 502);
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, size).toString('utf8');
    } finally {
      reader.releaseLock?.();
    }
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new ProbeError('Provider response exceeded 64 KiB', 502);
  return bytes.toString('utf8');
}

async function postJson(fetchImpl, url, headers, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
    });
    const text = await readBoundedBody(response);
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = null; }
    }
    return { status: Number(response.status) || 0, ok: response.ok === true, payload };
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    if (controller.signal.aborted || error?.name === 'AbortError') throw new ProbeError('Provider request timed out', 504);
    throw new ProbeError('Provider request failed', 502);
  } finally {
    clearTimeout(timer);
  }
}

async function probeWorkerCapability({ provider, model_id, harness, generation_protocol, candidate, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!provider || typeof provider !== 'object') throw new ProbeError('Provider was not found', 404);
  if (typeof model_id !== 'string' || !model_id.trim() || model_id !== model_id.trim()) throw new ProbeError('model_id must be an exact non-empty string');
  if (!['claude-code', 'codex-cli'].includes(harness)) throw new ProbeError('invalid harness');
  if (!PROTOCOLS.has(generation_protocol)) throw new ProbeError('unsupported generation_protocol');
  if (!HARNESS_PROTOCOLS[harness].has(generation_protocol)) {
    throw new ProbeError(`generation_protocol is not supported by harness ${harness}`, 400);
  }
  if (typeof fetchImpl !== 'function') throw new ProbeError('fetch is unavailable', 500);

  const route = buildWorkerRoute(provider);
  const exactCandidate = candidate && candidate.provider_id === provider.id
    && candidate.model_id === model_id && candidate.harness === harness
    && candidate.generation_protocol === generation_protocol
    && ['advertised', 'observed', 'conformant', 'production'].includes(candidate.state)
    && Number.isFinite(Date.parse(candidate.expires_at)) && Date.parse(candidate.expires_at) > Date.now();
  if (!route.routable || (!route.upstream_apis.includes(generation_protocol) && !exactCandidate)) {
    throw new ProbeError('Provider route does not support the requested API protocol');
  }
  if (!route.base_url) throw new ProbeError('Provider route has no base URL');

  const path = generation_protocol === 'anthropic-messages' ? '/messages'
    : generation_protocol === 'openai-chat' ? '/chat/completions' : '/responses';
  const url = `${route.base_url}${path}`;
  let body;
  const headers = { ...(route.headers || {}) };
  if (generation_protocol === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    body = { model: model_id, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with OK.' }] };
  } else if (generation_protocol === 'openai-chat') {
    body = { model: model_id, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with OK.' }] };
  } else {
    body = { model: model_id, max_output_tokens: 64, input: 'Reply with OK.' };
  }

  const generation = await postJson(fetchImpl, url, headers, body, timeoutMs);
  const shape = responseShape(generation_protocol, generation.payload);
  const generation_ok = generation.ok && shape.valid;
  const result = {
    status: generation.status,
    generation_ok,
    outcome: generation_ok ? 'observed' : 'failed',
    protocol: generation_protocol,
    protocol_shape_valid: shape.valid,
    stop_reason: shape.stop_reason,
    usage: shape.usage,
    count_tokens: { attempted: false, worked: null, status: null, protocol_shape_valid: null },
  };

  if (generation_ok && generation_protocol === 'anthropic-messages') {
    const count = await postJson(fetchImpl, `${route.base_url}/messages/count_tokens`, headers, {
      model: model_id, messages: [{ role: 'user', content: 'Reply with OK.' }],
    }, timeoutMs).catch((error) => ({ status: error.status || 502, ok: false, payload: null }));
    const valid = Number.isSafeInteger(count.payload?.input_tokens) && count.payload.input_tokens >= 0;
    result.count_tokens = {
      attempted: true, worked: count.ok && valid, status: count.status,
      protocol_shape_valid: valid,
    };
  }
  return result;
}

module.exports = { MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS, ProbeError, probeWorkerCapability };
