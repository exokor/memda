'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const memdaRoot = path.resolve(__dirname, '..');
const lintScript = path.join(memdaRoot, 'bin', 'sse-sender-lint.js');

function runLint(root) {
  return spawnSync(process.execPath, [lintScript, '--root', root], {
    cwd: memdaRoot,
    encoding: 'utf8',
  });
}

test('SSE sender lint passes on the Memda tree', () => {
  const result = runLint(memdaRoot);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /passed \(0 hand-rolled writer\(s\)\)/);
  const allowlist = JSON.parse(fs.readFileSync(path.join(memdaRoot, 'lint', 'sse-sender-allowlist.json')));
  assert.deepEqual(allowlist, {}, 'removed writers must decrement the ceiling to zero');
});

test('SSE sender lint rejects a seeded hand-rolled event writer', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sse-sender-lint-'));
  try {
    fs.mkdirSync(path.join(root, 'http'));
    fs.writeFileSync(
      path.join(root, 'http', 'seeded-violation.js'),
      "function send(res, event) { res.write('data: ' + JSON.stringify(event) + '\\n\\n'); }\n",
    );
    const result = runLint(root);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /seeded-violation\.js:1/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SSE sender lint has no legacy headroom at former api-memda and chat-api sites', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sse-sender-regrowth-'));
  try {
    fs.mkdirSync(path.join(root, 'http'));
    const violation = "function send(res, event) { res.write('data: ' + JSON.stringify(event) + '\\n\\n'); }\n";
    fs.writeFileSync(path.join(root, 'api-memda.js'), violation);
    fs.writeFileSync(path.join(root, 'http', 'chat-api.js'), violation);
    const result = runLint(root);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /api-memda\.js:1/);
    assert.match(result.stdout + result.stderr, /http\/chat-api\.js:1/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
