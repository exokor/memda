'use strict';

const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalText,
  installRenderIsolation,
  openCTM,
  sendInput,
  terminalActivationState,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The curated lane runs this file after resume-narration.spec.js, whose tests restart the
// shared dev server with a deferred/in-process-PTY environment (CTM_AUTO_RESUME_DEFERRED=0,
// CTM_SESSION_HOST_PROCESS=0, CTM_SESSION_HOST_POOL=0) and leave it that way. This spec's
// contract is about the live wheel path on an ordinary server, so it restarts the server
// with the render lane's default environment first (without this, the
// session wedged in the inherited environment and never printed READY).
const { restartServer } = require('../helpers/dev-server');
test.beforeAll(async () => {
  await restartServer({ abrupt: false });
});

// Xterm's own ScrollableElement (VS Code ScrollableElement) owns the wheel in
// the normal buffer with scrollback -- CTM's handler no longer preventDefaults it or
// calls term.scrollLines. Real wheel events are the only way to exercise the native
// path (a synthetic WheelEvent dispatched via page.evaluate does not scroll xterm --
// browsers only scroll on trusted events). See scroll-sanctity.spec.js for the
// identical scrollbar-visibility override this needs.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

// Both providers hand off through the SAME wheel-routing code path (terminalWheelRoute
// treats codex/claude identically once baseY>0 -- see state-sync-client.js). This repo's
// rendering harness does not offer a separate "claude-like" session fixture distinct
// from setting agentType/meta client-side (grep for agentType: 'claude' across
// tests/rendering/scenarios/*.spec.js -- every spec that exercises claude-specific
// behavior does the same client-side agentType/meta stamp on a plain node session used
// here for codex), so this spec is parametrized over that one stamping mechanism for both
// agent kinds rather than two structurally different fixtures.
const AGENT_KINDS = ['codex', 'claude'];

async function markAgentKind(page, sessionId, agentKind) {
  await page.evaluate(({ id, kind }) => {
    const s = window._ctmState.sessions.get(id);
    s.agentType = kind;
    s.meta = { ...(s.meta || {}), agentType: kind };
  }, { id: sessionId, kind: agentKind });
}

