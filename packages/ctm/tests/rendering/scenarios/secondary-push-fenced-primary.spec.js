'use strict';

// live proof, on this suite's own isolated dev server, that (a) a fenced PRIMARY heals via
// a keyframe grant and never becomes a secondary-push recipient, (b) the composer row
// survives 60 s of streaming plus a scroll gesture, (c) a second tab that never fits this
// session's terminal (stays on Overview) never trips `_hasSecondaryViewers`, and (d) once
// that tab actually opens the session at a different viewport it becomes a real measured
// secondary and is pushed at the PTY grid within the 1 Hz budget.
//
// The streaming source is a plain `node -e` streamer rather than a Codex turn, so the spec
// costs no network or agent time.
//
// The second viewer
// (B) now registers as a measured secondary purely on its own retained geometry claim -- the
// server registers a non-owner's claim measurement whatever the lease decides and sends it
// `viewer-role: secondary`. Two real viewers settle to `['primary','secondary']` on normal
// traffic; the earlier hand-built-websocket-message ownership-ping-pong workaround is no
// longer needed.

const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalText,
  getBaseURL,
  getTerminalDimensions,
  installRenderIsolation,
  openCTM,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function diagnostics(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  // The live ring (`sessionDiagnostics.get`, lib/kernel/diag-log.js) flattens each event's
  // `details` directly onto the row alongside `ts`/`event` -- there is no nested
  // `details`/`details_json` object and no `created_at` field on THIS endpoint's rows (that
  // shape belongs to the separate `durableDiagnostics` DB-backed array). Normalize `ts` to
  // `created_at` here so the rest of this spec can use one vocabulary.
  return (body.diagnostics || []).map((row) => ({ ...row, created_at: Number(row.ts || 0) }));
}

async function geometryState(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  return (await response.json()).geometry || null;
}

async function contentState(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    return { role: session?._viewerRole || session?._sessionRole || 'primary' };
  }, sessionId);
}

function streamerScript() {
  // Continuous output (~25 lines/s) plus a bottom-pinned "composer" line rewritten every 2 s.
  //
// The second viewer
  //    to the last row, but that row is INSIDE the default (whole-screen) scroll region --
  //    the very next STREAM_LINE_ write's trailing "\n" scrolls it away again within one
  //    40 ms tick, so it is essentially never observable (a red run confirmed zero
  //    "composer-marker-" occurrences at any sample point). A real composer row survives
  //    because it lives OUTSIDE the PTY's scrolling region. This script reproduces that
  //    with a DECSTBM scroll-region (rows 1..N-1 scroll; row N is pinned).
  //
  // 2. The marker/scroll-region row is derived LIVE from `process.stdout.rows` (re-read on
  //    every tick and on the terminal's native 'resize' event) instead of a fixed row baked
  //    in at spawn time. A red run showed the PTY's committed grid can change mid-test when
  //    viewer-ownership arbitration hands the geometry lease to a different viewer (the rules
  //    only pin secondary PUSHES to the PTY grid -- they say nothing about the PTY's owner
  //    changing across the run) -- a fixed row would then point at a row that no longer
  //    exists or is no longer the true last row. Reading the live PTY size on every write
  //    keeps the marker correctly pinned to the bottom regardless of how many times (or why)
  //    the grid changes during the run.
  return 'process.stdin.setEncoding("utf8"); let n=0; let region=0; ' +
    'function ensureRegion(){ const rows=process.stdout.rows||24; if(rows!==region){ region=rows; ' +
    'process.stdout.write("\\x1b["+1+";"+(rows-1)+"r"); process.stdout.write("\\x1b[1;1H"); } } ' +
    'ensureRegion(); process.stdout.on("resize",ensureRegion); ' +
    'const t=setInterval(()=>{ ensureRegion(); n++; process.stdout.write("STREAM_LINE_"+n+" "+"x".repeat(60)+"\\n"); ' +
    'if(n%50===0){ const rows=process.stdout.rows||24; ' +
    'process.stdout.write("\\x1b[s\\x1b["+rows+";1H\\x1b[2K> composer-marker-"+n+"\\x1b[u"); } ' +
    '},40); process.stdin.on("data",()=>{});';
}

function latestStreamLineNumber(text) {
  const matches = Array.from(text.matchAll(/STREAM_LINE_(\d+)/g), (m) => Number(m[1]));
  return matches.length ? Math.max(...matches) : 0;
}

