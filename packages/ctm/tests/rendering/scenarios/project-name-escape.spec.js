'use strict';

// The harvest preview renders server-supplied project names into element.innerHTML.
// A project whose name is markup must appear as TEXT — with
// ZERO handler effects — not as an element (the classic <img onerror> probe: an
// unescaped interpolation fires it, an escaped one cannot).
//
// The /api/harvest/preview response is stubbed in the page's route layer, so this
// never touches a primary port or the real filesystem (fixture server only).

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const XSS_PROJECT_NAME = '<img src=x onerror=window.__hit=1>';

test('a project name that is markup is shown as text in the harvest preview, with no handler effect', async ({ page }) => {
  let stubHits = 0;
  await page.route(/\/api\/harvest\/preview(?:\?.*)?$/, (route) => {
    stubHits += 1;
    return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      totalSessions: 3,
      totalSizeMB: 1.5,
      dateRange: { oldest: '2026-01-01T00:00:00.000Z', newest: '2026-01-02T00:00:00.000Z' },
      modifiedSinceLastScan: 1,
      totalHarvested: 12,
      lastScan: '<b>yesterday</b>',
      projects: [
        { name: XSS_PROJECT_NAME, count: 2 },
        { name: 'ordinary-project', count: 1 },
      ],
    }),
    });
  });

  await openCTM(page, { hash: 'prompts' });

  // The preview is loaded by openHarvestModal() — the same entry point the palette's
  // "harvest" action uses.
  await page.evaluate(() => window.PE.openHarvestModal());

  const preview = page.locator('#pe-harvest-preview');
  await expect(preview).toBeVisible();
  expect(stubHits, 'the stubbed /api/harvest/preview must answer, not the real route').toBeGreaterThan(0);
  await expect(preview).toContainText(XSS_PROJECT_NAME);

  // Text, not element: nothing was parsed into the DOM. The list render is the causal
  // barrier — the handler would have run during the parsed insertion this asserts against.
  await expect(preview.locator('img')).toHaveCount(0);
  await expect(preview.locator('b')).toHaveCount(0);
  expect(await page.evaluate(() => window.__hit)).toBeUndefined();

  // The unescaped `lastScan` field is escaped too, like the neighbouring interpolations.
  await expect(preview).toContainText('<b>yesterday</b>');
  expect(await page.evaluate(() => window.__hit)).toBeUndefined();
});
