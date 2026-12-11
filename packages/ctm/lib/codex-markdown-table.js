'use strict';

// Codex 0.160 markdown tables, ported constant for constant from
//   codex-rs/tui/src/markdown_render.rs   (render_table_lines, compute_column_widths, shrink_columns, render_table_row, ...)
//   codex-rs/tui/src/markdown_render/table_key_value.rs   (should_render_records, render_records)
// so the history reader's transcript rows are the rows Codex paints. Pure: no DOM, no clock, no I/O. Same input => same bytes.
//
// Input cells are PLAIN text (inline markdown already stripped by the caller); `strWidth` is the caller's cell-width function.
// Output rows carry NO message indent. `bold` / `dim` / `body` are optional (text) => styled text functions (identity by default);
// they are applied after every width decision, so SGR never affects layout.

const TABLE_COLUMN_GAP = 2;
const TABLE_CELL_PADDING = 1;
const HEADER_RULE = '━';
const BODY_RULE = '─';
const MIN_COLUMN_WIDTH = 3;

// table_key_value.rs lines 18-27
const FIELD_LEADING_PADDING = 1;
const FIELD_GAP = 2;
const MIN_VALUE_WIDTH = 3;
const MIN_ALIGNED_COMPACT_VALUE_WIDTH = 12;
const MIN_ALIGNED_EXPANSIVE_VALUE_WIDTH = 24;
const MIN_SCANNABLE_NARRATIVE_WIDTH = 12;
const MIN_SCANNABLE_TOKEN_HEAVY_WIDTH = 12;
const CRAMPED_EXPANSIVE_CELL_LINES = 4;
const CATASTROPHIC_NARRATIVE_CELL_LINES = 7;
const STACKED_VALUE_INDENT = 2;

const NARRATIVE = 'narrative';
const TOKEN_HEAVY = 'token-heavy';
const COMPACT = 'compact';

const identity = (s) => s;

function tokensOf(text) {
  return String(text).split(/\s+/).filter(Boolean);
}

function longestTokenWidth(text, strWidth) {
  let max = 0;
  for (const token of tokensOf(text)) max = Math.max(max, strWidth(token));
  return max;
}

// textwrap with Codex's default RtOptions (word_wrap_line): greedy fill on spaces, a word is also split after an interior hyphen
// (HyphenSplitter), a piece wider than the line is broken at the line width (break_words). A blank cell is one blank line.
function wrapCell(text, width, strWidth) {
  const w = Math.max(1, width);
  const source = String(text == null ? '' : text);
  if (!source.trim()) return [''];
  const pieces = [];
  for (const word of tokensOf(source)) {
    const chars = Array.from(word);
    let start = 0;
    for (let i = 0; i < chars.length; i += 1) {
      const hyphenBreak = chars[i] === '-' && i > 0 && i < chars.length - 1
        && /[\p{L}\p{N}]/u.test(chars[i - 1]) && /[\p{L}\p{N}]/u.test(chars[i + 1]);
      if (hyphenBreak) { pieces.push({ text: chars.slice(start, i + 1).join(''), ws: 0 }); start = i + 1; }
    }
    pieces.push({ text: chars.slice(start).join(''), ws: 1 });
  }
  const lines = [];
  let cur = '';
  let curW = 0;
  let pendingWs = 0;
  const flush = () => { lines.push(cur); cur = ''; curW = 0; pendingWs = 0; };
  for (const piece of pieces) {
    let text2 = piece.text;
    let pw = strWidth(text2);
    if (pw > w) {
      if (curW > 0) flush();
      let chunk = '';
      let chunkW = 0;
      for (const ch of Array.from(text2)) {
        const cw = strWidth(ch);
        if (chunkW + cw > w && chunk) { lines.push(chunk); chunk = ''; chunkW = 0; }
        chunk += ch;
        chunkW += cw;
      }
      cur = chunk; curW = chunkW; pendingWs = piece.ws;
      continue;
    }
    if (curW > 0 && curW + pendingWs + pw > w) flush();
    if (curW > 0) { cur += ' '.repeat(pendingWs); curW += pendingWs; }
    cur += text2;
    curW += pw;
    pendingWs = piece.ws;
  }
  if (curW > 0 || !lines.length) flush();
  return lines;
}

