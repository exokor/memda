'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedRegistry } = require('../helpers/paged-registry');
installRenderIsolation(test);

const workflowFixture = {
  id: 'wf_coding-quick-fix', name: 'Coding - quick fix', category: 'coding',
  summary: 'Use for small bug fixes.', version: 1, source: 'template', enabled: true,
  autoMatch: true, matchThreshold: 0.62, defaultPolicy: { type: 'pinned', arm: { tier: 'balanced' } },
  nodes: [{ id: 'reproduce', name: 'Reproduce', phase: 'coding:debug', instruction: 'Reproduce {{request}}.',
    runner: 'memda', toolMode: 'read-only', modelPolicy: { type: 'pinned', arm: { tier: 'balanced' } },
    effort: null, gate: 'auto', maxAttempts: 2, enabled: true }],
};

// The library the routing tab renders. Callers may swap in their own list (the width regression
// below loads one workflow whose fields carry the long content a real install has).
const workflowLibrary = [
  { ...workflowFixture, id: 'wf_coding-design-first', name: 'Coding - design-first' },
  workflowFixture,
  { ...workflowFixture, id: 'wf_research-deep-dive', name: 'Research - deep dive', category: 'research' },
];

// A realistic install's registry: the editor's "Default effort" picker labels each reasoning value
// from the registry row (`_routingEffortValues`), so a model whose value label names what the budget
// buys is ordinary content — and, unlike a bare `<input>`, a `<select>` is intrinsically as wide as
// its widest option on every font.
const longModelRows = [
  { id: 'mdl_migration_review', model_id: 'claude-sonnet-4-6-migration-review-2026-10', display_name: 'Claude Sonnet 4.6 migration review', provider_id: 'anthropic-default', provider_type: 'anthropic', enabled: true,
    reasoning_control: { override_supported: true, values: [{ value: 'xhigh', label: 'Extra high - 90k token budget for long migration trains' }] } },
  { id: 'mdl_infra_planner', model_id: 'gpt-5.3-codex-infrastructure-migration-planner', display_name: 'GPT-5.3 Codex infrastructure migration planner', provider_id: 'openai-default', provider_type: 'openai', enabled: true,
    reasoning_control: { override_supported: true, values: [{ value: 'high', label: 'High - 60k token budget for long migration trains' }] } },
];

// The long content the regression below renders at phone width, in the shape the app's own "New
// workflow" action creates: a long name, summary and category, real budget numbers, no steps, and the
// inherited default policy. A step's or a policy arm's own effort picker is fed by the same registry,
// so keeping them out of the fixture keeps the field grid the only control whose width follows its
// content — which is what the grid fix is about.
const longContentWorkflow = {
  ...workflowFixture,
  id: 'wf_coding-migration-train',
  name: 'Coding - infrastructure migration train',
  summary: 'Use for long-running migrations that touch many repositories and stop for a human verdict before anything lands.',
  category: 'coding:infrastructure-migrations',
  shadowBudgetUsd: 1250.75,
  banditCostLambda: 0.35,
  defaultPolicy: { type: 'inherit' },
  nodes: [],
};

// The routing section's own API surface, as the client calls it: the workflow library
// (`_loadRoutingWorkflows`), the route-group panel the editor sits above (`_loadRouteGroups`), and the
// per-workflow reads (`workflow-insights`, `workflow-suggestions`, `…/bandit`, `…/launch`). CTM
// proxies the whole `/api/models` prefix to Memda (lib/api/memda-bridge.js), and the render harness's
// fake Memda answers only a fixed list of model routes (tests/rendering/helpers/fake-memda-server.js),
// so a routing route the fixture does not serve comes back 404 `not_found` and the panel paints that
// error on the page — which is why the routing surface is asserted clean below.
const ROUTING_API_PREFIXES = ['/api/models/workflows', '/api/models/workflow-', '/api/models/route-groups'];

