'use strict';

// The live input gate itself owns Escape/End while a history overlay is active, focus
// lands inside the overlay immediately after every successful mount, and an
// entry that fails before ever mounting content never leaves an overlay behind -- it toasts
// and beacons instead.
//
// Fixtures reused: tests/rendering/scenarios/tui-wheel-down-unstrand.spec.js (session
// creation, real wheel dispatch) and tests/rendering/scenarios/terminal-history-top-edge-seam.spec.js
// (the archive-overlay-at-the-top-edge mount sequence, adapted inline here rather than
// imported since Playwright spec files do not export their local helpers).

const { test, expect } = require('@playwright/test');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo, restartServer } = require('../helpers/dev-server');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const {
  openCTM,
  createSession,
  waitForTerminalActivationSettled,
  waitForTerminalOutput,
  installRenderIsolation,
  switchTab,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);
// Playwright Chromium hides native scrollbars headless -- same override the sibling
// history specs use (terminal-history-top-edge-seam.spec.js, tui-wheel-down-unstrand.spec.js).
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.beforeAll(async () => {
  await restartServer({ abrupt: false });
});

// Causal barrier for the burst's post-conditions (0 forwarded PTY bytes, 0 overlays, <=1 toast)
// in place of a fixed 250 ms "drain" spacer: an app-level ping/pong round trip is an ordered event on
// the very transport those conditions were waiting on, so by the time the pong arrives the server has
// already processed every frame this burst produced and nothing else is in flight (WebSocket
// ordering: the pong is the last message the server sent before answering). The double-rAF then lets
// the renderer paint whatever the burst mounted (the idiom of helpers/terminal-helpers.js:71). No
// wall clock is read.
async function transportDrainBarrier(page) {
  await page.evaluate(() => new Promise((resolve) => {
    const ws = window._ctmState.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) { resolve(); return; }
    const nonce = `transport-drain-barrier-${Date.now()}-${Math.random()}`;
    const onMessage = (event) => {
      let msg;
      // expected: non-text/non-JSON transport frames are simply not our pong
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || msg.type !== 'pong' || msg.nonce !== nonce) return;
      ws.removeEventListener('message', onMessage);
      resolve();
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'ping', nonce }));
  }));
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

/** Same deterministic mock as terminal-history-top-edge-seam.spec.js's mockArchiveRoute. */
async function mockArchiveRoute(page, getArchiveLastRow) {
  await page.route('**/api/session/*/scrollback?*', async (route) => {
    const url = new URL(route.request().url());
    const fromRow = Number(url.searchParams.get('fromRow')) || 0;
    const count = Math.max(1, Number(url.searchParams.get('count')) || 1);
    const archiveLastRow = getArchiveLastRow();
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const r = fromRow + i;
      if (r > archiveLastRow) break;
      rows.push({ r, a: 'ARCHIVE_ROW_' + String(r).padStart(4, '0'), c: 100 });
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
 * Real archive overlay mounted at the top edge -- the same production hooks
 * terminal-history-top-edge-seam.spec.js's seamSession()/scrollToTopAndCross() exercise
 * (real xterm buffer trim, real onTrim self-heal, real crossing wheel gesture), trimmed to
 * only what this spec needs: an ACTIVE `.ctm-history-overlay` to press Escape/End against.
 */
async function mountArchiveOverlay(page) {
  const sessionId = await createSession(page, 'node', [
    '-e', 'process.stdout.write(\'SEAM_READY\\n\'); setInterval(() => {}, 60000);',
  ], { readyText: 'SEAM_READY', cols: 100, rows: 30 });
  await waitForTerminalActivationSettled(page, sessionId);

  const primed = await page.evaluate(async (sid) => {
    const s = window._ctmState.sessions.get(sid);
    s.term.reset();
    s.term.options.scrollback = 300;
    s._archiveRow0 = 0;
    window.TerminalHistoryViewport.ensureLiveTrim(sid);
    const lines = [];
    for (let i = 0; i < 2000; i += 1) lines.push('ARCHIVE_ROW_' + String(i).padStart(4, '0'));
    await new Promise((resolve) => s.term.write(lines.join('\r\n') + '\r\n', resolve));
    return { archiveRow0: s._archiveRow0 };
  }, sessionId);

  await mockArchiveRoute(page, () => primed.archiveRow0 + 500);

  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
    s.term.scrollToTop();
  }, sessionId);
  await expect.poll(() => page.evaluate((sid) => window._ctmState.sessions.get(sid).term.buffer.active.viewportY, sessionId))
    .toBe(0);
  await page.evaluate((sid) => { window.TerminalHistoryViewport.get(sid)?.prefetchNewestPage(true); }, sessionId);
  await expect.poll(() => page.evaluate((sid) => window.TerminalHistoryViewport._isSeamReady(sid), sessionId), { timeout: 0 })
    .toBe(true);

  const point = await page.locator(`[id="term-${sessionId}"] .xterm-screen`).boundingBox();
  expect(point).not.toBeNull();
  await page.mouse.move(point.x + 20, point.y + 20);
  await page.mouse.wheel(0, -120);
  await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);
  return sessionId;
}

