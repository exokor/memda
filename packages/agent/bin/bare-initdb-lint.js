#!/usr/bin/env node
'use strict';

// Bare initDb()
// outside the brain's OWNER set is hazardous -- see ensureDb()'s own comment
// in packages/agent/brain.js, and "who is allowed to hold the write
// connection" ruling. This lint is zero-tolerance, not a ratchet: every
// non-allowlisted call site was converted to ensureDb() in the same work
// package, so any NEW bare `X.initDb(` call site outside the allowlist is a
// regression, not a pre-existing count to freeze.
//
// ALLOWLIST is exactly the OWNER set -- not "boot entrypoints" in
// general. Each of these is the one process/role permitted to establish the
// FIRST connection at a specific path, which is exactly what ensureDb() must
// never second-guess:
//   - packages/agent/agent.js                            -- the daemon's own boot
//                                                    sequence; the primary
//                                                    owner.
//   - packages/agent/brain.js itself                      -- initDb()/ensureDb()/
//                                                    initReadonlyDb() are
//                                                    defined here; ensureDb()
//                                                    calling initDb()
//                                                    internally is not a
//                                                    violation of itself.
//   - packages/agent/workers/brain-owner-worker.js        -- the dedicated
//                                                    brain-owner child process
//                                                    (forked owner).
//   - packages/agent/workers/coding-journal-writer-child.js -- the one-shot journal
//                                                    writer child that keeps an
//                                                    explicit owner grant.
//   - test files (tests/**, tests-integration/**, tests-e2e/**) -- fixtures
//     intentionally open/reopen a scratch DB at an explicit path per test;
//     that is a different concern from the shared-daemon-singleton hazard.
//
// packages/agent/hooks/cli.js and the rest of packages/agent/workers/** are deliberately NOT
// allowlisted here: hooks/cli.js no longer calls initDb() (converted
// to ensureDb()), and every other worker under workers/** goes through
// ensureDb()/the brain-owner IPC path rather than opening its own connection.
// A bare `.initDb(` reappearing in either is a regression, not a boot
// entrypoint to re-admit.
//
// Everything else under packages/agent/ that calls `<identifier>.initDb(` is a
// violation. Comments are stripped first so prose mentions never count.

const fs = require('node:fs');
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

const ALLOWLISTED_FILES = new Set([
  'agent.js',
  'brain.js',
  'workers/brain-owner-worker.js',
  'workers/coding-journal-writer-child.js',
]);

function isAllowlisted(rel) {
  if (ALLOWLISTED_FILES.has(rel)) return true;
  if (rel.startsWith('tests/')) return true;
  if (rel.startsWith('tests-integration/')) return true;
  if (rel.startsWith('tests-e2e/')) return true;
  return false;
}

function walk(current, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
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

// `<identifier>.initDb(` -- deliberately matches a member-call shape only
// (brain.initDb(), localBrain.initDb(), ...), not a bare `initDb(` reference
// inside brain.js's own definitions of initDb/ensureDb/initReadonlyDb.
const BARE_INITDB_RE = /\b[A-Za-z_$][A-Za-z0-9_$]*\.initDb\s*\(/g;

function scanFile(root, file) {
  const rel = path.relative(root, file).replace(/\\/g, '/');
  if (isAllowlisted(rel)) return [];
  const source = readLintSource(file);
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const hits = [];
  let match;
  BARE_INITDB_RE.lastIndex = 0;
  while ((match = BARE_INITDB_RE.exec(stripped))) {
    hits.push({ rel, line: lineNumber(starts, match.index) });
  }
  return hits;
}

function lintBareInitDb(root = ROOT) {
  const violations = [];
  for (const file of walk(root)) {
    violations.push(...scanFile(root, file));
  }
  violations.sort((a, b) => (a.rel === b.rel ? a.line - b.line : a.rel.localeCompare(b.rel)));
  return violations;
}

function main() {
  const violations = lintBareInitDb();
  if (violations.length > 0) {
    process.stderr.write('[bare-initdb-lint] failed\n');
    for (const v of violations) {
      process.stderr.write(`  - ${v.rel}:${v.line} calls .initDb() outside the boot-entrypoint allowlist -- use .ensureDb() instead\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[bare-initdb-lint] ok (0 violations outside the boot-entrypoint allowlist)\n`);
}

module.exports = { lintBareInitDb, isAllowlisted };

if (require.main === module) main();
