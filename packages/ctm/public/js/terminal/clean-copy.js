'use strict';

// Terminal clean copy -- the pure half (the rule set and the API specs). Copying from a
// Claude Code / Codex TUI today carries
// the screen's decoration (`▎ ` gutter, the 2-space Ink content indent, blank gutter lines) and the
// TUI's own hard wrap (Ink/Codex never set xterm's `isWrapped`, so xterm's `selectionText` cannot
// join them). This module is the ONE place that knows how to strip that decoration
// from painted buffer cells and rejoin the rows the TUI wrapped, and how to map a selection
// back onto the reply's own source by a letters/digits skeleton.
//
// Pure: no DOM, no xterm import, no timers, no I/O, no globals beyond the UMD root. Loaded as the
// browser global `TerminalCleanCopy` (script tag) and as `require()` under node (tests), the same
// UMD shape as `public/js/row-join.js:9-12`.
//
// Cell model: `CopyRow = { cells: Array<{ ch: string, width: 0|1|2 }>, lastCol: number }`. One entry
// per display column; a wide (2-cell) glyph is `{ ch: <glyph>, width: 2 }` followed by
// `{ ch: '', width: 0 }`, the trailing half exactly as xterm reports it. `lastCol` is the 0-based
// index of the last non-blank cell. Blank == a width-1 space; the width-0 trailing half of a wide
// glyph is NOT blank (it is part of the glyph).
(function initTerminalCleanCopy(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalCleanCopy = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalCleanCopy() {
  // The decoration glyphs, read from the census and the recogniser at public/js/row-join.js:44-65.
  const MESSAGE_BULLETS = ['⏺', '●', '•']; // ⏺ ● •
  const GUTTER_BARS = ['▎', '│', '|', '⎿', '└']; // ▎ │ | ⎿ └
  // A row that opens one of these starts a NEW block, never a wrapped continuation.
  // The old `^\|` rule treated ANY row whose
  // content starts with a shell pipe (`| awk ...;`) as a table row, so a hard wrap that landed just
  // before ` | awk` was never rejoined. A real table row both OPENS and CLOSES with `|`; a lone
  // leading pipe is a shell continuation, so it is tested separately (see `startsNewBlock`).
  const LIST_OR_BLOCK_RE = /^(?:\d+|[a-z]|[ivx]+)\.\s|^-\s|^\[[ x]\]\s/;
  const PIPE_TABLE_RE = /^\|.*\|$/;
  const RULE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
  const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

  // ---------------------------------------------------------------------------------------------
  // Script tests
  // ---------------------------------------------------------------------------------------------

  // The CJK ranges: Han, Hiragana, Katakana, CJK punctuation U+3000-U+303F and fullwidth
  // forms U+FF00-U+FF60. Hangul is deliberately EXCLUDED (가/나 -> true, i.e. a join space).
  function isCjkCodePoint(cp) {
    return (
      (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
      (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
      (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
      (cp >= 0x20000 && cp <= 0x2fa1f) || // Extension B..F + compatibility supplement
      (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana + Katakana
      (cp >= 0x3000 && cp <= 0x303f) || // CJK Symbols and Punctuation
      (cp >= 0xff00 && cp <= 0xff60) // Fullwidth forms (U+FF61+ halfwidth Katakana excluded)
    );
  }

  function isHangulCodePoint(cp) {
    return (
      (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
      (cp >= 0x3130 && cp <= 0x318f) || // Hangul Compatibility Jamo
      (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
      (cp >= 0xac00 && cp <= 0xd7ff) // Hangul Syllables (+ Extended-B tail)
    );
  }

  function isCjk(ch) {
    if (typeof ch !== 'string' || ch.length === 0) return false;
    return isCjkCodePoint(ch.codePointAt(0));
  }

  // Two CJK characters join with no separator; anything else joins with one space.
  function needsJoinSpace(prevChar, nextChar) {
    return !(isCjk(prevChar) && isCjk(nextChar));
  }

  // Wide for the cell model: the CJK ranges above plus Hangul (mirrors the renderer's width authority).
  function isWideCodePoint(cp) {
    return isCjkCodePoint(cp) || isHangulCodePoint(cp);
  }

  function cellWidthOf(ch) {
    return isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
  }

  // ---------------------------------------------------------------------------------------------
  // CopyRow plumbing
  // ---------------------------------------------------------------------------------------------

  function isBlankCell(cell) {
    return !!cell && cell.width === 1 && cell.ch === ' ';
  }

  function rowFromString(line) {
    const s = String(line == null ? '' : line);
    const cells = [];
    for (const ch of s) {
      if (cellWidthOf(ch) === 2) {
        cells.push({ ch, width: 2 });
        cells.push({ ch: '', width: 0 });
      } else {
        cells.push({ ch, width: 1 });
      }
    }
    return { cells, lastCol: lastNonBlankIndex(cells) };
  }

  // Builds CopyRows from plain strings (tests + fixtures): wide glyphs get width 2 in the same
  // CJK/fullwidth ranges `isCjk` uses, plus Hangul.
  function rowsFromStrings(lines) {
    const list = Array.isArray(lines) ? lines : [];
    return list.map((line) => rowFromString(line));
  }

  function lastNonBlankIndex(cells) {
    for (let i = cells.length - 1; i >= 0; i--) {
      if (!isBlankCell(cells[i])) return i;
    }
    return -1;
  }

  function cellsToText(cells) {
    let out = '';
    for (const cell of cells) {
      if (!cell) continue;
      if (cell.width === 0) continue; // trailing half of a wide glyph carries no character
      out += cell.ch == null ? '' : cell.ch;
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // Strip table
  // ---------------------------------------------------------------------------------------------

  function leadingSpaces(text) {
    const m = /^ */.exec(text);
    return m ? m[0].length : 0;
  }

  function trimTrailingSpaces(text) {
    return text.replace(/ +$/, '');
  }

  function stripBullet(text) {
    const first = text.codePointAt(0);
    if (first === undefined) return text;
    const bullet = String.fromCodePoint(first);
    if (!MESSAGE_BULLETS.includes(bullet)) return text;
    const rest = text.slice(bullet.length);
    return rest.startsWith(' ') ? rest.slice(1) : rest;
  }

  // The gutter a row carries at its left edge, or null. A bare bar (`▎`, `│`, ...) counts; the bar
  // must be followed by a space (or nothing) so a word starting with `|` is not mistaken for one.
  function gutterOf(text) {
    if (!text) return null;
    const first = String.fromCodePoint(text.codePointAt(0));
    if (!GUTTER_BARS.includes(first)) return null;
    const rest = text.slice(first.length);
    return rest.length === 0 || rest.startsWith(' ') ? first : null;
  }

  function stripGutter(text) {
    const first = String.fromCodePoint(text.codePointAt(0));
    const rest = text.slice(first.length);
    return rest.startsWith(' ') ? rest.slice(1) : rest;
  }

  // Rows are normalized in passes: (1) drop the message bullet, (2) remove the block's common left
  // indent, (3) strip a gutter shared by every row of a run, then (2)/(3) again. The repeat matters:
  // a re-drawn blockquote is `│ ` + the markdown nesting indent, so the gutter strip exposes an
  // indent the first pass could not see.
  function normalizeRows(entries) {
    const firstNonBlank = entries.find((e) => e.text !== '');
    if (firstNonBlank) {
      const stripped = stripBullet(firstNonBlank.text);
      // Only a real bullet counts: after it is gone the row sits at col 0, which must NOT drag the
      // block's common indent down to 0 and leave the Ink indent on every continuation row.
      if (stripped !== firstNonBlank.text) firstNonBlank.bullet = true;
      firstNonBlank.text = stripped;
    }

    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      // (2) common left indent over the block's non-blank rows (the message-bullet row excepted --
      // its col-0 start is the bullet's, not the content's)
      let minIndent = Infinity;
      for (const e of entries) {
        if (e.text === '' || e.bullet) continue;
        minIndent = Math.min(minIndent, leadingSpaces(e.text));
      }
      if (Number.isFinite(minIndent) && minIndent > 0) {
        for (const e of entries) e.text = e.text.slice(Math.min(minIndent, leadingSpaces(e.text)));
        changed = true;
      }
      // (3) a gutter shared by every row of a maximal run of non-blank rows
      let start = 0;
      while (start < entries.length) {
        if (entries[start].text === '') { start++; continue; }
        let end = start;
        while (end + 1 < entries.length && entries[end + 1].text !== '') end++;
        const bar = gutterOf(entries[start].text);
        if (bar) {
          let shared = true;
          for (let i = start; i <= end; i++) {
            if (gutterOf(entries[i].text) !== bar) { shared = false; break; }
          }
          if (shared) {
            for (let i = start; i <= end; i++) entries[i].text = stripGutter(entries[i].text);
            changed = true;
          }
        }
        start = end + 1;
      }
      if (!changed) break;
    }
    return entries;
  }

  // ---------------------------------------------------------------------------------------------
  // Wrap test
  // ---------------------------------------------------------------------------------------------

  function widthOfString(text) {
    let w = 0;
    for (const ch of text) w += cellWidthOf(ch);
    return w;
  }

  // "a run of non-space cells, or one wide cell" -- the first run of non-space characters.
  // Unanchored: a continuation row arrives with its Ink indent still on it, and that indent is
  // dropped (not counted as part of the token) when the row is joined onto the previous one.
  function firstTokenWidth(text) {
    const m = /\S+/.exec(text);
    return m ? widthOfString(m[0]) : 0;
  }

  function firstNonSpaceChar(text) {
    const m = /\S/.exec(text);
    return m ? m[0] : '';
  }

  function lastNonSpaceChar(text) {
    const t = trimTrailingSpaces(text);
    if (!t) return '';
    const cps = Array.from(t);
    return cps[cps.length - 1];
  }

  // The block test looks at the row's CONTENT: the TUI may have left its indent on the row (an
  // ordered-list item under a bullet row keeps 2 spaces), so the marker test is not `^`-anchored to
  // the raw row. A pipe-table row must both open and close with `|` (`PIPE_TABLE_RE`); a lone
  // leading pipe is a shell continuation and stays a join candidate.
  function startsNewBlock(text) {
    const content = text.replace(/^ +/, '');
    return LIST_OR_BLOCK_RE.test(content) || PIPE_TABLE_RE.test(content.replace(/ +$/, '')) || RULE_RE.test(content);
  }

  // The list-marker half of LIST_OR_BLOCK_RE -- `\d+.`, `[a-z].`, `[ivx]+.`, `- `, `[ ]`/`[x]` -- with
  // the marker's separator allowed to be the end of the row: the TUI right-trims a marker-only row
  // (`⏺ 1.` renders as `1.`), so its separator cell is gone but still counts towards the hang.
  const LIST_MARKER_RE = /^(?:(?:\d+|[a-z]|[ivx]+)\.|\[[ x]\]|-)(?=\s|$)/;

  // A row hangs under `cur` only in the LIST shape: `cur` is a list-marker row, `next` sits exactly at
  // that marker's hanging indent (marker + its separator cell), and either `cur` is marker-only (so
  // whatever follows can only be its continuation) or the greedy-fit test already proved the wrap.
  // Deliberately list-only: "any row indented further than the row above" would join indented code,
  // JSON, YAML and every other deliberately-indented block into one line.
  function hungUnder(cur, next, greedyFit) {
    const content = cur.text.replace(/^ +/, '');
    const m = LIST_MARKER_RE.exec(content);
    if (!m) return false;
    if (leadingSpaces(next.text) !== leadingSpaces(cur.text) + widthOfString(m[0]) + 1) return false;
    return content.slice(m[0].length).replace(/^ +/, '') === '' || !!greedyFit;
  }

  function cleanRows(rows, opts) {
    const options = opts || {};
    const list = Array.isArray(rows) ? rows : [];
    const entries = list.map((row) => {
      const cells = row && Array.isArray(row.cells) ? row.cells : [];
      let end = cells.length;
      while (end > 0 && isBlankCell(cells[end - 1])) end--;
      const kept = cells.slice(0, end);
      return {
        text: trimTrailingSpaces(cellsToText(kept).split('\u00a0').join(' ')),
        lastCol: lastNonBlankIndex(kept),
      };
    });

    // `edge` defaults to the largest lastCol over the whole visible block -- the TUI's real wrap width.
    let edge = Number.isFinite(options.edge) ? options.edge : -1;
    if (!Number.isFinite(options.edge)) {
      for (const e of entries) edge = Math.max(edge, e.lastCol);
    }

    normalizeRows(entries);

    const out = [];
    let i = 0;
    while (i < entries.length) {
      let line = entries[i].text;
      let j = i;
      while (j + 1 < entries.length) {
        const cur = entries[j];
        const next = entries[j + 1];
        if (cur.text === '' || next.text === '') break; // neither blank, else a paragraph break
        if (startsNewBlock(next.text)) break; // a list item / table / rule opens its own block
        // The greedy-wrap condition: the TUI broke here only because the token did not fit -- or the
        // row is hung under this one at a list marker's hanging indent (see `hungUnder`).
        const greedyFit = cur.lastCol + 1 + firstTokenWidth(next.text) > edge;
        if (!greedyFit && !hungUnder(cur, next, greedyFit)) break;
        const sep = needsJoinSpace(lastNonSpaceChar(cur.text), firstNonSpaceChar(next.text)) ? ' ' : '';
        line += sep + next.text.replace(/^ +/, '');
        j++;
      }
      out.push(line);
      i = j + 1;
    }

    // Trim the leading/trailing blank rows a selection picks up; blank rows inside stay as-is.
    let from = 0;
    let to = out.length;
    while (from < to && out[from] === '') from++;
    while (to > from && out[to - 1] === '') to--;
    return out.slice(from, to).join('\n');
  }

  // ---------------------------------------------------------------------------------------------
  // The reply span: skeleton + source match
  // ---------------------------------------------------------------------------------------------

  // NFKC + lowercase, keeping only letters/digits. `map[k]` is the source index of `chars[k]`, so a
  // match's first/last skeleton positions map straight back into the reply's own text.
  function skeleton(text) {
    const src = String(text == null ? '' : text);
    let chars = '';
    const map = [];
    let i = 0;
    while (i < src.length) {
      const cp = src.codePointAt(i);
      // Normalized one code point at a time so `map` stays aligned with `chars` even when NFKC
      // changes a character's length (`ﬁ` -> `fi`); the source cursor advances by the ORIGINAL
      // code point, so a character that normalizes to nothing still moves it along.
      const norm = String.fromCodePoint(cp).normalize('NFKC').toLowerCase();
      for (const c of norm) {
        if (LETTER_OR_NUMBER_RE.test(c)) {
          chars += c;
          map.push(i);
        }
      }
      i += cp > 0xffff ? 2 : 1;
    }
    return { chars, map };
  }

  // Counts occurrences of `needle` in `hay` (overlapping), bailing after 2 -- exactly-one is all
  // `matchSource` needs, which keeps a pathological reply O(haystack).
  function occurrenceCount(hay, needle) {
    if (!needle) return 0;
    let count = 0;
    let at = hay.indexOf(needle);
    while (at !== -1) {
      count++;
      if (count > 1) return count;
      at = hay.indexOf(needle, at + 1);
    }
    return count;
  }

  function codePointLengthAt(text, index) {
    const cp = text.codePointAt(index);
    return cp !== undefined && cp > 0xffff ? 2 : 1;
  }

  // The decoration set as a lookup, and the inline markup the source may carry at a span's edge.
  const DECORATION_CHARS = new Set(MESSAGE_BULLETS.concat(GUTTER_BARS));
  const INLINE_MARKUP_RE = /[*_~`]/;

  function decorationFree(text) {
    let out = '';
    for (const ch of text) {
      if (/\s/.test(ch) || DECORATION_CHARS.has(ch)) continue;
      out += ch;
    }
    return out;
  }

  // What the owner selected AROUND the matched letters/digits: `head` is everything before the first
  // letter/digit, `tail` everything after the last, each with whitespace and the decoration
  // glyphs removed. A leading `"` or `（` or a trailing `,`/`。` is a real part of the selection and
  // says how far the source span may run past the letters -- and nothing more.
  function selectionAffixes(text) {
    const s = String(text == null ? '' : text);
    let first = -1;
    let lastEnd = -1;
    let index = 0;
    for (const ch of s) {
      if (LETTER_OR_NUMBER_RE.test(ch)) {
        if (first === -1) first = index;
        lastEnd = index + ch.length;
      }
      index += ch.length;
    }
    if (first === -1) return { head: '', tail: '' };
    return { head: decorationFree(s.slice(0, first)), tail: decorationFree(s.slice(lastEnd)) };
  }

  // Widens `end` over inline markup and over `tail` consumed from its start; whitespace/newline stops
  // it. Mirrors `extendStart`, which consumes `head` from its END while walking backwards.
  function extendEnd(text, end, tail) {
    let out = end;
    let k = 0;
    while (out < text.length) {
      const len = codePointLengthAt(text, out);
      const ch = text.slice(out, out + len);
      if (INLINE_MARKUP_RE.test(ch)) { out += len; continue; }
      if (k < tail.length && tail[k] === ch) { out += len; k++; continue; }
      break;
    }
    return out;
  }

  function extendStart(text, start, head) {
    let out = start;
    let k = head.length - 1;
    while (out > 0) {
      const len = out >= 2 && text.codePointAt(out - 2) > 0xffff ? 2 : 1;
      const ch = text.slice(out - len, out);
      if (INLINE_MARKUP_RE.test(ch)) { out -= len; continue; }
      if (k >= 0 && head[k] === ch) { out -= len; k--; continue; }
      break;
    }
    return out;
  }

  function markdownToPlain(md) {
    const lines = String(md == null ? '' : md).split(/\r\n|\r|\n/);
    const out = [];
    let inFence = false;
    for (const raw of lines) {
      if (/^\s{0,3}(?:```|~~~)/.test(raw)) { // a fence marker line is not text
        inFence = !inFence;
        continue;
      }
      let text = raw;
      if (!inFence) {
        while (/^\s*>/.test(text)) text = text.replace(/^\s*>\s?/, ''); // nested '> ' markers
        text = text.replace(/^\s{0,3}#{1,6}\s+/, ''); // heading markers are drawn bold-only
        text = text.split('**').join('').split('__').join('').split('~~').join('');
      }
      out.push(text);
    }
    return out.join('\n');
  }

  // `replies` is newest-first; the first reply whose text holds EXACTLY one occurrence of the
  // selection's skeleton wins (a reply holding it twice is ambiguous, so the search falls through to
  // the next, older reply). The span is the matched letters/digits widened over the selection's own
  // affixes and any inline markup hanging off them: `foo,` keeps its comma, `**bold**` keeps both
  // `**` pairs, and a bare `foo` in `foo, bar` stays exactly `foo`.
  function matchSource(selectionText, replies, opts) {
    const options = opts || {};
    const minChars = Number.isFinite(options.minChars) ? options.minChars : 8;
    const sel = skeleton(selectionText);
    if (sel.chars.length < minChars) return null;
    const affixes = selectionAffixes(selectionText);
    const list = Array.isArray(replies) ? replies : [];
    for (const reply of list) {
      if (!reply || typeof reply.text !== 'string') continue;
      const rep = skeleton(reply.text);
      const at = rep.chars.indexOf(sel.chars);
      if (at === -1) continue;
      if (occurrenceCount(rep.chars, sel.chars) !== 1) continue;
      const matchedStart = rep.map[at];
      const lastSourceIndex = rep.map[at + sel.chars.length - 1];
      const matchedEnd = lastSourceIndex + codePointLengthAt(reply.text, lastSourceIndex);
      return {
        key: reply.key,
        start: extendStart(reply.text, matchedStart, affixes.head),
        end: extendEnd(reply.text, matchedEnd, affixes.tail),
      };
    }
    return null;
  }

  return {
    isCjk,
    needsJoinSpace,
    cleanRows,
    skeleton,
    matchSource,
    markdownToPlain,
    rowsFromStrings,
  };
});
