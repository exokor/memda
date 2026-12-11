'use strict';

// The Gateways page renders from the new per-gateway
// payload — a card per gateway credential row with providers on the face and
// an integrations table inside Details, never the pricing-catalog chips the
// old aggregate-by-vendor-type shape produced. Seeded via the harness's
// injected-state pattern (route interception), not a live gateway — this
// stays a pure render check.
//
// The shipped rewrite (public/js/app/models-gateways.js)
// deleted Discover/Sync now/Test/`Use <host>` and the always-visible
// data-plane-candidate markup this file used to assert. Every case below
// matches the SHIPPED markup — `data-portkey-action="…"` buttons, one
// `[data-gateway-state-sentence]` per card, providers on the face, and
// everything else (integrations, diagnostics, Refresh models) inside the
// one `[data-gateway-details]` disclosure.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation, collectConsoleErrors } = require('../helpers/terminal-helpers');
const { fulfillPagedRegistry } = require('../helpers/paged-registry');
const { getServerInfo } = require('../helpers/dev-server');
installRenderIsolation(test);

// Every Models-tab endpoint the Gateways page touches, stubbed in one
// place so a state-matrix test only has to supply the gateways array.
async function stubModelsEndpoints(page, { gateways, providers = [], models = [] }) {
  const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/models/overview**', async (route) => route.fulfill(json({
    source: 'live',
    providers,
    models,
    gateways,
    health: { providers: {} },
    tier_defaults: {},
    defaults: { defaults: [] },
    shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
  })));
  await page.route('**/api/models/gateways**', async (route) => route.fulfill(json({
    gateways,
    sync: { last_run_at: '', last_success_at: '', last_error: '' },
  })));
  // The section renders one Import button per DETECTED credential,
  // fetched from the plugin-host detector list; the import itself is the ONE
  // generic route. The fixture detector is deliberately neutral (no company
  // term) — its label is what the button must read.
  await page.route('**/api/setup/detected-credentials**', async (route) => route.fulfill(json({
    detectors: [{ id: 'example-gateway', label: 'Example gateway', provider: 'anthropic', authMethod: 'api_key', gateway: 'portkey', detected: true, source: 'Example gateway', baseUrl: 'https://gw.example/v1', headers: {} }],
    authMethods: [],
  })));
  await page.route('**/api/models/gateways/import/**', async (route) => route.fulfill({ ...json({ error: 'detected credential not found: example-gateway' }), status: 404 }));
  await page.route('**/api/models/providers**', async (route) => route.fulfill(json({ providers })));
  await page.route('**/api/models/registry**', async (route) => fulfillPagedRegistry(route, models));
  await page.route('**/api/models/health**', async (route) => route.fulfill(json({ providers: {} })));
  await page.route('**/api/models/tier-defaults**', async (route) => route.fulfill(json({ defaults: [] })));
  await page.route('**/api/models/defaults**', async (route) => route.fulfill(json({ defaults: [] })));
  await page.route('**/api/models/shadow-config**', async (route) => route.fulfill(json({ shadow: { enabled: false, models: [] }, counts: {} })));
  await page.route('**/api/models/scorecard**', async (route) => route.fulfill(json({ scorecard: [], benchmarks: [], benchmarkCoverage: null })));
  await page.route('**/api/models/promotion-log**', async (route) => route.fulfill(json({ log: [] })));
  await page.route('**/api/models/training-reviews**', async (route) => route.fulfill(json({ results: [], total: 0 })));
}

async function landOnGateways(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('ctm_models_section_tab', 'gateways'); } catch (_) {}
  });
  // Single navigation (openCTM waits for ws/serverReady) landing directly on
  // the Gateways section tab — the same pattern models-page.spec.js's
  // reliable specs use, never a second page.goto after openCTM has already
  // waited for readiness.
  await openCTM(page, { hash: 'models' });
}

