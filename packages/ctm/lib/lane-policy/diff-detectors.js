'use strict';

// The RECORD-ONLY diff-content detectors.
//
// WHY. A lane declares its nature (recipe or judgement) at create. This module measures what the lane's
// diff ACTUALLY did, so the declaration can later be checked against the work: a lane that declares
// `recipe` but adds a matcher, a comparator, a timer/retry or a new error code produced judgement work.
// The measurement is INSTRUMENTATION ONLY: nothing here chooses a lead or a review level, and no
// reader of `nature_signals` may steer one — this module never sees a lane, only a diff.
//
// PURE. No I/O, no clock, no environment, no database, no model call: the caller hands in the unified
// diff TEXT this lane produced and gets COUNTS back. Code text is never recorded — only how many added
// lines carried each signal, and how many source files added lines.
//
// WHAT COUNTS. Only ADDED lines (`+`, never the `+++` header), and only in non-test source files: paths
// under tests/ tests-integration/ tests-e2e/ tests-slow/, a `*.test.js` file, and docs/ *.md *.json
// *.html are skipped. Each detector fires AT MOST ONCE per added line.

/** The version of the recorded shape, so a later change can be told apart from this one. */
const NATURE_SIGNALS_VERSION = 1;

/** Directory segments whose added lines are never counted (test trees and docs). */
const SKIPPED_DIRS = Object.freeze(['tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'docs']);

/** The keywords after which a `/` opens a regex literal rather than dividing (the JS grammar's own set). */
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'case',
  'yield', 'await', 'throw',
]);

/** Timer / retry / backoff identifiers (case-insensitive) — a declaration or assignment of one is a hit. */
const TIMER_RETRY_NAME = /retry|retries|backoff|attempt/i;

/**
 * Everything after `start` for the string/template literal that opens at `start` — past its closing
 * quote, honouring `\` escapes. Returns the index just past the closing quote (or the line length).
 * @param {string} line
 * @param {number} start index of the opening quote
 * @returns {number}
 */
function readStringEnd(line, start) {
  const quote = line[start];
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return line.length;
}

/**
 * Everything after `start` for the regex literal that opens at `start` (a `/` in expression position),
 * honouring `\` escapes and a `[...]` character class (where `/` does not close). Returns the index just
 * past the flags, or `null` when no closing `/` is on this line (then it was not a regex literal).
 * @param {string} line
 * @param {number} start index of the opening `/`
 * @returns {number|null}
 */
function readRegexEnd(line, start) {
  let i = start + 1;
  let inClass = false;
  let closed = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\') { i += 2; continue; }
    if (inClass) {
      if (ch === ']') inClass = false;
      i += 1;
      continue;
    }
    if (ch === '[') { inClass = true; i += 1; continue; }
    if (ch === '/') { closed = true; i += 1; break; }
    i += 1;
  }
  if (!closed) return null;
  while (i < line.length && /[a-z]/i.test(line[i])) i += 1; // flags
  return i;
}

/**
 * Was the `/` at this position a DIVISION rather than a regex open? True when the last significant code
 * character is a value end (`identifier`, digit, `)`, `]`) and the trailing word is not a regex-prefix
 * keyword (`return /re/` is a regex; `a / b` and `(x) / 2` are division).
 * @param {string} codeSoFar the already-emitted code text (strings/comments blanked)
 * @returns {boolean}
 */
function isDivisionContext(codeSoFar) {
  const trimmed = codeSoFar.replace(/\s+$/, '');
  if (!trimmed) return false;
  const last = trimmed[trimmed.length - 1];
  if (!/[A-Za-z0-9_$)\]]/.test(last)) return false;
  const word = /([A-Za-z_$][\w$]*)$/.exec(trimmed);
  return !(word && REGEX_PREFIX_KEYWORDS.has(word[1]));
}

/**
 * Scan one added line once, producing BOTH forms the detectors need:
 *   * `code` — comments blanked, string/template literals blanked, regex bodies blanked (the delimiters
 *     kept, so `.replace(/` is still visible); structure only, so a name inside a string or a comment is
 *     never mistaken for code;
 *   * `raw`  — comments blanked but strings (and their quotes) kept, for the `code: '...'` / `error: '...'`
 *     value test.
 * `regexHits` counts the regex LITERALS the line opened in expression position.
 *
 * @param {string} line the added line, WITHOUT its leading `+`
 * @param {{blockComment:boolean}} state carried across the file's lines (a `/*` may open mid-hunk)
 * @returns {{code:string, raw:string, regexHits:number}}
 */
function scanLine(line, state) {
  let code = '';
  let raw = '';
  let regexHits = 0;
  let i = 0;
  while (i < line.length) {
    if (state.blockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        code += ' '.repeat(line.length - i);
        raw += ' '.repeat(line.length - i);
        break;
      }
      code += ' '.repeat(end + 2 - i);
      raw += ' '.repeat(end + 2 - i);
      i = end + 2;
      state.blockComment = false;
      continue;
    }
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '/') { // a line comment runs to EOL
      code += ' '.repeat(line.length - i);
      raw += ' '.repeat(line.length - i);
      break;
    }
    if (ch === '/' && line[i + 1] === '*') {
      state.blockComment = true;
      code += '  ';
      raw += '  ';
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readStringEnd(line, i);
      const text = line.slice(i, end);
      raw += text;
      code += ' '.repeat(text.length);
      i = end;
      continue;
    }
    if (ch === '/' && !isDivisionContext(code)) {
      const end = readRegexEnd(line, i);
      if (end !== null) {
        regexHits += 1;
        const text = line.slice(i, end);
        raw += text;
        // Keep the delimiters, blank the body: `.replace(/` stays visible, an inner `.match(` never does.
        code += `/${' '.repeat(Math.max(0, text.length - 2))}/`;
        i = end;
        continue;
      }
    }
    code += ch;
    raw += ch;
    i += 1;
  }
  return { code, raw, regexHits };
}

