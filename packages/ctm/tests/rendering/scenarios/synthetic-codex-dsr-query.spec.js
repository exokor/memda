'use strict';
// Provider-shaped scenario: replay the terminal query exchange a ratatui TUI such as Codex
// writes at startup:
//   \x1b[?2004h \x1b[>7u \x1b[?1004h \x1b[6n \x1b[?u \x1b[c \x1b]10;?\x1b\\
// xterm.js must consume all of these silently — none of the marker
// fragments should surface as visible text. If CTM's PTY pipeline
// strips or splits these, ratatui-based tools (Codex, gitui, bottom)
// freeze waiting for a terminal response.
//
// Fixture: tests/rendering/fixtures/synthetic-codex/dsr-query.bin (emitted by make-fixtures.js)

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

// Paint barrier after the fixture's last byte: two animation frames — the terminal's own frame, an
// event, never a wall clock (the double-rAF idiom of helpers/terminal-helpers.js:71). This is the
// state the removed sleep stood in for.
function waitForTerminalPaint(page) {
  return page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('Codex DSR/DA query bytes', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Codex query exchange produces no visible text leakage', async ({ page }) => {
    test.setTimeout(30000);

    const sid = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-codex', 'dsr-query.bin'),
      '--keep-alive-ms=1500',
    ]);

    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
    // The sentinel above proves the whole stream parsed; this only lets the renderer paint it
    // before the buffer is read.
    await waitForTerminalPaint(page);

    const text = await getTerminalText(page, sid);

    // None of the query fragments should appear as visible text. If any
    // do, xterm.js failed to consume them and ratatui tools will see
    // their own output echoed back as user input → freeze.
    for (const literal of ['?2004h', '>7u', '?1004h', '[6n', '?u', '[c', ']10;?']) {
      expect(text, `query fragment "${literal}" leaked into rendered text`).not.toContain(literal);
    }

    // Sanity: only the harness markers should be visible — the entire
    // 40-byte fixture is queries that xterm.js consumes silently.
    expect(text).toContain('===FIXTURE_START===');
    expect(text).toContain('===FIXTURE_DONE===');
  });

  test('reply backstop is unconditional while typing, paste, mouse, and arrows still forward', async ({ page }) => {
    const sid = await createSession(page, 'node', [
      '-e',
      'process.stdout.write("===INPUT_MATRIX_READY===\\n"); setInterval(()=>{}, 60000)',
    ]);
    await waitForTerminalOutput(page, '===INPUT_MATRIX_READY===', { sessionId: sid });

    const result = await page.evaluate((sessionId) => {
      const s = window._ctmState?.sessions?.get(sessionId);
      const ws = window._ctmState?.ws;
      if (!s?._terminalHandleProviderControlData || !ws || typeof ws.send !== 'function') {
        return { error: 'missing terminal input harness' };
      }
      const sent = [];
      const originalSend = ws.send;
      ws.send = (payload) => sent.push(JSON.parse(String(payload)));
      try {
        s._terminalHandleProviderControlData('\x1b]10;rgb:c0c0/caca/f5f5\x1b\\');
        s._terminalHandleProviderControlData('\x1b[?997;1n');
        s._terminalHandleProviderControlData('a');
        s._terminalHandleProviderControlData('\x1b[A');
        s._terminalHandleProviderControlData('\x1b[<0;10;20M');
        s._terminalHandleProviderControlData('\x1b[200~]10;rgb:not-a-reply\x1b[201~');
      } finally {
        ws.send = originalSend;
      }
      return {
        inputs: sent.filter(message => message.type === 'input').map(message => message.data),
        drops: sent.filter(message => message.type === 'client-diag' && message.event === 'device-reply-dropped'),
      };
    }, sid);

    expect(result.error).toBeUndefined();
    expect(result.drops).toHaveLength(2);
    expect(result.inputs).toEqual([
      'a',
      '\x1b[A',
      '\x1b[<0;10;20M',
      '\x1b[200~]10;rgb:not-a-reply\x1b[201~',
    ]);
  });
});
