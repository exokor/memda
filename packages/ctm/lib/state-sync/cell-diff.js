'use strict';
// Option B state-sync — cell-diff pure core.
//
// Computes the MINIMAL positioned-ANSI patch that transforms the client's last-acked row-serialized
// grid into the current one. Phase 1 diffs at ROW granularity: for each row that differs, emit a
// cursor-position (CUP) to that 1-based row + clear-to-EOL (EL2) + the row's full new ANSI content.
// The whole patch is wrapped in a synchronized-update (DEC-2026) so the client paints it atomically,
// and prefixed with an SGR reset so a row that begins mid-color renders clean.
//
// Why this can't shear like raw PTY bytes: the patch is server-authored against KNOWN client state at
// KNOWN dims, so its absolute positions are always valid for the grid the client actually holds.
//
// A "grid" is { cols:number, rows:number, rowAnsi: string[] /* length rows */ }, where rowAnsi[r] is
// the serialized ANSI for row r (as @xterm/addon-serialize produces per row).
//
// Run-level minimization within a row is deliberately deferred to Phase 3; row granularity is correct,
// cheap (≤ rows writes), and simple.
//
// SCROLL AWARENESS: the live grid window keys off the headless mirror's buf.baseY (extractGrid returns
// `baseRow`). A NORMAL-buffer agent (codex paints inline, no alt-screen) that renders taller-than-viewport
// SCROLLS the mirror, advancing baseRow. Diffing two grids whose baseRow differs by `delta` purely by array
// index compares MISALIGNED absolute rows → (almost) every row "differs" → a full-viewport in-place rewrite
// (the codex "flash"), and the rows that scrolled off the top are NEVER carried into the client's scrollback
// (stale/duplicated history, since the live path otherwise only ever rewrites the viewport in place). So when
// baseRow advances by 0<delta<rows over a same-height grid, emit a REAL client scroll first — LF×delta at the
// viewport bottom, which pushes the top `delta` rows into the client's scrollback exactly like the server —
// then diff the new grid against the prev grid SHIFTED up by delta, so only genuinely-new/changed rows are
// rewritten. The scroll rides inside the existing ansiPatch (still DEC-2026 wrapped); the client applier is
// unchanged. Excluded automatically: keyframes/force (prev is the empty grid, length mismatch), row-count
// changes. When baseRow DECREASES (a clear/reset), emit a scrollback erase and repaint instead of
// scrolling, so the browser drops stale state-sync scrollback just like the headless mirror did.

const { stripWrapPrefix } = require('./row-serializer');

const DEFAULT_SCROLL_ELISION_TEXT = '... rows elided (full transcript in Conversation) ...';

function _scrollOutElisionRow(count, text) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const label = String(text || DEFAULT_SCROLL_ELISION_TEXT).replace(/\brows\b/, `${n} rows`);
  return `\x1b[2m${label}\x1b[0m`;
}

function _streamScrollbackRow(rowAnsi, bottomRow) {
  const row = Math.max(1, Number(bottomRow) || 1);
  // LF at the bottom scrolls the TOP row into xterm scrollback. Put the recovered row at the top,
  // then move to the bottom and LF so the browser records exactly that row in witnessed scrollback.
  // The row paints at row 1, where a wrap prefix's CUU would clamp and corrupt it: strip it (the one
  // place scrolled-out and acked-row fallback rows are stripped; their wrap flag is not reproduced).
  return `\x1b[1;1H\x1b[0m\x1b[2K${rowAnsi == null ? '' : stripWrapPrefix(rowAnsi)}\x1b[${row};1H\n`;
}

