// @ts-check
// Agent-TUI width policy on a narrowing resize:
//   - FIT-THE-PANE (default, CTM_FIT_AGENT_PANE!==false): the grid narrows to the pane
//     (no horizontal scrollbar) and the scrollback is CLEARED + the live frame redrawn,
//     so there is nothing for xterm to lossy-reflow into stranded fragments. History stays
//     in the server transcript / Conv view.
//   - LEGACY PIN (CTM_FIT_AGENT_PANE=false): the grid keeps its authored width and the
//     container scrolls horizontally (the prior behavior; kept for rollback).
//   - RAW (both off): xterm owns native reflow. This is the rollback contract: the grid
//     still narrows and does not retain legacy horizontal pinning.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, resizeViewport, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function authorWideContentAndNarrow(page, { fitOff, pinOff, settled }) {
  await openCTM(page);
  await page.evaluate(({ fitOff, pinOff }) => {
    if (fitOff) window.CTM_FIT_AGENT_PANE = false;
    if (pinOff) window.CTM_DISABLE_PIN_GRID = true;
  }, { fitOff: !!fitOff, pinOff: !!pinOff });
  const sid = await createSession(page, 'node', ['-e', 'process.stdout.write("BOOT\\n"); setInterval(()=>{},60000);']);
  await waitForTerminalOutput(page, 'BOOT');
  const gridCols = await page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    s.agentType = 'codex';
    // meta.agentType wins in _clientAgentTypeForSession, and onSessionsList replaces s.meta with the server row
    // (agentType shell) ~95 ms later, after which the pin clamp never applies: pin it through an accessor.
    let meta = { ...(s.meta || {}), agentType: 'codex' };
    Object.defineProperty(s, 'meta', { configurable: true, get: () => meta, set: (v) => { meta = { ...(v || {}), agentType: 'codex' }; } });
    return s.term.cols;
  }, sid);
  // Author EXACTLY grid-width Codex content: prefix + spaces + right-aligned chip filling
  // the line to exactly W cols (right edge), like a Codex token chip.
  await page.evaluate(({ id, W }) => {
    const fill = (prefix, chip) => prefix + ' '.repeat(Math.max(1, W - prefix.length - chip.length)) + chip;
    const lines = [];
    for (let i = 0; i < 25; i++) lines.push(fill('Rung ' + i + ': characterize devtunnel', 'gpt-5.5 ' + i + 'k'));
    lines.push('─'.repeat(W));
    lines.push(fill('The CLI logged: LI (no creds)', 'fia'));
    window.onOutput({ id, type: 'output', data: lines.join('\r\n') + '\r\n', frame: 0 });
  }, { id: sid, W: gridCols });
  // The fit is deliberately deferred while the session's own output is < STREAM_RESIZE_REAL_QUIET_MS (2 s)
  // old; wait for that guard to clear so the narrowing below is a genuine, un-deferred resize. That wait
  // (an event, no deadline beyond the per-test hang guard) is the state the 600 ms sleep here stood in for
  // -- and a fixed 600 ms could never satisfy a 2 s guard.
  await page.waitForFunction((id) => !_terminalGeometryOutputInFlight(window._ctmState.sessions.get(id)), sid);
  // Genuine narrow + fit.
  await resizeViewport(page, 700, 720);
  await page.evaluate(() => { if (typeof fitActiveTerminal === 'function') fitActiveTerminal(); });
  // The fit runs on a rAF, then the narrowing clears the scrollback and requests a redraw: wait for the
  // case's END STATE (not a fixed delay) so a loaded host cannot race the measurement.
  const measure = () => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const b = s.term.buffer.active;
    let stranded = 0;
    for (let i = 0; i < b.length; i++) {
      const t = (b.getLine(i)?.translateToString(true)) || '';
      if (/^\s*fia\s*$/.test(t) || /^\s*gpt-5\.5 \d+k\s*$/.test(t)) stranded++;
    }
    const xt = s.container.querySelector('.xterm');
    const scrollable = xt ? (xt.scrollWidth > xt.clientWidth + 2) : false;
    return { cols: s.term.cols, stranded, scrollable };
  }, sid);
  let after;
  await expect.poll(async () => { after = await measure(); return settled(after, gridCols); }).toBe(true);
  return { gridCols, after };
}

test('fit-the-pane (default): narrow fits the pane, no strand, no horizontal scroll', async ({ page }) => {
  test.setTimeout(90000);
  const { gridCols, after } = await authorWideContentAndNarrow(page, { settled: (a, g) => a.cols < g && a.stranded === 0 && !a.scrollable });
  expect(after.cols).toBeLessThan(gridCols); // grid narrowed to fit the pane
  expect(after.stranded).toBe(0);            // scrollback cleared → nothing stranded
  expect(after.scrollable).toBe(false);      // fits the pane → NO horizontal scrollbar
});

test('legacy pin (CTM_FIT_AGENT_PANE=false): narrow keeps grid width, scrolls horizontally', async ({ page }) => {
  test.setTimeout(90000);
  const { gridCols, after } = await authorWideContentAndNarrow(page, { fitOff: true, settled: (a, g) => a.cols === g && a.stranded === 0 && a.scrollable });
  expect(after.cols).toBe(gridCols);   // grid did NOT shrink (pinned)
  expect(after.stranded).toBe(0);      // no reflow → no stranded fragments
  expect(after.scrollable).toBe(true); // clipped right edge is horizontally scrollable
});

test('raw (fit+pin off): native reflow narrows without legacy horizontal pinning', async ({ page }) => {
  test.setTimeout(90000);
  const { gridCols, after } = await authorWideContentAndNarrow(page, { fitOff: true, pinOff: true, settled: (a, g) => a.cols < g && !a.scrollable });
  expect(after.cols).toBeLessThan(gridCols); // grid narrowed (raw reflow)
  expect(after.scrollable).toBe(false);      // pinning is disabled
});
