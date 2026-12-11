'use strict';

// Parser-based Claude Markdown -> ANSI row emitter (transcript-history
// fidelity). Replaces lib/codex-history-terminal-renderer.js's
// regex state machine (`renderMarkdownTextBlock`/`stripMarkdownInline`) for
// the Claude renderer: that machine STRIPS bold/italic/inline-code markers
// instead of styling them, misses fences inside list items, and lets raw
// `#`/`**`/``` through in some shapes. This module walks the real CommonMark
// + GFM grammar (`marked.lexer`) instead of scanning lines with anchors, and
// turns every token into terminal rows through `wrapToCells` (the one
// width authority that agrees with the xterm.js pane this paints into).
//
// STYLING STRATEGY: a markdown span (strong/em/del/codespan) can nest inside
// another (e.g. "**bold *and italic* still bold**"). A full SGR reset (code
// 0) at the end of the INNER span would also turn off the OUTER span's
// styling for whatever text follows inside it -- wrong. Every inline span
// below opens with its own attribute code and closes with that attribute's
// specific "off" code (22 un-bolds/un-faints, 23 un-italicizes, 29 removes
// strikethrough, 39 restores the default foreground) instead of a blanket
// reset, so nested spans compose correctly. Only whole-ROW styles (headings,
// table header rows, hr) use a full reset, since nothing follows them on the
// same row.
//
// WRAPPING: SGR sequences are embedded directly into the plain text handed
// to `wrapToCells` -- that module's tokenizer already treats a `\x1b[...m`
// sequence as a zero-width atomic unit it never splits internally (see
// lib/terminal-cell-width.js `_tokenizeLine`), so a span's open/close codes
// simply ride along with whichever wrapped row their neighbouring text lands
// on. A pathological single span wider than one row still opens on the row
// it starts and closes on the row it ends -- the terminal carries the SGR
// state across the intervening rows exactly as it should, since these rows
// are painted into the pane in that same order.

const { wrapToCells, truncateToCells } = require('./terminal-cell-width');
// Tables are laid out by Claude Code
// 2.1.310's own algorithm, ported in this module's sibling -- never by the Codex allocator this
// file used to borrow (see `emitTable`).
const { layoutClaudeTable, cardLines, inkWrapLines } = require('./claude-table-layout');

const RESET = '\x1b[0m';

// --- ordered-list markers ---------------------------------------------------
// Claude Code 2.1.326 does NOT draw every ordered list as `1. 2. 3.`: it picks
// the marker from the list's DEPTH (read from the installed binary as
// `Aps(e,t)`/`On(e,{number,first,last})`, `e` = listDepth + 1, `t` the ordered
// list's `{first,last}`):
//   depth 0 (top level)                 -> digits
//   depth 1, first >= 1                 -> lower-case letters (1->a, 26->z, 27->aa)
//   depth 2, first >= 1 && last <= 3999 -> lower-case roman (1->i, 3999->mmmcmxcix)
//   anything else                       -> digits
// Depth counts LIST nesting only -- a list nested inside a list item renders at
// `listDepth + 1` whatever the parent list's kind (ordered or bulleted); a
// blockquote between the two adds no depth. Bullets (`- `) are unchanged (`Aps`
// returns `-` for a non-ordered list). The live incident: Claude drew a
// numbered list nested under a `- ` bullet as `a.`..`f.` while CTM drew
// `1.`..`6.`, so the reader's word-cut loss guard refused the seam join.
const ROMAN = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
];

function alphaMarker(number) {
  let out = '';
  let n = number;
  while (n > 0) { n--; out = String.fromCharCode(97 + (n % 26)) + out; n = Math.floor(n / 26); }
  return out;
}

function romanMarker(number) {
  let out = '';
  let n = number;
  for (const [value, glyph] of ROMAN) { while (n >= value) { out += glyph; n -= value; } }
  return out;
}