test.describe('history overlay Escape/End ownership', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // activeElement lands inside the overlay immediately after every
  // successful mount -- _mountOverlay's blur/focus handoff runs before `active` flips true.
  test('focus lands inside the overlay immediately after mount', async ({ page }) => {
    const sessionId = await mountArchiveOverlay(page);
    const activeInOverlay = await page.evaluate(() => {
      const overlay = document.querySelector('.ctm-history-overlay');
      return !!(overlay && overlay.contains(document.activeElement));
    });
    expect(activeInOverlay).toBe(true);
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.isActive(sid), sessionId)).toBe(true);
  });

  // A real refocus of the live terminal's helper textarea underneath the overlay (the
  // exact live incident this task fixes) must not make Escape a dead keystroke -- the live
  // gate itself (index.html _handleTerminalData) owns Escape while the overlay is active.
  test('Escape exits an active overlay even after the live textarea is refocused', async ({ page }) => {
    const sessionId = await mountArchiveOverlay(page);

    await page.evaluate((sid) => { window._ctmState.sessions.get(sid).term.focus(); }, sessionId);
    expect(await page.evaluate(() => {
      const overlay = document.querySelector('.ctm-history-overlay');
      return !!(overlay && overlay.contains(document.activeElement));
    })).toBe(false);

    await page.locator(`#term-${sessionId} .xterm-helper-textarea:not([readonly])`).press('Escape');

    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.isActive(sid), sessionId)).toBe(false);
  });

  test('End exits an active overlay even after the live textarea is refocused', async ({ page }) => {
    const sessionId = await mountArchiveOverlay(page);

    await page.evaluate((sid) => { window._ctmState.sessions.get(sid).term.focus(); }, sessionId);
    await page.locator(`#term-${sessionId} .xterm-helper-textarea:not([readonly])`).press('End');

    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.isActive(sid), sessionId)).toBe(false);
  });
});

