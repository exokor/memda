'use strict';

// Provider-side accounting is deliberately a small adapter: it records only
// identifiers, routing metadata and token counters, never provider payloads.
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, createHash } = require('node:crypto');
const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
const { normalizeTokenUsage } = require('@memda/shared/usage-contract');
const { validateUsageObservation } = require('@memda/shared/usage-store');
const { validateCommittedUsageReceipt } = require('@memda/shared/usage-commit-receipt');
const { enqueueDefaultUsage } = require('./usage-delivery');
const USAGE_PERSISTENCE_TRACKER = Symbol('memda.usage-persistence-tracker');

const usageContext = new AsyncLocalStorage();
const WRAPPED = Symbol.for('memda.usage-accounting.wrapped');
const CONTEXT_KEYS = ['session_id', 'origin_prompt_id', 'execution_id', 'agent_run_id', 'parent_agent_run_id', 'agent_role', 'role_source', 'invocation_id', 'parent_invocation_id', 'feature', 'role', 'channel', 'content_generation'];
const sinkQueues = new WeakMap();
const MAX_QUEUE = 5000;
const MAX_BATCH = 500;
const defaultSink = async (rows) => {
  const owner = getSharedBrainOwnerClient();
  if (!owner || owner.isDegraded?.()) throw new Error('usage owner unavailable');
  const result = await owner.brainCall('recordUsageObservations', [rows]);
  return result?.result ?? result;
};
const reportDeliveryFailure = () => console.warn('[usage-accounting] delivery failed');

function validSinkReceipt(receipt, rows) {
  if (receipt?.receipt_schema_version === 3) return validateCommittedUsageReceipt(receipt, rows).valid;
  return !!receipt && Number.isSafeInteger(receipt.inserted) && Number.isSafeInteger(receipt.duplicates)
    && receipt.inserted >= 0 && receipt.duplicates >= 0 && Array.isArray(receipt.conflicts)
    && receipt.inserted + receipt.duplicates + receipt.conflicts.length === rows.length;
}

async function deliver(row, record, diagnostic = reportDeliveryFailure) {
  try { validateUsageObservation(row); } catch { diagnostic(new Error('invalid usage accounting envelope')); return; }
  let queue = sinkQueues.get(record);
  if (!queue) { queue = { pending: [], tail: Promise.resolve() }; sinkQueues.set(record, queue); }
  if (queue.pending.length >= MAX_QUEUE) { diagnostic(new Error('usage accounting queue saturated')); return; }
  queue.pending.push(row);
  const flush = async () => {
    while (queue.pending.length) {
      const batch = queue.pending.slice(0, MAX_BATCH);
      try {
        const receipt = await record(batch);
        if (!validSinkReceipt(receipt, batch)) { diagnostic(new Error('usage accounting receipt incomplete')); return; }
        if (receipt.conflicts.length) diagnostic(new Error('usage evidence conflict; first committed evidence retained'));
        queue.pending.splice(0, batch.length);
      } catch (error) {
        if (error.code === 'USAGE_PURGED') {
          // A purge rejection is final. Split an atomic failed batch so only
          // fenced rows are discarded and healthy observations can proceed.
          let consumed = 0;
          for (const item of batch) {
            try {
              const receipt = await record([item]);
              if (!validSinkReceipt(receipt, [item])) break;
              consumed += 1;
            }
            catch (itemError) {
              if (itemError.code === 'USAGE_PURGED') { consumed += 1; continue; }
              break;
            }
          }
          queue.pending.splice(0, consumed);
          if (consumed === batch.length) continue;
        }
        diagnostic(new Error('usage accounting delivery failed')); return;
      }
    }
  };
  // Serialize each sink. Concurrent completions cannot acknowledge another
  // attempt's rows; failed evidence stays pending until the next delivery.
  queue.tail = queue.tail.then(flush, flush);
  await queue.tail;
}

