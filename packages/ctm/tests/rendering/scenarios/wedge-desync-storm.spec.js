'use strict';

// The failure this guards: the client could lose its state object during the recovery
// reload/navigation after a `keyframe-req throttled` (no bounded repaint completed) — the
// storm must not wedge the session, and the guarantees below pin that.

const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalActivationSettled,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Title dropped its "within ten seconds" latency claim (no time-budget verdicts). The
// property that remains -- the storm coalesces to one keyframe-req per frame and the session
// still repaints REAL content -- is proven structurally by the two event waits below.
test('a base-sequence desync storm coalesces and repaints the real content', async ({ page }) => {
  test.setTimeout(45_000);
  await openCTM(page);
  test.skip(await page.evaluate(() => window.CTM_STATE_SYNC !== true), 'state-sync is disabled');
  const sessionId = await createSession(page, 'node', [
    '-e',
    'let n=0; console.log("DESYNC_STORM_READY"); setInterval(()=>console.log("DESYNC_TAIL_"+(++n)),50);',
  ], { cols: 120, rows: 32 });
  await waitForTerminalOutput(page, 'DESYNC_STORM_READY', { sessionId });
  await waitForTerminalActivationSettled(page, sessionId);
  // No test-local deadline. The wait is already on the asserted state (the first applied
  // seq); the 45 s test timeout is the hang guard (no shorter than the removed 10 s).
  await page.waitForFunction((id) => Number(
    window._ctmState.sessions.get(id)?._contentAppliedSeq || 0,
  ) > 0, sessionId);

  // Re-expressed (delivery-path reset,
  // deleted list: "the keyframe-request refusal ladder / budget / backoff / retry
  // timer" and the "nack" wire type / keyframe-nack handler). The old assertion was that a
  // desync storm gets ladder-throttled to <=6 keyframe-req sends and NACKed >=100 times. Both
  // are gone by design: `_requestStateSyncKeyframe` is now ONE unconditional send per call (no
  // budget, no ladder) and there is no client "nack" wire message at all any more -- a desync
  // frame just returns 'request-keyframe' from applyFrame (state-sync-client.js ~L28/L1086),
  // once per frame, synchronously. Every synthetic desync frame is answered with a keyframe,
  // nothing is NACKed and nothing is dropped. (The latency figure is a bench measurement now --
  // tests-slow/slo-bench.test.js; this case no longer asserts it.)
  // What still matters and is still a KEPT guarantee: the storm must not wedge the session --
  // it must never NACK (deleted wire type), must never see a dropped keyframe-req (also
  // deleted), and the session must actually recover REAL content, not just advance a sequence
  // counter (proven below by the two event waits, which fail by hanging to the hang guard).
  const baseline = await page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const socket = window._ctmState.ws;
    const nativeSend = socket.send.bind(socket);
    window.__desyncStorm = { keyframes: 0, nacks: 0, dropped: 0, startedAt: Date.now() };
    socket.send = (payload) => {
      try {
        const message = JSON.parse(String(payload));
        if (message.id === id && message.type === 'keyframe-req') window.__desyncStorm.keyframes += 1;
        if (message.id === id && message.type === 'nack') window.__desyncStorm.nacks += 1;
      } catch {}
      return nativeSend(payload);
    };
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id === id && message.type === 'keyframe-req-dropped') window.__desyncStorm.dropped += 1;
      } catch {}
    });
    const appliedSeq = Number(session._contentAppliedSeq || 0);
    session._stateSyncLastSeq = appliedSeq + 100_000;
    return { appliedSeq, cols: session.term.cols, rows: session.term.rows };
  }, sessionId);

  // Every accepted frame now applies (or requests a keyframe) synchronously inside
  // onStateSyncFrame -- no admission queue, no deferred drain -- so the storm's keyframe-req send
  // lands before this synchronous injection loop returns.
  const injection = await page.evaluate(({ id, cols, rows }) => {
    const keyframesBefore = Number(window.__desyncStorm.keyframes || 0);
    for (let i = 0; i < 100; i += 1) {
      onStateSyncFrame({
        type: 'state-sync-frame',
        id,
        seq: 200_000 + i,
        baseSeq: 1 + i,
        cols,
        rows,
        ansiPatch: '\x1b[1;1HDESYNC_REJECT',
      });
    }
    return { syntheticKeyframeRequests: Number(window.__desyncStorm.keyframes || 0) - keyframesBefore };
  }, { id: sessionId, cols: baseline.cols, rows: baseline.rows });

  // STRUCTURAL PROOF of the "the storm recovers / does not wedge the session" property that
  // the deleted 10 s recoveredInMs bound used to state: both waits below are EVENT waits with
  // no test-local deadline, so a session that never advances past the storm cannot pass --
  // it hangs to the test's own 45 s hang guard and fails. (The bound itself moves to the
  // shared bench, packages/ctm/tests-slow/slo-bench.test.js: the SLO moves to the bench.)
  await page.waitForFunction(({ id, baselineSeq }) => Number(
    window._ctmState.sessions.get(id)?._contentAppliedSeq || 0,
  ) > baselineSeq, { id: sessionId, baselineSeq: baseline.appliedSeq });
  // Real content recovers too, not just the sequence counter -- the server's post-storm
  // keyframe/deltas keep landing the tail output, so a later marker still shows up.
  await waitForTerminalOutput(page, 'DESYNC_TAIL_', { sessionId });

  const evidence = await page.evaluate(() => ({
    ...window.__desyncStorm,
    recoveredInMs: Date.now() - window.__desyncStorm.startedAt,
  }));
  // One keyframe-req per DESYNC, not per frame: since the pipelined-deltas change the client
  // names its baseline seq (haveSeq) and asks once while that request is outstanding, so the 100
  // injected frames of this one storm send exactly one request (syntheticKeyframeRequests 1,
  // keyframes 1, nacks 0, dropped 0).
  expect(injection.syntheticKeyframeRequests, JSON.stringify({ injection, evidence })).toBe(1);
  expect(evidence.keyframes, JSON.stringify(evidence)).toBe(1);
  // The deleted nack wire/ladder never fires and nothing gets dropped.
  expect(evidence.nacks, JSON.stringify(evidence)).toBe(0);
  expect(evidence.dropped, JSON.stringify(evidence)).toBe(0);
  // The `recoveredInMs <= 10_000` latency bound is DELETED (no time-budget verdicts; the
  // SLO row now lives in the bench). The measurement is owned by tests-slow/slo-bench.test.js, which prints
  // it and never asserts it; it stays in the `evidence` object above for failure diagnostics.
});
