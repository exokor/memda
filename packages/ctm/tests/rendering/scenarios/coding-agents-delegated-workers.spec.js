// @ts-check
// Browser validation of the "Delegated Workers" group at the
// bottom of the Coding Agents tab (public/js/app/models-tab.js's
// renderModelsCodingAgentRoutes, appended before the section's closing tag).
// The pure builders (option-list, value round-trip, default-route
// resolution) already have fast, browser-free unit coverage in
// tests/delegated-workers-ui.test.js — this spec is the ONE thing that needs
// a real DOM: the actual DOMPurify.sanitize()'d <select> rendering, its
// change -> saveModelDefault -> re-render wiring, and the visual layout
// against the mock.
//
// The CTM-skills card replaced
// the per-agent Install/Update (and edited -> Replace) rows with ONE read-only "CTM skills"
// card fed by GET /api/skills/ctm-plugin/status. This spec followed that change: the card tests
// below assert the rows, the per-harness invocation, the shadow line, and that nothing in the
// group is a button -- the click -> POST /api/skills/install-cli scenarios are gone with the
// buttons they drove.
//
// This spec is written for the reviewer to run against a
// real /ctm-dev instance — it is NOT run as part of implementing this change
// (no /ctm-dev instance is started here, and it is gated into the `curated`
// Playwright project, not `smoke`).
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedRegistry } = require('../helpers/paged-registry');
installRenderIsolation(test);

const PROVIDERS = [
  { id: 'prov-anthropic', name: 'Anthropic Direct', type: 'anthropic', enabled: true, auth_method: 'api_key' },
  { id: 'prov-openai', name: 'OpenAI', type: 'openai', enabled: true, auth_method: 'api_key' },
];

