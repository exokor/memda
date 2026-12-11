// @ts-check
// Claude composer "wired state" REPORT: a confirmed-STABLE authoritative divergence (the server's
// headless frame is clean, the client's composer is stale) must be REPORTED — exactly one
// claude-stale-width terminal-render-divergence row — while the user is focused/typing.
//
// This path is report-only (a heal reports, it never sends): it used to drive the same
// draft-preserving SIGWINCH redraw the manual Reflow button does; it now records one divergence row
// and sends nothing, so a stale composer stays on screen until real output or a manual reload overwrites it.
//
// The narrow stranded-right-edge detector misses this garble shape, so the report is driven by the
// claudeStableDivergeAction policy: both fingerprints unchanged across ~1.8s => fire (the row). A
// moving fingerprint (active typing / the keystroke->echo roundtrip) must re-arm and never fire.
// Drives the REAL _maybeRecoverClaudeStaleWidthRender in-browser via a window.send spy.
//
// Time is the Playwright mock clock, installed BEFORE navigation (the boot script's own timers must
// be virtual or runFor cannot reach them) and frozen only once the session's bootstrap/snapshot and
// writer are genuinely quiescent — so the 1.8s stability window and the 1.5s input hold are advanced
// deliberately instead of being raced with real sleeps.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation, waitForTerminalActivationSettled } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Slack over the page's own clock reading: the fake clock starts at the system time and keeps
// syncing to real time until it is paused, so pauseAt must never have to travel backwards.
const PAUSE_SLACK_MS = 1000;
const FORCED_SERVER_FP = 'STABLE_DIVERGED_SERVER_FP';

// Real readiness BEFORE the clock is frozen: the repo's sanctioned "activation settled" signal (the
// resume-state reducer reached a settled state, no restore still scheduled), plus a genuinely
// quiescent bootstrap/snapshot and writer and a focused active terminal. Frozen any earlier, the
// detectors' own writer/focus inputs would describe a restore in flight rather than the stable
// divergence under test. Nothing is forced false here.
async function waitForStableDivergeReady(page, sid) {
  await waitForTerminalActivationSettled(page, sid);
  // No explicit deadline: the wait ends on the readiness condition below and the per-test
  // guard (playwright.config.js `timeout: 60000`) bounds a genuine wedge. `use.actionTimeout` is
  // unset, so Playwright's waitForFunction default is no deadline at all.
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

// Make `sid` a Claude session with a STABLE authoritative divergence at matching dims: quiescent
// writer, caught-up seqs, a constant server fp that differs from the live client fp, and the
// viewport/scrollback stranded-fragment detectors quiet (idle node terminal) so ONLY the
// stable-divergence path is in play. Installs the send spy, mutes the live heartbeat channel (a real
// fp landing mid-window would legitimately restore the forced divergence) and clears this session's
// own episode/damping memos, because the divergence is FORCED rather than observed.
async function setupStableDivergedClaude(page, sid, { healFlag = true } = {}) {
  return await page.evaluate(({ sid, serverFp, healFlag }) => {
    const state = window._ctmState;
    const s = state.sessions.get(sid);
    if (!s || !s.term || !window.TerminalReconciler) return { error: 'no session/term/reconciler' };
    if (typeof window._ctmMaybeRecoverClaudeStaleWidth !== 'function') return { error: 'no _ctmMaybeRecoverClaudeStaleWidth' };
    s.agentType = 'claude'; s.meta = Object.assign({}, s.meta, { agentType: 'claude' });
    state.activeTab = sid;
    s._viewerRole = 'primary';
    if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; s.writer._userScrollLocked = false; }
    s._reconcileInFlightUntil = 0; s._reconcileDivergedSince = 0; s._reconcileDivergedKey = null;
    s._claudeViewportGarbleSince = 0; s._claudeStaleWidthRecoveryAt = 0;
    s._terminalRenderDivergenceEpisodes = null;   // forced comparison: start with no open episode
    s._reconcileDampingState = null; s._reconcileChurn = null;
    s._lastTerminalReconcileProbe = null;
    s._claudeStableDivergeFp = null;
    s._localSeq = 5; s._serverSeq = 5;
    s._serverFpCols = s.term.cols; s._serverFpRows = s.term.rows;
    window.CTM_CLAUDE_STABLE_DIVERGE_HEAL = healFlag;
    // A constant diverged server fp => a STABLE mismatch (the client fp is stable on an idle
    // session). Not derived from clientFingerprint so it can never coincidentally converge.
    s._serverFp = serverFp;
    state.ws.__stableDivergeOrigOnMessage = state.ws.onmessage;
    state.ws.onmessage = () => {};
    window.__stableDivergeSent = [];
    window.__stableDivergeOrigSend = window.send;
    window.send = (m) => { try { window.__stableDivergeSent.push(m); } catch {} };
    const clientFp = String(window.TerminalReconciler.clientFingerprint(s.term));
    return {
      ok: true,
      diverged: clientFp !== s._serverFp,
      focused: (typeof _activeTerminalHasFocus === 'function') ? _activeTerminalHasFocus(s) : false,
    };
  }, { sid, serverFp: FORCED_SERVER_FP, healFlag });
}

