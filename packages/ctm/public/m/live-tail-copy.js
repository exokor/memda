'use strict';

// The phone's live-tail copy listener.
//
// The phone's "Live terminal" panel renders ONE row element per terminal row. `public/m/app.js:9646-9675`
// draws the normal-mode body `<div class="msg-text message-body live-tail-text terminal-tail-body">` from
// `window.MR.formatMsgText(cleanText)`. The phone page loads DOMPurify but NOT marked
// (`public/m/index.html:74` has no marked tag; the desktop `public/index.html:2524` does), so
// `formatMsgText` falls through to `_formatFallbackMarkdown`
// (`public/js/message-renderer/parts/01-functions.js:530-543`), which emits one `<p>` per
// blank-line-separated run of rows (and `<br>` between rows inside one run). The conversation-mode
// bodies are the same shape: `<div class="msg-text live-tail-text">` (`public/m/app.js:9382`, and 9373
// for a standalone turn) and `<div class="message-body live-terminal-prompt-text">`
// (`public/m/app.js:9353`).
//
// A copy gesture inside one of those bodies must write the SAME clean copy the desktop writes:
// `TerminalCleanCopy.cleanRows` (`public/js/terminal/clean-copy.js`) rejoins the rows Claude Code
// hard-wrapped. Without this listener the browser would copy the rendered rows raw, splitting one
// command into several lines.
//
// Classic script: `window.installLiveTailCopy(doc)` (self-installed for `document`). The pure
// row-collection core is exported for the node test.