const MODELS = [
  { id: 'reg-anthropic-sonnet', provider_id: 'prov-anthropic', provider_type: 'anthropic', provider_name: 'Anthropic Direct', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', enabled: true },
  { id: 'reg-openai-sol', provider_id: 'prov-openai', provider_type: 'openai', provider_name: 'OpenAI', model_id: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol', enabled: true },
];

// GET /api/skills/ctm-plugin/status: the read-only card's whole payload. The plugin ships exactly two skills (fleet-sync
// moved out to the tools repo), and each agent names its canonical invocation per skill --
// /ctm:<name> in Claude Code, $ctm:<name> in Codex, which the card shows with or without a
// shadow. Shadows are spread so each row owns only its own, and each `source` the card has a line for
// appears once: claude holds delegate (the user's own folder, no CTM marker) and sa (CTM's marker plus
// edits CTM never wrote); codex holds sa (CTM's pristine older copy).
const CTM_SKILLS_STATUS = {
  ok: true,
  enabled: true,
  version: '0.10.0+abcdef123456',
  skills: ['delegate', 'sa'],
  agents: {
    claude: {
      lane: 'plugin-dir',
      invocation: { delegate: '/ctm:delegate', sa: '/ctm:sa' },
      failure: null,
      shadows: [
        { name: 'delegate', source: 'user', path: '/home/example-user/.claude/skills/delegate' },
        { name: 'sa', source: 'legacy-edited', path: '/home/example-user/.claude/skills/super-agent' },
      ],
    },
    codex: {
      lane: 'plugin',
      installedVersion: '0.10.0+abcdef123456',
      sync: { action: 'updated', reason: null },
      invocation: { delegate: '$ctm:delegate', sa: '$ctm:sa' },
      failure: null,
      shadows: [
        { name: 'sa', source: 'legacy', path: '/home/example-user/.codex/skills/super-agent' },
      ],
    },
  },
};

// Every Models-tab endpoint renderModelsCodingAgentRoutes's payload load touches, stubbed
// in one place (mirrors models-gateways.spec.js's stubModelsEndpoints) so a case only has
// to vary `defaults` / `proxyStatus` / `skillsStatus`.
// A stateful stand-in for Memda's delegate preferences (GET/PUT/DELETE /api/models/delegate-prefs):
// `rows` is keyed by scope_key ('default:claude' | 'default:codex'); GET answers the effective pick
// (the stored default, else the vendor default) per agent, PUT/DELETE edit `rows` and log the call.
const VENDOR_DELEGATE = { claude: { lane: 'native', model: 'sonnet' }, codex: { lane: 'native', model: 'gpt-5.6-terra' } };
function createDelegatePrefsStub(initialRows = {}) {
  const rows = { ...initialRows };
  const writes = [];
  const effective = (agent) => {
    const row = rows['default:' + agent];
    if (row) return { lane: row.lane, model: row.model, route_id: row.route_id || '', identity_id: row.identity_id || '', display: row.display || '', source: 'default' };
    return { ...VENDOR_DELEGATE[agent], route_id: '', identity_id: '', display: '', source: 'vendor' };
  };
  return {
    rows,
    writes,
    async handle(route) {
      const request = route.request();
      const url = new URL(request.url());
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        rows[body.scope_key] = body;
        writes.push({ method: 'PUT', body });
        return json({ row: body });
      }
      if (request.method() === 'DELETE') {
        const scopeKey = decodeURIComponent(url.pathname.split('/').pop());
        delete rows[scopeKey];
        writes.push({ method: 'DELETE', scope_key: scopeKey });
        return json({ ok: true, deleted: 1 });
      }
      const agent = url.searchParams.get('agent');
      return json({ effective: effective(agent), ladder: [] });
    },
  };
}

async function stubModelsEndpoints(page, { defaults = [], proxyStatus, skillsStatus, delegatePrefs = createDelegatePrefsStub() } = {}) {
  const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/models/overview**', async (route) => route.fulfill(json({
    source: 'live',
    providers: PROVIDERS,
    models: MODELS,
    gateways: [],
    health: { providers: {} },
    tier_defaults: {},
    defaults: { defaults },
    shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
  })));
  await page.route('**/api/models/providers**', async (route) => route.fulfill(json({ providers: PROVIDERS })));
  await page.route('**/api/models/registry**', async (route) => fulfillPagedRegistry(route, MODELS));
  await page.route('**/api/models/health**', async (route) => route.fulfill(json({ providers: {} })));
  await page.route('**/api/models/tier-defaults**', async (route) => route.fulfill(json({ defaults: [] })));
  await page.route('**/api/models/defaults**', async (route) => route.fulfill(json({ defaults })));
  await page.route('**/api/models/delegate-prefs**', (route) => delegatePrefs.handle(route));
  await page.route('**/api/models/shadow-config**', async (route) => route.fulfill(json({ shadow: { enabled: false, models: [] }, counts: {} })));
  await page.route('**/api/models/scorecard**', async (route) => route.fulfill(json({ scorecard: [], benchmarks: [], benchmarkCoverage: null })));
  await page.route('**/api/models/promotion-log**', async (route) => route.fulfill(json({ log: [] })));
  await page.route('**/api/models/training-reviews**', async (route) => route.fulfill(json({ results: [], total: 0 })));
  await page.route('**/api/models/available-agents**', async (route) => route.fulfill(json({ agents: {} })));
  await page.route('**/api/otel/status**', async (route) => route.fulfill(json({ agents: {} })));
  await page.route('**/api/models/agent-versions**', async (route) => route.fulfill(json({ agents: {} })));
  await page.route('**/api/setup/oauth-proxy/status**', async (route) => route.fulfill(json(
    proxyStatus || { running: true, port: 3459, pid: 1234, uptime_ms: 60000, health: { ok: true, routes: 2 }, last_error: null },
  )));
  // The read-only "CTM skills" card reads GET /api/skills/ctm-plugin/status.
  // The /api/skills/install-cli status route is no longer fetched by the page at all -- the
  // Install/Update buttons it fed (and the POST behind them) are gone. Leaving `skillsStatus`
  // undefined keeps this route at its real 404, which is the card's own "not built yet" state.
  await page.route('**/api/skills/ctm-plugin/status**', async (route) => {
    if (skillsStatus === undefined) return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    return route.fulfill(json(skillsStatus));
  });
  // Deliberately NOT stubbed: GET /api/providers/login-state (the coding-agent card's
  // Account row). This harness boots CTM with a scratch CTM_DATA_DIR, so
  // lib/host-identity-access.js refuses the CLI probe on every non-primary instance:
  // the account is deterministically `signedIn: null` with reason 'probe_unavailable'
  // (the machine reason rides the row's title), and no `claude auth status` /
  // `codex login status` ever runs. A stub would hide that guarantee, not add one.
}

async function landOnCodingAgents(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('ctm_models_section_tab', 'agents'); } catch (_) { /* expected: private-mode/blocked storage */ }
  });
  await openCTM(page, { hash: 'models' });
}

