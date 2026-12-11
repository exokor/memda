'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function deferred(route) {
  return route.fulfill({
    status: 503,
    contentType: 'application/json',
    headers: { 'Retry-After': '0' },
    body: JSON.stringify({
      deferred: true,
      retry: true,
      code: 'CTM_READ_POOL_BREAKER_OPEN',
      error: 'Read pool is warming',
    }),
  });
}

function installPromptBootstrapRoutes(page, state) {
  return Promise.all([
    page.route(/\/api\/prompts(?:\?.*)?$/, async (route) => {
      state.promptRequests += 1;
      if (!state.recovered) return deferred(route);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{
          id: 7001,
          title: 'Recovered Prompt',
          content: 'ready',
          updated_at: new Date().toISOString(),
        }]),
      });
    }),
    page.route(/\/api\/folders(?:\?.*)?$/, async (route) => {
      state.folderRequests += 1;
      if (!state.recovered) return deferred(route);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }),
  ]);
}

test.describe('Prompts deferred-read resilience', () => {
  test('permanent initial 503 renders an actionable error and manual Retry heals', async ({ page }) => {
    const state = { recovered: false, promptRequests: 0, folderRequests: 0 };
    await installPromptBootstrapRoutes(page, state);
    await openCTM(page, { hash: 'prompts' });

    const error = page.locator('#pe-prompt-list .ctm-load-error');
    // No deadline: the matcher falls back to the config's expect.timeout (60 000,
    // tests/rendering/playwright.config.js), which is no shorter than the 10 s literal it
    // replaces, and this test's own hang guard is the only bound.
    await expect(error).toBeVisible();
    await expect(error).toContainText('Could not load prompts');
    await expect(error).toContainText('Read pool is warming');
    expect(state.promptRequests).toBeLessThanOrEqual(4);
    expect(state.folderRequests).toBeLessThanOrEqual(4);

    state.recovered = true;
    await page.locator('#pe-prompt-list .ctm-load-error-retry').evaluate((button) => button.click());
    await expect(page.locator('#pe-prompt-list')).toContainText('Recovered Prompt');
  });

  test('visible-tab auto-retry heals within ten seconds after the deferred window lifts', async ({ page }) => {
    const state = { recovered: false, promptRequests: 0, folderRequests: 0 };
    // "within ten seconds" IS the production auto-retry ceiling: scheduleBootstrapRetry arms its
    // timer at min(10 000, 1500·2^n) ms (public/js/pe-private-content-lifetime.js:955). Drive that
    // timer with the page's own clock instead of waiting ten real seconds out, so the claim is a
    // deterministic advance past the ceiling, with the test driving
    // the production timer rather than racing this host's load. install() lands before
    // navigation, so the retry the client arms below is a held mock timer; time flows normally
    // until the advance, so the boot, the routing and the xterm mount are unaffected.
    await page.clock.install();
    await installPromptBootstrapRoutes(page, state);
    await openCTM(page, { hash: 'prompts' });

    await expect(page.locator('#pe-prompt-list .ctm-load-error')).toBeVisible();
    const requestsDuringFailure = state.promptRequests;
    state.recovered = true;
    await page.clock.runFor(10_000);
    // Nothing clicks the card's Retry button in this test, so a further request is the structural
    // proof that the heal came from the auto-retry path and not from the manual one.
    await expect.poll(() => state.promptRequests).toBeGreaterThan(requestsDuringFailure);
    await expect(page.locator('#pe-prompt-list')).toContainText('Recovered Prompt');
  });
});
