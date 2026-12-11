#!/usr/bin/env node
'use strict';

// Registered in tools/test-gate.sh's G0 phase beside model-facts-lint, gated on a change under
// packages/shared/, packages/agent/, packages/ctm/ or this script.
//
//   Copy parity      HISTORICAL: packages/shared/sqlite-write-lock.js used to have a byte-identical
//                        packages/agent/shared/sqlite-write-lock.js twin (and several siblings — the retry
//                        helper, the provider-key module, the pair-protocol module) that memda
//                        required by its own copy; drift between the two already caused real bugs.
//                        A design rule removed every such packages/agent/shared/
//                        duplicate: memda now requires the single packages/shared/ copy directly (one file,
//                        nothing left to drift). IDENTICAL_COPY_PAIRS is kept, empty, so a future
//                        vendored-copy pair re-registers here instead of inventing a new mechanism.
//   lock-DB isolation  The write lock's exclusion primitive is a kernel lock (BEGIN EXCLUSIVE,
//                        timeout 0) on `<db>.write-lock.mutex`. POSIX advisory locks are per-process,
//                        so an unrelated open()+close() on that file silently DROPS a live holder's
//                        lock: only the lock module may name the path, plus the files that
//                        document it or deliberately test it (LOCK_DB_LITERAL_ALLOWED below). The CTM
//                        test-template copier must also skip lock names, or a clone is created beside
//                        a stale lock.
//
// Usage: node tools/lint-shared-copy-parity.js [--report]
//   exit 0 clean, exit 1 violations (one per line: <file>:<line>: <what>).
//   LINT_SHARED_COPY_PARITY_ROOT points the scan at a synthetic tree (used by
//   tests/lint-shared-copy-parity.test.js).

const fs = require('node:fs');
const path = require('node:path');

const SCAN_ROOT = path.resolve(process.env.LINT_SHARED_COPY_PARITY_ROOT || path.join(__dirname, '..'));

// Each group names a canonical module followed by its package copies. Empty now — see the
// header note above. Re-register a group here if a future vendored copy is introduced.
const IDENTICAL_COPY_PAIRS = [];

// The lock DB path literal. A directory prefix (trailing '/') allows a whole subtree.
const LOCK_DB_LITERAL = '.write-lock.mutex';
const LOCK_DB_LITERAL_ALLOWED = [
  { path: 'packages/shared/sqlite-write-lock.js', reason: 'defines the lock-DB path' },
  { path: 'tools/lint-shared-copy-parity.js', reason: 'this allowlist table' },
  { path: 'packages/ctm/docs/', reason: 'the docs tree quotes the path' },
  { path: 'packages/ctm/tests-integration/sqlite-write-lock-churn.test.js', reason: 'the hazard test must name the lock DB it drops the lock with' },
  { path: 'tests/lint-shared-copy-parity.test.js', reason: 'the test plants the literal to prove the check fires' },
  { path: 'tests/fs-event-census.test.js', reason: 'the fs-event census classifier test asserts the lock DB classifies as a lock file' },
  { path: 'packages/installer/tests/migrate-files.test.js', reason: 'the migrator file-step test plants a lock DB in a fake install to prove it is classified skip (lstat only, never opened or copied)' },
  { path: 'packages/ctm/lib/core-db-shrink.js', reason: 'the holder census documents why it must never open the lock DB, naming the path it deliberately avoids' },
];

