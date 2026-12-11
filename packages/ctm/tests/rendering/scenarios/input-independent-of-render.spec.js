// @ts-check
'use strict';

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('terminal input is independent of presentation recovery', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('a server-confirmed live PTY accepts one real keyboard submission despite visual blockers, then refuses bytes on disconnect', async ({ page }) => {
    test.setTimeout(90_000);
    const marker = `INPUT-INDEPENDENT-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const blockedMarker = `INPUT-DISCONNECTED-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sessionId = await createSession(page, 'node', ['-e', `
      process.stdout.write('READY> ');
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', data => process.stdout.write('ECHO:' + data.trim() + '\\nREADY> '));
    `], { readyText: 'READY>' });

    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      return Number(s?._stateSyncSequenceSocketGeneration || 0) === Number(window._ctmState._socketGeneration || 0)
        && Number(s?._stateSyncLastReceivedSeq || 0) > 0;
    }, sessionId);
    const ownership = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      s._stateSyncFrameApplyPending = true;
      s._terminalGeometryCorrectionPreparingV2 = true;
      // `_terminalActivationV2WaitForManifestAck` is dead — a
      // runtime reset deleted its only reader; the write below did nothing.
      s._restorePlaceholderActive = true;
      s._terminalProjectionCandidate = { source: 'test', canvasReady: false };
      s._stateSyncPaintReceiptCandidates = [{ source: 'test-canvas-candidate' }];
      // The runtime reset deleted activation V2; `_terminalActivationV2State`
      // injection here was dead (nothing reads it). The live input decision
      // (_terminalInputOwnershipForSession, public/js/terminal/runtime-12.js) is
      // fact-based (socket/route/pty/readOnly) and has no "presentation degraded"
      // axis for rawTerminalInputEnabled to react to — the five live blockers above
      // already exercise every render-side signal that decision could plausibly see.
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      return {
        receiptGeneration: s._stateSyncSequenceSocketGeneration,
        socketGeneration: window._ctmState._socketGeneration,
        receiptSeq: s._stateSyncLastReceivedSeq,
        exited: s._exited === true,
        disableStdin: s.term.options.disableStdin,
        rawEnabled: s._terminalInputOwnership?.rawTerminalInputEnabled,
        blocker: s._terminalInputOwnership?.blockerCode,
      };
    }, sessionId);

    expect(ownership.receiptGeneration).toBe(ownership.socketGeneration);
    expect(ownership.receiptSeq).toBeGreaterThan(0);
    expect(ownership.exited).toBe(false);
    expect(ownership.disableStdin).toBe(false);
    expect(ownership.rawEnabled).toBe(true);
    expect(ownership.blocker).toBeNull();

    const textarea = page.locator(`#term-${sessionId} .xterm-helper-textarea`);
    await textarea.focus();
    await expect(textarea).toBeFocused();
    await page.keyboard.type(marker, { delay: 2 });
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, `ECHO:${marker}`, { sessionId });
    const echoCount = await page.evaluate(({ id, needle }) => {
      const s = window._ctmState.sessions.get(id);
      const text = Array.from({ length: s.term.buffer.active.length }, (_, row) =>
        s.term.buffer.active.getLine(row)?.translateToString(true) || '',
      ).join('\n');
      return text.split(needle).length - 1;
    }, { id: sessionId, needle: `ECHO:${marker}` });
    expect(echoCount).toBe(1);

    // --- Disconnect phase ---------------------------------------------------------------
    // The reconnect retry is held by a paused mock clock, so the whole rejected-keystroke
    // window is deterministic instead of racing a real ~175-325 ms retry (the old fixture
    // typed `blockedMarker` with `delay: 2` while a real retry timer could fire mid-pass,
    // which is how a rejected byte could legitimately reach the PTY and echo).
    //
    // install() must land BEFORE ws.close(): the reconnect coordinator is created lazily
    // inside ws.onclose and captures the then-current global setTimeout at creation time
    // (public/js/desktop-auth-bootstrap.js createReconnectCoordinator), so installing first
    // is what makes its retry timer a held mock timer rather than a live one.
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 10_000);

    await page.evaluate((id) => {
      const ws = window._ctmState.ws;
      const originalSend = ws.send.bind(ws);
      // Live probe, kept in the browser: every frame the app hands to THIS socket while
      // disconnected is recorded here and read back AFTER the typing -- never returned as a
      // serialized early snapshot, which is what made the old `disconnect.sent` clone
      // tautologically empty.
      window.__disconnectProbe = { sent: [], restore: () => { ws.send = originalSend; } };
      ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          window.__disconnectProbe.sent.push({
            type: msg.type,
            id: msg.id,
            data: typeof msg.data === 'string' ? msg.data : '',
          });
        } catch {}
        return originalSend(payload);
      };
      ws.close();
    }, sessionId);

    // The page clock is paused, so page-side rAF polling cannot progress; poll from Node.
    const disconnectedState = () => page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      return {
        disabled: s?.term?.options?.disableStdin === true,
        blocker: String(s?._terminalInputOwnership?.blockerCode || ''),
      };
    }, sessionId);
    // No literal deadline on any of the four waits in this test: expect.poll falls back to
    // expect.timeout (60 000) and page.waitForFunction to the unset actionTimeout (0 = the test
    // lifetime), both no shorter than the 10 s/30 s literals they replace, with the per-test
    // hang guard as the only bound (tests/rendering/playwright.config.js:28).
    await expect.poll(disconnectedState)
      .toEqual({ disabled: true, blocker: 'socket_disconnected' });

    await textarea.focus();
    await page.keyboard.type(blockedMarker, { delay: 2 });
    await page.keyboard.press('Enter');

    // The blocker must still hold after the entire real typing pass (no reconnect slipped in
    // midway), and not one input frame may have left the browser. Per-character keyboard frames
    // mean "zero input frames at all" is the honest assertion, not a substring of the marker.
    await expect.poll(disconnectedState)
      .toEqual({ disabled: true, blocker: 'socket_disconnected' });
    const blockedFrames = await page.evaluate(() =>
      (window.__disconnectProbe?.sent || []).filter((frame) => frame.type === 'input'),
    );
    expect(blockedFrames).toEqual([]);

    // Release the held retry timer and hand time back to the real clock, then wait on real
    // browser facts: an open, hello-accepted socket whose current generation owns the session's
    // route, with the (pure, fact-based) input-ownership decision admitting raw input.
    await page.clock.resume();
    await page.waitForFunction((id) => {
      const st = window._ctmState;
      const s = st.sessions.get(id);
      if (!s?.term || st.ws?.readyState !== 1 || st.ws?._ctmHelloReceived !== true) return false;
      const generation = Number(st._socketGeneration || 0);
      const routeLive = generation > 0
        && ((Number(s._stateSyncSequenceSocketGeneration || 0) === generation
              && Number(s._stateSyncLastReceivedSeq || 0) > 0)
            || Number(s._terminalRouteBootstrapSocketGeneration || 0) === generation);
      if (!routeLive) return false;
      return _terminalInputOwnershipForSession(s, _resumeStateForSession(s)).rawTerminalInputEnabled === true;
    }, sessionId);
    const reconnected = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      return {
        socketGeneration: window._ctmState._socketGeneration,
        ownershipGeneration: s._terminalInputOwnership?.socketGeneration,
        disableStdin: s.term.options.disableStdin,
        rawEnabled: s._terminalInputOwnership?.rawTerminalInputEnabled,
        blocker: s._terminalInputOwnership?.blockerCode,
      };
    }, sessionId);
    expect(reconnected.rawEnabled).toBe(true);
    expect(reconnected.blocker).toBeNull();
    expect(reconnected.disableStdin).toBe(false);
    expect(reconnected.ownershipGeneration).toBe(reconnected.socketGeneration);

    const positiveMarker = `INPUT-RECONNECTED-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await textarea.focus();
    await page.keyboard.type(positiveMarker, { delay: 2 });
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, `ECHO:${positiveMarker}`, { sessionId });

    // The positive echo is a full round trip on the NEW socket, so it is the protocol-ordering
    // barrier: any replayed rejected byte would have had to arrive before it. Assert the rejected
    // marker never rendered and the positive echo rendered exactly once.
    const echoes = await page.evaluate(({ id, rejected, positive }) => {
      const s = window._ctmState.sessions.get(id);
      const text = Array.from({ length: s.term.buffer.active.length }, (_, row) =>
        s.term.buffer.active.getLine(row)?.translateToString(true) || '',
      ).join('\n');
      const count = (needle) => text.split(`ECHO:${needle}`).length - 1;
      return { rejected: count(rejected), positive: count(positive) };
    }, { id: sessionId, rejected: blockedMarker, positive: positiveMarker });
    expect(echoes.rejected).toBe(0);
    expect(echoes.positive).toBe(1);

    await page.evaluate(() => {
      try { window.__disconnectProbe?.restore?.(); } catch {}
      delete window.__disconnectProbe;
    });
  });

  test('a silent /bin/cat accepts its first real keyboard byte through the server-created bootstrap route', async ({ page }) => {
    test.setTimeout(90_000);
    const marker = `SILENT-CAT-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const sessionId = await createSession(page, '/bin/cat');

    await page.waitForFunction((id) => {
      const s = window._ctmState.sessions.get(id);
      return Number(s?._terminalRouteBootstrapSocketGeneration || 0)
        === Number(window._ctmState._socketGeneration || 0)
        && Number(s?._terminalProcessGeneration || 0) > 0
        && Array.from({ length: s.term.buffer.active.length }, (_, row) =>
          s.term.buffer.active.getLine(row)?.translateToString(true) || '',
        ).join('').trim() === '';
    }, sessionId);
    const initial = await page.evaluate((id) => {
      const s = window._ctmState.sessions.get(id);
      _syncTerminalInputOwnership(s, _resumeStateForSession(s));
      return {
        rawEnabled: s._terminalInputOwnership?.rawTerminalInputEnabled,
        disabled: s.term.options.disableStdin,
      };
    }, sessionId);
    expect(initial.rawEnabled).toBe(true);
    expect(initial.disabled).toBe(false);

    const textarea = page.locator(`#term-${sessionId} .xterm-helper-textarea`);
    await textarea.focus();
    await expect(textarea).toBeFocused();
    await page.keyboard.type(marker, { delay: 2 });
    await page.keyboard.press('Enter');
    await waitForTerminalOutput(page, marker, { sessionId });
  });
});