for (const agentKind of AGENT_KINDS) {
  test(`(${agentKind}): one native wheel-up moves the viewport a few rows with no history or recovery traffic`, async ({ page }) => {
    await openCTM(page);
    const sessionId = await createSession(page, 'node', [
      '-e',
      'console.log("READY");setInterval(() => {}, 60000);',
    ], { readyText: 'READY' });
    await markAgentKind(page, sessionId, agentKind);
    // Write scrollback directly into the client xterm buffer -- a pre-attach process
    // burst is delivered to a fresh client as a bootstrap snapshot of the current
    // screen only (not discrete scrollback-growing writes), so baseY never moves off
    // 0 that way (see scroll-sanctity.spec.js's identical note; terminal-history-v3-
    // lifecycle.spec.js's native-tail scenario uses this same direct-write pattern).
    await page.evaluate((id) => new Promise((resolve) => {
      const s = window._ctmState.sessions.get(id);
      s.term.write('row\r\n'.repeat(160), resolve);
    }), sessionId);
    await expect.poll(() => page.evaluate((id) => (
      Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
    ), sessionId), { timeout: 0 }).toBeGreaterThan(100);

    await page.evaluate((id) => window._ctmState.sessions.get(id).term.scrollToBottom(), sessionId);
    await page.waitForFunction((id) => { const s = window._ctmState.sessions.get(id); return !!s?.term && s._terminalBootstrapPending !== true && !s._terminalGeometryClaimAwaitingV2 && !s._terminalGeometryClaimQueuedV2; }, sessionId, { timeout: 0 });

    let historyWindowRequests = 0;
    await page.route('**/history-window*', async (route) => {
      historyWindowRequests += 1;
      await route.continue();
    });

    const term = page.locator('.term-container.active .xterm-screen');
    const box = await term.boundingBox();
    await page.mouse.move(box.x + 30, box.y + 30);
    const hoverPrefetchInFlight = await page.evaluate((id) => (
      window.TerminalHistoryViewport?.get(id)?._continuousPrefetchInFlight === true
    ), sessionId);
    expect(hoverPrefetchInFlight).toBe(false);
    expect(historyWindowRequests).toBe(0);

    const readState = () => page.evaluate((id) => {
      const t = window._ctmState.sessions.get(id).term;
      const cellHeight = t._core?._renderService?.dimensions?.css?.cell?.height || 0;
      return {
        viewportY: t.buffer.active.viewportY,
        baseY: t.buffer.active.baseY,
        cellHeight,
        cols: t.cols,
        rows: t.rows,
      };
    }, sessionId);
    const before = await readState();
    expect(before.viewportY).toBe(before.baseY); // parked at the follow tail

    // Wrap WebSocket.prototype.send and reset the counter immediately before the
    // wheel, so only traffic the wheel itself provokes is counted. Retain each
    // complete parsed protocol frame the wheel-routing path could produce (PTY
    // input, a scroll/history-window equivalent, bootstrap or recovery) -- not the unconditional
    // `client-diag`/`terminal-tail-readiness` scroll-interaction telemetry beacon
    // every wheel event already fires today regardless of routing (pre-existing,
    // orthogonal to the native-vs-forward routing decision).
    await page.evaluate(() => {
      const proto = WebSocket.prototype;
      if (!proto.__wp1Wrapped) {
        const orig = proto.send;
        proto.send = function wrappedSend(...args) {
          let frame = null;
          try { frame = JSON.parse(args[0]); } catch { /* expected: non-JSON frames are not protocol traffic */ }
          const type = frame?.type;
          // A delayed paint receipt and heartbeat ping are independent of the wheel.
          if (frame && type !== 'client-diag' && type !== 'frame-receipt' && type !== 'ping') {
            window.__wsSendCount += 1;
            window.__wsSendLog = window.__wsSendLog || [];
            window.__wsSendLog.push(frame);
          }
          return orig.apply(this, args);
        };
        proto.__wp1Wrapped = true;
      }
      window.__wsSendCount = 0;
      window.__wsSendLog = [];
    });

    await page.mouse.wheel(0, -120);
    // Real native scrolling is not synchronous with the wheel event dispatch --
    // give xterm's ScrollableElement a frame to apply it.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await expect.poll(async () => (await readState()).viewportY, { timeout: 0 })
      .toBeLessThan(before.viewportY);
    const after = await readState();

    const rowsMoved = before.viewportY - after.viewportY;
    // Cell ~18px -> ~6-7 rows for a -120 wheel; tolerate real font-metric
    // variance across environments by deriving the expected band from the actually
    // measured cell height rather than hardcoding 18px.
    const cellHeight = after.cellHeight || before.cellHeight || 18;
    const expected = 120 / cellHeight;
    expect(rowsMoved).toBeGreaterThanOrEqual(Math.max(1, Math.floor(expected * 0.5)));
    expect(rowsMoved).toBeLessThanOrEqual(Math.ceil(expected * 1.5) + 1);

    expect(await page.locator('[class*="ctm-history-"]').count()).toBe(0);
    const outboundFrames = await page.evaluate(() => window.__wsSendLog);
    const permittedGeometryIntents = new Set(['activation', 'reconcile']);
    const unexpectedOutboundFrames = outboundFrames.filter((frame) => {
      if (frame.type === 'authority-verdict-ack') return frame.id !== sessionId;
      return frame.type !== 'terminal-geometry-claim-v2'
        || frame.id !== sessionId
        || !permittedGeometryIntents.has(frame.intent)
        || frame.measurement?.cols !== before.cols
        || frame.measurement?.rows !== before.rows;
    });
    // A delayed authority-verdict acknowledgement can coincide with the trusted
    // wheel. A geometry-lease reclaim is also harmless only when it reaffirms the
    // exact grid that existed before the wheel; it must never refit or recover it.
    expect(unexpectedOutboundFrames, JSON.stringify(outboundFrames)).toEqual([]);
    expect(after.cols).toBe(before.cols);
    expect(after.rows).toBe(before.rows);
    expect(historyWindowRequests).toBe(0);
  });
}

