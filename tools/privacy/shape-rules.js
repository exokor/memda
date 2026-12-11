'use strict';

// tools/privacy/shape-rules.js -- the `shape` engine check.
//
// The check looks for the SHAPE of unpublished working material inside text that is about to be
// published: a dated doc file name, an ISO date sitting in a comment, a coordination id, a
// work label, a provenance phrase, or a long quoted sentence. It is deliberately value-free -- no
// function here carries a matched string out of the module -- and its `rank` tier is advisory only:
// `rank` hits are reported for a reader, never for a verdict, and never change an exit code.
//
// The rule table is data (`RULES`). `spansOf` is a small masking lexer that marks the comment and
// string regions of a source file, so a rule that only makes sense in a comment is not fired by the
// same characters inside a string (and the other way round). A language the lexer does not know masks
// nothing: then only the `any`-scope rules run, against whole lines.

const CHECK_ID = 'shape';

// severity is not carried here: a `block` hit is rendered as an ordinary finding by the engine and a
// `rank` hit travels in the report's `rank` list. `precision` is the rule's prior quality, kept for a
// reader; nothing in this module scores or suppresses a hit by it.
const RULES = [
  {
    id: 'dated-design-doc',
    tier: 'block',
    scope: 'any',
    re: /\b[a-z0-9][a-z0-9-]{3,}-20\d\d-[01]\d-[0-3]\d(?:\.html|\.md)\b/i,
    precision: 0.6,
  },
  {
    id: 'comment-iso-date',
    tier: 'block',
    scope: 'comment',
    re: /\b20(?:2[4-9])-(?:0[1-9]|1[0-2])-[0-3]\d\b/,
    precision: 0.64,
  },
  {
    id: 'coordination-id',
    tier: 'rank',
    scope: 'any',
    re: /\b(?:rul|ses|prg|lane|job|thr|grant)_[0-9a-f]{12,}\b/,
    precision: 0.43,
  },
  {
    id: 'work-label',
    tier: 'rank',
    scope: 'comment',
    re: /\b(?:WP|AC|OQ|D|R)-\d+[a-z]?\b|§\s?\d/,
    precision: 0.11,
  },
  {
    id: 'provenance-word',
    tier: 'rank',
    scope: 'any',
    re: /\b(?:verbatim|real (?:session|capture|prompt)|live repro|captured from|owner (?:said|asked|wrote))\b/i,
    precision: 0.07,
  },
  { id: 'quoted-prose', tier: 'rank', scope: 'string', re: null, precision: null },
];

// A line that says it is made up cannot block: the markers below suppress a `block` hit on that line.
// The bare word, an example domain, and the two years a fixture conventionally uses are what a
// deliberately synthetic sample looks like.
const SYNTHETIC_MARKERS = [/\bsynthetic\b/i, /\bexample\.(?:com|org|invalid)\b/, /\b20(?:19|99)-/];

// The pronouns and the provenance words the quoted-prose scorer counts. Both lists are the exclusive
// contract of that one rule.
const PRONOUNS = new Set(['i', 'you', 'we', 'my', 'your']);
const CONTEXT_WORDS = [
  /\bverbatim\b/i,
  /\breal\b/i,
  /\bcaptured\b/i,
  /\bthe owner\b/i,
  /\bsaid\b/i,
  /\basked\b/i,
];
const QUOTED_PROSE_MIN_WORDS = 8;
const QUOTED_PROSE_MAX_CODE_TOKENS = 1;
const QUOTED_PROSE_WINDOW = 3;

const CODE_TOKENS = [
  /[a-z][A-Z]/, // camelCase
  /[A-Za-z]_[A-Za-z]/, // snake_case
  /(?:^|\/)[\w.-]+\/[\w.-]+/, // a path
  /[a-z][a-z0-9+.-]*:\/\//i, // a URL
];

// ---------------------------------------------------------------------------------------------
// Masking lexer
// ---------------------------------------------------------------------------------------------

