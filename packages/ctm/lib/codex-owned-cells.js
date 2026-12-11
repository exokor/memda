'use strict';

// The `owned` shape of the Codex history renderer: its style table and the cells (exec, mcp, web_search,
// sub_agent, image_view, compact_boundary, file_change, turn_separator) drawn for items-lane records.
// The renderer passes its shared helpers in; this file requires nothing from it.

module.exports = function createOwnedCells({ SGR, stylize, strWidth, charWidth, truncateToWidth, wrapToWidth, base }) {
// The `owned` shape: the cells Codex's own main view draws for item
// records, one header row, up to three detail rows and a hint row, never wrapped. The prompt and assistant
// blocks are the classic ones (the assistant bullet is dim). The fold-hint wording is data here: the lines
// hint takes `{n}` and `{unit}`, and a later Codex version may change either string.
const CELL_BLANK = { blankAfter: true };

// Codex wraps with first-fit at the break opportunities of textwrap's UnicodeBreakProperties + HyphenSplitter
// (codex-rs/tui/src/wrapping.rs): after a space (the renderer's own rule), after a `/` followed by a letter, and
// after a `-` between two alphanumerics. `rest[at]` is the character the row has just taken; true: a row may end
// after it. A `--flag`, `1/2` and `a/3` are not break opportunities.
const isLetter = (ch) => ch !== undefined && /^\p{L}$/u.test(ch);
const isAlnum = (ch) => ch !== undefined && /^[\p{L}\p{N}]$/u.test(ch);
function breakAfter(rest, at) {
  if (rest[at] === '/') return isLetter(rest[at + 1]);
  return rest[at] === '-' && isAlnum(rest[at - 1]) && isAlnum(rest[at + 1]);
}

const table = {
  ...base,
  owned: true,
  user: { ...base.user, breakAfter },
  // exactFit: a row may fill all `cols` cells (Codex breaks at a space only when the next word would not fit)
  assistant: { ...base.assistant, prefixSgr: [SGR.dim], exactFit: true, breakAfter },
  exec: CELL_BLANK,
  mcp: CELL_BLANK,
  web_search: CELL_BLANK,
  sub_agent: CELL_BLANK,
  image_view: CELL_BLANK,
  compact_boundary: CELL_BLANK,
  file_change: CELL_BLANK,
  turn_separator: CELL_BLANK,
  turn_notice: CELL_BLANK,
  cell: {
    bullet: '•',
    bulletSgr: [SGR.bold, '38;5;2'],
    failedBulletSgr: [SGR.bold, SGR.fgRed],
    dimBulletSgr: [SGR.dim],
    titleSgr: [SGR.bold],
    toolSgr: ['38;5;75'],
    detailSgr: [SGR.dim],
    detailFirst: '  └ ',
    detailRest: '    ',
    detailLines: 3,
    noOutput: '(no output)',
    hintLines: '+ {n} {unit} (ctrl+t to expand)',
    hintDetails: '+ Show details',
    errorPrefix: 'Error: ',
    addSgr: [SGR.fgGreen],
    delSgr: [SGR.fgRed],
    diffIndent: '    ',
    hunkSep: '⋮',
    separatorIndent: '  ',
    separatorJoiner: ' • ',
    interruptedText: 'Conversation interrupted - use /feedback if something went wrong',
    noticeMark: '■ ',
    noticeSgr: [SGR.fgRed],
    subAgentVerbs: { started: 'Started', interacted: 'Interacted with', completed: 'Completed', interrupted: 'Interrupted' },
  },
};

// --- Owned cells (items lane) ------------------------------------------------
// One header row, up to three detail rows and a hint row per item, as Codex's main view draws them.
// Rows are clipped to the width with a trailing ellipsis, never wrapped.

const CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const SHELL_FLAGS = new Set(['-lc', '-c']);

// Output text as a cell shows it: no CSI/SGR sequences, CRLF as LF, a tab as four spaces.
function normalizeCellOutput(text) {
  return String(text == null ? '' : text).replace(CSI_RE, '').replace(/\r\n/g, '\n').replace(/\t/g, '    ');
}

// The lines of an output: split on LF after ONE trailing LF is dropped; blank lines count; empty text has none.
function outputLines(text) {
  const clean = normalizeCellOutput(text);
  if (clean === '') return [];
  return (clean.endsWith('\n') ? clean.slice(0, -1) : clean).split('\n').map(line => line.replace(/\r$/, ''));
}

// The script a command runs: an argv with a leading `sh|bash|zsh` + `-lc|-c` is its third element; any other
// argv is joined by a space. A string command is used as it is, unless it starts with such a shell and flag.
function execScript(command) {
  const isShell = (value) => SHELLS.has(String(value).split('/').pop());
  if (Array.isArray(command)) {
    const argv = command.map(String);
    return argv.length >= 3 && isShell(argv[0]) && SHELL_FLAGS.has(argv[1]) ? argv[2] : argv.join(' ');
  }
  if (typeof command !== 'string') return '';
  const prefixed = /^(\S+)\s+(-lc|-c)\s+([\s\S]*)$/.exec(command);
  return prefixed && isShell(prefixed[1]) ? prefixed[3] : command;
}

function scriptLines(script) {
  const lines = String(script == null ? '' : script).replace(/\t/g, '    ').split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}

// Styled segments -> one row of at most `cols` cells; a wider row is cut to cols - 1 cells and ends in an ellipsis.
function clipSegments(segments, cols) {
  const parts = segments.filter(part => part.text);
  const paint = list => list.map(part => stylize(part.text, part.sgr)).join('');
  if (parts.reduce((width, part) => width + strWidth(part.text), 0) <= cols) return paint(parts);
  let budget = cols - 1;
  const kept = [];
  for (const part of parts) {
    if (budget <= 0) break;
    const width = strWidth(part.text);
    if (width <= budget) { kept.push(part); budget -= width; continue; }
    let text = '';
    let used = 0;
    for (const ch of part.text) {
      const cellWidth = charWidth(ch.codePointAt(0));
      if (used + cellWidth > budget) break;
      text += ch;
      used += cellWidth;
    }
    if (text) kept.push({ text, sgr: part.sgr });
    break;
  }
  kept.push({ text: '…', sgr: kept.at(-1)?.sgr });
  return paint(kept);
}

const segmentsWidth = (segments) => segments.reduce((width, part) => width + strWidth(part.text), 0);
const oneLine = (text) => String(text == null ? '' : text).replace(/[\r\n\t]/g, ' ');

// `shown` are the detail lines (already the last few of an output); `hint` is the hint text or ''.
function cellRows(header, shown, hint, cols, cell) {
  const rows = [clipSegments(header, cols)];
  shown.forEach((line, at) => rows.push(stylize(truncateToWidth((at ? cell.detailRest : cell.detailFirst) + line, cols), cell.detailSgr)));
  if (hint) rows.push(stylize(truncateToWidth(cell.detailRest + hint, cols), cell.detailSgr));
  return rows;
}

function linesHint(cell, hidden) {
  return cell.hintLines.replace('{n}', String(hidden)).replace('{unit}', hidden === 1 ? 'line' : 'lines');
}

function renderExecCell(meta, cols, cell) {
  const lines = scriptLines(meta.command);
  const code = typeof meta.exitCode === 'number' && Number.isFinite(meta.exitCode) ? meta.exitCode : null;
  const failedCode = code !== null ? (code !== 0 ? code : null) : (meta.status === 'failed' ? 1 : null);
  const header = [
    { text: cell.bullet, sgr: failedCode !== null ? cell.failedBulletSgr : cell.bulletSgr },
    { text: ' ' },
    { text: failedCode !== null ? `Failed (exit ${failedCode})` : 'Ran', sgr: cell.titleSgr },
    { text: (lines[0] ? ' ' + lines[0] : '') + (lines.length > 1 ? ' …' : '') },
  ];
  const all = outputLines(meta.output);
  const total = Number.isFinite(meta.outputLines) ? meta.outputLines : all.length;
  const shown = all.slice(-cell.detailLines);
  let hint = '';
  if (meta.outputLinesOpen === true) hint = cell.hintDetails;
  else if (total > cell.detailLines) hint = linesHint(cell, total - cell.detailLines);
  else if (lines.length > 1 || segmentsWidth(header) > cols
      || shown.some(line => strWidth(line) + strWidth(cell.detailRest) > cols)) hint = cell.hintDetails;
  if (!shown.length && meta.outputLinesOpen !== true) return cellRows(header, [cell.noOutput], hint, cols, cell);
  return cellRows(header, shown, hint, cols, cell);
}

function renderMcpCell(meta, cols, cell) {
  const failed = meta.failed === true;
  const name = [meta.server, meta.tool].filter(Boolean).join('.');
  const header = [
    { text: cell.bullet, sgr: failed ? cell.failedBulletSgr : cell.bulletSgr },
    { text: ' ' },
    { text: failed ? 'Failed' : 'Called', sgr: cell.titleSgr },
    { text: name ? ' ' : '' },
    { text: oneLine(name), sgr: cell.toolSgr },
  ];
  const all = outputLines(meta.output);
  const total = Number.isFinite(meta.outputLines) ? meta.outputLines : all.length;
  const shown = all.slice(-cell.detailLines);
  if (meta.fromError === true && total <= cell.detailLines && shown.length) shown[0] = cell.errorPrefix + shown[0];
  return cellRows(header, shown, shown.length ? cell.hintDetails : '', cols, cell);
}

// A one-row cell: dim bullet, bold title, plain tail.
function oneRowCell(title, tail, cols, cell) {
  return [clipSegments([
    { text: cell.bullet, sgr: cell.dimBulletSgr },
    { text: ' ' },
    { text: title, sgr: cell.titleSgr },
    { text: tail },
  ], cols)];
}

// --- File change cell (diff_render.rs create_diff_preview_with_links) and the turn separator (separators.rs) ---

// Codex shows a path relative to the session cwd. Outside it the path stays absolute: the `~` shortening
// and the same-repository relative path of display_path_for are not reproduced.
function displayPath(path, cwd) {
  const text = String(path || '');
  const root = typeof cwd === 'string' && cwd ? cwd.replace(/\/+$/, '') + '/' : '';
  return root && text.startsWith(root) && text.length > root.length ? text.slice(root.length) : text;
}

// diff_render.rs wrap_styled_spans 984-1066: a hard break when the next character would pass `max` cells;
// a character wider than the room still takes a row of its own; a row filled exactly ends there.
function hardWrap(text, max) {
  const rows = [];
  let row = '';
  let used = 0;
  for (const ch of String(text)) {
    const width = charWidth(ch.codePointAt(0));
    if (row && used + width > max) { rows.push(row); row = ''; used = 0; }
    row += ch;
    used += width;
    if (used >= max) { rows.push(row); row = ''; used = 0; }
  }
  if (row || !rows.length) rows.push(row);
  return rows;
}

// The rows of one file's diff preview (3 rows at most, the first three, wrapped rows included).
function diffRows(file, cols, cell) {
  const gutter = Math.max(1, file.lnWidth || 1);
  const room = Math.max(1, cols - cell.diffIndent.length - (gutter + 2));
  const rows = [];
  for (const entry of file.entries || []) {
    if (entry.sep) { rows.push(cell.diffIndent + stylize(' '.repeat(gutter + 1) + cell.hunkSep, cell.detailSgr)); continue; }
    const sgr = entry.sign === '+' ? cell.addSgr : cell.delSgr;
    hardWrap(entry.text, room).forEach((chunk, at) => rows.push(cell.diffIndent + (at
      ? stylize(' '.repeat(gutter + 2), cell.detailSgr) + stylize(chunk, sgr)
      : stylize(String(entry.ln).padStart(gutter) + ' ', cell.detailSgr) + stylize(entry.sign + chunk, sgr))));
  }
  return rows.slice(0, cell.detailLines);
}

function countSegments(added, removed, cell) {
  return [{ text: '(' }, { text: `+${added}`, sgr: cell.addSgr }, { text: ' ' }, { text: `-${removed}`, sgr: cell.delSgr }, { text: ')' }];
}

function renderFileChangeCell(meta, cols, cell, ctx) {
  const files = Array.isArray(meta.files) ? meta.files : [];
  if (!files.length) return [];
  const name = (file) => displayPath(file.path, ctx.cwd) + (file.movePath ? ` → ${displayPath(file.movePath, ctx.cwd)}` : '');
  const counts = (added, removed, open) => (open ? [] : [{ text: ' ' }, ...countSegments(added, removed, cell)]);
  const lead = [{ text: cell.bullet + ' ', sgr: cell.dimBulletSgr }];
  const rows = [];
  if (files.length === 1) {
    const [file] = files;
    const verb = file.kind === 'add' ? 'Added' : (file.kind === 'delete' ? 'Deleted' : 'Edited');
    rows.push(clipSegments([...lead, { text: verb, sgr: cell.titleSgr }, { text: ' ' + name(file) }, ...counts(file.added, file.removed, file.open)], cols));
    rows.push(...diffRows(file, cols, cell));
  } else {
    const open = files.some(file => file.open);
    const sum = (key) => files.reduce((total, file) => total + (file[key] || 0), 0);
    rows.push(clipSegments([...lead, { text: 'Edited', sgr: cell.titleSgr }, { text: ` ${files.length} files` }, ...counts(sum('added'), sum('removed'), open)], cols));
    files.forEach((file, at) => {
      if (at) rows.push('');
      rows.push(clipSegments([{ text: cell.detailFirst, sgr: cell.detailSgr }, { text: name(file) }, ...counts(file.added, file.removed, file.open)], cols));
      rows.push(...diffRows(file, cols, cell));
    });
  }
  rows.push(stylize(truncateToWidth(cell.detailRest + cell.hintDetails, cols), cell.detailSgr));
  return rows;
}

const pad2 = (value) => String(value).padStart(2, '0');
// The whole-second parts of a duration, as the TUI's own elapsed labels decompose it.
function durationParts(seconds) {
  return { h: Math.floor(seconds / 3600), m: Math.floor((seconds % 3600) / 60), s: seconds % 60 };
}
// The turn separator's elapsed form: "1h 2m 3s" / "40m 14s" / "9s", NO zero padding. Observed
// (Codex TUI): `Worked for 1m 0s`, `1m 1s`, `1h 1m 3s`. Used only for a
// duration of a whole second or more: the reader drops a sub-second turn (tests-integration/
// raw-history-block.test.js pins that an unknown-or-sub-second duration draws no elapsed).
function workedDuration(seconds) {
  const { h, m, s } = durationParts(seconds);
  return h > 0 ? `${h}h ${m}m ${s}s` : (m > 0 ? `${m}m ${s}s` : `${s}s`);
}
// The compaction's elapsed form: the same parts, but the seconds are zero-padded once a larger unit
// is present. Observed live: `Context compacted · 1m 00s`, `· 1m 05s`, `· 2m 09s`, `· 5m 01s`, and
// `· 3s` under a minute. (The two forms genuinely differ -- a `1m 05s` compaction sits beside a
// `Worked for 1m 5s` separator in the same capture.)
function compactDuration(seconds) {
  const { h, m, s } = durationParts(seconds);
  return h > 0 ? `${h}h ${pad2(m)}m ${pad2(s)}s` : (m > 0 ? `${m}m ${pad2(s)}s` : `${s}s`);
}
// "Worked for <elapsed>" once the turn ran at least one whole second, and the completion time in the
// request's offset (12-hour clock, no date): the two parts joined by a bullet. Wrapped at the words, every
// row indented, as separators.rs does. A sub-second or absent duration keeps the time alone.
function separatorLabel(meta, tzOffsetMinutes, joiner) {
  const parts = [];
  const seconds = Number.isFinite(meta.durationMs) ? Math.floor(meta.durationMs / 1000) : 0;
  if (seconds >= 1) parts.push(`Worked for ${workedDuration(seconds)}`);
  if (Number.isFinite(meta.completedAt)) {
    const at = new Date(meta.completedAt * 1000 + (Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0) * 60000);
    const hour = at.getUTCHours();
    parts.push(`${hour % 12 || 12}:${String(at.getUTCMinutes()).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`);
  }
  return parts.join(joiner);
}

function wrapWords(text, room) {
  const rows = [];
  let row = '';
  const place = (word) => { // a word wider than the room is broken; its last piece stays open for the next word
    const pieces = hardWrap(word, room);
    rows.push(...pieces.slice(0, -1));
    return pieces.at(-1);
  };
  for (const word of text.split(' ').filter(Boolean)) {
    if (row && strWidth(row) + 1 + strWidth(word) <= room) row += ' ' + word;
    else { if (row) rows.push(row); row = strWidth(word) <= room ? word : place(word); }
  }
  if (row) rows.push(row);
  return rows;
}

function renderTurnSeparator(meta, cols, cell, ctx) {
  const label = separatorLabel(meta, ctx.tzOffsetMinutes, cell.separatorJoiner);
  if (!label) return [];
  const indent = cols > 2 ? cell.separatorIndent : '';
  return wrapWords(label, cols - indent.length).map(row => stylize(indent + row, cell.detailSgr));
}

// An interrupted turn or a turn that ended in an error: one red row `■ text`, wrapped at the full width with
// every continuation row at column 0 (Codex's history_cell new_error_event / interrupted notice).
function renderTurnNotice(meta, cols, cell) {
  const text = typeof meta.error === 'string' && meta.error ? meta.error : cell.interruptedText;
  return wrapToWidth(cell.noticeMark + text, cols, { exactFit: true, breakAfter }).map(row => stylize(row, cell.noticeSgr));
}

const baseName = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';

// -> { lines, known } for a message of an owned kind, or null (the classic dispatch draws it).
// `ctx`: the request's { cwd, tzOffsetMinutes }, read by the file change cell and the turn separator.
function renderOwnedMessage(msg, cols, table, ctx = {}) {
  const meta = msg && msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  const cell = table.cell;
  switch (meta && meta.kind) {
    case 'exec': return { lines: renderExecCell(meta, cols, cell), known: true };
    case 'mcp': return { lines: renderMcpCell(meta, cols, cell), known: true };
    case 'web_search': {
      const query = oneLine(meta.query).trim();
      return { lines: oneRowCell('Searched the web', query ? ` for ${query}` : '', cols, cell), known: true };
    }
    case 'sub_agent': {
      const verb = cell.subAgentVerbs[meta.activity];
      if (!verb) return { lines: [], known: true };
      return { lines: oneRowCell(verb, meta.path ? ` \`${oneLine(meta.path)}\`` : '', cols, cell), known: true };
    }
    case 'image_view': {
      const name = oneLine(baseName(meta.path));
      return { lines: oneRowCell('Viewed image', name ? ` ${name}` : '', cols, cell), known: true };
    }
    case 'file_change': return { lines: renderFileChangeCell(meta, cols, cell, ctx), known: true };
    case 'turn_separator': return { lines: renderTurnSeparator(meta, cols, cell, ctx), known: true };
    case 'turn_notice': return { lines: renderTurnNotice(meta, cols, cell), known: true };
    case 'compact_boundary': {
      // The TUI draws `• Context compacted · 7s` when the compaction's own span is known (the rollout's
      // `started_at_ms`/`completed_at_ms`); a genuinely unknown span keeps the bare label.
      const ms = Number.isFinite(meta.startedAtMs) && Number.isFinite(meta.completedAtMs) ? meta.completedAtMs - meta.startedAtMs : NaN;
      const tail = Number.isFinite(ms) ? ` · ${compactDuration(Math.max(0, Math.floor(ms / 1000)))}` : '';
      return { lines: oneRowCell('Context compacted', tail, cols, cell), known: true };
    }
    default: return null;
  }
}

  return { table, renderOwnedMessage, internal: { normalizeCellOutput, outputLines, execScript, renderOwnedMessage } };
};
