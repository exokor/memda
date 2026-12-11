'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Models panel layout', () => {
  test('keeps the scrollbar on the full panel edge while centering content', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await openCTM(page);

    // Load the panel explicitly: whether a load is already running depends on the tab the shared server remembered.
    await page.evaluate(() => showModelsPanel());
    await page.waitForSelector('#models-panel.active .models-scroll');
    // Wait for the first load to finish rendering: it rewrites every section node, and applies the saved
    // section tab, which hides the registry node unless the Catalog tab is the active one. The tall spacer
    // goes straight into the content column, which no render replaces and no tab hides.
    await expect(page.locator('#models-header')).toContainText('AI Providers');
    await page.evaluate(() => {
      const spacer = document.createElement('div');
      spacer.style.height = '1800px';
      document.querySelector('#models-panel .models-content').appendChild(spacer);
    });

    const metrics = await page.evaluate(() => {
      const panel = document.getElementById('models-panel');
      const scroll = panel.querySelector('.models-scroll');
      const content = panel.querySelector('.models-content');
      const p = panel.getBoundingClientRect();
      const s = scroll.getBoundingClientRect();
      const c = content.getBoundingClientRect();
      return {
        panelWidth: p.width,
        panelRight: p.right,
        scrollWidth: s.width,
        scrollRight: s.right,
        contentWidth: c.width,
        contentLeftGap: c.left - p.left,
        contentRightGap: p.right - c.right,
        scrollOverflowY: getComputedStyle(scroll).overflowY,
        contentOverflowY: getComputedStyle(content).overflowY,
        canScroll: scroll.scrollHeight > scroll.clientHeight,
      };
    });

    expect(metrics.scrollOverflowY).toBe('auto');
    expect(metrics.contentOverflowY).not.toBe('auto');
    expect(metrics.canScroll).toBe(true);
    expect(Math.abs(metrics.scrollRight - metrics.panelRight), JSON.stringify(metrics)).toBeLessThan(1);
    expect(Math.abs(metrics.scrollWidth - metrics.panelWidth), JSON.stringify(metrics)).toBeLessThan(1);
    expect(metrics.contentWidth, JSON.stringify(metrics)).toBeLessThanOrEqual(1201);
    expect(Math.abs(metrics.contentLeftGap - metrics.contentRightGap), JSON.stringify(metrics)).toBeLessThan(2);
  });
});