(function exposeLiveTailCopy(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.installLiveTailCopy = api.installLiveTailCopy;
    // Self-install in the browser: the /m/ page has no bootstrap that would call it.
    if (root.document) api.installLiveTailCopy(root.document);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLiveTailCopyModule() {
  // The bodies that hold terminal rows. `.terminal-tail-body` = normal mode (app.js:9675);
  // `.live-tail-text` = conversation / standalone response (app.js:9382, 9373);
  // `.live-terminal-prompt-text` = conversation prompt (app.js:9353).
  const ROW_BODY_CLASSES = ['terminal-tail-body', 'live-tail-text', 'live-terminal-prompt-text'];
  const ROW_TAG = 'P';

  function isElement(node) {
    return !!node && node.nodeType === 1;
  }

  function isRowBody(el) {
    if (!isElement(el)) return false;
    const cls = (' ' + String(el.className == null ? '' : el.className) + ' ').replace(/\s+/g, ' ');
    return ROW_BODY_CLASSES.some((name) => cls.indexOf(' ' + name + ' ') !== -1);
  }

  function closestRowBody(node) {
    let el = isElement(node) ? node : (node && node.parentElement) || null;
    for (let cursor = el; cursor; cursor = cursor.parentElement) {
      if (isRowBody(cursor)) return cursor;
    }
    return null;
  }

  // The block elements inside a body, in document order. The phone's fallback markdown renderer wraps
  // each paragraph in a `<p>`; a body with no `<p>` at all (a single bare text run) is its own block,
  // so a one-row tail still copies through the same ladder.
  function rowElementsOf(body) {
    const children = (body && body.children) || [];
    const rows = [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (isElement(el) && String(el.tagName || '').toUpperCase() === ROW_TAG) rows.push(el);
    }
    if (!rows.length && body && String(body.textContent || '').trim() !== '') rows.push(body);
    return rows;
  }

  function isBr(node) {
    return isElement(node) && String(node.tagName || '').toUpperCase() === 'BR';
  }

  // Reads the body as TERMINAL ROWS. One `<p>` can hold several rows: the phone's fallback renderer
  // joins consecutive rows — no blank row between them — inside one `<p>` with `<br>` (wrapped
  // rows render as `<p>r1<br>r2<br>r3</p>`), so a `<br>` is a row
  // break, exactly as it is for the browser's own copy. Returns:
  //   rowTexts — one string per terminal row;
  //   marks    — every text/`<br>` node with the absolute offset its content starts at, in the
  //              join('\n') coordinate space `rowTexts` describes;
  //   total    — the length of that space.
  function readBodyRows(body) {
    const blocks = rowElementsOf(body);
    const rowTexts = [];
    const marks = [];
    let text = '';
    const startRow = () => { if (rowTexts.length) text += '\n'; rowTexts.push(''); };
    for (const block of blocks) {
      startRow();
      const state = { row: rowTexts.length - 1 };
      const walk = (node) => {
        if (node.nodeType === 3) {
          const data = String(node.textContent == null ? '' : node.textContent);
          marks.push({ node, row: state.row, start: text.length, br: false });
          text += data;
          rowTexts[state.row] += data;
          return;
        }
        if (!isElement(node)) return;
        if (isBr(node)) {
          marks.push({ node, row: state.row, start: text.length, br: true });
          text += '\n';
          rowTexts.push('');
          state.row = rowTexts.length - 1;
          return;
        }
        const kids = node.childNodes || node.children || [];
        for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      };
      walk(block);
    }
    return { rowTexts, marks, total: text.length };
  }

  // The absolute row-space offset of a selection boundary `(node, offset)`, or -1 when the boundary is
  // not a text/`<br>` node of this body (a block boundary), in which case the caller falls back to the
  // body's own start/end.
  function offsetOfBoundary(marks, node, offset) {
    for (const mark of marks) {
      if (mark.node !== node) continue;
      const want = Math.max(0, Number(offset) || 0);
      if (mark.br) return mark.start + (want > 0 ? 1 : 0);
      const len = String(node.textContent == null ? '' : node.textContent).length;
      return mark.start + Math.min(want, len);
    }
    return -1;
  }

  // The (row, offset) of an absolute row-space offset. A boundary at a row's end belongs to that row.
  function locateRow(rowTexts, abs) {
    const target = Math.max(0, Number(abs) || 0);
    let start = 0;
    for (let i = 0; i < rowTexts.length; i += 1) {
      const end = start + rowTexts[i].length;
      if (target <= end) return { row: i, offset: target - start };
      start = end + 1; // the '\n' between rows
    }
    const last = Math.max(0, rowTexts.length - 1);
    return { row: last, offset: rowTexts.length ? rowTexts[last].length : 0 };
  }

  // rowsForSelection(rowTexts, startRow, startOffset, endRow, endOffset) -> string[]
  //
  // The selected slice of the body's rows (indices inclusive). The first row is left-padded with
  // spaces up to its selection column so cleanRows' wrap test — which reads the row's own `lastCol`
  // geometry — still sees where the row sat on screen; the last row is cut at its selection end
  // offset. A single-row selection applies both cuts.
  function rowsForSelection(rowTexts, startRow, startOffset, endRow, endOffset) {
    const texts = Array.isArray(rowTexts) ? rowTexts.map((t) => String(t == null ? '' : t)) : [];
    if (!texts.length) return [];
    const first = Math.max(0, Math.min(Number(startRow) || 0, texts.length - 1));
    const last = Math.max(first, Math.min(Number(endRow) || 0, texts.length - 1));
    const out = [];
    for (let i = first; i <= last; i++) {
      const line = texts[i];
      const from = i === first ? Math.max(0, Math.min(Number(startOffset) || 0, line.length)) : 0;
      const to = i === last ? Math.max(from, Math.min(Number(endOffset) || 0, line.length)) : line.length;
      out.push(i === first ? ' '.repeat(from) + line.slice(from, to) : line.slice(0, to));
    }
    return out;
  }

  // The terminal width the tail rows were painted at, or 0 when the phone does not know it.
  //
  // The wrap edge is `cols - 1` and NOTHING ELSE. Guessing it from the
  // widest row of the body merges a body of only short real lines into one line — the defect
  // e.g. rows `a.txt` / `bb.txt` / `c.txt` on a 202-column tail fit side by side under a guessed
  // edge, but each is its own line. So when the width is unknown the listener leaves the copy event
  // completely untouched and the browser's native copy runs.
  //
  // Where the width comes from: the SERVER now puts it on the frame — `cols` on the `terminal-tail`
  // payload (`server/parts/28-terminal-tail.js:320-333` `frameOf`, `session._ptyCols`, the session's
  // PTY width). The phone's reader is a single global assignment, `window.CTMLiveTailCols`, made by
  // public/m/app.js where it consumes that frame (`updateLiveTail`, `public/m/app.js:8501-8512`,
  // called from the `msg.type === 'terminal-tail'` branch at `public/m/app.js:5873-5874`) — that file
  // is not mine, so this read is defensive: absent or non-numeric, the width is unknown.
  function readCols(root) {
    const raw = root ? root.CTMLiveTailCols : null;
    const cols = Number(raw);
    return Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 0;
  }

  function handleCopy(doc, root, event) {
    const selection = typeof doc.getSelection === 'function'
      ? doc.getSelection()
      : (root && typeof root.getSelection === 'function' ? root.getSelection() : null);
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!range || range.collapsed) return;
    const CleanCopy = root && root.TerminalCleanCopy;
    if (!CleanCopy || typeof CleanCopy.cleanRows !== 'function' || typeof CleanCopy.rowsFromStrings !== 'function') return;
    const body = closestRowBody(range.commonAncestorContainer);
    if (!body) return;
    // No known terminal width -> no rejoin at all (leave the native copy alone).
    const cols = readCols(root);
    if (!cols) return;
    const { rowTexts, marks, total } = readBodyRows(body);
    if (!rowTexts.length) return;
    const rawStart = offsetOfBoundary(marks, range.startContainer, range.startOffset);
    const rawEnd = offsetOfBoundary(marks, range.endContainer, range.endOffset);
    if (rawStart < 0 && rawEnd < 0) return; // the range opens and closes on block boundaries, not rows
    const start = locateRow(rowTexts, rawStart < 0 ? 0 : rawStart);
    const end = locateRow(rowTexts, rawEnd < 0 ? total : rawEnd);
    if (end.row < start.row || (end.row === start.row && end.offset <= start.offset)) return;
    const selected = rowsForSelection(rowTexts, start.row, start.offset, end.row, end.offset);
    const text = CleanCopy.cleanRows(CleanCopy.rowsFromStrings(selected), { edge: cols - 1 });
    if (!event || !event.clipboardData || typeof event.clipboardData.setData !== 'function') return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }

  // Attaches the capture-phase `copy` listener. Returns an uninstall function. A selection outside
  // every row body — or a collapsed/empty selection — leaves the event completely untouched, so the
  // browser's native copy runs.
  function installLiveTailCopy(doc) {
    if (!doc || typeof doc.addEventListener !== 'function') return () => {};
    const root = typeof globalThis !== 'undefined' ? globalThis : null;
    const handler = (event) => {
      try {
        handleCopy(doc, root, event);
      } catch (_) {
        /* expected: any exotic DOM/selection shape must leave the native copy untouched */
      }
    };
    doc.addEventListener('copy', handler, true);
    return () => {
      try {
        doc.removeEventListener('copy', handler, true);
      } catch (_) {
        /* expected: a torn-down document cannot be detached from; nothing left to uninstall */
      }
    };
  }

  return { installLiveTailCopy, rowsForSelection, rowElementsOf, closestRowBody, isRowBody, readBodyRows, locateRow, offsetOfBoundary, readCols };
});
