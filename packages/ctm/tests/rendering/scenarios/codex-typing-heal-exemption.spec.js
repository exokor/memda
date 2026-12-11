// @ts-check
// Focused-typing render staleness on Codex: a just-typed command is not shown on the stale frame.
//
// Every keystroke stamps s._lastTerminalInputAt, so _terminalRecentUserInputActive stays true for
// 1500ms. The reconcile editing-defer (decide({userEditingWithFocus}) → 'defer') exists so a
// buffer-rewriting snapshot can't paint over a live composer. For CODEX that defer is exempted
// (mirroring Claude's stale-width exemption) because _maybeReconcile's only recovery would be the
// SIGWINCH redraw-reflow, which repaints the composer INCLUDING the in-progress draft (validated on
// real Codex 0.132.0 — the draft and keystrokes typed through the redraw survive intact).
//
// A later change made that verdict report-only: a confirmed Codex divergence records exactly ONE
// _maybeReconcile.codex terminal-render-divergence row and sends nothing (no reconcile, no
// reflow, no keyframe), so the stale frame stays until real output overwrites it. Non-Codex stays
// fully gated, and after the user stops the non-Codex plain reconcile stays deleted.
//
// Time is the Playwright mock clock, installed BEFORE navigation (the boot script's own timers must
// be virtual or runFor cannot reach them) and frozen only once the session's bootstrap/snapshot and
// writer are genuinely quiescent — so the two damping beats, the 1s persistence confirm and the
// 1500ms input hold are advanced deliberately instead of being raced with real sleeps.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation, waitForTerminalActivationSettled } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Slack over the page's own clock reading: the fake clock starts at the system time and keeps
// syncing to real time until it is paused, so pauseAt must never have to travel backwards.
const PAUSE_SLACK_MS = 1000;

// Real readiness BEFORE the clock is frozen: the repo's sanctioned "activation settled" signal (the
// resume-state reducer reached a settled state, no restore still scheduled), plus a genuinely
// quiescent bootstrap/snapshot and writer and a focused active terminal. Frozen any earlier, the
// damping gate's own `restoring` input would describe a restore still in flight. Nothing is forced
// false here.
async function waitForReconcileReady(page, sid) {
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

// Force the diverged scenario: quiescent writer, caught-up seqs and matching dims, so decide() can
// reach a verdict purely on the editing flag (the gate under test) and the damping gate sees an idle
// (not restoring) session. Installs the send spy, mutes the live heartbeat channel so a real fp/seq
// cannot legitimately restore the forced divergence mid-run, and clears this session's own
// diagnostic/damping/episode memos because the divergence is FORCED rather than observed.
async function setupDivergedSession(page, sid, { codex }) {
  return await page.evaluate(({ sid, codex }) => {
    const state = window._ctmState;
    const s = state.sessions.get(sid);
    if (!s || !s.term || !window.TerminalReconciler) return { error: 'no session/term/reconciler' };
    if (typeof window._ctmMaybeReconcile !== 'function') return { error: 'no _ctmMaybeReconcile' };
    if (codex) { s.agentType = 'codex'; s.meta = Object.assign({}, s.meta, { agentType: 'codex' }); }
    else { s.agentType = 'claude'; s.meta = Object.assign({}, s.meta, { agentType: 'claude' }); }
    state.activeTab = sid;
    if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; }
    s._reconcileInFlightUntil = 0; s._reconcileDivergedSince = 0; s._reconcileDivergedKey = null;
    s._claudeViewportGarbleSince = 0;
    s._localSeq = 5; s._serverSeq = 5;
    s._serverFpCols = s.term.cols; s._serverFpRows = s.term.rows;
    s._benignDivergeFp = null; s._codexReflowFailStreak = 0; s._codexReflowSettleAt = 0;
    s._codexReflowDivergeKey = null;
    s._activatedAt = 0; s._reconciledSinceActivation = true; s._activationHealPending = 0; // no activation grace in play
    s._reconcileChurn = null;
    s._terminalRenderDivergenceEpisodes = null;   // forced comparison: start with no open episode
    s._reconcileDampingState = null;              // ...and no inherited damping beat count
    s._lastTerminalReconcileProbe = null;
    window.CTM_ACTIVATION_RENDER_CHECK = true;
    s._serverFp = 'SERVER_FP_DIVERGED_' + String(window.TerminalReconciler.clientFingerprint(s.term));
    state.ws.__codexHealOrigOnMessage = state.ws.onmessage;
    state.ws.onmessage = () => {};
    window.__codexHealSent = [];
    window.__codexHealOrigSend = window.send;
    window.send = (m) => { try { window.__codexHealSent.push(m); } catch {} };
    return {
      ok: true,
      serverFp: s._serverFp,
      focused: (typeof _activeTerminalHasFocus === 'function') ? _activeTerminalHasFocus(s) : false,
    };
  }, { sid, codex });
}