test.describe('Models Gateways page', () => {
  test('renders providers with model ids on the face, integrations only inside Details, no catalog chip, and the Import button', { tag: '@smoke' }, async ({ page }) => {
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
    ];
    const gateway = {
      id: 'portkey-gateway-contoso',
      name: 'Portkey Gateway (contoso)',
      base_url: 'https://api.portkey.ai/v1',
      control_plane_url: 'https://api.portkey.ai/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      duplicate_of: null,
      key_masked: '••••cdef',
      key_scope: { can_list_providers: true, can_list_catalog: true, code: '', checked_at: '2026-09-08T00:00:00.000Z' },
      // The face reads providers[] (name, count, model ids) — never
      // integrations[], which is a Details-only, per-row-id fact table.
      providers: [
        { row_id: 'portkey-int-contoso-anthropic-prod', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 11, models_preview: ['opus-5', 'sonnet-5'], truncated: false },
      ],
      integrations: [
        {
          row_id: 'portkey-int-contoso-anthropic-prod',
          // Deliberately distinct from the provider's own slug above, so a
          // leak of THIS string onto the face can only come from Details.
          slug: 'anthropic-integration-row',
          type: 'anthropic',
          enabled: true,
          gateway_model_count: 11,
          last_success_at: '2026-09-08T00:00:00.000Z',
          last_error: '',
          route_policy: 'auto',
        },
      ],
    };

    await stubModelsEndpoints(page, { gateways: [gateway], providers, models: [] });
    await landOnGateways(page);

    const section = page.locator('#models-gateways-section');
    await expect(section).toBeAttached();
    await expect(section).toBeVisible();
    await expect(section).toContainText('Gateways');
    await expect(section).toContainText('Portkey Gateway (contoso)');
    await expect(section.locator('[data-portkey-gateway-card]')).toHaveCount(1);

    const card = section.locator('[data-portkey-gateway-card="portkey-gateway-contoso"]');
    // Providers render as name (count) + model ids, on the face.
    const models = card.locator('[data-gateway-models]');
    await expect(models).toContainText('Anthropic (11)');
    await expect(models).toContainText('opus-5 · sonnet-5');
    // The integrations row's own slug never leaks onto the face...
    await expect(models).not.toContainText('anthropic-integration-row');
    // ...it lives inside the one Details disclosure instead.
    const details = card.locator('[data-gateway-details]');
    await expect(details).toBeAttached();
    await expect(details).toContainText('anthropic-integration-row');

    // No pricing-catalog chip, and no vendor-count aggregate.
    await expect(section).not.toContainText(/catalog/i);
    await expect(section.locator('[data-portkey-catalog-provider-chip]')).toHaveCount(0);

    // The import button exists, carries the detector id, and names
    // the DETECTOR; strip its own label before checking the rest of the section
    // never mentions Claude.
    const importButton = page.getByRole('button', { name: 'Import Example gateway' });
    await expect(importButton).toBeVisible();
    await expect(importButton).toHaveAttribute('data-import-detector-id', 'example-gateway');
    const sectionText = await section.innerText();
    const withoutImportLabel = sectionText.replace(/Import Example gateway/g, '');
    expect(withoutImportLabel).not.toMatch(/claude/i);
  });

  // One fixed sentence per gateway state — all nine server
  // states plus the brain-fallback 'unknown' — rendered from one fixture
  // each, with Edit on every card and Check hidden wherever there is nothing
  // to talk to (disabled, unknown).
  test('renders one fixed status sentence per gateway state, with Edit on every card', { tag: '@smoke' }, async ({ page }) => {
    const cases = [
      ['disabled', 'Paused · Enable to use these models'],
      ['resolving', 'Checking the gateway…'],
      ['unchecked', 'Not checked yet · Check'],
      ['needs_data_plane_url', 'Which gateway URL does your team use?'],
      ['credential_rejected', 'Key rejected by the gateway · check the key in Portkey'],
      ['unreachable', "Can't reach gw-unreachable.example · check the URL or your VPN"],
      ['scope_limited', "This key can't list providers · models below are what it could reach; add a provider under Details if one is missing"],
      ['no_models', 'Connected, no models yet · Refresh under Details'],
      // No last_checked_at, so the sentence skips "checked <ago>" entirely
      // (the exact branch the source takes when a gateway has never synced).
      ['connected', 'Connected · 7 models'],
      ['unknown', 'Memda offline · showing last known models'],
    ];
    const gateways = cases.map(([state]) => ({
      id: 'portkey-gateway-' + state.replace(/_/g, '-'),
      name: 'Portkey Gateway (' + state + ')',
      label: state,
      host: 'gw-' + state.replace(/_/g, '-') + '.example',
      base_url: 'https://gw-' + state.replace(/_/g, '-') + '.example/v1',
      control_plane_url: 'https://api.portkey.ai/v1',
      enabled: state !== 'disabled',
      state,
      last_checked_at: null,
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: state === 'connected'
        ? [{ row_id: 'r1', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 7, models_preview: ['claude-opus-5'], truncated: false }]
        : [],
      integrations: [],
    }));

    await stubModelsEndpoints(page, { gateways });
    await landOnGateways(page);

    const section = page.locator('#models-gateways-section');
    await expect(section.locator('[data-portkey-gateway-card]')).toHaveCount(cases.length);

    for (const [state, sentence] of cases) {
      const card = section.locator('[data-portkey-gateway-card="portkey-gateway-' + state.replace(/_/g, '-') + '"]');
      await expect(card.locator('[data-gateway-state-sentence]')).toHaveText(sentence);
      // Edit is on every card, whatever the state.
      await expect(card.locator('[data-portkey-action="edit"]')).toBeVisible();
      // Check is hidden wherever there is nothing to talk to.
      const opsHidden = state === 'disabled' || state === 'unknown';
      await expect(card.locator('[data-portkey-action="check"]')).toHaveCount(opsHidden ? 0 : 1);
      // Enable only on the disabled card, Disable everywhere else.
      await expect(card.locator('[data-portkey-action="enable"]')).toHaveCount(state === 'disabled' ? 1 : 0);
      await expect(card.locator('[data-portkey-action="disable"]')).toHaveCount(state === 'disabled' ? 0 : 1);
    }
  });

  // A write that starts a server-side resolution polls its own
  // card until it settles — no full panel reload — and a write answered with
  // a hard failure (502) shows the failure inline on the card instead.
  test('a write answered resolving polls its own card until settled, and a 502 shows the inline error without a panel reload', async ({ page }) => {
    const gwResolving = {
      id: 'portkey-gateway-dp',
      name: 'Portkey Gateway (dp)',
      label: 'dp',
      host: 'cp.example',
      base_url: 'https://cp.example/v1',
      control_plane_url: 'https://cp.example/v1',
      enabled: true,
      state: 'unchecked',
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: [],
      integrations: [],
    };
    const gwFail = {
      id: 'portkey-gateway-fail',
      name: 'Portkey Gateway (fail)',
      label: 'fail',
      host: 'gw-fail.example',
      base_url: 'https://gw-fail.example/v1',
      control_plane_url: 'https://gw-fail.example/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: [],
      integrations: [],
    };
    await stubModelsEndpoints(page, { gateways: [gwResolving, gwFail] });

    let overviewFetches = 0;
    await page.route(/\/api\/models\/overview/, async (route) => {
      overviewFetches += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live',
          providers: [],
          models: [],
          gateways: [gwResolving, gwFail],
          health: { providers: {} },
          tier_defaults: {},
          defaults: { defaults: [] },
          shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        }),
      });
    });

    // The write answers "resolving" and the card polls GET …/portkey/:id
    // until the server settles: resolving, resolving, then connected with a
    // linked provider.
    const dpStates = ['resolving', 'resolving', 'connected'];
    let dpGets = 0;
    await page.route(/\/api\/models\/gateways\/portkey\/portkey-gateway-dp\?/, async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, gatewayId: 'portkey-gateway-dp', resolution_started: true, state: 'resolving' }),
        });
        return;
      }
      const state = dpStates[Math.min(dpGets, dpStates.length - 1)];
      dpGets += 1;
      const gateway = Object.assign({}, gwResolving, { state },
        state === 'connected' ? { providers: [{ row_id: 'r1', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 7, models_preview: ['claude-opus-5'], truncated: false }] } : {});
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, gateway }) });
    });

    // The write on this gateway is answered 502 with a Memda-shaped error —
    // the card shows it inline, and the panel is never reloaded to get it.
    await page.route(/\/api\/models\/gateways\/portkey\/portkey-gateway-fail\?/, async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Memda unavailable: boom' }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, gateway: gwFail }) });
    });

    await landOnGateways(page);
    const overviewAfterLoad = overviewFetches;

    const dpCard = page.locator('[data-portkey-gateway-card="portkey-gateway-dp"]');
    await dpCard.locator('[data-portkey-action="disable"]').click();
    await expect(dpCard.locator('[data-gateway-state-sentence]')).toHaveText('Checking the gateway…');
    // The card polls itself — the badge flips to connected within
    // the poll window (2 s x 2 GETs plus the immediate post-write refetch). Both assertions below
    // wait on the card's rendered state, so their deadline is the hang guard (expect.timeout,
    // 60 000), never a verdict-bearing 5 s/10 s: load may slow the poll, it cannot change the text.
    await expect(dpCard.locator('[data-gateway-state-sentence]')).toHaveText('Connected · 7 models');
    // No full panel reload happened to get there.
    expect(overviewFetches).toBe(overviewAfterLoad);

    const failCard = page.locator('[data-portkey-gateway-card="portkey-gateway-fail"]');
    await failCard.locator('[data-portkey-action="disable"]').click();
    await expect(failCard.locator('[data-gateway-action-error]')).toContainText('failed · Memda unavailable: boom');
    // The card is still there, still itself, and the panel still never reloaded.
    await expect(failCard).toBeAttached();
    expect(overviewFetches).toBe(overviewAfterLoad);
  });

  // A Remove answered with a hard failure keeps the card and
  // shows the inline error — the card is not optimistically removed.
  test('a Remove answered 500 keeps the card and shows the inline error', async ({ page }) => {
    const gateway = {
      id: 'portkey-gateway-contoso',
      name: 'Portkey Gateway (contoso)',
      label: 'contoso',
      base_url: 'https://gw.example/v1',
      control_plane_url: 'https://gw.example/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: [],
      integrations: [],
    };
    await stubModelsEndpoints(page, { gateways: [gateway] });
    let overviewFetches = 0;
    await page.route(/\/api\/models\/overview/, async (route) => {
      overviewFetches += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live', providers: [], models: [], gateways: [gateway], health: { providers: {} },
          tier_defaults: {}, defaults: { defaults: [] }, shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        }),
      });
    });
    await page.route(/\/api\/models\/gateways\/portkey\/portkey-gateway-contoso\?/, async (route) => {
      if (route.request().method() !== 'DELETE') { await route.continue(); return; }
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'delete failed' }) });
    });

    page.on('dialog', (dialog) => dialog.accept());
    await landOnGateways(page);
    const overviewAfterLoad = overviewFetches;

    const card = page.locator('[data-portkey-gateway-card="portkey-gateway-contoso"]');
    await card.locator('[data-portkey-action="remove"]').click();

    await expect(card.locator('[data-gateway-action-error]')).toContainText('failed · delete failed');
    // The card survives a failed Remove — it is not optimistically taken away.
    await expect(page.locator('[data-portkey-gateway-card="portkey-gateway-contoso"]')).toHaveCount(1);
    expect(overviewFetches).toBe(overviewAfterLoad);
  });

  // Edit opens the dialog on the SAVED gateway and Save
  // sends exactly one PATCH carrying only what moved. Config ID /
  // Virtual key are gone from the Portkey path entirely — the control-plane
  // URL is the only field inside the Edit-only Advanced disclosure.
  test('Edit opens the dialog prefilled and Save sends one PATCH with only the changed field', async ({ page }) => {
    const gateway = {
      id: 'portkey-gateway-contoso',
      name: 'Portkey Gateway (contoso)',
      label: 'contoso',
      base_url: 'https://gw.example/v1',
      control_plane_url: 'https://cp.example/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: [],
      integrations: [],
    };
    await stubModelsEndpoints(page, { gateways: [gateway] });
    const patches = [];
    await page.route(/\/api\/models\/gateways\/portkey\/portkey-gateway-contoso\?/, async (route) => {
      const method = route.request().method();
      if (method === 'PATCH') {
        patches.push({ method, body: route.request().postDataJSON() });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, gatewayId: 'portkey-gateway-contoso', changed: ['label'], synced: false }),
        });
        return;
      }
      // A successful Save's refreshPortkeyGatewayCard does its own GET —
      // answer it with a full gateway payload, or the card (having no
      // `gateway` to read) would issue a SECOND refetch here.
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, gateway: Object.assign({}, gateway, { label: 'contoso-renamed' }) }),
      });
    });

    await landOnGateways(page);
    await page.locator('[data-portkey-gateway-card="portkey-gateway-contoso"] [data-portkey-action="edit"]').click();

    const dialog = page.locator('#add-provider-dialog');
    await expect(dialog).toContainText('Edit Portkey Gateway');
    await expect(page.locator('#new-provider-label')).toHaveValue('contoso');
    await expect(page.locator('#new-provider-url')).toHaveValue('https://gw.example/v1');
    await expect(page.locator('#new-provider-control-plane-url')).toHaveValue('https://cp.example/v1');
    // The key field is empty and only NAMES the stored key.
    await expect(page.locator('#new-provider-key')).toHaveValue('');
    await expect(page.locator('#new-provider-key')).toHaveAttribute('placeholder', '•••• cdef (leave blank to keep)');
    // Config ID / Virtual key left the Portkey path entirely — the
    // markup is gone, not merely hidden.
    await expect(dialog).not.toContainText('Virtual key');
    await expect(dialog).not.toContainText('Config ID');
    await expect(page.locator('#new-provider-portkey-fields')).toHaveCount(0);

    await page.locator('#new-provider-label').fill('contoso-renamed');
    await page.locator('#btn-save-provider').click();
    await expect(dialog).toHaveCount(0);
    expect(patches).toEqual([{ method: 'PATCH', body: { label: 'contoso-renamed' } }]);
  });

  // The detected credential is read and
  // written server-side — POST /api/models/gateways/import/:detectorId, no
  // dialog, and the section re-renders with the new card from the returned
  // summary.
  test('Import POSTs the generic detector route and the section re-renders with the new card (no dialog)', async ({ page }) => {
    const gateways = [];
    await stubModelsEndpoints(page, { gateways });
    const gatewaySummary = {
      id: 'portkey-gateway-example', name: 'Portkey Gateway (example)', label: 'example',
      host: 'gw.example.internal', base_url: 'https://gw.example.internal/v1',
      enabled: true, state: 'resolving', last_checked_at: null, last_error: null,
      key_masked: '••••cdef', duplicate_of: null, key_scope: {}, needs_data_plane_url: false,
      gateway_model_count: 0, connected: false, resolution: null, providers: [], integrations: [],
      serving: { primary: false, types: [], fallback_for: [] }, key_kind: 'unknown',
    };
    let importCalls = 0;
    let importPath = '';
    // Registered AFTER stubModelsEndpoints' broad '**/api/models/gateways**'
    // stub, so Playwright tries this narrower one first for the import POST;
    // the reload GET falls through to the broad stub, which reads `gateways`
    // live (mutated below), never a second fixed fixture out of sync with it.
    await page.route('**/api/models/gateways/import/**', async (route) => {
      importCalls += 1;
      importPath = new URL(route.request().url()).pathname;
      gateways.push(gatewaySummary);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ gateway: gatewaySummary }) });
    });

    await landOnGateways(page);
    await page.getByRole('button', { name: 'Import Example gateway' }).click();

    await expect(page.locator('#add-provider-dialog')).toHaveCount(0);
    await expect(page.locator('[data-portkey-gateway-card="portkey-gateway-example"]')).toBeAttached();
    expect(importCalls).toBe(1);
    expect(importPath).toBe('/api/models/gateways/import/example-gateway');
  });

  // "show all" no longer fetches a capped list
  // into the card. It opens the Model Catalog tab filtered to that
  // integration — no per-provider model fetch, no panel reload.
  test('show all opens the Model Catalog tab filtered to that integration, with no in-place model fetch', async ({ page }) => {
    const gateway = {
      id: 'portkey-gateway-contoso',
      name: 'Portkey Gateway (contoso)',
      label: 'contoso',
      base_url: 'https://gw.example/v1',
      control_plane_url: 'https://gw.example/v1',
      enabled: true,
      state: 'connected',
      last_error: null,
      key_masked: '••••cdef',
      duplicate_of: null,
      key_scope: {},
      providers: [
        { row_id: 'r1', slug: 'anthropic-prod', name: 'Anthropic', type: 'anthropic', enabled: true, model_count: 30, models_preview: ['claude-model-0', 'claude-model-1'], truncated: true },
      ],
      integrations: [],
    };
    await stubModelsEndpoints(page, { gateways: [gateway] });
    let overviewFetches = 0;
    await page.route(/\/api\/models\/overview/, async (route) => {
      overviewFetches += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live', providers: [], models: [], gateways: [gateway], health: { providers: {} },
          tier_defaults: {}, defaults: { defaults: [] }, shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
        }),
      });
    });
    let modelListFetches = 0;
    await page.route(/\/api\/models\/gateways\/portkey\/portkey-gateway-contoso\/models\?/, async (route) => {
      modelListFetches += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, models: [] }) });
    });

    await landOnGateways(page);
    const overviewAfterLoad = overviewFetches;

    const card = page.locator('[data-portkey-gateway-card="portkey-gateway-contoso"]');
    const providerRow = card.locator('[data-gateway-provider="anthropic-prod"]');
    await expect(providerRow.locator('[data-provider-models]')).toContainText('claude-model-0 · claude-model-1');
    await providerRow.locator('[data-portkey-show-all="anthropic-prod"]').click();

    // The Model Catalog section tab is selected and the one search box carries the integration's name.
    await expect(page.locator('[data-models-section-tab="catalog"]')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#models-search')).toHaveValue('Anthropic');
    expect(modelListFetches).toBe(0);
    expect(overviewFetches).toBe(overviewAfterLoad);
  });

  // The Routing tab's route-groups table collapses generated
  // route groups sharing targets into one family row instead of one row
  // per model. Seeded the same way as the Gateways tests above — narrow
  // per-endpoint route interception, never a real gateway.
  test('Routing tab collapses generated route groups sharing targets into a family row', { tag: '@smoke' }, async ({ page }) => {
    const routeGroups = [
      {
        id: 'rg:openai:gpt-5.6-sol', vendorType: 'openai', modelId: 'gpt-5.6-sol', source: 'generated', enabled: true,
        strategy: { mode: 'fallback' },
        targets: [{ provider_row_id: 'openai-a', slug: 'openai-marketplace' }, { provider_row_id: 'openai-b', slug: 'openai-portkey' }],
      },
      {
        id: 'rg:openai:gpt-5.6-mini', vendorType: 'openai', modelId: 'gpt-5.6-mini', source: 'generated', enabled: true,
        strategy: { mode: 'fallback' },
        targets: [{ provider_row_id: 'openai-a', slug: 'openai-marketplace' }, { provider_row_id: 'openai-b', slug: 'openai-portkey' }],
      },
    ];
    await page.route('**/api/models/route-groups**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ groups: routeGroups }) });
    });

    await page.addInitScript(() => {
      try { localStorage.setItem('ctm_models_section_tab', 'routing'); } catch (_) {}
    });
    await openCTM(page, { hash: 'models' });

    const routeGroupsPanel = page.locator('#models-route-groups');
    await expect(routeGroupsPanel).toBeAttached();
    await expect(routeGroupsPanel.locator('[data-route-family-toggle]')).toHaveCount(1, { timeout: 0 });
    await expect(routeGroupsPanel).toContainText('2 models');
    await expect(routeGroupsPanel.locator('[data-route-group-delete]')).toHaveCount(0);

    // Expand the family so real DOMPurify sees the member-row markup
    // (not just the collapsed family row) — the fix's querySelectorAll wiring
    // depends on it, and a real browser is the only
    // place that would have thrown on the old malformed selector.
    await routeGroupsPanel.locator('[data-route-family-toggle]').click();
    const memberRows = routeGroupsPanel.locator('[data-route-family-member]');
    await expect(memberRows).toHaveCount(2, { timeout: 0 });
    for (const row of await memberRows.all()) {
      await expect(row).toBeVisible();
    }
  });
});

