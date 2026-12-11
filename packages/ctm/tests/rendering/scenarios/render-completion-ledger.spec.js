// @ts-check
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Terminal render completion ledger', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('active session is not fully rendered until queued output has painted', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("RENDER_LEDGER_READY\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, 'RENDER_LEDGER_READY', { sessionId });
    await page.waitForFunction((sid) => {
      return window._ctmGetTerminalRenderState?.(sid)?.fullyRendered === true;
    }, sessionId);

    const immediate = await page.evaluate((sid) => {
      const lines = [];
      for (let i = 0; i < 900; i++) {
        lines.push('RENDER_SUM_' + String(i).padStart(4, '0') + ' ' + 'x'.repeat(120));
      }
      lines.push('RENDER_SUM_DONE');
      window.onOutput({ type: 'output', id: sid, data: lines.join('\r\n') + '\r\n', frame: 101 });
      return {
        render: window._ctmGetTerminalRenderState(sid),
        view: window._ctmGetSessionViewState(sid),
      };
    }, sessionId);

    expect(immediate.render.fullyRendered).toBe(false);
    expect(immediate.view.ready).toBe(false);
    expect(immediate.view.blockers.length).toBeGreaterThan(0);
    expect(immediate.render.queuedChars + immediate.render.pendingChars + (immediate.render.scheduled ? 1 : 0)).toBeGreaterThan(0);

    await page.waitForFunction((sid) => {
      const rs = window._ctmGetTerminalRenderState?.(sid);
      return rs && rs.fullyRendered &&
        rs.queuedChars === 0 &&
        rs.pendingChars === 0 &&
        rs.pendingWriteCount === 0 &&
        rs.expectedChars === rs.renderedChars &&
        rs.expectedSum === rs.renderedSum;
    }, sessionId);

    await page.waitForFunction((sid) => {
      const view = window._ctmGetSessionViewState?.(sid);
      return view && view.ready === true && view.phase === 'ready';
    }, sessionId);

    const rendered = await page.evaluate((sid) => window._ctmGetTerminalRenderState(sid), sessionId);
    const view = await page.evaluate((sid) => window._ctmGetSessionViewState(sid), sessionId);
    expect(rendered.fullyRendered).toBe(true);
    expect(rendered.lastBlocking).toBe('');
    expect(view.ready, JSON.stringify(view)).toBe(true);
    expect(view.phase).toBe('ready');
    expect(view.readyTupleCurrent, JSON.stringify(view)).toBe(true);
    expect(Math.abs(rendered.viewportY - rendered.followTarget)).toBeLessThanOrEqual(1);

    const text = await getTerminalText(page, sessionId);
    expect(text).toContain('RENDER_SUM_0000');
    expect(text).toContain('RENDER_SUM_DONE');
  });
});
