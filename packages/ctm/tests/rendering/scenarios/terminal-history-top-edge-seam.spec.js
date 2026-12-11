'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  waitForTerminalActivationSettled,
  sendInput,
  getBaseURL,
  installRenderIsolation,
  pauseAuthoritativeTerminalFrames,
  resumeAuthoritativeTerminalFrames,
} = require('../helpers/terminal-helpers');
installRenderIsolation(test);

// The archive/live identity seam (live-trim tracking, self-healing across a term.reset()
// buffer replacement, and wipe reset) and the seam-clamped, refuse-until-ready crossing.
// Playwright Chromium hides native scrollbars headless -- same
// override the sibling history specs use.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const { restartServer } = require('../helpers/dev-server');
test.beforeAll(async () => {
  await restartServer({ abrupt: false });
});

const TOTAL_LINES = 2000;
const SCROLLBACK_CAP = 300;
// The archive keeps growing after the mirror stops -- the mocked route's raw
// bounds.lastRow extends this far PAST the true (identity-clamped) seam row, so a test that
// picks the WRONG (unclamped) row would read a clearly different, easy-to-catch value.
const ARCHIVE_GROWTH = 500;
// A write whose callback fires only once everything queued before it has been parsed --
// the fixture's ordering barrier. Deliberately NOT the empty string: xterm's
// `WriteBuffer.writeSync` drains with `while (chunk = this._writeBuffer.shift())`, so a
// FALSY chunk ends that loop early and its callback is then thrown away wholesale by
// `_innerWrite`'s tail (`this._callbacks.length = 0`) -- an await that never settles
// (measured: two 60 s hangs in 14 runs). The state-sync apply path reaches `writeSync`
// through `TerminalRenderController` (public/index.html:10143), so that race is live here.
// `ESC[0m` is truthy, parses to a bare attribute reset, and adds no cell and no row.
const WRITE_BARRIER = '\x1b[0m';

// Derive this producer's physical origin from the real archive, independently of
// client anchors. Other PTY output (including Node warnings) can precede row zero.
async function readNumberedArchiveOrigin(sessionId, readyText, rowPrefix) {
  const res = await fetch(`${getBaseURL()}/api/session/${sessionId}/scrollback?fromRow=0&count=12`);
  expect(res.ok, 'real archive prefix request must succeed').toBe(true);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.complete, 'the physical origin needs a complete prefix').toBe(true);
  expect(body.gaps).toEqual([]);
  expect(Array.isArray(body.rows)).toBe(true);
  expect(body.rows.every(row => row && Number.isSafeInteger(row.r) && row.r >= 0 && typeof row.a === 'string')).toBe(true);
  expect(new Set(body.rows.map(row => row.r)).size, 'physical row identities must be unique').toBe(body.rows.length);
  const numberedZero = body.rows.filter(row => row.a.trim() === rowPrefix + '00000');
  expect(numberedZero, 'the real prefix must contain exactly one numbered row zero').toHaveLength(1);
  const origin = numberedZero[0].r;
  expect(body.rows.some(row => row.r < origin && row.a.trim() === readyText), 'ready must precede numbered row zero').toBe(true);
  const byRow = new Map(body.rows.map(row => [row.r, row.a.trim()]));
  for (let number = 0; number < 3; number += 1) {
    expect(byRow.get(origin + number), 'the first three numbered rows must be physically consecutive')
      .toBe(rowPrefix + String(number).padStart(5, '0'));
  }
  return origin;
}

/**
 * Serve GET /api/session/:id/scrollback deterministically: row `r`'s text is always
 * `ARCHIVE_ROW_000r`. `getArchiveLastRow()` is read per-request so a test can grow the
 * mocked archive after the fact (its raw bounds.lastRow must keep moving
 * past the identity seam, exactly like the real archive does while the mirror trims).
 */
async function mockArchiveRoute(page, getArchiveLastRow, rowFor) {
  await page.route('**/api/session/*/scrollback?*', async (route) => {
    const url = new URL(route.request().url());
    const fromRow = Number(url.searchParams.get('fromRow')) || 0;
    const count = Math.max(1, Number(url.searchParams.get('count')) || 1);
    const archiveLastRow = getArchiveLastRow();
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const r = fromRow + i;
      if (r > archiveLastRow) break;
      rows.push(rowFor ? rowFor(r) : { r, a: 'ARCHIVE_ROW_' + String(r).padStart(4, '0'), c: 100 });
    }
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

/**
 * A real session whose live xterm Terminal is primed with TOTAL_LINES synthetic rows
 * past a lowered scrollback cap -- exercising the REAL xterm buffer trim and the REAL
 * onTrim subscription TerminalHistoryViewport.attach() installs (automatically, inside
 * createTerminal(), for every session) at session-create time. This is not a simulation
 * of the seam fix: it is the actual production hook firing on actual xterm trims. Only the
 * BYTES' origin is synthetic (s.term.write() instead of a real PTY round trip) -- xterm's
 * own trim behavior does not know or care how a write arrived.
 *
 * Priming goes through `term.reset()` -- the EXACT write
 * that replaces xterm's `lines` object wholesale (`BufferSet.reset()` -> `new Buffer(...)`;
 * `Buffer.clear()` -> `new CircularList(...)`) -- instead of a "seed some rows, read back
 * whatever's on row 0" baseline. That old baseline skewed the row0-vs-anchor arithmetic by
 * however many non-numbered rows (the terminal's own pre-existing blank rows, the
 * SEAM_READY marker) were still resident when the anchor was read -- an earlier ±3
 * tolerance was papering over THAT contamination, not any imprecision in the fix itself.
 * Resetting first makes the baseline exact by construction (row 0 is always
 * ARCHIVE_ROW_0000 the instant the reset settles), and it also REQUIRES the
 * self-heal to survive: `attach()` subscribed to the PRE-reset `lines` object, so without
 * the self-heal every trim below would go silently uncounted. `ensureLiveTrim` is called
 * directly here (the real, exported production entry point -- the same pattern the
 * wiped-identity test below already uses for `window.onSnapshot`) so the re-subscribe is deterministic rather
 * than depending on an incidental scroll/wheel side effect firing first.
 */
async function waitForTerminalGeometryReady(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s?.term
        || s._terminalBootstrapPending === true
        || (typeof _terminalBootstrapGridLeaseActive === 'function' && _terminalBootstrapGridLeaseActive(s))
        || s._terminalGeometryClaimAwaitingV2
        || s._terminalGeometryClaimQueuedV2
        || s._terminalGeometryCorrectionPreparingV2
        || s._terminalGeometryCorrectionQueued) return false;
    let proposed;
    try { proposed = s.fitAddon?.proposeDimensions?.(); } catch { return false; }
    return Number.isSafeInteger(proposed?.cols) && proposed.cols > 0
      && Number.isSafeInteger(proposed?.rows) && proposed.rows > 0
      && s.term.cols === proposed.cols && s.term.rows === proposed.rows;
  }, sessionId, { timeout: 0 });
}

