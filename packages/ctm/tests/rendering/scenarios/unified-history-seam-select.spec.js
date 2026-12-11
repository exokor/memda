// @ts-check
'use strict';

// The browser proof of the cross-seam selection -- a real mouse drag across the reader's divider,
// the highlight overlay, and the clipboard it produces. A sibling of `unified-history-scroll.spec.js`
// (frozen at 4791 lines, so this proof cannot live there); the fixtures and helpers below are the
// SAME ones that spec uses, copied verbatim where the rendering harness keeps them local.
//
// The modules under proof are `public/js/terminal/seam-selection.js` (the pure model) and
// `public/js/terminal/seam-selection-wire.js` (the drag/overlay/copy controller), wired into
// `public/js/history-scroller.js` (attach at mount end) and `public/js/terminal/clean-copy-wire.js`
// (the `copy` event branch). Product code is NOT touched by this file: a failing scenario is a
// product bug to report, never to fix here.
//
// The clipboard is captured in the page by wrapping `DataTransfer.prototype.setData` BEFORE the app
// loads: both the synchronous `copy`-event path and the async `writeClipboard` path write
// through `event.clipboardData.setData(...)`, and both call `stopImmediatePropagation` -- so no
// listener the page can register would still see the event. The wrapped `setData` records every
// write regardless of propagation, which is exactly "what the copy event set".

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
  wheel,
  resizeViewport,
} = require('../helpers/terminal-helpers');
const { parkReaderAsDrag } = require('../helpers/reader-park');

installRenderIsolation(test);

const ROWS = 24;
const TOTAL_LINES = 300;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

// ---------------------------------------------------------------------------------------------
// Fixtures + helpers (copied from unified-history-scroll.spec.js, which keeps them local)
// ---------------------------------------------------------------------------------------------

/** Creates the fake Claude agent as the REAL `claude`-named PATH binary (so server.js's
 * `detectAgentType(session.cmd)` classifies this session's provider as 'claude' for the v2
 * history-window route), reloads, and re-applies the client-side claude classification the
 * reload drops. Identical to the sibling spec's helper. */
async function createAltScreenClaudeAgent(page, opts = {}) {
  const rows = opts.rows || ROWS;
  const totalLines = opts.totalLines || TOTAL_LINES;
  const readyMarker = opts.readyMarker || 'LINE_0299';
  const agent = opts.agent || 'claude';
  const sid = await createSession(page, agent, [], {
    cols: 100, rows,
    env: {
      CTM_FAKE_CLAUDE_ALT_TRANSCRIPT: '1',
      CTM_FAKE_CLAUDE_ALT_ROWS: String(rows),
      CTM_FAKE_CLAUDE_ALT_TOTAL: String(totalLines),
      ...(opts.initialTop !== undefined ? { CTM_FAKE_CLAUDE_ALT_INITIAL_TOP: String(opts.initialTop) } : {}),
      ...(opts.promptTextB64 !== undefined ? {
        CTM_FAKE_CLAUDE_ALT_PROMPT_TEXT_B64: opts.promptTextB64,
        CTM_FAKE_CLAUDE_ALT_PROMPT_ROW: String(opts.promptRow ?? 0),
      } : {}),
      ...(opts.autopaintMs !== undefined ? { CTM_FAKE_CLAUDE_ALT_AUTOPAINT_MS: String(opts.autopaintMs) } : {}),
      // The whole screen comes from a JSON file { rows, top } the fake polls (see the fake's header).
      ...(opts.screenFile ? { CTM_FAKE_CLAUDE_ALT_SCREEN_FILE: opts.screenFile } : {}),
      // Real apps repaint changed rows in place (no clear, no scroll): 'rows' makes the fake do the same; `pinnedText`
      // pins that text at screen row 0 once top > 0.
      ...(opts.paint === 'rows' ? { CTM_FAKE_CLAUDE_ALT_PAINT: 'rows' } : {}),
      ...(opts.pinnedText !== undefined ? { CTM_FAKE_CLAUDE_ALT_PINNED_B64: Buffer.from(String(opts.pinnedText), 'utf8').toString('base64') } : {}),
    },
  });
  await waitForTerminalOutput(page, readyMarker, { sessionId: sid });
  await page.evaluate(({ id, agentName }) => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: agentName, cmd: agentName };
    s.agentType = agentName; s.cmd = agentName;
  }, { id: sid, agentName: agent });
  await page.reload();
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const b = s?.term?.buffer?.active;
    return b && { type: b.type, baseY: b.baseY, mouse: s.term._core?.coreMouseService?.activeProtocol || 'NONE' };
  }, sid)).toMatchObject({ type: 'alternate', baseY: 0, mouse: 'NONE' });
  await expect.poll(() => page.evaluate((id) => {
    const s = window._ctmState.sessions.get(id);
    const fit = s && s.fitAddon && s.fitAddon.proposeDimensions();
    return !!(fit && s.term.rows === Math.floor(fit.rows) && s.term.cols === Math.floor(fit.cols) && s._stateSyncMirrorGrid?.rows === Math.floor(fit.rows) && s._stateSyncMirrorGrid?.cols === Math.floor(fit.cols));
  }, sid), { message: 'the pane grid never converged on its fit after the reload' }).toBe(true);
  await page.evaluate(({ id, agentName }) => {
    const s = window._ctmState.sessions.get(id);
    s.meta = { ...(s.meta || {}), agentType: agentName, cmd: agentName };
    s.agentType = agentName; s.cmd = agentName;
  }, { id: sid, agentName: agent });
  return sid;
}

/** Registers the synthetic claude-shaped JSONL fixture (40 turns, one compact_boundary after
 * turn 30 + its isCompactSummary record) via a transcript_files row. Identical to the sibling
 * spec's helper (default options only, which is all this proof needs). */
