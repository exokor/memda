'use strict';
const S = require('../state');
// (parity with the Claude Term tab): the ONE origin predicate
// (public/js/core/message-origin.js) -- the same module
// lib/claude-transcript-terminal-renderer.js asks, so a CTM delivery or a native peer relay is a
// session message on BOTH tabs and never the owner's prompt.
const { messageOrigin } = require('../../../public/js/core/message-origin');
// The ONE fragment unwrap the store classifier itself reads
// (packages/shared/conversation-provenance.js#codexNoticeBody) -- never a second copy of the two literals.
const { codexNoticeBody } = require('@memda/shared/conversation-provenance');
const RESET = '\x1b[0m';



function sgr(codes) {
  const list = (Array.isArray(codes) ? codes : [codes]).filter((c) => c !== undefined && c !== null && c !== '');
  if (!list.length) return '';
  return `\x1b[${list.join(';')}m`;
}

// Apply a style to a single already-width-fitted line. SGR sequences are
// zero-width, so styling never affects wrap math (we wrap first, style second).
function stylize(text, codes) {
  const open = sgr(codes);
  if (!open) return text;
  return `${open}${text}${RESET}`;
}

// --- Cell width (wide-char aware) ------------------------------------------
// Minimal East-Asian-Width: CJK / fullwidth / wide ranges count as 2 cells,
// zero-width combining marks as 0, everything else 1. Deterministic and
// locale-independent (Intl is not used).
function charWidth(cp) {
  if (cp === 0) return 0;
  // Combining marks / zero-width
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0xfeff
  ) return 0;
  // Wide / fullwidth ranges (covers the common CJK + emoji-ish blocks)
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function strWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += charWidth(ch.codePointAt(0));
  return w;
}

// Width-aware wrap to `cols`, honoring a left indent and an optional deeper
// hanging indent for continuation lines. Returns plain (un-styled) lines.
// Whitespace-PRESERVING: a line that fits keeps its internal spacing verbatim
// (so tool output / aligned text is not mangled); only when a line must break
// do we prefer a space boundary and trim the broken-at whitespace. Tabs expand
// to 4 spaces (ratatui renders no literal tabs).
function wrapToWidth(text, cols, opts = {}) {
  const indent = Math.max(0, opts.indent || 0);
  const hang = Math.max(0, opts.hangingIndent != null ? opts.hangingIndent : indent);
  const width = Math.max(1, cols);
  const out = [];
  const rawLines = String(text == null ? '' : text).replace(/\t/g, '    ').split('\n');
  for (const raw of rawLines) {
    const line = raw.replace(/\r$/, '');
    if (line === '') { out.push(''); continue; }
    let rest = Array.from(line);
    let first = true;
    while (rest.length) {
      const lead = first ? indent : hang;
      const avail = Math.max(1, width - lead);
      let takeW = 0;
      let i = 0;
      let lastSpace = -1; // char index just AFTER the last space within the take
      for (; i < rest.length; i++) {
        const cw = charWidth(rest[i].codePointAt(0));
        if (takeW + cw > avail) break;
        takeW += cw;
        if (rest[i] === ' ' || (opts.breakAfter && opts.breakAfter(rest, i))) lastSpace = i + 1;
      }
      if (opts.exactFit && rest[i] === ' ') lastSpace = i + 1; // the take fills the row and a space follows: break here
      if (i >= rest.length) {
        out.push(' '.repeat(lead) + rest.join(''));
        rest = [];
      } else if (lastSpace > 0) {
        out.push(' '.repeat(lead) + rest.slice(0, lastSpace).join('').replace(/\s+$/, ''));
        rest = rest.slice(lastSpace);
        while (rest.length && rest[0] === ' ') rest.shift();
      } else {
        // an unbreakable run wider than the line: hard-break at the cell limit
        out.push(' '.repeat(lead) + rest.slice(0, Math.max(1, i)).join(''));
        rest = rest.slice(Math.max(1, i));
      }
      first = false;
    }
  }
  return out;
}

function truncateToWidth(text, maxWidth) {
  const value = String(text == null ? '' : text);
  const width = Math.max(1, Math.floor(Number(maxWidth) || 1));
  if (strWidth(value) <= width) return value;
  const ellipsis = '…';
  const bodyWidth = Math.max(0, width - strWidth(ellipsis));
  let used = 0;
  let out = '';
  for (const ch of value) {
    const cellWidth = charWidth(ch.codePointAt(0));
    if (used + cellWidth > bodyWidth) break;
    out += ch;
    used += cellWidth;
  }
  return out + ellipsis;
}

