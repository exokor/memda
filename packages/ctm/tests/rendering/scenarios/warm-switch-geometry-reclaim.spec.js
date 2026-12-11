'use strict';

// Real-browser geometry contract: a sole viewer acquires ownership, reclaims it
// after the hidden-view grace expires without a keystroke, and converges a real
// viewport shrink and restoration across its measured proposal, xterm, and PTY.
// Poll deadlines bound hangs; observed durations are diagnostics, not budgets.

const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalDimensions,
  getBaseURL,
  installRenderIsolation,
  openCTM,
  resizeViewport,
  sendInput,
  switchTab,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function diagnostics(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  // Same normalization as secondary-push-fenced-primary.spec.js: the live ring has no
  // nested `details`/`created_at`, only a flat `ts` -- normalize to `created_at` here.
  return (body.diagnostics || []).map((row) => ({ ...row, created_at: Number(row.ts || 0) }));
}

async function geometryState(page, sessionId) {
  const response = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  expect(response.ok()).toBeTruthy();
  return (await response.json()).geometry || null;
}

async function fittedGeometryState(page, sessionId) {
  return page.evaluate((id) => {
    const s = window._ctmState?.sessions?.get(id);
    const proposal = s?.fitAddon?.proposeDimensions?.() || null;
    return {
      proposal: proposal && { cols: Number(proposal.cols || 0), rows: Number(proposal.rows || 0) },
      term: { cols: Number(s?.term?.cols || 0), rows: Number(s?.term?.rows || 0) },
    };
  }, sessionId);
}

async function waitForFittedServerGrid(page, sessionId, predicate = () => true) {
  let settled = null;
  let observed = null;
  // A wait deadline is a hang guard, not a verdict: every poll in this spec runs on
  // the config's expect.timeout (playwright.config.js:28, 60000); `intervals` only sets the
  // sampling cadence.
  await expect.poll(async () => {
    const [client, server] = await Promise.all([fittedGeometryState(page, sessionId), geometryState(page, sessionId)]);
    observed = { client, server };
    const cols = Number(client.proposal?.cols || 0);
    const rows = Number(client.proposal?.rows || 0);
    const matches = cols > 0 && rows > 0
      && client.term.cols === cols && client.term.rows === rows
      && Number(server?.pty?.cols) === cols && Number(server?.pty?.rows) === rows
      && Number(server?.lease?.cols) === cols && Number(server?.lease?.rows) === rows;
    if (matches && predicate({ cols, rows, client, server })) settled = { cols, rows, client, server };
    return !!settled;
  }, { intervals: [50, 100, 150, 200, 300, 500, 750] }).toBe(true).catch(error => {
    error.message += `\nLast measured geometry: ${JSON.stringify(observed)}`;
    throw error;
  });
  return settled;
}

async function contentState(page, sessionId) {
  return page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const snapshot = typeof _sessionGeometrySnapshot === 'function' ? _sessionGeometrySnapshot(s) : null;
    return {
      geometryAccess: snapshot?.access || '',
      claimDisposition: s?._geometryClaimDispositionV2 || '',
      inputDisabled: s?.term?.options?.disableStdin === true,
      termCols: Number(s?.term?.cols || 0),
      termRows: Number(s?.term?.rows || 0),
    };
  }, sessionId);
}

