// @ts-check
// Input-settle re-check: the post-typing probe that used to HEAL a stale frame promptly now
// REPORTS it.
//
// While typing, the editing-defer keeps _maybeReconcile off the live composer (so a snapshot can't
// paint over it). After the user stops, the heal would otherwise wait for the next 3s self-check —
// up to ~3s of extra staleness on top of the 1.5s input hold. Arming ONE coalesced re-check just
// past the hold (~1.75s after the last keystroke) makes the SAME guarded verdict reachable right
// after the user stops. A later change (a heal reports; it never sends) made that
// verdict report-only: the trigger records exactly one terminal-render-divergence row and sends
// nothing, so the stale frame stays on screen until real output overwrites it.
//
// The damping gate ahead of it (StateSyncClient.reconcileDampingDecision) needs TWO idle
// divergent beats before the 1s persistence gate is consulted at all, and the product schedules no
// second beat after a damped-arm — so this spec drives the beats
// a heartbeat would and pins the exact sequence: coalesced timer armed, damped-arm, persistence-arm,
// exactly ONE row, then no duplicates, and ZERO reconcile/reflow/keyframe sends.
//
// Time is the Playwright mock clock, installed BEFORE navigation (the boot script's own timers must
// be virtual or runFor cannot reach them) and frozen only once the session's bootstrap/snapshot and
// writer are genuinely quiescent — so the 1.5s input hold, the 1.75s re-check and the 1s
// persistence window are advanced deliberately instead of being raced with real sleeps.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation, waitForTerminalActivationSettled } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Slack over the page's own clock reading: the fake clock starts at the system time and keeps
// syncing to real time until it is paused, so pauseAt must never have to travel backwards. A ~1s
// hop can only fire timers that were already due; nothing this spec depends on is armed yet.
const PAUSE_SLACK_MS = 1000;
const FORCED_SERVER_FP = 'SERVER_FP_DIVERGED_INPUT_SETTLE';

// Real readiness BEFORE the clock is frozen: the repo's sanctioned "activation settled" signal (the
// resume-state reducer reached a settled state, no restore still scheduled), plus a genuinely
// quiescent bootstrap/snapshot and writer and a focused active terminal. Frozen any earlier, the
// damping gate's own `restoring` input would describe a restore still in flight rather than the
// post-typing divergence this trigger exists for. Nothing is forced false here.
async function waitForReconcileReady(page, sid) {
  await waitForTerminalActivationSettled(page, sid);
  await page.waitForFunction((id) => {
    const s = window._ctmState && window._ctmState.sessions.get(id);
    if (!s || !s.term || s._exited) return false;
    // `writer.queue` is the STRING output buffer, not an array: public/index.html:14120 initializes
    // it to '' and every write site is a string concat/slice (index.html:20198/20206/20294), drained
    // back to ''. So "empty" is measured by length here rather than by truthiness-of-emptiness.
    const writerQuiet = !s.writer
      || (!s.writer.scheduled && !s.writer._chunking && String(s.writer.queue || '').length === 0);
    const bootstrapSettled = !s._snapshotPending && !s._snapshotInterimPendingAt && !s._terminalBootstrapPending;
    const focused = typeof _activeTerminalHasFocus === 'function' && _activeTerminalHasFocus(s);
    return writerQuiet && bootstrapSettled && focused;
  }, sid);
}

async function freezeClock(page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + PAUSE_SLACK_MS);
}