// --- Small pure helpers ported from public/js/message-renderer.js -----------
// (Intentionally duplicated, not imported: message-renderer.js is a browser
// module bound to the DOM and the MR global. These are tiny and pure.)

function fmtTokens(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (value >= 1000) return Math.round(value / 1000) + 'k';
  return String(value);
}

// Strip the "[Marker]" first line that capture factories prepend to text
// fallbacks (e.g. "[Reasoning]\n...", "[Patch] a.js\n...", "[Tool result: Bash]").
function textAfterMarkerLine(text) {
  const s = String(text == null ? '' : text);
  if (!/^\[[^\]]*\]/.test(s)) return s;
  const nl = s.indexOf('\n');
  return nl === -1 ? '' : s.slice(nl + 1);
}

function prettifyToolName(name) {
  const raw = String(name || '').trim();
  const mcp = raw.match(/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/);
  if (mcp) return mcp[1] + ': ' + mcp[2];
  return raw || 'tool';
}

function toolResultStatusLabel(meta) {
  if (!meta) return '';
  const exitCode = Number(meta.exitCode);
  const isError = meta.isError === true || (Number.isFinite(exitCode) && exitCode !== 0);
  const parts = [];
  if (Number.isFinite(exitCode) && exitCode !== 0) parts.push('exit ' + exitCode);
  else if (isError) parts.push('error');
  const durationMs = Number(meta.durationMs);
  if (Number.isFinite(durationMs) && durationMs > 0) {
    parts.push(durationMs >= 1000 ? (durationMs / 1000).toFixed(1) + 's' : durationMs + 'ms');
  }
  return parts.join(' · ');
}

// "*** Begin Patch" grammar -> [{path, op, movedTo, hunks:[{header, lines:[{type,text}]}]}]
// Ported from MR.parseApplyPatchText so diffs render natively in the terminal.
function parseApplyPatchText(text) {
  const raw = String(text || '');
  const start = raw.indexOf('*** Begin Patch');
  if (start === -1) return [];
  const lines = raw.slice(start).split('\n');
  const files = [];
  let file = null;
  let hunk = null;
  const openHunk = (header) => {
    if (!file) return;
    hunk = { header: header || '', lines: [] };
    file.hunks.push(hunk);
  };
  for (const line of lines) {
    const fileStart = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/);
    if (fileStart) {
      file = { path: fileStart[2].trim(), op: fileStart[1].toLowerCase(), movedTo: '', hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const moveTo = line.match(/^\*\*\* Move to: (.+)$/);
    if (moveTo) { file.movedTo = moveTo[1].trim(); continue; }
    if (/^\*\*\* End Patch/.test(line) || /^\*\*\* Begin Patch/.test(line)) { file = null; hunk = null; continue; }
    if (/^@@/.test(line)) { openHunk(line.replace(/^@@\s?/, '').trim()); continue; }
    const first = line[0];
    if (first === '+' || first === '-' || first === ' ') {
      if (!hunk) openHunk('');
      hunk.lines.push({ type: first === '+' ? 'add' : (first === '-' ? 'del' : 'ctx'), text: line.slice(1) });
    }
  }
  return files.filter((f) => f.hunks.length || f.op === 'delete');
}

// Claude-style structuredPatch hunks -> the same {path, hunks} shape.
function normalizeStructuredPatch(meta) {
  const hunksIn = meta && Array.isArray(meta.structuredPatch) ? meta.structuredPatch : [];
  if (!hunksIn.length) return [];
  const hunks = hunksIn.map((h) => ({
    header: `-${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines}`,
    lines: (Array.isArray(h.lines) ? h.lines : []).map((l) => {
      const s = String(l);
      const first = s[0];
      return {
        type: first === '+' ? 'add' : (first === '-' ? 'del' : 'ctx'),
        text: first === '+' || first === '-' || first === ' ' ? s.slice(1) : s,
      };
    }),
  }));
  return [{ path: String(meta.filePath || ''), op: 'update', movedTo: '', hunks }];
}

// `blankBefore` / `blankAfter`: how many blank rows separate a block from its neighbours. `true` is 1.
function blankRows(value) {
  if (value === true) return 1;
  return Number.isInteger(value) && value > 0 ? value : 0;
}

// `shape` 'owned' selects the table of the cells above whatever the CLI version; anything else is the classic table.
function pickStyleTable(cliVersion, shape = 'classic') {
  if (shape === 'owned') return { table: S.STYLE_TABLES.owned, known: true };
  const v = String(cliVersion || '').trim();
  // No version info (e.g. a live session that hasn't surfaced cli_version) → trust
  // the default table, which IS tuned for current Codex. Don't flag fellBack: we
  // have no reason to distrust the styling, only the absence of a version string.
  if (!v) return { table: S.STYLE_TABLES.default, known: true };
  const m = v.match(/^(\d+)\.(\d+)/);
  const key = m ? `${m[1]}.${m[2]}` : '';
  if (key && S.STYLE_TABLES[key]) return { table: S.STYLE_TABLES[key], known: true };
  // A concrete version we explicitly target uses the default; an out-of-range
  // version still renders (default) but is flagged so callers can be cautious.
  const known = /^0\.13\d?$/.test(key);
  return { table: S.STYLE_TABLES.default, known };
}

// --- Per-kind renderers -----------------------------------------------------
// Each returns an array of fully-styled physical lines (already <= cols cells).

function renderTextBlock(text, cols, style) {
  const prefix = style.prefix || '';
  const prefixW = strWidth(prefix);
  const wrapped = wrapToWidth(text, cols, { indent: prefixW, hangingIndent: style.hang != null ? style.hang : prefixW, breakAfter: style.breakAfter });
  return wrapped.map((line, idx) => {
    if (idx === 0 && prefix) {
      const body = line.slice(prefixW); // strip the indent placeholder the wrapper added
      return stylize(prefix, style.prefixSgr) + stylize(body, style.bodySgr);
    }
    return stylize(line, style.bodySgr);
  });
}

// `ctx` is the render opts: `ctx.cwd` is the rollout session cwd the local-link rule shortens under.
function stripMarkdownInline(text, ctx) {
  let s = String(text == null ? '' : text);
  // Terminal projection: keep the information, remove Markdown control syntax. A local path-like
  // destination draws Codex's display target (`local_links.rs`): `label (target)`, or `target` alone
  // when the label is blank; every other destination keeps its URL.
  const dest = (url) => (S.isLocalPathLikeLink(url) ? (S.renderLocalLinkTarget(url, ctx && ctx.cwd) || url) : url);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) => `${String(alt || 'image').trim() || 'image'} (${dest(url)})`);
  s = s.replace(/\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label, url) => (String(label).trim() ? `${label} (${dest(url)})` : dest(url)));
  s = s.replace(/<((?:https?:|file:)[^>\s]+)>/g, '$1');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/\*\*\*([^*\n][\s\S]*?[^*\n])\*\*\*/g, '$1');
  s = s.replace(/___([^_\n][\s\S]*?[^_\n])___/g, '$1');
  s = s.replace(/\*\*([^*\n][\s\S]*?[^*\n])\*\*/g, '$1');
  s = s.replace(/__([^_\n][\s\S]*?[^_\n])__/g, '$1');
  s = s.replace(/~~([^~\n][\s\S]*?[^~\n])~~/g, '$1');
  s = s.replace(/(^|[^\w])\*([^*\n]+)\*(?=$|[^\w])/g, '$1$2');
  s = s.replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, '$1$2');
  return s;
}

