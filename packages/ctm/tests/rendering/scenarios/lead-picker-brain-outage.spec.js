// @ts-check
// Prove the Lead picker footer during a Memda brain-read outage IN A
// BROWSER. The rendering harness spawns the real CTM server (with a fake Memda) and runs the real picker JS
// (public/js/session-model-picker.js + public/m/model-sheet.js), so the footer code under test is the shipping
// code; only the HTTP responses are routed. Modelled on the Lead-picker scenario in
// tests/rendering/scenarios/mobile-pwa.spec.js (the "phone Claude session: Lead and Delegate segments open the
// shared two-tab sheet" case, ~:8735).
//
// On the phone surface the shared picker's footer string is rendered into `#model-picker-count` (the desktop
// popover's `.memda-model-footer` span from public/js/model-picker.js:152 is not in the mobile DOM); the picker
// module (public/js/session-model-picker.js:498 in public/m/model-sheet.js) writes `tab.loadRows().footer` there.
// The outage branch (session-model-picker.js:315-323 / 449-453) keys on the shared coding-catalog walk's error
// code (entry.errorCode, folded into extra.catalogErrorCode) and falls back to the options response's
// `catalog_error_code`. Both paths carry Memda's structured `MEMDA_QUERY_SERVICE_*` code; this spec drives the
// walk failure (the real phone code path) and also pins the options fields.
const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The session header folds the model chip behind the meta line (detail-fold.js); a no-op when already open.
async function expandDetailFold(page) {
  const toggle = page.locator('#detail-meta-toggle');
  await expect(toggle).toBeEnabled();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(page.locator('#detail-fold')).toBeVisible();
}

// Minimal mobile API stub: the auth + sessions list the home renders, and the catalog / delegate-prefs reads
// the shared Lead + Delegate sheet makes. Trimmed from mobile-pwa.spec.js's routeMobileApi (only what this
// spec needs). `codingCatalog` overrides the /api/models/coding-catalog walk (default: an empty catalog, which
// keeps the native rows and the gateway count at zero).
async function stubMobileApi(page, { codingCatalog } = {}) {
  const auth = {
    authenticated: true, isLoopback: false, deviceId: 'device_phone', tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'], stepUpFresh: true, source: 'device-token',
  };
  const emptyCatalog = { models: [], providers: [], source: 'catalog', total_size: 0, next_page_token: '', counts: {} };
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
  });
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  await page.route('**/api/instance/manifest', (route) => json(route, { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }));
  // The private scope reads auth + manifest in ONE atomic request.
  await page.route('**/api/auth/identity', (route) => json(route, {
    ok: true, auth, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } },
  }));
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-device_phone', expiresAt: Date.now() + 30000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
    lanes: [],
    sessions: [{
      id: 'session-claude', title: 'Claude Work', agent: 'claude', provider: 'anthropic', model: 'claude-opus-5',
      project: '/Users/example-test/ws/project/claude-work', branch: 'main', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Claude is working.', evidence: ['running'], lastActivity: new Date().toISOString(),
    }],
  }));
  await page.route('**/api/models/coding-catalog**', (route) => (codingCatalog
    ? codingCatalog(route)
    : fulfillPagedCodingCatalog(route, emptyCatalog)));
  await page.route('**/api/models/coding-availability**', (route) => json(route, emptyCatalog));
  await page.route('**/api/sessions/*/lead-model/request', (route) => json(route, { request: null }));
  await page.route('**/api/models/delegate-prefs**', (route) => json(route, {
    effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
    ladder: [
      { rung: 'session', value: null },
      { rung: 'default', value: null },
      { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } },
    ],
  }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true, connected: false, configured: true, current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/phone/health', (route) => json(route, { ok: true, level: 'ok', state: 'ready', title: 'Phone ready', message: 'Ready.', sections: [], blocking_sections: [], degraded_enhancements: [] }));
  await page.route('**/api/memda/alerts**', (route) => json(route, {
    alerts: [],
    summary: {
      level: 'ok', title: 'Memda services healthy', message: 'No current service blocker.',
      current_issue: null, disabled_skills: [], integration_alerts: [], provider_history: [], system_alerts: [],
      counts: { total: 0, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
    },
  }));
  await page.route('**/api/projects', (route) => json(route, [{ id: 'tools', path: '/Users/example-test/ws/project', exists: true }]));
  await page.route('**/api/session/messages**', (route) => json(route, [
    { role: 'user', text: 'Please implement the phone access UI.', timestamp: new Date().toISOString() },
  ]));
}

// The Lead options rows the picker draws: the CLI's own aliases plus one concrete Anthropic model, exactly
// as the mobile-pwa Lead scenario pins them.
const claudeOptions = {
  ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
  rows: [
    { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
    { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
    { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
    { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
  ],
};

// The phone home -> session detail -> model chip -> Lead sheet sequence the mobile surface requires
// (mobile-pwa.spec.js:8820-8830).
async function openLeadPicker(page) {
  await page.goto(`${getBaseURL()}/m/`);
  await page.locator('[data-open-session="session-claude"]').click();
  await expandDetailFold(page);
  const control = page.locator('#detail-model-control');
  await expect(control).toBeVisible();
  await control.locator('.model-switch-chip').click();
  await expect(page.locator('#model-picker-sheet')).toBeVisible();
}

test.describe('Lead picker footer during a Memda brain-read outage', () => {
  test('a brain-read outage code renders the recovering footer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubMobileApi(page, {
      // The shared catalog walk is what the phone picker actually reads the footer code from; Memda's
      // structured code rides `payload.code` (public/js/app/models-paged-client.js:93-99).
      codingCatalog: (route) => json(route, { code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE', error: 'Brain query service unavailable' }, 503),
    });
    await page.route('**/api/sessions/session-claude/lead-model/options', (route) => json(route, {
      ...claudeOptions,
      catalog_error: 'Brain query service unavailable',
      catalog_error_code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE',
    }));
    await openLeadPicker(page);
    await expect(page.locator('#model-picker-sheet #model-picker-count'))
      .toContainText('native · Memda brain reads unavailable — recovering');
  });

  test('a non-brain catalog error keeps the generic footer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubMobileApi(page, {
      codingCatalog: (route) => json(route, { error: 'connect ECONNREFUSED' }, 503),
    });
    await page.route('**/api/sessions/session-claude/lead-model/options', (route) => json(route, {
      ...claudeOptions,
      catalog_error: 'connect ECONNREFUSED',
      catalog_error_code: '',
    }));
    await openLeadPicker(page);
    await expect(page.locator('#model-picker-sheet #model-picker-count'))
      .toContainText('gateway models unavailable (connect ECONNREFUSED)');
  });
});