async function installWorkflowRoutes(page, workflows = workflowLibrary) {
  const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  // The workflow a request names, so every served answer is about the workflow that asked: the id is in
  // the path for the per-workflow reads and in `?workflow=` for insights.
  const requestedWorkflowId = (request) => {
    const url = new URL(request.url());
    const fromPath = /^\/api\/models\/workflows\/([^/]+)/.exec(url.pathname);
    return decodeURIComponent((fromPath && fromPath[1]) || url.searchParams.get('workflow') || (workflows[0] || {}).id || '');
  };
  await page.route('**/api/models/workflows**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/models/workflows') {
      return route.fulfill(json({ workflows }));
    }
    return route.continue();
  });
  await page.route('**/api/models/route-groups**', (route) => route.fulfill(json({ groups: [] })));
  await page.route('**/api/models/workflow-insights**', (route) => route.fulfill(json({ workflowId: requestedWorkflowId(route.request()), cells: [], funnel: {} })));
  await page.route('**/api/models/workflow-suggestions**', (route) => route.fulfill(json({ suggestions: [] })));
  await page.route('**/api/models/workflow-suggestion-history**', (route) => route.fulfill(json({ events: [] })));
  await page.route('**/api/models/workflows/*/bandit**', async route => {
    const review = route.request().method() === 'POST' ? route.request().postDataJSON()?.readiness : null;
    return route.fulfill(json({
      history: [],
      readiness: {
        workflowId: requestedWorkflowId(route.request()), phaseBStartedAt: '2026-06-01T00:00:00.000Z', phaseBLiveDays: 42,
        minimumPhaseBDays: 28, propensityVerified: review?.propensityVerified === true,
        implicitSignalsVerified: review?.implicitSignalsVerified === true,
        ipsSanityChecked: review?.ipsSanityChecked === true, reviewedBy: review ? 'local-user' : '',
        reviewedAt: review ? '2026-07-13T00:00:00.000Z' : '', ready: !!review,
      },
    }));
  });
  await page.route('**/api/models/workflows/*/launch**', (route) => route.fulfill(json({ launch: {
    workflowId: requestedWorkflowId(route.request()), mode: 'suggest', accepted: 8, dismissed: 2, decisions: 10,
    precision: 0.8, minObservations: 20, precisionThreshold: 0.9, ready: false,
  } })));
}