function isMarkdownTableSeparator(line) {
  const s = String(line || '').trim();
  if (!s.includes('|')) return false;
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(s);
}

function formatMarkdownTableRow(line, ctx) {
  const raw = String(line || '').trim();
  const inner = raw.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split('|').map((cell) => stripMarkdownInline(cell.trim(), ctx)).join('  |  ');
}

function renderMarkdownTextBlock(text, cols, style, ctx) {
  const prefix = style.prefix || '';
  const prefixW = strWidth(prefix);
  const baseBodySgr = style.bodySgr || [];
  const out = [];
  let prefixPending = !!prefix;
  let inFence = false;

  const emitWrapped = (logical, codes, opts = {}) => {
    const value = String(logical == null ? '' : logical);
    if (!value) { out.push(''); return; }
    const extraIndent = Math.max(0, opts.indent || 0);
    const extraHang = Math.max(0, opts.hang != null ? opts.hang : extraIndent);
    const wrapped = wrapToWidth(value, cols, { indent: prefixW + extraIndent, hangingIndent: prefixW + extraHang, exactFit: style.exactFit === true, breakAfter: style.breakAfter });
    for (const line of wrapped) {
      if (prefixPending) {
        out.push(stylize(prefix, style.prefixSgr) + stylize(line.slice(prefixW), codes));
        prefixPending = false;
      } else {
        out.push(stylize(line, codes));
      }
    }
  };

  const rawLines = String(text == null ? '' : text).replace(/\t/g, '    ').split('\n');
  const lists = S.createListTracker();
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const line = rawLines[lineIndex].replace(/\r$/, '');
    // Fed for EVERY line (a blank line does not close the container stack, and a non-list line can
    // be a continuation paragraph of the innermost item); fenced content is verbatim, never a list.
    const item = inFence ? null : lists.consume(line);
    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      emitWrapped(line, [S.SGR.fgGray], { indent: 2, hang: 2 });
      continue;
    }
    if (item && item.marker) {
      // The marker already carries its own column, so indent 0 and the absolute hang; the
      // message prefix (`• ` on the first row, `  ` after) is still applied by emitWrapped.
      emitWrapped(item.marker + stripMarkdownInline(item.text, ctx), baseBodySgr, { indent: item.indent, hang: item.hang });
      continue;
    }
    if (!line.trim()) {
      out.push('');
      continue;
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      emitWrapped(stripMarkdownInline(heading[1], ctx), [S.SGR.bold]);
      continue;
    }
    const quote = line.match(/^\s{0,3}>\s?(.*)$/);
    if (quote) {
      emitWrapped('| ' + stripMarkdownInline(quote[1], ctx), [S.SGR.dim], { hang: 2 });
      continue;
    }
    const tbl = S.takeMarkdownTable(rawLines, lineIndex, { width: cols - prefixW, indent: prefixW, lead: prefixPending ? stylize(prefix, style.prefixSgr) : null, strWidth, stylize, isSeparator: isMarkdownTableSeparator, strip: (cell) => stripMarkdownInline(cell, ctx), codes: { bold: [S.SGR.bold], dim: [S.SGR.dim], body: baseBodySgr } });
    if (tbl) { lineIndex = tbl.nextIndex - 1; out.push(...tbl.rows); prefixPending = false; continue; }
    if (isMarkdownTableSeparator(line)) continue;
    const tableRow = S.isTableRowLine(line);
    if (tableRow) {
      emitWrapped(formatMarkdownTableRow(line, ctx), baseBodySgr, { hang: 4 });
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      emitWrapped('─'.repeat(Math.max(8, Math.min(40, cols - prefixW))), [S.SGR.dim]);
      continue;
    }
    emitWrapped(stripMarkdownInline(item ? item.text : line, ctx), baseBodySgr, item ? { indent: item.indent, hang: item.hang } : {}); // a list item's continuation paragraph hangs at its level
  }

  return out;
}

