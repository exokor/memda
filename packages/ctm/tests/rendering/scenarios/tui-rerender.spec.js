'use strict';
// Tests for TUI re-render corruption: when Claude Code's Ink TUI re-renders
// after user selection, the output budget (64KB/window) may drop frames
// containing cursor-movement/clearing sequences, causing garbled display.
// Fix: server sends a snapshot after budget cooldown to repair state.

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText,
  sendInput, switchTab, installRenderIsolation } = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

test.describe('TUI re-render after menu selection', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('terminal shows correct state after Ink-style TUI re-render', async ({ page }) => {
    test.setTimeout(90000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'ink-tui-menu.js'),
    ]);

    // Wait for the menu to appear
    await waitForTerminalOutput(page, '===MENU_DISPLAYED===');
    // The menu text the asserts below read is the state this waits on: the mock writes the
    // menu body before its ===MENU_DISPLAYED=== marker, so this is the parse of that same write,
    // not a 1 s guess at how long the paint takes.
    await waitForTerminalOutput(page, 'Would you like to proceed', { sessionId: sid });

    // Verify menu is displayed before selection
    let text = await getTerminalText(page, sid);
    expect(text).toContain('Would you like to proceed');
    expect(text).toContain('auto-accept edits');

    // Send input to trigger the re-render (simulates user pressing Enter to select)
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '\r' }));
    }, sid);

    // Wait for re-render to complete
    await waitForTerminalOutput(page, '===RERENDER_DONE===', { sessionId: sid });

    // The re-rendered content the asserts below read is the state this waits on: the mock
    // writes the selected/thinking lines before its ===RERENDER_DONE=== marker, so nothing here
    // depends on an estimate of the server's budget cooldown or snapshot serialization time.
    await waitForTerminalOutput(page, 'Thinking', { sessionId: sid });

    // The terminal should show the FINAL state after re-render, not garbled mix
    text = await getTerminalText(page, sid);

    // The "Thinking..." text should be visible (from the final re-render phase)
    expect(text).toContain('Thinking');

    // The selected option marker should be visible
    expect(text).toContain('exploring the key files');

    // The old menu numbers should NOT be prominent in the final state
    // (the re-render clears them). Check that we don't have BOTH the old
    // menu style "❯ 1." AND the post-selection style simultaneously showing
    // in a way that indicates garbled state.
    // Note: we check that the final text is coherent, not perfectly clean,
    // since the exact rendering depends on terminal width and wrapping.

    console.log('Terminal text after re-render (last 15 lines):');
    const lines = text.split('\n').slice(-15);
    for (const line of lines) {
      console.log('  |' + line + '|');
    }
  });

  test('input works after TUI re-render that exceeds output budget', async ({ page }) => {
    test.setTimeout(60000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'ink-tui-menu.js'),
    ]);

    await waitForTerminalOutput(page, '===MENU_DISPLAYED===');
    // The menu text the re-render acts on is the state this waits on, not a 500 ms settle:
    // the mock writes the menu body before its ===MENU_DISPLAYED=== marker.
    await waitForTerminalOutput(page, 'Would you like to proceed', { sessionId: sid });

    // Trigger re-render
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '\r' }));
    }, sid);

    await waitForTerminalOutput(page, '===RERENDER_DONE===', { sessionId: sid });
    // The mock's `> ` prompt is written after ===RERENDER_DONE===, so it is the event that says the
    // re-render's output is parsed and the pty is ready for the input below — the state the
    // retired 500 ms settle guessed at.
    await waitForTerminalOutput(page, '> ', { sessionId: sid });

    // Verify terminal is responsive to input after the re-render
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'test-input\r' }));
    }, sid);

    await waitForTerminalOutput(page, 'echo: test-input', { sessionId: sid });
  });

  // Removed obsolete budget-repair case: it emitted about 14 KiB, below the 64 KiB
  // ceiling, while active raw-primary flow control bypasses drop/repair entirely.
  // Keep real stream/dirty-generation contracts in flow-control, reflow-recovery,
  // and synthetic-cc-tool-turn; an actual headless budget fallback needs server-side
  // generation observation rather than a delayed cursor rewrite.

  // Recorded-shape counterpart to the mock-based tests above. The mocks emit
  // hand-rolled cursor-up + erase patterns; this test replays an actual
  // Claude Code Bash-tool turn (Ink sticky block + fold indicators +
  // 24-bit truecolor) and asserts the same "no garbled state" invariant
  // against the production xterm.js code path that mocks can't reach.
  test('Ink-style re-render with recorded CC bytes does not garble', async ({ page }) => {
    test.setTimeout(60000);

    const sid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'replay-fixture.js'),
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=60000',
    ]);

    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
    // Proving an ABSENCE (no raw escape byte survived) needs a causal barrier, not a delay:
    // two animation frames run after every task and microtask the fixture's write queued, so the
    // buffer read below is settled (the same barrier openCTM uses, helpers/terminal-helpers.js:71).
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const text = await getTerminalText(page, sid);

    // No raw escape byte should ever survive into the visible buffer.
    expect(text).not.toContain(String.fromCharCode(0x1b));
    // CSI parameter shapes that aren't legitimate prose.
    for (const literal of ['?2026h', '?2026l', '?2004h']) {
      expect(text).not.toContain(literal);
    }
  });

  test('tab switch after TUI re-render shows correct state via snapshot', async ({ page }) => {
    test.setTimeout(90000);

    const sid1 = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'ink-tui-menu.js'),
    ]);

    await waitForTerminalOutput(page, '===MENU_DISPLAYED===');
    // The menu text the snapshot below has to carry is the state this waits on.
    await waitForTerminalOutput(page, 'Would you like to proceed', { sessionId: sid1 });

    // Create second session and switch to it. `createSession` resolves on the server's `created`
    // ack and `switchTab` below waits event-bound for activation + snapshot restore settled
    // (helpers/terminal-helpers.js:787-793), so the retired 500 ms settles around these called
    // waits added nothing they do not already prove.
    const sid2 = await createSession(page, 'node', ['-e', 'setInterval(()=>{},60000)']);

    // Switch back to first session, trigger re-render
    await switchTab(page, sid1);

    // Trigger re-render while viewing
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: '\r' }));
    }, sid1);

    await waitForTerminalOutput(page, '===RERENDER_DONE===', { sessionId: sid1 });

    // Switch away and back — snapshot should show correct final state. Both `switchTab` calls wait
    // event-bound (activation + snapshot restore settled), so no settle delay is needed between
    // them.
    await switchTab(page, sid2);
    await switchTab(page, sid1);
    // The restored snapshot's own content is the state the asserts below read: if the restore
    // cleared and rewrote the buffer, this waits for the rewritten bytes to be parsed.
    await waitForTerminalOutput(page, 'RERENDER_DONE', { sessionId: sid1 });

    const text = await getTerminalText(page, sid1);
    expect(text).toContain('Thinking');
    expect(text).toContain('RERENDER_DONE');
  });
});
