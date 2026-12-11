'use strict';

// Usage-only OTLP projection.  This deliberately accepts a small allowlist of
// accounting fields; telemetry payloads must never become a transcript store.
const crypto = require('node:crypto');
const MAX_ID = 160;

function bounded(value, max = MAX_ID) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text && text.length <= max ? text : null;
}
function count(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean' || (typeof value !== 'string' && typeof value !== 'number')) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function isoTime(raw, fallback) {
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    try { return new Date(Number(BigInt(raw) / 1000000n)).toISOString(); } catch { return null; }
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return new Date(raw).toISOString();
  if (typeof fallback === 'string' && !Number.isNaN(Date.parse(fallback))) return new Date(fallback).toISOString();
  return null;
}
function pick(object, ...keys) {
  for (const key of keys) if (object && object[key] !== undefined) return object[key];
  return undefined;
}
function identity(parts) {
  return crypto.createHash('sha256').update(parts.join('\u001f')).digest('hex').slice(0, 48);
}
// Accounting does not inherit the viewer's pending-command heuristic. A named
// resource owner or a unique mapped provider thread is required; disagreement
// between those two proofs is unresolved.
function resolveAccountingOwner({ resourceAttrs = {}, attrs = {}, sessions } = {}) {
  if (!(sessions instanceof Map)) return null;
  const resourceOwner = bounded(resourceAttrs['ctm.session_id'] || resourceAttrs['clideck.session_id']);
  let knownResource = null;
  const providerThread = bounded(pick(attrs, 'conversation.id', 'session.id', 'thread.id', 'thread_id'));
  const matches = new Set();
  for (const [id, session] of sessions) {
    if (id === resourceOwner) knownResource = id;
    if (providerThread && [session?.sessionToken, session?._claudeSessionId, session?._providerResumeId].includes(providerThread)) matches.add(id);
  }
  if (matches.size > 1) return null;
  const mapped = matches.size === 1 ? [...matches][0] : null;
  if (knownResource && mapped && mapped !== knownResource) return null;
  return knownResource || mapped;
}
// Claude's exporter names (api_request). Codex has its own names and they are NOT
// interchangeable: a Claude-style record on a Codex service carries no Codex usage.
function claudeUsageFrom(attrs) {
  const input = count(pick(attrs, 'input_tokens', 'usage.input_tokens', 'gen_ai.usage.input_tokens'));
  const output = count(pick(attrs, 'output_tokens', 'usage.output_tokens', 'gen_ai.usage.output_tokens'));
  const cacheRead = count(pick(attrs, 'cache_read_tokens', 'cache_read_input_tokens', 'usage.cache_read_tokens'));
  const cacheWrite = count(pick(attrs, 'cache_creation_tokens', 'usage.cache_creation_tokens'));
  if ([input, output, cacheRead, cacheWrite].every((v) => v === null)) return null;
  return { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite };
}
// codex-rs/otel/src/events/session_telemetry.rs: tool_token_count is the response total.
function codexUsageFrom(attrs) {
  const input = count(attrs.input_token_count);
  const output = count(attrs.output_token_count);
  const cached = count(attrs.cached_token_count);
  const cacheWrite = count(attrs.cache_write_token_count);
  const reasoning = count(attrs.reasoning_token_count);
  const total = count(attrs.tool_token_count);
  if ([input, output, cached, cacheWrite, reasoning, total].every((v) => v === null)) return null;
  return {
    input_tokens: input, output_tokens: output,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWrite },
    output_tokens_details: { reasoning_tokens: reasoning },
    ...(total !== null ? { total_tokens: total } : {}),
  };
}

/**
 * OTLP is reconciliation evidence, never attempts: this emits only counter rows
 * (attempt_id=null, aggregate=true). The transcript ingester is the sole attempt writer.
 */