function renderHeaderBlock(header, body, cols, style) {
  const out = [];
  if (header) out.push(stylize(header, style.headerSgr));
  const wrapped = wrapToWidth(body, cols, { indent: style.indent || 0, hangingIndent: style.hang != null ? style.hang : (style.indent || 0) });
  for (const line of wrapped) out.push(stylize(line, style.bodySgr));
  return out;
}

function renderRule(label, cols, ch, labelSgr) {
  const width = Math.max(8, cols);
  if (!label) return [stylize((ch || '─').repeat(width), labelSgr)];
  const text = ` ${label} `;
  const textW = strWidth(text);
  if (textW >= width) return [stylize(label, labelSgr)];
  const side = Math.floor((width - textW) / 2);
  const left = (ch || '─').repeat(side);
  const right = (ch || '─').repeat(width - textW - side);
  return [stylize(left + text + right, labelSgr)];
}

function renderDiff(files, cols, style) {
  const out = [];
  for (const file of files) {
    let adds = 0;
    let dels = 0;
    const body = [];
    for (const hunk of file.hunks || []) {
      if (hunk.header) body.push(...wrapToWidth('@@ ' + hunk.header + ' @@', cols).map((l) => stylize(l, style.headerSgr)));
      for (const line of hunk.lines || []) {
        if (line.type === 'add') adds++;
        if (line.type === 'del') dels++;
        const sign = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
        const lineSgr = line.type === 'add' ? style.addSgr : (line.type === 'del' ? style.delSgr : style.ctxSgr);
        const wrapped = wrapToWidth(sign + line.text, cols, { indent: 0, hangingIndent: 1 });
        for (const w of wrapped) body.push(stylize(w, lineSgr));
      }
    }
    const stat = (adds ? '+' + adds : '') + (adds && dels ? ' ' : '') + (dels ? '-' + dels : '');
    const pathLabel = (file.op || 'update') + ' ' + file.path + (file.movedTo ? ' → ' + file.movedTo : '') + (stat ? '  ' + stat : '');
    out.push(stylize(pathLabel, style.labelSgr));
    out.push(...body);
  }
  return out;
}

// --- Message dispatch -------------------------------------------------------

function messageMeta(msg) {
  return msg && msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
}