// The marker text WITHOUT the trailing `. ` (mirrors the binary's `On`): caller
// appends `. `. `first`/`last` are the FIRST and LAST numbers of the whole list
// (`Cps`: `start === '' ? 1 : start`, then `first + items.length - 1`), which is
// what gates the letter/roman forms.
function claudeListMarker(listDepth, number, first, last) {
  if (listDepth === 1) return first >= 1 ? alphaMarker(number) : String(number);
  if (listDepth === 2) return (first >= 1 && last <= 3999) ? romanMarker(number) : String(number);
  return String(number);
}

function _sgrOpen(codes) {
  const list = (Array.isArray(codes) ? codes : [codes]).filter((c) => c !== undefined && c !== null && c !== '');
  return list.length ? `\x1b[${list.join(';')}m` : '';
}

// Whole-row style: open + text + full reset. Safe only when nothing styled
// follows on the same row (headings, hr, table header rows).
function styleRow(text, codes) {
  if (!text) return text;
  const open = _sgrOpen(codes);
  return open ? `${open}${text}${RESET}` : text;
}

// Nested-safe inline span: open + text + the attribute's own off code (never
// a blanket reset -- see module header).
function styleSpan(text, openCodes, offCodes) {
  if (!text) return text;
  const open = _sgrOpen(openCodes);
  if (!open) return text;
  return `${open}${text}${_sgrOpen(offCodes)}`;
}

// A styled+truncated row can end mid-span (the close code never reached
// before the ellipsis) -- defensive full reset so a truncated table/tool row
// never bleeds its style into whatever renders after it.
function closeRow(text) {
  return text.includes('\x1b[') ? `${text}${RESET}` : text;
}

// --- inline ---------------------------------------------------------------

// Plain-text projection of an inline token stream -- used for link/image
// labels, which print their own text but are never themselves re-styled.
function inlineText(tokens) {
  return (tokens || []).map((t) => {
    if (t.type === 'text' || t.type === 'escape') return t.text;
    if (t.tokens) return inlineText(t.tokens);
    return t.text != null ? t.text : (t.raw || '');
  }).join('');
}

// --- link / image text -----------------------------------------
//
// A Markdown link renders exactly as Claude Code renders it. Read from the installed CLI
// binary (`@anthropic-ai/claude-code`'s `bin/claude.exe`, Bun-bundled) -- Claude Code
// 2.1.332 -- the same read-the-binary method used for the table layout.
//
// That binary's own terminal renderer `Tn()` (case "link"), verbatim (minified):
//   case"link":{let c=e.title?` ("${e.title}")`:"";
//     if(/^mailto:/i.test(e.href)){let A=e.href.replace(/^mailto:/i,""),q=V(e);
//       return(e.text&&e.text!==H(A)?`${e.text}${de(A,q)}`:$e(A,q))+c}
//     let g=y?je(e.href):null, ... F=sT(p,M,{...}); ...
//     return v+(S?lSa(F):F)+c}
// Its helpers: `$e(url,pre)=pre+H(url)` (the url ALONE), `de(url,pre,n)=pre+" ("+H(url)+n+")"`
// (the label/url form), `H` strips only zero-width code points, and the hyperlink writer
// `sT(url,label)` prints the url alone when `cci(url,label)` holds:
//   function cci(e,r){return r===e||r==='http://'+e||r==='https://'+e}
// and `label (url)` otherwise; any `title` is appended as ` ("title")`. The observed defect:
// CTM drew a bare e-mail autolink `addr` as `addr (mailto:addr)`, so the
// row's words were never on the live screen and the seam proof refused every twin.
function claudeLinkText(label, href, title) {
  const suffix = title ? ` ("${title}")` : '';
  if (/^mailto:/i.test(href)) {
    const address = href.replace(/^mailto:/i, '');
    return (label && label !== address ? `${label} (${address})` : address) + suffix;
  }
  const sameAsUrl = label === href || label === `http://${href}` || label === `https://${href}`;
  return (sameAsUrl ? href : `${label} (${href})`) + suffix;
}