// One beat of the SAME guarded path the product's own heartbeat/self-check drives. `stampInput`
// re-stamps the keystroke time off the frozen clock (the controlled typed stamp, so the 1500ms hold
// stays armed); `resetDiverged` drops the persistence memo so the next pair must re-confirm.
async function reconcileBeat(page, sid, reason, { stampInput = false, resetDiverged = false } = {}) {
  return await page.evaluate(({ id, why, stampInput, resetDiverged }) => {
    const s = window._ctmState.sessions.get(id);
    if (stampInput) s._lastTerminalInputAt = Date.now();
    if (resetDiverged) { s._reconcileDivergedSince = 0; s._reconcileDivergedKey = null; }
    window._ctmMaybeReconcile(s, id, why);
    const probe = s._lastTerminalReconcileProbe || null;
    return {
      probe: probe ? { reason: probe.reason, verdict: probe.verdict, action: probe.action } : null,
      divergedSince: Number(s._reconcileDivergedSince || 0),
      inputActive: !!_terminalRecentUserInputActive(s),
    };
  }, { id: sid, why: reason, stampInput, resetDiverged });
}

// Non-destructive read of everything the spy collected so far.
async function readHealSends(page, sid) {
  return await page.evaluate((id) => {
    const sent = window.__codexHealSent || [];
    const rowsFor = (site) => sent.filter((m) => m && m.type === 'client-diag' && m.id === id
      && m.event === 'terminal-render-divergence' && m.details && m.details.site === site).length;
    return {
      codexRows: rowsFor('_maybeReconcile.codex'),
      flashRows: rowsFor('_maybeReconcile.flash'),
      heals: sent.filter((m) => m && (m.type === 'reconcile' || (m.type === 'reflow' && m.redraw)) && m.id === id).length,
      recoverySends: sent.filter((m) => m && ['reconcile', 'reflow', 'keyframe-req'].includes(m.type) && m.id === id).length,
    };
  }, sid);
}

async function releaseHealSpy(page) {
  // Runs from each test's finally: the evidence was read by readHealSends before this clears it.
  try {
    await page.evaluate(() => {
      window.__codexHealSent = [];
      if (window.__codexHealOrigSend) window.send = window.__codexHealOrigSend;
      const ws = window._ctmState && window._ctmState.ws;
      if (ws && ws.__codexHealOrigOnMessage) ws.onmessage = ws.__codexHealOrigOnMessage;
    });
  } catch (_) { /* page already gone: nothing left to restore */ }
}

