'use strict';

const crypto = require('crypto');

const {
  cleanString,
  cleanNumber,
  normalizeAdapter,
} = require('./runtime-contract');
const {
  callOwnerMutation,
  chainOwnerMutation,
  dispatchOwnerMutation,
} = require('./owner-mutation-disposition');

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 16);
}

function _lower(value) {
  return String(value || '').trim().toLowerCase();
}

function _metadata(input = {}) {
  const raw = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? { ...input.metadata }
    : {};
  if (input.providerId || input.provider_id) raw.providerId = cleanString(input.providerId || input.provider_id, 160);
  if (input.registryId || input.registry_id) raw.registryId = cleanString(input.registryId || input.registry_id, 200);
  if (input.baseUrl || input.base_url) raw.baseUrl = cleanString(input.baseUrl || input.base_url, 500);
  if (input.catalogId || input.catalog_id) raw.catalogId = cleanString(input.catalogId || input.catalog_id, 200);
  if (input.contextWindow || input.context_window) raw.contextWindow = cleanNumber(input.contextWindow || input.context_window, 0);
  return raw;
}

function modelProviderFamily(input = {}) {
  const provider = _lower(input.provider || input.modelProvider || input.model_provider || input.providerId || input.provider_id);
  const model = _lower(input.resolvedModel || input.resolved_model || input.model || input.modelId || input.model_id || input.requestedModel || input.requested_model);
  const joined = `${provider} ${model}`;
  if (/anthropic|claude/.test(joined)) return 'anthropic';
  if (/openai|gpt-|^gpt|^o[1345]\b|codex/.test(joined)) return 'openai';
  if (/deepseek/.test(joined)) return 'deepseek';
  if (/moonshot|kimi/.test(joined)) return 'moonshot';
  if (/\bz-?ai\b|zhipu|glm-/.test(joined)) return 'zai';
  if (/typesafe|\bjev-/.test(joined)) return 'typesafe';
  if (/gemini|google/.test(joined)) return 'google';
  if (/ollama|llama|gemma|qwen|mistral|local/.test(joined)) return 'ollama';
  if (/openrouter/.test(joined)) return 'openrouter';
  return provider || 'unknown';
}

