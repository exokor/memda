// @ts-check
// When a PTY session exits, the user should continue to see the terminal output
// until they explicitly close the tab. Currently the client destroys both the
// terminal and container in onSessionsList() when the session vanishes from the
// server's list — producing a sudden blank screen the user reported.

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, switchTab, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Session exit visibility', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('after a session exits, its final output is still visible in the tab', async ({ page }) => {
    test.setTimeout(60000);

    // Stay alive for 4s then exit — long enough for createSession to settle
    const sid = await createSession(page, 'node', ['-e',
      `process.stdout.write('===VISIBLE_BEFORE_EXIT===\\nLINE_1\\nLINE_2\\n');
       setTimeout(()=>process.exit(0), 4000);`]);
    await waitForTerminalOutput(page, '===VISIBLE_BEFORE_EXIT===', { sessionId: sid });

    // Confirm baseline: terminal + container exist
    const before = await page.evaluate((id) => {
      // @ts-ignore
      const s = window._ctmState.sessions.get(id);
      return { termExists: !!(s && s.term), containerExists: !!document.querySelector(`[id="term-${id}"]`) };
    }, sid);
    expect(before.termExists, 'baseline term exists').toBe(true);
    expect(before.containerExists, 'baseline container exists').toBe(true);

    // Stay on this tab while the process exits. Wait on the state the assertions below read — the
    // session's own exited verdict as rendered by its status tag — rather than a fixed 7 s budget for
    // the 4 s process exit + broadcast debounce.
    const statusTag = page.locator(`#session-list .session-item[data-session-id="${sid}"] .status-tag`);
    await expect(statusTag).toHaveText('Exited');

    // At this point, in buggy behavior: terminal/container destroyed, buffer empty.
    const after = await page.evaluate((id) => {
      // @ts-ignore
      const state = window._ctmState;
      const s = state.sessions.get(id);
      const container = document.querySelector(`[id="term-${id}"]`);
      return {
        sessionExists: !!s,
        termExists: !!(s && s.term),
        containerExists: !!container,
        activeTab: state.activeTab,
      };
    }, sid);
    console.log('post-exit diag:', JSON.stringify(after));

    const text = await getTerminalText(page, sid);
    console.log('post-exit text:', text.slice(0, 200));

    // Either:
    //   (a) Session state preserved: user can still see the exit-banner + output
    //   (b) Session destroyed (current buggy behavior): empty buffer, no container
    if (!after.containerExists || !after.termExists) {
      console.log('[MISFORM] Session destroyed — user lost visibility of exited session');
    }
    expect(after.containerExists, 'container should persist after exit').toBe(true);
    expect(after.termExists, 'terminal should persist after exit').toBe(true);
    expect(text, 'final output visible').toContain('VISIBLE_BEFORE_EXIT');

    const statusText = await statusTag.textContent();
    expect(statusText, 'exited tab should not stay in stale Waiting state').toBe('Exited');
  });

  // Was `test.skip` ("... Flaky with the shared dev-server harness — the second createSession's
  // first PTY output (===DYING_TAB===) doesn't always propagate within 10s ..."). Two findings when
  // this was un-skipped:
  //  1. The stated cause is stale. The "10 s" was the `timeout: 10000` budget on the waits, which
  //     the render lane replaced
  //     with waits on the exact conditions read below. The waits are deterministic now.
  //  2. Un-skipping exposes a REAL product gap, not a harness race: a session that exits while its
  //     tab is NOT the active one never delivers an exit verdict to this client. Measured here: the
  //     server sends no `exit` frame for the dying session, only a session-list delta that omits it,
  //     and the client then disposes the session (public/index.html:24271). The `exit` frame is
  //     addressed to `session.clients` (lib/session-create/response.js:1016-1027,
  //     server/parts/53-restore-task.js:752), and switching tabs removes this socket from that list
  //     (lib/ws/lifecycle.js:494 _viewLoseId). The same body without the `switchTab(alive)` below
  //     does receive `{"type":"exit"}` and passes. Left un-skipped on purpose: the gap is exercised
  //     (red) instead of hidden, and the repair is a product change (deliver the exit verdict to a
  //     socket that has left the session, or preserve a vanished-but-exited row).
  test('multi-tab: one session exits while another is active, does not affect other', async ({ page }) => {
    test.setTimeout(60000);

    // Long-lived tab
    const alive = await createSession(page, 'node', ['-e',
      `process.stdout.write('===ALIVE_TAB===\\n'); setInterval(()=>{}, 3600000);`]);
    await waitForTerminalOutput(page, '===ALIVE_TAB===', { sessionId: alive });

    // Short-lived tab that waits a bit before exiting
    const dying = await createSession(page, 'node', ['-e',
      `process.stdout.write('===DYING_TAB===\\n'); setTimeout(()=>process.exit(0), 4000);`]);
    await waitForTerminalOutput(page, '===DYING_TAB===', { sessionId: dying });

    // Stay on alive while dying exits — wait on the dying session's own exited verdict (the status
    // tag the exit path renders) instead of a fixed 7 s budget.
    await switchTab(page, alive);
    await expect(page.locator(`#session-list .session-item[data-session-id="${dying}"] .status-tag`)).toHaveText('Exited');

    // Alive tab should be intact
    const aliveText = await getTerminalText(page, alive);
    expect(aliveText, 'alive tab intact').toContain('===ALIVE_TAB===');

    // Switch to dying — its output should still be readable. Wait on the exact text the assertion
    // below reads rather than a 1 s budget.
    await switchTab(page, dying);
    await waitForTerminalOutput(page, '===DYING_TAB===', { sessionId: dying });
    const dyingDiag = await page.evaluate((id) => {
      // @ts-ignore
      const s = window._ctmState.sessions.get(id);
      const container = document.querySelector(`[id="term-${id}"]`);
      return {
        sessionExists: !!s,
        containerExists: !!container,
      };
    }, dying);
    console.log('dying tab diag:', JSON.stringify(dyingDiag));
    const dyingText = await getTerminalText(page, dying);
    console.log('dying tab text:', dyingText.slice(0, 200));
    expect(dyingDiag.containerExists, 'dying tab container still exists').toBe(true);
    expect(dyingText, 'dying tab output visible').toContain('===DYING_TAB===');
  });
});
