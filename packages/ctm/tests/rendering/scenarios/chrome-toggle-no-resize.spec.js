// Part A (the real fix): CTM's terminal-area chrome is now top-anchored OVERLAYS, so
// showing/hiding it never changes #terminal-area's measured height — and therefore never
// makes the client recompute the agent's row count and SIGWINCH the PTY (the "rows
// 45<->43 chrome flap" that baked duplicate scrollback blocks). This drives the REAL
// chrome (the absolute #queue-bar overlay and the absolute .compact-banner overlay) in a
// real browser and asserts the terminal grid + #terminal-area height stay constant and
// ZERO PTY `resize` frames are sent across each toggle.
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, waitForTerminalOutput, waitForTerminalActivationSettled, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openCTM(page);
});

async function instrument(page) {
  await page.evaluate(() => {
    const ws = window._ctmState.ws;
    window.__rs = { resize: [] };
    if (!window.__rsOrig) window.__rsOrig = ws.send.bind(ws);
    ws.send = function (raw) {
      try { const m = JSON.parse(raw); if (m && m.type === 'resize') window.__rs.resize.push({ id: m.id, cols: m.cols, rows: m.rows }); } catch {}
      return window.__rsOrig(raw);
    };
  });
}
const markAgent = (page, sid) => page.evaluate((s) => {
  const sess = window._ctmState.sessions.get(s);
  if (sess) sess.meta = { ...(sess.meta || {}), agentType: 'claude', cmd: '/usr/local/bin/claude' };
}, sid);
const snapshot = (page, sid) => page.evaluate((s) => {
  const sess = window._ctmState.sessions.get(s);
  const ta = document.getElementById('terminal-area');
  return {
    cols: sess.term.cols, rows: sess.term.rows,
    termAreaH: ta ? Math.round(ta.getBoundingClientRect().height) : -1,
    resizeFrames: window.__rs.resize.filter((r) => r.id === s).length,
  };
}, sid);

// Event-bound barrier replacing the fixed "ResizeObserver + fit debounce window" margins. Editing
// the DOM chrome (display flip / prepend) can make #terminal-area's ResizeObserver
// (public/index.html:31312) schedule fitActiveTerminal on the next rAF — coalesced in the
// module-level `_fitDebounce` (public/js/terminal/runtime-21.js:403-407) — and the
// activation-settle / pane-refit paths schedule coalesced 180 ms timers
// (public/js/terminal/runtime-18.js:884,940). Two frames let the ResizeObserver callback and the
// rAF-coalesced fit run ahead of us; the flags then going clear proves the fit pipeline ran to
// completion. That completion -- not a 350 ms margin -- is the causal barrier the
// `resizeFrames === 0` negatives need; the double-rAF idiom is
// tests/rendering/helpers/terminal-helpers.js:71.
async function waitForFitQuiescent(page, sessionId) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s?.term) return false;
    const debouncePending = typeof _fitDebounce !== 'undefined' && _fitDebounce !== null;
    return !debouncePending && !s._activationSettleFitTimer && !s._terminalPaneRefitTimer;
  }, sessionId);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function newAgentSession(page) {
  const sid = await createSession(page, 'node', ['-e', "process.stdout.write('===READY===\\r\\n');setInterval(()=>{},60000);"]);
  await waitForTerminalOutput(page, '===READY===', { sessionId: sid });
  await markAgent(page, sid);
  // Let the activation-settle fit pass before we instrument: this helper waits on exactly that
  // (terminal-helpers.js:225 -> s._activationSettleFitTimer clear + a settled resume-state + two
  // frames), so the instrumentation below cannot later attribute its resize frame to a toggle.
  await waitForTerminalActivationSettled(page, sid);
  await instrument(page);
  return sid;
}

test('toggling the #queue-bar overlay never resizes the terminal', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const before = await snapshot(page, sid);

  // Show the queue bar (absolute overlay) — must NOT change terminal-area height.
  await page.evaluate(() => { document.getElementById('queue-bar').style.display = 'block'; });
  await waitForFitQuiescent(page, sid);
  const shown = await snapshot(page, sid);
  expect(shown.cols, 'cols unchanged when queue-bar shows').toBe(before.cols);
  expect(shown.rows, 'rows unchanged when queue-bar shows').toBe(before.rows);
  expect(shown.termAreaH, 'terminal-area height unchanged when queue-bar shows').toBe(before.termAreaH);
  expect(shown.resizeFrames, 'no PTY resize when queue-bar shows').toBe(0);

  // Hide it again.
  await page.evaluate(() => { document.getElementById('queue-bar').style.display = 'none'; });
  await waitForFitQuiescent(page, sid);
  const hidden = await snapshot(page, sid);
  expect(hidden.rows, 'rows unchanged when queue-bar hides').toBe(before.rows);
  expect(hidden.termAreaH).toBe(before.termAreaH);
  expect(hidden.resizeFrames, 'no PTY resize across the full queue-bar toggle').toBe(0);
});

test('inserting/removing the .compact-banner overlay never resizes the terminal', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const before = await snapshot(page, sid);

  // Insert a compact banner exactly as showCompactBannerIfStale does (prepend to the
  // session container). As an absolute overlay it must not steal terminal rows.
  await page.evaluate((s) => {
    const sess = window._ctmState.sessions.get(s);
    const b = document.createElement('div');
    b.className = 'compact-banner';
    const msg = document.createElement('span');
    msg.className = 'compact-msg';
    msg.textContent = 'Idle for 3 days. Compact to free context.';
    const btn = document.createElement('button');
    btn.textContent = 'Compact';
    b.append(msg, btn);
    sess.container.prepend(b);
  }, sid);
  await waitForFitQuiescent(page, sid);
  const shown = await snapshot(page, sid);
  expect(shown.rows, 'rows unchanged when compact banner shows').toBe(before.rows);
  expect(shown.termAreaH).toBe(before.termAreaH);
  expect(shown.resizeFrames, 'no PTY resize when compact banner inserted').toBe(0);

  // Remove it.
  await page.evaluate((s) => {
    const sess = window._ctmState.sessions.get(s);
    const b = sess.container.querySelector('.compact-banner');
    if (b) b.remove();
  }, sid);
  await waitForFitQuiescent(page, sid);
  const removed = await snapshot(page, sid);
  expect(removed.rows, 'rows unchanged when compact banner removed').toBe(before.rows);
  expect(removed.resizeFrames, 'no PTY resize across the full compact-banner toggle').toBe(0);
});

test('the .xterm fills #terminal-area with no gap (overlay chrome did not under-size it)', async ({ page }) => {
  test.setTimeout(45000);
  const sid = await newAgentSession(page);
  const gap = await page.evaluate((s) => {
    const sess = window._ctmState.sessions.get(s);
    const ta = document.getElementById('terminal-area').getBoundingClientRect();
    const xt = sess.container.querySelector('.xterm').getBoundingClientRect();
    return { bottomGap: Math.round(ta.bottom - xt.bottom) };
  }, sid);
  // The terminal canvas must reach (within a row) the bottom of the terminal area —
  // i.e. moving chrome to overlays did not leave the grid short.
  expect(Math.abs(gap.bottomGap), 'xterm reaches terminal-area bottom: ' + JSON.stringify(gap)).toBeLessThanOrEqual(24);
});