// collect_table_column_metrics (markdown_render.rs ~1397)
function collectColumnMetrics(headerCells, rows, columnCount, strWidth) {
  const metrics = [];
  for (let column = 0; column < columnCount; column += 1) {
    const headerPlain = headerCells[column];
    const headerTokenWidth = longestTokenWidth(headerPlain, strWidth);
    let maxWidth = strWidth(headerPlain);
    let bodyTokenWidth = 0;
    let bodyTokenCount = 0;
    let longBodyTokenCount = 0;
    let totalWords = 0;
    let totalCells = 0;
    let totalCellWidth = 0;
    for (const row of rows) {
      const plain = row[column];
      maxWidth = Math.max(maxWidth, strWidth(plain));
      let wordCount = 0;
      for (const token of tokensOf(plain)) {
        const tokenWidth = strWidth(token);
        bodyTokenWidth = Math.max(bodyTokenWidth, tokenWidth);
        if (tokenWidth >= 20) longBodyTokenCount += 1;
        wordCount += 1;
      }
      if (wordCount > 0) {
        bodyTokenCount += wordCount;
        totalWords += wordCount;
        totalCells += 1;
        totalCellWidth += strWidth(plain);
      }
    }
    const avgWordsPerCell = totalCells === 0 ? tokensOf(headerPlain).length : totalWords / totalCells;
    const avgCellWidth = totalCells === 0 ? strWidth(headerPlain) : totalCellWidth / totalCells;
    let kind;
    if (longBodyTokenCount > 0 && longBodyTokenCount >= Math.max(0, bodyTokenCount - longBodyTokenCount)) kind = TOKEN_HEAVY;
    else if (avgWordsPerCell >= 4.0 || avgCellWidth >= 28.0) kind = NARRATIVE;
    else kind = COMPACT;
    metrics.push({ maxWidth, headerTokenWidth, bodyTokenWidth, kind });
  }
  return metrics;
}

// preferred_column_floor (~1508)
function preferredColumnFloor(m, minColumnWidth = MIN_COLUMN_WIDTH) {
  const tokenTarget = m.kind === COMPACT ? Math.max(m.headerTokenWidth, Math.min(m.bodyTokenWidth, 16)) : 16;
  return Math.min(Math.max(tokenTarget, minColumnWidth), m.maxWidth);
}

// shrink_columns (~1523): mutates widths, returns the amount that could not be removed.
function shrinkColumns(widths, floors, metrics, amount) {
  for (const kind of [TOKEN_HEAVY, NARRATIVE, COMPACT]) {
    const slack = (idx) => Math.max(0, widths[idx] - floors[idx]);
    const idxs = widths.map((_, i) => i).filter((i) => metrics[i].kind === kind);
    const slackTotal = idxs.reduce((s, i) => s + slack(i), 0);
    const toRemove = Math.min(amount, slackTotal);
    if (toRemove === 0) continue;
    let low = 0;
    let high = idxs.reduce((m, i) => Math.max(m, slack(i)), 0);
    while (low < high) {
      const cap = low + Math.floor((high - low) / 2);
      const removed = idxs.reduce((s, i) => s + Math.max(0, slack(i) - cap), 0);
      if (removed > toRemove) low = cap + 1;
      else high = cap;
    }
    const cap = low;
    let removed = 0;
    for (const i of idxs) {
      const reduction = Math.max(0, slack(i) - cap);
      widths[i] -= reduction;
      removed += reduction;
    }
    let remainder = toRemove - removed;
    for (const i of idxs) {
      if (remainder === 0) break;
      if (slack(i) === cap) { widths[i] -= 1; remainder -= 1; }
    }
    amount -= toRemove;
    if (amount === 0) break;
  }
  return amount;
}

