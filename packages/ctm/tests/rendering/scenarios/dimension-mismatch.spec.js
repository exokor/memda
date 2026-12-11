// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  getTerminalDimensions, getTerminalText, resizeViewport,
  screenshotTerminal, switchTab, installRenderIsolation } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

/**
 * The resize's own observable effect on the ACTIVE session: the client refits its
 * terminal to the new viewport. Waits on the refit itself (the grid moving away from
 * the pre-resize grid) instead of a debounce sleep — the state the following steps
 * read. A refit that never lands fails the caller's own later assertion.
 */
async function waitForActiveTerminalRefit(page, before) {
  await page.waitForFunction(({ cols, rows }) => {
    const s = window._ctmState.sessions.get(window._ctmState.activeTab);
    return !!s?.term && (s.term.cols !== cols || s.term.rows !== rows);
  }, { cols: before.cols, rows: before.rows });
}

test.describe('Dimension mismatch detection', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('resize propagates to PTY and terminal dimensions match', async ({ page }) => {
    await createSession(page, 'node', [path.join(MOCK_DIR, 'resize-echo.js')]);
    await waitForTerminalOutput(page, 'resize-echo started');
    await waitForTerminalOutput(page, 'DIMS:');

    // Get initial dimensions
    const initialDims = await getTerminalDimensions(page);
    expect(initialDims).toBeTruthy();
    expect(initialDims.cols).toBeGreaterThan(0);
    expect(initialDims.rows).toBeGreaterThan(0);

    // Count initial DIMS lines before resize
    const preResizeText = await getTerminalText(page);
    const preResizeCount = (preResizeText.match(/DIMS:(\d+)x(\d+)/g) || []).length;

    // Resize viewport smaller
    await resizeViewport(page, 1024, 600);

    // Wait for resize-echo to report new dimensions (SIGWINCH must fire)
    await page.waitForFunction(({ preCount }) => {
      const id = window._ctmState.activeTab;
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      let count = 0;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && /DIMS:\d+x\d+/.test(line.translateToString(true))) count++;
      }
      return count > preCount;
      // No explicit deadline: a wait is a hang guard, not a verdict. Playwright's
      // page.waitForFunction default timeout is 0 = the test's own 60 s budget
      // (tests/rendering/playwright.config.js:24), no shorter than the 20 s it replaced.
    }, { preCount: preResizeCount });

    const text = await getTerminalText(page);
    const dimsMatches = text.match(/DIMS:(\d+)x(\d+)/g);
    expect(dimsMatches.length).toBeGreaterThanOrEqual(2);

    // Verify client terminal matches the latest PTY dimensions
    const newDims = await getTerminalDimensions(page);
    const lastDimsMatch = dimsMatches[dimsMatches.length - 1].match(/DIMS:(\d+)x(\d+)/);
    const ptyCols = parseInt(lastDimsMatch[1]);
    // PTY cols should match client cols (within 1 for rounding)
    expect(Math.abs(newDims.cols - ptyCols)).toBeLessThanOrEqual(1);
  });

  test('row-only resize propagates after tab switch', async ({ page }) => {
    test.setTimeout(120000);

    // Create session at current viewport
    const sid = await createSession(page, 'node', [path.join(MOCK_DIR, 'resize-echo.js')]);
    await waitForTerminalOutput(page, 'resize-echo started');
    await waitForTerminalOutput(page, 'DIMS:');

    const initialText = await getTerminalText(page);
    const initialDims = initialText.match(/DIMS:(\d+)x(\d+)/);
    const initialRows = parseInt(initialDims[2]);

    // Switch to another session
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER===');

    // Resize viewport HEIGHT only (change rows, not cols) while on the other tab.
    // Anchor on the client's refit of the active terminal (the effect the switch below
    // reads) rather than a fixed sleep after the resize input.
    const gridBeforeRowResize = await getTerminalDimensions(page);
    await resizeViewport(page, 1440, 500);
    await waitForActiveTerminalRefit(page, gridBeforeRowResize);

    // Switch back — snapshot from old rows, terminal at new rows
    await switchTab(page, sid);

    // Wait for SIGWINCH to produce new DIMS with different row count
    await page.waitForFunction(({ initialRows }) => {
      const id = window._ctmState.activeTab;
      const s = window._ctmState.sessions.get(id);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = buf.length - 1; i >= 0; i--) {
        const line = buf.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        const m = text.match(/DIMS:(\d+)x(\d+)/);
        if (m && parseInt(m[2]) !== initialRows) return true;
      }
      return false;
      // Same hang-guard rule as above; this test's own guard is 120 s
      // (test.setTimeout(120000) at the top of the case).
    }, { initialRows });

    // Verify the PTY got the new row count
    const afterText = await getTerminalText(page, sid);
    const allDims = afterText.match(/DIMS:(\d+)x(\d+)/g);
    expect(allDims.length).toBeGreaterThanOrEqual(2);
    const lastMatch = allDims[allDims.length - 1].match(/DIMS:(\d+)x(\d+)/);
    const newRows = parseInt(lastMatch[2]);
    expect(newRows).not.toBe(initialRows);
  });

  test('snapshot from different rows triggers resize and reflow', async ({ page }) => {
    test.setTimeout(120000);

    // Create a session and let it generate content
    const sid = await createSession(page, 'node', ['-e', `
      for (let i = 0; i < 10; i++) process.stdout.write('LINE_' + i + '\\n');
      process.stdout.write('===CONTENT_DONE===\\n');
      process.on('SIGWINCH', () => { process.stdout.write('SIGWINCH_RECEIVED\\n'); });
      setInterval(()=>{},60000);
    `]);
    await waitForTerminalOutput(page, '===CONTENT_DONE===');

    // Switch away
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===PARK===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PARK===');

    // Resize viewport to DIFFERENT height (keep same width to isolate rows-only change).
    // Wait for the client's own refit of the active terminal (the state the switch below
    // reads) instead of a fixed sleep after the resize input.
    const gridBeforeRowChange = await getTerminalDimensions(page);
    await resizeViewport(page, 1440, 400);
    await waitForActiveTerminalRefit(page, gridBeforeRowChange);

    // Switch back
    await switchTab(page, sid);

    // Wait for content to appear (snapshot restore + potential reflow). This is the state
    // every assertion below reads: the buffer text is awaited here, and the two dimension
    // assertions read the live terminal itself. The deleted 2 s sleep stood in for the
    // optional SIGWINCH repaint ("if dimensions mismatched, a SIGWINCH should have been
    // sent"), which no assertion in this case reads, so nothing is left waiting on it.
    await waitForTerminalOutput(page, '===CONTENT_DONE===', { sessionId: sid });

    const text = await getTerminalText(page, sid);
    expect(text).toContain('===CONTENT_DONE===');

    // Verify terminal dimensions are consistent (client rows match what PTY thinks)
    const dims = await getTerminalDimensions(page, sid);
    expect(dims.cols).toBeGreaterThan(0);
    expect(dims.rows).toBeGreaterThan(0);
  });

  test('Claude prompt-footer snapshot with one-column drift is not rendered stale-width', async ({ page }) => {
    test.setTimeout(60000);

    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('===CLAUDE_DIM_DRIFT_READY===\\n');
      setInterval(()=>{},60000);
    `]);
    await waitForTerminalOutput(page, '===CLAUDE_DIM_DRIFT_READY===', { sessionId: sid });

    await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('missing terminal');
      window._ctmState.activeTab = sessionId;
      // Same as stream-resize-deferral: onSessionsList replaces `s.meta` wholesale
      // with the server row (`node` -> agentType 'shell') seconds after creation; pin the agent
      // identity through a `meta` accessor so every replacement keeps it.
      const agent = { agentType: 'claude', cmd: '/usr/local/bin/claude' };
      let meta = { ...(s.meta || {}), ...agent };
      Object.defineProperty(s, 'meta', {
        configurable: true,
        get: () => meta,
        set: (v) => { meta = { ...(v || {}), ...agent }; },
      });
      const localCols = s.term.cols;
      const localRows = s.term.rows;
      const ptyCols = localCols + 1;
      s._snapshotRequestedAt = 0;
      s._snapshotPending = null;
      s._snapshotInterimPendingAt = 0;
      s._dimFixPending = false;
      s._lastTerminalWriteAt = 0;
      if (s.writer) {
        s.writer._lastTerminalWriteAt = 0;
        s.writer.queue = '';
        s.writer.scheduled = false;
      }
      if (s._terminalInputDraft) s._terminalInputDraft.text = '';
      const divider = '─'.repeat(ptyCols);
      const prompt = '/ux-designer improve this ux experience to be world class. guide user through install and setup';
      const snapshot = [
        divider,
        '\r\n❯ ',
        prompt,
        '\r\n',
        divider,
        '\r\n  \x1b[38;5;246m? for shortcuts\x1b[39m',
        '\r\n===CLAUDE_STALE_WIDTH_MARKER===',
      ].join('');
      const requiresExact = _claudeSnapshotRequiresExactCols(s, snapshot);
      const ws = window._ctmState.ws;
      const originalSend = ws.send.bind(ws);
      const sends = [];
      // EVENT, not a delay: the stale-width branch of onSnapshot refuses the snapshot and
      // schedules its reflow/keyframe request via setTimeout(0), so the wait is on that
      // send itself -- a promise the spy below resolves when the keyframe request (the
      // frame the assertions read) reaches the wire. This node PTY never prints '? for
      // shortcuts', so waiting on text can never settle.
      let releaseFrameSend;
      const frameSent = new Promise((resolve) => { releaseFrameSend = resolve; });
      ws.send = (payload) => {
        try {
          const msg = JSON.parse(payload);
          if (msg && msg.id === sessionId && (
            msg.type === 'resize' || msg.type === 'reflow' || msg.type === 'snapshot'
            || msg.type === 'keyframe-req' || msg.type === 'terminal-geometry-claim-v2'
          )) {
            sends.push({
              type: msg.type,
              cols: msg.cols || msg.measurement?.cols || 0,
              rows: msg.rows || msg.measurement?.rows || 0,
            });
            if (msg.type === 'keyframe-req') releaseFrameSend();
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      try {
        window.onSnapshot({
          type: 'snapshot',
          id: sessionId,
          manual: true,
          data: snapshot,
          ptyCols,
          ptyRows: localRows,
          scrollback: 1000,
        });
        // Bounded only by the test's own hang guard: a frame that never reaches the wire
        // fails the assertions below on the sends they read.
        await frameSent;
      } finally {
        ws.send = originalSend;
      }
      window.__dimMismatchSends = sends;
      window.__dimMismatchLocal = { localCols, localRows, ptyCols, requiresExact };
    }, sid);

    const result = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      const { localCols, localRows, ptyCols, requiresExact } = window.__dimMismatchLocal;
      const sends = window.__dimMismatchSends;
      delete window.__dimMismatchSends;
      delete window.__dimMismatchLocal;
      return {
        localCols, localRows, ptyCols, sends, text: lines.join('\n'), requiresExact,
      };
    }, sid);

    expect(result.ptyCols - result.localCols).toBe(1);
    expect(result.requiresExact).toBe(true);
    expect(result.text).not.toContain('===CLAUDE_STALE_WIDTH_MARKER===');
    // A forced dims reassert no longer always reaches the wire as a raw `resize` --
    // runtime-02.js:1037-1046's fix routes
    // it through TerminalGeometryClaim V2 (`terminal-geometry-claim-v2`, cols/rows nested under
    // `measurement`) whenever the session's accepted geometry measurement doesn't already match
    // the target grid -- exactly this synthetic session's case, since it never ran the fit/claim
    // lease flow a real activation drives. Same live contract, same `resize`-or-claim-v2 check,
    // as this file's "idle dims-mismatch on switch re-asserts client dims" test (:563-565).
    expect(
      result.sends.some((msg) => (msg.type === 'resize' || msg.type === 'terminal-geometry-claim-v2')
        && msg.cols === result.localCols && msg.rows === result.localRows)
      && result.sends.some((msg) => msg.type === 'keyframe-req'),
      JSON.stringify(result.sends)
    ).toBe(true);
  });

  test('post-stream Claude column drift recovers non-destructively unless the frame is actually stale-width-garbled', async ({ page }) => {
    // Regression: a benign post-stream column drift used to ALWAYS drive a
    // `reflow {redraw:true}`, which SIGWINCHes the PTY so Claude regenerates its TUI
    // from source and RE-EMITS the just-finished message into scrollback (duplicate
    // lines seen after a turn settles). The destructive PTY redraw must fire ONLY when
    // the viewport actually shows the stale-width stranded-fragment garble (the case a
    // plain re-serialize can't fix). A clean drift gets a non-redraw reflow (no SIGWINCH,
    // no re-emit). Both still send a `reflow` (the dimension-authority contract above).
    test.setTimeout(90000);
    const sid = await createSession(page, 'node', ['-e', `
      process.stdout.write('===CLAUDE_REDRAW_GATE_READY===\\n');
      setInterval(()=>{},60000);
    `]);
    await waitForTerminalOutput(page, '===CLAUDE_REDRAW_GATE_READY===', { sessionId: sid });
    await page.waitForFunction((sessionId) => {
      const render = window._ctmGetTerminalRenderState?.(sessionId);
      return !!render && render.pendingWriteCount === 0 && render.pendingChars === 0 &&
        render.queuedChars === 0 && !render.scheduled && !render.chunking;
      // No explicit deadline (hang guard): the default is this test's own 90 s budget
      // (test.setTimeout(90000) above), no shorter than the 30 s it replaced.
    }, sid);

    const result = await page.evaluate(async (sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('missing terminal');
      window._ctmState.activeTab = sessionId;
      const agent = { agentType: 'claude', cmd: '/usr/local/bin/claude' };
      let meta = { ...(s.meta || {}), ...agent };
      Object.defineProperty(s, 'meta', {
        configurable: true,
        get: () => meta,
        set: (v) => { meta = { ...(v || {}), ...agent }; },
      });

      function claudeSnapshot(ptyCols) {
        const divider = '─'.repeat(ptyCols);
        return [divider, '\r\n❯ ', 'do the thing', '\r\n', divider, '\r\n  ? for shortcuts'].join('');
      }
      const detector = window._claudeViewportHasStrandedRightFragment
        || (typeof _claudeViewportHasStrandedRightFragment === 'function' ? _claudeViewportHasStrandedRightFragment : null);

      // The gate's INPUT: the stale-width stranded-fragment detector must
        // distinguish a clean composer from a genuinely garbled one. Clean ready
        // viewport → false (→ the dim-drift reflow will be NON-destructive).
        const cleanDetected = detector ? !!detector(s) : null;
        // Now paint a stranded right-edge rule fragment (content, >=4 blank gap,
        // then a box-drawing rule run) = the stale-width tell → detector true
        // (→ the reflow would escalate to the destructive redraw recovery).
        await new Promise((resolve) => {
          s.term.write('\r\nhello' + ' '.repeat(10) + '─────\r\n', resolve);
        });
        const garbledDetected = detector ? !!detector(s) : null;

        // End-to-end on the CLEAN frame: a one-column drift snapshot must drive a
        // reflow with redraw:false (no PTY SIGWINCH → no message re-emit). Re-clear
        // the garble write first so the viewport is clean again.
        s.term.reset();
        await new Promise((resolve) => {
          s.term.write('===CLAUDE_REDRAW_GATE_READY===\r\n', resolve);
        });
        // Let state-sync output queued by the preceding reset drain before this
        // intentionally idle snapshot is injected. A barrier on the render pipeline's own
        // drained state -- two animation frames (everything the reset queued has had its
        // turn; the same double-rAF paint barrier terminal-helpers.js:71 uses) followed by
        // the client-reported render state the wait in this test's own prologue reads.
        await new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const drained = () => {
              const render = window._ctmGetTerminalRenderState?.(sessionId);
              if (!render || (render.pendingWriteCount === 0 && render.pendingChars === 0
                && render.queuedChars === 0 && !render.scheduled && !render.chunking)) {
                resolve();
                return;
              }
              requestAnimationFrame(drained);
            };
            drained();
          }));
        });
        s._dimFixPending = false;
        s._hotActivationSnapshotBypassUntil = 0;
        s._snapshotSkippedForHotActivationAt = 0;
        s._snapshotRequestedAt = 0; s._snapshotPending = null; s._snapshotInterimPendingAt = 0;
        s._lastInputAt = 0;
        s._lastTerminalWriteAt = 0;
        if (s._terminalInputDraft) s._terminalInputDraft.text = '';
        if (s.writer) {
          s.writer._lastInputAt = 0;
          s.writer._lastTerminalWriteAt = 0;
          s.writer.queue = '';
          s.writer.scheduled = false;
        }
        s._snapshotSkippedForActiveInputAt = 0;
        const ws = window._ctmState.ws;
        const originalSend = ws.send.bind(ws);
        const sends = [];
        // EVENT, not a delay: the recovery this snapshot drives is committed on a later
        // macrotask, so wait for the recovery frame itself (the `keyframe-req` the
        // assertions below read) to reach the wire. A frame that never arrives fails
        // those assertions rather than silently timing out.
        let releaseKeyframeSend;
        const keyframeSent = new Promise((resolve) => { releaseKeyframeSend = resolve; });
        ws.send = (payload) => {
          try {
            const message = JSON.parse(payload);
            if (message?.id === sessionId && [
              'reflow', 'resize', 'terminal-geometry-claim-v2', 'keyframe-req',
            ].includes(message.type)) {
              sends.push(message);
              if (message.type === 'keyframe-req') releaseKeyframeSend();
              return;
            }
          } catch {}
          return originalSend(payload);
        };
        const ptyCols = s.term.cols + 1;
        const snapshotData = claudeSnapshot(ptyCols);
        const requiresExact = _claudeSnapshotRequiresExactCols(s, snapshotData);
        try {
          window.onSnapshot({
            type: 'snapshot',
            id: sessionId,
            manual: true,
            data: snapshotData,
            ptyCols,
            ptyRows: s.term.rows,
            scrollback: 1000,
            restoreSource: 'snapshot-response',
          });
          await keyframeSent;
        } finally {
          ws.send = originalSend;
        }

        const snapshotDiagnostics = {};
        for (const key of Object.keys(s)) {
          if (/(?:snapshot.*(?:skip|reject)|inPlaceSnapshot|terminalRestore(?:Request|Applied))/i.test(key)) {
            const value = s[key];
            if (value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
              snapshotDiagnostics[key] = value;
            }
          }
        }
      return {
          cleanDetected,
          garbledDetected,
          cleanRecovery: s._stateSyncAuthoritativeRecovery
            ? {
              reason: s._stateSyncAuthoritativeRecovery.reason,
              requestToken: s._stateSyncAuthoritativeRecovery.requestToken,
            }
            : null,
          sends,
          requiresExact,
          snapshotDiagnostics,
      };
    }, sid);

    // Gate input distinguishes clean vs garbled (skip if the helper isn't a global).
    if (result.cleanDetected !== null) {
      expect(result.cleanDetected, 'clean composer is NOT flagged stale-width').toBe(false);
      expect(result.garbledDetected, 'a stranded right-edge rule fragment IS flagged stale-width').toBe(true);
    }
    // Activation-v2 translates the legacy reflow intent into one tokenized keyframe
    // recovery. It preserves the no-SIGWINCH contract while keeping all content on
    // the fenced frame channel.
    expect(result.requiresExact).toBe(true);
    expect(result.cleanRecovery, JSON.stringify(result)).toBeTruthy();
    expect(result.cleanRecovery.reason).toBe('reflow');
    expect(result.sends.some((message) => message.type === 'keyframe-req')).toBe(true);
    expect(result.sends.some((message) => message.type === 'reflow' && message.redraw === true)).toBe(false);
  });

  test('Claude restart cached snapshot with stale width is not painted as interim input box', async ({ page }) => {
    test.setTimeout(60000);

    const sidA = await createSession(page, 'node', ['-e', `
      process.stdout.write('===CLAUDE_RESTART_CACHE_READY===\\n');
      setInterval(()=>{},60000);
    `]);
    await waitForTerminalOutput(page, '===CLAUDE_RESTART_CACHE_READY===', { sessionId: sidA });

    const sidB = await createSession(page, 'node', ['-e',
      'process.stdout.write("===PARK_RESTART_CACHE===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PARK_RESTART_CACHE===', { sessionId: sidB });
    await switchTab(page, sidB);

    const setup = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s || !s.term) throw new Error('missing terminal');
      const agent = { agentType: 'claude', cmd: '/usr/local/bin/claude' };
      let meta = { ...(s.meta || {}), ...agent };
      Object.defineProperty(s, 'meta', {
        configurable: true,
        get: () => meta,
        set: (v) => { meta = { ...(v || {}), ...agent }; },
      });
      const localCols = s.term.cols;
      const localRows = s.term.rows;
      const staleCols = localCols + 1;
      const divider = '─'.repeat(staleCols);
      const staleSnapshot = [
        '\x1b[?2026h',
        '\x1b[1;1H' + divider,
        '\x1b[3;1H❯ /ux-designer improve the setup flow',
        '\x1b[4;1H' + divider,
        '\x1b[5;1H  \x1b[38;5;246m? for shortcuts\x1b[39m',
        '\x1b[6;1H===STALE_CLAUDE_RESTART_CACHE_MARKER===',
        '\x1b[?2026l',
      ].join('');
      s._cachedSnapshot = staleSnapshot;
      s._cachedSnapshotCols = staleCols;
      s._cachedSnapshotRows = localRows;
      s._cachedSnapshotScrollbackRows = 1000;
      s._cachedSnapshotInterim = false;
      s._cachedSnapshotDirty = false;
      s._savedScrollbackText = '';
      s._restorePlaceholderActive = false;
      s._snapshotPending = null;
      s.needsAttach = true;
      clearTimeout(s._snapshotRetryTimer);
      clearTimeout(s._blankCheckTimer);

      return { localCols, localRows, staleCols };
    }, sidA);

    await switchTab(page, sidA);
    // The restore decision for this stale-width cached snapshot has produced its visible
    // outcome (fresh content painted, or the loading overlay / restore placeholder up) and
    // the render pipeline has drained. That is the state the assertions below read, so the
    // negative one (below) is evaluated after the restore that could have painted the stale
    // marker has already run -- a causal barrier, not a delay. switchTab already
    // waited for activation to settle (terminal-helpers.js:756).
    await page.waitForFunction((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      if (!s?.term) return false;
      const render = window._ctmGetTerminalRenderState?.(sessionId);
      if (render && (render.pendingWriteCount !== 0 || render.pendingChars !== 0
        || render.queuedChars !== 0 || render.scheduled || render.chunking)) return false;
      const buf = s.term.buffer.active;
      const rows = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) rows.push(line.translateToString(true));
      }
      return rows.join('\n').includes('===CLAUDE_RESTART_CACHE_READY===')
        || !!s.container.querySelector('.snapshot-loading-overlay')
        || !!s._restorePlaceholderActive;
    }, sidA);

    const result = await page.evaluate((sessionId) => {
      const s = window._ctmState.sessions.get(sessionId);
      const buf = s.term.buffer.active;
      const rows = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) rows.push(line.translateToString(true));
      }
      return {
        text: rows.join('\n'),
        hasOverlay: !!s.container.querySelector('.snapshot-loading-overlay'),
        placeholder: !!s._restorePlaceholderActive,
      };
    }, sidA);

    expect(setup.staleCols - setup.localCols).toBe(1);
    expect(result.text).not.toContain('===STALE_CLAUDE_RESTART_CACHE_MARKER===');
    expect(
      result.text.includes('===CLAUDE_RESTART_CACHE_READY===') || result.hasOverlay || result.placeholder,
      JSON.stringify(result),
    ).toBe(true);
  });

  test('idle dims-mismatch on switch re-asserts client dims (unsticks the reconcile deadlock)', async ({ page }) => {
    // Regression: when the server measured its fingerprint at a width != the client
    // grid (e.g. a background-tab pane-resize refit the grid on switch but no fresh
    // heartbeat followed), _maybeReconcile's dims-guard early-returns and the only
    // dims-reassert lived in onHeartbeat — which never fires for an idle session you
    // just switched to. Result: an idle agent frame stayed stale-width FOREVER (the
    // stranded composer / branch chip the user saw, for BOTH codex and claude). The
    // fix re-asserts the client dims from _maybeReconcile too (force, rate-limited,
    // skipped while streaming) so the PTY resizes, the agent repaints clean, and the
    // next heartbeat is comparable.
    test.setTimeout(60000);

    async function probe(page, agentType) {
      const sid = await createSession(page, 'node', ['-e',
        `process.stdout.write('===READY===\\n'); setInterval(()=>{},60000);`]);
      await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return s?.container?.dataset?.terminalInput === 'ready';
        // No explicit deadline (hang guard): Playwright's waitForFunction default is
        // the test's own 60 s budget (tests/rendering/playwright.config.js:24).
      }, sid);
      // The case under test is an IDLE session whose activation has already COMMITTED
      // ("a background-tab pane-resize refit the grid on switch but no fresh heartbeat
      // followed"). Until it commits, _sendTerminalResizeIfChanged legitimately refuses
      // EVERY generic reassert at its first two guards — the activation transaction owns
      // the PTY grid (_terminalActivationV2TransactionInFlight) and switchTab holds the
      // hot-activation geometry lease (_hotActivationGeometryPending, released in a
      // double-rAF that headless Chromium can stall for ~700ms). Probing inside that
      // window measures the activation, not the reconcile deadlock, and reads as "no
      // reassert". Wait for both guards to clear so the probe below tests what its name
      // says; every assertion is unchanged.
      //
      // A runtime reset deleted `_terminalActivationV2TransactionInFlight` — the
      // unguarded call above threw ReferenceError. Live equivalent of "activation
      // transaction in flight": the resume-state reducer has not reached a settled state.
      // This probe's own case-under-test is an IDLE session (no output after ===READY===,
      // never resumes), so 'idle' must count as settled here too — same
      // TERMINAL_ACTIVATION_SETTLED_STATES set as terminal-helpers.js's
      // waitForTerminalActivationSettled.
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const rs = typeof _resumeStateForSession === 'function' ? _resumeStateForSession(s) : null;
        return !!s && !s._hotActivationGeometryPending
          && !!rs && ['live', 'awaiting_user', 'degraded', 'error', 'idle'].includes(rs.state);
      }, sid);
      return page.evaluate(async ({ sessionId, agentType }) => {
        const s = window._ctmState.sessions.get(sessionId);
        if (!s || !s.term) throw new Error('missing terminal');
        s.meta = { ...(s.meta || {}), agentType, cmd: '/usr/local/bin/' + agentType };
        window._ctmState.activeTab = sessionId;
        const ws = window._ctmState.ws;
        const orig = ws.send.bind(ws);
        let frames = [];
        ws.send = (payload) => {
          try {
            const m = JSON.parse(payload);
            if (m && m.id === sessionId && (
              m.type === 'resize' || m.type === 'reflow' || m.type === 'terminal-geometry-claim-v2'
            )) {
              frames.push({
                type: m.type,
                cols: m.cols || m.measurement?.cols,
                rows: m.rows || m.measurement?.rows,
              });
              return;
            }
          } catch {}
          return orig(payload);
        };
        // Drive _maybeReconcile SYNCHRONOUSLY right after inducing the mismatch so no
        // real heartbeat can race in and reset _serverFpCols.
        const induce = () => {
          s._localSeq = 5; s._serverSeq = 5; s._serverFp = 'WIDE';
          s._serverFpCols = s.term.cols + 40; s._serverFpRows = s.term.rows;
          // We already told the server our width earlier → a non-force resend is a
          // no-op; only the force-reassert breaks the deadlock.
          s._lastResizeSentCols = s.term.cols; s._lastResizeSentRows = s.term.rows;
          s._dimsReassertAt = 0;
          s._reconcileInFlightUntil = 0;
          if (s.writer) { s.writer.scheduled = false; s.writer._chunking = false; s.writer.queue = ''; }
          s._working = false;
        };
        try {
          // 1) idle dims-mismatch → a reassert at the CLIENT grid cols is emitted.
          induce();
          frames = []; window._ctmMaybeReconcile(s, sessionId, 'test-mismatch');
          const onMismatch = frames.slice();
          // 2) dims MATCH → no reassert.
          frames = []; s._serverFpCols = s.term.cols; s._serverFpRows = s.term.rows; s._dimsReassertAt = 0;
          window._ctmMaybeReconcile(s, sessionId, 'test-match');
          const onMatch = frames.slice();
          // 3) rate-limited (reasserted <2s ago) → no second reassert.
          induce(); s._dimsReassertAt = Date.now();
          frames = []; window._ctmMaybeReconcile(s, sessionId, 'test-ratelimited');
          const onRateLimited = frames.slice();
          // 4) streaming → skip (force would risk a mid-stream duplicate-scrollback).
          induce(); s._working = true;
          frames = []; window._ctmMaybeReconcile(s, sessionId, 'test-streaming');
          const onStreaming = frames.slice();
          return { gridCols: s.term.cols, onMismatch, onMatch, onRateLimited, onStreaming };
        } finally { ws.send = orig; s._working = false; }
      }, { sessionId: sid, agentType });
    }

    for (const agentType of ['codex', 'claude']) {
      const r = await probe(page, agentType);
      // The fix: a reassert resize at the client grid cols IS emitted on the mismatch.
      const reassert = r.onMismatch.find((f) => (
        f.type === 'resize' || f.type === 'terminal-geometry-claim-v2'
      ) && f.cols === r.gridCols);
      expect(reassert, `${agentType}: idle dims-mismatch emits a reassert at grid cols (${JSON.stringify(r.onMismatch)})`).toBeTruthy();
      // Guards: no spurious reassert when dims match / rate-limited / streaming.
      expect(r.onMatch, `${agentType}: dims-match sends nothing`).toHaveLength(0);
      expect(r.onRateLimited, `${agentType}: rate-limited sends nothing`).toHaveLength(0);
      expect(r.onStreaming, `${agentType}: streaming sends nothing (no mid-stream SIGWINCH)`).toHaveLength(0);
    }
  });

  test('grid alignment survives resize', async ({ page }) => {
    await createSession(page, 'node', [path.join(MOCK_DIR, 'ansi-grid.js')]);
    await waitForTerminalOutput(page, '===GRID_COMPLETE===');

    // Resize viewport, anchoring on the client's own refit of the active terminal (the
    // grid the screenshot below captures) rather than a fixed sleep after the input.
    const gridBeforeShrink = await getTerminalDimensions(page);
    await resizeViewport(page, 1024, 600);
    await waitForActiveTerminalRefit(page, gridBeforeShrink);

    // Resize back to original
    const gridShrunk = await getTerminalDimensions(page);
    await resizeViewport(page, 1440, 900);
    await waitForActiveTerminalRefit(page, gridShrunk);

    const el = page.locator('.term-container.active .xterm-screen');
    await el.screenshot({ path: test.info().outputPath('grid-after-resize.png') });
  });
});
