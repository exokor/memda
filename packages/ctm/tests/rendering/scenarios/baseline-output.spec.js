// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  screenshotTerminal, switchTab, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

/**
 * The paint barrier this spec's screenshots and buffer reads need: two animation frames
 * (the idiom openCTM itself uses, tests/rendering/helpers/terminal-helpers.js:71). The
 * writer flushes its queued output on rAF, so a second frame means the RAF write batcher
 * has drained and xterm has re-rendered -- the state a 2 s settle sleep stood in for.
 */
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('Baseline output rendering', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('color chart renders cleanly', async ({ page }) => {
    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'color-chart.js')]);
    await waitForTerminalOutput(page, '===COLOR_CHART_COMPLETE===', { sessionId });
    // Wait for the RAF write batcher to flush all queued output to xterm.js and for WebGL
    // to finish rendering: the completed marker above is parsed before the screenshot's
    // paint, so the barrier is the frame, not a sleep.
    await switchTab(page, sessionId);
    await waitForPaint(page);

    await screenshotTerminal(page, sessionId).then((image) => {
      fs.writeFileSync(test.info().outputPath('color-chart.png'), image);
    });
  });

  test('ansi grid renders with correct alignment', async ({ page }) => {
    const sessionId = await createSession(page, 'node', [path.join(MOCK_DIR, 'ansi-grid.js')]);
    await waitForTerminalOutput(page, '===GRID_COMPLETE===', { sessionId });
    await switchTab(page, sessionId);
    await waitForPaint(page);

    await screenshotTerminal(page, sessionId).then((image) => {
      fs.writeFileSync(test.info().outputPath('ansi-grid.png'), image);
    });

    // Programmatic verification: check grid header is present
    const text = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return '';
      const buf = s.term.buffer.active;
      const line = buf.getLine(0);
      return line ? line.translateToString(true) : '';
    }, sessionId);
    expect(text).toContain('GRID 120x10');
  });
});
