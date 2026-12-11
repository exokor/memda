// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, resizeViewport,
  disableCursorBlink, collectConsoleErrors,
} = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const SOAK_MINUTES = parseInt(process.env.SOAK_DURATION_MINUTES || '5', 10);
const SOAK_MS = SOAK_MINUTES * 60 * 1000;

test.describe('Long-running soak test', () => {
  test(`stability over ${SOAK_MINUTES} minutes with 3 sessions`, async ({ page }) => {
    test.setTimeout(SOAK_MS + 120000); // extra 2min for setup/teardown

    const errors = collectConsoleErrors(page);
    await openCTM(page);

    // Spawn 3 counter sessions
    const sessions = [];
    for (let i = 0; i < 3; i++) {
      const sid = await createSession(page, 'node', [path.join(MOCK_DIR, 'long-counter.js')]);
      await waitForTerminalOutput(page, 'long-counter started', { sessionId: sid });
      sessions.push(sid);
    }

    const startTime = Date.now();
    let cycleCount = 0;
    let lastCounters = [0, 0, 0];

    while (Date.now() - startTime < SOAK_MS) {
      cycleCount++;

      // Every cycle (~30s): switch tabs A -> B -> C -> A
      for (let i = 0; i < sessions.length; i++) {
        await switchTab(page, sessions[i]);
        await page.waitForTimeout(3000); // stay on each tab for 3s
      }
      // Return to first tab
      await switchTab(page, sessions[0]);

      // Every 2nd cycle (~60s): random resize
      if (cycleCount % 2 === 0) {
        const width = 1024 + Math.floor(Math.random() * 416);
        const height = 600 + Math.floor(Math.random() * 300);
        await resizeViewport(page, width, height);
        await page.waitForTimeout(1000);
        // Resize back
        await resizeViewport(page, 1440, 900);
      }

      // Verify counters are increasing
      for (let i = 0; i < sessions.length; i++) {
        await switchTab(page, sessions[i]);
        await page.waitForTimeout(1000);

        const text = await getTerminalText(page, sessions[i]);
        const counts = text.match(/COUNT:(\d+)/g);
        if (counts && counts.length > 0) {
          const lastCount = parseInt(counts[counts.length - 1].match(/COUNT:(\d+)/)[1]);
          expect(lastCount).toBeGreaterThanOrEqual(lastCounters[i]);
          lastCounters[i] = lastCount;
        }
      }

      // Every 4th cycle (~2min): screenshot each terminal
      if (cycleCount % 4 === 0) {
        for (let i = 0; i < sessions.length; i++) {
          await switchTab(page, sessions[i]);
          await disableCursorBlink(page);
          await page.waitForTimeout(300);
          // Just take screenshot for visual inspection, no baseline comparison
          const el = page.locator('.term-container.active .xterm-screen');
          await el.screenshot({
            path: `test-results/soak-session-${i}-cycle-${cycleCount}.png`,
          });
        }
      }

      // Wait between cycles
      await page.waitForTimeout(20000);
    }

    // Final assertions
    // All counters should have advanced significantly
    for (let i = 0; i < 3; i++) {
      // Over SOAK_MINUTES minutes at 1/sec, expect at least 60% of theoretical max
      const minExpected = Math.floor(SOAK_MINUTES * 60 * 0.6);
      expect(lastCounters[i]).toBeGreaterThan(minExpected);
    }

    // No critical WebGL errors (SwiftShader performance warnings and context limits are expected)
    const webglErrors = errors.filter(e =>
      (e.text.includes('WebGL') || e.text.includes('webgl') || e.text.includes('GL_ERROR')) &&
      !e.text.includes('GL_CLOSE_PATH_NV') &&
      !e.text.includes('Too many active WebGL contexts')
    );
    expect(webglErrors).toHaveLength(0);

    // No critical console errors (exclude WebGL/GL warnings and network resource errors)
    const realErrors = errors.filter(e =>
      e.type === 'error' &&
      !e.text.includes('GL_CLOSE_PATH_NV') &&
      !e.text.includes('Too many active WebGL contexts') &&
      !e.text.includes('WebGL') &&
      !e.text.includes('WEBGL_lose_context') &&
      !e.text.includes('Failed to load resource') &&
      !e.text.includes('net::ERR_')
    );
    expect(realErrors.length).toBeLessThan(10);
  });
});