// One detector beat off the frozen clock: re-stamp the keystroke time (the controlled typed stamp,
// so the 1500ms input hold stays armed) and run the REAL detector. `movingFp` re-stamps the server
// fingerprint first, standing in for a fresh heartbeat after each keystroke echo.
//
// The detector RE-READS two of the fixture's preconditions on every beat, but the setup
// only stamped them once, so a load-induced re-fit or a stray blur between setup and the beat
// silently closed the gate (observed in the release: every beat's `armedPair` null). Both are
// preconditions of the comparison, not the subject of these tests, so pin them here:
//   - dims: `claudeStableDivergeAction` returns 'clear' -- which NULLS the memo -- whenever
//     `term.cols/rows` differ from the dims the server "measured" (`_serverFpCols/_serverFpRows`),
//     so one re-fit after setup left the memo un-armed on every beat. Re-stamp = "the server
//     measured its fingerprint at the client's current dims", the same gate _maybeReconcile uses.
//   - native focus: `typingWithFocus` needs `document.activeElement` inside this terminal.
async function stableDivergeBeat(page, sid, { movingFp = null } = {}) {
  return await page.evaluate(({ id, movingFp }) => {
    const s = window._ctmState.sessions.get(id);
    s._serverFpCols = s.term.cols;
    s._serverFpRows = s.term.rows;
    if (typeof s.term.focus === 'function') s.term.focus();
    s._lastTerminalInputAt = Date.now();
    if (movingFp) s._serverFp = movingFp;
    window._ctmMaybeRecoverClaudeStaleWidth(id, 'selfcheck');
    return {
      at: Date.now(),
      serverFp: s._serverFp,
      armedPair: s._claudeStableDivergeFp
        ? { client: s._claudeStableDivergeFp.client, server: s._claudeStableDivergeFp.server }
        : null,
      viewportGarbleSince: Number(s._claudeViewportGarbleSince || 0),
    };
  }, { id: sid, movingFp });
}

// Non-destructive evidence read: what the detector reported/sent so far plus the state the
// assertions need. It does NOT restore the spies or clear the buffer -- releaseStableDiverge owns
// that, so nothing is cleared before the assertions have read it.
async function readStableDiverge(page, sid) {
  return await page.evaluate(({ id, serverFp }) => {
    const s = window._ctmState.sessions.get(id);
    const sent = window.__stableDivergeSent || [];
    const rows = sent.filter((m) => m && m.type === 'client-diag' && m.id === id
      && m.event === 'terminal-render-divergence' && m.details && m.details.site === 'claude-stale-width')
      .map((m) => m.details);
    return {
      rows,
      redraws: sent.filter((m) => m && m.type === 'reflow' && m.redraw && m.id === id).length,
      reconciles: sent.filter((m) => m && m.type === 'reconcile' && m.id === id).length,
      recoverySends: sent.filter((m) => m && ['reconcile', 'reflow', 'keyframe-req'].includes(m.type) && m.id === id).length,
      forcedFpIntact: s._serverFp === serverFp,
      viewportGarbleNeverArmed: Number(s._claudeViewportGarbleSince || 0) === 0,
      armedServerFp: s._claudeStableDivergeFp ? s._claudeStableDivergeFp.server : null,
      editingActive: !!_terminalRecentUserInputActive(s) && !!_activeTerminalHasFocus(s),
    };
  }, { id: sid, serverFp: FORCED_SERVER_FP });
}

// Restore everything setupStableDivergedClaude replaced: the window.send spy, the live heartbeat
// channel and the heal flag. Called from each test's finally so a throwing assertion cannot leave
// the page with the spies installed (the evidence was already read by readStableDiverge).
async function releaseStableDiverge(page) {
  try {
    await page.evaluate(() => {
      window.__stableDivergeSent = [];
      if (window.__stableDivergeOrigSend) window.send = window.__stableDivergeOrigSend;
      const ws = window._ctmState && window._ctmState.ws;
      if (ws && ws.__stableDivergeOrigOnMessage) ws.onmessage = ws.__stableDivergeOrigOnMessage;
      window.CTM_CLAUDE_STABLE_DIVERGE_HEAL = true;
    });
  } catch (_) { /* page already gone: nothing left to restore */ }
}