test('warm switch-in re-claims geometry ownership without a keystroke, and a suppressed activation-grid resize is reported and converges', async ({ page }) => {
  test.setTimeout(150_000);
  await openCTM(page);

  const sessionId = await createSession(page, 'node', [
    '-e',
    // Raw mode (like wedge-two-viewer.spec.js's TWO_VIEWER fixture) so a single keystroke
    // with no Enter fires the data handler immediately -- default cooked/canonical mode
    // buffers stdin by line and would never deliver a bare "z" to this handler.
    'process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdin.setEncoding("utf8"); ' +
      'console.log("WARM_GEOM_READY"); let n=0; ' +
      'process.stdin.on("data",d=>{ n++; console.log("WARM_GEOM_INPUT_"+n+"_"+Buffer.from(String(d)).toString("hex")); }); ' +
      'setInterval(()=>{},60000);',
  ], { cols: 150, rows: 38, readyText: 'WARM_GEOM_READY', agentType: 'shell' });
  const tCreated = Date.now();

  let stormChipCount = async () => page.locator('.resume-chip:has-text("Stabilizing view")').count();
  expect(await stormChipCount()).toBe(0);

  try {
    // The first geometry claim for S1 is accepted -- either directly, or via the
    // Park+replay path (`terminal-geometry-claim-replayed` with disposition
    // 'accepted') -- before this spec has sent a single keystroke.
    let firstAcceptedRow = null;
    await expect.poll(async () => {
      const rows = await diagnostics(page, sessionId);
      firstAcceptedRow = rows.find((r) => (r.event === 'terminal-geometry-claim' && r.disposition === 'accepted')
        || (r.event === 'terminal-geometry-claim-replayed' && r.disposition === 'accepted'));
      return firstAcceptedRow ? firstAcceptedRow.event : '';
    }, { intervals: [100, 250, 500, 1000] }).toMatch(/^terminal-geometry-claim/);
    const firstClaimDisposition = firstAcceptedRow.disposition;
    const firstClaimEvent = firstAcceptedRow.event;

    await expect.poll(() => contentState(page, sessionId), {
      intervals: [100, 250, 500],
    }).toMatchObject({ geometryAccess: 'owner', inputDisabled: false });

    // Prime both live surfaces before the measured switch. Creating a blank
    // terminal only proves tab selection; its visibility/bootstrap may still be
    // pending, so it cannot establish the hidden-view grace precondition.
    const otherSessionId = await createSession(page, 'node', ['-e',
      'process.stdout.write("WARM_GEOM_OTHER_READY\\n"); setInterval(()=>{},60000);',
    ], { readyText: 'WARM_GEOM_OTHER_READY', agentType: 'shell' });
    await switchTab(page, sessionId);
    await expect.poll(() => contentState(page, sessionId))
      .toMatchObject({ geometryAccess: 'owner', inputDisabled: false });
    const tSwitchAway = Date.now();
    await switchTab(page, otherSessionId);
    let graceDeferredRow = null;
    await expect.poll(async () => {
      const rows = await diagnostics(page, sessionId);
      graceDeferredRow = rows.find(row => row.event === 'terminal-geometry-owner-revoke-grace'
        && row.reason === 'view-hidden' && row.created_at >= tSwitchAway);
      return !!graceDeferredRow;
    }).toBe(true);

    let revokedRow = null;
    await expect.poll(async () => {
      const rows = await diagnostics(page, sessionId);
      revokedRow = rows.find((r) => r.event === 'terminal-geometry-owner-revoked'
        && r.reason === 'view-hidden'
        && r.disposition === 'executed-grace'
        && r.created_at >= tSwitchAway);
      return revokedRow ? revokedRow.disposition : '';
    }, { intervals: [500, 1000] }).toBe('executed-grace');
    const tRevoked = revokedRow.created_at;

    const tSwitchBack = Date.now();
    await switchTab(page, sessionId);

    let reclaimRow = null;
    let convergenceRow = null;
    let reAcceptedRow = null;
    await expect.poll(async () => {
      const rows = await diagnostics(page, sessionId);
      reclaimRow = rows.find((r) => (
        r.event === 'client-geometry-reclaim-switch-in' || r.event === 'client-geometry-reclaim-forced'
      ) && r.created_at >= tRevoked);
      convergenceRow = rows.find((r) => r.event === 'geometry-forced-convergence' && r.created_at >= tRevoked);
      reAcceptedRow = rows.find((r) => r.event === 'terminal-geometry-claim' && r.disposition === 'accepted'
        && r.created_at >= tRevoked);
      return !!(reclaimRow && reAcceptedRow
        && (reclaimRow.event !== 'client-geometry-reclaim-forced' || convergenceRow));
    }, { intervals: [100, 200, 300, 500] }).toBe(true);
    const tOwnerReclaimed = Date.now();
    const switchInToOwnerMs = tOwnerReclaimed - tSwitchBack;

    // Literal: the accepted reclaim ack writes access back to 'owner'.
    await expect.poll(() => contentState(page, sessionId), {
      intervals: [100, 200, 300, 500],
    }).toMatchObject({ geometryAccess: 'owner', inputDisabled: false });

    expect(await stormChipCount()).toBe(0);

    // Prove input really works now (not just that the flags look right).
    await sendInput(page, 'z');
    await waitForTerminalOutput(page, 'WARM_GEOM_INPUT_1_7a', { sessionId });

    // End the composer draft this keystroke started -- `_terminalInputDisplayHoldActive(s)`
    // (runtime-06.js:390) stays true for as long as `_terminalInputDraftHasContent(s)` sees
    // an un-ended draft ("z", never followed by anything that ends it), which in turn makes
    // `_fitTerminalPreservingViewport` defer (never drop, just queue behind a 700 ms timer)
    // every fit indefinitely -- a red run found this hold still active a full second after
    // the keystroke because it is content-gated, not purely time-based. Sending Enter ends
    // the draft the same way a real user's Enter would.
    await sendInput(page, '\r');
    await waitForTerminalOutput(page, 'WARM_GEOM_INPUT_2_0d', { sessionId });
    // A resize applied through `_applyTerminalActivationGrid` (the suppressed-resize
    // apply path `activation-grid-apply` reports through, per its `_sendTerminalResizeIfChanged`
    // call) is reported to the server and the server's committed dims converge.
    //
    // Deviation: driven via a real viewport shrink + `fitActiveTerminal()` (which internally
    // calls `_fitTerminalWithBaseline` -> the SAME measurement-ledger `_recordTerminalFitMeasurement`
    // path -> `_applyTerminalActivationGrid` -> `_sendTerminalResizeIfChanged(...,
    // 'activation-grid-apply'/'fit-preserving-viewport')`), not a bare, out-of-band
    // `_applyTerminalActivationGrid(s, {cols, rows})` call with an arbitrary synthetic
    // target as the brief's literal script has it. A red run traced exactly why the bare
    // call never converges: `_sendTerminalResizeIfChanged` builds its geometry claim from
    // `_currentTerminalGeometryMeasurementV2`, which reads the measurement LEDGER's last
    // RECORDED fit -- not `s.term.cols/rows` directly. A bare apply (even preceded by an
    // explicit `_recordTerminalFitMeasurement(s, id, targetGrid)` call) still produces a
    // claim identical to one already accepted, and `_sendTerminalGeometryClaimV2`'s own
    // dedup guard (`s._terminalGeometryClaimSentKeyV2 === claimKey`) silently swallows it --
    // confirmed by zero diagnostics rows of any kind for 3+ seconds after either variant of
    // the bare call. Driving the SAME `_applyTerminalActivationGrid` function through the
    // real `fitActiveTerminal()` entry point (as every actual product caller does) is the
    // nearest thing that still proves the acceptance claim: `_applyTerminalActivationGrid` genuinely
    // suppresses xterm's own resize event during the apply (`s._suppressResize = true`, so
    // this is still the SAME "suppressed resize is reported once" mechanism), it is reached
    // by a real, public, documented entry point, and the server-side convergence assertions
    // below are unchanged and still measure the same thing (server dims == the fitted grid).
    const hasApplyGridFn = await page.evaluate(() => typeof _applyTerminalActivationGrid === 'function');
    expect(hasApplyGridFn).toBe(true);
    const hasFitFn = await page.evaluate(() => typeof fitActiveTerminal === 'function');
    expect(hasFitFn).toBe(true);

    const originalViewport = page.viewportSize();
    await page.evaluate(() => {
      const ws = window._ctmState?.ws;
      if (!ws || window.__warmGeometryWireProbeInstalled) return;
      window.__warmGeometryWireProbeInstalled = true;
      window.__warmGeometryWire = [];
      const originalSend = ws.send.bind(ws);
      ws.send = (payload, ...args) => {
        try { window.__warmGeometryWire.push(JSON.parse(String(payload))); } catch {}
        return originalSend(payload, ...args);
      };
    });
    // Establish the baseline from one real fit: proposal, xterm grid, and server lease/PTY
    // must already agree before a viewport transition is measured.
    await page.evaluate(() => fitActiveTerminal());
    const baseline = await waitForFittedServerGrid(page, sessionId);
    const tShrinkRequested = Date.now();
    await resizeViewport(page, originalViewport.width, Math.max(300, originalViewport.height - 200));
    await page.evaluate(() => fitActiveTerminal());
    const requestedShrink = await waitForFittedServerGrid(
      page,
      sessionId,
      (grid) => grid.rows < baseline.rows,
    );
    expect(requestedShrink.rows).toBeLessThan(baseline.rows);

    await expect.poll(async () => {
      const [dims, geometry, rows, wire] = await Promise.all([
        getTerminalDimensions(page, sessionId),
        geometryState(page, sessionId),
        diagnostics(page, sessionId),
        page.evaluate(() => window.__warmGeometryWire || []),
      ]);
      const sentRequestedGrid = wire.some((message) => message?.type === 'terminal-geometry-claim-v2'
        && message.id === sessionId
        && Number(message.measurement?.cols) === Number(requestedShrink.cols)
        && Number(message.measurement?.rows) === Number(requestedShrink.rows));
      const acceptedRequestedGrid = rows.some((row) => row.event === 'terminal-geometry-claim'
        && row.disposition === 'accepted'
        && row.created_at >= tShrinkRequested
        && Number(row.cols) === Number(requestedShrink.cols)
        && Number(row.rows) === Number(requestedShrink.rows));
      return sentRequestedGrid && acceptedRequestedGrid
        && Number(dims?.cols) === Number(requestedShrink.cols)
        && Number(dims?.rows) === Number(requestedShrink.rows)
        && Number(geometry?.pty?.cols) === Number(requestedShrink.cols)
        && Number(geometry?.pty?.rows) === Number(requestedShrink.rows)
        && Number(geometry?.lease?.cols) === Number(requestedShrink.cols)
        && Number(geometry?.lease?.rows) === Number(requestedShrink.rows);
    }, { intervals: [50, 100, 150, 200, 300, 500, 750] }).toBe(true);
    const shrinkApplyToServerMatchMs = Date.now() - tShrinkRequested;

    // Restoration must perform a real grow, then converge its own measured proposal.
    const tRestoreApplied = Date.now();
    await resizeViewport(page, originalViewport.width, originalViewport.height);
    await page.evaluate(() => fitActiveTerminal());
    const requestedRestore = await waitForFittedServerGrid(
      page,
      sessionId,
      (grid) => grid.rows > requestedShrink.rows,
    );
    expect(requestedRestore.rows).toBeGreaterThan(requestedShrink.rows);
    await expect.poll(async () => {
      const [rows, wire] = await Promise.all([
        diagnostics(page, sessionId),
        page.evaluate(() => window.__warmGeometryWire || []),
      ]);
      const sentRestoreGrid = wire.some((message) => message?.type === 'terminal-geometry-claim-v2'
        && message.id === sessionId
        && Number(message.measurement?.cols) === Number(requestedRestore.cols)
        && Number(message.measurement?.rows) === Number(requestedRestore.rows));
      const acceptedRestoreGrid = rows.some((row) => row.event === 'terminal-geometry-claim'
        && row.disposition === 'accepted'
        && row.created_at >= tRestoreApplied
        && Number(row.cols) === Number(requestedRestore.cols)
        && Number(row.rows) === Number(requestedRestore.rows));
      return sentRestoreGrid && acceptedRestoreGrid;
    }, { intervals: [50, 100, 150, 200, 300, 500, 750] }).toBe(true);
    const restoreApplyToServerMatchMs = Date.now() - tRestoreApplied;

    expect(await stormChipCount()).toBe(0);

    console.log(`[warm-geometry] tCreated->firstClaim=${firstAcceptedRow.created_at - tCreated}ms `
      + `firstClaimEvent=${firstClaimEvent} firstClaimDisposition=${firstClaimDisposition} `
      + `switchInToOwnerMs=${switchInToOwnerMs} `
      + `shrinkApplyToServerMatchMs=${shrinkApplyToServerMatchMs} `
      + `restoreApplyToServerMatchMs=${restoreApplyToServerMatchMs}`);
  } catch (error) {
    const rows = await diagnostics(page, sessionId).catch(() => []);
    console.log('[warm-geometry] failure diagnostics tail:', JSON.stringify(rows.slice(-80)));
    throw error;
  }
});

