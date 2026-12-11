#!/usr/bin/env node
'use strict';

//
// The defect this gate exists for: 22 consecutive coding-outcome verdict states in
// coding-run-controller.js asserted success and NOT ONE of them read the tool-call
// ledger (collectToolCalls / toolCallCount) before doing so. A zero-tool-call turn that
// merely restates an earlier answer got stamped exactly like a turn that actually did
// the work.
//
// What this checks, in packages/agent/coding/coding-run-controller.js: every `return { ... }`
// whose object literal carries a `status:` property (a coding-outcome verdict) must
// either (a) live inside a function whose body itself references collectToolCalls(...)
// or the toolCallCount identifier — i.e. the verdict path demonstrably consults the
// ledger — or (b) be explicitly allow-listed in lint/zero-work-verdict.config.json with
// a one-line human reason (e.g. "this is a slash-command response, no agent loop ran").
// The allow-list is capped by a ceiling that may only decrease, exactly like
// tools/silent-catch-lint.js's baseline ratchet — so a new verdict path cannot be added
// silently by just appending to the allow-list without deliberately raising the cap.
//
// METHOD: this repo has no AST tooling and none is added here. Detection is
// text-level: mask out strings/comments/regex literals with tools/lib/lint-mask.js
// (preserves byte offsets and newlines, so line numbers and brace positions stay
// correct), then do straightforward brace-depth matching to (1) find named function
// boundaries (`function NAME(...) {`, `const NAME = (...) => {`, `const NAME =
// function(...) {`, and plain class-method `NAME(...) {`) and (2) find every
// `return {` ... `}` span. A return is a "verdict return" if `status\s*:` appears
// anywhere in its masked span. Ambiguous constructs are meant to be FLAGGED, not
// silently passed — a false positive just needs a one-line allow-list entry; a false
// negative is the failure mode this gate exists to prevent.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const TARGET_REL = 'coding/coding-run-controller.js';
const REPO_ROOT = path.resolve(__dirname, '..');
const TARGET_FILE = path.join(REPO_ROOT, TARGET_REL);
const CONFIG_FILE = path.join(REPO_ROOT, 'lint', 'zero-work-verdict.config.json');

