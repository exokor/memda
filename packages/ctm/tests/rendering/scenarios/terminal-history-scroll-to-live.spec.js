'use strict';

// Rewritten since the original design
// The v2/v3 overlay (public/js/history-window-controller.js, `.ctm-history-v2-*`)
// is deleted -- terminal-history-viewport.js's Controller is now the only reader. The change removed
// the client-side `historySourceHint` entirely: this session has no scrollback archive (a
// fresh `node -e` process), so decideHistorySource picks the transcript source on its own
// (archivedRows === 0 needs no hint at all). The transcript pager now runs on the v2 route
// (lib/api/transcript-history.js serveTranscriptHistoryV2).
//
// A mocked fixture is no longer enough here -- the scenario needs real
// paged content taller than the viewport so the "scroll up, then back down to newest" steps
// are meaningful. Registers a real codex-shaped JSONL transcript + transcript_files DB row,
// exactly the way terminal-history-file-backed.spec.js's second test does, so the real v2
// route (not a mock) serves genuine rows before `enter()`. The scroll-to-live behaviour this
// spec pins (downward wheel at the newest row hands control back to the live terminal without
// a toolbar) is unchanged by which source is mounted -- both paint into the same
// `.ctm-history-overlay` / `.ctm-history-scroll`.

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.beforeEach(async ({ page }) => { await openCTM(page); });

