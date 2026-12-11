'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getTerminalText,
  installRenderIsolation,
  pauseAuthoritativeTerminalFrames,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Deferred terminal restore', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  // The xterm
  // "Restoring session output..." placeholder writer (`_writeRestorePlaceholder`) is deleted --
  // a resuming session shows only the centered `.snapshot-loading-overlay` cover. This helper
  // reproduces the SAME state the deleted writer used to establish (empty buffer,
  // `_restorePlaceholderActive` true) by setting the flag directly, so the rest of this suite's
  // assertions about what happens once that state is in place stay meaningful.
  async function forceRestorePlaceholder(page, sessionId) {
    await pauseAuthoritativeTerminalFrames(page);
    await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) throw new Error('session terminal missing');
      s.term.reset();
      s._restorePlaceholderActive = true;
      _forceTerminalPaint(s);
    }, sessionId);
  }

  // For a "plain" resume-loading state (SPAWNING/PREVIEW/SLOW/STREAMING/
  // STALLED — see `_isPlainResumeLoadingState`, public/js/terminal/runtime-20.js:393)
  // the redesign deliberately made the chip (`.resume-chip`) the SOLE narrator and stopped mounting the
  // full-cover `.snapshot-loading-overlay` at all (public/index.html:24140-24147: "content
  // already exists ... the chip alone is enough. Never install the blocking full-cover for
  // this case"). This fixture's synthetic `onSessionRestoreDeferred` call lands the session
  // in exactly that plain-loading state (confirmed live: resumeState.state === 'preview',
  // dismissBlocked: false), so the full cover never mounts — not a regression, the documented
  // intent. Re-targeted to the chip, which still carries the same "Resuming" narration
  // the deleted-overlay assertion was checking for.
  // These fixtures synthesize a server restore event against a session whose real process is alive and
  // idle. The live server keeps pushing its true verdict (`idle:no-agent`), and applyStreamStatus ->
  // _clearStreamRestoreState drops the synthetic `_restoreDeferredStarting` / `_restoreResuming` state
  // within ~1s -- before the chip's CHIP_REVEAL_MS (1000ms) narration timer fires (observed: state at
  // failure row=idle:no-agent, flags all false, chipCount 0; 5 of 20 runs). Mute inbound server
  // messages for the rest of the test so the state the test set up is the state it asserts on.
  async function muteLiveServerMessages(page) {
    await page.evaluate(() => { window._ctmState.ws.onmessage = () => {}; });
  }

  async function expectDeferredStartingNotice(page, sessionId) {
    const root = page.locator(`[id="term-${sessionId}"]`);
    const diag = async () => JSON.stringify(await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const rs = s && typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
      return {
        row: s && s._statusRow ? { status: s._statusRow.status, reason: s._statusRow.reason } : null,
        resumeState: rs && rs.state, chipCount: document.querySelectorAll(`[id="term-${sid}"] .resume-chip`).length,
        flags: s && { dStart: s._restoreDeferredStarting, resuming: s._restoreResuming, ph: s._restorePlaceholderActive, exited: s._exited },
      };
    }, sessionId));
    // No explicit deadlines: each wait reads the state its own assertion names (the chip's
    // visibility/text, the terminal text), bounded by the config's expect.timeout (60 s) and the
    // test's own timeout -- never a 5 s verdict that measures the host.
    try {
      await expect(root.locator('.resume-chip')).toBeVisible();
    } catch (error) {
      error.message += '\nSTATE AT FAILURE: ' + await diag();
      throw error;
    }
    await expect(root.locator('.resume-chip-text')).toContainText('Resuming');
    await expect.poll(() => getTerminalText(page, sessionId)).not.toContain('Session ready.');
  }

  async function expectDeferredPausedNotice(page, sessionId) {
    await expect.poll(() => getTerminalText(page, sessionId)).toContain('Terminal restore deferred.');
    await expect.poll(() => getTerminalText(page, sessionId)).not.toContain('Restoring session output');
    await expect.poll(() => getTerminalText(page, sessionId)).not.toContain('Session ready.');
  }

  test('cached-miss visible deferred restore replaces loading with starting state', async ({ page }) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    // A freshly created session may still be bootstrapping; its chip then narrates "Synchronizing terminal…"
    // instead of the synthetic restore (bootstrapUnavailable outranks it in _renderResumeChip). Let it settle first.
    await waitForTerminalActivationSettled(page, sid);

    await forceRestorePlaceholder(page, sid);
    await muteLiveServerMessages(page);

    const restoreState = await page.evaluate((sessionId) => {
      onSessionRestoreDeferred({ id: sessionId, cached: false, starting: true });
      const s = window._ctmState.sessions.get(sessionId);
      return !!(s && s._restoreDeferredStarting && s._restoreResuming && !s._restorePlaceholderActive);
    }, sid);

    expect(restoreState).toBe(true);
    await expectDeferredStartingNotice(page, sid);
  });

  test('non-visible deferred restore does not claim the session is ready', async ({ page }) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    await forceRestorePlaceholder(page, sid);

    await page.evaluate((sessionId) => {
      onSessionRestoreDeferred({ id: sessionId, cached: false, starting: false });
    }, sid);

    await expectDeferredPausedNotice(page, sid);
  });

  test('unpainted cached visible deferred restore still shows starting state', async ({ page }) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    // A freshly created session may still be bootstrapping; its chip then narrates "Synchronizing terminal…"
    // instead of the synthetic restore (bootstrapUnavailable outranks it in _renderResumeChip). Let it settle first.
    await waitForTerminalActivationSettled(page, sid);

    await forceRestorePlaceholder(page, sid);
    await muteLiveServerMessages(page);

    const restoreState = await page.evaluate((sessionId) => {
      onSessionRestoreDeferred({ id: sessionId, cached: true, starting: true });
      const s = window._ctmState.sessions.get(sessionId);
      return !!(s && s._restoreDeferredStarting && s._restoreResuming && !s._restorePlaceholderActive);
    }, sid);

    expect(restoreState).toBe(true);
    await expectDeferredStartingNotice(page, sid);
  });

  test('started deferred restore accepts input while waiting for provider output', async ({ page }) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    // A freshly created session may still be bootstrapping; its chip then narrates "Synchronizing terminal…"
    // instead of the synthetic restore (bootstrapUnavailable outranks it in _renderResumeChip). Let it settle first.
    await waitForTerminalActivationSettled(page, sid);

    await forceRestorePlaceholder(page, sid);

    await muteLiveServerMessages(page);
    const startedState = await page.evaluate((sessionId) => {
      const ws = window._ctmState.ws;
      const originalSend = ws.send.bind(ws);
      window.__deferredRestoreStartedInputs = [];
      ws.send = function(payload) {
        try {
          const msg = JSON.parse(payload);
          if (msg.type === 'input' && msg.id === sessionId) {
            window.__deferredRestoreStartedInputs.push(msg.data);
          }
        } catch {}
        return originalSend(payload);
      };
      onSessionRestoreStarted({ id: sessionId, cached: false });
      window._ctmSendToTerminal('x');
      const s = window._ctmState.sessions.get(sessionId);
      return !!(s && s._restoreDeferredReady && s._restoreResuming && !s._restorePlaceholderActive);
    }, sid);

    expect(startedState).toBe(true);
    const root = page.locator(`[id="term-${sid}"]`);
    // Same chip-only narration as expectDeferredStartingNotice above —
    // `onSessionRestoreStarted` also calls the gated `_showLoadingOverlay`, and this fixture
    // session's plain-loading resume state never mounts the full cover. The chip only becomes
    // visible once CHIP_REVEAL_MS (1000ms, resume-state.js:63) of elapsed resume time has
    // passed and its one-shot narration timer re-invokes `_renderResumeChip`. Measured live
    // (12-sample trace, 300ms apart) that the reducer's `chipVisible` flips true reliably at
    // ~1.2s — but Playwright's own locator polling round-trips over CDP every retry, and
    // under host load (observed 1-min load 16-30 during this pass) that polling starves the
    // page's own JS event loop of the CPU slice its setTimeout needs to fire on schedule.
    // Wait on the live reducer signal INSIDE the page (no CDP round trip per check) instead of
    // polling the DOM from outside, then assert the now-settled DOM directly.
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return !!s && _resumeStateForSession(s)?.chipVisible === true;
    }, sid);
    await expect(root.locator('.resume-chip')).toBeVisible();
    await expect(root.locator('.resume-chip-text')).toContainText('Resuming');
    await expect.poll(() => page.evaluate(() => window.__deferredRestoreStartedInputs || [])).toEqual(['x']);
    await expect.poll(() => page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return !!(s && !s._restoreStartupNoticeActive);
    }, sid)).toBe(true);
  });

  test('Claude startup warnings do not claim readiness before the interactive TUI frame arrives', async ({ page }, testInfo) => {
    const sid = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);
    const root = page.locator(`[id="term-${sid}"]`);
    // a runtime reset deleted activation V2 (CTM_TERMINAL_ACTIVATION_V2 /
    // TerminalActivationController); asserting the resume-state reducer has
    // settled instead.
    // Intent preserved: don't drive the simulated legacy restore events below until
    // this freshly-created session's terminal has actually finished activating.
    await waitForTerminalActivationSettled(page, sid);
    // This scenario owns the output sequence below. Suppress the fixture shell's
    // delayed keyframe so it cannot masquerade as the simulated Claude repaint.
    await pauseAuthoritativeTerminalFrames(page);

    // Bounded, READ-ONLY
    // per-input snapshots of the real restore/reducer/cover state, attached in `finally` so the
    // overlay assertion cannot suppress the evidence. No product function is wrapped or replaced;
    // NO terminal text is captured (counts/flags/scalars only).
    const diagRows = [];
    const capture = async (event) => {
      if (diagRows.length >= 100) return;
      try {
        diagRows.push(await page.evaluate(({ sessionId, eventLabel }) => {
          const s = window._ctmState.sessions.get(sessionId);
          if (!s) return { event: eventLabel, missing: 'session' };
          const numOrNull = (v) => (v === null || v === undefined || v === '' || typeof v === 'boolean') ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
          let signals = null; let rs = null; let painted = null; let rawMeaningful = null;
          try { signals = _resumeSignalsForSession(s); } catch (e) { /* missing: classified signals unavailable */ }
          try { rs = signals ? window.ResumeState.deriveResumeState(signals) : null; } catch (e) { /* missing: reducer state unavailable */ }
          try { painted = _hasPaintedCachedResumeSnapshot(s); } catch (e) { /* missing */ }
          try { rawMeaningful = _terminalBufferHasMeaningfulContent(s, 80); } catch (e) { /* missing */ }
          const cached = s._cachedSnapshot;
          return {
            event: eventLabel,
            sessionId,
            agentType: (s.meta && s.meta.agentType) || null,
            restoreGeneration: (signals && numOrNull(signals.processGeneration)) ?? null,
            resumeGeneration: numOrNull(s.resume && s.resume.generation),
            cachedRequested: s._resumeCachedSnapshotRequested === true,
            cachedPresent: !!cached,
            cachedInterim: cached ? cached.interim === true : null,
            cachedCols: numOrNull(s._cachedSnapshotCols),
            cachedRows: numOrNull(s._cachedSnapshotRows),
            cachedSource: s._snapshotRestoreLastAppliedSource || null,
            cachedAppliedAt: numOrNull(s._snapshotRestoreLastAppliedAt),
            hasPaintedCachedSnapshot: painted,
            rawMeaningful,
            classifiedMeaningful: signals ? signals.meaningfulContent === true : null,
            serverResumeLoading: signals ? signals.serverResumeLoading === true : null,
            inputReady: signals ? signals.inputReady : null,
            terminalInputDisabled: typeof s.term?.options?.disableStdin === 'boolean' ? s.term.options.disableStdin : null,
            resumePhase: (s.resume && s.resume.phase) || null,
            resumeRevision: numOrNull(s.resume && s.resume.revision),
            readyFrameAt: numOrNull(s._claudeTuiReadyFrameAt),
            startupNotice: s._restoreStartupNoticeActive === true,
            placeholder: s._restorePlaceholderActive === true,
            resumeBlocked: s._resumeBlocked === true,
            promptRequestPending: s._resumePromptRequestPending === true,
            dismissBlocked: rs ? rs.dismissBlocked === true : null,
            headerText: rs ? (rs.headerText || '') : null,
            chipText: rs ? (rs.chipText || '') : null,
            hasContentNow: rs ? rs.hasContentNow === true : null,
            overlayPresent: !!(s.container && s.container.querySelector('.snapshot-loading-overlay')),
            chipDomText: (s.container && s.container.querySelector('.resume-chip-text') && s.container.querySelector('.resume-chip-text').textContent) || null,
          };
        }, { sessionId: sid, eventLabel: event }));
      } catch (error) {
        diagRows.push({ event, missing: 'page-unavailable', reason: String((error && error.message) || error) });
      }
    };

    try {
      await capture('restore-started-before');
      const loadingProjection = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('session terminal missing');
        s.meta = { ...(s.meta || {}), agentType: 'claude' };
        onSessionRestoreStarted({ id: sessionId, cached: false });
        const projection = {
          schemaVersion: 2,
          generation: Number(s.resume?.generation || 0) + 1,
          revision: 1,
          bootEpoch: Number(s.resume?.bootEpoch || 0),
          phase: 'loading',
          inputReady: false,
        };
        onResumeState({ id: sessionId, resume: projection });
        return projection;
      }, sid);
      await capture('restore-started-after');
      await capture('startup-warning-before');
      await page.evaluate((sessionId) => {
        onOutput({
          id: sessionId,
          data: '\x1b[38;5;214mPermission allow rule (managed policy settings): '
            + 'Write(/tmp/**) is not matched by file permission checks.\x1b[0m\r\n',
        });
      }, sid);
      await capture('startup-warning-after');
      await expect.poll(() => page.evaluate((sessionId) => {
        const buffer = window._ctmState.sessions.get(sessionId)?.term?.buffer?.active;
        if (!buffer) return false;
        for (let row = 0; row < Math.min(buffer.length, 80); row += 1) {
          if (buffer.getLine(row)?.translateToString(true).includes('Permission allow rule')) return true;
        }
        return false;
      }, sid), { message: 'the injected startup warning was parsed by the terminal' }).toBe(true);
      await capture('startup-warning-parsed');

      // Once any paintable
      // bytes exist the full cover hands off to the corner chip by design, so there is NO
      // full-cover visibility assertion here. The contract this fixture owns is the honesty one:
      // while the server still reports the resume loading, the parsed startup warning must not
      // advance any readiness signal nor silence the resuming narration. Raw terminal input has
      // separate socket/route/PTY authority; a loading projection does not revoke a healthy route.
      // Poll a composed snapshot
      // so the single read cannot straddle an unrelated render tick.
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const signals = _resumeSignalsForSession(s);
        const rs = window.ResumeState.deriveResumeState(signals);
        return {
          readyFrameAt: Number(s._claudeTuiReadyFrameAt || 0),
          meaningful: signals.meaningfulContent,
          serverLoading: signals.serverResumeLoading,
          inputReady: signals.inputReady,
          inputEnabled: rs.inputEnabled,
          honestNarration: /Resuming|Synchronizing session/.test(
            [rs.headerText || '', rs.chipText || ''].join('\n'),
          ),
        };
      }, sid)).toEqual({
        readyFrameAt: 0,
        meaningful: false,
        serverLoading: true,
        inputReady: false,
        inputEnabled: false,
        honestNarration: true,
      });

      await capture('tui-frame-before');
      await page.evaluate((sessionId) => {
        onOutput({
          id: sessionId,
          data: '\x1b[?2026h\x1b[1;1H\x1b[2JClaude Code\x1b[24;1H\x1b[K> \x1b[?2026l',
        });
      }, sid);

      // The parsed interactive TUI frame is client-local evidence only: it proves the repaint
      // landed and the readiness detector fired, but the server still owns the resume lifecycle,
      // so loading must stay true and meaningful/inputReady must stay false until its authority
      // arrives (the onResumeState ready projection below).
      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const buffer = s && s.term && s.term.buffer && s.term.buffer.active;
        let bufferHasTui = false;
        if (buffer) {
          for (let row = 0; row < Math.min(buffer.length, 80); row += 1) {
            if (buffer.getLine(row)?.translateToString(true).includes('Claude Code')) {
              bufferHasTui = true;
              break;
            }
          }
        }
        const signals = _resumeSignalsForSession(s);
        return {
          readyFrameAt: Number(s._claudeTuiReadyFrameAt || 0) > 0,
          bufferHasTui,
          loading: signals.serverResumeLoading,
          meaningful: signals.meaningfulContent,
          inputReady: signals.inputReady,
        };
      }, sid)).toEqual({
        readyFrameAt: true,
        bufferHasTui: true,
        loading: true,
        meaningful: false,
        inputReady: false,
      });
      await capture('tui-frame-after');

      await page.evaluate(({ sessionId, projection }) => {
        onResumeState({
          id: sessionId,
          resume: { ...projection, revision: 2, phase: 'ready', inputReady: true },
        });
      }, { sessionId: sid, projection: loadingProjection });

      await expect.poll(() => page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const signals = _resumeSignalsForSession(s);
        const rs = window.ResumeState.deriveResumeState(signals);
        return {
          meaningful: signals.meaningfulContent,
          inputReady: signals.inputReady,
          state: rs.state,
        };
      }, sid)).toEqual({ meaningful: true, inputReady: true, state: 'live' });
      await capture('ready-projection-after');
      await expect(root.locator('.snapshot-loading-overlay')).toBeHidden();
    } finally {
      await capture('final-state');
      // Attach the exact snapshot unconditionally, even when an assertion above failed (the whole
      // point of the diagnostic). A closed/errored page can make the attachment fail: report that
      // separately rather than leaking a test failure.
      try {
        await testInfo.attach('deferred-restore-f3-state', {
          body: JSON.stringify({ rows: diagRows, captured: diagRows.length }, null, 2),
          contentType: 'application/json',
        });
      } catch (attachError) {
        console.log('deferred-restore-f3-state attachment unavailable: ' + String((attachError && attachError.message) || attachError));
      }
    }
  });
});
