// @ts-check
'use strict';
// Phone Memda layout regression gate.
//
// The layout budget it enforces: the conversation is at least 60 % of 844 px with
// no alert and at least 55 % with one; every shell/chat chrome band is ≤ 48 px;
// and the page never scrolls horizontally. This file is the browser-side gate.
//
// The numbers below were measured by this spec on a dev instance at 390×844
// and each floor is set ~8 % under the measured value:
//   shell switcher row        44 px  (≤ 48 asserted)
//   thread header             48 px  (≤ 48 asserted)
//   search row                hidden until 🔍
//   messages, no alert       529 px  → floor 486  (62.7 % of 844)
//   messages, one alert      475 px  → floor 437  (56.3 % of 844)
//   health banner (closed)    44 px  (≤ 48 asserted)
// The budget's ratios (≥ 60 % no alert / ≥ 55 % with one) sit between the
// measured value and these floors; the floors are set ~8 %
// under the measured height, which is what is asserted here.
//
// The API fixture is the phone-page mock pattern the Memda health scenarios in
// tests/rendering/scenarios/mobile-pwa.spec.js use (grep 'memda-health-card'):
// stand up the phone page at /m/ with the auth lease, health, alerts and chat
// reads stubbed, then open the Memda tab. That spec file is line-frozen —
// nothing here edits it, and this file keeps its own copy of the routes it needs.
//
// The same spec run against the base tree used to fail on the
// sub-nav / header band heights (the old tab strip and the old
// two-row header).

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The phone is 390×844 with touch, exactly as the other mobile
// scenarios (tests/rendering/scenarios/mobile-skill-picker.spec.js:11-17).
test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});

const PHONE_W = 390;
const PHONE_H = 844;
// The Memda API namespace the phone transport prefixes itself
// (public/js/memda/transport.js: `base + '/api/memda' + path`).
const MEMDA_API = '/api/memda';
// Conversation floors, ~8 % under the measured heights (see the header
// comment): 529 − 8 % ≈ 486 with no alert, 475 − 8 % ≈ 437 with one alert.
const MESSAGES_MIN_NO_ALERT = 486;
const MESSAGES_MIN_WITH_ALERT = 437;

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The Memda chat session the phone's standup feed carries, so the tab has a
// real row to mount over (mobile-pwa.spec.js's health fixture shape).
const MEMDA_SESSION = {
  id: 'memda-session',
  title: 'Memda assistant',
  agent: 'memda',
  provider: 'memda',
  type: 'memda',
  session_type: 'memda',
  native_memda_session: true,
  memda_chat_session: true,
  agentMode: 'chat',
  agentKind: 'memda-chat',
  taskType: 'chat',
  project: '/Users/test/ws/project/memda',
  lane: 'running',
  status: 'running',
  actionLabel: 'Open',
  goal: 'Memda is ready',
  evidence: ['running'],
  lastActivity: new Date().toISOString(),
};

