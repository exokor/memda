#!/usr/bin/env node
'use strict';

// answer-owner-lint.js: keeps the deleted FINAL SUMMARY / LATEST ANSWER panel and its server
// pipeline deleted. Two independent checks, ceiling 0 on both:
//
//   Check A -- identifier/class-name ceiling. A fixed list of identifiers and kebab-case CSS
//     class tokens that belonged to the deleted panel/pipeline must never reappear under
//     packages/ctm/{public,lib,server.js,workers,tests}. Exact
//     whole-token matches only (a token boundary is any character outside
//     [A-Za-z0-9_$-]) -- several -protected names share a prefix with banned names and must
//     never be flagged (see D7_ALLOWLIST below; if this lint ever reports one of them, the
//     lint is wrong, never the code).
//
//     Scanning mode: `lib/`, `server.js`, `workers/`, `tests/` are scanned with strings and
//     comments masked (`tools/lib/lint-mask.js` maskNonCode) for BOTH identifier and kebab tokens.
//     `public/` is scanned unmasked for kebab tokens only (CSS class names live in HTML/JS
//     string literals and attribute values there), and masked for identifier tokens. `docs/`
//     is never scanned. `tests/.deflake/` is excluded. This script's own source and
//     `tests/answer-owner-lint.test.js` are excluded by path.
//
//   Check B -- "row content in terminal surface" behavioural backstop for a renamed panel: in
//     packages/ctm/public/**/*.js and public/index.html, any brace-matched innermost
//     function body that contains ALL THREE of (1) a `.textContent =` or `.innerHTML =`
//     assignment, (2) a reference to `.term`/`xterm`/`.terminal-`/`_repaintTerminalViewport`/
//     `_fitTerminalPreservingViewport`, and (3) a reference to `kind`/`stable_key`/
//     `assistant_final`/`data-kind` -- is a hit. Ceiling 0.
//
// CLI: node tools/answer-owner-lint.js [--report]
//   default: exit 1 printing `file:line: message` for every hit.
//   --report: same scan, always exit 0 (inventory mode).
//
// Test override (mirrors tools/dangling-global-lint.js's DANGLING_GLOBAL_LINT_ROOT): point the
// lint at a fixture repository-shaped tree instead of the real one.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('./lib/lint-mask');

const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_ROOT = process.env.ANSWER_OWNER_LINT_ROOT
  ? path.resolve(process.env.ANSWER_OWNER_LINT_ROOT)
  : path.join(REPO_ROOT, 'packages/ctm');

const SELF_SOURCE = path.resolve(__filename);
const EXCLUDED_TEST_PATH = path.join(CTM_ROOT, 'tests', 'answer-owner-lint.test.js');

// Deleting the panel also deleted the server emitters; these two tests legitimately contain the banned strings
// on purpose -- they assert ABSENCE (a guard against the deleted frames/fields ever being
// handled again) or synthetically inject an unrecognized frame to prove it's silently dropped.
// Never a real reappearance of the panel/pipeline; excluded by path, same as the lint's own
// source and its fixture test.
const EXCLUDED_GUARD_TEST_PATHS = new Set([
  path.resolve(path.join(CTM_ROOT, 'tests', 'protocol-no-latest-answer.test.js')),
  path.resolve(path.join(CTM_ROOT, 'tests', 'rendering', 'scenarios', 'final-answer-deep-link.spec.js')),
]);

// Check A -- banned identifiers of the deleted panel/pipeline.
const BANNED_IDENTIFIERS = [
  'latestAnswer',
  '_latestAnswer',
  '_codexFinal',
  '_codexFinalExpanded',
  '_codexFinalPreview',
  '_codexFinalPanelDeferredLayoutTimer',
  'codexTerminalFinal',
  '_codexTerminalFinal',
  'terminalMissing',
  'terminalUnmeasured',
  'replayTruthSensor',
  'latestAssistantFinalV2',
  'latestCodexFinal',
  'TerminalFinalText',
  'fingerprintFinalText',
  'terminalContainsFinalText',
  'CODEX_FINAL_READ_TIMEOUT_MS',
];

const BANNED_KEBAB_TOKENS = [
  'latest-answer',
  'latest-answer-clear',
  'codex-terminal-final',
  'codex-final-panel',
  'codex-final-panel-layout',
  'codex-final-body',
  'codex-final-toggle',
  'codex-final-action',
  'codex-final-actions',
  'codex-final-preview',
  'codex-final-label',
  'codex-final-disclosure',
  'codex-final-summary',
  'codex-final-copy',
  'codex-final-close',
];

