// @ts-check
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, collectConsoleErrors, installRenderIsolation,
  waitForTerminalInputAdmission } = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const ECHO_PROG = path.join(MOCK_DIR, 'interactive-echo.js');

// Event-bound paint barrier: resolves once the browser has painted the frame the preceding
// action produced -- the wave's double-rAF helper (tests/rendering/helpers/terminal-helpers.js:71).
// It stands in for the fixed settle sleeps this file used to take around tab switches, per
// §9-F ("each sleep -> await the paint or scroll state it stands in for").
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Structural idle: the session under test is NOT the active tab. The idle these tests used to
// spend wall-clock on is real (a tab sits inactive while another session runs), but nothing on
// the snapshot-restore path branches on elapsed time, so the assertion is the state itself.
async function expectTabInactive(page, sessionId) {
  expect(await page.evaluate((id) => window._ctmState?.activeTab !== id, sessionId)).toBe(true);
}

installRenderIsolation(test);

test.describe('Stale tab recovery and real keyboard input', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('long-idle tab restores content after switching back', async ({ page }) => {
    test.setTimeout(120000);

    // Create session with distinctive output
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("===LONG_IDLE_MARKER===\\nLine 2 of idle session\\nLine 3 here\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===LONG_IDLE_MARKER===');

    // Switch away to a different session
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER_TAB===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER_TAB===');

    // The "long idle" is structural, not temporal: the tab under test stays INACTIVE while the
    // other session runs, and no client or server path gates the snapshot restore below on
    // elapsed wall clock (the restore branches on route/generation state, never on a staleness
    // deadline), so a real 10 s idle covers no state the switch-back assertions read. Wait on
    // what those assertions need instead: the tab is the inactive one and its frames have painted.
    await expectTabInactive(page, sid);
    expect(await page.evaluate((id) => !!window._ctmState?.sessions?.get(id)?.term, sid)).toBe(true);
    await waitForPaint(page);

    // Switch back to the original session
    await switchTab(page, sid);

    // Wait for snapshot restore — allow up to 20s for auto-reflow recovery path
    await waitForTerminalOutput(page, '===LONG_IDLE_MARKER===', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('===LONG_IDLE_MARKER===');
    expect(text).toContain('Line 2 of idle session');
  });

  test('tab with heavy scrollback restores after switch-away', async ({ page }) => {
    test.setTimeout(120000);

    // Create a session that generates lots of output (fills scrollback)
    const sid = await createSession(page, 'node', ['-e', `
      for (let i = 0; i < 500; i++) process.stdout.write('SCROLL_LINE_' + i + '\\n');
      process.stdout.write('===SCROLL_DONE===\\n');
      setInterval(()=>{},60000);
    `]);
    await waitForTerminalOutput(page, '===SCROLL_DONE===');

    // Switch away
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===FILLER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===FILLER===');
    // This tab is the inactive one while the filler session runs -- the ordering the
    // switch-back restore below exercises. No wall-clock settle participates: let the
    // frames land and switch back.
    await expectTabInactive(page, sid);
    await waitForPaint(page);

    // Switch back
    await switchTab(page, sid);
    await waitForTerminalOutput(page, '===SCROLL_DONE===', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('===SCROLL_DONE===');
    // Verify some scrollback lines survived
    expect(text).toContain('SCROLL_LINE_');
  });

  test('auto-reflow recovery kicks in on snapshot timeout', async ({ page }) => {
    test.setTimeout(120000);

    // Create session
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("===REFLOW_TEST===\\nContent must survive\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===REFLOW_TEST===');

    // Switch away, wait, switch back
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===OTHER===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===OTHER===');
    // Same structural idle as the idle test: the tab is inactive and painted, and the
    // recovery path below is driven by the request/response, not by elapsed time.
    await expectTabInactive(page, sid);
    await waitForPaint(page);

    await switchTab(page, sid);

    // Whether snapshot arrives immediately or via auto-reflow, content should appear
    await waitForTerminalOutput(page, '===REFLOW_TEST===', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('===REFLOW_TEST===');
    expect(text).toContain('Content must survive');
  });

  test('real keyboard input: type and see echo', async ({ page }) => {
    test.setTimeout(90000);

    // Create a mock interactive session
    const sid = await createSession(page, 'node', [ECHO_PROG]);
    await waitForTerminalOutput(page, '===ECHO_READY===');

    // Send input via WS — same path as xterm.js onData → ws.send.
    // "Fully subscribed" is a state, not 1 s: wait for the same admission predicate the send
    // path itself evaluates (routeLive on the current socket generation, runtime-12.js:1377).
    await waitForTerminalInputAdmission(page, sid);
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'KEYBOARD_TEST_123\r' }));
    }, sid);

    // Verify the echoed output appears
    await waitForTerminalOutput(page, 'OUTPUT: KEYBOARD_TEST_123', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('OUTPUT: KEYBOARD_TEST_123');
  });

  test('real keyboard: Ctrl+C cancels and recovers', async ({ page }) => {
    test.setTimeout(90000);

    const sid = await createSession(page, 'node', [ECHO_PROG]);
    await waitForTerminalOutput(page, '===ECHO_READY===');

    // Send text + Ctrl+C atomically via WS
    await waitForTerminalInputAdmission(page, sid);
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'should_be_cancelled\x03' }));
    }, sid);
    await waitForTerminalOutput(page, 'CANCELLED', { sessionId: sid });

    // Send new command + Enter atomically after cancel
    await waitForTerminalInputAdmission(page, sid);
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'AFTER_CANCEL\r' }));
    }, sid);

    await waitForTerminalOutput(page, 'OUTPUT: AFTER_CANCEL', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('CANCELLED');
    expect(text).toContain('OUTPUT: AFTER_CANCEL');
  });

  test('real keyboard input survives tab switch', async ({ page }) => {
    test.setTimeout(120000);

    // Create interactive session
    const sid = await createSession(page, 'node', [ECHO_PROG]);
    await waitForTerminalOutput(page, '===ECHO_READY===');

    // Send a command via WS input (same path as xterm.js keyboard → WS)
    await waitForTerminalInputAdmission(page, sid);
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'BEFORE_SWITCH\r' }));
    }, sid);
    await waitForTerminalOutput(page, 'OUTPUT: BEFORE_SWITCH', { sessionId: sid });

    // Switch away
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===TEMP===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===TEMP===');
    await expectTabInactive(page, sid);
    await waitForPaint(page);

    // Switch back
    await switchTab(page, sid);
    await waitForTerminalOutput(page, 'OUTPUT: BEFORE_SWITCH', { sessionId: sid });

    // Verify input still works after snapshot restore by sending full line via WS.
    // switchTab above already proved the snapshot arrived and rendered (its activation wait
    // is event-bound), so what remains is the transport route: wait for the admission gate
    // itself instead of "2 s to let the server process the subscribe".
    await waitForTerminalInputAdmission(page, sid);
    await page.evaluate((sid) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: 'AFTER_SWITCH\r' }));
    }, sid);
    // The output might not arrive via live subscription (race), so request reflow as backup.
    // No "give it 3 s" budget: the wait is on the asserted state itself -- either the live
    // delivery already landed in the buffer, or the reflow branch below waits for it.
    const afterText = await getTerminalText(page, sid);
    if (!afterText.includes('OUTPUT: AFTER_SWITCH')) {
      // Live output missed — trigger reflow to get latest headless terminal state
      await page.evaluate((sid) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'reflow', id: sid, cols: 120, rows: 30 }));
      }, sid);
      await waitForTerminalOutput(page, 'OUTPUT: AFTER_SWITCH', { sessionId: sid });
    }

    const text = await getTerminalText(page, sid);
    expect(text).toContain('OUTPUT: BEFORE_SWITCH');
    expect(text).toContain('OUTPUT: AFTER_SWITCH');
  });

  test('multiple rapid switches with keyboard input between each', async ({ page }) => {
    test.setTimeout(180000);

    // Create 3 interactive sessions
    const sessions = [];
    for (let i = 0; i < 3; i++) {
      const sid = await createSession(page, 'node', [ECHO_PROG]);
      // createSession already waits for terminal init; wait for echo_ready in this specific session
      await waitForTerminalOutput(page, '===ECHO_READY===', { sessionId: sid });
      // "Tab fully active and focused" is the transport route, not 500 ms: createSession
      // above already proved activation + restore, so wait for the admission gate the
      // send below needs.
      await waitForTerminalInputAdmission(page, sid);

      // Send a unique marker in each via WS input (atomic send)
      await page.evaluate(({ sid, marker }) => {
        window._ctmState.ws.send(JSON.stringify({ type: 'input', id: sid, data: marker + '\r' }));
      }, { sid, marker: `SHELL_${i}_MARKER` });
      await waitForTerminalOutput(page, `OUTPUT: SHELL_${i}_MARKER`, { sessionId: sid });
      sessions.push(sid);
    }

    // Rapid cycle: switch to each and verify content survived
    for (let cycle = 0; cycle < 2; cycle++) {
      for (let i = 0; i < 3; i++) {
        await switchTab(page, sessions[i]);
        await waitForTerminalOutput(page, `OUTPUT: SHELL_${i}_MARKER`, { sessionId: sessions[i] });
        const text = await getTerminalText(page, sessions[i]);
        expect(text).toContain(`OUTPUT: SHELL_${i}_MARKER`);
      }
    }
  });

  test('tab switch during heavy output does not lose content', async ({ page }) => {
    test.setTimeout(120000);

    // Session that outputs continuously
    const sid = await createSession(page, 'node', ['-e', `
      let i = 0;
      const iv = setInterval(() => {
        process.stdout.write('HEAVY_' + i + '\\n');
        i++;
        if (i >= 200) { clearInterval(iv); process.stdout.write('===HEAVY_DONE===\\n'); }
      }, 20);
      setInterval(()=>{},60000);
    `]);

    // Wait for some output to start
    await waitForTerminalOutput(page, 'HEAVY_0', { sessionId: sid });

    // Switch away mid-stream
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===PARK===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===PARK===');

    // Structural proof that the switch really interrupted the stream (the property the deleted
    // 8 s wait stood in for): the heavy session is the inactive one, and its own terminal has
    // not seen the end marker yet. Its output keeps flowing to the headless worker regardless,
    // and the wait after switchTab below is the barrier for the content the assertions read.
    await expectTabInactive(page, sid);
    expect(await getTerminalText(page, sid)).not.toContain('===HEAVY_DONE===');

    // Switch back — all output should be in headless terminal
    await switchTab(page, sid);
    await waitForTerminalOutput(page, '===HEAVY_DONE===', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('===HEAVY_DONE===');
  });

  test('snapshot timeout produces recovery, not blank terminal', async ({ page }) => {
    test.setTimeout(120000);
    const consoleWarnings = [];
    page.on('console', (msg) => {
      if (msg.text().includes('[snapshot]')) {
        consoleWarnings.push(msg.text());
      }
    });

    // Create session with content
    const sid = await createSession(page, 'node', ['-e',
      'process.stdout.write("===TIMEOUT_GUARD===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===TIMEOUT_GUARD===');

    // Switch away, wait, switch back
    await createSession(page, 'node', ['-e',
      'process.stdout.write("===WAIT===\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, '===WAIT===');
    // The recovery below is a request/response (snapshot or auto-reflow), not a 4 s budget:
    // the tab is structurally idle and the switch-back wait is the barrier for its content.
    await expectTabInactive(page, sid);
    await waitForPaint(page);

    await switchTab(page, sid);

    // Content must eventually appear (via snapshot or auto-reflow)
    await waitForTerminalOutput(page, '===TIMEOUT_GUARD===', { sessionId: sid });
    const text = await getTerminalText(page, sid);
    expect(text).toContain('===TIMEOUT_GUARD===');

    // Verify terminal is NOT blank (has non-whitespace content)
    const nonEmpty = text.replace(/\s/g, '').length;
    expect(nonEmpty).toBeGreaterThan(10);
  });
});