// Claude Code 2.1.332 `Tn()` case "image": no alt text and no title -> the url alone
// (`$e(e.href,V(e))`); otherwise `${text} (${href}${title?` "${title}"`:''})`, and the empty-alt
// form drops the leading space (`g.replace(" (","(")`).
function claudeImageText(text, href, title) {
  const alt = text == null ? '' : text;
  const suffix = title ? ` "${title}"` : '';
  if (!alt && !title) return href;
  return alt ? `${alt} (${href}${suffix})` : `(${href}${suffix})`;
}

function emitInline(tokens, style) {
  let out = '';
  for (const t of (tokens || [])) {
    switch (t.type) {
      case 'text': case 'escape': out += t.text; break;
      case 'strong': out += styleSpan(emitInline(t.tokens, style), style.bold, style.boldOff); break;
      case 'em': out += styleSpan(emitInline(t.tokens, style), style.italic, style.italicOff); break;
      case 'del': out += styleSpan(emitInline(t.tokens, style), style.del, style.delOff); break;
      case 'codespan': out += styleSpan(t.text, style.code, style.codeOff); break;
      case 'link': out += claudeLinkText(inlineText(t.tokens), t.href, t.title); break;
      case 'image': out += claudeImageText(t.text, t.href, t.title); break;
      case 'html': out += t.text; break;
      case 'br': out += ' '; break;
      // checkbox is consumed by the list-item emitter before inline tokens reach here.
      case 'checkbox': break;
      default: out += t.text != null ? t.text : (t.raw || '');
    }
  }
  return out;
}

// --- blocks -----------------------------------------------------------------

function emitHeading(token, cols, indent, style) {
  const plain = inlineText(token.tokens);
  const codes = token.depth <= 2 ? style.bold : [...style.bold, ...style.dim];
  const text = styleRow(plain, codes);
  return wrapToCells(text, cols, { indent, hangingIndent: indent });
}

function emitParagraph(token, cols, indent, style) {
  const text = emitInline(token.tokens, style);
  return wrapToCells(text, cols, { indent, hangingIndent: indent });
}

function emitCode(token, cols, indent, style) {
  const lines = String(token.text || '').split('\n');
  const width = Math.max(1, cols - indent);
  return lines.map((line) => ' '.repeat(indent) + closeRow(styleRow(truncateToCells(line, width), style.code)));
}

// Tables: the layout is Claude Code 2.1.310's OWN (the algorithm read from the installed
// binary). The port lives in lib/claude-table-layout.js; it
// decides the form (bordered box or stacked key-value cards), the column widths and every line
// break. The port was verified byte-for-byte against the golden fixtures
// under tests/golden/claude-transcript/synthetic-tables/. This function only renders the cells and
// prefixes the indent -- no local table policy, because any "nicer" table is content the live
// screen never had and the seam proof then refuses the join.
function emitTable(token, cols, indent, style) {
  // Cells are rendered through emitInline, so a link prints `label (href)` exactly like Claude's
  // own `T()`; the port measures widths on that SGR-stripped rendering (never on
  // inlineText, which drops the href and so under-measures every linked cell).
  const header = (token.header || []).map((cell) => emitInline(cell.tokens, style));
  const rows = (token.rows || []).map((row) => row.map((cell) => emitInline(cell.tokens, style)));
  const layout = layoutClaudeTable({ header, rows, align: token.align }, cols);
  // `cols` is the TERMINAL width; `indent` is a prefix on every row and is never subtracted
  // from it. A bordered table is already inside `cols - 4`; the cards are re-wrapped a second
  // time by Ink's box at `cols - indent`, which is what turns a 170-cell card line into the
  // three wrapped rows of the `tasks-steps-171` fixture.
  const lines = layout.kind === 'bordered'
    ? layout.lines
    : inkWrapLines(cardLines(layout, cols, style), cols - indent);
  const pad = ' '.repeat(indent);
  return lines.map((line) => pad + closeRow(line));
}