function jsonToolResultPreview(text, cols, style) {
  const value = String(text == null ? '' : text).trimStart();
  if (!/^[{[]/.test(value)) return null;

  const prefixWidth = strWidth(style.prefix || '');
  const firstLine = value.split(/\r\n|\n/, 1)[0].trim();
  const preview = truncateToWidth(firstLine, Math.max(1, cols - prefixWidth));
  let keyCount = null;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object') keyCount = Object.keys(parsed).length;
  } catch { /* a JSON-looking body must still stay bounded */ }

  return [
    preview,
    keyCount == null ? 'top-level key count unavailable' : `${keyCount} top-level keys`,
  ].join('\n');
}

// The `<cross-session-message …>` / `<agent-message …>` native peer envelopes, whose BODY --
// not the tag line -- is the message. Mirrors _sessionMessageLine in
// lib/claude-transcript-terminal-renderer.js (re-implemented rather than imported: that module
// requires THIS one through lib/rollout-history-render.js, so importing back would be a cycle).
const SESSION_MESSAGE_ELEMENT_RE = /<(cross-session-message|agent-message)\b[^>]*>([\s\S]*)/i;

// A session delivery -- CTM's own program/ask batch, or a native peer relay -- is NEVER
// the owner's prompt (public/js/core/message-origin.js rates it `origin === 'session'`). It draws as
// ONE dim row, byte-for-byte the format the Claude Term tab draws
// (`· session message from <sender>: <first line>`, truncated so a long body can't blow past the pane
// width), instead of the `› ` prompt band. Returns null when the row IS the owner's (or the
// harness's), so the caller falls through to the ordinary user text block.
function sessionMessageRow(text, cols) {
  const origin = messageOrigin({ kind: 'user_prompt', text });
  if (origin.origin !== 'session') return null;
  const value = String(text == null ? '' : text);
  // A CTM notice typed into a Codex PTY is stored inside Codex's own contextual fragment
  // (`<codex_internal_context source="ctm_program">...\n</codex_internal_context>`,
  // lib/program/events-render.js#wrapCodexContextFragment). The wrapper is Codex's envelope, not the
  // message: draw the notice body -- the shared unwrap (never a copy) -- so a wrapped notice renders
  // byte-for-byte as its unwrapped control instead of showing the raw open marker as the row body.
  // The unwrap is asked of the LEADING-TRIMMED text, exactly the subject `messageOrigin` classified
  // (public/js/core/message-origin.js#_soleBodyOrText, shared#ctmDeliverySubject's own leadingTrim),
  // so a row the classifier calls a delivery never falls back to drawing its raw marker here.
  const notice = codexNoticeBody(value.replace(/^\s+/, ''));
  const subject = notice === null ? value : notice;
  const element = SESSION_MESSAGE_ELEMENT_RE.exec(subject);
  // The element's own closing tag is not content: dropped when it trails the body (nothing else is).
  const body = element
    ? element[2].replace(new RegExp(`</${element[1]}>\\s*$`, 'i'), '')
    : subject;
  const line = body.split('\n').map((l) => l.trim()).find((l) => l) || '';
  const prefix = `· session message from ${origin.sender || 'another session'}: `;
  return stylize(prefix + truncateToWidth(line, Math.max(1, cols - strWidth(prefix))), [S.SGR.dim]);
}

// Returns { lines: string[], known: boolean } for one message. `ctx` is the render opts (its cwd
// drives the local-link display target).
function renderMessage(msg, cols, table, { fullHistory = false, ctx } = {}) {
  const meta = messageMeta(msg);
  const kind = meta && meta.kind ? meta.kind : null;
  const role = msg && msg.role;

  // Plain assistant / user text (no structured kind).
  if (!kind) {
    if (role === 'user') {
      // A CTM delivery / native peer relay is a session message row, never the prompt band.
      const text = String(msg.text || '');
      const sessionRow = sessionMessageRow(text, cols);
      if (sessionRow) return { lines: [sessionRow], known: true };
      return { lines: renderTextBlock(text, cols, table.user), known: true };
    }
    if (role === 'assistant') return { lines: renderMarkdownTextBlock(String(msg.text || ''), cols, table.assistant, ctx), known: true };
    return { lines: [], known: false };
  }

  switch (kind) {
    case 'reasoning': {
      // Native Codex prints the reasoning header, but not CTM's encrypted-body placeholder.
      // Conversation can explain encrypted rows; Term should stay at Codex-TUI parity.
      const body = textAfterMarkerLine(msg.text) || '';
      if (!body) return { lines: [], known: true };
      return { lines: renderHeaderBlock(table.reasoning.header, body, cols, table.reasoning), known: true };
    }
    case 'shell': {
      const cmd = meta.command || textAfterMarkerLine(msg.text);
      const lines = renderTextBlock(String(cmd || ''), cols, table.shell);
      if (meta.truncated) lines.push(stylize('  (truncated)', [S.SGR.dim]));
      return { lines, known: true };
    }
    case 'tool_call': {
      const title = prettifyToolName(meta.tool);
      const prefix = table.tool_call.prefix || '';
      const preview = toolCallPreview(meta);
      if (table.tool_call.inlineArgs) {
        // Claude renders the call as ONE line: "⏺ Bash(cd /path && npm test)".
        // Wrap the whole thing together (prefix + label + "(" + preview + ")")
        // so continuation lines land under the prefix, not under the label.
        const suffix = preview ? `(${preview})` : '';
        const prefixW = strWidth(prefix);
        const hang = table.tool_call.hang != null ? table.tool_call.hang : 2;
        const wrapped = wrapToWidth(title + suffix, cols, { indent: prefixW, hangingIndent: hang });
        const lines = wrapped.map((line, idx) => {
          if (idx !== 0) return stylize(line, table.tool_call.bodySgr);
          const body = line.slice(prefixW);
          const label = body.slice(0, title.length);
          const rest = body.slice(title.length);
          return stylize(prefix, table.tool_call.prefixSgr) + stylize(label, table.tool_call.labelSgr) + stylize(rest, table.tool_call.bodySgr);
        });
        return { lines, known: true };
      }
      const head = stylize(prefix, table.tool_call.prefixSgr) + stylize(title, table.tool_call.labelSgr);
      const lines = [head];
      if (preview) lines.push(...wrapToWidth(preview, cols, { indent: 2, hangingIndent: 2 }).map((l) => stylize(l, table.tool_call.bodySgr)));
      return { lines, known: true };
    }
    case 'tool_result': {
      const status = toolResultStatusLabel(meta);
      const out = textAfterMarkerLine(msg.text);
      const lines = [];
      if (Array.isArray(meta.structuredPatch) && meta.structuredPatch.length) {
        // Structured-patch diffs are never capped by bodyMaxLines — a diff is
        // the whole point of the tool result, not overflow to be elided.
        lines.push(...renderDiff(normalizeStructuredPatch(meta), cols, table.patch));
      } else if (out) {
        const body = fullHistory ? out : (jsonToolResultPreview(out, cols, table.tool_result) || out);
        const bodyLines = wrapToWidth(body, cols, { indent: strWidth(table.tool_result.prefix || ''), hangingIndent: table.tool_result.hang })
          .map((l, i) => {
            if (i === 0 && table.tool_result.prefix) {
              const w = strWidth(table.tool_result.prefix);
              return stylize(table.tool_result.prefix, table.tool_result.prefixSgr) + stylize(l.slice(w), table.tool_result.bodySgr);
            }
            return stylize(l, table.tool_result.bodySgr);
          });
        const cap = fullHistory ? 0 : Number(table.tool_result.bodyMaxLines);
        const footerLines = (status ? 1 : 0) + (meta.truncated ? 1 : 0);
        const retainedCap = cap > 0 ? Math.max(0, cap - footerLines) : cap;
        // `elidedLines`: lines the caller already left out of `text` (an oversized output's tail);
        // `elidedLinesOpen`: that count is a floor, the caller stopped counting.
        const elided = Math.max(0, Math.floor(Number(meta.elidedLines) || 0));
        if (cap > 0 && (bodyLines.length > retainedCap || elided > 0)) {
          const dropped = Math.max(0, bodyLines.length - retainedCap) + elided;
          const count = meta.elidedLinesOpen === true ? `more than ${dropped}` : `+${dropped}`;
          const hang = Number(table.tool_result.hang) || 0;
          lines.push(...bodyLines.slice(0, retainedCap));
          const marker = table.tool_result.conversationElision
            ? `… ${count} lines (full output in Conversation)`
            : `… ${count} lines`;
          lines.push(stylize(' '.repeat(hang) + marker, [S.SGR.dim]));
        } else {
          lines.push(...bodyLines);
        }
      }
      if (status) lines.push(stylize('  ' + status, table.tool_result.statusSgr));
      if (meta.truncated) lines.push(stylize('  (truncated)', [S.SGR.dim]));
      if (!lines.length) lines.push(stylize('  ⎿ (no output)', [S.SGR.dim]));
      return { lines, known: true };
    }
    case 'patch': {
      const patchText = textAfterMarkerLine(msg.text);
      const files = parseApplyPatchText(patchText);
      if (files.length) {
        const lines = renderDiff(files, cols, table.patch);
        if (meta.truncated) lines.push(stylize('  (truncated)', [S.SGR.dim]));
        return { lines, known: true };
      }
      const label = '[Patch]' + (Array.isArray(meta.files) && meta.files.length ? ' ' + meta.files.join(', ') : '');
      return { lines: [stylize(label, table.patch.labelSgr)], known: true };
    }
    case 'web_search': {
      return { lines: renderTextBlock(String(meta.query || textAfterMarkerLine(msg.text) || ''), cols, table.web_search), known: true };
    }
    case 'compact_boundary': {
      const parts = [];
      if (meta.trigger) parts.push(meta.trigger);
      const tokens = fmtTokens(meta.preTokens);
      if (tokens) parts.push(tokens + ' tokens');
      const label = 'Context compacted' + (parts.length ? ' — ' + parts.join(', ') : '');
      return { lines: renderRule(label, cols, table.compact_boundary.rule, table.compact_boundary.labelSgr), known: true };
    }
    case 'compact_summary': {
      return { lines: renderHeaderBlock(table.compact_summary.header, String(msg.text || ''), cols, table.compact_summary), known: true };
    }
    case 'token_chip': {
      const label = tokenChipLabel(meta);
      if (!label) return { lines: [], known: true };
      return { lines: [stylize(label, table.token_chip.sgr)], known: true };
    }
    case 'task_marker': {
      const label = String(meta.label || msg.text || '').trim();
      return { lines: renderRule(label, cols, table.task_marker.rule, table.task_marker.sgr), known: true };
    }
    default: {
      return { lines: [], known: false };
    }
  }
}

function toolCallPreview(meta) {
  let args = String(meta.argsPreview || '');
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object') {
      // `cmd` is Codex's exec_command convention; the rest mirror MR._toolCardPreview.
      const salient = parsed.cmd || parsed.command || parsed.file_path || parsed.filePath || parsed.pattern || parsed.path || parsed.url || parsed.query;
      if (salient != null) args = Array.isArray(salient) ? salient.join(' ') : String(salient);
    }
  } catch { /* keep raw */ }
  return args;
}