function registerClaudeTranscriptFixture(sid, opts = {}) {
  const totalTurns = opts.totalTurns || 40;
  const boundaryAtTurn = opts.boundaryAtTurn || 30;
  // Each turn's text optionally spans `linesPerTurn` embedded lines, so a modest turn count (the
  // fixture has a <60-turn timestamp-field ceiling) still yields a transcript many pages deep.
  const linesPerTurn = Math.max(1, Math.floor(Number(opts.linesPerTurn) || 1));
  const info = getServerInfo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uhss-claude-'));
  const source = path.join(dir, `${sid}.jsonl`);
  const records = [];
  for (let i = 0; i < totalTurns; i += 1) {
    if (i === boundaryAtTurn) {
      records.push({
        type: 'system', subtype: 'compact_boundary', sessionId: sid,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        compactMetadata: { trigger: 'auto', preTokens: 12345 },
      });
      records.push({
        type: 'user', sessionId: sid, isCompactSummary: true,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:01.000Z`,
        message: { role: 'user', content: [{ type: 'text', text: 'COMPACT_SUMMARY_TEXT' }] },
      });
    }
    // A lossless-cut anchor row must be >= 16 chars once stripped; the fixed suffix clears that floor.
    const textOf = opts.dupText && opts.dupText[i] !== undefined ? opts.dupText[i] : i;
    const lines = [`TURN_${String(textOf).padStart(3, '0')} turn content row`];
    for (let l = 1; l < linesPerTurn; l += 1) lines.push(`TURN_${String(textOf).padStart(3, '0')}_LINE_${l}`);
    records.push({
      type: i % 2 ? 'assistant' : 'user', sessionId: sid,
      timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:02.000Z`,
      message: {
        role: i % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: lines.join('\n') }],
      },
    });
  }
  fs.writeFileSync(source, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const stat = fs.statSync(source);
  const db = new Database(path.join(info.dataDir, 'task-manager.db'), { fileMustExist: true });
  try {
    db.prepare(`INSERT INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, dev, ino, size, offset, status)
      VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, 'ok')`).run(
      source, sid, sid, String(stat.dev), String(stat.ino), stat.size,
    );
  } finally {
    db.close();
  }
  return { dir, source };
}

/** Polls the real v2 history-window route for a non-null compact-boundary anchor. */
async function waitForCompactBoundaryAnchor(page, sid, timeoutMs = 20_000) {
  await expect.poll(async () => {
    const body = await page.evaluate(async (id) => {
      const res = await fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=1&cols=80`, { credentials: 'same-origin' });
      return { status: res.status, body: await res.json().catch((e) => ({ parseError: String(e) })) };
    }, sid);
    return !!(body.body && body.body.ok === true && body.body.anchors && body.body.anchors.compactBoundary);
  }, { timeout: timeoutMs, message: 'compact-boundary anchor never indexed' }).toBe(true);
}

/** The fixture's own rendered bytes for `marker`'s row AND the `count - 1` rows that follow it,
 * base64-encoded -- the live screen shows `count` consecutive transcript rows (the join anchor). */
async function renderedTurnRow(page, marker, fixtureOpts, count = 1) {
  const probeSid = await createAltScreenClaudeAgent(page);
  const { dir } = registerClaudeTranscriptFixture(probeSid, fixtureOpts);
  try {
    await waitForCompactBoundaryAnchor(page, probeSid);
    const rows = await page.evaluate((id) => fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`, { credentials: 'same-origin' })
      .then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
    const at = rows ? rows.findIndex((r) => r.includes(marker)) : -1;
    expect(at, `the probe session renders a row for ${marker}`).toBeGreaterThanOrEqual(0);
    const planted = rows.slice(at, at + count);
    expect(planted.length, `${count} consecutive rendered rows from ${marker} exist`).toBe(count);
    return Buffer.from(planted.join('\n'), 'utf8').toString('base64');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const readerOpen = (page, sid) => page.evaluate((id) => window.TerminalHistoryViewport?.isActive(id) === true, sid);

async function waitFirstPage(page, sid) {
  await expect.poll(() => page.evaluate((id) => {
    const c = window.TerminalHistoryViewport.get(id);
    return !!(c && c._transcriptModel && c._transcriptModel.pages.has(0));
  }, sid), { message: 'the transcript segment never settled' }).toBe(true);
}

/** Opens the reader with a proven join: the planted turn row aligns the live screen to the
 * transcript, so the divider reads "terminal rows below" (the `joinProven` wording). */
async function openProvenReader(page) {
  await openCTM(page);
  const promptTextB64 = await renderedTurnRow(page, 'TURN_038', {}, 3);
  const sid = await createAltScreenClaudeAgent(page, { promptTextB64 });
  const { dir } = registerClaudeTranscriptFixture(sid);
  await waitForCompactBoundaryAnchor(page, sid);
  await wheel(page, sid, -3 * 18);
  await expect.poll(() => readerOpen(page, sid)).toBe(true);
  await waitFirstPage(page, sid);
  return { sid, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The reader's pane geometry + the layout numbers this proof drags in. All pane rows are
 * `SeamSelection`'s single coordinate space: band rows are `[0, spacerRows)`, the live screen
 * starts at pane row `spacerRows` (live row `pinned`). */
const seamGeometry = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  const P = window.HistoryTranscriptPages;
  const model = c._transcriptModel;
  const rect = c.scrollEl.getBoundingClientRect();
  return {
    rowHeight: Number(c.rowHeight),
    scrollTop: Number(c.scrollEl.scrollTop),
    clientHeight: Number(c.scrollEl.clientHeight),
    scrollHeight: Number(c.scrollEl.scrollHeight),
    scrollerTop: rect.top,
    scrollerBottom: rect.bottom,
    scrollerLeft: rect.left,
    scrollerWidth: rect.width,
    dividerRow: P.dividerRow(model),
    paintedCount: P.paintedCount(model),
    spacerRows: P.totalRows(model, { separator: true }),
    pinned: Math.max(0, Math.floor(Number(model.painted && model.painted.pinned) || 0)),
    est: P.layoutParts ? P.layoutParts(model).est : null,
    known: P.layoutParts ? P.layoutParts(model).known : null,
    reachedStart: !!(model && model.reachedStart),
    pagesSize: model && model.pages ? model.pages.size : null,
    rowCounts: model && model.rowCounts ? model.rowCounts.size : null,
    liveRows: Math.max(1, Math.floor(Number(c.getLive() && c.getLive().term && c.getLive().term.rows) || 0)),
    cutKind: c._continuousCut ? c._continuousCut.kind : null,
    mounted: window.HistoryScroller.isMountedFor(id),
    rest: window.HistoryScroller.restOf(c),
    viewportH: window.innerHeight,
  };
}, sid);

/** Client coordinates of the centre of a pane row, in the scroller's own box. */
function clientYForRow(geom, paneRow) {
  return geom.scrollerTop + paneRow * geom.rowHeight - geom.scrollTop + geom.rowHeight / 2;
}

/** A real primary-button mouse drag from one pane row to another, in `steps` moves. Leaves the
 * mouse button UP unless `hold` is true (then the caller owns mouse.up). */
async function dragPaneRows(page, sid, geom, fromRow, toRow, { steps = 6, hold = false } = {}) {
  const x = geom.scrollerLeft + Math.min(120, geom.scrollerWidth / 2);
  const y0 = clientYForRow(geom, fromRow);
  const y1 = clientYForRow(geom, toRow);
  await page.mouse.move(x, y0);
  await page.mouse.down();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(x, y0 + ((y1 - y0) * i) / steps);
  }
  if (!hold) await page.mouse.up();
  return { x, y0, y1 };
}

/** Every highlight rect, as the pane row its `style.top` names and its column span. */
const readRects = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  const rh = Number(c.rowHeight) || 0;
  const box = c.scrollEl.querySelector('.ctm-seam-selection');
  if (!box) return null;
  return Array.from(box.querySelectorAll('.ctm-seam-selection-rect')).map((el) => ({
    topPx: el.style.top,
    paneRow: rh > 0 ? parseFloat(el.style.top) / rh : null,
    width: parseFloat(el.style.width),
    left: parseFloat(el.style.left),
  }));
}, sid);

/** The two xterm Terminals' own `hasSelection()` (band + live) at this instant. */
const termSelections = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  const live = c.getLive();
  const read = (t) => { try { return !!(t && typeof t.hasSelection === 'function' && t.hasSelection()); } catch (e) { return 'error:' + String(e && e.message); } };
  return { band: read(c.term), live: read(live && live.term) };
}, sid);

