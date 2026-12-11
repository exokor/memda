#!/usr/bin/env node
'use strict';

// design-tag-lint.js.
//
// THE GATE for "the code describes itself, not a private design document". A "bare design tag" is a
// label that points at a design document the reader cannot open: work-package codes, acceptance ids,
// decision ids, section signs, round markers and coded ids, plus a date-stamped design-doc file name.
// None of them mean anything to an outside reader, so a comment, a test title, an identifier, a prose
// line or a file name that carries one is refused.
//
// It is a RATCHET, the same model as tools/machine-label-lint.js and tools/function-size-lint.js:
// today's tree still carries a large count (clean-up is still working through it), so the
// per-file counts live in lint/design-tag-baseline.json as `{ "<path>": <count> }`, and the lint fails
// only when a count RISES or a file not in the baseline carries a hit. Each clean-up pass lowers the
// baseline; a cleaned file leaves its entry stale, which the lint reports as `can tighten: <path>
// N -> M` (non-fatal, exactly like the other ratchets).
//
// The grammar is PORTED from an earlier scan (its masking lexer plus its HEADS /
// NON_TAGS table). This file is self-contained: it requires nothing from that scan, so the ratchet
// keeps working after its scratch directory is gone.
//
// Scope: the files git would commit (tracked plus untracked-not-ignored) under the config's roots (`packages`, `tools`, `tests`, `lint`, `docs`),
// minus `node_modules` and binaries. Every remaining file is read as it sits on disk — A4 split
// entries and their section files both counted (marking only which lines are generated), the way an
// earlier census read them, so this lint's count lines up with it. It deliberately
// does NOT go through tools/lib/a4-virtual.js: that needs `acorn` (absent from a bare tools checkout)
// and it refuses a test fixture whose style file is not on disk.
//
//   * a tag is a head, a dash and a number (the work-package shape), the same with a letter suffix,
//     a head plus an upper-case letter and a number (the decision shape), a no-dash form, a
//     §-section, an `A..B` / `A/B` range, an `R` + number round marker, or a dated design-doc
//     pointer ending in a `-2099-01-01.md` name;
//   * a tag inside a URL is never a tag (URLs are masked first);
//   * the built-in NON_TAGS table (encoding names, hash algorithms, `gpt-5`, RFC/CVE ids, hex
//     digests, CSS `h-4`) is never reported — those are functional ids, not design tags;
//   * `context` says where the hit is: comment, string, identifier, code, prose, generated;
//   * an identifier-shaped hit (`wp3Helper`, `getAC2State`) is only a hit when a boundary makes it
//     one — a bare `dir/wp3-reporting.test.js` is still a hit through the file-name scan.
//
// Exemptions (all from the config, each with a reason):
//   * `keptFiles`  — a whole file left alone (byte-pinned broker/protocol files, evaluation assets);
//   * `keptLines`  — one line of a file left alone (a tag that is only visible after decoding);
//   * `fixtures`   — the lint's own synthetic fixtures;
//   * `functionalIds` — token patterns that are functional ids, never design tags.
//
// Usage:
//   node tools/design-tag-lint.js [--config <cfg>]                    (check)
//   node tools/design-tag-lint.js [--config <cfg>] --report           (inventory: every hit)
//   node tools/design-tag-lint.js [--config <cfg>] --write-baseline [--allow-grow]  (regenerate)
//   node tools/design-tag-lint.js [--config <cfg>] --json             (machine output)
//
// --write-baseline rewrites the whole baseline from the current tree and REFUSES (leaving the file
// untouched) when an existing entry would grow or a new file would appear, unless --allow-grow is
// passed (only for the first bootstrap or an owner-approved regeneration). The baseline is a ratchet
// file: commit it alone. There is no changed-files mode: tools/machine-label-lint.js, the shape this
// copies, has none either — the ratchet judges the whole tree on every run.
//
// The same gate ALSO refuses a BARE REFERENCE to a private design document: a determiner form
// (`the design`, `this design doc`, `our design notes`, `that work package`) or the free forms
// (`design doc(s)`, `design document(s)`, `design note(s)`, `work package(s)` / `work-package(s)`),
// case-insensitive, over comments, strings and prose. It runs in the same pass, masks URLs the same
// way, and classifies `context` exactly like a tag. Obvious generic English (`by design`, `the design
// system`, `part of the design`, `frontend design`, `UI design`) is never reported; anything subtler
// goes in the config as a reasoned `bareRefAllow` entry (`{ path, line?, pattern? }`) or a reasoned
// `bareRefSkipPaths` glob (whole file). Its own ratchet lives in lint/design-ref-baseline.json (the
// same `{ "<path>": count }` shape), is written by the SAME `--write-baseline` run, and is reported
// with kind `bare-ref`.

const fs = require('node:fs');
const childProcess = require('child_process');
const path = require('node:path');

const TAG = '[design-tag-lint]';

/* ── masking lexer (ported from an earlier scanner's lexer; no private text) ─────────────────────── */

const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const HASH_EXT = Object.freeze({
  '.sh': 'sh', '.bash': 'sh', '.zsh': 'sh', '.ksh': 'sh', '.dash': 'sh',
  '.py': 'py', '.pyw': 'py', '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml',
});