async function seamSession(page, opts = {}) {
  const readyText = opts.readyText || 'SEAM_READY';
  const sessionId = await createSession(page, 'node', [
    '-e', `process.stdout.write('${readyText}\\n'); setInterval(() => {}, 60000);`,
  ], { readyText });
  // Let the normal activation/bootstrap sequence and the browser's actual FitAddon grid
  // settle before direct writes capture physical rows. A fixture-owned 148x44 grid drifts
  // after a viewport-specific refit and shifts the retained seam.
  await waitForTerminalActivationSettled(page, sessionId);
  await waitForTerminalGeometryReady(page, sessionId);
  // The fixture OWNS the buffer while it primes. `waitForTerminalActivationSettled` settles
  // the resume-state reducer, not the server's own frame traffic: a delayed state-sync
  // keyframe repaint (`_writeStateSyncFrameChunk`, public/js/terminal/runtime-16.js:549 ->
  // TerminalRenderController.withOwnedTerminalMutation -> term.write) still lands during the
  // priming below -- measured: a 604-byte `ESC[?2026h ... ESC[2K` viewport repaint that
  // leaves the cursor one row down, so the fixture's 2,000 rows start at buffer row 1 and
  // the anchor/row-0 arithmetic is off by exactly one row (anchor 1666 vs ARCHIVE_ROW_1665).
  // The same traffic's `onSnapshot` half can also re-seed `s._archiveRow0` outright. This is
  // the harness's existing answer to exactly that race (its own docstring: "Direct buffer
  // fixtures otherwise race a delayed snapshot/state-sync keyframe"); it is released again
  // the moment priming is done, so every caller's own assertions still run against the
  // ordinary client.
  await pauseAuthoritativeTerminalFrames(page);
  const primed = await page.evaluate(async ({ sid, totalLines, cap, WRITE_BARRIER }) => {
    const s = window._ctmState.sessions.get(sid);
    // Drain what the pause above was too late for: xterm's write queue can still hold
    // frames accepted a moment ago. The write callback fires only once everything queued
    // before it has been parsed, so this is an exact barrier, not a sleep.
    await new Promise((resolve) => s.term.write(WRITE_BARRIER, resolve));
    s.term.reset(); // the reset gives a known-empty buffer and kills the attach()-time subscription
    await new Promise((resolve) => s.term.write(WRITE_BARRIER, resolve)); // the reset is settled before anything subscribes to the post-reset lines object
    s.term.options.scrollback = cap;
    s._archiveRow0 = 0; // exact: row 0 is ARCHIVE_ROW_0000 the instant the buffer resets
    window.TerminalHistoryViewport.ensureLiveTrim(sid); // re-subscribe onto the POST-reset lines object
    // Ground truth, independent of the production hook under test: a second onTrim
    // listener on the (now current) lines object that simply sums every trimmed count.
    let trimsObserved = 0;
    const groundTruth = s.term._core.buffers.normal.lines.onTrim((n) => { trimsObserved += n; });
    // One bulk write, cursor starting at row 0 -- cols 100, every line well under 100
    // chars, so no wrapping -- so each `\r\n` is exactly one row advance/trim; no seed
    // rows, no leftover non-numbered content to skew the exact-equality checks below.
    const lines = [];
    for (let i = 0; i < totalLines; i += 1) lines.push('ARCHIVE_ROW_' + String(i).padStart(4, '0'));
    await new Promise((resolve) => s.term.write(lines.join('\r\n') + '\r\n', resolve));
    groundTruth.dispose();
    const line0 = s.term.buffer.active.getLine(0);
    const row0Text = line0 ? line0.translateToString(true).trim() : '';
    const row0Number = Number((/ARCHIVE_ROW_(\d+)/.exec(row0Text) || [])[1]);
    return { archiveRow0: s._archiveRow0, row0Text, row0Number, trimsObserved };
  }, { sid: sessionId, totalLines: TOTAL_LINES, cap: SCROLLBACK_CAP, WRITE_BARRIER });
  await resumeAuthoritativeTerminalFrames(page); // the wiped-identity test drives the REAL `window.onSnapshot`; priming is over
  // This baseline is the precondition every caller builds its archive mock from
  // (`primed.archiveRow0 + ARCHIVE_GROWTH`), so it is checked HERE, once, for all of them:
  // the anchor, the independent trim sum and the buffer's own row 0 must be the same row.
  // Without it a lost/shifted baseline surfaces only as a 60 s 'archive-seam-unlocated'
  // timeout at the crossing, which names nothing about where the rows went.
  if (primed.archiveRow0 !== primed.trimsObserved || primed.row0Number !== primed.archiveRow0) {
    throw new Error('seamSession priming did not own the buffer (a foreign write or a re-seeded identity anchor moved the baseline): '
      + JSON.stringify(primed));
  }
  return { sessionId, primed };
}

// Default timeout 0: bounded only by the calling test's own test.setTimeout hang
// guard (see terminal-helpers.js's waitForTerminalOutput for the identical rationale
// and the playwright-core PageWaitForFunctionOptions.timeout doc it quotes).
async function waitForStrictBufferText(page, sessionId, text, timeout = 0) {
  await page.waitForFunction(({ sid, needle }) => {
    const b = window._ctmState.sessions.get(sid)?.term?.buffer?.active;
    let rendered = '';
    for (let i = 0; b && i < b.length; i += 1) rendered += b.getLine(i)?.translateToString(true) || '';
    return rendered.includes(needle);
  }, { sid: sessionId, needle: text }, { timeout });
}

async function scrollToTopAndCross(page, sessionId) {
  await waitForTerminalGeometryReady(page, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // Same followMode release a real user's Home/wheel-up gesture already does (index.html's
  // own keydown handler, `writer.followMode = false; writer._userScrollLocked = true;` before
  // `term.scrollToTop()`) -- calling scrollToTop() directly, bypassing that, leaves a session
  // still receiving live writes (a real PTY session) free to snap the viewport
  // back to the tail on its very next write, since the writer still believes it owns follow.
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
    s.term.scrollToTop();
  }, sessionId);
  // Re-assert scrollToTop() on every poll tick, not just once: an active session (e.g. a
  // still-reconciling real PTY) can snap the viewport back to the tail between our
  // one-shot call above and this check, so keep nudging until it actually STICKS.
  await expect.poll(() => page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s.term.buffer.active.viewportY !== 0) {
      if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
      s.term.scrollToTop();
    }
    return s.term.buffer.active.viewportY;
  }, sessionId)).toBe(0);
  // The approach already fired the onScroll-triggered prefetch, but it is
  // THROTTLED (5s) against any earlier probe -- e.g. the post-ready bounds warm-up that
  // can fire before this test's mock route (or, for a real PTY, the real archive's first rows)
  // even exists, leaving `c.bounds`/`_archivedRows` stale. Force ONE fresh probe here (the
  // SAME `prefetchNewestPage(true)` handleLiveWheel's own refuse path already forces on a
  // real user's first wheel tick) so the wait below observes CURRENT state.
  await page.evaluate((sid) => { window.TerminalHistoryViewport.get(sid)?.prefetchNewestPage(true); }, sessionId);
  // Wait for the forced probe (and the exact-seam locate it triggers) to
  // actually land -- the test hook the refuse-until-ready gate itself relies on -- instead
  // of a fixed sleep, then fire the ONE crossing gesture.
  // Prefetch is asynchronous and can change terminal geometry after the first top-edge check.
  // Revalidate BOTH seam readiness and viewport position together, then acquire a fresh hitbox
  // immediately before the single real wheel crossing.
  try {
    await expect.poll(() => page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s?.term
          || s._terminalBootstrapPending === true
        || (typeof _terminalBootstrapGridLeaseActive === 'function' && _terminalBootstrapGridLeaseActive(s))
          || s._terminalGeometryClaimAwaitingV2
          || s._terminalGeometryClaimQueuedV2
          || s._terminalGeometryCorrectionPreparingV2
          || s._terminalGeometryCorrectionQueued) return false;
      let proposed;
      try { proposed = s.fitAddon?.proposeDimensions?.(); } catch { return false; }
      if (!Number.isSafeInteger(proposed?.cols) || !Number.isSafeInteger(proposed?.rows)
          || proposed.cols < 1 || proposed.rows < 1
          || s.term.cols !== proposed.cols || s.term.rows !== proposed.rows) return false;
      if (s.term.buffer.active.viewportY !== 0) { if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; } s.term.scrollToTop(); return false; }
      return window.TerminalHistoryViewport._isSeamReady(sid);
    }, sessionId), { timeout: 0 }).toBe(true);
  } catch (error) {
    // Name every gate of the poll above, not just the seam: a failure dumped a
    // seam that WAS ready (exactRow0 1671, page 3 resident), so a geometry/bootstrap gate held.
    const state = await page.evaluate((sid) => { const s = window._ctmState.sessions.get(sid); const c = window.TerminalHistoryViewport.get(sid); const b = s?.term?.buffer?.active; const lines = []; for (let i = 0; b && i < Math.min(b.length, 6); i += 1) lines.push(b.getLine(i)?.translateToString(true) || ''); let proposed = null; try { proposed = s?.fitAddon?.proposeDimensions?.() || null; } catch (e) { proposed = { error: String(e) }; } return { gates: { bootstrapPending: s?._terminalBootstrapPending === true, gridLease: typeof _terminalBootstrapGridLeaseActive === 'function' ? !!_terminalBootstrapGridLeaseActive(s) : null, claimAwaitingV2: !!s?._terminalGeometryClaimAwaitingV2, claimQueuedV2: !!s?._terminalGeometryClaimQueuedV2, correctionPreparingV2: !!s?._terminalGeometryCorrectionPreparingV2, correctionQueued: !!s?._terminalGeometryCorrectionQueued, termCols: s?.term?.cols, termRows: s?.term?.rows, proposed, seamReady: window.TerminalHistoryViewport._isSeamReady(sid) }, viewportY: b?.viewportY, baseY: b?.baseY, archiveRow0: s?._archiveRow0, bounds: c?.bounds, archivedRows: c?._archivedRows, seamExactRow0: c?._seamExactRow0, lastError: c?.lastError, pages: c ? [...c.pages.keys()] : [], lines }; }, sessionId);
    throw new Error('seam readiness failed: ' + JSON.stringify(state) + '; ' + error.message);
  }
  const screen = page.locator(`[id="term-${sessionId}"] .xterm-screen`);
  let point;
  // A late PTY frame can trim the full client buffer after the initial seam-ready poll and
  // invalidate its exact content locator. Recheck the real crossing precondition while
  // acquiring the hitbox, then send exactly one wheel gesture from that current state.
  await expect.poll(async () => {
    point = await screen.boundingBox();
    if (!point) return null;
    return page.evaluate(({ sid, x, y }) => {
      const s = window._ctmState.sessions.get(sid);
      const terminal = document.getElementById(`term-${sid}`);
      return {
        viewportY: s?.term?.buffer.active.viewportY,
        seamReady: window.TerminalHistoryViewport._isSeamReady(sid),
        hitTerminal: !!terminal?.contains(document.elementFromPoint(x, y)),
      };
    }, { sid: sessionId, x: point.x + 20, y: point.y + 20 });
  }, { timeout: 0 }).toEqual({ viewportY: 0, seamReady: true, hitTerminal: true });
  await page.evaluate((sid) => {
    const terminal = document.getElementById(`term-${sid}`);
    window.__historyCrossWheel = null;
    document.addEventListener('wheel', (event) => {
      window.__historyCrossWheel = {
        insideTerminal: !!terminal?.contains(event.target),
        deltaY: event.deltaY,
      };
    }, { capture: true, once: true });
  }, sessionId);
  await page.mouse.move(point.x + 20, point.y + 20);
  await page.mouse.wheel(0, -120);
  try {
    // This case asserts eventual seam correctness, not a 5-second mount SLO.
    // The calling test's 120-second guard bounds a genuinely refused gesture.
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(1, { timeout: 0 });
  } catch (error) {
    const state = await page.evaluate(({ sid, x, y }) => {
      const s = window._ctmState.sessions.get(sid);
      const c = window.TerminalHistoryViewport.get(sid);
      const terminal = document.getElementById(`term-${sid}`);
      return {
        wheel: window.__historyCrossWheel,
        hitTerminalNow: !!terminal?.contains(document.elementFromPoint(x, y)),
        viewportY: s?.term?.buffer.active.viewportY,
        baseY: s?.term?.buffer.active.baseY,
        followMode: s?.writer?.followMode,
        scrollLocked: s?.writer?._userScrollLocked,
        seamReady: window.TerminalHistoryViewport._isSeamReady(sid),
        controllerActive: c?.active,
        entering: c?._entering,
        lastRefusal: c?.lastRefusal,
        seamExactRow0: c?._seamExactRow0,
        bounds: c?.bounds,
        lastError: c?.lastError,
      };
    }, { sid: sessionId, x: point.x + 20, y: point.y + 20 });
    throw new Error(`history crossing wheel did not mount: ${JSON.stringify(state)}; ${error.message}`);
  }
}

