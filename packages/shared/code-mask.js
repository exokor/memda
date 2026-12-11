'use strict';

// packages/shared/code-mask.js — line-level lexing so the related-sites engine never takes a token from,
// and never
// counts a hit in, a comment or a docstring.
//
// One small scanner per language family, line granularity only, no parser dependency. The module is
// PURE and self-contained: it requires NOTHING (no fs, no child_process, no timers), so it loads in a
// worker-side sandbox exactly like packages/shared/related-sites.js.
//
// Public API:
//   lineKinds(text, ext) -> Array<'code'|'comment'|'doc'|'blank'>   one entry per line of `text`
//   codePart(line, ext)  -> the line with any comment outside string quotes removed
//
// 'doc' is a documentation block — a Python statement-level triple-quoted string, or a Ruby
// =begin/=end pod. A generic /* … */ block is 'comment'. Only the 'code' verdict affects behaviour
// (tokens come only from code lines' codePart; only code lines count as hits); the comment/doc split
// is presentational.
//
// Recognised extensions mirror packages/shared/related-sites.js LANG_EXTS: .py, .go, .rb and the JS family.
// An unrecognised extension is treated as one where every non-blank line is 'code'.

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);

function normExt(ext) {
  const e = typeof ext === 'string' ? ext.toLowerCase() : '';
  return JS_EXTS.has(e) ? '.js' : e;
}

function isWS(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v';
}

function splitLines(text) {
  const t = typeof text === 'string' ? text : '';
  if (t === '') return [];
  const lines = t.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// ---- Python ---------------------------------------------------------------------------------
// `#` runs to end of line. `'''`/`"""` preceded on its line only by whitespace and an optional 1-2
// char string prefix from [rRbBuUfF] (`r"""`, `rb'''`) is a statement-level docstring (its whole
// span, across lines, is 'doc'); a triple-quoted string that follows code on its line is an ordinary
// code string.

const PY_PREFIX_CHARS = 'rRbBuUfF';

/**
 * Does a Python string literal start at index `i`? Consumes the optional 1-2 char string prefix.
 * @returns {{quote:string, triple:boolean, end:number}|null} `end` is just past the opening quote(s).
 */
function pyStringStart(line, i) {
  let j = i;
  while (j - i < 2 && j < line.length && PY_PREFIX_CHARS.includes(line[j])) j += 1;
  const q = line[j];
  if (q !== '"' && q !== "'") return null;
  const triple = line.startsWith(q + q + q, j);
  return { quote: q, triple, end: j + (triple ? 3 : 1) };
}

/** A docstring statement's line carries only whitespace before its string prefix. */
function isDocPrefix(prefix) {
  return /^[ \t]*$/.test(prefix);
}

function pyKinds(lines) {
  const kinds = new Array(lines.length);
  let state = 'code'; // 'code' | 'str' | 'triple'
  let strQuote = '';
  let tripleQuote = '';
  let tripleDoc = true;
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    let hasCode = false;
    let hasComment = false;
    let hasDoc = false;
    let i = 0;
    const n = line.length;
    while (i < n) {
      const ch = line[i];
      if (state === 'triple') {
        if (line.startsWith(tripleQuote, i)) {
          if (tripleDoc) hasDoc = true; else hasCode = true;
          i += 3;
          state = 'code';
          continue;
        }
        if (!isWS(ch)) { if (tripleDoc) hasDoc = true; else hasCode = true; }
        i += 1;
        continue;
      }
      if (state === 'str') {
        if (ch === '\\') { i += 2; hasCode = true; continue; }
        if (ch === strQuote) state = 'code';
        if (!isWS(ch)) hasCode = true;
        i += 1;
        continue;
      }
      if (ch === '#') {
        if (line.slice(i).trim() !== '') hasComment = true;
        break;
      }
      const str = pyStringStart(line, i);
      if (str) {
        if (str.triple) {
          tripleQuote = str.quote + str.quote + str.quote;
          tripleDoc = isDocPrefix(line.slice(0, i));
          state = 'triple';
          if (tripleDoc) hasDoc = true; else hasCode = true;
        } else {
          strQuote = str.quote;
          state = 'str';
          hasCode = true;
        }
        i = str.end;
        continue;
      }
      if (!isWS(ch)) hasCode = true;
      i += 1;
    }
    if (state === 'str') state = 'code'; // Python single/double strings do not span lines
    kinds[li] = hasCode ? 'code' : hasDoc ? 'doc' : hasComment ? 'comment' : 'blank';
  }
  return kinds;
}

// ---- JS / TS / Go ---------------------------------------------------------------------------
// `//` runs to end of line; `/* … */` spans lines. Strings (`'`, `"`, and JS backticks) start with
// a quote and end at the same quote (a backtick template may span lines and is kept in string
// state). A `/*` inside a string is text, not a comment.