/** The lexer language of a path (with shebang sniffing for an extension-less file). */
function langOf(filePath, text = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (JS_EXT.has(ext)) return 'js';
  if (ext === '.json' || ext === '.jsonc') return 'json';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml') return 'html';
  if (ext === '.css' || ext === '.scss' || ext === '.less') return 'css';
  if (Object.prototype.hasOwnProperty.call(HASH_EXT, ext)) return HASH_EXT[ext];
  if (ext === '' || ext === '.txt' || ext === '.log') {
    const first = String(text).split('\n', 1)[0] || '';
    if (/^#!.*\b(python[0-9.]*)\b/.test(first)) return 'py';
    if (/^#!.*\b(sh|bash|zsh|ksh|dash)\b/.test(first)) return 'sh';
  }
  return 'none';
}

// True when a `/` here can begin a regex literal (a `//` after `=` is a regex, after an identifier a
// division). Only has to keep a `//` inside a regex out of the comment spans.
function regexAllowed(prev) {
  if (prev === '') return true;
  return '(,=:[!&|?{};+-*%~^<>'.includes(prev);
}

function lexJs(text) {
  const spans = [];
  const n = text.length;
  let i = 0;
  let prev = '';
  while (i < n) {
    const c = text[i];
    const d = i + 1 < n ? text[i + 1] : '';
    if (c === '/' && d === '/') {
      const start = i;
      i += 2;
      while (i < n && text[i] !== '\n') i++;
      spans.push({ start, end: i, kind: 'comment' });
      continue;
    }
    if (c === '/' && d === '*') {
      const start = i;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      spans.push({ start, end: i, kind: 'comment' });
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === c) { i++; break; }
        if (text[i] === '\n') break;
        i++;
      }
      spans.push({ start, end: Math.min(i, n), kind: 'string' });
      prev = c;
      continue;
    }
    if (c === '`') {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '`') { i++; break; }
        i++;
      }
      spans.push({ start, end: Math.min(i, n), kind: 'string' });
      prev = '`';
      continue;
    }
    if (c === '/' && regexAllowed(prev)) {
      const start = i;
      i++;
      let cls = false;
      let closed = false;
      while (i < n) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '\n') break;
        if (ch === '[') cls = true;
        else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) { i++; closed = true; break; }
        i++;
      }
      if (closed) {
        while (i < n && /[a-z]/i.test(text[i])) i++;
        spans.push({ start, end: i, kind: 'string' });
        prev = '/';
        continue;
      }
      prev = '/';
      i = start + 1;
      continue;
    }
    if (c === '\n') prev = '';
    else if (!/\s/.test(c)) prev = c;
    i++;
  }
  return spans;
}

// jsonc: strings + `//` / `/* */`. No template literals or regex.
function lexJson(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    const d = i + 1 < n ? text[i + 1] : '';
    if (c === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '"') { i++; break; }
        if (text[i] === '\n') break;
        i++;
      }
      out.push({ start, end: Math.min(i, n), kind: 'string' });
      continue;
    }
    if (c === '/' && (d === '/' || d === '*')) {
      const start = i;
      if (d === '/') { i += 2; while (i < n && text[i] !== '\n') i++; }
      else { i += 2; while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++; i = Math.min(n, i + 2); }
      out.push({ start, end: i, kind: 'comment' });
      continue;
    }
    i++;
  }
  return out;
}

function lexCss(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    const d = i + 1 < n ? text[i + 1] : '';
    if (c === '/' && d === '*') {
      const start = i;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      out.push({ start, end: i, kind: 'comment' });
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === c) { i++; break; }
        if (text[i] === '\n') break;
        i++;
      }
      out.push({ start, end: Math.min(i, n), kind: 'string' });
      continue;
    }
    i++;
  }
  return out;
}

// `#` comments for sh/py/yaml. `mode` is 'py' or 'sh'/'yaml'/'toml'.
function lexHash(text, mode) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (mode === 'py' && (c === '"' || c === "'")) {
      const triple = text.slice(i, i + 3) === c + c + c;
      const start = i;
      if (triple) {
        i += 3;
        while (i < n && text.slice(i, i + 3) !== c + c + c) {
          if (text[i] === '\\') i += 2; else i++;
        }
        i = Math.min(n, i + 3);
      } else {
        i++;
        while (i < n) {
          if (text[i] === '\\') { i += 2; continue; }
          if (text[i] === c) { i++; break; }
          if (text[i] === '\n') break;
          i++;
        }
      }
      out.push({ start, end: Math.min(i, n), kind: 'string' });
      continue;
    }
    if (mode !== 'py' && (c === '"' || c === "'" || c === '`')) {
      const start = i;
      i++;
      while (i < n) {
        if (c !== "'" && text[i] === '\\') { i += 2; continue; }
        if (text[i] === c) { i++; break; }
        if (text[i] === '\n' && c !== '`') break;
        i++;
      }
      out.push({ start, end: Math.min(i, n), kind: 'string' });
      continue;
    }
    if (c === '#') {
      const prev = i > 0 ? text[i - 1] : '';
      const atWordStart = prev === '' || prev === '\n' || /\s/.test(prev) || ';|&('.includes(prev);
      const shellParam = mode !== 'py' && (prev === '$' || prev === '{');
      if ((mode === 'py' || atWordStart) && !shellParam) {
        const start = i;
        while (i < n && text[i] !== '\n') i++;
        out.push({ start, end: i, kind: 'comment' });
        continue;
      }
    }
    i++;
  }
  return out;
}

function lexHtmlComment(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (text.startsWith('<!--', i)) {
      const start = i;
      const end = text.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      out.push({ start, end: i, kind: 'comment' });
      continue;
    }
    i++;
  }
  return out;
}