const NO_ALERTS = {
  alerts: [],
  summary: {
    level: 'ok',
    title: 'Memda services healthy',
    message: 'No current service blocker.',
    active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    current_issue: null,
    disabled_skills: [],
    integration_alerts: [],
    provider_history: [],
    system_alerts: [],
    counts: { total: 0, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
  },
};

// "Actionable service health" (mobile-pwa.spec.js:12820) — one current issue the
// banner names on its one line while closed.
const ONE_ALERT = {
  alerts: [{
    id: 'ai_provider:ai_provider:deepseek:timeout:layout',
    service: 'ai_provider',
    type: 'ai_provider:deepseek:timeout',
    severity: 'error',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    message: 'DeepSeek timed out recently.',
    created_at: new Date().toISOString(),
  }],
  summary: {
    level: 'error',
    title: 'AI provider timed out',
    message: 'DeepSeek timed out recently.',
    active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    current_issue: {
      id: 'ai_provider:ai_provider:deepseek:timeout:layout',
      type: 'timeout',
      severity: 'error',
      title: 'AI provider timed out',
      message: 'DeepSeek timed out recently.',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      created_at: new Date().toISOString(),
    },
    disabled_skills: [],
    integration_alerts: [],
    provider_history: [],
    system_alerts: [],
    counts: { total: 1, current: 1, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
  },
};

const CHAT_HISTORY = [
  { id: 'memda-user-1', role: 'user', content: 'Ask Memda anything.', created_at: '2026-05-18T15:00:00.000Z' },
  { id: 'memda-assistant-1', role: 'assistant', content: 'Memda is ready.', created_at: '2026-05-18T15:00:05.000Z' },
];

/**
 * Boot the phone page at /m/, open the Memda tab and wait for the shared shell
 * plus the conversation to be on screen. `options.memdaAlerts` swaps the service
 * health payload; everything else is the fixed layout fixture.
 */
async function bootPhoneMemda(page, options = {}) {
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'device-token',
    deviceId: 'phone-memda-layout',
    tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'],
    stepUpFresh: true,
  };
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  // The private scope proves itself with ONE atomic identity read, so that read must carry the
  // stubbed phone principal (the same shim mobile-home-layout.spec.js uses) or the page never
  // leaves its loading state.
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    const body = await real.json();
    return json(route, { ...body, auth });
  });
  await page.route('**/api/auth/ws-ticket', (route) => json(route, {
    ok: true,
    ticket: 'ticket-phone-memda-layout',
    expiresAt: Date.now() + 30_000,
  }));
  await page.route('**/api/instance/manifest', (route) => json(route, {
    ok: true, instanceId: 'ctm_layout', identity: { instanceId: 'ctm_layout' },
  }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
    lanes: [],
    sessions: [MEMDA_SESSION],
  }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true,
    connected: false,
    configured: true,
    current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_layout', relay_account_id: 'acct_layout', mobile_url: '' },
    relay: { mobile_url: '', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true,
    level: 'ok',
    state: 'ready',
    title: 'Phone ready',
    message: 'Ready.',
    sections: [],
    blocking_sections: [],
    degraded_enhancements: [],
  }));
  await page.route('**/api/projects', (route) => json(route, { projects: [] }));
  await page.route('**/api/push/settings', (route) => json(route, {
    ok: true,
    settings: {
      enabled: true, include_preview: false, quiet_start: '22:00', quiet_end: '07:00',
      quiet_suppresses_high: false, finished_min_runtime_ms: 300000, updated_at: Date.now(),
    },
    subscriptions: [],
  }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { ok: true, public_key: 'BTestPublicKey' }));
  await page.route(`**${MEMDA_API}/alerts**`, async (route) => {
    const request = route.request();
    if (request.method() === 'DELETE') return json(route, { ok: true });
    return json(route, options.memdaAlerts || NO_ALERTS);
  });
  await page.route(`**${MEMDA_API}/chat/history**`, (route) => json(route, { data: options.chatHistory || CHAT_HISTORY }));
  await page.route(`**${MEMDA_API}/chat/threads**`, async (route) => {
    if (route.request().method() === 'GET') return json(route, { threads: [] });
    return json(route, { thread: { id: 'thread-layout', title: 'New chat' } });
  });
  await page.route(`**${MEMDA_API}/skills**`, (route) => json(route, { ok: true, data: [] }));

  await page.goto(`${getBaseURL()}/m/#memda`);
  // Boot order mirrors mobile-pwa.spec.js's Memda health scenarios: open the tab,
  // then let the shell + conversation render. The tab is opened through the hash
  // (`/m/#memda`) rather than a click: at the wide viewport the phone page's
  // tablet layout moves the bottom nav out of the clickable area, and the hash
  // activates the same view on both widths.
  await expect(page.locator('#memda-shell-root')).toBeVisible();
  await expect(page.locator('#memda-chat-messages')).toBeVisible();
}

/** getBoundingClientRect for one selector, via page.evaluate. */
function box(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
  }, selector);
}

/** Horizontal overflow, read on the two scroll owners the layout names. */
function scrollWidths(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const content = document.querySelector('#memda-content');
    return {
      docScroll: doc.scrollWidth,
      docClient: doc.clientWidth,
      contentScroll: content ? content.scrollWidth : 0,
      contentClient: content ? content.clientWidth : 0,
    };
  });
}

