// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Session tab overflow navigation', () => {
  test('crowded tab strips expose left and right overflow edge cues', async ({ page }) => {
    await page.setViewportSize({ width: 920, height: 720 });
    await openCTM(page);

    const initial = await page.evaluate(async () => {
      const ids = [];
      const terminalArea = document.getElementById('terminal-area');
      for (let i = 0; i < 24; i++) {
        const id = `overflow-nav-${i}`;
        let container = document.getElementById(`term-${id}`);
        if (!container) {
          container = document.createElement('div');
          container.id = `term-${id}`;
          terminalArea.appendChild(container);
        }
        state.sessions.set(id, {
          meta: {
            id,
            label: `overflow session ${String(i + 1).padStart(2, '0')}`,
            branch: '',
            cmd: '/bin/zsh',
            cwd: '/tmp/overflow-tabs',
            createdAt: Date.now(),
            lastActivity: Date.now(),
          },
          container,
        });
        if (!state.tabOrder.includes(id)) state.tabOrder.push(id);
        ids.push(id);
      }
      state.activeTab = ids[ids.length - 1];
      renderTabs(true);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const scroll = document.getElementById('tabbar-scroll');
      updateTabNavigationState();
      const previousScrollBehavior = scroll.style.scrollBehavior;
      scroll.style.scrollBehavior = 'auto';
      scroll.scrollLeft = scroll.scrollWidth;
      await new Promise(resolve => requestAnimationFrame(resolve));
      updateTabNavigationState();
      scroll.style.scrollBehavior = previousScrollBehavior;
      await new Promise(resolve => requestAnimationFrame(resolve));
      const overview = document.querySelector('#tabbar-pinned-start .sessions-overview-tab');
      const active = document.querySelector(`#tabbar .tab[data-session-id="${state.activeTab}"]`);
      const overflowBtn = document.getElementById('tab-overflow-btn');
      const cRect = scroll.getBoundingClientRect();
      const aRect = active.getBoundingClientRect();
      const oRect = overview.getBoundingClientRect();
      return {
        scrollLeft: scroll.scrollLeft,
        maxScroll: scroll.scrollWidth - scroll.clientWidth,
        overviewParentId: overview.parentElement.id,
        overviewVisible: oRect.width > 0 && oRect.left >= 0 && oRect.right <= window.innerWidth,
        canLeft: scroll.classList.contains('can-scroll-left'),
        canRight: scroll.classList.contains('can-scroll-right'),
        mask: getComputedStyle(scroll).maskImage || getComputedStyle(scroll).webkitMaskImage || '',
        chevronsInDom: document.querySelectorAll('#tab-scroll-left, #tab-scroll-right, .tab-scroll-btn').length,
        overflowBtnVisible: !!overflowBtn && getComputedStyle(overflowBtn).display !== 'none',
        activeVisible: aRect.left >= cRect.left - 1 && aRect.right <= cRect.right + 1,
      };
    });

    expect(initial.maxScroll).toBeGreaterThan(0);
    expect(initial.scrollLeft).toBeGreaterThan(0);
    expect(initial.overviewParentId).toBe('tabbar-pinned-start');
    expect(initial.overviewVisible).toBe(true);
    // The boxed < > chevrons (#tab-scroll-left/right) are removed; a mask-image edge fade driven by
    // the can-scroll-left/right classes is the overflow cue, and the jump-to-tab button is the other affordance.
    expect(initial.chevronsInDom).toBe(0);
    expect(initial.canLeft).toBe(true);        // scrolled to the end: tabs hidden on the left
    expect(initial.canRight).toBe(false);
    expect(initial.mask).toContain('linear-gradient');
    expect(initial.overflowBtnVisible).toBe(true);
    expect(initial.activeVisible).toBe(true);

    // Scrolling back to the start flips the cue: hidden tabs are now on the right only.
    const atStart = await page.evaluate(async () => {
      const scroll = document.getElementById('tabbar-scroll');
      scroll.style.scrollBehavior = 'auto';
      scroll.scrollLeft = 0;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      updateTabNavigationState();
      return {
        scrollLeft: scroll.scrollLeft,
        canLeft: scroll.classList.contains('can-scroll-left'),
        canRight: scroll.classList.contains('can-scroll-right'),
        mask: getComputedStyle(scroll).maskImage || getComputedStyle(scroll).webkitMaskImage || '',
      };
    });
    expect(atStart.scrollLeft).toBe(0);
    expect(atStart.canLeft).toBe(false);
    expect(atStart.canRight).toBe(true);
    expect(atStart.mask).toContain('linear-gradient');

    // Mid-scroll both edges fade.
    const mid = await page.evaluate(async () => {
      const scroll = document.getElementById('tabbar-scroll');
      scroll.scrollLeft = Math.floor((scroll.scrollWidth - scroll.clientWidth) / 2);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      updateTabNavigationState();
      return {
        canLeft: scroll.classList.contains('can-scroll-left'),
        canRight: scroll.classList.contains('can-scroll-right'),
      };
    });
    expect(mid.canLeft).toBe(true);
    expect(mid.canRight).toBe(true);
  });
});
