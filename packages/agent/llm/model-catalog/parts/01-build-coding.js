'use strict';
const S = require('../state');
const displayName = require('./02-display-name');
const manifestModels = require('./03-manifest-models');



function buildCodingModelCatalog({
  providerEntries = [],
  liveAvailability = null,
  includeUnavailable = true,
  includeVersioned = false,
  now = () => new Date(),
} = {}) {
  const generatedAt = now().toISOString();
  const liveModels = Array.isArray(liveAvailability?.models) ? liveAvailability.models : null;
  const liveProviderResults = new Map((liveAvailability?.providers || []).map(provider => [provider.id, provider]));

  const models = [];
  const providers = [];

  for (const entry of providerEntries || []) {
    const provider = displayName.normalizeProviderEntry(entry);
    if (!provider.id) continue;
    const liveProvider = liveProviderResults.get(provider.id);
    const providerStatus = liveProvider?.status || (liveModels ? 'not_listed' : 'manifest_fallback');
    const providerError = liveProvider?.error || null;

    const exactLiveModels = liveModels
      ? liveModels.filter(model => model.provider_id === provider.id || model.providerId === provider.id)
      : null;
    const sourceModels = exactLiveModels && exactLiveModels.length > 0
      ? exactLiveModels.map(model => manifestModels.normalizeCatalogModel(model, provider, {
        source: 'provider-api',
        available: model.available !== false,
        unavailableReason: model.unavailable_reason || model.unavailableReason || '',
        generatedAt,
      }))
      : manifestModels.manifestModelsForProvider(provider, { generatedAt });

    let codingCount = 0;
    for (const model of sourceModels) {
      if (!includeVersioned && manifestModels.isVersionedModel(model.modelId) && model.metadata.versioned !== false) {
        continue;
      }
      const capability = manifestModels.codingCatalogReason(model, provider);
      const available = model.available && capability.ok && providerStatus !== 'error' && providerStatus !== 'unavailable';
      const normalized = {
        ...model,
        available,
        purpose: manifestModels.mergePurposes(model.purpose, capability.ok ? ['coding'] : []),
        unavailableReason: available
          ? ''
          : (model.unavailableReason || providerError || (providerStatus !== 'available' ? providerStatus : '') || capability.reason),
        codingReason: capability.reason,
      };
      if (normalized.available) codingCount += 1;
      if (normalized.available || includeUnavailable) models.push(normalized);
    }

    providers.push({
      providerId: provider.id,
      providerType: provider.type,
      displayName: provider.displayName,
      source: exactLiveModels && exactLiveModels.length > 0 ? 'provider-api' : 'manifest',
      status: codingCount > 0 ? 'available' : providerStatus,
      codingCount,
      error: providerError,
    });
  }

  models.sort((a, b) => {
    const providerCmp = a.displayNameProvider.localeCompare(b.displayNameProvider);
    if (providerCmp) return providerCmp;
    return a.displayName.localeCompare(b.displayName, undefined, { numeric: true });
  });

  return {
    generatedAt,
    purpose: 'coding',
    models,
    providers,
  };
}
exports.buildCodingModelCatalog = buildCodingModelCatalog;