// html: `<!-- -->` plus `<script>`/`<style>` bodies lexed as js/css and offset into the file.
function lexHtml(text) {
  const out = lexHtmlComment(text);
  const re = /<script\b[^>]*>|<style\b[^>]*>/gi;
  let m;
  while ((m = re.exec(text))) {
    const isScript = /^<script/i.test(m[0]);
    const inner = m.index + m[0].length;
    const closeTag = isScript ? '</script>' : '</style>';
    const close = text.toLowerCase().indexOf(closeTag, inner);
    const stop = close === -1 ? text.length : close;
    const body = text.slice(inner, stop);
    const sub = isScript ? lexJs(body) : lexCss(body);
    for (const s of sub) out.push({ start: inner + s.start, end: inner + s.end, kind: s.kind });
    re.lastIndex = stop;
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

const LEXERS = {
  js: lexJs,
  json: lexJson,
  css: lexCss,
  html: lexHtml,
  py: (t) => lexHash(t, 'py'),
  sh: (t) => lexHash(t, 'sh'),
  yaml: (t) => lexHash(t, 'yaml'),
  toml: (t) => lexHash(t, 'toml'),
  md: lexHtmlComment,
};

/** Comment/string spans of `text` in `lang`, as offset spans. */
function spansOf(text, lang) {
  const lex = LEXERS[lang];
  if (!lex) return [];
  return lex(String(text));
}

/* ── tag grammar (ported from an earlier scanner) ─────────────────────────────────────────────────── */

// Case-sensitive. One entry per head; longest alternation first.
const HEADS = [
  'PWP', 'GW', 'MF', 'DC', 'CP', 'KR', 'WI', 'TM', 'FU', 'OD', 'OQ', 'AC', 'WP',
  'R', 'S', 'T', 'G', 'U', 'W', 'I', 'C', 'B', 'E', 'N', 'A', 'K', 'Q', 'V', 'M', 'P', 'L', 'H', 'X', 'Z', 'J', 'D', 'F', 'O',
];
const H = `(?:${HEADS.join('|')})`;
const NUM = '\\d+(?:\\.\\d+)*';
const NSFX = '[a-z]?';
const NUMX = `${NUM}${NSFX}`;
// the core shapes: head+dash+number, head+dash+letter+number, head+dash+upper-letter, no-dash head+number
const ID_CORE = `(?:${H}-(?:[A-Z]\\d+|${NUMX})|WP${NUMX}|WP-[A-Z])`;
// ranges (A..B) and slashes (A/B), with or without a repeated head
const TAIL_ITEM = `(?:${H}-?(?:[A-Z]\\d+|${NUMX})|${NUMX}|[a-z](?![\\w]))`;
const ID_TAIL = `(?:(?:\\.\\.|\\/)(?:${TAIL_ITEM}))*`;
// §n(.n)*[a-z]? with / and .. sequences
const SEC = '§\\s?\\d+(?:\\.\\d+)*[a-z]?(?:(?:\\/|\\.\\.)§?\\d+(?:\\.\\d+)*[a-z]?)*';
// dated design-doc file name
const DOC = '(?:\\.{1,2}\\/)?(?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9][A-Za-z0-9_-]*-20\\d\\d-[01]\\d-[0-3]\\d\\.(?:html|md)(?:#[\\w-]+(?:\\.[\\w-]+)*)?';
const ROUND = 'R\\d+';

const ID_SRC = `${ID_CORE}${ID_TAIL}`;
const TAG_SRC = `(?:${DOC}|${SEC}|${ID_SRC})`;

// Boundary guards: a tag never starts in the middle of a word, and never runs into one.
const LB = '(?<![\\w§.\\/-])';
const LA = '(?![\\w-])';

const TAG_G = new RegExp(LB + TAG_SRC + LA, 'g');
const ROUND_G = new RegExp(LB + ROUND + LA, 'g');
const TAG_FULL = new RegExp(`^(?:${TAG_SRC})$`);
const DOC_FULL = new RegExp(`^${DOC}$`);
const ROUND_FULL = new RegExp(`^${ROUND}$`);

// Things that LOOK like tags but are never design tags and must never be reported.
const NON_TAGS = new Set(['p-256', 'p-384', 'p-521',
  'utf-8', 'utf-16', 'utf-32', 'sha-1', 'sha-256', 'sha-512', 'iso-8601', 'gpt-4', 'gpt-5',
  'glm-4', 'glm-5', 'fnv-1a', 'es-2020', 'es-6', 't0', 't1', 'v12', 'l1', 'l2', 'l3',
  'md5', 'aes-256', 'base64',
]);
const NON_TAG_PATTERNS = [
  /^rfc-?\d+$/i,            // RFC 2606 / RFC-2606
  /^cve-\d+/i,              // CVE-2021-44228
  /^x-[a-z][a-z0-9-]*$/i,   // X-Forwarded-For style header names
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[0-9a-f]{7,}$/i,        // long hex digest
  /^h-?\d+$/,               // CSS utility class h-4 / h4 (lowercase only)
  /^-\d+$/,                 // a negative number
];

function isNonTag(tok) {
  const t = String(tok);
  if (NON_TAGS.has(t.toLowerCase())) return true;
  for (const re of NON_TAG_PATTERNS) if (re.test(t)) return true;
  return false;
}

// URLs are masked before any tag match (a tag inside a URL is never a design tag).
const URL_G = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"'`)\]}]+/gi;

function maskUrls(text) {
  return text.replace(URL_G, (m) => m.replace(/[^\n]/g, '\u0000'));
}

/** The head a token reports under, for the summary. */
function tokenHead(tok) {
  const t = String(tok);
  if (t.startsWith('§')) return '§';
  if (DOC_FULL.test(t)) return 'doc';
  if (ROUND_FULL.test(t)) return 'R';
  const m = /^([A-Za-z]+)/.exec(t);
  return m ? m[1].toUpperCase() : t[0];
}

/** Non-token tags in `line` (already URL-masked), as `{token, index}`. */
function findTags(line, { includeRound = false } = {}) {
  const out = [];
  const seen = new Set();
  TAG_G.lastIndex = 0;
  let m;
  while ((m = TAG_G.exec(line))) {
    if (isNonTag(m[0])) continue;
    const key = `${m.index}:${m[0]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ token: m[0], index: m.index });
  }
  if (includeRound) {
    ROUND_G.lastIndex = 0;
    while ((m = ROUND_G.exec(line))) {
      if (isNonTag(m[0])) continue;
      const key = `${m.index}:${m[0]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ token: m[0], index: m.index });
    }
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

// Identifier matcher: a tag core embedded in a code word (wp3Helper, getAC2State, wp3_helper).
// Single-letter heads in an embedded/no-dash form (a4, v2, x86, p2) are version suffixes and
// architecture names, not design tags; a single-letter head still matches in the main grammar.
const IDENT_HEADS = HEADS.filter((h) => h.length >= 2);
function ciHead(h) { return h.split('').map((c) => `[${c}${c.toLowerCase()}]`).join(''); }
const H_CI = `(?:${IDENT_HEADS.map(ciHead).join('|')})`;
const IDENT_G = new RegExp(`${H_CI}-?\\d+(?:\\.\\d+)*[a-z]?(?:-[A-Z]\\d+)?`, 'g');

function findIdentifiers(line) {
  const out = [];
  IDENT_G.lastIndex = 0;
  let m;
  while ((m = IDENT_G.exec(line))) {
    const tok = m[0];
    if (isNonTag(tok)) continue;
    const before = m.index > 0 ? line[m.index - 1] : '';
    const after = line[m.index + tok.length] || '';
    const wordStartCamel = !/[\w]/.test(before) && /[A-Z_]/.test(after);
    const camelBoundary = /[a-z0-9]/.test(before) && /^[A-Z]/.test(tok);
    if (!wordStartCamel && !camelBoundary) continue;
    out.push({ token: tok, index: m.index });
  }
  return out;
}

// Case-insensitive tag cores inside a repo-relative path (directory and file names).
function segIsTag(tok) {
  const t = tok;
  const m = new RegExp(`^(?:${H_CI})-?\\d+(?:\\.\\d+)*[a-z]?`).exec(t)
    || new RegExp(`^(?:${H_CI})-[A-Z]\\d+`).exec(t);
  if (!m) return false;
  if (m[0].length === t.length) return true;
  return /[A-Z_]/.test(t[m[0].length]);
}

function pathTags(rel) {
  const out = new Set();
  for (const seg of String(rel).split(/[\\/]/)) {
    for (const tok of seg.split(/[^A-Za-z0-9]+/)) {
      if (!tok) continue;
      if (isNonTag(tok)) continue;
      if (segIsTag(tok)) out.add(tok);
    }
  }
  return [...out];
}

/* ── per-file scan ─────────────────────────────────────────────────────────────────────────────── */

const COMMENT_EXT = new Set(['.js', '.cjs', '.mjs', '.ts', '.html', '.htm', '.css', '.md', '.sh', '.bash', '.py', '.yml', '.yaml', '.toml']);
const CODE_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.sh', '.bash', '.zsh', '.ksh', '.yml', '.yaml', '.toml', '.css', '.scss', '.less', '.json', '.jsonc']);

function lineIndexOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineOf = (off) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  return { starts, lineOf };
}

function generatedRanges(lines) {
  const set = new Set();
  let inside = false;
  lines.forEach((l, k) => {
    if (l.includes('GENERATED:BEGIN')) inside = true;
    if (inside) set.add(k + 1);
    if (l.includes('GENERATED:END')) inside = false;
  });
  return set;
}

function isSplitGeneratedFile(text) {
  const head = text.split('\n', 5).join('\n');
  return /@a4-(?:link|section|prelude|epilogue)-begin/.test(head) && /split-section\.js/.test(head);
}

// The shared per-file index both detectors read: the lines, the generated-line set, the
// comment/string spans per line, and whether the file is a code family (so a span-less line is
// `code` rather than `prose`).
function contextIndex(rel, text) {
  const lines = text.split('\n');
  const gen = isSplitGeneratedFile(text) ? new Set(lines.map((_, k) => k + 1)) : generatedRanges(lines);
  const lang = langOf(rel, text);
  const spans = spansOf(text, lang);
  const { lineOf } = lineIndexOf(text);
  const kindsByLine = new Map();
  for (const sp of spans) {
    const end = Math.min(sp.end, text.length);
    if (end <= sp.start) continue;
    const l0 = lineOf(sp.start);
    const l1 = lineOf(Math.max(sp.start, end - 1));
    for (let l = l0; l <= l1; l++) {
      const arr = kindsByLine.get(l) || [];
      arr.push(sp.kind);
      kindsByLine.set(l, arr);
    }
  }
  const codeFamily = CODE_EXT.has(path.extname(rel).toLowerCase());
  return { lines, gen, kindsByLine, codeFamily };
}

/**
 * Every design-tag hit in one file, as `{line, tokens, context}`. `line: 0` is a file-name hit.
 * A line with any hit is one row (matching the earlier scan's granularity).
 *
 * @param {string} rel  repository-relative path
 * @param {string} text the file's text
 */
function findHits(rel, text) {
  const { lines, gen, kindsByLine, codeFamily } = contextIndex(rel, text);
  const rows = [];
  const pathTokens = pathTags(rel);
  if (pathTokens.length) rows.push({ line: 0, tokens: pathTokens, context: 'identifier' });

  const maskedLines = maskUrls(text).split('\n');
  for (let k = 0; k < lines.length; k++) {
    const line = maskedLines[k];
    const ln = k + 1;
    const kinds = kindsByLine.get(ln) || [];
    const inComment = kinds.includes('comment');
    const inString = kinds.includes('string');
    const found = findTags(line, { includeRound: inComment });
    const idents = (inComment || inString) ? [] : findIdentifiers(line);
    if (!found.length && !idents.length) continue;
    let context;
    if (gen.has(ln)) context = 'generated';
    else if (idents.length) context = 'identifier';
    else if (inComment) context = 'comment';
    else if (inString) context = 'string';
    else context = codeFamily ? 'code' : 'prose';
    const tokens = [...new Set([...found.map((f) => f.token), ...idents.map((f) => f.token)])];
    rows.push({ line: ln, tokens, context });
  }
  return rows;
}

/* ── bare-reference detector ───────────────────────────────────────────────────────────────────── */

// A "bare reference" points the reader at a design document the public tree does not ship. Two
// shapes, case-insensitive: a determiner form (`the design`, `this design doc`, `our design notes`,
// `that work package`) and the free forms (`design doc(s)`, `design document(s)`, `design note(s)`,
// `work package(s)` / `work-package(s)`). The long spelling shares the noun family, so the free form
// accepts `design document(s)` as well as `design doc(s)`.
const BARE_NOUN = 'design(?:\\s+(?:docs?|documents?|notes?))?|work[\\s-]packages?';
const BARE_DET_G = new RegExp(`\\b(?:the|this|that|its|our)(?:\\s+own)?\\s+(?:${BARE_NOUN})\\b`, 'gi');
const BARE_FREE_G = new RegExp('\\b(?:design\\s+(?:docs?|documents?|notes?)|work[\\s-]packages?)\\b', 'gi');

// Obvious generic English that is never a doc pointer. Deliberately short: anything subtler belongs
// in the config's `bareRefAllow` / `bareRefSkipPaths`, each with a reason. `by design` is not listed
// because the grammar never matches it (it has no determiner, and a bare `design` is not a free form).
const BARE_REF_CRAFT = new Set(['frontend', 'front-end', 'ui', 'ux', 'visual', 'interaction', 'graphic', 'product', 'industrial', 'interior']);

/** True for a match that is ordinary English rather than a pointer at a design document. */
function isGenericBareRef(line, index, token) {
  const after = line.slice(index + token.length);
  const next = (/^\s+([A-Za-z][A-Za-z-]*)/.exec(after) || [])[1] || '';
  if (/^systems?$/i.test(next)) return true;                // "the design system"
  const before = line.slice(0, index);
  if (/\bpart\s+of\s+$/i.test(before)) return true;         // "part of the design"
  const prev = (/\b([A-Za-z][A-Za-z-]*)\s+$/.exec(before) || [])[1] || '';
  if (BARE_REF_CRAFT.has(prev.toLowerCase())) return true;  // "frontend design", "UI design notes"
  return false;
}

/** The bare-reference phrases in one line (already URL-masked), left to right, non-overlapping. */
function matchBareRefs(line) {
  const found = [];
  BARE_DET_G.lastIndex = 0;
  let m;
  while ((m = BARE_DET_G.exec(line))) found.push({ index: m.index, token: m[0] });
  BARE_FREE_G.lastIndex = 0;
  while ((m = BARE_FREE_G.exec(line))) {
    // A free form inside a determiner match ("design doc" in "the design doc") is the same hit.
    if (found.some((f) => m.index >= f.index && m.index < f.index + f.token.length)) continue;
    found.push({ index: m.index, token: m[0] });
  }
  found.sort((a, b) => a.index - b.index);
  return found.filter((f) => !isGenericBareRef(line, f.index, f.token)).map((f) => f.token);
}

/**
 * Every bare-reference hit in one file, as `{line, tokens, context, kind, lineText}`. `line: 0` is
 * never used (a path name is not a bare reference). `context` is classified exactly like a tag; a
 * `code` line is dropped, so a reference counts only in a comment, a string, prose or generated text.
 *
 * @param {string} rel  repository-relative path
 * @param {string} text the file's text
 */
function findBareRefs(rel, text) {
  const { lines, gen, kindsByLine, codeFamily } = contextIndex(rel, text);
  const maskedLines = maskUrls(text).split('\n');
  const rows = [];
  for (let k = 0; k < lines.length; k++) {
    const line = maskedLines[k];
    const tokens = matchBareRefs(line);
    if (!tokens.length) continue;
    const ln = k + 1;
    const kinds = kindsByLine.get(ln) || [];
    let context;
    if (gen.has(ln)) context = 'generated';
    else if (kinds.includes('comment')) context = 'comment';
    else if (kinds.includes('string')) context = 'string';
    else context = codeFamily ? 'code' : 'prose';
    if (context === 'code') continue;
    rows.push({ line: ln, tokens, context, kind: 'bare-ref', lineText: line });
  }
  return rows;
}

/* ── config ────────────────────────────────────────────────────────────────────────────────────── */

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

/** A config glob (`*` = any run inside one path segment, `**` = any run) -> RegExp. */
function globRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i += 1; } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else out += char.replace(/[.+^${}()|[\]\\]/, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const globCache = new Map();
function matchesGlob(rel, pattern) {
  let re = globCache.get(pattern);
  if (!re) { re = globRegex(pattern); globCache.set(pattern, re); }
  return re.test(rel);
}

function matchesAny(rel, patterns) {
  return (Array.isArray(patterns) ? patterns : []).some((pattern) => matchesGlob(rel, String(pattern)));
}

// An exact path, a directory prefix, or a glob — the same "exclude entry forms" machine-label-lint
// uses, so a config reads the same way in both tools.
function isExcludedPath(rel, excludes) {
  const parts = rel.split('/');
  return (Array.isArray(excludes) ? excludes : []).some((raw) => {
    const pattern = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!pattern) return false;
    if (/[*?]/.test(pattern)) return matchesGlob(rel, pattern);
    if (pattern.includes('/')) return rel === pattern || rel.startsWith(`${pattern}/`);
    return parts.includes(pattern);
  });
}

