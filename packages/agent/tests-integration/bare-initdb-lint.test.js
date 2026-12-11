'use strict';

// Red-first meta-test for bin/bare-initdb-lint.js.
// A seeded violator (a non-allowlisted
// file calling `<identifier>.initDb(`) must be flagged; the real packages/agent/
// production tree must scan clean; and each allowlist category (agent.js,
// brain.js, the two named owner workers, tests/**) must be exempt for the
// reason documented in the lint's own header comment -- while hooks/cli.js
// and any other workers/** file are ordinary non-allowlisted files now that
// the allowlist is the OWNER set, not "boot entrypoints" broadly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintBareInitDb, isAllowlisted } = require('../bin/bare-initdb-lint');

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bare-initdb-lint-'));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

test('RED: a bare X.initDb() call in a non-allowlisted file is flagged', () => {
  const root = fixture({
    'lib/some-module.js': "function boot() {\n  brain.initDb();\n}\nmodule.exports = { boot };\n",
  });
  try {
    const violations = lintBareInitDb(root);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].rel, 'lib/some-module.js');
    assert.equal(violations[0].line, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a bare initDb() call site in a comment is NOT flagged', () => {
  const root = fixture({
    'lib/some-module.js': "// call brain.initDb() to open the connection\nfunction boot() {}\n",
  });
  try {
    assert.deepEqual(lintBareInitDb(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GREEN: agent.js, brain.js, the two named owner workers, and tests/** are allowlisted', () => {
  const root = fixture({
    'agent.js': 'brain.initDb();\n',
    'workers/brain-owner-worker.js': 'brain.initDb(dbPath);\n',
    'workers/coding-journal-writer-child.js': 'brain.initDb(dbPath);\n',
    'brain.js': 'function initDb() {}\nfunction ensureDb() { return initDb(); }\n',
    'tests/some.test.js': 'brain.initDb(path.join(dir, "brain.db"));\n',
    'tests-integration/some.test.js': 'brain.initDb(path.join(dir, "brain.db"));\n',
    'tests-e2e/some.test.js': 'brain.initDb(path.join(dir, "brain.db"));\n',
  });
  try {
    assert.deepEqual(lintBareInitDb(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// hooks/cli.js lost its owner grant when the owner-set narrowing removed its
// initDb() call, and workers/** is no longer a blanket allowlist -- only the
// two named owner workers are exempt. This is that narrowing's own
// RED->GREEN case (below): red before the narrowing landed (both paths
// allowlisted), green after (both now flagged).
test('RED->GREEN: hooks/cli.js and an unnamed workers/ file are NOT allowlisted', () => {
  const root = fixture({
    'hooks/cli.js': 'brain.initDb(dbPath);\n',
    'workers/some-worker.js': 'brain.initDb(dbPath);\n',
    'workers/nested/deep-worker.js': 'brain.initDb(dbPath);\n',
  });
  try {
    const violations = lintBareInitDb(root);
    assert.deepEqual(
      violations.map((v) => v.rel).sort(),
      ['hooks/cli.js', 'workers/nested/deep-worker.js', 'workers/some-worker.js'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isAllowlisted() matches the categories the lint header documents', () => {
  assert.equal(isAllowlisted('agent.js'), true);
  assert.equal(isAllowlisted('brain.js'), true);
  assert.equal(isAllowlisted('workers/brain-owner-worker.js'), true);
  assert.equal(isAllowlisted('workers/coding-journal-writer-child.js'), true);
  assert.equal(isAllowlisted('tests/foo.test.js'), true);
  assert.equal(isAllowlisted('tests-integration/foo.test.js'), true);
  assert.equal(isAllowlisted('tests-e2e/foo.test.js'), true);
  assert.equal(isAllowlisted('hooks/cli.js'), false);
  assert.equal(isAllowlisted('workers/some-worker.js'), false);
  assert.equal(isAllowlisted('skills/skill-planner.js'), false);
  assert.equal(isAllowlisted('lib/scheduler-worker-jobs.js'), false);
  assert.equal(isAllowlisted('eval/list-models.js'), false);
});

test('GREEN: the real packages/agent/ production tree has zero violations after the ensureDb() conversion', () => {
  const memdaRoot = path.resolve(__dirname, '..');
  const violations = lintBareInitDb(memdaRoot);
  assert.deepEqual(
    violations,
    [],
    `unexpected bare .initDb() call site(s) outside the boot-entrypoint allowlist: ${
      violations.map((v) => `${v.rel}:${v.line}`).join(', ')
    }`,
  );
});