test('downward wheel at the newest history edge returns naturally to the live terminal without a toolbar', async ({ page }) => {
  const script = [
    "process.stdout.write('HISTORY_LIVE_READY\\r\\n');",
    'process.stdin.setRawMode(true);',
    'process.stdin.resume();',
    "process.stdin.on('data', (chunk) => {",
    "  const text = chunk.toString('utf8');",
    "  if (text.includes('\\u0003')) process.exit(0);",
    "  process.stdout.write('HISTORY_ECHO:' + text);",
    '});',
    'setInterval(() => {}, 60000);',
  ].join('\n');
  const sid = await createSession(page, 'node', ['-e', script], {
    cols: 120,
    rows: 30,
    readyText: 'HISTORY_LIVE_READY',
  });

  // Give the reader real, taller-than-the-pane content -- exactly the
  // terminal-history-file-backed.spec.js "real file-backed endpoint" fixture pattern (a
  // codex-shaped JSONL of function_call_output records + a transcript_files DB row) so the
  // real v2 route serves genuine paged rows instead of a single short mocked window.
  const info = getServerInfo();
  expect(info.port).not.toBe(3456);
  expect(info.port).not.toBe(3457);
  const source = path.join(info.dataDir, `history-fixture-scroll-${sid}.jsonl`);
  fs.writeFileSync(source, Array.from({ length: 400 }, (_, i) => JSON.stringify({
    type: 'response_item', payload: {
      type: 'function_call_output', call_id: `scroll-call-${i}`,
      output: `SCROLL_TOOL_${String(i).padStart(4, '0')} ${'x'.repeat(160)}`,
    },
  }) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'ok')`).run(
      source, sid, sid, String(stat.dev), String(stat.ino), stat.size, stat.size,
    );
  } finally { db.close(); }

  const entered = await page.evaluate(async (id) => {
    const session = window._ctmState.sessions.get(id);
    window.__historyLiveTerm = session.term;
    window.__historyLiveGeometry = { cols: session.term.cols, rows: session.term.rows };
    return window.TerminalHistoryViewport.enter(id, 'render-test');
  }, sid);
  expect(entered).toBe(true);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);
  await expect(page.locator('.ctm-history-error-notice')).toHaveCount(0);

  // The fixture's 400 wrapped-tool-output rows must overflow the 30-row pane, or
  // the "scroll up 2 rows" step below is a no-op and atNewest can never go false. The
  // transcript rows land asynchronously and the history Terminal is resized to `lines.length`
  // rows in the render path, so the element height settles a frame or two after `enter()`
  // resolves -- poll instead of reading it immediately.
  await expect.poll(() => page.evaluate((id) => {
    const controller = window.TerminalHistoryViewport.get(id);
    return controller.scrollEl.scrollHeight > controller.scrollEl.clientHeight;
  }, sid)).toBe(true);

  // Under the one-pager model, entry itself lands AT the newest row
  // (scrollTop already at the bottom -- there is no separate "mode" to additionally scroll
  // into), so `atNewest` is truthfully true right here, immediately after mount. Poll for the
  // same reason as the overflow check above -- the scroll position settles alongside the
  // element height once the async transcript rows land and the terminal is resized.
  await expect.poll(() => page.evaluate((id) => {
    const controller = window.TerminalHistoryViewport.get(id);
    return controller.scrollEl.scrollTop + controller.scrollEl.clientHeight >=
      controller.scrollEl.scrollHeight - 1;
  }, sid)).toBe(true);
  const before = await page.evaluate((id) => {
    const controller = window.TerminalHistoryViewport.get(id);
    return {
      active: controller.active,
      source: controller.source,
      atNewest: controller.scrollEl.scrollTop + controller.scrollEl.clientHeight >=
        controller.scrollEl.scrollHeight - 1,
    };
  }, sid);
  expect(before).toEqual({ active: true, source: 'transcript', atNewest: true });

  // Scroll UP a couple of rows: no longer at the newest row, but still very much active --
  // an upward gesture (or an ignored horizontal/ctrl-modified one) must never be mistaken
  // for the downward "return to live" exit.
  await page.evaluate((id) => {
    const controller = window.TerminalHistoryViewport.get(id);
    controller.scrollEl.scrollTop = Math.max(0, controller.scrollEl.scrollTop - 2 * (controller.rowHeight || 20));
  }, sid);
  const scrolledUp = await page.evaluate((id) => {
    const controller = window.TerminalHistoryViewport.get(id);
    return {
      active: controller.active,
      atNewest: controller.scrollEl.scrollTop + controller.scrollEl.clientHeight >=
        controller.scrollEl.scrollHeight - 1,
    };
  }, sid);
  expect(scrolledUp).toEqual({ active: true, atNewest: false });

  await page.dispatchEvent('.ctm-history-overlay', 'wheel', { deltaX: 0, deltaY: -80 });
  expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);
  await page.dispatchEvent('.ctm-history-overlay', 'wheel', { deltaX: 80, deltaY: 2 });
  expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);
  await page.dispatchEvent('.ctm-history-overlay', 'wheel', { deltaX: 0, deltaY: 80, ctrlKey: true });
  expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);

  // Wheel back DOWN to the newest row (still active -- reaching the bottom is not itself an
  // exit, only a downward gesture ONCE ALREADY THERE is -- see _archiveAtNewest's header
  // comment: the transcript reader's newest row is always the DOM bottom, a plain append-
  // on-top accumulator, not a virtual-spacer pager).
  await page.evaluate((id) => {
    const scroll = window.TerminalHistoryViewport.get(id).scrollEl;
    scroll.scrollTop = scroll.scrollHeight;
  }, sid);
  expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(true);

  // One more downward wheel, now genuinely at the newest row, hands the viewport back to
  // the already-live terminal without a mode-control click.
  await page.locator('.ctm-history-scroll').hover();
  await page.mouse.wheel(0, 80);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
  expect(await page.evaluate((id) => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);

  const liveState = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const controller = window.TerminalHistoryViewport.get(id);
    return {
      sameTerm: session.term === window.__historyLiveTerm,
      sameGeometry: session.term.cols === window.__historyLiveGeometry.cols &&
        session.term.rows === window.__historyLiveGeometry.rows,
      historyTermReleased: controller.term === null,
    };
  }, sid);
  expect(liveState).toEqual({
    sameTerm: true,
    sameGeometry: true,
    historyTermReleased: true,
  });

  const focusState = await page.evaluate(() => ({
    tag: document.activeElement && document.activeElement.tagName,
    className: document.activeElement && document.activeElement.className,
  }));
  expect(focusState).toEqual({ tag: 'TEXTAREA', className: 'xterm-helper-textarea' });
  await page.evaluate(() => {
    window.__historyLiveKeydown = [];
    document.addEventListener('keydown', (event) => {
      window.__historyLiveKeydown.push({ key: event.key, className: event.target.className });
    }, { capture: true, once: true });
  });
  await page.keyboard.press('z');
  await expect.poll(() => page.evaluate(() => window.__historyLiveKeydown)).toEqual([
    { key: 'z', className: 'xterm-helper-textarea' },
  ]);
});
