#!/usr/bin/env node
'use strict';

// The MEMORY.md index-hygiene tool.
//
// WHY. Claude Code loads only the FIRST 200 lines or 25 KB (25,000 bytes) of a project's auto-memory
// index `MEMORY.md`, whichever comes first (code.claude.com/docs/en/memory). An index grown past
// that cut leaves its newest entries AFTER the limit, so they never load. The harness warns on every
// load, but a warning is not enforcement.
//
// `--check` reports the three findings; `--write` rewrites the index newest-dated-first under the
// budget and moves the overflow VERBATIM to `MEMORY-ARCHIVE.md`. Nothing here runs against the
// a live memory directory on its own (never unattended) — a person or agent runs it.
//
// LINE MODEL. A MEMORY.md is `preamble` + entries; an ENTRY is a line starting with `- `, either
// `- [title](stem.md) — text` or `- stem: text`. `--write` keeps the leading non-entry lines
// (preamble) in place, keeps pinned index-of-index lines (link target starts with `MEMORY-`) at the top
// in their original order, then orders entries newest-dated-first (undated entries keep their relative
// order after the dated ones).
//
// The one pure function `checkIndex({ indexText, topics, now })` is exported for tests and for the
// health report; the stale-line rule reuses `latestUpdates` from adapters/memory-file-updates.js and
// never re-implements date parsing for it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { latestUpdates } = require('../adapters/memory-file-updates');

// From code.claude.com/docs/en/memory.
const READ_LIMIT_BYTES = 25000;
const READ_LIMIT_LINES = 200;
const RECENT_DAYS = 7;

const INDEX_NAME = 'MEMORY.md';
const ARCHIVE_NAME = 'MEMORY-ARCHIVE.md';
// The one-line header `--write` adds when it first creates the archive. Nothing re-writes or reorders
// the lines already there.
const ARCHIVE_HEADER = '# Memory archive';
// The pinned index-of-index line `--write` adds (if absent); its link target starts with `MEMORY-`, so
// the pin rule keeps it at the top on every later run.
const ARCHIVE_PIN_LINE = '- [Memory archive](MEMORY-ARCHIVE.md) — index entries moved out to stay under the 25 KB read limit';

const DAY_MS = 86400000;
const EXIT = { ok: 0, findings: 1, usage: 2 };
const DATE_ARG_RE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = 'usage: node packages/agent/bin/memory-index-hygiene.js --check --dir <memory dir> [--json] [--now YYYY-MM-DD]\n'
  + '       node packages/agent/bin/memory-index-hygiene.js --write --dir <memory dir> [--now YYYY-MM-DD]';

class UsageError extends Error {}

// --- line primitives ---------------------------------------------------------------------------

/**
 * Split `text` into RAW line chunks, each keeping its trailing newline (the last chunk keeps one only
 * when the file ends with a newline). A byte-for-byte measure of "line N" needs the real EOL bytes, so
 * these raw chunks — not a `split('\n')` — are what the 25 KB walk sums. CRLF keeps both bytes.
 */
function splitRawLines(text) {
  return String(text).match(/[^\n]*\n|[^\n]+/g) || [];
}

/** The content of a raw line, without its line terminator. */
function stripEol(raw) {
  return String(raw).replace(/\r?\n$/, '');
}

/** The line terminator the file uses (CRLF when the first newline is CRLF, else LF). */
function detectEol(text) {
  const index = String(text).indexOf('\n');
  if (index <= 0) return '\n';
  return String(text)[index - 1] === '\r' ? '\r\n' : '\n';
}

function isEntryLine(line) {
  return /^- /.test(line);
}

/**
 * The first 1-based line the Claude Code loader does NOT read: the first line whose cumulative UTF-8
 * byte count (newlines included) exceeds 25,000, or line 201, whichever comes first.
 */
function locateCut(rawLines) {
  let cumulative = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    cumulative += Buffer.byteLength(rawLines[i], 'utf8');
    if (cumulative > READ_LIMIT_BYTES) return Math.min(i + 1, READ_LIMIT_LINES + 1);
  }
  return READ_LIMIT_LINES + 1;
}

