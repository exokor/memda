'use strict';

// Claude Code's own layout for a Bash call that changed files
//
// WHY THIS EXISTS. Since Claude Code 2.1.269 an interactive session stores
// `toolUseResult.bashEditDiff` on a Bash tool_result whose command changed files; Claude's TUI
// then pops that call OUT of its collapsed "Ran N shell commands" group and draws it in full --
// `● Bash(…)` header, the command's output preview, one `  ⎿  Updated <path> (+a -r)` row per
// file, and a numbered diff with its context rows. lib/claude-transcript-terminal-renderer.js
// collapsed every Bash call to one row, so the reader's re-drawn history lost all of those rows
// at the seam.
//
// The rules are a PORT of Claude Code 2.1.317's own code (read from the binary),
// pinned to that version -- never a runtime version switch. Two choices were
// settled by measurement against 598 real painted blocks, not by the vendor's JS fallback: the
// numbering is SPLIT (removed lines take old-side numbers; added and context lines take new-side
// numbers) and the diff text is one cell wider than that fallback's (cols - 14 - gutter).
//
// CONTRACT: pure. No fs, no os, no process.env, no clock, no randomness -- same input, same rows.
// Widths and slices go through lib/terminal-cell-width.js (the pane's own xterm table), never a
// second width table and never code-point length. The one exception is `bashCommandLabel`'s
// 160-character cap, which is UTF-16 `.length`, exactly as Claude's own source computes it.

const path = require('path');
const { cellWidth, stringCellWidth } = require('./terminal-cell-width');
// One tokenizer, shared with the Permission Manager's target extraction -- `_shellTokens` groups
// quoted spans and is exported as `shellTokens` (added in the same commit).
const { shellTokens } = require('./command-targets');

const HEADER_MAX_LINES = 2; // z5i E
const HEADER_MAX_CHARS = 160; // z5i T (UTF-16 .length, as the source)
const PREVIEW_ROWS = 3; // G5o d
const PREVIEW_WIDTH_MARGIN = 10; // G5o u
const DIFF_LINE_CAP = 40; // _ ne
const DIFF_TEXT_MARGIN = 14; // measured: text cells = cols - 14 - gutter
const RESULT_PREFIX = '  ⎿  ';
const CONT_PREFIX = '     ';
const TAB_STOP = 8;

const MOVES_TREE_SUBCOMMANDS = Object.freeze([
  'checkout', 'switch', 'stash', 'pull', 'merge', 'rebase', 'reset', 'restore', 'clean',
  'cherry-pick', 'revert',
]);
const MOVED_NOTE = '(a git step in this command can move the working tree, so these may be its changes, not edits)';
const SHARED_NOTE = '(another command ran in this repository at the same time; a change made by either may show under either result)';

// The same clause split lib/command-targets.js:81 uses -- one shell, one splitter.
const CLAUSE_SPLIT_RE = /&&|\|\||;|\||\n/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CWD_RESET_RE = /(?:^|\n)(Shell cwd was reset to .+)$/;
// Only stderr ever carries these (a sandbox refusal), but running them on stdout too is harmless
// and keeps the preview path single.
const SANDBOX_VIOLATIONS_RE = /<sandbox_violations>[\s\S]*?<\/sandbox_violations>/g;

/** True when Claude 2.1.317 pops this result's call out of its collapsed group (its `nPs`). */
function isShowableBashEditDiff(toolUseResult) {
  if (!toolUseResult || typeof toolUseResult !== 'object') return false;
  const diff = toolUseResult.bashEditDiff;
  if (!diff || typeof diff !== 'object') return false;
  if (diff.skipped) return false;
  if (diff.unavailable) {
    const files = Array.isArray(diff.files) ? diff.files : [];
    if (files.length === 0 && diff.moreFiles === 0) return false;
  }
  return true;
}

/** Does any clause of `command` run a git subcommand that can move the working tree? */
function gitStepMovesTree(command) {
  for (const clause of String(command == null ? '' : command).split(CLAUSE_SPLIT_RE)) {
    const tokens = shellTokens(clause);
    let i = 0;
    while (i < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[i])) i += 1;
    if (tokens[i] === 'sudo') i += 1;
    if (tokens[i] !== 'git') continue;
    i += 1;
    for (; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.startsWith('-')) {
        if (token === '-C' || token === '-c') i += 1; // consumes its own argument
        continue;
      }
      if (MOVES_TREE_SUBCOMMANDS.includes(token)) return true;
      break;
    }
  }
  return false;
}

/** The label inside `Bash(…)`, possibly containing one '\n'. */
function bashCommandLabel(command) {
  const cmd = String(command == null ? '' : command);
  const lines = cmd.split('\n');
  if (lines.length <= HEADER_MAX_LINES && cmd.length <= HEADER_MAX_CHARS) return cmd;
  let label = lines.length > HEADER_MAX_LINES ? lines.slice(0, HEADER_MAX_LINES).join('\n') : cmd;
  if (label.length > HEADER_MAX_CHARS) label = label.slice(0, HEADER_MAX_CHARS);
  return `${label.trim()}…`;
}