// The CTM test-template copier must not carry a lock path (or its .mutex sibling)
// into a clone. Asserted positively so deleting the skip fails this lint.
const TEMPLATE_COPIER = 'packages/ctm/tests/helpers/temp-db.js';
const TEMPLATE_COPIER_SKIP_PATTERN = /includes\(\s*(['"`])\.write-lock\1\s*\)/;

const SCAN_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.json', '.sh', '.html', '.md']);
const SKIP_DIRS = new Set(['node_modules', '.git']);
// A file this large is a generated artifact, not a hand-written path site.
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

function toRel(abs) {
  return path.relative(SCAN_ROOT, abs).split(path.sep).join('/');
}

function isAllowedLiteralSite(rel) {
  return LOCK_DB_LITERAL_ALLOWED.some(({ path: allowed }) => (
    allowed.endsWith('/') ? rel.startsWith(allowed) : rel === allowed
  ));
}

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    // Dot-directories are scratch/state (e.g. .scratch-briefs), never source.
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function firstDifferingLine(a, b) {
  const aLines = a.split('\n');
  const bLines = b.split('\n');
  const max = Math.max(aLines.length, bLines.length);
  for (let i = 0; i < max; i += 1) {
    if (aLines[i] !== bLines[i]) {
      const clip = (line) => (line === undefined ? '<end of file>' : line.trim().slice(0, 120));
      return { line: i + 1, a: clip(aLines[i]), b: clip(bLines[i]) };
    }
  }
  return null;
}

function checkCopyParity(violations) {
  for (const [source, ...copies] of IDENTICAL_COPY_PAIRS) {
    // The exported layout COLLAPSES a pair: the destination path map sends both packages/agent/shared/ and
    // packages/shared/ to packages/shared/ (the export routing registry), so the two members of the pair are
    // one and the same file. One file cannot drift from itself, so such a pair is satisfied by
    // construction: skip it, with no copy to compare. In particular the collapse must never be
    // reported as a missing copy — nothing is missing, there is just one file instead of two.
    const distinctCopies = copies.filter((copy) => copy !== source);
    if (distinctCopies.length === 0) continue;
    const sourceAbs = path.join(SCAN_ROOT, source);
    let sourceText = null;
    try {
      sourceText = fs.readFileSync(sourceAbs, 'utf8');
    } catch {
      /* expected: a synthetic test tree may not carry the module at all; the copy loop below
         reports both paths as missing rather than throwing out of the lint. */
    }
    if (sourceText === null) {
      violations.push(`${source}:1: missing — both module copies must be present`);
      continue;
    }
    for (const copy of distinctCopies) {
      const copyAbs = path.join(SCAN_ROOT, copy);
      let copyText = null;
      try {
        copyText = fs.readFileSync(copyAbs, 'utf8');
      } catch {
        /* expected: see above — a missing copy is a violation, reported below, not a crash. */
      }
      if (copyText === null) {
        violations.push(`${copy}:1: missing — must be a byte-identical copy of ${source}`);
        continue;
      }
      if (copyText === sourceText) continue;
      const diff = firstDifferingLine(sourceText, copyText);
      violations.push(`${copy}:${diff ? diff.line : 1}: differs from ${source}`
        + (diff ? ` (${source}:${diff.line} = ${diff.a} | ${copy}:${diff.line} = ${diff.b})` : ''));
    }
  }
}

function checkLockDbLiteral(violations, files) {
  for (const file of files) {
    const rel = toRel(file);
    if (isAllowedLiteralSite(rel)) continue;
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      /* expected: the tree can change under the walk (a build output racing the scan); a file
         that vanished has no literal to report. */
      continue;
    }
    if (stat.size > MAX_SCAN_BYTES) continue;
    let text;
    try {
      // latin1: one byte per char, no UTF-8 decode cost — the literal is ASCII.
      text = fs.readFileSync(file, 'latin1');
    } catch {
      /* expected: unreadable files (permissions, a vanished path) carry no literal we can prove;
         the alternative — failing the lint on an unreadable generated file — would be a false
         positive on a tree this lint does not own. */
      continue;
    }
    let index = text.indexOf(LOCK_DB_LITERAL);
    while (index !== -1) {
      const line = text.slice(0, index).split('\n').length;
      violations.push(`${rel}:${line}: names ${LOCK_DB_LITERAL} outside the write-lock module — `
        + 'opening that file drops a live holder\'s POSIX lock');
      index = text.indexOf(LOCK_DB_LITERAL, index + LOCK_DB_LITERAL.length);
    }
  }
}

function checkTemplateCopier(violations) {
  const abs = path.join(SCAN_ROOT, TEMPLATE_COPIER);
  if (!fs.existsSync(abs)) return;
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    /* expected: see checkLockDbLiteral — an unreadable copier cannot be proven to skip lock
       names, and the unit test's synthetic tree may omit it entirely (handled above). */
    return;
  }
  if (!TEMPLATE_COPIER_SKIP_PATTERN.test(text)) {
    violations.push(`${TEMPLATE_COPIER}:1: the sibling-copy loop must skip names containing `
      + '.write-lock — a clone would otherwise be created beside a stale lock');
  }
}

function main() {
  const report = process.argv.includes('--report');
  const files = walk(SCAN_ROOT);
  const violations = [];
  checkCopyParity(violations);
  checkLockDbLiteral(violations, files);
  checkTemplateCopier(violations);
  if (violations.length > 0) {
    console.error('[lint-shared-copy-parity] failed');
    for (const violation of violations) console.error(`  - ${violation}`);
    console.error('  A copy drift is fixed by copying the module, not by editing the lint; the lock-DB'
      + ' literal allowlist is a table at the top of tools/lint-shared-copy-parity.js (add the file AND'
      + ' its reason — an unexplained entry is a hole).');
    process.exitCode = 1;
    return;
  }
  if (report) {
    console.log(`[lint-shared-copy-parity] clean: ${files.length} file(s) scanned under ${SCAN_ROOT}`);
    console.log(`[lint-shared-copy-parity]   copies identical: ${IDENTICAL_COPY_PAIRS.map((group) => group.join(' = ')).join('; ')}`);
    console.log(`[lint-shared-copy-parity]   "${LOCK_DB_LITERAL}" allowed in: ${LOCK_DB_LITERAL_ALLOWED.map(({ path: p }) => p).join(', ')}`);
  }
}

main();

module.exports = {
  IDENTICAL_COPIES: IDENTICAL_COPY_PAIRS[0],
  IDENTICAL_COPY_PAIRS,
  LOCK_DB_LITERAL,
  LOCK_DB_LITERAL_ALLOWED,
  TEMPLATE_COPIER,
  firstDifferingLine,
  isAllowedLiteralSite,
};