// compute_column_widths (~1397). `availableWidth` null = unconstrained. Returns null when even 3 cells per column cannot fit.
function computeColumnWidths(metrics, availableWidth) {
  const widths = metrics.map((m) => Math.max(m.maxWidth, MIN_COLUMN_WIDTH));
  if (availableWidth == null) return widths;
  const minimumTotal = metrics.length * MIN_COLUMN_WIDTH;
  if (availableWidth < minimumTotal) return null;
  const floors = metrics.map((m) => preferredColumnFloor(m));
  const floorTotal = floors.reduce((s, v) => s + v, 0);
  if (floorTotal > availableWidth) {
    shrinkColumns(floors, metrics.map(() => MIN_COLUMN_WIDTH), metrics, floorTotal - availableWidth);
  }
  const totalWidth = widths.reduce((s, v) => s + v, 0);
  if (totalWidth > availableWidth) {
    const remaining = shrinkColumns(widths, floors, metrics, totalWidth - availableWidth);
    if (remaining > 0) return null;
  }
  return widths;
}

// table_key_value::should_render_records
function expansiveCellsAreStarved(row, columnWidths, metrics, strWidth) {
  const expansive = [];
  for (let i = 0; i < row.length; i += 1) {
    if (metrics[i].kind === COMPACT) continue;
    expansive.push({ kind: metrics[i].kind, width: columnWidths[i], height: wrapCell(row[i], columnWidths[i], strWidth).length });
  }
  return expansive.filter((e) => e.height >= CRAMPED_EXPANSIVE_CELL_LINES).length >= 2
    || expansive.some((e) => e.kind === NARRATIVE && e.width < MIN_SCANNABLE_NARRATIVE_WIDTH && e.height >= CATASTROPHIC_NARRATIVE_CELL_LINES);
}

function shouldRenderRecords(rows, columnWidths, metrics, strWidth) {
  if (!rows.length) return false;
  const affected = rows.filter((row) => {
    const fragmented = row.some((cell, i) => {
      const hasFragmentedToken = tokensOf(cell).some((token) => strWidth(token) > columnWidths[i]);
      if (metrics[i].kind === COMPACT) return hasFragmentedToken;
      if (metrics[i].kind === TOKEN_HEAVY) return columnWidths[i] < MIN_SCANNABLE_TOKEN_HEAVY_WIDTH && hasFragmentedToken;
      return false;
    });
    return fragmented || expansiveCellsAreStarved(row, columnWidths, metrics, strWidth);
  }).length;
  const threshold = rows.length === 1 ? 1 : Math.max(2, Math.ceil(rows.length / 3));
  return affected >= threshold;
}

// render_records / render_aligned_field / render_stacked_field
function renderRecords(headerCells, rows, metrics, availableWidth, strWidth, style) {
  const labelWidth = headerCells.reduce((m, h) => Math.max(m, strWidth(h)), 0);
  const minimumValueWidth = metrics.some((m) => m.kind !== COMPACT) ? MIN_ALIGNED_EXPANSIVE_VALUE_WIDTH : MIN_ALIGNED_COMPACT_VALUE_WIDTH;
  const aligned = availableWidth == null
    || FIELD_LEADING_PADDING + labelWidth + FIELD_GAP + minimumValueWidth <= availableWidth;
  const out = [];
  const widest = () => out.reduce((m, l) => Math.max(m, style.rawWidth(l)), 0);
  rows.forEach((row, rowIndex) => {
    headerCells.forEach((header, c) => {
      const value = row[c];
      if (aligned) {
        const valueIndent = FIELD_LEADING_PADDING + labelWidth + FIELD_GAP;
        const valueWidth = availableWidth == null ? Math.max(strWidth(value), MIN_VALUE_WIDTH) : Math.max(availableWidth - valueIndent, MIN_VALUE_WIDTH);
        wrapCell(value, valueWidth, strWidth).forEach((line, li) => {
          if (li === 0) {
            out.push(' '.repeat(FIELD_LEADING_PADDING) + style.bold(header) + ' '.repeat(Math.max(0, labelWidth - strWidth(header)) + FIELD_GAP) + line);
          } else {
            out.push(' '.repeat(valueIndent) + line);
          }
        });
      } else {
        const labelW = availableWidth == null ? Math.max(strWidth(header), 1) : Math.max(availableWidth - FIELD_LEADING_PADDING, 1);
        for (const labelLine of wrapCell(header, labelW, strWidth)) out.push(' '.repeat(FIELD_LEADING_PADDING) + style.bold(labelLine));
        const valueWidth = availableWidth == null ? Math.max(strWidth(value), 1) : Math.max(availableWidth - STACKED_VALUE_INDENT, 1);
        for (const line of wrapCell(value, valueWidth, strWidth)) out.push(' '.repeat(STACKED_VALUE_INDENT) + line);
      }
    });
    if (rowIndex + 1 < rows.length) {
      const width = availableWidth == null ? widest() : availableWidth;
      out.push(style.dim(BODY_RULE.repeat(width)));
    }
  });
  return out;
}

