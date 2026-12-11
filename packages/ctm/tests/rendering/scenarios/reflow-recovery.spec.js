// @ts-check
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText,
  sendInput, installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The Reflow toolbar button was removed; drive the same client restore request
// (`_sendTerminalRestoreRequest(id, 'reflow', ...)`) the automatic resize paths use.
// Since the delivery-path reset, a session whose state-sync route owns
// recovery turns that request into a forced resize plus ONE token-correlated `keyframe-req`
// (`_requestStateSyncAuthoritativeRecovery`); the legacy `reflow` wire message is no longer sent.
const AUTHORITATIVE_TOKEN = 'authoritative-v2:';
async function requestReflow(page, sid) {
  await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    window._sendTerminalRestoreRequest(id, 'reflow', {
      cols: s.term.cols,
      rows: s.term.rows,
      redraw: true,
    });
  }, sid);
}

test.describe('Reflow recovery', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('active Codex tab auto-recovers after output budget drops terminal frames', async ({ page }) => {
    test.setTimeout(45000);

    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY\\r\\n');
      process.stdin.resume();
      setInterval(() => {}, 60000);
    `], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'READY', { sessionId: sid });
    await expect.poll(() => page.evaluate((sessionId) => (
      _stateSyncRouteOwnsRecovery(window._ctmState.sessions.get(sessionId))
    ), sid)).toBe(true);

    // the dropped-output fact makes ONE token-correlated keyframe request
    // (no `reflow` message); the server's keyframe carrying that token settles the obligation.
    await page.evaluate(({ sessionId, token }) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      window.__budgetRecoveryOriginalSend = window.send;
      window.__budgetRecoveryRequests = [];
      window.__budgetRecoveryLegacyReflows = [];
      window.send = function(msg) {
        if (msg && msg.id === sessionId && msg.type === 'reflow') window.__budgetRecoveryLegacyReflows.push(msg);
        if (msg && msg.id === sessionId && msg.type === 'keyframe-req'
            && String(msg.requestToken || '').startsWith(token)) {
          window.__budgetRecoveryRequests.push({ ...msg, at: Date.now() });
        }
        return window.__budgetRecoveryOriginalSend(msg);
      };
      onTerminalDirty({
        id: sessionId,
        reason: 'output-budget',
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
      });
    }, { sessionId: sid, token: AUTHORITATIVE_TOKEN });

    await expect.poll(() => page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return {
        requests: window.__budgetRecoveryRequests.length,
        legacyReflows: window.__budgetRecoveryLegacyReflows.length,
        pending: !!s._stateSyncAuthoritativeRecovery,
        needs: !!(s && (s._needsAuthoritativeSnapshot || s._serverDroppedOutput || s.writer?._queueTruncated)),
      };
    }, sid), { message: 'the dropped-output fact makes exactly one token-correlated keyframe request' })
      .toEqual({ requests: 1, legacyReflows: 0, pending: false, needs: false });

    await page.evaluate(() => {
      window.send = window.__budgetRecoveryOriginalSend;
      delete window.__budgetRecoveryOriginalSend;
    });
  });

  test('dirty Codex recovery requests one keyframe at once and keeps the typed draft', async ({ page }) => {
    test.setTimeout(45000);

    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY\\r\\n› \\r\\ngpt-5.5 xhigh fast - ~/example/project\\r\\n');
      process.stdin.resume();
      setInterval(() => {}, 60000);
    `], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'READY', { sessionId: sid });
    await expect.poll(() => page.evaluate((sessionId) => (
      _stateSyncRouteOwnsRecovery(window._ctmState.sessions.get(sessionId))
    ), sid)).toBe(true);

    await page.evaluate(({ sessionId, token }) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      window.__typingRecoveryOriginalSend = window.send;
      window.__typingRecoveryRequests = [];
      window.send = function(msg) {
        if (msg && msg.id === sessionId && msg.type === 'keyframe-req'
            && String(msg.requestToken || '').startsWith(token)) {
          window.__typingRecoveryRequests.push({ ...msg, at: Date.now() });
        }
        return window.__typingRecoveryOriginalSend(msg);
      };
    }, { sessionId: sid, token: AUTHORITATIVE_TOKEN });

    await page.locator(`[id="term-${sid}"] .xterm-screen`).click({ position: { x: 24, y: 24 } });
    await page.keyboard.type('draft-in-progress', { delay: 10 });

    // The dropped-output fact is a client-known state, so the request goes out
    // immediately through the one pinned call -- it no longer waits for typing to finish.
    await page.evaluate((sessionId) => {
      onTerminalDirty({
        id: sessionId,
        reason: 'output-budget',
        socketGeneration: Number(window._ctmState._socketGeneration || 0),
      });
    }, sid);

    await expect.poll(() => page.evaluate(() => window.__typingRecoveryRequests.length), { message: 'the dirty recovery requests one keyframe at once' }).toBe(1);
    const afterRequest = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return {
        draft: s._terminalInputDraft?.text || '',
      };
    }, sid);
    expect(afterRequest.draft).toContain('draft-in-progress');
    await expect.poll(() => page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return !!s._stateSyncAuthoritativeRecovery;
    }, sid), { message: 'the keyframe request settles the authoritative-recovery obligation' }).toBe(false);
    expect(await page.evaluate(() => window.__typingRecoveryRequests.length)).toBe(1);

    await page.evaluate(() => {
      window.send = window.__typingRecoveryOriginalSend;
      delete window.__typingRecoveryOriginalSend;
    });
  });

  test('does not clear the current terminal before a replacement snapshot arrives', async ({ page }) => {
    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('REFLOW_SAFE_MARKER\\n> ');
      process.stdin.setEncoding('utf8');
      process.stdin.resume();
      process.stdin.on('data', (chunk) => {
        process.stdout.write('echo:' + String(chunk).trim() + '\\n> ');
      });
      setInterval(() => {}, 60000);
    `]);
    await waitForTerminalOutput(page, 'REFLOW_SAFE_MARKER', { sessionId: sid });
    await expect.poll(() => page.evaluate((id) => (
      _stateSyncRouteOwnsRecovery(window._ctmState.sessions.get(id))
    ), sid)).toBe(true);

    await page.evaluate(() => {
      window.__reflowSafeOriginalSend = window.send;
      window.__reflowSafeSwallowed = [];
      window.send = function(msg) {
        // the restore request is a token-correlated keyframe-req now.
        if (msg && msg.type === 'keyframe-req' && String(msg.requestToken || '').startsWith('authoritative-v2:')) {
          window.__reflowSafeSwallowed.push(msg);
          return true;
        }
        return window.__reflowSafeOriginalSend(msg);
      };
    });

    await requestReflow(page, sid);
    // Causal barrier, not a delay: the recovery request is a synchronous client action, so
    // the later ordered events are the client's own recorded obligation and the transport call it
    // made. A premature clear of the terminal would be a render action, and two animation frames
    // run after that call (the barrier helpers/terminal-helpers.js:71 uses), so the marker read
    // below is taken on the settled state rather than on a fixed 300 ms hope.
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return window.__reflowSafeSwallowed.length === 1 && !!s?._stateSyncAuthoritativeRecovery;
    }, sid);
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    let text = await getTerminalText(page, sid);
    expect(text).toContain('REFLOW_SAFE_MARKER');

    await page.evaluate(() => {
      window.send = window.__reflowSafeOriginalSend;
      delete window.__reflowSafeOriginalSend;
    });
    await sendInput(page, 'still-interactive\n');
    await waitForTerminalOutput(page, 'echo:still-interactive', { sessionId: sid });
    text = await getTerminalText(page, sid);
    expect(text).toContain('echo:still-interactive');

    const swallowed = await page.evaluate(() => window.__reflowSafeSwallowed.length);
    expect(swallowed).toBe(1);
  });

  // DELETED: 'stale cached snapshot cannot overwrite fresh manual reflow output'.
  // It hand-built the old byte-path snapshot-replacement protocol (manual
  // onOutput + two onSnapshot blobs with hand-set clientRestoreSeq) which
  // state-sync's render-health guards now reject before the fresh-reflow
  // FINAL_AFTER_MANUAL_REFLOW blob ever renders — there is no state-sync
  // equivalent of injecting a raw snapshot blob this way. Pre-existing failure
  // (fails identically on the parent commit). The superseded-snapshot-skip
  // invariant it targeted is still covered by 'stale manual reflow
  // acknowledgements do not repaint terminal output' below and by the real
  // button-driven reflow tests above.

  test('stale manual reflow acknowledgements do not repaint terminal output', async ({ page }) => {
    test.setTimeout(45000);

    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY\\r\\n');
      process.stdin.resume();
      setInterval(() => {}, 60000);
    `], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'READY', { sessionId: sid });

    await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      s.term.reset();
      s.writer.queue = '';
      s.writer.scheduled = false;
      s.writer.followMode = true;
      s.writer._userScrollLocked = false;
      onOutput({
        id: sessionId,
        data: 'FINAL_VISIBLE_AFTER_REFLOW\\r\\nThe session is finished.\\r\\n› \\r\\ngpt-5.5 xhigh fast · ~/example/project\\r\\n',
      });
    }, sid);
    await waitForTerminalOutput(page, 'FINAL_VISIBLE_AFTER_REFLOW', { sessionId: sid });

    await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      s._snapshotPending = Date.now();
      s._terminalRestoreRequestSeq = 9;
      s._terminalRestoreRequestsBySeq = {
        ...(s._terminalRestoreRequestsBySeq || {}),
        9: { source: 'reflow', at: Date.now() },
      };
      onSnapshot({
        id: sessionId,
        data: null,
        stale: true,
        clientRestoreSeq: 9,
        restoreSource: 'reflow',
      });
    }, sid);
    // Causal barrier, not a delay: the stale-no-data skip is recorded synchronously by the
    // frame handler, and that recorded sequence is exactly what the assertion below reads. A
    // stale repaint would be a render action; two animation frames run after the skip, so the
    // terminal text read below is taken on the settled state rather than on a fixed 500 ms hope.
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return Number(s?._snapshotStaleNoDataSkippedSeq || 0) === 9;
    }, sid);
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    const text = await getTerminalText(page, sid);
    expect(text).toContain('FINAL_VISIBLE_AFTER_REFLOW');
    expect(text).toContain('The session is finished.');
    const skipped = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      return {
        pending: !!s._snapshotPending,
        seq: Number(s._snapshotStaleNoDataSkippedSeq || 0),
        source: s._snapshotStaleNoDataSkippedSource || '',
      };
    }, sid);
    expect(skipped).toEqual({ pending: false, seq: 9, source: 'reflow' });
  });

  test('forces a PTY resize jiggle so full-screen tools redraw from source state', async ({ page }) => {
    test.setTimeout(60000);
    const script = `
      let baselineCols = process.stdout.columns || 120;
      let armed = false;
      let sawDifferentSize = false;
      function drawBad() {
        process.stdout.write('\\x1b[2J\\x1b[H');
        process.stdout.write('BAD_FRAME_NEEDS_REAL_REDRAW\\n');
        process.stdout.write('input> ');
      }
      function drawGood(cols, rows) {
        process.stdout.write('\\x1b[2J\\x1b[H');
        process.stdout.write('GOOD_FRAME_AFTER_SIGWINCH ' + cols + 'x' + rows + '\\n');
        process.stdout.write('input> ');
      }
      process.on('SIGWINCH', () => {
        const cols = process.stdout.columns || baselineCols;
        const rows = process.stdout.rows || 30;
        if (!armed) return;
        if (cols !== baselineCols) sawDifferentSize = true;
        if (sawDifferentSize && cols === baselineCols) drawGood(cols, rows);
      });
      process.stdin.setEncoding('utf8');
      process.stdin.resume();
      process.stdin.on('data', (chunk) => {
        const input = String(chunk).trim();
        if (input === 'arm') {
          baselineCols = process.stdout.columns || baselineCols;
          sawDifferentSize = false;
          armed = true;
          process.stdout.write('ARMED_REFLOW_BASELINE ' + baselineCols + '\\ninput> ');
          return;
        }
        process.stdout.write('echo:' + input + '\\ninput> ');
      });
      drawBad();
      setInterval(() => {}, 60000);
    `;
    const sid = await createSession(page, 'node', ['-e', script], { cols: 120, rows: 30 });
    await waitForTerminalOutput(page, 'BAD_FRAME_NEEDS_REAL_REDRAW', { sessionId: sid });
    await sendInput(page, 'arm\n');
    await waitForTerminalOutput(page, 'ARMED_REFLOW_BASELINE', { sessionId: sid });

    // requestReflow() on a state-sync-owned session is now a keyframe
    // request, which never jiggles the PTY. The jiggle is the server's `reflow` handler
    // (lib/ws/terminal-attach.js handleReflow), still reachable by the legacy wire message, so
    // this spec sends that message directly and keeps proving the SIGWINCH redraw primitive.
    await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      window.send({ type: 'reflow', id, cols: s.term.cols, rows: s.term.rows, redraw: true });
    }, sid);
    await waitForTerminalOutput(page, 'GOOD_FRAME_AFTER_SIGWINCH', { sessionId: sid });

    const text = await getTerminalText(page, sid);
    expect(text).toContain('GOOD_FRAME_AFTER_SIGWINCH');
    expect(text).not.toContain('BAD_FRAME_NEEDS_REAL_REDRAW');

    await sendInput(page, 'after-redraw\n');
    await waitForTerminalOutput(page, 'echo:after-redraw', { sessionId: sid });
  });
});
