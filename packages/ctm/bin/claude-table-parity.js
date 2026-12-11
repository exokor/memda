#!/usr/bin/env node
'use strict';

// The census that produced the parity floor, kept as a repo tool so a
// Claude Code upgrade that changes the Markdown-table layout is MEASURED, not guessed (the
// port pins one version and there is no runtime switch -- drift is caught here and by the golden
// fixtures).
//
// READ-ONLY. It opens the painted-row stores (`~/.memda/data/painted-rows`) and the provider
// transcripts (`~/.claude/projects`) read-only: never a database, never a file write. It prints
// numbers and 8-character session-id prefixes only -- never a painted row, never a cell.
//
//   node bin/claude-table-parity.js [--painted DIR] [--projects DIR] [--json]
//
// For every session directory that has a painted-row store and a transcript: lex every assistant
// text block with the repo's own `marked`; every GFM `table` token is one table. Locate the drawing
// (the first body cell of at least 8 characters, its first 24 characters, searched in the painted
// rows -- one record per stretch file that holds a hit) and re-draw the table with the SHIPPED
// renderer (`lib/claude-markdown-ansi.emitMarkdownRows` -> `lib/claude-table-layout`) at every
// `cols` the session's stretch headers recorded. `predicted` is the form that re-draw took (a row
// carrying `│` means the box), `identical` the most rows that matched the painted window.
//
// Exits 0 always -- a missing store, a torn line or an unknown flag is not a census failure.

const fs = require('fs');
const path = require('path');
const os = require('os');
const marked = require('marked');
const { emitMarkdownRows } = require('../lib/claude-markdown-ansi');

// The renderer's own style object (lib/claude-transcript-terminal-renderer.js MARKDOWN_STYLE, as
// its test copies it). It is not exported; the comparison strips SGR anyway, but `cardLines`
// styles the `Header:` key through it, so the re-draw must carry it.
const MD_STYLE = Object.freeze({
  bold: [1], boldOff: [22],
  italic: [3], italicOff: [23],
  del: [9], delOff: [29],
  code: [38, 5, 180], codeOff: [39],
  dim: [2],
});

const SGR_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;
const CARD_RULE = '─'.repeat(40); // the vertical form's card separator (RULE_MAX)
const PROBE_MIN = 8; // a probe cell must be at least this long
const PROBE_LEN = 24; // ... and only its first 24 characters are searched for
const WINDOW_BEFORE = 40; // painted rows kept before the hit
const WINDOW_AFTER = 400; // painted rows kept after the hit

const stripSgr = (text) => String(text == null ? '' : text).replace(SGR_RE, '');
const trimEnd = (text) => String(text == null ? '' : text).replace(/\s+$/, '');

function parseArgs(argv) {
  const opts = {
    painted: path.join(os.homedir(), '.memda', 'data', 'painted-rows'),
    projects: path.join(os.homedir(), '.claude', 'projects'),
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const inline = eq < 0 ? null : arg.slice(eq + 1);
    if (name === '--painted') opts.painted = (inline != null ? inline : argv[i + 1]) || opts.painted;
    else if (name === '--projects') opts.projects = (inline != null ? inline : argv[i + 1]) || opts.projects;
    else if (name === '--json') opts.json = true;
  }
  return opts;
}

// Immediate sub-directory names of `dir`, sorted (deterministic output). A missing root is a
// legitimate empty census on a machine that never ran the reader.
function listDirs(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } /* expected: the store/projects root may not exist here */
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } /* expected: a store file may vanish under a live writer */
}

// One `JSON<TAB>crc` line; the CRC is not verified (the stores are append-only and the census
// reads numbers, not truth).
function parseLine(prefix) {
  try { return JSON.parse(prefix); } catch { return null; } // a torn / non-JSON line is not a record
}

