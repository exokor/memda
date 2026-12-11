'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the /api/memda/setup/* route family:
// embeddings setup view/policy/switch/delete, config, provider save/
// delete, default-provider, and task-default. Deps threaded as parameters,
// same pattern as http/knowledge-api.js — no circular require back onto
// api-memda.js. No route here reads MEMDA_MODEL/MEMDA_PROVIDER: the kv chat
// default is the only source (model-roles.seedChatDefaultFromEnv seeds it once).
const { jsonResponse, readBody } = require('./api-utils');
const { validateCaCertPemField } = require('./model-provider-ca');
const { paidRouteAckApplies, paidRouteAckBody } = require('../llm/background-model-pin');

/**
 * The refusal body for a stored-key save that tries to move the key to another endpoint (brain/
 * models.js `_assertStoredKeyEndpointBound`): the caller needs a machine-readable code, not just a
 * sentence. `code` may be dropped when the write crossed the brain-owner worker boundary, so the
 * message prefix is checked too. Returns null for every other error (caller keeps `e.message`).
 */
function keyReentryRefusalBody(error) {
  const message = String(error?.message || error || '');
  if (error?.code !== 'key_reentry_required' && !message.startsWith('key_reentry_required')) return null;
  return { ok: false, error: 'key_reentry_required', hint: message };
}

