#!/usr/bin/env node
'use strict';

// How many of the rows a Codex terminal painted does the history reader reproduce?
//   node bin/codex-history-fidelity-report.js --painted <file.json> --rollout <file.jsonl> --cols <n> [--tz <minutes>] [--json] [--show-misses <n>]
// --painted is the saved body of GET /api/session/:id/painted-rows ({ rows: [...] }); the reader side is the
// whole rollout rendered in-process by getRawCodexHistoryWindow. Read-only: no network, no files written.
// Row text is private session screen content, so it is printed only when --show-misses is given.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { getRawCodexHistoryWindow } = require('../lib/raw-codex-history-window');
const { classifyCodexEntry } = require('../lib/raw-history-block');

const USAGE = 'usage: codex-history-fidelity-report.js --painted <file.json> --rollout <file.jsonl> --cols <n> [--tz <minutes>] [--json] [--show-misses <n>] [--max-rows <n>]';
const MAX_PAGES = 100_000;
const CSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

// First match wins.
const CLASSES = [
  ['ran-header', /^• (Ran|Failed \(exit \d+\)) /],
  ['called-header', /^• (Called|Failed) \S+\.\S+/],
  ['other-header', /^• (Searched|Opened|Edited|Added|Deleted|Viewed image|Context compacted|Started|Interacted with|Interrupted|Completed|Explored)/],
  ['assistant-first', /^• /],
  ['prompt', /^› /],
  ['hint', /^\s+\+ (\d+ lines? \(|Show details)/],
  ['out-first', /^ {2}└ /],
  ['separator', /^ {2}Worked for /],
  ['indent4', /^ {4}/],
  ['indent2', /^ {2}/],
];
const CLASS_NAMES = [...CLASSES.map(([name]) => name), 'other'];

function normaliseRow(row) {
  const text = typeof row === 'string' ? row : (row && typeof row.a === 'string' ? row.a : '');
  return text.replace(CSI_RE, '').replace(/ /g, ' ').replace(/\s+$/, '');
}
function normaliseRows(rows) { return rows.map(normaliseRow).filter(Boolean); }
function classifyRow(text) {
  for (const [name, re] of CLASSES) if (re.test(text)) return name;
  return 'other';
}

// Per class, how many rows of `rows` exist in `others` (set membership). Returns { classes, total, matched, misses }.
function compareRows(rows, others) {
  const present = new Set(others);
  const classes = Object.fromEntries(CLASS_NAMES.map(name => [name, { matched: 0, total: 0 }]));
  const misses = Object.fromEntries(CLASS_NAMES.map(name => [name, []]));
  let matched = 0;
  for (const row of rows) {
    const name = classifyRow(row);
    classes[name].total += 1;
    if (present.has(row)) { classes[name].matched += 1; matched += 1; } else misses[name].push(row);
  }
  return { classes, total: rows.length, matched, misses };
}

// Render the rollout, newest page first, paging older with the largest page. A page that is not ok, or a
// window call that throws, ends the walk; the rows read so far are kept and the state is reported.
// `maxRows` (0 = no limit) stops paging once that many reader rows are held and is reported as truncatedAt.
function collectReaderRows(windowFn, { cols, maxRows = 0, tzOffsetMinutes = 0 }) {
  const secret = crypto.randomBytes(32);
  const pages = []; let cursor = ''; let state = 'ready'; let reason = ''; let held = 0; let truncatedAt = null; let n = 0;
  for (; n < MAX_PAGES; n += 1) {
    let page;
    try {
      page = windowFn({ sessionId: 'fidelity-report', provider: 'codex', cursorSecret: secret,
        direction: 'older', maxRows: 500, maxBytes: 256 * 1024, cols, tzOffsetMinutes, ...(cursor ? { cursor } : {}) });
    } catch (error) {
      // REPORT: a throwing window (e.g. CTM_CODEX_METADATA_LIMIT) is a measurement result, not a crash.
      state = 'threw'; reason = `${error?.code ? `${error.code}: ` : ''}${error?.message || error}`; break;
    }
    if (!page.ok) { state = page.state; reason = page.coverage?.reason || page.meta?.reason || ''; break; }
    state = page.state;
    pages.unshift(page.rows); held += page.rows.length;
    cursor = page.olderCursor;
    if (page.state === 'empty' || page.reachedStart || !cursor) break;
    if (maxRows > 0 && held >= maxRows) { truncatedAt = held; break; }
  }
  if (n >= MAX_PAGES) { state = 'page-limit'; reason = `stopped after ${MAX_PAGES} pages`; }
  return { rows: pages.flat(), state, reason, pages: pages.length, truncatedAt };
}
function readerRows(rolloutPath, cols, maxRows, tzOffsetMinutes = 0) {
  const sources = [{ jsonl_path: rolloutPath, provider: 'codex' }];
  return collectReaderRows((options) => getRawCodexHistoryWindow(sources, options), { cols, maxRows, tzOffsetMinutes });
}

// Stream the rollout line by line; count the item type of every item_completed record the reader turns into no message.
function silentItemTypes(rolloutPath) {
  const counts = {};
  const handle = (line) => {
    if (!line.includes('item_completed')) return;
    let entry;
    try { entry = JSON.parse(line); } catch { /* expected: a torn or non-JSON rollout line carries no item */ return; }
    if (entry?.type !== 'event_msg' || entry.payload?.type !== 'item_completed') return;
    if (classifyCodexEntry(entry).messages.length) return;
    const type = String(entry.payload?.item?.type || '(none)');
    counts[type] = (counts[type] || 0) + 1;
  };
  const fd = fs.openSync(rolloutPath, 'r');
  try {
    const buffer = Buffer.alloc(1 << 20); let carry = Buffer.alloc(0); let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      let chunk = Buffer.concat([carry, buffer.subarray(0, read)]); let at;
      while ((at = chunk.indexOf(10)) >= 0) { handle(chunk.subarray(0, at).toString('utf8')); chunk = chunk.subarray(at + 1); }
      carry = Buffer.from(chunk);
    }
    if (carry.length) handle(carry.toString('utf8'));
  } finally { fs.closeSync(fd); }
  return counts;
}