/** A matcher: a regex literal in expression position, `new RegExp(`, `.match(`/`.matchAll(`, `.replace(/`. */
function matcherHit(code, regexHits) {
  if (regexHits > 0) return true;
  return code.includes('new RegExp(') || code.includes('.match(') || code.includes('.matchAll(')
    || code.includes('.replace(/');
}

/** A comparator: a sort call, `localeCompare(`, or a two-argument arrow/function returning a comparison. */
function comparatorHit(code) {
  if (code.includes('.sort(') || code.includes('.toSorted(') || code.includes('localeCompare(')) return true;
  const arrow = /\(([^()]*)\)\s*=>\s*([^;{}]*)/.exec(code);
  if (arrow && arrow[1].includes(',') && returnsComparison(arrow[2])) return true;
  const fn = /function\s*\(([^()]*)\)\s*\{([^}]*)\}/.exec(code);
  return Boolean(fn && fn[1].includes(',') && returnsComparison(fn[2]));
}

/** Does this arrow/function body return a subtraction (`a - b`) or a ternary over `<`/`>`? */
function returnsComparison(body) {
  if (!body) return false;
  if (/[A-Za-z0-9_$)\]]\s*-\s*[A-Za-z0-9_$(]/.test(body)) return true;
  return /\?/.test(body) && /[<>]/.test(body);
}

/** A timer or a retry: a timer call, an `AbortSignal.timeout(`, or a retry/backoff/attempt declaration. */
function timerRetryHit(code) {
  if (code.includes('setTimeout(') || code.includes('setInterval(') || code.includes('setImmediate(')) return true;
  if (code.includes('AbortSignal.timeout(')) return true;
  if (!TIMER_RETRY_NAME.test(code)) return false;
  // The name must be DECLARED (`const retries = …`) or ASSIGNED (`opts.retry = …`), not merely mentioned.
  const name = '\\w*(?:retry|retries|backoff|attempt)\\w*';
  return new RegExp(`\\b(?:const|let|var|function)\\s+${name}`).test(code)
    || new RegExp(`${name}\\s*(?::(?!=)|=(?!=))`).test(code);
}

/** A new error code: `code: 'snake'` / `error: 'snake'`, a non-zero exit status, or `throw new XError(`. */
function errorCodeHit(code, raw) {
  const pair = /\b(?:code|error)\s*:\s*['"]([^'"]+)['"]/.exec(raw);
  if (pair && /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/.test(pair[1])) return true;
  const exit = /process\.exit\(\s*(\d+)/.exec(code);
  if (exit && Number(exit[1]) !== 0) return true;
  const exitCode = /process\.exitCode\s*=\s*(\d+)/.exec(code);
  if (exitCode && Number(exitCode[1]) !== 0) return true;
  return /throw\s+new\s+[A-Za-z_$][\w$]*Error\(/.test(code);
}

/** Is this diff path a file whose added lines are never counted (test trees, docs, data files)? */
function isSkippedPath(p) {
  if (!p) return true;
  if (p.split('/').some((seg) => SKIPPED_DIRS.includes(seg))) return true;
  return /\.(?:test\.js|md|json|html)$/i.test(p);
}

/** Strip git's `a/` / `b/` prefix from a diff path. */
function stripDiffPrefix(p) {
  if (p.startsWith('a/') || p.startsWith('b/')) return p.slice(2);
  return p;
}

/**
 * The nature signals a unified diff text carries — record-only counts.
 *
 * The returned object carries every count and, when the caller records it beside a `read` status, the
 * full recorded shape is `{ ...this, read }` (see lib/lane-policy/lane-diff.js and lane-evidence.js).
 *
 * @param {string} unifiedDiffText `git diff --no-color --no-ext-diff <base>..HEAD` output (or any hunk text)
 * @returns {{v:number, matcher:number, comparator:number, timer_retry:number, error_code:number, files:number}}
 */
function detectNatureSignals(unifiedDiffText) {
  const result = {
    v: NATURE_SIGNALS_VERSION, matcher: 0, comparator: 0, timer_retry: 0, error_code: 0, files: 0,
  };
  if (typeof unifiedDiffText !== 'string' || unifiedDiffText.length === 0) return result;
  const lines = unifiedDiffText.split('\n');
  const state = { blockComment: false };
  let currentPath = null;
  let skip = true;
  let binary = false;
  let fileHasAdded = false;
  const closeFile = () => { if (fileHasAdded && !skip) result.files += 1; };
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      closeFile();
      fileHasAdded = false;
      skip = true;
      binary = false;
      currentPath = null;
      state.blockComment = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim().split(/\s/)[0];
      currentPath = p === '/dev/null' ? null : stripDiffPrefix(p);
      skip = currentPath === null || isSkippedPath(currentPath);
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) { binary = true; continue; }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (binary || skip || currentPath === null) continue;
      fileHasAdded = true;
      const { code, raw, regexHits } = scanLine(line.slice(1), state);
      if (matcherHit(code, regexHits)) result.matcher += 1;
      if (comparatorHit(code)) result.comparator += 1;
      if (timerRetryHit(code)) result.timer_retry += 1;
      if (errorCodeHit(code, raw)) result.error_code += 1;
    }
  }
  closeFile();
  return result;
}

module.exports = { detectNatureSignals, NATURE_SIGNALS_VERSION, SKIPPED_DIRS, isSkippedPath };
