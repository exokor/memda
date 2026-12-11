'use strict';

// Saved local-copy lifecycle only: a pending request protects the copy; explicit local
// consumption refreshes its expiry; an idle unused copy is released. Authoritative ANSI
// snapshots must never be replaced by this plain-text copy merely because it is longer.
// That contract is exercised through onSnapshot in tab-switch-idempotency.spec.js.

const { test, expect } = require('@playwright/test');
const { installSessionListObserver } = require('../helpers/session-list-frames');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  pauseAuthoritativeTerminalFrames,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const MARKER = '===SAVED_SCROLLBACK_READY===';

function mockProgram() {
  return `process.stdout.write("${MARKER}\\n"); setInterval(() => {}, 60000);`;
}

test.describe('Saved-scrollback release: anchor to last use, never release under a pending snapshot', () => {
  test.beforeEach(async ({ page }) => {
    await installSessionListObserver(page);
    await openCTM(page);
  });

  test('a pending snapshot protects the local copy and explicit consumption refreshes its expiry', async ({ page }, testInfo) => {
    const sid = await createSession(page, 'node', ['-e', mockProgram()]);
    await waitForTerminalOutput(page, MARKER, { sessionId: sid });
    // Wait for the real current-socket projection before owning the local buffer.
    await page.waitForFunction((id) => {
      const state = window._ctmState;
      const session = state?.sessions.get(id);
      return !!session?.term && session._terminalBootstrapPending !== true
        && Number(session._stateSyncSequenceSocketGeneration || 0) > 0
        && session._stateSyncSequenceSocketGeneration === state._socketGeneration;
    }, sid);
    const capturedFrame = await page.evaluate((sessionId) => new Promise((resolve) => {
      const observer = window.__ctmSessionListObserver;
      const ws = window._ctmState.ws;
      let rawFull = null;
      let rawText = '';
      let resolvedFull = null;
      const finishCapture = () => {
        if (!rawFull || !resolvedFull || resolvedFull.listSeq !== rawFull.listSeq) return;
        unsubscribe();
        ws.removeEventListener('message', onMessage);
        const resolved = JSON.parse(JSON.stringify(resolvedFull));
        window.__ctmSavedScrollbackAuthoritativeFrame = resolved;
        resolve({ rawText, rawFull, resolved,
          rowsEqual: JSON.stringify(rawFull.sessions) === JSON.stringify(resolved.sessions),
          containsRealId: resolved.sessions.some(row => row.id === sessionId) });
      };
      const onMessage = (event) => {
        let message;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        if (message.type === 'sessions' && message.sessions?.some(row => row.id === sessionId)) {
          rawFull = message;
          rawText = String(event.data);
          finishCapture();
        }
      };
      const unsubscribe = observer.onFrame((message) => {
        if (message.type !== 'sessions' || !message.sessions.some(row => row.id === sessionId)) return;
        resolvedFull = message;
        finishCapture();
      });
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ type: 'list' }));
    }), sid);
    await testInfo.attach('authoritative-frame-capture.json', {
      body: JSON.stringify(capturedFrame, null, 2), contentType: 'application/json',
    });
    expect(capturedFrame.rowsEqual).toBe(true);
    expect(capturedFrame.containsRealId).toBe(true);
    await pauseAuthoritativeTerminalFrames(page);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState && window._ctmState.sessions.get(sessionId);
      if (!s || !s.term || typeof _runSavedScrollbackReleaseSweep !== 'function'
          || typeof _restoreSavedScrollbackText !== 'function') {
        return { error: 'missing terminal or saved-scrollback helpers' };
      }

      // No id renaming here. The client now reconciles `state.sessions` against the server's own
      // session list on every `sessions` / `sessions-delta` message
      // (public/js/core/session-list-delta-client.js, CTMSessionListDelta.resolveMessage ->
      // onSessionsList): an id the server does not list is disposed, and a server session with no
      // client entry is re-created through _ensureTerminalSessionClientShape (runtime-20.js:1457) ->
      // createTerminal, which *replaces the session object*. So a private-id copy is not isolation —
      // it makes the app evict the copy and rebuild the real id with a different object, and every
      // later read of `s` then describes an object no sweep iterates. Instead: keep the app's own
      // entry, and stage every field read/write inside one synchronous block so no frame or timer
      // can land between the setup and the sweep call it is measuring.
      const out = {};
      const eligibility = () => {
        try {
          const ownedRegistered = window._ctmState.sessions.get(s._id) === s;
          return {
            ownedKey: s._id,
            ownedRegistered,
            realRegistered: window._ctmState.sessions.get(sessionId) === s,
            hasTerminal: !!s.term, needsTerminal: !!s.needsTerminal,
            needsAttach: !!s.needsAttach, placeholder: !!s._restorePlaceholderActive,
            pending: s._snapshotPending, interimPending: s._snapshotInterimPendingAt,
            meaningful: ownedRegistered ? _terminalBufferHasMeaningfulContent(s, 80) : null,
            meaningfulUnavailable: ownedRegistered ? null : 'owned session pruned; terminal may be disposed',
            now: Date.now(), capturedAt: s._savedScrollbackCapturedAt,
            usedAt: s._savedScrollbackUsedAt, delay: SAVED_SCROLLBACK_RELEASE_DELAY_MS,
          };
        } catch (error) { return { probeError: String(error?.stack || error) }; }
      };
      try {
        // Build distinctive "fuller" content directly (the equivalent of what
        // _captureTerminalScrollbackForRestore() would have captured from a real,
        // busy terminal at dispose time) and write it straight into the buffer.
        const EARLY_LINE_COUNT = 80;
        const fullLines = [];
        for (let i = 0; i < EARLY_LINE_COUNT; i++) {
          fullLines.push(`EARLY_LINE_${String(i).padStart(3, '0')} padding text well above the guard threshold`);
        }
        const fullText = fullLines.join('\r\n');

        s.term.reset();
        await new Promise((resolve) => {
          s.term.write(fullText + '\r\n', resolve);
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const buf = s.term.buffer.active;
        const writtenLines = [];
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          if (line) writtenLines.push(line.translateToString(true));
        }
        const writtenText = writtenLines.join('\r\n');
        out.fullTextHasEarlyLine = writtenText.includes('EARLY_LINE_000');

        s._savedScrollbackText = fullText;
        s._savedScrollbackStats = null;
        s._savedScrollbackUsedAt = 0;
        // Fresh anchor first: the app's own 2 s release sweep (public/index.html:9814) is running
        // against this very session in the background, and it must not be able to release the copy
        // while the awaits below hand the event loop back to it. The stale value this test wants is
        // applied synchronously, immediately before the sweep call it measures.
        s._savedScrollbackCapturedAt = Date.now();
        s.needsTerminal = false;
        s.needsAttach = false;
        s._restorePlaceholderActive = false;
        s._snapshotPending = null;
        s._snapshotInterimPendingAt = 0;

        // --- AC-R3a: a pending snapshot blocks the sweep, even though capturedAt alone
        // is already stale. This is the exact race: activation cleared needsAttach while
        // the server snapshot for it is still outstanding. ---
        s._savedScrollbackCapturedAt = Date.now() - 8100;
        s._snapshotPending = Date.now();
        _runSavedScrollbackReleaseSweep();
        out.survivedSweepWhilePending = !!s._savedScrollbackText;

        // Exercise the explicit local-copy consumer, not an authoritative snapshot.
        await new Promise((resolve) => {
          _restoreSavedScrollbackText(s, () => resolve());
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const bufAfter = s.term.buffer.active;
        const linesAfter = [];
        for (let i = 0; i < bufAfter.length; i++) {
          const line = bufAfter.getLine(i);
          if (line) linesAfter.push(line.translateToString(true));
        }
        out.textAfterRestore = linesAfter.join('\n');
        out.savedContentRestored = out.textAfterRestore.includes('EARLY_LINE_000');

        // Snapshot request for this activation is done now.
        s._snapshotPending = null;
        s._snapshotInterimPendingAt = 0;

        // --- AC-R3b: with no pending snapshot and left alone >8s past the LATER of
        // capture and last-use, the saved text IS released — the sweep must keep
        // working, not turn into "never release". ---
        const anchorNow = Math.max(Number(s._savedScrollbackCapturedAt || 0), Number(s._savedScrollbackUsedAt || 0));
        out.usedAtWasStamped = anchorNow > 0 && anchorNow > (Date.now() - 8100);
        // Keep the anchor FRESH across the replay below. The app's own 2 s release sweep
        // (public/index.html:9809 setInterval) iterates this very session object, so an already
        // stale anchor would let the APP release the copy during the await -- a pass this AC's
        // staged sweep call never earned. The stale anchor is applied synchronously, below, on the
        // same tick as the sweep being measured.
        s._savedScrollbackCapturedAt = Date.now();
        s._savedScrollbackUsedAt = Date.now();
        // Replay the exact solicited authoritative frame after all local writes.
        // The real inventory owns membership; the sweep must still see this fixture.
        out.beforeReplay = eligibility();
        try {
          const frame = window.__ctmSavedScrollbackAuthoritativeFrame;
          out.replayedFrame = JSON.parse(JSON.stringify(frame));
          await onSessionsList(frame);
        } catch (error) { out.replayError = String(error?.stack || error); }
        out.afterReplay = eligibility();
        // The replay hands the loop back to the app: onSessionsList's own row path can re-arm the
        // very guard fields this AC stages (its restoreDeferred branch sets needsAttach = true,
        // public/index.html:24482) and the sweep skips a session with needsAttach / needsTerminal /
        // _restorePlaceholderActive / a pending snapshot set. A guard re-armed during the await
        // would leave the copy unreleased, so the sweep must not race the replay. Re-stage everything this AC
        // means to hold INSIDE ONE SYNCHRONOUS BLOCK with the sweep call, so no frame, timer or
        // reconcile turn can land between the staged state and the verdict.
        s.needsTerminal = false;
        s.needsAttach = false;
        s._restorePlaceholderActive = false;
        s._snapshotPending = null;
        s._snapshotInterimPendingAt = 0;
        s._savedScrollbackCapturedAt = Date.now() - 8100;
        s._savedScrollbackUsedAt = Date.now() - 8100;
        out.stagedForSweep = eligibility();
        _runSavedScrollbackReleaseSweep();
        out.afterSweep = eligibility();
        out.releasedWhenIdleAndNoPending = s._savedScrollbackText === null;
      } finally {
        out.stillRegistered = window._ctmState.sessions.get(sessionId) === s;
        s._snapshotPending = null;
        s._snapshotInterimPendingAt = 0;
      }
      return out;
    }, sid);

    await testInfo.attach('saved-scrollback-replay-proof.json', {
      body: JSON.stringify(result, null, 2), contentType: 'application/json',
    });
    expect(result.replayError).toBeUndefined();
    expect(result.beforeReplay.probeError).toBeUndefined();
    expect(result.afterReplay.probeError).toBeUndefined();
    expect(result.afterSweep.probeError).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.stillRegistered, 'the lifecycle fixture keeps its real registered session').toBe(true);
    expect(result.fullTextHasEarlyLine).toBe(true);

    // AC-R3a
    expect(result.survivedSweepWhilePending,
      'release sweep must not clear saved scrollback while a snapshot is pending, even if '
      + 'capturedAt alone looks stale').toBe(true);
    expect(result.savedContentRestored, 'explicit local consumption reads the retained copy').toBe(true);
    expect(result.usedAtWasStamped,
      'consuming/re-validating the saved text must stamp _savedScrollbackUsedAt so the '
      + 'sweep anchors to last use, not stale capture time').toBe(true);

    // AC-R3b — the sweep still works when it should.
    expect(result.releasedWhenIdleAndNoPending,
      'with no pending snapshot and no use for >8s, the saved text must still be released — '
      + 'the fix must not turn the sweep into "never release"').toBe(true);
  });
});
