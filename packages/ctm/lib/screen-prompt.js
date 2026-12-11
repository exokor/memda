'use strict';

// The generic screen-menu detector
// behind the `screen.prompt` frame field.
//
// It reads ONLY the drawn grid -- the per-row styled runs `readScreen()` produced -- and reports the
// one option block on it, if any. It matches no glyph character, no provider name, no command and no
// screen phrase: the entire rule is "exactly one row differs from its siblings", so a reader can check
// it from a diff without knowing anything about any CLI.
//
//   * A row is a SEPARATOR when every one of its non-space cells is the SAME character (compared to
//     each other only, never to a table). A horizontal rule, a lone marker cell or a full-width bar is
//     a separator. A separator is not an option row and it ENDS the current run, so a rule above and
//     below a composer never form a block with it.
//   * An OPTION BLOCK is a maximal run of >= 3 consecutive non-blank, non-separator rows that share a
//     BODY indent. (A run of exactly 2 rows never qualifies -- see the note below.)
//   * EXACTLY ONE row of that run is the SELECTED row; if none or more than one qualifies, the run is
//     not a block.
//
// "Body indent" is the column of the first non-space cell, EXCEPT that a row whose first non-space
// cell is a lone marker cell immediately followed by a space is re-based to the next non-space cell.
// That re-basing is the GUTTER convention: it lets the row that carries a selection gutter (a single
// cell drawn to the left of the option text) sit in the same block as the rows that do not, without
// ever comparing a cell against a glyph table. The only question asked of a cell is "is it a space".
//
// WHAT COUNTS AS THE SELECTED ROW (a run of 3 or more rows):
//   (a) it carries a GUTTER marker -- the lone leading cell the re-basing above found -- drawn in a
//       DIFFERENT style from the first body cell of its own row. A real selection gutter is drawn
//       distinctly.
//       A marker drawn in the SAME style as its text is a prompt or bullet glyph, not a
//       selection gutter, and does NOT qualify. Styles are compared, never the character. OR
//   (b) EVERY non-space cell of the row, excluding a gutter cell, has ONE style; that style is not the
//       DEFAULT style; AND every sibling row is drawn in one shared signature that differs from it.
//       (Codex marks the selected row `inv,bold` across the whole row -- gutter included -- while its
//       siblings are plain text with `dim` descriptions, so their shared signature is `0|-|-~2|-|-`,
//       which differs from the selected row's `17|-|-`.)
// Anything partial -- a coloured value after a plain label, one bold word inside an otherwise plain
// row -- is NOT a difference and does not qualify, because it is only part of the row.
//
// Rule (a) requires the gutter marker to be styled differently from its own row's first
// body cell, so a plain (uncoloured) gutter no longer counts. That alone does NOT clear a false
// positive seen on a multi-line paste echo: its leading `❯` is coloured differently from its text,
// so rule (a) still fires on the detector alone. What clears it is the caller's composer gate:
// that frame IS a ready composer under a `paste again to expand` footer, which the Claude Code ready
// predicate now recognises (workers/state-detectors/claude-code.js), so the wire ships no `prompt`.
// Residual, inferred and not observed: on a screen WITHOUT the ready composer, a run of 3+ equal-indent
// rows with exactly one fully-styled row (one bold line, one green diff line, a coloured bullet) also
// qualifies. The phone must therefore treat a block as a hint the owner confirms, never act on it alone.
//
// A run of EXACTLY 2 rows NEVER qualifies. With two rows each style is unique by
// construction, so a whole-row style difference carries no information; the only remaining signal -- a
// lone gutter marker on one row -- is structurally IDENTICAL to a wrapped composer echo, which real
// Claude Code draws on every ready screen (`❯ <prompt>` on one row plus the wrapped continuation on the
// next). That collision produced a false positive on real captures, and the false-positive direction is
// the dangerous one: a tap meant for the phone's own key bar would become a click on a real menu row. A
// two-option prompt already has two other routes -- the phone's key bar (Enter / Esc / arrows) and the
// existing numbered-choice card (lib/terminal-choice.js) -- so a false negative here is safe. Rules above
// (separators, ambiguity) and the caller's composer gate still apply; runs of 3+ rows use rules (a)/(b).
//
// AMBIGUITY IS NULL: when more than one run qualifies, the detector returns null rather than guessing.
// The caller (lib/terminal-screen-wire.js) additionally suppresses the block while the provider's own
// ready composer is on screen (`interactive === false`), so a ready screen never ships a `prompt`.
//
// Every observed CLI menu shape folds into this: a full-row inverse + bold selection (rule b), a lone
// gutter glyph drawn in a different style from its row text (rule a), or both at once. A plain paragraph
// of equal-indent rows has no differing row and returns null.

