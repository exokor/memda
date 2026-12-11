'use strict';

const llmClient = require('../llm/client');
const { getServiceAlerts } = require('../lib/service-alert-store');
const { buildServiceHealth } = require('../lib/service-health');
const { getProviderHealthStatus } = require('../llm/provider-health-state');
const { getFallbackRoutes } = require('../llm/routing-policy');

function projectRuntimeStatus({ brain, configuredProvider, configuredModel, authMethods = {}, env = process.env }, deps = {}) {
  const resolveCompatibleModel = deps.resolveCompatibleModel || llmClient.resolveCompatibleModel;
  const readAlerts = deps.getServiceAlerts || getServiceAlerts;
  const readProviderHealth = deps.getProviderHealthStatus || getProviderHealthStatus;
  const buildHealth = deps.buildServiceHealth || buildServiceHealth;
  const readFallbackRoutes = deps.getFallbackRoutes || getFallbackRoutes;
  const configured = configuredProvider || 'anthropic';
  const model = configuredModel || '';
  const authMethod = authMethods[configured] || env.MEMDA_AUTH_METHOD || '';
  const provider = configured === 'openai' && authMethod === 'codex_cli'
    ? 'codex-cli'
    : (configured === 'anthropic' && authMethod === 'claude_cli' ? 'claude-cli' : configured);
  const compatibleModel = resolveCompatibleModel(model, provider);
  const alerts = readAlerts(brain);
  return {
    runtime_provider_model: { provider, model: compatibleModel },
    service_status: {
      alerts,
      summary: buildHealth(alerts, {
        activeProvider: provider,
        activeModel: compatibleModel,
        providerStatus: readProviderHealth(provider, compatibleModel, { brain }),
      }),
    },
    fallback_routes: readFallbackRoutes({ brain }).map((route) => ({
      id: route.id,
      runtime_type: route.runtime_type || route.provider_type || null,
    })),
  };
}

module.exports = { projectRuntimeStatus };