// The `│ ` prefix is drawn at each row's own column (unchanged); only
// the inner blocks' column is threaded through, so a blockquote inside a list
// item follows that item's content column like any other later block. A
// blockquote is not a list, so `listDepth` passes through unchanged.
function emitBlockquote(token, cols, indent, listDepth, style) {
  const inner = emitBlockTokensAt(token.tokens, cols - 2, indent, style, false, listDepth);
  return inner.map((row) => styleRow('│ ', style.dim) + row);
}

function emitHr(cols, style) {
  return [styleRow('─'.repeat(Math.max(8, cols)), style.dim)];
}

// An item's tokens are a SEQUENCE of blocks: either `[{type:'text', ...}]` in
// a tight list or block-level tokens (`paragraph`/`list`/`code`/...) in a
// loose one -- a task item's checkbox rides as a paragraph's first inline
// token in the loose shape (and as its own `checkbox` item token in the tight
// one), so it is dropped here rather than printed through emitInline (task items keep
// `[ ]`/`[x]`, not a stray glyph).
//
// Every
// token is rendered IN SOURCE ORDER. The first non-`space`/`checkbox` token,
// when it is `text` or `paragraph`, rides the marker line; every later token
// renders after it at the item's CONTENT column `indent + bullet.length`
// through `emitBlockTokensAt`, which keeps `emitBlockTokens`' blank
// rule. Nothing is dropped and nothing overwrites anything: the older
// shape kept ONE inline run per item, so a lead paragraph followed by a
// nested list and a tail paragraph rendered only the tail -- on the marker
// line, where the lead belonged -- and nested blocks were indented by depth
// (`2 + 2 * (depth + 1)`), which is Claude's content column only under a `- `
// marker (under `1. ` Claude indents one column further right).
function emitListItem(item, cols, indent, marker, listDepth, style) {
  const rows = [];
  const check = item.task ? (item.checked ? '[x] ' : '[ ] ') : '';
  const bullet = marker + check;
  const tokens = item.tokens || [];
  // `space` draws nothing and `checkbox` is consumed by `bullet` above, so
  // neither can be the lead block; the scan stops at the first token that is
  // anything else.
  let lead = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'space' || tokens[i].type === 'checkbox') continue;
    if (tokens[i].type === 'text' || tokens[i].type === 'paragraph') lead = i;
    break;
  }
  const markerTokens = lead >= 0
    ? (tokens[lead].tokens || []).filter((tt) => tt.type !== 'checkbox')
    : [];
  // An item whose first block is neither text nor paragraph keeps the older
  // shape: an empty marker row, then every block at the content column.
  const rest = lead >= 0 ? tokens.slice(lead + 1) : tokens;
  const text = bullet + emitInline(markerTokens, style);
  rows.push(...wrapToCells(text, cols, { indent, hangingIndent: indent + bullet.length }));
  // `true`: the marker row above is content, so a `space` run here is an
  // interior blank, never a leading one.
  // The content column is the MARKER's width -- a task checkbox is item content (CommonMark/GFM), so a
  // task item's later blocks stay at the column they had before (4 under `- `); Claude's layout for that shape
  // is unmeasured, so it does not move. The item's nested blocks are one LIST deeper
  // (`listDepth + 1`): `Aps` counts list nesting, so a list inside this item draws its own depth's marker.
  rows.push(...emitBlockTokensAt(rest, cols, indent + marker.length, style, true, listDepth + 1));
  return rows;
}

// `indent` is the marker column of this list's items (top level: 2); `listDepth`
// is THIS list's own nesting depth (top level: 0) -- the ordered marker comes
// from it (`claudeListMarker`). `first`/`last` are `Cps`'s numbers for the whole
// list: `start` is `""` for a bullet list and a number otherwise, and a genuine
// `0.` start must stay 0 (it fails the `first >= 1` gate and so draws digits).
function emitList(token, cols, indent, listDepth, style) {
  const rows = [];
  const ordered = !!token.ordered;
  const first = ordered ? (token.start === '' || token.start == null ? 1 : Number(token.start)) : null;
  const items = token.items || [];
  const last = ordered ? first + items.length - 1 : null;
  items.forEach((item, idx) => {
    const marker = ordered ? `${claudeListMarker(listDepth, first + idx, first, last)}. ` : '- ';
    rows.push(...emitListItem(item, cols, indent, marker, listDepth, style));
  });
  return rows;
}