// Allowlist for Codex final-EXIT snapshot protection -- a naming collision with "final summary"
// that must be restored rather than reported. If the lint ever reports one of these, the lint is
// wrong -- fix the lint, never the code.
const D7_ALLOWLIST = new Set([
  '_codexFinalSnapshotProtectionActive',
  'CODEX_FINAL_SNAPSHOT_PROTECTION_MS',
  'codex-final-exit',
  '_terminalFinalSnapshotProtectedAt',
]);

// Check B behavioural allowlist ({file, function, why}).
// A genuine non-answer function that legitimately matches all three conditions gets an entry
// here, never a weakening of the predicate itself.
const CHECK_B_ALLOWLIST = [
  {
    file: 'public/index.html',
    function: '_terminalRenderAttachmentDraft',
    why: 'image-attachment tray chip renderer -- token.textContent/status.dataset.kind are the '
      + 'attachment upload-status chip, not conversation-row content; the terminal-referencing '
      + 'match is only the CSS class prefix ".terminal-attachment-*" (tray chips live in the '
      + 'terminal panel DOM but never render assistant_final/stable_key row content into it).',
  },
];

const CHECK_A_ROOTS = ['public', 'lib', 'server.js', 'workers', 'tests'];
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html']);
// public/**/*.css must be scanned too -- the deleted panel's class
// block lived in public/css/app.css, and CSS is exactly where a kebab class name reappears
// first. Only public/ gets .css (CSS doesn't exist meaningfully under lib/server.js/workers/
// tests/, and identifier masking never applies to it -- see scanCheckAFile).
const PUBLIC_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.css']);

function isExcludedPath(rel) {
  if (rel.startsWith(`tests${path.sep}.deflake${path.sep}`) || rel === `tests${path.sep}.deflake`) return true;
  return false;
}

function walk(root, current, files, extensions) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      walk(root, full, files, extensions);
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      const canonical = path.resolve(full);
      if (canonical === SELF_SOURCE || canonical === path.resolve(EXCLUDED_TEST_PATH)) continue;
      if (EXCLUDED_GUARD_TEST_PATHS.has(canonical)) continue;
      const rel = path.relative(root, full);
      if (isExcludedPath(rel)) continue;
      files.push(full);
    }
  }
  return files;
}

function collectCheckAFiles(projectRoot) {
  const files = [];
  for (const rootName of CHECK_A_ROOTS) {
    const full = path.join(projectRoot, rootName);
    const extensions = rootName === 'public' ? PUBLIC_EXTENSIONS : SOURCE_EXTENSIONS;
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walk(full, full, files, extensions);
    } else if (stat.isFile() && extensions.has(path.extname(full))) {
      const canonical = path.resolve(full);
      if (canonical !== SELF_SOURCE && canonical !== path.resolve(EXCLUDED_TEST_PATH)) files.push(full);
    }
  }
  return files;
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

