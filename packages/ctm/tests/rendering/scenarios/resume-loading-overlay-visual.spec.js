'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function alphaFromRgba(value) {
  const match = String(value || '').match(/rgba?\(([^)]+)\)/);
  if (!match) return 1;
  const parts = match[1].split(',').map((part) => part.trim());
  return parts.length >= 4 ? Number(parts[3]) : 1;
}

test.describe('Resume loading overlay visual treatment', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('obscures stale terminal content behind a readable resume status card', async ({ page }) => {
    const styles = await page.evaluate(() => {
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.style.cssText = 'position:relative;width:900px;height:420px;margin:20px;background:#111827;overflow:hidden;';
      host.innerHTML = `
        <pre style="margin:24px;color:#c0caf5;font:18px/1.7 SFMono-Regular,Menlo,monospace;white-space:pre-wrap;">
TL review, commit, and local main integration are done.

Current Worktree State
- Branch: example-branch
- Committed: 0000000 feat: example change
- Verified: node --test passed
        </pre>
        <div class="snapshot-loading-overlay">
          <div class="snapshot-loading-preview">
            <div class="rs-skel-header">Resuming where you left off</div>
            <div class="rs-skel-line">&gt; $tl-commit and merge to main</div>
            <div class="rs-skel-line">&gt; investigate why the session is interrupted</div>
          </div>
          <span class="snapshot-loading-text">Resuming session...
reconnecting live session...</span>
        </div>`;
      document.getElementById('terminal-area').appendChild(host);

      const overlay = host.querySelector('.snapshot-loading-overlay');
      const preview = host.querySelector('.snapshot-loading-preview');
      const card = host.querySelector('.snapshot-loading-text');
      const overlayStyle = getComputedStyle(overlay);
      const previewStyle = getComputedStyle(preview);
      const cardStyle = getComputedStyle(card);
      const cardBox = card.getBoundingClientRect();
      const hostBox = host.getBoundingClientRect();
      return {
        overlayBackground: overlayStyle.backgroundColor,
        backdropFilter: overlayStyle.backdropFilter || overlayStyle.webkitBackdropFilter || '',
        previewBackground: previewStyle.backgroundColor,
        cardBackground: cardStyle.backgroundColor,
        cardColor: cardStyle.color,
        cardRadius: cardStyle.borderRadius,
        cardWidth: cardBox.width,
        centered: Math.abs((cardBox.left + cardBox.width / 2) - (hostBox.left + hostBox.width / 2)) < 2,
      };
    });

    expect(alphaFromRgba(styles.overlayBackground)).toBeGreaterThanOrEqual(0.92);
    expect(styles.backdropFilter).toContain('blur');
    expect(alphaFromRgba(styles.previewBackground)).toBeGreaterThanOrEqual(0.8);
    expect(alphaFromRgba(styles.cardBackground)).toBeGreaterThanOrEqual(0.94);
    expect(styles.cardColor).toBe('rgb(192, 202, 245)');
    expect(styles.cardRadius).toBe('8px');
    expect(styles.cardWidth).toBeGreaterThan(500);
    expect(styles.centered).toBe(true);
  });
});