// Force the diverged scenario: codex agent type, caught-up seqs, a same-dims stamped server fp that
// differs from the live client fp, no activation grace and no benign-divergence memo. Installs the
// send spy + probe recorder, mutes the live heartbeat channel (a real fp/seq landing mid-window
// would legitimately restore the forced divergence) and clears this session's own
// diagnostic/damping memos, because the divergence is FORCED rather than observed.
async function setupForcedInputSettleDivergence(page, sid) {
  return await page.evaluate(({ sid, serverFp }) => {
    const state = window._ctmState;
    const s = state.sessions.get(sid);
    if (!s || !s.term || !window.TerminalReconciler) return { error: 'no session/term/reconciler' };
    if (typeof window._ctmScheduleInputSettleRecheck !== 'function') return { error: 'no input-settle hook' };
    // Codex is the provider whose confirmed divergence records a row from
    // _maybeReconcile itself (non-Codex rows only come from the flash-loop branch), so the
    // input-settle trigger's end-to-end observable is the _maybeReconcile.codex row.
    s.agentType = 'codex'; s.meta = Object.assign({}, s.meta, { agentType: 'codex' });
    s._codexReflowFailStreak = 0; s._codexReflowSettleAt = 0; s._codexReflowDivergeKey = null;
    state.activeTab = sid;
    if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; }
    s._reconcileInFlightUntil = 0; s._reconcileDivergedSince = 0; s._reconcileDivergedKey = null;
    s._claudeViewportGarbleSince = 0;
    s._localSeq = 5; s._serverSeq = 5;
    s._serverFpCols = s.term.cols; s._serverFpRows = s.term.rows;
    s._benignDivergeFp = null; s._reconcileChurn = null;
    s._activatedAt = 0; s._reconciledSinceActivation = true; s._activationHealPending = 0; // no activation grace in play
    s._terminalRenderDivergenceEpisodes = null;   // forced comparison: start with no open episode
    s._reconcileDampingState = null;              // ...and no inherited damping beat count
    s._lastTerminalReconcileProbe = null;
    s._serverFp = serverFp;
    state.ws.__inputSettleOrigOnMessage = state.ws.onmessage;
    state.ws.onmessage = () => {};
    window.__inputSettleSent = [];
    window.__inputSettleProbes = [];
    window.__inputSettleOrigSend = window.send;
    window.__inputSettleOrigRecordProbe = window._recordTerminalReconcileProbe;
    // The 3s self-check is report-only and stamps its own 'report-only' probe over
    // s._lastTerminalReconcileProbe, so record every input-settle probe as it is written.
    window._recordTerminalReconcileProbe = function (ps, pid, probe) {
      if (pid === sid && probe && probe.reason === 'input-settle') {
        window.__inputSettleProbes.push({ reason: probe.reason, action: probe.action });
      }
      return window.__inputSettleOrigRecordProbe.apply(this, arguments);
    };
    window.send = (m) => { try { window.__inputSettleSent.push(m); } catch {} };

    // The user's LAST keystroke just landed, then they stopped. Arm the input-settle re-check,
    // twice, to pin that it COALESCES to the last keystroke instead of stacking a second timer.
    s._lastTerminalInputAt = Date.now();
    window._ctmScheduleInputSettleRecheck(s, sid);
    const firstTimer = s._inputSettleRecheckTimer;
    window._ctmScheduleInputSettleRecheck(s, sid);
    return {
      error: '',
      timerArmed: !!s._inputSettleRecheckTimer,
      coalesced: !!firstTimer && s._inputSettleRecheckTimer !== firstTimer,
      focused: (typeof _activeTerminalHasFocus === 'function') ? _activeTerminalHasFocus(s) : false,
    };
  }, { sid, serverFp: FORCED_SERVER_FP });
}

// Non-destructive read of everything the spy/recorder collected so far.
async function readInputSettleState(page, sid) {
  return await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const sent = window.__inputSettleSent || [];
    return {
      probes: (window.__inputSettleProbes || []).slice(),
      rows: sent.filter((m) => m && m.type === 'client-diag' && m.id === id
        && m.event === 'terminal-render-divergence').map((m) => m.details),
      heals: sent.filter((m) => m && (m.type === 'reconcile' || (m.type === 'reflow' && m.redraw)) && m.id === id).length,
      recoverySends: sent.filter((m) => m && ['reconcile', 'reflow', 'keyframe-req'].includes(m.type) && m.id === id).length,
      divergedSince: Number(s._reconcileDivergedSince || 0),
      inputActive: !!_terminalRecentUserInputActive(s),
    };
  }, sid);
}

// One explicit beat of the SAME guarded path the product's own trigger runs.
async function reconcileBeat(page, sid, reason) {
  return await page.evaluate(({ id, why }) => {
    const s = window._ctmState.sessions.get(id);
    window._ctmMaybeReconcile(s, id, why);
    return { divergedSince: Number(s._reconcileDivergedSince || 0) };
  }, { id: sid, why: reason });
}