test.describe('Coding Agents tab: Delegated Workers group', () => {
  test('group renders below the agent cards + "Upcoming runtimes" strip, with route select, proxy pill, launch summary, keys line, skills card', async ({ page }) => {
    await stubModelsEndpoints(page, { defaults: [], skillsStatus: CTM_SKILLS_STATUS });
    await landOnCodingAgents(page);

    const section = page.locator('#models-coding-agents-section');
    await expect(section).toBeVisible();

    const upcoming = section.locator('text=Upcoming runtimes');
    const group = section.locator('h2:has-text("Delegated Workers")');
    await expect(group).toBeVisible();
    await expect(group).toHaveText('Delegated Workers');
    await expect(section.locator('text=Where a session sends implementation and testing when it delegates')).toBeVisible();

    // The group sits AFTER the agent cards and the Upcoming runtimes strip in DOM order.
    const upcomingBox = await upcoming.boundingBox();
    const groupBox = await group.boundingBox();
    expect(groupBox.y).toBeGreaterThan(upcomingBox.y);

    const select = section.locator('select[data-delegated-worker-route]');
    await expect(select).toBeVisible();
    await expect(select).toHaveId('models-delegated-worker-route');
    // No routed default stored yet -- the vendor-default option is selected, and the lines below the
    // select say what each lead agent uses today.
    await expect(select).toHaveValue('');
    const optionTexts = await select.locator('option').allTextContents();
    expect(optionTexts.some((t) => /^Vendor default/.test(t))).toBe(true);
    await expect(section.locator('[data-delegated-worker-effective]')).toContainText('Claude leads: Vendor default · sonnet');
    await expect(section.locator('[data-delegated-worker-effective]')).toContainText('Codex leads: Vendor default · gpt-5.6-terra');
    expect(optionTexts.some((t) => /Anthropic Direct · claude-sonnet-5/.test(t))).toBe(true);
    expect(optionTexts.some((t) => /OpenAI · gpt-5\.6-sol/.test(t))).toBe(true);

    await expect(section.locator('text=Held by CTM. Workers receive a per-launch token that expires with the session.')).toBeVisible();
    // Where the per-agent install rows used to render, the group now carries ONE
    // read-only "CTM skills" card -- a header plus one data-ctm-skill-row per skill the status
    // route reports (the per-row copy is pinned in the tests below).
    const card = section.locator('[data-delegated-workers-group]');
    await expect(card).toContainText('CTM skills · plugin ctm 0.10.0+abcdef123456');
    await expect(card.locator('[data-ctm-skill-row]')).toHaveCount(2);
    // Proxy health pill reflects the stubbed /_health via /api/setup/oauth-proxy/status.
    await expect(section.locator('text=Connected · 2 routes')).toBeVisible();

    // A `section.screenshot()` on the whole (tall,
    // below-the-fold) #models-coding-agents-section ended up as a bare
    // viewport capture that stopped at the Cursor card -- the group itself
    // never got scrolled into view first. Screenshot the group's own
    // container (the `data-delegated-workers-group` div added for exactly
    // this) after explicitly scrolling it into view, plus a full-page shot
    // for layout context against the mock.
    const groupContainer = card;
    await groupContainer.scrollIntoViewIfNeeded();
    await expect(groupContainer).toContainText('Delegated Workers');
    await groupContainer.screenshot({ path: test.info().outputPath('delegated-workers-group.png') });
    await page.screenshot({ path: test.info().outputPath('delegated-workers-group-fullpage.png'), fullPage: true });
  });

  // The read-only card itself. Everything asserted here is TEXT -- there is no
  // control to click, in the card or anywhere else in the group -- so the only real DOM question is
  // whether DOMPurify keeps the anchors and the copy survives sanitize() intact.
  test('the CTM skills card names each skill, its canonical per-harness invocation, and the copy that shadows it', async ({ page }) => {
    await stubModelsEndpoints(page, { defaults: [], skillsStatus: CTM_SKILLS_STATUS });
    await landOnCodingAgents(page);

    const card = page.locator('#models-coding-agents-section [data-delegated-workers-group]');
    const rows = card.locator('[data-ctm-skill-row]');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-ctm-skill-row', 'delegate');
    await expect(rows.nth(1)).toHaveAttribute('data-ctm-skill-row', 'sa');

    // delegate: the user's own folder shadows it on claude -- the row still names the canonical form on
    // both harnesses (the invocation never degrades to a bare name) and explains the shadow.
    const delegateRow = card.locator('[data-ctm-skill-row="delegate"]');
    await expect(delegateRow).toContainText('Claude Code: /ctm:delegate');
    await expect(delegateRow).toContainText('Codex: $ctm:delegate');
    await expect(delegateRow).toContainText('your own copy at /home/example-user/.claude/skills/delegate stays; /ctm:delegate is the current one');
    // A row owns only its own shadows: delegate's row must not report sa's copies.
    await expect(delegateRow).not.toContainText('super-agent');

    // sa: an edited older CTM copy on claude and a pristine one on codex, both named on this row.
    const saRow = card.locator('[data-ctm-skill-row="sa"]');
    await expect(saRow).toContainText('Claude Code: /ctm:sa');
    await expect(saRow).toContainText('Codex: $ctm:sa');
    await expect(saRow).toContainText('your edited copy at /home/example-user/.claude/skills/super-agent stays; /ctm:sa is the current one');
    await expect(saRow).toContainText('an older CTM copy at /home/example-user/.codex/skills/super-agent — retired at the next CTM start');
    // Both lanes are active in this payload, so no row claims a failure of its own.
    await expect(card.locator('text=lane failed')).toHaveCount(0);

    // Read-only: no button exists in the card (or anywhere else in the group), and the removed
    // install-cli markup is gone.
    await expect(card.locator('button')).toHaveCount(0);
    await expect(page.locator('[data-install-cli-skill]')).toHaveCount(0);
    await expect(page.locator('[data-delegated-worker-skill-row]')).toHaveCount(0);

    await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: test.info().outputPath('ctm-skills-card.png') });
  });

  test('a status route that 404s renders the card header alone — no rows, and still no button', async ({ page }) => {
    // skillsStatus left undefined -> the stub route answers 404, which is what an older CTM (or a
    // page whose status read failed) sees. The card must render its header and nothing else.
    await stubModelsEndpoints(page, { defaults: [] });
    await landOnCodingAgents(page);

    const card = page.locator('#models-coding-agents-section [data-delegated-workers-group]');
    await expect(card).toContainText('CTM skills · not built yet');
    await expect(card.locator('[data-ctm-skill-row]')).toHaveCount(0);
    await expect(card.locator('button')).toHaveCount(0);
  });

  test('with the plugin flag off the header says so, the rows stay, and an inactive codex lane reads "not installed (reason)"', async ({ page }) => {
    await stubModelsEndpoints(page, {
      defaults: [],
      skillsStatus: {
        ok: true,
        enabled: false,
        version: '0.10.0+abcdef123456',
        skills: ['delegate', 'sa'],
        agents: {
          claude: { lane: 'legacy', shadows: [] },
          codex: { lane: 'legacy', installedVersion: null, sync: { action: 'skipped', reason: 'codex_missing' }, shadows: [] },
        },
      },
    });
    await landOnCodingAgents(page);

    const card = page.locator('#models-coding-agents-section [data-delegated-workers-group]');
    await expect(card).toContainText('CTM skills · plugin off');
    const rows = card.locator('[data-ctm-skill-row]');
    await expect(rows).toHaveCount(2);
    expect(await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-ctm-skill-row'))))
      .toEqual(['delegate', 'sa']);
    // No shadows in this payload, so each row names only the canonical form; the codex lane explains
    // itself instead of claiming an installation that is not wired.
    await expect(card.locator('[data-ctm-skill-row="delegate"]')).toContainText('Claude Code: /ctm:delegate');
    for (const name of ['delegate', 'sa']) {
      await expect(card.locator(`[data-ctm-skill-row="${name}"]`)).toContainText('Codex: $ctm:' + name + ' · not installed (codex_missing)');
    }
    await expect(card.locator('button')).toHaveCount(0);
  });

  test('each coding agent card gets a read-only "Worker route" meta row showing the effective default', async ({ page }) => {
    const delegatePrefs = createDelegatePrefsStub({
      'default:claude': { scope_key: 'default:claude', lane: 'routed', model: 'gpt-5.6-sol', route_id: 'prov-openai', display: 'GPT-5.6 Sol' },
      'default:codex': { scope_key: 'default:codex', lane: 'routed', model: 'gpt-5.6-sol', route_id: 'prov-openai', display: 'GPT-5.6 Sol' },
    });
    await stubModelsEndpoints(page, { delegatePrefs });
    await landOnCodingAgents(page);

    const card = page.locator('article[data-coding-agent-card="claude-code"]');
    await expect(card).toBeVisible();
    await expect(card.locator('text=Worker route')).toBeVisible();
    await expect(card).toContainText('Default · OpenAI · GPT-5.6 Sol');

    // The select on the group below also shows the same resolved model selected.
    const select = page.locator('select[data-delegated-worker-route]');
    await expect(select).toHaveValue('prov-openai|reg-openai-sol');
  });

  test('changing the select writes default:claude and default:codex via PUT /api/models/delegate-prefs and survives reload', async ({ page }) => {
    const delegatePrefs = createDelegatePrefsStub();
    await stubModelsEndpoints(page, { delegatePrefs });
    await landOnCodingAgents(page);

    const select = page.locator('select[data-delegated-worker-route]');
    await select.selectOption('prov-openai|reg-openai-sol');
    await expect.poll(() => delegatePrefs.writes.length).toBe(2);
    expect(delegatePrefs.writes.map((w) => w.method)).toEqual(['PUT', 'PUT']);
    expect(delegatePrefs.writes.map((w) => w.body.scope_key).sort()).toEqual(['default:claude', 'default:codex']);
    for (const w of delegatePrefs.writes) {
      expect(w.body.lane).toBe('routed');
      expect(w.body.model).toBe('gpt-5.6-sol');
      expect(w.body.route_id).toBe('prov-openai');
    }
    await expect(page.locator('[data-delegated-worker-effective]')).toContainText('Claude leads: Default · OpenAI · GPT-5.6 Sol');

    // Reload: the stubbed-persisted rows come back through the effective read, and the select's first
    // paint reflects them without a flash.
    await page.reload();
    await page.waitForSelector('#models-coding-agents-section select[data-delegated-worker-route]');
    await expect(page.locator('select[data-delegated-worker-route]')).toHaveValue('prov-openai|reg-openai-sol');

    // Picking the vendor default clears both rows.
    await page.locator('select[data-delegated-worker-route]').selectOption('');
    await expect.poll(() => Object.keys(delegatePrefs.rows).length).toBe(0);
    await expect(page.locator('[data-delegated-worker-effective]')).toContainText('Claude leads: Vendor default · sonnet');
  });

  test('the worker route picker lists at most 50 + the saved route; a route found by typing beyond the first 50 saves and re-displays', async ({ page }) => {
    const delegatePrefs = createDelegatePrefsStub();
    await stubModelsEndpoints(page, { delegatePrefs });
    const many = Array.from({ length: 4019 }, (_, i) => ({
      id: 'reg-bulk-' + String(i).padStart(5, '0'), provider_id: 'prov-openai', provider_type: 'openai', provider_name: 'OpenAI',
      model_id: 'bulk-' + String(i).padStart(5, '0'), display_name: 'Bulk ' + String(i).padStart(5, '0'), enabled: true,
    }));
    await page.route('**/api/models/registry**', async (route) => fulfillPagedRegistry(route, many));
    // The overview no longer carries the model list; the picker reads what the paged registry loads.
    await page.route('**/api/models/overview**', async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      source: 'live', providers: PROVIDERS, gateways: [], health: { providers: {} }, tier_defaults: {}, defaults: { defaults: [] },
      shadow_config: { shadow: { enabled: false, models: [] }, counts: {} }, cache: { model_list_omitted: true },
    }) }));
    await landOnCodingAgents(page);
    const select = page.locator('select[data-delegated-worker-route]');
    const filter = page.locator('[data-delegated-worker-route-filter]');
    await expect(select.locator('option', { hasText: /\d+ more\. Type to narrow\./ })).toHaveCount(1);
    expect(await select.locator('option').count()).toBeLessThanOrEqual(1 + 50 + 1);
    await expect(select.locator('option', { hasText: 'bulk-04018' })).toHaveCount(0);
    await filter.fill('bulk-04018');
    await expect(select.locator('option', { hasText: 'bulk-04018' })).toHaveCount(1);
    await select.selectOption({ label: 'OpenAI · bulk-04018' });
    await expect.poll(() => delegatePrefs.writes.length).toBe(2);
    expect(delegatePrefs.writes[0].body.model).toBe('bulk-04018');
    // The re-render after the save lists the saved route even though it is beyond the first 50.
    await expect(select).toHaveValue('prov-openai|reg-bulk-04018');
    expect(await select.locator('option').count()).toBeLessThanOrEqual(1 + 50 + 1 + 1);
  });
});
