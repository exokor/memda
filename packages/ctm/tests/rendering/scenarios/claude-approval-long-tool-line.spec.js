// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('node:fs');
const os = require('node:os');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  getTerminalDimensions,
  switchTab,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('Claude Code long approval/tool-line rendering', () => {
  let controlDir = null;
  test.afterEach(async () => { if (controlDir) fs.rmSync(controlDir, { recursive: true, force: true }); controlDir = null; });
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('does not leave stale wrapped command fragments after a fit during approval', async ({ page }) => {
    test.setTimeout(90000);

    controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-long-approval-phases-'));
    await page.setViewportSize({ width: 1680, height: 820 });
    const sid = await createSession(page, path.join(MOCK_DIR, 'claude-approval-long-tool-line.js'), [controlDir], {
      cols: 179,
      rows: 24,
    });

    await switchTab(page, sid);
    await page.evaluate(() => {
      if (typeof window.fitActiveTerminal === 'function') window.fitActiveTerminal();
    });
    // No explicit deadline: the wait ends on the settled-dims condition, and this test's own
    // per-test guard (`test.setTimeout(90000)` above) bounds a genuine wedge. The config's
    // `use.actionTimeout` is unset, so Playwright's waitForFunction default is no deadline at all.
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) return false;
      const key = `${s.term.cols}x${s.term.rows}`;
      s.__ctmLongApprovalStableDims = s.__ctmLongApprovalLastDims === key
        ? Number(s.__ctmLongApprovalStableDims || 0) + 1
        : 0;
      s.__ctmLongApprovalLastDims = key;
      return s.__ctmLongApprovalStableDims >= 2;
    }, sid);
    fs.writeFileSync(path.join(controlDir, 'paint'), 'ready');
    await waitForTerminalOutput(page, '===CLAUDE_LONG_APPROVAL_READY===', { sessionId: sid });
    const before = await getTerminalDimensions(page, sid);
    expect(before.cols).toBeGreaterThanOrEqual(40);

    // The real bug is a CTM-originated fit/resize while Claude owns a live
    // approval/tool block. A narrower viewport increases wrapped-row count;
    // without frame/snapshot repair, the subsequent cursor-up clear can miss
    // stale rows from the wider layout.
    await page.setViewportSize({ width: 900, height: 820 });
    await page.evaluate(() => {
      if (typeof window.fitActiveTerminal === 'function') window.fitActiveTerminal();
    });
    await page.waitForFunction(({ sid, cols }) => {
      const s = window._ctmState.sessions.get(sid);
      const proposal = s && s.fitAddon && s.fitAddon.proposeDimensions();
      return s && s.term && s.term.cols === cols && s._claudeDeferredFitTimer != null
        && s._terminalFitOwed && s._terminalFitOwed.cause === 'stream-deferred'
        && proposal && proposal.cols < cols;
    }, { sid, cols: before.cols });
    const mid = await getTerminalDimensions(page, sid);
    expect(mid.cols).toBeLessThanOrEqual(before.cols);
    expect(mid.rows).toBeGreaterThan(10);

    fs.writeFileSync(path.join(controlDir, 'redraw'), 'ready');
    await waitForTerminalOutput(page, '===CLAUDE_LONG_APPROVAL_DONE===', { sessionId: sid });
    await switchTab(page, sid);
    await waitForTerminalOutput(page, '===CLAUDE_LONG_APPROVAL_DONE===', { sessionId: sid });
    await page.waitForFunction(({ id, cols }) => { const s = window._ctmState.sessions.get(id); return s && s.term.cols < cols && (!s.writer || (!s.writer.scheduled && !s.writer._chunking && !s.writer.queue.length)); }, { id: sid, cols: before.cols });

    // That barrier is satisfied in the SAME turn as the product's intended narrowing
    // clear: runtime-21.js:299-309 runs `s.term.clear()` and then an ASYNC
    // `_sendTerminalRestoreRequest(sessionId, 'reflow', { redraw: true })` that repaints from
    // source. Sampling the buffer the instant the writer drains can therefore catch the
    // emptied frame (observed: a blank 37-col line). Poll the real text helper until the
    // redraw has repainted the expected composer/tool line, then run every assertion below on
    // that SETTLED text (the negative stale-fragment assertions are only meaningful on it).
    let text = '';
    await expect.poll(async () => { text = await getTerminalText(page, sid); return text; })
      .toContain('Bash1744970 bytes written');

    await page.locator(`[id="term-${sid}"] .xterm-screen`).screenshot({
      path: test.info().outputPath('claude-approval-long-tool-line-after-fit.png'),
    });

    expect(text).toContain('Bash1744970 bytes written');
    expect(text).toContain('===CLAUDE_LONG_APPROVAL_DONE===');
    expect(text).not.toContain('--print-to-pdf');
    expect(text).not.toContain('Google\\ Chrome');
    expect(text).not.toContain('Waiting…');
  });
});
