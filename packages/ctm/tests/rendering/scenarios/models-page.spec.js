'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { pagedRegistryResponse, pagedCodingCatalogResponse, fulfillPagedRegistry } = require('../helpers/paged-registry');
const { groupIdentityRoutes } = require('@memda/agent/lib/model-registry-public-row');
installRenderIsolation(test);

// Event-bound paint barrier: the browser has painted the frame the preceding action produced --
// two animation frames, the wave's existing idiom (tests/rendering/helpers/terminal-helpers.js:71).
// It stands in for the fixed settle sleeps this file used to take after a UI action.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Record the /api/models/* fetches the CLIENT itself issues, inside the page. A route-interception
// counter is written by the test process only after a browser -> driver -> test round trip, so
// asserting "the client asked for nothing" immediately after a tab click races it; that latency is
// what the sleeps this replaced were covering. The page-side log is written synchronously at the
// fetch call, so reading it after the action is a deterministic check of the same claim.
async function installModelsFetchSpy(page) {
  await page.addInitScript(() => {
    window.__modelsFetchUrls = [];
    const originalFetch = window.fetch;
    window.fetch = function patchedModelsFetch(input, init) {
      try {
        const url = String((input && input.url) || input || '');
        if (url.includes('/api/models/')) window.__modelsFetchUrls.push(url);
      } catch (_) { /* expected: an opaque request input must not break the page */ }
      return originalFetch.call(this, input, init);
    };
  });
}

const modelsFetchUrls = (page) => page.evaluate(() => window.__modelsFetchUrls || []);