// --- dates -------------------------------------------------------------------------------------

// One date token: `YYYY-MM-DD` preferred over `MM-DD` so a year-prefixed date is never read as `YY-MM`.
const DATE_TOKEN_RE = /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)|(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)/g;

/** Every real calendar date token in `text`, in appearance order, as `{ year|null, month, day, raw }`. */
function datesIn(text) {
  const out = [];
  const source = String(text);
  DATE_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = DATE_TOKEN_RE.exec(source)) !== null) {
    const year = match[1] !== undefined ? Number(match[1]) : null;
    const month = Number(match[2] !== undefined ? match[2] : match[4]);
    const day = Number(match[3] !== undefined ? match[3] : match[5]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue; // `87-6` is not a date
    out.push({ year, month, day, raw: match[0] });
  }
  return out;
}

/** A date's month-day key (`MM-DD`), the form an index line and a topic's newest line share. */
function dayKey(date) {
  return `${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

/** The local calendar day `now` names, or `--now`'s day; a Date at local midnight. */
function resolveNow(now) {
  if (typeof now === 'string' && DATE_ARG_RE.test(now)) {
    const [y, m, d] = now.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  if (now instanceof Date && !Number.isNaN(now.getTime())) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate());
}

/** `{ year, month, day }` → a UTC epoch ms, using `nowYear` for a bare `MM-DD`. */
function dateToMs(date, nowYear) {
  return Date.UTC(date.year === null ? nowYear : date.year, date.month - 1, date.day);
}

/** Does `date` sit within RECENT_DAYS of `nowDate` (either side)? A bare `MM-DD` uses `now`'s year. */
function isRecent(date, nowDate) {
  const ms = dateToMs(date, nowDate.getFullYear());
  const nowMs = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  return Math.abs(nowMs - ms) <= RECENT_DAYS * DAY_MS;
}

// --- index entries -----------------------------------------------------------------------------

/** The topic stem an index entry names, from `](stem.md)` or the leading `stem:`; null when neither. */
function entryStem(line) {
  const link = /\]\(([^)\s]+)\)/.exec(line);
  if (link) {
    if (/\.md$/i.test(link[1])) return path.basename(link[1]).replace(/\.md$/i, '');
    return null; // a non-`.md` link is not a topic file
  }
  const lead = /^-\s+([A-Za-z0-9._-]+):/.exec(line);
  return lead ? lead[1] : null;
}

/** The link target of an index entry (`memory.md`-style), or null. */
function entryTarget(line) {
  const link = /\]\(([^)\s]+)\)/.exec(line);
  return link ? link[1] : null;
}

/** A pinned index-of-index line: its link target's basename starts with `MEMORY-`. */
function isPinnedLine(line) {
  const target = entryTarget(line);
  return Boolean(target) && path.basename(target).startsWith('MEMORY-');
}

/**
 * Index lines that name a topic whose own file has newer dated body lines the index line does not carry
 * The "newer dated lines" come from the shared `latestUpdates`; a line is stale only when it
 * carries NONE of those lines' month-day dates.
 */
function staleIndexLines(lines, topics) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!isEntryLine(line)) continue;
    const stem = entryStem(line);
    if (!stem) continue;
    const topic = topics && typeof topics.get === 'function' ? topics.get(stem) : null;
    if (!topic) continue;
    const updates = latestUpdates(topic.description || '', topic.body || '');
    if (!updates.latest || updates.latest.length === 0) continue;
    const latestKeys = new Set();
    for (const latestLine of updates.latest) for (const date of datesIn(latestLine)) latestKeys.add(dayKey(date));
    if (latestKeys.size === 0) continue;
    const lineKeys = new Set(datesIn(line).map(dayKey));
    let carried = false;
    for (const key of latestKeys) if (lineKeys.has(key)) { carried = true; break; }
    if (!carried) out.push({ line: i + 1, stem, text: line, latest_dates: [...latestKeys] });
  }
  return out;
}

// --- checkIndex --------------------------------------------------------------------------------

/**
 * The pure check (no I/O, no clock): `topics` is a Map stem → `{ description, body }`, `now` is a
 * `YYYY-MM-DD` string, a Date, or omitted (today, local). Returns the three findings plus the raw
 * measurements. `ok` is true only when there is no finding.
 */
function checkIndex({ indexText, topics, now } = {}) {
  const nowDate = resolveNow(now);
  const rawLines = splitRawLines(indexText);
  const lines = rawLines.map(stripEol);
  const bytes = Buffer.byteLength(String(indexText), 'utf8');
  const lineCount = rawLines.length;
  const cutLine = locateCut(rawLines);
  const overReadLimit = bytes > READ_LIMIT_BYTES || lineCount > READ_LIMIT_LINES;

  const recentAfterCut = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    if (lineNumber < cutLine) continue;
    const line = lines[i];
    if (!isEntryLine(line)) continue;
    if (datesIn(line).some((date) => isRecent(date, nowDate))) {
      recentAfterCut.push({ line: lineNumber, text: line });
    }
  }

  const stale = staleIndexLines(lines, topics || new Map());
  return {
    bytes,
    lines: lineCount,
    cutLine,
    over_read_limit: overReadLimit,
    recentAfterCut,
    staleIndexLines: stale,
    ok: !overReadLimit && recentAfterCut.length === 0 && stale.length === 0,
  };
}

// --- --write -----------------------------------------------------------------------------------

function multiset(list) {
  const map = new Map();
  for (const item of list) map.set(item, (map.get(item) || 0) + 1);
  return map;
}

function multisetEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, count] of a) if (b.get(key) !== count) return false;
  return true;
}

/** Subtract the `remove` multiset from `from`, throwing on a count that would go negative. */
function multisetSubtract(from, remove) {
  const out = new Map(from);
  for (const [key, count] of remove) {
    const next = (out.get(key) || 0) - count;
    if (next < 0) throw new Error('line-multiset invariant: removed a line that was never present');
    if (next === 0) out.delete(key);
    else out.set(key, next);
  }
  return out;
}

/**
 * The pure `--write` rewrite. `indexText` / `archiveText` are the current files (`archiveText` null when
 * the archive does not exist). Returns the new texts plus the counts the summary prints; throws when the
 * "no line is deleted" invariant does not hold.
 */
function rewriteIndex({ indexText, archiveText = null, now } = {}) {
  const eol = detectEol(indexText);
  const rawLines = splitRawLines(indexText);
  const lines = rawLines.map(stripEol);
  const beforeBytes = Buffer.byteLength(String(indexText), 'utf8');

  let preambleCount = 0;
  while (preambleCount < lines.length && !isEntryLine(lines[preambleCount])) preambleCount += 1;
  const preamble = lines.slice(0, preambleCount);
  const entryLines = lines.slice(preambleCount);
  const entries = entryLines.map((text, index) => ({ text, index }));

  const nowDate = resolveNow(now);
  const nowYear = nowDate.getFullYear();
  const dateOf = (entry) => {
    const dates = datesIn(entry.text);
    if (!dates.length) return null;
    let best = null;
    for (const date of dates) {
      const ms = dateToMs(date, nowYear);
      if (best === null || ms > best) best = ms;
    }
    return best;
  };

  const pinned = entries.filter((entry) => isEntryLine(entry.text) && isPinnedLine(entry.text));
  const rest = entries.filter((entry) => !pinned.includes(entry));
  const dated = rest.filter((entry) => dateOf(entry) !== null)
    .sort((a, b) => (dateOf(b) - dateOf(a)) || (a.index - b.index));
  const undated = rest.filter((entry) => dateOf(entry) === null);

  const hasPinLine = pinned.some((entry) => path.basename(entryTarget(entry.text) || '') === ARCHIVE_NAME);
  // Existing pinned lines keep their exact top positions; the archive pin (when added) goes after them.
  const pinnedOrdered = (hasPinLine ? pinned : [...pinned, { text: ARCHIVE_PIN_LINE, index: Number.MAX_SAFE_INTEGER }]).map((entry) => entry.text);

  const ordered = [...preamble, ...pinnedOrdered, ...dated.map((entry) => entry.text), ...undated.map((entry) => entry.text)];

  // Greedy prefix under both budgets; the rest overflows VERBATIM to the archive.
  const kept = [];
  let usedBytes = 0;
  let cutIndex = ordered.length;
  for (let i = 0; i < ordered.length; i += 1) {
    const lineBytes = Buffer.byteLength(ordered[i] + eol, 'utf8');
    if (usedBytes + lineBytes > READ_LIMIT_BYTES || kept.length + 1 > READ_LIMIT_LINES) { cutIndex = i; break; }
    kept.push(ordered[i]);
    usedBytes += lineBytes;
  }
  const overflow = ordered.slice(cutIndex);

  const memoryText = kept.length ? `${kept.join(eol)}${eol}` : '';
  const archiveExisted = archiveText !== null && archiveText !== undefined;
  const archiveEol = archiveExisted ? detectEol(archiveText) : eol;
  let newArchiveText = archiveText;
  if (overflow.length > 0) {
    const block = overflow.join(archiveEol);
    if (!archiveExisted) newArchiveText = `${ARCHIVE_HEADER}${archiveEol}${block}${archiveEol}`;
    else {
      const base = archiveText.endsWith('\n') ? archiveText : `${archiveText}${archiveEol}`;
      newArchiveText = `${base}${block}${archiveEol}`;
    }
  }

  // "No line is deleted" invariant: the entry lines of (new MEMORY.md ∪ new archive), minus the
  // archive's previous content, its header (when just created) and the pinned archive line (when just
  // added), equal the ORIGINAL MEMORY.md entry lines.
  const originalEntries = multiset(lines.filter(isEntryLine));
  const prevArchiveLines = archiveExisted ? splitRawLines(archiveText).map(stripEol) : [];
  const newArchiveLines = archiveExisted ? prevArchiveLines.concat(overflow) : [ARCHIVE_HEADER].concat(overflow);
  const combined = multiset([...kept.filter(isEntryLine), ...newArchiveLines.filter(isEntryLine)]);
  // The archive's previous content is subtracted from the combined entry lines; its header is a
  // NON-entry line (# …), so it never enters this entry-line multiset and needs no subtraction.
  const removed = multiset(prevArchiveLines.filter(isEntryLine));
  if (!hasPinLine) removed.set(ARCHIVE_PIN_LINE, (removed.get(ARCHIVE_PIN_LINE) || 0) + 1);
  const remainder = multisetSubtract(combined, removed);
  if (!multisetEqual(remainder, originalEntries)) {
    throw new Error('line-multiset invariant failed: refusing to write');
  }

  return {
    memoryText,
    archiveText: newArchiveText,
    before_bytes: beforeBytes,
    before_lines: rawLines.length,
    after_bytes: Buffer.byteLength(memoryText, 'utf8'),
    after_lines: kept.length,
    cutLine: locateCut(splitRawLines(memoryText)),
    recentAfterCut: checkIndex({ indexText: memoryText, topics: new Map(), now }).recentAfterCut.length,
    archived: overflow.length,
  };
}

// --- directory I/O -----------------------------------------------------------------------------

/** Read `MEMORY.md` and every `*.md` topic file (front matter `description:` + body) in `dir`. */
function readIndexAndTopics(dir) {
  const indexPath = path.join(dir, INDEX_NAME);
  const indexText = fs.readFileSync(indexPath, 'utf8');
  const topics = new Map();
  for (const name of fs.readdirSync(dir)) {
    if (!/\.md$/i.test(name)) continue;
    if (name === INDEX_NAME || name === ARCHIVE_NAME) continue;
    const filePath = path.join(dir, name);
    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      stat = null; // expected: a name readdir saw but that vanished (or is a broken symlink) is skipped
    }
    if (!stat || !stat.isFile()) continue;
    let text = '';
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue; // expected: an unreadable topic file cannot be checked; skip it rather than fail --check
    }
    const stem = name.replace(/\.md$/i, '');
    topics.set(stem, parseTopic(text));
  }
  return { indexText, topics };
}

/** Split a topic file into its front-matter `description` and its body. */
function parseTopic(text) {
  let description = '';
  let body = text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (match) {
    const line = /^description:\s*(.*)$/m.exec(match[1]);
    if (line) description = line[1].trim().replace(/^["']|["']$/g, '');
    body = text.slice(match[0].length);
  }
  return { description, body };
}

/** Write `data` atomically: a temp file in the SAME directory, then rename over the target. */
function writeAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // expected: the rename failed and the temp could not be removed; the original error is what matters
    }
    throw error;
  }
}

// --- CLI ---------------------------------------------------------------------------------------

function parseArgv(argv) {
  const opts = { mode: null, dir: null, json: false, now: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') opts.mode = opts.mode ? opts.mode : 'check';
    else if (arg === '--write') opts.mode = opts.mode ? opts.mode : 'write';
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dir' || arg === '--now') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--dir') opts.dir = value;
      else {
        if (!DATE_ARG_RE.test(value)) throw new UsageError(`--now must be a YYYY-MM-DD day (got ${value})`);
        opts.now = value;
      }
    } else throw new UsageError(`unknown argument: ${arg}`);
  }
  return opts;
}

function runCheck(opts, io) {
  const { indexText, topics } = readIndexAndTopics(opts.dir);
  const result = checkIndex({ indexText, topics, now: opts.now });
  if (opts.json) io.out.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    io.out.write(`MEMORY.md: ${result.bytes} bytes, ${result.lines} lines, cut at line ${result.cutLine}\n`);
    io.out.write(`  over read limit: ${result.over_read_limit}\n`);
    io.out.write(`  recent entries after cut: ${result.recentAfterCut.length}\n`);
    for (const entry of result.recentAfterCut) io.out.write(`    line ${entry.line}: ${entry.text}\n`);
    io.out.write(`  stale index lines: ${result.staleIndexLines.length}\n`);
    for (const entry of result.staleIndexLines) io.out.write(`    line ${entry.line}: ${entry.text}\n`);
  }
  return result.ok ? EXIT.ok : EXIT.findings;
}

function runWrite(opts, io) {
  const indexPath = path.join(opts.dir, INDEX_NAME);
  const { indexText } = readIndexAndTopics(opts.dir);
  const archivePath = path.join(opts.dir, ARCHIVE_NAME);
  let archiveText = null;
  try {
    archiveText = fs.readFileSync(archivePath, 'utf8');
  } catch {
    archiveText = null; // expected: no archive yet — --write creates it only if something overflows
  }
  const result = rewriteIndex({ indexText, archiveText, now: opts.now });
  writeAtomic(indexPath, result.memoryText);
  if (result.archived > 0) writeAtomic(archivePath, result.archiveText);
  io.out.write(`MEMORY.md: ${result.before_bytes} -> ${result.after_bytes} bytes, `
    + `${result.before_lines} -> ${result.after_lines} lines, cut at line ${result.cutLine}\n`);
  io.out.write(`  recent entries after cut: ${result.recentAfterCut}\n`);
  io.out.write(`  archived lines appended to ${ARCHIVE_NAME}: ${result.archived}\n`);
  return EXIT.ok;
}

function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }) {
  let opts;
  try {
    opts = parseArgv(argv);
  } catch (error) {
    io.err.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (opts.help) {
    io.out.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  if (!opts.mode || !opts.dir) {
    io.err.write(`exactly one of --check / --write and --dir <memory dir> are required\n${USAGE}\n`);
    return EXIT.usage;
  }
  try {
    return opts.mode === 'check' ? runCheck(opts, io) : runWrite(opts, io);
  } catch (error) {
    io.err.write(`${error.message}\n`);
    return EXIT.usage;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  READ_LIMIT_BYTES,
  READ_LIMIT_LINES,
  RECENT_DAYS,
  INDEX_NAME,
  ARCHIVE_NAME,
  ARCHIVE_HEADER,
  ARCHIVE_PIN_LINE,
  EXIT,
  USAGE,
  checkIndex,
  rewriteIndex,
  staleIndexLines,
  datesIn,
  splitRawLines,
  stripEol,
  detectEol,
  locateCut,
  isEntryLine,
  entryStem,
  parseTopic,
  readIndexAndTopics,
  writeAtomic,
  parseArgv,
  main,
};
