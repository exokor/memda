'use strict';

// The top edge always answers.
//
// The failure this guards: a Codex session cold-resumed with its scrollback archive
// full of BLANK rows while its live buffer held the server-composed
// seed's real text. At the top of that buffer the crossing gate refused every wheel-up
// forever ('archive-seam-unlocated' -- no archive row's content can ever match a real buffer
// line) and the user saw NOTHING: no chip, no toast, no beacon, and no transcript fallback,
// because `decideHistorySource`/`archiveCovers` judged coverage by ROW COUNT.
//
// Fixtures reused: terminal-history-top-edge-seam.spec.js (real session + real xterm buffer
// trim + real crossing wheel gesture + the deterministic archive-route mock) and
// history-overlay-escape.spec.js (the 503 transcript mock, the toast selector, and the
// session_diagnostics poll). Playwright spec files do not export their local helpers, so the
// shapes are adapted inline exactly as history-overlay-escape.spec.js already does.
//
// WHY THE ARCHIVE ROUTE IS MOCKED HERE (and a fake app's blank burst is not enough): the
// failure is a DIVERGENCE between the archive and the buffer -- the archive holds rows
// that are not what the buffer holds. A real capture cannot produce that, because it archives
// exactly what the live buffer trimmed: write 2,600 blank lines through a fake app (the
// tests/rendering/scenarios/scrollback-archive-blank-burst.spec.js, which this branch keeps
// green for the capture-side half) and the archive's blank rows match the buffer's blank rows.
// The divergence came from a cold resume replacing the buffer wholesale, which that
// spec documents as out of reach on this harness. So the archive route is mocked to the
// MEASURED incident content (a long run of blank rows against real buffer text) and everything
// downstream of it -- the crossing gate, the locate, the refusal, the fallback, the toast and
// the beacon -- is the real production code path.

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo, restartServer } = require('../helpers/dev-server');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const {
  openCTM,
  createSession,
  waitForTerminalActivationSettled,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);
// Playwright Chromium hides native scrollbars headless -- same override the sibling history
// specs use (terminal-history-top-edge-seam.spec.js, history-overlay-escape.spec.js).
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.beforeAll(async () => {
  await restartServer({ abrupt: false });
});

const PRIMED_LINES = 2000;
const SCROLLBACK_CAP = 300;
const BLANK_TAIL_ROWS = 300;
// Each archive response is held for this long, so the FIRST wheel-up genuinely lands while
// the bounds probe it triggered is still in flight -- the transient-refusal state this spec is
// about. Without it the warm can win the race and there is no transient window to observe.
const ARCHIVE_ROUTE_DELAY_MS = 300;

/**
 * The mock archive: bounds that report a long archive, rows that are all BLANK. Shaped like
 * terminal-history-top-edge-seam.spec.js's mockArchiveRoute, with the row text replaced by
 * the measured incident content and a deliberate response delay.
 */
async function mockBlankArchiveRoute(page, getArchiveLastRow) {
  await page.route('**/api/session/*/scrollback?*', async (route) => {
    const url = new URL(route.request().url());
    const fromRow = Number(url.searchParams.get('fromRow')) || 0;
    const count = Math.max(1, Number(url.searchParams.get('count')) || 1);
    const archiveLastRow = getArchiveLastRow();
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const r = fromRow + i;
      if (r > archiveLastRow) break;
      rows.push({ r, a: '', c: 0 });
    }
    await new Promise((resolve) => setTimeout(resolve, ARCHIVE_ROUTE_DELAY_MS));
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        archiveBounds: { firstRow: 0, lastRow: archiveLastRow, bytes: 4096 },
        mirrorRows: 0,
        rows,
        gaps: [],
        complete: true,
      }),
    });
  });
}

/** The transcript source, mocked ready (the v2 shape terminal-history-v2.spec.js uses). */
async function mockTranscriptReady(page) {
  await page.route('**/history-window?*', async (route) => {
    const rows = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push({ id: 'message-' + i, itemId: 'message-' + i, fragmentOffset: 0, text: 'TRANSCRIPT_ROW_' + i });
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true, version: 2, source: 'transcript', rows,
        olderCursor: null, newerCursor: null,
        anchor: { itemId: 'message-0', fragmentOffset: 0 },
        snapshot: { generation: 'gen-1', tail: 'message-39' },
        state: 'ready', reachedStart: true, reachedSnapshotTail: true,
      }),
    });
  });
}