test.describe('Codex focused-typing render heal exemption', () => {
  test.beforeEach(async ({ page }) => {
    // Install the mock clock BEFORE navigation: the boot script's own timers must be virtual, or
    // runFor/fastForward cannot reach them (hot-cache-prune-triggers.spec.js documents the trap).
    await page.clock.install();
    await openCTM(page);
  });

  test('a diverged Codex frame while typing reports one divergence row and sends nothing', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForReconcileReady(page, id);
    await freezeClock(page);
    try {
      const setup = await setupDivergedSession(page, id, { codex: true });
      expect(setup.error).toBeFalsy();
      expect(setup.focused).toBe(true);

      // Continuously typing: each beat re-stamps the keystroke time off the frozen clock, so the
      // 1500ms input hold stays armed across the whole confirm window. Codex is exempt from the
      // editing-defer, so these beats reach a verdict instead of deferring.
      const beats = [];
      beats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));  // damping beat 1 -> damped-arm
      beats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));  // damping beat 2 -> persistence arm
      await page.clock.runFor(1200);                                                 // past the 1s confirm window
      beats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));  // confirm -> exactly one row
      await page.clock.runFor(1000);                                                 // inside the 12s codex reflow cooldown
      beats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));  // -> codex-skip, no duplicate
      await page.clock.runFor(500);
      beats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));  // ...and still no duplicate

      const result = await readHealSends(page, id);
      expect(beats.every((b) => b.inputActive)).toBe(true);   // we kept the input hold armed the whole time
      expect(beats[0].probe).toMatchObject({ action: 'damped-arm' });    // damping beat 1 arms only
      expect(beats[1].probe).toMatchObject({ action: 'arm' });           // 1s persistence gate arms
      expect(beats[2].probe).toMatchObject({ action: 'codex-reflow' });  // confirmed -> report the row
      expect(beats[3].probe).toMatchObject({ action: 'codex-skip' });    // inside the cooldown
      // Exactly one _maybeReconcile.codex row (a heal reports; it never sends) and NOT ONE
      // reconcile/reflow/keyframe send.
      expect(result.codexRows).toBe(1);
      expect(result.heals).toBe(0);
      expect(result.recoverySends).toBe(0);
    } finally {
      await releaseHealSpy(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });

  test('a diverged non-Codex frame defers while typing, then reports nothing, never sends', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'setInterval(()=>{},1e9)']);
    await waitForReconcileReady(page, id);
    await freezeClock(page);
    try {
      const setup = await setupDivergedSession(page, id, { codex: false });
      expect(setup.error).toBeFalsy();
      expect(setup.focused).toBe(true);

      // While typing, the buffer-rewriting reconcile MUST stay deferred (composer protection).
      const typingBeats = [];
      typingBeats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));
      await page.clock.runFor(300);
      typingBeats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));
      await page.clock.runFor(300);
      typingBeats.push(await reconcileBeat(page, id, 'selfcheck', { stampInput: true }));
      expect(typingBeats.every((b) => b.inputActive)).toBe(true);
      expect(typingBeats.every((b) => b.probe && b.probe.action === 'defer')).toBe(true);
      const midRun = await readHealSends(page, id);
      const healsWhileTyping = midRun.heals;
      const rowsWhileTyping = midRun.codexRows + midRun.flashRows;

      // Stop typing: once the 1500ms input hold expires the same path runs its beats to a verdict.
      await page.clock.runFor(1700);
      const stopped = await reconcileBeat(page, id, 'selfcheck', { resetDiverged: true });
      expect(stopped.inputActive).toBe(false);   // the hold really expired — no forced stamp
      await page.clock.runFor(1200);
      await reconcileBeat(page, id, 'selfcheck');
      await page.clock.runFor(1200);
      await reconcileBeat(page, id, 'selfcheck');
      const afterStop = await readHealSends(page, id);

      expect(healsWhileTyping).toBe(0);   // composer protection intact for non-Codex
      // The non-Codex plain reconcile send is deleted -- after the user stops nothing is sent,
      // the flash branch may report at most one divergence row, and none was reported while typing.
      expect(rowsWhileTyping).toBe(0);
      expect(afterStop.heals).toBe(0);
      expect(afterStop.codexRows + afterStop.flashRows).toBeLessThanOrEqual(1);
      expect(afterStop.recoverySends).toBe(0);
    } finally {
      await releaseHealSpy(page);
      await page.clock.resume();   // afterEach cleanup needs real timers (killTrackedSessions)
    }
  });
});
