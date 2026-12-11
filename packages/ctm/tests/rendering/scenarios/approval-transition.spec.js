// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  sendInput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

// Paint barrier for the informational screenshots: two animation frames — the terminal's own
// frame, an event, never a wall clock (the double-rAF idiom of helpers/terminal-helpers.js:71).
function waitForTerminalPaint(page) {
  return page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('Approval transition rendering', () => {
  test('approval prompt renders cleanly before and after interaction', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    await createSession(page, 'node', [path.join(MOCK_DIR, 'approval-prompt.js')]);
    await waitForTerminalOutput(page, '===APPROVAL_PROMPT_READY===');

    // The sentinel above already proves the prompt text is in the buffer; this only has to let
    // the renderer paint it before the informational screenshot.
    await waitForTerminalPaint(page);

    // Informational screenshot of the approval prompt
    const el = page.locator('.term-container.active .xterm-screen');
    await el.screenshot({ path: test.info().outputPath('approval-prompt-clean.png') });

    // Send "1" to approve (followed by newline since we're not in raw mode)
    await sendInput(page, '1\n');
    await waitForTerminalOutput(page, '===APPROVAL_DONE===');
    await waitForTerminalPaint(page);

    // Informational screenshot after approval
    await el.screenshot({ path: test.info().outputPath('approval-after-accept.png') });

    // Verify no garbled text — the output should contain expected strings
    const text = await getTerminalText(page);
    expect(text).toContain('Bash command');
    expect(text).toContain('file1.txt');
  });
});
