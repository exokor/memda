'use strict';

// Unit tests for tools/node-sqlite-in-process-lint.js.
//
// The lint refuses `require('node:sqlite')` / `import … from 'node:sqlite'` in CTM's SERVER-LOADED
// trees, because a second SQLite copy's POSIX close drops the locks this process holds through
// better-sqlite3 on a live DB file. Tier: unit — no child process, no ports, no data dir; every
// fixture is a temp directory.
//
// The tool is required by a `..`-relative specifier (layout-literal-lint.js forbids spelling the
// project layout in a test string), and every path it is handed is absolute so cwd never matters.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../../../tools/node-sqlite-in-process-lint.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REAL_ALLOW = path.join(REPO_ROOT, 'packages', 'ctm', 'lint', 'node-sqlite-in-process.allow.json');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Run the lint in-process, capturing stdout/stderr and the exit code. */
function run(args) {
  const out = [];
  const err = [];
  const code = lint.main(args, { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

test('scanFileForNodeSqlite detects every import shape and ignores comments/plain strings', () => {
  // Four UNLISTED, real shapes the source can use.
  assert.deepEqual(lint.scanFileForNodeSqlite("const { DatabaseSync } = require('node:sqlite');").map((h) => h.line), [1]);
  assert.deepEqual(lint.scanFileForNodeSqlite("require.resolve('node:sqlite');").map((h) => h.line), [1]);
  assert.deepEqual(lint.scanFileForNodeSqlite("import { DatabaseSync } from 'node:sqlite';").map((h) => h.line), [1]);
  assert.deepEqual(lint.scanFileForNodeSqlite("const m = await import('node:sqlite');").map((h) => h.line), [1]);

  // A comment ABOUT node:sqlite, and a plain non-module string, are NOT uses.
  assert.deepEqual(lint.scanFileForNodeSqlite('// this file must never require(\'node:sqlite\')'), []);
  assert.deepEqual(lint.scanFileForNodeSqlite("const note = 'the node:sqlite module is bundled';"), []);
  assert.deepEqual(lint.scanFileForNodeSqlite("const x = require('better-sqlite3');"), []);
});

test('main() fails and names the file when a scanned file requires node:sqlite', () => {
  const dir = tmpDir('nsip-violation-');
  try {
    fs.writeFileSync(path.join(dir, 'offender.js'), "const { DatabaseSync } = require('node:sqlite');\n");
    const { code, stderr } = run(['--root', dir]);
    assert.equal(code, 1);
    assert.match(stderr, /offender\.js:1 requires node:sqlite/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main() passes when the offending file carries a reasoned allowlist entry', () => {
  const dir = tmpDir('nsip-allowed-');
  try {
    const file = path.join(dir, 'offender.js');
    fs.writeFileSync(file, "const { DatabaseSync } = require('node:sqlite');\n");
    const allow = path.join(dir, 'allow.json');
    fs.writeFileSync(allow, JSON.stringify({ entries: [{ file, reason: 'synthetic: a mutex file no better-sqlite3 connection opens' }] }));
    const { code, stdout } = run(['--root', dir, '--allow', allow]);
    assert.equal(code, 0, stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main() fails on a STALE allowlist entry (a file that no longer uses node:sqlite)', () => {
  const dir = tmpDir('nsip-stale-');
  try {
    const file = path.join(dir, 'clean.js');
    fs.writeFileSync(file, "const Database = require('better-sqlite3');\n");
    const allow = path.join(dir, 'allow.json');
    fs.writeFileSync(allow, JSON.stringify({ entries: [{ file, reason: 'was a use once' }] }));
    const { code, stderr } = run(['--root', dir, '--allow', allow]);
    assert.equal(code, 1);
    assert.match(stderr, /stale allowlist entry .*clean\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main() refuses a malformed or missing allowlist with exit 2', () => {
  const dir = tmpDir('nsip-badallow-');
  try {
    const missing = run(['--root', dir, '--allow', path.join(dir, 'nope.json')]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /allowlist not found/);

    const notJson = path.join(dir, 'bad.json');
    fs.writeFileSync(notJson, '{ not json');
    assert.equal(run(['--root', dir, '--allow', notJson]).code, 2);

    const noReason = path.join(dir, 'noreason.json');
    fs.writeFileSync(noReason, JSON.stringify({ entries: [{ file: 'x.js' }] }));
    assert.match(run(['--root', dir, '--allow', noReason]).stderr, /needs a non-empty "reason"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the real CTM server-loaded tree is clean (the ratchet is green with the real allowlist)', () => {
  const { code, stdout, stderr } = run(['--allow', REAL_ALLOW]);
  assert.equal(code, 0, `${stdout}${stderr}`);
  assert.match(stdout, /0 node:sqlite use/);
});