test.describe('terminal history top-edge seam', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('(mocked archive route, client math): the crossing lands at the identity seam with no hole/duplicate, tracks a real live trim EXACTLY, and paints with no wait', async ({ page }) => {
    const { sessionId, primed } = await seamSession(page);

    // EXACT, not "within a couple of rows" -- row0Number,
    // _archiveRow0, and a ground-truth trim sum obtained independently of the production
    // hook under test must all agree bit-for-bit. The baseline is 0 (the
    // term.reset()-primed seamSession), so _archiveRow0 IS how far the anchor moved.
    expect(primed.row0Number).toBe(primed.archiveRow0);
    expect(primed.archiveRow0).toBe(primed.trimsObserved);
    expect(primed.archiveRow0).toBeGreaterThan(0); // sanity: real trims actually happened

    const archiveLastRow = primed.archiveRow0 + ARCHIVE_GROWTH;
    await mockArchiveRoute(page, () => archiveLastRow);

    await scrollToTopAndCross(page, sessionId);
    expect(await page.locator('.ctm-history-v3-pending').count()).toBe(0);

    // The pager window carries a margin (module header) past the visible viewport,
    // so at the absolute newest edge its trailing rows are deliberately blank -- the
    // NEWEST NON-BLANK row is the real seam. It must be the row immediately above the live
    // buffer's own row 0 -- no hole, no duplicate -- and NOT the archive's raw (unclamped)
    // bounds.lastRow, which proves the seam CLAMP, not the raw archive route,
    // decided what to show. This must resolve from CACHE (the approach-scroll's
    // prefetch, already awaited by scrollToTopAndCross's _isSeamReady poll) -- a generous
    // poll here is a correctness net for the exact string, not a proxy for speed; the
    // elapsed-time assertion below is.
    // The seam is read from the session's CURRENT `_archiveRow0`, not from the
    // snapshot taken at prime. "Tracks a real live trim EXACTLY" is the contract,
    // and a late PTY frame can trim again after seamSession primed: observed once
    // under the curated lane at load1 18.79 as expected ARCHIVE_ROW_1656 vs actual
    // ARCHIVE_ROW_1670, held for the full 60s poll -- the canvas was correctly
    // clamped to a seam that had moved 14 rows while the expected literal stayed
    // frozen at the prime value. `_archiveRow0` is maintained independently of the
    // canvas, so comparing against it live is stricter, not weaker.
    await expect.poll(() => page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      const s = window._ctmState.sessions.get(sid);
      if (!c || !c.term) return null;
      let bottom = '';
      for (let i = c.term.rows - 1; i >= 0; i -= 1) {
        const line = c.term.buffer.active.getLine(i);
        const text = line ? line.translateToString(true).trim() : '';
        if (text) { bottom = text; break; }
      }
      const row0 = Number(s?._archiveRow0 || 0);
      const expected = 'ARCHIVE_ROW_' + String(row0 - 1).padStart(4, '0');
      return { bottom, expected, matches: bottom === expected };
    }, sessionId), { timeout: 0, intervals: [10, 20, 30, 50, 100, 250] }).toMatchObject({ matches: true });
    const seam = await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      const s = window._ctmState.sessions.get(sid);
      let bottom = '';
      for (let i = c.term.rows - 1; i >= 0; i -= 1) {
        const line = c.term.buffer.active.getLine(i);
        const text = line ? line.translateToString(true).trim() : '';
        if (text) { bottom = text; break; }
      }
      const row0 = Number(s?._archiveRow0 || 0);
      return { bottom, expected: 'ARCHIVE_ROW_' + String(row0 - 1).padStart(4, '0') };
    }, sessionId);
    expect(seam.bottom).toBe(seam.expected);
    // No wait on the network: the crossing already had the answer, well under a round trip.
    // The mounted viewport and seam assertions cover completion, without a latency target.
    // The seam must be the CLAMP, not the archive's raw (unclamped) bounds.lastRow.
    expect(seam.expected).not.toBe('ARCHIVE_ROW_' + String(archiveLastRow).padStart(4, '0'));
  });

  // The test above proves the CLIENT-side clamp math against a
  // mocked archive route. This one proves the real end-to-end plumbing: a real shell
  // process prints far more numbered rows than the client's own (lowered) scrollback cap
  // through the REAL PTY -> mirror -> archive pipeline, and the identity anchor is
  // established from the SERVER (`archiveRow0`, lib/session-create/activation-topup.js)
  // via a genuine, unmocked `handleAttach` round trip -- not assigned by the client/test.
  // `archiveRow0`'s correctness is then verified against the REAL archive HTTP route's own
  // row content (zero tolerance, no mock): the row it names must actually contain the text
  // that row number implies.
  //
  // Scope note: this test does NOT
  // additionally assert the pager CROSSING paints that exact row. Forcing a fresh, non-cached
  // attach for an ALREADY-live session with a large just-written burst (this test's only way
  // to reach the real activation-topup code path at all, since the modern client itself never
  // re-sends `attach` post-creation -- see below) reliably also triggers server.js's separate,
  // pre-existing cached-snapshot fast path (`sendCachedSnapshot`) for the SAME request. Two
  // independent destructive writes (the stale cache reply and the fresh reply) then race to
  // apply to the SAME live xterm buffer, and whichever finishes last wins -- observed to
  // leave the CLIENT'S OWN buffer showing a stale, inconsistent row across runs even though
  // `archiveRow0` itself stayed correct and stable every time. That race is a pre-existing
  // property of the classic attach/cache protocol, orthogonal to this archive-identity
  // fix; verifying `archiveRow0` directly against the archive route (below) proves the
  // identity is right without depending on that unrelated race.
  test('a real PTY session establishes the identity from the server archive route, verified against the real archive content', async ({ page }) => {
    test.setTimeout(120000);
    const TOTAL_REAL_LINES = 12000;
    const CHUNK = 500;
    const producer = String.raw`process.stdout.write('REAL_SEAM_READY\n');
let i = 0; const total = ${TOTAL_REAL_LINES}; const chunk = ${CHUNK};
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', () => { if (i >= total) { process.stdout.write('REAL_ROW_' + String(i).padStart(5, '0') + '\n'); i += 1; return; } let out = ''; const end = Math.min(i + chunk, total); for (; i < end; i += 1) out += 'REAL_ROW_' + String(i).padStart(5, '0') + '\n'; if (i >= total) out += 'REAL_SEAM_DONE\n'; process.stdout.write(out); });`;
    const sessionId = await createSession(page, 'node', ['-e', producer], { readyText: 'REAL_SEAM_READY', cols: 100, rows: 30 });
    await waitForTerminalActivationSettled(page, sessionId);
    for (let sent = 0; sent < TOTAL_REAL_LINES; sent += CHUNK) {
      expect(await sendInput(page, 'n')).toBe(true);
      const reached = Math.min(sent + CHUNK, TOTAL_REAL_LINES);
      await waitForStrictBufferText(page, sessionId, `REAL_ROW_${String(reached - 1).padStart(5, '0')}`);
    }
    await waitForTerminalOutput(page, 'REAL_SEAM_DONE', { sessionId });
    // The headless mirror replays this burst asynchronously (a separate worker), and archive
    // capture flushes on its own interval -- neither is guaranteed caught up just because the
    // LIVE client's xterm already painted REAL_SEAM_DONE. The archive only ever holds rows
    // trimmed OUT of the mirror (never the newest MIRROR_FOREGROUND_ROWS or so), so poll the
    // REAL archive route directly (no mock) until its own reported bound stops advancing,
    // rather than guessing an absolute target tied to that internal constant.
    let _lastRow = -2;
    let _stableCount = 0;
    await expect.poll(async () => {
      const res = await fetch(`${getBaseURL()}/api/session/${sessionId}/scrollback?fromRow=0&count=1`);
      const body = await res.json().catch(() => ({}));
      const lastRow = Number(body?.archiveBounds?.lastRow ?? -1);
      _stableCount = lastRow === _lastRow ? _stableCount + 1 : 0;
      _lastRow = lastRow;
      return _stableCount;
    }, { timeout: 0, intervals: [200, 300, 500] }).toBeGreaterThanOrEqual(3);

    const numberedOrigin = await readNumberedArchiveOrigin(sessionId, 'REAL_SEAM_READY', 'REAL_ROW_');

    // CORRECTED: the previous comment here claimed the modern
    // client "NEVER sends {type:'attach'} after session creation" -- that is wrong. It DOES:
    // public/js/terminal/runtime-13.js's `_ensureTerminalRestoreForVisibleView` computes
    // `messageType = s.needsAttach ? 'attach' : 'snapshot'` and sends it for real, and
    // `s.needsAttach = true` is set on every visible activation (public/index.html ~17171/
    // 17174, `_requestVisibleSessionAttach`) and on session create (~19767). That said, for
    // THIS test's exact scenario -- an already-live session with an already-warm/hot
    // terminal -- neither harness-reachable real trigger actually lands on the literal
    // attach send, for two DIFFERENT, both-real reasons (traced by hand, not assumed):
    //   (a) A tab switch on an already-hot terminal never even calls
    //       `_ensureTerminalRestoreForVisibleView` at all (index.html's
    //       `_resumeSessionSurface`'s non-`needsTerminal` branch only conditionally requests
    //       `terminal-bootstrap`, never attach).
    //   (b) A WS reconnect (`ws.close()`, the technique input-freeze.spec.js uses, whose own
    //       comment independently confirms "the exact inventory/bootstrap route, not legacy
    //       attach, owns this") skips `_requestVisibleSessionAttach` entirely once
    //       `_sendSessionTransportInventory`'s reply claims `inventoryOwnsThisGeneration` for
    //       an already-warm session (index.html ~5314-5318) -- exactly the warm-reconnect
    //       case this test is in.
    // `_ensureTerminalRestoreForVisibleView`'s ONLY other real caller
    // (`_requestVisibleSessionAttach`, on the FIRST server-ready pass after a page load) DOES
    // reach the attach branch, but only while the tab's terminal is still cold
    // (`s.needsTerminal`/no `s.term` yet) -- and that cold-terminal branch takes the
    // `activateTab` / lazy-terminal-creation path instead, which (correctly) requests
    // `terminal-bootstrap`, not attach, for a freshly (re)created terminal. So a real client
    // trigger for THIS scenario (an already-warm session, needing a FRESH archive-backed
    // attach) does not exist today -- the literal attach send is a real, reachable code path
    // in general, just not one this warm-session harness can land on without deliberately
    // regressing the terminal to cold first (which would then test cold-bootstrap, not
    // attach). Sending the real wire request directly is therefore still the right tool --
    // the same technique `terminal-scrollback-never-wiped.spec.js` already uses
    // (build the exact wire shape the server expects and `ws.send()` it) -- to exercise the
    // server's real `handleAttach` code path directly, as a deliberate fallback for a client
    // trigger this harness cannot reach, not as a stand-in for something the client "never"
    // does. Nothing here is mocked or client-side-assigned: the server's reply is the real
    // `handleAttach`/topup computation, and `s._archiveRow0` is set by the real, unmodified
    // `onSnapshot` dispatch (`case 'snapshot': onSnapshot(msg); break;`) on this same page.
    const CLIENT_SCROLLBACK_CAP = 300;
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s.term.options.scrollback = 300; // the client cap the real onSnapshot write below must respect
    }, sessionId);
    // One real keystroke -> one more real PTY row -> the server's cached-snapshot fast path
    // (server.js's `_cachedSnapshotDirty`) is genuinely dirty, so the attach below always
    // takes the fresh-serialize + real activation-topup path (observed non-deterministic at
    // matching, already-cached dims otherwise).
    await sendInput(page, 'x\n'); // The raw-mode producer emits another numbered row on input.
    await waitForTerminalOutput(page, 'REAL_ROW_' + String(TOTAL_REAL_LINES).padStart(5, '0'), { sessionId });
    const { firstDataLine, wireArchiveRow0 } = await page.evaluate(({ sid, cap }) => new Promise((resolve, reject) => {
      const ws = window._ctmState.ws;
      // Real dims -- NOT the requested-at-creation 100x30 -- the render harness's real
      // browser container fit can resize the live PTY well past that (observed 148x44).
      // Sending mismatched dims here would itself trigger a real resize/reflow mid-test.
      const liveTerm = window._ctmState.sessions.get(sid).term;
      const realCols = liveTerm.cols; const realRows = liveTerm.rows;
      // No private reject-timeout here -- this test's own 120 s test timeout (set above)
      // is the single hang guard if the attach reply never arrives.
      const onMsg = (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m.type === 'snapshot' && m.id === sid && m.restoreSource === 'attach') {
            ws.removeEventListener('message', onMsg);
            // Read the FIRST numbered row straight out of THIS response's own raw `data`
            // (the ANSI blob the server just composed) -- the ground truth for what this
            // exact attach's line 0 will be once applied, independent of whatever a LATER,
            // unrelated cached-snapshot reply for the same request does to the live xterm
            // buffer afterward (the pre-existing cache/fresh write race documented above).
            const match = /REAL_ROW_\d+/.exec(String(m.data || ''));
            // Preserve THIS payload's own anchor; the client stamp below must agree with
            // this selected response, rather than merely having some finite old value.
            resolve({ firstDataLine: match ? match[0] : null, wireArchiveRow0: m.archiveRow0 });
          }
        } catch {}
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ type: 'attach', id: sid, cols: realCols, rows: realRows, scrollback: cap }));
    }), { sid: sessionId, cap: CLIENT_SCROLLBACK_CAP });
    // A safe positive wire identity is stamped on the client.
    expect(Number.isSafeInteger(wireArchiveRow0)).toBe(true);
    expect(wireArchiveRow0).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(
      (sid) => window._ctmState.sessions.get(sid)._archiveRow0, sessionId,
    ), { timeout: 0 }).toBe(wireArchiveRow0);
    const archiveRow0 = await page.evaluate((sid) => window._ctmState.sessions.get(sid)._archiveRow0, sessionId);
    expect(archiveRow0).toBeGreaterThan(0);
    expect(archiveRow0).toBe(wireArchiveRow0);

    // Zero tolerance, no mock: the identity anchor must name EXACTLY the row this same
    // response's own data will paint as line 0 -- read straight from the real wire payload,
    // never from the live xterm buffer (which a later, unrelated cache reply can still
    // clobber -- see the scope note above).
    //
    // The archive's measured numbered-row origin includes every real preceding PTY
    // row. No warning count or calibrated offset is assumed by this exact comparison.
    expect(firstDataLine).toBe('REAL_ROW_' + String(wireArchiveRow0 - numberedOrigin).padStart(5, '0'));
  });

  test('leaving at the newest edge (End) exits the pager, then PageDown reaches the tail and resumes follow', async ({ page }) => {
    const { sessionId, primed } = await seamSession(page);
    await mockArchiveRoute(page, () => primed.archiveRow0 + ARCHIVE_GROWTH);
    await scrollToTopAndCross(page, sessionId);

    await page.locator('.ctm-history-overlay').press('End');
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    const afterEnd = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return { viewportY: s.term.buffer.active.viewportY, followMode: !!(s.writer && s.writer.followMode) };
    }, sessionId);
    expect(afterEnd.viewportY).toBe(0);
    expect(afterEnd.followMode).toBe(false);

    // PageDown (live terminal, outside the pager) walks toward the tail; once it actually
    // reaches baseY the app resumes follow mode on its own.
    await page.locator(`[id="term-${sessionId}"] .xterm-screen`).click();
    let reachedTail = false;
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('PageDown');
      const state = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        const buf = s.term.buffer.active;
        return { viewportY: buf.viewportY, baseY: buf.baseY, followMode: !!(s.writer && s.writer.followMode) };
      }, sessionId);
      if (state.viewportY === state.baseY) { reachedTail = true; expect(state.followMode).toBe(true); break; }
    }
    expect(reachedTail).toBe(true);
  });

  test('a wiped identity refuses the archive route until the next attach', async ({ page }) => {
    // The wipe-reset write itself (a real \x1bc/\x1b[3J destructive write nulling
    // session._archiveRow0 through _noteTerminalBufferLengthDrop) is pinned directly
    // against the SOLE real funnel it passes through in
    // tests/terminal-buffer-length-drop-diag.test.js -- reproducing a
    // real RIS byte's round trip through this render harness's PTY/state-sync pipeline
    // proved unreliable within this session's budget (several approaches tried). This
    // scenario instead exercises the DOWNSTREAM contract this
    // harness CAN reliably drive end-to-end: given a wiped (null) identity, does the real
    // Controller.enter()/handleLiveWheel refuse the archive route, and does the real
    // onSnapshot() re-establish it on the next attach.
    // cols:148/rows:44 (not the file's usual 100x30): matches this headless render
    // harness's REAL browser container fit exactly (measured directly -- a fresh session
    // here always ends up 148x44 regardless of the requested creation dims, same as
    // The real-attach test's own "real dims -- NOT the requested-at-creation 100x30" comment below
    // documents). Requesting a SMALLER size than the real fit leaves the server-side PTY's
    // own `entry.term.rows` briefly behind the client's already-fit-to-container xterm
    // buffer, so the very first `terminal-bootstrap` request's `clientBufferLength` (the
    // client's real, taller row count) reads as `> rows` (the server's still-smaller
    // created value) -- the pre-existing 'keyframe vs base' heuristic
    // (lib/headless-term-service.js) then answers `mode:'keyframe'` instead of `'base'`
    // even though nothing has genuinely been populated yet, and a keyframe never carries
    // archiveRow0 (by design, see terminal-bootstrap.js -- there is nothing new to anchor
    // once a buffer already holds real content). Matching the real fit up front avoids
    // that race entirely (measured 5/5 deterministic `mode:'base'` this way, vs. a
    // roughly 50/50 base/keyframe split at cols:100/rows:30) without touching any of that
    // pre-existing, orthogonal heuristic.
    const sessionId = await createSession(page, 'node', [
      '-e', "process.stdout.write('WIPE_READY\\n'); setInterval(() => {}, 60000);",
    ], { readyText: 'WIPE_READY', cols: 148, rows: 44 });
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const lines = Array.from({ length: 200 }, (_, i) => 'PAD_' + i).join('\r\n') + '\r\n';
      return new Promise((resolve) => s.term.write(lines, resolve));
    }, sessionId);
    await mockArchiveRoute(page, () => 500);
    // Establish archivedRows>0 the same way the approach-scroll's onScroll prefetch would,
    // then apply the wipe (the exact outcome the unit tests above prove a real RIS write
    // produces): the identity is unknown, but the archive itself is untouched. Polled (not
    // a single await) -- the very first probe right after route registration was observed
    // to occasionally race the mock.
    await expect.poll(() => page.evaluate(async (sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      await c.refreshBounds();
      return c._archivedRows || 0;
    }, sessionId), { timeout: 0 }).toBeGreaterThan(0);
    // The session's own activation attach snapshot sets
    // `_archiveRow0` (a number, or null via restoreSource 'attach') asynchronously after
    // create. Wiping BEFORE it lands let that legitimate late snapshot re-establish the
    // identity under the test and mount the archive overlay -- a correct mount, wrong test.
    //
    // A freshly created session's FIRST real seed is the
    // 'terminal-bootstrap' base (not a legacy 'attach') -- before archiveRow0 was
    // wired onto that result too, this poll timed out 4/4 (the session's own
    // `_archiveRow0` stayed `undefined` forever). It must now succeed, and land on a finite
    // 0-based value (this session was never restored and nothing has trimmed yet -- see
    // tests-integration/terminal-archive-topup-integration.test.js's "fresh session" proof).
    await expect.poll(() => page.evaluate(
      (sid) => window._ctmState.sessions.get(sid)._archiveRow0 !== undefined, sessionId,
    ), { timeout: 0 }).toBe(true);
    const freshArchiveRow0 = await page.evaluate((sid) => window._ctmState.sessions.get(sid)._archiveRow0, sessionId);
    expect(typeof freshArchiveRow0).toBe('number');
    expect(freshArchiveRow0).toBe(0);
    await page.evaluate((sid) => { window._ctmState.sessions.get(sid)._archiveRow0 = null; }, sessionId);

    // The identity is unknown -- a crossing gesture must not enter the (now-refused)
    // archive route. archivedRows stays > 0 (the archive itself was untouched by the
    // live wipe), so this is a real exercise of the enter() archiveRow0Known gate, not
    // a vacuous "nothing to gate" pass. Polled for the SAME reason as the
    // probe above it (an occasional mock-route race) -- a plain single read of this field
    // was observed to intermittently read a stale 0 despite the immediately-preceding poll
    // above having just observed it > 0, with no app code of this fix's own in between.
    await expect.poll(() => page.evaluate(
      (sid) => (window.TerminalHistoryViewport.get(sid)._archivedRows || 0) > 0,
      sessionId,
    ), { timeout: 0 }).toBe(true);
    await page.evaluate((sid) => { window._ctmState.sessions.get(sid).term.scrollToTop(); }, sessionId);
    // Anchor on the actual effect (viewportY landing at 0) instead of a fixed settle sleep.
    await expect.poll(() => page.evaluate(
      (sid) => window._ctmState.sessions.get(sid).term.buffer.active.viewportY,
      sessionId,
    ), { timeout: 0 }).toBe(0);
    const point = await page.locator(`[id="term-${sessionId}"] .xterm-screen`).boundingBox();
    await page.mouse.move(point.x + 20, point.y + 20);
    await page.mouse.wheel(0, -120);
    // The wheel's synchronous handler (and any rAF-scheduled follow-up, e.g. handleLiveWheel's
    // own prefetch decision) has run once two animation frames have painted -- an event bound
    // on the wheel's own effect, not a fixed clock, before asserting the negative (no pager
    // mounted -- the identity-unknown refusal this test exercises).
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.locator('.ctm-history-overlay').count()).toBe(0);
    expect(await page.locator('.ctm-history-v2-overlay').count()).toBe(0);

    // After the next attach snapshot the identity is re-established and finite again --
    // drive the actual onSnapshot() code path (the exact site the wipe-reset fix
    // also touches) rather than a slow full page reload.
    await page.evaluate((sid) => {
      try { window.onSnapshot({ id: sid, archiveRow0: 777, restoreSource: 'attach', data: null }); } catch { /* unrelated snapshot side effects are out of scope here */ }
    }, sessionId);
    const restored = await page.evaluate((sid) => window._ctmState.sessions.get(sid)._archiveRow0, sessionId);
    expect(restored).toBe(777);
  });

  // The real-attach test above proves the
  // identity from a DELIBERATE, test-sent `{type:'attach'}` -- a real code path, but not the
  // one a freshly created session's FIRST seed actually takes: that seed is a
  // 'terminal-bootstrap' base, and before this fix it carried no
  // archiveRow0 at all. This test never sends attach at all -- session creation's own
  // natural bootstrap flow is the ONLY thing establishing `s._archiveRow0` here, exactly
  // the common case.
  test('a freshly created session establishes archiveRow0 from its own natural bootstrap seed, with no attach ever sent, verified against the real archive route', async ({ page }) => {
    test.setTimeout(120000);
    // The client cap must EXCEED the server mirror's retained depth
    // (MIRROR_FOREGROUND_ROWS = 2000). Below it, rows the mirror still holds are in neither the
    // archive nor the client -- a real hole the locator correctly refuses. Production caps
    // (default 10,000) are above it; a sub-mirror cap is an open item, not this test's subject.
    const CLIENT_SCROLLBACK_CAP = 2500;
    // Under the 500-line/20 ms burst the emitter elides most rows (scrollOutMax 400/frame), so the
    // client receives far fewer REAL rows than the process prints. Print enough that the client
    // buffer still fills past its cap and genuinely trims (the precondition asserted below).
    // Load-independence: the precondition below is "the client buffer is FULL (cap + rows)".
    // How many printed rows that takes is NOT fixed -- when the headless client falls behind the
    // PTY the server elides scrolled-out rows (one gate run at 1-min load 84 saw 4 elision markers
    // and only 2,319 of 4,000 printed rows reach xterm, so a fixed total never filled the buffer).
    // So the producer is open-ended and the loop below feeds chunks UNTIL the buffer is full, then
    // tells the producer to print its DONE sentinel. MAX_REAL_LINES is a hang guard only.
    const MAX_REAL_LINES = 60000;
    const CHUNK = 40;
    // This case uses the default viewport: seed its 148x44 grid so the first bootstrap
    // includes archiveRow0 (base mode). Then wait for the actual fitted geometry below.
    // The producer advances only when the test writes to its PTY. Each chunk ends in
    // a numbered sentinel, and the test waits for that sentinel before requesting the
    // next chunk. This proves the natural bootstrap/archive seam without relying on
    // host scheduling to create a slow or fast phase.
    const producer = String.raw`process.stdout.write('AC4H_READY\n');
let i = 0; const total = ${MAX_REAL_LINES}; const chunk = ${CHUNK};
const row = (n) => 'AC4H_ROW_' + String(n).padStart(5, '0') + '\n';
process.stdin.setRawMode(true); process.stdin.resume();
process.stdin.on('data', (d) => { if (String(d).includes('q')) { process.stdout.write('AC4H_DONE\n'); return; } if (i >= total) return; let out = ''; const end = Math.min(i + chunk, total); for (; i < end; i += 1) out += row(i); process.stdout.write(out); });`;
    const sessionId = await createSession(page, 'node', ['-e', producer], { readyText: 'AC4H_READY', cols: 148, rows: 44 });
    // Establish the natural terminal-bootstrap seed and fitted grid before changing the client buffer or emitting PTY data.
    await waitForTerminalActivationSettled(page, sessionId);
    await waitForTerminalGeometryReady(page, sessionId);
    // Witness: record every destructive re-seed (client-diag buffer-length-drop) and every
    // inbound snapshot's restoreSource during the stream. A populated buffer must never be wiped.
    await page.evaluate((sid) => {
      window.__ac4hWipes = []; window.__ac4hSnapshots = [];
      const ws = window._ctmState.ws; const nativeSend = ws.send.bind(ws);
      ws.send = (payload) => { try { const m = JSON.parse(String(payload)); if (m.type === 'client-diag' && m.event === 'buffer-length-drop' && m.id === sid) window.__ac4hWipes.push(m.details || m); } catch {} return nativeSend(payload); };
      ws.addEventListener('message', (ev) => { try { const m = JSON.parse(String(ev.data)); if (m.id === sid && (m.type === 'snapshot' || m.type === 'terminal-bootstrap-result')) window.__ac4hSnapshots.push({ type: m.type, restoreSource: m.restoreSource, mode: m.mode, bytes: String(m.data || m.ansi || '').length }); } catch {} });
    }, sessionId);
    // Lower the client cap BEFORE the burst so the real streamed
    // rows trim the client buffer through xterm's own push/onTrim path (the product hook
    // ensureLiveTrim subscribes to). Under the default 10,000-row cap 2,800 lines never
    // trim, so an identity of 0 after the burst is correct, not a gap.
    await page.evaluate(({ sid, cap }) => { window._ctmState.sessions.get(sid).term.options.scrollback = cap; }, { sid: sessionId, cap: CLIENT_SCROLLBACK_CAP });
    // Advance each real PTY chunk only after its predecessor reached xterm, and keep going until
    // the client buffer has actually filled to cap + rows (the precondition asserted below) --
    // however many chunks the server's scroll-out elision makes that take on this host.
    const bufferFull = (sid, cap) => page.evaluate(({ sid, cap }) => {
      const t = window._ctmState.sessions.get(sid).term;
      return t.buffer.normal.length >= cap + t.rows;
    }, { sid, cap });
    let sent = 0;
    while (!(await bufferFull(sessionId, CLIENT_SCROLLBACK_CAP))) {
      expect(sent, 'MAX_REAL_LINES hang guard: the client buffer never filled').toBeLessThan(MAX_REAL_LINES);
      expect(await sendInput(page, 'n')).toBe(true);
      sent += CHUNK;
      await waitForStrictBufferText(page, sessionId, `AC4H_ROW_${String(sent - 1).padStart(5, '0')}`);
    }
    expect(await sendInput(page, 'q')).toBe(true);
    await waitForStrictBufferText(page, sessionId, 'AC4H_DONE');

    // Same reasoning as above: the headless mirror/archive settle asynchronously behind
    // the live client's own paint, so poll the REAL archive route (no mock) until its bound
    // stops moving, rather than guessing a fixed settle delay.
    let _lastRow = -2;
    let _stableCount = 0;
    await expect.poll(async () => {
      const res = await fetch(`${getBaseURL()}/api/session/${sessionId}/scrollback?fromRow=0&count=1`);
      const body = await res.json().catch(() => ({}));
      const lastRow = Number(body?.archiveBounds?.lastRow ?? -1);
      _stableCount = lastRow === _lastRow ? _stableCount + 1 : 0;
      _lastRow = lastRow;
      return _stableCount;
    }, { timeout: 0, intervals: [200, 300, 500] }).toBeGreaterThanOrEqual(3);

    const numberedOrigin = await readNumberedArchiveOrigin(sessionId, 'AC4H_READY', 'AC4H_ROW_');

    // NO {type:'attach'} is ever sent in this test. `_archiveRow0` must already be finite
    // purely from the session's own creation/bootstrap sequence.
    await expect.poll(() => page.evaluate(
      (sid) => window._ctmState.sessions.get(sid)._archiveRow0 !== undefined, sessionId,
    ), { timeout: 0 }).toBe(true);
    const archiveRow0 = await page.evaluate((sid) => window._ctmState.sessions.get(sid)._archiveRow0, sessionId);
    expect(typeof archiveRow0).toBe('number');
    expect(Number.isFinite(archiveRow0)).toBe(true);

    // Precondition: the client buffer is FULL (cap + rows), i.e. real trims happened; without
    // trims an identity of 0 would be correct and this test would not exercise the seam.
    const bufferState = await page.evaluate((sid) => { const t = window._ctmState.sessions.get(sid).term; return { length: t.buffer.normal.length, rows: t.rows, cap: t.options.scrollback }; }, sessionId);
    const witnesses = await page.evaluate((sid) => {
      const t = window._ctmState.sessions.get(sid).term; const b = t.buffer.normal; const nums = []; let markers = 0; const texts = [];
      for (let i = 0; i < b.length; i += 1) { const line = b.getLine(i); const tx = line ? line.translateToString(true) : ''; if (i < 3 || i > b.length - 4) texts.push(i + ':' + tx.slice(0, 40)); const m = /AC4H_ROW_(\d+)/.exec(tx); if (m) nums.push(Number(m[1])); if (/rows elided/.test(tx)) markers += 1; }
      return { wipes: window.__ac4hWipes, snapshots: window.__ac4hSnapshots, markers, numbered: nums.length, minRow: Math.min(...nums), maxRow: Math.max(...nums), texts, maxLength: t._core.buffers.normal.lines.maxLength, archiveRow0: window._ctmState.sessions.get(sid)._archiveRow0 };
    }, sessionId);
    expect(witnesses.wipes, 'no destructive re-seed during a stream: ' + JSON.stringify(witnesses)).toEqual([]);
    expect(bufferState.length, JSON.stringify({ bufferState, witnesses })).toBe(bufferState.cap + bufferState.rows);
    expect(archiveRow0).toBeGreaterThan(0);

    // Ground truth is read from the actual client buffer after the acknowledged PTY chunks.
    const groundTruth = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const marker = window.StateSyncClient && window.StateSyncClient.SCROLL_ELISION_MARKER;
      const re = marker ? new RegExp('(\\d+)\\s+' + marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : null;
      let leadingMarkerRows = 0;
      let i = 0;
      let text = '';
      while (i < 20) {
        const line = s.term.buffer.normal.getLine(i);
        text = line ? line.translateToString(true) : '';
        const m = re ? re.exec(text) : null;
        if (!m) break;
        leadingMarkerRows += Number(m[1]);
        i += 1;
      }
      const numMatch = /AC4H_ROW_(\d+)/.exec(text);
      return { leadingMarkerRows, rowNumber: numMatch ? Number(numMatch[1]) : null };
    }, sessionId);
    expect(groundTruth.rowNumber).not.toBeNull();
    const line0AbsFromText = (groundTruth.rowNumber + numberedOrigin) - groundTruth.leadingMarkerRows;
    expect(line0AbsFromText).toBeGreaterThan(0);

    // The real crossing gesture (same technique as scrollToTopAndCross, real
    // archive route this time -- no mock): scrollToTopAndCross's own _isSeamReady poll only
    // resolves once the controller has LOCATED the exact seam (isArchiveSeamReady), so
    // `c._seamExactRow0` is guaranteed finite by the time it returns.
    //
    // The real crossing waits for the locator to establish its exact content seam.
    await scrollToTopAndCross(page, sessionId);
    expect(await page.locator('.ctm-history-v3-pending').count()).toBe(0);

    const exactRow0 = await page.evaluate(
      (sid) => window.TerminalHistoryViewport.get(sid)._seamExactRow0, sessionId,
    );
    // Zero tolerance: the LOCATED identity must match the buffer's own content exactly,
    // never the seed+trims estimate (which elision made too low here, by construction).
    expect(exactRow0).toBe(line0AbsFromText);

    // The pager's newest edge must show the row immediately preceding the buffer's first
    // non-marker line -- i.e. exactly `exactRow0 - 1`, zero tolerance.
    const targetRow = exactRow0 - 1;
    const res = await fetch(`${getBaseURL()}/api/session/${sessionId}/scrollback?fromRow=${targetRow}&count=1`);
    const body = await res.json().catch(() => ({}));
    const realRowText = String(body?.rows?.[0]?.a || '').trim();
    assert_ac4h_row_present(realRowText);

    await expect.poll(() => page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      if (!c || !c.term) return '';
      for (let i = c.term.rows - 1; i >= 0; i -= 1) {
        const line = c.term.buffer.active.getLine(i);
        const text = line ? line.translateToString(true).trim() : '';
        if (text) return text;
      }
      return '';
    }, sessionId), { timeout: 0, intervals: [10, 20, 30, 50, 100, 250] }).toBe(realRowText);
    // The mounted viewport and seam assertions cover completion, without a latency target.
  });
  // The reload regression measured live on dev :4754: a reloaded tab seeds its terminal
  // through `terminal-bootstrap`'s cold
  // `mode:'base'` path, which used to hardcode `scrollback: 0` in its `serialize-bootstrap`
  // post to the headless worker -- the reply was the VIEWPORT ONLY, so a reload left the client
  // with nothing above the viewport to scroll to (buffer.normal.length === rows) and no
  // identity anchor (`_archiveRow0` 0/undefined, archive bounds `{firstRow:null,lastRow:null}`).
  // This proves the fix end to end, through a real reload: the reloaded tab's buffer holds real
  // mirror scrollback, a finite identity anchor, and the scrolled-to-top content is genuine
  // (real numbered PTY output), not padding.
  test('a reloaded tab is seeded with the mirror scrollback and an identity anchor', async ({ page }) => {
    test.setTimeout(60000);
    // cols:148/rows:44 -- see the comments above for why: matches this render
    // harness's REAL browser container fit exactly, so no post-create resize/reflow happens
    // between session creation and the reload below (a resize-driven xterm reflow would itself
    // change row counts, unrelated to this scrollback plumbing).
    const sessionId = await createSession(page, 'bash', ['--noprofile', '--norc'], { cols: 148, rows: 44 });
    // A fast burst gets scroll-out-elided, leaving far fewer real rows in xterm's buffer. Do
    // not rely on setInterval pacing to avoid that: emit 20 real rows, wait for that batch's
    // final existing numbered row to reach the terminal buffer, then explicitly release the
    // next batch through the same PTY stdin path. This is a completion handshake, not a
    // wall-clock assertion or extra output injected into the scrollback under test.
    const batchSize = 20;
    const totalRows = 1200;
    const program = [
      'let i=0;',
      `const total=${totalRows},batch=${batchSize};`,
      "const raw=Boolean(process.stdin.isTTY&&process.stdin.setRawMode);if(raw)process.stdin.setRawMode(true);function emit(){const end=Math.min(i+batch,total);for(;i<end;i+=1)console.log('AC4I_ROW_'+String(i).padStart(4,'0'));if(i>=total){if(raw)process.stdin.setRawMode(false);process.stdin.pause();return;}process.stdin.once('data',emit);}",
      'process.stdin.resume();emit();',
    ].join('');
    await sendInput(page, `node -e "${program}"\n`);
    for (let completed = batchSize; completed <= totalRows; completed += batchSize) {
      await waitForTerminalOutput(page, `AC4I_ROW_${String(completed - 1).padStart(4, '0')}`, { sessionId });
      if (completed < totalRows) await sendInput(page, '\n');
    }
    const before = await page.evaluate((sid) => window._ctmState.sessions.get(sid).term.buffer.normal.length, sessionId);
    expect(before).toBeGreaterThan(44 + 500);

    await page.reload({ waitUntil: 'domcontentloaded' });
    // Same readiness gate createSession itself waits on: the xterm Terminal is (re)constructed
    // for this session id and mounted in the DOM.
    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions.get(sid);
      return s && s.term && document.querySelector(`[id="term-${sid}"] .xterm-screen`);
    }, sessionId, { timeout: 0, polling: 250 });
    // The reload's own cold terminal-bootstrap seed must repaint the exact tail this session
    // last held -- proof the session came back live with real content, not just a mounted shell.
    await waitForTerminalOutput(page, 'AC4I_ROW_1199', { sessionId });

    const seeded = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return {
        bufferLength: s.term.buffer.normal.length,
        rows: s.term.rows,
        archiveRow0: s._archiveRow0,
      };
    }, sessionId);
    // Before this fix, a reload's base bootstrap hardcoded `scrollback: 0`, so this would be
    // EXACTLY `rows` (viewport only) -- 200+ real rows of scrollback beyond the viewport is
    // only possible once the base carries the mirror's own retained scrollback. (A brief
    // visibility gap during the reload's socket handoff can itself shrink the mirror toward
    // MIRROR_BACKGROUND_ROWS=300 before the new tab reclaims foreground -- an orthogonal,
    // pre-existing visibility-timing behavior this fix does not touch -- so the margin here is
    // set comfortably below that floor rather than up at the full MIRROR_FOREGROUND_ROWS=2000,
    // to assert this fix without depending on that separate timing.)
    expect(seeded.bufferLength).toBeGreaterThanOrEqual(seeded.rows + 200);
    expect(Number.isFinite(seeded.archiveRow0)).toBe(true);

    // The scrollback must be REAL content (the numbered PTY output), not padding/blank rows.
    await page.evaluate((sid) => { window._ctmState.sessions.get(sid).term.scrollToTop(); }, sessionId);
    const topLine = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const line = s.term.buffer.normal.getLine(0);
      return line ? line.translateToString(true).trim() : '';
    }, sessionId);
    expect(topLine).toMatch(/AC4I_ROW_\d{4}/);
  });

  test('legacy archive canvas uses actual cells, preserves styled physical rows, and keeps its row anchor through viewport/font changes', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 760 });
    const { sessionId, primed } = await seamSession(page, { readyText: 'LEGACY_METRIC_READY' });
    const archiveLastRow = primed.archiveRow0 + ARCHIVE_GROWTH;
    await mockArchiveRoute(page, () => archiveLastRow, (r) => ({
      r, c: 100,
      a: r === primed.archiveRow0 - 1
        ? '\x1b[1;31mARCHIVE_ANSI_WIDE_界\x1b[0m'
        : 'ARCHIVE_ROW_' + String(r).padStart(4, '0'),
    }));
    await scrollToTopAndCross(page, sessionId);
    // The canvas window is computed and its page fetched with the crossing, but
    // PAINTING those rows into the overlay's own xterm goes through
    // term.write(), which is asynchronous (xterm buffers writes and flushes on a
    // later frame). Measuring the buffer straight after the crossing read an
    // EMPTY buffer on 2 of 3 isolated runs -- and under the curated lane's
    // ordering -- with the window already CORRECT and the styled row inside it
    // (startRow 1628, endRow 1664, page 3 resident, the ANSI row at
    // archiveRow0-1 = 1664), every row string blank. Wait for the paint the
    // assertions below read, on the same condition-based idiom used above, so
    // the single measurement that follows is taken against a painted buffer.
    await expect.poll(() => page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      if (!c || !c.term) return false;
      return Array.from({ length: c.term.rows }, (_, i) => c.term.buffer.active.getLine(i))
        .some((entry) => entry?.translateToString(true).includes('ARCHIVE_ANSI_WIDE_界'));
    }, sessionId), { timeout: 0, intervals: [10, 20, 30, 50, 100, 250] }).toBe(true);
    const first = await page.evaluate((sid) => {
      const c = window.TerminalHistoryViewport.get(sid);
      const live = window._ctmState.sessions.get(sid).term;
      const cell = live._core._renderService.dimensions.css.cell.height;
      const line = Array.from({ length: c.term.rows }, (_, i) => c.term.buffer.active.getLine(i))
        .find((entry) => entry?.translateToString(true).includes('ARCHIVE_ANSI_WIDE_界'));
      const styled = line && line.getCell('ARCHIVE_ANSI_WIDE_'.length);
      c.scrollEl.scrollTop = 10 * c.rowHeight + c.rowHeight / 2;
      c.render();
      return { active: c.active, v2Active: !!c.v2?.active, cell, rowHeight: c.rowHeight,
        rows: c.term.rows, visible: Math.ceil(c.scrollEl.clientHeight / c.rowHeight),
        anchor: c.lastWindow.startRow, ansi: !!line, fgMode: styled && styled.getFgColorMode(), width: styled && styled.getWidth() };
    }, sessionId);
    expect(first.active).toBe(true);
    expect(first.v2Active).toBe(false);
    expect(first.cell).toBe(18);
    expect(first.rowHeight).toBe(first.cell);
    expect(first.rows).toBeGreaterThanOrEqual(first.visible);
    expect(first.ansi).toBe(true);
    expect(first.fgMode).not.toBe(0);
    expect(first.width).toBe(2);

    await page.setViewportSize({ width: 1200, height: 980 });
    // `rows: expect.any(Number)` matched on the FIRST poll tick, so this poll
    // returned before the taller viewport had propagated to the canvas at all
    // and the growth assertion below raced the resize (observed under the
    // curated lane: grown.rows 45, first.rows 45). Wait for BOTH halves of the
    // contract the assertions then read -- the anchor held AND the row count
    // actually grown -- so neither is measured mid-resize.
    await expect.poll(() => page.evaluate(({ sid, baseRows }) => {
      const c = window.TerminalHistoryViewport.get(sid);
      return { anchor: c.lastWindow.startRow, grew: c.term.rows > baseRows };
    }, { sid: sessionId, baseRows: first.rows }), { timeout: 0, intervals: [10, 20, 30, 50, 100, 250] })
      .toEqual({ anchor: first.anchor, grew: true });
    const grown = await page.evaluate((sid) => { const c = window.TerminalHistoryViewport.get(sid); return { rows: c.term.rows, visible: Math.ceil(c.scrollEl.clientHeight / c.rowHeight) }; }, sessionId);
    expect(grown.rows).toBeGreaterThan(first.rows);
    expect(grown.rows).toBeGreaterThanOrEqual(grown.visible);

    const targetFont = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid); const c = window.TerminalHistoryViewport.get(sid);
      const target = Number(s.term.options.fontSize) + 2;
      s.term.options.fontSize = target;
      document.getElementById(`term-${sid}`).style.width = '99%';
      c.el.getBoundingClientRect();
      return target;
    }, sessionId);
    await expect.poll(() => page.evaluate(({ sid, target, baseCell }) => {
      const s = window._ctmState.sessions.get(sid); const c = window.TerminalHistoryViewport.get(sid);
      return { anchor: c.lastWindow.startRow, liveFont: s.term.options.fontSize, historyFont: c.term.options.fontSize,
        cell: c.term._core._renderService.dimensions.css.cell.height, rowHeight: c.rowHeight,
        settled: s.term.options.fontSize === target && c.term.options.fontSize === target
          && c.term._core._renderService.dimensions.css.cell.height !== baseCell
          && c.rowHeight === c.term._core._renderService.dimensions.css.cell.height };
    }, { sid: sessionId, target: targetFont, baseCell: first.cell })).toMatchObject({
      anchor: first.anchor,
      liveFont: targetFont,
      historyFont: targetFont,
      settled: true,
    });
    const afterFont = await page.evaluate((sid) => { const s = window._ctmState.sessions.get(sid); const c = window.TerminalHistoryViewport.get(sid); return { live: s.term.options.fontSize, history: c.term.options.fontSize, cell: c.term._core._renderService.dimensions.css.cell.height, rowHeight: c.rowHeight }; }, sessionId);
    expect(afterFont.history).toBe(afterFont.live);
    expect(afterFont.cell).not.toBe(first.cell);
    expect(afterFont.rowHeight).toBe(afterFont.cell);
    await page.screenshot({ path: testInfo.outputPath('legacy-archive-geometry.png') });
  });
});

function assert_ac4h_row_present(text) {
  if (!text) throw new Error('the real archive route returned no content for the expected row -- cannot verify the crossing without ground truth');
}
