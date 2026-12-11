'use strict';

// The startup-pointer writer lint. The failure it guards: session-integrity.js moving startup_tasks.args with a
// raw UPDATE, past `resumesCandidateFork` — so the lint has to fail on any such write outside the
// guarded writer, and it has to stay quiet on the two files that legitimately own one.
//
// Fixtures live in a mkdtemp'd root (no in-tree writes) and are scanned through the lint's
// exported functions, not a child process — spawning would read as an integration signal to
// tools/classify-test-tier.js and move this file out of the unit tier.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintRoot, ALLOWED } = require('../bin/startup-pointer-writer-lint');

const CTM_ROOT = path.resolve(__dirname, '..');
// The exact SQL shape the guarded writer replaced in session-integrity.js.
const RAW_WRITE = "db.prepare('UPDATE startup_tasks SET args = ? WHERE ctm_session_id = ?').run(nextArgs, id);";

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-pointer-writer-lint-'));
  fs.mkdirSync(path.join(root, 'lib', 'nested'), { recursive: true });
  return root;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('the finished tree has no raw startup pointer write outside the allow-list', () => {
  const { scanned, failures } = lintRoot(CTM_ROOT);
  assert.ok(scanned > 100, `the walk really visited the CTM tree (${scanned} files)`);
  assert.deepEqual(failures, [], 'no raw startup_tasks pointer write outside the guarded writer');
});

test('a raw pointer write under lib/ fails with file:line', () => {
  const root = fixtureRoot();
  try {
    const file = path.join(root, 'lib', 'nested', 'raw-writer.js');
    write(file, ['// a new writer', '', RAW_WRITE, ''].join('\n'));
    const { failures } = lintRoot(root);
    assert.equal(failures.length, 1, 'exactly the raw write is reported');
    assert.equal(failures[0].file, 'lib/nested/raw-writer.js');
    assert.equal(failures[0].line, 3, 'the line is the write itself, not the top of the file');
    assert.equal(failures[0].message, 'lib/nested/raw-writer.js:3', 'the CLI prints `file:line`');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a raw pointer write in a CTM-root or server.js file fails too', () => {
  const root = fixtureRoot();
  try {
    write(path.join(root, 'session-integrity.js'), `${RAW_WRITE}\n`);
    write(path.join(root, 'server.js'), `const before = 1;\n${RAW_WRITE}\n`);
    const { failures } = lintRoot(root);
    assert.deepEqual(failures.map(f => f.message).sort(), ['server.js:2', 'session-integrity.js:1'].sort(),
      'both the root *.js walk and server.js are scanned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('db.js and the transition store pass — the guarded writer and the transition commit', () => {
  const root = fixtureRoot();
  try {
    for (const allowed of ALLOWED.keys()) {
      write(path.join(root, allowed), `${RAW_WRITE}\n`);
    }
    write(path.join(root, 'lib', 'nested', 'clean.js'), 'module.exports = 1;\n');
    assert.deepEqual(lintRoot(root).failures, [], 'the allow-list is path-exact, not "anything in lib/"');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the walk ignores node_modules and non-js files', () => {
  const root = fixtureRoot();
  try {
    write(path.join(root, 'lib', 'node_modules', 'dep', 'raw.js'), `${RAW_WRITE}\n`);
    write(path.join(root, 'lib', 'notes.md'), `${RAW_WRITE}\n`);
    write(path.join(root, 'lib', 'real.js'), `${RAW_WRITE}\n`);
    assert.deepEqual(lintRoot(root).failures.map(f => f.message), ['lib/real.js:1'],
      'a vendored dep or a markdown note is not a CTM writer');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the pattern is the pointer write only — other startup_tasks columns and reads pass', () => {
  const root = fixtureRoot();
  try {
    write(path.join(root, 'lib', 'other.js'), [
      // Rows are read all over the tree, and other startup_tasks columns are written by ordinary
      // mutators; the lint bans the pointer, not the table.
      "const task = db.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get(id);",
      "db.prepare('UPDATE startup_tasks SET label = ? WHERE ctm_session_id = ?').run(label, id);",
      "db.prepare('UPDATE agent_sessions SET provider_resume_id = \"\" WHERE ctm_session_id = ?').run(id);",
      '',
    ].join('\n'));
    assert.deepEqual(lintRoot(root).failures, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
