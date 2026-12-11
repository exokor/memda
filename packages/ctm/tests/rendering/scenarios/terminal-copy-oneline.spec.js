'use strict';

// (copy-oneline) -- the REAL-GESTURE proof.
//
// The bug shipped because the only browser proof dispatched a SYNTHETIC `ClipboardEvent` at xterm's
// textarea (`tests-e2e/terminal-clean-copy.test.js:178,279`). A synthetic event never exercises
// `attachCustomKeyEventHandler` (`public/index.html` ~:10963-10985), which is the exact seam that
// wrote `term.getSelection()` raw on Cmd/Ctrl+C and `preventDefault()`ed the real `copy` event.
//
// This spec presses REAL keys in the REAL page, exactly a user's gesture:
//   * a real shell session (`/bin/bash`) prints the fixture's ANSI rows from
//     `tests/golden/clean-copy/synthetic-command.ansi` (the measured rows, 202 cols);
//   * a real `page.mouse` drag selects cells on the xterm screen element;
//   * `page.keyboard.press('Meta+C')` / `('Control+C')` is the real shortcut;
//   * `navigator.clipboard.readText()` reads the real clipboard (permissions granted).
//
// It fails on the pre-fix tree: the shortcut wrote the raw hard-wrapped rows (2 `\n`), so one would
// see a multi-line clipboard instead of the one-line command.
//
// Terminal width matters. `clean-copy.js` rejoins a wrapped row only when the next token provably
// could not have fit (`lastCol + 1 + tokenWidth > edge`, edge = cols - 1). Run over the fixture's own
// rows with the real pure module, the command rejoins to exactly one line for cols in [197, 202]:
// below 197 the 197-wide middle row soft-wraps into an extra display row the greedy test then splits,
// and at >= 203 the fit test stops joining. This spec paints the fixture, then pins the grid to
// TARGET_COLS inside that window and asserts the cols it got, so a silent refit cannot turn it
// into a false pass. (The harness pane's own fit is not reproducible run to run, and it clobbers a
// pin issued before the paint; pinning AFTER the paint also lets xterm rejoin the row it softly
// wrapped, so the buffer matches a terminal authored at the owner's width -- see paintAtOwnerWidth.)

const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  sendInput,
  getTerminalText,
  getBaseURL,
  waitForTerminalOutput,
  waitForTerminalInputAdmission,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The measured page: 1568x900 (the viewport the bug was reproduced at).
test.use({ viewport: { width: 1568, height: 900 } });

const FIXTURE = path.join(__dirname, '..', '..', 'golden', 'clean-copy', 'synthetic-command.ansi');

// The synthetic command, verbatim: the fixture's three hard-wrapped rows
// rejoin to exactly this one line, with single spaces at the wrap seams.
const EXPECTED_COMMAND = "cd /srv/app; while :; do clear; date; ps -o pid,etime,%cpu,rss,command -p \"$(pgrep -f 'run-server.js serve' | paste -sd, -)\" 2>/dev/null | cut -c1-110; echo; ls -lhT /var/log/app/current/*/*.log /srv/app/state/*.json /srv/app/archive/2026/*/*.gz /srv/app/exports/*.csv 2>/dev/null | awk '{print $5, $8, $10}'; [ -f /var/log/app/server.err ] && tail -3 /var/log/app/server.err | cut -c1-150; sleep 10; done";

// The captured terminal was 202 cols; the measured rejoin window is [197, 202] (see the header). Aim
// for the middle so a one-column fit drift cannot leave it.
const TARGET_COLS = 200;
const REJOIN_MIN_COLS = 197;
const REJOIN_MAX_COLS = 202;

// ------------------------------------------------------------------------------------------------
// Page helpers (all renderer-agnostic: coordinates come from the screen element's rect and the
// terminal's own cols/rows, so DOM, canvas and WebGL renderers behave the same -- unlike the
// `.xterm-rows > div` DOM probe, which only exists under the DOM renderer).
// ------------------------------------------------------------------------------------------------