function tokenChipLabel(meta) {
  const total = fmtTokens(meta.totalTokens != null ? meta.totalTokens : meta.tokens);
  const inT = fmtTokens(meta.inputTokens);
  const outT = fmtTokens(meta.outputTokens);
  const parts = [];
  if (total) parts.push(`↑${total} tokens`);
  else {
    if (inT) parts.push(`in ${inT}`);
    if (outT) parts.push(`out ${outT}`);
  }
  return parts.length ? parts.join(' · ') : '';
}

// --- Public API -------------------------------------------------------------

function stableMessageRowId(msg, ordinal) {
  try {
    for (const key of ['historyRowUuid', 'message_uuid', 'id']) {
      if (msg[key] != null && String(msg[key]) !== '') return String(msg[key]);
    }
    for (const key of ['historyIndex', 'message_index']) {
      if (msg[key] != null && String(msg[key]) !== '') return String(msg[key]);
    }
  } catch { /* fall through to the deterministic ordinal */ }
  return `render:${ordinal}`;
}

function seamSpanKind(kind) {
  if (kind === 'assistant') return 'assistant';
  if (/tool|command|function|exec|patch|search|read|write|bash|shell/.test(String(kind || ''))) {
    return 'tool';
  }
  return 'meta';
}

// renderHistoryAnsi's loop: meta/kind derivation + renderMessage dispatch
// for ONE message.
function renderOneMessage(msg, cols, table, fullHistory, ctx) {
  let kind = 'text'; let rendered;
  try {
    const meta = messageMeta(msg);
    kind = (meta && meta.kind) || (msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : 'text');
    rendered = (table.owned === true && S.owned.renderOwnedMessage(msg, cols, table, ctx))
      || renderMessage(msg, cols, table, { fullHistory: fullHistory === true, ctx });
  } catch { rendered = { lines: [], known: false }; } // one bad row must never sink the whole history
  return { kind, rendered };
}

