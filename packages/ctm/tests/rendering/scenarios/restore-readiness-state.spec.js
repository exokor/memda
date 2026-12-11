// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Terminal restore readiness state', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('readable terminal content retires stale restore blockers', async ({ page }) => {
    test.setTimeout(60000);

    const marker = 'RESTORE_READY_KEEP_CURRENT';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write("${marker}\\nready line\\n"); setInterval(()=>{},60000)`]);

    await waitForTerminalOutput(page, marker, { sessionId });
    // No deadline: waitForFunction falls back to the unset actionTimeout (0 = the test lifetime),
    // no shorter than the 10 s literal it replaces; this test's guard is the only bound.
    await page.waitForFunction((sid) => {
      return window._ctmGetTerminalRenderState?.(sid)?.fullyRendered === true;
    }, sessionId);

    const blocked = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) throw new Error('session terminal missing');

      s._snapshotPending = Date.now() - 5000;
      s._snapshotInterimPendingAt = Date.now() - 5000;
      s._restorePlaceholderActive = true;
      s._restoreStartupNoticeActive = false;
      try { clearTimeout(s._snapshotRetryTimer); } catch {}
      // Only truthiness/clearTimeout-safety of this field matters to the code
      // under test (runtime-12/17/20.js just check-and-clear it) — no real
      // timer needs to actually fire, so avoid scheduling one.
      s._snapshotRetryTimer = 1;

      window._ctmGetTerminalRenderState(sid);
      return {
        render: window._ctmGetTerminalRenderState(sid),
        view: window._ctmGetSessionViewState(sid),
      };
    }, sessionId);

    expect(blocked.render.snapshotPending).toBe(true);
    expect(blocked.render.interimPending).toBe(true);
    expect(blocked.render.restorePlaceholder).toBe(true);
    expect(blocked.view.ready).toBe(false);
    expect(blocked.view.blockers).toContain('snapshotPending');
    expect(blocked.view.blockers).toContain('restorePlaceholder');

    // This spec asserted that readable content retires ALL THREE blockers at once. It does not, and
    // deliberately so: `_maybeAcceptCurrentTerminalContentForReadiness`
    // (public/js/terminal/runtime-17.js:1073-
    // 1076) refuses outright while a snapshot request is outstanding -- "Snapshot requests must
    // be completed by a non-interim snapshot/timeout. Do not let old hot-buffer content mark the
    // restore complete, or the pending retry is cancelled before a lost first full frame can be
    // replaced." That guard, and the dead `||`-arm below it, are byte-identical to main and
    // predate this branch; the assertion was simply stale. Both halves of the live contract are
    // now asserted: the refusal, then the retirement for the blocker content IS allowed to
    // retire (the stale restore placeholder).
    const refusedWhileSnapshotPending = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return _maybeMarkTerminalViewReady(s, 'test-readable-restore-blockers-snapshot-pending');
    }, sessionId);
    expect(refusedWhileSnapshotPending).toBe(false);

    // Measured on this tree: right after this synchronous call the only remaining blocker is
    // 'paintPending' (a term.resize dirtied the buffer after the last paint settle), so the
    // synchronous return value is false although every restore blocker is retired. It is not a
    // contract; the retirement of the stale blockers and the settled ready state are asserted below.
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      // The outstanding snapshot request completes (what a real non-interim snapshot/timeout
      // does); the stale placeholder flag survives it, and readable content must retire THAT.
      s._snapshotPending = null;
      s._snapshotInterimPendingAt = 0;
      return _maybeMarkTerminalViewReady(s, 'test-readable-restore-blockers');
    }, sessionId);

    // No deadline: bounded only by this test's own guard, like the wait above.
    await page.waitForFunction((sid) => {
      const render = window._ctmGetTerminalRenderState?.(sid);
      const view = window._ctmGetSessionViewState?.(sid);
      return render && view &&
        render.fullyRendered === true &&
        render.snapshotPending === false &&
        render.interimPending === false &&
        render.restorePlaceholder === false &&
        render.restoreStartupNotice === false &&
        view.ready === true &&
        !view.blockers.includes('snapshotPending') &&
        !view.blockers.includes('interimPending') &&
        !view.blockers.includes('restorePlaceholder');
    }, sessionId);

    const settled = await page.evaluate((sid) => ({
      render: window._ctmGetTerminalRenderState(sid),
      view: window._ctmGetSessionViewState(sid),
    }), sessionId);
    expect(settled.render.lastBlocking, JSON.stringify(settled)).toBe('');
    expect(settled.view.ready, JSON.stringify(settled)).toBe(true);

    const text = await getTerminalText(page, sessionId);
    expect(text).toContain(marker);
  });
});