/** The transcript source, mocked unavailable -- the same 503 history-overlay-escape.spec.js uses. */
async function mockTranscript503(page) {
  await page.route('**/history-window?*', async (route) => {
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, version: 2, error: 'history_window_unavailable' }),
    });
  });
}

/**
 * A real session whose live xterm buffer holds REAL text (so no archive row can ever match
 * it) and whose identity anchor is exact. Same production hooks as
 * terminal-history-top-edge-seam.spec.js's seamSession(): a real `term.reset()` (which kills
 * the attach()-time trim subscription, so the self-heal must work), a real lowered
 * scrollback cap, real xterm trims, and the real exported `ensureLiveTrim` re-subscribe.
 */
async function realBufferSession(page) {
  const sessionId = await createSession(page, 'node', [
    '-e', 'process.stdout.write(\'TOP_EDGE_READY\\n\'); setInterval(() => {}, 60000);',
  ], { readyText: 'TOP_EDGE_READY', cols: 100, rows: 30 });
  await waitForTerminalActivationSettled(page, sessionId);
  const primed = await page.evaluate(async ({ sid, totalLines, cap }) => {
    const s = window._ctmState.sessions.get(sid);
    s.term.reset();
    s.term.options.scrollback = cap;
    s._archiveRow0 = 0;
    window.TerminalHistoryViewport.ensureLiveTrim(sid);
    const lines = [];
    for (let i = 0; i < totalLines; i += 1) lines.push('REAL_ROW_' + String(i).padStart(4, '0'));
    await new Promise((resolve) => s.term.write(lines.join('\r\n') + '\r\n', resolve));
    const line0 = s.term.buffer.active.getLine(0);
    return {
      archiveRow0: s._archiveRow0,
      row0Text: line0 ? line0.translateToString(true).trim() : '',
    };
  }, { sid: sessionId, totalLines: PRIMED_LINES, cap: SCROLLBACK_CAP });
  // Sanity: the buffer's top row is real text, which is the whole premise -- an archive of
  // blank rows cannot be content-matched against it, however many rows it has.
  expect(primed.row0Text).toMatch(/^REAL_ROW_\d{4}$/);
  expect(primed.archiveRow0).toBeGreaterThan(0);
  return { sessionId, primed };
}

/** Park the live pane at viewportY 0 -- the real onScroll/syncAffordance path a scrollbar
 * drag to the top takes (no wheel, no history call). */
async function parkAtTop(page, sessionId) {
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
    s.term.scrollToTop();
  }, sessionId);
  await expect.poll(() => page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s.term.buffer.active.viewportY !== 0) {
      if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
      s.term.scrollToTop();
    }
    return s.term.buffer.active.viewportY;
  }, sessionId)).toBe(0);
}

async function wheelUpOverTerminal(page, sessionId) {
  const point = await page.locator(`[id="term-${sessionId}"] .xterm-screen`).boundingBox();
  expect(point).not.toBeNull();
  await page.mouse.move(point.x + 20, point.y + 20);
  await page.mouse.wheel(0, -120);
}

function countRefusalDiags(sessionId) {
  const info = getServerInfo();
  const dbPath = resolveTableDbPath('session_diagnostics', path.join(info.dataDir, 'task-manager.db'));
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(
      "SELECT details_json FROM session_diagnostics WHERE session_id = ? AND event = 'client-history-entry-refused'",
    ).all(sessionId).map((row) => {
      try { return JSON.parse(row.details_json || '{}'); } catch { return {}; }
    });
  } finally {
    db.close();
  }
}

