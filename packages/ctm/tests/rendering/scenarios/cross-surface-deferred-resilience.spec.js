'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function deferred(route, message) {
  return route.fulfill({
    status: 503,
    contentType: 'application/json',
    headers: { 'Retry-After': '0' },
    body: JSON.stringify({ deferred: true, retry: true, error: message }),
  });
}

test.describe('Cross-surface deferred-read resilience', () => {
  test('queue prompt picker distinguishes a failed read and manual Retry heals it', async ({ page }) => {
    const state = { recovered: false };
    await page.route(/\/api\/prompts(?:\?.*)?$/, (route) => {
      if (!state.recovered) return deferred(route, 'prompt reader warming');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 8001, title: 'Recovered queue prompt', starred: 0 }]),
      });
    });
    await openCTM(page);
    await page.evaluate(() => window.toggleQueuePanel());

    const dropdown = page.locator('#qp-prompt-dropdown');
    await expect(dropdown).toContainText("Couldn't load prompts");
    await expect(dropdown).toContainText('prompt reader warming');
    state.recovered = true;
    await dropdown.locator('button').evaluate((button) => button.click());
    await expect(dropdown).toContainText('Recovered queue prompt');
  });

  test('Memda chat history renders an error with Retry instead of an empty chat', async ({ page }) => {
    const state = { recovered: false };
    await page.route(/\/api\/memda\/chat\/history(?:\?.*)?$/, (route) => {
      if (!state.recovered) return deferred(route, 'history reader warming');
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":[]}' });
    });
    await page.route(/\/api\/memda\/chat\/branches(?:\?.*)?$/, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{"data":{}}',
    }));
    await openCTM(page);
    await page.evaluate(() => window.MD.showView('chat'));

    const body = page.locator('#memda-body');
    await expect(body).toContainText('Could not load chat history');
    await expect(body).toContainText('history reader warming');
    state.recovered = true;
    await body.locator('.ctm-load-error button').evaluate((button) => button.click());
    await expect(body).not.toContainText('Could not load chat history');
  });

  // The "Eval rejects the aggregate when one required read fails and Retry
  // heals it" case went with `MD.renderEval` and the Eval UI it exercised — the
  // `/api/memda/eval/*` routes and the `eval` view id no longer exist. The chat case
  // above keeps the deferred-read + Retry contract covered.
});
