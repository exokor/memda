// Option B state-sync — END-TO-END through the real server (worker mirror → frame-emitter → WS →
// client applier). Run with the flag on: `CTM_STATE_SYNC=1 npx playwright test ... state-sync-e2e`.
// The harness's _renderEnv forwards ...process.env, so the flag reaches the spawned server + workers.
//
// Core proof: with raw 'output' byte sends suppressed (STATE_SYNC_ENABLED), the only way a PTY's
// output can appear in the terminal is via server-computed 'frame' messages — so asserting the output
// renders, while 'output' messages are zero and 'frame' messages are non-zero, validates the whole
// worker→server→client loop.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, getTerminalText, sendInput, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('state-sync end-to-end', () => {
  test('PTY output renders via server-computed frames; raw output bytes are suppressed', async ({ page }) => {
    await openCTM(page);

    const flagOn = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    test.skip(!flagOn, 'state-sync disabled in this run — set CTM_STATE_SYNC=1 to exercise the e2e');

    // Count received WS messages by type from here on.
    await page.evaluate(() => {
      window.__msgCounts = {};
      const ws = window._ctmState && window._ctmState.ws;
      if (ws) ws.addEventListener('message', (e) => {
        try { const m = JSON.parse(e.data); window.__msgCounts[m.type] = (window.__msgCounts[m.type] || 0) + 1; } catch {}
      });
    });

    const id = await createSession(
      page, 'node',
      ['-e', 'process.stdout.write("STATESYNC-E2E-OK\\r\\n"); setInterval(()=>{}, 1e9)'],
    );
    await waitForTerminalOutput(page, 'STATESYNC-E2E-OK', { sessionId: id });

    const counts = await page.evaluate(() => window.__msgCounts || {});
    // Server frames travel as type 'frame-v2', not 'frame' (lib/state-sync/frame-protocol.js:196).
    expect(counts['frame-v2'] || 0, JSON.stringify(counts)).toBeGreaterThan(0); // frames flowed worker→server→client
    expect(counts.output || 0).toBe(0);           // raw PTY byte sends were suppressed

    const text = await getTerminalText(page, id);
    expect(text).toContain('STATESYNC-E2E-OK');
  });

  // REGRESSION (the real-Claude/Codex "unusable, can't type" bug): a session whose output OVERFLOWS the
  // viewport (i.e. has scrollback) must still render the visible screen coherently and accept typing.
  // The one-line PTY test above never exceeded the viewport, so it never exercised the CUP clamp: the
  // worker used to sync viewport+500 scrollback rows, the cell-diff positions each by absolute CUP, and a
  // viewport-sized client clamps every row past its height to the bottom — smashing the screen into garble
  // and stranding the composer cursor. Viewport-only sync (mosh model) fixes it.
  test('a scrollback-overflowing session renders the viewport cleanly and accepts typing (no CUP clamp)', async ({ page }) => {
    await openCTM(page);
    const flagOn = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    test.skip(!flagOn, 'state-sync disabled in this run — set CTM_STATE_SYNC=1 to exercise the e2e');

    // Print 200 lines (far more than any fitted viewport ⇒ guaranteed scrollback), then `cat` keeps the
    // PTY alive and echoes typed input back through the same worker→frame→client path.
    const id = await createSession(
      page, 'sh',
      ['-c', 'i=1; while [ $i -le 200 ]; do echo "LINE-$i"; i=$((i+1)); done; cat'],
    );
    await waitForTerminalOutput(page, 'LINE-200', { sessionId: id });

    // The two NEWEST lines must BOTH be visible & in order. Under the old clamp, LINE-199 was written to
    // the bottom row then overwritten by LINE-200 (all overflow rows collapse onto the last row), so
    // LINE-199 vanished — a clean single discriminator between garbled (old) and coherent (fixed).
    const afterOutput = await getTerminalText(page, id);
    expect(afterOutput).toContain('LINE-200');
    expect(afterOutput).toContain('LINE-199');

    // Typing must echo (the symptom was "can't type anything"). `cat` + PTY echo surface it via a frame.
    await sendInput(page, 'TYPED-OK\r');
    await waitForTerminalOutput(page, 'TYPED-OK', { sessionId: id });
    const afterTyping = await getTerminalText(page, id);
    expect(afterTyping).toContain('TYPED-OK');
  });
});