function loadConfig(args) {
  // The config is optional: with no --config this reads lint/design-tag.config.json beside the tool's
  // own repo root, so `node tools/design-tag-lint.js` works from any directory.
  const requested = option(args, '--config') || path.join(__dirname, '..', 'lint', 'design-tag.config.json');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  // Every bare-ref exemption must carry a reason, so the list reads as decisions, not defaults.
  for (const key of ['bareRefAllow', 'bareRefSkipPaths']) {
    for (const entry of Array.isArray(config[key]) ? config[key] : []) {
      if (!entry || typeof entry !== 'object' || typeof entry.reason !== 'string' || !entry.reason.trim()) {
        throw new Error(`${configPath}: every ${key} entry needs a reason: ${JSON.stringify(entry)}`);
      }
    }
  }
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'design-tag-baseline.json');
  const bareRefBaselinePath = path.resolve(configDir, config.bareRefBaselinePath || 'design-ref-baseline.json');
  return { config, projectRoot, baselinePath, bareRefBaselinePath, configPath };
}

/** The exemption globs a config declares, as one list. */
function exemptGlobs(config) {
  const files = (Array.isArray(config.keptFiles) ? config.keptFiles : []).map((e) => (typeof e === 'string' ? e : e.path));
  return [...files, ...(Array.isArray(config.fixtures) ? config.fixtures : [])].filter(Boolean);
}