// The provider area is one card per model MAKER, read from makers[] of
// GET /api/models/identity?projection=grouped. This answers that feed from the same model rows a spec feeds the
// registry, through the real server builder, so a mocked page shows the maker cards the product renders. Register it
// after any `**/api/models/**` catch-all (the later route wins). A gateway-hosted row carries source 'portkey'.
async function stubMakerFeed(page, providers, models, { policyByMaker = {}, makerNames = {} } = {}) {
  const typeOf = new Map((providers || []).map((p) => [p.id, p.type]));
  const rows = (models || []).map((m) => {
    const type = m.provider_type || typeOf.get(m.provider_id) || 'unknown';
    const gateway = m.source === 'portkey' || m.source === 'portkey_catalog';
    return {
      registry_id: m.id, provider_id: m.provider_id, provider_type: type, provider_name: m.provider_name || type,
      source: gateway ? 'portkey' : 'direct', model_id: m.model_id, identity_id: `${type}/${m.model_id}`, maker: type, family: type,
      version: '', tier: '', display_name: m.display_name || m.model_id, kind: 'model', status: 'confirmed', confidence: 1,
      servable: ['anthropic'], circuit: 'closed', variant: '',
    };
  });
  const makerDisplay = {};
  rows.forEach((r) => { if (r.source !== 'portkey' && !makerDisplay[r.maker]) makerDisplay[r.maker] = r.provider_name; });
  Object.assign(makerDisplay, makerNames);
  await page.route('**/api/models/identity?*', (route) => {
    const reqUrl = new URL(route.request().url());
    const body = groupIdentityRoutes(rows, {
      maker: reqUrl.searchParams.get('maker'), family: reqUrl.searchParams.get('family'),
      identityId: reqUrl.searchParams.get('identity_id'), policyByMaker, makerDisplay,
    });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
}

test.describe('Models page', () => {
  test('provider routing banner clears task-specific fallback overrides', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.removeItem('ctm.routingNoticeDismissed'); } catch (_) {}
    });
    let cleared = false;
    const taskDefaultPosts = [];

    await page.route('**/api/models/health**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(cleared ? { providers: {} } : {
          providers: {},
          routingNotice: {
            kind: 'fallback',
            severity: 'warning',
            scope: 'task_override',
            task_types: ['chat'],
            from: { id: 'deepseek-default', type: 'deepseek', label: 'DeepSeek' },
            to: { id: 'ollama-default', type: 'ollama', label: 'Ollama' },
            message: 'Chat task override provider "DeepSeek" is unreachable — answering via "Ollama" until it recovers.',
            detail: '400 status code (no body)',
          },
        }),
      });
    });

    await page.route('**/api/models/defaults**', async (route) => {
      if (route.request().method() !== 'PUT') { await route.fallback(); return; }
      taskDefaultPosts.push(route.request().postDataJSON());
      cleared = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ task_type: 'chat', model_registry_id: null }),
      });
    });

    await openCTM(page);

    const banner = page.locator('#provider-routing-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Chat task override provider "DeepSeek"');
    await expect(banner).toContainText('400 status code');
    const action = page.locator('#provider-routing-banner-action');
    await expect(action).toHaveText('Use CTM default for Chat');

    await action.click();
    await expect.poll(() => taskDefaultPosts).toEqual([
      { taskType: 'chat', modelRegistryId: null, strategy: 'single', quorumSize: 1 },
    ]);
    await expect(banner).toBeHidden();
  });

  test('loads the catalog from the Memda model API after provider setup', async ({ page }) => {
    const save = await page.request.post(`${getBaseURL()}/api/setup/save-provider`, {
      data: {
        type: 'deepseek',
        model: 'deepseek-local-read-fixture',
        enabled: true,
      },
    });
    expect(save.ok()).toBeTruthy();

    let providersPayload = null;
    await expect.poll(async () => {
      const providersResponse = await page.request.get(`${getBaseURL()}/api/models/providers`);
      if (!providersResponse.ok()) return false;
      providersPayload = await providersResponse.json();
      return Array.isArray(providersPayload.providers)
        && providersPayload.providers.some((provider) => provider.type === 'deepseek');
    }, { intervals: [200, 500, 1000] }).toBeTruthy();

    await stubMakerFeed(page, [], [{
      id: 'deepseek-default:deepseek-local-read-fixture', provider_id: 'deepseek-default', provider_type: 'deepseek',
      provider_name: 'DeepSeek', model_id: 'deepseek-local-read-fixture', display_name: 'deepseek-local-read-fixture',
    }]);
    await openCTM(page);
    // bare `/` 302s to /index.html#setup while needsSetup() is true (lib/api/static.js:39), which replaces the hash; enter via /index.html.
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-header')).toContainText('AI Providers');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('models across');
    await expect(page.locator('#models-providers-grid')).toContainText('DeepSeek');
    await expect(page.locator('#models-providers-grid')).not.toContainText('Memda model catalog is not reachable yet');
  });

  test('does not turn transient Memda model API failures into an empty catalog', async ({ page }) => {
    const providers = [{
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      auth_method: 'api_key',
      enabled: 1,
      has_key: true,
      is_default_instance: true,
      model_count: 1,
    }];
    const models = [
      {
        id: 'openai-default:gpt-test',
        provider_id: 'openai-default',
        model_id: 'gpt-test',
        display_name: 'GPT Test',
        capabilities: ['chat', 'code'],
        cost_per_1m_input: 1,
        cost_per_1m_output: 2,
      },
      {
        id: 'openai-default:gpt-fast',
        provider_id: 'openai-default',
        model_id: 'gpt-fast',
        display_name: 'GPT Fast',
        capabilities: ['chat'],
        cost_per_1m_input: 0.5,
        cost_per_1m_output: 1,
      },
    ];
    let liveRefreshRequests = 0;
    await installModelsFetchSpy(page);

    await page.route('**/api/models/overview**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('live') === '1') {
        liveRefreshRequests += 1;
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Memda unavailable: connect ECONNREFUSED 127.0.0.1:3457' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'cache',
          stale: true,
          refreshing: true,
          cache: { cached_at: '2026-05-23T12:00:00.000Z', age_ms: 1200 },
          memda: { reachable: false, error: 'connect ECONNREFUSED 127.0.0.1:3457' },
          providers,
          models,
          gateways: [],
          health: { providers: {} },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        }),
      });
    });

    await page.route('**/api/models/registry**', async (route) => {
      await fulfillPagedRegistry(route, models);
    });
    await page.route('**/api/models/gateways**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ gateways: [] }),
      });
    });

    await page.route('**/api/models/scorecard**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ scorecard: [], benchmarks: [], benchmarkCoverage: null }),
      });
    });
    await page.route('**/api/models/health**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {} }) });
    });
    await page.route('**/api/models/tier-defaults**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ defaults: [] }) });
    });
    await page.route('**/api/models/promotion-log**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ log: [] }) });
    });
    await page.route('**/api/models/training-reviews**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [], total: 0 }) });
    });
    await page.route('**/api/models/shadow-config**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ shadow: { enabled: false, models: [] }, counts: {} }),
      });
    });

    await stubMakerFeed(page, providers, models);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-header')).toContainText('Showing last known AI provider catalog');
    await expect(page.locator('#models-providers-grid')).not.toContainText('Memda model catalog is not reachable yet');
    await expect(page.locator('#models-header')).not.toContainText('0 models across 0 AI providers');
    await expect(page.locator('#models-providers-grid')).not.toContainText('No AI providers configured');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('2 models across 1 AI provider');
    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    await expect(page.locator('#models-providers-grid')).toContainText('2 models');
    await waitForPaint(page);
    // Absent live refresh, read from the page's own fetch log (see installModelsFetchSpy): the
    // cached render above has completed, so a live overview request issued by it would be here.
    expect((await modelsFetchUrls(page)).filter((u) => u.includes('/api/models/overview') && u.includes('live=1'))).toEqual([]);
    expect(liveRefreshRequests).toBe(0);
  });

  test('times out stalled model overview requests instead of leaving the page loading forever', async ({ page }) => {
    await page.addInitScript(() => {
      window.__CTM_MODELS_FETCH_TIMEOUT_MS = 80;
    });
    // Hold the route open until the test has observed the client's own 80ms fetch-timeout budget
    // paint the "timed out" state (asserted below), then let the aborted request settle: an
    // explicit deferred, not a mock-side deadline. The client's abort is what has to produce the
    // state -- a mock that gives up on its own would prove nothing about the timeout being
    // client-driven, and a mock-side deadline used as "maybe" would also hide its absence.
    let releaseStalledOverview = () => {};
    const stalledOverviewReleased = new Promise((resolve) => { releaseStalledOverview = resolve; });
    await page.route('**/api/models/overview**', async (route) => {
      await stalledOverviewReleased;
      try {
        await route.abort('timedout');
      } catch (_) {}
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-providers-grid')).toContainText('Memda model catalog is not reachable yet');
    await expect(page.locator('#models-providers-grid')).toContainText('timed out');
    releaseStalledOverview();
  });

  test('renders provider controls before heavy model catalog data finishes loading', async ({ page }) => {
    const providers = [{
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      auth_method: 'api_key',
      enabled: 1,
      has_key: true,
      is_default_instance: true,
      model_count: 1,
    }];
    const models = [{
      id: 'openai-default:gpt-fast',
      provider_id: 'openai-default',
      provider_name: 'OpenAI',
      provider_type: 'openai',
      model_id: 'gpt-fast',
      display_name: 'GPT Fast',
      capabilities: ['chat'],
      cost_per_1m_input: 1,
      cost_per_1m_output: 2,
    }];
    let releaseRegistry;
    let releaseScorecard;
    let registryRequested = false;
    const registryGate = new Promise((resolve) => { releaseRegistry = resolve; });
    const scorecardGate = new Promise((resolve) => { releaseScorecard = resolve; });

    await page.route('**/api/models/overview**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live',
          providers,
          models: [],
          gateways: [],
          health: { providers: {} },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        }),
      });
    });
    await page.route('**/api/models/registry**', async (route) => {
      registryRequested = true;
      await registryGate;
      await fulfillPagedRegistry(route, models);
    });
    await page.route('**/api/models/scorecard**', async (route) => {
      await scorecardGate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ scorecard: [], benchmarks: [], benchmarkCoverage: null }) });
    });
    await page.route('**/api/models/gateways**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ gateways: [] }) });
    });
    await page.route('**/api/models/health**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {} }) });
    });
    await page.route('**/api/models/tier-defaults**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });
    await page.route('**/api/models/promotion-log**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ log: [] }) });
    });
    await page.route('**/api/models/training-reviews**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [], total: 0 }) });
    });
    await page.route('**/api/models/shadow-config**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shadow: { enabled: false, models: [] }, counts: {} }) });
    });

    await stubMakerFeed(page, providers, models);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-header')).toContainText('AI Providers');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('1 models across 1 AI provider');
    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    expect(registryRequested).toBeFalsy();

    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await expect(page.locator('#models-registry-table')).toContainText('Loading model catalog');
    expect(registryRequested).toBeTruthy();

    releaseRegistry();
    await expect(page.locator('#models-usage-defaults-section')).toContainText('1 models across 1 AI provider');
    await expect(page.locator('#models-providers-grid')).toContainText('1 model');

    await page.getByRole('tab', { name: /^Model Operations/ }).click();
    await page.locator('#models-scorecard-dashboard').scrollIntoViewIfNeeded();
    await expect(page.locator('#models-scorecard-dashboard')).toContainText('Loading benchmark and routing results');
    releaseScorecard();
    await expect(page.locator('#models-scorecard-dashboard')).toContainText('No evaluation data yet');
  });

  // The model list is loaded by the shared paged loader, only by the tabs that read it.
  async function mountPagedModelsPage(page, options) {
    const providers = [{
      id: 'openai-default', name: 'OpenAI', type: 'openai', auth_method: 'api_key', enabled: 1, has_key: true,
      is_default_instance: true, model_count: 4019,
    }];
    const total = options.total;
    const models = Array.from({ length: total }, (_, i) => ({
      id: 'openai-default:m' + String(i).padStart(5, '0'),
      provider_id: 'openai-default',
      provider_name: options.groups ? 'Group ' + (i % options.groups) : 'OpenAI',
      provider_type: 'openai',
      model_id: 'm' + i,
      display_name: 'Model ' + String(total - i).padStart(5, '0'),
      capabilities: ['chat'],
      cost_per_1m_input: 1,
      cost_per_1m_output: 2,
      max_context_tokens: 128000,
    }));
    const seen = { registry: [], pageGate: null };
    await page.route('**/api/models/**', async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      let body = {};
      if (path === '/api/models/registry') {
        seen.registry.push(url.search);
        if (seen.pageGate && url.searchParams.get('page_token') === 'o500') await seen.pageGate;
        const r = pagedRegistryResponse(route.request().url(), models);
        await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
        return;
      }
      if (path === '/api/models/overview') body = { source: 'live', providers, gateways: [], health: { providers: {} }, tier_defaults: {}, defaults: { defaults: [] }, shadow_config: { shadow: { enabled: false, models: [] }, counts: {} }, cache: { model_list_omitted: true } };
      else if (path === '/api/models/gateways') body = { gateways: [] };
      else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      else if (path === '/api/models/health') body = { providers: {} };
      else if (path === '/api/models/tier-defaults') body = {};
      else if (path === '/api/models/defaults') body = { defaults: [] };
      else if (path === '/api/models/promotion-log') body = { log: [] };
      else if (path === '/api/models/training-reviews') body = { results: [], total: 0 };
      else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await stubMakerFeed(page, providers, models);
    await installModelsFetchSpy(page);
    await openCTM(page, { hash: 'models' });
    await expect(page.locator('#models-header')).toContainText('AI Providers');
    return seen;
  }

  test('Providers and Gateways tabs request no model list; Catalog pages it once with progress, 4,019 rows, no degraded banner', async ({ page }) => {
    const seen = await mountPagedModelsPage(page, { total: 4019 });
    let release;
    seen.pageGate = new Promise((resolve) => { release = resolve; });

    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    // Not-loaded provider card: count from the provider payload, no cost range or capabilities, no "No pricing".
    await expect(page.locator('#models-providers-grid')).toContainText('4019 models');
    await expect(page.locator('#models-providers-grid')).not.toContainText('No pricing');
    await expect(page.locator('#models-providers-grid [data-provider-card-list-stats]')).toHaveCount(0);
    await page.getByRole('tab', { name: /^Gateways/ }).click();
    await waitForPaint(page);
    // "This tab asked for no model list", read from the page's own fetch log (a route-side count
    // needs an IPC round trip to observe an absence -- see installModelsFetchSpy).
    expect((await modelsFetchUrls(page)).filter((u) => u.includes('/api/models/registry'))).toEqual([]);
    expect(seen.registry).toEqual([]);

    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await expect(page.locator('#models-registry-table')).toContainText('Loading model catalog… 500 of 4019');
    release();
    await expect(page.locator('#models-registry-table [data-toggle-provider="OpenAI"]')).toContainText('(4019)');
    await expect(page.locator('#models-registry-table .model-row')).toHaveCount(0);
    await page.locator('#models-registry-table [data-toggle-provider="OpenAI"]').click();
    await expect(page.locator('#models-registry-table .model-row')).toHaveCount(4019);
    expect(seen.registry.length).toBe(9);
    expect(seen.registry.every((q) => /page_size=500/.test(q))).toBe(true);
    await expect(page.locator('#models-header')).not.toContainText('AI model registry degraded');

    await page.getByRole('tab', { name: /^Providers/ }).click();
    // The maker card carries counts only -- the per-card cost range and capability stats are gone.
    await expect(page.locator('#models-providers-grid')).toContainText('4019 models');
    await expect(page.locator('#models-providers-grid [data-provider-card-list-stats]')).toHaveCount(0);
    const registryFetchesBefore = (await modelsFetchUrls(page)).filter((u) => u.includes('/api/models/registry')).length;
    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await waitForPaint(page);
    // Re-opening the built catalog asks the registry for nothing new (page-side log, see
    // installModelsFetchSpy).
    expect((await modelsFetchUrls(page)).filter((u) => u.includes('/api/models/registry')).length).toBe(registryFetchesBefore);
    expect(seen.registry.length).toBe(9);
  });

  async function openLoadedCatalog(page, options) {
    const seen = await mountPagedModelsPage(page, options);
    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await expect(page.locator('#models-registry-table [data-toggle-provider]')).toHaveCount(options.groups || 1);
    return seen;
  }

  test('the Catalog table holds rows only for expanded groups, and keeps them across a re-render', async ({ page }) => {
    await openLoadedCatalog(page, { total: 4019, groups: 7 });
    const rows = page.locator('#models-registry-table .model-row');
    // Default: every group collapsed, header rows only, each with its model count.
    await expect(rows).toHaveCount(0);
    await expect(page.locator('#models-registry-table [data-toggle-provider="Group 0"]')).toContainText('(575)');
    await page.locator('#models-registry-table [data-toggle-provider="Group 0"]').click();
    await page.locator('#models-registry-table [data-toggle-provider="Group 1"]').click();
    await expect(rows).toHaveCount(575 + 574);
    await page.evaluate(() => renderModelRegistry(_modelsLastModels));
    await expect(rows).toHaveCount(575 + 574);
    await page.locator('#models-registry-table [data-toggle-provider="Group 0"]').click();
    await expect(rows).toHaveCount(574);
    // The collapsed group's body is empty, not hidden rows.
    await expect(page.locator('#models-registry-table [data-provider="Group 0"] .model-row')).toHaveCount(0);
  });

  test('a search typed on the Providers tab builds no catalog; the Catalog tab renders it once, capped at 200 rows; clearing restores the saved expansion', async ({ page }) => {
    await openLoadedCatalog(page, { total: 4019, groups: 7 });
    await page.locator('#models-registry-table [data-toggle-provider="Group 2"]').click();
    await page.evaluate(() => {
      window.__catalogRenders = 0;
      var original = window.renderModelRegistry;
      window.renderModelRegistry = function() { window.__catalogRenders += 1; return original.apply(this, arguments); };
    });
    // The search box lives on the Providers tab: the hidden catalog is not rebuilt per keystroke.
    await page.getByRole('tab', { name: /^Providers/ }).click();
    await page.evaluate(() => { window.__catalogRenders = 0; });
    await page.locator('#models-search').pressSequentially('model', { delay: 0 });
    // Two frames after the last keystroke: any render a keystroke scheduled lands before the
    // count is read (the render counter itself is read inside the page, so the read is exact).
    await waitForPaint(page);
    expect(await page.evaluate(() => window.__catalogRenders)).toBe(0);
    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await expect.poll(() => page.evaluate(() => window.__catalogRenders)).toBe(1);
    // All 4,019 rows match, so the table holds 200 of them and says how many it left out.
    await expect(page.locator('#models-registry-table .model-row')).toHaveCount(200);
    await expect(page.locator('#models-registry-table .models-catalog-more')).toHaveText('3819 more matches. Keep typing to narrow.');
    for (const [query, rows] of [['model 04019', 1], ['', 574]]) {
      await page.getByRole('tab', { name: /^Providers/ }).click();
      await page.locator('#models-search').fill(query);
      await page.getByRole('tab', { name: /^Model Catalog/ }).click();
      await expect(page.locator('#models-registry-table .model-row')).toHaveCount(rows);
      await expect(page.locator('#models-registry-table .models-catalog-more')).toHaveCount(0);
    }
  });

  test('the one search box is shown on the Catalog tab and filters the catalog rows there; it is hidden on tabs it does not filter', async ({ page }) => {
    await openLoadedCatalog(page, { total: 4019, groups: 7 });
    const search = page.locator('#models-search');
    await expect(page.locator('#models-search')).toHaveCount(1);
    await expect(search).toBeVisible();
    await search.pressSequentially('model 04019', { delay: 0 });
    await expect(page.locator('#models-registry-table .model-row')).toHaveCount(1);
    await expect(page.locator('#models-registry-table .model-row')).toContainText('Model 04019');
    await page.getByRole('tab', { name: /^Usage/ }).click();
    await expect(search).toBeHidden();
    await page.getByRole('tab', { name: /^Providers/ }).click();
    await expect(search).toBeVisible();
    await expect(search).toHaveValue('model 04019');
    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await search.fill('');
    await expect(page.locator('#models-registry-table [data-toggle-provider]')).toHaveCount(7);
    await expect(page.locator('#models-registry-table .models-catalog-more')).toHaveCount(0);
  });

  test('the Specific model picker lists at most 50 + the chosen row; typing finds a row beyond the first 50 and keeps it', async ({ page }) => {
    await openLoadedCatalog(page, { total: 4019 });
    const result = await page.evaluate(() => {
      const holder = document.createElement('div');
      holder.id = 'arm-picker-probe';
      holder.innerHTML = DOMPurify.sanitize(_routingArmEditor({ provider: 'openai', model: 'm3000' }, 'arm', 0, { label: 'Pinned model' }), { ADD_TAGS: ['fieldset', 'legend'], ADD_ATTR: ['style', 'data-policy-arm', 'data-policy-index', 'data-arm-field', 'aria-label', 'type', 'placeholder', 'selected', 'disabled', 'value'] });
      document.body.appendChild(holder);
      _routingBindArmModelFilters(holder);
      const select = holder.querySelector('[data-arm-field="model"]');
      return { count: select.options.length, selected: select.value };
    });
    expect(result.count).toBeLessThanOrEqual(52);
    expect(result.selected).toBe('openai|m3000');
    const filter = page.locator('#arm-picker-probe [data-arm-field="model-filter"]');
    const select = page.locator('#arm-picker-probe [data-arm-field="model"]');
    await expect(select.locator('option', { hasText: /\d+ more\. Type to narrow\./ })).toHaveCount(1);
    await expect(select.locator('option', { hasText: 'Model 04019' })).toHaveCount(0);
    await filter.fill('Model 04019');
    await expect(select.locator('option', { hasText: 'Model 04019' })).toHaveCount(1);
    await select.selectOption({ label: 'Model 04019 · openai' });
    // The next filter keystroke keeps the picked row.
    await filter.fill('');
    await expect(select).toHaveValue('openai|m0');
    expect(await select.locator('option').count()).toBeLessThanOrEqual(52);
    // The saved value reads back through the same arm reader the editor uses.
    const arm = await page.evaluate(() => _routingReadArm(document.querySelector('#arm-picker-probe [data-policy-arm]')));
    expect(arm.model).toBe('m0');
  });

  for (const tabName of ['Routing', 'Coding Agents']) {
    test(`the ${tabName} tab loads the model list its pickers read`, async ({ page }) => {
      const seen = await mountPagedModelsPage(page, { total: 3 });
      await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
      expect(seen.registry).toEqual([]);
      await page.getByRole('tab', { name: new RegExp('^' + tabName) }).click();
      await expect.poll(() => seen.registry.length).toBe(1);
      expect(seen.registry[0]).toMatch(/page_size=500/);
    });
  }

  test('Training Review refresh issues no registry request', async ({ page }) => {
    const seen = await mountPagedModelsPage(page, { total: 3 });
    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    const before = seen.registry.length;
    await page.evaluate(async () => { await _refreshTrainingReview(); await _refreshTrainingReview(); });
    expect(seen.registry.length).toBe(before);
  });

  // Fallback-list editor. The server serves { routes, available }; Save posts
  // identities { routes: [{ id }] }.
  async function mountFallbackEditor(page, options = {}) {
    await page.addInitScript(() => {
      localStorage.setItem('ctm_models_section_tab', 'routing');
    });
    const providers = [{ id: 'ollama-local', name: 'Ollama', type: 'ollama', auth_method: 'local', enabled: 1, has_key: false, is_default_instance: true }];
    const models = [{
      id: 'ollama-local:gemma4-e4b', provider_id: 'ollama-local', provider_name: 'Ollama', provider_type: 'ollama',
      model_id: 'gemma4:e4b', display_name: 'gemma4:e4b', capabilities: ['chat'],
    }];
    const mk = (id, type, label, model) => ({
      id, route_key: id, provider_id: id, provider_type: type, runtime_type: type, provider_name: label, label,
      model, model_id: model, source: 'provider-card', runtime_access: 'stored_credential', health: { status: 'healthy' },
    });
    const all = {
      'ollama-local': mk('ollama-local', 'ollama', 'Ollama', 'gemma4:e4b'),
      'openai-default': mk('openai-default', 'openai', 'OpenAI', 'gpt-fast'),
      'moonshot-default': mk('moonshot-default', 'moonshot', 'Moonshot', 'kimi-k2'),
      'deepseek-portkey': mk('deepseek-portkey', 'deepseek', 'DeepSeek', 'deepseek-v4-pro'),
      'anthropic-default': mk('anthropic-default', 'anthropic', 'Anthropic', 'claude-x'),
    };
    let stored = ['ollama-local', 'openai-default', 'moonshot-default', 'deepseek-portkey'];
    const posts = [];
    const policy = () => {
      const routes = stored.map((id, i) => ({ ...all[id], order: i + 1, role: i === 0 ? 'primary' : 'fallback' }));
      const available = Object.keys(all).filter((id) => !stored.includes(id)).map((id, i) => ({ ...all[id], order: i + 1, role: 'fallback' }));
      return {
        seeded: true, persisted: true, policy_id: 'default', chain_source: 'effective',
        settings: { mode: 'smart', cli_tail: true, finalization_fallback: true },
        default: { status: 'usable', provider_name: 'Ollama', provider_type: 'ollama', model: 'gemma4:e4b' },
        routes, available, chain: routes, candidates: routes.concat(available), excluded: [],
        sources: { user_count: 0, generated_count: available.length, effective_count: routes.length },
      };
    };
    await page.route('**/api/models/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      let status = 200;
      let body = {};
      if (path === '/api/models/routing-policy' && route.request().method() === 'GET') body = policy();
      else if (path === '/api/models/routing-policy/routes') {
        const sent = route.request().postDataJSON();
        posts.push(sent);
        const unknown = (sent.routes || []).find((r) => !all[r.id]);
        if (options.rejectSave || unknown) { status = 400; body = { error: 'unknown_route', id: options.rejectSave || unknown.id }; }
        else { stored = ['ollama-local'].concat((sent.routes || []).map((r) => r.id).filter((id) => id !== 'ollama-local')); body = { ok: true, policy: policy() }; }
      } else if (path === '/api/models/overview') body = {
        source: 'live', providers, models, gateways: [], health: { providers: {} }, tier_defaults: {},
        defaults: { defaults: [] }, shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
      };
      else if (path === '/api/models/registry') body = pagedRegistryResponse(route.request().url(), models).body;
      else if (path === '/api/models/gateways') body = { gateways: [] };
      else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      else if (path === '/api/models/health') body = { providers: {} };
      else if (path === '/api/models/tier-defaults') body = {};
      else if (path === '/api/models/defaults') body = { defaults: [] };
      else if (path === '/api/models/promotion-log') body = { log: [] };
      else if (path === '/api/models/training-reviews') body = { results: [], total: 0 };
      else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await openCTM(page, { hash: 'models' });
    const taskRoutes = page.locator('#models-task-routes');
    await expect(taskRoutes).toContainText('Fallback Policy');
    await page.getByRole('button', { name: 'Edit order' }).click();
    await expect(taskRoutes.locator('[data-model-routing-editor-list]')).toHaveCount(1);
    // Real mouse input needs the whole list inside the viewport.
    await taskRoutes.locator('[data-model-routing-editor-list]').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    const order = () => taskRoutes.locator('[data-model-routing-editor-row]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-model-routing-editor-row')));
    const rowBox = async (id) => {
      const box = await taskRoutes.locator(`[data-model-routing-editor-row="${id}"]`).boundingBox();
      if (!box) throw new Error('row not visible: ' + id);
      return box;
    };
    // Real mouse drag from a row's handle to (x, y): several intermediate moves so the
    // browser raises real dragstart/dragover/drop events.
    const dragHandleTo = async (id, pointFor, beforeUp) => {
      const handle = await taskRoutes.locator(`[data-model-routing-editor-row="${id}"] [data-model-routing-drag-index]`).boundingBox();
      const sx = handle.x + handle.width / 2;
      const sy = handle.y + handle.height / 2;
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx - 6, sy - 6, { steps: 3 });
      const target = await pointFor();
      await page.mouse.move(target.x + 2, target.y + 2, { steps: 6 });
      await page.mouse.move(target.x, target.y, { steps: 3 });
      if (beforeUp) await beforeUp(target);
      await page.mouse.up();
    };
    return { taskRoutes, posts, order, rowBox, dragHandleTo, all };
  }

  test('a drop on the TOP half of a row lands before that row (real mouse)', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    expect(await ed.order()).toEqual(['openai-default', 'moonshot-default', 'deepseek-portkey']);
    await ed.dragHandleTo('deepseek-portkey', async () => {
      const b = await ed.rowBox('moonshot-default');
      return { x: b.x + b.width / 3, y: b.y + b.height * 0.2 };
    });
    await expect.poll(() => ed.order()).toEqual(['openai-default', 'deepseek-portkey', 'moonshot-default']);
  });

  test('a drop on the BOTTOM half of a row lands after that row (real mouse)', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    await ed.dragHandleTo('openai-default', async () => {
      const b = await ed.rowBox('moonshot-default');
      return { x: b.x + b.width / 3, y: b.y + b.height * 0.8 };
    });
    await expect.poll(() => ed.order()).toEqual(['moonshot-default', 'openai-default', 'deepseek-portkey']);
  });

  test('releasing over the drop indicator line still drops at the painted target', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    let indicatorSeen = null;
    await ed.dragHandleTo('deepseek-portkey', async () => {
      const b = await ed.rowBox('openai-default');
      return { x: b.x + b.width / 3, y: b.y + b.height * 0.15 };
    }, async () => {
      const line = ed.taskRoutes.locator('[data-model-routing-drop-indicator]');
      await expect(line).toHaveCount(1);
      expect(await line.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
      // An overlay, not a list child that shifts the rows.
      expect(await line.evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
      const lb = await line.boundingBox();
      indicatorSeen = lb;
      await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2, { steps: 2 });
    });
    expect(indicatorSeen).not.toBeNull();
    await expect.poll(() => ed.order()).toEqual(['deepseek-portkey', 'openai-default', 'moonshot-default']);
  });

  test('releasing in the gap between two rows drops between them', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    await ed.dragHandleTo('deepseek-portkey', async () => {
      const a = await ed.rowBox('openai-default');
      const b = await ed.rowBox('moonshot-default');
      return { x: a.x + a.width / 3, y: (a.y + a.height + b.y) / 2 };
    });
    await expect.poll(() => ed.order()).toEqual(['openai-default', 'deepseek-portkey', 'moonshot-default']);
  });

  test('remove goes to Available, add appends, Save posts identities', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    const { taskRoutes } = ed;
    await taskRoutes.locator('[data-model-routing-editor-row="moonshot-default"] [data-model-routing-editor-action="remove"]').click();
    expect(await ed.order()).toEqual(['openai-default', 'deepseek-portkey']);
    const available = taskRoutes.locator('[data-model-routing-editor-available-list]');
    await expect(available).toContainText('Moonshot');
    await expect(available).toContainText('Anthropic');
    await expect(taskRoutes).not.toContainText('Removed from fallback');
    await expect(taskRoutes).toContainText('4 routes · 1 available');
    await available.locator('[data-model-routing-available-row="anthropic-default"] [data-model-routing-editor-action="add"]').click();
    expect(await ed.order()).toEqual(['openai-default', 'deepseek-portkey', 'anthropic-default']);
    await expect(available).not.toContainText('Anthropic');
    await page.getByRole('button', { name: 'Save order' }).click();
    await expect.poll(() => ed.posts.length).toBe(1);
    expect(ed.posts[0].routes.map((r) => r.id)).toEqual(['ollama-local', 'openai-default', 'deepseek-portkey', 'anthropic-default']);
    await expect(taskRoutes.locator('[data-model-routing-editor-list]')).toHaveCount(0);
  });

  test('keyboard reorder and search-to-top keep working', async ({ page }) => {
    const ed = await mountFallbackEditor(page);
    await ed.taskRoutes.locator('[data-model-routing-editor-row="moonshot-default"] [data-model-routing-drag-index]').press('ArrowUp');
    expect(await ed.order()).toEqual(['moonshot-default', 'openai-default', 'deepseek-portkey']);
    await ed.taskRoutes.locator('[data-model-routing-search-input]').fill('deepseek-v4-pro');
    await ed.taskRoutes.getByRole('button', { name: /Move to top/ }).click();
    expect(await ed.order()).toEqual(['deepseek-portkey', 'moonshot-default', 'openai-default']);
  });

  test('an unknown_route 400 shows a toast naming the id', async ({ page }) => {
    const ed = await mountFallbackEditor(page, { rejectSave: 'gone-provider' });
    await ed.taskRoutes.locator('[data-model-routing-editor-row="openai-default"] [data-model-routing-editor-action="remove"]').click();
    await page.getByRole('button', { name: 'Save order' }).click();
    await expect(page.locator('body')).toContainText('gone-provider');
    await expect(page.locator('body')).toContainText(/no longer available|unknown/i);
    // the draft survives so the user can fix it
    await expect(ed.taskRoutes.locator('[data-model-routing-editor-list]')).toHaveCount(1);
  });

  test('prioritizes the direct models route before sidebar bootstrap work', async ({ page }) => {
    const providers = [{
      id: 'openai-default',
      name: 'OpenAI',
      type: 'openai',
      auth_method: 'api_key',
      enabled: 1,
      has_key: true,
      is_default_instance: true,
    }];

    let recentRequestAt = 0;
    let promptBootstrapRequestAt = 0;
    let overviewRequestAt = 0;
    let overviewRequests = 0;
    const startedAt = Date.now();

    await page.route('**/api/recent-sessions**', async (route) => {
      recentRequestAt = Date.now();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sessions: [], lastActiveProject: null }),
      });
    });
    await page.route('**/api/session-prompts**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/api/folders**', async (route) => {
      promptBootstrapRequestAt = promptBootstrapRequestAt || Date.now();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.route('**/api/harvest/stats**', async (route) => {
      promptBootstrapRequestAt = promptBootstrapRequestAt || Date.now();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ promptCount: 0, patternCount: 0, lastScanAt: null }),
      });
    });
    await page.route('**/api/prompts**', async (route) => {
      promptBootstrapRequestAt = promptBootstrapRequestAt || Date.now();
      const path = new URL(route.request().url()).pathname;
      let body = [];
      if (path === '/api/prompts/domain-stats') body = { domains: {} };
      else if (path === '/api/prompts/pattern-suggestions') body = { suggestions: [] };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.route('**/api/models/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path === '/api/models/overview') {
        overviewRequests += 1;
        overviewRequestAt = overviewRequestAt || Date.now();
        body = {
          source: 'live',
          providers,
          models: [],
          gateways: [],
          health: { providers: {} },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        };
      } else if (path === '/api/models/registry') {
        body = pagedRegistryResponse(route.request().url(), []).body;
      } else if (path === '/api/models/gateways') {
        body = { gateways: [] };
      } else if (path === '/api/models/scorecard') {
        body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      } else if (path === '/api/models/health') {
        body = { providers: {} };
      } else if (path === '/api/models/tier-defaults') {
        body = {};
      } else if (path === '/api/models/promotion-log') {
        body = { log: [] };
      } else if (path === '/api/models/training-reviews') {
        body = { results: [], total: 0 };
      } else if (path === '/api/models/shadow-config') {
        body = { shadow: { enabled: false, models: [] }, counts: {} };
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });

    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    expect(overviewRequestAt).toBeGreaterThan(0);
    expect(recentRequestAt === 0 || recentRequestAt - startedAt >= 1000).toBeTruthy();
    expect(promptBootstrapRequestAt).toBe(0);
    await expect.poll(() => recentRequestAt, {
      intervals: [250, 500, 1000],
    }).toBeGreaterThan(0);
    // Prioritization is the request ORDER, not a measured gap: the models overview went out
    // before the sidebar bootstrap, which had not run at all while the catalog was already up.
    expect(overviewRequests).toBe(1);
    expect(overviewRequestAt).toBeLessThan(recentRequestAt);
    expect(promptBootstrapRequestAt).toBe(0);
  });

  test('keeps provider search focused while filtering provider cards', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ctm_models_section_tab', 'providers'));
    const providers = [
      {
        id: 'openai-default',
        name: 'OpenAI',
        type: 'openai',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        is_default_instance: true,
      },
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        is_default_instance: true,
      },
    ];
    const models = [
      {
        id: 'openai-default:gpt-focus',
        provider_id: 'openai-default',
        provider_name: 'OpenAI',
        provider_type: 'openai',
        model_id: 'gpt-focus',
        display_name: 'GPT Focus',
        capabilities: ['chat'],
      },
      {
        id: 'anthropic-default:claude-focus',
        provider_id: 'anthropic-default',
        provider_name: 'Anthropic',
        provider_type: 'anthropic',
        model_id: 'claude-focus',
        display_name: 'Claude Focus',
        capabilities: ['chat'],
      },
    ];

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
      else if (path === '/api/models/providers') body = { providers };
      else if (path === '/api/models/registry') body = pagedRegistryResponse(route.request().url(), models).body;
      else if (path === '/api/models/gateways') body = { gateways: [] };
      else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      else if (path === '/api/models/health') body = { providers: {} };
      else if (path === '/api/models/tier-defaults') body = {};
      else if (path === '/api/models/defaults') body = { defaults: [] };
      else if (path === '/api/models/promotion-log') body = { log: [] };
      else if (path === '/api/models/training-reviews') body = { results: [], total: 0 };
      else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });

    await stubMakerFeed(page, providers, models);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    const search = page.locator('#models-search');
    await expect(search).toBeVisible();
    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    await expect(page.locator('#models-providers-grid')).toContainText('Anthropic');
    await expect(page.locator('#models-scorecard-dashboard')).toContainText('Open Model Operations');

    await search.evaluate((el) => { el.dataset.focusProbe = 'original'; });
    await search.click();
    await search.type('o');

    await expect(search).toBeFocused();
    await expect(search).toHaveAttribute('data-focus-probe', 'original');

    await search.type('penai');

    await expect(search).toHaveValue('openai');
    await expect(search).toBeFocused();
    await expect(search).toHaveAttribute('data-focus-probe', 'original');
    await expect(page.locator('[data-model-provider-card][data-provider-type="openai"]')).toBeVisible();
    await expect(page.locator('[data-model-provider-card][data-provider-type="anthropic"]')).toBeHidden();
  });

  test('shows provider settings with a degraded warning when model registry is partially corrupt', async ({ page }) => {
    await page.route('**/api/models/overview**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live',
          catalog_status: 'partial',
          catalog_unavailable: true,
          catalog_warnings: [{
            code: 'model_registry_unavailable',
            where: 'models_by_provider',
            provider_id: 'perplexity-portkey-catalog',
            message: 'database disk image is malformed',
          }],
          providers: [{
            id: 'openai-default',
            name: 'OpenAI',
            type: 'openai',
            auth_method: 'api_key',
            enabled: 1,
            has_key: true,
            is_default_instance: true,
          }],
          models: [],
          gateways: [],
          health: { providers: {} },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false }, counts: {} },
        }),
      });
    });
    await page.route('**/api/models/providers**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          catalog_status: 'partial',
          catalog_unavailable: true,
          catalog_warnings: [{
            code: 'model_registry_unavailable',
            where: 'models_by_provider',
            provider_id: 'perplexity-portkey-catalog',
            message: 'database disk image is malformed',
          }],
          providers: [{
            id: 'openai-default',
            name: 'OpenAI',
            type: 'openai',
            auth_method: 'api_key',
            enabled: 1,
            has_key: true,
            is_default_instance: true,
          }],
        }),
      });
    });
    await page.route('**/api/models/registry**', async (route) => {
      await fulfillPagedRegistry(route, [], {
        catalog_status: 'partial',
        catalog_unavailable: true,
        catalog_warnings: [{
          code: 'model_registry_unavailable',
          where: 'models_by_provider',
          message: 'database disk image is malformed',
        }],
      });
    });
    await page.route('**/api/models/gateways**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ gateways: [] }) });
    });
    await page.route('**/api/models/scorecard**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ scorecard: [], benchmarks: [], benchmarkCoverage: null }) });
    });
    await page.route('**/api/models/health**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: {} }) });
    });
    await page.route('**/api/models/tier-defaults**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ defaults: [] }) });
    });
    await page.route('**/api/models/promotion-log**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ log: [] }) });
    });
    await page.route('**/api/models/training-reviews**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [], total: 0 }) });
    });
    await page.route('**/api/models/shadow-config**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shadow: { enabled: false }, counts: {} }) });
    });

    // No model rows readable: the connection is listed under "Other connections".
    await stubMakerFeed(page, [], []);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#models-header')).toContainText('AI Providers');
    await expect(page.locator('#models-header')).toContainText('AI model registry degraded');
    await expect(page.locator('#models-providers-grid')).toContainText('OpenAI');
    await expect(page.locator('#models-registry-table')).toContainText('Model Catalog unavailable');
    await expect(page.locator('#models-providers-grid')).not.toContainText('Memda model catalog is not reachable yet');
  });

  test('updates provider route policy once the server confirms and persists the selected connection', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ctm_models_section_tab', 'providers'));
    const providers = [
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        is_default_instance: true,
        route_policy: 'auto',
      },
      {
        id: 'anthropic-portkey-prod',
        name: 'Anthropic via Portkey',
        type: 'anthropic',
        base_url: 'https://api.portkey.ai',
        custom_headers: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
        enabled: 1,
        has_key: true,
        route_policy: 'auto',
      },
    ];
    const models = [
      {
        id: 'anthropic-default:claude-sonnet-test',
        provider_id: 'anthropic-default',
        provider_type: 'anthropic',
        model_id: 'claude-sonnet-test',
        display_name: 'claude-sonnet-test',
        capabilities: ['chat', 'code', 'vision'],
        cost_per_1m_input: 3,
        cost_per_1m_output: 15,
      },
      {
        id: 'anthropic-portkey-prod:@anthropic/claude-sonnet-test',
        provider_id: 'anthropic-portkey-prod',
        provider_type: 'anthropic',
        source: 'portkey',
        model_id: '@anthropic/claude-sonnet-test',
        display_name: 'claude-sonnet-test via Portkey',
        capabilities: ['chat', 'code', 'vision'],
        cost_per_1m_input: 3,
        cost_per_1m_output: 15,
      },
    ];
    const staleGateway = {
      id: 'portkey-gateway-prod',
      name: 'Portkey Gateway (prod)',
      base_url: 'https://api.portkey.ai/v1',
      control_plane_url: 'https://api.portkey.ai/v1',
      enabled: true,
      connected: true,
      needs_data_plane_url: false,
      key_scope: { can_list_providers: true, can_list_catalog: true, code: '', checked_at: '' },
      integrations: [
        { row_id: 'anthropic-portkey-prod', slug: 'anthropic-prod', type: 'anthropic', enabled: true, gateway_model_count: 1, last_success_at: '2026-05-20T00:00:00.000Z', last_error: '', route_policy: 'auto' },
      ],
      gateway_model_count: 1,
      last_run_at: '',
      last_success_at: '',
      last_error: '',
      next_sync_hint: 'hourly',
    };
    let routePolicyBody = null;
    let routePolicyResponded = false;
    // Deliberately gate the route-policy response behind a manually-released
    // promise (instead of a fixed delay) so the test can assert the in-flight
    // state (button disabled, label unchanged), then release the gate on its own terms.
    let releaseRoutePolicy = null;

    await page.route('**/api/models/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/models/provider-route-policy') {
        routePolicyBody = request.postDataJSON();
        await new Promise((resolve) => { releaseRoutePolicy = resolve; });
        routePolicyResponded = true;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, type: routePolicyBody.type, policy: routePolicyBody.policy }) });
        return;
      }
      let body = {};
      if (path === '/api/models/overview') {
        body = {
          source: 'live',
          providers,
          models,
          gateways: [staleGateway],
          health: { providers: { anthropic: { healthy: true } } },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        };
      } else if (path === '/api/models/gateways') {
        body = { gateways: [staleGateway] };
      } else if (path === '/api/models/providers') body = { providers };
      else if (path === '/api/models/registry') body = pagedRegistryResponse(route.request().url(), models).body;
      else if (path === '/api/models/health') body = { providers: { anthropic: { healthy: true } } };
      else if (path === '/api/models/tier-defaults') body = {};
      else if (path === '/api/models/defaults') body = { defaults: [] };
      else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
      else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });

    // The Access Route control belongs to the maker and shows when the maker has a gateway route.
    await stubMakerFeed(page, providers, models);
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    const anthropicCard = page.locator('[data-model-provider-card][data-provider-type="anthropic"]');
    await expect(anthropicCard).toContainText('Auto');
    const portkeyButton = page.locator('[data-route-policy-type="anthropic"][data-route-policy="portkey"]');
    await portkeyButton.click();

    // The optimistic repaint is gone with the maker-grouped page; the label follows the server's answer.
    await expect(portkeyButton).toBeDisabled();
    await expect(anthropicCard).toContainText('Auto');
    await expect.poll(() => typeof releaseRoutePolicy === 'function').toBe(true);
    releaseRoutePolicy();
    releaseRoutePolicy = null;
    await expect.poll(() => routePolicyBody).toEqual({ type: 'anthropic', policy: 'portkey' });
    await expect.poll(() => routePolicyResponded).toBe(true);
    await expect(anthropicCard).toContainText('Prefer Portkey');

    routePolicyBody = null;
    routePolicyResponded = false;
    const directButton = page.locator('[data-route-policy-type="anthropic"][data-route-policy="direct"]');
    await directButton.click();
    await expect(directButton).toBeDisabled();
    await expect(anthropicCard).toContainText('Prefer Portkey');
    await expect.poll(() => typeof releaseRoutePolicy === 'function').toBe(true);
    releaseRoutePolicy();
    releaseRoutePolicy = null;
    await expect.poll(() => routePolicyBody).toEqual({ type: 'anthropic', policy: 'direct' });
    await expect.poll(() => routePolicyResponded).toBe(true);
    await expect(anthropicCard).toContainText('Prefer Direct');
  });

  test('surfaces Portkey gateway controls and keeps AI provider cards visible', async ({ page }) => {
    test.setTimeout(120000);
    const providers = [
      {
        id: 'anthropic-default',
        name: 'Anthropic',
        type: 'anthropic',
        auth_method: 'oauth_proxy',
        enabled: 1,
        has_key: false,
        is_default_instance: true,
        connection_kind: 'oauth_proxy',
        route_policy: 'auto',
      },
      {
        id: 'fireworks-ai-portkey-catalog-prod',
        name: 'Fireworks AI via Portkey catalog',
        type: 'fireworks-ai',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        connection_kind: 'portkey',
        base_url: 'https://api.portkey.ai/v1',
        custom_headers: JSON.stringify({ 'x-portkey-api-key': 'pk-test' }),
        route_policy: 'auto',
      },
      {
        id: 'openai-default',
        name: 'OpenAI',
        type: 'openai',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        is_default_instance: true,
        connection_kind: 'direct',
        route_policy: 'auto',
      },
      {
        id: 'openai-portkey-prod',
        name: 'OpenAI via Portkey',
        type: 'openai',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        connection_kind: 'portkey',
        base_url: 'https://api.portkey.ai/v1',
        custom_headers: JSON.stringify({ 'x-portkey-config': 'cfg-prod' }),
        route_policy: 'auto',
      },
      {
        id: 'google-default',
        name: 'Google Gemini',
        type: 'google',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        has_stored_key: true,
        credential_status: 'stored',
        credential_source: 'stored',
        connection_kind: 'direct',
        base_url: 'https://generativelanguage.googleapis.com',
        route_policy: 'auto',
      },
      {
        id: 'deepseek-default',
        name: 'DeepSeek',
        type: 'deepseek',
        auth_method: 'api_key',
        enabled: 1,
        has_key: true,
        connection_kind: 'direct',
        route_policy: 'auto',
      },
    ];
    const models = [
      {
        id: 'anthropic-default:claude-sonnet-test',
        provider_id: 'anthropic-default',
        provider_name: 'Anthropic',
        provider_type: 'anthropic',
        model_id: 'claude-sonnet-test',
        display_name: 'Claude Sonnet Test',
        capabilities: ['chat'],
        source: 'direct',
      },
      {
        id: 'deepseek-default:deepseek-v4-pro',
        provider_id: 'deepseek-default',
        provider_name: 'DeepSeek',
        provider_type: 'deepseek',
        model_id: 'deepseek-v4-pro',
        display_name: 'deepseek-v4-pro',
        capabilities: ['chat'],
        source: 'direct',
      },
      {
        id: 'openai-portkey-prod:@openai-prod/gpt-6-preview',
        provider_id: 'openai-portkey-prod',
        provider_name: 'OpenAI via Portkey',
        provider_type: 'openai',
        model_id: '@openai-prod/gpt-6-preview',
        display_name: 'gpt-6-preview',
        capabilities: ['chat'],
        source: 'portkey',
      },
      {
        id: 'google-default:gemini-2.5-pro',
        provider_id: 'google-default',
        provider_name: 'Google Gemini',
        provider_type: 'google',
        model_id: 'gemini-2.5-pro',
        display_name: 'Gemini 2.5 Pro',
        capabilities: ['chat', 'vision'],
        source: 'direct',
      },
      {
        id: 'fireworks-ai-portkey-catalog-prod:@fireworks-ai/mixtral-8x7b',
        provider_id: 'fireworks-ai-portkey-catalog-prod',
        provider_name: 'Fireworks AI via Portkey catalog',
        provider_type: 'fireworks-ai',
        model_id: '@fireworks-ai/mixtral-8x7b',
        display_name: 'mixtral-8x7b',
        capabilities: ['chat'],
        source: 'portkey_catalog',
      },
    ];
    let routePolicyBody = null;
    let setupSaveBody = null;
    let upgradeJobs = [];
    const upgradeStartAgents = [];
    let agentVersionRequests = 0;
    let cursorLatestUnknown = false;
    let autoUpdateEnabled = false;
    const autoUpdatePosts = [];

    await page.route('**/api/updates/check**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          currentVersion: '0.9.33',
          latestVersion: '0.9.33',
          updateAvailable: false,
          checkedAt: 'test',
          error: null,
        }),
      });
    });

    await page.route('**/api/models/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/models/provider-route-policy') {
        routePolicyBody = request.postDataJSON();
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      let body = {};
      if (path === '/api/models/available-agents') {
        body = {
          ok: true,
          agents: {
            claude: { available: true, path: '/usr/local/bin/claude' },
            codex: { available: true, path: '/usr/local/bin/codex' },
            gemini: { available: true, path: '/opt/homebrew/bin/gemini' },
          },
        };
      } else if (path === '/api/models/agent-versions/auto-update') {
        if (request.method() === 'POST') {
          const posted = request.postDataJSON();
          autoUpdatePosts.push(posted);
          autoUpdateEnabled = !!posted.enabled;
        }
        body = { ok: true, enabled: autoUpdateEnabled, attempts: { codex: { version: '0.142.3', at: Date.now() - 3600000, outcome: 'failed' } } };
      } else if (path === '/api/models/agent-versions' || path === '/api/models/agent-versions/check') {
        agentVersionRequests += 1;
        body = {
          ok: true,
          updateCount: 2,
          agents: {
            'claude-code': { id: 'claude-code', name: 'Claude Code', available: true, installedVersion: '2.1.195', latestVersion: '2.1.195', status: 'current', hasUpdate: false, canUpgrade: true },
            codex: { id: 'codex', name: 'Codex', available: true, installedVersion: '0.141.0', latestVersion: '0.142.3', status: 'update_available', hasUpdate: true, canUpgrade: true, otherInstalls: [{ path: '/usr/local/bin/codex-old', realpath: '/opt/old/codex' }] },
            cursor: cursorLatestUnknown
              ? { id: 'cursor', name: 'Cursor', available: true, installedVersion: '2026.05.01', status: 'latest_unknown', hasUpdate: false, canUpgrade: true }
              : { id: 'cursor', name: 'Cursor', available: true, installedVersion: '2026.05.01', latestVersion: '2026.05.01', latestChannel: 'homebrew-cask', status: 'current', hasUpdate: false, canUpgrade: true },
            'gemini-cli': { id: 'gemini-cli', name: 'Gemini CLI', available: true, installedVersion: '0.38.2', latestVersion: '0.49.0', status: 'update_available', hasUpdate: true, canUpgrade: true },
          },
        };
      } else if (path === '/api/models/agent-versions/plan') {
        const agent = new URL(request.url()).searchParams.get('agent') || 'codex';
        const isGemini = agent === 'gemini-cli';
        body = {
          ok: true,
          plan: {
            ok: true,
            agent,
            name: isGemini ? 'Gemini CLI' : 'Codex',
            currentVersion: isGemini ? '0.38.2' : '0.141.0',
            latestVersion: isGemini ? '0.49.0' : '0.142.3',
            command: isGemini ? '/opt/homebrew/bin/npm' : '/usr/local/bin/codex',
            args: isGemini ? ['install', '-g', '@google/gemini-cli@latest'] : ['update'],
            commandKind: isGemini ? 'npm-global' : 'self-update',
            commandLabel: isGemini ? 'npm install -g @google/gemini-cli@latest' : 'codex update',
            changes: [{ description: isGemini ? 'Upgrade Gemini CLI from 0.38.2 to 0.49.0' : 'Upgrade Codex from 0.141.0 to 0.142.3' }],
          },
        };
      } else if (path === '/api/models/agent-versions/upgrade') {
        const requestBody = request.postDataJSON();
        const agent = requestBody.agent || 'codex';
        const isGemini = agent === 'gemini-cli';
        const now = Date.now();
        upgradeStartAgents.push(agent);
        const job = {
          id: `agent-upgrade-${agent}-test`,
          agent,
          name: isGemini ? 'Gemini CLI' : 'Codex',
          status: 'running',
          phase: 'running',
          commandLabel: isGemini ? 'npm install -g @google/gemini-cli@latest' : 'codex update',
          command: isGemini ? '/opt/homebrew/bin/npm' : '/usr/local/bin/codex',
          args: isGemini ? ['install', '-g', '@google/gemini-cli@latest'] : ['update'],
          startedAt: now,
          updatedAt: now,
          durationMs: 0,
          output: [
            { at: now, stream: 'system', text: `Starting ${isGemini ? 'Gemini CLI' : 'Codex'} update\n` },
            { at: now + 1, stream: 'stdout', text: `Downloading ${isGemini ? 'Gemini CLI' : 'Codex'} update...\n` },
          ],
        };
        upgradeJobs = upgradeJobs.filter((existing) => existing.agent !== agent).concat(job);
        body = { ok: true, job };
      } else if (path === '/api/models/agent-versions/upgrade-jobs') {
        body = { ok: true, jobs: upgradeJobs };
      } else if (path === '/api/models/agent-versions/upgrade-job') {
        body = { ok: true, job: upgradeJobs[0] || null };
      } else if (path === '/api/models/overview') body = {
        source: 'live',
        providers,
        models,
        // One card per gateway credential row, integrations
        // keyed by row_id/slug — never the old aggregate-by-vendor-type
        // shape with catalog_model_count/supported_providers.
        gateways: [{
          id: 'portkey-gateway-prod',
          name: 'Portkey Gateway (prod)',
          base_url: 'https://api.portkey.ai/v1',
          control_plane_url: 'https://api.portkey.ai/v1',
          enabled: true,
          state: 'connected',
          connected: true,
          needs_data_plane_url: false,
          last_checked_at: '2026-05-20T00:00:00.000Z',
          key_scope: { can_list_providers: true, can_list_catalog: true, code: '', checked_at: '2026-05-20T00:00:00.000Z' },
          integrations: [
            { row_id: 'openai-portkey-prod', slug: 'openai-prod', type: 'openai', enabled: true, gateway_model_count: 1, last_success_at: '2026-05-20T00:00:00.000Z', last_error: '', route_policy: 'auto' },
            { row_id: 'fireworks-ai-portkey-catalog-prod', slug: 'fireworks-ai', type: 'fireworks-ai', enabled: true, gateway_model_count: 0, last_success_at: '', last_error: '', route_policy: 'auto' },
          ],
          // The face's model count sums providers[].model_count —
          // gateway_model_count is retained only as the integrations table's
          // own (independent) per-row Live-models column input.
          providers: [
            { row_id: 'openai-portkey-prod', slug: 'openai-prod', name: 'OpenAI', type: 'openai', enabled: true, model_count: 1, models_preview: ['gpt-6-preview'], truncated: false },
            { row_id: 'fireworks-ai-portkey-catalog-prod', slug: 'fireworks-ai', name: 'Fireworks AI', type: 'fireworks-ai', enabled: true, model_count: 0, models_preview: [], truncated: false },
          ],
          gateway_model_count: 1,
          last_run_at: '2026-05-20T00:00:00.000Z',
          last_success_at: '2026-05-20T00:00:00.000Z',
          last_error: '',
          next_sync_hint: 'hourly',
        }],
        health: { providers: {} },
        tier_defaults: {
          tiers: {
            anthropic: { fast: 'claude-haiku-test', balanced: 'claude-sonnet-test', quality: 'claude-opus-test' },
            deepseek: { fast: 'deepseek-v4-flash', balanced: 'deepseek-v4-pro', quality: 'deepseek-v4-pro' },
          },
          complexityMap: { simple: 'fast', moderate: 'balanced', complex: 'quality' },
        },
        defaults: {
          defaults: [{ task_type: 'chat', model_registry_id: 'deepseek-default:deepseek-v4-pro', provider_type: 'deepseek', provider_name: 'DeepSeek', model_name: 'deepseek-v4-pro' }],
        },
        shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
      };
      else if (path === '/api/models/providers') body = { providers };
      else if (path === '/api/models/registry') body = pagedRegistryResponse(route.request().url(), models).body;
      else if (path === '/api/models/gateways') body = { gateways: [{
        id: 'portkey-gateway-prod',
        name: 'Portkey Gateway (prod)',
        base_url: 'https://api.portkey.ai/v1',
        control_plane_url: 'https://api.portkey.ai/v1',
        enabled: true,
        state: 'connected',
        connected: true,
        needs_data_plane_url: false,
        last_checked_at: '2026-05-20T00:00:00.000Z',
        key_scope: { can_list_providers: true, can_list_catalog: true, code: '', checked_at: '2026-05-20T00:00:00.000Z' },
        integrations: [
          { row_id: 'openai-portkey-prod', slug: 'openai-prod', type: 'openai', enabled: true, gateway_model_count: 1, last_success_at: '2026-05-20T00:00:00.000Z', last_error: '', route_policy: 'auto' },
          { row_id: 'fireworks-ai-portkey-catalog-prod', slug: 'fireworks-ai', type: 'fireworks-ai', enabled: true, gateway_model_count: 0, last_success_at: '', last_error: '', route_policy: 'auto' },
        ],
        providers: [
          { row_id: 'openai-portkey-prod', slug: 'openai-prod', name: 'OpenAI', type: 'openai', enabled: true, model_count: 1, models_preview: ['gpt-6-preview'], truncated: false },
          { row_id: 'fireworks-ai-portkey-catalog-prod', slug: 'fireworks-ai', name: 'Fireworks AI', type: 'fireworks-ai', enabled: true, model_count: 0, models_preview: [], truncated: false },
        ],
        gateway_model_count: 1,
        last_run_at: '2026-05-20T00:00:00.000Z',
        last_success_at: '2026-05-20T00:00:00.000Z',
        last_error: '',
        next_sync_hint: 'hourly',
      }] };
      else if (path === '/api/models/scorecard') body = { scorecard: [], benchmarks: [], benchmarkCoverage: null };
      else if (path === '/api/models/health') body = { providers: {} };
      else if (path === '/api/models/tier-defaults') body = {
        tiers: {
          anthropic: { fast: 'claude-haiku-test', balanced: 'claude-sonnet-test', quality: 'claude-opus-test' },
          deepseek: { fast: 'deepseek-v4-flash', balanced: 'deepseek-v4-pro', quality: 'deepseek-v4-pro' },
        },
        complexityMap: { simple: 'fast', moderate: 'balanced', complex: 'quality' },
      };
      else if (path === '/api/models/defaults') body = {
        defaults: [{ task_type: 'chat', model_registry_id: 'deepseek-default:deepseek-v4-pro', provider_type: 'deepseek', provider_name: 'DeepSeek', model_name: 'deepseek-v4-pro' }],
      };
      else if (path === '/api/models/promotion-log') body = { log: [] };
      else if (path === '/api/models/training-reviews') body = { results: [], total: 0 };
      else if (path === '/api/models/shadow-config') body = { shadow: { enabled: false, models: [] }, counts: {} };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.route('**/api/setup/providers**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          default_provider: 'deepseek',
          providers: [
            { type: 'anthropic', name: 'Anthropic', enabled: true, has_key: true, model: null, auth_method: 'api_key', is_default: false },
            { type: 'deepseek', name: 'DeepSeek', enabled: true, has_key: true, model: 'deepseek-v4-pro', auth_method: 'api_key', is_default: true },
            { type: 'google', name: 'Google Gemini', enabled: true, has_key: true, has_stored_key: true, credential_status: 'stored', credential_source: 'stored', model: null, base_url: 'https://generativelanguage.googleapis.com', auth_method: 'api_key', is_default: false },
          ],
        }),
      });
    });
    await page.route('**/api/setup/save-provider**', async (route) => {
      setupSaveBody = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, owner_write: 'test' }) });
    });
    await page.route('**/api/setup/test-provider**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, model: 'deepseek-v4-pro' }) });
    });
    const hookInstallAgents = [];
    await page.route('**/api/otel/plan-install**', async (route) => {
      const url = new URL(route.request().url());
      const agent = url.searchParams.get('agent');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          plan: {
            agent,
            filePath: `/tmp/ctm-test/${agent}.config`,
            willWrite: true,
            changes: [{ description: `Install ${agent} CTM hook entries` }],
          },
        }),
      });
    });
    await page.route('**/api/otel/install**', async (route) => {
      const url = new URL(route.request().url());
      hookInstallAgents.push(url.searchParams.get('agent'));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, result: { written: true } }) });
    });
    await page.route('**/api/otel/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          port: 4901,
          agents: {
            'claude-code': { installed: true },
            codex: { installed: false },
            'gemini-cli': { installed: false },
          },
        }),
      });
    });

    // Single navigation (openCTM waits for ws/serverReady) landing on
    // #models directly, rather than a bare openCTM(page) (root, no hash)
    // followed by a second, un-waited-for page.goto('#models') — that
    // second navigation discarded the readiness openCTM had just
    // established, and the very next interaction (a role=tab click) hung
    // waiting on an app that was still mid-reboot. Reproduced identically on
    // unmodified HEAD. Tab clicks further down, once the page has been
    // interactive for a while, are unaffected — only the first interaction
    // right after navigation was at risk.
    // OpenAI is served both directly (openai-default) and through the gateway (openai-portkey-prod); Fireworks only
    // through the gateway. The maker feed carries one direct OpenAI row the registry fixture above does not list.
    const directOpenAi = { id: 'openai-default:gpt-6-preview', provider_id: 'openai-default', provider_name: 'OpenAI', provider_type: 'openai', model_id: 'gpt-6-preview', display_name: 'gpt-6-preview', source: 'direct' };
    await stubMakerFeed(page, providers, models.concat([directOpenAi]), { makerNames: { 'fireworks-ai': 'Fireworks AI' } });
    await openCTM(page, { hash: 'models' });

    await expect(page.getByRole('tab', { name: /^Providers/ })).toHaveAttribute('aria-selected', 'true');
    // The "Manual + gateway" / "Gateway only" badges are deleted. The header counts models,
    // makers, connections and gateways from the server's fields, and each maker card carries a Direct / Portkey badge.
    await expect(page.locator('#models-provider-access-header')).toContainText('6 models · 5 makers · 4 connections · 2 gateways');
    await expect(page.locator('[data-maker-card="fireworks-ai"] [data-maker-badge]')).toHaveText('Portkey');
    await expect(page.locator('[data-maker-card="anthropic"] [data-maker-badge]')).toHaveText('Direct');
    await expect(page.locator('#models-provider-access-header')).toBeVisible();
    await expect(page.locator('#models-providers-grid')).toBeVisible();
    await expect(page.locator('#models-gateways-section')).toBeHidden();
    await expect(page.locator('#models-operations-section')).toBeHidden();
    await expect(page.locator('#models-registry-table')).toBeHidden();
    await page.getByRole('tab', { name: /^Gateways/ }).click();
    await expect(page.getByRole('tab', { name: /^Gateways/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#models-gateways-section')).toContainText('Gateways');
    await expect(page.locator('#models-gateways-section')).toBeVisible();
    // One card per gateway credential row, an integrations
    // table (never a pricing-catalog chip), Check/Edit/Enable-Disable/Remove
    // (Discover/Sync now/Test are gone; Refresh models lives inside Details).
    await expect(page.locator('#models-gateways-section')).toContainText('Portkey Gateway (prod)');
    await expect(page.locator('#models-gateways-section')).toContainText('Connected');
    await expect(page.locator('#models-gateways-section')).toContainText('1 models');
    const gatewaySectionLocator = page.locator('#models-gateways-section');
    await expect(gatewaySectionLocator.locator('[data-portkey-gateway-card]')).toHaveCount(1);
    await expect(gatewaySectionLocator).toContainText('openai-prod');
    await expect(gatewaySectionLocator).toContainText('OpenAI');
    await expect(gatewaySectionLocator).toContainText('fireworks-ai');
    await expect(gatewaySectionLocator.locator('[data-portkey-action="check"]')).toBeVisible();
    await expect(gatewaySectionLocator.locator('[data-portkey-action="edit"]')).toBeVisible();
    await expect(gatewaySectionLocator.locator('[data-portkey-action="disable"]')).toBeVisible();
    await expect(gatewaySectionLocator.locator('[data-portkey-action="remove"]')).toBeVisible();
    await expect(gatewaySectionLocator).not.toContainText('Portkey catalog providers');
    await expect(gatewaySectionLocator).not.toContainText('Discovered Portkey routes');
    await expect(gatewaySectionLocator.locator('[data-portkey-catalog-provider-chip]')).toHaveCount(0);
    await expect(gatewaySectionLocator.locator('[data-portkey-route-chip]')).toHaveCount(0);
    await expect(page.locator('#models-header')).toContainText('AI Providers');
    await expect(page.locator('#models-header')).not.toContainText('Portkey Gateway');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('CTM / Memda');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('Coding Agents');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('Gateway');
    await expect(page.locator('#models-coding-agents-section')).toBeHidden();
    await page.getByRole('tab', { name: /^Coding Agents/ }).click();
    await expect(page.locator('#models-coding-agents-section')).toBeVisible();
    await expect(page.locator('#models-coding-agents-section')).toContainText('Claude Code');
    await expect(page.locator('#models-coding-agents-section')).toContainText('Codex');
    await expect(page.locator('#models-coding-agents-section')).toContainText('Gemini CLI');
    await expect(page.locator('#models-coding-agents-section')).toContainText('OpenCode');
    await expect(page.locator('#models-coding-agents-section')).toContainText('2 coding agent updates available');
    await expect(page.locator('[data-coding-agent-card="codex"]')).toContainText('Update available');
    await expect(page.locator('[data-coding-agent-card="codex"]')).toContainText('0.141.0 -> 0.142.3');
    await expect(page.locator('#models-coding-agents-section').getByRole('button', { name: 'Update all' }).first()).toBeVisible();
    await expect(page.locator('[data-coding-agent-card="codex"]').getByRole('button', { name: 'Upgrade' })).toBeVisible();
    await page.locator('#models-coding-agents-section').getByRole('button', { name: 'Update all' }).first().click();
    const upgradeModal = page.locator('#coding-agent-upgrade-modal');
    await expect(upgradeModal).toContainText('Updating 2 coding agents');
    await expect.poll(() => upgradeStartAgents.slice().sort().join(',')).toBe('codex,gemini-cli');
    await expect(upgradeModal).toContainText('Codex');
    await expect(upgradeModal).toContainText('Gemini CLI');
    await expect(upgradeModal).toContainText('Downloading Codex update');
    await expect(upgradeModal).toContainText('Downloading Gemini CLI update');
    await page.locator('#coding-agent-upgrade-modal').click({ position: { x: 5, y: 5 } });
    await expect(upgradeModal).toBeHidden();
    await expect(page.locator('#models-coding-agents-section')).toContainText('2 coding agent upgrades running');
    const batchProgressButton = page.locator('#models-coding-agents-section button[data-view-upgrade-batch]');
    await expect(batchProgressButton).toBeVisible();
    await batchProgressButton.click();
    await expect(upgradeModal).toBeVisible();
    await expect(upgradeModal).toContainText('Downloading Codex update');
    await expect(upgradeModal).toContainText('Downloading Gemini CLI update');
    await upgradeModal.getByRole('button', { name: 'Hide' }).click();
    await expect(upgradeModal).toBeHidden();
    // Other installs, auto-update line, Cursor rule, toggle, refetch on every job end.
    const codexCard = page.locator('[data-coding-agent-card="codex"]');
    await expect(codexCard).toContainText('Other installs not used by CTM: /usr/local/bin/codex-old');
    await expect(codexCard).toContainText('Auto-update: failed for 0.142.3');
    await expect(page.locator('[data-coding-agent-card="cursor"]')).toContainText('2026.05.01 current');
    await expect(page.locator('[data-coding-agent-card="cursor"]').getByRole('button', { name: /^(Upgrade|Check for update)$/ })).toHaveCount(0);
    const autoToggle = page.getByLabel('Keep coding agents up to date');
    await expect(autoToggle).not.toBeChecked();
    await Promise.all([
      page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/api/models/agent-versions/auto-update')),
      autoToggle.check(),
    ]);
    expect(autoUpdatePosts).toEqual([{ enabled: true }]);
    await expect(page.getByLabel('Keep coding agents up to date')).toBeChecked();
    cursorLatestUnknown = true;
    const requestsBeforeJobEnd = agentVersionRequests;
    const now = Date.now();
    upgradeJobs = upgradeJobs.map((job) => (job.agent === 'gemini-cli'
      ? { ...job, status: 'failed', phase: 'failed', error: 'exit 1', updatedAt: now + 10 }
      : { ...job, status: 'succeeded', phase: 'done', outcome: 'already_current', beforeVersion: '0.141.0', afterVersion: '0.141.0', updatedAt: now + 10 }));
    await expect.poll(() => agentVersionRequests).toBeGreaterThan(requestsBeforeJobEnd);
    await expect(page.locator('#toast-container')).toContainText('Codex is already up to date');
    await expect(page.locator('#toast-container')).not.toContainText('Upgrade complete');
    await expect(page.locator('[data-coding-agent-card="cursor"]')).toContainText('latest unknown');
    await expect(page.locator('[data-coding-agent-card="cursor"]').getByRole('button', { name: 'Check for update' })).toBeVisible();
    await expect(page.locator('[data-coding-agent-card="cursor"]').getByRole('button', { name: 'Upgrade' })).toHaveCount(0);
    await expect(page.locator('[data-coding-agent-card="claude-code"]')).toContainText('Ready');
    await Promise.all([
      page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/api/otel/install') && request.url().includes('agent=claude-code')),
      page.locator('[data-coding-agent-card="claude-code"]').getByRole('button', { name: 'Refresh live status' }).click(),
    ]);
    await expect.poll(() => hookInstallAgents.includes('claude-code')).toBe(true);
    await expect(page.locator('#toast-container')).toContainText('Live status refreshed');
    await expect(page.locator('[data-coding-agent-card="codex"]')).toContainText('Enable live status');
    await expect(page.locator('[data-coding-agent-card="gemini-cli"]')).toContainText('Enable live status');
    await page.evaluate(() => {
      if (window.__ctmOriginalShowCodingAgentHookSetupDialog) {
        showCodingAgentHookSetupDialog = window.__ctmOriginalShowCodingAgentHookSetupDialog;
      }
      window.onSessionNeedsSetup({ id: 'codex-session-test', bin: 'codex' });
    });
    const hookDialog = page.getByRole('dialog', { name: /^Enable CTM live status$/ });
    await expect(hookDialog).toBeVisible();
    await expect(hookDialog).toContainText('/tmp/ctm-test/codex.config');
    await expect(hookDialog).toContainText('/tmp/ctm-test/gemini-cli.config');
    await hookDialog.getByRole('button', { name: 'Enable live status for 2 agents' }).click();
    await expect.poll(() => hookInstallAgents.filter((agent) => agent !== 'claude-code').slice().sort().join(',')).toBe('codex,gemini-cli');
    await expect(hookDialog).toBeHidden();
    await expect(page.locator('#models-provider-access-header')).toBeHidden();
    await expect(page.locator('#models-providers-grid')).toBeHidden();
    await page.getByRole('tab', { name: /^Providers/ }).click();
    await expect(page.locator('#models-provider-access-header')).toContainText('Providers');
    await expect(page.locator('#models-provider-access-header')).toBeVisible();
    await page.getByRole('tab', { name: /^Model Operations/ }).click();
    await expect(page.locator('#models-operations-header')).toContainText('Model Operations');
    await expect(page.locator('#models-operations-section')).toBeVisible();
    // #models-task-routes lives under the 'routing' section tab, not
    // 'operations' — see the comment on the "edits the persisted fallback
    // route order" test above.
    await page.getByRole('tab', { name: /^Routing/ }).click();
    await expect(page.locator('#models-task-routes')).toBeVisible();
    await expect(page.locator('#models-task-routes')).toContainText('AI Routing');
    await expect(page.locator('#models-task-routes')).toContainText('Default Route');
    await expect(page.locator('#models-task-routes')).toContainText('DeepSeek · deepseek-v4-pro');
    await expect(page.locator('#models-task-routes')).toContainText('Set in Defaults (Chat).');
    await expect(page.locator('[data-models-edit-default-route="deepseek"]')).toBeVisible();
    await page.locator('[data-models-edit-default-route="deepseek"]').click();
    const defaultRouteDialog = page.locator('#edit-provider-dialog');
    await expect(defaultRouteDialog).toContainText('Edit DeepSeek');
    await defaultRouteDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(defaultRouteDialog).toHaveCount(0);
    await page.getByRole('tab', { name: /^Providers/ }).click();
    await expect(page.getByRole('button', { name: /^Collapse AI Providers$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Expand AI Providers$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Collapse Gateways' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Expand Gateways' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Collapse AI Providers' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Expand AI Providers' })).toHaveCount(0);
    await page.getByRole('tab', { name: /^Gateways/ }).click();
    await expect(page.locator('#models-gateways-section')).toContainText('Portkey Gateway (prod)');
    await page.getByRole('button', { name: 'Add Portkey gateway' }).click();
    const dialog = page.locator('#add-provider-dialog');
    await expect(dialog).toContainText('Connect Portkey Gateway');
    await expect(dialog.locator('#new-provider-type')).toBeHidden();
    await expect(dialog.locator('#new-provider-connection-row')).toBeHidden();
    await expect(dialog.locator('#new-provider-portkey-provider')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('tab', { name: /^Providers/ }).click();
    await expect(page.locator('#models-providers-grid')).toContainText('Access Route');
    await expect(page.locator('#models-providers-grid')).toContainText('Fireworks AI');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('DeepSeek');
    await expect(page.locator('#models-usage-defaults-section')).toContainText('deepseek-v4-pro');
    await expect(page.locator('#models-provider-access-header')).toContainText('DeepSeek · deepseek-v4-pro');
    const openaiCard = page.locator('[data-model-provider-card][data-provider-type="openai"]');
    await expect(openaiCard.getByRole('button', { name: 'Use Portkey' })).toHaveCount(1);
    await expect(openaiCard.getByRole('button', { name: 'Prefer Direct' })).toHaveCount(1);
    await expect(openaiCard.getByRole('button', { name: 'Auto' })).toHaveCount(1);
    // The Access Route control is per maker and shows for every maker with a gateway route -- OpenAI
    // (direct + gateway: all three policies) and Fireworks AI (gateway only: just "Use Portkey").
    await expect(page.getByRole('button', { name: 'Use Portkey' })).toHaveCount(2);
    const fireworksCard = page.locator('[data-model-provider-card][data-provider-type="fireworks-ai"]');
    await expect(fireworksCard.getByRole('button', { name: 'Use Portkey' })).toHaveCount(1);
    await expect(fireworksCard.getByRole('button', { name: 'Prefer Direct' })).toHaveCount(0);
    await expect(page.locator('[data-provider-route-details]').first()).toBeVisible();
    await expect(page.locator('[data-provider-route-details]').first()).not.toHaveAttribute('open', '');
    await page.locator('[data-provider-route-details]').first().locator('summary').click();
    await expect(page.getByRole('button', { name: 'Test' }).first()).toBeVisible();
    await expect(page.locator('#models-providers-grid')).not.toContainText('Portkey not verified');
    await page.getByRole('tab', { name: /^Model Catalog/ }).click();
    await expect(page.locator('#models-registry-table')).toBeVisible();
    await expect(page.locator('#models-registry-table .models-catalog-body')).toBeVisible();
    await expect(page.locator('[data-toggle-model-catalog]')).toHaveCount(0);

    await page.getByRole('tab', { name: /^Providers/ }).click();
    await page.locator('[data-route-policy-type="openai"][data-route-policy="portkey"]').click();
    await expect.poll(() => routePolicyBody).toEqual({ type: 'openai', policy: 'portkey' });

    const googleCard = page.locator('[data-model-provider-card][data-provider-type="google"]');
    await googleCard.locator('[data-edit-provider-type="google"]').click();
    const editDialog = page.locator('#edit-provider-dialog');
    await expect(editDialog).toContainText('Edit Google Gemini');
    await expect(editDialog).not.toContainText('★ DeepSeek');
    await expect(editDialog.locator('#edit-provider-api-key')).toBeVisible();
    await expect(editDialog.locator('#edit-provider-api-key')).toHaveAttribute('type', 'text');
    await expect(editDialog.locator('#edit-provider-api-key')).toHaveAttribute('autocomplete', 'off');
    await expect(editDialog.locator('#edit-provider-api-key')).toHaveAttribute('name', 'provider-token-google');
    await expect(editDialog.locator('#edit-provider-credential-summary')).toContainText('Stored credential');
    await expect(editDialog.locator('#edit-provider-credential-summary')).toContainText('Stored credential is hidden');
    await expect(editDialog.locator('#edit-provider-api-key')).toHaveAttribute('placeholder', 'Stored key hidden - paste replacement to rotate');
    const showTypedKeyButton = editDialog.locator('#btn-toggle-edit-provider-key');
    await expect(showTypedKeyButton).toHaveText('Show typed');
    await expect(showTypedKeyButton).toBeDisabled();
    await expect(editDialog.locator('[data-edit-auth-method="api_key"]')).toContainText('API key');
    await expect(editDialog.locator('[data-edit-auth-method="gemini_cli"]')).toContainText('Gemini CLI');
    await expect(editDialog.getByRole('button', { name: 'Detect' })).toBeVisible();
    await expect(editDialog.locator('#edit-provider-base-url')).toHaveValue('https://generativelanguage.googleapis.com');
    await expect(editDialog.locator('#edit-provider-endpoint-source')).toContainText('Stored endpoint');
    await editDialog.locator('#edit-provider-api-key').fill('unit-google-api-key');
    await expect(showTypedKeyButton).toBeEnabled();
    await showTypedKeyButton.click();
    await expect(showTypedKeyButton).toHaveText('Hide typed');
    await showTypedKeyButton.click();
    await expect(showTypedKeyButton).toHaveText('Show typed');
    await editDialog.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => setupSaveBody).toEqual({
      type: 'google',
      enabled: true,
      auth_method: 'api_key',
      api_key: 'unit-google-api-key',
      base_url: 'https://generativelanguage.googleapis.com',
    });
    await expect(editDialog).toHaveCount(0);
  });
});