test.describe('Routing workflows', () => {
  test('shows workflow library, editor, policies, and measurements', async ({ page }) => {
    await installWorkflowRoutes(page);
    await openCTM(page);
    // bare `/` 302s to /index.html#setup while needsSetup() is true (lib/api/static.js:39), which replaces the hash; enter via /index.html.
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });

    const routingTab = page.locator('[data-models-section-tab="routing"]');
    await expect(routingTab).toBeVisible();
    await routingTab.click();

    await expect(page.locator('#models-routing-workflows')).toContainText('Coding - design-first');
    await expect(page.locator('#models-routing-workflows')).toContainText('Research - deep dive');
    await expect(page.locator('#models-task-routes')).toBeVisible();

    await page.locator('[data-routing-edit="wf_coding-quick-fix"]').click();
    await expect(page.locator('#routing-workflow-name')).toHaveValue('Coding - quick fix');
    await expect(page.locator('[data-node-field="policy"]').first()).toHaveValue('pinned');
    await expect(page.locator('[data-node-field="effort"]').first()).toContainText('Model default');
    await expect(page.locator('[data-routing-node="0"] [data-node-field="toolMode"]')).toHaveValue('read-only');
    await expect(page.locator('[data-routing-node="0"] [data-node-field="delivery"]')).toHaveValue('');
    await page.locator('[data-routing-node="0"] [data-node-field="policy"]').selectOption('split');
    await expect(page.locator('[data-routing-node="0"] [data-policy-arm]')).toHaveCount(2);
    await expect(page.locator('[data-routing-node="0"] [data-policy-auto]')).not.toBeChecked();
    await expect(page.locator('[data-routing-node="0"] [data-policy-latency-budget]')).toHaveValue('0');
    await expect(page.locator('[data-routing-node="0"] [data-policy-exploration-budget]')).toHaveValue('0');
    await page.locator('[data-routing-default-policy] [data-node-field="policy"]').selectOption('shadow');
    await expect(page.locator('[data-routing-default-policy] [data-policy-arm]')).toHaveCount(2);
    await page.locator('[data-routing-back]').click();

    await page.locator('[data-routing-pill="measurements"]').click();
    await page.locator('[data-routing-load-measure]').click();
    await expect(page.locator('#models-routing-workflows')).toContainText('No measured node runs yet.');
    await expect(page.locator('#models-routing-workflows')).toContainText('$/Mtok');
    await expect(page.locator('#models-routing-workflows')).toContainText('Matched 0');
    await expect(page.locator('#models-routing-workflows')).toContainText('Suggestions appear after two arms');
    await expect(page.locator('[data-routing-launch-mode]')).toHaveValue('suggest');
    await expect(page.locator('[data-routing-launch-mode] option[value="auto"]')).toHaveAttribute('disabled', '');
    await expect(page.locator('#models-routing-workflows')).toContainText('8 accepted · 2 dismissed');
    await expect(page.locator('[data-routing-bandit-preview]')).toBeVisible();
    await expect(page.locator('#models-routing-workflows')).toContainText('Phase B: 42 / 28 days');
    await page.locator('[data-bandit-readiness="propensity"]').check();
    await page.locator('[data-bandit-readiness="signals"]').check();
    await page.locator('[data-bandit-readiness="ips"]').check();
    await page.locator('[data-routing-bandit-readiness-save]').click();
    await expect(page.locator('#models-routing-workflows')).toContainText('Phase C ready');
  });

  test('has no page-level horizontal overflow at phone width', async ({ page }) => {
    await installWorkflowRoutes(page);
    await page.setViewportSize({ width: 393, height: 852 });
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-models-section-tab="routing"]').click();
    await expect(page.locator('#models-routing-workflows')).toContainText('Routing workflows');
    await page.locator('[data-routing-edit="wf_coding-quick-fix"]').click();
    await expect(page.locator('#routing-workflow-shadow-budget')).toBeVisible();
    const overflow = await page.locator('#models-routing-section').evaluate(element => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  // The editor's field grid is `repeat(auto-fit, minmax(150px, 1fr))` and every cell is a
  // `display:grid` label wrapping one control. With `min-width: auto` on the cell the track has to
  // fit the control's intrinsic width, so a field whose content is wider than the track (the effort
  // picker is as wide as its widest option; an `<input>` is ~20 characters whatever it holds) pushes
  // the routing section sideways at phone width. The grid is the cause, so this
  // asserts the geometry of the real editor — the section and the grid, and every field's own box
  // inside the panel's scroll port — never a style string.
  test('keeps the workflow editor grid inside the panel at phone width', async ({ page }) => {
    await installWorkflowRoutes(page, [longContentWorkflow]);
    await page.route('**/api/models/registry**', (route) => fulfillPagedRegistry(route, longModelRows));
    // A routing route the fixture does not serve would render the panel from a failure, so the numbers
    // below could describe an error state instead of the fixture; collect them and assert the surface
    // was clean.
    const routingApiErrors = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 400 && ROUTING_API_PREFIXES.some((prefix) => path.startsWith(prefix))) {
        routingApiErrors.push(`${response.status()} ${path}`);
      }
    });

    await page.setViewportSize({ width: 393, height: 852 });
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#models`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-models-section-tab="routing"]').click();
    // The picker's labels come from the model registry, which the section loads asynchronously; wait on
    // that state (never on a delay) so the editor below renders with the registry's real option labels.
    await page.waitForFunction(() => (window._modelsLastModels || []).length > 0);
    await page.locator(`[data-routing-edit="${longContentWorkflow.id}"]`).click();
    await expect(page.locator('#routing-workflow-shadow-budget')).toBeVisible();
    // The width under test is real: the effort picker carries the registry's long value labels.
    await expect(page.locator('#routing-workflow-effort option[value="xhigh"]')).toHaveText('Extra high - 90k token budget for long migration trains');

    const geometry = await page.evaluate(() => {
      const port = document.querySelector('#models-panel .models-panel-scroll');
      const portRect = port.getBoundingClientRect();
      const section = document.getElementById('models-routing-section');
      // The four fields are the labels of one grid: value -> label -> the grid itself.
      const grid = document.getElementById('routing-workflow-category').parentElement.parentElement;
      const fields = ['routing-workflow-category', 'routing-workflow-effort', 'routing-workflow-shadow-budget', 'routing-workflow-bandit-cost']
        .map((id) => {
          const rect = document.getElementById(id).getBoundingClientRect();
          return { id, left: rect.left, right: rect.right, width: rect.width };
        });
      return {
        portLeft: portRect.left,
        portRight: portRect.right,
        sectionOverflow: section.scrollWidth - section.clientWidth,
        gridOverflow: grid.scrollWidth - grid.clientWidth,
        fields,
      };
    });
    const detail = JSON.stringify(geometry);
    expect(geometry.sectionOverflow, detail).toBeLessThanOrEqual(1);
    expect(geometry.gridOverflow, detail).toBeLessThanOrEqual(1);
    for (const field of geometry.fields) {
      expect(field.left, detail).toBeGreaterThanOrEqual(geometry.portLeft - 1);
      expect(field.right, detail).toBeLessThanOrEqual(geometry.portRight + 1);
      expect(field.width, detail).toBeGreaterThanOrEqual(100);
    }
    // The geometry describes served data: no routing endpoint failed, and nothing on the page reports
    // one. (Before the fixture served `/api/models/route-groups`, the app painted its own 404 body —
    // the literal `not_found` — in red in the route-group panel beneath this form.)
    expect(routingApiErrors, `routing API responses: ${routingApiErrors.join(', ')}`).toEqual([]);
    await expect(page.locator('#models-routing-section')).not.toContainText('not_found');

    // The fix buys the geometry without costing the controls: each stays hit-testable, keyboard
    // reachable and editable.
    const category = page.locator('#routing-workflow-category');
    await category.click();
    await category.press('ControlOrMeta+a');
    await page.keyboard.type('coding:debug');
    await expect(category).toHaveValue('coding:debug');

    const shadowBudget = page.locator('#routing-workflow-shadow-budget');
    await shadowBudget.click();
    await shadowBudget.press('ControlOrMeta+a');
    await page.keyboard.type('42.5');
    await expect(shadowBudget).toHaveValue('42.5');

    for (const id of ['routing-workflow-effort', 'routing-workflow-bandit-cost']) {
      await page.locator(`#${id}`).focus();
      await expect(page.locator(`#${id}`)).toBeFocused();
    }

    await page.screenshot({ path: test.info().outputPath('routing-workflow-grid-phone.png') });
  });
});