function inferConnectionLayer(input = {}) {
  const metadata = _metadata(input);
  const explicit = _lower(input.connectionLayer || input.connection_layer || metadata.connectionLayer || metadata.connection_layer);
  if (['direct', 'portkey', 'openrouter', 'local', 'custom', 'unknown'].includes(explicit)) return explicit;
  const haystack = [
    input.provider,
    input.providerId,
    input.provider_id,
    input.registryId,
    input.registry_id,
    input.catalogId,
    input.catalog_id,
    input.baseUrl,
    input.base_url,
    metadata.providerId,
    metadata.registryId,
    metadata.catalogId,
    metadata.baseUrl,
  ].map(_lower).join(' ');
  if (/portkey/.test(haystack)) return 'portkey';
  if (/openrouter/.test(haystack)) return 'openrouter';
  if (/ollama|localhost|127\.0\.0\.1|local/.test(haystack)) return 'local';
  if (/https?:\/\//.test(haystack)) return 'custom';
  return 'direct';
}

function _explicitBoolean(input, camel, snake) {
  if (Object.prototype.hasOwnProperty.call(input, camel)) return !!input[camel];
  if (Object.prototype.hasOwnProperty.call(input, snake)) return !!input[snake];
  const metadata = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {};
  if (Object.prototype.hasOwnProperty.call(metadata, camel)) return !!metadata[camel];
  if (Object.prototype.hasOwnProperty.call(metadata, snake)) return !!metadata[snake];
  return null;
}

function modelSupportsImages(input = {}) {
  const explicit = _explicitBoolean(input, 'supportsImages', 'supports_images');
  if (explicit != null) return explicit;
  const family = modelProviderFamily(input);
  const model = _lower(input.resolvedModel || input.resolved_model || input.model || input.modelId || input.model_id || input.requestedModel || input.requested_model);
  if (family === 'anthropic') return /^claude-(3|4|opus|sonnet|haiku|fable|mythos)/.test(model) || model.includes('claude');
  if (family === 'openai') return /gpt-4|gpt-5|gpt-4o|o3|o4|vision|image|multimodal/.test(model);
  if (family === 'google') return true;
  if (family === 'moonshot') return /kimi|moonshot|vision|vl|image|multimodal/.test(model);
  if (family === 'zai') return /glm|vision|vl|image|multimodal/.test(model);
  if (family === 'ollama') return /vision|llava|bakllava|moondream|minicpm-v|gemma3/.test(model);
  return false;
}

function modelSupportsTools(input = {}) {
  const explicit = _explicitBoolean(input, 'supportsTools', 'supports_tools');
  if (explicit != null) return explicit;
  const family = modelProviderFamily(input);
  return ['anthropic', 'openai', 'deepseek', 'moonshot', 'zai', 'google'].includes(family);
}

function modelSupportsMcp(input = {}) {
  const explicit = _explicitBoolean(input, 'supportsMcp', 'supports_mcp');
  if (explicit != null) return explicit;
  const adapter = normalizeAdapter(input.adapter || input.agentType || input.agent_type || input.provider || '');
  return ['claude', 'codex', 'gemini', 'memda'].includes(adapter);
}

function buildRuntimeRouteDescriptor(input = {}) {
  const metadata = _metadata(input);
  const requestedModel = cleanString(input.requestedModel || input.requested_model || input.model || input.model_id || '', 200);
  const resolvedModel = cleanString(input.resolvedModel || input.resolved_model || requestedModel, 200);
  const provider = cleanString(input.provider || input.modelProvider || input.model_provider || modelProviderFamily({ ...input, resolvedModel }), 120);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const turnId = cleanString(input.turnId || input.turn_id || '', 200);
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, Date.now());
  const providerFamily = modelProviderFamily({ ...input, provider, resolvedModel });
  const connectionLayer = inferConnectionLayer({ ...input, provider, resolvedModel, metadata });
  const routeSource = cleanString(input.routeSource || input.route_source || 'unknown', 80);
  const routeId = cleanString(input.routeId || input.route_id || '', 220)
    || `route:${ctmSessionId || 'unknown'}:${turnId || 'session'}:${_hash([
      requestedModel,
      resolvedModel,
      provider,
      connectionLayer,
      routeSource,
      createdAtMs,
    ].join('\n'))}`;
  return {
    routeId,
    ctmSessionId,
    agentSessionId,
    turnId,
    requestedModel,
    resolvedModel,
    provider,
    providerFamily,
    connectionLayer,
    routeSource,
    supportsImages: modelSupportsImages({ ...input, provider, resolvedModel, metadata }),
    supportsTools: modelSupportsTools({ ...input, provider, resolvedModel, metadata }),
    supportsMcp: modelSupportsMcp({ ...input, provider, resolvedModel, metadata }),
    contextWindow: cleanNumber(metadata.contextWindow || input.contextWindow || input.context_window, 0),
    createdAtMs,
    metadata: {
      ...metadata,
      providerFamily,
      connectionLayer,
      routeSource,
    },
  };
}

function publicRuntimeRoute(snapshot) {
  if (!snapshot) return null;
  const metadata = snapshot.metadata && typeof snapshot.metadata === 'object' ? snapshot.metadata : {};
  return {
    route_id: snapshot.routeId || snapshot.route_id || '',
    ctm_session_id: snapshot.ctmSessionId || snapshot.ctm_session_id || '',
    agent_session_id: snapshot.agentSessionId || snapshot.agent_session_id || '',
    turn_id: snapshot.turnId || snapshot.turn_id || '',
    requested_model: snapshot.requestedModel || snapshot.requested_model || '',
    resolved_model: snapshot.resolvedModel || snapshot.resolved_model || '',
    provider: snapshot.provider || '',
    provider_family: metadata.providerFamily || modelProviderFamily(snapshot),
    connection_layer: snapshot.connectionLayer || snapshot.connection_layer || 'unknown',
    route_source: snapshot.routeSource || snapshot.route_source || 'unknown',
    supports_images: !!(snapshot.supportsImages ?? snapshot.supports_images),
    supports_tools: !!(snapshot.supportsTools ?? snapshot.supports_tools),
    supports_mcp: !!(snapshot.supportsMcp ?? snapshot.supports_mcp),
    context_window: Number(metadata.contextWindow || metadata.context_window || 0) || 0,
    created_at_ms: Number(snapshot.createdAtMs || snapshot.created_at_ms || 0) || 0,
    metadata,
  };
}

