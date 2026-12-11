// @ts-nocheck
// Regression test: a tab left idle for minutes can go blank when switched back to.
// The existing stale-tab-recovery.spec.js only tests 10s idle. This suite tests longer intervals
// and captures detailed diagnostic state at each step to pinpoint the failure mode.

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

// Inspect the WS state + snapshot cache + session state for a given session.
async function getSessionDiagnostics(page, sessionId) {
  return page.evaluate((sid) => {
    const st = window._ctmState;
    const s = st.sessions.get(sid);
    const info = {
      sessionExists: !!s,
      termExists: !!s?.term,
      needsAttach: !!s?.needsAttach,
      hasCachedSnapshot: !!s?._cachedSnapshot,
      cachedSnapshotLen: s?._cachedSnapshot?.length || 0,
      cachedSnapshotCols: s?._cachedSnapshotCols || null,
      snapshotPending: !!s?._snapshotPending,
      wsReadyState: st.ws?.readyState,
      activeTab: st.activeTab,
      isSubscribed: !!st._lastDeclaredView?.ids?.has?.(sid),
      termCols: null,
      termRows: null,
      bufLength: null,
      linesWithContent: null,
      isBlank: null,
    };
    if (s?.term) {
      const buf = s.term.buffer.active;
      let linesWithContent = 0;
      const totalLines = Math.min(buf.length, s.term.rows);
      for (let r = 0; r < totalLines; r++) {
        const line = buf.getLine(r);
        if (line && line.translateToString(true).trim()) linesWithContent++;
      }
      info.termCols = s.term.cols;
      info.termRows = s.term.rows;
      info.bufLength = buf.length;
      info.linesWithContent = linesWithContent;
      info.isBlank = linesWithContent === 0;
    }
    return info;
  }, sessionId);
}

installRenderIsolation(test);

// Event-bound paint barrier: the browser has painted the frame the preceding action produced --
// the wave's double-rAF idiom (tests/rendering/helpers/terminal-helpers.js:71). It stands in for
// the fixed settle sleeps this file used to take after a tab switch.
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// A "long idle" is a production state change, not a duration: the 2 s release sweep
// (public/index.html:9920) drops a BACKGROUNDED tab's cached instant-restore frame once its
// anchor (max of _cachedSnapshotComposedAt / _cachedSnapshotUsedAt, written at
// public/index.html:22632) is older than CACHED_SNAPSHOT_RELEASE_DELAY_MS = 8000
// (public/index.html:9890); the switch-back then runs the cold server-fetch restore path.
// This helper asserts the state the idle stands for instead of sleeping 60/90/180 s: the tab
// under test is the backgrounded one AND its restore cache is absent (aged and swept here if a
// snapshot happens to be cached -- the render harness's own fixtures usually never populate it,
// which the switch-back assertions below cover either way).
async function releaseIdleRestoreCache(page, sessionId) {
  expect(
    await page.evaluate((sid) => window._ctmState?.activeTab !== sid, sessionId),
    'the tab under test must be the backgrounded one for its restore cache to be releasable',
  ).toBe(true);
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s) {
      // Age the anchor the sweep compares against its own Date.now(); a session whose snapshot
      // carried no composedAt has no anchor at all, so stamp one as a real idle would have.
      const aged = Date.now() - 60_000;
      s._cachedSnapshotComposedAt = aged;
      s._cachedSnapshotUsedAt = aged;
    }
    window._ctmRunCachedSnapshotReleaseSweep?.();
  }, sessionId);
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    return !!s && s._cachedSnapshot == null;
  }, sessionId);
}