/** `{ stderr (the reset line removed, trimmed), cwdReset }`. */
function splitCwdReset(stderr) {
  const text = String(stderr == null ? '' : stderr);
  const match = CWD_RESET_RE.exec(text);
  if (!match) return { stderr: text, cwdReset: null };
  const rest = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
  return { stderr: rest, cwdReset: match[1] };
}

// Claude expands a tab to the next tab stop counted from the line start, positionally (its own
// `replace(/\t/g, (m, off) => …)`). Kept positional rather than cell-measured: the row is
// hard-sliced into cells afterwards, and the two only disagree on a non-ASCII tab-aligned line,
// which no observed block contains.
function _expandTabs(line) {
  if (line.indexOf('\t') === -1) return line;
  let out = '';
  let col = 0;
  for (const ch of line) {
    if (ch === '\t') {
      const pad = TAB_STOP - (col % TAB_STOP);
      out += ' '.repeat(pad);
      col += pad;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

// Hard-slice into pieces of at most `width` CELLS, never splitting a surrogate pair. A zero-width
// piece is impossible: the first code point always starts a piece.
function _sliceCells(text, width) {
  if (stringCellWidth(text) <= width) return [text];
  const pieces = [];
  let cur = '';
  let curWidth = 0;
  for (const ch of text) {
    const w = cellWidth(ch.codePointAt(0));
    if (cur !== '' && curWidth + w > width) { pieces.push(cur); cur = ''; curWidth = 0; }
    cur += ch;
    curWidth += w;
  }
  pieces.push(cur);
  return pieces;
}

/** The output preview rows (first prefixed `  ⎿  `, the rest five spaces), [] for empty text. */
function previewRows(text, cols) {
  const body = String(text == null ? '' : text).replace(SANDBOX_VIOLATIONS_RE, '').trimEnd();
  if (!body) return [];
  const n = Number(cols);
  const width = Math.max((Number.isFinite(n) ? n : 80) - PREVIEW_WIDTH_MARGIN, PREVIEW_WIDTH_MARGIN);
  const rows = [];
  for (const line of body.split('\n')) {
    for (const piece of _sliceCells(_expandTabs(line), width)) rows.push(piece.trimEnd());
  }
  const extra = rows.length - PREVIEW_ROWS;
  const shown = extra === 1 ? rows.slice(0, PREVIEW_ROWS + 1) : rows.slice(0, PREVIEW_ROWS);
  const out = shown.map((row, i) => (i === 0 ? RESULT_PREFIX : CONT_PREFIX) + row);
  if (extra > 1) out.push(`${CONT_PREFIX}… +${extra} lines`);
  return out;
}

/** Is(): the path as Claude prints it -- relative to cwd when that is clean, else `~/…`, else raw. */
function displayPath(filePath, cwd, home) {
  const file = String(filePath == null ? '' : filePath);
  const base = String(cwd == null ? '' : cwd);
  if (base) {
    const rel = path.relative(base, file);
    if (rel && !rel.startsWith('..')) return rel;
  }
  const root = String(home == null ? '' : home);
  if (root && file.startsWith(`${root}/`)) return `~${file.slice(root.length)}`;
  return file;
}

function _plural(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// The empty-diff notes it opens with, verbatim from that port (Claude's own `oe`/`U` note text).
function _emptyDiffNote(moreFiles, shared, unavailable) {
  if (unavailable) {
    if (moreFiles === 0) return '(file diff unavailable for this command)';
    const changed = `${_plural(moreFiles, 'file', 'files')} changed`;
    return shared
      ? `(file diff unavailable for this command; ${changed} in this repository while it ran, by it or by other commands)`
      : `(file diff unavailable for this command; ${changed})`;
  }
  return SHARED_NOTE;
}

function _hunkLineCount(hunk) {
  return hunk && Array.isArray(hunk.lines) ? hunk.lines.length : 0;
}

// Numbering (split): a '-' line takes the old-side number, a '+' line the new-side number, and
// a context line takes the NEW-side number; both counters advance on a context line. '\' lines
// ("\ No newline at end of file") are skipped, never numbered. `index` is the line's position in
// the hunk, so a CAPPED hunk numbers exactly the lines it draws -- Claude's `re(hunks, 40)` cuts a
// crossing hunk to `{...hunk, lines: hunk.lines.slice(0, room)}` BEFORE the diff component runs, so
// the gutter is `String(max number among the RENDERED lines).length + 1`.
function _numberedItems(lines, oldStart, newStart) {
  let oldNum = Number.isFinite(Number(oldStart)) ? Number(oldStart) : 1;
  let newNum = Number.isFinite(Number(newStart)) ? Number(newStart) : 1;
  const items = [];
  lines.forEach((raw, index) => {
    const text = String(raw);
    if (text[0] === '\\') return;
    const sign = text[0] === '+' ? '+' : text[0] === '-' ? '-' : ' ';
    const code = text.slice(1);
    if (sign === '-') { items.push({ index, num: oldNum, sign, code }); oldNum += 1; } else if (sign === '+') {
      items.push({ index, num: newNum, sign, code }); newNum += 1;
    } else { items.push({ index, num: newNum, sign, code }); oldNum += 1; newNum += 1; }
  });
  return items;
}

// Draw `hunk` capped to its first `keptCount` lines, exactly as Claude's cap does: the cut happens
// BEFORE numbering, so both the numbers and the gutter width come from the KEPT lines only.
function _hunkRows(hunk, keptCount, cols) {
  const all = hunk && Array.isArray(hunk.lines) ? hunk.lines : [];
  const items = _numberedItems(all, hunk && hunk.oldStart, hunk && hunk.newStart)
    .filter((item) => item.index < keptCount);
  let maxNum = 0;
  for (const item of items) if (item.num > maxNum) maxNum = item.num;
  const gutter = String(maxNum).length + 1; // m = digits(max rendered number) + 1
  const n = Number(cols);
  const width = Math.max(1, (Number.isFinite(n) ? n : 80) - DIFF_TEXT_MARGIN - gutter);
  const out = [];
  for (const item of items) {
    const code = item.code.replace(/\t/g, '    ');
    const pieces = _sliceCells(code, width);
    const style = item.sign === '+' ? 'add' : item.sign === '-' ? 'remove' : 'context';
    pieces.forEach((piece, i) => {
      const num = i === 0 ? String(item.num).padStart(gutter) : ' '.repeat(gutter);
      out.push({ text: `${CONT_PREFIX}${num} ${item.sign}${piece}`.trimEnd(), style });
    });
  }
  return out;
}

/** Unstyled rows, each tagged with the style the renderer applies. */
function bashDiffRows(diff, opts = {}) {
  const d = diff && typeof diff === 'object' ? diff : {};
  const files = Array.isArray(d.files) ? d.files : [];
  const moreFiles = Number.isFinite(Number(d.moreFiles)) ? Number(d.moreFiles) : 0;
  const shared = !!d.shared;
  const unavailable = !!d.unavailable;
  const moved = !!opts.moved;
  const cols = opts.cols;
  const rows = [];

  if (files.length === 0 && (shared || unavailable)) {
    return [{ text: RESULT_PREFIX + _emptyDiffNote(moreFiles, shared, unavailable), style: 'dim' }];
  }

  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    const hunks = Array.isArray(file.hunks) ? file.hunks : [];
    let additions = 0;
    let removals = 0;
    for (const hunk of hunks) {
      for (const line of (hunk && Array.isArray(hunk.lines) ? hunk.lines : [])) {
        const text = String(line);
        if (text[0] === '+') additions += 1;
        else if (text[0] === '-') removals += 1;
      }
    }
    const verb = file.created ? 'Created' : file.deleted ? 'Deleted' : 'Updated';
    rows.push({
      text: `${RESULT_PREFIX}${verb} ${displayPath(file.filePath, opts.cwd, opts.home)} (+${additions} -${removals})`,
      style: 'result',
    });
    if (moved) continue;
    let used = 0;
    let hidden = 0;
    const kept = [];
    for (const hunk of hunks) {
      const room = DIFF_LINE_CAP - used;
      if (room <= 0) { hidden += _hunkLineCount(hunk); continue; }
      const count = _hunkLineCount(hunk);
      if (count <= room) { kept.push({ hunk, count }); used += count; } else {
        kept.push({ hunk, count: room });
        hidden += count - room;
        used = DIFF_LINE_CAP;
      }
    }
    kept.forEach((entry, i) => {
      if (i > 0) rows.push({ text: `${CONT_PREFIX}...`, style: 'dim' });
      rows.push(..._hunkRows(entry.hunk, entry.count, cols));
    });
    if (hidden > 0) rows.push({ text: `${CONT_PREFIX}… ${hidden} more lines`, style: 'dim' });
  }

  if (moreFiles > 0) {
    const text = files.length
      ? `… ${_plural(moreFiles, 'more file', 'more files')} changed`
      : `${_plural(moreFiles, 'file', 'files')} changed (binary, mode only or too large to show)`;
    rows.push({ text: RESULT_PREFIX + text + (unavailable ? ' (part of the diff is unavailable)' : ''), style: 'dim' });
  }
  if (moved) rows.push({ text: RESULT_PREFIX + MOVED_NOTE, style: 'dim' });
  if (shared && files.length) rows.push({ text: RESULT_PREFIX + SHARED_NOTE, style: 'dim' });
  return rows;
}

module.exports = {
  isShowableBashEditDiff,
  gitStepMovesTree,
  bashCommandLabel,
  splitCwdReset,
  previewRows,
  bashDiffRows,
  displayPath,
  MOVES_TREE_SUBCOMMANDS,
  MOVED_NOTE,
  SHARED_NOTE,
  DIFF_LINE_CAP,
};