// The rewritten session usage page reads the schema-3 usage-ledger read
// model — four tabs (Tasks default, canonical Prompts, Agents tree, Models sums) and no horizontal page
// scroll at phone or desktop width. Gated here (smoke) because the page is also driven by
// pane-presentation-owner.spec.js, which is not in a gated project.
function ledgerUsagePayload(over = {}) {
  const self = 'claude-root';
  const zero = { calls: 0, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 0, unpriced_calls: 0, first_ts: null, last_ts: null };
  const linkedTotals = { calls: 3, input: 110, output: 22, output_lower_bound: 0, cache_read: 5, cache_write_5m: 1, cache_write_1h: 0, reasoning: 0, cost_micros: 1700000, unpriced_calls: 0, first_ts: 2000, last_ts: 3100 };
  const pendingTotals = { calls: 2, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: null, unpriced_calls: 2, first_ts: 2500, last_ts: 2500 };
  const unlinkedTotals = { calls: 1, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 100000, unpriced_calls: 0, first_ts: 1500, last_ts: 1500 };
  // HAND-TOTALLED: the three rendered prompt rows (3 + 0 + 2) plus the one unlinked divider call
  // ARE the session total, so the page's accounting summary is a statement about these facts.
  const totals = { calls: 6, input: 120, output: 24, output_lower_bound: 0, cache_read: 5, cache_write_5m: 1, cache_write_1h: 0, reasoning: 0, cost_micros: 1800000, unpriced_calls: 2, first_ts: 1500, last_ts: 3100 };
  const models = [{ model: 'claude-sonnet-5', ...linkedTotals }];
  const turns = [
    { turn_key: 'canonical:turn-1', canonical_turn_id: 'turn-1', provider_session_id: self, prompt_id: 'p-1', position_key: '0001', ts: 3000, kind: 'human', preview: 'Ledger prompt one', text_truncated: false, identity_basis: 'canonical', source_refs: [{ session_id: self, prompt_id: 'p-1' }], attribution_status: 'linked', totals_partial: false, content_fingerprint: 'c'.repeat(64), rule_relation: 'starts_new_task', rule_source: 'first', predecessor_turn_key: null, totals: linkedTotals, models },
    // A GENUINE zero-call human: it carries its own qualified source ref (so it is linked and its
    // measured zero is a real zero, not an unproven blank), and no calls at all.
    { turn_key: 'canonical:turn-zero', canonical_turn_id: 'turn-zero', provider_session_id: self, prompt_id: 'p-zero', position_key: '0002', ts: 4000, kind: 'human', preview: 'Latest canonical prompt without calls', text_truncated: false, identity_basis: 'canonical', source_refs: [{ session_id: self, prompt_id: 'p-zero' }], attribution_status: 'linked', totals_partial: false, content_fingerprint: 'd'.repeat(64), rule_relation: 'starts_new_task', rule_source: 'own', predecessor_turn_key: 'canonical:turn-1', totals: zero, models: [] },
    // A row still awaiting its source link: its measured calls stay visible, its price is unknown, and
    // the page says both.
    { turn_key: 'canonical:turn-pending', canonical_turn_id: 'turn-pending', provider_session_id: self, prompt_id: 'p-pending', position_key: '0003', ts: 2500, kind: 'human', preview: 'Prompt awaiting a source link', text_truncated: false, identity_basis: 'canonical', source_refs: [], attribution_status: 'pending', totals_partial: false, content_fingerprint: 'e'.repeat(64), rule_relation: 'starts_new_task', rule_source: 'own', predecessor_turn_key: null, totals: pendingTotals, models: [{ model: 'claude-sonnet-5', calls: 2, unpriced_calls: 2 }] },
  ];
  return Object.assign({
    schema_version: 3,
    session_id: 'usage-1',
    revision: 17, scope_fingerprint: 'a'.repeat(64), totals, last_context: null, payload_omitted: [],
    task_grouping: { mode: 'heuristics', status: 'unconfigured', configured: false, route: null, pending: 0, ready: 0 },
    task_projection: { turns, tasks: turns.map(turn => ({ task_key: turn.turn_key, head_turn_key: turn.turn_key, turn_keys: [turn.turn_key], prompt_count: 1, nudge_count: 0, ts: turn.ts, preview: turn.preview, totals: turn.totals, models: turn.models, attribution_status: turn.attribution_status, totals_partial: turn.totals_partial })),
      unlinked: [{ reason: 'non_prompt_turn', totals: unlinkedTotals, models: [{ model: 'claude-sonnet-5', calls: 1 }] }],
      attribution: { session_calls: 6, linked_calls: 5, unlinked_calls: 1, omitted_calls: 0, complete: true, reasons: [],
        pending_calls: 2, pending_turns: 1, known_cost_micros: 1800000, unpriced_calls: 2,
        metrics: { calls: { session: 6, linked: 5, unlinked: 1, omitted: 0 }, input: { session: 120, linked: 120, unlinked: 0, omitted: 0 } },
        mismatched_metrics: [], unavailable_metrics: [] },
      revision: 3, fingerprint: 'b'.repeat(64), complete: true, canonical_available: true, truncated: false, ambiguous_count: 0, pending_count: 0 },
    scope: { provider_sessions: [{ session_id: self, provider: 'claude', ctm_session_id: 'usage-1', role: 'self' }], delegated_ctm_sessions: [], missing_mappings: [], scope_truncated: false },
    coverage: { complete: true, files_total: 2, files_current: 2, files_error: 0, bytes_total: 20, bytes_read: 20, skipped_lines: 0, expected_source_count: 2, discovered_source_count: 2, missing_source_count: 0, stale_source_count: 0, unknown_source_count: 0, last_observed_at: '2026-10-15T00:00:00Z', backfill: null },
    rollup: [
      { session_id: self, prompt_id: 'p-1', agent_id: '', model: 'claude-sonnet-5', calls: 2, input: 100, output: 20, output_lower_bound: 0, cache_read: 5, cache_write_5m: 1, cache_write_1h: 0, reasoning: 0, cost_micros: 1500000, unpriced_calls: 0, first_ts: 3000, last_ts: 3100 },
      { session_id: self, prompt_id: '', agent_id: 'sub-1', model: 'claude-sonnet-5', calls: 1, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 200000, unpriced_calls: 0, first_ts: 2000, last_ts: 2000 },
      { session_id: self, prompt_id: 'p-pending', agent_id: '', model: 'claude-sonnet-5', calls: 2, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: null, unpriced_calls: 2, first_ts: 2500, last_ts: 2500 },
      { session_id: self, prompt_id: 'p-divider', agent_id: '', model: 'claude-sonnet-5', calls: 1, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 100000, unpriced_calls: 0, first_ts: 1500, last_ts: 1500 },
    ],
    rollup_truncated: false,
    prompts: [{ session_id: self, prompt_id: 'p-1', ts: 3000, preview: 'Ledger prompt one' },
      { session_id: self, prompt_id: 'p-zero', ts: 4000, preview: 'Latest canonical prompt without calls' },
      { session_id: self, prompt_id: 'p-pending', ts: 2500, preview: 'Prompt awaiting a source link' }],
    agents: [{ session_id: self, agent_id: 'sub-1', parent_agent_id: '', parent_tool_use_id: 'tool-1', agent_type: 'Explore', description: 'Scans files', spawn_prompt_id: 'p-1' }],
    reported: [{ session_id: self, total_cost_usd: 1.6, model_usage: {} }],
    price_version: 'v1',
    pricing_status: { version: 'v1', repricing: false, repriced_total: 4, available: true },
  }, over);
}
const ledgerCallsPage = { revision: 17, scope_fingerprint: 'a'.repeat(64), calls: [
  { call_key: 'k1', provider: 'claude', session_id: 'claude-root', agent_id: '', prompt_id: 'p-1', ts: 3100, model: 'claude-sonnet-5', input: 50, output: 10, cache_read: 2, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, output_final: 1, basis: 'api', cost_micros: 800000, price_version: 'v1' },
  { call_key: 'k2', provider: 'claude', session_id: 'claude-root', agent_id: '', prompt_id: 'p-1', ts: 3000, model: 'claude-sonnet-5', input: 50, output: 10, cache_read: 3, cache_write_5m: 1, cache_write_1h: 0, reasoning: 0, output_final: 1, basis: 'api', cost_micros: 700000, price_version: 'v1' },
  { call_key: 'k3', provider: 'claude', session_id: 'claude-root', agent_id: 'sub-1', prompt_id: '', ts: 2000, model: 'claude-sonnet-5', input: 10, output: 2, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, output_final: 1, basis: 'api', cost_micros: 200000, price_version: 'v1' },
], next: null };