function isExemptFile(rel, config) {
  return matchesAny(rel, exemptGlobs(config));
}

/** The line numbers a config keeps out of the count for one file. */
function keptLinesFor(rel, config) {
  const set = new Set();
  for (const entry of Array.isArray(config.keptLines) ? config.keptLines : []) {
    if (entry && entry.path === rel && Number.isInteger(entry.line)) set.add(entry.line);
  }
  return set;
}

/** Token patterns that are functional ids, never design tags. Memoized per config object. */
const idCache = new WeakMap();
function functionalIdRegexes(config) {
  if (idCache.has(config)) return idCache.get(config);
  const out = [];
  for (const entry of Array.isArray(config.functionalIds) ? config.functionalIds : []) {
    const source = typeof entry === 'string' ? entry : entry && entry.pattern;
    if (!source) continue;
    try { out.push(new RegExp(source)); } catch { /* expected: an invalid pattern matches nothing */ }
  }
  idCache.set(config, out);
  return out;
}

/* ── bare-reference exemptions (config) ────────────────────────────────────────────────────────── */

// `bareRefSkipPaths`: whole files left alone (a glob, or `{ path, reason }`). `bareRefAllow`: one hit
// left alone — `{ path, line?, pattern?, reason }`, where `line` is an exact line number and
// `pattern` is a case-insensitive regex tested against the (URL-masked) line; an entry with no line
// and no pattern exempts the whole file. `path` may be exact, a directory prefix, or a glob, and an
// entry with no `path` applies to every file.