function recordRuntimeRouteResolved(db, input = {}) {
  if (!db || typeof db.upsertRuntimeRouteSnapshot !== 'function') return null;
  const descriptor = buildRuntimeRouteDescriptor(input);
  if (!descriptor.ctmSessionId) return null;
  const snapshot = callOwnerMutation(db, 'upsertRuntimeRouteSnapshot', [descriptor], 'runtime-route-snapshot');
  return chainOwnerMutation(snapshot, (storedSnapshot) => {
    if (!storedSnapshot || typeof db.appendRuntimeEvent !== 'function') {
      return { descriptor, snapshot: storedSnapshot, event: null };
    }
    const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
      eventId: input.eventId || input.event_id || `evt:route:${descriptor.routeId}`,
      idempotencyKey: input.idempotencyKey || input.idempotency_key || `runtime-route:${descriptor.routeId}`,
      ctmSessionId: descriptor.ctmSessionId,
      agentSessionId: descriptor.agentSessionId,
      turnId: descriptor.turnId,
      adapter: input.adapter || input.agentType || input.agent_type || descriptor.provider,
      type: 'model_route_resolved',
      payload: publicRuntimeRoute({ ...storedSnapshot, metadata: descriptor.metadata }),
      createdAtMs: descriptor.createdAtMs,
    }], 'runtime-route-event');
    return chainOwnerMutation(event, (storedEvent) => ({
      descriptor,
      snapshot: storedSnapshot,
      event: storedEvent,
    }), 'runtime-route-result');
  }, 'runtime-route');
}

function recordRuntimeRegistryStatus(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || 'system', 160);
  const component = cleanString(input.component || input.kind || 'runtime', 80);
  const name = cleanString(input.name || input.server || input.tool || input.skill || input.model || '', 200);
  const status = cleanString(input.status || 'unknown', 80);
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, Date.now());
  return dispatchOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: input.eventId || input.event_id || `evt:registry:${ctmSessionId}:${component}:${_hash(`${name}:${status}:${createdAtMs}`)}`,
    idempotencyKey: input.idempotencyKey || input.idempotency_key || `runtime-registry:${ctmSessionId}:${component}:${name}:${status}:${createdAtMs}`,
    ctmSessionId,
    agentSessionId: input.agentSessionId || input.agent_session_id || '',
    turnId: input.turnId || input.turn_id || '',
    adapter: input.adapter || input.provider || 'unknown',
    type: 'runtime_registry_status',
    payload: {
      component,
      name,
      status,
      message: cleanString(input.message || input.error || '', 1000),
      metadata: _metadata(input),
    },
    createdAtMs,
  }], 'runtime-registry-status');
}

function latestRegistryProjection(db, ctmSessionId, opts = {}) {
  const sessionId = cleanString(ctmSessionId, 160);
  if (!sessionId || !db) return null;
  const turnId = cleanString(opts.turnId || opts.turn_id || '', 200);
  const route = typeof db.getLatestRuntimeRouteSnapshot === 'function'
    ? db.getLatestRuntimeRouteSnapshot(sessionId, { turnId })
    : null;
  const events = typeof db.listRuntimeEvents === 'function'
    ? db.listRuntimeEvents(sessionId, { limit: 500 })
    : [];
  const registryStatuses = events
    .filter((event) => event.type === 'runtime_registry_status' || event.event_type === 'runtime_registry_status')
    .slice(-50)
    .map((event) => ({
      event_id: event.eventId || event.event_id || '',
      component: event.payload && event.payload.component || '',
      name: event.payload && event.payload.name || '',
      status: event.payload && event.payload.status || '',
      message: event.payload && event.payload.message || '',
      created_at_ms: Number(event.createdAtMs || event.created_at_ms || 0) || 0,
    }));
  return {
    ctm_session_id: sessionId,
    route: publicRuntimeRoute(route),
    registry_statuses: registryStatuses,
  };
}

module.exports = {
  modelProviderFamily,
  inferConnectionLayer,
  modelSupportsImages,
  modelSupportsTools,
  modelSupportsMcp,
  buildRuntimeRouteDescriptor,
  publicRuntimeRoute,
  recordRuntimeRouteResolved,
  recordRuntimeRegistryStatus,
  latestRegistryProjection,
};