function cleanContext(input = {}) {
  const out = {};
  for (const key of CONTEXT_KEYS) {
    const value = input[key] ?? input[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())];
    if (value !== undefined && value !== null && (typeof value === 'string' || typeof value === 'number') && String(value).trim()) out[key] = key === 'content_generation' ? Number(value) : String(value).slice(0, 160);
  }
  return out;
}
function getUsageContext() { return usageContext.getStore() || null; }
async function withUsageContext(context, operation) {
  if (typeof operation !== 'function') throw new TypeError('usage context operation must be a function');
  const parent = getUsageContext() || {};
  const next = { ...parent, ...cleanContext(context) };
  const tracker = context.usagePersistenceTracker || parent[USAGE_PERSISTENCE_TRACKER] || null;
  if (tracker) Object.defineProperty(next, USAGE_PERSISTENCE_TRACKER, { value: tracker, enumerable: false });
  next.execution_id = cleanContext(context).execution_id || randomUUID();
  next.agent_run_id = cleanContext(context).agent_run_id || (parent.agent_run_id ? randomUUID() : next.execution_id);
  if (parent.agent_run_id && !cleanContext(context).parent_agent_run_id) next.parent_agent_run_id = parent.agent_run_id;
  if (next.parent_agent_run_id && next.agent_run_id !== parent.agent_run_id && !Object.hasOwn(context, 'agent_role')) {
    next.agent_role = 'subagent'; next.role_source = 'explicit_parent_link';
  }
  // A durable prompt ID must come from the caller or inherited context.
  // Generating an unrelated ID would break replay and prompt-family purge.
  const record = typeof context.recordObservations === 'function' ? context.recordObservations : null;
  const stamp = typeof context.now === 'function' ? context.now : () => new Date().toISOString();
  const lifecycle = async (status) => {
    if (!next.session_id) return null;
    const row = { id: `${next.agent_run_id}:${status}`, source_record_id: `${next.agent_run_id}:${status}`, source: 'memda.provider', observation_type: 'agent_run', revision: 1, occurred_at: stamp(), observed_at: stamp(), status, active: status === 'started', usage_final: null, ...next };
    const receipt = record ? await deliver(row, record) : enqueueDefaultUsage([row]);
    tracker?.observeReceipt?.(1, receipt);
    return receipt;
  };
  return usageContext.run(next, async () => { await lifecycle('started'); try { const result = await operation(); await lifecycle('completed'); return result; } catch (error) { await lifecycle('error'); throw error; } });
}
function safeUsage(value) {
  const raw = value && typeof value === 'object' ? value : null;
  if (!raw) return null;
  const source = raw.raw?.usage || raw.data?.response?.raw?.usage || raw.data?.usage || raw.usage || null;
  if (!source || typeof source !== 'object' || raw.usageProvided === false || raw.data?.response?.usageProvided === false) return null;
  if (raw.raw && raw.raw.usage == null && raw.usageProvided !== true) return null;
  const shape = source.normalization_version ? 'canonical' : source.cache_read_input_tokens !== undefined || source.cache_creation_input_tokens !== undefined ? 'anthropic' : source.input_tokens !== undefined || source.prompt_tokens !== undefined ? 'openai' : 'memda';
  return { usage: normalizeTokenUsage(source, { provider: raw.provider || raw.type, shape }), shape };
}
function responseIdentity(response = {}) {
  return response.id || response.response_id || response.raw?.id || response.messageId || response.data?.response?.id || null;
}
function configuredModel(provider) { return typeof provider?.model === 'string' && provider.model.trim() ? provider.model : null; }
function requestModel(request) { return typeof request?.model === 'string' && request.model.trim() ? request.model : null; }
function requestedModelFacts(request, provider) {
  const explicit = requestModel(request); const configured = configuredModel(provider);
  return explicit ? { requested_model: explicit, requested_model_source: 'api_request' }
    : configured ? { requested_model: configured, requested_model_source: 'turn_configuration' }
      : { requested_model: null, requested_model_source: 'unknown' };
}
function clientRequestFacts(request) {
  const client = request?.client_request_id ?? request?.clientRequestId ?? request?.accounting_metadata?.client_request_id ?? request?.metadata?.client_request_id;
  return typeof client === 'string' && client.trim() ? { client_request_id: client } : {};
}
function providerRequestFacts(response) {
  const provider = response?.provider_request_id ?? response?.request_id ?? response?.raw?.provider_request_id ?? response?.raw?.request_id ?? response?.data?.response?.provider_request_id ?? response?.data?.response?.request_id;
  return typeof provider === 'string' && provider.trim() ? { provider_request_id: provider } : {};
}
function roleFacts(row) {
  if (row.parent_agent_run_id) return { agent_role: 'subagent', role_source: 'explicit_parent_link' };
  if (row.agent_role === 'primary' && row.role_source === 'explicit_root_mapping') return { agent_role: 'primary', role_source: 'explicit_root_mapping' };
  return { agent_role: 'unknown', role_source: 'unknown' };
}
function responseModelFacts(model, provider) {
  return model ? { served_model: model, served_model_source: provider.type === 'claude-cli' ? 'cli_reported' : 'response_record' }
    : { served_model: null, served_model_source: 'unknown' };
}
function withUsageAccounting(provider, options = {}) {
  if (!provider || typeof provider !== 'object' || provider[WRAPPED]) return provider;
  const record = typeof options.recordObservations === 'function' ? options.recordObservations : null;
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const idFactory = typeof options.idFactory === 'function' ? options.idFactory : randomUUID;
  const monotonicNow = typeof options.monotonicNow === 'function' ? options.monotonicNow : () => performance.now();
  const diagnostic = typeof options.diagnostic === 'function' ? options.diagnostic : () => console.warn('[usage-accounting] delivery failed');
  const emit = async (row) => {
    const structured = { ...row, ...roleFacts(row), source_revision: row.revision, event_kind: 'source_usage', evidence_schema_version: 1,
      requested_model_source: row.requested_model_source || 'unknown', served_model_source: row.served_model_source || 'unknown' };
    const receipt = record ? await deliver(structured, record, diagnostic) : enqueueDefaultUsage([structured]);
    getUsageContext()?.[USAGE_PERSISTENCE_TRACKER]?.observeReceipt?.(1, receipt);
    return receipt;
  };
  const aggregateId = (logical, model) => `sdk:${logical}:${createHash('sha256').update(String(model)).digest('hex').slice(0, 24)}`;
  const emitAggregates = async (response, base) => {
    if (!Array.isArray(response?.aggregateUsage)) return;
    for (const aggregate of response.aggregateUsage) {
      if (!aggregate || typeof aggregate !== 'object' || typeof aggregate.model !== 'string' || !aggregate.usage) continue;
      const sourceRecordId = aggregateId(base.logical_call_id, aggregate.model);
      const metadata = { ...base.accounting_metadata, ...(aggregate.metadata || {}), scope_identity: aggregate.metadata?.scope_identity || 'sdk_tree_snapshot', aggregate: true, comparable: false,
        ...(Number.isFinite(aggregate.clientEstimate) ? { sdk_reported_cost_usd: aggregate.clientEstimate, sdk_cost_source: 'sdk_model_usage' } : {}) };
      await emit({ ...base, id: `${sourceRecordId}:revision:1`, source_record_id: sourceRecordId, observation_type: 'counter', attempt_id: null, revision: 1, status: 'completed', scope: 'sdk_tree_snapshot', served_model: aggregate.model, usage: normalizeTokenUsage(aggregate.usage, { shape: 'canonical' }), usage_shape: 'canonical', usage_final: false, pricing_basis: aggregate.clientEstimate === undefined ? null : 'estimate', cost_usd: aggregate.clientEstimate, accounting_metadata: metadata });
    }
  };
  const invoke = async (method, args) => {
    const request = args[0] || {};
    const context = getUsageContext() || {};
    const attempt = String(idFactory()); const logical = String(idFactory()); const at = now(); const start = monotonicNow();
    const base = { id: `${attempt}:revision:1`, source_record_id: attempt, source: 'memda.provider', observation_type: 'attempt', attempt_id: attempt, logical_call_id: logical,
      revision: 1, occurred_at: at, observed_at: at, status: 'started', usage_final: false, scope: provider.type === 'claude-cli' ? 'sdk_main_loop' : 'client_operation', provider: provider.type || provider.provider || null, accounting_metadata: { scope_identity: logical, epoch: context.execution_id || attempt, normalization_version: '1', adapter_version: provider.type || 'unknown', runtime_version: 'unknown', clock_id: `producer:${process.pid}`, clock_basis: 'dispatch', comparable: false, timing: { clock_id: `producer:${process.pid}`, start_ms: start } },
      ...requestedModelFacts(request, provider), ...clientRequestFacts(request), feature: context.feature || null, ...context };
    await emit(base);
    try {
      const response = await provider[method](...args);
      const observed = safeUsage(response); const usage = observed?.usage;
        await emit({ ...base, id: `${attempt}:revision:2`, revision: 2, observed_at: now(), status: 'completed', usage_final: !!usage && response?.usage_final !== false, ...responseModelFacts(response?.raw?.model || response?.model || response?.served_model || null, provider), ...providerRequestFacts(response),
          response_id: responseIdentity(response), usage: usage || {}, usage_shape: usage ? 'canonical' : undefined, accounting_metadata: { ...base.accounting_metadata, timing: { ...base.accounting_metadata.timing, end_ms: monotonicNow(), api_duration_ms: Math.max(0, monotonicNow() - start) }, outcome_evidence: { kind: 'completed', source: 'provider', evidence_id: attempt } } });
      await emitAggregates(response, base);
      return response;
    } catch (error) {
        const observed = safeUsage(error);
        await emit({ ...base, id: `${attempt}:revision:2`, revision: 2, observed_at: now(), status: error?.name === 'AbortError' ? 'cancelled' : 'error', usage_final: false, usage: observed?.usage || {}, usage_shape: observed ? 'canonical' : undefined, accounting_metadata: { ...base.accounting_metadata, timing: { ...base.accounting_metadata.timing, end_ms: monotonicNow() }, outcome_evidence: { kind: error?.name === 'AbortError' ? 'cancelled' : 'error', source: 'runtime', evidence_id: attempt } } });
      throw error;
    }
  };
  const invokeStream = (args) => {
    const request = args[0] || {}; const context = getUsageContext() || {};
    const attempt = String(idFactory()); const logical = String(idFactory()); const at = now(); const start = monotonicNow(); const clockId = `producer:${process.pid}`;
    const base = { id: `${attempt}:revision:1`, source_record_id: attempt, source: 'memda.provider', observation_type: 'attempt', attempt_id: attempt, logical_call_id: logical,
      revision: 1, occurred_at: at, observed_at: at, status: 'started', usage_final: false, scope: provider.type === 'claude-cli' ? 'sdk_main_loop' : 'client_operation', provider: provider.type || provider.provider || null,
      ...requestedModelFacts(request, provider), ...clientRequestFacts(request), feature: context.feature || null, accounting_metadata: { scope_identity: logical, epoch: context.execution_id || attempt, normalization_version: '1', adapter_version: provider.type || 'unknown', runtime_version: 'unknown', clock_id: clockId, clock_basis: 'dispatch', comparable: false, timing: { clock_id: clockId, start_ms: start } }, ...context };
    return (async function* accountedStream() {
      let final = null; let settled = false; let revision = 1; let firstUsable;
      try {
        await emit(base);
        const iterator = provider.chatStream(...args);
        for await (const chunk of iterator) {
          if (firstUsable === undefined && ((chunk?.type === 'text' && typeof chunk.text === 'string' && chunk.text.length > 0) || (typeof chunk?.data?.text === 'string' && chunk.data.text.length > 0))) firstUsable = monotonicNow();
          if (safeUsage(chunk)) {
            final = chunk;
            const observed = safeUsage(chunk); const usage = observed.usage;
            await emit({ ...base, id: `${attempt}:revision:${revision + 1}`, revision: ++revision, observed_at: now(), status: 'streaming', usage_final: false,
              ...responseModelFacts(chunk?.data?.response?.model || chunk?.data?.model || chunk?.model || null, provider), ...providerRequestFacts(chunk), response_id: responseIdentity(chunk), usage, usage_shape: 'canonical', usageProvided: true, accounting_metadata: { ...base.accounting_metadata, timing: { ...base.accounting_metadata.timing, ...(firstUsable === undefined ? {} : { first_usable_ms: firstUsable }) } } });
          }
          yield chunk;
        }
        const observed = safeUsage(final); const usage = observed?.usage;
        await emit({ ...base, id: `${attempt}:revision:${revision + 1}`, revision: ++revision, observed_at: now(), status: 'completed', usage_final: !!usage && final?.usage_final !== false && (final?.usage_final === true || ['finish', 'done', 'response.completed'].includes(final?.type)), ...responseModelFacts(final?.data?.response?.model || final?.data?.model || final?.model || null, provider), ...providerRequestFacts(final),
          response_id: responseIdentity(final || {}), usage: usage || {}, usage_shape: usage ? 'canonical' : undefined, usageProvided: !!usage, accounting_metadata: { ...base.accounting_metadata, timing: { ...base.accounting_metadata.timing, ...(firstUsable === undefined ? {} : { first_usable_ms: firstUsable }), end_ms: monotonicNow() }, outcome_evidence: { kind: 'completed', source: 'provider', evidence_id: attempt } } });
        settled = true;
      } catch (error) {
        const observed = safeUsage(error) || safeUsage(final);
        await emit({ ...base, id: `${attempt}:revision:${revision + 1}`, revision: ++revision, observed_at: now(), status: error?.name === 'AbortError' ? 'cancelled' : 'error', usage_final: false,
          usage: observed?.usage || {}, usage_shape: observed ? 'canonical' : undefined, accounting_metadata: { ...base.accounting_metadata, timing: { ...base.accounting_metadata.timing, ...(firstUsable === undefined ? {} : { first_usable_ms: firstUsable }), end_ms: monotonicNow() }, outcome_evidence: { kind: error?.name === 'AbortError' ? 'cancelled' : 'error', source: 'runtime', evidence_id: attempt } } });
        settled = true;
        throw error;
      } finally {
        if (!settled) {
          const observed = safeUsage(final); const usage = observed?.usage;
          await emit({ ...base, id: `${attempt}:revision:${revision + 1}`, revision: ++revision, observed_at: now(), status: 'cancelled', usage_final: false,
            usage: usage || {}, usage_shape: usage ? 'canonical' : undefined });
        }
      }
    })();
  };
  const wrapped = { ...provider };
  if (typeof provider.chat === 'function') wrapped.chat = (...args) => invoke('chat', args);
  if (typeof provider.chatStream === 'function') wrapped.chatStream = (...args) => invokeStream(args);
  if (typeof provider.decide === 'function') wrapped.decide = (...args) => invoke('decide', args);
  Object.defineProperty(wrapped, WRAPPED, { value: true, enumerable: true });
  return wrapped;
}

module.exports = { withUsageContext, getUsageContext, withUsageAccounting, WRAPPED, USAGE_PERSISTENCE_TRACKER };
