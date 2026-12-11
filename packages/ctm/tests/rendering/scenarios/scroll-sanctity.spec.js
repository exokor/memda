'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalText,
  installRenderIsolation,
  openCTM,
  sendInput,
  terminalActivationState,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Dragging the real xterm 6 ScrollableElement slider requires an actual
// scrollbar to paint. Playwright Chromium hides native scrollbars by default
// in headless mode — remove only that default (see
// terminal-history-v3-lifecycle.spec.js's identical override).
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });


async function createStreamingScrollSession(page, historyRows) {
  const producer = String.raw`
    let i = 0, streaming = false;
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.on('data', (data) => {
      for (const command of String(data)) {
        if (command === 'h') {
          let output = '';
          for (let n = 0; n < 40; n += 1) output += 'history-' + i++ + '\r\n';
          process.stdout.write(output);
        } else if (command === 's' && !streaming) {
          streaming = true;
          setInterval(() => process.stdout.write('stream-' + i++ + '\r\n'), 80);
        }
      }
    });
    process.stdout.write('SCROLL_READY\r\n');
  `;
  const sessionId = await createSession(page, 'node', ['-e', producer], { readyText: 'SCROLL_READY' });
  await waitForTerminalActivationSettled(page, sessionId);
  // A pre-attach burst can become a screen-only seed. Acknowledge each small
  // batch in the real client buffer before asking the PTY for another batch.
  for (let rows = 0; rows < historyRows; rows += 40) {
    expect(await sendInput(page, 'h')).toBe(true);
    await expect.poll(() => getTerminalText(page, sessionId), { timeout: 0 })
      .toContain('history-' + (rows + 39));
  }
  return sessionId;
}

test('streaming output and PageUp preserve user-owned normal-buffer scroll', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createStreamingScrollSession(page, 160);

  // History is now in the client buffer. Start live output only once input is owned.
  await expect.poll(async () => (
    (await terminalActivationState(page, sessionId))?.terminalInputEnabled
  ), { timeout: 0 }).toBe(true);
  expect(await sendInput(page, 'start')).toBe(true);
  await expect.poll(() => getTerminalText(page, sessionId), {
    timeout: 0,
  }).toContain('stream-');

  await expect.poll(() => page.evaluate((id) => {
    const term = window._ctmState.sessions.get(id)?.term;
    return Number(term?.buffer?.active?.baseY || 0);
  }, sessionId), { timeout: 0 }).toBeGreaterThan(20);

  const before = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    session.term.scrollLines(-8);
    session.writer._userScrollLocked = true;
    session.writer.followMode = false;
    const buffer = session.term.buffer.active;
    return {
      viewportY: buffer.viewportY,
      baseY: buffer.baseY,
      topLine: buffer.getLine(buffer.viewportY)?.translateToString(true) || '',
    };
  }, sessionId);
  // The 'stream-N' interval is already running; let it keep pushing live
  // output while the scroll lock is engaged, and verify it doesn't move the
  // user's viewport.
  await expect.poll(() => page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0
  ), sessionId), { timeout: 0 }).toBeGreaterThan(before.baseY);
  const during = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const buffer = session.term.buffer.active;
    return {
      viewportY: buffer.viewportY,
      baseY: buffer.baseY,
      topLine: buffer.getLine(buffer.viewportY)?.translateToString(true) || '',
      locked: session.writer._userScrollLocked,
      follow: session.writer.followMode,
    };
  }, sessionId);
  expect(during.baseY).toBeGreaterThan(before.baseY);
  expect(during.topLine).toBe(before.topLine);
  expect(during.locked).toBe(true);
  expect(during.follow).toBe(false);

  await page.locator('.xterm-helper-textarea').last().focus();
  const pageUpStart = during.viewportY;
  await page.keyboard.press('PageUp');
  // This poll previously had no options at all, so it fell back to the
  // 5000ms defaultExpectTimeout (playwright/lib/matchers/expect.js) — a
  // private clock tighter than every other wait in this test. timeout: 0
  // makes it a no-op override that defers to the per-test hang guard instead.
  await expect.poll(() => page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY
  ), sessionId), { timeout: 0 }).toBeLessThan(pageUpStart);
});