function escapeRegExp(token) {
  return String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Exact whole-token match: a token boundary is any character outside [A-Za-z0-9_$-].
function tokenRegex(token) {
  return new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegExp(token)}(?![A-Za-z0-9_$-])`, 'g');
}

function findTokenHits(text, starts, tokens) {
  const hits = [];
  for (const token of tokens) {
    if (D7_ALLOWLIST.has(token)) continue; // never scan for a token that's also banned+allowlisted by construction
    const regex = tokenRegex(token);
    let match;
    while ((match = regex.exec(text))) {
      hits.push({ line: lineNumber(starts, match.index), token });
    }
  }
  return hits;
}

// Check A: scans one file, returns [{line, token}].
function scanCheckAFile(projectRoot, file) {
  const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const starts = lineStarts(source);
  const hits = [];
  const isCss = path.extname(file) === '.css';

  // A CSS file has no JS identifiers and maskNonCode's JS-syntax masking (regex/template
  // literal state machine) is meaningless applied to CSS -- never run identifier masking or the
  // identifier scan on it; it only ever gets the unmasked kebab-token scan below.
  if (!isCss) {
    const masked = maskNonCode(source);
    // Identifiers: always masked (strings/comments hidden), across every Check A root.
    hits.push(...findTokenHits(masked, starts, BANNED_IDENTIFIERS));

    // Kebab tokens: public/ scans the unmasked text (CSS class names live in strings/attrs);
    // everything else (lib/, server.js, workers/, tests/) scans the masked text, same as
    // identifiers.
    const isPublic = rel === 'public' || rel.startsWith('public/');
    const kebabText = isPublic ? source : masked;
    hits.push(...findTokenHits(kebabText, starts, BANNED_KEBAB_TOKENS));
  } else {
    // CSS only ever lives under public/ (collectCheckAFiles only hands .css files to this
    // function for the public root) -- always the unmasked kebab-token scan.
    hits.push(...findTokenHits(source, starts, BANNED_KEBAB_TOKENS));
  }

  return hits.map(hit => ({ file: rel, line: hit.line, token: hit.token }));
}

function runCheckA(projectRoot) {
  const files = collectCheckAFiles(projectRoot);
  const hits = [];
  for (const file of files) hits.push(...scanCheckAFile(projectRoot, file));
  return hits;
}

// Check B ---------------------------------------------------------------

const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);

function isIdentPart(char) {
  return /[\w$]/.test(char || '');
}

function skipWhitespaceBack(source, index) {
  let cursor = index;
  while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
  return cursor;
}

function matchingOpenParen(source, closeIndex) {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index -= 1) {
    if (source[index] === ')') depth += 1;
    else if (source[index] === '(') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function wordEndingAt(source, index) {
  // index points at the last character of a word (inclusive); returns {start, word}.
  let end = index + 1;
  let start = index;
  while (start >= 0 && isIdentPart(source[start])) start -= 1;
  start += 1;
  return { start, word: source.slice(start, end) };
}

// Heuristic function-brace detector: is the `{` at braceIndex the opening brace of a function
// body (declaration, expression, method shorthand, or arrow with a block body)? Excludes
// control-flow blocks (if/for/while/switch/catch/with) and bare blocks/object literals.
function isFunctionBraceStart(masked, braceIndex) {
  let cursor = skipWhitespaceBack(masked, braceIndex - 1);
  if (cursor < 0) return false;

  // Arrow function with a block body: `... => {`
  if (masked[cursor] === '>' && masked[cursor - 1] === '=') return true;

  if (masked[cursor] === ')') {
    const openParen = matchingOpenParen(masked, cursor);
    if (openParen < 0) return false;
    let before = skipWhitespaceBack(masked, openParen - 1);
    if (before < 0) return false; // top-level `(...) {` with nothing before -- not a function
    if (isIdentPart(masked[before])) {
      const { start, word } = wordEndingAt(masked, before);
      if (CONTROL_KEYWORDS.has(word)) return false;
      if (word === 'function') return true;
      // `function name(...)`
      const beforeWord = skipWhitespaceBack(masked, start - 1);
      if (beforeWord >= 0 && isIdentPart(masked[beforeWord])) {
        const prior = wordEndingAt(masked, beforeWord);
        if (prior.word === 'function') return true;
      }
      // method shorthand `name(...) {` (object/class method) or a plain named function
      // expression assigned to a property -- both are legitimate function bodies here.
      return true;
    }
    // `function (...)  {` (anonymous) -- masked[before] is not an identifier char, check for
    // a preceding `function` keyword just past whitespace.
    return false;
  }
  return false;
}

function findFunctionBodies(masked) {
  const bodies = [];
  const stack = [];
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '{') {
      stack.push({ start: index, isFn: isFunctionBraceStart(masked, index) });
    } else if (char === '}') {
      const top = stack.pop();
      if (top && top.isFn) bodies.push({ start: top.start, end: index });
    }
  }
  return bodies;
}

const CHECK_B_ASSIGNMENT = /\.(?:textContent|innerHTML)\s*=(?!=)/;
// `.term` is boundary-checked (not followed by another identifier char) so it matches a real
// `s.term`/`session.term` reference without also matching an unrelated `.terminal`/
// `.termination` property access -- the CSS class prefix `.terminal-` is its own separate,
// unambiguous entry below.
const CHECK_B_TERM_DOT = /\.term(?![A-Za-z0-9_$])/;
const CHECK_B_TERMINAL_REFS = ['xterm', '.terminal-', '_repaintTerminalViewport', '_fitTerminalPreservingViewport'];
const CHECK_B_ROW_REFS = ['kind', 'stable_key', 'assistant_final', 'data-kind'];

function bodyMatchesCheckB(rawBody) {
  if (!CHECK_B_ASSIGNMENT.test(rawBody)) return false;
  const hasTerminalRef = CHECK_B_TERM_DOT.test(rawBody) || CHECK_B_TERMINAL_REFS.some(ref => rawBody.includes(ref));
  if (!hasTerminalRef) return false;
  if (!CHECK_B_ROW_REFS.some(ref => rawBody.includes(ref))) return false;
  return true;
}

// A function's OWN text: its body with every nested function body's range blanked out (so a
// signal that only lives inside a nested closure never counts toward an OUTER function's
// match -- all three conditions must sit inside the SAME brace-matched innermost function)
// and comments stripped (a code-shaped word inside a comment, e.g. "xterm's documented hover
// behaviour", must never count as a code reference).
function ownBodyText(commentStrippedSource, body, allBodies) {
  const chars = commentStrippedSource.slice(body.start, body.end + 1).split('');
  for (const other of allBodies) {
    if (other === body) continue;
    if (other.start <= body.start || other.end >= body.end) continue; // not strictly nested
    const start = other.start - body.start;
    const end = other.end - body.start;
    for (let index = start; index <= end; index += 1) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
    }
  }
  return chars.join('');
}

function isAllowlistedCheckB(rel, functionName) {
  return CHECK_B_ALLOWLIST.some(entry => entry.file === rel && entry.function === functionName);
}

// Best-effort function name for a body's opening brace (for the allowlist and for readable hits).
function nameNear(source, braceIndex) {
  let cursor = skipWhitespaceBack(source, braceIndex - 1);
  if (source[cursor] === ')') {
    const openParen = matchingOpenParen(source, cursor);
    if (openParen >= 0) {
      let before = skipWhitespaceBack(source, openParen - 1);
      if (before >= 0 && isIdentPart(source[before])) {
        const { word } = wordEndingAt(source, before);
        if (word !== 'function') return word;
      }
    }
  }
  return '(anonymous)';
}

function scanCheckBFile(projectRoot, file) {
  const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const starts = lineStarts(source);
  const masked = maskNonCode(source);
  const bodies = findFunctionBodies(masked);
  const commentStripped = stripComments(source);

  const hits = [];
  for (const body of bodies) {
    const ownText = ownBodyText(commentStripped, body, bodies);
    if (!bodyMatchesCheckB(ownText)) continue;
    const functionName = nameNear(source, body.start);
    if (isAllowlistedCheckB(rel, functionName)) continue;
    hits.push({ file: rel, line: lineNumber(starts, body.start), functionName });
  }
  return hits;
}

function collectCheckBFiles(projectRoot) {
  const files = [];
  const publicDir = path.join(projectRoot, 'public');
  if (fs.existsSync(publicDir) && fs.statSync(publicDir).isDirectory()) {
    walk(publicDir, publicDir, files, SOURCE_EXTENSIONS);
  }
  return files.filter(file => file.endsWith('.js') || path.resolve(file) === path.resolve(publicDir, 'index.html'));
}

function runCheckB(projectRoot) {
  const files = collectCheckBFiles(projectRoot);
  const hits = [];
  for (const file of files) hits.push(...scanCheckBFile(projectRoot, file));
  return hits;
}

// CLI ---------------------------------------------------------------------

function option(args, name) {
  return args.includes(name);
}

function main() {
  const args = process.argv.slice(2);
  const report = option(args, '--report');

  const checkAHits = runCheckA(CTM_ROOT);
  const checkBHits = runCheckB(CTM_ROOT);

  const messages = [
    ...checkAHits.map(hit => `${hit.file}:${hit.line}: check A banned token '${hit.token}'`),
    ...checkBHits.map(hit => `${hit.file}:${hit.line}: check B row-content-in-terminal-surface in function ${hit.functionName}`),
  ];

  if (report) {
    console.log(`[answer-owner-lint] --report: check A ${checkAHits.length} hit(s), check B ${checkBHits.length} hit(s)`);
    for (const message of messages) console.log(`  ${message}`);
    process.exitCode = 0;
    return;
  }

  if (messages.length) {
    console.error(`[answer-owner-lint] FAIL: ${messages.length} hit(s)`);
    for (const message of messages) console.error(`  ${message}`);
    process.exitCode = 1;
    return;
  }
  console.log('[answer-owner-lint] OK: 0 hits (check A + check B)');
}

module.exports = {
  BANNED_IDENTIFIERS,
  BANNED_KEBAB_TOKENS,
  D7_ALLOWLIST,
  CHECK_B_ALLOWLIST,
  tokenRegex,
  scanCheckAFile,
  runCheckA,
  bodyMatchesCheckB,
  findFunctionBodies,
  scanCheckBFile,
  runCheckB,
};

if (require.main === module) main();
