'use strict';

// Identity surface ("Rendering:
// Edit Z.AI modal 'also offered via'; pending panel; policy sentence") — the ONE
// thing that needs a real DOM/CSS cascade for the new public/js/app/models-identity.js
// surfaces. Everything else (grouping/sentence-builder pure logic) has fast,
// browser-free coverage in tests/models-identity-picker.test.js.
//
// Follows tests/rendering/scenarios/models-gateways.spec.js's convention exactly:
// every /api/models/* endpoint is answered by page.route() interception against
// the harness's own dev CTM instance (getBaseURL(), never 3456/3457) — this
// never boots or reaches a real Memda. The identity feed, the pending-proposal
// list, and the confirm/reject/rebuild writes are ALL stubbed the same way; no
// fixture registry DB and no real POST /api/models/identity/rebuild round-trip
// against a live Memda was exercised, because this rendering harness has no
// mechanism (here or in any sibling spec) to boot a second, isolated Memda
// process alongside the dev CTM server — every existing spec that touches
// /api/models/* (models-gateways.spec.js, models-page.spec.js, the whole
// memda-session-*.spec.js family) stubs the network layer instead. That is
// exactly what proves the CLIENT contract (read the feed, group by
// identity_id, render the sentence) without also re-proving the SERVER
// contract (the rebuild/verify pipeline), which is packages/agent/tests*'s job
// and already has its own real-DB coverage (packages/agent/tests-integration/
// model-registry-write-invariant.test.js et al).

const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedRegistry, fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
// The identity-feed stub below runs the REAL server
// builder (groupIdentityRoutes) against raw fixture rows at request time,
// keyed off the SAME maker/identity_id query params the real
// http/model-identity-routes.js reads -- never a hand-typed
// {identities:[{routes:[...]}]} shape. This harness still can't boot a
// second, isolated Memda alongside the dev CTM instance (see the header
// comment below), so the network layer is still stubbed; what changed is
// that the stub's BODY is now produced by production code, not typed by
// hand, so it can never drift from the ruled server contract (an
// unfiltered request gets summaries with no routes[]; a maker/identity_id
// filter gets routes[] on a narrow set).
const { groupIdentityRoutes } = require('@memda/agent/lib/model-registry-public-row');
installRenderIsolation(test);

function json(body) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) };
}

// Mirrors models-gateways.spec.js's stubModelsEndpoints — every Models-tab
// endpoint the providers/gateways pages touch, stubbed in one place.
async function stubModelsEndpoints(page, { gateways = [], providers = [], models = [], identityRows = null, policyByMaker = {}, pending = null } = {}) {
  await page.route('**/api/models/overview**', (route) => route.fulfill(json({
    source: 'live', providers, models, gateways,
    health: { providers: {} }, tier_defaults: {}, defaults: { defaults: [] },
    shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
  })));
  await page.route('**/api/models/gateways**', (route) => route.fulfill(json({
    gateways, sync: { last_run_at: '', last_success_at: '', last_error: '' },
  })));
  // The Gateways section renders one Import button per DETECTED
  // credential from the plugin-host detector list, and imports through the ONE
  // generic route — a NEUTRAL fixture detector (no company term) stands in.
  await page.route('**/api/setup/detected-credentials**', (route) => route.fulfill(json({
    detectors: [{ id: 'example-gateway', label: 'Example gateway', provider: 'anthropic', authMethod: 'api_key', gateway: 'portkey', detected: true, source: 'Example gateway', baseUrl: 'https://gw.example/v1', headers: {} }],
    authMethods: [],
  })));
  await page.route('**/api/models/gateways/import/**', (route) => route.fulfill({ ...json({ error: 'detected credential not found: example-gateway' }), status: 404 }));
  await page.route('**/api/models/providers**', (route) => route.fulfill(json({ providers })));
  await page.route('**/api/models/registry**', (route) => fulfillPagedRegistry(route, models));
  await page.route('**/api/models/health**', (route) => route.fulfill(json({ providers: {} })));
  await page.route('**/api/models/tier-defaults**', (route) => route.fulfill(json({ defaults: [] })));
  await page.route('**/api/models/defaults**', (route) => route.fulfill(json({ defaults: [] })));
  // The names-check field reads its stored value from the strict_tasks entry of
  // GET /api/models/roles — stubbed so the picker mounts on a known choice and no real
  // request reaches the dev instance.
  await page.route('**/api/models/roles**', (route) => route.fulfill(json({ roles: [], strict_tasks: [] })));
  await page.route('**/api/models/shadow-config**', (route) => route.fulfill(json({ shadow: { enabled: false, models: [] }, counts: {} })));
  await page.route('**/api/models/scorecard**', (route) => route.fulfill(json({ scorecard: [], benchmarks: [], benchmarkCoverage: null })));
  await page.route('**/api/models/promotion-log**', (route) => route.fulfill(json({ log: [] })));
  await page.route('**/api/models/training-reviews**', (route) => route.fulfill(json({ results: [], total: 0 })));
  if (identityRows) {
    await page.route('**/api/models/identity?*', (route) => {
      const reqUrl = new URL(route.request().url());
      const maker = reqUrl.searchParams.get('maker');
      const family = reqUrl.searchParams.get('family');
      const identityId = reqUrl.searchParams.get('identity_id');
      // Mirrors identityGroupedProjection's own filter resolution
      // (http/model-identity-routes.js): any of maker/family/identity_id
      // present switches groupIdentityRoutes into its routes-bearing
      // shape on a narrowed set; none present is the unfiltered SUMMARY
      // shape the ruled server contract requires.
      // policyByMaker is the per-maker route policy the server reads once per request (the
      // Access Route control is per maker and only shown when the maker has a gateway route).
      route.fulfill(json(groupIdentityRoutes(identityRows, { maker, family, identityId, policyByMaker })));
    });
  }
  if (pending) {
    await page.route('**/api/models/identity/pending**', (route) => route.fulfill(json(pending)));
  }
}

