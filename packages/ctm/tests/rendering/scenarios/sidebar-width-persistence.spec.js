'use strict';

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, restartServer, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const SETTINGS_URL = () => `${getBaseURL()}/api/settings`;

async function showSidebar(page) {
  await page.evaluate(() => {
    state.sidebarCollapsed = false;
    state.sidebarManuallyHidden = false;
    document.getElementById('sidebar')?.classList.remove('collapsed');
    const handle = document.getElementById('sidebar-resize');
    if (handle) handle.style.display = '';
  });
}

async function sidebarWidth(page) {
  return page.locator('#sidebar').evaluate((sidebar) => Math.round(sidebar.getBoundingClientRect().width));
}

async function dragSidebarTo(page, targetX) {
  const handle = page.locator('#sidebar-resize');
  const box = await handle.boundingBox();
  if (!box) throw new Error('missing horizontal sidebar resize handle');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetX, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
}

async function readSidebarPreference(request) {
  const response = await request.get(`${SETTINGS_URL()}?prefix=ui_sidebar_width`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()).ui_sidebar_width;
}

test.describe('global CTM sidebar width', () => {
  test('saves one final drag value and restores it after a backend restart', async ({ page }) => {
    const original = await readSidebarPreference(page.request);
    const writes = [];

    try {
      const seed = await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 260 } });
      expect(seed.ok()).toBeTruthy();

      await page.route('**/api/settings*', async (route) => {
        const request = route.request();
        if (request.method() === 'PUT') {
          const payload = request.postDataJSON();
          if (Object.prototype.hasOwnProperty.call(payload || {}, 'ui_sidebar_width')) writes.push(payload);
        }
        await route.continue();
      });

      await openCTM(page);
      await showSidebar(page);
      await dragSidebarTo(page, 412);

      await expect.poll(() => sidebarWidth(page)).toBe(412);
      await expect.poll(() => readSidebarPreference(page.request)).toBe(412);
      expect(writes).toEqual([{ ui_sidebar_width: 412 }]);

      await restartServer();
      await openCTM(page);
      await showSidebar(page);

      await expect.poll(() => sidebarWidth(page)).toBe(412);
      await expect.poll(() => readSidebarPreference(page.request)).toBe(412);
    } finally {
      await page.unroute('**/api/settings*');
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: original ?? null } });
    }
  });

  test('broadcasts the installation-wide width and clamps remote values', async ({ page }) => {
    const original = await readSidebarPreference(page.request);
    const secondPage = await page.context().newPage();

    try {
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 260 } });
      await openCTM(page);
      await openCTM(secondPage);
      await showSidebar(page);
      await showSidebar(secondPage);

      await dragSidebarTo(page, 438);
      await expect.poll(() => sidebarWidth(secondPage)).toBe(438);

      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 999 } });
      await expect.poll(() => sidebarWidth(page)).toBe(600);
      await expect.poll(() => sidebarWidth(secondPage)).toBe(600);

      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 100 } });
      await expect.poll(() => sidebarWidth(page)).toBe(150);
      await expect.poll(() => sidebarWidth(secondPage)).toBe(150);
    } finally {
      await secondPage.close();
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: original ?? null } });
    }
  });

  test('keeps the 240px mobile overlay and restores the saved width on desktop', async ({ page }) => {
    const original = await readSidebarPreference(page.request);

    try {
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 520 } });
      await page.setViewportSize({ width: 768, height: 900 });
      await openCTM(page);
      await showSidebar(page);
      await expect.poll(() => sidebarWidth(page)).toBe(240);

      await page.setViewportSize({ width: 1440, height: 900 });
      await expect.poll(() => sidebarWidth(page)).toBe(520);

      await page.setViewportSize({ width: 768, height: 900 });
      await expect.poll(() => sidebarWidth(page)).toBe(240);
    } finally {
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: original ?? null } });
    }
  });

  test('hides non-session workspaces without losing the saved desktop width', async ({ page }) => {
    const original = await readSidebarPreference(page.request);
    const sidebarWidthWrites = [];

    try {
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: 420 } });
      await page.route('**/api/settings*', async (route) => {
        const request = route.request();
        if (request.method() === 'PUT') {
          const payload = request.postDataJSON();
          if (Object.prototype.hasOwnProperty.call(payload || {}, 'ui_sidebar_width')) {
            sidebarWidthWrites.push(payload.ui_sidebar_width);
          }
        }
        await route.continue();
      });

      await openCTM(page);
      await page.locator('#topbar-nav [data-nav="sessions"]').click();
      await expect.poll(() => sidebarWidth(page)).toBe(420);

      await page.locator('#topbar-nav [data-nav="prompts"]').click();
      await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
      await expect.poll(() => sidebarWidth(page)).toBe(0);
      await expect(page.locator('#sidebar-resize')).toBeHidden();
      expect(await page.locator('#sidebar').evaluate(sidebar => sidebar.style.width)).toBe('420px');

      await page.locator('#topbar-nav > [data-nav="codereview"]').click();
      await expect(page.locator('#sidebar')).toHaveClass(/collapsed/);
      await expect.poll(() => sidebarWidth(page)).toBe(0);
      await expect(page.locator('#sidebar-resize')).toBeHidden();

      await page.locator('#topbar-nav [data-nav="sessions"]').click();
      await expect(page.locator('#sidebar')).not.toHaveClass(/collapsed/);
      await expect.poll(() => sidebarWidth(page)).toBe(420);
      await expect(page.locator('#sidebar-resize')).toBeVisible();
      expect(sidebarWidthWrites).toEqual([]);
    } finally {
      await page.unroute('**/api/settings*');
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: original ?? null } });
    }
  });
});
