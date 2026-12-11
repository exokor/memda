// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalDimensions, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('Lazy terminal creation', () => {
  test('background tab terminal gets correct dimensions after switch', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    // Create session A (active) — runs a simple command
    const sessionA = await createSession(page, 'node', [path.join(MOCK_DIR, 'resize-echo.js')]);
    await waitForTerminalOutput(page, 'resize-echo started');

    // Create session B (will be a background tab since A is active)
    const sessionB = await createSession(page, 'node', [path.join(MOCK_DIR, 'ansi-grid.js')]);
    // Session B should now be the active tab (CTM switches to newly created sessions)
    await waitForTerminalOutput(page, '===GRID_COMPLETE===', { sessionId: sessionB });

    // Switch back to A. No settle sleep: switchTab already awaits the tab activation AND the
    // snapshot-restore completion (helpers/terminal-helpers.js:780-794, waitForTerminalActivationSettled),
    // so the awaited event is the state the sleeps below stood in for.
    await switchTab(page, sessionA);

    // Now switch to B — this exercises snapshot restore on the terminal
    await switchTab(page, sessionB);

    // Verify B has valid dimensions (not 0)
    const dimsB = await getTerminalDimensions(page, sessionB);
    expect(dimsB).toBeTruthy();
    expect(dimsB.cols).toBeGreaterThan(0);
    expect(dimsB.rows).toBeGreaterThan(0);

    // Verify the grid content is intact after snapshot restore
    const text = await getTerminalText(page, sessionB);
    expect(text).toContain('GRID 120x10');
    expect(text).toContain('===GRID_COMPLETE===');

    // Informational screenshot (not an assertion — don't block on it). A direct presence check
    // replaces the 5 s screenshot deadline: that deadline was a "maybe" bound, and with the check
    // the action's own default (0 = the test lifetime) is what bounds it.
    try {
      const el = page.locator('.term-container.active .xterm-screen').first();
      if (await el.count()) {
        await el.screenshot({ path: test.info().outputPath('lazy-creation-grid.png') });
      }
    } catch { /* screenshot is informational only */ }
  });
});