function emitBlock(token, cols, indent, listDepth, style) {
  switch (token.type) {
    case 'heading': return emitHeading(token, cols, indent, style);
    case 'paragraph': return emitParagraph(token, cols, indent, style);
    case 'list': return emitList(token, cols, indent, listDepth, style);
    case 'code': return emitCode(token, cols, indent, style);
    case 'table': return emitTable(token, cols, indent, style);
    case 'blockquote': return emitBlockquote(token, cols, indent, listDepth, style);
    case 'hr': return emitHr(cols, style);
    // A later `text` token renders like a paragraph -- its inline
    // `tokens` when it has them, else its plain `text`. Only tight list items
    // reach this (a loose item's `text` tokens are re-typed to `paragraph` by
    // the lexer), and an empty one draws nothing rather than an invented row.
    case 'text': return emitTextBlock(token, cols, indent, style);
    case 'space': return null; // signals "blank"/no-op to the caller's collapse logic
    default: return []; // unknown token kind: degrade to zero rows (never invented decoration)
  }
}

// The non-marker rendering of a `text` token: same shape as a paragraph.
function emitTextBlock(token, cols, indent, style) {
  const tokens = Array.isArray(token.tokens) ? token.tokens : [];
  const text = tokens.length ? emitInline(tokens, style) : String(token.text == null ? '' : token.text);
  if (!text) return [];
  return wrapToCells(text, cols, { indent, hangingIndent: indent });
}

// Shared by the top-level entry and blockquote: renders a token array at the
// depth-derived column `2 + 2 * depth` with exactly one blank row between
// blocks (never leading/trailing), collapsing consecutive `space` tokens into
// that one blank. Top level is `listDepth` 0.
function emitBlockTokens(tokens, cols, depth, style) {
  return emitBlockTokensAt(tokens, cols, 2 + 2 * depth, style, false, 0);
}

// The column-explicit form of the same walk, for callers that
// already know their column -- a list item's blocks sit at the item's CONTENT
// column (`indent + bullet.length`: 5 under `1. `, 4 under `- `), which no
// depth can express once an ordered marker is 3 cells wide.
//
// `afterContent` tells the blank rule that rows are already on the page when
// this run starts (a list item's marker line): a `space` run after it is NOT
// leading, so it draws its blank exactly as it would between two blocks.
//
// `listDepth` is the nesting depth a `list` token reached through here renders
// at: the caller (a list item) has already added its own level, so a `list`
// token found here is exactly that depth. Non-list blocks pass it through.
function emitBlockTokensAt(tokens, cols, indent, style, afterContent, listDepth) {
  const rows = [];
  let pendingBlank = false;
  let any = !!afterContent;
  for (const token of (tokens || [])) {
    if (token.type === 'space') { if (any) pendingBlank = true; continue; }
    const blockRows = emitBlock(token, cols, indent, listDepth || 0, style);
    if (!blockRows || !blockRows.length) continue;
    if (pendingBlank) { rows.push(''); pendingBlank = false; }
    rows.push(...blockRows);
    any = true;
  }
  return rows;
}

// `text` is one assistant text block's raw Markdown. `opts.markdown` is the
// injected `marked` module (its `.lexer` only -- never `.parse`).
// Returns plain (unwrapped-object) rows; the "● "/"  "
// bullet-vs-continuation-indent overlay ("● " on the first row of the
// FIRST block of an assistant message) is applied by the caller once, across
// however many text blocks that message has -- this function just renders
// ONE block's tokens at the standard indent-2 baseline.
function emitMarkdownRows(text, cols, opts) {
  const markdown = opts.markdown;
  const style = opts.style;
  const tokens = markdown.lexer(String(text == null ? '' : text), { gfm: true, breaks: false });
  return emitBlockTokens(tokens, cols, 0, style);
}

module.exports = { emitMarkdownRows, styleRow, styleSpan, closeRow, claudeListMarker };
