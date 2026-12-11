'use strict';

// The engine's ONE token-boundary matcher.
//
// Detection is gitleaks' job: this module does NOT decide a verdict. It exists because two
// things still have to ask the boundary question in JS, and neither is a scan:
//
//   * REDACTION (tools/privacy/scan.js's redactLocation): a location string that carries a term
//     is printed as `«term:<id>»`, so no report, log or message ever spells the term;
//   * the deflake evidence WRITER (tools/deflake-log-sanitize.js), whose job is rewriting a log so it
//     carries no identity or denied term at all.
//
// The rule it implements is the repository's long-standing one: a term hit counts only when it sits
// on identifier-token boundaries -- the hit starts and ends on a non-alphanumeric character, a line
// edge, or a lower/digit -> Upper camelCase step, and it crosses no camel step inside. An
// identifier-compound spelling therefore misses while a standalone spelling hits. A term that opts
// into `joinCamel` drops the second half of that rule for its own spelling only (a name counts in
// any case form).
//
// This file supersedes the export's term-match module for the engine: the engine routes to OSS,
// so it may not require a file that stays in tools (the export tooling), and a copy of the matcher
// outside tools/privacy/ is what the single-engine lint forbids. The legacy module keeps its own copy
// for the personal consumers that still import it (export, isolation, parity).
//
// A term's `re` is POSIX ERE -- routing.json's spellings are run through `git grep -E` -- so a
// caller that builds a JS RegExp from one must translate it first: ERE writes a character class
// `[[:digit:]]`, and `new RegExp('[[:digit:]]')` reads that as the literal set `[:digit:]`, which
// matches none of the digits the term names. posixToJs is that translation and it is idempotent.
//
// No requires: the rule is pure text, so it is importable from anywhere -- including a fixture tree
// that copies one file -- without dragging a module graph in.

const isLower = (c) => c >= 'a' && c <= 'z';
const isUpper = (c) => c >= 'A' && c <= 'Z';
const isDigit = (c) => c >= '0' && c <= '9';
const isAlnum = (c) => isLower(c) || isUpper(c) || isDigit(c);
/** A camelCase step between two adjacent characters (lower/digit then upper). */
const camelStep = (a, b) => (isLower(a) || isDigit(a)) && isUpper(b);

// POSIX bracket classes -> the JS character range they spell. The expansion is a RANGE (not a
// nested class), which is only valid inside a bracket expression, so it is only ever performed
// inside one, see posixToJs.
const POSIX_CLASSES = {
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  digit: '0-9',
  lower: 'a-z',
  space: ' \\t\\n\\r\\f\\v',
  punct: '!-/:-@\\[-`{-~',
  upper: 'A-Z',
  word: 'A-Za-z0-9_',
  xdigit: '0-9A-Fa-f',
};

/** `[[:digit:]]` -> `[0-9]`: replace each POSIX class name inside one bracket expression's body. */
function expandPosixClasses(body) {
  return body.replace(/\[:([a-z]+):\]/g, (m, name) => POSIX_CLASSES[name] || m);
}

/**
 * A POSIX ERE source -> the equivalent JS RegExp source, for the classes the two dialects spell
 * differently. Only `[:name:]` inside a bracket expression is a class in ERE; anywhere else it is
 * literal text, so it is translated only there, and an unrecognised name is left untouched (the
 * caller then gets whatever JS makes of it, exactly as before this translation existed).
 *
 * Idempotent: an already-translated source has no `[:name:]` left inside a bracket expression.
 */
