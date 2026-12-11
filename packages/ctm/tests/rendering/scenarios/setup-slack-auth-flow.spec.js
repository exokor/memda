'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Settings Slack auth flow', () => {
  test('uses the provider-neutral auth flow poller before showing Slack connected', async ({ page }) => {
    let slackConnected = false;
    let authBodySeen = false;
    let pollCount = 0;

    await page.route('**/api/memda/slack/auth', async (route) => {
      authBodySeen = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, pending: true, flowId: 'slack-flow' }),
      });
    });
    await page.route('**/api/memda/auth/flows/poll/slack-flow', async (route) => {
      pollCount++;
      slackConnected = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          flowId: 'slack-flow',
          status: 'complete',
          provider: 'slack',
          user: 'U123',
          team: 'Example Team',
          error: null,
        }),
      });
    });
    await page.route(/\/api\/memda\/gws\/accounts(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accounts: [],
          profiles: [],
          detectedConfig: {},
          slack: slackConnected ? { connected: true, team: 'Example Team' } : { connected: false, team: null },
          macosNative: { available: false },
          hasClientSecret: false,
        }),
      });
    });

    // bare `/` 302s to /index.html#setup while needsSetup() is true (lib/api/static.js:39), which replaces the hash; enter via /index.html.
    await page.goto(`${getBaseURL()}/index.html#setup`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1);
    await page.locator('#setup-panel .setup-tab[data-tab="integrations"]').click();

    const btn = page.locator('#setup-svc-slack-btn');
    await expect(btn).toBeVisible();
    await btn.click();

    await expect.poll(() => authBodySeen).toBe(true);
    await expect.poll(() => pollCount).toBeGreaterThan(0);
    await expect(page.getByText('Slack · Example Team')).toBeVisible();
    await expect(page.locator('#setup-svc-accounts-list .badge-connected', { hasText: 'Connected' })).toBeVisible();
  });
});