test('schema-3 usage page renders four tabs, Tasks by default, and the agents tree with no horizontal scroll', async ({ page }) => {
  const consoleErrors = collectConsoleErrors(page);
  let callsReads = 0;
  await page.route('**/api/sessions**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/sessions/standup') return route.fulfill({ json: { sessions: [{ id: 'usage-1', title: 'Ledger session' }] } });
    if (url.pathname.endsWith('/usage/calls')) { callsReads += 1; return route.fulfill({ json: ledgerCallsPage }); }
    if (url.pathname.endsWith('/usage')) return route.fulfill({ json: ledgerUsagePayload() });
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'unhandled' }) });
  });
  const { port } = getServerInfo();
  for (const width of [390, 1280]) {
    const beforeCalls = callsReads;
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`http://127.0.0.1:${port}/usage.html?session_id=usage-1`);
    const usage = page.locator('#usage');
    await expect(usage).toHaveAttribute('aria-busy', 'false');
    await expect(usage.getByRole('tab', { name: 'Tasks', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(usage.getByRole('tab')).toHaveCount(4);
    expect(callsReads, 'collapsed call details do not fetch').toBe(beforeCalls);
    await expect(usage.locator('[data-chip="coverage"]')).toHaveText('2 of 2 files');
    await expect(usage.locator('[data-reported]')).toContainText('Claude Code reports');
    await expect(usage.locator('[data-prompt-toggle]')).toHaveCount(3); // native child counts under p-1; the zero-call human and the pending row stay visible
    await expect(usage.locator('[data-task-toggle]')).toHaveCount(0); // singleton tasks have no redundant group header
    await expect(usage).toContainText('Latest canonical prompt without calls');
    // Default presentation is latest-started first (turn-zero 4000 > turn-1 3000 > turn-pending 2500).
    await expect(usage.locator('[data-prompt-toggle]').first()).toHaveAttribute('data-prompt-toggle', 'canonical:turn-zero');
    const firstPrompt = usage.locator('tr[data-prompt="canonical:turn-1"]');
    await expect(firstPrompt.locator('[data-label="Calls"]')).toHaveText('3');
    await expect(firstPrompt.locator('[data-label="Input without read hit"]')).toHaveText('111');
    await expect(firstPrompt.locator('[data-label="Output"]')).toHaveText('22');
    await expect(firstPrompt.locator('[data-label="Cost"]')).toHaveText('$1.70');
    const zeroPrompt = usage.locator('tr[data-prompt="canonical:turn-zero"]');
    await expect(zeroPrompt.locator('[data-label="Calls"]')).toHaveText('0');
    // A linked zero-call human is a MEASURED zero and keeps its $0.00...
    await expect(zeroPrompt.locator('[data-label="Cost"]')).toHaveText('$0.00');
    // ...while a row whose source link is still pending never asserts free use.
    const pendingPrompt = usage.locator('tr[data-prompt="canonical:turn-pending"]');
    await expect(pendingPrompt).toContainText('Attribution pending');
    await expect(pendingPrompt.locator('[data-label="Calls"]')).toHaveText('2');
    await expect(pendingPrompt.locator('[data-label="Cost"]')).toContainText('2 unpriced');
    await expect(pendingPrompt.locator('[data-label="Cost"]')).not.toContainText('$0.00');
    // The accounting summary reconciles the displayed rows with the session total, names the
    // missing link reason in the user's language, and keeps the diagnostic code in the details.
    await expect(usage.locator('[data-accounting-totals]')).toContainText('5 calls attributed');
    await expect(usage.locator('[data-accounting-totals]')).toContainText('1 call not yet linked');
    await expect(usage.locator('[data-accounting-pending]')).toContainText('2 calls sit on a prompt row whose source link is still pending');
    await expect(usage.locator('[data-accounting-reasons]')).toContainText('/clear or /compact boundary turn (1 call)');
    await expect(usage.locator('[data-accounting-codes]')).toContainText('non_prompt_turn');
    // The unlinked bucket keeps every measured value and its mobile labels.
    const unlinkedRow = usage.locator('tr.unlinked');
    await expect(unlinkedRow.locator('[data-label="Calls"]')).toHaveText('1');
    await expect(unlinkedRow.locator('[data-label="Input without read hit"]')).toHaveText('0');
    await expect(unlinkedRow.locator('[data-label="Output"]')).toHaveText('0');
    await expect(unlinkedRow.locator('[data-label="Cost"]')).toHaveText('$0.10');
    await expect(unlinkedRow.locator('[data-label="Models"]')).toContainText('claude-sonnet-5');
    // Pricing evidence is reported separately from discovery and attribution.
    await expect(usage.locator('[data-pricing="partial"]')).toContainText('2 calls have no pricing evidence');
    await expect(usage.locator('[data-pricing="partial"]')).toContainText('claude-sonnet-5');
    // The affected-model label names the CALLS, never a catalog/rate miss.
    await expect(usage.locator('[data-pricing="partial"]')).toContainText('Models with unpriced calls: claude-sonnet-5');
    await expect(usage.locator('[data-pricing="partial"]')).not.toContainText('without a recorded rate');
    await expect(usage.getByRole('button', { name: 'Jev', exact: true })).toBeDisabled();
    await expect(usage).toContainText('No Jev route is available.');
    await expect(usage.getByRole('link', { name: 'AI Providers', exact: true })).toHaveAttribute('href', '/#models');
    await usage.getByRole('tab', { name: 'Prompts', exact: true }).click();
    await expect(usage.locator('[data-prompt-toggle]')).toHaveCount(3);
    await expect(usage.locator('[data-accounting-totals]')).toContainText('5 calls attributed');
    await usage.getByRole('tab', { name: 'Agents' }).click();
    await expect(usage.locator('.agent-node[data-agent=""]')).toHaveCount(1);
    await expect(usage.locator('.agent-node[data-agent="sub-1"]')).toHaveText(/Scans files/);
    await usage.getByRole('tab', { name: 'Models' }).click();
    await expect(usage.locator('tr[data-model="claude-sonnet-5"]')).toHaveText(/claude-sonnet-5/);
    await usage.locator('details.calls > summary').click();
    await expect(usage.locator('tr[data-call]')).toHaveCount(3);
    expect(callsReads).toBeGreaterThan(beforeCalls);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `no horizontal page scroll at ${width}px`).toBeLessThanOrEqual(0);
  }
  expect(consoleErrors.map((entry) => entry.text), 'schema-3 usage page has no console errors').toEqual([]);
});