async function grantClipboard(page) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: getBaseURL() });
}

// The terminal's cols once the fit machinery has settled. `fitActiveTerminal` coalesces every resize
// (ResizeObserver on #terminal-area, window resize) into a single requestAnimationFrame, so two frames
// are a causal barrier: any refit queued before the call has run by then.
async function settledCols(page, sessionId) {
  return page.evaluate((sid) => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const s = window._ctmState?.sessions?.get(sid);
      resolve(s && s.term ? s.term.cols : 0);
    }));
  }), sessionId);
}

// Pin the session terminal to `cols`, settled, and then FREEZE the grid so nothing can move it again.
//
// The pin is issued AFTER the print (see paintAtOwnerWidth) because the harness pane's own fit reflows
// the fixture to whatever width the pane happens to get.
//
// The freeze is load-bearing, not belt-and-braces. The app's own fit (the `#terminal-area`
// ResizeObserver -> `fitActiveTerminal` -> `fitAddon.fit()` -> `term.resize`) is free to run AGAIN
// after the pin, and under load it does: measured on this box, a refit to the harness pane's own
// 184 cols landed ~2.1 s after the pin and re-wrapped the buffer, moving the command from buffer row
// 24 to 27. `findCommandSpan` had already returned row 24, so the drag selected the three prose rows
// ABOVE the command instead, and the copy took the ladder's clean form of THAT five-row selection --
// the reported `expected 0, received 4` -- even though Meta+C had reached the ladder (the shortcut
// global was called; the raw `CtmClientPlatform.copyText` path was not). Pinning is only meaningful
// if the grid cannot move underneath it, so every later `term.resize` for this session is refused.
// (Same "the spec owns the grid" idea as cell-validation.spec.js:568.)
async function pinCols(page, sessionId, cols) {
  await settledCols(page, sessionId);
  return page.evaluate(({ sid, c }) => {
    const s = window._ctmState.sessions.get(sid);
    s.term.resize(c, s.term.rows);
    s.term.resize = () => { /* the spec owns the grid: the app's own fit must not move it */ };
    return s.term.cols;
  }, { sid: sessionId, c: cols });
}

// The freeze half of pinCols, for a case that reads the grid at its natural width instead of pinning
// it: the rows the drag is about to use must not be re-wrapped by a late app fit either.
async function freezeGrid(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (!s || !s.term) return null;
    s.term.resize = () => { /* the spec owns the grid: the app's own fit must not move it */ };
    return { cols: s.term.cols, rows: s.term.rows };
  }, sessionId);
}

async function readClipboard(page) {
  return page.evaluate(() => navigator.clipboard.readText());
}

function newlineCount(text) {
  return (String(text).match(/\n/g) || []).length;
}

// Locate the first/last buffer row of a wrapped command by content, and the drag columns.
async function findCommandSpan(page, sessionId, firstNeedle, lastNeedle) {
  return page.evaluate(({ sid, firstNeedle: f, lastNeedle: l }) => {
    const term = window._ctmState.sessions.get(sid).term;
    const buffer = term.buffer.active;
    const rows = [];
    for (let i = 0; i < buffer.length; i++) rows.push(buffer.getLine(i)?.translateToString(true) ?? '');
    const first = rows.findIndex((t) => t.includes(f));
    let last = -1;
    rows.forEach((t, i) => { if (t.includes(l)) last = i; });
    if (first < 0 || last < 0) return null;
    const startCol = Math.max(0, rows[first].search(/\S/));
    const endCol = rows[last].indexOf('done') + 'done'.length;
    return { first, last, startCol, endCol, cols: term.cols, viewportY: buffer.viewportY, rows: term.rows };
  }, { sid: sessionId, firstNeedle, lastNeedle });
}

