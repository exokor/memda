'use strict';

// Proves
// tools/lint-shared-copy-parity.js actually catches the regression class it exists for,
// and that it stays clean on the real tree (the ratchet).
//
// HISTORICAL. packages/shared/sqlite-write-lock.js used to have a byte-identical
// packages/agent/shared/sqlite-write-lock.js twin (plus the retry helper, the provider-key
// module and the pair-protocol module — each package required its own copy, and
// drift between a pair had already caused a real failure). The duplicates were removed: every
// packages/agent/shared/ duplicate: memda now requires
// the single packages/shared/ copy directly, so IDENTICAL_COPY_PAIRS is empty. The test below
// pins that it stays empty on purpose, not by accident.
// The lock's exclusion primitive is a kernel lock on `<db>.write-lock.mutex`. POSIX
// advisory locks are per-process, so ANY unrelated open()+close() on that path silently
// drops a live holder's lock — the path literal must stay inside the write-lock
// module (plus the docs/tests that deliberately name it).
//
// LINT_SHARED_COPY_PARITY_ROOT points the lint at a minimal synthetic tree (same convention as
// LINT_MODEL_FACTS_ROOT / CTM_SILENT_CATCH_LINT_ROOT): the lint walks real directories, so only
// the relative paths a given check cares about need to exist under the temp root.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN = path.join(REPO_ROOT, 'tools', 'lint-shared-copy-parity.js');
const CANONICAL = 'packages/shared/sqlite-write-lock.js';
const LINT_SCRIPT = 'tools/lint-shared-copy-parity.js';
// A file no allowlist names, so the check has to fire on it (it does not exist in the repo,
// which is why the export's path pass leaves its spelling alone in both layouts).
const UNLISTED_MODULE = 'packages/ctm/lib/some-module.js';
// A docs/ path — the allowlist entry is the docs/ DIRECTORY, so the plant has to be a file
// under it for the export's path pass to move the literal with the allowlist.
const DOCS_SITE = 'packages/ctm/docs/design-note.html';
const TEMPLATE_COPIER = 'packages/ctm/tests/helpers/temp-db.js';
const CHURN_TEST = 'packages/ctm/tests-integration/sqlite-write-lock-churn.test.js';
const CENSUS_TEST = 'tests/fs-event-census.test.js';
const LOCK_DB_LITERAL = '.write-lock.mutex';

// A repo path spliced into an expected-output pattern. The path must reach the pattern as a plain
// string CONSTANT, never as a regex literal: the export's path pass rewrites string literals (so
// the constant carries the destination spelling — tools/ -> tools/, packages/ctm/ ->
// packages/ctm/) and leaves regex literals alone, so a pattern spelled as a regex literal would
// still name the tools path after the export.
function pathRe(rel) {
  return rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const tmpRoots = [];
function makeTmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-shared-copy-parity-'));
  tmpRoots.push(root);
  return root;
}

function writeFile(tmpRoot, rel, contents) {
  const full = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function run(tmpRoot, extraArgs = []) {
  return spawnSync(process.execPath, [BIN, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, LINT_SHARED_COPY_PARITY_ROOT: tmpRoot },
  });
}

test.after(() => {
  for (const root of tmpRoots) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* expected: best-effort scratch cleanup of per-test tmpdirs under os.tmpdir() */ }
  }
});

test('IDENTICAL_COPY_PAIRS is empty now that the memda packages/shared/ duplicates are gone', () => {
 // eslint-disable-next-line global-require
  const { IDENTICAL_COPY_PAIRS } = require('../tools/lint-shared-copy-parity.js');
  assert.deepEqual(IDENTICAL_COPY_PAIRS, []);
});

test('an empty synthetic tree reports no copy-parity violations (nothing to compare)', () => {
  const tmpRoot = makeTmpRoot();
  writeFile(tmpRoot, CANONICAL, `const LOCK_DB_SUFFIX = '${LOCK_DB_LITERAL}';\n`);
  const result = run(tmpRoot);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a planted lock-DB literal in an unlisted file fails at file:line, once per occurrence', () => {
  const tmpRoot = makeTmpRoot();
  writeFile(tmpRoot, CANONICAL, `const LOCK_DB_SUFFIX = '${LOCK_DB_LITERAL}';\n`);
  writeFile(tmpRoot, UNLISTED_MODULE, [
    `const one = '${LOCK_DB_LITERAL}';`,
    'const two = 2;',
    `const three = '${LOCK_DB_LITERAL}';`,
    '',
  ].join('\n'));

  const result = run(tmpRoot);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const out = result.stdout + result.stderr;
  assert.match(out, new RegExp(`${pathRe(UNLISTED_MODULE)}:1: names \\.write-lock\\.mutex`));
  assert.match(out, new RegExp(`${pathRe(UNLISTED_MODULE)}:3: names \\.write-lock\\.mutex`));
 // ...and the module itself is NOT reported.
  assert.doesNotMatch(out, new RegExp(`^\\s*- ${pathRe(CANONICAL)}:`, 'm'));
});

test('the allowlisted sites (the lock module, the lint itself, docs/, the churn test, the census test) stay clean', () => {
  const tmpRoot = makeTmpRoot();
  writeFile(tmpRoot, CANONICAL, `const LOCK_DB_SUFFIX = '${LOCK_DB_LITERAL}';\n`);
  writeFile(tmpRoot, LINT_SCRIPT, `const LOCK_DB_LITERAL = '${LOCK_DB_LITERAL}';\n`);
  writeFile(tmpRoot, DOCS_SITE, `<p>the ${LOCK_DB_LITERAL} lock DB</p>\n`);
  writeFile(tmpRoot, CHURN_TEST, `// the churn hazard test names ${LOCK_DB_LITERAL}\n`);
  writeFile(tmpRoot, CENSUS_TEST, `assert.equal(classify('/x/brain.db${LOCK_DB_LITERAL}'), 'lock');\n`);

  const result = run(tmpRoot);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('the template copier must skip lock names, and the lint says so when it does not', () => {
  const copierWithoutSkip = [
    "const entry = { name: 'core.db.write-lock' };",
    "if (entry.name.endsWith('.meta.json')) continue;",
    '',
  ].join('\n');
  const copierWithSkip = [
    "const entry = { name: 'core.db.write-lock' };",
    "if (entry.name.includes('.write-lock')) continue;",
    '',
  ].join('\n');

  const bad = makeTmpRoot();
  writeFile(bad, CANONICAL, `const LOCK_DB_SUFFIX = '${LOCK_DB_LITERAL}';\n`);
  writeFile(bad, TEMPLATE_COPIER, copierWithoutSkip);
  const badResult = run(bad);
  assert.equal(badResult.status, 1, badResult.stdout + badResult.stderr);
  assert.match(badResult.stdout + badResult.stderr, new RegExp(`${pathRe(TEMPLATE_COPIER)}:1: the sibling-copy loop must skip`));

  const good = makeTmpRoot();
  writeFile(good, CANONICAL, `const LOCK_DB_SUFFIX = '${LOCK_DB_LITERAL}';\n`);
  writeFile(good, TEMPLATE_COPIER, copierWithSkip);
  const goodResult = run(good);
  assert.equal(goodResult.status, 0, goodResult.stdout + goodResult.stderr);
});

test('the ratchet: the real, current tree is clean (exit 0, no root override)', () => {
  const plain = spawnSync(process.execPath, [BIN], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);

  const report = spawnSync(process.execPath, [BIN, '--report'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /\[lint-shared-copy-parity\] clean: \d+ file\(s\) scanned/);
});
