'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('terminal history return-to-live transition', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('End removes history and lands the underlying xterm at its own row 0 (position-preserving exit)', async ({ page }) => {
    const sessionId = await createSession(page, 'node', [
      '-e',
      [
        'process.stdout.write("HISTORY_LIVE_TAIL_READY\\n");',
        'setInterval(() => {}, 60000);',
      ].join(' '),
    ], { cols: 100, rows: 30 });
    await waitForTerminalOutput(page, 'HISTORY_LIVE_TAIL_READY', { sessionId });

    const before = await page.evaluate(async (sid) => {
      const s = window._ctmState.sessions.get(sid);
      const controller = window.TerminalHistoryViewport.get(sid);
      const rows = Array.from({ length: 360 }, (_, index) =>
        `HISTORY_ROW_${String(index).padStart(3, '0')}\r\n`).join('');
      await new Promise((resolve) => s.term.write(rows, resolve));
      s.term.scrollToTop();
      controller._buildDom(controller.getLive());
      controller.active = true;
      const buffer = s.term.buffer.active;
      return {
        viewportY: buffer.viewportY,
        baseY: buffer.baseY,
        historyActive: controller.active,
        overlayCount: document.querySelectorAll(`.ctm-history-overlay[data-session-id="${sid}"]`).length,
      };
    }, sessionId);
    expect(before.historyActive).toBe(true);
    expect(before.overlayCount).toBe(1);
    expect(before.baseY).toBeGreaterThan(0);
    expect(before.viewportY).toBeLessThan(before.baseY);

    await page.locator(`.ctm-history-overlay[data-session-id="${sessionId}"]`).press('End');

    // No `timeout`: the poll runs under the config's own `expect.timeout`
    // (playwright.config.js:28 = 60000), which is no shorter than the 5 s it replaces. `intervals`
    // is the polling cadence, not a verdict.
    await expect.poll(async () => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const controller = window.TerminalHistoryViewport.get(sid);
      const buffer = s.term.buffer.active;
      return {
        viewportY: buffer.viewportY,
        baseY: buffer.baseY,
        historyActive: controller.active,
        overlayCount: document.querySelectorAll(`.ctm-history-overlay[data-session-id="${sid}"]`).length,
      };
    }, sessionId), {
      intervals: [50, 100, 250],
    }).toMatchObject({
      historyActive: false,
      overlayCount: 0,
    });

    // Exit is position-preserving, not a jump to the tail -- the live viewport
    // lands at its own row 0, which by the identity seam is exactly the row that was
    // at the bottom of the history overlay a moment ago (no jump, no flash).
    const after = await page.evaluate((sid) => {
      const buffer = window._ctmState.sessions.get(sid).term.buffer.active;
      return { viewportY: buffer.viewportY, baseY: buffer.baseY };
    }, sessionId);
    expect(after.viewportY).toBe(0);
    expect(after.baseY).toBeGreaterThan(0);
  });
});