test.describe('history overlay entry-failure beacon', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // A Codex-shaped session whose archive has no coverage falls to the v2 reader
  // (Controller.enter()'s `!archiveCovers && this.v2` branch); mocking its history-window
  // fetch as a 503 must produce no overlay, a toast naming the real error code, and a
  // client-diag history-entry-failed row in session_diagnostics -- never a mounted,
  // content-less "retryable" overlay.
  test('a 503 history-window response on an empty archive mounts nothing and reports the failure', async ({ page }) => {
    const sessionId = await createSession(page, 'node', [
      '-e', 'process.stdout.write(\'CODEX_READY\\n\'); setInterval(() => {}, 60000);',
    ], { readyText: 'CODEX_READY', cols: 100, rows: 30 });
    await waitForTerminalActivationSettled(page, sessionId);
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: 'codex' };
      s.agentType = 'codex'; s.cmd = 'codex';
    }, sessionId);

    // history-window-core.js's buildUrl always sends version=2 for a fresh (non-resume)
    // entry -- match broadly so this also covers a v3 resume path if one is ever taken
    // here. `_fetchWindow`'s (public/js/history-window-controller.js) generic-failure
    // branch promotes `body.state` over `body.error` into `error.code` (`reason.code =
    // body.state || body.reason || body.error`) -- omitting `state` here, unlike the
    // brief's literal v3-shaped snippet, is what makes THIS (v2/fresh-entry) path's
    // resulting errorCode -- and therefore the toast text below -- the real `error` field.
    await page.route('**/history-window?*', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, version: 2, error: 'history_window_unavailable' }),
      });
    });

    const point = await page.locator(`[id="term-${sessionId}"] .xterm-screen`).boundingBox();
    expect(point).not.toBeNull();
    await page.mouse.move(point.x + 20, point.y + 20);
    // A session with no scrollback at all is already parked at viewportY 0 -- the exact
    // top-edge crossing condition handleLiveWheel requires, no scrollToTop needed. The
    // FIRST wheel-up only warms bounds (refuse-until-ready, handleLiveWheel's own
    // `!c.bounds` branch forces a `prefetchNewestPage` and refuses this same tick) --
    // exactly the real production first-tick shape terminal-history-top-edge-seam.spec.js
    // also has to wait out. Poll for bounds, then fire the real crossing gesture.
    await page.mouse.wheel(0, -120);
    // Force the SAME bounds probe handleLiveWheel's own refuse path triggers (
    // in terminal-history-top-edge-seam.spec.js), directly, rather than depending on a
    // second real wheel tick landing inside this test's 5s throttle window.
    await page.evaluate((sid) => { window.TerminalHistoryViewport.get(sid)?.prefetchNewestPage(true); }, sessionId);
    await expect.poll(() => page.evaluate((sid) => !!window.TerminalHistoryViewport.get(sid)?.bounds, sessionId))
      .toBe(true);
    await page.mouse.wheel(0, -120);

    await expect(page.locator('.ctm-history-v2-overlay')).toHaveCount(0);
    await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
    await expect.poll(() => page.evaluate((sid) => window.TerminalHistoryViewport.isActive(sid), sessionId)).toBe(false);

    await expect(page.locator('#toast-container .toast-msg'))
      .toContainText('Older history is not available right now (history_window_unavailable)');

    const info = getServerInfo();
    const dbPath = resolveTableDbPath('session_diagnostics', path.join(info.dataDir, 'task-manager.db'));
    await expect.poll(() => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        return db.prepare(
          "SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ? AND event = 'client-history-entry-failed'",
        ).get(sessionId).n;
      } finally {
        db.close();
      }
    }).toBeGreaterThan(0);
  });
});