/** Captures the clipboard the page writes: wraps `DataTransfer.prototype.setData` before the app
 * loads (both the sync `copy`-event path and the async `writeClipboard` write through it, and both
 * call `stopImmediatePropagation`, so no listener the page can add would still see the event). */
async function installClipboardCapture(page) {
  await page.addInitScript(() => {
    window.__copied = [];
    const proto = window.DataTransfer && window.DataTransfer.prototype;
    if (!proto || typeof proto.setData !== 'function') return;
    const original = proto.setData;
    proto.setData = function patchedSetData(type, data) {
      try { window.__copied.push({ type: String(type), data: String(data) }); } catch (e) { /* expected: a frozen array keeps the copy itself working */ }
      return original.call(this, type, data);
    };
  });
}

const readClipboard = (page) => page.evaluate(() => {
  const all = Array.isArray(window.__copied) ? window.__copied : [];
  const plains = all.filter((e) => e.type === 'text/plain').map((e) => e.data);
  return { plain: plains.length ? plains[plains.length - 1] : null, count: plains.length, all };
});

/** Records every toast the page shows. The wire calls `showToast` (its own `globalFn('showToast')`),
 * and the older `toast` alias is wrapped too, so the load toasts are caught either way. */
async function installToastCapture(page) {
  await page.evaluate(() => {
    window.__toasts = [];
    const wrap = (name) => {
      const original = window[name];
      window[name] = function patchedToast(message, opts) {
        try { window.__toasts.push(String(message)); } catch (e) { /* expected: diagnostics never break the toast */ }
        return typeof original === 'function' ? original(message, opts) : undefined;
      };
    };
    wrap('showToast');
    wrap('toast');
  });
}

/** The nearest non-blank band (history Terminal) rows above and below the divider row, so a scenario
 * can name rows that really straddle the seam. The band Terminal paints a WINDOW of the band at
 * `windowEl.style.top`, so a pane row is the terminal row `paneRow - windowTopRow` (the reader's own
 * positioning, history-scroller.js). */
const bandRowsAround = (page, sid, dividerRow) => page.evaluate(({ id, row }) => {
  const c = window.TerminalHistoryViewport.get(id);
  const buf = c.term.buffer.active;
  const rh = Number(c.rowHeight) || 1;
  const windowTopRow = Math.round((parseFloat(c.windowEl && c.windowEl.style.top) || 0) / rh);
  const text = (paneRow) => {
    const r = paneRow - windowTopRow;
    if (r < 0 || r >= c.term.rows) return '';
    const l = buf.getLine(r);
    return l ? l.translateToString(true).trim() : '';
  };
  const find = (dir) => {
    for (let k = 1; k <= 12; k += 1) {
      const t = text(row + dir * k);
      if (t) return { paneRow: row + dir * k, text: t };
    }
    return null;
  };
  return { windowTopRow, termRows: c.term.rows, above: find(-1), below: find(1) };
}, { id: sid, row: dividerRow });

/** A real drag that leaves the scroller and HOLDS, so the wire auto-scrolls the pane away from the
 * pointer: the selection then spans many more rows than any viewport, including rows the reader
 * has since evicted. Releases the button at the end.
 *
 * The hold is bounded by the STATE it produces, never by a clock: wait for the pane's own
 * `scrollTop` to have moved `rows` rows past where the drag started -- which is what the callers'
 * assertions then read -- with the per-test timeout as the hang guard. */