const LEDGER_REFERENCE = /\b(?:collectToolCalls|toolCallCount)\b/;
const STATUS_KEY = /\bstatus\s*:/;
const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'do', 'else', 'try', 'finally',
]);

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === openChar) depth += 1;
    else if (source[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

// Find every "function NAME(" opening-paren position for a set of head patterns, then
// walk forward from that paren to locate the block body `{ ... }` (skipping over the
// parameter list, which may itself contain nested parens/braces from default-value
// destructuring — hence matchingDelimiter rather than a param regex).
function findFunctionRanges(masked) {
  const ranges = [];

  const addFromParenOpen = (name, parenOpen, requireArrow) => {
    const parenClose = matchingDelimiter(masked, parenOpen, '(', ')');
    if (parenClose < 0) return;
    let cursor = parenClose + 1;
    while (/\s/.test(masked[cursor] || '')) cursor += 1;
    if (requireArrow) {
      if (masked.slice(cursor, cursor + 2) !== '=>') return;
      cursor += 2;
      while (/\s/.test(masked[cursor] || '')) cursor += 1;
    }
    if (masked[cursor] !== '{') return; // expression-bodied arrow: no `return` keyword possible
    const bodyClose = matchingDelimiter(masked, cursor, '{', '}');
    if (bodyClose < 0) return;
    ranges.push({ name, start: cursor, end: bodyClose });
  };

  // function NAME(...) {
  const declPattern = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let match;
  while ((match = declPattern.exec(masked))) {
    addFromParenOpen(match[1], match.index + match[0].length - 1, false);
  }

  // const/let NAME = function(...) {   [named or anonymous]
  const fnExprPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b[^(]*\(/g;
  while ((match = fnExprPattern.exec(masked))) {
    addFromParenOpen(match[1], match.index + match[0].length - 1, false);
  }

  // const/let NAME = (...) => {   [block-bodied arrows only]
  const arrowPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(/g;
  while ((match = arrowPattern.exec(masked))) {
    addFromParenOpen(match[1], match.index + match[0].length - 1, true);
  }

  // plain class-method shorthand: NAME(...) {  — only at low indent, excluding JS
  // keywords that share the "identifier(" shape (if/for/while/...). Best-effort;
  // over-matching just produces an extra function range, which is harmless.
  const methodPattern = /(?:^|\n)[ \t]{2,6}(?:async\s+)?(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/g;
  while ((match = methodPattern.exec(masked))) {
    const name = match[1];
    if (CONTROL_KEYWORDS.has(name)) continue;
    addFromParenOpen(name, match.index + match[0].length - 1, false);
  }

  return ranges;
}

function findVerdictReturns(masked) {
  const returns = [];
  const pattern = /\breturn\s*\{/g;
  let match;
  while ((match = pattern.exec(masked))) {
    const braceOpen = match.index + match[0].length - 1;
    const braceClose = matchingDelimiter(masked, braceOpen, '{', '}');
    if (braceClose < 0) continue;
    const span = masked.slice(braceOpen, braceClose + 1);
    if (STATUS_KEY.test(span)) {
      returns.push({ index: match.index, braceOpen, braceClose });
    }
  }
  return returns;
}

// Smallest function range whose [start,end] contains the return's brace-open index.
function enclosingFunction(ranges, index) {
  let best = null;
  for (const range of ranges) {
    if (index >= range.start && index <= range.end) {
      if (!best || (range.end - range.start) < (best.end - best.start)) best = range;
    }
  }
  return best;
}

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  const config = JSON.parse(raw);
  if (!Number.isFinite(config.ceiling) || config.ceiling < 0) {
    throw new Error(`invalid ceiling in ${CONFIG_FILE}`);
  }
  if (!Array.isArray(config.allow)) throw new Error(`invalid allow-list in ${CONFIG_FILE}`);
  for (const entry of config.allow) {
    if (!entry.function || !entry.reason) {
      throw new Error(`allow-list entry missing function/reason: ${JSON.stringify(entry)}`);
    }
  }
  return config;
}

function main() {
  const source = fs.readFileSync(TARGET_FILE, 'utf8');
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const config = loadConfig();
  const allowByName = new Map(config.allow.map((entry) => [entry.function, entry]));

  const functionRanges = findFunctionRanges(masked);
  const verdictReturns = findVerdictReturns(masked);

  const unlisted = [];
  const allowed = [];

  for (const ret of verdictReturns) {
    const owner = enclosingFunction(functionRanges, ret.braceOpen);
    const ownerName = owner ? owner.name : '<module-scope>';
    const ownerBody = owner ? masked.slice(owner.start, owner.end + 1) : masked;
    const consultsLedger = LEDGER_REFERENCE.test(ownerBody);
    const line = lineNumber(starts, ret.index);
    const literal = source.slice(ret.braceOpen, Math.min(ret.braceClose + 1, ret.braceOpen + 160)).replace(/\s+/g, ' ').trim();

    if (consultsLedger) continue; // rule (a) satisfied

    const allowEntry = allowByName.get(ownerName);
    if (allowEntry) {
      allowed.push({ line, ownerName, reason: allowEntry.reason });
    } else {
      unlisted.push({ line, ownerName, literal });
    }
  }

  const failures = [];
  for (const item of unlisted) {
    failures.push(
      `${TARGET_REL}:${item.line}: verdict return in "${item.ownerName}" does not consult the tool ledger `
      + `(no collectToolCalls/toolCallCount in its body) and is NOT allow-listed. `
      + `Literal: ${item.literal}`
    );
  }

  if (allowed.length > config.ceiling) {
    failures.push(
      `${TARGET_REL}: ${allowed.length} allow-listed unguarded verdict return(s) exceed the ceiling of `
      + `${config.ceiling} in ${path.relative(REPO_ROOT, CONFIG_FILE)}. The ceiling may only decrease — `
      + `either remove the new allow-list entry or make the verdict path consult collectToolCalls/toolCallCount.`
    );
  }

  if (failures.length) {
    process.stderr.write(`[zero-work-verdict-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `[zero-work-verdict-lint] ok (${verdictReturns.length} verdict return(s) scanned; `
    + `${allowed.length}/${config.ceiling} allow-listed, 0 unlisted)\n`
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[zero-work-verdict-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  findFunctionRanges,
  findVerdictReturns,
  enclosingFunction,
};
