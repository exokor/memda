'use strict';
const S = require('../state');



function manifestModelsForProvider(provider, { generatedAt } = {}) {
  const manifest = provider.manifest || {};
  const declared = Array.isArray(manifest.models) ? manifest.models : [];
  const fallback = declared.length > 0
    ? declared
    : (manifest.defaultModel ? [{ id: manifest.defaultModel, name: manifest.defaultModel, capabilities: manifest.capabilities }] : []);
  return fallback.map(model => normalizeCatalogModel(model, provider, {
    source: 'manifest',
    available: true,
    generatedAt,
  }));
}

function normalizeCatalogModel(model = {}, provider = {}, {
  source = 'manifest',
  available = true,
  unavailableReason = '',
  generatedAt = new Date().toISOString(),
} = {}) {
  const modelId = model.modelId || model.model_id || model.id || model.name || '';
  const capabilities = S.normalizeCapabilities(model.capabilities || model.capability || provider.manifest?.capabilities, provider.type);
  return {
    providerId: model.providerId || model.provider_id || provider.id,
    providerType: model.providerType || model.provider_type || provider.type,
    modelId,
    displayName: model.displayName || model.display_name || model.name || modelId,
    displayNameProvider: provider.displayName || provider.id,
    purpose: mergePurposes(model.purpose || model.taskTypes || model.task_types, []),
    supportsTools: model.supportsTools ?? model.supports_tools ?? capabilities.includes('tools'),
    supportsStreaming: model.supportsStreaming ?? model.supports_streaming ?? capabilities.includes('streaming'),
    supportsJson: model.supportsJson ?? model.supports_json ?? capabilities.includes('json'),
    contextWindow: model.contextWindow || model.context_window || model.max_context_tokens || model.maxContextTokens || null,
    pricing: model.pricing || null,
    capabilities,
    source,
    available: Boolean(available),
    unavailableReason,
    lastCheckedAt: model.lastCheckedAt || model.last_seen_at || generatedAt,
    metadata: {
      versioned: model.versioned,
      size: model.size || null,
    },
  };
}

function codingCatalogReason(model = {}, provider = {}) {
  const reason = S.codingCapabilityReason({
    id: model.modelId,
    name: model.displayName,
    capabilities: {
      chat: true,
      tools: model.supportsTools,
      streaming: model.supportsStreaming,
      ...(model.capabilities || []).reduce((acc, cap) => {
        acc[cap] = true;
        return acc;
      }, {}),
    },
  }, provider.type);
  if (!reason.ok) return reason;
  if (!model.supportsTools) return { ok: false, reason: 'missing tool-call capability' };
  return { ok: true, reason: 'chat+tools' };
}

function mergePurposes(...values) {
  const out = new Set();
  for (const value of values) {
    const list = Array.isArray(value) ? value : (value ? [value] : []);
    for (const item of list) {
      if (item) out.add(String(item).toLowerCase());
    }
  }
  return [...out].sort();
}

function isVersionedModel(modelId = '') {
  return /(?:^|[-_@])20\d{6}(?:$|[-_])/.test(String(modelId));
}

// The single funnel for turning a (possibly alias-suffixed) registry
// model_id into the literal string sent on the wire to a provider. Reuses
// stripSessionModelAlias — do not add a second parser. The optional
// `@slug/` catalog prefix is preserved byte-for-byte (Portkey catalog
// routing needs it); only the trailing alias suffix on the model name
// itself (e.g. `@default`, `@latest`) is stripped.
function wireModelId(modelId = '') {
  const id = String(modelId || '').trim();
  const m = /^(@[^/]+\/)?(.*)$/.exec(id);
  return (m[1] || '') + S.stripSessionModelAlias(m[2]);
}
exports.manifestModelsForProvider = manifestModelsForProvider;
exports.normalizeCatalogModel = normalizeCatalogModel;
exports.codingCatalogReason = codingCatalogReason;
exports.mergePurposes = mergePurposes;
exports.isVersionedModel = isVersionedModel;
exports.wireModelId = wireModelId;