async function releaseInputSettleSpy(page) {
  // Runs from the test's finally: the evidence was read by readInputSettleState before this.
  try {
    await page.evaluate(() => {
      if (window.__inputSettleOrigSend) window.send = window.__inputSettleOrigSend;
      if (window.__inputSettleOrigRecordProbe) window._recordTerminalReconcileProbe = window.__inputSettleOrigRecordProbe;
      const ws = window._ctmState && window._ctmState.ws;
      if (ws && ws.__inputSettleOrigOnMessage) ws.onmessage = ws.__inputSettleOrigOnMessage;
    });
  } catch (_) { /* page already gone: nothing left to restore */ }
}

test.describe('Input-settle re-check', () => {
  test.beforeEach(async ({ page }) => {
    // Install the mock clock BEFORE navigation: the boot script's own timers must be virtual, or
    // runFor/fastForward cannot reach them (hot-cache-prune-triggers.spec.js documents the trap).
    await page.clock.install();
    await openCTM(page);
  });

  test('input settle arms a damped probe, then one divergence row, no sends', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForReconcileReady(page, id);
    await freezeClock(page);

    try {
      const setup = await setupForcedInputSettleDivergence(page, id);
      expect(setup.error).toBeFalsy();
      expect(setup.focused).toBe(true);      // native focus precondition, never forced
      expect(setup.timerArmed).toBe(true);   // a coalesced re-check was armed on input
      expect(setup.coalesced).toBe(true);    // ...and a second keystroke coalesces onto one timer

      // Still inside the 1.5s input hold: the re-check has not fired, so nothing heals, nothing
      // reports and no probe exists yet (composer safe).
      await page.clock.runFor(1300);
      const duringHold = await readInputSettleState(page, id);
      expect(duringHold.heals).toBe(0);
      expect(duringHold.rows).toHaveLength(0);
      expect(duringHold.probes).toEqual([]);

      // Just past the hold (~1.75s): the coalesced re-check fires ONCE and the damping gate's first
      // idle divergent beat only ARMS — no persistence arm, no send, no row.
      await page.clock.runFor(700);
      const afterArm = await readInputSettleState(page, id);
      expect(afterArm.probes).toEqual([{ reason: 'input-settle', action: 'damped-arm' }]);
      expect(afterArm.heals).toBe(0);
      expect(afterArm.rows).toHaveLength(0);

      // Second idle beat on the SAME fingerprint pair: damping fires and the 1s persistence gate
      // ARMS (the product schedules no second beat of its own after a damped-arm, so drive it).
      await reconcileBeat(page, id, 'input-settle');
      const afterSecondBeat = await readInputSettleState(page, id);
      expect(afterSecondBeat.probes).toEqual([
        { reason: 'input-settle', action: 'damped-arm' },
        { reason: 'input-settle', action: 'arm' },
      ]);
      expect(afterSecondBeat.divergedSince).toBeGreaterThan(0);
      expect(afterSecondBeat.rows).toHaveLength(0);

      // Past the 1s persistence window: the confirmed divergence records exactly ONE
      // _maybeReconcile.codex row carrying this trigger, and sends nothing.
      await page.clock.runFor(1200);
      await reconcileBeat(page, id, 'input-settle');
      const afterConfirm = await readInputSettleState(page, id);
      expect(afterConfirm.rows).toHaveLength(1);
      expect(afterConfirm.rows[0]).toMatchObject({ site: '_maybeReconcile.codex', trigger: 'input-settle' });
      expect(afterConfirm.recoverySends).toBe(0);

      // ...and it stays ONE row: the (session, site) episode is already open, so later beats
      // (now inside the codex reflow cooldown) must not duplicate it.
      await page.clock.runFor(1500);
      await reconcileBeat(page, id, 'input-settle');
      await page.clock.runFor(1500);
      await reconcileBeat(page, id, 'input-settle');
      const afterSettle = await readInputSettleState(page, id);
      expect(afterSettle.rows).toHaveLength(1);
      expect(afterSettle.rows[0]).toMatchObject({ site: '_maybeReconcile.codex', trigger: 'input-settle' });
      expect(afterSettle.heals).toBe(0);
      expect(afterSettle.recoverySends).toBe(0);
    } finally {
      await releaseInputSettleSpy(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });
});