/** The language a path's extension names, or null when this lexer does not know it. */
function langOf(filePath) {
  const name = String(filePath === undefined || filePath === null ? '' : filePath);
  const dot = name.lastIndexOf('.');
  if (dot === -1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'jsx' || ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return 'js';
  if (/^(?:ba|z|k)?sh$/.test(ext)) return 'sh';
  if (ext === 'py') return 'py';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md';
  if (ext === 'html' || ext === 'htm' || ext === 'xhtml' || ext === 'svg' || ext === 'vue') return 'html';
  if (ext === 'json' || ext === 'jsonc') return 'json';
  return null;
}

/**
 * The comment and string regions of `text`, as `{ start, end, kind }` spans (half-open, in order).
 * An unknown language returns an empty list, which masks nothing.
 */
function spansOf(text, lang) {
  const src = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text);
  if (lang === 'js') return jsSpans(src);
  if (lang === 'sh') return shSpans(src);
  if (lang === 'py') return pySpans(src);
  if (lang === 'md') return mdSpans(src);
  if (lang === 'html') return htmlSpans(src);
  if (lang === 'json') return jsonSpans(src);
  return [];
}

/** The index just past a quoted run that starts at `i`; unterminated runs end at the line end. */
function endOfQuoted(src, i, quote) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === quote) return j + 1;
    if (c === '\n') return j;
    j++;
  }
  return src.length;
}

/** The index just past `quote` repeated three times (a Python triple-quoted run). */
function endOfTriple(src, i, quote) {
  const close = quote.repeat(3);
  const found = src.indexOf(close, i + 3);
  return found === -1 ? src.length : found + 3;
}

/** The index just past a line comment that starts at `i`. */
function endOfLineComment(src, i) {
  const found = src.indexOf('\n', i);
  return found === -1 ? src.length : found;
}

/** The index just past a block comment that starts at `i` (the opener is two characters). */
function endOfBlockComment(src, i) {
  const found = src.indexOf('*/', i + 2);
  return found === -1 ? src.length : found + 2;
}

/**
 * A JS/TS file: line and block comments, single and double quoted strings, template literals (each one
 * a single string region, its `${}` interpolation included), and regular-expression literals
 * (recognised by the token before the slash, so `a / b` stays division and `= /re/` stays a regex).
 */
function jsSpans(src) {
  const out = [];
  let i = 0;
  let prev = '';
  let word = '';
  let lastWord = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const end = endOfLineComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = endOfBlockComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (c === "'" || c === '"') { const end = endOfQuoted(src, i, c); out.push({ start: i, end, kind: 'string' }); prev = c; word = ''; lastWord = ''; i = end; continue; }
    if (c === '`') { const end = endOfTemplate(src, i, out); prev = '`'; word = ''; lastWord = ''; i = end; continue; }
    if (c === '/' && regexAllowedAfter(prev, word === '' ? lastWord : word)) {
      i = endOfRegex(src, i);
      prev = '/';
      word = '';
      lastWord = '';
      continue;
    }
    if (isWordChar(c)) { word += c; prev = c; i++; continue; }
    if (word !== '') { lastWord = word; word = ''; }
    if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') prev = c;
    i++;
  }
  return out;
}

/** Whether a character can be part of an identifier or a number. */
function isWordChar(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$';
}

/**
 * A word that can only be followed by an EXPRESSION, so the next `/` opens a regular expression (a
 * division there would not parse). In any other position the slash is division.
 */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'case',
  'yield', 'await', 'throw',
]);

/** Whether a `/` at this position opens a regular expression rather than divides. */
function regexAllowedAfter(prev, nearWord) {
  if (REGEX_KEYWORDS.has(nearWord)) return true;
  return prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev);
}

/** The index just past a regex literal that starts at `i` (its `[` classes may hold an unescaped `/`). */
function endOfRegex(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '\n') return j;
    if (inClass) { if (c === ']') inClass = false; j++; continue; }
    if (c === '[') { inClass = true; j++; continue; }
    if (c === '/') { j++; while (/[a-z]/i.test(src[j] || '')) j++; return j; }
    j++;
  }
  return src.length;
}