function buildReport({ painted, rollout, cols, tz, maxRows = 0 }) {
  const paintedRows = normaliseRows(painted.rows);
  const reader = readerRows(rollout, cols, maxRows, tz);
  const readerNorm = normaliseRows(reader.rows);
  return {
    cols, tzMinutes: tz,
    reader: { state: reader.state, reason: reader.reason, pages: reader.pages, rows: readerNorm.length, truncatedAt: reader.truncatedAt },
    paintedReproduced: compareRows(paintedRows, readerNorm),
    readerPresent: compareRows(readerNorm, paintedRows),
    silentItemTypes: silentItemTypes(rollout),
  };
}

const pct = (matched, total) => (total ? Math.round((matched / total) * 1000) / 10 : 0).toFixed(1);
function formatTable(title, result, showMisses) {
  const lines = [title];
  for (const name of CLASS_NAMES) lines.push(`  ${name.padEnd(16)}${result.classes[name].matched}/${result.classes[name].total}`);
  lines.push(`  ${'TOTAL'.padEnd(16)}${result.matched}/${result.total} (${pct(result.matched, result.total)}%)`);
  if (showMisses > 0 && result.misses) {
    for (const name of CLASS_NAMES) {
      if (!result.misses[name].length) continue;
      lines.push(`  unreproduced ${name}:`);
      for (const row of result.misses[name].slice(0, showMisses)) lines.push(`    ${JSON.stringify(row)}`);
    }
  }
  return lines;
}
function formatText(report, showMisses) {
  const lines = [`reader: state=${report.reader.state}${report.reader.reason ? ` reason=${report.reader.reason}` : ''} pages=${report.reader.pages} rows=${report.reader.rows} cols=${report.cols}${report.reader.truncatedAt ? ` truncatedAt=${report.reader.truncatedAt}` : ''}`, '',
    ...formatTable('painted rows reproduced by the reader', report.paintedReproduced, showMisses), '',
    ...formatTable('reader rows present in the painted rows', report.readerPresent, 0), '',
    'item types with no rows'];
  const types = Object.entries(report.silentItemTypes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!types.length) lines.push('  (none)');
  for (const [type, count] of types) lines.push(`  ${type.padEnd(24)}${count}`);
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const args = { json: false, showMisses: 0, tz: 0, maxRows: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') { args.json = true; continue; }
    const value = argv[i + 1];
    if (!['--painted', '--rollout', '--cols', '--tz', '--show-misses', '--max-rows'].includes(flag) || value === undefined) return null;
    i += 1;
    if (flag === '--painted') args.painted = value;
    else if (flag === '--rollout') args.rollout = value;
    else {
      if (!/^-?\d+$/.test(value)) return null;
      const n = Number(value);
      if (flag === '--cols') args.cols = n;
      else if (flag === '--tz') args.tz = n;
      else if (n < 0) return null;
      else if (flag === '--max-rows') args.maxRows = n;
      else args.showMisses = n;
    }
  }
  if (!args.painted || !args.rollout || !(args.cols >= 1)) return null;
  return args;
}

function main(argv, { stdout, stderr }) {
  const args = parseArgs(argv);
  if (!args) { stderr.write(USAGE + '\n'); return 2; }
  let painted;
  try { painted = JSON.parse(fs.readFileSync(args.painted, 'utf8')); } catch (error) {
    // REPORT: unreadable input is a bad argument, not a crash.
    stderr.write(`cannot read --painted: ${error.message}\n${USAGE}\n`); return 2;
  }
  if (!painted || !Array.isArray(painted.rows)) { stderr.write(`--painted must hold { rows: [...] }\n${USAGE}\n`); return 2; }
  if (!fs.existsSync(args.rollout)) { stderr.write(`cannot read --rollout: ${args.rollout}\n${USAGE}\n`); return 2; }
  const report = buildReport({ painted, rollout: args.rollout, cols: args.cols, tz: args.tz, maxRows: args.maxRows });
  // Row text leaves the process only on request, and only the first n per class.
  for (const side of [report.paintedReproduced, report.readerPresent]) {
    for (const name of CLASS_NAMES) side.misses[name] = side.misses[name].slice(0, args.showMisses);
    if (!args.showMisses) delete side.misses;
  }
  stdout.write(args.json ? JSON.stringify(report) + '\n' : formatText(report, args.showMisses));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), process);

module.exports = { main, collectReaderRows, normaliseRow, classifyRow, compareRows, buildReport, formatText, parseArgs, CLASS_NAMES };