function bareRefSkipGlobs(config) {
  return (Array.isArray(config.bareRefSkipPaths) ? config.bareRefSkipPaths : [])
    .map((entry) => entry && entry.path)
    .filter(Boolean);
}

function isBareRefExemptFile(rel, config) {
  return matchesAny(rel, bareRefSkipGlobs(config));
}

function bareRefEntryMatchesPath(rel, pattern) {
  if (!pattern) return true;
  if (/[*?]/.test(pattern)) return matchesGlob(rel, pattern);
  return rel === pattern || rel.startsWith(`${pattern}/`);
}

/** True when a `bareRefAllow` entry exempts this one hit. */
function isBareRefExemptHit(rel, row, config) {
  for (const entry of Array.isArray(config.bareRefAllow) ? config.bareRefAllow : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (!bareRefEntryMatchesPath(rel, entry.path)) continue;
    if (Number.isInteger(entry.line)) {
      if (entry.line === row.line) return true;
      continue;
    }
    if (entry.pattern) {
      try {
        if (new RegExp(entry.pattern, 'i').test(row.lineText || '')) return true;
      } catch { /* expected: an invalid exemption pattern matches nothing */ }
      continue;
    }
    return true;
  }
  return false;
}

/** The hits the bare-reference ratchet counts in one file: the `bareRefAllow` rows dropped. */
function countedBareRefs(rel, rows, config) {
  if (!Array.isArray(config.bareRefAllow) || !config.bareRefAllow.length) return rows;
  return rows.filter((row) => !isBareRefExemptHit(rel, row, config));
}

function bareCountsOf(files, config) {
  const counts = {};
  for (const [rel, rows] of files) {
    if (isBareRefExemptFile(rel, config)) continue;
    const n = countedBareRefs(rel, rows, config).length;
    if (n) counts[rel] = n;
  }
  return counts;
}

/* ── the tree ──────────────────────────────────────────────────────────────────────────────────── */

const MAX_BYTES = 8 * 1024 * 1024;

function isBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// The files git would commit: tracked plus untracked-but-not-ignored, so gitignored runner output
// (`tests/.results/`, scratch) never counts, while a brand-new file is checked before it is added.
// Returns null outside a git checkout (a test fixture tree), where the plain walk below applies.
function gitListedFiles(projectRoot, roots) {
  const clean = (Array.isArray(roots) && roots.length ? roots : ['.'])
    .map((root) => String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '') || '.');
  const res = childProcess.spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...clean], {
    cwd: projectRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout.split('\0').filter(Boolean);
}

function collectFiles(projectRoot, roots, excludes) {
  const listed = gitListedFiles(projectRoot, roots);
  if (listed) {
    return [...new Set(listed)]
      .filter((rel) => !rel.split('/').some((part) => part === 'node_modules' || part === '.git'))
      .filter((rel) => !isExcludedPath(rel, excludes) && path.posix.basename(rel) !== 'package-lock.json')
      .filter((rel) => { try { return fs.statSync(path.join(projectRoot, rel)).isFile(); } catch (err) { if (err && err.code === 'ENOENT') return false; throw err; } })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(projectRoot, full).split(path.sep).join('/');
      if (isExcludedPath(rel, excludes)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name !== 'package-lock.json') out.push(rel);
    }
  };
  for (const root of Array.isArray(roots) && roots.length ? roots : ['.']) {
    const clean = String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    const full = path.join(projectRoot, clean);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isDirectory()) walk(full);
    else if (fs.statSync(full).isFile()) out.push(clean);
  }
  return out;
}

/**
 * Scan the configured roots.
 *
 * @returns {{
 *   files: Map<string, Array<{line: number, tokens: string[], context: string}>>,
 *   bareFiles: Map<string, Array<{line: number, tokens: string[], context: string, kind: string}>>,
 *   unreadable: string[],
 * }}
 */
function scanTree({ config, projectRoot }) {
  const files = new Map();
  const bareFiles = new Map();
  const unreadable = [];
  const rels = collectFiles(projectRoot, config.roots, config.exclude);
  for (const rel of rels) {
    const abs = path.join(projectRoot, rel);
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (error) {
      unreadable.push(`${rel}: ${error.message}`);
      continue;
    }
    if (isBinary(buf)) continue;
    const text = buf.toString('utf8');
    if (text.length > MAX_BYTES) continue;
    const rows = findHits(rel, text);
    if (rows.length) files.set(rel, rows);
    const bare = findBareRefs(rel, text);
    if (bare.length) bareFiles.set(rel, bare);
  }
  return { files, bareFiles, unreadable };
}

/* ── baseline + check ──────────────────────────────────────────────────────────────────────────── */

function readBaseline(file, label = 'design-tag') {
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error(`invalid ${label} baseline: ${file}`);
  }
  return parsed;
}

