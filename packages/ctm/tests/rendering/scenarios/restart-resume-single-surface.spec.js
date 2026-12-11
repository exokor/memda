'use strict';

const { test, expect } = require('@playwright/test');
const { installSeededRowsRewrite } = require('../helpers/session-row-rewrite');
const { installSessionListObserver } = require('../helpers/session-list-frames');
const {
  openCTM,
  createSession,
  getTerminalText,
  installRenderIsolation,
  pauseAuthoritativeTerminalFrames,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// A resuming
// session must show exactly one loading surface -- the centered
// `.snapshot-loading-overlay` cover. The xterm-buffer "Restoring session output..."
// placeholder text is a second, redundant surface and must never be written.
test.describe('Restart resume shows a single loading surface', () => {
  let rowsById;
  test.beforeEach(async ({ page }) => {
    rowsById = new Map();
    await installSeededRowsRewrite(page, rowsById);
    await installSessionListObserver(page);
    await openCTM(page);
  });

  test('deferred interim snapshot paint shows only the centered cover', async ({ page }, testInfo) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    const proof = { fields: { resumeLoading: true } };
    let primaryError = null;
    rowsById.set(sid, proof.fields);
    try {
      proof.ownedFrame = await page.evaluate((sessionId) => new Promise((resolve) => {
        const observer = window.__ctmSessionListObserver;
        const stop = observer.onFrame((frame) => {
          const row = frame.sessions?.find(item => item.id === sessionId);
          if (row?.resumeLoading !== true) return;
          stop();
          resolve({ type: frame.type, listSeq: frame.listSeq, row });
        });
        window._ctmState.ws.send(JSON.stringify({ type: 'list' }));
      }), sid);
      await page.waitForFunction((id) => {
        const session = window._ctmState.sessions.get(id);
        return session?.resumeLoading === true && session.meta?.resumeLoading === true;
      }, sid);
    await pauseAuthoritativeTerminalFrames(page);
    await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('session terminal missing');
      window.__ctmRestartOverlayOriginal = {
        pending: s._terminalBootstrapPending, resuming: s._restoreResuming,
        placeholder: s._restorePlaceholderActive,
      };
      // Clear the buffer so _terminalBufferHasMeaningfulContent is false and
      // onSnapshot's msg.interim branch takes the "no current content" path
      // (_showLoadingOverlay) that used to also write the xterm restore placeholder.
      s.term.reset();
      s._restorePlaceholderActive = false;
      // A real stale-grid interim snapshot arrives while the resume bootstrap is
      // still pending -- keep that precondition so _showLoadingOverlay doesn't take
      // its "already resolved" early-dismiss branch and the cover actually mounts.
      s._terminalBootstrapPending = true;
      s._restoreResuming = true;
      // pauseAuthoritativeTerminalFrames() (above) replaced the global `onSnapshot` with a
      // wrapper that no-ops while window.__ctmRenderTestAuthoritativeFramesPaused is true (it
      // exists to swallow REAL incoming frames from the live PTY). Calling `onSnapshot(...)`
      // directly here hits that same paused wrapper and silently drops this simulated interim
      // snapshot too -- the overlay never mounts and the test times out. Call the saved
      // original handler so this synthetic snapshot actually reaches onSnapshot's own logic.
      const _deliverSnapshot = window.__ctmRenderTestOriginalOnSnapshot || onSnapshot;
      _deliverSnapshot({
        type: 'snapshot', id: sessionId, data: 'RAW', interim: true,
        ptyCols: s.term.cols, ptyRows: s.term.rows,
      });
    }, sid);

    await page.evaluate((sessionId) => new Promise((resolve) => {
      const observer = window.__ctmSessionListObserver;
      const stop = observer.onFrame((frame) => {
        if (!frame.sessions?.some(row => row.id === sessionId && row.resumeLoading === true)) return;
        stop();
        resolve();
      });
      window._ctmState.ws.send(JSON.stringify({ type: 'list' }));
    }), sid);
    const root = page.locator(`[id="term-${sid}"]`);
    await expect(root.locator('.snapshot-loading-overlay')).toBeVisible();

    const text = await getTerminalText(page, sid);
    expect(text).not.toContain('Restoring session output');
    expect(text).not.toContain('Terminal restore failed');
    proof.afterAssertions = await page.evaluate((id) => {
      const session = window._ctmState.sessions.get(id);
      return { metaLoad: session.meta.resumeLoading, localLoad: session.resumeLoading,
        overlayCount: session.container.querySelectorAll('.snapshot-loading-overlay').length,
        resumeState: window.ResumeState.deriveResumeState(_resumeSignalsForSession(session)) };
    }, sid);
    expect(proof.afterAssertions.metaLoad).toBe(true);
    expect(proof.afterAssertions.localLoad).toBe(true);
    expect(proof.afterAssertions.overlayCount).toBe(1);
    expect(proof.afterAssertions.resumeState.dismissBlocked).toBe(true);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      rowsById.delete(sid);
      try {
        await page.evaluate((id) => {
          const session = window._ctmState.sessions.get(id);
          const original = window.__ctmRestartOverlayOriginal;
          if (session && original) {
            session._terminalBootstrapPending = original.pending;
            session._restoreResuming = original.resuming;
            session._restorePlaceholderActive = original.placeholder;
          }
          delete window.__ctmRestartOverlayOriginal;
          window._ctmState.ws.send(JSON.stringify({ type: 'list' }));
        }, sid);
        await page.waitForFunction((id) => {
          const session = window._ctmState.sessions.get(id);
          return session && session.resumeLoading !== true && session.meta?.resumeLoading !== true;
        }, sid);
        proof.teardownCleared = true;
      } catch (error) { proof.teardownError = String(error?.stack || error); }
      try {
        await testInfo.attach('owned-resume-row.json', {
          body: JSON.stringify(proof, null, 2), contentType: 'application/json',
        });
      } catch (error) { if (!primaryError) throw error; }
      if (!primaryError) expect(proof.teardownError).toBeUndefined();
    }
  });
});