// Xterm's own
// ScrollableElement scrollbar is now hidden (app.css) -- ONE unified scrollbar per pane
// (public/js/unified-scrollbar.js, `[data-ctm-scrollbar] .ctm-unified-scrollbar-thumb`)
// is the single visible affordance. xterm's ScrollableElement STILL owns the wheel and
// drag-select auto-scroll inside the buffer -- only its VISUAL scrollbar moved.
// This now asserts the unified thumb's drag marks user-scroll intent; a separate
// drag-select auto-scroll check (below) covers the still-native xterm behavior.
test('dragging the unified scrollbar thumb locks the viewport against streamed output', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createStreamingScrollSession(page, 240);

  await expect.poll(async () => (
    (await terminalActivationState(page, sessionId))?.terminalInputEnabled
  ), { timeout: 0 }).toBe(true);
  expect(await sendInput(page, 'start')).toBe(true);
  await expect.poll(() => getTerminalText(page, sessionId), {
    timeout: 0,
  }).toContain('stream-');
  await expect.poll(() => page.evaluate((id) => (
    Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
  ), sessionId), { timeout: 0 }).toBeGreaterThan(30);

  // Exactly ONE unified scrollbar per pane, and xterm's own scrollbar is not
  // visible (its `.xterm-scrollable-element` computed style reports `scrollbar-width:
  // none`, the app.css rule this change added).
  const unifiedBars = page.locator('.term-container.active [data-ctm-scrollbar]');
  await expect(unifiedBars).toHaveCount(1, { timeout: 0 });
  const xtermScrollbarWidth = await page.evaluate(() => {
    const el = document.querySelector('.term-container.active .xterm-scrollable-element');
    return el ? getComputedStyle(el).scrollbarWidth : null;
  });
  expect(xtermScrollbarWidth).toBe('none');

  const thumb = page.locator('.term-container.active [data-ctm-scrollbar] .ctm-unified-scrollbar-thumb');
  await expect(thumb).toHaveCount(1, { timeout: 0 });
  const box = await thumb.boundingBox();
  expect(box).not.toBeNull();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // A large move (not a small nudge): segmentModel()'s `total` is recomputed on every
  // pointermove against the LIVE (still-streaming) buffer, so a small drag's fraction
  // delta is swamped by baseY's own growth between steps -- the resulting target row
  // trends UPWARD (tracks the growing tail) instead of down. A large drag overcomes the
  // streaming rate and drives the target down as a real drag this size does.
  await page.mouse.move(startX, Math.max(0, startY - 300), { steps: 8 });

  // "Within one frame": check the lock right after the browser has painted a
  // frame following the pointerdown/move, not after a polling backoff.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  const lockedAfterDrag = await page.evaluate((id) => (
    !!window._ctmState.sessions.get(id)?.writer?._userScrollLocked
  ), sessionId);
  expect(lockedAfterDrag).toBe(true);

  const viewportYAfterLock = await page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY
  ), sessionId);
  // Observe new output while the lock is engaged instead of assuming a delay suffices.
  const baseYAfterLock = await page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0
  ), sessionId);
  await expect.poll(() => page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0
  ), sessionId), { timeout: 0 }).toBeGreaterThan(baseYAfterLock);
  const viewportYAfterStream = await page.evaluate((id) => (
    window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY
  ), sessionId);
  expect(viewportYAfterStream).toBe(viewportYAfterLock);

  await page.mouse.up();
});

