'use strict';

// Kept out of terminal-helpers.js on purpose: a render helper's edit selects every spec that requires it
// (tools/render-edited-select.js), and this wait has one caller.
const { expect } = require('@playwright/test');

// "wait for the write in the client store, then
// shoot the terminal" is a race. A store poll can already be satisfied by the frame that existed BEFORE the write
// (`HistoryPaintedRows.stateOf(id)` is non-null from the moment the reader measured the session), while the render
// fixtures' fake apps notice their screen file only on their own 100 ms poll -- and a screenshot needs the app's OUTPUT,
// not the store's bookkeeping.
//
// Measured cause: 99.18%
// of the failing pixel diff (15281 px of 15407) was exactly ONE 18 px app row of shifted content -- shifting the exit
// image by one cell row made rows 2..22 byte-identical (0 px of 459360 differ); the rest was one genuinely new row. Both
// screenshots were faithful pictures of the app, one app row apart. The product is right; the reference shot was early.
//
// The event that removes the race is the app's own output arriving in the browser: the LIVE terminal's rendered rows.
/**
 * Waits until the LIVE terminal has rendered the screen the app was told to hold, then lets the paint land (two animation
 * frames) -- the state a caller's screenshot needs.
 *
 * `want` is that screen, row 0 first, compared the way this suite compares app rows everywhere (SGR stripped, trimmed). For
 * the render fixtures' pinned layout (CTM_FAKE_CLAUDE_ALT_PINNED_B64: screen row 0 is the pinned text, screen row i >= 1 is
 * document row `top + i - 1`) that is the pinned row followed by `doc.slice(top + 1, top + 1 + ROWS - 1)`. Rows past `want`
 * (the pane is taller than the app's screen) are ignored. Bounded by the config's own `expect` timeout: no clock, no sleep,
 * no tolerance.
 */
async function waitForLiveScreen(page, sessionId, want) {
  const norm = (text) => String(text === null || text === undefined ? '' : text).replace(/\x1b\[[0-9;]*m/g, '').trim();
  const target = want.map(norm);
  const readRows = () => page.evaluate((id) => {
    const term = window._ctmState.sessions.get(id).term;
    const rows = [];
    for (let i = 0; i < term.rows; i += 1) { const line = term.buffer.active.getLine(i); rows.push(line ? line.translateToString(true) : ''); }
    return rows;
  }, sessionId);
  const first = await readRows();
  if (first.length < target.length) {
    throw new Error(`waitForLiveScreen: the live terminal has ${first.length} rows, the app's screen needs ${target.length}`);
  }
  await expect.poll(async () => (await readRows()).slice(0, target.length).map(norm), {
    message: `the live terminal never rendered the ${target.length}-row screen the app was told to hold`,
  }).toEqual(target);
  // The app's output is in the buffer; two animation frames are what the renderer needs to paint it.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

module.exports = { waitForLiveScreen };
