// @ts-nocheck
// Regression test for: "Idle for 8 days" compact banner appearing on a session
// that is actively running / recently produced output.
//
// Root cause: showCompactBannerIfStale computed idle from s.meta.lastActivity
// ONLY. That field is NOT bumped by live agent/PTY output (onOutput updates
// s._lastAgentOutputAt instead), so a long-lived session whose persisted
// meta.lastActivity is days-stale read as "idle N days" even while streaming.
// Fix: use the same activeSessionAgentOutputAtMs(s) signal the session list
// uses, and never show the banner for a running/waiting/resuming session.

const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;

// A freshly-created PTY session holds "running" status for a few seconds after
// its initial output. Wait for the real status to settle rather than guessing a fixed delay.
// NOTE: this wait is NOT the verdict input any more -- it only settles the session. Each case
// pins the status row it is measured against inside runBannerCheck (forceIdle/forceRunning),
// because this wait can also be satisfied in the pre-first-output window (the session reads
// 'idle' before its first output is classified) and a later live read would then report
// 'running' — that freshness-vs-liveness gap is the recorded flake.
async function waitForIdleStatus(page, sid) {
  await page.waitForFunction((id) => {
    const s = window._ctmState?.sessions?.get(id);
    if (!s || typeof getSessionStatus !== 'function') return false;
    return getSessionStatus(s).cls === 'idle';
  }, sid);
}

// Drive showCompactBannerIfStale with a controlled session state and report
// whether the banner appeared plus the resolved status.
async function runBannerCheck(page, sid, mutate) {
  return page.evaluate(({ sid, mutate }) => {
    const st = window._ctmState;
    const s = st.sessions.get(sid);
    if (!s || !s.container) return { error: 'no-session-or-container' };

    // Reset to a clean, quiet baseline so each case is deterministic.
    s._lastAgentOutputAt = 0;
    s._lastOutputAt = 0;
    if (s.meta) {
      delete s.meta.lastAgentOutputAt;
      delete s.meta.lastMeaningfulActivityAt;
      delete s.meta.lastPtyActivity;
      delete s.meta.fileModifiedAt;
      delete s.meta.modifiedAt;
      delete s.meta.timestamp;
    }
    if (s._statusRow) s._statusRow.lastAgentOutputAt = 0;
    // Clear any banner + dismissal bookkeeping from a previous case.
    const old = s.container.querySelector('.compact-banner');
    if (old) old.remove();
    if (typeof _compactDismissed !== 'undefined') _compactDismissed.delete(sid);

    // Apply the case-specific mutation.
    const now = Date.now();
    const m = mutate || {};
    if (m.metaLastActivityAgoMs != null && s.meta) {
      s.meta.lastActivity = now - m.metaLastActivityAgoMs;
      // sessionRecency() reads only lastAgentOutputAt (meta + the live
      // _statusRow), falling back to lastMeaningfulActivityAt then createdAt -- never lastActivity.
      // Seed those so "genuinely idle" is stated in the signal the banner reads.
      s.meta.lastAgentOutputAt = now - m.metaLastActivityAgoMs;
      s.meta.lastMeaningfulActivityAt = now - m.metaLastActivityAgoMs;
      if (s._statusRow) s._statusRow.lastAgentOutputAt = now - m.metaLastActivityAgoMs;
    }
    if (m.metaCreatedAtAgoMs != null && s.meta) {
      // activeSessionAgentOutputAtMs also falls back to meta.createdAt; a
      // genuinely old idle session was created long ago too.
      s.meta.createdAt = now - m.metaCreatedAtAgoMs;
    }
    if (m.liveAgentOutputAgoMs != null) {
      s._lastAgentOutputAt = now - m.liveAgentOutputAgoMs;
      // the live clock sessionRecency() reads is the status row's lastAgentOutputAt.
      if (s.meta) s.meta.lastAgentOutputAt = now - m.liveAgentOutputAgoMs;
      if (s._statusRow) s._statusRow.lastAgentOutputAt = now - m.liveAgentOutputAgoMs;
    }
    if (m.forceRunning) {
      // The verdict comes from SessionPhase.renderFromRow(s._statusRow), so drive the status row.
      applyStatusRow(s, { status: 'running', statusReason: 'turn:compact-banner-test', verdictAt: now, statusTimestamp: now });
      s._lastOutputAt = now;
    }
    if (m.forceIdle) {
      // Same seam, other verdict: the status gate below is a PRECONDITION of the idle cases, not
      // their subject, so pin it to the row this case is measured against instead of sampling the
      // live status twice. A freshly created PTY session is briefly 'idle' before its first output
      // is classified, so waitForIdleStatus() can resolve in that window and a later
      // getSessionStatus() read would report the 'running' row that landed in between (the
      // recorded flake: expect(received).not.toBe("running"),/11-07).
      applyStatusRow(s, { status: 'idle', statusReason: 'turn:compact-banner-test', verdictAt: now, statusTimestamp: now });
    }

    const statusCls = (typeof getSessionStatus === 'function') ? getSessionStatus(s).cls : null;
    const lastAct = (typeof activeSessionAgentOutputAtMs === 'function') ? activeSessionAgentOutputAtMs(s) : null;
    showCompactBannerIfStale(sid, s);
    const banner = s.container.querySelector('.compact-banner');
    const text = banner ? banner.querySelector('.compact-msg')?.textContent || '' : '';
    return { hasBanner: !!banner, statusCls, text, lastActAgoMs: lastAct ? now - lastAct : null };
  }, { sid, mutate });
}

