'use strict';

// True when the row has at least one non-blank cell after its first non-blank cell and every such
// later cell is DE-EMPHASISED -- dim/faint (SGR 2) or inverse (SGR 7) -- i.e. the row carries a
// placeholder/hint, not content. Both styles are how a CLI paints its own non-content input:
//   * Codex paints its idle placeholder "Ask Codex to do anything" dim (`ESC[2m`);
//   * Claude Code 2.1.332 paints its failed-turn hint ("Once fixed, resend your message") as an
//     INVERSE first character -- its own cursor block on ghost text, `ESC[7mO` -- followed by dim
//     text, `ESC[2mnce fixed, ...` (cells per attribute below).
// A real TYPED draft carries neither attribute (`❯ hello` is fg-default, not dim, not
// inverse), so this stays a styling decision with no wording and no provider check.
// The row's first non-blank cell (the prompt glyph, `❯`/`›`) is skipped: it is the prompt, not
// content. One pass, one reused cell object.
function rowContentIsPlaceholder(line, cell) {
  // IBufferLine has no getTrimmedLength() in the public API; blank cells are skipped below.
  const width = line.length;
  let sawFirst = false;
  let sawDim = false;
  for (let x = 0; x < width; x += 1) {
    const current = line.getCell(x, cell);
    const chars = current ? current.getChars() : '';
    if (!chars || !chars.trim()) continue;
    if (!sawFirst) { sawFirst = true; continue; }
    const dim = !!current.isDim();
    if (!dim && !current.isInverse()) return false;
    if (dim) sawDim = true;
  }
  // At least one DIM cell is required: inverse alone is a cursor or a highlight, never a placeholder,
  // so an all-inverse row (e.g. a selected draft) stays content.
  return sawDim;
}

function getVisibleRows(term, scrollbackRows) {
  const buf = term.buffer.active;
  const cell = buf.getNullCell();
  const rows = [];
  const start = Math.max(0, buf.viewportY - scrollbackRows);
  const end = buf.viewportY + term.rows;
  for (let i = start; i < end; i++) {
    const line = buf.getLine(i);
    if (line) {
      rows.push({
        text: line.translateToString(true),
        wrapped: !!line.isWrapped,
        // `dim` is the placeholder rollup composerState reads (an empty composer is a prompt row with
        // nothing after the glyph, or one whose content after the glyph is entirely de-emphasised).
        // The name is kept because this is the ONE row field the tail whitelist
        // (server/parts/28-terminal-tail.js:48-52) forwards to the phone path.
        dim: rowContentIsPlaceholder(line, cell),
      });
    }
  }
  return rows;
}

module.exports = { getVisibleRows };