// zai/glm-5.2 servable direct (zai-default) AND via two Portkey Modal
// tenants (fp8); zai/glm-5 servable ONLY via bedrock/vertex/fireworks — no
// zai-direct route at all, which is exactly the case the maker-filtered
// "also offered via" block exists to surface. Its own roster.
// Gateway-hosted rows carry `source: 'portkey'` and a `provider_name`, the two
// fields the grouped projection turns into `connection_kind` and the route label
// (`Portkey · <name>`); a bare row is a direct route.
const RAW_IDENTITY_ROWS = [
  { registry_id: 'r-zai-glm52', provider_id: 'zai-default', provider_type: 'zai', provider_name: 'Z.AI', model_id: 'glm-5.2', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', kind: 'model', status: 'confirmed', confidence: 1, servable: ['anthropic'], circuit: 'closed', variant: '' },
  { registry_id: 'r-modal-a', provider_id: 'portkey-modal-a', provider_type: 'modal', provider_name: 'Portkey Modal (tenant a)', source: 'portkey', model_id: 'glm-5-2-fp8', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', kind: 'model', status: 'confirmed', confidence: 0.9, servable: ['anthropic'], circuit: 'closed', variant: 'fp8' },
  { registry_id: 'r-modal-b', provider_id: 'portkey-modal-b', provider_type: 'modal', provider_name: 'Portkey Modal (tenant b)', source: 'portkey', model_id: 'glm-5-2-fp8', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '', display_name: 'GLM 5.2', kind: 'model', status: 'confirmed', confidence: 0.9, servable: ['anthropic'], circuit: 'closed', variant: 'fp8' },
  { registry_id: 'r-bedrock', provider_id: 'bedrock-1', provider_type: 'bedrock', provider_name: 'Bedrock', source: 'portkey', model_id: 'zai.glm-5', identity_id: 'zai/glm-5', maker: 'zai', family: 'glm', version: '5', tier: '', display_name: 'GLM 5', kind: 'model', status: 'confirmed', confidence: 1, servable: ['anthropic'], circuit: 'closed', variant: '' },
  { registry_id: 'r-vertex', provider_id: 'vertex-1', provider_type: 'vertex-ai', provider_name: 'Vertex AI', source: 'portkey', model_id: 'glm-5-maas', identity_id: 'zai/glm-5', maker: 'zai', family: 'glm', version: '5', tier: '', display_name: 'GLM 5', kind: 'model', status: 'confirmed', confidence: 1, servable: ['anthropic'], circuit: 'closed', variant: '' },
  { registry_id: 'r-fireworks', provider_id: 'fireworks-1', provider_type: 'fireworks-ai', provider_name: 'Fireworks AI', source: 'portkey', model_id: 'accounts/fireworks/models/glm-5', identity_id: 'zai/glm-5', maker: 'zai', family: 'glm', version: '5', tier: '', display_name: 'GLM 5', kind: 'model', status: 'confirmed', confidence: 1, servable: ['anthropic'], circuit: 'closed', variant: '' },
];

async function landOnModelsProviders(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('ctm_models_section_tab', 'providers'); } catch (_) {}
  });
  await openCTM(page, { hash: 'models' });
}