/** A template literal starting at `i`, ending at its closing backtick (a newline never ends it). */
function endOfTemplate(src, i, out) {
  let j = i + 1;
  let depth = 0;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '`' && depth === 0) { j++; break; }
    if (c === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
    if (depth > 0 && c === '}') { depth--; j++; continue; }
    j++;
  }
  out.push({ start: i, end: j, kind: 'string' });
  return j;
}

/** A shell file: `#` comments (only at a word start) and single/double quoted strings. */
function shSpans(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') { const end = endOfQuotedMulti(src, i, c); out.push({ start: i, end, kind: 'string' }); i = end; continue; }
    if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) { const end = endOfLineComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    i++;
  }
  return out;
}

/** Like `endOfQuoted`, but a shell quote may span lines. */
function endOfQuotedMulti(src, i, quote) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (c === quote) return j + 1;
    j++;
  }
  return src.length;
}

/** A Python file: `#` comments (also inside a line) and single, double and triple quoted strings. */
function pySpans(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '#') { const end = endOfLineComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (c === "'" || c === '"') {
      const triple = src.startsWith(c.repeat(3), i);
      const end = triple ? endOfTriple(src, i, c) : endOfQuoted(src, i, c);
      out.push({ start: i, end, kind: 'string' });
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

/** A Markdown file: HTML comments and fenced or inline code spans. */
function mdSpans(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('<!--', i)) { const end = endOfHtmlComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (src[i] === '`') {
      let n = 0;
      while (src[i + n] === '`') n++;
      const close = '`'.repeat(n);
      const found = src.indexOf(close, i + n);
      const end = found === -1 ? src.length : found + n;
      out.push({ start: i, end, kind: 'string' });
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

/** An HTML file: `<!-- -->` comments and quoted attribute values. */
function htmlSpans(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    if (src.startsWith('<!--', i)) { const end = endOfHtmlComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    const c = src[i];
    if (c === '"' || c === "'") { const end = endOfQuotedMulti(src, i, c); out.push({ start: i, end, kind: 'string' }); i = end; continue; }
    i++;
  }
  return out;
}

/** The index just past an HTML comment that starts at `i`. */
function endOfHtmlComment(src, i) {
  const found = src.indexOf('-->', i + 4);
  return found === -1 ? src.length : found + 3;
}

/** A JSON file read as JSONC: line and block comments and double quoted strings. */
function jsonSpans(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const end = endOfLineComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (c === '/' && src[i + 1] === '*') { const end = endOfBlockComment(src, i); out.push({ start: i, end, kind: 'comment' }); i = end; continue; }
    if (c === '"' || c === "'") { const end = endOfQuoted(src, i, c); out.push({ start: i, end, kind: 'string' }); i = end; continue; }
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Masking and line numbers
// ---------------------------------------------------------------------------------------------

/** `text` with every character outside a span of `kind` replaced by a space (newlines kept). */
function keepOnly(text, spans, kind) {
  const keep = spans.filter((span) => span.kind === kind);
  const out = [];
  let cursor = 0;
  for (const span of keep) {
    if (span.start > cursor) out.push(blank(text, cursor, span.start));
    out.push(text.slice(span.start, span.end));
    cursor = span.end;
  }
  if (cursor < text.length) out.push(blank(text, cursor, text.length));
  return out.join('');
}

/** The slice `[from, to)` with every non-newline character turned into a space. */
function blank(text, from, to) {
  return text.slice(from, to).replace(/[^\n]/g, ' ');
}

/** The line-start offsets of `src`, for a binary-search line lookup. */
function lineStartsOf(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') starts.push(i + 1);
  return starts;
}

/** The 1-based line number of a character offset. */
function lineNumberOf(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// ---------------------------------------------------------------------------------------------
// scanText
// ---------------------------------------------------------------------------------------------

/**
 * Every hit in `text`, one per line per rule: `{ line, rule, tier }` (and `score` on the one rule
 * that scores). `path` selects the masking language by extension; an unknown one falls back to
 * whole-line, `any`-scope matches.
 */
function scanText(text, { path: filePath } = {}) {
  const src = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text);
  const lang = langOf(filePath);
  const spans = lang === null ? [] : spansOf(src, lang);
  const commentText = keepOnly(src, spans, 'comment');
  const stringText = keepOnly(src, spans, 'string');
  const starts = lineStartsOf(src);
  const lines = src.split('\n');
  const hits = [];
  RULES.forEach((rule, index) => {
    if (rule.re === null) return;
    const scopeText = rule.scope === 'comment' ? commentText : rule.scope === 'string' ? stringText : src;
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    const seen = new Set();
    let match;
    while ((match = re.exec(scopeText)) !== null) {
      if (match[0] === '') { re.lastIndex += 1; continue; }
      const line = lineNumberOf(starts, match.index);
      if (seen.has(line)) continue;
      seen.add(line);
      hits.push({ line, rule: rule.id, tier: rule.tier, index });
    }
  });
  for (const hit of quotedProseHits(src, spans, starts, lines)) hits.push(hit);
  hits.sort((a, b) => (a.line - b.line) || (a.index - b.index));
  return hits
    .filter((hit) => !(hit.tier === 'block' && isSynthetic(lines[hit.line - 1])))
    .map((hit) => (hit.score === undefined
      ? { line: hit.line, rule: hit.rule, tier: hit.tier }
      : { line: hit.line, rule: hit.rule, tier: hit.tier, score: hit.score }));
}

/** Whether a line states that its content is a made-up sample. */
function isSynthetic(line) {
  const value = String(line === undefined ? '' : line);
  return SYNTHETIC_MARKERS.some((marker) => marker.test(value));
}

/** The quoted-prose hits: long, prose-like string literals with a spoken context around them. */
function quotedProseHits(src, spans, starts, lines) {
  const hits = [];
  const seen = new Set();
  for (const span of spans) {
    if (span.kind !== 'string') continue;
    const inner = stringInner(src.slice(span.start, span.end));
    const words = inner.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
    if (words.length < QUOTED_PROSE_MIN_WORDS) continue;
    if (!words.some((word) => PRONOUNS.has(word.toLowerCase()))) continue;
    if (codeTokenCount(inner) > QUOTED_PROSE_MAX_CODE_TOKENS) continue;
    const line = lineNumberOf(starts, span.start);
    if (seen.has(line)) continue;
    seen.add(line);
    hits.push({ line, rule: 'quoted-prose', tier: 'rank', index: RULES.length, score: contextScore(lines, line) });
  }
  return hits;
}

/** A string literal's value with its delimiters and any `${}` expressions removed. */
function stringInner(value) {
  return String(value)
    .replace(/^['"`]/, '')
    .replace(/['"`]$/, '')
    .replace(/\$\{[^}]*\}/g, ' ');
}

/** How many code-shaped tokens a run of prose carries. */
function codeTokenCount(inner) {
  return CODE_TOKENS.reduce((total, token) => total + (inner.match(token) ? 1 : 0), 0);
}

/** +1 for every provenance word within three lines of `line` (its own line included). */
function contextScore(lines, line) {
  const from = Math.max(0, line - 1 - QUOTED_PROSE_WINDOW);
  const to = Math.min(lines.length, line + QUOTED_PROSE_WINDOW);
  const window = lines.slice(from, to).join('\n');
  return CONTEXT_WORDS.reduce((total, word) => total + (window.match(new RegExp(word.source, 'gi')) || []).length, 0);
}

exports.CHECK_ID = CHECK_ID;
exports.RULES = RULES;
exports.SYNTHETIC_MARKERS = SYNTHETIC_MARKERS;
exports.langOf = langOf;
exports.spansOf = spansOf;
exports.scanText = scanText;
