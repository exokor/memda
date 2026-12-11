'use strict';

// Exercise the actual CLI (spawnSync) rather than only the exported functions, and assert the
// exit code plus the `file:line` output format it pins ("lint exits 1/0"). Split out of
// tests/answer-owner-lint.test.js into this file's own tests-integration/ home because
// spawning a real child process is exactly what tools/classify-test-tier.js's
// tier-placement-lint.js reads as an integration/e2e signal -- keeping it here instead of
// fighting that classifier is the correct fix, not a workaround.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINT_BIN = path.resolve(__dirname, '..', '..', '..', 'tools', 'answer-owner-lint.js');

function makeFixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'answer-owner-lint-cli-fixture-'));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

test('CLI: node tools/answer-owner-lint.js exits 1 and prints file:line for a banned token', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'lib/panel.js', "const latestAnswer = 1;\n");
    const result = spawnSync(process.execPath, [LINT_BIN], {
      env: { ...process.env, ANSWER_OWNER_LINT_ROOT: root },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, `expected exit 1, got ${result.status}; stderr: ${result.stderr}`);
    assert.match(result.stderr, /lib\/panel\.js:1: check A banned token 'latestAnswer'/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: node tools/answer-owner-lint.js exits 0 on a clean fixture tree', () => {
  const root = makeFixtureRoot();
  try {
    writeFile(root, 'lib/panel.js', "const readState = () => 1;\n");
    const result = spawnSync(process.execPath, [LINT_BIN], {
      env: { ...process.env, ANSWER_OWNER_LINT_ROOT: root },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `expected exit 0, got ${result.status}; stderr: ${result.stderr}`);
    assert.match(result.stdout, /OK: 0 hits/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
