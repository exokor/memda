(function initTerminalReferenceAdapter(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMTerminalReferenceAdapter = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalReferenceAdapter() {
  'use strict';

  const MAX_ROWS = 16;
  const MAX_CHARS = 8192;

  function create(term) {
    const cache = new Map();
    const disposables = [];
    const invalidate = () => cache.clear();

    for (const entry of [
      { owner: term, subscribe: term && term.onWriteParsed },
      { owner: term, subscribe: term && term.onResize },
      { owner: term, subscribe: term && term.onScroll },
      { owner: term && term.buffer, subscribe: term && term.buffer && term.buffer.onBufferChange },
    ]) {
      if (typeof entry.subscribe !== 'function') continue;
      const disposable = entry.subscribe.call(entry.owner, invalidate);
      if (disposable && typeof disposable.dispose === 'function') disposables.push(disposable);
    }

    function logicalLine(y) {
      const buffer = term && term.buffer && term.buffer.active;
      if (!buffer || typeof buffer.getLine !== 'function') return null;
      const requested = Math.max(1, Number(y) || 1);
      const cached = cache.get(requested);
      if (cached) return cached;

      const rowAt = (row) => buffer.getLine(row - 1);
      let first = requested;
      let current = rowAt(first);
      if (!current) return null;
      let backwardSteps = 0;
      while (current && current.isWrapped && first > 1 && backwardSteps < MAX_ROWS) {
        first--;
        backwardSteps++;
        current = rowAt(first);
      }
      if (!current) return null;
      let truncated = !!(current.isWrapped && backwardSteps >= MAX_ROWS);

      const rows = [];
      let rowNumber = first;
      while (rowNumber < first + MAX_ROWS) {
        const line = rowAt(rowNumber);
        if (!line) break;
        rows.push({ y: rowNumber, line });
        const next = rowAt(rowNumber + 1);
        if (!next || !next.isWrapped) break;
        rowNumber++;
      }
      const afterLast = rowAt(rowNumber + 1);
      if (rowNumber >= first + MAX_ROWS || (afterLast && afterLast.isWrapped)) truncated = true;

      const segments = [];
      let offset = 0;
      for (const item of rows) {
        const line = item.line;
        const cellCount = Math.max(0, Number(line.length) || 0);
        if (typeof line.getCell !== 'function' || cellCount === 0) return null;
        const charCells = [];
        let text = '';
        for (let x = 0; x < cellCount; x++) {
          let cell = null;
          try { cell = line.getCell(x); } catch (error) { cell = null; }
          if (!cell) return null;
          const width = Number(typeof cell.getWidth === 'function' ? cell.getWidth() : 1);
          if (width === 0) continue;
          const value = typeof cell.getChars === 'function' ? String(cell.getChars() || '') : '';
          const rendered = value || ' ';
          const cellStart = text.length;
          text += rendered;
          for (let index = cellStart; index < text.length; index++) {
            charCells[index] = { x, width: Math.max(1, width || 1) };
          }
        }
        item.text = text;
        item.charCells = charCells;
        item.start = offset;
        item.end = offset + text.length;
        offset = item.end;
        segments.push(item);
      }

      const text = segments.map((item) => item.text).join('');
      if (text.length > MAX_CHARS) truncated = true;
      const logical = { text, segments, truncated };
      for (const item of segments) cache.set(item.y, logical);
      return logical;
    }

    function rangeFor(logical, ref, requestedY) {
      if (!logical || logical.truncated) return null;
      const startOffset = Number(ref && ref.start) || 0;
      const endOffset = Number(ref && ref.end) || startOffset;
      if (endOffset <= startOffset) return null;
      const startSegment = logical.segments.find((item) => startOffset >= item.start && startOffset < item.end);
      const endSegment = logical.segments.find((item) => endOffset > item.start && endOffset <= item.end);
      if (!startSegment || !endSegment) return null;
      const startCell = startSegment.charCells[startOffset - startSegment.start];
      const endCell = endSegment.charCells[Math.max(0, endOffset - endSegment.start - 1)];
      if (!startCell || !endCell) return null;
      const range = {
        start: { x: startCell.x + 1, y: startSegment.y },
        end: { x: endCell.x + endCell.width, y: endSegment.y },
      };
      if (requestedY != null && (requestedY < range.start.y || requestedY > range.end.y)) return null;
      return range;
    }

    function dispose() {
      for (const disposable of disposables) disposable.dispose();
      cache.clear();
    }

    return { logicalLine, rangeFor, dispose };
  }

  return { create, MAX_ROWS, MAX_CHARS };
});