function trailingBlankRows(rows) {
  let n = 0;
  while (n < rows.length && rows[rows.length - 1 - n] === '') n++;
  return n;
}

// Shared pipeline behind both renderCodexHistoryAnsi and renderClaudeHistoryAnsi:
// the per-kind dispatch, blank-line collapsing, and CRLF join are provider-
// agnostic — only the style TABLE and the version-known flag differ per caller.
function renderHistoryAnsi(messages, opts, table, versionKnown) {
  const cols = Math.max(8, Math.floor(Number(opts.cols) || 80));
  const list = Array.isArray(messages) ? messages : [];

  const outLines = [];
  const messageSpans = [];
  const kindsSeen = new Set();
  let fallbackCount = 0;
  let prevBlank = true; // suppress leading blank lines

  for (let ordinal = 0; ordinal < list.length; ordinal++) {
    const msg = list[ordinal];
    if (!msg || typeof msg !== 'object') continue;
    const startLine = outLines.length;
    const { kind, rendered } = renderOneMessage(msg, cols, table, opts.fullHistory, opts);
    kindsSeen.add(kind);
    if (!rendered || !rendered.known) fallbackCount++;
    if (!rendered || !Array.isArray(rendered.lines) || !rendered.lines.length) continue;

    const styleForKind = table[kind] || {};
    // Blank rows BEFORE a block: only enough to make the wanted count (none at the very start).
    const blankBefore = blankRows(styleForKind.blankBefore);
    if (blankBefore && outLines.length) {
      for (let have = trailingBlankRows(outLines); have < blankBefore; have++) outLines.push('');
      prevBlank = true;
    }
    for (const line of rendered.lines) {
      if (line === '' && prevBlank) continue; // collapse consecutive blanks
      outLines.push(line);
      prevBlank = line === '';
    }
    // blank rows after blocks that ask for separation
    const blankAfter = blankRows(styleForKind.blankAfter);
    if (blankAfter && outLines.length) {
      for (let have = trailingBlankRows(outLines); have < blankAfter; have++) outLines.push('');
      prevBlank = true;
    }
    if (outLines.length > startLine) {
      messageSpans.push({ rowId: stableMessageRowId(msg, ordinal), startLine, endLine: outLines.length, kind: seamSpanKind(kind) });
    }
  }

  // Trim trailing blank lines.
  while (outLines.length && outLines[outLines.length - 1] === '') outLines.pop();
  const adjustedSpans = messageSpans
    .map((span) => ({ ...span, endLine: Math.min(span.endLine, outLines.length) }))
    .filter((span) => span.endLine > span.startLine);

  const ansi = outLines.length ? outLines.join('\r\n') + '\r\n' : '';
  const fellBack = fallbackCount > 0 || !versionKnown;
  return { ansi, lineCount: outLines.length, messageSpans: adjustedSpans, kindsSeen: Array.from(kindsSeen), fallbackCount, fellBack, versionKnown, displayMode: 'terminal-markdown' };
}

