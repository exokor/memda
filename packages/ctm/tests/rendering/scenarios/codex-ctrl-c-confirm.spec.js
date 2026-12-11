'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  getTerminalText,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Codex Ctrl+C confirmation', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Ctrl+C clears Codex draft, then closes an empty Codex session after confirmation', async ({ page }) => {
    test.setTimeout(45000);

    const runner = path.join(os.tmpdir(), `ctm-codex-ctrl-c-confirm-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
process.stdout.write('READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
let ctrlCCount = 0;
process.stdin.on('data', (chunk) => {
  if (chunk.includes(3)) {
    ctrlCCount += 1;
    process.stdout.write('CTRL_C_RECEIVED_' + ctrlCCount + '\\r\\n');
  }
});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 30 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/usr/local/bin/codex' };
      }, sid);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
      let unexpectedDialog = null;
      const unexpectedDialogHandler = async (dialog) => {
        unexpectedDialog = dialog.message();
        await dialog.dismiss();
      };
      page.on('dialog', unexpectedDialogHandler);
      await page.keyboard.type('draft');
      await page.keyboard.press('Control+C');
      await waitForTerminalOutput(page, 'CTRL_C_RECEIVED_1', { sessionId: sid });
      page.off('dialog', unexpectedDialogHandler);
      expect(unexpectedDialog).toBe(null);
      await expect.poll(() => page.evaluate((sessionId) => {
        return window._ctmState.sessions.get(sessionId)?._terminalInputDraft?.text || '';
      }, sid)).toBe('');

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
      const dismissDialogPromise = page.waitForEvent('dialog');
      const dismissPressPromise = page.keyboard.press('Control+C');
      const dismissDialog = await dismissDialogPromise;
      expect(dismissDialog.message()).toContain('Close Codex session');
      await dismissDialog.dismiss();
      await dismissPressPromise;
      // Absence of a forwarded SIGINT: the poll reads the terminal text the dismissed press
      // would have produced. Its own deadline is gone: expect.timeout (60 s,
      // playwright.config.js) is the only bound, and the test's own 45 s guard caps it.
      await expect.poll(() => getTerminalText(page, sid), {
        message: 'dismissed empty-input Ctrl+C confirmation should not forward SIGINT',
      }).not.toContain('CTRL_C_RECEIVED_2');
      await expect.poll(() => page.evaluate((sessionId) => {
        return window._ctmState.sessions.has(sessionId);
      }, sid)).toBe(true);

      await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
      const acceptDialogPromise = page.waitForEvent('dialog');
      const acceptPressPromise = page.keyboard.press('Control+C');
      const acceptDialog = await acceptDialogPromise;
      expect(acceptDialog.message()).toContain('will close this session and its tab');
      await acceptDialog.accept();
      await acceptPressPromise;
      await expect.poll(() => page.evaluate((sessionId) => {
        return {
          exists: window._ctmState.sessions.has(sessionId),
          tabExists: !!document.querySelector(`#tabbar .tab[data-session-id="${sessionId}"]`),
          panelExists: !!document.getElementById(`term-${sessionId}`),
        };
      }, sid)).toEqual({ exists: false, tabExists: false, panelExists: false });
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