// render_table_pipe_fallback / row_to_pipe_line / alignments_to_pipe_delimiter
function pipeRow(cells) {
  return '|' + cells.map((c) => ' ' + String(c).replace(/\|/g, '\\|') + ' |').join('');
}
function pipeFallback(headerCells, alignments, rows) {
  const seg = { left: ':---', center: ':---:', right: '---:', none: '---' };
  return [pipeRow(headerCells), '|' + alignments.map((a) => (seg[a] || seg.none) + '|').join(''), ...rows.map(pipeRow)];
}

// render_table_row: one record, wrapped cells side by side, padded per alignment; the last visible column is not right-padded.
function renderGridRow(cells, widths, alignments, strWidth, cellStyle) {
  const wrapped = cells.map((cell, i) => wrapCell(cell, widths[i], strWidth));
  const height = wrapped.reduce((m, l) => Math.max(m, l.length), 1);
  const out = [];
  for (let r = 0; r < height; r += 1) {
    let last = -1;
    for (let c = wrapped.length - 1; c >= 0; c -= 1) {
      if (wrapped[c][r] !== undefined && strWidth(wrapped[c][r]) > 0) { last = c; break; }
    }
    if (last < 0) { out.push(''); continue; }
    let line = '';
    for (let c = 0; c <= last; c += 1) {
      line += ' '.repeat(TABLE_CELL_PADDING);
      const text = wrapped[c][r] === undefined ? '' : wrapped[c][r];
      const remaining = Math.max(0, widths[c] - strWidth(text));
      let left = 0;
      let right = remaining;
      if (alignments[c] === 'center') { left = Math.floor(remaining / 2); right = remaining - left; }
      else if (alignments[c] === 'right') { left = remaining; right = 0; }
      line += ' '.repeat(left) + (text ? cellStyle(text) : text);
      const isLast = c === last;
      if (right > 0 && !isLast) line += ' '.repeat(right);
      if (!isLast) line += ' '.repeat(TABLE_CELL_PADDING) + ' '.repeat(TABLE_COLUMN_GAP);
    }
    out.push(line);
  }
  return out;
}

function renderRule(widths, ch) {
  return widths.map((w) => ch.repeat(w + TABLE_CELL_PADDING * 2)).join(' '.repeat(TABLE_COLUMN_GAP));
}

