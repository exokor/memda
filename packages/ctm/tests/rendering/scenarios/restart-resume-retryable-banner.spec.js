// @ts-check
'use strict';

// A retryable session-restore-failed must keep the single loading cover up (never paint the red
// "Terminal restore failed." banner), and once a banner IS painted (unmapped/non-retryable code),
// it must be retractable -- the next live output forces a full reset instead of leaving the red
// lines to linger under fresh bytes.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Restart-resume: retryable session-restore-failed keeps the loading cover', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('retryable failure mounts the cover with retry narration and never paints the red banner', async ({ page }) => {
    test.setTimeout(60000);

    // No stdout write yet -- an empty buffer is what a retryable failure during the initial
    // launch attempt actually looks like (nothing paintable exists yet), which is exactly the
    // case the resume-state ladder's dismiss-authority (`dismissBlocked`) keeps the MINIMAL
    // full cover mounted for, instead of downgrading to the corner chip.
    const sessionId = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    const result = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s) throw new Error('session missing');
      // Mirror the real-world precondition: a retryable restore failure fires while the server
      // has this session mid-resume (resumeLoading), which is what keeps the resume-state ladder
      // from treating the cover as dismissible.
      s.resumeLoading = true;
      // needsAttach belongs to the create/attach ladder (true until the first attach request is
      // sent, which under host load can still be pending here). The handler's contract is only
      // that it never touches it, so sample before and after within one synchronous block.
      const needsAttachBefore = s.needsAttach;
      window.onSessionRestoreFailed({
        id: sid,
        retryable: true,
        code: 'launch_timeout',
        attempt: 1,
        maxAttempts: 3,
        message: 'timed out, retrying',
      });
      const overlay = document.getElementById('term-' + sid)?.querySelector('.snapshot-loading-overlay');
      const label = overlay?.querySelector('.snapshot-loading-text');
      return {
        overlayPresent: !!overlay,
        labelText: label ? label.textContent : null,
        needsAttachBefore,
        needsAttach: s.needsAttach,
        narration: s._restoreRetryNarration ? { ...s._restoreRetryNarration } : null,
      };
    }, sessionId);

    expect(result.overlayPresent).toBe(true);
    expect(result.labelText).toBe('Preparing session… retry 1 of 3');
    expect(result.needsAttach).toBe(result.needsAttachBefore);
    // The narration now also carries an `at` stamp (used to
    // self-heal a stranded narration in the degrade tick) -- assert the other fields plus shape.
    expect(result.narration).toMatchObject({ attempt: 1, maxAttempts: 3, code: 'launch_timeout' });
    expect(typeof result.narration.at).toBe('number');

    const text = await getTerminalText(page, sessionId);
    expect(text).not.toContain('Terminal restore failed');
  });

  test('a painted banner is retractable -- the next live output forces a full reset', async ({ page }) => {
    test.setTimeout(60000);

    const marker = 'RETRACTABLE_BANNER_KEEP_CURRENT';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write("${marker}\\n"); setInterval(()=>{},60000)`]);
    await waitForTerminalOutput(page, marker, { sessionId });

    await page.evaluate((sid) => {
      // Non-retryable, unmapped code -- the existing red-banner path, now flagged retractable.
      window.onSessionRestoreFailed({ id: sid, retryable: false, code: 'some_unmapped_code', message: 'boom' });
    }, sessionId);

    const afterBanner = await getTerminalText(page, sessionId);
    expect(afterBanner).toContain('Terminal restore failed');
    const bannerFlagSet = await page.evaluate((sid) => !!window._ctmState.sessions.get(sid)._restoreFailureBannerActive, sessionId);
    expect(bannerFlagSet).toBe(true);

    const freshMarker = 'AFTER_BANNER_LIVE_BYTES';
    await page.evaluate((args) => {
      window.onOutput({ id: args.sid, data: args.marker + '\r\n' });
    }, { sid: sessionId, marker: freshMarker });

    await waitForTerminalOutput(page, freshMarker, { sessionId });
    const afterLiveOutput = await getTerminalText(page, sessionId);
    expect(afterLiveOutput).not.toContain('Terminal restore failed');
    expect(afterLiveOutput).toContain(freshMarker);
    const bannerFlagCleared = await page.evaluate((sid) => !!window._ctmState.sessions.get(sid)._restoreFailureBannerActive, sessionId);
    expect(bannerFlagCleared).toBe(false);
  });
});
