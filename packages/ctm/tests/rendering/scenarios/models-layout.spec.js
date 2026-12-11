// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedRegistry, pagedRegistryResponse } = require('../helpers/paged-registry');
const { groupIdentityRoutes } = require('@memda/agent/lib/model-registry-public-row');
installRenderIsolation(test);

const modelProviderTypes = [
  'anthropic',
  'deepseek',
  'google',
  'moonshot',
  'ollama',
  'openai',
  'mlx',
  'custom-a',
  'custom-b',
];

function buildProviders() {
  return modelProviderTypes.map((type, index) => ({
    id: `provider-${index + 1}`,
    type,
    name: type,
    enabled: true,
    has_key: true,
    model: `${type}-model`,
    auth_method: 'api_key',
    is_default_instance: index === 0,
  }));
}

function buildModels(providers) {
  return providers.flatMap((provider, providerIndex) => {
    return Array.from({ length: 4 }, (_, modelIndex) => ({
      id: `${provider.type}-model-${modelIndex + 1}`,
      name: `${provider.type}-model-${modelIndex + 1}`,
      provider_id: provider.id,
      provider_type: provider.type,
      capabilities: ['chat', 'code', 'tools'],
      cost_per_1m_input: providerIndex + modelIndex + 0.25,
      cost_per_1m_output: providerIndex + modelIndex + 0.5,
    }));
  });
}