function handleSetupApi(req, res, url, deps) {
  const {
    apiRead,
    brain,
    ensureBrainInit,
    setFallbackPrimaryAfterDefaultChange,
    resetDefaultClientQuiet,
    sanitizeModelRegistryId,
    sanitizeSetupModel,
    sanitizeSetupProviderType,
    sanitizeTaskType,
    SETUP_PROVIDER_NAMES,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/setup/embeddings
  if (p === '/api/memda/setup/embeddings' && m === 'GET') {
    (async () => {
    try {
      const embeddingsModule = require('../embeddings');
      if (!brain || !ensureBrainInit()) return jsonResponse(res, { providers: [], stats: {}, totalMemories: 0, error: 'Brain module not available' }, 503), true;
      const auto = (await embeddingsModule.autoSelectProvider?.('setup_view')) || null;
      const providers = embeddingsModule.getProviderStatus();
      const stats = embeddingsModule.getAllEmbeddingStats();
      const readStats = await apiRead('embeddingSetupStats', { models: providers.map(provider => provider.model) });
      const totalMemories = readStats.totalMemories;
      for (const provider of providers) {
        const count = readStats.byModel?.[provider.model]?.total || 0;
        provider.embeddingCount = count;
        provider.sizeBytes = count * provider.dimensions * (provider.bytesPerDim || 4);
      }
      let backfillProgress = null;
      const activeProvider = providers.find((provider) => provider.isActive);
      if (activeProvider) {
        const embeddedCount = readStats.byModel?.[activeProvider.model]?.memory || 0;
        const recentRate = (readStats.byModel?.[activeProvider.model]?.recent || 0) / 10;
        const remaining = Math.max(0, totalMemories - embeddedCount);
        backfillProgress = {
          embedded: embeddedCount,
          total: totalMemories,
          remaining,
          ratePerMin: Math.round(recentRate),
          etaMinutes: recentRate > 0 ? Math.ceil(remaining / recentRate) : null,
        };
      }
      const setup = embeddingsModule.getEmbeddingSetupState?.() || {};
      // Why the last embed slice did not run (no_model / provider_backoff / …),
      // or null when it embedded — so a silently idle producer is visible here.
      const last_skip = require('../embeddings/readiness').readLastEmbedSkip();
      // Is this box reading the content-addressed store, has the
      // owner armed the legacy retirement, and what does the coverage comparison look like?
      let cas = null;
      try { cas = require('../embeddings/cas-cutover').status(); } catch { cas = null; /* expected: a brain with no embeddings/cutover wiring reports no cas block rather than failing the whole setup view */ }
      jsonResponse(res, { providers, stats, totalMemories, backfillProgress, setup, auto, last_skip, cas });
      try { embeddingsModule.trackEmbeddingSetupView?.(); } catch { /* expected: trackEmbeddingSetupView telemetry stamp after the response was sent — the telemetry module refuses when disabled; the response already carried the setup state */ }
    } catch (e) {
      jsonResponse(res, { providers: [], stats: {}, totalMemories: 0, error: e.message });
    }
    })();
    return true;
  }

  if (p === '/api/memda/setup/embeddings/policy' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const embeddingsModule = require('../embeddings');
        const result = await embeddingsModule.setEmbeddingPolicy(body.policy);
        jsonResponse(res, result, result.ok ? 200 : 400);
      } catch (e) {
        jsonResponse(res, { ok: false, message: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, message: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/setup/embeddings/switch' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const embeddingsModule = require('../embeddings');
        const result = await embeddingsModule.switchProvider(body.model);
        jsonResponse(res, result, result.ok ? 200 : 400);
      } catch (e) {
        jsonResponse(res, { ok: false, message: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, message: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/setup/embeddings/delete' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        const embeddingsModule = require('../embeddings');
        const result = await embeddingsModule.deleteEmbeddingsForModel(body.model);
        jsonResponse(res, { ok: true, ...result });
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/setup/config' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        if (!brain || !ensureBrainInit()) return jsonResponse(res, { ok: false, error: 'Brain module not available' }, 503);
        const provider = body.provider || '';
        const model = body.model || '';
        const ownerName = body.ownerName || '';
        const providerConfig = body.providerConfig || null;

        if (provider) {
          await writeBrain('setDefaultProviderSelection', [{ type: provider, requestedModel: model, targetModel: model }]);
        } else if (model) {
          await writeBrain('setKv', ['memda_model', model]);
        }
        if (ownerName) await writeBrain('setKv', ['memda_owner_name', ownerName]);

        if (provider && providerConfig) {
          await writeBrain('saveSetupProvider', [{
              id: providerConfig.id || `${provider}-default`,
              name: providerConfig.name || SETUP_PROVIDER_NAMES[provider] || provider,
              type: provider,
              baseUrl: providerConfig.baseUrl || null,
              apiKeyEncrypted: providerConfig.apiKeyEncrypted || null,
              customHeaders: providerConfig.customHeaders || null,
              enabled: true,
              model,
              setDefault: false,
            }]);
        }

        resetDefaultClientQuiet();

        jsonResponse(res, { ok: true });
      } catch (e) {
        jsonResponse(res, keyReentryRefusalBody(e) || { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/setup/provider' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        if (!brain || !ensureBrainInit()) return jsonResponse(res, { ok: false, error: 'Brain module not available' }, 503);
        const type = sanitizeSetupProviderType(body.type);
        if (!type) return jsonResponse(res, { ok: false, error: 'Invalid provider type' }, 400);
        const model = sanitizeSetupModel(body.model);
        const hasBaseUrl = Object.prototype.hasOwnProperty.call(body, 'base_url')
          || Object.prototype.hasOwnProperty.call(body, 'baseUrl');
        const hasCustomHeaders = Object.prototype.hasOwnProperty.call(body, 'custom_headers')
          || Object.prototype.hasOwnProperty.call(body, 'customHeaders');
        // Only a non-blank caCert string
        // overrides the stored PEM; omitted/blank means "keep existing"
        // (saveSetupProvider's preserveExistingCaCert default).
        const caCert = validateCaCertPemField(body.caCert);
        if (!caCert.ok) return jsonResponse(res, { ok: false, error: caCert.error }, 400);
        // Accept either
        // wire naming, mirroring caCert above. undefined (omitted) means
        // "keep the stored value" — saveSetupProvider's preserve-on-blank
        // defaults handle that.
        const maxOutputTokens = body.max_output_tokens ?? body.maxOutputTokens;
        const reasoningField = body.reasoning_field ?? body.reasoningField;
        const reasoningEffortDefault = body.reasoning_effort_default ?? body.reasoningEffortDefault;
        const result = await writeBrain('saveSetupProvider', [{
          id: body.id || `${type}-default`,
          name: body.name || SETUP_PROVIDER_NAMES[type] || type,
          type,
          baseUrl: hasBaseUrl ? (body.base_url || body.baseUrl || null) : undefined,
          apiKeyEncrypted: typeof body.api_key === 'string' ? body.api_key.replace(/[\r\n\s]/g, '').slice(0, 200) : (body.apiKeyEncrypted || null),
          customHeaders: hasCustomHeaders ? (body.custom_headers || body.customHeaders || null) : undefined,
          enabled: body.enabled !== false,
          model,
          setDefault: Boolean(body.set_default),
          authMethod: body.auth_method || null,
          preserveExistingCustomHeaders: false,
          caCertPem: caCert.value,
          maxOutputTokens,
          reasoningField,
          reasoningEffortDefault,
        }]);
        if (body.set_default || result.synced_default_model) {
          await setFallbackPrimaryAfterDefaultChange({ providerId: result.provider_id, providerType: type }, 'setup_provider_default_changed');
        }
        resetDefaultClientQuiet();
        jsonResponse(res, { ok: true, authority: 'memda', ...result, ...(caCert.inspection ? { ca_cert: caCert.inspection } : {}) });
      } catch (e) {
        jsonResponse(res, keyReentryRefusalBody(e) || { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  if (p === '/api/memda/setup/default-provider' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        if (!brain || !ensureBrainInit()) return jsonResponse(res, { ok: false, error: 'Brain module not available' }, 503);
        const type = sanitizeSetupProviderType(body.type);
        if (!type) return jsonResponse(res, { ok: false, error: 'Invalid provider type' }, 400);
        const requestedModel = sanitizeSetupModel(body.requested_model ?? body.requestedModel ?? body.model);
        const targetModel = sanitizeSetupModel(body.target_model ?? body.targetModel ?? body.model);
        const result = await writeBrain('setDefaultProviderSelection', [{ type, requestedModel, targetModel }]);
        await setFallbackPrimaryAfterDefaultChange({ providerType: type }, 'default_provider_changed');
        resetDefaultClientQuiet();
        jsonResponse(res, { ok: true, authority: 'memda', ...result });
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  const setupProviderDelete = p.match(/^\/api\/memda\/setup\/provider\/([a-z0-9_-]+)$/);
  if (setupProviderDelete && m === 'DELETE') {
    (async () => {
    try {
      if (!brain || !ensureBrainInit()) return jsonResponse(res, { ok: false, error: 'Brain module not available' }, 503), true;
      const type = sanitizeSetupProviderType(setupProviderDelete[1]);
      if (!type) return jsonResponse(res, { ok: false, error: 'Invalid provider type' }, 400), true;
      const result = await writeBrain('disableModelProviderByType', [type]);
      resetDefaultClientQuiet();
      jsonResponse(res, { ok: true, authority: 'memda', ...result });
    } catch (e) {
      jsonResponse(res, { ok: false, error: e.message }, 400);
    }
    })();
    return true;
  }

  if (p === '/api/memda/setup/task-default' && m === 'POST') {
    readBody(req).then(async (body) => {
      try {
        if (!brain || !ensureBrainInit()) return jsonResponse(res, { ok: false, error: 'Brain module not available' }, 503);
        const taskType = sanitizeTaskType(body.task_type);
        if (!taskType) return jsonResponse(res, { ok: false, error: 'task_type required (alphanumeric/underscore/hyphen)' }, 400);
        const modelRegistryId = sanitizeModelRegistryId(body.model_registry_id);
        const strategy = typeof body.strategy === 'string' && /^(single|quorum)$/.test(body.strategy) ? body.strategy : 'single';
        const quorumSize = Number.isInteger(body.quorum_size) && body.quorum_size > 0 && body.quorum_size <= 10 ? body.quorum_size : 1;
        const ack = { taskType, modelRegistryId, acknowledgePaid: body.acknowledge_paid };
        const ackGate = paidRouteAckApplies(ack) ? paidRouteAckBody(await apiRead('modelDefaultAckInputs', { modelRegistryId })) : null;
        if (ackGate) return jsonResponse(res, { ok: false, ...ackGate }, 409);
        const result = await writeBrain('setTaskModelDefault', [{ taskType, modelRegistryId, strategy, quorumSize }]);
        jsonResponse(res, { ok: true, authority: 'memda', ...result });
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }).catch((e) => jsonResponse(res, { ok: false, error: e.message }, 400));
    return true;
  }

  return false;
}

module.exports = { handleSetupApi };