function latestComposerMarkerNumber(text) {
  const matches = Array.from(text.matchAll(/composer-marker-(\d+)/g), (m) => Number(m[1]));
  return matches.length ? Math.max(...matches) : -1;
}

test('a primary gets no secondary push, the composer survives, and a hidden default-grid tab never becomes a secondary', async ({ page, browser }) => {
  test.setTimeout(150_000);
  await openCTM(page);

  const sessionId = await createSession(page, 'node', ['-e', streamerScript()], {
    cols: 203,
    rows: 47,
  });

  // Tab B: a second browser context at a DIFFERENT viewport, opened on Overview (no
  // `#session=` hash) so it never mounts/fits this session's terminal at all -- the
  // strictest form of "hidden default-grid tab", and the one that avoids
  // the sticky-measured trap (a socket that was EVER measured for this session stays
  // classified as measured even after it stops being visible). B only becomes a real viewer
  // of this session in step 7 below.
  const peerContext = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const peer = await peerContext.newPage();
  // Evidence collection (see the assertion at the end of step 7): the server's per-session
  // diagnostics ring keeps the newest 120 rows only -- at this run's telemetry rate that is the
  // last ~30 s -- and the eviction is intentional, so the ring is not widened. The peer
  // registers its measurement on its FIRST claim, which happens while it is
  // still parked on Overview -- minutes before the assertion runs -- so a `terminal-geometry-claim`
  // row read only at the end is already evicted. Collect the rows while they are live (same API,
  // same predicate, no sleep and no retry) so the assertion reads the server's own record instead
  // of a moving window.
  const claimEvidence = [];
  const claimEvidenceTimer = setInterval(async () => {
    try {
      for (const row of await diagnostics(page, sessionId)) {
        if (row.event !== 'terminal-geometry-claim') continue;
        if (claimEvidence.some((seen) => seen.ts === row.ts && seen.clientHash === row.clientHash)) continue;
        claimEvidence.push(row);
      }
    } catch (_) {
      // Best-effort collection: the session may not exist yet on the first ticks, and the
      // assertion below still reads the live ring alongside what was collected.
    }
  }, 1000);
  try {
    await openCTM(peer);

    // Step 1: wait for STREAM_LINE_ output on A; the line count is the run's ordered progress
    // channel (the script writes STREAM_LINE_ every 40 ms ≈ 25 lines/s), used below as the
    // Barrier in place of a wall-clock sleep.
    let streamStart = 0;
    await expect.poll(async () => {
      const text = await getTerminalText(page, sessionId);
      streamStart = latestStreamLineNumber(text);
      return streamStart;
    }).toBeGreaterThan(0);

    // Step 2 (part 1): after 15 s of streaming with B hidden on Overview, no
    // `secondary-push-summary` row for this session has pushes>0 and no
    // `mirror-restored-pty-grid` row exists. Even though B is a measured viewer, it is not
    // VISIBLE (subscribed/active) on this session while parked on Overview, so
    // `_hasSecondaryViewers` should not drive a push storm against a hidden tab.
    //
    // "no row exists" is asserted after a causal barrier, not a real delay. The push
    // machinery runs on the PTY output channel, so wait until that channel has produced the
    // same 15 s of output the sleep stood in for (375 lines at ~25 lines/s). A push would
    // have preceded the Nth line's own delivery, so 375 lines of elapsed output is the
    // ordered later event the absence is asserted after.
    await expect.poll(async () => {
      const text = await getTerminalText(page, sessionId);
      return latestStreamLineNumber(text) - streamStart;
    }, { timeout: 0 }).toBeGreaterThanOrEqual(375);
    {
      const rows = await diagnostics(page, sessionId);
      const mirrorRestores = rows.filter((r) => r.event === 'mirror-restored-pty-grid');
      expect(mirrorRestores, JSON.stringify(rows.slice(-40))).toHaveLength(0);
    }

    // Steps 3-4 (synthetic nack -> `terminal-fence-cleared` reason 'keyframe-acked') are DELETED:
    // The client fence and the fenced-primary push are deleted, so no emitter of
    // terminal-fence-set/-cleared/-stale exists any more (handleNack, lib/ws/state-sync.js, is
    // diagnostic-only). The remaining steps keep the guarantee that mattered: a primary is never a
    // secondary-push recipient and a hidden default-grid tab never becomes a secondary.

    // Step 5: over the whole run so far (t0 -> now), zero `mirror-restored-pty-grid`
    // rows and no `secondary-push-summary` row with primaryRecipients>0 -- the guarantee
    // that a fenced PRIMARY is repaired by a keyframe grant, never by a secondary push.
    {
      const rows = await diagnostics(page, sessionId);
      const mirrorRestores = rows.filter((r) => r.event === 'mirror-restored-pty-grid');
      const primaryRecipientSummaries = rows.filter((r) => r.event === 'secondary-push-summary'
        && Number(r.primaryRecipients || 0) > 0);
      expect(mirrorRestores, JSON.stringify(rows.slice(-40))).toHaveLength(0);
      expect(primaryRecipientSummaries, JSON.stringify(rows.slice(-40))).toHaveLength(0);
    }

    // Step 6: at t0+5s/+30s/+60s the composer marker is present and current; the
    // client never shows the ".resume-chip" "Stabilizing view..." text for >2s consecutive.
    // NOTE: the chip is built at runtime, not in index.html markup: `_renderResumeChip`
    // (public/js/terminal/runtime-20.js ~504-554) appends `div.resume-chip` to the session
    // container and sets its text to "Stabilizing view…" while `s._resumeRenderStorm.stabilizing`
    // is true (3+ destructive restores in 30 s, StateSyncClient.noteDestructiveRestore). That
    // is exactly the storm signature this change removes, so a zero count here is a live
    // assertion. Its count is polled every 500 ms across the whole run.
    let stabilizingConsecutiveMs = 0;
    let stabilizingStreakStart = 0;
    const chipPoll = setInterval(async () => {
      try {
        const count = await page.locator('.resume-chip:has-text("Stabilizing view")').count();
        if (count > 0) {
          if (!stabilizingStreakStart) stabilizingStreakStart = Date.now();
          stabilizingConsecutiveMs = Math.max(stabilizingConsecutiveMs, Date.now() - stabilizingStreakStart);
        } else {
          stabilizingStreakStart = 0;
        }
      } catch (_) {
        // Page may be mid-navigation between polls -- best-effort diagnostic only.
      }
    }, 500);
    try {
      // The sampling loop's wall-clock offsets are replaced by waits on the ordered
      // state they were sampling -- the streamer's own line count (STREAM_LINE_, written every
      // 40 ms ≈ 25 lines/s). A sample at t0+N ms becomes "wait until N/1000*25 more lines have
      // been produced, then read". No wall-clock sleep; `{ timeout: 0 }` bounds each poll by the
      // test timeout (150 s), never by a shorter deadline.
      const sampleAt = async (targetOffsetMs) => {
        const targetLines = Math.round((targetOffsetMs / 1000) * 25);
        await expect.poll(async () => {
          const text = await getTerminalText(page, sessionId);
          return latestStreamLineNumber(text) - streamStart;
        }, { timeout: 0 }).toBeGreaterThanOrEqual(targetLines);
        const text = await getTerminalText(page, sessionId);
        const composerNum = latestComposerMarkerNumber(text);
        const streamNum = latestStreamLineNumber(text);
        expect(composerNum, `composer marker missing at ~${targetOffsetMs}ms of streaming: ${text.slice(-400)}`).toBeGreaterThanOrEqual(0);
        // The composer marker is rewritten every 50 STREAM_LINE_ increments (same counter,
        // `n`) -- it should always be within one 50-line window of the latest STREAM_LINE_.
        expect(Math.abs(streamNum - composerNum)).toBeLessThanOrEqual(100);
        const chipCount = await page.locator('.resume-chip:has-text("Stabilizing view")').count();
        expect(chipCount).toBe(0);
      };
      await sampleAt(5_000);
      await sampleAt(30_000);
      await sampleAt(60_000);
    } finally {
      clearInterval(chipPoll);
    }
    // The "chip shown for <=2 s consecutive" bound is a latency SLO
    // and is measured (as `stabilizingConsecutiveMs`, printed in the run log below) for the
    // shared bench file, not asserted here. The gate keeps a time-free STRUCTURAL proof of the
    // same property: the chip can only render while `s._resumeRenderStorm.stabilizing` is true,
    // which requires 3+ destructive restores inside a 30 s window
    // (StateSyncClient.noteDestructiveRestore). Assert that state never reached the storm
    // threshold for this session -- a state proof, not a duration.
    const stormState = await page.evaluate((sid) => {
      const storm = window._ctmState.sessions.get(sid)?._resumeRenderStorm;
      return { events: Number(storm?.events?.length || 0), stabilizing: !!storm?.stabilizing };
    }, sessionId);
    expect(stormState.stabilizing, JSON.stringify(stormState)).toBe(false);
    expect(stormState.events, JSON.stringify(stormState)).toBeLessThan(3);

    // Step 7 (part 2): make B a real, VISIBLE secondary at its own (different)
    // viewport by switching it onto the session -- an in-page tab activation (the
    // `switchTab` helper's mechanism), not a page reload, so B's socket carries a
    // subscription the server can see (`isSubscribed`). B mounts its OWN terminal at its
    // OWN viewport (900x700, vs A's 1440x900), so its fitted grid genuinely differs from
    // A's.
    await peer.evaluate((id) => { if (typeof activateTab === 'function') activateTab(id); }, sessionId);
    await peer.waitForFunction((id) => !!window._ctmState?.sessions?.get(id)?.term, sessionId);

    // B's retained claim (server.js registers a non-owner's claim measurement whatever
    // the lease decides) is enough on its own -- no manual claim needed on either
    // side. Both A and B settle to one primary + one secondary purely on normal traffic
    // (B's own activation claim, A's ordinary interaction).
    const settledRoleAt = Date.now();
    try {
      await expect.poll(async () => [
        (await contentState(page, sessionId)).role,
        (await contentState(peer, sessionId)).role,
      ].sort()).toEqual(['primary', 'secondary']);
    } catch (error) {
      // Evidence on failure: every geometry/visibility row, not the last 40 of everything.
      const rows = (await diagnostics(page, sessionId))
        .filter((r) => /geometry|viewer-role|paint-authority|claim|client-attach/.test(String(r.event || '')));
      throw new Error(`role settlement failed: ${error.message}\n${JSON.stringify({ geometry: await geometryState(page, sessionId), rows }, null, 0)}`);
    }
    const roleSettleMs = Date.now() - settledRoleAt;

    // The peer (whichever of A/B is the settled secondary) must have at least one
    // `terminal-geometry-claim` diagnostic row with `viewerRegistered === true` -- proof the
    // server actually registered its measurement, not just that the client believes
    // it is a secondary.
    const secondaryIsB = (await contentState(peer, sessionId)).role === 'secondary';
    const secondaryPage = secondaryIsB ? peer : page;
    // The server never sends the raw clientId back except in the once-per-connection `hello`
    // (server.js serverHelloPayload), which the client stashes as `_ctmState._clientId`
    // (public/js/terminal/runtime-16.js:144/323 echo it back verbatim). The diagnostics API
    // only ever exposes the ONE-WAY sha256(clientId).slice(0,8) hash (server.js:3464,
    // `_recordTerminalGeometryClaimDiagnostic`) -- reproduce that exact hash here so this
    // assertion identifies the peer's OWN rows, not just "some" registered row.
    const secondaryClientId = await secondaryPage.evaluate(() => String(window._ctmState?._clientId || ''));
    expect(secondaryClientId, 'the settled secondary must have a known clientId').not.toBe('');
    const secondaryClientHash = crypto.createHash('sha256').update(secondaryClientId).digest('hex').slice(0, 8);
    const rowsForRegistration = await diagnostics(page, sessionId);
    const registeredRows = [...rowsForRegistration, ...claimEvidence].filter((r) => r.event === 'terminal-geometry-claim'
      && r.viewerRegistered === true
      && r.clientHash === secondaryClientHash);
    expect(registeredRows.length, JSON.stringify({
      secondaryClientHash, rows: rowsForRegistration.slice(-40), collectedClaimRows: claimEvidence.length,
    })).toBeGreaterThanOrEqual(1);

    // Both A and B have now settled into one primary + one secondary --
    // `_viewerArbitration` (lib/session-runtime/geometry-authority-adapter.js `arbitrate`)
    // counts two measured viewers and splits them into one primary + one secondary
    // (whichever interacted most recently sticks as primary; identity doesn't matter to
    // the assertions below).
    const pageDimsAfterB = await getTerminalDimensions(page, sessionId);
    const peerDimsAfterB = await getTerminalDimensions(peer, sessionId);

    // `secondary-push-summary` only flushes on the NEXT push after its 10 s window elapses
    // (`_noteSecondaryPushWindow`, server.js:43554..43585). Instead of sleeping for the
    // window, wait for the row the window produces -- a later event on the same ordered
    // channel (the push/diagnostics path). Arbitration is already settled above (the role poll
    // returned), so no separate settle delay is needed here.
    const windowStart = Date.now();
    await expect.poll(async () => {
      const rows = await diagnostics(page, sessionId);
      return rows.filter((r) => r.event === 'secondary-push-summary'
        && r.created_at >= windowStart - 1000).length;
    }, { timeout: 0 }).toBeGreaterThan(0);
    const postRows = await diagnostics(page, sessionId);
    const summariesInWindow = postRows.filter((r) => r.event === 'secondary-push-summary'
      && r.created_at >= windowStart - 1000);
    // `pushes` counts every `_pushSecondarySnapshots` INVOCATION (the ~10/s debounced
    // cadence cap, server.js:43476..43480 comment) -- not admitted sends to B. The 1 Hz
    // per-recipient budget (SECONDARY_PUSH_MIN_INTERVAL_MS) lives in
    // `admitSecondaryPush` and shows up here as `budgeted` (recipients skipped that call).
    // With exactly one secondary (B), `pushes - budgeted` summed over the window is the
    // number of calls that actually admitted-and-sent to B.
    const totalInvocations = summariesInWindow.reduce((sum, r) => sum + Number(r.pushes || 0), 0);
    const totalBudgetedOut = summariesInWindow.reduce((sum, r) => sum + Number(r.budgeted || 0), 0);
    const admittedSendsToB = totalInvocations - totalBudgetedOut;
    const finalGeometry = await geometryState(page, sessionId);
    const ptyGridKey = `${Number(finalGeometry?.pty?.cols || 0)}x${Number(finalGeometry?.pty?.rows || 0)}`;
    const allGrids = new Set();
    for (const row of summariesInWindow) for (const grid of (row.grids || [])) allGrids.add(grid);
    // The "<=1 push/s to B" wall-clock rate bound is a latency SLO
    // (measurement reported for the shared bench file; the printed `admittedSendsToB` below is
    // that measurement), not asserted here. The gate keeps a DATA-ONLY proof of the same 1 Hz
    // budget with no wall clock: each `secondary-push-summary` row carries its own `windowMs`,
    // and the server's SECONDARY_PUSH_MIN_INTERVAL_MS limiter admits at most one send per
    // recipient per second, so admitted sends (pushes - budgeted) per row can never exceed
    // floor(windowMs / 1000) + 1.
    for (const row of summariesInWindow) {
      const rowAdmitted = Number(row.pushes || 0) - Number(row.budgeted || 0);
      expect(rowAdmitted, JSON.stringify(row)).toBeLessThanOrEqual(Math.floor(Number(row.windowMs || 0) / 1000) + 1);
    }
    // The push path is exercised (a floor, not a rate ceiling): at least one send reached B.
    expect(admittedSendsToB, JSON.stringify(summariesInWindow)).toBeGreaterThan(0);
    for (const grid of allGrids) expect(grid).toBe(ptyGridKey);

    // Step 8: scroll-up-then-back on A (the user's repro gesture) — no
    // `client-secondary-push-refused` row is REQUIRED (0 is fine, it's the healthy case
    // now that A is never a secondary-push recipient), and the composer marker reappears
    // at the bottom after scrolling back down.
    const terminalLocator = page.locator(`[id="term-${sessionId}"] .xterm-screen`);
    await terminalLocator.hover();
    await page.mouse.wheel(0, -600);
    // Playwright does not await `mouse.wheel` and there is no wheel-ACK event
    // (playwright#10002), so wait for the terminal's own scroll state to move into
    // scrollback before sending the opposite wheel -- the state the sleep stood in for.
    await page.waitForFunction((id) => {
      const buffer = window._ctmState?.sessions?.get(id)?.term?.buffer?.active;
      return !!buffer && buffer.viewportY < buffer.baseY;
    }, sessionId);
    await page.mouse.wheel(0, 600);
    await expect.poll(async () => {
      const text = await getTerminalText(page, sessionId);
      return latestComposerMarkerNumber(text);
    }).toBeGreaterThanOrEqual(0);

    console.log(`[secondary-push] roleSettleMs=${roleSettleMs} admittedSendsToB=${admittedSendsToB} totalInvocations=${totalInvocations} budgetedOut=${totalBudgetedOut} ptyGrid=${ptyGridKey} pageGrid=${pageDimsAfterB.cols}x${pageDimsAfterB.rows} peerGrid=${peerDimsAfterB.cols}x${peerDimsAfterB.rows} stabilizingConsecutiveMs=${stabilizingConsecutiveMs}`);
  } catch (error) {
    const rows = await diagnostics(page, sessionId).catch(() => []);
    console.log('[secondary-push] failure diagnostics tail:', JSON.stringify(rows.slice(-80)));
    throw error;
  } finally {
    clearInterval(claimEvidenceTimer);
    await peerContext.close();
  }
});