async function routeModelsCatalog(page, options = {}) {
  const providers = buildProviders();
  const ollamaProvider = providers.find((provider) => provider.type === 'ollama');
  if (ollamaProvider && typeof options.ollamaEnabled === 'boolean') {
    ollamaProvider.enabled = options.ollamaEnabled;
  }
  const models = buildModels(providers);
  const identityRows = models.map((model) => ({
    registry_id: model.id, provider_id: model.provider_id, provider_type: model.provider_type, provider_name: model.provider_type,
    model_id: model.id, identity_id: `${model.provider_type}/${model.id}`, maker: model.provider_type, family: model.provider_type,
    version: '', tier: '', display_name: model.name, kind: 'model', status: 'confirmed', confidence: 1,
    servable: ['anthropic'], circuit: 'closed', variant: '',
  }));
  await page.route('**/api/models/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body = {};
    if (path === '/api/models/overview') body = {
      source: 'live',
      providers,
      models,
      gateways: [],
      health: { providers: {} },
      tier_defaults: {},
      defaults: { defaults: [] },
      shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
    };
    // Provider cards are MAKER cards read from `makers[]` of the grouped identity feed;
    // a provider type with no maker row lands in "Other connections", so each type is its own maker
    // with a direct route.
    else if (path === '/api/models/identity') {
      const reqUrl = new URL(route.request().url());
      body = groupIdentityRoutes(identityRows, {
        maker: reqUrl.searchParams.get('maker'),
        family: reqUrl.searchParams.get('family'),
        identityId: reqUrl.searchParams.get('identity_id'),
      });
    }
    else if (path === '/api/models/providers') body = { providers };
    else if (path === '/api/models/registry') body = pagedRegistryResponse(route.request().url(), models).body;
    else if (path === '/api/models/gateways') body = { gateways: [] };
    else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
    else if (path === '/api/models/health') body = { providers: {} };
    else if (path === '/api/models/tier-defaults') body = {};
    else if (path === '/api/models/promotion-log') body = { log: [] };
    else if (path === '/api/models/training-reviews') body = { results: [], total: 0 };
    else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
    else if (path === '/api/models/local-runtime/toggle') {
      const requestBody = route.request().postDataJSON();
      if (options.localRuntime) options.localRuntime.enabled = !!requestBody.enabled;
      if (typeof options.onToggle === 'function') options.onToggle(requestBody);
      if (options.toggleGate) await options.toggleGate;
      body = { ok: true, enabled: !!requestBody.enabled, freedBytes: 0 };
    }
    else if (path === '/api/models/local-runtime') {
      if (options.abortLocalRuntime) return route.abort('failed');
      if (options.localRuntimeGate) await options.localRuntimeGate;
      body = options.localRuntime || { available: true, enabled: true, loaded: [], residentBytes: 0 };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

test.describe('Models page layout', () => {
  test('keeps the scroll container full-width while the catalog content remains centered', async ({ page }) => {
    await page.setViewportSize({ width: 2048, height: 900 });
    await routeModelsCatalog(page);

    await openCTM(page, { hash: 'models' });

    await expect(page.locator('#models-panel.active .models-panel-scroll')).toBeVisible();
    await expect(page.locator('#models-header')).toContainText('AI Providers');

    const metrics = await page.evaluate(() => {
      const panel = document.getElementById('models-panel');
      const scroll = document.querySelector('#models-panel .models-panel-scroll');
      const content = document.querySelector('#models-panel .models-panel-content');
      if (!panel || !scroll || !content) throw new Error('models layout elements missing');
      const panelRect = panel.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const contentRect = content.getBoundingClientRect();
      return {
        overflowY: getComputedStyle(scroll).overflowY,
        panelRight: panelRect.right,
        scrollRight: scrollRect.right,
        scrollWidth: scrollRect.width,
        contentRight: contentRect.right,
        contentWidth: contentRect.width,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
      };
    });

    expect(metrics.overflowY).toBe('auto');
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    expect(Math.abs(metrics.scrollRight - metrics.panelRight)).toBeLessThanOrEqual(1);
    expect(metrics.contentWidth).toBeLessThanOrEqual(1201);
    expect(metrics.scrollRight - metrics.contentRight).toBeGreaterThan(100);
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.contentWidth);
  });

  test('offers Enable when Ollama is disabled and unreachable', async ({ page }) => {
    const toggles = [];
    const localRuntime = { available: false, enabled: false, loaded: [], residentBytes: 0 };
    await routeModelsCatalog(page, {
      ollamaEnabled: false,
      localRuntime,
      onToggle: (body) => toggles.push(body),
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    await expect(panel.locator('[data-local-runtime-detail]')).toHaveText('Disabled');
    await expect(panel.locator('[data-local-runtime-toggle]')).toHaveText('Enable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toBeEnabled();

    await panel.locator('[data-local-runtime-toggle]').click();
    await expect.poll(() => toggles).toEqual([{ enabled: true }]);
  });

  test('keeps Stop for a reachable enabled Ollama runtime', async ({ page }) => {
    await routeModelsCatalog(page, {
      localRuntime: { available: true, enabled: true, loaded: [], residentBytes: 0 },
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    await expect(panel.locator('[data-local-runtime-detail]')).toHaveText('Enabled · no model loaded');
    await expect(panel.locator('[data-local-runtime-toggle]')).toHaveText('Stop');
    await expect(panel.locator('[data-local-runtime-toggle]')).toBeEnabled();
  });

  test('offers Disable when Ollama is enabled but unreachable', async ({ page }) => {
    await routeModelsCatalog(page, {
      localRuntime: { available: false, enabled: true, loaded: [], residentBytes: 0 },
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    await expect(panel.locator('[data-local-runtime-detail]')).toContainText('start ollama serve');
    await expect(panel.locator('[data-local-runtime-toggle]')).toHaveText('Disable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toBeEnabled();
  });

  test('keeps Enable available and separately offers Retry when Ollama status fails', async ({ page }) => {
    const toggles = [];
    await routeModelsCatalog(page, {
      abortLocalRuntime: true,
      ollamaEnabled: false,
      onToggle: (body) => toggles.push(body),
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    await expect(panel.locator('[data-local-runtime-detail]')).toHaveText('Status unavailable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toHaveText('Enable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toBeEnabled();
    await expect(panel.locator('[data-local-runtime-retry]')).toHaveText('Retry');
    await expect(panel.locator('[data-local-runtime-retry]')).toBeEnabled();

    await panel.locator('[data-local-runtime-toggle]').click();
    await expect.poll(() => toggles).toEqual([{ enabled: true }]);
  });

  test('keeps Disable available when an enabled Ollama provider status fails', async ({ page }) => {
    await routeModelsCatalog(page, {
      abortLocalRuntime: true,
      ollamaEnabled: true,
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    await expect(panel.locator('[data-local-runtime-detail]')).toHaveText('Status unavailable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toHaveText('Disable');
    await expect(panel.locator('[data-local-runtime-toggle]')).toBeEnabled();
    await expect(panel.locator('[data-local-runtime-retry]')).toBeVisible();
  });

  test('keeps an in-flight toggle authoritative over a late runtime status response', async ({ page }) => {
    let releaseStatus;
    let releaseToggle;
    const localRuntimeGate = new Promise((resolve) => { releaseStatus = resolve; });
    const toggleGate = new Promise((resolve) => { releaseToggle = resolve; });
    const toggles = [];
    await routeModelsCatalog(page, {
      ollamaEnabled: false,
      localRuntime: { available: false, enabled: false, loaded: [], residentBytes: 0 },
      localRuntimeGate,
      toggleGate,
      onToggle: (body) => toggles.push(body),
    });

    await openCTM(page, { hash: 'models' });

    const panel = page.locator('[data-model-provider-card][data-provider-type="ollama"] [data-local-runtime]');
    const toggle = panel.locator('[data-local-runtime-toggle]');
    await expect(toggle).toHaveText('Enable');
    await toggle.click();
    await expect(toggle).toHaveText('Enabling…');
    await expect(toggle).toBeDisabled();

    releaseStatus();
    await expect(panel.locator('[data-local-runtime-detail]')).toContainText('not reachable');
    await expect(toggle).toHaveText('Enabling…');
    await expect(toggle).toBeDisabled();

    releaseToggle();
    await expect.poll(() => toggles).toEqual([{ enabled: true }]);
  });
});
