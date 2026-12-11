#!/usr/bin/env node
'use strict';

// overlay-mount-lint.js — the "one mount site" gate:
// one reader only.
//
// Deleted the second overlay owner (public/js/history-window-controller.js, the v2/v3
// transcript reader) so terminal-history-viewport.js's Controller is now the ONLY reader.
// `_mountOverlay` stays the single helper that is the ONLY place `this.active` is ever
// flipped to `true`, and the ONLY caller of `_buildDom(` (besides `_buildDom`'s own
// definition). A future edit that reintroduces a second "just build the DOM and flip
// active" path outside that helper -- or a second overlay controller file entirely --
// would silently reopen the exact bug class this lint exists to keep shut.
//
// Scans public/js/terminal-history-viewport.js. Fails (exit 1, printing file:line) when:
//   - a `_buildDom(` CALL (not its own function definition) appears outside a
//     `_mountOverlay` function body;
//   - a `.active = true` assignment appears outside a `_mountOverlay` function
//     body;
//   - the total count of `_mountOverlay` function definitions in that file is
//     not exactly 1 (catches both "someone deleted the helper" and "someone
//     added a second one");
//   - public/js/history-window-controller.js exists at all -- the point of the gate was
//     deleting the second reader, so its reappearance (a revert, a bad merge, a stray
//     recreate) is itself a violation, independent of anything it contains.
//
// CTM_OVERLAY_MOUNT_LINT_ROOT overrides the packages/ctm root this scans
// (test override, mirrors DANGLING_GLOBAL_LINT_ROOT's pattern in
// tools/dangling-global-lint.js) — lets tests point the lint at a throwaway
// fixture tree with an injected stray site instead of the real files.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const CTM_ROOT = process.env.CTM_OVERLAY_MOUNT_LINT_ROOT
  ? path.resolve(process.env.CTM_OVERLAY_MOUNT_LINT_ROOT)
  : path.resolve(__dirname, '..');

const FILES = [
  'public/js/terminal-history-viewport.js',
];

// The second reader this lint used to also scan. Its mere existence is a violation.
const FORBIDDEN_SECOND_READER = 'public/js/history-window-controller.js';

