'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.beforeEach(async ({ page }) => {
  await openCTM(page);
  await page.evaluate(() => {
    window.__harvestAlerts = [];
    window.alert = (message) => window.__harvestAlerts.push(String(message));
  });
});

test('session-library actions distinguish deferred harvest data from genuine empty data', async ({ page }) => {
  let deferred = true;
  await page.route('**/api/prompt-executions/session/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(deferred
        ? { executions: [], sentPrompts: [], degraded: true, deferred: true }
        : { executions: [], sentPrompts: [] }),
    });
  });

  await page.evaluate(() => saveSessionToLibrary('deferred-test'));
  await expect.poll(() => page.evaluate(() => window.__harvestAlerts.at(-1)))
    .toBe('Harvest data temporarily unavailable — try again');

  await page.evaluate(() => viewLinkedPrompts('deferred-test'));
  await expect.poll(() => page.evaluate(() => window.__harvestAlerts.at(-1)))
    .toBe('Harvest data temporarily unavailable — try again');

  deferred = false;
  await page.evaluate(() => saveSessionToLibrary('empty-test'));
  await expect.poll(() => page.evaluate(() => window.__harvestAlerts.at(-1)))
    .toBe('No harvested messages found for this session. Run harvest first.');
});
