// @ts-check
'use strict';

// The client half of the restart-codex launch-gate deadline / server-owned retry. The restore
// narration must say what the server is actually waiting on -- the launch-plan
// step it timed out in, or the MCP-gateway wait phase -- and a narration old enough that the
// server must have lost this session (no terminating notice ever arrived) must become the honest
// red failure banner instead of a permanently black cover. The cases below map 1:1 to the
// acceptance criteria; the second variant is for the content-present (chip-only) session,
// where the cover-guarded `_degradeTick` never runs.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getTerminalText,
  installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');
const { extractFunctionSource } = require('../../helpers/source-slice.js');
const fs = require('node:fs');
const path = require('node:path');

installRenderIsolation(test);

const dashboardSource = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'public', 'index.html'),
  'utf8'
);

test.describe('Restart-resume: narration detail (mcp-wait / lastStep) and stale-narration honesty', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('retryable failure with detail.lastStep renders the timed-out step, no red banner, no outgoing wire traffic', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    await page.evaluate(() => {
      window.__wp3OutgoingSends = [];
      const originalSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function patchedSend(payload) {
        try {
          const message = JSON.parse(String(payload));
          window.__wp3OutgoingSends.push(message);
        } catch { /* non-JSON control frame -- not one of the restore/attach messages we assert on */ }
        return originalSend.call(this, payload);
      };
    });

    const result = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) throw new Error('session missing');
      s.resumeLoading = true;
      window.onSessionRestoreFailed({
        id: sid,
        retryable: true,
        code: 'launch_timeout',
        attempt: 1,
        maxAttempts: 4,
        message: 'timed out, retrying',
        detail: { lastStep: 'codexHealth' },
      });
      const overlay = document.getElementById('term-' + sid)?.querySelector('.snapshot-loading-overlay');
      const label = overlay?.querySelector('.snapshot-loading-text');
      return {
        overlayPresent: !!overlay,
        labelText: label ? label.textContent : null,
        narration: s._restoreRetryNarration ? { ...s._restoreRetryNarration } : null,
      };
    }, sessionId);

    expect(result.overlayPresent).toBe(true);
    expect(result.labelText).toContain('retry 1 of 4 (timed out in codexHealth)');
    expect(result.narration).toMatchObject({ attempt: 1, maxAttempts: 4, lastStep: 'codexHealth' });

    const text = await getTerminalText(page, sessionId);
    expect(text).not.toContain('Terminal restore failed');

    // No outgoing attach/wake nudge -- these handlers only ever render what the server told them.
    const outgoing = await page.evaluate(() => window.__wp3OutgoingSends);
    const badTypes = new Set(['terminal-restore-request', 'wake-session', 'attach']);
    expect(outgoing.some((m) => badTypes.has(m && m.type))).toBe(false);
  });

  test('mcp-wait deferred notice adds the wait suffix, keeps the cover mounted, keeps the narration', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    const result = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) throw new Error('session missing');
      s.resumeLoading = true;
      // The failure first, so this is a realistic in-flight retry, then the server's
      // mcp-wait progress notice while it waits on the gateway before attempt 2 even starts.
      window.onSessionRestoreFailed({
        id: sid,
        retryable: true,
        code: 'launch_timeout',
        attempt: 1,
        maxAttempts: 4,
        message: 'timed out, retrying',
      });
      window.onSessionRestoreDeferred({
        id: sid,
        starting: true,
        attempt: 1,
        maxAttempts: 4,
        source: 'prepare-retry',
        phase: 'mcp-wait',
        waitedMs: 6000,
      });
      const overlay = document.getElementById('term-' + sid)?.querySelector('.snapshot-loading-overlay');
      const label = overlay?.querySelector('.snapshot-loading-text');
      return {
        overlayPresent: !!overlay,
        labelText: label ? label.textContent : null,
        narration: s._restoreRetryNarration ? { ...s._restoreRetryNarration } : null,
      };
    }, sessionId);

    expect(result.overlayPresent).toBe(true);
    expect(result.labelText).toContain('waiting for MCP gateway (6 s)');
    expect(result.narration).toMatchObject({ attempt: 1, maxAttempts: 4, phase: 'mcp-wait', waitedMs: 6000 });

    const text = await getTerminalText(page, sessionId);
    expect(text).not.toContain('Terminal restore failed');
  });

  test('a stale narration becomes the honest failure banner, not a black cover', async ({ page }) => {
    test.setTimeout(60000);

    await page.clock.install();

    const sessionId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    // createSession waits for the tab and xterm DOM, not the initial bootstrap.
    // Settle that real activation before modeling a server that sends no more
    // restore notices, or a late creation frame can overwrite the test banner.
    await waitForTerminalActivationSettled(page, sessionId);

    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) throw new Error('session missing');
      // Deliberately NOT s.resumeLoading = true here (unlike the precondition above): that flag
      // is server-authoritative and only cleared by a later server message, which this scenario
      // never sends ("no further message arrives"). The retryable-failure branch
      // below already mounts the cover via its own {resuming:true} opt, so it isn't needed to get
      // the cover up, and leaving it true would permanently veto _dismissLoadingOverlay's
      // dismiss-blocked check regardless of this fix -- a test artifact, not the bug under test.
      // A small maxAttempts keeps the stale threshold (max(1,maxAttempts)*60000ms) short enough
      // to fast-forward through in one shot.
      window.onSessionRestoreFailed({
        id: sid,
        retryable: true,
        code: 'launch_timeout',
        attempt: 1,
        maxAttempts: 2,
        message: 'timed out, retrying',
      });
    }, sessionId);

    // No further server message ever arrives (the scenario: a socket drop mid-retry).
    // Fast-forward the virtual clock well past the 2*60000ms stale threshold; this also fires
    // every intermediate 15s _degradeTick re-arm in order, exactly like real elapsed time would.
    await page.clock.fastForward(150000);

    const result = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const overlay = document.getElementById('term-' + sid)?.querySelector('.snapshot-loading-overlay');
      return { overlayPresent: !!overlay, needsAttach: s.needsAttach };
    }, sessionId);

    expect(result.overlayPresent).toBe(false);
    expect(result.needsAttach).toBe(true);
    // The failure banner is queued through xterm's asynchronous write callback;
    // the virtual-clock jump settles the lifecycle timer, not that buffer write.
    try {
      await expect.poll(() => getTerminalText(page, sessionId), { timeout: 0 })
        .toContain('Terminal restore failed');
    } catch (error) {
      const state = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          bannerActive: s?._restoreFailureBannerActive,
          needsAttach: s?.needsAttach,
          retryNarration: s?._restoreRetryNarration,
          frameContentV2: s?._stateSyncFrameContentV2,
          blockedReason: s?._stateSyncV2TerminalWriteBlockedReason,
          syntheticBlocked: s?._codexSyntheticMaintenanceBlockedLast,
          agentType: s?.agentType || s?.meta?.agentType,
        };
      }, sessionId);
      throw new Error(`restore banner did not reach xterm: ${JSON.stringify(state)}; ${error.message}`);
    }
  });

  test('a content-present session (chip-only, no cover) still self-heals a stale narration into the honest failure banner', async ({ page }) => {
    test.setTimeout(60000);

    await page.clock.install();

    const sessionId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    await waitForTerminalActivationSettled(page, sessionId);

    // Same scenario as the case above (a retryable notice whose terminating notice never arrives),
    // but on a session that ALREADY has content to show. That is the chip-only mount path:
    // `_showLoadingOverlay` deliberately installs no full cover, so the cover-guarded
    // `_degradeTick` can never run its narration branch -- the retryable notice arms the bounded
    // per-session watchdog (`s._restoreNarrationStaleTimer`) instead, and THAT must reach the same
    // conversion. Content is forced through the real predicate (`promptPreviews` ->
    // `hasHistorySnapshot` -> `hasContentNow`) rather than being left to whatever the activation
    // happened to leave in the buffer, so this path is pinned, not race-dependent.
    const armed = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) throw new Error('session missing');
      s.promptPreviews = [{ text: 'prior turn', role: 'user' }];
      window.onSessionRestoreFailed({
        id: sid,
        retryable: true,
        code: 'launch_timeout',
        attempt: 1,
        maxAttempts: 2,
        message: 'timed out, retrying',
      });
      return {
        overlayPresent: !!(s.container && s.container.querySelector('.snapshot-loading-overlay')),
        narration: !!s._restoreRetryNarration,
        watchdogArmed: !!s._restoreNarrationStaleTimer,
      };
    }, sessionId);

    // The UX is unchanged: no cover for a content-present session...
    expect(armed.overlayPresent).toBe(false);
    // ...but the bounded self-heal is armed for it, so the case is reachable without a cover.
    expect(armed.narration).toBe(true);
    expect(armed.watchdogArmed).toBe(true);

    // No further server message ever arrives (the scenario: a socket drop mid-retry).
    await page.clock.fastForward(150000);

    const result = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const overlay = s.container && s.container.querySelector('.snapshot-loading-overlay');
      return {
        overlayPresent: !!overlay,
        needsAttach: s.needsAttach,
        narration: !!s._restoreRetryNarration,
      };
    }, sessionId);

    expect(result.overlayPresent).toBe(false);
    expect(result.needsAttach).toBe(true);
    expect(result.narration).toBe(false);
    // The failure banner is queued through xterm's asynchronous write callback (see above); poll
    // on the condition itself with the helper's default guard rather than a short literal deadline.
    try {
      await expect.poll(() => getTerminalText(page, sessionId))
        .toContain('Terminal restore failed');
    } catch (error) {
      const state = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          bannerActive: s?._restoreFailureBannerActive,
          needsAttach: s?.needsAttach,
          retryNarration: s?._restoreRetryNarration,
          watchdogArmed: s?._restoreNarrationStaleTimer,
          promptPreviews: Array.isArray(s?.promptPreviews) ? s.promptPreviews.length : null,
        };
      }, sessionId);
      throw new Error(`cover-less restore banner did not reach xterm: ${JSON.stringify(state)}; ${error.message}`);
    }
  });

  test('structural -- onSessionRestoreFailed, onSessionRestoreDeferred and the _degradeTick body never send an attach/wake/retry-timer', async ({ page }) => {
    const forbidden = [
      '_sendTerminalRestoreRequest(',
      'wakeSession(',
      'autoStartRestore',
      'retryAfterMs',
    ];

    const onSessionRestoreFailedSrc = extractFunctionSource(dashboardSource, 'onSessionRestoreFailed', { kind: 'function' }).text;
    const onSessionRestoreDeferredSrc = extractFunctionSource(dashboardSource, 'onSessionRestoreDeferred', { kind: 'function' }).text;
    const degradeTickSrc = extractFunctionSource(dashboardSource, '_degradeTick', { kind: 'arrow' }).text;

    for (const token of forbidden) {
      expect(onSessionRestoreFailedSrc, `onSessionRestoreFailed must not contain ${token}`).not.toContain(token);
      expect(onSessionRestoreDeferredSrc, `onSessionRestoreDeferred must not contain ${token}`).not.toContain(token);
      expect(degradeTickSrc, `_degradeTick must not contain ${token}`).not.toContain(token);
    }
  });
});
