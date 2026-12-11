'use strict';
// A pure fake alternate-screen app for the painted-row recorder tests: no PTY, no
// xterm. It keeps a transcript of cells and paints the viewport as a recorder screen { cols, rows, blank, ansi }.
// Every generated row is unique (cell, row number and a generation counter are in its text), so the recorder's
// verdicts come from the SHAPE of a change, never from accidental equal rows. Blank spacer rows are the empty string.
// The "revision" methods reproduce shapes real apps paint: a cell above the top that grows or shrinks, a
// row inserted above, a status line rewritten in place, a pinned header, a full-screen panel, a width change.
// Two cell kinds for the stretch joins: `paragraphCell` is prose that re-wraps on `resize` (the
// same words in another number of rows, so no row equals an old one but the paragraph does), `tableCell` is aligned short rows whose text changes
// with the width (nothing carries over but the row count).
// Deterministic: counters only, no clock, no randomness.

function createFakeAltApp({ cols: initialCols = 120, rows: height = 40 } = {}) {
  let cols = initialCols;
  let cells = [];                 // string[][]
  let generation = 0;             // makes every generated row unique
  let mode = 'follow';            // 'follow' (bottom anchored) | 'reading' (top anchored at `anchor`)
  let anchor = 0;                 // reading mode: transcript index of the first content row on screen
  let header = null;              // pinned header text (screen row 0, not a transcript row) or null
  let panel = null;               // a full-screen panel (rows) or null
  let lastPaint = null;           // the rows of the last paint()
  const shown = new Set();        // every non-blank transcript text painted on screen at some paint()
  const left = new Set();         // ... that a later paint() found above the top (scrolled off)
  const replaced = new Set();     // transcript texts later replaced (a cell expanded or collapsed, a status row rewritten, a reading shift)

  const paragraphs = new WeakMap(); // a paragraph cell's rows array -> its paragraphs (arrays of words): re-wrapped on resize
  const rowText = (c, r) => { generation += 1; return `cell${c} row${r} g${generation} w${cols} ......`; };
  const gen = (c, from, n) => Array.from({ length: n }, (_, i) => rowText(c, from + i));
  const flat = () => cells.flat();
  const contentRows = () => height - (header === null ? 0 : 1);
  const cellStart = (c) => cells.slice(0, c).reduce((sum, cell) => sum + cell.length, 0);
  const clampAnchor = (n) => Math.max(0, Math.min(n, Math.max(0, flat().length - 1)));

  function top() {
    if (mode === 'follow') return Math.max(0, flat().length - contentRows());
    return clampAnchor(anchor);
  }

  function render() {
    if (panel) return panel.slice();
    const all = flat(); const t = top(); const out = [];
    if (header !== null) out.push(header);
    for (let i = 0; out.length < height; i += 1) out.push(t + i < all.length ? all[t + i] : '');
    return out;
  }

  function paint() {
    const rows = render();
    lastPaint = rows;
    const all = flat(); const t = top();
    for (let i = 0; i < Math.min(t, all.length); i += 1) if (all[i] !== '' && shown.has(all[i])) left.add(all[i]);
    if (!panel) for (let i = t; i < Math.min(all.length, t + contentRows()); i += 1) if (all[i] !== '') shown.add(all[i]);
    return { cols, rows: rows.slice(), blank: rows.map((row) => row.trim() === ''), ansi: (r) => rows[r] };
  }

  // Rows the persisting content moved since the last paint(): + up, - down (the first row of the last paint that is still
  // painted, non-blank). 0 when nothing persists or nothing moved.
  function shiftSinceLastPaint() {
    if (!lastPaint) return 0;
    const now = render();
    for (let r = header === null ? 0 : 1; r < lastPaint.length; r += 1) {
      if (lastPaint[r] === '') continue;
      const at = now.indexOf(lastPaint[r]);
      if (at >= 0) return r - at;
    }
    return 0;
  }

  function stream(n) {
    if (!cells.length) cells.push([]);
    const last = cells.length - 1;
    cells[last].push(...gen(last, cells[last].length, n));
  }

  function addCell(rows) {
    cells.push(Array.isArray(rows) ? rows.slice() : gen(cells.length, 0, rows));
  }

  // The newest cell that lies entirely above the current top.
  function cellAboveTop() {
    const t = top(); let found = -1;
    for (let c = 0; c < cells.length; c += 1) if (cellStart(c) + cells[c].length <= t) found = c;
    return found;
  }

  // Codex disclosure: the cell above the top grows by `extra` rows. Its first row stays, its other rows are replaced by
  // new unique rows, and the view moves to the cell's first row; every row below is pushed down.
  function expandCellAbove(extra) {
    const c = cellAboveTop();
    if (c < 0) throw new Error('no cell above the top');
    const first = cells[c][0]; const total = cells[c].length + extra;
    cells[c].slice(1).forEach((row) => replaced.add(row));
    cells[c] = [first, ...gen(c, 1, total - 1)];
    mode = 'reading'; anchor = cellStart(c);
  }

  // The inverse: the cell above the top shrinks to `toRows` rows (a single `+ N lines` row when toRows is 1).
  function collapseCellAbove(toRows) {
    const c = cellAboveTop();
    if (c < 0) throw new Error('no cell above the top');
    const hidden = cells[c].length - toRows;
    cells[c].slice(toRows === 1 ? 0 : 1).forEach((row) => replaced.add(row));
    cells[c] = toRows === 1 ? [`cell${c} + ${hidden} lines g${generation += 1} w${cols}`] : [cells[c][0], ...gen(c, 1, toRows - 1)];
    mode = 'reading'; anchor = cellStart(c);
  }

  // A new cell directly above the current top (an approval row); the view is anchored on it.
  function insertCellAbove(rows) {
    const t = top(); let c = 0; let start = 0;
    while (c < cells.length && start + cells[c].length <= t) { start += cells[c].length; c += 1; }
    if (start < t && c < cells.length) {                         // the top is inside cell c: split it so the insertion lands on the top
      cells.splice(c, 1, cells[c].slice(0, t - start), cells[c].slice(t - start)); c += 1;
    }
    cells.splice(c, 0, Array.isArray(rows) ? rows.slice() : gen(c, 0, rows));
    mode = 'reading'; anchor = t;
  }

  // Rewrites the transcript row painted at `screenRow` (a status line) in place.
  function statusRow(screenRow, text) {
    const index = top() + screenRow - (header === null ? 0 : 1);
    let start = 0;
    for (const cell of cells) { if (index < start + cell.length) { replaced.add(cell[index - start]); cell[index - start] = text; return; } start += cell.length; }
    throw new Error('no transcript row at that screen row');
  }

  function pinHeader(text) { header = text; }

  // Claude shape: the cell holding the top row collapses to `collapseTopTo` rows and the rows below it appear `k` rows
  // higher than before. The new top rows differ from what continuity implies; a zone lower down proves k.
  function readingShift(k, collapseTopTo) {
    const t = top(); let c = 0; let start = 0;
    while (c < cells.length - 1 && start + cells[c].length <= t) { start += cells[c].length; c += 1; }
    const visible = start + cells[c].length - t;                 // rows of the cell that were on screen
    cells[c].slice(1).forEach((row) => replaced.add(row));
    cells[c] = [cells[c][0], ...gen(c, 1, collapseTopTo - 1)];
    mode = 'reading'; anchor = Math.max(0, start + collapseTopTo - (visible - k));
  }

  // `count` repetitions of one `period`-row block (equal rows: a tie), then one unique row, as a new cell.
  function periodicBlock(period, count) {
    const c = cells.length; const block = Array.from({ length: period }, (_, j) => `tie${c} row${j} w${cols} ......`);
    cells.push([].concat(...Array.from({ length: count }, () => block)).concat(rowText(c, period * count)));
  }

  // Greedy wrap of each paragraph's words to the current width; one blank row between paragraphs.
  function wrapParagraphs(list) {
    const out = [];
    list.forEach((words, i) => {
      if (i) out.push('');
      let line = '';
      for (const word of words) {
        if (line && line.length + 1 + word.length > cols) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
      }
      if (line) out.push(line);
    });
    return out;
  }

  // A cell of `count` paragraphs of `rowsPerParagraph` rows at the current width (>= 48 characters each when rowsPerParagraph >= 1 and the width allows
  // six words); every word is unique to its place, so a paragraph occurs once in the transcript. Re-wraps on resize into another number of rows.
  function paragraphCell(count, rowsPerParagraph) {
    const c = cells.length; const perRow = Math.max(1, Math.floor(cols / 10));
    const list = Array.from({ length: count }, (_, p) => Array.from({ length: rowsPerParagraph * perRow }, (_, w) => `p${c}x${p}w${w}`.padEnd(9, '.')));
    const rows = wrapParagraphs(list);
    paragraphs.set(rows, list);
    cells.push(rows);
  }

  // `count` aligned short rows whose text carries the width: they differ at every other width and never reach 48 characters joined per row.
  function tableCell(count) {
    const c = cells.length;
    cells.push(Array.from({ length: count }, (_, i) => { generation += 1; return `tbl${c} r${i} g${generation} | w${cols} |`; }));
  }

  // A width change re-wraps the transcript: every non-blank row gets the new width marker, so none equals its old form; paragraph cells re-wrap their words.
  function resize(newCols) {
    cols = newCols;
    flat().forEach((row) => { if (row !== '') replaced.add(row); });
    cells = cells.map((cell) => {
      const list = paragraphs.get(cell);
      if (list) { const rows = wrapParagraphs(list); paragraphs.set(rows, list); return rows; }
      return cell.map((row) => (row === '' ? row : row.replace(/ w\d+ /, ` w${cols} `).replace(/ w\d+ \|/, ` w${cols} |`)));
    });
  }

  function replaceScreen(rows) { panel = rows.slice(); }
  function restoreScreen() { panel = null; }

  return {
    paint, transcript: flat, top, shiftSinceLastPaint, leftRows: () => new Set(left), replacedRows: () => new Set(replaced), stream, addCell, expandCellAbove, collapseCellAbove, insertCellAbove,
    statusRow, pinHeader, readingShift, periodicBlock, resize, replaceScreen, restoreScreen, paragraphCell, tableCell,
  };
}

module.exports = { createFakeAltApp };
