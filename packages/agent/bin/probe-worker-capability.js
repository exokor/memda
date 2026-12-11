'use strict';

const CLI_TIMEOUT_MS = 10_000;
const CLI_MAX_RESPONSE_BYTES = 64 * 1024;

class CliResponseError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CliResponseError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--') || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Invalid arguments');
    values[key.slice(2)] = argv[++i];
  }
  const required = ['base-url', 'provider-id', 'model-id', 'harness', 'generation-protocol'];
  for (const key of required) if (!values[key]) throw new Error(`Missing --${key}`);
  return values;
}

function sanitizedPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'Memda returned an invalid response' };
  if (typeof payload.error === 'string') return { error: payload.error.slice(0, 200) };
  const out = {};
  for (const key of ['generation_ok', 'protocol_shape_valid']) if (typeof payload[key] === 'boolean') out[key] = payload[key];
  if (['observed', 'failed'].includes(payload.outcome)) out.outcome = payload.outcome;
  if (['anthropic-messages', 'openai-chat', 'openai-responses'].includes(payload.protocol)) out.protocol = payload.protocol;
  if (typeof payload.stop_reason === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(payload.stop_reason)) out.stop_reason = payload.stop_reason;
  const usage = {};
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    if (Number.isSafeInteger(payload.usage?.[key]) && payload.usage[key] >= 0) usage[key] = payload.usage[key];
  }
  if (Object.keys(usage).length) out.usage = usage;
  if (payload.count_tokens && typeof payload.count_tokens === 'object') {
    out.count_tokens = {
      attempted: payload.count_tokens.attempted === true,
      worked: typeof payload.count_tokens.worked === 'boolean' ? payload.count_tokens.worked : null,
      status: Number.isSafeInteger(payload.count_tokens.status) ? payload.count_tokens.status : null,
      protocol_shape_valid: typeof payload.count_tokens.protocol_shape_valid === 'boolean'
        ? payload.count_tokens.protocol_shape_valid : null,
    };
  }
  if (Number.isSafeInteger(payload.status)) out.provider_status = payload.status;
  return out;
}

async function readJsonBounded(response, maxBytes = CLI_MAX_RESPONSE_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('Memda response stream is unavailable');
  }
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
        throw new CliResponseError('Memda response exceeded 64 KiB', 'RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8') || '{}');
  } catch {
    throw new CliResponseError('Memda returned an invalid response', 'INVALID_RESPONSE');
  }
}

async function requestProbe(endpoint, payload, {
  fetchImpl = globalThis.fetch,
  timeoutMs = CLI_TIMEOUT_MS,
  maxBytes = CLI_MAX_RESPONSE_BYTES,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
    });
    const body = sanitizedPayload(await readJsonBounded(response, maxBytes));
    return { status: response.status, ok: response.ok, payload: body };
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') throw new Error('Memda request timed out');
    if (error?.code === 'RESPONSE_TOO_LARGE') throw new Error('Memda response exceeded 64 KiB');
    if (error?.code === 'INVALID_RESPONSE') throw new Error('Memda returned an invalid response');
    throw new Error('Memda request failed');
  } finally {
    clearTimeout(timer);
  }
}

async function main(argv = process.argv.slice(2), fetchImpl = globalThis.fetch) {
  let payload;
  let status = 0;
  try {
    const args = parseArgs(argv);
    const base = new URL(args['base-url']);
    if (!['http:', 'https:'].includes(base.protocol) || (base.port && ['3456', '3457'].includes(base.port))) {
      throw new Error('Invalid Memda base URL');
    }
    const endpoint = new URL('/api/models/worker-route-capabilities/probe', base);
    const response = await requestProbe(endpoint, {
      provider_id: args['provider-id'],
      model_id: args['model-id'],
      harness: args.harness,
      generation_protocol: args['generation-protocol'],
    }, { fetchImpl });
    status = response.status;
    payload = response.payload;
    if (!response.ok || payload.generation_ok !== true) process.exitCode = 1;
  } catch (error) {
    status = 1;
    payload = { error: error.message === 'fetch failed' ? 'Memda request failed' : String(error.message || 'Probe failed').slice(0, 200) };
    process.exitCode = 1;
  }
  process.stdout.write(`${JSON.stringify({ http_status: status, ...payload })}\n`);
  return process.exitCode || 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = {
  CLI_TIMEOUT_MS, CLI_MAX_RESPONSE_BYTES, parseArgs, sanitizedPayload, readJsonBounded, requestProbe, main,
};