test.describe('Compact banner uses live activity signal, not stale meta.lastActivity', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('stale meta.lastActivity + recent live output → NO banner (the reported bug)', async ({ page }) => {
    test.setTimeout(60000);
    // A quiet session that emits once then idles, so status settles to idle and
    // the status gate does NOT mask the signal we are testing.
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("ready\\n"); setInterval(()=>{},60000)']);
    await waitForIdleStatus(page, sid);

    const res = await runBannerCheck(page, sid, {
      metaLastActivityAgoMs: EIGHT_DAYS_MS, // persisted metadata is 8 days stale
      liveAgentOutputAgoMs: 1000,           // but the agent produced output 1s ago
      forceIdle: true,                      // the status gate is driven, never sampled live
    });
    expect(res.error).toBeUndefined();
    // The fix: live output (_lastAgentOutputAt) wins, so no stale idle banner.
    expect(res.statusCls).not.toBe('running');
    expect(res.hasBanner, `banner text was: ${res.text}`).toBe(false);
  });

  test('stale meta.lastActivity + no live activity anywhere → banner STILL shows', async ({ page }) => {
    test.setTimeout(60000);
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("ready\\n"); setInterval(()=>{},60000)']);
    await waitForIdleStatus(page, sid);

    const res = await runBannerCheck(page, sid, {
      metaLastActivityAgoMs: EIGHT_DAYS_MS, // genuinely idle: meta is the newest signal
      metaCreatedAtAgoMs: EIGHT_DAYS_MS,    // old session: createdAt fallback is old too
      // no liveAgentOutputAgoMs → activeSessionAgentOutputAtMs falls back to meta
      forceIdle: true,                      // the status gate is driven, never sampled live
    });
    expect(res.error).toBeUndefined();
    expect(res.statusCls).not.toBe('running');
    expect(res.hasBanner).toBe(true);
    expect(res.text).toMatch(/Idle for .* days/);
  });

  test('running session → NO banner regardless of stale timestamps (status gate)', async ({ page }) => {
    test.setTimeout(60000);
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("ready\\n"); setInterval(()=>{},60000)']);
    // Same settle as the two cases above -- the session's own status reaching idle, an event --
    // rather than a fixed 2500 ms. The `running` verdict this case asserts is driven by the
    // forceRunning mutation in runBannerCheck (applyStatusRow), never by how long we waited.
    await waitForIdleStatus(page, sid);

    const res = await runBannerCheck(page, sid, {
      metaLastActivityAgoMs: EIGHT_DAYS_MS,
      forceRunning: true,
    });
    expect(res.error).toBeUndefined();
    // Only meaningful if we actually achieved running status.
    expect(res.statusCls).toBe('running');
    expect(res.hasBanner).toBe(false);
  });

  test('authoritative resume removes a visible stale banner without raw PTY output', async ({ page }) => {
    const after = await page.evaluate(() => {
      const id = 'compact-banner-resume-contract';
      const container = document.createElement('div');
      document.body.appendChild(container);
      const session = {
        container,
        meta: { agentType: 'shell' },
        _waitingForInput: false,
      };
      window._ctmState.sessions.set(id, session);
      const banner = document.createElement('div');
      banner.className = 'compact-banner';
      session.container.prepend(banner);
      session._bannerCleared = false;
      try {
        onSessionResumed({ id, timestamp: Date.now(), source: 'test-resume' });
        return { hasBanner: !!session.container.querySelector('.compact-banner') };
      } finally {
        window._ctmState.sessions.delete(id);
        container.remove();
      }
    });

    expect(after.hasBanner).toBe(false);
  });

  test('Compact button delegates one /compact submission to submitPrompt', async ({ page }) => {
    const submissions = await page.evaluate(async () => {
      const id = 'compact-banner-submit-contract';
      const staleAt = Date.now() - (2 * 24 * 60 * 60 * 1000);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const session = {
        container,
        meta: { agentType: 'shell', lastActivity: staleAt, createdAt: staleAt },
        _serverLiveStatus: 'idle',
        _serverLiveStatusAt: Date.now(),
      };
      window._ctmState.sessions.set(id, session);
      // prompt-submission-client.js:143: Compact goes through submit-prompt, not raw input + '\r'.
      // The contract under test is UI delegation: the rendered button must call the session's one
      // prompt-submission seam exactly once, with the command text and its source. No transport is faked.
      const originalSubmit = window.submitPrompt;
      const sent = [];
      let signalSubmitted;
      const submitted = new Promise((resolve) => { signalSubmitted = resolve; });
      window.submitPrompt = async (submitId, text, options) => {
        sent.push({ id: submitId, text, source: options?.source });
        signalSubmitted();
        // Truthful stub: the delegation contract is the call, not a fabricated transport result.
        return { status: 'sent' };
      };
      try {
        showCompactBannerIfStale(id, session);
        const button = container.querySelector('.compact-banner button');
        if (!button) throw new Error('compact banner button was not rendered');
        button.click();
        // Explicit completion signal from the spy -- no wall-clock settle.
        await submitted;
      } finally {
        window.submitPrompt = originalSubmit;
        window._ctmState.sessions.delete(id);
        _compactDismissed.delete(id);
        container.remove();
      }
      return sent;
    });

    expect(submissions).toEqual([{ id: 'compact-banner-submit-contract', text: '/compact', source: 'command' }]);
  });
});