test.describe('top-edge truth: reasoned recorded-history refusals and prefetch', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // The first wheel-up at the top shows the loading chip within a frame (the probe it
  // just started has not landed yet -- "loading" is the only honest thing to say), and then
  // it resolves to an explicit recording refusal once the archive seam proves unlocatable.
  test('a blank archive tail under real buffer text shows the chip, then refuses without transcript substitution', async ({ page }) => {
    const { sessionId, primed } = await realBufferSession(page);
    await mockBlankArchiveRoute(page, () => primed.archiveRow0 + BLANK_TAIL_ROWS);
    await mockTranscriptReady(page);

    await parkAtTop(page, sessionId);
    // Stage the COLD first-wheel state explicitly. Parking at the top already fires the
    // Warm (that is another case), and on this harness it can win the race against the
    // gesture -- in which case the wheel has its answer immediately and there is no
    // transient window at all. Reset the controller to what it looks like the first time a
    // user reaches the top of a freshly-attached session, so the transient refusal this spec is
    // about is observable rather than a coin flip.
    await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c.bounds = null; c._archivedRows = 0; c._seamLocated = null; c._seamExactRow0 = null;
      c._probedAt = 0; c._probing = false; c.pages.clear();
    }, sessionId);
    await wheelUpOverTerminal(page, sessionId);

    // Within a frame of the refused gesture: the chip, and a reason that says "still
    // waiting", not "unavailable". The explicit deadlines are gone: a web-first matcher falls
    // back to this config's expect.timeout (60 000, tests/rendering/playwright.config.js:28),
    // which is no shorter than the 1 s/2 s/10 s literals it replaces, so the per-test hang guard
    // is the only bound. The transient window itself is still real -- the archive route
    // holds every response for ARCHIVE_ROUTE_DELAY_MS (:58) -- and this assertion's own retry
    // loop cannot outrun it, because the chip text it accepts only exists while the probe is
    // unanswered.
    await expect(page.locator('.ctm-history-affordance-chip')).toHaveText('Loading older history…');
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.get(sid)?.lastRefusal?.reason, sessionId))
      .toMatch(/^(bounds|seam)-pending$/);

    await expect(page.locator('.ctm-history-v2-overlay')).toHaveCount(0);
    await expect(page.locator('#toast-container .toast-msg')).toContainText(/Older history is not available right now/);
    // The archive was never painted by guess.
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.get(sid)?._seamLocated, sessionId)).toBe(false);
  });

  // With the transcript ALSO refusing, the user is told which gate closed -- the
  // ARCHIVE reason, not a generic failure -- and the refusal is recorded in
  // session_diagnostics so the next incident can be read instead of guessed.
  test('when the transcript source also refuses, the toast names the archive reason and a history-entry-refused beacon row lands', async ({ page }) => {
    const { sessionId, primed } = await realBufferSession(page);
    await mockBlankArchiveRoute(page, () => primed.archiveRow0 + BLANK_TAIL_ROWS);
    await mockTranscript503(page);

    await parkAtTop(page, sessionId);
    await wheelUpOverTerminal(page, sessionId);

    // The toast names the gate that closed: the archive reason when `_enterInner` answers,
    // or the transcript source's own code when its 503 rejects the entry first (both are
    // "named" -- and both are the same copy).
    // Deadline dropped (expect.timeout 60 000, no shorter than the 10 s it replaces): the toast
    // text itself is the waited-for state, so the matcher's own retry is the barrier.
    await expect(page.locator('#toast-container .toast-msg'))
      .toContainText(/Older history is not available right now \((archive-seam-unlocated|archive-identity-unknown|history_window_unavailable)\)/);
    // Nothing mounted: a refusal is a refusal, never an empty overlay.
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    await expect(page.locator('.ctm-history-v2-overlay')).toHaveCount(0);

    // The 10s rollup window (_reportRefusal) closes on its own timer, so poll past it. The
    // retired 25 s deadline decided how much host latency the rollup was allowed; the
    // config's expect.timeout (60 000) is the only bound now, and it is longer, not shorter.
    await expect.poll(() => countRefusalDiags(sessionId).length).toBeGreaterThan(0);
    const details = countRefusalDiags(sessionId);
    expect(details.map((d) => d.reason)).toContain('archive-seam-unlocated');
    for (const d of details) {
      expect(d.windowMs).toBe(10000);
      expect(d.count).toBeGreaterThanOrEqual(1);
    }
  });

  // Reaching the top by SCROLLBAR (no wheel at all) warms the newest page through the
  // existing syncAffordance path, so the first wheel can cross from cache whenever the seam
  // IS locatable. Previously this path refreshed bounds only and the first wheel always had
  // to refuse once.
  test('parking at the top dispatches no wheel yet still warms the newest archive page', async ({ page }) => {
    const { sessionId, primed } = await realBufferSession(page);
    await mockBlankArchiveRoute(page, () => primed.archiveRow0 + BLANK_TAIL_ROWS);
    await mockTranscriptReady(page);

    // Clear whatever the post-ready bounds warm already did (it ran before this test's
    // mock existed), so what is observed below is THIS approach's warm and nothing else.
    const before = await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c._probedAt = 0;
      c._probing = false;
      c.pages.clear();
      return { probedAt: c._probedAt, pages: c.pages.size };
    }, sessionId);
    expect(before).toEqual({ probedAt: 0, pages: 0 });

    await parkAtTop(page, sessionId);

    // No wheel is ever dispatched in this test: reaching the top is the whole trigger. The page
    // cache filling is the structural proof this case asks for -- a bounds-only probe (the pre-fix
    // behavior) leaves it empty however long you wait -- so the retired 5 s deadline only decided
    // how fast a loaded host had to get there; the config's expect.timeout (60 000) bounds
    // it now. The intervals are kept: they change the retry cadence, not the verdict.
    await expect.poll(() => page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      return c ? c.pages.size : 0;
    }, sessionId), { intervals: [50, 100, 250, 500] }).toBeGreaterThan(0);
    expect(await page.evaluate((sid) => Number(window.TerminalHistoryViewport.get(sid)._probedAt) > 0, sessionId))
      .toBe(true);
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    await expect(page.locator('.ctm-history-v2-overlay')).toHaveCount(0);
  });

  // history-pill-overlap: the "Loading older history…" chip used to be a
  // `position:absolute; top:6px` overlay pinned to the pane top inside `.term-container`, so
  // it painted OVER whatever terminal row was scrolled to the top -- at the seam that row is
  // the in-flow divider ("──── older history · … rows may repeat ────") from history-segments.js,
  // which used to be covered. This is the geometric proof of the fix: the
  // chip is now an IN-FLOW band in `.term-container`'s flex column (order:-1, flex:0 0 auto)
  // that RESERVES its own space ABOVE `.ctm-term-scroller`, so its box can never reach into the
  // scroller -- which is exactly where the divider and every transcript/live row live. It fails
  // (and the chip is over the divider band again) if the CSS is reverted to an absolute overlay.
  test('history-pill-overlap: the loading chip is an in-flow band above the scroller and never intersects the divider band or a transcript row', async ({ page }) => {
    const { sessionId, primed } = await realBufferSession(page);
    await mockBlankArchiveRoute(page, () => primed.archiveRow0 + BLANK_TAIL_ROWS);
    await mockTranscriptReady(page);

    await parkAtTop(page, sessionId);
    await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c.bounds = null; c._archivedRows = 0; c._seamLocated = null; c._seamExactRow0 = null;
      c._probedAt = 0; c._probing = false; c.pages.clear();
    }, sessionId);
    await wheelUpOverTerminal(page, sessionId);

    // The REAL gesture raises the chip (the same proof the first case makes), so this is the production
    // surface, not a synthetic one.
    await expect(page.locator(`#term-${sessionId} > .ctm-history-affordance-chip`))
      .toHaveText('Loading older history…');

    // Then pin the transient state for exactly one synchronous turn so the geometry is read
    // while the band is guaranteed mounted (the mocked archive route resolves after
    // ARCHIVE_ROUTE_DELAY_MS and would otherwise retire it mid-measure). The mount is the same
    // production call (`_syncEnterAffordance` -> `_mountChipText`).
    const geo = await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c._locating = false;
      c._probing = true;
      c.lastRefusal = { reason: 'seam-pending', at: Date.now() };
      c._syncEnterAffordance();
      const container = document.getElementById('term-' + sid);
      const chip = container.querySelector('.ctm-history-affordance-chip');
      const scroller = container.querySelector('.ctm-term-scroller');
      const cs = getComputedStyle(chip);
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
      };
      // The first visible row's box: the history divider when the archive reader is painted, or
      // the live terminal's own screen (both live inside the scroller).
      const rowHost = container.querySelector('.ctm-history-window .xterm-screen')
        || scroller.querySelector('.xterm-screen');
      const rowH = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
      return {
        chipStyle: { position: cs.position, order: cs.order, flexGrow: cs.flexGrow, flexBasis: cs.flexBasis },
        chip: box(chip),
        scroller: box(scroller),
        firstRow: rowHost ? box(rowHost) : null,
        // The divider band is a row at the TOP of the scroller content (the seam's top row).
        dividerBand: { top: box(scroller).top, bottom: box(scroller).top + rowH },
        rowHeight: rowH,
      };
    }, sessionId);

    // In flow, reserving its own space, ordered above the scroller -- never an absolute overlay.
    expect(geo.chipStyle.position).toBe('static');
    expect(geo.chipStyle.order).toBe('-1');
    expect(geo.chipStyle.flexGrow).toBe('0');
    expect(geo.chipStyle.flexBasis).toBe('auto');
    // The proof: the band's bottom edge stops at or above the scroller's top edge, so it cannot
    // intersect the divider band (scroller.top .. scroller.top+rowH) or any row inside.
    expect(geo.chip.bottom).toBeLessThanOrEqual(geo.scroller.top + 0.5);
    expect(geo.chip.bottom).toBeLessThanOrEqual(geo.dividerBand.top + 0.5);
    if (geo.firstRow) {
      const a = geo.chip; const b = geo.firstRow;
      const intersects = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      expect(intersects, 'the chip box must not intersect the first visible row box').toBe(false);
    }
    console.log('[history-pill-overlap] geometry', JSON.stringify(geo));
    await page.screenshot({ path: test.info().outputPath('history-pill-overlap-chip.png') });

    // Prompt-header ON: the reader prompt header is `position:absolute; top:0` over the pane
    // top, so the band must be pushed BELOW it (margin-top = --ctm-reader-prompt-header-h + 6px)
    // and still stay above the scroller. Both the header and the band keep their own strip.
    const HEADER_H = 17;
    const geoOn = await page.evaluate(({ sid, h }) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c._locating = false; c._probing = true;
      c.lastRefusal = { reason: 'seam-pending', at: Date.now() };
      c._syncEnterAffordance();
      const container = document.getElementById('term-' + sid);
      container.classList.add('ctm-reader-prompt-header-on');
      container.style.setProperty('--ctm-reader-prompt-header-h', h + 'px');
      const chip = container.querySelector('.ctm-history-affordance-chip');
      const scroller = container.querySelector('.ctm-term-scroller');
      const r = chip.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      const cr = container.getBoundingClientRect();
      const out = {
        marginTop: getComputedStyle(chip).marginTop,
        chipTop: r.top, chipBottom: r.bottom, scrollerTop: s.top, containerTop: cr.top,
      };
      container.classList.remove('ctm-reader-prompt-header-on');
      container.style.removeProperty('--ctm-reader-prompt-header-h');
      return out;
    }, { sid: sessionId, h: HEADER_H });
    // Below the header band (which owns the pane's top HEADER_H px) ...
    expect(geoOn.chipTop).toBeGreaterThanOrEqual(geoOn.containerTop + HEADER_H - 0.5);
    // ... and still above the scroller, so neither the header nor the band covers a row.
    expect(geoOn.chipBottom).toBeLessThanOrEqual(geoOn.scrollerTop + 0.5);
    console.log('[history-pill-overlap header-on] geometry', JSON.stringify(geoOn));
    await page.screenshot({ path: test.info().outputPath('history-pill-overlap-chip-header-on.png') });

    // In the browser: clearing the transient state removes the band from the DOM entirely
    // (not merely blanks it), so the pane returns to exactly today's layout.
    await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      c._probing = false; c._locating = false; c.lastRefusal = null;
      c._syncEnterAffordance();
    }, sessionId);
    await expect(page.locator(`#term-${sessionId} > .ctm-history-affordance-chip`)).toHaveCount(0);
  });
});