function posixToJs(re) {
  let out = '';
  for (let i = 0; i < re.length; i += 1) {
    const c = re[i];
    if (c === '\\') {
      out += c + (re[i + 1] || '');
      i += 1;
      continue;
    }
    if (c !== '[') {
      out += c;
      continue;
    }
    // A bracket expression opens here. `^` negates it and a `]` in first position is a literal
    // member, so neither ends it; an escape and a `[:name:]` pair are skipped whole.
    let j = i + 1;
    if (re[j] === '^') j += 1;
    if (re[j] === ']') j += 1;
    let close = -1;
    for (; j < re.length; j += 1) {
      if (re[j] === '\\') { j += 1; continue; }
      if (re[j] === '[' && re[j + 1] === ':') {
        const end = re.indexOf(':]', j + 2);
        if (end !== -1) { j = end + 1; continue; }
      }
      if (re[j] === ']') { close = j; break; }
    }
    if (close === -1) {
      // No closing bracket: not an expression at all, leave the text as the caller wrote it.
      out += c;
      continue;
    }
    out += `[${expandPosixClasses(re.slice(i + 1, close))}]`;
    i = close;
  }
  return out;
}

/**
 * True when text[start, start+len) begins and ends on token boundaries and crosses no camel step.
 *
 * `joinCamel` drops the second half of that for ONE term: a name is a hit in any case form, so a
 * term that carries the flag counts when its match starts and ends on boundaries even if camel
 * steps fall inside it, while the ends are still ends (`x<term>` misses -- no left boundary -- and
 * `<term>Host` hits, because the camel step after it is a right boundary). The exception exists for
 * a name's own spelling, not for generic compounds, whose flag is off.
 */
function onTokenBoundary(text, start, len, { joinCamel = false } = {}) {
  const end = start + len;
  const prev = start > 0 ? text[start - 1] : '';
  const next = end < text.length ? text[end] : '';
  const startOk = !prev || !isAlnum(prev) || camelStep(prev, text[start]);
  const endOk = !next || !isAlnum(next) || camelStep(text[end - 1], next);
  if (!startOk || !endOk) return false;
  if (joinCamel) return true;
  for (let i = start + 1; i < end; i += 1) if (camelStep(text[i - 1], text[i])) return false;
  return true;
}

/**
 * The span of a regex match with its delimiter scaffolding trimmed off: leading and trailing
 * non-alphanumeric characters are not part of a term.
 *
 * A deny term's regex can carry its own left/right delimiter -- routing.json spells a
 * word-bounded term as `(^|[^A-Za-z0-9_])term([^A-Za-z0-9_]|$)`, POSIX ERE having no lookbehind --
 * so the raw match of a path is the span with the delimiters included, and testing THAT span asks
 * whether the character before the delimiter is a boundary, which can drop a hit the policy keeps.
 * The term is the alphanumeric core; the delimiters are ERE punctuation.
 */
function coreSpan(text, start, len) {
  let from = start;
  let to = start + len;
  while (from < to && !isAlnum(text[from])) from += 1;
  while (to > from && !isAlnum(text[to - 1])) to -= 1;
  return { start: from, len: to - from };
}

/**
 * Every boundary-respecting match of `re` in `line`: `[{ index, text }]`, in match order.
 *
 * `re` is the case-insensitive regex a caller matches one line with (a term's translated `re`); it
 * is matched globally here, so a caller does not have to carry a `lastIndex` between lines.
 * `index`/`text` are the term itself (see coreSpan), never its delimiter: a caller reports the hit,
 * or slices the line at it, and gets the word the policy is about. A match that trims to nothing (a
 * regex that can match only punctuation) is not a hit.
 *
 * `joinCamel` is the term's own flag and is passed straight to onTokenBoundary.
 */
function matchTerms(line, re, { joinCamel = false } = {}) {
  const rx = re.global ? re : new RegExp(re.source, `${re.flags}g`);
  const out = [];
  rx.lastIndex = 0;
  let m = rx.exec(line);
  while (m !== null) {
    // A zero-length match (a regex with an empty alternative) advances by hand: /g would loop.
    if (m[0] === '') { rx.lastIndex += 1; m = rx.exec(line); continue; }
    const core = coreSpan(line, m.index, m[0].length);
    if (core.len > 0 && onTokenBoundary(line, core.start, core.len, { joinCamel })) {
      out.push({ index: core.start, text: line.slice(core.start, core.start + core.len) });
    }
    m = rx.exec(line);
  }
  return out;
}

module.exports = { isLower, isUpper, isDigit, isAlnum, camelStep, onTokenBoundary, coreSpan, matchTerms, posixToJs };