// With follow mode on, xterm 6's ScrollableElement must track
// xterm's own baseY-derived bottom, not the dead .xterm-viewport.scrollTop.
test('follow mode keeps the xterm 6 ScrollableElement scrollTop aligned to baseY', async ({ page }) => {
  await openCTM(page);
  // Stream the 300 lines AFTER the client has attached (same pattern as the
  // streaming test above) rather than bursting them before attach: a
  // pre-attach burst is delivered to a fresh client as a bootstrap snapshot
  // of the current screen only, not as 300 discrete scrollback-growing
  // writes, so baseY would never move off 0.
  const sessionId = await createSession(page, 'node', ['-e', `
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.once('data', () => {
      let i = 0;
      const iv = setInterval(() => {
        process.stdout.write('line-' + i + '\\r\\n');
        i += 1;
        if (i >= 300) clearInterval(iv);
      }, 5);
    });
    process.stdout.write('FOLLOW_SCROLL_READY\\r\\n');
  `], { readyText: 'FOLLOW_SCROLL_READY' });

  await expect.poll(async () => (
    (await terminalActivationState(page, sessionId))?.terminalInputEnabled
  ), { timeout: 0 }).toBe(true);
  expect(await sendInput(page, 'start')).toBe(true);
  await expect.poll(() => getTerminalText(page, sessionId), {
    timeout: 0,
  }).toContain('line-299');
  await expect.poll(() => page.evaluate((id) => (
    Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
  ), sessionId), { timeout: 0 }).toBeGreaterThan(0);

  // Let the ScrollableElement settle to the post-write follow-bottom position
  // before taking the exact-equality snapshot below.
  await expect.poll(() => page.evaluate((id) => {
    const term = window._ctmState.sessions.get(id)?.term;
    const scrollDims = term?._core?._viewport?._scrollableElement?.getScrollDimensions?.();
    const cellHeight = term?._core?._renderService?.dimensions?.css?.cell?.height;
    if (!scrollDims || !cellHeight) return false;
    return scrollDims.scrollTop === term.buffer.active.baseY * cellHeight;
  }, sessionId), { timeout: 0 }).toBe(true);

  const measured = await page.evaluate((id) => {
    const term = window._ctmState.sessions.get(id).term;
    const scrollDims = term._core._viewport._scrollableElement.getScrollDimensions();
    const cellHeight = term._core._renderService.dimensions.css.cell.height;
    return {
      scrollTop: scrollDims.scrollTop,
      baseY: term.buffer.active.baseY,
      cellHeight,
      expected: term.buffer.active.baseY * cellHeight,
    };
  }, sessionId);
  expect(measured.scrollTop).toBe(measured.expected);
});

// Hiding xterm's own ScrollableElement VISUAL scrollbar must not touch its
// drag-select auto-scroll -- a text selection dragged past the bottom edge of the pane
// still scrolls the buffer natively, exactly as before this change.
test('drag-select auto-scroll still works with the native xterm scrollbar hidden', async ({ page }) => {
  await openCTM(page);
  const sessionId = await createStreamingScrollSession(page, 200);

  await expect.poll(async () => (
    (await terminalActivationState(page, sessionId))?.terminalInputEnabled
  ), { timeout: 0 }).toBe(true);

  const screenBox = await page.locator('.term-container.active .xterm-screen').boundingBox();
  expect(screenBox).not.toBeNull();

  const baseYBefore = await page.evaluate((id) => (
    Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY || 0)
  ), sessionId);

  // Root cause: the session sits IDLE at the live tail
  // (ydisp === ybase, no streaming in this test) -- a drag PAST THE BOTTOM edge asks
  // xterm's SelectionService to auto-scroll DOWNWARD (toward newer content), which is a
  // correct, provable no-op with nothing newer to scroll into (confirmed live: xterm's
  // own _core.scrollLines(+12, false) was called repeatedly, ydisp stayed pinned at
  // ybase -- this is xterm behaving correctly, not the scrollbar hide breaking anything).
  // Drag PAST THE TOP edge instead: this buffer has real scrollback above it
  // (createStreamingScrollSession seeded 200 history rows before this test even starts),
  // so scrolling UP has somewhere real to go.
  const startX = screenBox.x + screenBox.width / 2;
  const startY = screenBox.y + screenBox.height - 8;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, screenBox.y - 40, { steps: 6 });

  await expect.poll(() => page.evaluate((id) => (
    Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY || 0)
  ), sessionId), { timeout: 0 }).toBeLessThan(baseYBefore);

  await page.mouse.up();
});