/** The hits the ratchet counts in one file: kept lines dropped, functional-id tokens dropped. */
function countedHits(rel, rows, config) {
  const kept = keptLinesFor(rel, config);
  const ids = functionalIdRegexes(config);
  if (!kept.size && !ids.length) return rows;
  const out = [];
  for (const row of rows) {
    if (row.line > 0 && kept.has(row.line)) continue;
    const tokens = ids.length ? row.tokens.filter((tok) => !ids.some((re) => re.test(tok))) : row.tokens;
    if (!tokens.length) continue;
    out.push(tokens === row.tokens ? row : { ...row, tokens });
  }
  return out;
}

function countsOf(files, config) {
  const counts = {};
  for (const [rel, rows] of files) {
    if (isExemptFile(rel, config)) continue;
    const n = countedHits(rel, rows, config).length;
    if (n) counts[rel] = n;
  }
  return counts;
}

function hitLabel(row) {
  return row.tokens.join(', ');
}

function check({ counts, files, config, baseline }) {
  const failures = [];
  const stale = [];
  const ceilings = baseline.files;
  for (const rel of Object.keys(counts).sort()) {
    const count = counts[rel];
    const ceiling = ceilings[rel];
    const where = countedHits(rel, files.get(rel) || [], config)
      .map((row) => `${rel}:${row.line} ${hitLabel(row)}`).join(', ');
    if (ceiling === undefined) {
      failures.push(`${rel}: ${count} design-tag hit(s) and the file is not in the baseline (${where})`);
    } else if (count > Number(ceiling)) {
      failures.push(`${rel}: ${count} design-tag hit(s) exceeds baseline ceiling ${ceiling} (delta +${count - Number(ceiling)}) — ${where}`);
    } else if (count < Number(ceiling)) {
      stale.push(`${rel} ${ceiling}->${count}`);
    }
  }
  for (const rel of Object.keys(ceilings).sort()) {
    if (!Object.prototype.hasOwnProperty.call(counts, rel)) stale.push(`${rel} ${ceilings[rel]}->0`);
  }
  return { failures, stale };
}

/** The next baseline document and the growth it would introduce, without writing anything. */
function planBaseline(counts, baseline) {
  const growth = [];
  const next = {};
  for (const rel of Object.keys(counts).sort()) {
    next[rel] = counts[rel];
    const existing = baseline.files[rel];
    if (existing === undefined) growth.push(`${rel}: new file with ${counts[rel]} hit(s)`);
    else if (counts[rel] > Number(existing)) growth.push(`${rel}: grew ${existing} -> ${counts[rel]}`);
  }
  return { next, growth };
}