// The comparable key of the default style (no attribute, no fg, no bg). Rule (b) refuses to treat a
// row painted in this style as "selected".
const DEFAULT_STYLE = '0|-|-';

// The wire shape of one run's style, as a comparable key. `run` is [text, attrs, fg, bg] where fg /
// bg are null (default), a palette index (0..255) or '#rrggbb'; attrs is the bit set readScreen
// reports (1 bold, 2 dim, 4 italic, 8 underline, 16 inverse, ...).
function _styleKey(run) {
  const attrs = Number((run && run[1]) || 0) || 0;
  const fg = run && run[2] != null ? String(run[2]) : '-';
  const bg = run && run[3] != null ? String(run[3]) : '-';
  return attrs + '|' + fg + '|' + bg;
}

// One row's runs -> an array of { ch, style } cells, one entry per drawn cell. Runs already merge
// adjacent cells of identical style, so this walk is the only place cell styles are re-expanded.
function _expandRow(runs) {
  const cells = [];
  if (!Array.isArray(runs)) return cells;
  for (const run of runs) {
    if (!run) continue;
    const text = String(run[0] == null ? '' : run[0]);
    const style = _styleKey(run);
    for (const ch of text) cells.push({ ch, style });
  }
  return cells;
}

// The per-row facts the detector compares. Returns null for a blank row (no non-space cell).
//   rawIndent      -- column of the first non-space cell
//   bodyIndent     -- rawIndent, re-based past a lone leading gutter marker + the space after it
//   hasGutter      -- true when that re-basing happened (the row carries a gutter marker)
//   gutterStyle    -- the style of the gutter cell, or null when there is none (rule a)
//   firstBodyStyle -- the style of the first body cell after the gutter, or null when there is none (rule a)
//   uniformStyle   -- the ONE style over the row's non-space cells excluding a gutter cell, or null when
//                     the row mixes styles (a partial difference never qualifies)
//   sig            -- the sorted, de-duplicated styles over those same cells, joined by '~' (rule b's
//                     per-row "signature", so mixed rows compare as a set rather than being dropped)
//   separator      -- true when every non-space cell is the same character (a rule / bar / lone marker)
//   text           -- the drawn text, trailing blanks trimmed
function _rowInfo(cells) {
  const n = cells.length;
  let first = -1;
  for (let i = 0; i < n; i += 1) { if (cells[i].ch !== ' ') { first = i; break; } }
  if (first < 0) return null;

  // Separator: every non-space cell is the same character (compared only to each other).
  let sepChar = null;
  let separator = true;
  for (let i = 0; i < n; i += 1) {
    if (cells[i].ch === ' ') continue;
    if (sepChar === null) sepChar = cells[i].ch;
    else if (cells[i].ch !== sepChar) { separator = false; break; }
  }
  if (sepChar === null) return null; // no non-space cell at all (defensive: `first` already guards this)

  // The run of consecutive non-space cells that opens the row.
  let runEnd = first;
  while (runEnd + 1 < n && cells[runEnd + 1].ch !== ' ') runEnd += 1;

  let bodyIndent = first;
  let hasGutter = false;
  if (runEnd === first && first + 1 < n && cells[first + 1].ch === ' ') {
    let next = first + 2;
    while (next < n && cells[next].ch === ' ') next += 1;
    if (next < n) { bodyIndent = next; hasGutter = true; }
  }

  // Rule (a): the gutter cell's style vs the style of the first body cell after it.
  const gutterStyle = hasGutter ? cells[first].style : null;
  const firstBodyStyle = hasGutter ? cells[bodyIndent].style : null;

  // The styles over the option text, excluding the gutter cell when there is one. `uniformStyle` is the
  // single style (null when mixed); `sig` is the sorted set, so mixed rows still compare as a signature.
  const styles = [];
  for (let i = 0; i < n; i += 1) {
    if (cells[i].ch === ' ') continue;
    if (hasGutter && i === first) continue;
    if (!styles.includes(cells[i].style)) styles.push(cells[i].style);
  }
  const uniformStyle = styles.length === 1 ? styles[0] : null;
  const sig = styles.slice().sort().join('~');

  let text = '';
  for (let i = 0; i < n; i += 1) text += cells[i].ch;
  text = text.replace(/\s+$/, '');
  return { rawIndent: first, bodyIndent, hasGutter, gutterStyle, firstBodyStyle, uniformStyle, sig, separator, text };
}

