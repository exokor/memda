'use strict';

// The ONE extractFunctionSource helper, shared by
// both projects (packages/ctm/tests/helpers/source-slice.js and
// packages/agent/tests/helpers/source-slice.js are thin re-exports of this file, same
// pattern as tools/lib-env-flags-core.js). Replaces ~59 ad-hoc local slicers that
// each hand-rolled the SAME brace-matching regex against a dashboard/module source
// string (e.g. packages/ctm/tests/queue-panel-honesty.test.js's
// extractFunction, duplicated with minor variations across dozens of test files).
//
// No AST dependency (acorn is present in packages/ctm/node_modules but NOT
// in packages/agent/node_modules -- adding it there is out of scope (no new
// dependency without cause) and this repo's existing ad-hoc slicers already prove a
// regex + brace-counting approach is sufficient for these tests' purposes). Instead:
// string/template-literal/regex-literal/comment contents are MASKED (replaced with
// a same-length run of a neutral character, offsets preserved) before
// brace-counting, so a `{`/`}` inside any of those can never desync the depth
// count. Reuses tools/lib/lint-mask.js's maskNonCode -- the SAME tokenizer already used
// by tools/tier-placement-lint.js and tools/env-mutation-lint.js, including its
// regex-vs-division disambiguation (a naive quote-scanner without it would treat a
// character-class regex like `/['"]/`'s unpaired `'` as opening a real string and
// run away -- observed against packages/ctm/server.js's readJsonRequestBody,
// which sits right after such a regex).
const { maskNonCode } = require('./lib/lint-mask.js');
function maskStringsAndComments(source) {
  return maskNonCode(source);
}

function findNthIndex(masked, regex, occurrence) {
  let count = 0;
  let match;
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  while ((match = re.exec(masked)) !== null) {
    count += 1;
    if (count === occurrence) return match;
    if (match.index === re.lastIndex) re.lastIndex += 1; // avoid infinite loop on zero-width match
  }
  return null;
}

function balancedBraceEnd(source, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// A parameter list can itself contain `{`/`}` (destructuring defaults, e.g.
// `function f(req, { limitBytes = 1 } = {})`) -- the body's opening `{` is the
// first one AFTER the parameter list's balanced closing `)`, not the first `{`
// anywhere after the match. openParenIndex must point at the `(` that opens the
// parameter list.
function findBodyOpenBrace(source, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return source.indexOf('{', i + 1);
    }
  }
  return -1;
}

const NAME_PATTERN = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// kind: 'function' (function decl/expr) | 'method' (object/class method shorthand,
// `name(...) {`) | 'arrow' (`name = (...) => {` or `const name = async (...) => {`).
// occurrence: 1-based, which match to take when `name` appears more than once.
// maskedSource: INTERNAL opt-in -- a caller extracting
// several functions from the SAME source (packages/ctm/tests/helpers/
// source-slice.js's cache does this for its top offenders) can mask the string
// ONCE and pass the result here to skip re-masking on every subsequent call. Not
// part of the documented public contract; omit it and this masks exactly as before.
// Returns { text, start, end } (indices into the ORIGINAL, unmasked source) or
// throws if not found / braces don't balance -- callers assert on the throw same as
// the old ad-hoc helpers asserted on their own not-found/unbalanced checks.
function extractFunctionSource(source, name, { kind = 'function', occurrence = 1, maskedSource } = {}) {
  if (typeof source !== 'string') throw new TypeError('extractFunctionSource: source must be a string');
  if (!name) throw new TypeError('extractFunctionSource: name is required');
  if (maskedSource !== undefined && (typeof maskedSource !== 'string' || maskedSource.length !== source.length)) {
    throw new TypeError('extractFunctionSource: maskedSource must be a string with the same length as source');
  }
  const masked = maskedSource === undefined ? maskStringsAndComments(source) : maskedSource;
  const escaped = NAME_PATTERN(name);

  // Every pattern ends exactly at the `(` that opens the parameter list -- the
  // parameter list itself (which may contain destructuring `{}`/nested calls with
  // `()`) is then walked paren-balanced by findBodyOpenBrace, never regex-matched,
  // so a default like `{ limitBytes = 1024 * 1024 } = {}` can't desync the scan.
  let pattern;
  if (kind === 'function') {
    pattern = new RegExp(`(?:async\\s+)?function\\s*\\*?\\s+${escaped}\\s*\\(`, 'g');
  } else if (kind === 'method') {
    pattern = new RegExp(`(?:^|[{;\\n])\\s*(?:async\\s+)?(?:\\*\\s*)?${escaped}\\s*\\(`, 'g');
  } else if (kind === 'arrow') {
    pattern = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s*)?\\(`, 'g');
  } else {
    throw new Error(`extractFunctionSource: unknown kind ${JSON.stringify(kind)} (expected 'function'|'method'|'arrow')`);
  }

  const match = findNthIndex(masked, pattern, occurrence);
  if (!match) {
    throw new Error(`extractFunctionSource: ${kind} "${name}" (occurrence ${occurrence}) not found`);
  }
  const start = match.index;
  const openParenIndex = match.index + match[0].length - 1;
  if (masked[openParenIndex] !== '(') {
    throw new Error(`extractFunctionSource: ${kind} "${name}" matcher did not end at "(" (internal pattern bug)`);
  }
  const bodyOpen = findBodyOpenBrace(masked, openParenIndex);
  if (bodyOpen < 0) {
    throw new Error(`extractFunctionSource: ${kind} "${name}" has no body`);
  }
  const end = balancedBraceEnd(masked, bodyOpen);
  if (end < 0) {
    throw new Error(`extractFunctionSource: ${kind} "${name}" braces do not balance`);
  }
  if (start < 0 || end >= source.length || end < start) {
    throw new Error('extractFunctionSource: masked source slice is outside source bounds');
  }
  return { text: source.slice(start, end + 1), start, end: end + 1 };
}

module.exports = { extractFunctionSource, maskStringsAndComments };
