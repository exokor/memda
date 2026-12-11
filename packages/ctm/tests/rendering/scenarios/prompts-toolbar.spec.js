// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Prompts toolbar', () => {
  test('mounts editor controls in the prompt header row', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCTM(page);
    await page.evaluate(() => window.navTo('prompts'));
    await page.waitForSelector('#prompts-panel.active #pe-meta-bar', { state: 'attached' });

    const layout = await page.evaluate(() => {
      const meta = document.getElementById('pe-meta-bar');
      const title = document.getElementById('pe-prompt-title-input');
      const toolbar = document.getElementById('pe-editor-toolbar');
      const details = document.getElementById('pe-details-wrap');
      meta.style.display = 'flex';
      toolbar.style.display = 'flex';
      title.value = 'Auto Routing';
      const metaRect = meta.getBoundingClientRect();
      const titleRect = title.getBoundingClientRect();
      const toolbarRect = toolbar.getBoundingClientRect();
      const detailsRect = details.getBoundingClientRect();
      return {
        toolbarParentId: toolbar.parentElement.id,
        metaContainsToolbar: meta.contains(toolbar),
        toolbarTopDelta: Math.abs(toolbarRect.top - titleRect.top),
        toolbarLeftAfterTitle: toolbarRect.left >= titleRect.left,
        detailsAfterToolbar: detailsRect.left >= toolbarRect.left,
        metaHeight: metaRect.height,
      };
    });

    expect(layout.toolbarParentId).toBe('pe-meta-bar');
    expect(layout.metaContainsToolbar).toBe(true);
    expect(layout.toolbarTopDelta).toBeLessThan(8);
    expect(layout.toolbarLeftAfterTitle).toBe(true);
    expect(layout.detailsAfterToolbar).toBe(true);
    expect(layout.metaHeight).toBeLessThan(64);
  });

  test('keeps create-folder control inside the prompt sidebar', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => window.navTo('prompts'));
    await page.waitForSelector('#prompts-panel.active #prompt-sidebar');
    await page.evaluate(() => {
      document.getElementById('prompt-sidebar').style.width = '240px';
    });
    await page.waitForSelector('#prompts-panel .pe-sidebar-actions .prompt-create-folder-btn');

    const layout = await page.evaluate(() => {
      const sidebar = document.getElementById('prompt-sidebar');
      const row = document.querySelector('#prompts-panel .pe-sidebar-actions');
      const button = document.querySelector('#prompts-panel .prompt-create-folder-btn');
      const sidebarRect = sidebar.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        buttonText: button.textContent.trim(),
        buttonTitle: button.getAttribute('title'),
        sidebarRight: sidebarRect.right,
        rowRight: rowRect.right,
        buttonRight: buttonRect.right,
        rowScrollWidth: row.scrollWidth,
        rowClientWidth: row.clientWidth,
      };
    });

    expect(layout.buttonText).toBe('+');
    expect(layout.buttonTitle).toBe('Create new folder');
    expect(layout.rowRight).toBeLessThanOrEqual(layout.sidebarRight);
    expect(layout.buttonRight).toBeLessThanOrEqual(layout.sidebarRight);
    expect(layout.rowScrollWidth).toBeLessThanOrEqual(layout.rowClientWidth + 1);
  });
});
