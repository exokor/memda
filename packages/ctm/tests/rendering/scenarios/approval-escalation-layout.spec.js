// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function buildEscalationGroups() {
  const now = new Date().toISOString();
  const titles = [
    'AWS_ACCESS_KEY_ID=FAKE_AWS_ACCESS_KEY AWS_SECRET_ACCESS_KEY=FAKE_SECRET',
    'Bash command',
    'aws ecr',
    'kubectl',
    'aws eks',
    'aws sts',
    'compute aws sts get-caller-identity',
    'Bash(cd ~/ws/example-app && ddev mysql -e "UPDATE users SET ..."',
    'Blocklist: rm targeting / or ~',
    'Unknown',
    'devtunnel host allow-anonymous',
    'git push origin main',
    'curl production service token',
    'aws s3 rm recursive',
    'docker context use production',
    'terraform apply',
  ];
  return titles.map((title, index) => ({
    key: `pending-${index}`,
    title,
    riskLevel: 'high',
    count: index === 7 ? 40 : Math.max(1, 14 - index),
    sessionCount: index % 2 ? 2 : 1,
    lastSeen: now,
    sampleCommand: `${title}\nsecond line of captured context`,
    reasoning: 'Synthetic high-risk escalation used to verify the pending review layout.',
    suggestedRule: `Bash(${title.split(' ')[0]}:*)`,
  }));
}

test.describe('Shadow Approver pending layout', () => {
  test('keeps grouped pending header from covering escalation rows', async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 820 });
    await openCTM(page);

    await page.evaluate((groups) => {
      activateTab('permissions');
      escGroups = groups;
      escMeta = { typeCount: 14, total: 87 };
      switchArTab('pending');
    }, buildEscalationGroups());

    await expect(page.locator('#permissions-panel.active')).toBeVisible();
    await expect(page.locator('#ar-content .ar-escalation-list')).toBeVisible();
    await expect(page.locator('#ar-content .ar-esc-head')).toContainText('14 command types');

    const initial = await page.evaluate(() => {
      const panel = document.getElementById('aa-panel');
      const content = document.getElementById('ar-content');
      const list = content?.querySelector('.ar-escalation-list');
      const head = content?.querySelector('.ar-esc-head');
      const firstCard = content?.querySelector('.ar-escalation-list .ar-card');
      if (!panel || !content || !list || !head || !firstCard) throw new Error('missing Shadow Approver pending layout');
      const panelRect = panel.getBoundingClientRect();
      const contentRect = content.getBoundingClientRect();
      const headRect = head.getBoundingClientRect();
      const firstRect = firstCard.getBoundingClientRect();
      const contentStyle = getComputedStyle(content);
      const listStyle = getComputedStyle(list);
      const headStyle = getComputedStyle(head);
      return {
        contentMinHeight: contentStyle.minHeight,
        contentOverflowY: contentStyle.overflowY,
        listDisplay: listStyle.display,
        listGap: listStyle.gap,
        rowGap: Math.round(firstRect.top - headRect.bottom),
        headerZ: Number(headStyle.zIndex),
        headerBackground: headStyle.backgroundColor,
        contentBottom: Math.round(contentRect.bottom),
        panelBottom: Math.round(panelRect.bottom),
        scrollable: content.scrollHeight > content.clientHeight,
      };
    });

    expect(initial.contentMinHeight).toBe('0px');
    expect(initial.contentOverflowY).toBe('auto');
    expect(initial.listDisplay).toBe('flex');
    expect(initial.scrollable).toBe(true);
    expect(initial.rowGap).toBeGreaterThanOrEqual(7);
    expect(initial.headerZ).toBeGreaterThanOrEqual(4);
    expect(initial.headerBackground).not.toBe('rgba(0, 0, 0, 0)');
    expect(initial.contentBottom).toBeLessThanOrEqual(initial.panelBottom);

    await page.locator('#ar-content').evaluate((el) => { el.scrollTop = 120; });
    // A causal barrier, not a delay: the scrollTop write above is synchronous, so the only
    // thing left to observe is any scroll-linked style or paint it triggers. Two animation frames
    // run after it (the same barrier openCTM uses, terminal-helpers.js) — a scroll-linked style or
    // paint pass would have landed by then — so the sticky-header sample below is taken on the
    // settled scroll state rather than on a fixed 100 ms hope.
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    const sticky = await page.evaluate(() => {
      const content = document.getElementById('ar-content');
      const head = content?.querySelector('.ar-esc-head');
      if (!content || !head) throw new Error('missing sticky header');
      const contentRect = content.getBoundingClientRect();
      const headRect = head.getBoundingClientRect();
      const sample = document.elementFromPoint(headRect.left + 20, headRect.top + headRect.height / 2);
      return {
        headerInsideScrollport: headRect.top >= contentRect.top - 1 && headRect.bottom <= contentRect.bottom + 1,
        headerOwnsHitTarget: Boolean(sample && sample.closest('.ar-esc-head')),
      };
    });

    expect(sticky.headerInsideScrollport).toBe(true);
    expect(sticky.headerOwnsHitTarget).toBe(true);
  });
});
