// @ts-check
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput,
  resizeViewport, getTerminalText, getTerminalDimensions, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Column reflow on resize', () => {
  test('long lines rewrap correctly on resize', async ({ page }) => {
    await openCTM(page);

    // Create session that prints long lines
    const longLine = 'A'.repeat(200);
    const script = `
      process.stdout.write('${longLine}\\n');
      process.stdout.write('${longLine}\\n');
      process.stdout.write('===REFLOW_READY===\\n');
      setInterval(() => {}, 60000);
    `;
    await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===REFLOW_READY===');

    // Get initial dimensions — should be ~120 cols
    const dims1 = await getTerminalDimensions(page);
    expect(dims1.cols).toBeGreaterThanOrEqual(100);

    // Resize to narrow viewport and explicitly trigger fitAddon
    await resizeViewport(page, 640, 480);
    await page.evaluate(() => {
      if (typeof fitActiveTerminal === 'function') fitActiveTerminal();
    });
    // Web-first — poll for the narrowed column count instead of sleeping a fixed
    // 500ms. The one fitActiveTerminal() call above can miss (the re-drive can land the
    // first geometry claim later than a fixed sleep on a fresh session rejected 'not-visible'
    // until set-visible catches up; runtime-18.js `_fitTerminalWithBaseline` also self-retries
    // via `_scheduleOutputQuietRefit` when the fit lands within STREAM_RESIZE_REAL_QUIET_MS of
    // the session's own last write). Polling (without re-driving the fit here) waits
    // exactly as long as that real convergence takes instead of gambling on one fixed delay.
    const pollStartedAt = Date.now();
    // No private timeout: expect.poll's `timeout: 0` falls back to the test's
    // own deadline (testInfo._deadlineForMatcher in playwright/lib/worker/testInfo.js:
    // "matcherDeadline = timeout ? startTime + timeout : kMaxDeadline" then
    // "Math.min(testDeadline, matcherDeadline)"), so this is now a single hang
    // guard (the per-test timeout) instead of a private 5s window on a host
    // whose load can blow through 5s on its own.
    await expect.poll(
      async () => (await getTerminalDimensions(page)).cols,
      { timeout: 0 },
    ).toBeLessThan(dims1.cols);
    test.info().annotations.push({
      type: 'narrowing-latency-ms', description: String(Date.now() - pollStartedAt),
    });

    // Content should still be present
    const textNarrow = await getTerminalText(page);
    expect(textNarrow).toContain('REFLOW_READY');

    // Count A characters — should be preserved
    const aCount = (textNarrow.match(/A/g) || []).length;
    expect(aCount).toBeGreaterThanOrEqual(400); // 200 * 2 lines

    // Resize back to wide
    await resizeViewport(page, 1440, 900);
    // Anchor on the content this test asserts next rather than a fixed
    // reflow-settle sleep.
    await waitForTerminalOutput(page, 'REFLOW_READY');

    const textWide = await getTerminalText(page);
    expect(textWide).toContain('REFLOW_READY');

    const el = page.locator('.term-container.active .xterm-screen');
    await el.screenshot({ path: test.info().outputPath('reflow-wide-restored.png') });
  });

  test('terminal stays scrolled to bottom after resize', async ({ page }) => {
    await openCTM(page);

    // Print many lines to fill scrollback
    const lines = Array.from({ length: 100 }, (_, i) => `LINE${String(i).padStart(3, '0')}`).join('\\n');
    const script = `
      process.stdout.write('${lines}\\n');
      process.stdout.write('===BOTTOM===\\n');
      setInterval(() => {}, 60000);
    `;
    await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, '===BOTTOM===');

    // Resize
    await resizeViewport(page, 1024, 600);

    // After resize, should still see the bottom marker
    const text = await getTerminalText(page);
    expect(text).toContain('===BOTTOM===');
  });
});