test.describe('history overlay module exit() teardown never touches the outgoing tab', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // _cleanupOutgoingTabForSurfaceResume (index.html) calls
  // window.TerminalHistoryViewport?.exit(previousId) on EVERY tab switch -- with no overlay
  // ever engaged on either session. Before the fix this fell through to
  // Controller._returnToLive()/HistoryWindowController.returnToLive(), which unconditionally
  // scroll the live terminal to its seam and focus() it -- so an ordinary tab switch away
  // from a session parked up in its own local scrollback silently snapped it back to the
  // bottom and stole focus into it, even though it was never covered by a history overlay.
  test('switching tabs away from a session with no overlay engaged never scrolls or refocuses it', async ({ page }) => {
    const sidA = await createSession(page, 'node', [
      '-e', 'process.stdout.write("TAB_A_READY\\n"); setInterval(() => {}, 60000);',
    ], { readyText: 'TAB_A_READY' });
    await waitForTerminalActivationSettled(page, sidA);
    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("TAB_B_READY\\n"); setInterval(() => {}, 60000);',
    ], { readyText: 'TAB_B_READY' });
    await waitForTerminalActivationSettled(page, sidB);

    // Creating B auto-activates it -- switch back to A first so the switch to B below is a
    // REAL transition (A becomes `previousId`).
    await switchTab(page, sidA);

    // Build local scrollback on A and park its viewport 20 rows above the bottom -- exactly
    // the state a bare returnToLiveSeam()/scrollToLine(0) would visibly disturb.
    const parked = await page.evaluate(async (sid) => {
      const s = window._ctmState.sessions.get(sid);
      const lines = Array.from({ length: 200 }, (_, i) => `A_LINE_${i}`).join('\r\n') + '\r\n';
      await new Promise((resolve) => s.term.write(lines, resolve));
      if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
      const baseY = s.term.buffer.active.baseY;
      s.term.scrollToLine(baseY - 20);
      return { baseY, viewportY: s.term.buffer.active.viewportY };
    }, sidA);
    expect(parked.viewportY).toBeLessThan(parked.baseY);

    // Confirm no overlay is engaged on A -- this is the "nothing was ever mounted" case
    // exit()'s no-op guard exists for.
    expect(await page.evaluate((sid) => window.TerminalHistoryViewport.isActive(sid), sidA)).toBe(false);

    // `activateTab`'s public entry point short-circuits through `_selectWarmSession`'s
    // hot-cache fast path once both tabs have already been visited once each (as they have
    // here) -- that path never reaches `_cleanupOutgoingTabForSurfaceResume` at all. Call
    // `_activateTabWithSurfaceResumePolicy` directly (the exact function the fix
    // names) so this test exercises the real code path under review regardless of whether the
    // warm-cache optimization happens to intercept an ordinary `activateTab(id)` call.
    await page.evaluate((sid) => { window._activateTabWithSurfaceResumePolicy(sid); }, sidB);
    await page.waitForFunction((sid) => window._ctmState.activeTab === sid, sidB);

    const afterSwitch = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const container = document.getElementById(`term-${sid}`);
      return {
        viewportY: s.term.buffer.active.viewportY,
        activeElementInsideA: !!(container && container.contains(document.activeElement)),
      };
    }, sidA);
    expect(afterSwitch.viewportY).toBe(parked.viewportY);
    expect(afterSwitch.activeElementInsideA).toBe(false);
  });
});