// (meta): a decaying-delta wheel burst interleaved with streamed output must never
// let the viewport creep back down (monotone non-increasing until it hits 0), must
// never open a history element, and must never put an `input` message on the wire --
// i.e. the whole burst stays entirely inside xterm's own native scroll, never
// round-tripping through CTM's wheel handler's local/forward paths. Run 3 times.
const DECAYING_DELTAS = [
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
  120, 96, 77, 62, 50, 40, 32, 26, 21, 17, 14, 11, 9, 7, 6, 5, 4, 3, 2, 1,
];
// The list above must be exactly 200 entries (10 repeats of the 20-value decay).
if (DECAYING_DELTAS.length !== 200) throw new Error('DECAYING_DELTAS must have 200 entries');

for (let run = 1; run <= 3; run += 1) {
  test(`(meta, run ${run}/3): 200-wheel decaying burst under streamed output never scrolls the viewport back down`, async ({ page }) => {
    // Bounds 200 serial browser gestures plus fixture lifecycle, not scroll performance.
    test.setTimeout(120_000);
    await openCTM(page);
    const sessionId = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY\\r\\n');
      let i = 0;
      let row = 0;
      let batch = 0;
      let streaming = false;
      let pending = '';
      process.stdin.setEncoding('utf8');
      process.stdin.resume();
      process.stdin.on('data', (input) => {
        pending += String(input || '');
        let delimiter = pending.search(/[\\r\\n]/);
        while (delimiter >= 0) {
          const command = pending.slice(0, delimiter);
          pending = pending.slice(delimiter + 1);
          if (command === 'seed' && batch < 30) {
            let chunk = '';
            for (let n = 0; n < 100; n += 1, row += 1) chunk += 'history-' + row + '\\r\\n';
            batch += 1;
            process.stdout.write(chunk + 'SEED_BATCH_' + batch + '\\r\\n');
          } else if (command === 'start' && batch === 30 && !streaming) {
            streaming = true;
            // A bounded-rate live stream keeps output interleaved with every native
            // wheel batch without starving Chromium's trusted-input queue.
            setInterval(() => process.stdout.write('stream-' + i++ + '\\r\\n'), 250);
          }
          delimiter = pending.search(/[\\r\\n]/);
        }
      });
    `], { readyText: 'READY' });
    await markAgentKind(page, sessionId, 'codex');
    await expect.poll(async () => (
      (await terminalActivationState(page, sessionId))?.terminalInputEnabled
    ), { timeout: 0 }).toBe(true);
    // Seed scrollback from the attached PTY, not a client-only xterm write. An
    // authoritative projection may replace unacknowledged local pixels; this makes
    // the headroom part of the real terminal history being exercised.
    const seedNativeRows = [];
    for (let batch = 1; batch <= 30; batch += 1) {
      try {
        expect(await sendInput(page, 'seed\r')).toBe(true);
        await expect.poll(() => getTerminalText(page, sessionId))
          .toContain(`SEED_BATCH_${batch}`);
        seedNativeRows.push(await page.evaluate((id) => (
          Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
        ), sessionId));
      } catch (error) {
        throw new Error(`PTY seed failed: ${JSON.stringify({ batch, seedNativeRows })}`, { cause: error });
      }
    }

    expect(await sendInput(page, 'start\r')).toBe(true);
    await expect.poll(() => getTerminalText(page, sessionId), {
      timeout: 0,
    }).toContain('stream-');
    // The decaying-delta burst below demands at most ~335 rows of upward travel
    // (sum of the 20-value decay ~603px per cycle / ~18px per row); the 3000-line
    // headroom staged above is a generous multiple of that, so the burst stays
    // entirely inside xterm's native scroll and never reaches the archive boundary.
    await expect.poll(() => page.evaluate((id) => (
      Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.baseY || 0)
    ), sessionId)).toBeGreaterThan(2000);

    await page.evaluate(() => {
      window.__wsInputSends = 0;
      const proto = WebSocket.prototype;
      if (!proto.__wp1InputWrapped) {
        const orig = proto.send;
        proto.send = function wrappedSend(...args) {
          try {
            const parsed = typeof args[0] === 'string' ? JSON.parse(args[0]) : null;
            if (parsed && parsed.type === 'input') window.__wsInputSends += 1;
          } catch { /* expected: non-JSON / non-input frames are not counted */ }
          return orig.apply(this, args);
        };
        proto.__wp1InputWrapped = true;
      }
    });

    const term = page.locator('.term-container.active .xterm-screen');
    const box = await term.boundingBox();
    await page.mouse.move(box.x + 30, box.y + 30);

    const readViewportY = () => page.evaluate((id) => (
      Number(window._ctmState.sessions.get(id)?.term?.buffer?.active?.viewportY || 0)
    ), sessionId);

    await page.evaluate((id) => {
      window.__t8OriginalTerm = window._ctmState.sessions.get(id)?.term || null;
    }, sessionId);

    const startingViewportY = await readViewportY();
    await page.mouse.wheel(0, -DECAYING_DELTAS[0]);
    await expect.poll(readViewportY, { timeout: 0 }).toBeLessThan(startingViewportY);

    // Observe xterm's own viewport transitions in the browser. Polling the
    // viewport after every trusted CDP wheel added 200 cross-process round trips
    // to an already-streaming fixture and could stall the input queue. The
    // scroll listener records the same every-transition monotonic contract.
    await page.evaluate((id) => {
      const term = window._ctmState.sessions.get(id).term;
      const monitor = {
        initialViewportY: term.buffer.active.viewportY,
        violations: [],
        samples: [],
        streamFrames: [],
        scrollSubscription: null,
        onMessage: null,
      };
      monitor.scrollSubscription = term.onScroll((viewportY) => {
        if (viewportY > monitor.previous) monitor.violations.push({ previous: monitor.previous, current: viewportY });
        monitor.previous = viewportY;
        monitor.samples.push(viewportY);
      });
      monitor.onMessage = (event) => {
        try {
          const message = JSON.parse(String(event.data));
          const liveTerminalFrame = (message.type === 'frame' || message.type === 'frame-v2')
            && message.id === id
            && typeof message.ansiPatch === 'string'
            && message.ansiPatch.includes('stream-');
          if (liveTerminalFrame) monitor.streamFrames.push({ type: message.type, seq: Number(message.seq || 0) });
        } catch { /* expected: non-JSON transport frames are irrelevant */ }
      };
      window._ctmState.ws.addEventListener('message', monitor.onMessage);
      monitor.previous = monitor.initialViewportY;
      window.__t8NativeWheelMonitor = monitor;
    }, sessionId);

    await expect.poll(() => page.evaluate(() => (
      window.__t8NativeWheelMonitor.streamFrames.length > 0
    )), { timeout: 0 }).toBe(true);

    for (const delta of DECAYING_DELTAS.slice(1)) {
      await page.mouse.wheel(0, -delta);
    }
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const monitor = await page.evaluate((id) => {
      const value = window.__t8NativeWheelMonitor;
      value.scrollSubscription?.dispose?.();
      window._ctmState.ws.removeEventListener('message', value.onMessage);
      return {
        initialViewportY: value.initialViewportY,
        violations: value.violations,
        samples: value.samples,
        streamFrames: value.streamFrames,
      };
    }, sessionId);
    const finalViewportY = await readViewportY();
    const terminalFailureRecord = await page.evaluate((id) => {
      const current = window._ctmState.sessions.get(id)?.term || null;
      const buffer = current?.buffer?.active;
      return {
        sameTerm: current === window.__t8OriginalTerm,
        bufferLength: Number(buffer?.length || 0),
        baseY: Number(buffer?.baseY || 0),
        viewportY: Number(buffer?.viewportY || 0),
      };
    }, sessionId);

    expect(monitor.streamFrames.length, 'streamed output must arrive while the native-wheel monitor is active').toBeGreaterThan(0);
    expect(monitor.samples.some((viewportY) => viewportY < monitor.initialViewportY),
      'later trusted wheels must produce a native xterm scroll transition beyond the first wheel').toBe(true);
    expect(monitor.violations, 'native wheel viewport reversed during burst: ' + JSON.stringify(monitor.samples)).toEqual([]);
    expect(await page.locator('[class*="ctm-history-"]').count()).toBe(0);
    expect(await page.evaluate(() => window.__wsInputSends)).toBe(0);
    // The burst never reached the archive boundary (viewportY 0) -- the large
    // scrollback headroom staged above exists precisely so this burst stays
    // entirely inside xterm's native scroll. It did move the viewport a
    // meaningful amount, so this was not a vacuously-true no-op probe.
    expect(finalViewportY, JSON.stringify({ terminalFailureRecord, lastSamples: monitor.samples.slice(-8) })).toBeGreaterThan(0);
    expect(finalViewportY).toBeLessThan(startingViewportY);
  });
}