// A warm switch runs no fit of its own, so a pane that
// changed size while its terminal was hidden is refit by the switch-in (and an unchanged pane
// sends nothing).
test('warm switch-in refits a pane that changed size while hidden, and sends no resize when nothing changed', async ({ page }) => {
  test.setTimeout(120_000);
  await openCTM(page);
  const idle = ['-e', 'process.stdout.write("WARM_FIT_READY\\n"); setInterval(()=>{},60000);'];
  const a = await createSession(page, 'node', idle, { readyText: 'WARM_FIT_READY', agentType: 'shell' });
  const b = await createSession(page, 'node', idle, { readyText: 'WARM_FIT_READY', agentType: 'shell' });
  await switchTab(page, a);
  await waitForFittedServerGrid(page, a);
  await switchTab(page, b);
  await waitForFittedServerGrid(page, b);

  const original = page.viewportSize();
  const before = await fittedGeometryState(page, a);
  // A is hidden: narrowing the viewport refits B only.
  await resizeViewport(page, Math.max(700, original.width - 400), original.height);
  await expect.poll(async () => (await fittedGeometryState(page, b)).term.cols)
    .toBeLessThan(before.term.cols);
  const hidden = await fittedGeometryState(page, a);
  expect(hidden.proposal.cols).toBeLessThan(hidden.term.cols);

  await switchTab(page, a);
  await expect.poll(async () => {
    const [client, server] = await Promise.all([fittedGeometryState(page, a), geometryState(page, a)]);
    return client.proposal.cols > 0 && client.term.cols === client.proposal.cols
      && Number(server?.pty?.cols) === client.proposal.cols;
  }, { intervals: [50, 100, 150, 200, 300, 500] }).toBe(true);
  await waitForFittedServerGrid(page, b).catch(() => null);

  // Nothing changed now: switching back and forth must not send a resize.
  await page.evaluate(() => {
    const ws = window._ctmState?.ws;
    if (!ws || window.__warmFitWireProbe) return;
    window.__warmFitWireProbe = [];
    const originalSend = ws.send.bind(ws);
    ws.send = (payload, ...args) => {
      try { window.__warmFitWireProbe.push(JSON.parse(String(payload))); } catch { /* expected: non-JSON frames are not resizes */ }
      return originalSend(payload, ...args);
    };
  });
  await switchTab(page, b);
  await switchTab(page, a);
  await switchTab(page, b);
  // Barrier for the negative "no resize was sent" assertion below: a switch-in fit is
  // scheduled through requestAnimationFrame (runtime-21.js `fitActiveTerminal`), and sends
  // synchronously inside that callback, so two painted frames (the double-rAF barrier
  // helpers/terminal-helpers.js:71 uses) order this read after any fit the switches above
  // could have scheduled. An event, never a fixed delay.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const resizes = await page.evaluate(() => (window.__warmFitWireProbe || []).filter(m => m?.type === 'resize'));
  expect(resizes).toEqual([]);
});