async function dragWithAutoScroll(page, sid, geom, fromRow, { rows = 40, timeout = 90_000 } = {}) {
  const x = geom.scrollerLeft + Math.min(120, geom.scrollerWidth / 2);
  const y0 = clientYForRow(geom, fromRow);
  const yOut = Math.max(2, geom.scrollerTop - 12);
  await page.mouse.move(x, y0);
  await page.mouse.down();
  await page.mouse.move(x, yOut);
  const target = geom.scrollTop - rows * geom.rowHeight;
  await page.waitForFunction(([id, want]) => {
    const c = window.TerminalHistoryViewport.get(id);
    return !!c && !!c.scrollEl && Number(c.scrollEl.scrollTop) <= want;
  }, [sid, target], { timeout });
  await page.mouse.up();
  return { x, y0, yOut };
}

const readToasts = (page) => page.evaluate(() => (Array.isArray(window.__toasts) ? window.__toasts.slice() : []));

/** Press the platform copy chord and move focus nowhere first: this IS the reader's own gesture,
 * exactly as a reader performs it after a cross-seam drag.
 *
 * The drag before it leaves the keyboard with xterm: the wire forwards the mousedown (it must, so the
 * click forwarder still sees the press), xterm focuses its own `.xterm-helper-textarea`, and
 * vendored xterm maps ctrl+<letter> to a control character and then `cancel()`s the keydown
 * (`public/js/vendor/xterm-6.0.0-ctm.js`, `_keyDown` -> `this.cancel(e,!0)` = preventDefault +
 * stopPropagation). So on Linux, where the platform chord is ctrl+c, the browser's copy command is
 * cancelled on that focused textarea and no `copy` event is ever dispatched -- the seam wire is never
 * asked. The PRODUCT, not this helper, must give the reader its own focus back after the drag
 * (`seam-selection-wire.js`'s `refocusReader` on mouseup, which focuses the reader's seam spacer that
 * `history-app-seam.js:1061` already focuses at mount). This helper deliberately does NOT move focus:
 * a focus call here would compensate for a product gap and stop the suite catching its return. */
async function pressCopy(page) {
  await page.keyboard.press(`${MOD}+c`);
}

/** The seam text the wire produced, read directly (the cross-check for the clipboard capture). */
const seamSyncText = (page, sid) => page.evaluate((id) => {
  const out = window.SeamSelectionWire.copyTextSync(id, 'clean');
  return out && typeof out === 'object' ? out : null;
}, sid);

// ---- wheel / reader-open helpers (the sibling spec's own, copied) ---------------------------------

/** Wait until the reader's TRANSIENT chrome band is gone, so the pane's box has stopped moving.
 *
 * The reader shows a boundary/affordance chip on entry (`history-app-seam.js` `showBoundaryChip`, text
 * from `HistorySegments.CHIP_TEXT`, live for `CHIP_MS` = 1500 ms plus a 300 ms fade). The chip
 * is an IN-FLOW band in the pane container (it reserves its own space
 * instead of covering the seam divider; `order:-1`, above `.ctm-term-scroller`),
 * not an absolute overlay, so while it is up the surface starts one band-height (48 px) below the
 * container's top; when the chip is removed the scroller grows upward by that band and its top edge
 * moves UP. A drag anchored to the pre-removal box (the spec's own `scrollerTop - 12`) then holds
 * INSIDE the surface, and the wire's rule -- auto-scroll only while the pointer is outside the
 * scroller's box -- correctly stops scrolling. Wait for the band to be gone before reading geometry, so
 * the drag is anchored to the settled box. */
async function waitReaderChromeSettled(page, sid) {
  await expect(page.locator(`#term-${sid} .ctm-history-affordance-chip`)).toHaveCount(0);
}

/** One real wheel-up of `px` over the live terminal opens the reader; waits for page 0 and for the
 * reader's transient chrome band to settle (see `waitReaderChromeSettled`). */
async function openReaderByWheel(page, sid, px) {
  await wheel(page, sid, -px);
  await expect.poll(() => readerOpen(page, sid)).toBe(true);
  await waitFirstPage(page, sid);
  await waitReaderChromeSettled(page, sid);
}