function computeAnsiPatch(prevGrid, nextGrid, opts) {
  opts = opts || {};
  const next = (nextGrid && Array.isArray(nextGrid.rowAnsi)) ? nextGrid.rowAnsi : [];
  const prev = (prevGrid && Array.isArray(prevGrid.rowAnsi)) ? prevGrid.rowAnsi : [];
  const nextDigests = (nextGrid && Array.isArray(nextGrid.rowDigests)) ? nextGrid.rowDigests : [];
  const prevDigests = (prevGrid && Array.isArray(prevGrid.rowDigests)) ? prevGrid.rowDigests : [];
  const nextRows = next.length;
  if (!nextRows && !prev.length) return { ansi: '', changedRows: [], changedRowCount: 0 };

  // Detect a pure vertical scroll of the synced window (same viewport height, baseRow advanced).
  const prevBase = Number(prevGrid && prevGrid.baseRow) || 0;
  const nextBase = Number(nextGrid && nextGrid.baseRow) || 0;
  const delta = nextBase - prevBase;
  let scrollPrefix = '';
  let cmp = prev; // the prev rows to diff `next` against (shifted by delta on a scroll)
  let cmpDigests = prevDigests;
  // Rule 4 (wrapped-row fidelity): a row also changes when its soft-wrap flag differs. Only compared
  // when BOTH grids carry rowWrapped; absent arrays keep the legacy digest/ansi-only behaviour.
  const nextWrapped = (nextGrid && Array.isArray(nextGrid.rowWrapped)) ? nextGrid.rowWrapped : null;
  let cmpWrapped = (nextWrapped && prevGrid && Array.isArray(prevGrid.rowWrapped)) ? prevGrid.rowWrapped : null;
  const scrolledOutRows = opts && Array.isArray(opts.scrolledOutRows) ? opts.scrolledOutRows : null;
  const scrolledOutElidedCount = Math.max(0, Math.floor(Number(opts && opts.scrolledOutElidedCount) || 0));
  const clearScrollback = !!(opts && opts.clearScrollback);
  if (delta > 0 && delta < nextRows && prev.length === nextRows
      && scrolledOutElidedCount === 0) {
    // SCROLL-OUT RECONCILIATION: a row that was OVERWRITTEN and then SCROLLED OUT within one
    // frame window would otherwise push its STALE (pre-overwrite) content into the client's
    // scrollback — the body below only addresses viewport rows, so no later frame can ever
    // repair it (the stranded "Working (Xs)…" status-line class).
    // When the caller supplies the FINAL content of the rows about to scroll out
    // (`opts.scrolledOutRows` = mirror absolute rows prevBase..nextBase-1), rewrite the
    // changed ones IN the viewport first, so the scroll flushes their final content into
    // scrollback — all inside the same DEC-2026 atomic block. Absent or length-mismatched
    // data degrades to the previous behavior (stale rows scroll out).
    const so = scrolledOutRows && scrolledOutRows.length === delta ? scrolledOutRows : null;
    let preScroll = '';
    if (so) {
      for (let i = 0; i < delta; i++) {
        const finalRow = so[i] == null ? '' : so[i];
        // finalRow is serialized without a wrap prefix, so compare against prev's body; row 1 (i === 0)
        // must never carry a prefix (CUU from row 1 clamps and corrupts it).
        if (stripWrapPrefix(prev[i]) !== finalRow) {
          preScroll += `\x1b[${i + 1};1H\x1b[0m\x1b[2K${i === 0 ? stripWrapPrefix(finalRow) : finalRow}`;
        }
      }
    }
    // Scroll the client viewport up by `delta`, flushing the top rows into scrollback, then compare the
    // new grid against the prev grid shifted up — the rows that merely scrolled match and are skipped.
    scrollPrefix = preScroll + `\x1b[${nextRows};1H` + '\n'.repeat(delta);
    cmp = new Array(nextRows);
    cmpDigests = new Array(nextRows);
    for (let r = 0; r < nextRows; r++) cmp[r] = (r + delta < prev.length) ? prev[r + delta] : '';
    for (let r = 0; r < nextRows; r++) cmpDigests[r] = (r + delta < prevDigests.length) ? prevDigests[r + delta] : '';
    if (cmpWrapped) cmpWrapped = Array.from({ length: nextRows }, (_, r) => !!cmpWrapped[r + delta]);
  } else if (delta > 0 && nextRows > 0 && (scrolledOutElidedCount > 0 || (scrolledOutRows && scrolledOutRows.length > 0))) {
    // BURST SCROLL-OUT: if the mirror advanced by >= the viewport height, or the
    // viewport row count changed between frames, a simple in-place repaint cannot
    // recover the intermediate rows that left the top of the viewport. Stream the
    // bounded scrolled-out tail through the client scrollback first, then repaint the
    // current viewport from scratch. A visible elision row preserves evidence that
    // the terminal view intentionally dropped some rows; Conversation/jsonl keeps the
    // full transcript.
    if (scrolledOutElidedCount > 0) scrollPrefix += _streamScrollbackRow(_scrollOutElisionRow(scrolledOutElidedCount, opts.scrollElisionText), nextRows);
    for (let i = 0; scrolledOutRows && i < scrolledOutRows.length; i++) {
      scrollPrefix += _streamScrollbackRow(scrolledOutRows[i], nextRows);
    }
    cmp = new Array(nextRows).fill('');
    cmpDigests = new Array(nextRows).fill('');
    if (cmpWrapped) cmpWrapped = new Array(nextRows).fill(false);
  } else if (delta < 0) {
    // A decreasing baseRow (clear/reset on the mirror) used to erase the client's scrollback
    // (ESC[3J) unconditionally -- that is exactly the "scrollback silently wiped" defect this WP
    // fixes. ESC[3J is destructive and must be opt-in via opts.clearScrollback (handled below);
    // absent that signal, treat this like a keyframe repaint of the viewport rows only: diff
    // `next` against an empty `cmp` so every non-blank row repaints in place, and the client's
    // existing scrollback is left untouched.
    cmp = new Array(nextRows).fill('');
    cmpDigests = new Array(nextRows).fill('');
    if (cmpWrapped) cmpWrapped = new Array(nextRows).fill(false);
  }
  if (clearScrollback && !scrollPrefix.includes('\x1b[3J')) {
    scrollPrefix = '\x1b[3J' + scrollPrefix;
  }

  // A keyframe is a true replacement of the declared live surface. Clear the
  // complete region first, including interior blank rows, then repaint rows
  // with authoritative content. ED2/RIS would destroy unrelated history or
  // terminal state, so replacement is expressed only as CUP + SGR0 + EL2.
  if (opts.keyframe) {
    let clearBody = '';
    let paintBody = '';
    const changedRows = [];
    for (let r = 0; r < nextRows; r += 1) {
      changedRows.push(r + 1);
      clearBody += `\x1b[${r + 1};1H\x1b[0m\x1b[2K`;
    }
    for (let r = 0; r < nextRows; r += 1) {
      const row = next[r] == null ? '' : next[r];
      if (row !== '') paintBody += `\x1b[${r + 1};1H\x1b[0m${row}`;
    }
    const body = scrollPrefix + clearBody + paintBody;
    if (!body) return { ansi: '', changedRows, changedRowCount: changedRows.length };
    return {
      ansi: `\x1b[?2026h${body}\x1b[?2026l`,
      changedRows,
      changedRowCount: changedRows.length,
    };
  }

  const maxRows = Math.max(nextRows, cmp.length);
  let body = '';
  const changedRows = [];
  for (let r = 0; r < maxRows; r++) {
    const a = cmp[r];
    const b = (r < nextRows) ? next[r] : ''; // a shrunk row clears to empty
    const comparableDigests = r < cmpDigests.length && r < nextDigests.length
      && String(cmpDigests[r] || '') !== '' && String(nextDigests[r] || '') !== '';
    const wrapChanged = !!cmpWrapped && !!cmpWrapped[r] !== !!nextWrapped[r];
    if (!wrapChanged && (comparableDigests ? cmpDigests[r] === nextDigests[r] : a === b)) continue;
    changedRows.push(r + 1);
    // Per-row SGR reset (\x1b[0m) BEFORE the clear: each changed row is self-contained so a prior
    // row's trailing SGR can't bleed in, and EL2 clears with the DEFAULT bg (not an inherited bg).
    body += `\x1b[${r + 1};1H\x1b[0m\x1b[2K${b == null ? '' : b}`;
  }
  if (!changedRows.length && !scrollPrefix) return { ansi: '', changedRows: [], changedRowCount: 0 };
  return {
    ansi: `\x1b[?2026h${scrollPrefix}${body}\x1b[?2026l`,
    changedRows,
    changedRowCount: changedRows.length,
  };
}