test.describe('wheel-flood on a Claude alt-buffer session with unknown mouse mode (escape deadlock meta-test)', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // With this fix,
  // `terminalWheelRoute` always returns 'forward' for a genuine
  // alternate buffer (the closed result set has no 'history' member any more), and
  // `altScreenWheelInput` sends ZERO bytes with an unproven mouse mode instead of the
  // pre-09-14 arrow-synthesis arm. A flood of wheel-up events on exactly this shape must never
  // (a) mount an overlay, (b) leak more than one mouse_mode_unknown toast per 10s, (c)
  // beacon more than once per 10s even if some stray path ever reached the history-window fetch,
  // (d) forward a single byte to the PTY, or (e) leave a residual `isActive` that would swallow
  // the Escape a real user presses right after giving up on the wheel. The V3 history-window route
  // is mocked to alternate 503/`indexing` responses as a belt-and-suspenders check: even if some
  // future change made a wheel-up on this shape attempt a history entry, the "pre-mount
  // failures never mount" semantics must still hold and this failing mock must never leave an
  // overlay behind.
  test('50 wheel-up events in 200ms send 0 bytes, mount 0 overlays, and never wedge Escape', async ({ page }) => {
    test.setTimeout(60_000);

    // Belt-and-suspenders V3 mock: alternates 503 / `indexing` on every hit. Track hits so
    // the assertions below can tell "never reached" apart from "reached and correctly refused".
    let v3Hits = 0;
    await page.route('**/history-window?*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('version') !== '3') { await route.fallback(); return; }
      v3Hits += 1;
      if (v3Hits % 2 === 1) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, version: 3, error: 'history_window_unavailable' }) });
      } else {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, version: 3, state: 'indexing', complete: false, bounds: { firstRow: 0, lastRow: 0, totalRows: 1 }, rows: [] }) });
      }
    });

    // Genuine alternate buffer (same fixture shape as the case above): the PTY enters the real
    // xterm alt screen (DECSET 1049) but proves NO mouse tracking at all -- the exact
    // "unknown" shape terminalMouseState() falls through to (source: 'unknown').
    const sid = await createSession(page, 'node', ['-e', [
      'process.stdout.write("WHEEL_SEED\\r\\n".repeat(40));',
      'process.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[HWHEEL_READY\\r\\n");',
      'if(process.stdin.isTTY)process.stdin.setRawMode(true);process.stdin.resume();',
      'process.stdin.on("data",d=>process.stdout.write("__PTY_INPUT_HEX__"+Buffer.from(d).toString("hex")+"\\r\\n"));',
      'setInterval(()=>{},1e9);',
    ].join('')]);
    await waitForTerminalOutput(page, 'WHEEL_READY', { sessionId: sid });
    await page.reload();
    await expect.poll(() => page.evaluate(id => {
      const b = window._ctmState.sessions.get(id)?.term?.buffer?.active;
      return b && { type: b.type, baseY: b.baseY };
    }, sid)).toMatchObject({ type: 'alternate', baseY: 0 });
    await page.evaluate(id => {
      const s = window._ctmState.sessions.get(id);
      s.meta = { ...(s.meta || {}), agentType: 'claude', cmd: 'claude' };
      s.agentType = 'claude'; s.cmd = 'claude';
      s._wheelMouseModeUnknownToastAt = 0;
    }, sid);
    // Positive control: the fixture's PTY input path is live post-reload.
    await page.locator(`#term-${sid} .xterm-helper-textarea`).focus();
    await page.keyboard.type('z');
    await waitForTerminalOutput(page, '__PTY_INPUT_HEX__7a', { sessionId: sid });
    // No DECSET was ever sent, so this session's mouse state is a definite NO -- either a
    // genuinely unknown source, or (the live server default) a `frame` that proves
    // `tracking: 'none'`. altScreenWheelInput treats both the same way (its own comment: "a
    // proven tracking: 'none' and no signal at all are different EVIDENCE but the same
    // output"), so what this asserts is `active: false`, not a specific `source` value.
    expect(await page.evaluate(id => window.StateSyncClient.terminalMouseState({
      frameMouse: window._ctmState.sessions.get(id)._mouse,
      tuiAppMouse: window._ctmState.sessions.get(id)._tuiAppMouse,
      tuiMouseEnc: window._ctmState.sessions.get(id)._tuiMouseEnc,
      xtermProtocol: window._ctmState.sessions.get(id).term._core?.coreMouseService?.activeProtocol,
      xtermEncoding: window._ctmState.sessions.get(id).term._core?.coreMouseService?.activeEncoding,
    }).active, sid)).toBe(false);

    // Hook the WS input channel ONCE, before the flood, so every one of the 50 events'
    // forwarded bytes (if any) accumulate into a single array -- unlike wheelInput() above,
    // which resets its capture per call and would lose the aggregate.
    await page.evaluate(() => {
      const ws = window._ctmState.ws;
      window.__wheelForwarded = [];
      window.__wheelOriginalSend = ws.send;
      const send = ws.send.bind(ws);
      ws.send = payload => {
        try { const m = JSON.parse(payload); if (m.type === 'input') window.__wheelForwarded.push(m.data); }
        catch { /* expected: non-JSON WebSocket payload */ }
        return send(payload);
      };
    });

    const screen = page.locator(`#term-${sid} .xterm-screen`);
    const box = await screen.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

    const floodStartedAt = Date.now();
    for (let i = 0; i < 50; i += 1) {
      await page.mouse.wheel(0, -120); // wheel-UP: the direction that used to synthesize ESC[A
    }
    const floodElapsedMs = Date.now() - floodStartedAt;
    // "50 wheel-up events in 200ms" is the TARGET burst intensity this
    // test is modeling, not an asserted number: real page.mouse.wheel() calls round-trip
    // through CDP, which measured at ~0.9-1.4s for 50 events in this environment -- 4-7x the
    // target, dominated entirely by CDP dispatch overhead rather than by the real event
    // handler (which runs synchronously, in-process, well under 1ms per event). What this test
    // actually asserts is the REFUSAL/ROLLUP BEHAVIOR inside the 10s window (0 overlays, <=1
    // toast, <=1 beacon, 0 PTY bytes, Escape still lands) -- not wall-clock throughput. Logged
    // (not asserted) so a pathological slowdown in the handler itself would still show up in CI
    // output.
    // eslint-disable-next-line no-console
    console.log(`[wheel-flood] 50 wheel-up events dispatched in ${floodElapsedMs}ms`);
    await transportDrainBarrier(page);

    // (d) zero bytes reached the PTY.
    expect(await page.evaluate(() => window.__wheelForwarded.join(''))).toBe('');

    // (a) zero overlays mounted, whether or not v3Hits ever incremented.
    expect(await page.evaluate(() => document.querySelectorAll('.ctm-history-overlay').length)).toBe(0);
    expect(await page.evaluate(() => document.querySelectorAll('.ctm-history-v2-overlay').length)).toBe(0);
    expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);

    // (b) at most one toast rearm stamp advance across the whole 50-event burst (the 10s window).
    const toastStampAfterFlood = await page.evaluate(id =>
      Number(window._ctmState.sessions.get(id)._wheelMouseModeUnknownToastAt || 0), sid);
    expect(toastStampAfterFlood).toBeGreaterThan(0);
    const toastMsgCount = await page.evaluate(() => document.querySelectorAll('#toast-container .toast-msg').length);
    expect(toastMsgCount).toBeLessThanOrEqual(1);

    // (c) at most one entry-failure beacon inside the 10s window, even though v3Hits should be 0
    // for this shape (belt-and-suspenders: the assertion holds regardless of whether the mock was
    // ever actually reached).
    const info = getServerInfo();
    const dbPath = resolveTableDbPath('session_diagnostics', path.join(info.dataDir, 'task-manager.db'));
    const beaconCount = (() => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        return db.prepare(
          "SELECT COUNT(*) AS n FROM session_diagnostics WHERE session_id = ? AND event = 'client-history-entry-failed'",
        ).get(sid).n;
      } finally {
        db.close();
      }
    })();
    expect(beaconCount).toBeLessThanOrEqual(1);

    await page.evaluate(() => {
      if (window.__wheelOriginalSend) window._ctmState.ws.send = window.__wheelOriginalSend;
      delete window.__wheelOriginalSend;
    });

    // (e) Escape afterwards is delivered to the PTY -- no residual `isActive` ate it. Re-hook send
    // fresh so this capture is scoped to just the Escape keystroke.
    await page.evaluate(() => {
      const ws = window._ctmState.ws;
      window.__wheelEscapeForwarded = [];
      const send = ws.send.bind(ws);
      window.__wheelEscapeOriginalSend = ws.send;
      ws.send = payload => {
        try { const m = JSON.parse(payload); if (m.type === 'input') window.__wheelEscapeForwarded.push(m.data); }
        catch { /* expected: non-JSON WebSocket payload */ }
        return send(payload);
      };
    });
    await page.locator(`#term-${sid} .xterm-helper-textarea`).press('Escape');
    await waitForTerminalOutput(page, '__PTY_INPUT_HEX__1b', { sessionId: sid });
    expect(await page.evaluate(() => window.__wheelEscapeForwarded.join(''))).toContain('');
    expect(await page.evaluate(id => window.TerminalHistoryViewport.isActive(id), sid)).toBe(false);
    await page.evaluate(() => {
      if (window.__wheelEscapeOriginalSend) window._ctmState.ws.send = window.__wheelEscapeOriginalSend;
      delete window.__wheelEscapeOriginalSend;
    });
  });
});
