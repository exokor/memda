// @ts-check

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const designPath = path.join(
  __dirname,
  '../../../docs/memda-live-transcript-continuity.html',
);
// The standalone design html is a tools-tree fixture: the OSS export carries no packages/ctm/docs at
// all, so this file SKIPS as a whole rather than throwing ENOENT at module load (which failed
// COLLECTION for every spec in the run, not just these four). Read lazily -- only when the fixture is
// present -- so a tree that does carry it still renders it.
const designExists = fs.existsSync(designPath);
test.skip(!designExists,
  'memda-live-transcript-design.spec.js: the standalone continuity design html fixture is not in '
  + 'this export, so there is nothing to render.');

const designHtml = designExists ? fs.readFileSync(designPath, 'utf8') : '';

for (const width of [375, 768, 1440]) {
  test(`standalone transcript continuity design fits at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await page.setContent(designHtml, { waitUntil: 'load' });
    await expect(page.locator('#canonicalPrompt')).toHaveCount(1);
    await expect(page.locator('#historyStatus')).toContainText('Recent activity stays live below');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    expect(await page.evaluate(() => {
      const transcript = document.getElementById('transcript');
      return getComputedStyle(transcript).overflowY;
    })).toMatch(/auto|scroll/);
  });
}

test('standalone design demonstrates review, new activity, jump, and completed import', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 420 });
  await page.setContent(designHtml, { waitUntil: 'load' });
  await page.locator('#transcript').evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll'));
  });
  await page.getByRole('button', { name: 'New activity' }).click();
  const jump = page.locator('#jumpLive');
  await expect(jump).toBeVisible();
  await expect(jump).toContainText('1 new activity');
  await jump.click();
  await expect(jump).toBeHidden();
  await expect.poll(() => page.locator('#transcript').evaluate((element) => (
    element.scrollHeight - element.scrollTop - element.clientHeight
  ))).toBeLessThanOrEqual(1);

  await page.getByRole('button', { name: 'Finish import' }).click();
  await expect(page.locator('#historyStatus')).toContainText('History import complete');
  await expect(page.locator('#historyGap')).toBeHidden();
});