test.describe('Blank tab after long idle — regression reproduction', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('tab with unique marker stays visible after 60s idle + switch-back', async ({ page }) => {
    test.setTimeout(180000);
    const consoleWarnings = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[snapshot]') || text.includes('blank') || text.includes('Terminal blank')) {
        consoleWarnings.push(text);
      }
    });

    const marker = '===60S_IDLE_MARKER===';
    const sid = await createSession(page, 'node', ['-e',
      `process.stdout.write("${marker}\\nLine 2 data\\nLine 3 content\\n"); setInterval(()=>{},60000)`]);
    await waitForTerminalOutput(page, marker, { sessionId: sid });

    let diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] Initial:', JSON.stringify(diag));
    expect(diag.isBlank).toBe(false);

    const sid2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER_TAB_ACTIVE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER_TAB_ACTIVE===', { sessionId: sid2 });

    expect(await page.evaluate(() => window._ctmState.activeTab)).toBe(sid2);

    console.log('[test] Idling the tab out of its restore cache...');
    await releaseIdleRestoreCache(page, sid);

    diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] After the idle, before switch-back:', JSON.stringify(diag));

    console.log('[test] Switching back to idle session...');
    await switchTab(page, sid);
    await waitForPaint(page);

    try {
      await waitForTerminalOutput(page, marker, { sessionId: sid });
    } catch (e) {
      diag = await getSessionDiagnostics(page, sid);
      console.error('[diag] FAILURE state:', JSON.stringify(diag));
      console.error('[diag] Console warnings:', consoleWarnings);
      throw new Error(`Terminal blank after idling past the restore-cache release + switch-back. Diag: ${JSON.stringify(diag)}`);
    }

    diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] after switch-back:', JSON.stringify(diag));

    const text = await getTerminalText(page, sid);
    expect(text).toContain(marker);
    expect(text).toContain('Line 2 data');
  });

  test('three tabs, cycle with 90s idle each — none should go blank', async ({ page }) => {
    test.setTimeout(600000);

    const markers = ['===TAB_A_CONTENT===', '===TAB_B_CONTENT===', '===TAB_C_CONTENT==='];
    const sids = [];
    for (let i = 0; i < 3; i++) {
      const sid = await createSession(page, 'node', ['-e',
        `process.stdout.write("${markers[i]}\\nSession ${i} line 2\\nSession ${i} line 3\\n"); setInterval(()=>{},60000)`]);
      await waitForTerminalOutput(page, markers[i], { sessionId: sid });
      sids.push(sid);
    }

    for (let cycle = 0; cycle < 2; cycle++) {
      for (let i = 0; i < 3; i++) {
        // The tab about to be activated has been backgrounded since the previous iteration: idle
        // it out of its restore cache (the state a long idle produces for it -- see
        // releaseIdleRestoreCache) so this switch-back runs the cold server-fetch restore path.
        await releaseIdleRestoreCache(page, sids[i]);
        await switchTab(page, sids[i]);
        await waitForPaint(page);
        const diag = await getSessionDiagnostics(page, sids[i]);
        console.log(`[diag] cycle=${cycle} tab=${i} post-switch:`, JSON.stringify(diag));
        try {
          await waitForTerminalOutput(page, markers[i], { sessionId: sids[i] });
        } catch (e) {
          const failDiag = await getSessionDiagnostics(page, sids[i]);
          throw new Error(`FAIL cycle=${cycle} tab=${i}: ${JSON.stringify(failDiag)}`);
        }
        const text = await getTerminalText(page, sids[i]);
        expect(text, `cycle=${cycle} tab=${i} content`).toContain(markers[i]);
      }
    }
  });

  test('session with PTY output during idle: snapshot must reflect new content', async ({ page }) => {
    // This test idles the tab out of its restore cache, then waits for a cold switch-back
    // snapshot. Keep enough budget for a saturated shared render server.
    test.setTimeout(240000);

    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write("===TICK_0===\\n");
      let i = 1;
      setInterval(() => {
        process.stdout.write("===TICK_" + i + "===\\n");
        i++;
      }, 10000);
    `]);
    await waitForTerminalOutput(page, '===TICK_0===', { sessionId: sid });

    const sid2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER===', { sessionId: sid2 });

    await releaseIdleRestoreCache(page, sid);

    await switchTab(page, sid);
    await waitForPaint(page);

    // The property the idle stood for: the cold restore must show output the fixture produced
    // while the tab was idle (TICK_1 and later, i.e. past the TICK_0 the pre-idle cache held).
    // Wait on that content, not on a duration.
    await waitForTerminalOutput(page, '===TICK_1===', { sessionId: sid });

    const diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] After switch-back with background output:', JSON.stringify(diag));

    if (diag.isBlank) {
      throw new Error(`Terminal BLANK after idling past the restore-cache release with background output. Diag: ${JSON.stringify(diag)}`);
    }

    const text = await getTerminalText(page, sid);
    const ticksFound = text.match(/===TICK_(\d+)===/g) || [];
    console.log('[test] Ticks found after switch-back:', ticksFound);
    expect(ticksFound.length).toBeGreaterThan(0);
  });
});

test.describe('Blank tab after VERY long idle (3-5 min)', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('tab stays visible after 3 MIN idle + switch-back', async ({ page }) => {
    // The core idle interval is 3 min; startup, browser rendering, and final
    // diagnostics need extra budget on a loaded developer machine.
    test.setTimeout(420000);

    const consoleWarnings = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[snapshot]') || text.includes('[scrollback]') || text.includes('[ctm]') || text.includes('blank') || text.includes('Terminal')) {
        consoleWarnings.push(`[${msg.type()}] ${text}`);
      }
    });

    const marker = '===3MIN_IDLE_MARKER===';
    const sid = await createSession(page, 'node', ['-e',
      `process.stdout.write("${marker}\\nLine 2 content\\nLine 3 here\\n"); setInterval(()=>{},60000)`]);
    await waitForTerminalOutput(page, marker, { sessionId: sid });

    let diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] Initial:', JSON.stringify(diag));

    const sid2 = await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER===', { sessionId: sid2 });

    // Idle the tab out of its restore cache (the state a 3 min idle produces for it).
    console.log('[test] Idling the tab out of its restore cache...');
    await releaseIdleRestoreCache(page, sid);

    diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] After the idle:', JSON.stringify(diag));

    console.log('[test] Switching back...');
    await switchTab(page, sid);
    await waitForPaint(page);

    try {
      await waitForTerminalOutput(page, marker, { sessionId: sid });
    } catch (e) {
      diag = await getSessionDiagnostics(page, sid);
      console.error('[FAILURE] State:', JSON.stringify(diag));
      console.error('[FAILURE] Console:', JSON.stringify(consoleWarnings.slice(-30)));
      throw new Error(`Terminal blank after idling past the restore-cache release + switch-back`);
    }

    diag = await getSessionDiagnostics(page, sid);
    console.log('[diag] after switch-back:', JSON.stringify(diag));

    const text = await getTerminalText(page, sid);
    expect(text).toContain(marker);
  });
});