// A real mouse drag over buffer cells: the screen element's rect gives the pixel grid.
async function dragCells(page, sessionId, startRow, startCol, endRow, endCol) {
  const g = await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    const el = document.querySelector(`[id="term-${sid}"] .xterm-screen`);
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, cols: s.term.cols, rows: s.term.rows, viewportY: s.term.buffer.active.viewportY };
  }, sessionId);
  const cw = g.w / g.cols;
  const ch = g.h / g.rows;
  const px = (c) => g.x + c * cw + cw / 2;
  const py = (row) => g.y + (row - g.viewportY) * ch + ch / 2;
  await page.mouse.move(px(startCol), py(startRow));
  await page.mouse.down();
  const steps = 20;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await page.mouse.move(px(startCol) + (px(endCol) - px(startCol)) * t, py(startRow) + (py(endRow) - py(startRow)) * t, { steps: 2 });
  }
  await page.mouse.move(px(endCol), py(endRow));
  await page.mouse.up();
  return page.evaluate((sid) => {
    const t = window._ctmState.sessions.get(sid).term;
    return { hasSelection: typeof t.hasSelection === 'function' ? t.hasSelection() : false, selection: t.getSelection() };
  }, sessionId);
}

// Print the fixture's 23 rows + 12 blank lines below (so the command is never on the viewport's last
// row, where a drag can fall off the edge).
async function printFixture(page, sessionId) {
  await waitForTerminalInputAdmission(page, sessionId);
  await sendInput(page, `clear; cat ${JSON.stringify(FIXTURE)}; for i in $(seq 1 12); do echo; done\n`);
  await waitForTerminalOutput(page, 'sleep 10; done', { sessionId, requireParsed: true });
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    try { s.term.scrollToBottom(); } catch { /* expected: a disposed terminal has no scroll state */ }
  }, sessionId);
}

// Paint the fixture, then pin the grid to the owner's rejoin width and return the cols in effect.
//
// The pin comes AFTER the print for a reason: the harness pane's own fit runs while the output streams
// and leaves the terminal at whatever width the pane happens to measure (the layout is not
// reproducible run to run), softly wrapping the 197-wide middle command row. A single widening
// `term.resize` then makes xterm REJOIN that wrapped row back to its authored shape, so the buffer
// ends up exactly as a terminal authored at the owner's width would show it -- without trying to win
// a race against the app's refit: `pinCols` freezes the grid so nothing can touch it between the pin
// and the copy (see the freeze note there).
async function paintAtOwnerWidth(page, sessionId) {
  await printFixture(page, sessionId);
  const cols = await pinCols(page, sessionId, TARGET_COLS);
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    try { s.term.scrollToBottom(); } catch { /* expected: a disposed terminal has no scroll state */ }
  }, sessionId);
  return cols;
}

// ------------------------------------------------------------------------------------------------