test('schema-3 usage page: a 503 usage_ledger_unavailable shows Retry and Retry renders the rows', async ({ page }) => {
  let usageReads = 0;
  await page.route('**/api/sessions**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/sessions/standup') return route.fulfill({ json: { sessions: [{ id: 'usage-1', title: 'Ledger session' }] } });
    if (url.pathname.endsWith('/usage/calls')) return route.fulfill({ json: ledgerCallsPage });
    if (url.pathname.endsWith('/usage')) {
      usageReads += 1;
      if (usageReads === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'usage_ledger_unavailable', reason: 'ledger is being built' }) });
      return route.fulfill({ json: ledgerUsagePayload() });
    }
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'unhandled' }) });
  });
  const { port } = getServerInfo();
  await page.goto(`http://127.0.0.1:${port}/usage.html?session_id=usage-1`);
  const usage = page.locator('#usage');
  await expect(usage).toContainText('Usage ledger not ready yet (ledger is being built)');
  await expect(usage.getByRole('button', { name: 'Retry' })).toBeVisible();
  await usage.getByRole('button', { name: 'Retry' }).click();
  await expect(usage).toContainText('Ledger prompt one');
  await expect(usage).not.toContainText('Usage ledger not ready yet');
  expect(usageReads).toBeGreaterThanOrEqual(2);
});

