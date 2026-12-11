'use strict';
// Recorded-shape scenario: replay the truecolor logo region of a CC startup
// and assert xterm.js produces non-default fg/bg colors at the rendered
// cells. Mocks only emit basic 16-color SGR; real CC uses
// \x1b[38;2;R;G;Bm — a different code path.
//
// Fixture: tests/rendering/fixtures/synthetic-cc/truecolor-output.ansi

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, installRenderIsolation } = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

test.describe('Recorded-shape CC truecolor cells', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('24-bit truecolor cells render with non-default fg color', async ({ page }) => {
    test.setTimeout(45000);

    const sid = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'truecolor-output.ansi'),
      '--keep-alive-ms=60000',
    ]);

    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });

    const colored = await page.evaluate((sessionId) => {
      const expected = (215 << 16) | (119 << 8) | 87;
      const term = window._ctmState.sessions.get(sessionId)?.term;
      const buffer = term?.buffer?.active;
      if (!buffer) return false;
      for (let row = 0; row < Math.min(10, buffer.length); row += 1) {
        const line = buffer.getLine(row);
        if (!line) continue;
        for (let col = 0; col < Math.min(80, term.cols); col += 1) {
          const cell = line.getCell(col);
          if (cell?.getChars?.().trim() && cell.isFgRGB?.() && cell.getFgColor() === expected) return true;
        }
      }
      return false;
    }, sid);
    expect(colored).toBe(true);
  });
});