const MOUNT_OVERLAY_DEF = /\bfunction\s+_mountOverlay\s*\(/g;
const BUILD_DOM_DEF = /\bfunction\s+_buildDom\s*\(/g;
const BUILD_DOM_REF = /\b_buildDom\s*\(/g;
const ACTIVE_TRUE_ASSIGN = /\.active\s*=\s*true\b/g;

function lineNumber(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function matchingBrace(source, openIndex) {
  let depth = 0;
  for (let cursor = openIndex; cursor < source.length; cursor += 1) {
    if (source[cursor] === '{') depth += 1;
    else if (source[cursor] === '}') {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return -1;
}

// Given the index of the `function` keyword in a `function _mountOverlay(`
// definition, returns [bodyOpenBraceIndex, bodyCloseBraceIndex]. Skips past
// the parameter list first so a default-value object literal in the params
// can never be mistaken for the body's opening brace.
function functionBodySpan(masked, defIndex) {
  const parenIndex = masked.indexOf('(', defIndex);
  if (parenIndex < 0) throw new Error('overlay-mount-lint: no parameter list after _mountOverlay definition');
  let depth = 0;
  let parenClose = -1;
  for (let cursor = parenIndex; cursor < masked.length; cursor += 1) {
    if (masked[cursor] === '(') depth += 1;
    else if (masked[cursor] === ')') {
      depth -= 1;
      if (depth === 0) { parenClose = cursor; break; }
    }
  }
  if (parenClose < 0) throw new Error('overlay-mount-lint: unbalanced parameter list on _mountOverlay definition');
  const braceOpen = masked.indexOf('{', parenClose);
  if (braceOpen < 0) throw new Error('overlay-mount-lint: no opening brace after _mountOverlay definition');
  const braceClose = matchingBrace(masked, braceOpen);
  if (braceClose < 0) throw new Error('overlay-mount-lint: unbalanced braces on _mountOverlay definition body');
  return [braceOpen, braceClose];
}

function insideAnySpan(index, spans) {
  return spans.some(([start, end]) => index >= start && index <= end);
}

// Scans one file's source. Returns { mountOverlayDefCount, buildDomDefCount, violations }.
function scanFile(relPath, source) {
  const masked = maskNonCode(source);
  const violations = [];

  const mountOverlaySpans = [];
  let match;
  MOUNT_OVERLAY_DEF.lastIndex = 0;
  while ((match = MOUNT_OVERLAY_DEF.exec(masked))) {
    mountOverlaySpans.push(functionBodySpan(masked, match.index));
  }

  // Index of the `_buildDom` identifier itself within each
  // `function _buildDom(` definition (not the `function` keyword's index) —
  // this is exactly where BUILD_DOM_REF also matches on that same statement,
  // so a direct index comparison below tells "is this match the definition"
  // apart from "is this match a call" without any proximity heuristics.
  const buildDomDefIdentifierIndexes = [];
  BUILD_DOM_DEF.lastIndex = 0;
  while ((match = BUILD_DOM_DEF.exec(masked))) {
    buildDomDefIdentifierIndexes.push(match.index + match[0].indexOf('_buildDom'));
  }

  BUILD_DOM_REF.lastIndex = 0;
  while ((match = BUILD_DOM_REF.exec(masked))) {
    // The definition's own `function _buildDom(` also matches this pattern
    // (the identifier immediately followed by `(`) — exempt it explicitly;
    // it is not a call site.
    if (buildDomDefIdentifierIndexes.includes(match.index)) continue;
    if (!insideAnySpan(match.index, mountOverlaySpans)) {
      violations.push({ file: relPath, line: lineNumber(source, match.index), kind: '_buildDom( call outside _mountOverlay' });
    }
  }

  ACTIVE_TRUE_ASSIGN.lastIndex = 0;
  while ((match = ACTIVE_TRUE_ASSIGN.exec(masked))) {
    if (!insideAnySpan(match.index, mountOverlaySpans)) {
      violations.push({ file: relPath, line: lineNumber(source, match.index), kind: '.active = true assignment outside _mountOverlay' });
    }
  }

  return { mountOverlayDefCount: mountOverlaySpans.length, violations };
}

function run(root) {
  const violations = [];
  let mountOverlayDefTotal = 0;
  for (const relPath of FILES) {
    const fullPath = path.join(root, relPath);
    const source = fs.readFileSync(fullPath, 'utf8');
    const result = scanFile(relPath, source);
    mountOverlayDefTotal += result.mountOverlayDefCount;
    violations.push(...result.violations);
  }
  if (mountOverlayDefTotal !== 1) {
    violations.push({
      file: FILES.join(', '),
      line: 0,
      kind: `expected exactly 1 _mountOverlay definition, found ${mountOverlayDefTotal}`,
    });
  }
  if (fs.existsSync(path.join(root, FORBIDDEN_SECOND_READER))) {
    violations.push({
      file: FORBIDDEN_SECOND_READER,
      line: 0,
      kind: 'a second overlay reader has reappeared -- it was deleted so terminal-history-viewport.js stays the only reader',
    });
  }
  return violations;
}

function formatViolation(violation) {
  return `${violation.file}:${violation.line} ${violation.kind}`;
}

if (require.main === module) {
  const violations = run(CTM_ROOT);
  if (violations.length) {
    console.error('[overlay-mount-lint] failed');
    for (const violation of violations) {
      console.error(`  ${formatViolation(violation)}`);
    }
    process.exit(1);
  }
  console.log('[overlay-mount-lint] ok (1 _mountOverlay definition, no stray mount sites, no second reader)');
}

module.exports = { run, scanFile, formatViolation, FILES };