// Live status prompt: dismissal is server state, every close path saves it, the outdated state
// never opens a modal by itself, and a failed verification keeps the modal open.
test.describe('Coding agents live status prompt', () => {
  async function mountLiveStatus(page, opts = {}) {
    const state = {
      dismissed: (opts.dismissed || []).slice(),
      codex: opts.codex || { installed: false, state: 'missing', missing: [], extra: [], mode: 'hooks' },
      installResponse: opts.installResponse || { ok: true, result: { written: true }, status: { state: 'installed', missing: [], extra: [] } },
      dismissPosts: [],
      installs: [],
    };
    await page.route('**/api/models/available-agents**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, agents: { codex: { available: true, path: '/usr/local/bin/codex' } } }) });
    });
    await page.route('**/api/models/agent-versions**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, updateCount: 0, agents: {} }) });
    });
    await page.route('**/api/otel/plan-install**', async (route) => {
      const agent = new URL(route.request().url()).searchParams.get('agent');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, plan: { agent, filePath: `/tmp/ctm-test/${agent}.config`, willWrite: true, changes: [{ description: `Install ${agent} CTM hook entries` }] } }) });
    });
    await page.route('**/api/otel/install**', async (route) => {
      state.installs.push(new URL(route.request().url()).searchParams.get('agent'));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state.installResponse) });
    });
    await page.route('**/api/otel/prompt-dismiss**', async (route) => {
      const body = route.request().postDataJSON();
      state.dismissPosts.push(body);
      body.agents.forEach((id) => { if (!state.dismissed.includes(id)) state.dismissed.push(id); });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, dismissed: state.dismissed }) });
    });
    await page.route('**/api/otel/status**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ port: 4901, agents: { codex: state.codex }, dismissed: state.dismissed }) });
    });
    return state;
  }

  // Root first (openCTM stubs the dialog), then wrap the real dialog in a recorder, then load the
  // Coding Agents tab status so the automatic prompt is observed.
  async function openAgentsTab(page) {
    // The automatic prompt runs when the status finishes loading while the Coding Agents tab is
    // the active section, so start on that tab.
    await page.addInitScript(() => {
      try { localStorage.setItem('ctm_models_section_tab', 'agents'); } catch (_) { /* storage unavailable */ }
    });
    await openCTM(page);
    await page.evaluate(() => {
      const original = window.__ctmOriginalShowCodingAgentHookSetupDialog;
      window.__dialogCalls = [];
      showCodingAgentHookSetupDialog = function(ids) {
        window.__dialogCalls.push(ids);
        return original.apply(this, arguments);
      };
      // The app may already have restored #models and fired the automatic prompt into the
      // stub, so drop the loaded status and the prompt latch and load it again under the recorder.
      _codingAgentHookSetupAutoPromptKey = '';
      _modelsAgentStatus = null;
      if (location.hash !== '#models') location.hash = 'models';
      _ensureModelsAgentStatus(false);
    });
    await expect(page.locator('[data-coding-agent-card="codex"]')).toBeVisible();
    await expect(page.locator('[data-coding-agent-card="codex"]')).not.toHaveAttribute('data-agent-state', 'checking');
  }

  const dialogCalls = (page) => page.evaluate(() => window.__dialogCalls.length);
  const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const hookModal = (page) => page.locator('#coding-agent-hooks-modal');

  for (const closePath of ['Not now', 'Enable', 'overlay click', 'Escape']) {
    test(`a checked box sends exactly one dismiss request on ${closePath}`, async ({ page }) => {
      const state = await mountLiveStatus(page);
      await openAgentsTab(page);
      const modal = hookModal(page);
      await expect(modal.locator('#coding-agent-hooks-enable')).toBeVisible();
      await modal.locator('#coding-agent-hooks-dismiss').check();
      if (closePath === 'Not now') await modal.getByRole('button', { name: 'Not now' }).click();
      else if (closePath === 'Enable') await modal.locator('#coding-agent-hooks-enable').click();
      else if (closePath === 'overlay click') {
        // The top bar sits over the overlay's top edge; click its bottom-left corner.
        const box = await modal.boundingBox();
        await modal.click({ position: { x: 5, y: box.height - 5 } });
      }
      else await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      await expect.poll(() => state.dismissPosts.length).toBe(1);
      await settle(page);
      expect(state.dismissPosts).toEqual([{ agents: ['codex'], dismissed: true }]);
      if (closePath === 'Enable') expect(state.installs).toEqual(['codex']);
      // The dialog can be reopened afterwards (Escape used to leave the open flag set).
      await page.locator('[data-coding-agent-card="codex"]').getByRole('button', { name: 'Enable live status' }).click();
      await expect(modal.locator('#coding-agent-hooks-enable')).toBeVisible();
    });
  }

  test('an unchecked box sends no dismiss request on any close path', async ({ page }) => {
    const state = await mountLiveStatus(page);
    await openAgentsTab(page);
    const modal = hookModal(page);
    await expect(modal.locator('#coding-agent-hooks-enable')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await settle(page);
    expect(state.dismissPosts).toEqual([]);
  });

  test('a dismissed agent opens no modal and shows no banner on load; the card button opens the modal', async ({ page }) => {
    await mountLiveStatus(page, { dismissed: ['codex'] });
    await openAgentsTab(page);
    await settle(page);
    expect(await dialogCalls(page)).toBe(0);
    await expect(page.locator('[data-live-status-missing-banner]')).toHaveCount(0);
    await expect(hookModal(page).locator('#coding-agent-hooks-enable')).toHaveCount(0);
    await page.locator('[data-coding-agent-card="codex"]').getByRole('button', { name: 'Enable live status' }).click();
    await expect(hookModal(page).locator('#coding-agent-hooks-enable')).toBeVisible();
    expect(await dialogCalls(page)).toBe(1);
  });

  test('session.needsSetup for a dismissed agent opens nothing', async ({ page }) => {
    await mountLiveStatus(page, { dismissed: ['codex'] });
    await openAgentsTab(page);
    await page.evaluate(() => window.onSessionNeedsSetup({ id: 'codex-session-test', bin: 'codex' }));
    await settle(page);
    await settle(page);
    expect(await dialogCalls(page)).toBe(0);
  });

  test('outdated renders "Update live status", never opens a modal by itself, and the banner Update button opens it', async ({ page }) => {
    await mountLiveStatus(page, {
      codex: { installed: false, state: 'outdated', missing: [], extra: [{ kind: 'Stop', matcher: '', command: 'dup' }], mode: 'hooks' },
    });
    await openAgentsTab(page);
    const card = page.locator('[data-coding-agent-card="codex"]');
    await expect(card).toHaveAttribute('data-agent-state', 'outdated');
    await expect(card.getByRole('button', { name: 'Update live status' })).toBeVisible();
    await expect(card).toContainText('Needs update');
    const banner = page.locator('[data-live-status-update-banner]');
    await expect(banner).toContainText('Live status needs an update');
    await page.evaluate(() => window.onSessionNeedsSetup({ id: 'codex-session-test', bin: 'codex' }));
    await settle(page);
    await settle(page);
    expect(await dialogCalls(page)).toBe(0);
    await banner.getByRole('button', { name: 'Update' }).click();
    await expect(hookModal(page).locator('#coding-agent-hooks-enable')).toBeVisible();
    expect(await dialogCalls(page)).toBe(1);
  });

  test('an install response with ok:false keeps the modal open and lists the missing entries', async ({ page }) => {
    await mountLiveStatus(page, {
      installResponse: {
        ok: false,
        result: { written: true },
        status: {
          state: 'outdated',
          missing: [{ kind: 'Stop', matcher: '', route: 'stop' }, { kind: 'PreToolUse', matcher: 'Bash', route: 'tool' }],
          extra: [],
        },
      },
    });
    await openAgentsTab(page);
    const modal = hookModal(page);
    await modal.locator('#coding-agent-hooks-enable').click();
    const verify = modal.locator('#coding-agent-hooks-verify');
    await expect(verify).toContainText('Config was written but does not verify');
    await expect(verify.locator('[data-verify-missing]')).toHaveText(['Stop -> stop', 'PreToolUse (Bash) -> tool']);
    await expect(modal).toBeVisible();
  });

  test('a localStorage dismissal is sent once and the key is removed', async ({ page }) => {
    const state = await mountLiveStatus(page);
    await page.addInitScript(() => {
      try { localStorage.setItem('ctm:otelSetupPrompt:dismissed:codex', '1'); } catch (_) { /* storage unavailable */ }
    });
    await openAgentsTab(page);
    await expect.poll(() => state.dismissPosts.length).toBe(1);
    expect(state.dismissPosts[0]).toEqual({ agents: ['codex'], dismissed: true });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('ctm:otelSetupPrompt:dismissed:codex'))).toBeNull();
    // A later forced status read does not send it again, and the dismissed agent opened no modal.
    await page.locator('[data-coding-agent-card="codex"]').getByRole('button', { name: 'Check' }).click();
    await expect(page.locator('#toast-container')).toContainText('status checked');
    await settle(page);
    expect(state.dismissPosts).toHaveLength(1);
    expect(await dialogCalls(page)).toBe(0);
  });
});

