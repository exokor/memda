// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Tab overflow menu', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 700 });
    await openCTM(page);
  });

  test('overflow count opens an unclipped all-tabs menu', async ({ page }) => {
    await page.evaluate(() => {
      const area = document.getElementById('terminal-area');
      const ids = [];
      for (let i = 0; i < 18; i++) {
        const id = 'overflow-fake-' + String(i).padStart(2, '0');
        ids.push(id);
        const container = document.createElement('div');
        container.id = 'term-' + id;
        container.className = 'term-container';
        container.textContent = 'synthetic terminal ' + i;
        area.appendChild(container);
        state.sessions.set(id, {
          meta: {
            id,
            label: 'Overflow Session ' + i,
            cmd: 'synthetic',
            cwd: '/tmp/ctm-overflow-test',
            createdAt: Date.now(),
            lastActivity: Date.now() + i,
          },
          container,
          writer: { queue: '', followMode: true, _userScrollLocked: false },
        });
      }
      state.tabOrder = ids;
      state.activeTab = ids[0];
      renderTabs(true);
    });

    const overflowBtn = page.locator('#tab-overflow-btn');
    await page.waitForFunction(() => {
      const btn = document.getElementById('tab-overflow-btn');
      return !!btn && btn.classList.contains('visible');
    });
    await expect(overflowBtn).toBeVisible();
    await expect(page.locator('#tab-overflow-count')).toHaveText('19');

    await overflowBtn.click();
    const menu = page.locator('#tab-overflow-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('Overview');
    await expect(menu).toContainText('Overflow Session 17');

    const metrics = await page.evaluate(() => {
      const menuEl = document.getElementById('tab-overflow-menu');
      const tabbar = document.getElementById('tabbar');
      const m = menuEl.getBoundingClientRect();
      const t = tabbar.getBoundingClientRect();
      return {
        parentTag: menuEl.parentElement.tagName,
        top: Math.round(m.top),
        bottom: Math.round(m.bottom),
        left: Math.round(m.left),
        right: Math.round(m.right),
        tabbarBottom: Math.round(t.bottom),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    });

    expect(metrics.parentTag).toBe('BODY');
    expect(metrics.top).toBeGreaterThanOrEqual(metrics.tabbarBottom);
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth);
    expect(metrics.bottom).toBeLessThanOrEqual(metrics.viewportHeight);

    await page.locator('#tab-overflow-menu .tab-overflow-item').filter({ hasText: 'Overflow Session 12' }).click();
    await expect(menu).toHaveCount(0);
    await expect(page.locator('#tabbar .tab[data-session-id="overflow-fake-12"]')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => state.activeTab)).toBe('overflow-fake-12');
  });
});
