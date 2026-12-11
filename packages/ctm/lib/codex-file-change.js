'use strict';

// The data a Codex FileChange cell is drawn from, shared by the small-record
// path (raw-history-block) and the oversized-record path (raw-codex-semantic-projection) so both hand the
// renderer the same model. Pure functions, no I/O. The rules are Codex's own: tui/src/diff_render.rs
// (line_counts 383-388, calculate_add_remove_from_diff 810-823, render_change_with_preview 530-790).
//
// A file model: { path, movePath?, kind: 'add'|'update'|'delete', added, removed, open?, lnWidth, entries }.
// `entries` are the rows' sources in order, at most PREVIEW_ENTRIES: { ln, sign: '+'|'-', text } or { sep: true }
// (the hunk separator). `open`: the counts were not fully scanned, so the cell shows no (+A -R).

// The compact view draws at most this many ROWS per file (activity_preview.rs DETAIL_PREVIEW_LINES = 3,
// diff_render.rs 'lines.truncate(limit)'); every entry draws at least one row, so no more entries are needed.
const PREVIEW_ENTRIES = 3;

const digits = (n) => (n > 0 ? String(n).length : 1);
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const rowText = (text) => String(text).replace(/\t/g, '    ');

// Rust `str::lines().count()`: LF-terminated lines, a last line without LF counts, '' has none.
function lineCount(text) {
  if (!text) return 0;
  let n = 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) n += 1;
  return text.endsWith('\n') ? n : n + 1;
}

// The first `limit` lines of a text, as `lines()` splits them (a CR before an LF is dropped).
function firstLines(text, limit) {
  const out = [];
  let from = 0;
  while (out.length < limit && from < text.length) {
    const at = text.indexOf('\n', from);
    const end = at < 0 ? text.length : at;
    out.push(at >= 0 && text[end - 1] === '\r' ? text.slice(from, end - 1) : text.slice(from, end));
    from = at < 0 ? text.length : at + 1;
  }
  return out;
}

// Walks the lines of a unified diff the way Codex's preview does: the lines before the first `@@` header
// are file headers; inside a hunk '+' and '-' lines are counted and drawn, context lines only advance the
// line numbers (the preview skips them), and every hunk after the first draws a separator row first.
// `line(first, text)`: `first` is the line's first character ('' for an empty line) and `text()` its whole text,
// called only when it is needed.
class DiffScan {
  constructor() {
    this.hunks = 0; this.old = 0; this.new = 0;
    this.added = 0; this.removed = 0; this.maxLine = 0;
    this.entries = [];
  }

  line(first, text) {
    if (first === '@') {
      const header = HUNK_RE.exec(text());
      if (!header) return;
      if (this.hunks > 0 && this.entries.length < PREVIEW_ENTRIES) this.entries.push({ sep: true });
      this.hunks += 1; this.old = Number(header[1]); this.new = Number(header[2]);
      return;
    }
    if (!this.hunks) return;
    if (first === '+') {
      this.added += 1; this.maxLine = Math.max(this.maxLine, this.new);
      if (this.entries.length < PREVIEW_ENTRIES) this.entries.push({ ln: this.new, sign: '+', text: rowText(text().slice(1)) });
      this.new += 1;
    } else if (first === '-') {
      this.removed += 1; this.maxLine = Math.max(this.maxLine, this.old);
      if (this.entries.length < PREVIEW_ENTRIES) this.entries.push({ ln: this.old, sign: '-', text: rowText(text().slice(1)) });
      this.old += 1;
    } else if (first === ' ' || first === '') {
      this.maxLine = Math.max(this.maxLine, this.new);
      this.old += 1; this.new += 1;
    }
  }

  result() { return { added: this.added, removed: this.removed, lnWidth: digits(this.maxLine), entries: this.entries }; }
}

// The model of one change of a FileChange item's `changes` map, or null for a change type Codex does not have.
function fileModel(path, change) {
  if (!change || typeof change !== 'object') return null;
  if (change.type === 'add' || change.type === 'delete') {
    const sign = change.type === 'add' ? '+' : '-';
    const content = typeof change.content === 'string' ? change.content : '';
    const count = lineCount(content);
    return { path, kind: change.type, added: sign === '+' ? count : 0, removed: sign === '-' ? count : 0, lnWidth: digits(count),
      entries: firstLines(content, PREVIEW_ENTRIES).map((text, at) => ({ ln: at + 1, sign, text: rowText(text) })) };
  }
  if (change.type !== 'update') return null;
  const scan = new DiffScan();
  const diff = typeof change.unified_diff === 'string' ? change.unified_diff : '';
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) scan.line(line[0] || '', () => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return { path, kind: 'update', ...(typeof change.move_path === 'string' && change.move_path ? { movePath: change.move_path } : {}), ...scan.result() };
}

// Codex sorts by Path, which compares component by component ('a/b' sorts before 'a.txt', unlike a string compare).
function comparePaths(left, right) {
  const a = left.split('/').filter(Boolean);
  const b = right.split('/').filter(Boolean);
  for (let at = 0; at < Math.min(a.length, b.length); at += 1) if (a[at] !== b[at]) return a[at] < b[at] ? -1 : 1;
  return a.length - b.length;
}

const sortedModels = (models) => models.filter(Boolean).sort((left, right) => comparePaths(left.path, right.path));

// The models of a FileChange item that Codex draws a cell for: status 'completed' and at least one change.
// -> [] for anything else.
function fileChangeModels(item) {
  if (!item || item.status !== 'completed' || !item.changes || typeof item.changes !== 'object' || Array.isArray(item.changes)) return [];
  return sortedModels(Object.entries(item.changes).map(([path, change]) => fileModel(path, change)));
}

module.exports = { PREVIEW_ENTRIES, DiffScan, digits, lineCount, rowText, fileModel, fileChangeModels, sortedModels, comparePaths };