// The Codex card
// reports version DETECTION and INSTALLATION only. /api/models/agent-versions is the seam —
// lib/agent-version-service.js returns no per-version approval field any more — so these cases
// intercept that feed and assert the rendered DOM (version text + which buttons exist), never a
// helper. A stale schema-5 payload still carrying the removed qualification objects must render
// exactly like one without them: nothing on the page may turn a version into a warning.
test.describe('Coding agents card version and upgrade copy', () => {
  // The row shape schema 5 shipped: a browser holding a cached response, or a page talking to a
  // server that has not been restarted yet, can still receive these fields. None of them may render.
  const STALE_QUALIFICATION = { state: 'unqualified', latestQualified: '0.164.0', aboveLatest: true };

  // `codexRow` is the codex entry of the /api/models/agent-versions body the card reads; `attempts`
  // is the auto-update status the card prints under its meta grid. claude-code is always present so
  // each case also proves a non-Codex card grows nothing new.
  async function mountAgentVersions(page, codexRow, { attempts = {}, pageErrors = [] } = {}) {
    const agents = {
      codex: codexRow,
      'claude-code': {
        id: 'claude-code', name: 'Claude Code', available: true,
        installedVersion: '2.1.195', latestVersion: '2.1.195', status: 'current', hasUpdate: false, canUpgrade: true,
      },
    };
    await page.route('**/api/models/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path === '/api/models/available-agents') {
        body = { ok: true, agents: { codex: { available: true, path: '/usr/local/bin/codex' } } };
      } else if (path === '/api/models/agent-versions' || path === '/api/models/agent-versions/check') {
        body = { ok: true, updateCount: codexRow.hasUpdate ? 1 : 0, agents };
      } else if (path === '/api/models/agent-versions/auto-update') {
        body = { ok: true, enabled: false, attempts };
      } else if (path === '/api/models/agent-versions/upgrade-jobs') {
        body = { ok: true, jobs: [] };
      } else {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.route('**/api/otel/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          port: 4901,
          agents: { codex: { installed: true, state: 'installed', missing: [], extra: [], mode: 'hooks' } },
          dismissed: [],
        }),
      });
    });
    page.on('pageerror', (error) => pageErrors.push(String((error && error.message) || error)));
    await page.addInitScript(() => {
      try { localStorage.setItem('ctm_models_section_tab', 'agents'); } catch (_) { /* storage unavailable */ }
    });
    await openCTM(page, { hash: 'models' });
    const card = page.locator('[data-coding-agent-card="codex"]');
    await expect(card).toBeVisible();
    // The version row comes from the status promise, so "no longer checking" is the event barrier
    // that proves the row asserted below is the painted one.
    await expect(card).not.toHaveAttribute('data-agent-state', 'checking');
    await waitForPaint(page);
    return { card, pageErrors };
  }

  test('a current never-measured version renders the ordinary row and no warning', async ({ page }) => {
    // 0.165.0 is a version no CTM release ever wrote down, and the registry has nothing newer.
    const { card } = await mountAgentVersions(page, {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '0.165.0', latestVersion: '0.165.0', status: 'current', hasUpdate: false, canUpgrade: true,
    });
    await expect(card).toContainText('0.165.0 current');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('not qualified');
    await expect(card).not.toContainText('has not qualified');
    await expect(card.getByRole('button', { name: 'Upgrade', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Check for update', exact: true })).toHaveCount(0);
  });

  test('a newer available version keeps the version arrow, the badge and the Upgrade button', async ({ page }) => {
    const { card } = await mountAgentVersions(page, {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '0.164.0', latestVersion: '0.999.0', status: 'update_available', hasUpdate: true, canUpgrade: true,
    });
    await expect(card).toContainText('0.164.0 -> 0.999.0');
    await expect(card).toContainText('Update available');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('automatic upgrade deferred');
    await expect(card.getByRole('button', { name: 'Upgrade', exact: true })).toBeVisible();
  });

  test('canUpgrade false still shows the row, the manual path, and no warning', async ({ page }) => {
    // canUpgrade false is what the server reports when CTM has no executable upgrade for the
    // install; hasUpdate is still true, and the manual commands are the real affordance here.
    const { card } = await mountAgentVersions(page, {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '0.164.0', latestVersion: '0.999.0', status: 'update_available', hasUpdate: true, canUpgrade: false,
      manual: { reason: 'tool that installed it', commands: [{ command: 'brew upgrade codex', description: 'Homebrew' }] },
    });
    await expect(card).toContainText('0.164.0 -> 0.999.0');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('automatic upgrade deferred');
    await expect(card.getByRole('button', { name: 'Upgrade', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'How to update', exact: true })).toBeVisible();
  });

  test('an ahead-of-registry version says so and offers no upgrade', async ({ page }) => {
    // Installed ahead of the registry: latest is 0.164.0, OLDER than the installed 0.166.0, so
    // hasUpdate is false — there is nothing to offer and nothing to warn about.
    const { card } = await mountAgentVersions(page, {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '0.166.0', latestVersion: '0.164.0', status: 'ahead', hasUpdate: false, canUpgrade: true,
    });
    await expect(card).toContainText('0.166.0 newer than registry');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('not qualified');
    await expect(card).not.toContainText('automatic upgrade deferred');
    await expect(card.getByRole('button', { name: 'Upgrade', exact: true })).toHaveCount(0);
  });

  test('a stale schema-5 payload renders nothing, including after a reload', async ({ page }) => {
    // The exact row shape lib/agent-version-service.js used to send: both qualification objects
    // present and unqualified. A browser holding this response must render the ordinary row, and a
    // reload of that page must not surface a warning or a script error either.
    const staleRow = {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '0.165.0', latestVersion: '0.165.0', status: 'current', hasUpdate: false, canUpgrade: true,
      qualification: STALE_QUALIFICATION, installedQualification: STALE_QUALIFICATION,
    };
    const { card, pageErrors } = await mountAgentVersions(page, staleRow);
    await expect(card).toContainText('0.165.0 current');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('0.164.0');

    await page.reload();
    const reloaded = page.locator('[data-coding-agent-card="codex"]');
    await expect(reloaded).toBeVisible();
    await expect(reloaded).not.toHaveAttribute('data-agent-state', 'checking');
    await expect(reloaded).toContainText('0.165.0 current');
    await expect(reloaded.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(page.locator('[data-coding-agent-card="claude-code"] [data-agent-qualification]')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test('a real version-probe failure and a real failed auto-attempt stay visible', async ({ page }) => {
    // The CLI is present but its `--version` output did not parse and the registry read failed:
    // the card must report the concrete failures, and no approval copy may replace them.
    const { card } = await mountAgentVersions(page, {
      id: 'codex', name: 'Codex', available: true,
      installedVersion: '', latestVersion: '', status: 'version_unknown', hasUpdate: false, canUpgrade: true,
      latestError: 'registry_http_500',
    }, { attempts: { codex: { version: '0.999.0', at: Date.now() - 60_000, outcome: 'failed' } } });
    await expect(card).toContainText('unknown (latest unavailable)');
    await expect(card.locator('[data-agent-auto-attempt]')).toContainText('failed for 0.999.0');
    await expect(card.locator('[data-agent-qualification]')).toHaveCount(0);
    await expect(card).not.toContainText('not qualified');
  });
});