/** A real wheel event over the pane: `where` 'top' lands over the history band, 'bottom' over the live terminal. */
async function wheelPane(page, sid, where, deltaY) {
  const box = await page.evaluate((id) => {
    const r = window._ctmState.sessions.get(id).container.querySelector('.ctm-term-scroller').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, sid);
  await page.mouse.move(box.x + box.width / 2, where === 'top' ? box.y + 12 : box.y + box.height - 12);
  await page.mouse.wheel(0, deltaY);
}

/** Waits until the scroller's scrollTop stops changing for `quietMs` (native wheel animation done). */
async function settleScrollTop(page, sid, quietMs = 400) {
  let last = null; let since = Date.now();
  await expect.poll(async () => {
    const now = await page.evaluate((id) => { const c = window.TerminalHistoryViewport.get(id); return c && c.scrollEl ? c.scrollEl.scrollTop : null; }, sid);
    if (now !== last) { last = now; since = Date.now(); }
    return Date.now() - since >= quietMs;
  }, { intervals: [100] }).toBe(true);
  return last;
}

// ---- the painted-app fixture --------------------------------------------------------------
// A rows-mode alt-screen app whose document is the transcript's rendered rows followed by a long run of
// app rows, reached by scrolling UP from rest. Copied from the sibling spec's own block.

const stripSgr = (l) => String(l).replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');

/** The newest 500 rendered rows of a fixture, through a throwaway probe session. */
async function probeRenderedRows(page, fixtureOpts) {
  const probeSid = await createAltScreenClaudeAgent(page);
  const { dir } = registerClaudeTranscriptFixture(probeSid, fixtureOpts);
  try {
    await waitForCompactBoundaryAnchor(page, probeSid);
    const rows = await page.evaluate((id) => fetch(`/api/session/${encodeURIComponent(id)}/history-window?version=2&direction=older&maxRows=500&cols=100`, { credentials: 'same-origin' })
      .then((r) => r.json()).then((b) => (b && b.ok === true ? b.rows : null)), probeSid);
    expect(rows, 'the tail fetch must succeed for the probe session').not.toBeNull();
    return rows;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes the screen file the fake agent polls; returns its path and the temp dir to remove. */
function writeScreenFile(rows, top) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uhss-screen-'));
  const file = path.join(dir, 'screen.json');
  fs.writeFileSync(file, JSON.stringify({ rows, top }));
  return { dir, file };
}

const SCROLL_UP_STEP = 8; // At most 8 rows per step -- the recorder proves a scroll zone of this size in one sample

/** The app's own top row as the store indexes it. */
const storeScreenTop = (page, sid) => page.evaluate((id) => { const st = window.HistoryPaintedRows.stateOf(id); return st ? st.top - st.pinned : null; }, sid);

/** Scrolls the app UP to `toTop`, `SCROLL_UP_STEP` rows at a time, waiting for the client store after each write. */
async function scrollAppUpTo(page, sid, setTop, fromTop, toTop) {
  const base = (await storeScreenTop(page, sid)) ?? 0;
  let top = fromTop; let scrolled = 0;
  while (top > toTop) {
    const step = Math.min(SCROLL_UP_STEP, top - toTop);
    top -= step; scrolled += step;
    setTop(top);
    await expect.poll(() => storeScreenTop(page, sid), { intervals: [50], message: `the store never caught up: the recorder did not see the app scroll up ${step} rows to file top ${top}` })
      .toBe(base - scrolled);
  }
}

/** The rows the app holds below its screen, as the recorder measured them. */
const recorderBelow = (page, sid) => page.evaluate((id) => { const st = window.HistoryPaintedRows.stateOf(id); return st ? st.below : null; }, sid);

const attachRecorderEvidence = async (page, sid, want, what) => { const ev = await page.evaluate(async (id) => { const P = window.HistoryPaintedRows, st = P.stateOf(id), out = { store: st, contiguousFrom: P.contiguousFrom(id), holes: st ? P.holes(id, Math.max(st.floor, st.top - 40), st.top) : null }; try { const r = await fetch(`/api/session/${encodeURIComponent(id)}/painted-rows?epoch=${(st && st.epoch) || 0}&from=0&count=1&capture=0&tokens=1&trace=1`, { credentials: 'same-origin' }); out.host = { status: r.status, body: await r.json().catch(() => null /* expected: a non-JSON answer is a refusal, kept as null */) }; } catch (e) { out.host = { error: String(e) }; } return out; }, sid).catch((e) => ({ error: String(e) })); try { const file = test.info().outputPath(`recorder-below-${String(sid).slice(0, 8)}.json`); fs.writeFileSync(file, JSON.stringify({ sid, want, what, ...ev }, null, 2)); await test.info().attach(`recorder-below-${String(sid).slice(0, 8)}.json`, { path: file, contentType: 'application/json' }); } catch { /* expected: evidence collection must never mask the poll's own failure */ } };
async function expectRecorderBelow(page, sid, want, what) {
  try { await expect.poll(async () => recorderBelow(page, sid), { intervals: [50], message: `the painted-row recorder never measured the rows the app holds below its screen (${what})` }).toBeGreaterThanOrEqual(want); } catch (error) { await attachRecorderEvidence(page, sid, want, what); throw error; } // Diagnostics only
}

// The 40-row block fixture both the band-only scenario's painted session and the paged session use: 12 turns of 40 rows, the boundary early.
const BLOCK_FIXTURE = { linesPerTurn: 40, totalTurns: 12, boundaryAtTurn: 2 };
const PAINTED_EXTRA_ROWS = 1500;
const appRowText = (i) => `APPROW_${String(i).padStart(5, '0')} a row the app printed after the transcript ended`;

/** A session at rest on the newest transcript rows with a long document of app rows after them, scrolled UP to `top0`. */
async function startPaintedSession(page, { pinnedText } = {}) {
  const rows = await probeRenderedRows(page, BLOCK_FIXTURE);
  const doc = rows.concat(Array.from({ length: PAINTED_EXTRA_ROWS }, (_, i) => appRowText(i)));
  let top0 = rows.length - 60;
  while (stripSgr(rows[top0]).trim() === '') top0 += 1;
  const rest = rows.length - ROWS + (pinnedText != null ? 1 : 0);
  let restTop = rest;
  while (restTop < rows.length - 1 && stripSgr(rows[restTop]).trim() === '') restTop += 1;
  const screen = writeScreenFile(doc, rest);
  const sid = await createAltScreenClaudeAgent(page, { screenFile: screen.file, readyMarker: stripSgr(rows[restTop]).trim(), paint: 'rows', pinnedText });
  const { dir } = registerClaudeTranscriptFixture(sid, BLOCK_FIXTURE);
  const setTop = (top, jitter) => { fs.writeFileSync(`${screen.file}.tmp`, JSON.stringify({ rows: doc, top, jitter: jitter === true })); fs.renameSync(`${screen.file}.tmp`, screen.file); };
  await scrollAppUpTo(page, sid, setTop, rest, top0);
  await expectRecorderBelow(page, sid, rows.length - (top0 + ROWS), `the app scrolled up ${rest - top0} rows to top0`);
  return { sid, doc, top0, setTop, screenFile: screen.file, dirs: [screen.dir, dir] };
}

/** The model's painted region and the geometry of the pane. */
const paintedState = (page, sid) => page.evaluate((id) => {
  const c = window.TerminalHistoryViewport.get(id);
  const model = c && c._transcriptModel;
  const P = window.HistoryPaintedRows;
  return {
    store: P.stateOf(id),
    painted: model && model.painted ? { ...model.painted } : null,
    count: model ? window.HistoryTranscriptPages.paintedCount(model) : null,
    rowHeight: c && c.rowHeight, scrollTop: c && c.scrollEl ? c.scrollEl.scrollTop : null,
    rest: c && c._hs ? window.HistoryScroller.restOf(c) : null, clip: c && c._hs ? window.HistoryScroller.clipPx(c) : null,
  };
}, sid);

/** Geometry of the native scroller pane: live `.xterm` + (while open) the history spacer. */
const paneState = (page, sid) => page.evaluate((id) => {
  const s = window._ctmState.sessions.get(id);
  const c = window.TerminalHistoryViewport.get(id);
  const scroller = s.container.querySelector('.ctm-term-scroller');
  const xterm = scroller.querySelector(':scope > .xterm');
  const spacer = scroller.querySelector(':scope > .ctm-history-spacer');
  const sr = scroller.getBoundingClientRect();
  const xr = xterm.getBoundingClientRect();
  return {
    scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
    scrollerTop: sr.top, xtermTop: xr.top, xtermHeight: xr.height, childCount: scroller.children.length,
    spacerHeight: spacer ? parseFloat(spacer.style.height) : 0, spacerBottom: spacer ? spacer.getBoundingClientRect().bottom : null,
    rowHeight: c && Number(c.rowHeight) > 0 ? Number(c.rowHeight) : null,
    rows: s.term.rows, cols: s.term.cols, cellHeight: s.term._core._renderService.dimensions.css.cell.height,
  };
}, sid);

/** The session's first keyframe carries no painted state to the store; scrolling the app by one row makes
 * the first frame the client applies. */
async function primePaintedState(page, app) {
  app.setTop(app.top0 + 1);
  await expect.poll(async () => page.evaluate((id) => !!window.HistoryPaintedRows.stateOf(id), app.sid), { message: 'no frame with the recorder state reached the client' }).toBe(true);
}

/** Opens the reader `rowsAboveRest` rows above rest with the entry aligned on the screen file, and waits for its painted region. */
async function openPaintedReader(page, sid, rowsAboveRest) {
  await waitForCompactBoundaryAnchor(page, sid);
  const cell = (await paneState(page, sid)).cellHeight;
  await openReaderByWheel(page, sid, Math.round(rowsAboveRest * cell));
  await settleScrollTop(page, sid, 300);
  await expect.poll(async () => (await paintedState(page, sid)).painted !== null, { message: 'the reader never got a painted region: the store has no state for the session' }).toBe(true);
  const geom = await seamGeometry(page, sid);
  expect(geom.cutKind, 'the entry proved the join on the screen file').not.toBe('none');
}

// `CTM_HISTORY_PAGE_ROWS` small, so a modest fixture yields dozens of pages.
const PAGE_ROWS = 30;
const PAGED_FIXTURE = { totalTurns: 50, boundaryAtTurn: 45, linesPerTurn: 100 };

const SEAM_MARKERS = ['older history', 'from file', "Couldn't load older history", 'rows removed', 'rows may be missing or repeat', 'terminal rows below', 'join not proven'];

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

// The recorded artifact run lives in a separate scratch-only spec outside this file. It is
// NOT part of this file: a skipped test makes the deflake strict-pass classifier report the whole
// file INCOMPLETE, so the gateable spec must contain only tests that pass in an ordinary run.
test.describe('unified-history-seam-select: the cross-seam selection', () => {
  test.beforeEach(async ({ page }) => {
    const res = await page.request.post(`http://127.0.0.1:${getServerInfo().port}/api/otel/prompt-dismiss`, { data: { agents: ['claude-code', 'codex', 'gemini-cli', 'opencode', 'cursor'], dismissed: true } });
    expect(res.ok(), 'the live-status onboarding prompt is dismissed server-side').toBe(true);
  });

  test('a real mouse drag from a transcript row above the divider down into the live rows highlights both, and no rect sits on the divider row', async ({ page }) => {
    test.setTimeout(120_000);
    const { sid, cleanup } = await openProvenReader(page);
    try {
      const g0 = await seamGeometry(page, sid);
      expect(g0.cutKind, 'the divider is the proven wording, so a transcript row and a live row are both in view').toBe('proven');
      // Put the divider six rows below the viewport top: three transcript rows and the live rows are all on screen.
      await parkReaderAsDrag(page, sid, Math.max(0, g0.dividerRow - 6));
      const geom = await seamGeometry(page, sid);
      const startRow = geom.dividerRow - 3; // transcript (above the divider)
      const endRow = geom.spacerRows + 4;   // live (below the seam)
      await dragPaneRows(page, sid, geom, startRow, endRow, { steps: 8 });

      const rects = await readRects(page, sid);
      expect(rects, 'the overlay exists').not.toBeNull();
      expect(rects.length, 'the drag drew more than one rect (both sides of the seam)').toBeGreaterThan(1);
      const rows = rects.map((r) => r.paneRow);
      expect(rows.some((r) => r < geom.dividerRow), `a rect lies in the transcript region (rows ${JSON.stringify(rows)}, divider ${geom.dividerRow})`).toBe(true);
      expect(rows.some((r) => r >= geom.spacerRows), `a rect lies in the live region (rows ${JSON.stringify(rows)}, spacer ends ${geom.spacerRows})`).toBe(true);
      for (const r of rows) expect(Math.abs(r - geom.dividerRow), `no rect sits on the divider row ${geom.dividerRow} (rows ${JSON.stringify(rows)})`).toBeGreaterThan(0.01);
    } finally {
      cleanup();
    }
  });

  test('during the cross-seam drag neither Terminal reports its own selection (band and live both false)', async ({ page }) => {
    test.setTimeout(120_000);
    const { sid, cleanup } = await openProvenReader(page);
    try {
      const g0 = await seamGeometry(page, sid);
      await parkReaderAsDrag(page, sid, Math.max(0, g0.dividerRow - 6));
      const geom = await seamGeometry(page, sid);
      const x = geom.scrollerLeft + 120;
      await page.mouse.move(x, clientYForRow(geom, geom.dividerRow - 3));
      await page.mouse.down();
      await page.mouse.move(x, clientYForRow(geom, geom.dividerRow - 1));
      await page.mouse.move(x, clientYForRow(geom, geom.spacerRows + 4));
      // mid-drag: the wire has disabled both selection services
      const mid = await termSelections(page, sid);
      expect(mid.band, 'the band Terminal holds no xterm selection during a CTM drag').toBe(false);
      expect(mid.live, 'the live Terminal holds no xterm selection during a CTM drag').toBe(false);
      await page.mouse.up();
    } finally {
      cleanup();
    }
  });

  test('a drag held below the scroller auto-scrolls toward rest and never unmounts the reader', async ({ page }) => {
    test.setTimeout(120_000);
    const { sid, cleanup } = await openProvenReader(page);
    try {
      const g0 = await seamGeometry(page, sid);
      await parkReaderAsDrag(page, sid, Math.max(0, g0.dividerRow - 6));
      const geom = await seamGeometry(page, sid);
      const x = geom.scrollerLeft + 120;
      const before = geom.scrollTop;
      await page.mouse.move(x, clientYForRow(geom, geom.dividerRow - 3));
      await page.mouse.down();
      // below the scroller's own box: the drag scrolls the pane on rAF
      const yBelow = Math.min(geom.scrollerBottom + 12, geom.viewportH - 4);
      expect(yBelow, 'the hold point is genuinely below the scroller box').toBeGreaterThan(geom.scrollerBottom);
      await page.mouse.move(x, yBelow);
      await expect.poll(() => page.evaluate((id) => Number(window.TerminalHistoryViewport.get(id).scrollEl.scrollTop), sid), { message: 'the held drag never auto-scrolled the pane' }).toBeGreaterThan(before);
      const after = await seamGeometry(page, sid);
      expect(await page.evaluate((id) => window.HistoryScroller.isMountedFor(id), sid), 'the reader is still mounted after the auto-scroll').toBe(true);
      expect(after.scrollTop, `scrollTop ${after.scrollTop} stays at or below restOf - 1 = ${after.rest - 1}`).toBeLessThanOrEqual(after.rest - 1 + 0.001);
      await page.mouse.up();
    } finally {
      cleanup();
    }
  });

  test('Cmd+C after the cross-seam drag copies the transcript text then the live text, with no divider and no SEAM_TEXT line', async ({ page }) => {
    test.setTimeout(120_000);
    await installClipboardCapture(page);
    const { sid, cleanup } = await openProvenReader(page);
    try {
      const g0 = await seamGeometry(page, sid);
      await parkReaderAsDrag(page, sid, Math.max(0, g0.dividerRow - 6));
      const geom = await seamGeometry(page, sid);
      await dragPaneRows(page, sid, geom, geom.dividerRow - 3, geom.spacerRows + 4, { steps: 8 });

      const sync = await seamSyncText(page, sid);
      expect(sync && typeof sync.text === 'string', 'the wire produced a synchronous seam copy').toBe(true);
      expect(sync.pending, 'the selection is fully resident, so the copy is not pending').not.toBe(true);

      await pressCopy(page);
      await expect.poll(async () => (await readClipboard(page)).count, { message: 'the copy event never wrote text/plain' }).toBeGreaterThan(0);
      const clip = await readClipboard(page);
      const lines = String(clip.plain).split('\n');

      const tIdx = lines.findIndex((l) => l.includes('TURN_'));
      const lIdx = lines.findIndex((l) => l.includes('LINE_'));
      expect(tIdx, `the transcript text is copied (lines ${JSON.stringify(lines)})`).toBeGreaterThanOrEqual(0);
      expect(lIdx, 'the live text is copied too').toBeGreaterThanOrEqual(0);
      expect(tIdx, 'the transcript text comes before the live text').toBeLessThan(lIdx);

      for (const line of lines) {
        expect(line, `no copied line is a divider/rule: ${JSON.stringify(line)}`).not.toMatch(/─{4}/);
        for (const marker of SEAM_MARKERS) expect(line.includes(marker), `no copied line carries SEAM_TEXT ${JSON.stringify(marker)}: ${JSON.stringify(line)}`).toBe(false);
      }
    } finally {
      cleanup();
    }
  });

  test('a band-only selection that spans the divider row copies no divider text', async ({ page }) => {
    test.setTimeout(180_000);
    await installClipboardCapture(page);
    await openCTM(page);
    const app = await startPaintedSession(page);
    const { sid } = app;
    try {
      await primePaintedState(page, app);
      await openPaintedReader(page, sid, 10);
      let geom = await seamGeometry(page, sid);
      expect(geom.paintedCount, 'the band paints app rows below the divider (a real row exists below it)').toBeGreaterThan(0);
      // put the divider eight rows below the viewport top: transcript above, painted rows below, all band.
      await parkReaderAsDrag(page, sid, Math.max(0, geom.dividerRow - 8));
      geom = await seamGeometry(page, sid);
      const startRow = geom.dividerRow - 2;
      const endRow = geom.spacerRows - 1; // the band's last row: still band-only, and one below the divider
      expect(startRow, 'the selection starts above the divider').toBeLessThan(geom.dividerRow);
      expect(endRow, `the selection ends below the divider and inside the band (rows ${startRow}..${endRow}, live screen starts at ${geom.spacerRows})`).toBeGreaterThan(geom.dividerRow);
      expect(endRow).toBeLessThan(geom.spacerRows);

      await dragPaneRows(page, sid, geom, startRow, endRow, { steps: 6 });
      // let the band's window repaint before naming its rows
      await expect.poll(async () => (await bandRowsAround(page, sid, geom.dividerRow)).above, { message: 'the band never painted a row above the divider' }).not.toBeNull();
      const around = await bandRowsAround(page, sid, geom.dividerRow);
      expect(around.above, 'a transcript row sits just above the divider').not.toBeNull();
      expect(around.below, 'a painted row sits just below the divider').not.toBeNull();

      await pressCopy(page);
      await expect.poll(async () => (await readClipboard(page)).count, { message: 'the copy event never wrote text/plain' }).toBeGreaterThan(0);
      const lines = String((await readClipboard(page)).plain).split('\n');
      expect(lines.length, 'the copy holds more than one row').toBeGreaterThan(1);
      expect(lines.some((l) => l.includes(around.above.text)), `the copy holds the transcript row above the divider (${JSON.stringify(around.above.text)}): ${JSON.stringify(lines)}`).toBe(true);
      expect(lines.some((l) => l.includes(around.below.text)), `and the painted row below it (${JSON.stringify(around.below.text)}): ${JSON.stringify(lines)}`).toBe(true);
      for (const line of lines) {
        expect(line, `no copied line is a divider/rule: ${JSON.stringify(line)}`).not.toMatch(/─{4}/);
        for (const marker of SEAM_MARKERS) expect(line.includes(marker), `no copied line carries SEAM_TEXT ${JSON.stringify(marker)}: ${JSON.stringify(line)}`).toBe(false);
      }
    } finally {
      for (const d of app.dirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('a selection covering an unloaded page toasts the load and then copies that page', async ({ page }) => {
    test.setTimeout(180_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, PAGE_ROWS);
    await installClipboardCapture(page);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid, 300);
      await installToastCapture(page);
      const geom = await seamGeometry(page, sid);
      expect(geom.reachedStart, 'the fixture is deep enough that its oldest page is not reached').toBe(false);
      // Drag from a row in view and HOLD outside the scroller: the pane auto-scrolls up through history,
      // so the selection spans many more rows than the reader keeps resident -- those rows
      // are the unloaded page the copy must fetch first.
      const topRow = Math.floor(geom.scrollTop / geom.rowHeight);
      await dragWithAutoScroll(page, sid, geom, topRow + 6, { rows: 150 });
      await settleScrollTop(page, sid, 300);
      // Let the reader's own prefetches drain, so the copy's fetch is the only one asking for those pages.
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)._transcriptAborters.size, sid), { message: 'the reader never stopped prefetching' }).toBe(0);
      const after = await seamGeometry(page, sid);
      expect(after.scrollTop, `the held drag scrolled the pane (${geom.scrollTop} -> ${after.scrollTop})`).toBeLessThan(geom.scrollTop - 40 * geom.rowHeight);

      const sync = await seamSyncText(page, sid);
      expect(sync && sync.pending, `the selection covers rows the reader has since evicted (${JSON.stringify(sync)})`).toBe(true);
      expect(sync.missingRows).toBeGreaterThan(0);

      // The event cannot copy synchronously -- it toasts, loads the pages it names, and copies.
      await pressCopy(page);
      await expect.poll(async () => (await readToasts(page)).join(' | '), { message: 'the load toast never appeared' }).toContain('Loading ' + sync.missingRows + ' rows to copy…');
      // The load lands and the copy completes. `loadPages` pins each loaded page in
      // `model.copyHold` for as long as the copy runs (the landing inserts the page and then evicts
      // against the viewport window in the same synchronous call) and takes over any index the reader
      // already has in flight, so the page the copy fetched is still resident when it reads it back.
      await expect.poll(async () => (await readClipboard(page)).count, { message: 'the page the copy loaded never reached the clipboard' }).toBeGreaterThan(0);
      const plain = String((await readClipboard(page)).plain);
      expect(plain, 'the copy holds transcript rows the selection covered').toContain('TURN_');
      expect(plain.length, 'the copy holds far more text than one viewport').toBeGreaterThan(500);
      for (const line of plain.split('\n')) expect(line, `no divider in the copy: ${JSON.stringify(line)}`).not.toMatch(/─{4}/);
      const toasts = Array.from(new Set(await readToasts(page)));
      expect(toasts.filter((t) => t.startsWith("Couldn't copy")), 'no load failed').toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a failed page load leaves the clipboard untouched and names the row count', async ({ page }) => {
    test.setTimeout(180_000);
    await page.addInitScript((rows) => { window.CTM_HISTORY_PAGE_ROWS = rows; }, PAGE_ROWS);
    await installClipboardCapture(page);
    await openCTM(page);
    const sid = await createAltScreenClaudeAgent(page);
    const { dir } = registerClaudeTranscriptFixture(sid, PAGED_FIXTURE);
    try {
      await waitForCompactBoundaryAnchor(page, sid);
      await openReaderByWheel(page, sid, 300);
      await settleScrollTop(page, sid, 300);
      // From here on every page fetch fails: rows the reader no longer holds can never land.
      await page.route('**/history-window**', (route) => route.fulfill({ status: 503, contentType: 'text/plain', body: 'stubbed failure' }));
      await installToastCapture(page);
      const geom = await seamGeometry(page, sid);
      const topRow = Math.floor(geom.scrollTop / geom.rowHeight);
      await dragWithAutoScroll(page, sid, geom, topRow + 6, { rows: 400 });
      await settleScrollTop(page, sid, 400);
      await expect.poll(() => page.evaluate((id) => window.TerminalHistoryViewport.get(id)._transcriptAborters.size, sid), { message: 'the reader never stopped retrying' }).toBe(0);

      const sync = await seamSyncText(page, sid);
      expect(sync && sync.pending, `the selection covers rows the reader cannot load (${JSON.stringify(sync)})`).toBe(true);

      await pressCopy(page);
      await expect.poll(async () => (await readToasts(page)).join(' | '), { message: 'the failure toast never appeared' }).toContain("Couldn't copy: " + sync.missingRows + ' rows of older history did not load');
      const toasts = Array.from(new Set(await readToasts(page)));
      expect(toasts[0], 'the load toast came first').toBe('Loading ' + sync.missingRows + ' rows to copy…');
      expect((await readClipboard(page)).count, 'a failed load leaves the clipboard untouched').toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