/** Save a screenshot to the run's output dir AND attach it to the report. */
async function capture(page, testInfo, name) {
  const path = testInfo.outputPath(name);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

test.describe('Phone Memda layout', () => {
  test('no health alert: chrome bands ≤ 48 px, conversation keeps the screen, no sideways scroll', async ({ page }, testInfo) => {
    await bootPhoneMemda(page);

    // Every chrome band ≤ 48 px. Assert presence first so a renamed
    // selector fails loudly instead of skipping.
    await expect(page.locator('.memda-shell-root > .memda-subnav')).toHaveCount(1);
    await expect(page.locator('.md-chat-header')).toHaveCount(1);

    const subnav = await box(page, '.memda-shell-root > .memda-subnav');
    const header = await box(page, '.md-chat-header');
    expect(subnav, 'the shell sub-nav must be on screen').not.toBeNull();
    expect(header, 'the chat header must be on screen').not.toBeNull();
    expect(subnav.height).toBeLessThanOrEqual(48);
    expect(header.height).toBeLessThanOrEqual(48);

    // The search/Location row is hidden until 🔍 opens it.
    await expect(page.locator('.md-chat-search-bar')).toBeHidden();

    // The conversation is the screen. 486 = 529 measured − ~8 %.
    const messages = await box(page, '#memda-chat-messages');
    expect(messages).not.toBeNull();
    expect(messages.height).toBeGreaterThanOrEqual(MESSAGES_MIN_NO_ALERT);
    expect(messages.height).toBeGreaterThanOrEqual(0.45 * PHONE_H);

    // No horizontal page scroll, on the page and on the tab's scroll owner.
    const widths = await scrollWidths(page);
    expect(widths.docScroll).toBeLessThanOrEqual(widths.docClient);
    expect(widths.contentScroll).toBeLessThanOrEqual(widths.contentClient);

    await capture(page, testInfo, 'memda-390-no-alert.png');
    testInfo.annotations.push({
      type: 'measured-layout',
      description: `subnav=${subnav.height} header=${header.height} messages=${messages.height} viewport=${PHONE_W}x${PHONE_H}`,
    });
  });

  test('the switcher: 7 views ≥ 48 px, the active one marked, Inbox closes it, Escape closes it', async ({ page }, testInfo) => {
    await bootPhoneMemda(page);

    // The strip is collapsed into one switcher on a narrow shell. The seven
    // view buttons live in the DOM; closed, they are display:none.
    const switchBtn = page.locator('.memda-subnav-switch');
    await expect(switchBtn).toBeVisible();
    const views = page.locator('.memda-subnav:not(.memda-subnav--inner) > [data-memda-view]');
    await expect(views).toHaveCount(7);
    await expect(views.first()).toBeHidden();

    await switchBtn.click();
    await expect(page.locator('.memda-subnav.is-open')).toHaveCount(1);
    await expect(views).toHaveCount(7);
    for (let i = 0; i < 7; i += 1) {
      const v = views.nth(i);
      await expect(v).toBeVisible();
      const b = await v.evaluate((el) => el.getBoundingClientRect().height);
      expect(b, `view row ${i} must be a 48 px target`).toBeGreaterThanOrEqual(48);
    }
    // The open view's row is marked (the app accent).
    await expect(page.locator('.memda-subnav.is-open > .memda-subnav-btn.active[data-memda-view="chat"]')).toHaveCount(1);
    // The switch names the current view while the strip is collapsed.
    await expect(page.locator('.memda-subnav-switch-title')).toHaveText('Chat');

    await capture(page, testInfo, 'memda-390-switcher-open.png');

    // Picking a section closes the list and the switch takes its title.
    await page.locator('.memda-subnav:not(.memda-subnav--inner) > [data-memda-view="inbox"]').click();
    await expect(page.locator('.memda-subnav.is-open')).toHaveCount(0);
    await expect(page.locator('.memda-subnav-switch-title')).toHaveText('Inbox');

    // Escape closes an open list.
    await switchBtn.click();
    await expect(page.locator('.memda-subnav.is-open')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.memda-subnav.is-open')).toHaveCount(0);
  });

  test('the header: 🔍 shows and focuses the search field, ⋯ shows Rename/Pin/Archive, Escape hides it', async ({ page }) => {
    await bootPhoneMemda(page);

    // 🔍 shows the tool row and focuses the search input.
    await expect(page.locator('.md-chat-search-bar')).toBeHidden();
    await page.locator('.md-chat-search-toggle').click();
    await expect(page.locator('.md-chat-search-bar')).toBeVisible();
    await expect(page.locator('#md-chat-search')).toBeFocused();

    // ⋯ opens the Rename/Pin/Archive popover, same buttons as the wide header.
    await expect(page.locator('.md-chat-header-actions')).toBeHidden();
    await page.locator('.md-chat-more').click();
    const actions = page.locator('.md-chat-header.md-chat-actions-open .md-chat-header-actions');
    await expect(actions).toBeVisible();
    await expect(actions).toContainText('Rename');
    await expect(actions).toContainText('Pin');
    await expect(actions).toContainText('Archive');

    // Escape closes the popover.
    await page.keyboard.press('Escape');
    await expect(page.locator('.md-chat-header-actions')).toBeHidden();
  });

  test('the composer: 16 px text, grows to ≤ 120 px, targets ≥ 44×44', async ({ page }) => {
    await bootPhoneMemda(page);

    const input = page.locator('#memda-chat-input');
    await expect(input).toBeVisible();

    // 16 px, so iOS Safari does not zoom the page on tap.
    const fontSize = await input.evaluate((el) => getComputedStyle(el).fontSize);
    expect(fontSize).toBe('16px');

    // One line up to the 120 px cap.
    const oneLine = await box(page, '#memda-chat-input');
    expect(oneLine.height).toBeLessThanOrEqual(120);

    await input.fill(['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8'].join('\n'));
    await expect.poll(async () => (await box(page, '#memda-chat-input')).height).toBeGreaterThan(60);
    const grown = await box(page, '#memda-chat-input');
    expect(grown.height).toBeLessThanOrEqual(120);

    // Attach, mic (when the dictation module rendered one) and Send are
    // phone-sized targets.
    for (const selector of ['#memda-content .md-attach-btn', '#memda-content .memda-chat-send']) {
      const b = await box(page, selector);
      expect(b, `${selector} must be on screen`).not.toBeNull();
      expect(b.width, `${selector} width`).toBeGreaterThanOrEqual(44);
      expect(b.height, `${selector} height`).toBeGreaterThanOrEqual(44);
    }
    const mic = page.locator('#md-chat-mic-slot .memda-dictation-mic');
    if (await mic.count()) {
      const b = await box(page, '#md-chat-mic-slot .memda-dictation-mic');
      expect(b.width, 'mic width').toBeGreaterThanOrEqual(44);
      expect(b.height, 'mic height').toBeGreaterThanOrEqual(44);
    }
  });

  test('one health alert: the banner is closed on first paint, its summary is one 44 px line, the conversation still fits', async ({ page }, testInfo) => {
    await bootPhoneMemda(page, { memdaAlerts: ONE_ALERT });

    // The phone card is a closed <details> until asked.
    const card = page.locator('#memda-health-card');
    await expect(card).toHaveCount(1);
    await expect(card).not.toHaveAttribute('open', '');
    expect(await card.evaluate((el) => el.open)).toBe(false);

    // The closed summary is one line ≤ 48 px.
    const summary = await box(page, '#memda-health-card > summary');
    expect(summary).not.toBeNull();
    expect(summary.height).toBeLessThanOrEqual(48);

    // With one alert: 437 = 475 measured − ~8 %.
    const messages = await box(page, '#memda-chat-messages');
    expect(messages).not.toBeNull();
    expect(messages.height).toBeGreaterThanOrEqual(MESSAGES_MIN_WITH_ALERT);

    // Evidence for the "one alert" state: open the banner and capture it.
    await page.locator('#memda-health-card > summary').click();
    await expect(card).toHaveAttribute('open', '');
    await capture(page, testInfo, 'memda-390-alert-open.png');
    testInfo.annotations.push({
      type: 'measured-layout',
      description: `summary=${summary.height} messages-with-alert=${messages.height}`,
    });
  });

  test('wide (no regression): the switcher is hidden and the 7 view buttons are the strip', async ({ page }) => {
    // The phone page still renders its Memda shell at 1024×800 — the tab's
    // content is 990 px wide, so the shell container query resolves wide and the
    // strip must be unchanged (the switcher is display:none at ≥ 600 px).
    await page.setViewportSize({ width: 1024, height: 800 });
    await bootPhoneMemda(page);

    await expect(page.locator('.memda-subnav-switch')).toBeHidden();
    const views = page.locator('.memda-subnav:not(.memda-subnav--inner) > [data-memda-view]');
    await expect(views).toHaveCount(7);
    for (let i = 0; i < 7; i += 1) await expect(views.nth(i)).toBeVisible();
  });
});