function computeScrollbackAppendPatch(nextGrid, opts) {
  opts = opts || {};
  const nextRows = Array.isArray(nextGrid && nextGrid.rowAnsi) ? nextGrid.rowAnsi.length : 0;
  const scrolledOutRows = Array.isArray(opts.scrolledOutRows) ? opts.scrolledOutRows : [];
  const scrolledOutElidedCount = Math.max(0, Math.floor(Number(opts.scrolledOutElidedCount) || 0));
  if (!nextRows || (!scrolledOutRows.length && !scrolledOutElidedCount)) {
    return { ansi: '', changedRows: [], changedRowCount: 0, scrollbackRows: 0 };
  }
  let body = '';
  if (scrolledOutElidedCount > 0) {
    body += _streamScrollbackRow(
      _scrollOutElisionRow(scrolledOutElidedCount, opts.scrollElisionText),
      nextRows,
    );
  }
  for (const row of scrolledOutRows) body += _streamScrollbackRow(row, nextRows);
  const viewport = computeAnsiPatch(
    { cols: 0, rows: 0, baseRow: 0, rowAnsi: [] },
    nextGrid,
    { keyframe: true },
  );
  const open = '\x1b[?2026h';
  const close = '\x1b[?2026l';
  const viewportBody = viewport.ansi.startsWith(open) && viewport.ansi.endsWith(close)
    ? viewport.ansi.slice(open.length, -close.length)
    : viewport.ansi;
  return {
    ansi: open + body + viewportBody + close,
    changedRows: viewport.changedRows,
    changedRowCount: viewport.changedRowCount,
    scrollbackRows: scrolledOutRows.length + scrolledOutElidedCount,
  };
}

module.exports = {
  computeAnsiPatch,
  computeScrollbackAppendPatch,
  // Exported for parity: public/js/state-sync-client.js cannot `require` this Node-only module
  // from the browser, so it keeps a byte-for-byte mirror of the elision marker text/shape
  // (scrollElisionRowText/streamScrollElisionRow) — tests assert the two never drift.
  DEFAULT_SCROLL_ELISION_TEXT,
  _scrollOutElisionRow,
  _streamScrollbackRow,
};
