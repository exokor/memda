// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('Output budget throttling', () => {
  test('terminal shows complete output after budget-throttled rapid output', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    // Create a second session first so we have a tab to switch away to
    const sessionIdle = await createSession(page, 'node', [
      '-e', 'process.stdout.write("idle\\n"); setInterval(() => {}, 60000);',
    ]);
    await waitForTerminalOutput(page, 'idle');

    // Create the rapid output session
    const sessionRapid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'rapid-output.js'),
    ]);

    // Wait for the producer to finish (the process stays alive after ===END===), then let the
    // snapshot restore below prove the restored terminal is complete. The event is the terminal
    // holding the process's own final sentinel: `===END===` is the last thing rapid-output.js
    // writes, so a terminal that has it has the whole 1.2 MB burst. The sentinel reaches the
    // client either as live raw output or inside the server's debounced clean snapshot
    // (lib/session-create/response.js:445-457 -- that debounce exists precisely so the mirror
    // captures sentinels like ===END===), so waiting on the terminal is a wait on the state the
    // assertions below read, not a 10 s guess at how long 1.2 MB takes.
    await waitForTerminalOutput(page, '===END===', { sessionId: sessionRapid });

    // Switch away and back to force a full snapshot restore from headless terminal.
    // The beat between the two switches is two animation frames, not a fixed 500 ms:
    // switchTab already proved the tab activated and its restore settled, and the frame barrier
    // runs after every task that hide-triggered lease revoke queued. Nothing here is a verdict.
    await switchTab(page, sessionIdle);
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    await switchTab(page, sessionRapid);
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('===END===')) return true;
      }
      return false;
    }, sessionRapid);

    // After snapshot restore, terminal should show the end marker
    const text = await getTerminalText(page);
    expect(text).toContain('===END===');

    // Verify final lines are present (not garbled)
    const lines = text.split('\n').filter(l => l.startsWith('LINE-'));
    expect(lines.length).toBeGreaterThan(0);
    // Last visible lines should have high line numbers
    const lastLine = lines[lines.length - 1];
    const lineNum = parseInt(lastLine.match(/LINE-(\d+)/)?.[1] || '0');
    expect(lineNum).toBeGreaterThan(1000);

    // Screenshot artifact only (nothing is asserted on the image). Wait for the restored screen
    // element to be painted -- a visibility wait plus two animation frames -- instead of
    // the fixed 2 s that used to stand in for "the repaint has happened".
    const el = page.locator('.term-container.active .xterm-screen');
    await expect(el).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    await el.screenshot({ path: test.info().outputPath('after-rapid-output-restore.png') });
  });
});
