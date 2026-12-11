// @ts-check
// Bad-frame detection latency fix: the divergence confirm gate needs a SECOND sighting
// before _maybeReconcile paints. Previously that sighting only came from the 3s
// self-check, so a stuck frame took ~6-10s to heal. The event-driven settle re-check
// (_scheduleSettleRecheck, armed from onHeartbeat / self-check when a divergence arms)
// supplies the second sighting ~1s after the first via a one-shot timer.
//
// This drives the REAL reconciler in-browser: a forced caught-up divergence ARMS on the
// first sight (no paint — 1s persistence intact), then the settle re-check supplies the
// confirming sighting one one-shot later, WITHOUT waiting on the 3s self-check. A healthy
// (converged) frame arms nothing and stays silent — the no-flash guard is untouched.
//
// The plain `reconcile` SEND is
// deleted -- the heals are report-only. The confirming sighting is therefore observed as a churn
// event (s._reconcileChurn.events, index.html _maybeReconcile) and NO reconcile/reflow/keyframe
// request is ever sent. The reconcile-damping gate (RECONCILE_DAMPING) also needs two idle
// divergent beats before the confirm gate is even consulted, so the first sight is a damped 'arm'.
//
// Time: the two windows this spec spans (the 1s persistence gate and the one-shot's own 1150ms
// delay) belong to the PAGE's clock, so the spec runs on Playwright's mock clock, freezes it once
// the session is idle, and then ADVANCES it -- the production one-shot fires because its own delay
// elapsed, not because a sleep was long enough. Nothing here is a wall-clock measurement:
// the clock is only ever moved, never read as a verdict. Frozen timers are also what makes
// the forced divergence hold: no heartbeat, dims-re-assert or self-check tick can interleave.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The production one-shot's own delay (public/index.html:21332):
// SETTLE_RECHECK_DELAY_MS = RECONCILE_DIVERGENCE_CONFIRM_MS (1000) + 150. The advance below also
// has to satisfy that 1000ms persistence gate, which it does by construction; the 3s self-check
// period (FINGERPRINT_SELFCHECK_INTERVAL_MS, index.html:21474) is 1850ms longer and is report-only
// (it records a probe and calls no reconciler), so the one-shot is the only thing that can confirm
// this frame in the window the spec advances.
const SETTLE_RECHECK_DELAY_MS = 1150;
// Slack over the page's own clock reading before freezing it: the fake clock keeps syncing to real
// time until it is paused, so pauseAt must never have to travel backwards. A ~1s hop can only fire
// timers that were already due; nothing this spec depends on is armed yet.
const CLOCK_SLACK_MS = 1000;