function writeBaselineFile(file, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, files: next }, null, 2)}\n`);
}

function writeBaseline({ counts, baseline, baselinePath, allowGrow }) {
  const { next, growth } = planBaseline(counts, baseline);
  if (growth.length && !allowGrow && fs.existsSync(baselinePath)) {
    throw new Error(`baseline write aborted (baseline unchanged); counts may not rise, pass --allow-grow only for the first bootstrap or an owner-approved regeneration:\n  - ${growth.join('\n  - ')}`);
  }
  writeBaselineFile(baselinePath, next);
  return next;
}

/** The bare-reference ratchet: the same arithmetic as `check`, over the ref counts and baseline. */
function checkBareRefs({ counts, files, config, baseline }) {
  const failures = [];
  const stale = [];
  const ceilings = baseline.files;
  for (const rel of Object.keys(counts).sort()) {
    const count = counts[rel];
    const ceiling = ceilings[rel];
    const where = countedBareRefs(rel, files.get(rel) || [], config)
      .map((row) => `${rel}:${row.line} ${row.tokens.join(', ')}`).join(', ');
    if (ceiling === undefined) {
      failures.push(`${rel}: ${count} bare design reference(s) and the file is not in the baseline (${where})`);
    } else if (count > Number(ceiling)) {
      failures.push(`${rel}: ${count} bare design reference(s) exceeds baseline ceiling ${ceiling} (delta +${count - Number(ceiling)}) — ${where}`);
    } else if (count < Number(ceiling)) {
      stale.push(`${rel} ${ceiling}->${count}`);
    }
  }
  for (const rel of Object.keys(ceilings).sort()) {
    if (!Object.prototype.hasOwnProperty.call(counts, rel)) stale.push(`${rel} ${ceilings[rel]}->0`);
  }
  return { failures, stale };
}

/* ── report ────────────────────────────────────────────────────────────────────────────────────── */

// The inventory prints EVERY hit the grammar finds — including one inside an exempt file — so its
// line count lines up with the earlier scan on the same tree. Exempt-file rows are marked;
// they are not ratcheted (countsOf skips them).
function report({ files, config }) {
  let total = 0;
  const rows = [...files.keys()].sort();
  for (const rel of rows) {
    const exempt = isExemptFile(rel, config) ? '  (exempt file)' : '';
    for (const row of files.get(rel)) {
      total += 1;
      const where = row.line === 0 ? `${rel}:0` : `${rel}:${row.line}`;
      process.stdout.write(`  ${where}  ${hitLabel(row)}  (${row.context})${exempt}\n`);
    }
  }
  process.stdout.write(`${TAG} inventory: ${total} hit(s) across ${rows.length} file(s)\n`);
  return total;
}

// The bare-reference inventory: the same shape, with the hit's kind marked so a reader can tell a
// `bare-ref` row from a tag row. Exempt files are marked and not ratcheted (bareCountsOf skips them).
function reportBareRefs({ files, config }) {
  let total = 0;
  const rows = [...files.keys()].sort();
  for (const rel of rows) {
    const exempt = isBareRefExemptFile(rel, config) ? '  (exempt file)' : '';
    for (const row of files.get(rel)) {
      total += 1;
      process.stdout.write(`  ${rel}:${row.line}  ${row.tokens.join(', ')}  (${row.context})  ${row.kind}${exempt}\n`);
    }
  }
  process.stdout.write(`${TAG} inventory: ${total} bare-ref hit(s) across ${rows.length} file(s)\n`);
  return total;
}

/* ── CLI ───────────────────────────────────────────────────────────────────────────────────────── */

// The examples are built at RUN TIME so this file itself holds no bare tag and no bare reference
// (and stays scannable by its own gate).
const EXAMPLE_LABEL = 'W' + 'P' + '-' + '3';
const EXAMPLE_BARE = ['the', 'design', 'doc'].join(' ');
const HINT = `describe what the code does instead of naming the design-doc label (for example, write 'the retry gate' instead of '${EXAMPLE_LABEL}'). If the label is a functional id, add it to lint/design-tag.config.json functionalIds; if the whole file is byte-pinned, add it to keptFiles. The baseline only goes down — never raise it to fit.`;
const HINT_BARE = `say what the code does instead of pointing at a private design document (for example, write 'the retry gate' instead of '${EXAMPLE_BARE}'). Obvious generic English is already exempt; a real one-off goes in lint/design-tag.config.json bareRefAllow with a reason, and a file whose text is about design as a craft goes in bareRefSkipPaths. The bare-ref baseline only goes down — never raise it to fit.`;

function totalOf(counts) {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

function main() {
  const args = process.argv.slice(2);
  const ctx = loadConfig(args);
  const { files, bareFiles, unreadable } = scanTree(ctx);
  for (const line of unreadable) process.stderr.write(`${TAG} warning: skipped unreadable file ${line}\n`);
  const counts = countsOf(files, ctx.config);
  const bareCounts = bareCountsOf(bareFiles, ctx.config);
  const baseline = readBaseline(ctx.baselinePath, 'design-tag');
  const bareBaseline = readBaseline(ctx.bareRefBaselinePath, 'design-ref');
  const relPath = (file) => path.relative(process.cwd(), file) || file;

  if (args.includes('--json')) {
    const bareRefHits = {};
    for (const [rel, rows] of bareFiles) {
      bareRefHits[rel] = rows.map(({ line, tokens, context, kind }) => ({ line, tokens, context, kind }));
    }
    process.stdout.write(`${JSON.stringify({ counts, hits: Object.fromEntries(files), bareRefCounts: bareCounts, bareRefHits }, null, 2)}\n`);
    return;
  }
  if (args.includes('--write-baseline')) {
    const allowGrow = args.includes('--allow-grow');
    const tagPlan = planBaseline(counts, baseline);
    const refPlan = planBaseline(bareCounts, bareBaseline);
    const growth = [
      ...tagPlan.growth.map((g) => `design-tag ${g}`),
      ...refPlan.growth.map((g) => `design-ref ${g}`),
    ];
    if (growth.length && !allowGrow && (fs.existsSync(ctx.baselinePath) || fs.existsSync(ctx.bareRefBaselinePath))) {
      throw new Error(`baseline write aborted (both baselines unchanged); counts may not rise, pass --allow-grow only for the first bootstrap or an owner-approved regeneration:\n  - ${growth.join('\n  - ')}`);
    }
    writeBaselineFile(ctx.baselinePath, tagPlan.next);
    writeBaselineFile(ctx.bareRefBaselinePath, refPlan.next);
    process.stdout.write(`${TAG} wrote ${Object.keys(tagPlan.next).length} entries (${totalOf(tagPlan.next)} hit(s)) to ${relPath(ctx.baselinePath)}\n`);
    process.stdout.write(`${TAG} wrote ${Object.keys(refPlan.next).length} bare-ref entries (${totalOf(refPlan.next)} hit(s)) to ${relPath(ctx.bareRefBaselinePath)}\n`);
    return;
  }
  if (args.includes('--report')) {
    report({ files, config: ctx.config });
    reportBareRefs({ files: bareFiles, config: ctx.config });
    return;
  }

  const tag = check({ counts, files, config: ctx.config, baseline });
  const ref = checkBareRefs({ counts: bareCounts, files: bareFiles, config: ctx.config, baseline: bareBaseline });
  for (const line of tag.stale) process.stdout.write(`can tighten: ${line}\n`);
  if (tag.stale.length) process.stdout.write(`${TAG} run --write-baseline to tighten the baseline (${tag.stale.length} stale entr${tag.stale.length === 1 ? 'y' : 'ies'})\n`);
  for (const line of ref.stale) process.stdout.write(`can tighten (bare-ref): ${line}\n`);
  if (ref.stale.length) process.stdout.write(`${TAG} run --write-baseline to tighten the bare-ref baseline (${ref.stale.length} stale entr${ref.stale.length === 1 ? 'y' : 'ies'})\n`);
  if (tag.failures.length || ref.failures.length) {
    process.stderr.write(`${TAG} failed\n`);
    for (const line of tag.failures) process.stderr.write(`  - ${line}\n`);
    for (const line of ref.failures) process.stderr.write(`  - ${line}\n`);
    process.stderr.write(`  hint: ${HINT}\n`);
    if (ref.failures.length) process.stderr.write(`  hint (bare-ref): ${HINT_BARE}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${TAG} ok (${totalOf(counts)} baselined hit(s) across ${Object.keys(counts).length} file(s))\n`);
  process.stdout.write(`${TAG} ok (${totalOf(bareCounts)} baselined bare-ref hit(s) across ${Object.keys(bareCounts).length} file(s))\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${TAG} error: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  HEADS,
  NON_TAGS,
  NON_TAG_PATTERNS,
  isNonTag,
  findTags,
  findIdentifiers,
  pathTags,
  segIsTag,
  langOf,
  spansOf,
  findHits,
  contextIndex,
  matchBareRefs,
  isGenericBareRef,
  findBareRefs,
  BARE_REF_CRAFT,
  collectFiles,
  scanTree,
  countsOf,
  countedHits,
  bareCountsOf,
  countedBareRefs,
  isBareRefExemptFile,
  isBareRefExemptHit,
  isExemptFile,
  loadConfig,
  matchesGlob,
  matchesAny,
  isExcludedPath,
  readBaseline,
  check,
  checkBareRefs,
  planBaseline,
  writeBaseline,
  writeBaselineFile,
  report,
  reportBareRefs,
  EXAMPLE_LABEL,
  EXAMPLE_BARE,
  HINT,
  HINT_BARE,
};
