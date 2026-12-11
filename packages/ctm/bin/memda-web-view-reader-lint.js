#!/usr/bin/env node
'use strict';

// Web-view sanitized-reader lint. Companion to bin/session-access-lint.js -- same
// walk/mask/allowlist shape.
//
// readMemdaCtmHistory (lib/memda-ctm-history.js) is the SANITIZED reader: it never
// carries metadata (Conv-view-only contract -- a regression guard in
// tests/memda-session-view-truth-server.test.js enforces the no-metadata shape).
// The Web view's serve path must always go through the RAW fold
// (readMemdaCtmTurnSource) + _memdaHistoryForSessionUi, which carries
// metadata.turnId on every row. A Web-view caller that reaches for
// readMemdaCtmHistory (or its internal _sanitizeStoredMemdaHistory helper)
// instead would silently drop turn identity from every row it touches.
//
// This lint scans server.js, lib/**/*.js and bin/**/*.js (never tests) for call
// sites of readMemdaCtmHistory( / _sanitizeStoredMemdaHistory( OUTSIDE
// lib/memda-ctm-history.js itself (where both are defined and legitimately
// call each other). Every hit must be listed in
// lint/memda-web-view-readers.allowlist.json (a JSON array of
// { "file": "<repo-relative path>", "reason": "<Conv/review lane>" }) -- as of
// this lint's introduction the array is EMPTY: `grep -rn
// "readMemdaCtmHistory(\|_sanitizeStoredMemdaHistory(" server.js lib bin` (excluding
// lib/memda-ctm-history.js and tests) finds zero production callers today; every
// existing caller reaches history through readMemdaCtmTurnSource or the raw fold.
//
// Unlike the ratchet lints (session-access-lint.js et al.), this is a hard
// allowlist, not a shrinking-ceiling count: a hit either matches a listed file or
// the lint fails outright with file:line. There is no --update-baseline; a new
// legitimate Conv/review caller is added to the allowlist by hand (it is not a
// ratchet baseline, so the "never hand-edit" rule for baselines does not apply to
// it -- it is authored the same way lint/session-access.config.json's own config
// values are).

const fs = require('node:fs');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const SOURCE_EXTENSIONS = new Set(['.js']);
const SCAN_ROOTS = ['server.js', 'lib', 'bin'];
const EXEMPT_FILE = 'lib/memda-ctm-history.js';
const TARGET_PATTERNS = [
  { name: 'readMemdaCtmHistory', re: /\breadMemdaCtmHistory\s*\(/g },
  { name: '_sanitizeStoredMemdaHistory', re: /\b_sanitizeStoredMemdaHistory\s*\(/g },
];
const DEFAULT_ALLOWLIST_PATH = 'lint/memda-web-view-readers.allowlist.json';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.name === 'tests' || entry.name === 'tests-integration' || entry.name === 'tests-e2e') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function collectFiles(projectRoot) {
  const files = [];
  for (const rootRel of SCAN_ROOTS) {
    const full = path.join(projectRoot, rootRel);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(projectRoot, full, files);
    else if (stat.isFile() && SOURCE_EXTENSIONS.has(path.extname(full))) files.push(full);
  }
  return files;
}

function findHits(projectRoot) {
  const hits = [];
  for (const file of collectFiles(projectRoot)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (rel === EXEMPT_FILE) continue;
    const source = readLintSource(file);
    const masked = maskNonCode(source);
    for (const { name, re } of TARGET_PATTERNS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(masked))) {
        const line = masked.slice(0, match.index).split('\n').length;
        hits.push({ file: rel, line, name });
      }
    }
  }
  return hits;
}

function loadAllowlist(allowlistPath) {
  if (!fs.existsSync(allowlistPath)) return new Set();
  const parsed = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${allowlistPath} must contain a JSON array`);
  return new Set(parsed.map((entry) => String(entry && entry.file || '')));
}

function run(projectRoot, allowlistPath) {
  const hits = findHits(projectRoot);
  const allowed = loadAllowlist(allowlistPath);
  const unlisted = hits.filter((hit) => !allowed.has(hit.file));
  const output = unlisted.length
    ? unlisted.map((hit) => `${hit.file}:${hit.line}: unlisted call to ${hit.name}(); add an entry to ${path.relative(projectRoot, allowlistPath)} or route through the raw fold instead`).join('\n')
    : 'memda-web-view-reader lint passed';
  return { ok: unlisted.length === 0, output, hits, unlisted };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const projectRoot = option(args, '--root') || process.cwd();
  const allowlistPath = path.resolve(projectRoot, option(args, '--allowlist') || DEFAULT_ALLOWLIST_PATH);
  const result = run(projectRoot, allowlistPath);
  (result.ok ? console.log : console.error)(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = { run, findHits, loadAllowlist };