async function landOnModelsGateways(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('ctm_models_section_tab', 'gateways'); } catch (_) {}
  });
  await openCTM(page, { hash: 'models' });
}

test.describe('client identity surface', () => {
  test('Edit Z.AI modal lists "also offered via" for GLM 5.2 (Portkey Modal) and GLM 5 (Bedrock/Vertex AI/Fireworks AI)', async ({ page }) => {
    const providers = [
      { id: 'zai-default', name: 'Z.AI', type: 'zai', auth_method: 'api_key', enabled: 1, has_key: true, is_default_instance: true, connection_kind: 'api_key', route_policy: 'auto' },
    ];
    await stubModelsEndpoints(page, { providers, identityRows: RAW_IDENTITY_ROWS });
    await landOnModelsProviders(page);

    await page.locator('[data-edit-provider-type="zai"]').click();
    const dialog = page.locator('#edit-provider-dialog');
    await expect(dialog).toBeVisible();

    const alsoOffered = dialog.locator('[data-also-offered-via]');
    // Every web-first assertion in this file used to carry an explicit 5 s/10 s deadline: they
    // decided how much host latency the DOM was allowed, never the verdict. Each falls back
    // to expect.timeout (60 000, tests/rendering/playwright.config.js:28), which is no shorter.
    await expect(alsoOffered).toBeVisible();
    // Every route of each model is listed as `Direct` or
    // `Portkey · <integration>`, the preferred one is marked, the others offer "Use this route".
    await expect(alsoOffered).toContainText('GLM 5.2');
    await expect(alsoOffered).toContainText('Portkey · Portkey Modal (tenant a)');
    await expect(alsoOffered).toContainText('Portkey · Portkey Modal (tenant b)');
    await expect(alsoOffered).toContainText('GLM 5');
    await expect(alsoOffered).toContainText('Portkey · Bedrock');
    await expect(alsoOffered).toContainText('Portkey · Vertex AI');
    await expect(alsoOffered).toContainText('Portkey · Fireworks AI');
    await expect(alsoOffered.locator('[data-route-preferred]')).toHaveCount(2); // one preferred route per model
    await expect(alsoOffered.locator('[data-route-pref-registry]').first()).toContainText('Use this route');
    // GLM 5 has no zai-direct route at all -- it must still appear (the
    // whole point), and its own row must never claim a "via Z.AI" offer.
    const glm5Row = alsoOffered.locator('div', { hasText: 'GLM 5' }).first();
    await expect(glm5Row).not.toContainText('Z.AI');

    // The policy sentence for this provider's current toggle (auto).
    await expect(dialog).toContainText('Auto: direct first; fails over to a gateway route only when direct is out of quota or its circuit is open, and says so.');

    // The block must mount INSIDE the
    // dialog's visible scroll box, directly under the "CTM / Memda
    // default ... N route(s)" section -- not appended past the footer
    // buttons and clipped. Assert the bounding boxes before the
    // screenshot, not just DOM presence.
    const dialogBox = await dialog.boundingBox();
    const alsoOfferedBox = await alsoOffered.boundingBox();
    expect(dialogBox).toBeTruthy();
    expect(alsoOfferedBox).toBeTruthy();
    expect(alsoOfferedBox.y).toBeGreaterThanOrEqual(dialogBox.y);
    expect(alsoOfferedBox.y + alsoOfferedBox.height).toBeLessThanOrEqual(dialogBox.y + dialogBox.height + 1);

    await dialog.screenshot({ path: test.info().outputPath('identity-also-offered-via.png') });
  });

  test('pending panel shows a proposed row with evidence; Confirm and Reject each remove their own row', async ({ page }) => {
    const pending = {
      proposals: [
        {
          registry_id: 'reg-glm-modal-c', provider_type: 'modal', model_id: 'glm5p2-nvfp4-eval', identity_id: 'zai/glm-5.2',
          kind: 'model', status: 'proposed', confidence: 0.86,
          corrections: [{ proposed_json: JSON.stringify({ evidence: [{ kind: 'digits', ref: 'p-as-decimal: 5p2 -> 5.2' }] }) }],
        },
        {
          registry_id: 'reg-glm-modal-d', provider_type: 'modal', model_id: 'glm5p3-eval', identity_id: 'zai/glm-5.3',
          kind: 'model', status: 'proposed', confidence: 0.81, corrections: [],
        },
      ],
    };
    await stubModelsEndpoints(page, { identityRows: RAW_IDENTITY_ROWS, pending });
    let confirmed = null;
    let rejected = null;
    await page.route('**/api/models/identity/reg-glm-modal-c/confirm**', (route) => {
      confirmed = route.request().postDataJSON();
      route.fulfill(json({ ok: true, row: { registry_id: 'reg-glm-modal-c', status: 'confirmed' } }));
    });
    await page.route('**/api/models/identity/reg-glm-modal-d/reject**', (route) => {
      rejected = route.request().method();
      route.fulfill(json({ ok: true, row: { registry_id: 'reg-glm-modal-d', status: 'rejected' } }));
    });

    await landOnModelsGateways(page);

    const panel = page.locator('[data-pending-identity-panel]');
    await expect(panel).toBeVisible();
    const rowC = panel.locator('[data-pending-identity-row="reg-glm-modal-c"]');
    const rowD = panel.locator('[data-pending-identity-row="reg-glm-modal-d"]');
    await expect(rowC).toBeVisible();
    await expect(rowD).toBeVisible();
    await expect(rowC).toContainText('glm5p2-nvfp4-eval');
    await expect(rowC).toContainText('zai/glm-5.2');
    await expect(rowC).toContainText('digits: p-as-decimal: 5p2 -> 5.2');

    await rowC.locator('[data-pending-confirm="reg-glm-modal-c"]').click();
    await expect(rowC).toHaveCount(0);
    expect(confirmed).toEqual({});
    await expect(rowD).toBeVisible(); // Confirm on one row never touches the other.

    await rowD.locator('[data-pending-reject="reg-glm-modal-d"]').click();
    await expect(rowD).toHaveCount(0);
    expect(rejected).toBe('POST');
  });

  // Click Verify, the count changes, then the final totals, no reload.
  // Written against the stubbing pattern above; not run by the author.
  test('verify block: Verify shows "Checking N of M", the count advances, then the final totals appear without a reload', async ({ page }) => {
    await stubModelsEndpoints(page, { identityRows: RAW_IDENTITY_ROWS, pending: { proposals: [] } });
    const pin = { provider_id: 'ollama-local', model_id: 'gemma4:26b', local: true };
    const run = (over) => ({
      started_at: '2026-09-29T10:00:00.000Z', finished_at: null, limit: 20, planned: 3, done: 0,
      proposed: 0, unchanged: 0, disputed: 0, errored: 0, skipped: 0, response_format: 'json_schema', last_error: null, ...over,
    });
    const idleFirst = { state: 'idle', pin, pending_low_confidence: 3, run: null };
    const running1 = { state: 'running', pin, pending_low_confidence: 3, run: run({ done: 1 }) };
    const running2 = { state: 'running', pin, pending_low_confidence: 3, run: run({ done: 2, proposed: 1 }) };
    const idleDone = { state: 'idle', pin, pending_low_confidence: 0, run: run({ done: 3, proposed: 2, unchanged: 1, finished_at: '2026-09-29T10:01:00.000Z' }) };
    let posted = false;
    let polls = 0;
    await page.route('**/api/models/identity/verify/status**', (route) => {
      if (!posted) return route.fulfill(json(idleFirst));
      polls += 1;
      return route.fulfill(json(polls === 1 ? running2 : idleDone));
    });
    await page.route('**/api/models/identity/verify?**', (route) => {
      posted = true;
      route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true, started: true, status: running1 }) });
    });

    await landOnModelsGateways(page);
    const block = page.locator('[data-pending-identity-panel] [data-identity-verify-block]');
    await expect(block).toContainText('ollama-local / gemma4:26b');
    // "Model for checking names" is the shared CtmModelPicker.field, not a
    // <select> — its own trigger is the visible control inside the verify block.
    await expect(block.locator('.ctm-model-field')).toBeVisible();
    await block.locator('[data-identity-verify-run]').click();
    await expect(block).toContainText('Checking 1 of 3');
    await expect(block).toContainText('Checking 2 of 3');
    await expect(block).toContainText('2 proposed, 1 unchanged, 0 disputed, 0 errored');
    await expect(block.locator('[data-identity-verify-run]')).toBeVisible();
  });

  test('session picker merges the 3-route GLM 5.2 identity into one row, "3 routes", never forced under Z.AI', async ({ page }) => {
    // Two Modal tenants outrank the zai-direct route on availability, so the
    // merged row's kept provider is whichever the real rank picks -- the
    // regression this guards is the OLD code forcing EVERY glm-* id to
    // 'zai' by regex regardless of the row's actual (and, here, better-
    // ranked) provider_type.
    const codingCatalogPayload = {
      source: 'catalog',
      generated_at: '2026-09-28T00:00:00.000Z',
      providers: [
        { id: 'zai-default', type: 'zai', status: 'not_checked', coding_count: 1 },
        { id: 'portkey-modal-a', type: 'modal', status: 'not_checked', coding_count: 1 },
        { id: 'portkey-modal-b', type: 'modal', status: 'not_checked', coding_count: 1 },
      ],
      counts: { models: 3, providers: 3, configured_routes: 3, live: 2 },
      models: [
        {
          id: 'zai|glm-5.2', catalog_id: 'zai|glm-5.2', registry_id: 'r-zai-glm52', identity_id: 'zai/glm-5.2',
          model_id: 'glm-5.2', display_name: 'GLM 5.2', provider_type: 'zai', provider_name: 'Z.AI',
          capabilities: ['chat', 'tools'], coding_capable: true, selectable: true,
          route_mode: 'policy', route_policy: 'auto', route_provider_id: 'zai-default',
          availability_state: 'configured', source: 'catalog', enabled: 1, route_count: 1,
        },
        {
          id: 'modal|glm-5-2-fp8-a', catalog_id: 'modal|glm-5-2-fp8-a', registry_id: 'r-modal-a', identity_id: 'zai/glm-5.2',
          model_id: 'glm-5-2-fp8', display_name: 'GLM 5.2 (fp8)', provider_type: 'modal', provider_name: 'Portkey Modal (tenant a)',
          capabilities: ['chat', 'tools'], coding_capable: true, selectable: true,
          route_mode: 'policy', route_policy: 'auto', route_provider_id: 'portkey-modal-a', route_connection_kind: 'portkey',
          availability_state: 'available', live_available: true, source: 'live', enabled: 1, route_count: 1,
        },
        {
          id: 'modal|glm-5-2-fp8-b', catalog_id: 'modal|glm-5-2-fp8-b', registry_id: 'r-modal-b', identity_id: 'zai/glm-5.2',
          model_id: 'glm-5-2-fp8', display_name: 'GLM 5.2 (fp8)', provider_type: 'modal', provider_name: 'Portkey Modal (tenant b)',
          capabilities: ['chat', 'tools'], coding_capable: true, selectable: true,
          route_mode: 'policy', route_policy: 'auto', route_provider_id: 'portkey-modal-b', route_connection_kind: 'portkey',
          availability_state: 'available', live_available: true, source: 'live', enabled: 1, route_count: 1,
        },
      ],
    };
    await page.route('**/api/models/coding-catalog**', (route) => fulfillPagedCodingCatalog(route, codingCatalogPayload));
    await page.route('**/api/models/coding-availability**', (route) => route.fulfill(json(codingCatalogPayload)));

    await openCTM(page);
    const sessionId = 'identity-picker-session';
    await page.evaluate((id) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + id;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(id, {
        meta: { label: 'identity picker', cwd: '/tmp/identity-picker', type: 'memda', agentType: 'memda', model_id: 'fake', model_provider: 'fake' },
        container,
        memdaState: null,
      });
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
      window.MemdaSession.renderSession(id);
      window.activateTab(id);
      state.activeTab = id;
      container.classList.add('active');
    }, sessionId);

    await page.evaluate(() => window.MemdaSession.invalidateModelCache());
    await page.locator(`.memda-model-picker-btn[data-session-id="${sessionId}"]`).first().click();
    await expect(page.locator('.memda-model-popover')).toBeVisible();

    // Exactly one row for the identity -- the three raw rows collapsed into
    // one, not split into a "Z.AI" row and a separate "Portkey Modal" row.
    const rows = page.locator('.memda-model-row', { hasText: 'GLM 5.2' });
    await expect(rows).toHaveCount(1);
    const row = rows.first();
    await expect(row.locator('.memda-model-tag', { hasText: 'routes' })).toHaveText('3 routes');
    // The regression this guards against: the OLD glm-*-forced-to-zai
    // normaliser would have labelled this row "Z.AI" even though two of its
    // three routes -- and the ones with better availability -- are Modal.
    const providerTagText = await row.locator('.memda-model-tag').first().textContent();
    expect(providerTagText).not.toBe('Z.AI');
  });

  // Policy sentence, all three values, via the Edit-provider modal's own
  // toggle (models-providers.js's routeControls block) for three distinct
  // makers so each policy is exercised on a fresh dialog.
  // The policy is the MAKER's (server makers[].route_policy) and the
  // control exists only for a maker with a gateway route — a direct-only maker
  // shows no toggle and no sentence.
  test('the policy sentence under the toggle matches the exact wording for direct, portkey and auto', async ({ page }) => {
    const row = (overrides) => Object.assign({ kind: 'model', status: 'confirmed', confidence: 1, servable: ['anthropic'], circuit: 'closed', variant: '', tier: '' }, overrides);
    const rows = RAW_IDENTITY_ROWS.concat([
      row({ registry_id: 'r-openai-direct', provider_id: 'openai-default', provider_type: 'openai', provider_name: 'OpenAI', model_id: 'gpt-5.5', identity_id: 'openai/gpt-5.5', maker: 'openai', family: 'gpt', version: '5.5', display_name: 'GPT 5.5' }),
      row({ registry_id: 'r-openai-azure', provider_id: 'portkey-azure', provider_type: 'azure-openai', provider_name: 'Azure OpenAI', source: 'portkey', model_id: 'gpt-5.5', identity_id: 'openai/gpt-5.5', maker: 'openai', family: 'gpt', version: '5.5', display_name: 'GPT 5.5' }),
      row({ registry_id: 'r-google-direct', provider_id: 'google-default', provider_type: 'google', provider_name: 'Google', model_id: 'gemini-3-pro', identity_id: 'google/gemini-3-pro', maker: 'google', family: 'gemini', version: '3', display_name: 'Gemini 3 Pro' }),
      row({ registry_id: 'r-google-vertex', provider_id: 'vertex-2', provider_type: 'vertex-ai', provider_name: 'Vertex AI', source: 'portkey', model_id: 'gemini-3-pro', identity_id: 'google/gemini-3-pro', maker: 'google', family: 'gemini', version: '3', display_name: 'Gemini 3 Pro' }),
      row({ registry_id: 'r-anthropic-direct', provider_id: 'anthropic-default', provider_type: 'anthropic', provider_name: 'Anthropic', model_id: 'claude-opus-5', identity_id: 'anthropic/claude-opus-5', maker: 'anthropic', family: 'claude', version: '5', display_name: 'Claude Opus 5' }),
    ]);
    const cases = [
      { type: 'openai', policy: 'direct', sentence: 'Direct: direct routes first; gateway routes are offered, never chosen automatically.' },
      { type: 'google', policy: 'portkey', sentence: 'Gateway: gateway routes first; direct is offered.' },
      { type: 'zai', policy: 'auto', sentence: 'Auto: direct first; fails over to a gateway route only when direct is out of quota or its circuit is open, and says so.' },
    ];
    const policyByMaker = {};
    cases.forEach(({ type, policy }) => { policyByMaker[type] = policy; });
    const providers = cases.map(({ type }) => type).concat(['anthropic']).map((type) => ({
      id: type + '-default', name: type, type, auth_method: 'api_key', enabled: 1, has_key: true,
      is_default_instance: true, connection_kind: 'direct',
    }));
    await stubModelsEndpoints(page, { providers, identityRows: rows, policyByMaker });
    await landOnModelsProviders(page);

    for (const { type, sentence } of cases) {
      await page.locator(`[data-edit-provider-type="${type}"]`).click();
      const dialog = page.locator('#edit-provider-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(sentence);
      await page.locator('#btn-close-edit-provider').click();
      await expect(dialog).toHaveCount(0);
    }

    // A maker with no gateway route has nothing to choose between: no toggle, no sentence.
    await page.locator('[data-edit-provider-type="anthropic"]').click();
    const directOnly = page.locator('#edit-provider-dialog');
    await expect(directOnly).toBeVisible();
    await expect(directOnly.locator('[data-also-offered-via], [data-edit-route-policy]')).toHaveCount(0);
    await expect(directOnly).not.toContainText('routes first');
  });
});