function cKinds(lines, ext) {
  const template = ext !== '.go';
  const kinds = new Array(lines.length);
  let state = 'code'; // 'code' | 'block' | 'str'
  let strQuote = '';
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    let hasCode = false;
    let hasComment = false;
    let i = 0;
    const n = line.length;
    while (i < n) {
      const ch = line[i];
      const two = line.slice(i, i + 2);
      if (state === 'block') {
        const end = line.indexOf('*/', i);
        if (end < 0) {
          if (line.slice(i).trim() !== '') hasComment = true;
          i = n;
          continue;
        }
        if (line.slice(i, end + 2).trim() !== '') hasComment = true;
        i = end + 2;
        state = 'code';
        continue;
      }
      if (state === 'str') {
        if (ch === '\\') { i += 2; hasCode = true; continue; }
        if (ch === strQuote) state = 'code';
        if (!isWS(ch)) hasCode = true;
        i += 1;
        continue;
      }
      if (two === '//') {
        if (line.slice(i).trim() !== '') hasComment = true;
        i = n;
        continue;
      }
      if (two === '/*') {
        if (line.slice(i).trim() !== '') hasComment = true;
        i += 2;
        state = 'block';
        continue;
      }
      if (ch === '"' || ch === "'" || (template && ch === '`')) {
        strQuote = ch;
        state = 'str';
        hasCode = true;
        i += 1;
        continue;
      }
      if (!isWS(ch)) hasCode = true;
      i += 1;
    }
    if (state === 'str' && strQuote !== '`') state = 'code';
    kinds[li] = hasCode ? 'code' : hasComment ? 'comment' : 'blank';
  }
  return kinds;
}

// ---- Ruby -----------------------------------------------------------------------------------
// `#` runs to end of line. `=begin`/`=end` at column 0 is an embedded-documentation pod ('doc').

function rbKinds(lines) {
  const kinds = new Array(lines.length);
  let pod = false;
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (pod) {
      kinds[li] = 'doc';
      if (line.startsWith('=end')) pod = false;
      continue;
    }
    if (line.startsWith('=begin')) { pod = true; kinds[li] = 'doc'; continue; }
    let hasCode = false;
    let hasComment = false;
    let quote = '';
    let i = 0;
    const n = line.length;
    while (i < n) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\') { i += 2; hasCode = true; continue; }
        if (ch === quote) quote = '';
        if (!isWS(ch)) hasCode = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; hasCode = true; i += 1; continue; }
      if (ch === '#') {
        if (line.slice(i).trim() !== '') hasComment = true;
        break;
      }
      if (!isWS(ch)) hasCode = true;
      i += 1;
    }
    kinds[li] = hasCode ? 'code' : hasComment ? 'comment' : 'blank';
  }
  return kinds;
}

/**
 * Classify every line of `text` for language `ext`.
 * @param {string} text the whole document (any line endings; ''/null → [])
 * @param {string} ext a file extension such as '.py' (case-insensitive)
 * @returns {Array<'code'|'comment'|'doc'|'blank'>}
 */
function lineKinds(text, ext) {
  const e = normExt(ext);
  const lines = splitLines(text);
  if (e === '.py') return pyKinds(lines);
  if (e === '.rb') return rbKinds(lines);
  if (e === '.js' || e === '.go') return cKinds(lines, e);
  return lines.map((l) => (l.trim() === '' ? 'blank' : 'code'));
}

// ---- codePart -------------------------------------------------------------------------------

function cutHash(s) {
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return s.slice(0, i);
  }
  return s;
}

function cutSlash(s) {
  let out = '';
  let quote = '';
  let seg = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && s[i + 1] === '/') return out + s.slice(seg, i);
    if (ch === '/' && s[i + 1] === '*') {
      out += s.slice(seg, i);
      const end = s.indexOf('*/', i + 2);
      if (end < 0) return out;
      i = end + 1; // loop's i += 1 lands just past the closing '*/'
      seg = end + 2;
    }
  }
  return out + s.slice(seg);
}

/**
 * The part of a code line that is not a comment: everything before the first `#` (Python, Ruby) or
 * `//` / block-comment opener (JS/TS/Go) that lies outside a string quote. A line that is all
 * comment → ''.
 * @param {string} line
 * @param {string} ext
 * @returns {string}
 */
function codePart(line, ext) {
  const e = normExt(ext);
  const s = typeof line === 'string' ? line : '';
  if (e === '.py' || e === '.rb') return cutHash(s);
  if (e === '.js' || e === '.go') return cutSlash(s);
  return s;
}

module.exports = { lineKinds, codePart };
