// @ts-check
// Regression: after a CTM restart, an idle Claude session restored from a
// matched-dims snapshot could show a stale-width TUI frame (detached branch
// pill / doubled input border) that never self-healed, because the existing
// colDelta>0 corrective only fires on a dimension mismatch and an idle session
// emits no output to drive the reconcile loop. _maybeRedrawClaudeTuiAfterRestart
// re-uses the sanctioned `reflow`+redraw:true SIGWINCH primitive, once per Claude
// session per restart, scoped so the common tab-switch path is untouched.
// A route-live session's automatic reflow converts to a correlated keyframe
// recovery (_requestStateSyncAuthoritativeRecovery, token `authoritative-v2:...`)
// whose target grid is recorded on the pending recovery, instead of a raw
// `reflow` message -- the session created here is route-live, so this test
// drives and asserts that correlated-keyframe primitive.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, waitForTerminalActivationSettled, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Post-restart Claude stale-frame heal', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('fires one correlated keyframe recovery once per Claude session post-restart, with guards', async ({ page }) => {
    const id = await createSession(page, 'node', ['-e', 'console.log("RESTART_CORRELATED_ROUTE_READY"); setInterval(()=>{},1e9)']);
    await waitForTerminalOutput(page, 'RESTART_CORRELATED_ROUTE_READY', { sessionId: id });
    await waitForTerminalActivationSettled(page, id);
    await page.waitForFunction(sid => _stateSyncRouteOwnsRecovery(window._ctmState.sessions.get(sid)), id);

    const result = await page.evaluate(async (sid) => {
      const state = window._ctmState;
      const s = state.sessions.get(sid);
      if (!s || !s.term) return { error: 'no session/term' };
      state.activeTab = sid; // ensure the session is the visible/active one
      s.meta = s.meta || {};
      const originalAgent = s.meta.agentType;
      const originalPostRestart = state._postRestart;
      // Quiet writer baseline.
      if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; }

      // Capture outgoing restore requests (send is a top-level global).
      /** @type {any[]} */
      const sent = [];
      const origSend = window.send;
      let observeRecovery;
      const recoveryObserved = new Promise(resolve => { observeRecovery = resolve; });
      window.send = (/** @type {any} */ message) => {
        sent.push(message);
        if (message.type === 'keyframe-req' && /^authoritative-v2:/.test(String(message.requestToken || ''))) {
          const pending = s._stateSyncAuthoritativeRecovery;
          observeRecovery({ cols: pending?.cols, rows: pending?.rows, termCols: s.term.cols, termRows: s.term.rows });
        }
        return true;
      };
      const redraws = () => sent.filter(m => m && (
        (m.type === 'reflow' && m.redraw)
        || (m.type === 'keyframe-req' && /^authoritative-v2:/.test(String(m.requestToken || '')))
      )).length;

      // A matched-dims Claude prompt/footer TUI frame (box rule + ❯ prompt + footer).
      const claudeFrame =
        '────────────────────────────────────────\n' +
        '❯ \n' +
        '? for shortcuts';
      const msg = { id: sid, data: claudeFrame };

      const reset = (/** @type {string} */ agentType) => {
        s.meta.agentType = agentType;
        s._postRestartClaudeRedrawDone = false;
        s._postRestartRedrawPending = false;
        // A route-live session's recovery is now a correlated keyframe: under
        // the stubbed window.send below it never completes, so its own retry discipline would
        // otherwise fire again inside a LATER case's window.
        _clearStateSyncAuthoritativeRecovery(s);
      };

      try {
        // 1) Not post-restart → must not fire (tab-switch path untouched).
        state._postRestart = false;
        reset('claude');
        sent.length = 0;
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        const noRestartScheduled = s._postRestartRedrawPending;
        const afterNoRestart = redraws();

        // 2) Post-restart, Claude, quiet → exactly one; an immediate second call is
        //    swallowed by the one-shot flag.
        state._postRestart = true;
        reset('claude');
        sent.length = 0;
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        if (!s._postRestartRedrawPending) throw new Error('post-restart recovery was not scheduled');
        const observedGrid = await recoveryObserved;
        const afterRestart = redraws();
        const targetedDims = observedGrid.cols === observedGrid.termCols && observedGrid.rows === observedGrid.termRows;
        // A third call after completion still sends nothing (done flag persists).
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        const afterThird = redraws();

        // 3) Non-Claude session → must not fire (Claude-only scope).
        reset('codex');
        sent.length = 0;
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        const nonClaudeScheduled = s._postRestartRedrawPending;
        const afterNonClaude = redraws();

        // 4) Busy writer → must not fire (never SIGWINCH into an active stream).
        reset('claude');
        sent.length = 0;
        if (s.writer) s.writer.queue = 'pending-bytes';
        window._maybeRedrawClaudeTuiAfterRestart(s, msg);
        const busyScheduled = s._postRestartRedrawPending;
        const afterBusy = redraws();
        if (s.writer) s.writer.queue = '';

        return {
          afterNoRestart, afterRestart, afterThird, afterNonClaude, afterBusy,
          targetedDims, noRestartScheduled, nonClaudeScheduled, busyScheduled,
        };
      } finally {
        window.send = origSend;
        s.meta.agentType = originalAgent;
        state._postRestart = originalPostRestart;
        _clearStateSyncAuthoritativeRecovery(s);
      }
    }, id);

    expect(result.error).toBeFalsy();
    expect(result.afterNoRestart).toBe(0);   // tab-switch path untouched
    expect(result.afterRestart).toBe(1);     // one-shot fired exactly once
    expect(result.afterThird).toBe(1);       // not re-fired after completion
    expect(result.afterNonClaude).toBe(0);   // Claude-only
    expect(result.afterBusy).toBe(0);        // stream guard
    expect([result.noRestartScheduled, result.nonClaudeScheduled, result.busyScheduled]).toEqual([false, false, false]);
    expect(result.targetedDims).toBe(true);  // the recovery targets the terminal's current dims
  });
});