function findTranscript(projectsRoot, projectDirs, sessionId) {
  for (const project of projectDirs) {
    const file = path.join(projectsRoot, project, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// Every painted row of one session's store: `{ r, f, cols, t }` with `t` = SGR-stripped,
// right-trimmed text. `cols` is the width the surrounding stretch header recorded (a row written
// before the first header of the file keeps `null`).
function readPainted(dir) {
  const rows = [];
  for (const file of listFiles(dir).filter((f) => /^stretch-\d+\.jsonl$/.test(f)).sort()) {
    let cols = null;
    const text = readText(path.join(dir, file));
    if (!text) continue;
    for (const line of text.split('\n')) {
      const tab = line.lastIndexOf('\t');
      if (tab < 0) continue;
      const record = parseLine(line.slice(0, tab));
      if (!record) continue;
      if (record.stretch != null && record.cols) cols = record.cols;
      if (record.r != null) rows.push({ r: record.r, f: file, cols, t: trimEnd(stripSgr(record.a)) });
    }
  }
  return rows;
}

function listFiles(dir) {
  try { return fs.readdirSync(dir); } catch { return []; } /* expected: the session store may be pruned between readdir and read */
}

// Every `table` token of one assistant text block. The `|` pre-check only skips blocks that cannot
// hold a GFM table -- the decision is `marked`'s, never a local grammar.
function lexTables(text) {
  if (!text.includes('|')) return [];
  let tokens = [];
  try { tokens = marked.lexer(text, { gfm: true }); } catch { return []; } // an unlexable block holds no table we can census
  return tokens.filter((token) => token.type === 'table');
}

// A cell's plain text: `label (href)` for a link (the rendering, not the raw markdown, is
// what the layout measures) and the literal text everywhere else.
function cellText(tokens) {
  let out = '';
  for (const token of tokens || []) {
    switch (token.type) {
      case 'text': case 'escape': out += token.text; break;
      case 'codespan': out += token.text; break;
      case 'strong': case 'em': case 'del': out += cellText(token.tokens); break;
      case 'link': {
        const label = cellText(token.tokens);
        out += label === token.href ? label : `${label} (${token.href})`;
        break;
      }
      case 'image': out += `${token.text} (${token.href})`; break;
      case 'br': out += ' '; break;
      case 'checkbox': break;
      default: out += token.text != null ? token.text : (token.raw || '');
    }
  }
  return out;
}

// The form the LIVE screen drew, read off the hit row and its neighbours: a row starting with the
// box border is `bordered`; otherwise a 40-dash card rule or a `Header:` label within
// `2 * columns + 2` rows of the hit says `cards`; anything else is `other` (a drawing we could not
// classify -- counted, never predicted against).
function observedForm(hit, painted, labels) {
  if (/^\s*│/.test(hit.t)) return 'bordered';
  const near = painted
    .filter((p) => p.f === hit.f && p.r >= hit.r - 2 && p.r <= hit.r + 2 * labels.length + 2)
    .map((p) => p.t)
    .join('\n');
  if (near.includes(CARD_RULE) || labels.some((label) => label && near.includes(`${label}:`))) return 'cards';
  return 'other';
}

// The re-draw: the shipped renderer at `cols`, SGR-stripped and right-trimmed, exactly as the
// painted rows are.
function renderRows(markdown, cols) {
  return emitMarkdownRows(markdown, cols, { markdown: marked, style: MD_STYLE })
    .map((line) => trimEnd(stripSgr(line)));
}

// The prediction for one drawing: try every width the session's stretch headers recorded, align the
// emitted rows to the painted window by the offset with the most identical rows, keep the best
// width. `predicted` is the form the re-draw took (no `│` row => the stacked cards).
function predict(raw, widths, window) {
  let best = null;
  for (const cols of widths) {
    const lines = renderRows(raw, cols);
    let identical = 0;
    for (let off = 0; off < window.length; off += 1) {
      let same = 0;
      for (let i = 0; i < lines.length; i += 1) if (lines[i] === window[off + i]) same += 1;
      if (same > identical) identical = same;
    }
    const candidate = {
      cols,
      predicted: lines.some((line) => line.includes('│')) ? 'bordered' : 'cards',
      identical,
      emitted: lines.length,
    };
    if (!best || candidate.identical > best.identical) best = candidate;
  }
  return best;
}

// One table token -> its record(s): one per stretch file that holds the probe, or a single
// `notfound` record when no cell is long enough / no painted row matches.
function locateTable({ sid, index, token, painted, widths }) {
  const header = (token.header || []).map((cell) => cellText(cell.tokens));
  const rows = (token.rows || []).map((row) => row.map((cell) => cellText(cell.tokens)));
  const base = { sid: sid.slice(0, 8), table: index, columns: header.length, rows: rows.length };
  const probe = (rows[0] || []).find((cell) => cell && cell.length >= PROBE_MIN)
    || header.find((cell) => cell && cell.length >= PROBE_MIN)
    || '';
  if (!probe) return [{ ...base, form: 'notfound', predicted: null, identical: 0, emitted: 0, cols: null }];
  const key = probe.slice(0, PROBE_LEN);
  const hits = new Map(); // file -> the first painted row of that file holding the probe
  for (const row of painted) if (!hits.has(row.f) && row.t.includes(key)) hits.set(row.f, row);
  if (hits.size === 0) return [{ ...base, form: 'notfound', predicted: null, identical: 0, emitted: 0, cols: null }];
  const out = [];
  for (const hit of hits.values()) {
    const window = painted
      .filter((p) => p.f === hit.f && p.r >= hit.r - WINDOW_BEFORE && p.r <= hit.r + WINDOW_AFTER)
      .map((p) => p.t);
    const candidates = widths.length ? widths : (hit.cols ? [hit.cols] : []);
    const best = predict(token.raw, candidates, window) || { cols: hit.cols, predicted: null, identical: 0, emitted: 0 };
    out.push({ ...base, at: hit.r, form: observedForm(hit, painted, header), ...best });
  }
  return out;
}

function census(opts) {
  const storeDirs = listDirs(opts.painted);
  const projectDirs = listDirs(opts.projects);
  const records = [];
  let sessionsWithStore = 0;
  let sessionsPaired = 0;
  let tables = 0;
  for (const sid of storeDirs) {
    sessionsWithStore += 1;
    const transcript = findTranscript(opts.projects, projectDirs, sid);
    if (!transcript) continue;
    sessionsPaired += 1;
    const painted = readPainted(path.join(opts.painted, sid));
    const widths = [...new Set(painted.map((row) => row.cols).filter(Boolean))];
    let index = 0;
    for (const line of readText(transcript).split('\n')) {
      const message = parseLine(line);
      if (!message || !message.message || message.message.role !== 'assistant') continue;
      const parts = Array.isArray(message.message.content)
        ? message.message.content
        : [{ type: 'text', text: message.message.content }];
      for (const part of parts) {
        if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
        for (const token of lexTables(part.text)) {
          index += 1;
          tables += 1;
          records.push(...locateTable({ sid, index, token, painted, widths }));
        }
      }
    }
  }

  const observed = { bordered: 0, cards: 0, other: 0, notfound: 0 };
  for (const record of records) observed[record.form] = (observed[record.form] || 0) + 1;
  // `drawings` = the drawings whose form we could read (bordered + cards) -- the denominator of
  // predictedAgree, the number the parity floor (313 of 328) is stated against. `other`
  // hits and `notfound` tables are carried in `observed` and never predicted against.
  const drawings = observed.bordered + observed.cards;
  const found = records.filter((record) => record.form === 'bordered' || record.form === 'cards');
  const predictedAgree = found.filter((record) => record.predicted === record.form).length;
  const byteIdentical = found.filter((record) => record.emitted > 0 && record.identical === record.emitted).length;
  const within2 = found.filter((record) => record.emitted > 0 && record.identical >= record.emitted - 2).length;
  return {
    summary: {
      sessionsWithStore,
      sessionsPaired,
      tables,
      drawings,
      observed,
      predictedAgree,
      predictedDisagree: found.length - predictedAgree,
      byteIdentical,
      within2,
    },
    records,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { summary, records } = census(opts);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (opts.json) return;
  // Disagreement list: the observed form the prediction missed, or a re-draw that lost more than
  // two rows of the painted drawing. Numbers and an 8-character session prefix only -- no cell.
  const disagreements = records
    .filter((record) => record.form !== 'notfound'
      && (record.predicted !== record.form || record.identical < record.emitted - 2))
    .sort((a, b) => (a.sid === b.sid ? a.table - b.table : a.sid.localeCompare(b.sid)));
  for (const record of disagreements) {
    process.stdout.write(`${record.sid} table#${record.table} cols=${record.cols} `
      + `observed=${record.form} predicted=${record.predicted} identical=${record.identical}/${record.emitted}\n`);
  }
}

try {
  main();
} catch (error) {
  // The census is a report, not a test: an unexpected failure is printed on stderr and still
  // exits 0 (numbers only -- never a painted row or a cell).
  process.stderr.write(`claude-table-parity: ${error && error.message ? error.message : String(error)}\n`);
}
process.exitCode = 0;
