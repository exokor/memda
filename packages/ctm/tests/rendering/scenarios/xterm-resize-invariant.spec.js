// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test('local browser xterm repairs live rows after the #6063 resize shape', async ({ page }) => {
  await openCTM(page);

  await page.evaluate(() => {
    const host = document.createElement('div');
    Object.assign(host.style, { position: 'fixed', left: '-2000px', width: '800px', height: '500px' });
    document.body.appendChild(host);
    const term = new window.Terminal({ cols: 39, rows: 18, scrollback: 100, allowProposedApi: true });
    term.open(host);
    window.__resizeInvariant = { host, term, write1Done: false, write2Done: false };
    term.write(Array.from({ length: 22 }, (_, index) => `line-${index}\r\n`).join('') + '\x1b[4A', () => {
      window.__resizeInvariant.write1Done = true;
    });
  });

  // Wait for xterm's write callback via Playwright's own polling (page.waitForFunction)
  // instead of an internal setTimeout watchdog racing the callback — a real hang here
  // still fails the test, with Playwright's own timeout error.
  await page.waitForFunction(() => window.__resizeInvariant?.write1Done === true);

  const midState = await page.evaluate(() => {
    const { term } = window.__resizeInvariant;
    const buffer = term._core._bufferService.buffer;
    const ybaseBefore = buffer.ybase;
    buffer.lines.length = 18;
    term.resize(37, 23);
    const liveRows = buffer.lines.length;
    term.write('\x1b[18;1H\x1b[2Krow17\x1b[19;1H\x1b[2Krow18', () => {
      window.__resizeInvariant.write2Done = true;
    });
    return { ybaseBefore, liveRows, rows: term.rows };
  });

  await page.waitForFunction(() => window.__resizeInvariant?.write2Done === true);

  const result = await page.evaluate(() => {
    const { term, host } = window.__resizeInvariant;
    const buffer = term._core._bufferService.buffer;
    const out = {
      ybaseAfter: buffer.ybase,
      row18: term.buffer.active.getLine(18)?.translateToString(true) || '',
    };
    term.dispose();
    host.remove();
    delete window.__resizeInvariant;
    return out;
  });

  expect(midState.ybaseBefore).toBe(5);
  expect(result.ybaseAfter).toBe(0);
  expect(midState.rows).toBe(23);
  const invariant = midState.liveRows >= result.ybaseAfter + midState.rows;
  expect(invariant, JSON.stringify({ ...midState, ...result })).toBe(true);
  expect(result.row18).toContain('row18');
});
