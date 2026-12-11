'use strict';
// Recorded-shape scenario: replay a recorded Claude Code startup PTY stream
// (truecolor logo banner + welcome panel) and assert xterm.js renders it
// without leaking control-sequence text into the buffer. Mocks miss this
// path because they emit cursor-up + erase, while real CC uses
// cursor-forward + overwrite with 24-bit color.
//
// Fixture: tests/rendering/fixtures/synthetic-cc/startup.ansi
//   5 009 bytes in a recorded CC startup shape. Contains \x1b[?2026h sync
//   updates, \x1b[38;2;R;G;Bm truecolor, and OSC 0 title.

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

// Paint barrier after the fixture's last byte: two animation frames — the terminal's own frame, an
// event, never a wall clock (the double-rAF idiom of helpers/terminal-helpers.js:71). This is the
// state the removed "RAF settle" sleep stood in for.
function waitForTerminalPaint(page) {
  return page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('Real CC startup bytes', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('startup banner renders without leaked control sequences', async ({ page }) => {
    test.setTimeout(45000);

    const sid = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'startup.ansi'),
      '--keep-alive-ms=2000',
    ]);

    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
    // The sentinel above proves the whole stream parsed; this only lets the renderer paint it
    // before the buffer is read.
    await waitForTerminalPaint(page);

    const text = await getTerminalText(page, sid);

    // Sanity: visible CC banner text survives cursor-forward layout.
    expect(text).toContain('Claude');

    // The raw escape byte must never survive into the visible buffer.
    expect(text).not.toContain(String.fromCharCode(0x1b));

    // These CSI parameter shapes are never legitimate prose and only
    // surface if xterm.js failed to consume the introducing CSI.
    for (const literal of ['?2026h', '?2026l', '?2004h', '?1004h']) {
      expect(text).not.toContain(literal);
    }
  });
});