// Maximal runs of consecutive non-blank, non-separator rows sharing one body indent. A blank row, a
// separator row, or an indent change breaks the run.
function _runs(infos) {
  const runs = [];
  let current = null;
  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i];
    if (!info || info.separator) { current = null; continue; }
    if (current && current.bodyIndent === info.bodyIndent) current.rows.push(i);
    else { current = { bodyIndent: info.bodyIndent, rows: [i] }; runs.push(current); }
  }
  return runs;
}

// True when row `r` is the run's selected row under rule (a) (a distinctly-styled gutter marker) or
// rule (b) (a whole-row style difference the siblings share one contrasting signature against).
function _selected(r, rows, infos) {
  const info = infos[r];
  // Rule (a): the gutter marker counts only when it is drawn in a different style from the first body
  // cell of its own row. A marker drawn like its text is a prompt/bullet glyph, not a selection gutter.
  if (info.hasGutter && info.gutterStyle !== info.firstBodyStyle) return true;
  // Rule (b): the row is drawn in ONE non-default style, and every sibling row is drawn in one shared
  // signature that differs from it.
  const style = info.uniformStyle;
  if (!style || style === DEFAULT_STYLE) return false;
  let shared = null;
  let seen = false;
  for (const s of rows) {
    if (s === r) continue;
    seen = true;
    if (shared === null) shared = infos[s].sig;
    else if (shared !== infos[s].sig) return false;
  }
  return seen && shared !== info.sig;
}

// A run of >= 3 rows is a block iff exactly one of its rows is the selected row (rules a/b). Returns the
// block or null. A run of exactly 2 rows NEVER qualifies (see the header): the only
// remaining signal, a lone gutter marker on one row, collides with a wrapped composer echo, and the safe
// direction is a false negative.
function _blockOf(run, infos) {
  const rows = run.rows;
  if (rows.length < 3) return null;
  const differing = [];
  for (const r of rows) if (_selected(r, rows, infos)) differing.push(r);
  if (differing.length !== 1) return null;
  const selectedRow = differing[0];
  return {
    rows: rows.map((r) => ({ row: r, text: infos[r].text, selected: r === selectedRow })),
    selectedRow,
    block: { top: rows[0], bottom: rows[rows.length - 1] },
  };
}

/**
 * The generic option-block detector.
 *
 * @param {Array<Array<[string, number, null|number|string, null|number|string]>>} lines
 *        the viewport rows readScreen() produced: one array of [text, attrs, fg, bg] runs per row.
 * @param {number} [cols] the viewport width; the reported row text is clamped to it.
 * @param {*} [cursor] retained for API stability; the detector no longer picks between blocks (more
 *        than one qualifying block is ambiguous and yields null), so the cursor is unused.
 * @returns {null|{rows:Array<{row:number,text:string,selected:boolean}>,
 *                 selectedRow:number, block:{top:number,bottom:number}}}
 */
function detectScreenPrompt(lines, cols, cursor) { // eslint-disable-line no-unused-vars
  if (!Array.isArray(lines)) return null;
  const width = Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 0;

  const infos = lines.map((runs) => _rowInfo(_expandRow(runs)));
  const blocks = [];
  for (const run of _runs(infos)) {
    if (run.rows.length < 3) continue; // a 2-row run is never a menu
    const block = _blockOf(run, infos);
    if (block) blocks.push(block);
  }
  // Ambiguity is null: exactly one qualifying block, or none.
  if (blocks.length !== 1) return null;
  const block = blocks[0];
  if (width) {
    for (const row of block.rows) if (row.text.length > width) row.text = row.text.slice(0, width);
  }
  return block;
}

module.exports = {
  detectScreenPrompt,
  DEFAULT_STYLE,
  _internal: { _styleKey, _expandRow, _rowInfo, _runs, _selected, _blockOf },
};