test.describe('terminal copy goes through the clean-copy ladder (real gesture)', () => {
  test.beforeEach(async ({ page }) => {
    await grantClipboard(page);
    await openCTM(page);
  });

  test('a real mouse drag + Meta+C on the wrapped command yields one line', async ({ page }) => {
    test.setTimeout(90_000);
    const sid = await createSession(page, '/bin/bash', ['--noprofile', '--norc'], { cols: TARGET_COLS, rows: 50 });
    const cols = await paintAtOwnerWidth(page, sid);
    expect(cols, 'the pinned grid must sit in the rejoin window').toBe(TARGET_COLS);

    const span = await findCommandSpan(page, sid, 'cd /srv/app; while', 'sleep 10; done');
    expect(span, 'the command rows must be painted').toBeTruthy();
    await page.evaluate((s) => window._ctmState.sessions.get(s).term.focus(), sid);

    const drag = await dragCells(page, sid, span.first, span.startCol, span.last, span.endCol);
    expect(drag.hasSelection, 'the real mouse drag must produce a selection').toBe(true);

    await page.keyboard.press('Meta+C');
    const clip = await readClipboard(page);
    expect(newlineCount(clip)).toBe(0);
    expect(clip).toBe(EXPECTED_COMMAND);
  });

  test('the same drag + Control+C copies one line and never sends \\x03 to the PTY', async ({ page }) => {
    test.setTimeout(90_000);
    const sid = await createSession(page, '/bin/bash', ['--noprofile', '--norc'], { cols: TARGET_COLS, rows: 50 });
    const cols = await paintAtOwnerWidth(page, sid);
    expect(cols, 'the pinned grid must sit in the rejoin window').toBe(TARGET_COLS);
    const before = await getTerminalText(page, sid);

    const span = await findCommandSpan(page, sid, 'cd /srv/app; while', 'sleep 10; done');
    expect(span, 'the command rows must be painted').toBeTruthy();
    await page.evaluate((s) => window._ctmState.sessions.get(s).term.focus(), sid);

    const drag = await dragCells(page, sid, span.first, span.startCol, span.last, span.endCol);
    expect(drag.hasSelection, 'the real mouse drag must produce a selection').toBe(true);

    await page.keyboard.press('Control+C');
    const clip = await readClipboard(page);
    expect(newlineCount(clip)).toBe(0);
    expect(clip).toBe(EXPECTED_COMMAND);

    // The shortcut is a copy, not SIGINT: the shell must not have painted a `^C` (the tty's ECHOCTL
    // marker for a raw \x03). Barrier: a marker echoed after the shortcut; a ^C would have been echoed
    // before it. The marker is computed so the typed command line itself cannot match.
    await sendInput(page, 'echo CC_BARRIER_$((6*7))\n');
    await waitForTerminalOutput(page, 'CC_BARRIER_42', { sessionId: sid, requireParsed: true });
    const after = await getTerminalText(page, sid);
    expect(after.includes('^C')).toBe(false);
    expect(after.length).toBeGreaterThanOrEqual(before.length);
  });

  test('three real short lines stay three lines', async ({ page }) => {
    test.setTimeout(90_000);
    const sid = await createSession(page, '/bin/bash', ['--noprofile', '--norc'], { cols: TARGET_COLS, rows: 50 });

    await waitForTerminalInputAdmission(page, sid);
    await sendInput(page, "clear; printf 'alpha\\nbeta\\ngamma\\n'\n");
    await waitForTerminalOutput(page, 'gamma', { sessionId: sid, requireParsed: true });
    await page.evaluate((s) => {
      const t = window._ctmState.sessions.get(s).term;
      try { t.scrollToBottom(); } catch { /* expected: a disposed terminal has no scroll state */ }
    }, sid);

    // The three output rows are exactly `alpha` / `beta` / `gamma` (the echoed printf command line is
    // a different, longer row, so an exact match is unambiguous). Poll: `waitForTerminalOutput` above
    // can be satisfied by the echoed command line, so the parsed rows must be proven present.
    const scanRows = () => page.evaluate((s) => {
      const buffer = window._ctmState.sessions.get(s).term.buffer.active;
      const out = [];
      for (let i = 0; i < buffer.length; i++) out.push(buffer.getLine(i)?.translateToString(true) ?? '');
      const at = (t) => out.findIndex((row) => row === t);
      return { alpha: at('alpha'), beta: at('beta'), gamma: at('gamma') };
    }, sid);
    await expect.poll(async () => (await scanRows()).gamma).toBeGreaterThanOrEqual(0);
    const rows = await scanRows();
    expect(rows.alpha, 'alpha row').toBeGreaterThanOrEqual(0);
    expect(rows.beta).toBe(rows.alpha + 1);
    expect(rows.gamma).toBe(rows.beta + 1);

    // Same grid ownership as the proof above: these row indices must not be re-wrapped by a late app fit
    // between the scan and the drag.
    await freezeGrid(page, sid);
    await page.evaluate((s) => window._ctmState.sessions.get(s).term.focus(), sid);
    const drag = await dragCells(page, sid, rows.alpha, 0, rows.gamma, 'gamma'.length);
    expect(drag.hasSelection, 'the real mouse drag must produce a selection').toBe(true);

    await page.keyboard.press('Meta+C');
    const clip = await readClipboard(page);
    expect(clip).toBe('alpha\nbeta\ngamma');
  });
});