// Launch-policy diagnostics belong in the picker, not the persistent session chrome.
test('disabled native helpers stay explained in the picker without desktop or phone badges', async ({ page }) => {
  const { randomUUID } = require('node:crypto');
  const { installSessionRowRewrite } = require('../helpers/session-row-rewrite');
  const sid = randomUUID();
  const owner = { ctmSessionId: sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 };
  const fact = { value: 'gpt-5.6-terra', selectionKind: 'concrete', source: 'codex:turn-context', observedAtMs: 1000, providerId: null, effort: null, sourceRevision: null };
  const fields = {
    agentType: 'codex', model_owner: owner,
    model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 1 },
    model_state: { ...owner, revision: 1, selection: fact, resolved: fact, lastCompletedTurn: null },
    subagent_pick: { kind: 'unservable', reason: 'codex_lead_not_on_proxy', native_subagents: 'disabled' },
  };
  await installSessionRowRewrite(page, { sessionId: sid, rewriteRow: (row) => Object.assign(row, fields) });
  await page.route(/\/api\/models\/delegate-prefs/, (route) => route.fulfill(json({
    effective: { lane: 'native', model: 'gpt-5.6-terra', source: 'vendor' },
    ladder: [{ rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra' } }],
  })));
  await page.route(/\/api\/models\/coding-catalog/, (route) => route.fulfill(json({ models: [], providers: [], next_page_token: '', total_size: 0 })));
  await page.route(/\/api\/sessions\/[^/]+\/lead-model\/request/, (route) => route.fulfill(json({ request: null })));
  await page.route(/\/api\/sessions\/[^/]+\/lead-model\/options/, (route) => route.fulfill(json({
    ok: true, agent: 'codex', source: 'codex-app-server', expected_owner: owner, intent_revision: 0, intent: null, action_state: 'ready',
    rows: [{ value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', is_default: true }],
  })));
  await openCTM(page);
  await createSession(page, process.execPath, ['-e', 'console.log("NATIVE_HELPER_BADGE_REMOVAL_READY"); setInterval(() => {}, 1000);'], { id: sid, agentType: 'codex' });
  await waitForTerminalOutput(page, 'NATIVE_HELPER_BADGE_REMOVAL_READY', { sessionId: sid });
  const chip = page.locator(`.model-switch-chip[data-session-id="${sid}"]`);
  await expect(chip).toBeVisible();
  expect(await chip.locator('..').locator('.model-chip-native-off').count()).toBe(0);
  await chip.click();
  await page.locator('.ctm-model-picker').getByRole('tab').filter({ hasText: 'Delegate' }).click();
  await expect(page.getByText(/native sub-agents are off for this launch/, { exact: false }).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.route(/\/api\/sessions\/standup(\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const card of body.sessions || []) {
      if (card.id === sid || card.sessionId === sid) Object.assign(card, fields, { agent: 'codex' });
    }
    await route.fulfill({ response, json: body });
  });
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto(new URL('/m/', page.url()).toString());
  const row = page.locator(`[data-open-session="${sid}"]`).first();
  await expect(row).toBeVisible();
  expect(await row.locator('.model-chip-native-off').count()).toBe(0);
  await row.click();
  await expect(page.locator('#detail-meta-toggle')).toBeVisible();
});