// render_table_lines. width = Codex's wrap width for the message body (cells of the row, message indent already removed), or null.
function renderMarkdownTable({ headerCells, alignments, rows, width, strWidth, bold, dim, body } = {}) {
  const sw = typeof strWidth === 'function' ? strWidth : (s) => Array.from(String(s)).length;
  const style = { bold: bold || identity, dim: dim || identity, body: body || identity, rawWidth: (s) => sw(String(s).replace(/\x1b\[[0-9;]*m/g, '')) };
  const columnCount = (alignments || []).length || (headerCells || []).length;
  if (columnCount === 0) return [];
  const normalize = (row) => {
    const cells = (row || []).slice(0, columnCount).map((c) => String(c == null ? '' : c));
    while (cells.length < columnCount) cells.push('');
    return cells;
  };
  const header = normalize(headerCells);
  const body2 = (rows || []).map(normalize);
  const aligns = Array.from({ length: columnCount }, (_, i) => (alignments && alignments[i]) || 'none');
  const metrics = collectColumnMetrics(header, body2, columnCount, sw);
  // available_table_width: the content budget minus gaps and per-cell padding (the message prefix is the caller's indent).
  const availableWidth = width == null ? null
    : Math.max(0, width - ((columnCount - 1) * TABLE_COLUMN_GAP + columnCount * TABLE_CELL_PADDING * 2));
  const columnWidths = computeColumnWidths(metrics, availableWidth);
  const recordWidth = width == null ? null : Math.max(0, width);
  if (!columnWidths) {
    if (body2.length) return renderRecords(header, body2, metrics, recordWidth, sw, style);
    return pipeFallback(header, aligns, body2);
  }
  if (shouldRenderRecords(body2, columnWidths, metrics, sw)) return renderRecords(header, body2, metrics, recordWidth, sw, style);
  const out = [];
  for (const line of renderGridRow(header, columnWidths, aligns, sw, style.bold)) out.push(line);
  out.push(style.dim(renderRule(columnWidths, HEADER_RULE)));
  body2.forEach((row, idx) => {
    for (const line of renderGridRow(row, columnWidths, aligns, sw, style.body)) out.push(line);
    if (idx + 1 < body2.length) out.push(style.dim(renderRule(columnWidths, BODY_RULE)));
  });
  return out;
}

const isTableRowLine = (l) => l.trim().startsWith('|') && (l.match(/\|/g) || []).length >= 2;

// Split one markdown table row into plain cell strings (inline markdown stripped); `\|` is a literal pipe, not a boundary.
function splitMarkdownTableRow(line, strip = identity) {
  const raw = String(line || '').trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1');
  return raw.split(/(?<!\\)\|/).map((cell) => strip(cell.replace(/\\\|/g, '|').trim()));
}

// Alignment of each column from the separator row: `:---` left, `---:` right, `:---:` center, `---` none.
function markdownTableAlignments(line) {
  return splitMarkdownTableRow(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : 'none';
  });
}

// If rawLines[i] starts a table (a `|` row followed by a separator row), render it and return { rows, nextIndex }, else null.
// opts: width, indent (spaces before each row), lead (replaces the first row's indent), strWidth, stylize(text, codes), codes {bold, dim, body}, isSeparator(line), strip(text).
function takeMarkdownTable(rawLines, i, opts) {
  const at = (n) => String(rawLines[n]).replace(/\r$/, '');
  if (!isTableRowLine(at(i)) || i + 1 >= rawLines.length || !opts.isSeparator(at(i + 1))) return null;
  const rows = [];
  let next = i + 2;
  for (; next < rawLines.length && isTableRowLine(at(next)); next += 1) rows.push(splitMarkdownTableRow(at(next), opts.strip));
  const styler = (codes) => (s) => opts.stylize(s, codes);
  return {
    nextIndex: next,
    rows: renderMarkdownTable({
      headerCells: splitMarkdownTableRow(at(i), opts.strip),
      alignments: markdownTableAlignments(at(i + 1)),
      rows,
      width: Math.max(1, opts.width),
      strWidth: opts.strWidth,
      bold: styler(opts.codes.bold),
      dim: styler(opts.codes.dim),
      body: styler(opts.codes.body),
    }).map((row, k) => ((k === 0 && opts.lead != null) ? opts.lead : ' '.repeat(opts.indent || 0)) + row),
  };
}

module.exports = {
  takeMarkdownTable,
  isTableRowLine,
  splitMarkdownTableRow,
  markdownTableAlignments,
  renderMarkdownTable,
  collectColumnMetrics,
  computeColumnWidths,
  preferredColumnFloor,
  shrinkColumns,
  shouldRenderRecords,
  wrapCell,
  KIND: Object.freeze({ NARRATIVE, TOKEN_HEAVY, COMPACT }),
};