function decodeUsageTelemetry({ serviceName, resourceAttrs = {}, attrs = {}, logRecord = {}, ctmSessionId, processIncarnation, diagnostic = () => {} }) {
  const service = String(serviceName || '');
  const eventName = String(attrs['event.name'] || '');
  const kind = String(attrs['event.kind'] || '');
  const isClaude = /claude/i.test(service);
  const isCodex = /codex/i.test(service);
  if (!ctmSessionId || (!isClaude && !isCodex)) return [];
  const eligible = isCodex
    ? (eventName === 'codex.sse_event' && kind === 'response.completed')
    : /^(?:claude_code\.)?api_request$/.test(eventName);
  if (!eligible) return [];
  const rawUsage = isCodex ? codexUsageFrom(attrs) : claudeUsageFrom(attrs);
  if (!rawUsage) return [];
  const occurredAt = isoTime(logRecord.timeUnixNano, attrs['event.timestamp']);
  const timestamp = bounded(attrs['event.timestamp']) || bounded(logRecord.timeUnixNano);
  const session = bounded(pick(attrs, 'conversation.id', 'session.id', 'thread.id', 'thread_id')) || bounded(ctmSessionId);
  if (!timestamp || !occurredAt || !session) { diagnostic({ code: 'usage_telemetry_unsupported_identity' }); return []; }
  const seq = count(pick(attrs, 'event.sequence', 'sequence'));
  const process = bounded(processIncarnation || (resourceAttrs['process.pid'] !== undefined ? `${resourceAttrs['process.pid']}:${resourceAttrs['service.version'] || resourceAttrs['app.version'] || 'unknown'}` : null));
  const sourceRecordId = `${session}|${timestamp}|${eventName}`;
  return [{
    id: identity([ctmSessionId, service, sourceRecordId]), source_record_id: identity([session, timestamp, eventName]),
    source: isCodex ? 'codex_otlp' : 'claude_otlp', owner: 'ctm', observation_type: 'counter',
    source_stream_id: `otlp:${service}:${session}`, epoch: process, sequence: seq, revision: 1,
    attempt_id: null, response_id: bounded(pick(attrs, 'response_id', 'gen_ai.response.id')), session_id: bounded(ctmSessionId),
    provider_request_id: bounded(pick(attrs, 'provider_request_id', 'request_id')), client_request_id: bounded(attrs.client_request_id),
    origin_prompt_id: bounded(pick(attrs, 'prompt.id', 'message.uuid')),
    agent_run_id: bounded(pick(attrs, 'agent_id', 'agent.id')), parent_agent_run_id: bounded(pick(attrs, 'parent_agent_id', 'parent.agent_id')),
    provider: isCodex ? 'openai' : 'anthropic',
    requested_model: bounded(pick(attrs, 'gen_ai.request.model', 'requested_model')),
    served_model: bounded(pick(attrs, 'gen_ai.response.model', 'attrs.model', 'model')),
    usage_final: false, raw_usage: rawUsage, usage_shape: isCodex ? 'openai' : 'anthropic',
    status: eventName, scope: 'unknown', cost_usd: null, pricing_basis: null,
    accounting_metadata: { aggregate: true, source_event: eventName },
    occurred_at: occurredAt, observed_at: isoTime(logRecord.observedTimeUnixNano, attrs['event.timestamp']),
  }];
}

function createUsageTelemetryCollector({ recordObservations, diagnostic = () => {}, now = () => Date.now() } = {}) {
  let writer = recordObservations;
  return {
    async record(observations) {
      let encoded = '';
      try { encoded = JSON.stringify(observations); } catch { encoded = null; }
      const malformed = !Array.isArray(observations) || observations.some((row) => !row || typeof row !== 'object'
        || !bounded(row.id) || !Number.isSafeInteger(row.revision) || row.revision < 1
        || typeof row.occurred_at !== 'string' || Number.isNaN(Date.parse(row.occurred_at)));
      if (malformed || observations.length > 500 || !encoded || Buffer.byteLength(encoded) > 2 * 1024 * 1024) {
        diagnostic({ code: 'usage_telemetry_rejected', at: now() });
        const error = new Error('usage telemetry capacity exceeded'); error.statusCode = 503; throw error;
      }
      try {
        if (!writer) writer = require('../db-owner-client').recordUsageObservations;
        return await writer(observations);
      } catch (error) {
        diagnostic({ code: 'usage_telemetry_unavailable', at: now() });
        error.statusCode = 503; throw error;
      }
    },
  };
}

module.exports = { decodeUsageTelemetry, createUsageTelemetryCollector, resolveAccountingOwner };