test.describe('Claude composer stable-divergence report (mid-typing)', () => {
  test.beforeEach(async ({ page }) => {
    // Install the mock clock BEFORE navigation: the boot script's own timers must be virtual, or
    // runFor/fastForward cannot reach them (hot-cache-prune-triggers.spec.js documents the trap).
    await page.clock.install();
    await openCTM(page);
  });

  test('REPORT: a stable composer divergence reports ONE claude-stale-width row while typing, and sends nothing', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForStableDivergeReady(page, id);
    await freezeClock(page);

    try {
      const setup = await setupStableDivergedClaude(page, id);
      expect(setup.error).toBeFalsy();
      expect(setup.diverged).toBe(true);
      expect(setup.focused).toBe(true);                 // native focus precondition for typingWithFocus

      // First sighting of the forced pair: ARMS the 1.8s stability window (nothing reported yet).
      const armed = await stableDivergeBeat(page, id);
      expect(armed.armedPair).toEqual({ client: expect.any(String), server: FORCED_SERVER_FP });

      // Past the 1800ms window with the pair unchanged: exactly one claude-stale-width row.
      await page.clock.runFor(1800);
      await stableDivergeBeat(page, id);

      // Still diverged and still stable: the (session, site) episode is already open, so no
      // duplicate row is emitted for the same episode.
      await page.clock.runFor(1800);
      await stableDivergeBeat(page, id);

      const result = await readStableDiverge(page, id);
      expect(result.editingActive).toBe(true);             // we kept the input hold armed throughout
      expect(result.viewportGarbleNeverArmed).toBe(true);  // the stranded-fragment detectors stayed quiet
      expect(result.forcedFpIntact).toBe(true);            // the row was produced against the forced fp
      expect(result.reconciles).toBe(0);                   // never the draft-blanking buffer rewrite
      expect(result.redraws).toBe(0);                      // ...and never the draft-preserving redraw either
      expect(result.recoverySends).toBe(0);
      // Exactly one row per episode, and it is the STABLE-divergence row (the only source of
      // stableDivergeGarble), not the viewport or scrollback garble rows.
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        site: 'claude-stale-width',
        trigger: 'selfcheck',
        stableDivergeGarble: true,
        viewportGarble: false,
        scrollbackGarble: false,
      });
    } finally {
      await releaseStableDiverge(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });

  test('CHURN GUARD: a moving server fp (echo roundtrip) re-arms and never reports', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForStableDivergeReady(page, id);
    await freezeClock(page);
    try {
      const setup = await setupStableDivergedClaude(page, id);
      expect(setup.error).toBeFalsy();
      expect(setup.focused).toBe(true);

      // Move the server fp every beat — like a fresh heartbeat after each keystroke echo. The pair
      // never holds steady for the full window, so it must re-arm every time and never report.
      const beats = [];
      for (let i = 0; i < 3; i++) {
        beats.push(await stableDivergeBeat(page, id, { movingFp: 'MOVING_SERVER_FP_' + i }));
        await page.clock.runFor(700);   // 3 x 700ms => 2.1s total, past the 1800ms window
      }
      const result = await readStableDiverge(page, id);
      expect(beats.map((b) => b.armedPair && b.armedPair.server)).toEqual([
        'MOVING_SERVER_FP_0', 'MOVING_SERVER_FP_1', 'MOVING_SERVER_FP_2',
      ]);
      expect(result.rows).toHaveLength(0);
      expect(result.recoverySends).toBe(0);
    } finally {
      await releaseStableDiverge(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });

  test('FLAG OFF: CTM_CLAUDE_STABLE_DIVERGE_HEAL=false reports nothing', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForStableDivergeReady(page, id);
    await freezeClock(page);
    try {
      const setup = await setupStableDivergedClaude(page, id, { healFlag: false });
      expect(setup.error).toBeFalsy();
      expect(setup.focused).toBe(true);

      await stableDivergeBeat(page, id);
      await page.clock.runFor(1800);
      await stableDivergeBeat(page, id);
      const result = await readStableDiverge(page, id);
      expect(result.rows).toHaveLength(0);
      expect(result.recoverySends).toBe(0);
      expect(result.armedServerFp).toBe(null);   // the disabled path never even arms the memo
    } finally {
      await releaseStableDiverge(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });
});