test.describe('Settle re-check fast confirm', () => {
  test.beforeEach(async ({ page }) => {
    // Install the mock clock BEFORE navigation: the boot script's own timers must be virtual, or
    // runFor cannot reach them (the trap documented in
    // tests/rendering/scenarios/input-settle-recheck.spec.js:158-163). Time still runs normally
    // until the test freezes it, so session bootstrap, the WS and xterm all boot as usual.
    await page.clock.install();
    await openCTM(page);
  });

  test('arms on first sight, confirms via the settle re-check one-shot; healthy stays silent', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    // Wait for the exact state the beats below read, instead of a 500 ms sleep: the client's own
    // render ledger settled (nothing queued, scheduled or pending) AND the inputs the damping gate
    // consumes (public/index.html:21123-21128) already describing post-idle, non-restoring: a
    // session still restoring is suppressed by the gate (state-sync-client.js:1886-1894), so the
    // first beat would be a 'damped-suppress' rather than the 'damped-arm' this spec pins. No
    // inner deadline: bounded only by this test's own guard.
    await page.waitForFunction((sid) => {
      const s = window._ctmState && window._ctmState.sessions.get(sid);
      if (!s || !s.term || s._exited) return false;
      const snapshot = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sid);
      const renderSettled = !!snapshot && !snapshot.scheduled && !snapshot.chunking
        && !snapshot.queuedChars && !snapshot.pendingWriteCount && !snapshot.pendingChars;
      const restoring = !!(s._snapshotPending || s._snapshotInterimPendingAt || s._terminalBootstrapPending);
      const pendingWrites = !!(s.writer && (s.writer.scheduled || s.writer._chunking || s.writer.queue));
      const streaming = typeof _isSessionStreaming === 'function' && _isSessionStreaming(s);
      return renderSettled && !restoring && !pendingWrites && !streaming;
    }, id);

    // Freeze the page clock: from here ONLY the advance below moves time, so no unrelated timer of
    // the product's own (a heartbeat already scheduled, a dims re-assert, the self-check) can land
    // in the middle of this scenario and take the confirming sighting away from the one-shot.
    const frozenAt = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(frozenAt + CLOCK_SLACK_MS);

    try {
      const armed = await page.evaluate((sid) => {
        const state = window._ctmState;
        const s = state.sessions.get(sid);
        if (!s || !s.term || !window.TerminalReconciler) return { error: 'no session/term/reconciler' };
        if (typeof window._ctmScheduleSettleRecheck !== 'function') return { error: 'no _ctmScheduleSettleRecheck' };
        state.activeTab = sid;
        // Quiet, caught-up baseline so decide() can reach a 'reconcile' verdict.
        if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; }
        s._reconcileInFlightUntil = 0;
        s._reconcileDivergedSince = 0;
        s._localSeq = 5; s._serverSeq = 5; // caught up (no behind-defer)
        s._serverFpCols = s.term.cols; s._serverFpRows = s.term.rows; // same dims
        // Any re-check an earlier real heartbeat armed is coalesced away the way the product itself
        // coalesces (index.html:21336/21355) -- re-arming replaces it. With the clock frozen its
        // timer would otherwise still be pending, and the advance below would fire it alongside the
        // one-shot this spec is measuring.
        for (const key of ['_settleRecheckTimer', '_dimsReassertRecheckTimer']) {
          if (s[key]) { try { clearTimeout(s[key]); } catch { /* already fired */ } s[key] = null; }
        }

        // Spy on the wire and on every probe, so "nothing was sent" and "how many sighting reached
        // the gate" are read from the product's own records rather than inferred from timing.
        window.__settleSent = [];
        window.__settleProbes = [];
        window.__settleOrigSend = window.send;
        window.__settleOrigRecordProbe = window._recordTerminalReconcileProbe;
        window.__settleOrigOnMessage = state.ws ? state.ws.onmessage : null;
        window.send = (m) => { try { window.__settleSent.push(m); } catch { /* spy only */ } };
        window._recordTerminalReconcileProbe = function (ps, pid, probe) {
          if (pid === sid && probe) window.__settleProbes.push({ reason: probe.reason, action: probe.action });
          return window.__settleOrigRecordProbe.apply(this, arguments);
        };
        // This test drives a synthetic divergence against a real, idle session. Mute live
        // heartbeats so the server's healthy fp does not legitimately clear the fake mismatch.
        if (state.ws) state.ws.onmessage = () => {};

        const requests = () => window.__settleSent.filter(m => m && ['reconcile', 'reflow', 'keyframe-req', 'snapshot'].includes(m.type) && m.id === sid).length;
        const probeAction = () => (window._ctmTerminalReconcileDebug(sid) || {}).action || null;
        const churnEvents = () => ((s._reconcileChurn && s._reconcileChurn.events) || []).length;

        // --- DIVERGED case: server fp differs from the client's actual grid fingerprint.
        // clientFingerprint() is a pure read of the grid (no frame needed), so it is exact even
        // with the clock frozen; the session's writer was already drained by the wait above.
        const realFp = window.TerminalReconciler.clientFingerprint(s.term);
        s._serverFp = 'SERVER_FP_DIVERGED_' + String(realFp);
        s._reconcileChurn = null;
        s._reconcileDampingState = null;
        window.__settleSent.length = 0;
        window._ctmMaybeReconcile(s, sid, 'heartbeat'); // beat 1: damping 'arm' only, confirm gate not reached
        const dampedAction = probeAction();
        const dampedArmed = !!s._reconcileDivergedSince;
        window._ctmMaybeReconcile(s, sid, 'heartbeat'); // beat 2: damping 'fire' -> confirm gate: first sight ARMS
        const armedAction = probeAction();
        const armedNoPaint = requests() === 0 && !!s._reconcileDivergedSince;
        const churnAtArm = churnEvents();

        // Arm the PRODUCTION one-shot exactly as the heartbeat path does (index.html:21013). Nothing
        // runs until the advance below: this is the persistence gate holding.
        window._ctmScheduleSettleRecheck(s, sid);
        return {
          dampedAction,
          dampedArmed,
          armedAction,
          armedNoPaint,
          churnAtArm,
          settleArmed: !!s._settleRecheckTimer,
          realFp,
          churnBeforeSettle: churnEvents(),
          requestsAfterArm: requests(),
        };
      }, id);

      expect(armed.error, JSON.stringify(armed)).toBeFalsy();
      const diag = JSON.stringify(armed);
      expect(armed.dampedAction, diag).toBe('damped-arm'); // damping: beat 1 never reaches the confirm gate
      expect(armed.dampedArmed, diag).toBe(false);
      expect(armed.armedAction, diag).toBe('arm');          // first sight at the confirm gate: armed, nothing sent
      expect(armed.armedNoPaint, diag).toBe(true);          // (1s persistence intact)
      expect(armed.churnAtArm, diag).toBe(0);
      expect(armed.settleArmed, diag).toBe(true);           // the FAST path is a single one-shot, not the 3s self-check tick
      expect(armed.churnBeforeSettle, diag).toBe(0);        // nothing runs while it is pending: the persistence gate holds

      // Advance the page's own clock past the one-shot's delay (and therefore past the 1s
      // persistence gate it has to clear). The advance is the ONLY thing that moves time here.
      await page.clock.runFor(SETTLE_RECHECK_DELAY_MS);

      const confirmed = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          afterSettle: ((s._reconcileChurn && s._reconcileChurn.events) || []).length,
          requestsAfterSettle: window.__settleSent.filter(m => m && ['reconcile', 'reflow', 'keyframe-req', 'snapshot'].includes(m.type) && m.id === sid).length,
          probes: (window.__settleProbes || []).slice(),
        };
      }, id);

      const settledDiag = JSON.stringify(confirmed);
      expect(confirmed.afterSettle, settledDiag).toBe(1);   // the settle re-check confirmed exactly once
      expect(confirmed.requestsAfterSettle, settledDiag).toBe(0); // ...and the heal is report-only: no reconcile/reflow/keyframe/snapshot send

      // --- HEALTHY case: server fp matches the client grid → never arms, never paints.
      await page.evaluate(({ sid, fp }) => {
        const s = window._ctmState.sessions.get(sid);
        s._reconcileDivergedSince = 0;
        s._reconcileInFlightUntil = 0;
        s._reconcileChurn = null;
        s._reconcileDampingState = null;
        s._serverFp = fp;
        window.__settleSent.length = 0;
        window._ctmMaybeReconcile(s, sid, 'heartbeat');
        window.__healthyArmed = !!s._reconcileDivergedSince;
        // Converged frame: the re-check still runs, and still confirms nothing.
        window._ctmScheduleSettleRecheck(s, sid);
      }, { sid: id, fp: armed.realFp });

      await page.clock.runFor(SETTLE_RECHECK_DELAY_MS);

      const healthy = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          healthyArmed: !!window.__healthyArmed,
          healthyReconciles: window.__settleSent.filter(m => m && ['reconcile', 'reflow', 'keyframe-req', 'snapshot'].includes(m.type) && m.id === sid).length,
          healthyChurn: ((s._reconcileChurn && s._reconcileChurn.events) || []).length,
        };
      }, id);

      const healthyDiag = JSON.stringify(healthy);
      expect(healthy.healthyArmed, healthyDiag).toBe(false);       // converged frame never arms
      expect(healthy.healthyChurn, healthyDiag).toBe(0);           // ...never confirms
      expect(healthy.healthyReconciles, healthyDiag).toBe(0);      // ...and sends nothing
    } finally {
      // Restore the real send/probe/onmessage and let the clock run again: the afterEach cleanup
      // (killTrackedSessions) needs real timers, and later specs in this worker reuse the page.
      await page.evaluate(() => {
        if (window.__settleOrigSend) window.send = window.__settleOrigSend;
        if (window.__settleOrigRecordProbe) window._recordTerminalReconcileProbe = window.__settleOrigRecordProbe;
        const ws = window._ctmState && window._ctmState.ws;
        if (ws && window.__settleOrigOnMessage) ws.onmessage = window.__settleOrigOnMessage;
      }).catch(() => { /* page already gone: nothing left to restore */ });
      await page.clock.resume().catch(() => { /* page already gone */ });
    }
  });
});
