// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const { openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('TUI redraw after budget drop', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Ink-style cursor-up redraws do not duplicate after heavy output', async ({ page }) => {
    test.setTimeout(90000);

    const sessionId = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'tui-redraw-budget.js'),
    ]);

    // Wait for the complete output: the mock's last write is ===TUI_COMPLETE===, and
    // `waitForTerminalOutput` resolves on the PARSED buffer (its own deadline defaults to the test
    // lifetime -- timeout = 0, helpers/terminal-helpers.js:688), which is the exact state the counts
    // below read. The output budget may suppress raw frames and restore the buffer from a snapshot;
    // that restore is itself a write the same wait observes, so no fixed delay stands in for it.
    await waitForTerminalOutput(page, '===TUI_COMPLETE===');
    // Two animation frames: the ordered event by which every frame queued behind the parsed write
    // has painted, so the buffer read below is settled.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const text = await getTerminalText(page, sessionId);
    const lines = text.split('\n').map(l => l.trimEnd());

    // Count how many times "esc to interrupt" appears in the terminal buffer.
    // In a correct render, it should appear exactly ONCE (the final status block).
    // If TUI redraws duplicated (budget drop lost cursor-up), it appears multiple times.
    const escLines = lines.filter(l => l.includes('esc to interrupt'));
    console.log(`"esc to interrupt" appears ${escLines.length} time(s)`);

    // Count render markers — each renderStatusBlock writes "(render #N)"
    const renderMarkers = lines.filter(l => /render #\d+/.test(l));
    console.log(`Render markers in buffer: ${renderMarkers.length}`, renderMarkers.map(l => l.trim().slice(0, 40)));

    if (escLines.length > 1) {
      console.warn(
        `TUI REDRAW BUG: "esc to interrupt" appears ${escLines.length} times — ` +
        'cursor-up sequence was lost during output budget drop, causing duplicate TUI renders'
      );
    }
    // At least 1 status block must exist
    expect(escLines.length).toBeGreaterThanOrEqual(1);
    // After the post-snapshot-buffer fix, previously-dropped writes are correctly
    // preserved, so the buffer reflects true headless state. The mock emits 4
    // renderStatusBlock() calls — #1 is wiped by #2's cursor-up (in the same
    // pre-burst frame), while #2 / #3 / #4 each end up in scrollback or the
    // viewport after subsequent scrolling. 3 is the correct count for this mock.
    // If we see 4+, cursor-up is failing to overlap with prior status blocks,
    // which IS the bug this test exists to catch.
    expect(escLines.length).toBeLessThanOrEqual(3);
  });
});