// renderCodexHistoryAnsi(messages, { cols, cliVersion })
//   -> { ansi, lineCount, kindsSeen, fellBack, versionKnown, displayMode }
//
// `fellBack` is true when at least one message degraded to clean-text fallback
// (unknown kind) OR the Codex version was not in the tuned style table; callers
// may treat a high fall-back rate as a signal to keep the old serialize blob.
function renderCodexHistoryAnsi(messages, opts = {}) {
  const { table, known: versionKnown } = pickStyleTable(opts.cliVersion, opts.shape);
  const effectiveTable = opts.fidelity === false
    ? { ...table, tool_result: { ...table.tool_result, bodyMaxLines: 0, conversationElision: false } }
    : table;
  return renderHistoryAnsi(messages, opts, effectiveTable, versionKnown);
}
exports.sgr = sgr;
exports.stylize = stylize;
exports.charWidth = charWidth;
exports.strWidth = strWidth;
exports.wrapToWidth = wrapToWidth;
exports.truncateToWidth = truncateToWidth;
exports.fmtTokens = fmtTokens;
exports.textAfterMarkerLine = textAfterMarkerLine;
exports.prettifyToolName = prettifyToolName;
exports.toolResultStatusLabel = toolResultStatusLabel;
exports.parseApplyPatchText = parseApplyPatchText;
exports.normalizeStructuredPatch = normalizeStructuredPatch;
exports.blankRows = blankRows;
exports.pickStyleTable = pickStyleTable;
exports.renderTextBlock = renderTextBlock;
exports.stripMarkdownInline = stripMarkdownInline;
exports.isMarkdownTableSeparator = isMarkdownTableSeparator;
exports.formatMarkdownTableRow = formatMarkdownTableRow;
exports.renderMarkdownTextBlock = renderMarkdownTextBlock;
exports.renderHeaderBlock = renderHeaderBlock;
exports.renderRule = renderRule;
exports.renderDiff = renderDiff;
exports.messageMeta = messageMeta;
exports.jsonToolResultPreview = jsonToolResultPreview;
exports.renderMessage = renderMessage;
exports.toolCallPreview = toolCallPreview;
exports.tokenChipLabel = tokenChipLabel;
exports.stableMessageRowId = stableMessageRowId;
exports.seamSpanKind = seamSpanKind;
exports.renderOneMessage = renderOneMessage;
exports.trailingBlankRows = trailingBlankRows;
exports.renderHistoryAnsi = renderHistoryAnsi;
exports.renderCodexHistoryAnsi = renderCodexHistoryAnsi;
